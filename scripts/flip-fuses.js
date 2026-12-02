// 打包后、签名前关掉 Electron 里几个对我们没用、但会被人利用的开关（Electron 叫 fuses）。
// 开关就写在 Electron 程序文件里：一段固定的标记字符串后面跟着版本号、个数、每个开关一个字节（'0' 关 / '1' 开）。
// 不装 @electron/fuses，直接按这个格式改字节；改完要重新签名（mac 的 afterPack 里随后就会 ad-hoc 签名，Windows 由签名步骤处理）。
//
// 关掉的：
//  - RunAsNode：设了 ELECTRON_RUN_AS_NODE 就能把 Shuttle 当成普通 node 跑任意脚本（借用 Shuttle 的系统授权）
//  - NodeOptions：NODE_OPTIONS 环境变量能往进程里注入代码
//  - NodeCliInspect：--inspect 参数能远程调试、执行任意代码
// 保留的：
//  - GrantFileProtocolExtraPrivileges：关掉后主界面从 app.asar 里加载页面会报 ERR_FILE_NOT_FOUND（实测）。
//    它带来的风险（本地网页读别的文件）在 browser.js 里对内置浏览器单独拦了：file:// 只放行工作文件夹里的
// 打开的：
//  - OnlyLoadAppFromAsar：只从 app.asar 加载程序，不认旁边放的 app 文件夹
const fs = require('fs');
const path = require('path');

const SENTINEL = Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX');
// FuseV1 的顺序（Electron 官方 @electron/fuses 里的 FuseV1Options）
const FUSE = { RunAsNode: 0, EnableCookieEncryption: 1, EnableNodeOptionsEnvironmentVariable: 2, EnableNodeCliInspectArguments: 3, EnableEmbeddedAsarIntegrityValidation: 4, OnlyLoadAppFromAsar: 5, LoadBrowserProcessSpecificV8Snapshot: 6, GrantFileProtocolExtraPrivileges: 7 };
const WANT = { RunAsNode: false, EnableNodeOptionsEnvironmentVariable: false, EnableNodeCliInspectArguments: false, OnlyLoadAppFromAsar: true };

function flipFile(file) {
  const buf = fs.readFileSync(file);
  const at = buf.indexOf(SENTINEL);
  if (at < 0) throw new Error('fuse sentinel not found in ' + file);
  if (buf.indexOf(SENTINEL, at + 1) >= 0) throw new Error('fuse sentinel found twice in ' + file);
  const base = at + SENTINEL.length;
  const version = buf[base];
  const count = buf[base + 1];
  if (version !== 1) throw new Error('unknown fuse version ' + version);
  const changed = [];
  for (const [name, on] of Object.entries(WANT)) {
    const i = FUSE[name];
    if (i >= count) continue; // 这个版本的 Electron 还没有这个开关
    const pos = base + 2 + i;
    const cur = buf[pos];
    if (cur !== 0x30 && cur !== 0x31) continue; // 'r'：已移除的开关
    const next = on ? 0x31 : 0x30;
    if (cur !== next) {
      buf[pos] = next;
      changed.push(`${name}=${on ? 'on' : 'off'}`);
    }
  }
  if (changed.length) fs.writeFileSync(file, buf);
  return changed;
}

/** 返回要改的 Electron 程序文件 */
function targetsFor(appOutDir, platform, productFilename) {
  if (platform === 'darwin') {
    return [path.join(appOutDir, `${productFilename}.app`, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Versions', 'A', 'Electron Framework')];
  }
  if (platform === 'win32') return [path.join(appOutDir, `${productFilename}.exe`)];
  return [path.join(appOutDir, productFilename.toLowerCase()), path.join(appOutDir, productFilename)].filter((f) => fs.existsSync(f)).slice(0, 1);
}

function flipApp(context) {
  const files = targetsFor(context.appOutDir, context.electronPlatformName, context.packager.appInfo.productFilename);
  for (const f of files) {
    const changed = flipFile(f);
    console.log('  • fuses', path.basename(f), changed.length ? changed.join(', ') : '(already set)');
  }
}

module.exports = { flipFile, flipApp, FUSE, WANT };
