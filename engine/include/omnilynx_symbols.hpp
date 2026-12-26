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
#ifdef OMNILYNX_OUT_OF_PROC_SYMBOLS
#include <aclapi.h>
#include <sddl.h>
#include <winhttp.h>
#endif
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <cwchar>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

namespace omnilynx::symbols {

struct CodeViewInfo {
    bool valid = false;
    GUID guid{};
    DWORD age = 0;
    std::wstring pdbName;
    std::wstring symId; // <32-hex-GUID><age-hex>
};

struct RawCvPdb70 {
    DWORD cvSignature; // 'RSDS' = 0x53445352
    GUID signature;
    DWORD age;
    char pdbFileName[1];
};

inline void GrantAppPackagesRead(const std::wstring& path) noexcept {
#ifdef OMNILYNX_OUT_OF_PROC_SYMBOLS
    PSID appPkgSid = nullptr;
    if (!ConvertStringSidToSidW(L"S-1-15-2-1", &appPkgSid)) return;

    PACL oldDacl = nullptr;
    PSECURITY_DESCRIPTOR sd = nullptr;
    if (GetNamedSecurityInfoW(
            path.c_str(), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
            nullptr, nullptr, &oldDacl, nullptr, &sd) == ERROR_SUCCESS) {
        EXPLICIT_ACCESSW ea{};
        ea.grfAccessPermissions = GENERIC_READ | GENERIC_EXECUTE;
        ea.grfAccessMode = GRANT_ACCESS;
        ea.grfInheritance = SUB_CONTAINERS_AND_OBJECTS_INHERIT;
        ea.Trustee.TrusteeForm = TRUSTEE_IS_SID;
        ea.Trustee.TrusteeType = TRUSTEE_IS_WELL_KNOWN_GROUP;
        ea.Trustee.ptstrName = reinterpret_cast<LPWSTR>(appPkgSid);

        PACL newDacl = nullptr;
        if (SetEntriesInAclW(1, &ea, oldDacl, &newDacl) == ERROR_SUCCESS && newDacl) {
            SetNamedSecurityInfoW(
                const_cast<LPWSTR>(path.c_str()), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION,
                nullptr, nullptr, newDacl, nullptr);
            LocalFree(newDacl);
        }
        if (sd) LocalFree(sd);
    }
    LocalFree(appPkgSid);
#else
    (void)path;
#endif
}

inline std::wstring GetSymbolsRootDir(bool createIfMissing = true) {
    wchar_t envBuf[1024] = {};
    DWORD envLen = GetEnvironmentVariableW(L"OMNILYNX_SYMBOLS_DIR", envBuf, 1024);
    if (envLen > 0 && envLen < 1024) {
        if (createIfMissing) CreateDirectoryW(envBuf, nullptr);
        return std::wstring(envBuf);
    }

    wchar_t localApp[1024] = {};
    DWORD n = ExpandEnvironmentStringsW(L"%LOCALAPPDATA%\\Omnilynx", localApp, 1024);
    if (n > 0 && n < 1024) {
        // Detect AppContainer isolated path (%LOCALAPPDATA%\Packages\...\AC)
        std::wstring base(localApp);
        if (base.find(L"\\Packages\\") != std::wstring::npos &&
            base.find(L"\\AC") != std::wstring::npos) {
            // Fall back to shared ProgramData cache if accessible from AppContainer
            std::wstring progData = L"C:\\ProgramData\\Omnilynx\\symbols";
            if (GetFileAttributesW(progData.c_str()) != INVALID_FILE_ATTRIBUTES) {
                return progData;
            }
        }
        if (createIfMissing) CreateDirectoryW(base.c_str(), nullptr);
        std::wstring symDir = base + L"\\symbols";
        if (createIfMissing) CreateDirectoryW(symDir.c_str(), nullptr);
        return symDir;
    }
    return L".\\symbols";
}

inline std::wstring FormatSymId(const GUID& g, DWORD age) {
    wchar_t buf[64] = {};
    _snwprintf_s(
        buf, 64, _TRUNCATE,
        L"%08lX%04X%04X%02X%02X%02X%02X%02X%02X%02X%02X%lx",
        static_cast<unsigned long>(g.Data1),
        static_cast<unsigned>(g.Data2),
        static_cast<unsigned>(g.Data3),
        g.Data4[0], g.Data4[1], g.Data4[2], g.Data4[3],
        g.Data4[4], g.Data4[5], g.Data4[6], g.Data4[7],
        static_cast<unsigned long>(age));
    return std::wstring(buf);
}

inline CodeViewInfo ParseCodeViewRecord(const uint8_t* data, size_t maxBytes) {
    CodeViewInfo out;
    if (!data || maxBytes < sizeof(RawCvPdb70)) return out;
    const auto* cv = reinterpret_cast<const RawCvPdb70*>(data);
    if (cv->cvSignature != 0x53445352u) return out; // 'RSDS'

    size_t maxName = maxBytes - offsetof(RawCvPdb70, pdbFileName);
    size_t nameLen = 0;
    while (nameLen < maxName && cv->pdbFileName[nameLen] != '\0') {
        ++nameLen;
    }
    if (nameLen == 0 || nameLen >= maxName) return out;

    const char* pdbAnsi = cv->pdbFileName;
    const char* slash = strrchr(pdbAnsi, '\\');
    if (slash) pdbAnsi = slash + 1;
    const char* fslash = strrchr(pdbAnsi, '/');
    if (fslash) pdbAnsi = fslash + 1;

    wchar_t pdbW[260] = {};
    int conv = MultiByteToWideChar(CP_UTF8, 0, pdbAnsi, -1, pdbW, 260);
    if (conv <= 1 || !pdbW[0]) return out;

    out.valid = true;
    out.guid = cv->signature;
    out.age = cv->age;
    out.pdbName = pdbW;
    out.symId = FormatSymId(cv->signature, cv->age);
    return out;
}

inline CodeViewInfo ReadCodeViewFromMemory(HMODULE hModule) noexcept {
    CodeViewInfo out;
    if (!hModule) return out;

    const auto* base = reinterpret_cast<const uint8_t*>(hModule);
    const auto* dos = reinterpret_cast<const IMAGE_DOS_HEADER*>(base);
    if (dos->e_magic != IMAGE_DOS_SIGNATURE) return out;
    const auto* nt = reinterpret_cast<const IMAGE_NT_HEADERS*>(base + dos->e_lfanew);
    if (nt->Signature != IMAGE_NT_SIGNATURE) return out;

    IMAGE_DATA_DIRECTORY dir{};
    if (nt->OptionalHeader.Magic == IMAGE_NT_OPTIONAL_HDR64_MAGIC) {
        const auto* nt64 = reinterpret_cast<const IMAGE_NT_HEADERS64*>(nt);
        dir = nt64->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_DEBUG];
    } else if (nt->OptionalHeader.Magic == IMAGE_NT_OPTIONAL_HDR32_MAGIC) {
        const auto* nt32 = reinterpret_cast<const IMAGE_NT_HEADERS32*>(nt);
        dir = nt32->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_DEBUG];
    } else {
        return out;
    }

    if (dir.VirtualAddress == 0 || dir.Size < sizeof(IMAGE_DEBUG_DIRECTORY)) return out;
    const size_t count = dir.Size / sizeof(IMAGE_DEBUG_DIRECTORY);
    const auto* dbg = reinterpret_cast<const IMAGE_DEBUG_DIRECTORY*>(base + dir.VirtualAddress);

    for (size_t i = 0; i < count; ++i) {
        if (dbg[i].Type == IMAGE_DEBUG_TYPE_CODEVIEW &&
            dbg[i].AddressOfRawData != 0 &&
            dbg[i].SizeOfData >= sizeof(RawCvPdb70)) {
            out = ParseCodeViewRecord(base + dbg[i].AddressOfRawData, dbg[i].SizeOfData);
            if (out.valid) return out;
        }
    }
    return out;
}

