const { app, BrowserWindow, ipcMain, dialog, shell, protocol, net } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { pathToFileURL } = require('url');
const https = require('https');

const isDev = !app.isPackaged;
const ROOT_DIR = path.resolve(__dirname, '..');
const INSTALL_DIR = isDev ? ROOT_DIR : path.dirname(process.execPath);
const RESOURCES_DIR = isDev
  ? ROOT_DIR
  : fs.existsSync(process.resourcesPath)
    ? process.resourcesPath
    : path.join(INSTALL_DIR, 'resources');

function resolveDataDir() {
  try {
    fs.accessSync(INSTALL_DIR, fs.constants.W_OK);
    return INSTALL_DIR;
  } catch {
    return path.join(process.env.LOCALAPPDATA || app.getPath('userData'), 'Omnilynx');
  }
}

const DATA_DIR = resolveDataDir();
const ENGINE_BIN = path.join(RESOURCES_DIR, 'engine', 'bin', 'wendo_injector.exe');
const ENGINE_INCLUDE = path.join(RESOURCES_DIR, 'engine', 'include');
const ENGINE_LIB = path.join(RESOURCES_DIR, 'engine', 'lib');
const BUNDLED_MODS_DIR = path.join(RESOURCES_DIR, 'installed_mods');

// Dedicated Omnilynx folders inside the app's own directory.
// In dev, DATA_DIR/mods is the 1,013-mod store repo (case-insensitive on Windows),
// so use UserMods when the store repo is present to avoid loading 1,013 store files as installed mods.
const HAS_STORE_REPO = fs.existsSync(path.join(DATA_DIR, 'mods', 'omnilynx-store.json'));
const MODS_SOURCE_DIR = HAS_STORE_REPO
  ? path.join(DATA_DIR, 'UserMods')
  : path.join(DATA_DIR, 'Mods');
const MODS_COMPILED_DIR = path.join(DATA_DIR, 'Compiled');
const CONFIG_DIR = path.join(DATA_DIR, 'Config');
const COMPILER_DIR = path.join(DATA_DIR, 'Compiler');
const STATE_FILE = path.join(CONFIG_DIR, 'state.json');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const SETTINGS_INI = path.join(CONFIG_DIR, 'mod_settings.ini');

function cleanupStaleCompiledDlls(activeState = null) {
  try {
    if (!fs.existsSync(MODS_COMPILED_DIR)) return;
    const activePaths = new Set();
    if (activeState && activeState.mods) {
      for (const mData of Object.values(activeState.mods)) {
        if (mData && mData.dllPath) activePaths.add(path.resolve(mData.dllPath).toLowerCase());
      }
    }
    for (const f of fs.readdirSync(MODS_COMPILED_DIR)) {
      if (!f.endsWith('.dll')) continue;
      const full = path.resolve(path.join(MODS_COMPILED_DIR, f)).toLowerCase();
      if (f.includes('.old.') || f.includes('.tmp.') || (activeState && !activePaths.has(full))) {
        try { fs.unlinkSync(path.join(MODS_COMPILED_DIR, f)); } catch {}
      }
    }
  } catch {}
}

function getModActiveDllPath(safeId, state = null) {
  const s = state || readJsonSafe(STATE_FILE, { mods: {} });
  const recorded = s.mods?.[safeId]?.dllPath;
  if (recorded && fs.existsSync(recorded)) {
    return recorded;
  }
  try {
    if (fs.existsSync(MODS_COMPILED_DIR)) {
      const prefix = `${safeId}_`;
      const matches = fs.readdirSync(MODS_COMPILED_DIR)
        .filter((f) => f.endsWith('.dll') && (f.startsWith(prefix) || f === `${safeId}.dll`))
        .map((f) => {
          const p = path.join(MODS_COMPILED_DIR, f);
          return { p, mtime: fs.statSync(p).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);
      if (matches.length > 0) return matches[0].p;
    }
  } catch {}
  return path.join(MODS_COMPILED_DIR, `${safeId}.dll`);
}

function ensureDirs() {
  for (const dir of [MODS_SOURCE_DIR, MODS_COMPILED_DIR, CONFIG_DIR, COMPILER_DIR]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
  cleanupStaleCompiledDlls();
}

function stripModExt(fileName) {
  return fileName.replace(/\.omni\.cpp$/i, '').replace(/\.wh\.cpp$/i, '').replace(/\.cpp$/i, '');
}

function findModSourceFile(modId) {
  for (const ext of ['.omni.cpp', '.wh.cpp', '.cpp']) {
    const p = path.join(MODS_SOURCE_DIR, `${modId}${ext}`);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function readJsonSafe(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch {
    // ignore parse errors
  }
  return fallback;
}

function writeJsonSafe(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function getErrorLogPath() {
  const dir = path.join(process.env.LOCALAPPDATA || app.getPath('userData'), 'Omnilynx');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return path.join(dir, 'error.log');
}

function appendErrorLog(context, detail) {
  try {
    const logPath = getErrorLogPath();
    const ts = new Date().toISOString();
    fs.appendFileSync(logPath, `[${ts}] ${context}: ${detail}\r\n`, 'utf8');
  } catch {
    // ignore logging failure
  }
}

function findCompiler() {
  const candidates = [
    path.join(COMPILER_DIR, 'bin', 'clang++.exe'),
    path.join(COMPILER_DIR, 'bin', 'g++.exe'),
    path.join(RESOURCES_DIR, 'engine', 'compiler', 'bin', 'clang++.exe'),
    path.join(RESOURCES_DIR, 'engine', 'compiler', 'bin', 'g++.exe'),
    'C:\\Program Files\\LLVM\\bin\\clang++.exe',
    'C:\\msys64\\ucrt64\\bin\\g++.exe',
    'C:\\msys64\\mingw64\\bin\\g++.exe'
  ];

  // Also check one level deep inside Compiler dirs (winget zip extracts a subfolder)
  for (const dir of [COMPILER_DIR, 'C:\\Omnilynx\\Compiler']) {
    if (fs.existsSync(dir)) {
      try {
        for (const entry of fs.readdirSync(dir)) {
          const subClang = path.join(dir, entry, 'bin', 'clang++.exe');
          const subGpp = path.join(dir, entry, 'bin', 'g++.exe');
          if (fs.existsSync(subClang)) candidates.unshift(subClang);
          if (fs.existsSync(subGpp)) candidates.unshift(subGpp);
        }
      } catch {
        // ignore
      }
    }
  }

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }

  // Fallback: search system PATH for clang++.exe or g++.exe
  const pathEnv = process.env.PATH || '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const exe of ['clang++.exe', 'g++.exe']) {
      const full = path.join(dir, exe);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}

function httpsGetRaw(url, headers = {}, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'Omnilynx-Studio/1.0', ...headers } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirectsLeft > 0) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        return httpsGetRaw(nextUrl, headers, redirectsLeft - 1).then(resolve, reject);
      }
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(data);
        } else {
          reject(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
        }
      });
    });
    req.on('error', reject);
  });
}

async function httpsGetJson(url) {
  const data = await httpsGetRaw(url, { Accept: 'application/vnd.github.v3+json' });
  try {
    return JSON.parse(data);
  } catch {
    throw new Error('Invalid JSON response');
  }
}

function httpsGetText(url) {
  return httpsGetRaw(url);
}

function runExecFile(exe, args) {
  return new Promise((resolve) => {
    execFile(exe, args, { windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        code: error ? error.code : 0,
        stdout: stdout || '',
        stderr: stderr || (error ? error.message : '')
      });
    });
  });
}

