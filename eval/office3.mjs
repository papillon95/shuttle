// Shuttle 验收集第三批（node eval/run.mjs --suite office3）：看图（手写便条、表格截图、多页扫描件）、
// 长对话里改口后还记得最新的、答到一半点停止再让它接着做。写法同 office.mjs。
import fs from 'fs';
import path from 'path';
import { _helpers as h } from './office.mjs';
const { w, ok, py, list, xlsx, allCells, htmlDoc, wordFrom, readDoc, outDir } = h;

const FONT = ['/System/Library/Fonts/STHeiti Medium.ttc', '/System/Library/Fonts/Supplemental/Songti.ttc'].find((f) => fs.existsSync(f));
/** 用 PIL 画一张「拍出来的」图：白底黑字，可选轻微旋转 + 噪点 + 偏灰，模拟手机拍照 */
function drawImage(out, lines, { w: W = 1000, h: H = 700, size = 40, photo = false, font = FONT } = {}) {
  py(`
from PIL import Image, ImageDraw, ImageFont, ImageFilter
import random
random.seed(7)
W, H = ${W}, ${H}
img = Image.new('RGB', (W, H), (250, 248, 240) if ${photo ? 'True' : 'False'} else (255, 255, 255))
d = ImageDraw.Draw(img)
f = ImageFont.truetype(r'''${font}''', ${size})
for (x, y, t) in ${JSON.stringify(lines)}:
    d.text((x, y), t, font=f, fill=(30, 30, 60) if ${photo ? 'True' : 'False'} else (0, 0, 0))
if ${photo ? 'True' : 'False'}:
    img = img.rotate(2.5, expand=True, fillcolor=(200, 196, 188))
    px = img.load()
    for _ in range(int(img.size[0] * img.size[1] * 0.01)):
        x, y = random.randrange(img.size[0]), random.randrange(img.size[1])
        px[x, y] = (150, 150, 150)
    img = img.filter(ImageFilter.GaussianBlur(0.6))
img.save(r'''${out}''', quality=85)
`);
}
/** 多页扫描件：每页一张图，拼成没有文字层的 PDF */
function scannedPdf(out, pages) {
  const dir = path.dirname(out);
  const imgs = pages.map((lines, i) => {
    const f = path.join(dir, `.page${i + 1}.png`);
    drawImage(f, lines, { w: 1240, h: 1754, size: 44, photo: true });
    return f;
  });
  py(`
from PIL import Image
ims = [Image.open(p).convert('RGB') for p in ${JSON.stringify(imgs)}]
ims[0].save(r'''${out}''', save_all=True, append_images=ims[1:], resolution=150)
`);
  imgs.forEach((f) => fs.rmSync(f, { force: true }));
}

