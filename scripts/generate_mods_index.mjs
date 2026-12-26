import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MODS_DIR = path.resolve(__dirname, '..', 'mods');
const REPO = 'PyDevMedo/Omnilynx';

function extractMeta(code) {
  const metaMatch = code.match(/\/\/\s*==WindhawkMod==([\s\S]*?)\/\/\s*==\/WindhawkMod==/);
  const block = metaMatch ? metaMatch[1] : code.slice(0, 4000);
  const getOne = (key, fallback = '') => {
    const m = block.match(new RegExp(`//\\s*@${key}\\s+(.+)`));
    return m ? m[1].trim() : fallback;
  };
  const getMany = (key) => {
    const out = [];
    const re = new RegExp(`//\\s*@${key}\\s+(.+)`, 'g');
    let m;
    while ((m = re.exec(block)) !== null) {
      out.push(m[1].trim());
    }
    return out;
  };
  return {
    id: getOne('id'),
    name: getOne('name'),
    description: getOne('description'),
    version: getOne('version', '1.0.0'),
    author: getOne('author', 'Community'),
    github: getOne('github', ''),
    include: getMany('include'),
    exclude: getMany('exclude'),
    compilerOptions: getOne('compilerOptions', ''),
    os: getOne('os', '') || getOne('windows', '') || getOne('compatibility', ''),
    architectures: getMany('architecture').map((a) => a.toLowerCase())
  };
}

function detectOsSupport(id, name, desc, code, osTag) {
  const tag = String(osTag || '').trim().toLowerCase();
  if (tag) {
    const t10 = tag.includes('10');
    const t11 = tag.includes('11');
    if (tag === 'both' || tag === 'all' || (t10 && t11)) return 'both';
    if (t11) return 'win11';
    if (t10) return 'win10';
  }
  const readmeMatch = code.match(/\/\/\s*==WindhawkModReadme==([\s\S]*?)\/\/\s*==\/WindhawkModReadme==/);
  const readme = readmeMatch ? readmeMatch[1] : '';
  const titleText = `${id} ${name}`.toLowerCase();
  const rawBody = `${name} ${desc} ${readme}`.toLowerCase();
  const codeSample = code.slice(0, 12000);

  if (/\b(?:windows|win)\s*(?:10\s*(?:&|and|\/|,)\s*(?:windows\s*|win\s*)?11|11\s*(?:&|and|\/|,)\s*(?:windows\s*|win\s*)?10)\b/i.test(rawBody)) {
    return 'both';
  }

  const cleanedBody = rawBody
    .replace(/(?:like|as|from|than)\s+(?:in\s+)?windows\s*10/gi, '')
    .replace(/windows\s*10[\s-]*(?:style|look|era|classic|behavior|behaviour)/gi, '')
    .replace(/(?:like|as|from|than)\s+(?:in\s+)?windows\s*11/gi, '')
    .replace(/windows\s*11[\s-]*(?:style|look|era|behavior|behaviour)/gi, '');

  const targetsWin11 = /\b(?:windows\s*11\s*only|only\s*(?:on|for)\s*windows\s*11|(?:on|for|in|requires)\s+windows\s*11)\b/i.test(cleanedBody);
  const targetsWin10 = /\b(?:windows\s*10\s*only|only\s*(?:on|for)\s*windows\s*10|(?:on|for|in|requires)\s+windows\s*10)\b/i.test(cleanedBody);

  if (targetsWin11 && !targetsWin10) return 'win11';
  if (targetsWin10 && !targetsWin11) return 'win10';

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

function extractRealPreviewUrl(code) {
  const readmeMatch = code.match(/\/\/\s*==WindhawkModReadme==([\s\S]*?)\/\/\s*==\/WindhawkModReadme==/);
  const readme = readmeMatch ? readmeMatch[1] : '';
  if (!readme) return null;

  // 1. Markdown image ![alt](https://...)
  const mdImg = readme.match(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/i);
  if (mdImg && mdImg[1]) return mdImg[1];

  // 2. HTML <img src="https://...">
  const htmlImg = readme.match(/<img[^>]+src=["'](https?:\/\/[^"']+)["']/i);
  if (htmlImg && htmlImg[1]) return htmlImg[1];

  // 3. Direct image URL in readme
  const rawImg = readme.match(/(https?:\/\/[^\s)"'<>]+\.(?:png|jpe?g|gif|webp))/i);
  if (rawImg && rawImg[1]) return rawImg[1];

  return null;
}

function inferCategory(id, name, desc, includes) {
  const text = `${id} ${name} ${desc} ${includes.join(' ')}`.toLowerCase();
  if (text.includes('taskbar') || text.includes('tray')) return 'Taskbar';
  if (text.includes('start') || text.includes('menu') || text.includes('clock')) return 'Start & Shell';
  if (text.includes('explorer') || text.includes('folder') || text.includes('file')) return 'Explorer';
  if (text.includes('mica') || text.includes('acrylic') || text.includes('dark') || text.includes('opacity') || text.includes('aero')) return 'Visuals & FX';
  if (text.includes('alt-tab') || text.includes('window') || text.includes('snap') || text.includes('top')) return 'Productivity';
  return 'System';
}

const files = fs.readdirSync(MODS_DIR).filter((f) => f.endsWith('.wh.cpp')).sort();
const entries = [];
let withPreview = 0;

for (const file of files) {
  const fullPath = path.join(MODS_DIR, file);
  const stat = fs.statSync(fullPath);
  const code = fs.readFileSync(fullPath, 'utf8');
  const meta = extractMeta(code);
  const archs = meta.architectures || [];
  if (archs.length > 0 && !archs.some((a) => a === 'x86-64' || a === 'x86_64' || a === 'amd64' || a === 'all')) {
    continue;
  }
  if (/#include\s*[<"](?:winrt\/Microsoft\.UI|wil\/)/i.test(code)) {
    continue;
  }
  const id = (meta.id || file.replace(/\.wh\.cpp$/i, '')).trim();
  const preview = extractRealPreviewUrl(code);
  if (preview) withPreview++;

  entries.push({
    id,
    fileName: file,
    name: meta.name || id,
    description: meta.description || '',
    version: meta.version || '1.0.0',
    author: meta.author || 'Community',
    github: meta.github || '',
    include: meta.include,
    exclude: meta.exclude,
    compilerOptions: meta.compilerOptions,
    category: inferCategory(id, meta.name, meta.description, meta.include),
    osSupport: detectOsSupport(id, meta.name, meta.description, code, meta.os),
    previewImg: preview,
    preview_url: preview,
    size: stat.size,
    downloadUrl: `https://raw.githubusercontent.com/${REPO}/main/mods/${file}`,
    htmlUrl: `https://github.com/${REPO}/blob/main/mods/${file}`
  });
}

const json = JSON.stringify(entries, null, 2);
fs.writeFileSync(path.join(MODS_DIR, 'omnilynx-store.json'), json, 'utf8');
fs.writeFileSync(path.join(MODS_DIR, 'mods_index.json'), json, 'utf8');
console.log(`Indexed ${entries.length} mods (${withPreview} with embedded preview URLs).`);