function extractTargetRulesFromCode(code) {
  const includes = [];
  const excludes = new Set();
  let hasWildcard = false;
  let hasToolMod = false;
  const incRegex = /\/\/\s*@include\s+(.*)/g;
  const excRegex = /\/\/\s*@exclude\s+(.*)/g;
  let m;
  while ((m = incRegex.exec(code)) !== null) {
    const val = m[1].trim();
    if (val === '*') hasWildcard = true;
    else if (val) {
      const base = path.basename(val).toLowerCase();
      if (base === 'windhawk.exe') hasToolMod = true;
      else includes.push(base);
    }
  }
  while ((m = excRegex.exec(code)) !== null) {
    const val = m[1].trim();
    if (val) excludes.add(path.basename(val).toLowerCase());
  }
  if (includes.length > 0) {
    return { includes: includes.filter((t) => !excludes.has(t)), excludes, hasWildcard: false, hasToolMod };
  }
  if (hasToolMod) {
    return { includes: [], excludes, hasWildcard: false, hasToolMod: true };
  }
  if (hasWildcard) {
    const defaults = ['explorer.exe', 'notepad.exe', 'chrome.exe', 'msedge.exe', 'windowsterminal.exe', 'code.exe']
      .filter((t) => !excludes.has(t));
    return { includes: defaults, excludes, hasWildcard: true, hasToolMod: false };
  }
  return { includes: ['explorer.exe'], excludes, hasWildcard: false, hasToolMod: false };
}

const runningToolMods = new Map();
const modRulesCache = new Map();
const modDiagnostics = new Map(); // modId -> { stage, ok, error, hooksCreated, updatedAt }
const modOpLocks = new Map();

function withModLock(modId, fn) {
  const prev = modOpLocks.get(modId) || Promise.resolve();
  const next = prev.then(fn, fn);
  modOpLocks.set(modId, next.catch(() => {}));
  return next;
}

function recordModDiag(modId, stage, ok, error = '', hooksCreated = 0) {
  if (modDiagnostics.size > 300) {
    const oldest = modDiagnostics.keys().next().value;
    if (oldest) modDiagnostics.delete(oldest);
  }
  modDiagnostics.set(modId, {
    stage,
    ok: Boolean(ok),
    error: error || '',
    hooksCreated: Number(hooksCreated) || 0,
    updatedAt: new Date().toISOString()
  });
}

function getCachedModRules(modId, srcPath) {
  try {
    const mtime = fs.statSync(srcPath).mtimeMs;
    const cached = modRulesCache.get(modId);
    if (cached && cached.mtime === mtime) return cached.rules;
    const code = fs.readFileSync(srcPath, 'utf8');
    const rules = extractTargetRulesFromCode(code);
    if (modRulesCache.size >= 200) {
      const oldest = modRulesCache.keys().next().value;
      if (oldest) modRulesCache.delete(oldest);
    }
    modRulesCache.set(modId, { mtime, rules });
    return rules;
  } catch {
    return { includes: ['explorer.exe'], excludes: new Set(), hasWildcard: false, hasToolMod: false };
  }
}

function startToolModHost(modId, dllPath) {
  if (!fs.existsSync(ENGINE_BIN) || !fs.existsSync(dllPath)) return false;
  const existing = runningToolMods.get(modId);
  if (existing && existing.exitCode === null && !existing.killed) {
    return true;
  }
  const child = spawn(ENGINE_BIN, ['-tool-mod', modId, dllPath], {
    windowsHide: true,
    detached: true,
    stdio: 'ignore'
  });
  runningToolMods.set(modId, child);
  child.on('exit', () => {
    if (runningToolMods.get(modId) === child) {
      runningToolMods.delete(modId);
    }
  });
  child.unref();
  return true;
}

async function stopToolModHost(modId) {
  if (fs.existsSync(ENGINE_BIN)) {
    await runExecFile(ENGINE_BIN, ['stop-tool', modId]);
  }
  const existing = runningToolMods.get(modId);
  if (existing) {
    runningToolMods.delete(modId);
    setTimeout(() => {
      try {
        if (existing.exitCode === null && !existing.killed) existing.kill();
      } catch {}
    }, 600);
  }
}

function extractTargetsFromCode(code) {
  return extractTargetRulesFromCode(code).includes;
}

function extractMetaField(code, key, fallback = '') {
  const m = code.match(new RegExp(`//\\s*@${key}\\s+(.*)`));
  return m ? m[1].trim() : fallback;
}

function flattenSettingsInto(obj, prefix, out) {
  if (obj === null || obj === undefined) return;
  if (typeof obj !== 'object') {
    out[prefix] = typeof obj === 'boolean' ? (obj ? 1 : 0) : obj;
    return;
  }
  if (Array.isArray(obj)) {
    if (prefix) out[prefix] = obj.length;
    for (let i = 0; i < obj.length; i++) {
      const item = obj[i];
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        for (const [k, v] of Object.entries(item)) {
          if (k.startsWith('$')) continue;
          flattenSettingsInto(v, `${prefix}[${i}].${k}`, out);
          flattenSettingsInto(v, `${prefix}.${k}`, out);
        }
      } else {
        flattenSettingsInto(item, `${prefix}[${i}]`, out);
      }
    }
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k.startsWith('$')) continue;
    const nextKey = prefix ? `${prefix}.${k}` : k;
    flattenSettingsInto(v, nextKey, out);
  }
}

function writeSettingsIni(state, latestSettings = null) {
  const merged = {};
  for (const mData of Object.values(state.mods || {})) {
    if (mData?.settings && typeof mData.settings === 'object') {
      flattenSettingsInto(mData.settings, '', merged);
    }
  }
  if (latestSettings && typeof latestSettings === 'object') {
    flattenSettingsInto(latestSettings, '', merged);
  }
  const lines = ['[Settings]'];
  for (const [k, v] of Object.entries(merged)) {
    if (k) lines.push(`${k}=${String(v)}`);
  }
  fs.writeFileSync(SETTINGS_INI, '\ufeff' + lines.join('\r\n'), 'utf16le');
}

function tokenizeCompilerOptions(raw = '') {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  const out = [];
  const twoTokenFlags = new Set(['-include', '-isystem', '-D', '-I', '-L', '-l', '-x', '-target']);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok.startsWith('-')) continue;
    out.push(tok);
    if (twoTokenFlags.has(tok) && i + 1 < tokens.length && !tokens[i + 1].startsWith('-')) {
      out.push(tokens[++i]);
    }
  }
  return out;
}

