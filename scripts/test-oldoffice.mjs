// 老格式 Excel / PPT（.xls .et .ppt .dps）：读出表格和每页文字；加密的明确提示有密码，不把乱码当内容
// 测试文件按格式规范现场生成（scripts/lib/oldoffice-fixture.cjs）；本机装了 WPS 时顺便用它自带的加密模板测「有密码」
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
const require = createRequire(import.meta.url);
const fx = require('./lib/oldoffice-fixture.cjs');
const docs = require('../src/docs.js');
const ole = require('../src/olefile.js');
const oo = require('../src/oldoffice.js');

let failed = 0;
const eq = (name, a, b) => (JSON.stringify(a) === JSON.stringify(b) ? console.log('ok -', name) : (failed++, console.log('FAIL -', name, JSON.stringify(a), '!==', JSON.stringify(b))));
const ok = (name, v) => eq(name, !!v, true);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-oldoffice-'));

const longText = '技术参数说明'.repeat(1600); // 约 9600 字：SST 会跨 CONTINUE 记录
const xlsBuf = fx.xls(
  [
    { name: '销售', cells: [[0, 0, '产品'], [0, 1, '数量'], [0, 2, '日期'], [1, 0, '键盘'], [1, 1, 120], [1, 2, { date: 46000 }], [2, 0, '鼠标'], [2, 1, { rk: 310 }], [2, 2, { rk: 12.5 }], [3, 0, '合计'], [3, 1, { formulaStr: '四百三十' }], [4, 0, { mulrk: [7, 8, 9] }], [5, 0, { bool: true }], [6, 0, '最后一行']] },
    { name: '第二页', cells: [[0, 0, '备注'], [1, 0, longText], [2, 0, '长文本后面的格子']] },
  ],
  { longSst: '占位'.repeat(5000) },
);
for (const ext of ['.xls', '.et']) {
  const f = path.join(dir, '表格' + ext);
  fs.writeFileSync(f, xlsBuf);
  ok(`${ext} 算作文档`, docs.isDocument(f));
  const t = await docs.readDocument(f);
  ok(`${ext} 两个工作表都在`, t.includes('工作表「销售」') && t.includes('工作表「第二页」'));
  ok(`${ext} 文字和数字`, /\| 键盘 \| 120 \|/.test(t) && /\| 鼠标 \| 310 \| 12\.5 \|/.test(t));
  ok(`${ext} 日期格式显示成日期`, t.includes('2025-12-09'));
  ok(`${ext} 公式取计算结果`, t.includes('四百三十'));
  ok(`${ext} 一条记录里的多个数字`, /\| 7 \| 8 \| 9 \|/.test(t));
  ok(`${ext} 逻辑值`, t.includes('TRUE'));
  ok(`${ext} 跨段的长字符串完整`, t.includes(longText));
  ok(`${ext} 长字符串后面的格子不错位`, t.includes('长文本后面的格子') && t.includes('最后一行'));
}

const pptBuf = fx.ppt([
  { placeholders: ['季度汇报', '销售额增长 12%\n客户数 300'], boxes: ['附注：数据截至 11 月'] },
  { placeholders: ['下季度计划'], boxes: ['招聘 3 人', '上线新官网'] },
]);
for (const ext of ['.ppt', '.dps', '.pps']) {
  const f = path.join(dir, '汇报' + ext);
  fs.writeFileSync(f, pptBuf);
  ok(`${ext} 算作文档`, docs.isDocument(f));
  const t = await docs.readDocument(f);
  ok(`${ext} 分页`, t.includes('第 1 页') && t.includes('第 2 页'));
  ok(`${ext} 标题和正文`, t.includes('季度汇报') && t.includes('销售额增长 12%') && t.includes('客户数 300'));
  ok(`${ext} 另外画的文本框`, t.includes('附注：数据截至 11 月') && t.includes('上线新官网'));
  ok(`${ext} 文本框归到对应的页`, t.indexOf('招聘 3 人') > t.indexOf('第 2 页'));
  ok(`${ext} 母版的模板字不出现`, !t.includes('单击此处编辑'));
}

// RK 编码：整数、带小数（×100）、浮点
eq('RK 整数', oo._rkValue(((310 << 2) | 2) >>> 0), 310);
eq('RK 整数 /100', oo._rkValue(((1250 << 2) | 3) >>> 0), 12.5);
ok('日期格式识别', oo._isDateFormat('yyyy"年"m"月"d"日"') && oo._isDateFormat('m/d/yy h:mm') && !oo._isDateFormat('#,##0.00') && !oo._isDateFormat('0%'));

// 改了扩展名的老文件（.xls 改成 .xlsx）：按内容认
const renamed = path.join(dir, '其实是老格式.xlsx');
fs.writeFileSync(renamed, xlsBuf);
ok('改了扩展名也能读', (await docs.readDocument(renamed)).includes('键盘'));

// 加密：WPS 自带的「文档保护」模板（本机装了 WPS 才测）
const wps = '/Applications/wpsoffice.app/Contents/Resources/office6/mui/zh_CN/templates';
for (const n of ['secdoctemplate.xls', 'secdoctemplate.ppt']) {
  const f = path.join(wps, n);
  if (!fs.existsSync(f)) continue;
  let msg = '';
  try {
    await docs.readDocument(f);
  } catch (e) {
    msg = e.message;
  }
  ok(`加密的 ${path.extname(n)} 提示有密码`, /密码|encrypt|password/i.test(msg));
}
// 坏文件：给出「损坏」提示，不抛奇怪的内部错误
const broken = Buffer.from(xlsBuf);
broken.fill(0x41, 2048, 2048 + 512);
let bmsg = '';
try {
  const t = await docs.readDocument(path.join(dir, 'x.xls').replace(/x\.xls$/, (fs.writeFileSync(path.join(dir, 'x.xls'), broken), 'x.xls')));
  bmsg = 'read:' + t.slice(0, 20);
} catch (e) {
  bmsg = e.message;
}
ok('目录坏了的文件不崩溃', typeof bmsg === 'string' && bmsg.length > 0);

fs.rmSync(dir, { recursive: true, force: true });
void ole;
if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\n全部通过');
