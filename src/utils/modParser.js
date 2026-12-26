import yaml from 'js-yaml';

export function parseModSource(code = '', fallbackId = 'unknown-mod') {
  const meta = {
    id: fallbackId,
    name: fallbackId,
    description: '',
    version: '1.0.0',
    author: 'Unknown',
    github: '',
    homepage: '',
    include: [],
    exclude: [],
    compilerOptions: '',
    os: '',
    architectures: []
  };

  const metaMatch = code.match(/\/\/\s*==WindhawkMod==([\s\S]*?)\/\/\s*==\/WindhawkMod==/);
  if (metaMatch) {
    const lines = metaMatch[1].split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/\/\/\s*@(\w+)\s+(.*)/);
      if (!m) continue;
      const key = m[1].trim();
      const val = m[2].trim();
      if (key === 'include' || key === 'exclude') {
        meta[key].push(val);
      } else if (key === 'architecture') {
        meta.architectures.push(val.toLowerCase());
      } else if (key === 'os' || key === 'windows' || key === 'compatibility') {
        meta.os = val;
      } else if (key in meta) {
        meta[key] = val;
      }
    }
  }

  let readme = '';
  const readmeMatch = code.match(
    /\/\/\s*==WindhawkModReadme==\s*\/\*([\s\S]*?)\*\/\s*\/\/\s*==\/WindhawkModReadme==/
  );
  if (readmeMatch) {
    readme = readmeMatch[1].trim();
  }

  let settingsSchema = [];
  const settingsMatch = code.match(
    /\/\/\s*==WindhawkModSettings==\s*\/\*([\s\S]*?)\*\/\s*\/\/\s*==\/WindhawkModSettings==/
  );
  if (settingsMatch) {
    try {
      const parsed = yaml.load(settingsMatch[1]);
      if (Array.isArray(parsed)) {
        settingsSchema = parsed.map((item) => {
          const keys = Object.keys(item || {}).filter((k) => !k.startsWith('$'));
          const key = keys[0] || 'setting';
          const defaultValue = item[key];

          // Normalize $options (Windhawk uses array of {value: label} objects)
          let options = null;
          if (Array.isArray(item.$options)) {
            options = item.$options.map((opt) => {
              if (typeof opt === 'object' && opt !== null) {
                const [val, label] = Object.entries(opt)[0] || ['', ''];
                return { value: val, label: String(label) };
              }
              return { value: String(opt), label: String(opt) };
            });
          }

          let type = 'string';
          if (options) type = 'select';
          else if (Array.isArray(defaultValue)) type = 'array';
          else if (typeof defaultValue === 'boolean') type = 'boolean';
          else if (typeof defaultValue === 'number') type = 'number';

          return {
            key,
            defaultValue,
            type,
            name: item.$name || key,
            description: item.$description || '',
            options
          };
        });
      }
    } catch {
      // ignore malformed YAML
    }
  }

  const haystack = `${meta.id} ${meta.name} ${meta.description} ${meta.include.join(' ')}`.toLowerCase();
  let category = 'System';
  if (haystack.includes('taskbar')) category = 'Taskbar';
  else if (haystack.includes('start') || haystack.includes('notification')) category = 'Start & Shell';
  else if (haystack.includes('explorer') || haystack.includes('file')) category = 'Explorer';
  else if (haystack.includes('translucent') || haystack.includes('animation') || haystack.includes('cursor'))
    category = 'Visuals & FX';
  else if (haystack.includes('chrome') || haystack.includes('alt-tab') || haystack.includes('clipboard'))
    category = 'Productivity';

  const osSupport = detectOsSupport({
    id: meta.id,
    name: meta.name,
    description: meta.description,
    readme,
    code,
    osTag: meta.os
  });

  const archSupported =
    meta.architectures.length === 0 ||
    meta.architectures.some((a) => a === 'x86-64' || a === 'x86_64' || a === 'amd64' || a === 'all');

  return { meta, readme, settingsSchema, category, osSupport, archSupported };
}

