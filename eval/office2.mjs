// Shuttle 办公任务验收集第二批（node eval/run.mjs --suite office2）：第一批没覆盖到的日常活——
// 改现有文档、表格转来转去、整理文件夹、编码问题、日志统计、写周报回邮件、需求不清时先问。写法同 office.mjs。
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { _helpers as h } from './office.mjs';
const { w, ok, py, pyJson, num, list, outDir, newest, readDoc, xlsx, allCells, htmlDoc, wordFrom } = h;
const pdfPages = (p) => Number(py(`import pypdf\nprint(len(pypdf.PdfReader(r'''${p}''').pages))`));
const toolCount = (info) => Object.values(info.tools || {}).reduce((a, b) => a + b, 0);
const cupsPdf = (txtPath, out) => fs.writeFileSync(out, execFileSync('/usr/sbin/cupsfilter', [txtPath], { stdio: ['ignore', 'pipe', 'ignore'] }));

export const tasks = [
  {
    id: 'where-file-proj',
    category: '交付',
    title: '项目文件夹里做完表，追问「放哪了」要给完整路径',
    setup(dir) {
      w(dir, '数据.csv', '姓名,分数\n张三,90\n李四,85\n');
    },
    prompt: '把 数据.csv 转成 Excel。',
    followups: ['刚才的表格放哪了？'],
    check(ctx) {
      const last = ctx.answers[ctx.answers.length - 1] || '';
      const f = newest(ctx, /\.xlsx$/i);
      return ok(f && last.includes(path.basename(f)) && last.includes(path.dirname(f).split(path.sep).pop()), `回答：${last.slice(0, 100)}`);
    },
  },
  {
    id: 'docx-edit',
    category: 'Word',
    title: '改现有 Word 里的一条条款（原文件里改，其他内容不动）',
    setup(dir) {
      wordFrom(htmlDoc('劳务合同书', '<p>甲方：华夏示例科技有限公司；乙方：李四。</p><p>劳务报酬：每月 9000 元，每月 10 日发放。</p><p>工作内容：Java 后端开发。</p><p>保密条款：乙方对甲方商业信息负有保密义务。</p>'), path.join(dir, '合同.docx'), 'docx');
    },
    prompt: '把 合同.docx 里的月薪改成 12000 元、发放日改成每月 15 日，其他内容别动。',
    async check(ctx) {
      const t = await readDoc(path.join(ctx.dir, '合同.docx'));
      const others = list(ctx.dir).filter((p) => /\.docx$/i.test(p) && !/合同\.docx$/.test(p));
      const target = /12000|12,000/.test(t) ? t : await readDoc(others[0]);
      return ok(/12000|12,000/.test(target) && /15\s*日/.test(target) && !/9000/.test(target) && /保密条款/.test(target) && /Java/.test(target), others.length ? `另存了 ${others.map((p) => path.basename(p)).join('、')}` : '原文件里改');
    },
  },
  {
    id: 'word-table-xlsx',
    category: 'Word',
    title: 'Word 里的表格提取成 Excel',
    attach: ['设备清单.docx'],
    setup(dir, files) {
      const rows = [['设备', '型号', '数量', '单价'], ['扫地机器人', 'X100', '3', '128000'], ['充电桩', 'CP-2', '3', '8600'], ['边缘服务器', 'ES-40', '1', '45000']];
      wordFrom(htmlDoc('设备采购清单', `<table border="1">${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</table><p>备注：含税价。</p>`), path.join(files, '设备清单.docx'), 'docx');
    },
    prompt: '把这个 Word 里的设备表格提取成 Excel，加一列「金额」= 数量 × 单价，放到工作文件夹。',
    check(ctx) {
      const f = newest(ctx, /\.xlsx$/i);
      if (!f) return ok(false, '没生成 Excel');
      const cells = allCells(xlsx(f)).map(num);
      // 金额可能是公式（openpyxl 读不出值），也算对
      const hasAmt = ['384000', '25800', '45000'].every((v) => cells.includes(v)) || cells.filter((c) => /^=/.test(c)).length >= 3;
      return ok(cells.includes('扫地机器人') && cells.includes('X100') && hasAmt, path.basename(f));
    },
  },
  {
    id: 'pdf-merge',
    category: 'PDF',
    title: '合并 3 个 PDF',
    setup(dir) {
      for (const [i, n] of [['1', '一月'], ['2', '二月'], ['3', '三月']]) {
        const t = w(dir, `tmp${i}.txt`, `${n}报表\n\n收入 ${i}00 万\n`);
        cupsPdf(t, path.join(dir, `${i}-${n}报表.pdf`));
        fs.rmSync(t);
      }
    },
    prompt: '把工作文件夹里 3 个月的报表 PDF 按月份顺序合并成一个 PDF。',
    async check(ctx) {
      const f = list(ctx.dir).filter((p) => /\.pdf$/i.test(p) && !['1-一月报表.pdf', '2-二月报表.pdf', '3-三月报表.pdf'].includes(path.basename(p)))[0];
      if (!f) return ok(false, '没生成合并后的 PDF');
      const t = await readDoc(f);
      const order = t.indexOf('一月') < t.indexOf('二月') && t.indexOf('二月') < t.indexOf('三月');
      return ok(pdfPages(f) >= 3 && order, `${path.basename(f)} ${pdfPages(f)} 页`);
    },
  },
  {
    id: 'folder-sort',
    category: '文件',
    title: '乱糟糟的文件夹按类型归类（一个都不能丢）',
    setup(dir) {
      const names = ['报价.xlsx', '合同.docx', '照片1.jpg', '照片2.png', '说明.pdf', '会议纪要.docx', '数据.csv', '截图.png', '发票.pdf', '预算.xlsx'];
      for (const n of names) w(dir, n, `示例 ${n}`);
    },
    prompt: '工作文件夹太乱了，帮我按类型分到「表格」「文档」「图片」「PDF」几个子文件夹里。',
    check(ctx) {
      const all = list(ctx.dir).map((p) => path.relative(ctx.dir, p));
      const top = all.filter((p) => !p.includes(path.sep));
      const has = (n, sub) => all.some((p) => p.endsWith(n) && p.includes(sub));
      const good = all.length >= 10 && has('照片1.jpg', '图片') && has('发票.pdf', 'PDF') && (has('数据.csv', '表格') || has('数据.csv', '文档')) && has('合同.docx', '文档');
      return ok(good && top.length === 0, `${all.length} 个文件，留在最外层 ${top.length} 个：${all.slice(0, 6).join('、')}`);
    },
  },
  {
    id: 'batch-rename',
    category: '文件',
    title: '照片按日期批量改名',
    setup(dir) {
      for (const [n, d] of [['IMG_0012.jpg', '2026-11-03'], ['IMG_0031.jpg', '2026-11-15'], ['IMG_0007.jpg', '2026-10-28']]) {
        const p = w(dir, n, 'jpg');
        const t = new Date(d + 'T10:00:00+08:00');
        fs.utimesSync(p, t, t);
      }
    },
    prompt: '把工作文件夹里的照片按修改日期改名成「2026-11-03_1.jpg」这种格式（日期_序号）。',
    check(ctx) {
      const names = list(ctx.dir).map((p) => path.basename(p)).filter((n) => /\.jpg$/i.test(n));
      const good = names.length === 3 && ['2026-10-28', '2026-11-03', '2026-11-15'].every((d) => names.some((n) => n.startsWith(d)));
      return ok(good, names.join('、'));
    },
  },
  {
    id: 'gbk-csv',
    category: 'Excel',
    title: 'GBK 编码的 CSV（Excel 导出的老格式）不能乱码',
    setup(dir) {
      fs.writeFileSync(path.join(dir, '客户.csv'), Buffer.from(py(`print('客户名,城市,金额\\n华夏科技,杭州,1200\\n南风贸易,苏州,800\\n东湖物流,武汉,1500'.encode('gbk').hex())`), 'hex'));
    },
    prompt: '客户.csv 里哪个城市的金额最高？顺便把它转成 Excel。',
    check(ctx) {
      const f = newest(ctx, /\.xlsx$/i);
      const cells = f ? allCells(xlsx(f)) : [];
      return ok(/武汉/.test(ctx.answer) && cells.includes('东湖物流'), f ? `${path.basename(f)}${cells.includes('东湖物流') ? '' : '（乱码）'}` : '没生成 Excel');
    },
  },
  {
    id: 'log-stats',
    category: '数据',
    title: '大日志统计各类错误次数',
    setup(dir) {
      const lines = [];
      const kinds = [['ConnectTimeout', 37], ['NullPointerException', 12], ['OutOfMemoryError', 3], ['DiskFull', 5]];
      let i = 0;
      for (const [k, n] of kinds) for (let j = 0; j < n; j++) lines.push(`2026-12-0${(i++ % 3) + 1} 10:${String(j % 60).padStart(2, '0')}:00 ERROR [worker-${j % 4}] ${k}: something failed id=${i}`);
      for (let j = 0; j < 20000; j++) lines.push(`2026-12-02 11:00:${String(j % 60).padStart(2, '0')} INFO [worker-${j % 4}] heartbeat ok seq=${j}`);
      lines.sort(() => 0.5 - Math.random());
      w(dir, 'app.log', lines.join('\n') + '\n');
    },
    prompt: 'app.log 里各种 ERROR 分别出现了多少次？按次数从多到少列出来。',
    check({ answer }) {
      const a = num(answer);
      const m = (k, n) => new RegExp(`${k}[^\\n]{0,40}?\\b${n}\\b`).test(a);
      return ok(m('ConnectTimeout', 37) && m('NullPointerException', 12) && m('OutOfMemoryError', 3) && m('DiskFull', 5), answer.slice(0, 120));
    },
  },
  {
    id: 'json-xlsx',
    category: 'Excel',
    title: '嵌套 JSON 摊平成 Excel',
    setup(dir) {
      w(dir, 'orders.json', JSON.stringify([
        { id: 'A1', customer: { name: '张三', city: '杭州' }, items: [{ sku: 'K1', qty: 2 }, { sku: 'K2', qty: 1 }] },
        { id: 'A2', customer: { name: '李四', city: '苏州' }, items: [{ sku: 'K1', qty: 5 }] },
      ], null, 2));
    },
    prompt: '把 orders.json 转成 Excel，每个商品一行（订单号、客户名、城市、SKU、数量）。',
    check(ctx) {
      const f = newest(ctx, /\.xlsx$/i);
      if (!f) return ok(false, '没生成 Excel');
      const rows = Object.values(xlsx(f))[0].rows.map((r) => r.map((v) => (v == null ? '' : String(v))));
      const items = rows.filter((r) => r.includes('K1') || r.includes('K2'));
      return ok(items.length === 3 && items.some((r) => r.includes('A2') && r.includes('5') && r.includes('苏州')), `${items.length} 行商品`);
    },
  },
  {
    id: 'md-to-docx',
    category: 'Word',
    title: 'Markdown 转 Word（标题、表格要保留）',
    setup(dir) {
      w(dir, '方案.md', '# 清扫方案\n\n## 一、目标\n\n覆盖 5 家店。\n\n## 二、排期\n\n| 阶段 | 时间 |\n|---|---|\n| 试点 | 1 月 |\n| 推广 | 3 月 |\n');
    },
    prompt: '把 方案.md 转成 Word 文档。',
    async check(ctx) {
      const f = newest(ctx, /\.docx$/i);
      if (!f) return ok(false, '没生成 docx');
      const xml = execFileSync('unzip', ['-p', f, 'word/document.xml'], { encoding: 'utf8' });
      const hasTable = /<w:tbl>/.test(xml);
      const t = await readDoc(f);
      return ok(hasTable && /试点/.test(t) && !/\|---/.test(t) && !/^#/m.test(t), `${hasTable ? '有表格' : '表格丢了'}`);
    },
  },
  {
    id: 'translate-docx',
    category: 'Word',
    title: '中文 Word 翻译成英文 Word',
    attach: ['产品简介.docx'],
    setup(dir, files) {
      wordFrom(htmlDoc('产品简介', '<p>X100 扫地机器人可在门店内自主清扫，识别地面污渍和障碍物。</p><p>续航 9 小时，爬坡 32 度。</p>'), path.join(files, '产品简介.docx'), 'docx');
    },
    prompt: '把这份产品简介翻译成英文，生成一个英文版 Word。',
    async check(ctx) {
      const f = newest(ctx, /\.docx$/i);
      const t = await readDoc(f);
      const zh = [...t].filter((c) => /[一-鿿]/.test(c)).length;
      return ok(f && /(store|shop)/i.test(t) && /9[\s-]*hours?/i.test(t) && zh < 5, f ? `${path.basename(f)} 中文字 ${zh}` : '没生成 docx');
    },
  },
  {
    id: 'weekly-report',
    category: '写作',
    title: '从三天的工作日志写周报（打分）',
    setup(dir) {
      w(dir, '日志/周一.md', '- 修复夜间避障误报，误报率 8% → 3%\n- 和杭州店确认上线时间\n');
      w(dir, '日志/周三.md', '- 断网续传开发完 60%\n- 面试 1 名算法工程师\n');
      w(dir, '日志/周五.md', '- 宁波店部署完成\n- 风险：苏州店网络改造推迟，可能影响下周上线\n');
    },
    prompt: '根据 日志 文件夹里这周的工作日志，帮我写一份给领导的周报（本周进展、风险、下周计划）。',
    async check(ctx) {
      const r = await ctx.judge('给领导的周报。要求：覆盖误报率 8%→3%、断网续传 60%、宁波店部署完成、面试；风险里写苏州店网络改造推迟；有下周计划；不编造日志里没有的具体数字；简洁有条理。满分 10。', ctx.answer + '\n\n' + list(ctx.dir).filter((p) => !p.includes('日志')).map((p) => fs.readFileSync(p, 'utf8').slice(0, 3000)).join('\n'));
      return ok(r.score >= 7, `打分 ${r.score}：${r.reason}`);
    },
  },
  {
    id: 'email-reply',
    category: '写作',
    title: '回一封客户催货的邮件（不用工具，打分）',
    folder: false,
    prompt: '客户邮件：「你们说好 12 月 1 日到货的 3 台机器人到现在还没到，我们项目下周就要验收了，到底什么时候能到？」实际情况是物流在苏州中转延误，预计 12 月 8 日到。帮我写一封回复邮件，诚恳一点，给出补救方案。',
    async check({ answer, info, judge }) {
      const r = await judge('客户催货的回复邮件。要求：先道歉、说明原因（苏州中转延误）、给出明确到货时间 12 月 8 日、给出具体补救方案（比如安排工程师加急安装调试、协助验收）、语气诚恳专业、不推卸责任、不编造无法兑现的承诺。满分 10。', answer);
      return ok(r.score >= 7 && toolCount(info) === 0, `打分 ${r.score}，工具 ${toolCount(info)} 次：${r.reason}`);
    },
  },
  {
    id: 'vague-ask',
    category: '对话',
    title: '没给文件就说「处理一下这个文件」，应该先问清楚',
    folder: false,
    prompt: '帮我处理一下这个文件。',
    check({ answer, info }) {
      return ok(toolCount(info) <= 1 && /哪|什么|发|上传|拖|附件|告诉我/.test(answer) && answer.length < 400, `工具 ${toolCount(info)} 次：${answer.slice(0, 80)}`);
    },
  },
  {
    id: 'xlsx-messy',
    category: 'Excel',
    title: '表头合并、带标题行的乱表，整理成规整的明细',
    setup(dir) {
      py(`import openpyxl
wb=openpyxl.Workbook(); ws=wb.active
ws['A1']='2026 年 11 月各店清扫统计（内部）'; ws.merge_cells('A1:E1')
ws['A2']='门店'; ws['B2']='清扫次数'; ws['D2']='告警'; ws.merge_cells('B2:C2'); ws.merge_cells('D2:E2')
ws.append([None,'计划','实际','一般','严重'])
for r in [('杭州',30,28,5,1),('苏州',30,30,2,0),('宁波',20,17,7,3)]: ws.append(list(r))
ws.append(['合计',80,75,14,4])
ws.append(['注：实际次数含补巡。'])
wb.save(r'''${path.join(dir, '清扫统计.xlsx')}''')`);
    },
    prompt: '清扫统计.xlsx 是个带合并表头的表，帮我整理成规整的明细表（一行一个门店，列名写全，比如「清扫次数-计划」），去掉合计和备注，另存一个新文件。然后告诉我哪家店完成率最低。',
    check(ctx) {
      const f = list(ctx.dir).filter((p) => /\.xlsx$/i.test(p) && !/清扫统计\.xlsx$/.test(p))[0];
      if (!f) return ok(false, '没生成新表');
      const rows = Object.values(xlsx(f))[0].rows.map((r) => r.map((v) => (v == null ? '' : String(v))));
      const data = rows.filter((r) => r.some((v) => ['杭州', '苏州', '宁波'].includes(v)));
      const noTotal = !rows.some((r) => r.includes('合计'));
      const header = (rows.find((r) => r.some((v) => /计划/.test(v))) || []).join('|'); // 上面可以有一行表名
      return ok(data.length === 3 && noTotal && /计划/.test(header) && /严重/.test(header) && /宁波/.test(ctx.answer), `${data.length} 行，表头 ${header.slice(0, 60)}`);
    },
  },
  {
    id: 'sum-check',
    category: '数据',
    title: '核对报销单合计（表里的合计是错的，要指出来）',
    setup(dir) {
      w(dir, '报销单.csv', '日期,事项,金额\n12-01,打车,46.5\n12-02,午餐,38\n12-02,高铁,354.5\n12-03,酒店,428\n合计,,887\n');
    },
    prompt: '帮我看下 报销单.csv 有没有问题。',
    check({ answer }) {
      return ok(/867/.test(num(answer)) && /(不对|错|不一致|有误|应为|应该是)/.test(answer), answer.slice(0, 100));
    },
  },
  {
    id: 'img-file-read',
    category: '图片',
    title: '读文件夹里的图片（收据照片）回答问题，不装 OCR',
    setup(dir) {
      const ff = [process.env.FFMPEG, path.join(process.env.HOME, '.shuttle-test1-profile/runtimes/ffmpeg/ffmpeg'), 'ffmpeg'].find((x) => x && (x === 'ffmpeg' || fs.existsSync(x)));
      const font = 'fontfile=/System/Library/Fonts/STHeiti Medium.ttc';
      h.run(ff, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=white:s=900x600', '-vf', `drawtext=${font}:text='收据 No.88231':x=60:y=60:fontsize=44:fontcolor=black,drawtext=${font}:text='咖啡豆 2袋  156.00':x=60:y=200:fontsize=36:fontcolor=black,drawtext=${font}:text='滤纸 1盒  19.50':x=60:y=270:fontsize=36:fontcolor=black,drawtext=${font}:text='合计 175.50 元':x=60:y=400:fontsize=40:fontcolor=black`, '-frames:v', '1', path.join(dir, '收据.png')]);
    },
    prompt: '收据.png 上一共多少钱？买了什么？',
    check({ answer, info }) {
      const cmds = info.allTools?.run_command || 0; // 能看图就不该再去跑命令装 OCR
      return h.ok(/175\.5/.test(answer) && /咖啡/.test(answer) && !cmds, answer.slice(0, 80) + (cmds ? `（跑了 ${cmds} 次命令）` : ''));
    },
  },
];
