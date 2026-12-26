const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');

exports.default = async function afterPack(context) {
  const exePath = path.join(context.appOutDir, 'Omnilynx.exe');
  const icoPath = path.resolve(__dirname, '..', 'public', 'omnilynx-logo.ico');
  if (!fs.existsSync(exePath) || !fs.existsSync(icoPath)) return;

  const cacheRoot = path.join(process.env.LOCALAPPDATA || '', 'electron-builder', 'Cache', 'winCodeSign');
  if (!fs.existsSync(cacheRoot)) return;

  let rcedit = null;
  for (const dir of fs.readdirSync(cacheRoot)) {
    const candidate = path.join(cacheRoot, dir, 'rcedit-x64.exe');
    if (fs.existsSync(candidate)) {
      rcedit = candidate;
      break;
    }
  }
  if (!rcedit) return;

  execFileSync(rcedit, [exePath, '--set-icon', icoPath], { stdio: 'inherit' });
  console.log('Embedded icon into:', exePath);
};
