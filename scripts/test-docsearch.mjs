// 搜索能搜到 Word / Excel / 老 .doc 里的文字（tools.search）：行号和 read_file 一致、glob 能过滤、
// 坏文件 / 加密文件安静跳过、文本文件的结果照常、同一份文档第二次搜索走缓存。
// 用法：node scripts/test-docsearch.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const tools = require('../src/tools.js');

let failed = 0;
const ok = (name, v, extra = '') => (v ? console.log('ok -', name) : (failed++, console.log('FAIL -', name, extra)));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-docsearch-'));
const word = (html, out, fmt) => {
  const tmp = path.join(os.tmpdir(), `docsearch-${process.pid}.html`);
  fs.writeFileSync(tmp, `<html><head><meta charset="utf-8"></head><body>${html}</body></html>`);
  execFileSync('/usr/bin/textutil', ['-convert', fmt, tmp, '-output', out]);
  fs.rmSync(tmp);
};
const pad = Array.from({ length: 40 }, (_, i) => `<p>1.${i + 1} 投标人应提供完整的技术资料和售后服务承诺。</p>`).join('');
fs.mkdirSync(path.join(dir, '规范书'));
word(`<h1>室外机器人技术规范书</h1>${pad}<table border="1"><tr><td>防护等级</td><td>≥IP55</td></tr></table>`, path.join(dir, '规范书', '01-室外.docx'), 'docx');
word(`<h1>固定杆</h1>${pad}<p>防护等级：IP66</p>`, path.join(dir, '规范书', '02-固定杆.doc'), 'doc');
execFileSync('python3', ['-c', `import openpyxl\nwb=openpyxl.Workbook();ws=wb.active;ws.title='参数'\nws.append(['参数','要求'])\nws.append(['防护等级','IP67'])\nwb.save(r'''${path.join(dir, '参数表.xlsx')}''')`]);
fs.writeFileSync(path.join(dir, '说明.txt'), '第一行\n防护等级见规范书\n');
fs.writeFileSync(path.join(dir, '坏文件.docx'), 'not a zip');

let r = await tools.search(dir, '防护等级', {});
ok('Word docx 里的文字搜到了', r.includes('规范书/01-室外.docx'), r);
ok('老格式 .doc 里的文字搜到了', r.includes('规范书/02-固定杆.doc'), r);
ok('Excel 里的文字搜到了', r.includes('参数表.xlsx'), r);
ok('文本文件照常搜到', r.includes('说明.txt:2'), r);
ok('坏文件没让搜索报错', !/错误|Error/i.test(r), r);

// 行号和 read_file 一致：按搜到的行号去读，读到的就是那一行
const m = /规范书\/01-室外\.docx:(\d+):/.exec(r);
const line = m && Number(m[1]);
const read = line ? await tools.readFile(dir, '规范书/01-室外.docx', line, line) : '';
ok('搜到的行号能直接用 read_file 读到同一行', line && read.includes('防护等级'), `${line} ${read}`);

r = await tools.search(dir, '防护等级', { glob: '*.txt' });
ok('glob 只搜 txt 时不搜文档', r.includes('说明.txt') && !r.includes('.docx'), r);
r = await tools.search(dir, 'IP6[67]', {});
ok('正则对文档也生效', r.includes('02-固定杆.doc') && r.includes('参数表.xlsx') && !r.includes('01-室外'), r);
r = await tools.search(dir, '售后服务', { path: '规范书/01-室外.docx', context: 1 });
ok('path 指定单个文档也能搜', /01-室外\.docx:\d+:/.test(r), r);
r = await tools.search(dir, '根本不存在的词', {});
ok('都搜不到时照常说没匹配', !/\.docx|\.doc|\.xlsx/.test(r), r);

// 第二次搜同一批文档走缓存：不再重新解析文档（数一下解析次数）
const docs = require('../src/docs.js');
const orig = docs.readDocument;
let parsed = 0;
docs.readDocument = (...a) => (parsed++, orig(...a));
await tools.search(dir, '技术资料', {});
ok(`第二次搜索走缓存（解析了 ${parsed} 次）`, parsed === 0);
fs.utimesSync(path.join(dir, '参数表.xlsx'), new Date(), new Date(Date.now() + 5000));
await tools.search(dir, '技术资料', {});
ok(`文件改过之后重新解析（解析了 ${parsed} 次）`, parsed === 1);
docs.readDocument = orig;

fs.rmSync(dir, { recursive: true, force: true });
if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\n全部通过');
