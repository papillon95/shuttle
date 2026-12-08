// 扫描版 PDF 渲染成图片（src/pdfrender.js）：默认前 6 页、按页码翻页、每页是能打开的 JPEG
// 要在 Electron 里跑（用隐藏窗口画 canvas）：这里起一个最小的 Electron 主进程做检查
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const electron = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'electron.cmd' : 'electron');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-pdfrender-'));
const main = path.join(dir, 'main.js');
fs.writeFileSync(
  main,
  `const { app, BrowserWindow } = require('electron');
const fs = require('fs'), path = require('path');
app.on('window-all-closed', () => {}); // 真实应用里主窗口一直开着；这里关掉打印窗口时别让 Electron 自己退出
app.whenReady().then(async () => {
  const out = {};
  try {
    // 先用打印生成一个 8 页的 PDF
    const w = new BrowserWindow({ show: false });
    const pages = Array.from({ length: 8 }, (_, i) => '<div style="page-break-after:always;font-size:60px">第 ' + (i + 1) + ' 页</div>').join('');
    await w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<meta charset=utf-8>' + pages));
    const pdf = path.join(${JSON.stringify(dir)}, 'doc.pdf');
    fs.writeFileSync(pdf, await w.webContents.printToPDF({}));
    w.destroy();
    const { renderPdfPages } = require(${JSON.stringify(path.join(root, 'src', 'pdfrender.js'))});
    const a = await renderPdfPages(BrowserWindow, pdf, { outDir: path.join(${JSON.stringify(dir)}, 'a'), tmpDir: ${JSON.stringify(dir)} });
    const b = await renderPdfPages(BrowserWindow, pdf, { from: 7, to: 12, outDir: path.join(${JSON.stringify(dir)}, 'b'), tmpDir: ${JSON.stringify(dir)} });
    out.total = a.total;
    out.first = a.files.map((f) => f.page);
    out.next = b.files.map((f) => f.page);
    out.jpeg = [...a.files, ...b.files].every((f) => { const h = fs.readFileSync(f.path).subarray(0, 3); return h[0] === 0xff && h[1] === 0xd8 && fs.statSync(f.path).size > 2000; });
    out.leftover = fs.readdirSync(${JSON.stringify(dir)}).filter((n) => n.endsWith('.html')).length;
  } catch (e) { out.error = e.message; }
  console.log('RESULT ' + JSON.stringify(out));
  app.quit();
});
`,
);
const r = spawnSync(electron, [main], { encoding: 'utf8', timeout: 60000, env: { ...process.env, ELECTRON_ENABLE_LOGGING: '' } });
const line = (r.stdout || '').split('\n').find((l) => l.startsWith('RESULT '));
fs.rmSync(dir, { recursive: true, force: true });
if (!line) {
  console.error('Electron 没有输出结果', r.stderr?.slice(-500));
  process.exit(1);
}
const got = JSON.parse(line.slice(7));
let failed = 0;
const eq = (name, a, b) => (JSON.stringify(a) === JSON.stringify(b) ? console.log('ok -', name) : (failed++, console.log('FAIL -', name, JSON.stringify(a), '!==', JSON.stringify(b))));
eq('没有报错', got.error, undefined);
eq('总页数', got.total, 8);
eq('默认渲染前 6 页', got.first, [1, 2, 3, 4, 5, 6]);
eq('按页码翻页，超出总页数的不渲染', got.next, [7, 8]);
eq('每页是 JPEG 图片', got.jpeg, true);
eq('临时网页用完删掉', got.leftover, 0);
if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\n全部通过');
