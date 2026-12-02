// macOS 打包后、做 dmg 之前，给整个 App 补一个完整的 ad-hoc 签名（不需要苹果开发者账号）。
// 不签的话，Apple 芯片的 Mac 从网上下载后会提示「已损坏，无法打开」，而且没有「仍要打开」的选项；
// 签了以后提示的是「无法验证开发者」，用户可以在「系统设置 → 隐私与安全性」里点「仍要打开」。
// 以后有了开发者证书，换成正式签名 + 公证即可去掉这个钩子。
const { execFileSync } = require('child_process');
const path = require('path');

exports.default = async function (context) {
  // 所有平台：先关掉 Electron 里不需要的危险开关（改的是程序文件，必须在签名之前）
  require('./flip-fuses').flipApp(context);
  if (context.electronPlatformName !== 'darwin') return;
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  // 终端用的 node-pty 靠 spawn-helper 启动 shell，必须有可执行权限（npm 解压后有时没有）
  const fs = require('fs');
  const ptyDir = path.join(app, 'Contents', 'Resources', 'app.asar.unpacked', 'node_modules', 'node-pty', 'prebuilds');
  if (fs.existsSync(ptyDir)) {
    for (const d of fs.readdirSync(ptyDir)) {
      const helper = path.join(ptyDir, d, 'spawn-helper');
      if (fs.existsSync(helper)) fs.chmodSync(helper, 0o755);
    }
  }
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
  console.log('  • ad-hoc signed', app);
};