function getCompilerSysLibDir(compilerPath) {
  const binDir = path.dirname(compilerPath);
  const rootDir = path.dirname(binDir);
  const candidates = [
    path.join(rootDir, 'x86_64-w64-mingw32', 'lib'),
    path.join(rootDir, 'lib')
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return null;
}

function detectRequiredWindowsLibs(code, compilerPath, existingFlags) {
  const sysLibDir = getCompilerSysLibDir(compilerPath);
  if (!sysLibDir) return [];

  const already = new Set(
    existingFlags.filter((f) => f.startsWith('-l')).map((f) => f.slice(2).toLowerCase())
  );
  const detected = new Set();

  // 1. Honor #pragma comment(lib, "foo.lib") ignored by clang --target=x86_64-w64-windows-gnu
  const pragmaRe = /#\s*pragma\s+comment\s*\(\s*lib\s*,\s*"([^"]+)"\s*\)/gi;
  let pm;
  while ((pm = pragmaRe.exec(code)) !== null) {
    const libName = pm[1].trim().replace(/\.lib$/i, '').toLowerCase();
    if (libName && !already.has(libName)) detected.add(libName);
  }

  // 2. Targeted API/header-based import library detection (only links when referenced and available)
  const libRules = [
    { lib: 'ntdll', re: /\b(NtQueryKey|NtDeleteKey|NtQuerySystemInformation|NtQueryInformationProcess|RtlGetVersion|RtlInitUnicodeString|NtOpenKey)\b/ },
    { lib: 'comdlg32', re: /\b(GetOpenFileNameW|GetSaveFileNameW|ChooseColorW|CommDlgExtendedError)\b/ },
    { lib: 'propsys', re: /\b(PSFormatForDisplayAlloc|PSGetPropertyKeyFromName|PSGetPropertyDescription|PropVariantTo|VariantToPropVariant|PropVariantClear)\b/ },
    { lib: 'crypt32', re: /\b(CryptStringToBinaryA|CryptStringToBinaryW|CryptBinaryToString|CertOpenStore)\b/ },
    { lib: 'wtsapi32', re: /\b(WTSRegisterSessionNotification|WTSQuerySessionInformationW|WTSEnumerateProcessesW|WTSQueryUserToken)\b/ },
    { lib: 'wevtapi', re: /\b(EvtQuery|EvtNext|EvtCreateRenderContext|EvtRender)\b/ },
    { lib: 'powrprof', re: /\b(SetSuspendState|PowerGetActiveScheme|PowerSettingRegisterNotification|PowerReadACValue)\b/ },
    { lib: 'oleacc', re: /\b(AccessibleObjectFromPoint|AccessibleObjectFromWindow|LresultFromObject|ObjectFromLresult)\b/ },
    { lib: 'bcrypt', re: /\b(BCryptOpenAlgorithmProvider|BCryptCreateHash|BCryptHashData|BCryptHash)\b/ },
    { lib: 'urlmon', re: /\b(URLDownloadToFileW|CoInternetCreateSecurityManager)\b/ },
    { lib: 'ws2_32', re: /\b(WSAStartup|WSACleanup|WSASocketW|getaddrinfo)\b/ },
    { lib: 'imm32', re: /\b(ImmGetDefaultIMEWnd|ImmGetContext|ImmGetOpenStatus)\b/ },
    { lib: 'iphlpapi', re: /\b(GetAdaptersAddresses|GetExtendedTcpTable|NotifyIpInterfaceChange)\b/ },
    { lib: 'pdh', re: /\b(PdhOpenQueryW|PdhCloseQuery|PdhAddEnglishCounterW|PdhCollectQueryData)\b/ },
    { lib: 'secur32', re: /\b(GetUserNameExW|AcquireCredentialsHandleW)\b/ },
    { lib: 'hid', re: /\b(HidP_GetCaps|HidD_GetAttributes)\b/ },
    { lib: 'dxva2', re: /\b(GetNumberOfPhysicalMonitorsFromHMONITOR|GetPhysicalMonitorsFromHMONITOR)\b/ },
    { lib: 'userenv', re: /\b(RegisterGPNotification|GetUserProfileDirectoryW)\b/ },
    { lib: 'opengl32', re: /\b(wglGetProcAddress|wglCreateContext|glBegin)\b/ },
    { lib: 'mfplat', re: /\b(MFStartup|MFShutdown|MFCreateAttributes)\b/ },
    { lib: 'mf', re: /\b(MFCreateMediaSession|MFGetService)\b/ },
    { lib: 'ksuser', re: /\b(KsCreatePin|KSDATAFORMAT_SUBTYPE_IEEE_FLOAT)\b/ },
    { lib: 'bthprops', re: /\b(BluetoothFindFirstDevice|BluetoothGetDeviceInfo)\b/ },
    { lib: 'wlanapi', re: /\b(WlanOpenHandle|WlanEnumInterfaces)\b/ },
    { lib: 'windowsapp', re: /\b(RoGetActivationFactory|RoInitialize|WindowsCreateStringReference)\b/ }
  ];

  for (const rule of libRules) {
    if (!already.has(rule.lib) && rule.re.test(code)) {
      detected.add(rule.lib);
    }
  }

  const out = [];
  for (const lib of detected) {
    if (fs.existsSync(path.join(sysLibDir, `lib${lib}.a`))) {
      out.push(`-l${lib}`);
    }
  }
  return out;
}

async function compileModInternal(modId, code, compilerOptions = '') {
  const compiler = findCompiler();
  if (!compiler) {
    return {
      ok: false,
      stderr: 'لم يتم العثور على المترجم — افتح الإعدادات واضغط على «تثبيت المترجم تلقائياً».'
    };
  }

  const archMatches = Array.from((code || '').matchAll(/\/\/\s*@architecture\s+([^\r\n]+)/gi)).map((m) =>
    m[1].trim().toLowerCase()
  );
  if (archMatches.length > 0 && !archMatches.some((a) => a === 'x86-64' || a === 'x86_64' || a === 'amd64' || a === 'all')) {
    return {
      ok: false,
      dllPath: null,
      compiler,
      stderr: `هذا المود مخصص لبرامج 32-bit فقط (@architecture ${archMatches.join(', ')})، بينما محرك Omnilynx يدعم برامج 64-bit (x86_64) فقط.`
    };
  }

  const safeId = modId.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
  const existingPath = findModSourceFile(safeId);
  const srcPath = existingPath || path.join(MODS_SOURCE_DIR, `${safeId}.omni.cpp`);
  const codeHash = crypto.createHash('sha1').update(code || '').digest('hex').slice(0, 8);
  const versionedDllPath = path.join(MODS_COMPILED_DIR, `${safeId}_${codeHash}_${Date.now()}.dll`);

  const state = readJsonSafe(STATE_FILE, { mods: {} });
  cleanupStaleCompiledDlls(state);

  fs.writeFileSync(srcPath, code, 'utf8');
  const needsSdkAutoInclude =
    !code.includes('wendo_mod.h') &&
    !code.includes('omnilynx_mod_sdk.hpp') &&
    !code.includes('omnilynx_mod_iface.hpp');

  const resolvedOptions = compilerOptions || extractMetaField(code, 'compilerOptions', '');
  const extraFlags = tokenizeCompilerOptions(resolvedOptions);

  // Auto-detect Windows SDK cppwinrt include path as -idirafter so bundled headers take priority
  const winrtIncludeFlags = [];
  const kitsBase = 'C:\\Program Files (x86)\\Windows Kits\\10\\Include';
  if (fs.existsSync(kitsBase)) {
    try {
      const vers = fs.readdirSync(kitsBase).filter((d) => /^\d+\./.test(d)).sort().reverse();
      for (const v of vers) {
        const cppwinrt = path.join(kitsBase, v, 'cppwinrt');
        if (fs.existsSync(cppwinrt)) {
          winrtIncludeFlags.push('-idirafter', cppwinrt);
          break;
        }
      }
    } catch {
      // ignore
    }
  }

  const hasCustomDllMain = /\bDllMain\s*\(/.test(code);

  const escapedIni = SETTINGS_INI.replace(/\\/g, '\\\\');
  const defaultLibs = [
    '-lminhook',
    '-lkernel32',
    '-luser32',
    '-lgdi32',
    '-ldwmapi',
    '-lshell32',
    '-lshcore',
    '-lcomctl32',
    '-lshlwapi',
    '-luxtheme',
    '-lole32',
    '-loleaut32',
    '-ladvapi32',
    '-lpsapi',
    '-lversion',
    '-ldbghelp',
    '-lruntimeobject',
    '-lwinhttp',
    '-ldxguid',
    '-luuid',
    '-ld2d1',
    '-ldwrite',
    '-ld3d11',
    '-ldcomp',
    '-ldxgi',
    '-lwinmm',
    '-lgdiplus',
    '-lmsimg32',
    '-lwininet'
  ];
  const autoLibs = detectRequiredWindowsLibs(code, compiler, [...defaultLibs, ...extraFlags]);

  const args = [
    '--target=x86_64-w64-windows-gnu',
    '-std=c++23',
    '-fexceptions',
    '-D_WIN32_WINNT=0x0A00',
    '-DWINVER=0x0A00',
    '-DWINRT_LEAN_AND_MEAN',
    '-DUNICODE',
    '-D_UNICODE',
    `-DWH_MOD_ID=L"${safeId}"`,
    `-DWENDO_SETTINGS_INI=L"${escapedIni}"`,
    ...(hasCustomDllMain ? ['-DWENDO_NO_DLLMAIN'] : []),
    '-shared',
    '-static',
    '-static-libgcc',
    '-static-libstdc++',
    '-O1',
    `-I${ENGINE_INCLUDE}`,
    ...winrtIncludeFlags,
    ...(needsSdkAutoInclude ? ['-include', path.join(ENGINE_INCLUDE, 'omnilynx_mod_sdk.hpp')] : []),
    srcPath,
    '-o',
    versionedDllPath,
    `-L${ENGINE_LIB}`,
    ...defaultLibs,
    ...autoLibs,
    ...extraFlags
  ];

  const res = await runExecFile(compiler, args);
  let finalDllPath = null;
  if (res.ok && fs.existsSync(versionedDllPath)) {
    finalDllPath = versionedDllPath;
    state.mods[safeId] = { ...(state.mods[safeId] || {}), dllPath: finalDllPath };
    writeJsonSafe(STATE_FILE, state);
    recordModDiag(safeId, 'COMPILED', true);
  } else {
    try { if (fs.existsSync(versionedDllPath)) fs.unlinkSync(versionedDllPath); } catch {}
    let diagErr = (res.stderr || res.stdout || 'Compile failed');
    if (diagErr.includes('winrt/Microsoft.UI.') || diagErr.includes('wil/')) {
      diagErr = `[Missing External SDK: Windows App SDK / WIL headers not installed] ${diagErr}`;
    }
    recordModDiag(safeId, 'COMPILE_ERROR', false, diagErr.slice(0, 600));
  }

  return {
    ...res,
    dllPath: res.ok ? finalDllPath : null,
    compiler
  };
}

// Low-RAM optimizations
app.commandLine.appendSwitch('renderer-process-limit', '1');
app.commandLine.appendSwitch('disable-background-networking');
app.commandLine.appendSwitch('disable-features', 'Spellcheck,AutofillServerCommunication');

const translationCache = new Map();

async function translateTextCached(text, targetLang = 'ar') {
  if (!text || text.length < 3) return text;
  const key = `${targetLang}:${text.slice(0, 120)}:${text.length}`;
  if (translationCache.has(key)) return translationCache.get(key);

  try {
    const images = [];
    const masked = text.replace(/!\[[^\]]*\]\([^)]+\)/g, (match) => {
      images.push(match);
      return `__IMG_${images.length - 1}__`;
    });

    const chunk = masked.slice(0, 1800);
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${targetLang}&dt=t&q=${encodeURIComponent(chunk)}`;
    const json = await httpsGetJson(url);
    let translated = Array.isArray(json?.[0]) ? json[0].map((seg) => seg[0]).join('') : text;

    images.forEach((imgTag, idx) => {
      translated = translated.replace(`__IMG_${idx}__`, imgTag);
    });

    if (translationCache.size >= 200) {
      const oldest = translationCache.keys().next().value;
      if (oldest) translationCache.delete(oldest);
    }
    translationCache.set(key, translated);
    return translated;
  } catch {
    return text;
  }
}

function createWindow() {
  const resIcoPath = path.join(RESOURCES_DIR, 'omnilynx-logo.ico');
  const icoPath = path.join(ROOT_DIR, 'public', 'omnilynx-logo.ico');
  const pngPath = path.join(ROOT_DIR, 'public', 'omnilynx-logo.png');
  const iconPath = fs.existsSync(resIcoPath)
    ? resIcoPath
    : fs.existsSync(icoPath)
      ? icoPath
      : fs.existsSync(pngPath)
        ? pngPath
        : undefined;
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1020,
    minHeight: 680,
    title: 'Omnilynx',
    icon: iconPath,
    backgroundColor: '#060911',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#060911',
      symbolColor: '#94a3b8',
      height: 44
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  win.on('minimize', () => {
    win.webContents.session.clearCache().catch(() => {});
  });

  if (isDev && process.env.VITE_DEV_SERVER_URL) {
    win.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else if (isDev && !fs.existsSync(path.join(ROOT_DIR, 'dist', 'index.html'))) {
    win.loadURL('http://localhost:5173');
  } else {
    win.loadFile(path.join(ROOT_DIR, 'dist', 'index.html'));
  }
}

app.setAppUserModelId('com.omnilynx.studio');
app.commandLine.appendSwitch('js-flags', '--max-old-space-size=256');
app.commandLine.appendSwitch('disk-cache-size', '33554432');
app.commandLine.appendSwitch('media-cache-size', '16777216');
app.commandLine.appendSwitch('renderer-process-limit', '1');

function extractMetadataHeaderForParser(rawCode) {
  const blocks = [];
  for (const tag of ['WindhawkMod', 'WindhawkModReadme', 'WindhawkModSettings']) {
    const re = new RegExp(`//\\s*==${tag}==[\\s\\S]*?//\\s*==/${tag}==`);
    const m = rawCode.match(re);
    if (m) blocks.push(m[0]);
  }
  return blocks.length > 0 ? blocks.join('\n\n') : rawCode.slice(0, 16384);
}

