// 文档转换：Markdown / 文本 → 网页（转 PDF 的前一步）；macOS 上 .doc / Markdown → .docx。PDF 那一步要 Electron，在客户端里实测
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const dc = require('../src/docconvert.js');
const docs = require('../src/docs.js');
let fails = 0;
const ok = (c, m) => (c ? console.log('✓', m) : (fails++, console.log('✗', m)));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-'));
fs.writeFileSync(path.join(dir, '周报.md'), '# 周报\n\n- 完成 **画布**\n\n| 项目 | 状态 |\n|---|---|\n| A | 完成 |\n');
fs.writeFileSync(path.join(dir, 'a.txt'), '第一行 <b>不是标签</b>\n第二行');
const h1 = await dc.toHtml(path.join(dir, '周报.md'), dir, {});
const t1 = fs.readFileSync(h1.html, 'utf8');
ok(/h1/.test(t1) && /<table>/.test(t1) && /<b>画布<\/b>/.test(t1) && /<meta charset="utf-8">/.test(t1), 'Markdown 转成带标题、表格、粗体的网页');
const h2 = await dc.toHtml(path.join(dir, 'a.txt'), dir, {});
ok(/&lt;b&gt;不是标签/.test(fs.readFileSync(h2.html, 'utf8')), '文本里的尖括号被转义，不会当成网页标签');
let err = '';
await dc.toHtml(path.join(dir, 'x.xyz'), dir, {}).catch((e) => (err = e.message));
ok(/unsupported/.test(err), `不支持的格式给出说明：${err}`);
{
  // Markdown → docx 用自带的生成器：标题是 Word 的「标题」样式，表格是真表格（textutil 会把表格摊成文字）
  const r2 = await dc.convert(path.join(dir, '周报.md'), 'docx', path.join(dir, 'out', '周报.docx'), { tmpDir: dir });
  const xml = execFileSync('unzip', ['-p', r2.output, 'word/document.xml'], { encoding: 'utf8' });
  const t2 = await docs.readDocument(r2.output);
  ok(r2.how === 'builtin' && /周报/.test(t2) && /画布/.test(t2), 'Markdown 转 .docx，内容完整');
  ok(/<w:tbl>/.test(xml) && /<w:pStyle w:val="Heading1"\/>/.test(xml), 'Markdown 转 .docx：表格、标题保留');
  ok(!/\*\*/.test(t2) && !/^#/m.test(t2), 'Markdown 转 .docx：不留 ** 和 # 符号');
  execFileSync('unzip', ['-tq', r2.output]);
}
if (process.platform === 'darwin' && fs.existsSync('/usr/bin/textutil')) {
  fs.writeFileSync(path.join(dir, 'a.html'), '<html><meta charset="utf-8"><body><h1>劳务合同书</h1><p>甲方：测试公司</p></body></html>');
  execFileSync('/usr/bin/textutil', ['-convert', 'doc', path.join(dir, 'a.html'), '-output', path.join(dir, '合同.doc')]);
  const r = await dc.convert(path.join(dir, '合同.doc'), 'docx', path.join(dir, 'out', '合同.docx'), { tmpDir: dir });
  ok(r.how === 'textutil' && /劳务合同书/.test(await docs.readDocument(r.output)), '.doc 转 .docx，内容完整');
  const h3 = await dc.toHtml(path.join(dir, '合同.doc'), dir, { readDocument: docs.readDocument });
  ok(!h3.lossy && /劳务合同书/.test(fs.readFileSync(h3.html, 'utf8')), '.doc 转网页保留排版（textutil）');
  // python-docx 写 italic=False / bold=False 会留下 <w:i w:val="0"/>：textutil 当成斜体，整篇变斜（AI 自查时被带偏反复改）
  const src = path.join(dir, '纪要.docx');
  execFileSync('python3', ['-c', `from docx import Document
from docx.shared import Cm
d=Document()
r=d.add_paragraph().add_run('标题不斜体'); r.bold=True; r.italic=False
r=d.add_paragraph().add_run('正文不加粗'); r.bold=False; r.italic=False
r=d.add_paragraph().add_run('真斜体'); r.italic=True
t=d.add_table(rows=1, cols=2); t.style='Table Grid'
t.cell(0,0).text='会议名称'; t.cell(0,1).text='项目周例会'
d.save(r'''${src}''')`]);
  const h4 = await dc.toHtml(src, dir, { readDocument: docs.readDocument, readZip: docs.readZip });
  const html4 = fs.readFileSync(h4.html, 'utf8');
  ok(!/<i>[^<]*标题不斜体/.test(html4) && !/<i>[^<]*正文不加粗/.test(html4) && !/<b>[^<]*正文不加粗/.test(html4), 'Word 里写明「不斜体 / 不加粗」的文字转出来不是斜体 / 粗体');
  ok(/<i>[^<]*真斜体/.test(html4), '真斜体还是斜体');
  ok(/<b>[^<]*标题不斜体/.test(html4), '加粗还是加粗');
  ok(/table\{width:100%/.test(html4), '表格占满版面宽度（不挤成一条）');
  ok(!fs.readdirSync(dir).some((n) => /^clean-/.test(n)), '中间文件清理掉了');
  const before = fs.readdirSync(dir).filter((n) => n.endsWith('.html')).length;
  const { BrowserWindow } = await import('electron').catch(() => ({}));
  if (BrowserWindow) {
    await dc.convert(src, 'pdf', path.join(dir, 'out', '纪要.pdf'), { BrowserWindow, readDocument: docs.readDocument, readZip: docs.readZip, tmpDir: dir });
    ok(fs.readdirSync(dir).filter((n) => n.endsWith('.html')).length === before, '转 PDF 后中间网页删掉了');
  }
} else console.log('跳过 .docx 转换（不是 macOS）');
fs.rmSync(dir, { recursive: true, force: true });
console.log(fails ? `\n${fails} 项失败` : '\n全部通过');
process.exit(fails ? 1 : 0);
