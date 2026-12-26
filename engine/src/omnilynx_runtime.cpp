#define OMNILYNX_RUNTIME_EXPORTS
#include "omnilynx_runtime.h"
#include "MinHook.h"

#include <tlhelp32.h>
#include <atomic>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <cwchar>
#include <memory>
#include <string>
#include <unordered_map>
#include <unordered_set>
#include <vector>

#if !defined(__x86_64__) && !defined(_M_X64)
#error "omnilynx_runtime.cpp currently supports x86_64 only"
#endif

extern "C" {
extern void* g_omnilynxStubTargets[512];
extern void* const g_omnilynxStubAddrs[512];
}

namespace {

constexpr int kStubPoolSize = 512;

struct HookNode {
    std::wstring ownerModId;
    void* targetFunction = nullptr;
    void* detour = nullptr;
    int callThroughSlot = -1;
    std::atomic<bool> unlinked{false};
};

struct HookChain {
    void* targetFunction = nullptr;
    void* trampoline = nullptr;
    int entrySlot = -1;
    bool mhCreated = false;
    bool mhEnabled = false;
    std::vector<std::unique_ptr<HookNode>> nodes; // index 0 = head, back() = tail
};

struct RetiredSlot {
    int slot = -1;
    void* safeTarget = nullptr;
    HMODULE ownerMod = nullptr;
    bool flushed = false;
};

struct DeferredUnloadItem {
    std::wstring modId;
    HMODULE hMod = nullptr;
};

struct SettingsListener {
    std::wstring modId;
    HANDLE hEvent = nullptr;
    PFN_OmnilynxSettingsChanged callback = nullptr;
    std::atomic<bool> inCallback{false};
    bool removed = false;
};

SRWLOCK g_hookLock = SRWLOCK_INIT;
SRWLOCK g_logLock = SRWLOCK_INIT;
SRWLOCK g_settingsLock = SRWLOCK_INIT;
SRWLOCK g_scopeLock = SRWLOCK_INIT;
SRWLOCK g_errLock = SRWLOCK_INIT;
SRWLOCK g_deferLock = SRWLOCK_INIT;

bool g_mhInitialized = false;
std::atomic<bool> g_shuttingDown{false};
DWORD g_lastErrorCode = 0;
char g_lastErrorMsg[256] = {};

bool g_slotUsed[kStubPoolSize] = {};
std::unordered_map<void*, std::unique_ptr<HookChain>> g_chains;
std::vector<RetiredSlot> g_retiredSlots;
std::unordered_map<std::wstring, std::atomic<uint32_t>> g_modScopes;
std::unordered_map<std::wstring, HMODULE> g_modModules;
std::unordered_set<std::wstring> g_unloadingMods;
std::unordered_map<std::wstring, std::vector<HANDLE>> g_modThreads;
std::unordered_map<std::wstring, PFN_OmnilynxModUnloadCallback> g_unloadCallbacks;

// Settings watcher thread state
HANDLE g_watcherThread = nullptr;
HANDLE g_watcherWakeEvent = nullptr;
std::atomic<DWORD> g_watcherThreadId{0};
std::atomic<bool> g_watcherStop{false};
std::vector<std::unique_ptr<SettingsListener>> g_listeners;

// Deferred unload reclaimer thread state
HANDLE g_reclaimThread = nullptr;
HANDLE g_reclaimWakeEvent = nullptr;
std::atomic<bool> g_reclaimStop{false};
std::vector<DeferredUnloadItem> g_deferredUnloads;

void SetLastErr(DWORD code, const char* fmt, ...) noexcept {
    AcquireSRWLockExclusive(&g_errLock);
    g_lastErrorCode = code;
    va_list args;
    va_start(args, fmt);
    vsnprintf(g_lastErrorMsg, sizeof(g_lastErrorMsg), fmt, args);
    va_end(args);
    ReleaseSRWLockExclusive(&g_errLock);
}

bool IsValidModId(const wchar_t* modId) noexcept {
    if (!modId || !modId[0]) return false;
    size_t len = 0;
    for (const wchar_t* p = modId; *p; ++p) {
        wchar_t c = *p;
        bool ok = (c >= L'a' && c <= L'z') || (c >= L'A' && c <= L'Z') ||
                  (c >= L'0' && c <= L'9') || c == L'-' || c == L'_';
        if (!ok) return false;
        if (++len > 128) return false;
    }
    return true;
}

HMODULE GetModuleFromAddress(void* addr) noexcept {
    if (!addr) return nullptr;
    HMODULE hMod = nullptr;
    if (GetModuleHandleExW(
            GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
            static_cast<LPCWSTR>(addr),
            &hMod)) {
        return hMod;
    }
    return nullptr;
}

bool GetModuleImageRange(HMODULE hMod, uintptr_t& outStart, uintptr_t& outEnd) noexcept {
    if (!hMod) return false;
    // Verify hMod is still a mapped MEM_IMAGE module before dereferencing PE headers
    HMODULE verified = nullptr;
    if (!GetModuleHandleExW(
            GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
            reinterpret_cast<LPCWSTR>(hMod),
            &verified) || verified != hMod) {
        return false;
    }
    const auto* base = reinterpret_cast<const uint8_t*>(hMod);
    const auto* dos = reinterpret_cast<const IMAGE_DOS_HEADER*>(base);
    if (dos->e_magic != IMAGE_DOS_SIGNATURE) return false;
    const auto* nt = reinterpret_cast<const IMAGE_NT_HEADERS64*>(base + dos->e_lfanew);
    if (nt->Signature != IMAGE_NT_SIGNATURE) return false;
    uintptr_t imgBase = reinterpret_cast<uintptr_t>(base);
    // Exclude PE headers [imgBase, imgBase + SizeOfHeaders) so an HMODULE handle value
    // on a caller's stack is never mistaken for an executable return address.
    uintptr_t hdrSize = static_cast<uintptr_t>(nt->OptionalHeader.SizeOfHeaders);
    if (hdrSize == 0) hdrSize = 1;
    outStart = imgBase + hdrSize;
    outEnd = imgBase + static_cast<uintptr_t>(nt->OptionalHeader.SizeOfImage);
    return outEnd > outStart;
}

// Lock-free / zero-allocation stack & RIP scan across all other threads in current process
bool IsModuleInUseImpl(HMODULE hMod) noexcept {
    uintptr_t modStart = 0, modEnd = 0;
    if (!GetModuleImageRange(hMod, modStart, modEnd)) return false;

    const DWORD curPid = GetCurrentProcessId();
    const DWORD curTid = GetCurrentThreadId();
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
    if (snap == INVALID_HANDLE_VALUE) return true; // Fail-closed: defer unload if snapshot fails

    bool inUse = false;
    THREADENTRY32 te{};
    te.dwSize = sizeof(te);
    if (Thread32First(snap, &te)) {
        do {
            if (te.th32OwnerProcessID != curPid || te.th32ThreadID == curTid) continue;
            HANDLE hThr = OpenThread(THREAD_SUSPEND_RESUME | THREAD_GET_CONTEXT | THREAD_QUERY_INFORMATION, FALSE, te.th32ThreadID);
            if (!hThr) {
                if (GetLastError() == ERROR_ACCESS_DENIED) {
                    inUse = true; // Fail-closed if we cannot inspect an active thread
                    break;
                }
                continue;
            }

            if (SuspendThread(hThr) != static_cast<DWORD>(-1)) {
                alignas(16) CONTEXT ctx{};
                ctx.ContextFlags = CONTEXT_CONTROL | CONTEXT_INTEGER;
                if (GetThreadContext(hThr, &ctx)) {
                    // Unwind exact x64 call frames from ctx.Rip all the way to thread base
                    for (int frame = 0; frame < 1024 && ctx.Rip != 0; ++frame) {
                        uintptr_t rip = static_cast<uintptr_t>(ctx.Rip);
                        if (rip >= modStart && rip < modEnd) {
                            inUse = true;
                            break;
                        }
                        DWORD64 imageBase = 0;
                        PRUNTIME_FUNCTION rf = RtlLookupFunctionEntry(ctx.Rip, &imageBase, nullptr);
                        if (rf) {
                            PVOID handlerData = nullptr;
                            ULONG64 establisherFrame = 0;
                            RtlVirtualUnwind(
                                UNW_FLAG_NHANDLER,
                                imageBase,
                                ctx.Rip,
                                rf,
                                &ctx,
                                &handlerData,
                                &establisherFrame,
                                nullptr);
                        } else if (ctx.Rsp != 0) {
                            MEMORY_BASIC_INFORMATION mbi{};
                            if (VirtualQuery(reinterpret_cast<LPCVOID>(ctx.Rsp), &mbi, sizeof(mbi)) == sizeof(mbi) &&
                                mbi.State == MEM_COMMIT &&
                                (mbi.Protect & PAGE_GUARD) == 0 &&
                                (mbi.Protect & (PAGE_READWRITE | PAGE_READONLY | PAGE_EXECUTE_READWRITE | PAGE_EXECUTE_READ)) != 0) {
                                ctx.Rip = *reinterpret_cast<const DWORD64*>(ctx.Rsp);
                                ctx.Rsp += 8;
                            } else {
                                inUse = true; // Fail-closed if leaf stack cannot be read
                                break;
                            }
                        } else {
                            break;
                        }
                    }
                } else {
                    inUse = true; // Fail-closed if context cannot be read
                }
                ResumeThread(hThr);
            } else {
                inUse = true; // Fail-closed if thread cannot be suspended
            }
            CloseHandle(hThr);
            if (inUse) break;
        } while (Thread32Next(snap, &te));
    }
    CloseHandle(snap);
    return inUse;
}

bool IsStubSlotInUseImpl(int slot) noexcept {
    if (slot < 0 || slot >= kStubPoolSize) return false;
    uintptr_t stubStart = reinterpret_cast<uintptr_t>(g_omnilynxStubAddrs[slot]);
    uintptr_t stubEnd = stubStart + 16; // .align 16 per stub in omnilynx_stubs_x64.S

    const DWORD curPid = GetCurrentProcessId();
    const DWORD curTid = GetCurrentThreadId();
    HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
    if (snap == INVALID_HANDLE_VALUE) return true; // Fail-closed

    bool inUse = false;
    THREADENTRY32 te{};
    te.dwSize = sizeof(te);
    if (Thread32First(snap, &te)) {
        do {
            if (te.th32OwnerProcessID != curPid || te.th32ThreadID == curTid) continue;
            HANDLE hThr = OpenThread(THREAD_SUSPEND_RESUME | THREAD_GET_CONTEXT | THREAD_QUERY_INFORMATION, FALSE, te.th32ThreadID);
            if (!hThr) {
                if (GetLastError() == ERROR_ACCESS_DENIED) {
                    inUse = true;
                    break;
                }
                continue;
            }
            if (SuspendThread(hThr) != static_cast<DWORD>(-1)) {
                alignas(16) CONTEXT ctx{};
                ctx.ContextFlags = CONTEXT_CONTROL;
                if (GetThreadContext(hThr, &ctx)) {
                    uintptr_t rip = static_cast<uintptr_t>(ctx.Rip);
                    if (rip >= stubStart && rip < stubEnd) {
                        inUse = true;
                    }
                } else {
                    inUse = true;
                }
                ResumeThread(hThr);
            } else {
                inUse = true;
            }
            CloseHandle(hThr);
            if (inUse) break;
        } while (Thread32Next(snap, &te));
    }
    CloseHandle(snap);
    return inUse;
}

bool IsModUnloading(const wchar_t* modId) noexcept {
    if (!modId || !modId[0]) return false;
    AcquireSRWLockShared(&g_deferLock);
    bool unloading = (g_unloadingMods.find(modId) != g_unloadingMods.end());
    ReleaseSRWLockShared(&g_deferLock);
    return unloading;
}

bool HasActiveModThreads(const wchar_t* modId) noexcept {
    if (!modId || !modId[0]) return false;
    AcquireSRWLockExclusive(&g_deferLock);
    auto it = g_modThreads.find(modId);
    if (it == g_modThreads.end()) {
        ReleaseSRWLockExclusive(&g_deferLock);
        return false;
    }
    auto& vec = it->second;
    for (size_t i = 0; i < vec.size();) {
        if (WaitForSingleObject(vec[i], 0) == WAIT_OBJECT_0) {
            CloseHandle(vec[i]);
            vec.erase(vec.begin() + static_cast<ptrdiff_t>(i));
        } else {
            ++i;
        }
    }
    bool active = !vec.empty();
    if (!active) g_modThreads.erase(it);
    ReleaseSRWLockExclusive(&g_deferLock);
    return active;
}

bool IsModScopeBusy(const wchar_t* modId) noexcept {
    if (!modId || !modId[0]) return false;
    AcquireSRWLockShared(&g_scopeLock);
    auto sit = g_modScopes.find(modId);
    bool busy = (sit != g_modScopes.end() && sit->second.load(std::memory_order_acquire) > 0);
    ReleaseSRWLockShared(&g_scopeLock);
    return busy;
}

void ReclaimRetiredSlotsLocked() noexcept {
    if (g_retiredSlots.empty()) return;
    bool needFlush = false;
    for (const auto& r : g_retiredSlots) {
        if (!r.flushed) {
            needFlush = true;
            break;
        }
    }
    if (needFlush) {
        FlushProcessWriteBuffers();
        for (auto& r : g_retiredSlots) {
            r.flushed = true;
        }
    }
    for (size_t i = 0; i < g_retiredSlots.size();) {
        int s = g_retiredSlots[i].slot;
        if (IsStubSlotInUseImpl(s)) {
            ++i;
            continue;
        }
        if (g_retiredSlots[i].ownerMod && IsModuleInUseImpl(g_retiredSlots[i].ownerMod)) {
            ++i;
            continue;
        }
        if (s >= 0 && s < kStubPoolSize) {
            InterlockedExchangePointer(&g_omnilynxStubTargets[s], nullptr);
            g_slotUsed[s] = false;
        }
        g_retiredSlots.erase(g_retiredSlots.begin() + static_cast<ptrdiff_t>(i));
    }
}

int AllocStubSlotLocked() noexcept {
    for (int i = 0; i < kStubPoolSize; ++i) {
        if (!g_slotUsed[i]) {
            g_slotUsed[i] = true;
            return i;
        }
    }
    ReclaimRetiredSlotsLocked();
    for (int i = 0; i < kStubPoolSize; ++i) {
        if (!g_slotUsed[i]) {
            g_slotUsed[i] = true;
            return i;
        }
    }
    return -1;
}

void RetireStubSlotLocked(int slot, void* safeTarget, HMODULE ownerMod = nullptr) noexcept {
    if (slot < 0 || slot >= kStubPoolSize) return;
    InterlockedExchangePointer(&g_omnilynxStubTargets[slot], safeTarget);
    g_retiredSlots.push_back({ slot, safeTarget, ownerMod, false });
}

bool EnsureMinHookInitLocked() noexcept {
    if (g_mhInitialized) return true;
    MH_STATUS st = MH_Initialize();
    if (st == MH_OK || st == MH_ERROR_ALREADY_INITIALIZED) {
        g_mhInitialized = true;
        return true;
    }
    SetLastErr(static_cast<DWORD>(st), "MH_Initialize failed (%d)", static_cast<int>(st));
    return false;
}

// Tail-to-head publication ordering: every node's callThroughSlot is initialized
// BEFORE publishing the new head into entrySlot.
void RelinkChainLocked(HookChain* chain) noexcept {
    if (!chain) return;
    if (chain->nodes.empty()) {
        InterlockedExchangePointer(&g_omnilynxStubTargets[chain->entrySlot], chain->trampoline);
        MemoryBarrier();
        return;
    }
    for (size_t idx = chain->nodes.size(); idx-- > 0;) {
        void* next = (idx + 1 < chain->nodes.size())
            ? chain->nodes[idx + 1]->detour
            : chain->trampoline;
        InterlockedExchangePointer(&g_omnilynxStubTargets[chain->nodes[idx]->callThroughSlot], next);
    }
    MemoryBarrier();
    InterlockedExchangePointer(&g_omnilynxStubTargets[chain->entrySlot], chain->nodes[0]->detour);
}

void CleanupEmptyChainLocked(void* targetFunction) noexcept {
    auto it = g_chains.find(targetFunction);
    if (it == g_chains.end()) return;
    HookChain* chain = it->second.get();
    if (!chain->nodes.empty()) return;

    if (chain->mhCreated) {
        MH_DisableHook(chain->targetFunction);
        MH_RemoveHook(chain->targetFunction);
        chain->mhEnabled = false;
        chain->mhCreated = false;
    }
    if (chain->entrySlot >= 0) {
        // If an in-flight call somehow entered entrySlot just before MH_RemoveHook,
        // direct it safely to the unhooked original targetFunction.
        RetireStubSlotLocked(chain->entrySlot, chain->targetFunction);
        chain->entrySlot = -1;
    }
    g_chains.erase(it);
}

std::wstring GetPerModIniPath(const wchar_t* modId) {
    if (!IsValidModId(modId)) return {};

    wchar_t envBuf[1024] = {};
    if (GetEnvironmentVariableW(L"OMNILYNX_SETTINGS_DIR", envBuf, 1024) > 0) {
        CreateDirectoryW(envBuf, nullptr);
        return std::wstring(envBuf) + L"\\" + modId + L".ini";
    }

    wchar_t localBuf[1024] = {};
    DWORD n = ExpandEnvironmentStringsW(L"%LOCALAPPDATA%\\Omnilynx", localBuf, 1024);
    if (n > 0 && n < 1024) {
        std::wstring base(localBuf);
        CreateDirectoryW(base.c_str(), nullptr);
        std::wstring cfg = base + L"\\Config";
        CreateDirectoryW(cfg.c_str(), nullptr);
        std::wstring settingsDir = cfg + L"\\settings";
        CreateDirectoryW(settingsDir.c_str(), nullptr);
        return settingsDir + L"\\" + modId + L".ini";
    }
    return {};
}

DWORD WINAPI SettingsWatcherProc(LPVOID) {
    g_watcherThreadId.store(GetCurrentThreadId(), std::memory_order_release);
    for (;;) {
        if (g_watcherStop.load(std::memory_order_acquire)) break;

        std::vector<HANDLE> handles;
        std::vector<SettingsListener*> snap;
        handles.push_back(g_watcherWakeEvent);

        AcquireSRWLockExclusive(&g_settingsLock);
        for (size_t i = 0; i < g_listeners.size();) {
            if (g_listeners[i]->removed && !g_listeners[i]->inCallback.load(std::memory_order_acquire)) {
                if (g_listeners[i]->hEvent) CloseHandle(g_listeners[i]->hEvent);
                g_listeners.erase(g_listeners.begin() + static_cast<ptrdiff_t>(i));
            } else {
                if (!g_listeners[i]->removed && g_listeners[i]->hEvent && handles.size() < MAXIMUM_WAIT_OBJECTS) {
                    handles.push_back(g_listeners[i]->hEvent);
                    snap.push_back(g_listeners[i].get());
                }
                ++i;
            }
        }
        ReleaseSRWLockExclusive(&g_settingsLock);

        DWORD wait = WaitForMultipleObjects(static_cast<DWORD>(handles.size()), handles.data(), FALSE, INFINITE);
        if (g_watcherStop.load(std::memory_order_acquire)) break;
        if (wait == WAIT_OBJECT_0) {
            ResetEvent(g_watcherWakeEvent);
            continue;
        }
        if (wait > WAIT_OBJECT_0 && wait < WAIT_OBJECT_0 + handles.size()) {
            size_t idx = static_cast<size_t>(wait - WAIT_OBJECT_0 - 1);
            PFN_OmnilynxSettingsChanged cb = nullptr;
            SettingsListener* target = nullptr;
            AcquireSRWLockShared(&g_settingsLock);
            if (idx < snap.size()) {
                for (const auto& l : g_listeners) {
                    if (l.get() == snap[idx] && !l->removed && l->callback) {
                        target = l.get();
                        cb = l->callback;
                        target->inCallback.store(true, std::memory_order_release);
                        break;
                    }
                }
            }
            ReleaseSRWLockShared(&g_settingsLock);

            if (target && cb) {
                try {
                    cb();
                } catch (...) {
                    OmnilynxRT_Log(target->modId.c_str(), L"C++ exception inside Wh_ModSettingsChanged()");
                }
                target->inCallback.store(false, std::memory_order_release);
            }
        }
    }
    g_watcherThreadId.store(0, std::memory_order_release);
    return 0;
}

void EnsureWatcherStartedLocked() noexcept {
    if (g_shuttingDown.load(std::memory_order_acquire)) return;
    if (!g_watcherWakeEvent) {
        g_watcherWakeEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    }
    if (!g_watcherThread && g_watcherWakeEvent) {
        g_watcherStop.store(false, std::memory_order_release);
        g_watcherThread = CreateThread(nullptr, 0, SettingsWatcherProc, nullptr, 0, nullptr);
    }
}

DWORD WINAPI ReclaimProc(LPVOID) {
    for (;;) {
        if (g_reclaimStop.load(std::memory_order_acquire)) break;
        WaitForSingleObject(g_reclaimWakeEvent, 250);
        if (g_reclaimStop.load(std::memory_order_acquire)) break;

        AcquireSRWLockExclusive(&g_hookLock);
        ReclaimRetiredSlotsLocked();
        ReleaseSRWLockExclusive(&g_hookLock);

        std::vector<DeferredUnloadItem> ready;
        AcquireSRWLockExclusive(&g_deferLock);
        for (size_t i = 0; i < g_deferredUnloads.size();) {
            const auto& item = g_deferredUnloads[i];
            auto tit = g_modThreads.find(item.modId);
            bool threadBusy = false;
            if (tit != g_modThreads.end()) {
                auto& vec = tit->second;
                for (size_t ti = 0; ti < vec.size();) {
                    if (WaitForSingleObject(vec[ti], 0) == WAIT_OBJECT_0) {
                        CloseHandle(vec[ti]);
                        vec.erase(vec.begin() + static_cast<ptrdiff_t>(ti));
                    } else {
                        ++ti;
                    }
                }
                if (!vec.empty()) threadBusy = true;
                else g_modThreads.erase(tit);
            }
            if (!threadBusy && !IsModScopeBusy(item.modId.c_str()) && !IsModuleInUseImpl(item.hMod)) {
                ready.push_back(item);
                g_deferredUnloads.erase(g_deferredUnloads.begin() + static_cast<ptrdiff_t>(i));
            } else {
                ++i;
            }
        }
        if (g_deferredUnloads.empty() && g_reclaimWakeEvent) {
            ResetEvent(g_reclaimWakeEvent);
        }
        ReleaseSRWLockExclusive(&g_deferLock);

        for (const auto& item : ready) {
            if (item.hMod) {
                FreeLibrary(item.hMod);
            }
            AcquireSRWLockExclusive(&g_deferLock);
            g_unloadingMods.erase(item.modId);
            ReleaseSRWLockExclusive(&g_deferLock);
        }
    }
    return 0;
}

void EnsureReclaimerStarted() noexcept {
    if (g_shuttingDown.load(std::memory_order_acquire)) return;
    AcquireSRWLockExclusive(&g_deferLock);
    if (!g_reclaimWakeEvent) {
        g_reclaimWakeEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    }
    if (!g_reclaimThread && g_reclaimWakeEvent) {
        g_reclaimStop.store(false, std::memory_order_release);
        g_reclaimThread = CreateThread(nullptr, 0, ReclaimProc, nullptr, 0, nullptr);
    }
    ReleaseSRWLockExclusive(&g_deferLock);
}

} // namespace