inline DWORD RvaToFileOffset(const uint8_t* fileBase, size_t fileSize, DWORD rva) noexcept {
    const auto* dos = reinterpret_cast<const IMAGE_DOS_HEADER*>(fileBase);
    const auto* nt = reinterpret_cast<const IMAGE_NT_HEADERS*>(fileBase + dos->e_lfanew);
    const WORD numSections = nt->FileHeader.NumberOfSections;
    const IMAGE_SECTION_HEADER* sec = IMAGE_FIRST_SECTION(nt);
    for (WORD i = 0; i < numSections; ++i) {
        DWORD vaStart = sec[i].VirtualAddress;
        DWORD vaSize = sec[i].Misc.VirtualSize > sec[i].SizeOfRawData
            ? sec[i].Misc.VirtualSize
            : sec[i].SizeOfRawData;
        if (rva >= vaStart && rva < vaStart + vaSize) {
            DWORD off = sec[i].PointerToRawData + (rva - vaStart);
            return (off < fileSize) ? off : 0;
        }
    }
    return 0;
}

inline CodeViewInfo ReadCodeViewFromFile(const wchar_t* pePath) {
    CodeViewInfo out;
    if (!pePath || !pePath[0]) return out;

    HANDLE hFile = CreateFileW(pePath, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (hFile == INVALID_HANDLE_VALUE) return out;

    HANDLE hMap = CreateFileMappingW(hFile, nullptr, PAGE_READONLY, 0, 0, nullptr);
    if (!hMap) {
        CloseHandle(hFile);
        return out;
    }

    LARGE_INTEGER sz{};
    GetFileSizeEx(hFile, &sz);
    const size_t fileSize = static_cast<size_t>(sz.QuadPart);
    const auto* base = static_cast<const uint8_t*>(MapViewOfFile(hMap, FILE_MAP_READ, 0, 0, 0));
    if (base && fileSize > sizeof(IMAGE_DOS_HEADER)) {
        const auto* dos = reinterpret_cast<const IMAGE_DOS_HEADER*>(base);
        if (dos->e_magic == IMAGE_DOS_SIGNATURE &&
            dos->e_lfanew > 0 &&
            static_cast<size_t>(dos->e_lfanew) + sizeof(IMAGE_NT_HEADERS32) < fileSize) {
            const auto* nt = reinterpret_cast<const IMAGE_NT_HEADERS*>(base + dos->e_lfanew);
            if (nt->Signature == IMAGE_NT_SIGNATURE) {
                IMAGE_DATA_DIRECTORY dir{};
                if (nt->OptionalHeader.Magic == IMAGE_NT_OPTIONAL_HDR64_MAGIC) {
                    const auto* nt64 = reinterpret_cast<const IMAGE_NT_HEADERS64*>(nt);
                    dir = nt64->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_DEBUG];
                } else if (nt->OptionalHeader.Magic == IMAGE_NT_OPTIONAL_HDR32_MAGIC) {
                    const auto* nt32 = reinterpret_cast<const IMAGE_NT_HEADERS32*>(nt);
                    dir = nt32->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_DEBUG];
                }
                if (dir.VirtualAddress != 0 && dir.Size >= sizeof(IMAGE_DEBUG_DIRECTORY)) {
                    DWORD dbgOff = RvaToFileOffset(base, fileSize, dir.VirtualAddress);
                    if (dbgOff != 0 && dbgOff + dir.Size <= fileSize) {
                        const size_t count = dir.Size / sizeof(IMAGE_DEBUG_DIRECTORY);
                        const auto* dbg = reinterpret_cast<const IMAGE_DEBUG_DIRECTORY*>(base + dbgOff);
                        for (size_t i = 0; i < count; ++i) {
                            if (dbg[i].Type == IMAGE_DEBUG_TYPE_CODEVIEW &&
                                dbg[i].PointerToRawData != 0 &&
                                dbg[i].PointerToRawData + dbg[i].SizeOfData <= fileSize) {
                                out = ParseCodeViewRecord(base + dbg[i].PointerToRawData, dbg[i].SizeOfData);
                                if (out.valid) break;
                            }
                        }
                    }
                }
            }
        }
    }

    if (base) UnmapViewOfFile(base);
    CloseHandle(hMap);
    CloseHandle(hFile);
    return out;
}

