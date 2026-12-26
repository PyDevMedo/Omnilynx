#pragma once

#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0A00
#endif
#ifndef WINVER
#define WINVER 0x0A00
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <windows.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

#ifdef OMNILYNX_RUNTIME_EXPORTS
#define OMNILYNX_RT_API __declspec(dllexport)
#else
#define OMNILYNX_RT_API __declspec(dllimport)
#endif

typedef void (CALLBACK* PFN_OmnilynxSettingsChanged)(void);
typedef void (CALLBACK* PFN_OmnilynxModUnloadCallback)(void);

// Hook management (pure C ABI, FF 25 indirect-jump chaining)
OMNILYNX_RT_API BOOL WINAPI OmnilynxRT_SetFunctionHook(
    const wchar_t* modId,
    void* targetFunction,
    void* hookFunction,
    void** originalFunction);

OMNILYNX_RT_API BOOL WINAPI OmnilynxRT_RemoveFunctionHook(
    const wchar_t* modId,
    void* targetFunction);

OMNILYNX_RT_API BOOL WINAPI OmnilynxRT_ApplyHookOperations(
    const wchar_t* modId);

// Unlinks all hooks owned by modId. Returns TRUE if safe to unload immediately,
// or FALSE if any thread is still executing inside modId or a cooperative scope is active.
OMNILYNX_RT_API BOOL WINAPI OmnilynxRT_RemoveModHooks(
    const wchar_t* modId);

// Checks if any thread in the current process is executing inside hMod (RIP or stack return address)
OMNILYNX_RT_API BOOL WINAPI OmnilynxRT_IsModuleInUse(
    HMODULE hMod);

// Unlinks modId hooks and either frees hMod immediately (if idle) or schedules
// background deferred FreeLibrary once all threads exit hMod's code range.
OMNILYNX_RT_API BOOL WINAPI OmnilynxRT_UnloadModSafe(
    const wchar_t* modId,
    HMODULE hMod);

OMNILYNX_RT_API DWORD WINAPI OmnilynxRT_GetActiveHookCount(
    const wchar_t* modId);

// Explicit runtime shutdown (must be called outside DllMain / Loader Lock)
OMNILYNX_RT_API void WINAPI OmnilynxRT_Shutdown(void);

// Optional cooperative execution scope for long-running/blocking detours
OMNILYNX_RT_API void WINAPI OmnilynxRT_EnterHookScope(const wchar_t* modId);
OMNILYNX_RT_API void WINAPI OmnilynxRT_LeaveHookScope(const wchar_t* modId);

// Size-rotated thread-safe logging
OMNILYNX_RT_API void WINAPI OmnilynxRT_Log(
    const wchar_t* modId,
    const wchar_t* message);

// Per-mod isolated settings (Config/settings/<modId>.ini with legacy fallback)
OMNILYNX_RT_API int WINAPI OmnilynxRT_GetIntSetting(
    const wchar_t* modId,
    const wchar_t* valueName,
    int defaultValue);

OMNILYNX_RT_API PCWSTR WINAPI OmnilynxRT_GetStringSetting(
    const wchar_t* modId,
    const wchar_t* valueName);

OMNILYNX_RT_API void WINAPI OmnilynxRT_FreeStringSetting(PCWSTR str);

OMNILYNX_RT_API BOOL WINAPI OmnilynxRT_SetIntSetting(
    const wchar_t* modId,
    const wchar_t* valueName,
    int value);

OMNILYNX_RT_API BOOL WINAPI OmnilynxRT_SetStringSetting(
    const wchar_t* modId,
    const wchar_t* valueName,
    PCWSTR value);

// Live Wh_ModSettingsChanged event watcher (shared WaitForMultipleObjects thread)
OMNILYNX_RT_API BOOL WINAPI OmnilynxRT_RegisterSettingsCallback(
    const wchar_t* modId,
    PFN_OmnilynxSettingsChanged callback);

OMNILYNX_RT_API void WINAPI OmnilynxRT_UnregisterSettingsCallback(
    const wchar_t* modId);

// Explicit mod-owned worker thread & shutdown callback lifecycle
OMNILYNX_RT_API BOOL WINAPI OmnilynxRT_RegisterUnloadCallback(
    const wchar_t* modId,
    PFN_OmnilynxModUnloadCallback callback);

OMNILYNX_RT_API BOOL WINAPI OmnilynxRT_CreateModThread(
    const wchar_t* modId,
    LPTHREAD_START_ROUTINE startAddress,
    LPVOID parameter,
    HANDLE* outThreadHandle);

// Diagnostics
OMNILYNX_RT_API DWORD WINAPI OmnilynxRT_GetLastError(
    char* outBuf,
    size_t bufChars);

#ifdef __cplusplus
}
#endif
