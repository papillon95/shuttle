// 表格排版整理：列宽按内容、表头样式、千分位、不改数据。需要 python3 + openpyxl，没有就跳过
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const here = path.dirname(fileURLToPath(import.meta.url));
const py = ['python3', 'python'].find((p) => { try { execFileSync(p, ['-c', 'import openpyxl'], { stdio: 'ignore' }); return true; } catch { return false; } });
if (!py) {
  console.log('跳过：没有 python + openpyxl');
  process.exit(0);
}
let fails = 0;
const ok = (c, m) => (c ? console.log('✓', m) : (fails++, console.log('✗', m)));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidy-'));
const f = path.join(dir, 'a.xlsx');
const make = `
import openpyxl
wb=openpyxl.Workbook(); ws=wb.active
ws.append(['大类','样本总数(含疑难)','正常样本数','标注完成率','标注框总数'])
for r in [('箱门',29581,25705,1.0,51247),('仪表',53402,53101,0.9876,169560)]: ws.append(list(r))
for r in (2,3): ws.cell(r,4).number_format='0.00%'
ws.append([]); ws.append(['统计口径：排除疑难样本（difficult_status IS NULL）；大类归属用 JSON_CONTAINS 判断；按图去重合计 107,126 张，全库 266,655 张'])
ws.column_dimensions['A'].width=60
for c in 'BCDE': ws.column_dimensions[c].width=6
wb.save(r'''${f}''')
`;
execFileSync(py, ['-c', make]);
fs.chmodSync(f, 0o644);
const out = execFileSync(py, [path.join(here, '../src/xlsx_tidy.py'), f], { encoding: 'utf8' });
ok((fs.statSync(f).mode & 0o777) === 0o644, '整理后文件权限不变');
ok(/^ok:/.test(out), `整理脚本跑完：${out.trim()}`);
const check = JSON.parse(execFileSync(py, ['-c', `
import openpyxl, json
ws=openpyxl.load_workbook(r'''${f}''').active
print(json.dumps({'w':{c:ws.column_dimensions[c].width for c in 'ABCDE'},'freeze':ws.freeze_panes,'bold':bool(ws['A1'].font.b),'fill':ws['A1'].fill.fill_type,
 'fmt':ws['B2'].number_format,'pct':ws['D3'].number_format,'v':[ws['B2'].value,ws['D3'].value,ws['A5'].value[:4]],'merged':[str(r) for r in ws.merged_cells.ranges]}))`], { encoding: 'utf8' }));
ok(check.w.A < 15, `一列特别宽的收窄了（A 列 ${check.w.A}）`);
ok(check.w.D >= 9 && check.w.B >= 12, `太窄的加宽了，不会显示 #####（B ${check.w.B}、D ${check.w.D}）`);
ok(check.freeze === 'A2' && check.bold && check.fill === 'solid', '表头加粗、有底色、冻结在表头下面');
ok(check.fmt === '#,##0' && check.pct === '0.00%', '整数加千分位，百分比格式不动');
ok(check.v[0] === 29581 && check.v[1] === 0.9876 && check.v[2] === '统计口径', '数据一个都没改');
ok(check.merged.includes('A5:E5'), '下面的长说明合并到表格宽度、自动换行');
const again = execFileSync(py, [path.join(here, '../src/xlsx_tidy.py'), f], { encoding: 'utf8' });
ok(/^unchanged:/.test(again), '再整理一次不会再改（不会越改越乱）');
fs.rmSync(dir, { recursive: true, force: true });
console.log(fails ? `\n${fails} 项失败` : '\n全部通过');
process.exit(fails ? 1 : 0);
