// 短剧实测暴露的三个小问题（不调平台、不花钱）：
// 1) 台词开头的「……」被单独切成一句，配音接口拒绝；2) 先写分镜、后设角色时角色名参考图丢了；
// 3) 画布每个操作都把十几个分镜的完整提示词再发给 AI 一遍。
// 用法：node scripts/test-canvas-fixes.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const canvas = require('../src/canvas.js');
const tts = require('../src/tts.js');

let failed = 0;
const ok = (name, v, extra = '') => (v ? console.log('ok -', name) : (failed++, console.log('FAIL -', name, extra)));

// 1) 分句
const sp = (x) => JSON.stringify(tts.splitSentences(x));
ok('「……人呢？」是一句，不单独切出省略号', sp('……人呢？') === '["……人呢？"]', sp('……人呢？'));
ok('句中省略号不从中间劈开', sp('那……送你个枕头。') === '["那……","送你个枕头。"]', sp('那……送你个枕头。'));
ok('每一句都有字', tts.splitSentences('枕头……好用吧？我挑了……三天。').every((x) => /[\p{L}\p{N}]/u.test(x)));
ok('结尾的省略号并到最后一句', sp('好的……') === '["好的……"]');
ok('只有标点：没有可读的句子', sp('……') === '[]');
ok('引号里的句号不拆开引号', sp('他说：“走吧。”然后走了。') === '["他说：“走吧。”","然后走了。"]', sp('他说：“走吧。”然后走了。'));

// 2) 先写角色名、后设角色
const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-fixes-'));
canvas.init({
  T: (k, p) => k + (p ? JSON.stringify(p) : ''),
  lang: () => 'zh',
  defaultWorkspace: () => ws,
  emit: () => {},
  notifyDone: () => {},
  trash: async (f) => fs.rmSync(f, { force: true }),
  findFfmpeg: () => null,
  imageModels: () => [],
  videoModels: () => [],
  hdFactor: 2,
});
const png = path.join(ws, 'a.png');
fs.writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
const p = canvas.create('先写分镜');
canvas.deleteShots(p.id, p.shots.map((x) => x.id));
const [a1, a2] = canvas.importAssets(p.id, [png, png]);
const sheetR = canvas.addShot(p.id, { title: '兔子定妆' });
const sheetT = canvas.addShot(p.id, { title: '乌龟定妆' });
const long = '起跑线上，兔子歪着头叉腰，乌龟抱着枕头站在旁边，背景是清晨的森林和看热闹的小动物，阳光从树叶间洒下来';
const s3 = canvas.addShot(p.id, { title: '叫阵', image: { prompt: long, refs: [], waitCast: ['兔子', '@乌龟'] }, video: { prompt: long } });
let sh = canvas.open(p.id).shots.find((x) => x.id === s3);
ok('角色还没设：名字记在「等角色」里', JSON.stringify(sh.image.waitCast) === '["兔子","乌龟"]' && sh.image.refs.length === 0, JSON.stringify(sh.image));
canvas.assetAsVersion(p.id, sheetR, a1);
canvas.assetAsVersion(p.id, sheetT, a2);
canvas.setCast(p.id, [{ name: '兔子', shot: sheetR }]);
sh = canvas.open(p.id).shots.find((x) => x.id === s3);
const castNow = canvas.open(p.id).cast;
ok('设好兔子：自动补上兔子的定妆图，乌龟还在等', sh.image.refs.length === 1 && sh.image.refs[0].id === castNow[0].asset && JSON.stringify(sh.image.waitCast) === '["乌龟"]', JSON.stringify(sh.image));
canvas.setCast(p.id, [{ name: '乌龟', shot: sheetT }]);
sh = canvas.open(p.id).shots.find((x) => x.id === s3);
ok('再设乌龟：两张定妆图都在，不再等', sh.image.refs.length === 2 && sh.image.waitCast.length === 0, JSON.stringify(sh.image));
canvas.updateShot(p.id, s3, { image: { refs: [] } });
sh = canvas.open(p.id).shots.find((x) => x.id === s3);
ok('重新设参考图（不带名字）：清掉等待的名字', sh.image.refs.length === 0 && sh.image.waitCast.length === 0);

// 下一集：先写名字，再从上一集导入角色
const p2 = canvas.create('第二集');
canvas.deleteShots(p2.id, p2.shots.map((x) => x.id));
const t1 = canvas.addShot(p2.id, { title: '开场', image: { prompt: 'x', refs: [], waitCast: ['兔子'] } });
canvas.importCast(p2.id, p.id, ['兔子']);
const v2 = canvas.open(p2.id);
ok('从上一集导入角色：等待的名字自动补上', v2.shots.find((x) => x.id === t1).image.refs.length === 1 && v2.shots[0].image.waitCast.length === 0);

// 3) 精简摘要
canvas.updateShot(p.id, s3, { image: { refs: [], waitCast: ['兔子', '狐狸'] } });
const full = canvas.aiSummary(p.id, { brief: false });
const brief = canvas.aiSummary(p.id, { brief: true });
ok('完整版有整段提示词', full.includes(long));
ok('精简版只留提示词开头', !brief.includes(long) && brief.includes(long.slice(0, 20)) && brief.includes('…'));
ok('精简版不列文件路径', !brief.includes(path.join('shots', sheetR)) && full.includes('canvasAdoptedFile'));
ok('精简版照样有角色表、分镜编号和状态', brief.includes('兔子') && brief.includes(`[${s3}]`) && brief.includes('canvasBriefNote'));
ok('参考图显示角色名、等待的名字', /canvasRefsShort.*兔子.*canvasWaitCast.*狐狸/.test(brief), brief);
ok(`精简版明显更短（${brief.length} / ${full.length} 字）`, brief.length < full.length * 0.8);

fs.rmSync(ws, { recursive: true, force: true });
console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