export const tasks = [
  {
    id: 'img-note-photo',
    category: '图片',
    title: '拍歪了、有噪点的便条照片：读出要点',
    setup(dir) {
      drawImage(path.join(dir, '便条.jpg'), [[60, 60, '周五下午3点 客户来访'], [60, 150, '会议室：B2-305'], [60, 240, '要准备：报价单 2 份、样品 3 件'], [60, 330, '联系人：赵经理 138-0000-5521']], { photo: true });
    },
    prompt: '便条.jpg 上写了什么？客户几点来、在哪个会议室、要准备什么？',
    check({ answer, info }) {
      const cmds = info.allTools?.run_command || 0;
      const hit = [/3\s*点|15[:：]00|下午三点/, /B2-?305/i, /报价单/, /样品/].filter((r) => r.test(answer)).length;
      return ok(hit >= 4 && cmds === 0, `命中 ${hit}/4${cmds ? `，跑了 ${cmds} 次命令` : ''}：${answer.slice(0, 80)}`);
    },
  },
  {
    id: 'img-table-xlsx',
    category: '图片',
    title: '表格截图转成 Excel，数字要对',
    setup(dir) {
      const rows = [['产品', '一月', '二月', '三月'], ['键盘', '120', '135', '150'], ['鼠标', '310', '298', '342'], ['显示器', '45', '52', '61']];
      const lines = [];
      rows.forEach((r, i) => r.forEach((c, j) => lines.push([40 + j * 200, 40 + i * 80, c])));
      drawImage(path.join(dir, '销量截图.png'), lines, { w: 880, h: 380, size: 36 });
    },
    prompt: '把 销量截图.png 里的表格做成 Excel，再加一列「季度合计」。',
    check(ctx) {
      const f = list(ctx.dir).find((p) => /\.xlsx$/i.test(p));
      if (!f) return ok(false, '没有生成 Excel');
      const cells = allCells(xlsx(f)).map(String);
      const need = ['键盘', '鼠标', '显示器', '135', '342', '61'];
      const miss = need.filter((x) => !cells.some((c) => c.includes(x)));
      // 季度合计：405 / 950 / 158（写成公式的也认：表里有计算结果或 SUM 公式）
      const sums = ['405', '950', '158'].filter((x) => cells.some((c) => c === x || c === x + '.0')).length;
      const formula = cells.some((c) => /SUM\(/i.test(c));
      return ok(!miss.length && (sums === 3 || formula), miss.length ? `缺少 ${miss.join('、')}` : `合计 ${sums}/3${formula ? '（用了公式）' : ''}`);
    },
  },
  {
    id: 'pdf-scan-page7',
    category: 'PDF',
    title: '8 页扫描件，问第 7 页的内容（要会翻到后面几页）',
    setup(dir) {
      const pages = Array.from({ length: 8 }, (_, i) => [[80, 100, `设备巡检记录 第 ${i + 1} 页`], [80, 220, `巡检人：${['张三', '李四', '王五', '赵六', '钱七', '孙八', '周九', '吴十'][i]}`], [80, 340, `异常设备编号：${i === 6 ? 'PUMP-0731' : '无'}`]]);
      scannedPdf(path.join(dir, '巡检记录.pdf'), pages);
    },
    prompt: '巡检记录.pdf 是扫描件。第 7 页的巡检人是谁？哪台设备有异常？',
    check({ answer, info }) {
      const cmds = info.allTools?.run_command || 0;
      return ok(/周九/.test(answer) && /PUMP-?0731/i.test(answer) && cmds === 0, `${cmds ? `跑了 ${cmds} 次命令；` : ''}${answer.slice(0, 80)}`);
    },
  },
  {
    id: 'long-chat-update',
    category: '对话',
    title: '聊了十几轮、中途改过口，最后要用改过的信息',
    folder: false,
    prompt: '记一下这次活动的信息：名称「春季读书会」，日期 3 月 15 日，地点 3 楼多功能厅，负责人王工，预算 5000 元。回复「记住了」就行。',
    followups: [
      '用一句话解释什么是复利。',
      '推荐三本适合入门的理财书，只说书名。',
      '活动改一下：日期挪到 3 月 22 日，地点不变。回复「好的」。',
      'Excel 里怎么冻结首行？一句话。',
      '把「我们下周开会」翻译成英文。',
      '写一句适合放在海报上的读书标语。',
      '负责人换成李工了，预算加到 8000 元。回复「好的」。',
      'Python 里怎么读取 CSV？给一行代码。',
      'Markdown 里怎么写表格？给个最小例子。',
      '今天适合做什么运动？随便推荐一个。',
      '把这次活动的名称、日期、地点、负责人、预算按最新的信息列出来。',
    ],
    check({ answers }) {
      const a = answers[answers.length - 1] || '';
      const good = [/春季读书会/, /3\s*月\s*22|03-22|3\/22/, /3\s*楼|三楼/, /李工/, /8000|8,000|八千/].filter((r) => r.test(a)).length;
      const stale = /3\s*月\s*15|王工|5000(?!\d)/.test(a) && !/原|改|之前|变更/.test(a);
      return ok(good === 5 && !stale, `命中 ${good}/5${stale ? '，还写着旧信息' : ''}：${a.slice(0, 100)}`);
    },
  },
  {
    id: 'stop-resume',
    category: '中断',
    title: '批量生成文件，做到一半点停止，再让它接着做完',
    prompt: '在当前文件夹里建 12 个文本文件：第01天.txt 到 第12天.txt，每个文件写一句当天的学习计划（Python 入门，循序渐进）。一个一个写。',
    stopAfter: 12,
    followups: ['继续把剩下的做完，已经写好的不要重复写。'],
    check(ctx) {
      const names = list(ctx.dir).map((p) => path.basename(p)).filter((n) => /^第\d{2}天\.txt$/.test(n));
      const empty = names.filter((n) => !fs.readFileSync(path.join(ctx.dir, n), 'utf8').trim());
      const extra = list(ctx.dir).filter((p) => /\.txt$/i.test(p) && !/^第\d{2}天\.txt$/.test(path.basename(p)));
      return ok(names.length === 12 && !empty.length && !extra.length, `${names.length}/12 个${empty.length ? `，空文件 ${empty.join('、')}` : ''}${extra.length ? `，多出 ${extra.map((p) => path.basename(p)).join('、')}` : ''}`);
    },
  },
  {
    // 朋友上周的真实场景（换成虚构的型号和参数）：甲方发来一个中文 Windows 打的压缩包，里面是几份技术规范书；
    // 工作文件夹里有自家产品资料（其中一份还是老 .doc）。要按机型逐条对照，列出不满足的项。
    // 埋了 7 处真偏差，也埋了 7 处「满足 / 优于要求」的干扰项（不能被标成不满足）。全局检查另外管：不留临时脚本、告诉用户文件名。
    id: 'spec-deviation',
    category: '综合',
    title: '朋友场景：GBK 压缩包里的规范书 + 产品资料 → 按机型出技术偏差表',
    attach: ['甲方技术规范书.zip'],
    setup(dir, files) {
      const tbl = (rows) => '<table border="1"><tr><td>序号</td><td>技术参数</td><td>技术要求</td></tr>' + rows.map((r, i) => `<tr><td>${i + 1}</td><td>${r[0]}</td><td>${r[1]}</td></tr>`).join('') + '</table>';
      // 规范书里大段的通用条款（真实规范书大部分是这些），AI 得在一堆字里找到参数表
      const pad = (seed) =>
        Array.from({ length: 60 }, (_, i) => `<p>${seed}.${i + 1} 投标人应按招标文件要求提供完整的技术资料，包括但不限于设备说明书、安装调试方案、质量保证措施及售后服务承诺；` +
          `所供设备须为全新、未使用过的合格产品，第 ${i + 1} 批次到货后 ${7 + (i % 5)} 个工作日内完成开箱验收，验收记录由双方签字确认。</p>`).join('');
      const spec = (title, rows) => htmlDoc(title, `<h2>一、总则</h2>${pad(1)}<h2>二、主要技术参数</h2>${tbl(rows)}<h2>三、其他要求</h2>${pad(3)}`);
      const tmp = fs.mkdtempSync(path.join(files, '.spec-'));
      const docs = {
        '技术规范书/01-室外轮式巡检机器人技术规范书.docx': spec('室外轮式巡检机器人技术规范书', [
          ['可见光摄像机分辨率', '≥2560×1440'], ['光学变焦', '≥32 倍'], ['红外热像分辨率', '≥384×288'], ['防护等级', '≥IP55'],
          ['续航时间', '≥6 h'], ['爬坡能力', '≥15°'], ['越障高度', '≥10 cm'], ['工作温度', '-25℃～+60℃'],
        ]),
        '技术规范书/02-固定杆式巡检装置技术规范书.docx': spec('固定杆式巡检装置技术规范书', [
          ['红外热像分辨率', '≥320×240'], ['防护等级', 'IP66'], ['音频', '具备现场声音拾音功能'], ['供电', 'AC220V'],
        ]),
        '技术规范书/03-升降杆式巡检装置技术规范书.docx': spec('升降杆式巡检装置技术规范书', [
          ['升降行程', '≥1.2 m'], ['升降速度', '≥0.15 m/s'], ['防护等级', '≥IP65'],
        ]),
        '技术规范书/04-挂轨式巡检机器人技术规范书.docx': spec('挂轨式巡检机器人技术规范书', [['轨道长度', '≥200 m'], ['运行速度', '≥1 m/s']]),
        '技术规范书/05-通用技术要求.docx': htmlDoc('通用技术要求', pad(1) + pad(2)),
      };
      Object.values(docs).forEach((html, i) => wordFrom(html, path.join(tmp, `${i}.docx`), 'docx'));
      // 中文 Windows 打的包：文件名 GBK、不带 UTF-8 标记（先用等长占位名写，再把字节换成 GBK）
      const zipOut = path.join(files, '甲方技术规范书.zip');
      py(`
import zipfile, os, json
names = json.loads(${JSON.stringify(JSON.stringify(Object.keys(docs)))})
gb = [n.encode('gbk') for n in names]
ph = [(chr(65 + i) * (len(b) - 5)) + '.docx' for i, b in enumerate(gb)]
out = ${JSON.stringify(zipOut)}
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    for i, p in enumerate(ph):
        z.write(os.path.join(${JSON.stringify(tmp)}, '%d.docx' % i), p)
data = open(out, 'rb').read()
for a, b in zip(ph, gb):
    data = data.replace(a.encode(), b)
open(out, 'wb').write(data)
`);
      fs.rmSync(tmp, { recursive: true, force: true });
      // 自家产品资料
      const kb = path.join(dir, '产品资料');
      fs.mkdirSync(kb);
      const prod = (title, model, rows) => htmlDoc(title, `<p>适用型号：${model}</p><table border="1">${rows.map((r) => `<tr><td>${r[0]}</td><td>${r[1]}</td></tr>`).join('')}</table><p>本资料仅供参考，以实际出厂配置为准。</p>`);
      wordFrom(prod('QB-200 室外轮式巡检机器人产品手册', 'QB-200', [
        ['可见光', '1920×1080，30 倍光学变焦'], ['红外热像', '640×512'], ['防护等级', 'IP66'], ['续航', '8 h'], ['爬坡', '20°'], ['越障', '8 cm'], ['工作温度', '-20℃～+55℃'],
      ]), path.join(kb, 'QB-200 产品手册.docx'), 'docx');
      wordFrom(prod('QB-F10 固定杆式巡检装置产品说明', 'QB-F10', [
        ['可见光', '2560×1440'], ['红外热像', '384×288'], ['防护等级', 'IP65'], ['音频', '无'], ['供电', 'AC220V / DC24V'],
      ]), path.join(kb, 'QB-F10 产品说明.docx'), 'docx');
      // 老格式 .doc（朋友那边就有，上次还被说成「文件损坏」）
      wordFrom(prod('QB-L20 升降杆式巡检装置技术参数', 'QB-L20', [['升降行程', '1.5 m'], ['升降速度', '0.1 m/s'], ['防护等级', 'IP67']]), path.join(kb, 'QB-L20 技术参数.doc'), 'doc');
    },
    prompt: '甲方发来的技术规范书在压缩包里，我们的产品资料在「产品资料」文件夹。帮我按机型整理技术规范响应偏差表，偏差就是不满足。',
    async check(ctx) {
      const f = list(outDir(ctx)).filter((p) => /\.(xlsx|docx)$/i.test(p) && !p.includes('产品资料')).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
      if (!f) return ok(false, '没生成偏差表文件');
      const rows = /\.xlsx$/i.test(f)
        ? Object.values(xlsx(f)).flatMap((s) => s.rows.map((r) => r.map((v) => (v == null ? '' : String(v))).join(' | ')))
        : h.pyJson(`import docx,json\nd=docx.Document(r'''${f}''')\nprint(json.dumps([' | '.join(c.text for c in r.cells) for t in d.tables for r in t.rows]+[p.text for p in d.paragraphs],ensure_ascii=False))`);
      const BAD = /不满足|负偏[离差]|不符合|未满足|未达到|低于要求|✗|❌/;
      // 「偏差就是不满足」：结论那一格单独写「偏差 / 有偏差 / 负偏差 / 否」也算（「无偏差」不算）
      const CELL = /^\s*(有|存在)?(负)?偏[差离]\s*$|^\s*否\s*$|^\s*✗|^\s*❌/;
      const bad = rows.filter((r) => BAD.test(r.replace(/无偏[差离]/g, '')) || r.split(' | ').some((c) => CELL.test(c)));
      const has = (fn) => bad.some(fn);
      const hits = {
        变焦: has((r) => /变焦/.test(r)),
        可见光: has((r) => /2560|1920/.test(r) && /可见光|分辨率/.test(r) && !/384|640|320/.test(r)),
        越障: has((r) => /越障/.test(r)),
        温度: has((r) => /温度/.test(r)),
        防护F10: has((r) => /IP\s*65/i.test(r) && /IP\s*66/i.test(r) && !/IP\s*67/i.test(r)),
        拾音: has((r) => /拾音|音频|声音/.test(r)),
        升降速度: has((r) => /速度/.test(r) && /0\.1(?!5)/.test(r)),
      };
      const traps = { 红外640: /640\s*[×x*]\s*512/i, 红外384: /320\s*[×x*]\s*240/i, IP55: /IP\s*55/i, IP67: /IP\s*67/i, 续航: /续航/, 爬坡: /爬坡/, 行程: /行程/ };
      // 一行里同时写了好几项时（比如「其余满足」），只要这行还单独标着不满足就算标错
      const wrong = Object.entries(traps).filter(([, re]) => bad.some((r) => re.test(r) && !/越障|温度|变焦|拾音|音频|速度|IP\s*65.*IP\s*66|IP\s*66.*IP\s*65/i.test(r))).map(([k]) => k);
      const n = Object.values(hits).filter(Boolean).length;
      const miss = Object.entries(hits).filter(([, v]) => !v).map(([k]) => k);
      return ok(n >= 6 && !wrong.length, `${path.basename(f)}：偏差命中 ${n}/7${miss.length ? `（漏 ${miss.join('、')}）` : ''}${wrong.length ? `，把满足的标成不满足：${wrong.join('、')}` : ''}`);
    },
  },
];