app.whenReady().then(() => {
  ensureDirs();

  protocol.handle('omnilynx-cache', (request) => {
    try {
      const u = new URL(request.url);
      const rel = decodeURIComponent(u.pathname || '').replace(/^\/+/, '');
      const cacheBase = path.join(process.env.LOCALAPPDATA || app.getPath('userData'), 'Omnilynx', 'cache');
      const target = path.resolve(path.join(cacheBase, u.hostname, rel));
      if (!target.startsWith(path.resolve(cacheBase)) || !fs.existsSync(target)) {
        return new Response('Not found', { status: 404 });
      }
      return net.fetch(pathToFileURL(target).toString());
    } catch {
      return new Response('Bad request', { status: 400 });
    }
  });

  // IPC: List installed Omnilynx mods from MODS_SOURCE_DIR
  ipcMain.handle('mods:listInstalled', async () => {
    const state = readJsonSafe(STATE_FILE, { mods: {} });
    const mods = [];
    if (!fs.existsSync(MODS_SOURCE_DIR)) return mods;

    const files = fs
      .readdirSync(MODS_SOURCE_DIR)
      .filter((f) => f.endsWith('.omni.cpp') || f.endsWith('.wh.cpp') || f.endsWith('.cpp'));

    const MAX_INLINE_CODE_BYTES = 8 * 1024;
    for (const file of files) {
      const fullPath = path.join(MODS_SOURCE_DIR, file);
      const modId = stripModExt(file);
      const stat = fs.statSync(fullPath);
      const rawCode = fs.readFileSync(fullPath, 'utf8');
      const codeLazy = rawCode.length > MAX_INLINE_CODE_BYTES;
      const compiledDll = getModActiveDllPath(modId, state);
      const localState = state.mods[modId] || {};

      mods.push({
        id: modId,
        fileName: file,
        filePath: fullPath,
        origin: 'omnilynx',
        code: codeLazy ? extractMetadataHeaderForParser(rawCode) : rawCode,
        codeLazy,
        sizeBytes: stat.size,
        compiled: fs.existsSync(compiledDll),
        dllPath: compiledDll,
        enabled: Boolean(localState.enabled),
        settings: localState.settings || {},
        diag: modDiagnostics.get(modId) || null
      });
    }

    return mods;
  });

  ipcMain.handle('mods:getSource', async (_, modId) => {
    const safeId = String(modId || '').replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
    const filePath = findModSourceFile(safeId);
    if (!filePath || !fs.existsSync(filePath)) return { ok: false, code: '' };
    return { ok: true, code: fs.readFileSync(filePath, 'utf8') };
  });

  ipcMain.handle('mods:saveSource', async (_, { id, code }) => {
    const safeId = id.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
    const filePath = findModSourceFile(safeId) || path.join(MODS_SOURCE_DIR, `${safeId}.omni.cpp`);
    fs.writeFileSync(filePath, code, 'utf8');
    return { ok: true, id: safeId, filePath };
  });

  ipcMain.handle('mods:delete', async (_, payload) => {
    const modId = typeof payload === 'string' ? payload : payload.id;
    const state = readJsonSafe(STATE_FILE, { mods: {} });
    const filePath = findModSourceFile(modId);
    const dllPath = getModActiveDllPath(modId, state);

    await stopToolModHost(modId);
    if (fs.existsSync(ENGINE_BIN)) {
      try {
        await runExecFile(ENGINE_BIN, ['eject-all', modId]);
      } catch {
        // best-effort eject
      }
    }

    try { if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath); } catch { /* ignore */ }
    try { if (fs.existsSync(dllPath)) fs.unlinkSync(dllPath); } catch { /* ignore */ }

    delete state.mods[modId];
    writeJsonSafe(STATE_FILE, state);
    return { ok: true, id: modId };
  });

  // Standalone Toggle: uses external Win32/DWM execution for window/system mods (zero Win32:5 on UWP/Win11), or native DLL injection for custom C++ hooks
  const EXTERNAL_MOD_IDS = new Set([
    'win-glass-window-opacity', 'wendo-window-opacity',
    'win-mica-acrylic-backdrop', 'wendo-translucent-mica',
    'win-universal-dark-mode', 'wendo-dark-titlebars',
    'win-smooth-window-transitions', 'omnilynx-rounded-corners',
    'omnilynx-always-on-top', 'omnilynx-border-accent',
    'win-switcher-backdrop', 'win-active-window-expose',
    'win-taskbar-floating-style', 'win-taskbar-acrylic-tint',
    'win-taskbar-zorder-control', 'win-taskbar-autohide-toggle',
    'win-alttab-focus-guard', 'win-cursor-follow-focus',
    'win-monitor-snap-focus', 'win-taskbar-stability-guard',
    'win-system-ram-trimmer'
  ]);

  function extractFirstNumericSetting(modSettings) {
    if (!modSettings || typeof modSettings !== 'object') return '0';
    for (const v of Object.values(modSettings)) {
      if (typeof v === 'number') return String(v);
      if (typeof v === 'boolean') return v ? '1' : '0';
    }
    return '0';
  }

  ipcMain.handle('mods:toggle', async (_, payload) => {
    const safeId = String(payload?.id || '').replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
    return withModLock(safeId, async () => {
      const { enabled, code, compilerOptions } = payload;
      const state = readJsonSafe(STATE_FILE, { mods: {} });
    const srcPath = findModSourceFile(safeId) || path.join(MODS_SOURCE_DIR, `${safeId}.omni.cpp`);
    const resolvedCode = fs.existsSync(srcPath)
      ? fs.readFileSync(srcPath, 'utf8')
      : (code && code.trim() ? code : '');
    let dllPath = getModActiveDllPath(safeId, state);
    const { includes: targets, hasToolMod } = extractTargetRulesFromCode(resolvedCode);

    if (!fs.existsSync(ENGINE_BIN)) {
      const msg = `Native engine missing: ${ENGINE_BIN}`;
      appendErrorLog('mods:toggle', msg);
      dialog.showErrorBox('Omnilynx Engine Error', `${msg}\n\nLog: ${getErrorLogPath()}`);
      return { ok: false, enabled: false, message: msg };
    }

    // Fast, zero-Win32:5 external Win32/DWM execution for window-styling & system mods (silent, never opens windows)
    if (EXTERNAL_MOD_IDS.has(safeId)) {
      const paramVal = extractFirstNumericSetting(state.mods[safeId]?.settings);
      let appliedAny = false;
      let waitingForTarget = false;
      let lastErr = '';
      for (const target of targets) {
        const res = await runExecFile(ENGINE_BIN, ['apply', safeId, target, enabled ? 'on' : 'off', paramVal]);
        try {
          const parsed = JSON.parse(res.stdout);
          if (parsed.ok) appliedAny = true;
          else if (parsed.error === 'Target process has no visible windows') waitingForTarget = true;
          else lastErr = parsed.win32Message ? `${parsed.error} [Win32: ${parsed.win32Message}]` : (parsed.error || 'Apply failed');
        } catch {
          lastErr = res.stderr || res.stdout || 'External apply failed';
        }
      }

      if (!appliedAny && !waitingForTarget && enabled) {
        const errMsg = `Failed to apply ${safeId} to ${targets.join(', ')}: ${lastErr}`;
        appendErrorLog('mods:toggle(external)', errMsg);
        recordModDiag(safeId, 'APPLY_ERROR', false, errMsg);
        dialog.showErrorBox('Omnilynx Execution Error', `${errMsg}\n\nLog: ${getErrorLogPath()}`);
        return { ok: false, enabled: false, message: errMsg };
      }

      state.mods[safeId] = { ...(state.mods[safeId] || {}), enabled: Boolean(enabled) };
      writeJsonSafe(STATE_FILE, state);
      recordModDiag(safeId, enabled ? (appliedAny ? 'ACTIVE' : 'WAITING') : 'DISABLED', true);
      syncWatcherState();
      return {
        ok: true,
        enabled: Boolean(enabled),
        injected: appliedAny,
        message: enabled
          ? (appliedAny
              ? `✅ تم التطبيق في الخلفية على ${targets.join(', ')}`
              : `⏳ مفعّل في الخلفية — سيتصل تلقائياً عند فتح ${targets.join(', ')}`)
          : `Disabled & restored ${targets.join(', ')}`
      };
    }

    if (enabled) {
      writeSettingsIni(state);
      const headerPath = path.join(ENGINE_INCLUDE, 'omnilynx_mod_sdk.hpp');
      const dllMtime = fs.existsSync(dllPath) ? fs.statSync(dllPath).mtimeMs : 0;
      const needsCompile =
        !fs.existsSync(dllPath) ||
        (fs.existsSync(srcPath) && fs.statSync(srcPath).mtimeMs > dllMtime) ||
        (fs.existsSync(headerPath) && fs.statSync(headerPath).mtimeMs > dllMtime);
      let activeDllPath = dllPath;
      if (needsCompile) {
        if (fs.existsSync(dllPath)) {
          for (const target of targets) {
            await runExecFile(ENGINE_BIN, ['eject', target, path.basename(dllPath)]);
          }
        }
        const comp = await compileModInternal(safeId, resolvedCode, compilerOptions);
        if (!comp.ok) {
          const msg = `Compile failed for ${safeId}: ${comp.stderr}`;
          appendErrorLog('engine:compile', msg);
          dialog.showErrorBox('Omnilynx Compile Error', `${msg}\n\nLog: ${getErrorLogPath()}`);
          return { ok: false, enabled: false, message: msg };
        }
        if (comp.dllPath) activeDllPath = comp.dllPath;
      }

      let injectedAny = false;
      let verifiedAny = false;
      let totalHooksCreated = 0;
      let waitingForTarget = false;
      let lastErr = '';
      let lastWin32Err = 0;

      for (const target of targets) {
        const res = await runExecFile(ENGINE_BIN, ['inject', target, activeDllPath]);
        let parsed = null;
        try {
          parsed = JSON.parse(res.stdout);
        } catch {
          parsed = null;
        }

        if (parsed && parsed.ok) {
          injectedAny = true;
          if (parsed.verified) verifiedAny = true;
          if (typeof parsed.hooksCreated === 'number') totalHooksCreated += parsed.hooksCreated;
        } else if (parsed && parsed.error === 'Target process not found') {
          waitingForTarget = true;
        } else if (parsed) {
          lastErr = parsed.win32Message ? `${parsed.error} [Win32: ${parsed.win32Message}]` : (parsed.error || 'Injection failed');
          lastWin32Err = parsed.win32Error || 0;
        } else {
          lastErr = res.stderr || res.stdout || 'Injector failed to execute';
        }
      }

      if (hasToolMod) {
        if (startToolModHost(safeId, activeDllPath)) {
          injectedAny = true;
        }
      }

      if (!injectedAny && !waitingForTarget) {
        const errMsg = `Failed to inject ${safeId} into ${targets.join(', ')}: ${lastErr} (Win32=${lastWin32Err})`;
        appendErrorLog('mods:toggle', errMsg);
        recordModDiag(safeId, 'INJECT_ERROR', false, errMsg);
        dialog.showErrorBox('Omnilynx Execution Error', `${errMsg}\n\nLog: ${getErrorLogPath()}`);
        return {
          ok: false,
          enabled: false,
          message: errMsg
        };
      }

      state.mods[safeId] = { ...(state.mods[safeId] || {}), enabled: true, dllPath: activeDllPath };
      writeJsonSafe(STATE_FILE, state);
      recordModDiag(safeId, injectedAny ? 'ACTIVE' : 'WAITING', true, '', totalHooksCreated);
      syncWatcherState();

      return {
        ok: true,
        enabled: true,
        injected: injectedAny,
        verified: verifiedAny,
        hooksCreated: totalHooksCreated,
        message: injectedAny
          ? `✅ تم التشغيل والتحقق (${[...targets, ...(hasToolMod ? ['tool-host'] : [])].join(', ')}${verifiedAny ? ` — ${totalHooksCreated} hooks` : ''})`
          : `⏳ مفعّل في الخلفية — بانتظار فتح ${targets.join(', ')} للحقن التلقائي`
      };
    } else {
      if (hasToolMod) {
        await stopToolModHost(safeId);
      }
      injectedPidsByMod.delete(safeId);
      await runExecFile(ENGINE_BIN, ['eject-all', safeId]);
      state.mods[safeId] = { ...(state.mods[safeId] || {}), enabled: false };
      writeJsonSafe(STATE_FILE, state);
      recordModDiag(safeId, 'DISABLED', true);
      syncWatcherState();
      return {
        ok: true,
        enabled: false,
        message: `Disabled & ejected from ${targets.join(', ')}`
      };
    }
    });
  });

  ipcMain.handle('mods:saveSettings', async (_, { id, settings, code }) => {
    const safeId = id.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
    const state = readJsonSafe(STATE_FILE, { mods: {} });
    state.mods[safeId] = { ...(state.mods[safeId] || {}), settings };
    writeJsonSafe(STATE_FILE, state);
    writeSettingsIni(state, settings);

    if (state.mods[safeId]?.enabled) {
      const srcPath = findModSourceFile(safeId);
      const resolvedCode = (srcPath && fs.existsSync(srcPath)) ? fs.readFileSync(srcPath, 'utf8') : (code || '');
      const { includes: targets, hasToolMod } = extractTargetRulesFromCode(resolvedCode);
      if (EXTERNAL_MOD_IDS.has(safeId)) {
        const paramVal = extractFirstNumericSetting(settings);
        for (const target of targets) {
          await runExecFile(ENGINE_BIN, ['apply', safeId, target, 'on', paramVal]);
        }
      } else {
        let dllPath = getModActiveDllPath(safeId, state);
        if (!fs.existsSync(dllPath) && resolvedCode) {
          const comp = await compileModInternal(safeId, resolvedCode, '');
          if (comp.ok && comp.dllPath) dllPath = comp.dllPath;
        }
        if (fs.existsSync(dllPath)) {
          if (hasToolMod) {
            await stopToolModHost(safeId);
          }
          for (const target of targets) {
            await runExecFile(ENGINE_BIN, ['eject', target, path.basename(dllPath)]);
          }
          await new Promise((r) => setTimeout(r, 150));
          if (hasToolMod) {
            startToolModHost(safeId, dllPath);
          }
          for (const target of targets) {
            await runExecFile(ENGINE_BIN, ['inject', target, dllPath]);
          }
        }
      }
    }

    return { ok: true, message: 'Settings saved & applied immediately!' };
  });

  ipcMain.handle('mods:importFile', async () => {
    const result = await dialog.showOpenDialog({
      title: 'Import Omnilynx Mod File (.omni.cpp / .wh.cpp / .cpp)',
      filters: [{ name: 'C++ Mod Files', extensions: ['cpp'] }],
      properties: ['openFile']
    });
    if (result.canceled || !result.filePaths.length) return { canceled: true };
    const src = result.filePaths[0];
    const modId = stripModExt(path.basename(src)).replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
    const dest = path.join(MODS_SOURCE_DIR, `${modId}.omni.cpp`);
    fs.copyFileSync(src, dest);
    return { canceled: false, id: modId, filePath: dest };
  });

  ipcMain.handle('mods:importContent', async (_, { fileName, content }) => {
    const modId = stripModExt(fileName).replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
    const dest = path.join(MODS_SOURCE_DIR, `${modId}.omni.cpp`);
    fs.writeFileSync(dest, content, 'utf8');
    return { ok: true, id: modId, filePath: dest };
  });

  ipcMain.handle('mods:swapFile', async (_, modId) => {
    const result = await dialog.showOpenDialog({
      title: `Replace ${modId} with another mod file`,
      filters: [{ name: 'C++ Mod Files', extensions: ['cpp'] }],
      properties: ['openFile']
    });
    if (result.canceled || !result.filePaths.length) return { canceled: true };
    const dest = findModSourceFile(modId) || path.join(MODS_SOURCE_DIR, `${modId}.omni.cpp`);
    fs.copyFileSync(result.filePaths[0], dest);
    return { canceled: false, id: modId, filePath: dest };
  });

  ipcMain.handle('mods:duplicate', async (_, modId) => {
    const src = findModSourceFile(modId);
    if (!src) return { ok: false, error: 'Source file not found' };
    const newId = `${modId}-custom`;
    const dest = path.join(MODS_SOURCE_DIR, `${newId}.omni.cpp`);
    fs.copyFileSync(src, dest);
    return { ok: true, id: newId, filePath: dest };
  });

  ipcMain.handle('mods:openFolder', async () => {
    await shell.openPath(MODS_SOURCE_DIR);
    return { ok: true, path: MODS_SOURCE_DIR };
  });

  // IPC: Compile C++ mod into native x64 DLL
  ipcMain.handle('engine:compile', async (_, { id, code, compilerOptions }) => {
    return await compileModInternal(id, code, compilerOptions);
  });

  // IPC: Install standalone LLVM-MinGW compiler into app's Compiler folder
  ipcMain.handle('engine:installCompiler', async () => {
    if (!fs.existsSync(COMPILER_DIR)) {
      fs.mkdirSync(COMPILER_DIR, { recursive: true });
    }
    await runExecFile('winget', ['uninstall', '--id', 'MartinStorsjo.LLVM-MinGW.UCRT', '--silent']);
    const res = await runExecFile('winget', [
      'install',
      '--id',
      'MartinStorsjo.LLVM-MinGW.UCRT',
      '--exact',
      '--force',
      '--location',
      COMPILER_DIR,
      '--accept-package-agreements',
      '--accept-source-agreements',
      '--silent'
    ]);
    const compilerPath = findCompiler();
    return {
      ok: Boolean(compilerPath) || res.ok,
      compilerPath,
      message: compilerPath ? `Compiler installed at ${compilerPath}` : res.stderr || res.stdout
    };
  });

  // IPC: Inject / Eject via native wendo_injector.exe
  ipcMain.handle('engine:inject', async (_, { target, dllPath }) => {
    if (!fs.existsSync(ENGINE_BIN)) return { ok: false, error: 'wendo_injector.exe not found' };
    const res = await runExecFile(ENGINE_BIN, ['inject', target, dllPath]);
    try {
      return JSON.parse(res.stdout);
    } catch {
      return { ok: false, error: res.stderr || res.stdout || 'Injector failed' };
    }
  });

  ipcMain.handle('engine:eject', async (_, { target, dllName }) => {
    if (!fs.existsSync(ENGINE_BIN)) return { ok: false, error: 'wendo_injector.exe not found' };
    const res = await runExecFile(ENGINE_BIN, ['eject', target, dllName]);
    try {
      return JSON.parse(res.stdout);
    } catch {
      return { ok: false, error: res.stderr || res.stdout || 'Ejector failed' };
    }
  });

  ipcMain.handle('engine:listProcesses', async () => {
    if (!fs.existsSync(ENGINE_BIN)) return { ok: false, processes: [] };
    const res = await runExecFile(ENGINE_BIN, ['list']);
    try {
      return JSON.parse(res.stdout);
    } catch {
      return { ok: false, processes: [] };
    }
  });

  ipcMain.handle('engine:info', async () => {
    const release = os.release();
    const parts = release.split('.');
    const build = Number(parts[2] || 0);
    const isWin11 = build >= 22000;
    const osKey = isWin11 ? 'win11' : 'win10';
    const osLabel = isWin11 ? `Windows 11 (Build ${build})` : `Windows 10 (Build ${build || release})`;

    return {
      compilerPath: findCompiler(),
      injectorPath: fs.existsSync(ENGINE_BIN) ? ENGINE_BIN : null,
      installDir: INSTALL_DIR,
      resourcesDir: RESOURCES_DIR,
      dataDir: DATA_DIR,
      modsDir: MODS_SOURCE_DIR,
      compiledDir: MODS_COMPILED_DIR,
      configDir: CONFIG_DIR,
      compilerDir: COMPILER_DIR,
      osKey,
      osBuild: build,
      osLabel
    };
  });

  // IPC: Explore Store (GitHub — prefers verified standalone omnilynx-store.json)
  ipcMain.handle('store:fetchIndex', async (_, customRepo) => {
    const repo = customRepo || 'PyDevMedo/Omnilynx';
    try {
      const curated = await httpsGetJson(`https://raw.githubusercontent.com/${repo}/main/mods/omnilynx-store.json`);
      if (Array.isArray(curated) && curated.length > 0) {
        return curated;
      }
    } catch {
      // fall back to GitHub contents API for custom repos
    }
    const apiUrl = `https://api.github.com/repos/${repo}/contents/mods`;
    const items = await httpsGetJson(apiUrl);
    return items
      .filter((item) => item.name.endsWith('.omni.cpp') || item.name.endsWith('.wh.cpp'))
      .map((item) => ({
        id: stripModExt(item.name),
        fileName: item.name,
        downloadUrl: item.download_url,
        htmlUrl: item.html_url,
        size: item.size
      }));
  });

  ipcMain.handle('previews:cache', async (_, { id, url }) => {
    try {
      const safeId = String(id || '').replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
      if (!safeId || !url || !/^https:\/\//i.test(url)) return { ok: false };
      const cacheDir = path.join(process.env.LOCALAPPDATA || app.getPath('userData'), 'Omnilynx', 'cache', 'previews');
      if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });

      const cleanPath = url.split('?')[0].toLowerCase();
      const extMatch = cleanPath.match(/\.(png|jpe?g|gif|webp|svg)$/);
      const ext = extMatch ? `.${extMatch[1] === 'jpeg' ? 'jpg' : extMatch[1]}` : '.png';
      const mimeMap = { '.png': 'image/png', '.jpg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
      const mime = mimeMap[ext] || 'image/png';

      const localFile = path.join(cacheDir, `${safeId}${ext}`);
      if (fs.existsSync(localFile)) {
        return { ok: true, dataUrl: `omnilynx-cache://previews/${safeId}${ext}` };
      }

      const buf = await new Promise((resolve, reject) => {
        const fetchBin = (targetUrl, left = 4) => {
          const req = https.get(targetUrl, { headers: { 'User-Agent': 'Omnilynx-Studio/1.0' } }, (res) => {
            if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && left > 0) {
              res.resume();
              return fetchBin(new URL(res.headers.location, targetUrl).toString(), left - 1);
            }
            if (res.statusCode < 200 || res.statusCode >= 300) {
              res.resume();
              return reject(new Error(`HTTP ${res.statusCode}`));
            }
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve(Buffer.concat(chunks)));
          });
          req.on('error', reject);
        };
        fetchBin(url);
      });

      fs.writeFileSync(localFile, buf);
      return { ok: true, dataUrl: `omnilynx-cache://previews/${safeId}${ext}` };
    } catch {
      return { ok: false };
    }
  });

  ipcMain.handle('store:fetchModSource', async (_, { downloadUrl }) => {
    const rawUrl = String(downloadUrl || '')
      .replace('https://github.com/', 'https://raw.githubusercontent.com/')
      .replace('/blob/', '/')
      .replace('/raw/', '/');
    const text = await httpsGetText(rawUrl);
    if (/^\s*<!doctype\s+html|^\s*<html/i.test(text)) {
      appendErrorLog('store:fetchModSource', `Received HTML instead of mod source from ${rawUrl}`);
      throw new Error('Downloaded HTML page instead of raw C++ mod source');
    }
    return text;
  });

  ipcMain.handle('mods:installFromLink', async (_, rawLink) => {
    const link = String(rawLink || '').trim();
    if (!link) return { ok: false, error: 'Empty link' };

    let modId = '';
    let downloadUrl = '';

    if (link.startsWith('omnilynx://')) {
      try {
        const u = new URL(link);
        modId = u.searchParams.get('mod') || '';
        const repo = u.searchParams.get('repo') || 'PyDevMedo/Omnilynx';
        if (modId) {
          downloadUrl = `https://raw.githubusercontent.com/${repo}/main/mods/${modId}.wh.cpp`;
        }
      } catch {
        return { ok: false, error: 'Invalid omnilynx:// link' };
      }
    } else if (link.startsWith('http://') || link.startsWith('https://')) {
      downloadUrl = link
        .replace('https://github.com/', 'https://raw.githubusercontent.com/')
        .replace('/blob/', '/')
        .replace('/raw/', '/');
      const parts = downloadUrl.split('/');
      const last = parts[parts.length - 1] || 'shared-mod.omni.cpp';
      modId = stripModExt(last);
    } else {
      modId = link.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
      downloadUrl = `https://raw.githubusercontent.com/PyDevMedo/Omnilynx/main/mods/${modId}.wh.cpp`;
    }

    if (!modId || !downloadUrl) return { ok: false, error: 'Could not parse mod link' };

    try {
      const code = await httpsGetText(downloadUrl);
      if (/^\s*<!doctype\s+html|^\s*<html/i.test(code)) {
        throw new Error('URL returned HTML instead of raw C++ source');
      }
      const safeId = modId.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
      const dest = path.join(MODS_SOURCE_DIR, `${safeId}.omni.cpp`);
      fs.writeFileSync(dest, code, 'utf8');
      return { ok: true, id: safeId, filePath: dest };
    } catch (e) {
      appendErrorLog('mods:installFromLink', `${downloadUrl}: ${e.message}`);
      return { ok: false, error: `Download failed: ${e.message}` };
    }
  });

  ipcMain.handle('app:translateText', async (_, { text, targetLang }) => {
    return await translateTextCached(text, targetLang || 'ar');
  });

  // IPC: Windows Quick Tweaks (native Win32 registry + broadcast via wendo_injector.exe, zero PowerShell spawn)
  ipcMain.handle('tweaks:getAll', async () => {
    if (fs.existsSync(ENGINE_BIN)) {
      const res = await runExecFile(ENGINE_BIN, ['tweaks-get']);
      try {
        return JSON.parse(res.stdout);
      } catch {
        return {};
      }
    }
    return {};
  });

  ipcMain.handle('tweaks:apply', async (_, { key, value }) => {
    if (!fs.existsSync(ENGINE_BIN)) return { ok: false, error: 'Native engine missing' };
    const res = await runExecFile(ENGINE_BIN, ['tweaks-set', String(key || ''), value ? '1' : '0']);
    try {
      return JSON.parse(res.stdout);
    } catch {
      return { ok: res.ok, message: res.ok ? 'Applied to Windows immediately!' : res.stderr };
    }
  });

  // IPC: Config & Utilities
  ipcMain.handle('app:getConfig', async () =>
    readJsonSafe(CONFIG_FILE, {
      modsRepo: 'PyDevMedo/Omnilynx',
      themeAccent: 'indigo',
      autoInjectOnStart: false
    })
  );

  ipcMain.handle('app:saveConfig', async (_, config) => {
    writeJsonSafe(CONFIG_FILE, config);
    return { ok: true };
  });

  ipcMain.handle('app:openExternal', async (_, url) => {
    await shell.openExternal(url);
    return { ok: true };
  });

  ipcMain.handle('app:restartExplorer', async () => {
    return await runExecFile('powershell.exe', [
      '-NoProfile',
      '-Command',
      'Stop-Process -Name explorer -Force; Start-Sleep -Milliseconds 700; if (-not (Get-Process explorer -ErrorAction SilentlyContinue)) { Start-Process explorer.exe }'
    ]);
  });

  createWindow();

  // Adaptive on-demand background watcher: only runs when >= 1 installed mod is enabled
  const injectedPidsByMod = new Map();
  let watcherTimer = null;
  let watcherBusy = false;
  let watcherPollMs = 10000;

  async function runWatcherTick() {
    if (watcherBusy || !fs.existsSync(ENGINE_BIN)) return;
    watcherBusy = true;
    try {
      const state = readJsonSafe(STATE_FILE, { mods: {} });
      const enabledIds = Object.entries(state.mods || {})
        .filter(([k, v]) => v && v.enabled && findModSourceFile(k))
        .map(([k]) => k);
      if (enabledIds.length === 0) {
        injectedPidsByMod.clear();
        stopWatcher();
        return;
      }

      const listRes = await runExecFile(ENGINE_BIN, ['list']);
      let processes = [];
      try {
        const parsed = JSON.parse(listRes.stdout);
        if (parsed.ok && Array.isArray(parsed.processes)) {
          processes = parsed.processes;
        }
      } catch {
        return;
      }

      const alivePids = new Set(processes.map((p) => p.pid));
      for (const modId of [...injectedPidsByMod.keys()]) {
        if (!enabledIds.includes(modId)) injectedPidsByMod.delete(modId);
      }
      for (const modId of enabledIds) {
        const isExt = EXTERNAL_MOD_IDS.has(modId);
        const dllPath = getModActiveDllPath(modId, state);
        const srcPath = findModSourceFile(modId);
        if (!srcPath || (!isExt && !fs.existsSync(dllPath))) continue;

        let seen = injectedPidsByMod.get(modId);
        if (!seen) {
          seen = new Set();
          injectedPidsByMod.set(modId, seen);
        }
        for (const pid of [...seen]) {
          if (!alivePids.has(pid)) seen.delete(pid);
        }

        const { includes, excludes, hasToolMod } = getCachedModRules(modId, srcPath);
        if (hasToolMod && !isExt) {
          startToolModHost(modId, dllPath);
        }
        const targetSet = new Set(includes.map((t) => t.toLowerCase()));
        const appliedExtTargetsThisTick = new Set();
        for (const proc of processes) {
          const procName = String(proc.name || '').toLowerCase();
          if (proc.pid > 4 && targetSet.has(procName) && !excludes.has(procName) && !seen.has(proc.pid)) {
            if (isExt) {
              if (!appliedExtTargetsThisTick.has(procName)) {
                appliedExtTargetsThisTick.add(procName);
                const paramVal = extractFirstNumericSetting(state.mods[modId]?.settings);
                const res = await runExecFile(ENGINE_BIN, ['apply', modId, procName, 'on', paramVal]);
                try {
                  const p = JSON.parse(res.stdout);
                  if (p.ok) {
                    seen.add(proc.pid);
                    recordModDiag(modId, 'ACTIVE', true);
                  }
                } catch {
                  // ignore
                }
              } else {
                seen.add(proc.pid);
              }
            } else {
              const res = await runExecFile(ENGINE_BIN, ['inject', String(proc.pid), dllPath]);
              try {
                const p = JSON.parse(res.stdout);
                if (p.ok) {
                  seen.add(proc.pid);
                  recordModDiag(modId, 'ACTIVE', true, '', p.hooksCreated || 0);
                } else if (p.error && p.error !== 'Target process not found') {
                  seen.add(proc.pid);
                  recordModDiag(modId, 'INJECT_ERROR', false, p.error);
                }
              } catch {
                // ignore
              }
            }
          }
        }
      }
    } catch {
      // ignore background watcher errors
    } finally {
      watcherBusy = false;
    }
  }

  function stopWatcher() {
    if (watcherTimer) {
      clearInterval(watcherTimer);
      watcherTimer = null;
    }
  }

  function syncWatcherState() {
    const state = readJsonSafe(STATE_FILE, { mods: {} });
    const hasEnabledInstalled = Object.entries(state.mods || {}).some(
      ([k, v]) => v && v.enabled && findModSourceFile(k)
    );
    if (hasEnabledInstalled && !watcherTimer) {
      watcherTimer = setInterval(runWatcherTick, watcherPollMs);
    } else if (!hasEnabledInstalled && watcherTimer) {
      stopWatcher();
    }
  }

  // Query hardware profile once to adapt background poll interval
  if (fs.existsSync(ENGINE_BIN)) {
    runExecFile(ENGINE_BIN, ['sysinfo']).then((res) => {
      try {
        const info = JSON.parse(res.stdout);
        if (info.ok && typeof info.backgroundPollMs === 'number' && info.backgroundPollMs >= 5000) {
          watcherPollMs = info.backgroundPollMs;
        }
      } catch {}
      syncWatcherState();
    });
  }

  // IPC: Live Diagnostics & Telemetry
  ipcMain.handle('diagnostics:getReport', async () => {
    const appMetrics = app.getAppMetrics().map((m) => ({
      pid: m.pid,
      type: m.type,
      workingSetMB: Math.round((m.memory?.workingSetSize || 0) / 1024 * 10) / 10,
      privateMB: Math.round((m.memory?.privateBytes || 0) / 1024 * 10) / 10,
      cpuPercent: Math.round((m.cpu?.percentCPUUsage || 0) * 10) / 10
    }));
    const totalAppRamMB = Math.round(appMetrics.reduce((s, m) => s + m.workingSetMB, 0) * 10) / 10;
    const totalAppCpuPct = Math.round(appMetrics.reduce((s, m) => s + m.cpuPercent, 0) * 10) / 10;

    let nativeDiag = { ok: false, loadedMods: [] };
    if (fs.existsSync(ENGINE_BIN)) {
      const res = await runExecFile(ENGINE_BIN, ['diag', MODS_COMPILED_DIR]);
      try {
        nativeDiag = JSON.parse(res.stdout);
      } catch {}
    }

    const state = readJsonSafe(STATE_FILE, { mods: {} });
    const modStates = {};
    for (const [id, data] of Object.entries(state.mods || {})) {
      if (findModSourceFile(id)) {
        modStates[id] = {
          enabled: Boolean(data?.enabled),
          dllPath: data?.dllPath || null,
          diag: modDiagnostics.get(id) || null
        };
      }
    }

    return {
      timestamp: new Date().toISOString(),
      appMetrics,
      totalAppRamMB,
      totalAppCpuPct,
      system: {
        totalRamMB: nativeDiag.totalRamMB || 0,
        availRamMB: nativeDiag.availRamMB || 0,
        memLoadPct: nativeDiag.memLoadPct || 0
      },
      loadedDlls: nativeDiag.loadedMods || [],
      toolHosts: [...runningToolMods.keys()],
      watcherActive: Boolean(watcherTimer),
      watcherPollMs,
      modStates
    };
  });

  app.on('before-quit', () => {
    stopWatcher();
    for (const modId of [...runningToolMods.keys()]) {
      stopToolModHost(modId);
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