inline std::wstring GetLocalPdbPath(const CodeViewInfo& cv, bool createDirs = false) {
    if (!cv.valid) return {};
    std::wstring symRoot = GetSymbolsRootDir(createDirs);
    std::wstring sub1 = symRoot + L"\\" + cv.pdbName;
    std::wstring sub2 = sub1 + L"\\" + cv.symId;
    if (createDirs) {
        CreateDirectoryW(sub1.c_str(), nullptr);
        CreateDirectoryW(sub2.c_str(), nullptr);
    }
    return sub2 + L"\\" + cv.pdbName;
}

inline std::wstring GetRvaCacheFilePath(const CodeViewInfo& cv, bool createDirs = false) {
    if (!cv.valid) return {};
    std::wstring symRoot = GetSymbolsRootDir(createDirs);
    std::wstring cacheDir = symRoot + L"\\rva_cache";
    if (createDirs) {
        CreateDirectoryW(cacheDir.c_str(), nullptr);
    }
    return cacheDir + L"\\" + cv.pdbName + L"_" + cv.symId + L".tsv";
}

inline std::string EscapeTsvField(const std::wstring& ws) {
    if (ws.empty()) return {};
    int needed = WideCharToMultiByte(CP_UTF8, 0, ws.c_str(), static_cast<int>(ws.size()), nullptr, 0, nullptr, nullptr);
    if (needed <= 0) return {};
    std::string utf8(static_cast<size_t>(needed), '\0');
    WideCharToMultiByte(CP_UTF8, 0, ws.c_str(), static_cast<int>(ws.size()), utf8.data(), needed, nullptr, nullptr);

    std::string out;
    out.reserve(utf8.size() + 8);
    for (char c : utf8) {
        if (c == '\\') out += "\\\\";
        else if (c == '\t') out += "\\t";
        else if (c == '\r') out += "\\r";
        else if (c == '\n') out += "\\n";
        else out.push_back(c);
    }
    return out;
}