extern "C" {

OMNILYNX_RT_API BOOL WINAPI OmnilynxRT_SetFunctionHook(
    const wchar_t* modId,
    void* targetFunction,
    void* hookFunction,
    void** originalFunction)
{
    if (g_shuttingDown.load(std::memory_order_acquire)) {
        SetLastErr(ERROR_SHUTDOWN_IN_PROGRESS, "Runtime is shutting down");
        return FALSE;
    }
    if (!IsValidModId(modId) || !targetFunction || !hookFunction) {
        SetLastErr(ERROR_INVALID_PARAMETER, "OmnilynxRT_SetFunctionHook: invalid arguments");
        return FALSE;
    }
    if (IsModUnloading(modId)) {
        SetLastErr(ERROR_SHUTDOWN_IN_PROGRESS, "Mod is currently unloading");
        return FALSE;
    }

    try {
        EnsureReclaimerStarted();
        AcquireSRWLockExclusive(&g_hookLock);
        if (!EnsureMinHookInitLocked()) {
            ReleaseSRWLockExclusive(&g_hookLock);
            return FALSE;
        }

        if (HMODULE hDetourMod = GetModuleFromAddress(hookFunction)) {
            g_modModules[modId] = hDetourMod;
        }

        auto it = g_chains.find(targetFunction);
        HookChain* chain = nullptr;
        bool createdNewChain = false;
        if (it == g_chains.end()) {
            int entrySlot = AllocStubSlotLocked();
            if (entrySlot < 0) {
                SetLastErr(ERROR_OUTOFMEMORY, "Stub pool exhausted");
                ReleaseSRWLockExclusive(&g_hookLock);
                return FALSE;
            }
            auto newChain = std::make_unique<HookChain>();
            newChain->targetFunction = targetFunction;
            newChain->entrySlot = entrySlot;

            MH_STATUS st = MH_CreateHook(targetFunction, g_omnilynxStubAddrs[entrySlot], &newChain->trampoline);
            if (st != MH_OK) {
                g_slotUsed[entrySlot] = false;
                SetLastErr(static_cast<DWORD>(st), "MH_CreateHook failed (%d)", static_cast<int>(st));
                ReleaseSRWLockExclusive(&g_hookLock);
                return FALSE;
            }
            InterlockedExchangePointer(&g_omnilynxStubTargets[entrySlot], newChain->trampoline);
            newChain->mhCreated = true;
            chain = newChain.get();
            g_chains.emplace(targetFunction, std::move(newChain));
            createdNewChain = true;
        } else {
            chain = it->second.get();
        }

        for (const auto& existing : chain->nodes) {
            if (_wcsicmp(existing->ownerModId.c_str(), modId) == 0) {
                existing->detour = hookFunction;
                RelinkChainLocked(chain);
                if (originalFunction) {
                    *originalFunction = g_omnilynxStubAddrs[existing->callThroughSlot];
                }
                ReleaseSRWLockExclusive(&g_hookLock);
                return TRUE;
            }
        }

        int callSlot = AllocStubSlotLocked();
        if (callSlot < 0) {
            if (createdNewChain) {
                CleanupEmptyChainLocked(targetFunction);
            }
            SetLastErr(ERROR_OUTOFMEMORY, "Stub pool exhausted for callThroughSlot");
            ReleaseSRWLockExclusive(&g_hookLock);
            return FALSE;
        }

        auto node = std::make_unique<HookNode>();
        node->ownerModId = modId;
        node->targetFunction = targetFunction;
        node->detour = hookFunction;
        node->callThroughSlot = callSlot;

        // Initialize callThroughSlot BEFORE publishing node into chain
        void* nextTarget = chain->nodes.empty() ? chain->trampoline : chain->nodes[0]->detour;
        InterlockedExchangePointer(&g_omnilynxStubTargets[callSlot], nextTarget);
        MemoryBarrier();

        chain->nodes.insert(chain->nodes.begin(), std::move(node));
        RelinkChainLocked(chain);

        if (originalFunction) {
            *originalFunction = g_omnilynxStubAddrs[callSlot];
        }
        ReleaseSRWLockExclusive(&g_hookLock);
        return TRUE;
    } catch (...) {
        ReleaseSRWLockExclusive(&g_hookLock);
        SetLastErr(ERROR_GEN_FAILURE, "Exception in OmnilynxRT_SetFunctionHook");
        return FALSE;
    }
}

OMNILYNX_RT_API BOOL WINAPI OmnilynxRT_ApplyHookOperations(const wchar_t* modId) {
    (void)modId;
    try {
        AcquireSRWLockExclusive(&g_hookLock);
        if (!g_mhInitialized) {
            ReleaseSRWLockExclusive(&g_hookLock);
            return TRUE;
        }
        bool allOk = true;
        for (auto& kv : g_chains) {
            HookChain* chain = kv.second.get();
            if (chain->mhCreated && !chain->mhEnabled && !chain->nodes.empty()) {
                MH_STATUS st = MH_EnableHook(chain->targetFunction);
                if (st == MH_OK || st == MH_ERROR_ENABLED) {
                    chain->mhEnabled = true;
                } else {
                    SetLastErr(static_cast<DWORD>(st), "MH_EnableHook failed (%d)", static_cast<int>(st));
                    allOk = false;
                }
            }
        }
        ReleaseSRWLockExclusive(&g_hookLock);
        return allOk ? TRUE : FALSE;
    } catch (...) {
        ReleaseSRWLockExclusive(&g_hookLock);
        return FALSE;
    }
}

OMNILYNX_RT_API BOOL WINAPI OmnilynxRT_RemoveFunctionHook(const wchar_t* modId, void* targetFunction) {
    if (!IsValidModId(modId) || !targetFunction) return FALSE;
    try {
        AcquireSRWLockExclusive(&g_hookLock);
        auto it = g_chains.find(targetFunction);
        if (it == g_chains.end()) {
            ReleaseSRWLockExclusive(&g_hookLock);
            return TRUE;
        }
        HookChain* chain = it->second.get();
        for (size_t i = 0; i < chain->nodes.size(); ++i) {
            if (_wcsicmp(chain->nodes[i]->ownerModId.c_str(), modId) == 0) {
                std::unique_ptr<HookNode> removed = std::move(chain->nodes[i]);
                chain->nodes.erase(chain->nodes.begin() + static_cast<ptrdiff_t>(i));

                void* nextSafe = (i < chain->nodes.size()) ? chain->nodes[i]->detour : chain->trampoline;
                if (chain->nodes.empty()) {
                    // Chain is about to be unhooked; redirect any in-flight callThrough to unhooked targetFunction
                    nextSafe = chain->targetFunction;
                }
                RetireStubSlotLocked(removed->callThroughSlot, nextSafe, GetModuleFromAddress(removed->detour));
                removed->unlinked.store(true, std::memory_order_release);
                RelinkChainLocked(chain);
                break;
            }
        }
        if (chain->nodes.empty()) {
            CleanupEmptyChainLocked(targetFunction);
        }
        ReleaseSRWLockExclusive(&g_hookLock);
        return TRUE;
    } catch (...) {
        ReleaseSRWLockExclusive(&g_hookLock);
        return FALSE;
    }
}

OMNILYNX_RT_API BOOL WINAPI OmnilynxRT_RemoveModHooks(const wchar_t* modId) {
    if (!IsValidModId(modId)) return TRUE;
    try {
        HMODULE modHandle = nullptr;
        AcquireSRWLockExclusive(&g_hookLock);
        auto mit = g_modModules.find(modId);
        if (mit != g_modModules.end()) {
            modHandle = mit->second;
            g_modModules.erase(mit);
        }

        std::vector<void*> emptyTargets;
        for (auto& kv : g_chains) {
            HookChain* chain = kv.second.get();
            bool changed = false;
            for (size_t i = 0; i < chain->nodes.size();) {
                if (_wcsicmp(chain->nodes[i]->ownerModId.c_str(), modId) == 0) {
                    std::unique_ptr<HookNode> removed = std::move(chain->nodes[i]);
                    chain->nodes.erase(chain->nodes.begin() + static_cast<ptrdiff_t>(i));
                    void* nextSafe = (i < chain->nodes.size()) ? chain->nodes[i]->detour : chain->trampoline;
                    if (chain->nodes.empty()) nextSafe = chain->targetFunction;
                    RetireStubSlotLocked(removed->callThroughSlot, nextSafe, GetModuleFromAddress(removed->detour));
                    removed->unlinked.store(true, std::memory_order_release);
                    changed = true;
                } else {
                    ++i;
                }
            }
            if (changed) {
                RelinkChainLocked(chain);
                if (chain->nodes.empty()) {
                    emptyTargets.push_back(kv.first);
                }
            }
        }
        for (void* t : emptyTargets) {
            CleanupEmptyChainLocked(t);
        }
        ReleaseSRWLockExclusive(&g_hookLock);

        // Ensure all CPUs observe unlinked pointers before checking thread stacks
        FlushProcessWriteBuffers();

        if (IsModScopeBusy(modId)) return FALSE;
        if (modHandle && IsModuleInUseImpl(modHandle)) return FALSE;
        return TRUE;
    } catch (...) {
        ReleaseSRWLockExclusive(&g_hookLock);
        return FALSE;
    }
}

OMNILYNX_RT_API BOOL WINAPI OmnilynxRT_IsModuleInUse(HMODULE hMod) {
    return IsModuleInUseImpl(hMod) ? TRUE : FALSE;
}

OMNILYNX_RT_API BOOL WINAPI OmnilynxRT_UnloadModSafe(const wchar_t* modId, HMODULE hMod) {
    if (!IsValidModId(modId) || !hMod) return FALSE;
    try {
        // 1. Mark modId as unloading immediately to block all new hooks, callbacks, and threads
        PFN_OmnilynxModUnloadCallback unloadCb = nullptr;
        AcquireSRWLockExclusive(&g_deferLock);
        g_unloadingMods.insert(modId);
        auto ucit = g_unloadCallbacks.find(modId);
        if (ucit != g_unloadCallbacks.end()) {
            unloadCb = ucit->second;
            g_unloadCallbacks.erase(ucit);
        }
        ReleaseSRWLockExclusive(&g_deferLock);

        // 2. Unregister settings callbacks (waits for any active callback to finish)
        OmnilynxRT_UnregisterSettingsCallback(modId);

        // 3. Notify mod to stop any owned worker threads
        if (unloadCb) {
            try { unloadCb(); } catch (...) {}
        }

        // 4. Unlink all hooks and flush processor write buffers
        BOOL hooksIdle = OmnilynxRT_RemoveModHooks(modId);

        // 5. Verify no tracked worker threads, cooperative scopes, or stack/RIP frames remain
        if (hooksIdle && !HasActiveModThreads(modId) && !IsModScopeBusy(modId) && !IsModuleInUseImpl(hMod)) {
            FreeLibrary(hMod);
            AcquireSRWLockExclusive(&g_deferLock);
            g_unloadingMods.erase(modId);
            ReleaseSRWLockExclusive(&g_deferLock);
            return TRUE;
        }
        EnsureReclaimerStarted();
        AcquireSRWLockExclusive(&g_deferLock);
        g_deferredUnloads.push_back({ modId, hMod });
        if (g_reclaimWakeEvent) SetEvent(g_reclaimWakeEvent);
        ReleaseSRWLockExclusive(&g_deferLock);
        return FALSE; // Deferred safely
    } catch (...) {
        return FALSE;
    }
}

OMNILYNX_RT_API BOOL WINAPI OmnilynxRT_RegisterUnloadCallback(
    const wchar_t* modId,
    PFN_OmnilynxModUnloadCallback callback)
{
    if (g_shuttingDown.load(std::memory_order_acquire) || !IsValidModId(modId) || !callback) return FALSE;
    if (IsModUnloading(modId)) return FALSE;
    try {
        AcquireSRWLockExclusive(&g_deferLock);
        if (g_unloadingMods.find(modId) != g_unloadingMods.end()) {
            ReleaseSRWLockExclusive(&g_deferLock);
            return FALSE;
        }
        g_unloadCallbacks[modId] = callback;
        ReleaseSRWLockExclusive(&g_deferLock);
        return TRUE;
    } catch (...) {
        ReleaseSRWLockExclusive(&g_deferLock);
        return FALSE;
    }
}

OMNILYNX_RT_API BOOL WINAPI OmnilynxRT_CreateModThread(
    const wchar_t* modId,
    LPTHREAD_START_ROUTINE startAddress,
    LPVOID parameter,
    HANDLE* outThreadHandle)
{
    if (g_shuttingDown.load(std::memory_order_acquire) || !IsValidModId(modId) || !startAddress) return FALSE;
    if (IsModUnloading(modId)) return FALSE;
    try {
        AcquireSRWLockExclusive(&g_deferLock);
        if (g_unloadingMods.find(modId) != g_unloadingMods.end()) {
            ReleaseSRWLockExclusive(&g_deferLock);
            return FALSE;
        }
        HANDLE hThread = CreateThread(nullptr, 0, startAddress, parameter, 0, nullptr);
        if (!hThread) {
            ReleaseSRWLockExclusive(&g_deferLock);
            return FALSE;
        }
        if (outThreadHandle) {
            HANDLE dup = nullptr;
            DuplicateHandle(GetCurrentProcess(), hThread, GetCurrentProcess(), &dup, 0, FALSE, DUPLICATE_SAME_ACCESS);
            *outThreadHandle = dup;
        }
        g_modThreads[modId].push_back(hThread);
        ReleaseSRWLockExclusive(&g_deferLock);
        return TRUE;
    } catch (...) {
        ReleaseSRWLockExclusive(&g_deferLock);
        return FALSE;
    }
}

OMNILYNX_RT_API DWORD WINAPI OmnilynxRT_GetActiveHookCount(const wchar_t* modId) {
    if (!IsValidModId(modId)) return 0;
    try {
        DWORD count = 0;
        AcquireSRWLockShared(&g_hookLock);
        for (const auto& kv : g_chains) {
            for (const auto& n : kv.second->nodes) {
                if (_wcsicmp(n->ownerModId.c_str(), modId) == 0) count++;
            }
        }
        ReleaseSRWLockShared(&g_hookLock);
        return count;
    } catch (...) {
        return 0;
    }
}

OMNILYNX_RT_API void WINAPI OmnilynxRT_EnterHookScope(const wchar_t* modId) {
    if (!IsValidModId(modId)) return;
    try {
        AcquireSRWLockExclusive(&g_scopeLock);
        g_modScopes[modId].fetch_add(1, std::memory_order_acq_rel);
        ReleaseSRWLockExclusive(&g_scopeLock);
    } catch (...) {
        ReleaseSRWLockExclusive(&g_scopeLock);
    }
}

OMNILYNX_RT_API void WINAPI OmnilynxRT_LeaveHookScope(const wchar_t* modId) {
    if (!IsValidModId(modId)) return;
    try {
        AcquireSRWLockShared(&g_scopeLock);
        auto it = g_modScopes.find(modId);
        if (it != g_modScopes.end()) {
            uint32_t cur = it->second.load(std::memory_order_acquire);
            while (cur > 0 && !it->second.compare_exchange_weak(cur, cur - 1, std::memory_order_acq_rel)) {}
        }
        ReleaseSRWLockShared(&g_scopeLock);
    } catch (...) {
        ReleaseSRWLockShared(&g_scopeLock);
    }
}

OMNILYNX_RT_API void WINAPI OmnilynxRT_Log(const wchar_t* modId, const wchar_t* message) {
    if (!message) return;
    try {
        OutputDebugStringW(L"[OmnilynxRT] ");
        OutputDebugStringW(message);
        OutputDebugStringW(L"\n");

        wchar_t dir[1024] = {};
        DWORD n = ExpandEnvironmentStringsW(L"%LOCALAPPDATA%\\Omnilynx", dir, 1024);
        if (n == 0 || n >= 1024) return;

        AcquireSRWLockExclusive(&g_logLock);
        CreateDirectoryW(dir, nullptr);
        std::wstring logPath = std::wstring(dir) + L"\\runtime_trace.log";

        WIN32_FILE_ATTRIBUTE_DATA fad{};
        if (GetFileAttributesExW(logPath.c_str(), GetFileExInfoStandard, &fad)) {
            if (fad.nFileSizeHigh > 0 || fad.nFileSizeLow > 2 * 1024 * 1024) {
                std::wstring prev = logPath + L".1";
                MoveFileExW(logPath.c_str(), prev.c_str(), MOVEFILE_REPLACE_EXISTING);
            }
        }

        HANDLE hFile = CreateFileW(
            logPath.c_str(), FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE,
            nullptr, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (hFile != INVALID_HANDLE_VALUE) {
            SYSTEMTIME st{};
            GetLocalTime(&st);
            char line[1536] = {};
            int len = snprintf(
                line, sizeof(line),
                "[%04u-%02u-%02u %02u:%02u:%02u.%03u][PID:%lu][%ls] %ls\r\n",
                st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond, st.wMilliseconds,
                static_cast<unsigned long>(GetCurrentProcessId()),
                modId ? modId : L"mod", message);
            if (len > 0) {
                DWORD w = 0;
                WriteFile(hFile, line, static_cast<DWORD>(len < 1536 ? len : 1535), &w, nullptr);
            }
            CloseHandle(hFile);
        }
        ReleaseSRWLockExclusive(&g_logLock);
    } catch (...) {
        ReleaseSRWLockExclusive(&g_logLock);
    }
}

OMNILYNX_RT_API int WINAPI OmnilynxRT_GetIntSetting(const wchar_t* modId, const wchar_t* valueName, int defaultValue) {
    if (!IsValidModId(modId) || !valueName) return defaultValue;
    try {
        std::wstring ini = GetPerModIniPath(modId);
        if (ini.empty()) return defaultValue;
        return static_cast<int>(GetPrivateProfileIntW(L"Settings", valueName, defaultValue, ini.c_str()));
    } catch (...) {
        return defaultValue;
    }
}

OMNILYNX_RT_API PCWSTR WINAPI OmnilynxRT_GetStringSetting(const wchar_t* modId, const wchar_t* valueName) {
    if (!IsValidModId(modId) || !valueName) return nullptr;
    try {
        std::wstring ini = GetPerModIniPath(modId);
        if (ini.empty()) return nullptr;
        auto* buf = static_cast<wchar_t*>(malloc(1024 * sizeof(wchar_t)));
        if (!buf) return nullptr;
        GetPrivateProfileStringW(L"Settings", valueName, L"", buf, 1024, ini.c_str());
        return buf;
    } catch (...) {
        return nullptr;
    }
}

OMNILYNX_RT_API void WINAPI OmnilynxRT_FreeStringSetting(PCWSTR str) {
    if (str) free(const_cast<wchar_t*>(str));
}

OMNILYNX_RT_API BOOL WINAPI OmnilynxRT_SetIntSetting(const wchar_t* modId, const wchar_t* valueName, int value) {
    if (!IsValidModId(modId) || !valueName) return FALSE;
    try {
        std::wstring ini = GetPerModIniPath(modId);
        if (ini.empty()) return FALSE;
        wchar_t buf[32] = {};
        _snwprintf_s(buf, 32, _TRUNCATE, L"%d", value);
        return WritePrivateProfileStringW(L"Settings", valueName, buf, ini.c_str());
    } catch (...) {
        return FALSE;
    }
}

OMNILYNX_RT_API BOOL WINAPI OmnilynxRT_SetStringSetting(const wchar_t* modId, const wchar_t* valueName, PCWSTR value) {
    if (!IsValidModId(modId) || !valueName) return FALSE;
    try {
        std::wstring ini = GetPerModIniPath(modId);
        if (ini.empty()) return FALSE;
        return WritePrivateProfileStringW(L"Settings", valueName, value ? value : L"", ini.c_str());
    } catch (...) {
        return FALSE;
    }
}

OMNILYNX_RT_API BOOL WINAPI OmnilynxRT_RegisterSettingsCallback(const wchar_t* modId, PFN_OmnilynxSettingsChanged callback) {
    if (g_shuttingDown.load(std::memory_order_acquire)) return FALSE;
    if (!IsValidModId(modId) || !callback || IsModUnloading(modId)) return FALSE;
    try {
        std::wstring evtName = L"Local\\Omnilynx_Settings_" + std::to_wstring(GetCurrentProcessId()) + L"_" + modId;
        HANDLE hEvt = CreateEventW(nullptr, FALSE, FALSE, evtName.c_str());
        if (!hEvt) return FALSE;

        AcquireSRWLockExclusive(&g_settingsLock);
        EnsureWatcherStartedLocked();
        for (const auto& l : g_listeners) {
            if (_wcsicmp(l->modId.c_str(), modId) == 0 && !l->removed) {
                l->callback = callback;
                CloseHandle(hEvt);
                ReleaseSRWLockExclusive(&g_settingsLock);
                return TRUE;
            }
        }
        auto item = std::make_unique<SettingsListener>();
        item->modId = modId;
        item->hEvent = hEvt;
        item->callback = callback;
        g_listeners.push_back(std::move(item));
        if (g_watcherWakeEvent) SetEvent(g_watcherWakeEvent);
        ReleaseSRWLockExclusive(&g_settingsLock);
        return TRUE;
    } catch (...) {
        ReleaseSRWLockExclusive(&g_settingsLock);
        return FALSE;
    }
}

OMNILYNX_RT_API void WINAPI OmnilynxRT_UnregisterSettingsCallback(const wchar_t* modId) {
    if (!IsValidModId(modId)) return;
    try {
        SettingsListener* inFlight = nullptr;
        HANDLE toClose = nullptr;
        const bool isSelf = (GetCurrentThreadId() == g_watcherThreadId.load(std::memory_order_acquire));

        AcquireSRWLockExclusive(&g_settingsLock);
        for (size_t i = 0; i < g_listeners.size(); ++i) {
            if (_wcsicmp(g_listeners[i]->modId.c_str(), modId) == 0 && !g_listeners[i]->removed) {
                g_listeners[i]->callback = nullptr;
                g_listeners[i]->removed = true;
                if (g_listeners[i]->inCallback.load(std::memory_order_acquire)) {
                    inFlight = g_listeners[i].get();
                } else {
                    toClose = g_listeners[i]->hEvent;
                    g_listeners[i]->hEvent = nullptr;
                    g_listeners.erase(g_listeners.begin() + static_cast<ptrdiff_t>(i));
                }
                break;
            }
        }
        if (g_watcherWakeEvent) SetEvent(g_watcherWakeEvent);
        ReleaseSRWLockExclusive(&g_settingsLock);

        if (toClose) CloseHandle(toClose);

        // If called from another thread while callback is executing, wait until callback finishes
        // (never spin-wait if called from inside the callback itself — SettingsWatcherProc cleans up!)
        if (inFlight && !isSelf) {
            while (inFlight->inCallback.load(std::memory_order_acquire)) {
                SwitchToThread();
            }
            HANDLE lateClose = nullptr;
            AcquireSRWLockExclusive(&g_settingsLock);
            for (size_t i = 0; i < g_listeners.size(); ++i) {
                if (g_listeners[i].get() == inFlight) {
                    lateClose = g_listeners[i]->hEvent;
                    g_listeners[i]->hEvent = nullptr;
                    g_listeners.erase(g_listeners.begin() + static_cast<ptrdiff_t>(i));
                    break;
                }
            }
            ReleaseSRWLockExclusive(&g_settingsLock);
            if (lateClose) CloseHandle(lateClose);
        }
    } catch (...) {
        ReleaseSRWLockExclusive(&g_settingsLock);
    }
}

OMNILYNX_RT_API DWORD WINAPI OmnilynxRT_GetLastError(char* outBuf, size_t bufChars) {
    AcquireSRWLockShared(&g_errLock);
    DWORD code = g_lastErrorCode;
    if (outBuf && bufChars > 0) {
        strncpy_s(outBuf, bufChars, g_lastErrorMsg, _TRUNCATE);
    }
    ReleaseSRWLockShared(&g_errLock);
    return code;
}

OMNILYNX_RT_API void WINAPI OmnilynxRT_Shutdown(void) {
    if (g_shuttingDown.exchange(true, std::memory_order_acq_rel)) {
        return;
    }

    // 1. Stop settings watcher outside Loader Lock
    g_watcherStop.store(true, std::memory_order_release);
    if (g_watcherWakeEvent) SetEvent(g_watcherWakeEvent);
    if (g_watcherThread) {
        if (GetThreadId(g_watcherThread) != GetCurrentThreadId()) {
            WaitForSingleObject(g_watcherThread, 3000);
        }
        CloseHandle(g_watcherThread);
        g_watcherThread = nullptr;
    }
    if (g_watcherWakeEvent) {
        CloseHandle(g_watcherWakeEvent);
        g_watcherWakeEvent = nullptr;
    }

    // 2. Stop deferred unload reclaimer outside Loader Lock
    g_reclaimStop.store(true, std::memory_order_release);
    if (g_reclaimWakeEvent) SetEvent(g_reclaimWakeEvent);
    if (g_reclaimThread) {
        if (GetThreadId(g_reclaimThread) != GetCurrentThreadId()) {
            WaitForSingleObject(g_reclaimThread, 3000);
        }
        CloseHandle(g_reclaimThread);
        g_reclaimThread = nullptr;
    }
    if (g_reclaimWakeEvent) {
        CloseHandle(g_reclaimWakeEvent);
        g_reclaimWakeEvent = nullptr;
    }

    // 3. Remove all remaining hooks and uninitialize MinHook cleanly
    AcquireSRWLockExclusive(&g_hookLock);
    std::vector<void*> targets;
    for (const auto& kv : g_chains) targets.push_back(kv.first);
    for (void* t : targets) {
        auto it = g_chains.find(t);
        if (it != g_chains.end()) {
            it->second->nodes.clear();
            CleanupEmptyChainLocked(t);
        }
    }
    if (g_mhInitialized) {
        MH_DisableHook(MH_ALL_HOOKS);
        MH_Uninitialize();
        g_mhInitialized = false;
    }
    ReleaseSRWLockExclusive(&g_hookLock);
}

} // extern "C"

BOOL APIENTRY DllMain(HMODULE hModule, DWORD ul_reason_for_call, LPVOID lpReserved) {
    switch (ul_reason_for_call) {
        case DLL_PROCESS_ATTACH:
            DisableThreadLibraryCalls(hModule);
            break;
        case DLL_PROCESS_DETACH:
            // Never WaitForSingleObject or block on threads inside DllMain (Loader Lock)!
            g_shuttingDown.store(true, std::memory_order_release);
            g_watcherStop.store(true, std::memory_order_release);
            g_reclaimStop.store(true, std::memory_order_release);
            if (g_watcherWakeEvent) SetEvent(g_watcherWakeEvent);
            if (g_reclaimWakeEvent) SetEvent(g_reclaimWakeEvent);
            if (lpReserved == nullptr && g_mhInitialized) {
                MH_DisableHook(MH_ALL_HOOKS);
            }
            break;
    }
    return TRUE;
}
