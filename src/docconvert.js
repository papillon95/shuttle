// 文档格式转换（AI 的 convert_document 工具）：Word / Markdown / 网页 / 文本 → PDF，老 Word / RTF / 网页 / 文本 → .docx。
// 不让 AI 到处找工具、往用户电脑上装包、写一堆一次性脚本：
// - 转 PDF：Windows 上装了 Word 就让 Word 直接导出（排版最准）；其他情况先变成网页，再用 Shuttle 自带的浏览器内核打印成 PDF
// - Word → 网页：macOS 用系统自带的 textutil；都不行时退回到只保留文字和段落的简单网页
// - 转 .docx：Markdown 用自带的生成器（保留标题、表格、列表）；其他 Windows 用 Word，macOS 用 textutil
const fs = require('fs');
const path = require('path');
const os = require('os');
const vm = require('vm');
const { execFile } = require('child_process');
const { markdownFileToDocx, zip } = require('./mddocx');

const run = (cmd, args, timeout = 120000) =>
  new Promise((ok, fail) => execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 8 << 20 }, (e, out, err) => (e ? fail(new Error(String(err || e.message).trim().slice(0, 300))) : ok(String(out)))));

const WORD_EXT = /\.(docx?|docm|dotx?|rtf|odt|wps)$/i;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const PAGE_CSS = `body{font-family:-apple-system,"PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif;font-size:12pt;line-height:1.7;color:#111;margin:0}
h1,.h1{font-size:20pt}h2,.h2{font-size:16pt}h3,.h3{font-size:13pt}.h{font-weight:700;margin:16px 0 8px;line-height:1.4}.h4,.h5,.h6{font-size:12pt}blockquote,.quote{border-left:3px solid #ccc;margin:8px 0;padding:2px 12px;color:#555}table{border-collapse:collapse;width:100%;margin:8px 0}td,th{border:1px solid #999;padding:4px 8px;vertical-align:top}
th{background:#eef2f7}pre,code{font-family:Menlo,Consolas,monospace;font-size:10pt}pre{white-space:pre-wrap;background:#f6f8fa;padding:8px;border-radius:4px}img{max-width:100%}`;
const wrapHtml = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>${PAGE_CSS}</style></head><body>${body}</body></html>`;

/** Markdown → 网页（用界面里同一套 Markdown 渲染） */
let mdFn = null;
function markdownHtml(text) {
  if (!mdFn) {
    const ctx = { esc, T: (k) => k };
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'renderer', 'markdown.js'), 'utf8') + ';this.md = md;', ctx);
    mdFn = ctx.md;
  }
  return mdFn(text);
}

/** Windows：用 Word 打开再另存（17 = PDF，16 = docx）。没装 Word 会抛错 */
async function wordSaveAs(input, output, format) {
  const ps = `$ErrorActionPreference='Stop';$w=New-Object -ComObject Word.Application;$w.Visible=$false;$w.DisplayAlerts=0;try{$d=$w.Documents.Open('${input.replace(/'/g, "''")}',$false,$true);$d.SaveAs2('${output.replace(/'/g, "''")}',${format});$d.Close($false)}finally{$w.Quit()}`;
  await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], 180000);
  if (!fs.existsSync(output) || !fs.statSync(output).size) throw new Error('Word did not produce the file');
}

// textutil 读 docx 的两个毛病（转出来的 PDF 跟 Word 里看到的不一样，AI 自查时还会被带偏、反复改）：
// 1. 明确写着「关掉」的格式（<w:i w:val="0"/>，python-docx 设 italic=False 就会这样写）它当成「打开」：整篇变斜体 / 加粗
// 2. 表格宽度全丢，按内容挤成很窄的一条
// 转之前把「关掉」的标记去掉（Word 里没写本来就等于不加，效果一样）；转完给表格补上占满版面宽度
const OFF_PROPS = /<w:(?:b|bCs|i|iCs|strike|dstrike|caps|smallCaps|vanish|outline|shadow|emboss|imprint)\s+w:val="(?:0|false|off)"\s*\/>|<w:u\s+w:val="none"\s*\/>/g;
const DOCX_PARTS = /^word\/(?:document|styles|numbering|footnotes|endnotes|header\d*|footer\d*)\.xml$/;
function cleanDocxForTextutil(input, tmpDir, readZip) {
  if (!/\.(docx|docm|dotx)$/i.test(input) || !readZip) return null;
  try {
    const z = readZip(fs.readFileSync(input));
    let changed = false;
    const files = z.names().map((name) => {
      const data = z.data(name);
      if (!DOCX_PARTS.test(name)) return [name, data];
      const xml = data.toString('utf8');
      const fixed = xml.replace(OFF_PROPS, '');
      if (fixed !== xml) changed = true;
      return [name, fixed];
    });
    if (!changed) return null;
    const out = path.join(tmpDir, `clean-${Date.now().toString(36)}${path.extname(input)}`);
    fs.writeFileSync(out, zip(files));
    return out;
  } catch {
    return null; // 读不了就按原文件转
  }
}
const TABLE_FIX_CSS = '<style>table{width:100%!important;border-collapse:collapse}</style>';

/** 任意支持的文档 → 一个能打印的网页文件；返回网页路径和说明（是否丢了排版） */
async function toHtml(input, tmpDir, { readDocument, readZip } = {}) {
  const ext = path.extname(input).toLowerCase();
  const name = path.basename(input, ext);
  if (ext === '.html' || ext === '.htm') return { html: input };
  const out = path.join(tmpDir, `${name}-${Date.now().toString(36)}.html`);
  if (ext === '.md' || ext === '.markdown') {
    fs.writeFileSync(out, wrapHtml(name, markdownHtml(fs.readFileSync(input, 'utf8'))));
    return { html: out };
  }
  if (ext === '.txt' || ext === '.log' || ext === '.csv') {
    fs.writeFileSync(out, wrapHtml(name, `<pre>${esc(fs.readFileSync(input, 'utf8'))}</pre>`));
    return { html: out };
  }
  if (WORD_EXT.test(input)) {
    if (process.platform === 'darwin') {
      const clean = cleanDocxForTextutil(input, tmpDir, readZip);
      try {
        await run('/usr/bin/textutil', ['-convert', 'html', '-output', out, clean || input]);
        if (fs.existsSync(out)) {
          fs.writeFileSync(out, fs.readFileSync(out, 'utf8').replace(/<\/head>/i, TABLE_FIX_CSS + '</head>'));
          return { html: out };
        }
      } catch {
      } finally {
        if (clean) fs.rmSync(clean, { force: true });
      }
    }
    // 退路：只取文字（段落、表格按行），排版会丢
    if (readDocument) {
      const text = await readDocument(input);
      const body = text
        .split(/\n{2,}/)
        .map((p) => `<p>${esc(p).replace(/\n/g, '<br>').replace(/\t/g, '&emsp;')}</p>`)
        .join('');
      fs.writeFileSync(out, wrapHtml(name, body));
      return { html: out, lossy: true };
    }
  }
  throw new Error(`unsupported: ${ext || 'no extension'}`);
}

/** 网页 → PDF：Shuttle 自带的浏览器内核打印（关掉网页脚本） */
async function htmlToPdf(BrowserWindow, html, output) {
  const win = new BrowserWindow({ show: false, width: 900, height: 1200, webPreferences: { javascript: false, sandbox: true, contextIsolation: true, nodeIntegration: false } });
  try {
    await win.loadFile(html);
    await new Promise((r) => setTimeout(r, 300)); // 等图片、字体
    const pdf = await win.webContents.printToPDF({ pageSize: 'A4', printBackground: true, margins: { marginType: 'default' } });
    fs.writeFileSync(output, pdf);
  } finally {
    if (!win.isDestroyed()) win.destroy();
  }
}

/**
 * 转换。to：pdf / docx。返回 { output, how, lossy }；出错抛出能看懂的错误
 * deps：{ BrowserWindow, readDocument, readZip, tmpDir }
 */
async function convert(input, to, output, deps) {
  if (!fs.existsSync(input)) throw new Error(`not found: ${input}`);
  const tmpDir = deps.tmpDir || os.tmpdir();
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(path.dirname(output), { recursive: true });
  if (to === 'pdf') {
    if (process.platform === 'win32' && WORD_EXT.test(input)) {
      try {
        await wordSaveAs(input, output, 17);
        return { output, how: 'word' };
      } catch {}
    }
    const h = await toHtml(input, tmpDir, deps);
    try {
      await htmlToPdf(deps.BrowserWindow, h.html, output);
    } finally {
      if (h.html !== input) fs.rmSync(h.html, { force: true }); // 中间网页用完就删，不留在临时文件夹里让 AI 误以为是产物
    }
    return { output, how: 'browser', lossy: !!h.lossy };
  }
  if (to === 'docx') {
    // Markdown 自己生成（textutil 会丢表格和标题，Word 不认 Markdown）
    if (/\.(md|markdown)$/i.test(input)) {
      markdownFileToDocx(input, output);
      return { output, how: 'builtin' };
    }
    if (process.platform === 'win32') {
      await wordSaveAs(input, output, 16);
      return { output, how: 'word' };
    }
    if (process.platform === 'darwin') {
      await run('/usr/bin/textutil', ['-convert', 'docx', '-output', output, input]);
      if (!fs.existsSync(output)) throw new Error('textutil did not produce the file');
      return { output, how: 'textutil' };
    }
    throw new Error('docx conversion needs Word (Windows) or macOS');
  }
  throw new Error(`unsupported target: ${to}`);
}

module.exports = { convert, toHtml, markdownHtml, WORD_EXT };