export function detectOsSupport({ id = '', name = '', description = '', readme = '', code = '', osTag = '' } = {}) {
  const tag = String(osTag || '').trim().toLowerCase();
  if (tag) {
    const t10 = tag.includes('10');
    const t11 = tag.includes('11');
    if (tag === 'both' || tag === 'all' || (t10 && t11)) return 'both';
    if (t11) return 'win11';
    if (t10) return 'win10';
  }

  const titleText = `${id} ${name}`.toLowerCase();
  const rawBody = `${name} ${description} ${readme}`.toLowerCase();
  const codeSample = String(code || '').slice(0, 12000);

  // Explicit both-OS phrases
  if (/\b(?:windows|win)\s*(?:10\s*(?:&|and|\/|,)\s*(?:windows\s*|win\s*)?11|11\s*(?:&|and|\/|,)\s*(?:windows\s*|win\s*)?10)\b/i.test(rawBody)) {
    return 'both';
  }

  // Strip comparative phrases ("like in Windows 10", "Windows 10 style", "from Windows 10")
  const cleanedBody = rawBody
    .replace(/(?:like|as|from|than)\s+(?:in\s+)?windows\s*10/gi, '')
    .replace(/windows\s*10[\s-]*(?:style|look|era|classic|behavior|behaviour)/gi, '')
    .replace(/(?:like|as|from|than)\s+(?:in\s+)?windows\s*11/gi, '')
    .replace(/windows\s*11[\s-]*(?:style|look|era|behavior|behaviour)/gi, '');

  // Explicit target OS phrases
  const targetsWin11 = /\b(?:windows\s*11\s*only|only\s*(?:on|for)\s*windows\s*11|(?:on|for|in|requires)\s+windows\s*11)\b/i.test(cleanedBody);
  const targetsWin10 = /\b(?:windows\s*10\s*only|only\s*(?:on|for)\s*windows\s*10|(?:on|for|in|requires)\s+windows\s*10)\b/i.test(cleanedBody);

  if (targetsWin11 && !targetsWin10) return 'win11';
  if (targetsWin10 && !targetsWin11) return 'win10';

  // Strong title/ID signals
  if (/\b(windows[-_\s]*11|win11)\b/i.test(titleText) && !targetsWin10) return 'win11';
  if (/\b(windows[-_\s]*10|win10)\b/i.test(titleText) && !targetsWin11) return 'win10';

  const hasWin11 =
    /\b(windows\s*11|win\s*11|win11|22000|22621|22631|26100)\b/i.test(cleanedBody) ||
    /\b(DWMWA_WINDOW_CORNER_PREFERENCE|DWMWA_SYSTEMBACKDROP_TYPE|DWMWA_BORDER_COLOR|Taskbar\.View\.dll|StartDocked\.dll)\b/.test(codeSample);

  const hasWin10 = /\b(windows\s*10|win\s*10|win10|19041|19042|19043|19044|19045)\b/i.test(cleanedBody);

  if (hasWin11 && !hasWin10) return 'win11';
  if (hasWin10 && !hasWin11) return 'win10';
  return 'both';
}

export function createNewModTemplate(modId = 'my-custom-mod', modName = 'My Custom Mod') {
  return `// ==WindhawkMod==
// @id              ${modId}
// @name            ${modName}
// @description     Custom Windows modification built with Omnilynx Studio
// @version         1.0.0
// @author          Omnilynx User
// @include         notepad.exe
// @os              both
// @compilerOptions -luser32
// ==/WindhawkMod==

// ==WindhawkModReadme==
/*
# ${modName}
Describe what your mod does here. Supports **Markdown** formatting.
*/
// ==/WindhawkModReadme==

// ==WindhawkModSettings==
/*
- enabled: true
  $name: Enable Feature
  $description: Turn this feature on or off
- opacity: 240
  $name: Window Opacity (50-255)
*/
// ==/WindhawkModSettings==

#include "wendo_mod.h"

BOOL Wh_ModInit() {
    Wh_Log(L"${modName} loaded successfully!");
    return TRUE;
}

void Wh_ModUninit() {
    Wh_Log(L"${modName} unloaded!");
}

void Wh_ModSettingsChanged() {
    Wh_Log(L"${modName} settings changed!");
}
`;
}
