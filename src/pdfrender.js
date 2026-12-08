// 把 PDF 页面渲染成图片（扫描件没有文字层：渲染成图交给能看图的模型直接读，不用再装 OCR、写一次性脚本）。
// 在一个隐藏窗口里用自带的 pdf.js 画到 canvas 上，导出 JPEG。
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const PDFJS_DIR = path.join(__dirname, 'vendor', 'pdfjs');

const PAGE_HTML = (lib, worker, cmaps) => `<!doctype html><meta charset="utf-8"><body><script type="module">
import * as pdfjs from ${JSON.stringify(lib)};
pdfjs.GlobalWorkerOptions.workerSrc = ${JSON.stringify(worker)};
window.renderPdf = async (b64, from, to, maxSide) => {
  const bin = atob(b64);
  const data = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) data[i] = bin.charCodeAt(i);
  const doc = await pdfjs.getDocument({ data, cMapUrl: ${JSON.stringify(cmaps)}, cMapPacked: true, isEvalSupported: false }).promise;
  const total = doc.numPages;
  const pages = [];
  for (let n = Math.max(1, from); n <= Math.min(total, to); n++) {
    const page = await doc.getPage(n);
    const v1 = page.getViewport({ scale: 1 });
    const scale = Math.min(3, maxSide / Math.max(v1.width, v1.height));
    const vp = page.getViewport({ scale });
    const c = document.createElement('canvas');
    c.width = Math.round(vp.width);
    c.height = Math.round(vp.height);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    pages.push({ n, data: c.toDataURL('image/jpeg', 0.85) });
    page.cleanup();
  }
  await doc.destroy();
  return { total, pages };
};
window.pdfReady = true;
</script></body>`;

/**
 * 渲染 PDF 的第 from..to 页（最多 maxPages 页），每页长边约 maxSide 像素，存成 JPEG。
 * 返回 { total, files: [{ page, path }] }
 */
async function renderPdfPages(BrowserWindow, abs, { from = 1, to = 0, maxPages = 6, maxSide = 1600, outDir, tmpDir } = {}) {
  const buf = fs.readFileSync(abs);
  const start = Math.max(1, Math.floor(from) || 1);
  const end = start + maxPages - 1;
  const last = to && to >= start ? Math.min(to, end) : end;
  const dir = tmpDir || require('os').tmpdir();
  fs.mkdirSync(dir, { recursive: true });
  const html = path.join(dir, `pdfrender-${process.pid}-${Date.now().toString(36)}.html`);
  fs.writeFileSync(html, PAGE_HTML(pathToFileURL(path.join(PDFJS_DIR, 'pdf.min.mjs')).href, pathToFileURL(path.join(PDFJS_DIR, 'pdf.worker.min.mjs')).href, pathToFileURL(path.join(PDFJS_DIR, 'cmaps')).href + '/'));
  const win = new BrowserWindow({ show: false, width: 800, height: 600, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, offscreen: false } });
  try {
    await win.loadFile(html);
    for (let i = 0; i < 100; i++) {
      if (await win.webContents.executeJavaScript('!!window.pdfReady')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const r = await win.webContents.executeJavaScript(`renderPdf(${JSON.stringify(buf.toString('base64'))}, ${start}, ${last}, ${Math.round(maxSide)})`);
    fs.mkdirSync(outDir, { recursive: true });
    const stem = path.basename(abs, path.extname(abs)).replace(/[^\w一-龥-]+/g, '_').slice(0, 40) || 'pdf';
    const files = r.pages.map((p) => {
      const f = path.join(outDir, `${stem}-p${p.n}-${Date.now().toString(36)}.jpg`);
      fs.writeFileSync(f, Buffer.from(p.data.split(',')[1], 'base64'));
      return { page: p.n, path: f };
    });
    return { total: r.total, files };
  } finally {
    win.destroy();
    fs.rmSync(html, { force: true });
  }
}

module.exports = { renderPdfPages };