inline std::wstring UnescapeTsvField(const std::string& s) {
    std::string raw;
    raw.reserve(s.size());
    for (size_t i = 0; i < s.size(); ++i) {
        if (s[i] == '\\' && i + 1 < s.size()) {
            char n = s[++i];
            if (n == '\\') raw.push_back('\\');
            else if (n == 't') raw.push_back('\t');
            else if (n == 'r') raw.push_back('\r');
            else if (n == 'n') raw.push_back('\n');
            else raw.push_back(n);
        } else {
            raw.push_back(s[i]);
        }
    }
    if (raw.empty()) return {};
    int needed = MultiByteToWideChar(CP_UTF8, 0, raw.c_str(), static_cast<int>(raw.size()), nullptr, 0);
    if (needed <= 0) return {};
    std::wstring ws(static_cast<size_t>(needed), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, raw.c_str(), static_cast<int>(raw.size()), ws.data(), needed);
    return ws;
}

inline bool LoadRvaCache(const CodeViewInfo& cv, std::unordered_map<std::wstring, uintptr_t>& outMap) {
    outMap.clear();
    std::wstring path = GetRvaCacheFilePath(cv, false);
    if (path.empty()) return false;

    HANDLE hFile = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (hFile == INVALID_HANDLE_VALUE) return false;

    LARGE_INTEGER sz{};
    if (!GetFileSizeEx(hFile, &sz) || sz.QuadPart <= 0 || sz.QuadPart > 16 * 1024 * 1024) {
        CloseHandle(hFile);
        return false;
    }

    std::string content(static_cast<size_t>(sz.QuadPart), '\0');
    DWORD readBytes = 0;
    BOOL ok = ReadFile(hFile, content.data(), static_cast<DWORD>(sz.QuadPart), &readBytes, nullptr);
    CloseHandle(hFile);
    if (!ok || readBytes == 0) return false;
    content.resize(readBytes);

    size_t pos = 0;
    while (pos < content.size()) {
        size_t eol = content.find('\n', pos);
        if (eol == std::string::npos) eol = content.size();
        std::string line = content.substr(pos, eol - pos);
        if (!line.empty() && line.back() == '\r') line.pop_back();
        pos = eol + 1;

        size_t tab = line.find('\t');
        if (tab == std::string::npos || tab == 0) continue;
        std::string rvaStr = line.substr(0, tab);
        std::string symEsc = line.substr(tab + 1);
        uintptr_t rva = static_cast<uintptr_t>(strtoull(rvaStr.c_str(), nullptr, 16));
        if (rva > 0) {
            std::wstring symW = UnescapeTsvField(symEsc);
            if (!symW.empty()) {
                outMap[symW] = rva;
            }
        }
    }
    return !outMap.empty();
}

