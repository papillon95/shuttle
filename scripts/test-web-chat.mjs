// 网页版聊天端到端测试（Electron 打开真实页面 + 模拟后端）：见 scripts/e2e/chat-page.cjs
import { runElectronSpec } from './lib/run-electron.mjs';
runElectronSpec('chat-page.cjs');
