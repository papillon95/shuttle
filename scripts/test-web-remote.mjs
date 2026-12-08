// 手机远程控制网页端到端测试（Electron 打开真实网页 + 模拟服务器和电脑）：见 scripts/e2e/remote-page.cjs
import { runElectronSpec } from './lib/run-electron.mjs';
runElectronSpec('remote-page.cjs');