inline bool SaveRvaCache(const CodeViewInfo& cv, const std::unordered_map<std::wstring, uintptr_t>& entries) {
    if (!cv.valid || entries.empty()) return false;
    std::wstring path = GetRvaCacheFilePath(cv, true);
    std::wstring tmpPath = path + L".tmp";

    std::string buf;
    buf.reserve(entries.size() * 96);
    for (const auto& kv : entries) {
        if (kv.second == 0 || kv.first.empty()) continue;
        char rvaHex[32] = {};
        snprintf(rvaHex, sizeof(rvaHex), "%llx", static_cast<unsigned long long>(kv.second));
        buf += rvaHex;
        buf.push_back('\t');
        buf += EscapeTsvField(kv.first);
        buf.push_back('\n');
    }
    if (buf.empty()) return false;

    HANDLE hFile = CreateFileW(tmpPath.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (hFile == INVALID_HANDLE_VALUE) return false;
    DWORD written = 0;
    BOOL ok = WriteFile(hFile, buf.data(), static_cast<DWORD>(buf.size()), &written, nullptr);
    CloseHandle(hFile);
    if (!ok || written != buf.size()) {
        DeleteFileW(tmpPath.c_str());
        return false;
    }
    if (!MoveFileExW(tmpPath.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
        DeleteFileW(tmpPath.c_str());
        return false;
    }
    GrantAppPackagesRead(path);
    return true;
}

#ifdef OMNILYNX_OUT_OF_PROC_SYMBOLS
// Out-of-process HTTP download to file (with proxy + redirects + atomic write)
inline bool DownloadUrlToFileWinHttp(const wchar_t* url, const wchar_t* destPath, DWORD timeoutMs = 30000) {
    if (!url || !destPath) return false;

    URL_COMPONENTSW uc{};
    uc.dwStructSize = sizeof(uc);
    wchar_t host[256] = {};
    wchar_t pathBuf[2048] = {};
    uc.lpszHostName = host;
    uc.dwHostNameLength = 256;
    uc.lpszUrlPath = pathBuf;
    uc.dwUrlPathLength = 2048;
    if (!WinHttpCrackUrl(url, 0, 0, &uc)) return false;

    HINTERNET hSession = WinHttpOpen(
        L"Omnilynx-SymbolResolver/2.0",
        WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
        WINHTTP_NO_PROXY_NAME,
        WINHTTP_NO_PROXY_BYPASS,
        0);
    if (!hSession) return false;
    WinHttpSetTimeouts(hSession, timeoutMs, timeoutMs, timeoutMs, timeoutMs);

    HINTERNET hConnect = WinHttpConnect(hSession, host, uc.nPort, 0);
    if (!hConnect) {
        WinHttpCloseHandle(hSession);
        return false;
    }
    DWORD flags = (uc.nScheme == INTERNET_SCHEME_HTTPS) ? WINHTTP_FLAG_SECURE : 0;
    HINTERNET hReq = WinHttpOpenRequest(hConnect, L"GET", pathBuf[0] ? pathBuf : L"/", nullptr, WINHTTP_NO_REFERER, WINHTTP_DEFAULT_ACCEPT_TYPES, flags);
    if (!hReq) {
        WinHttpCloseHandle(hConnect);
        WinHttpCloseHandle(hSession);
        return false;
    }

    DWORD redirPolicy = WINHTTP_OPTION_REDIRECT_POLICY_ALWAYS;
    WinHttpSetOption(hReq, WINHTTP_OPTION_REDIRECT_POLICY, &redirPolicy, sizeof(redirPolicy));

    bool ok = false;
    if (WinHttpSendRequest(hReq, WINHTTP_NO_ADDITIONAL_HEADERS, 0, WINHTTP_NO_REQUEST_DATA, 0, 0, 0) &&
        WinHttpReceiveResponse(hReq, nullptr)) {
        DWORD status = 0;
        DWORD scSize = sizeof(status);
        WinHttpQueryHeaders(hReq, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_HEADER_NAME_BY_INDEX, &status, &scSize, WINHTTP_NO_HEADER_INDEX);
        if (status >= 200 && status < 300) {
            std::wstring tmpPath = std::wstring(destPath) + L".tmp";
            HANDLE hf = CreateFileW(tmpPath.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
            if (hf != INVALID_HANDLE_VALUE) {
                char chunk[32768];
                DWORD readBytes = 0;
                DWORD totalWritten = 0;
                bool writeErr = false;
                while (WinHttpReadData(hReq, chunk, sizeof(chunk), &readBytes) && readBytes > 0) {
                    DWORD w = 0;
                    if (!WriteFile(hf, chunk, readBytes, &w, nullptr) || w != readBytes) {
                        writeErr = true;
                        break;
                    }
                    totalWritten += w;
                }
                CloseHandle(hf);
                if (!writeErr && totalWritten > 0 &&
                    MoveFileExW(tmpPath.c_str(), destPath, MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)) {
                    GrantAppPackagesRead(destPath);
                    ok = true;
                } else {
                    DeleteFileW(tmpPath.c_str());
                }
            }
        }
    }

    WinHttpCloseHandle(hReq);
    WinHttpCloseHandle(hConnect);
    WinHttpCloseHandle(hSession);
    return ok;
}

inline bool EnsureLocalPdbOutOfProcess(const CodeViewInfo& cv, PCWSTR customServer = nullptr) {
    if (!cv.valid) return false;
    std::wstring localPdb = GetLocalPdbPath(cv, true);
    if (GetFileAttributesW(localPdb.c_str()) != INVALID_FILE_ATTRIBUTES) {
        return true;
    }

    PCWSTR server = (customServer && customServer[0]) ? customServer : L"https://msdl.microsoft.com/download/symbols";
    std::wstring srvStr(server);
    while (!srvStr.empty() && srvStr.back() == L'/') srvStr.pop_back();

    std::wstring url = srvStr + L"/" + cv.pdbName + L"/" + cv.symId + L"/" + cv.pdbName;
    if (DownloadUrlToFileWinHttp(url.c_str(), localPdb.c_str(), 45000)) {
        GrantAppPackagesRead(GetSymbolsRootDir(false));
        return true;
    }
    return false;
}

// Fetch online symbol cache (e.g. onlineCacheUrl/<pdbName>/<symId>.txt or .tsv) if configured
inline bool TryFetchOnlineSymbolCache(const CodeViewInfo& cv, PCWSTR onlineCacheUrl, std::unordered_map<std::wstring, uintptr_t>& outMap) {
    if (!cv.valid || !onlineCacheUrl || !onlineCacheUrl[0]) return false;
    std::wstring base(onlineCacheUrl);
    while (!base.empty() && base.back() == L'/') base.pop_back();
    std::wstring url = base + L"/" + cv.pdbName + L"/" + cv.symId + L".tsv";
    std::wstring dest = GetRvaCacheFilePath(cv, true);
    if (DownloadUrlToFileWinHttp(url.c_str(), dest.c_str(), 10000)) {
        return LoadRvaCache(cv, outMap);
    }
    return false;
}
#endif // OMNILYNX_OUT_OF_PROC_SYMBOLS

} // namespace omnilynx::symbols
