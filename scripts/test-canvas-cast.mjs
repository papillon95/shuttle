// 画布的短剧能力（不调平台、不花钱）：角色表、按说话人分音色配音、括号提示不念、改一个角色的音色只让它说话的分镜要重配、
// 分镜的运镜和停留时间进成片、从上一集拿角色。配音用假的（不同音色不同音高的正弦波），合成用本机 ffmpeg 真做一遍。
// 用法：node scripts/test-canvas-cast.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const canvas = require('../src/canvas.js');
const tts = require('../src/tts.js');

let failed = 0;
const ok = (name, v, extra = '') => (v ? console.log('ok -', name) : (failed++, console.log('FAIL -', name, extra)));

// ---- 解析台词（纯函数）----
const cast = [{ name: '兔子', voice: 'Ethan' }, { name: '乌龟', voice: 'Arthur' }];
const cfg = { voice: 'Cherry' };
let L = canvas._dialogueLines(cast, cfg, '（画面：兔子伸懒腰）\n兔子：（斜眼）就你？\n乌龟（OS）：到不到，比完才知道。\n旁白：第二天。\n很久很久以前\n注意：别念错');
ok('动作提示整行不念', !L.some((l) => /画面/.test(l.text)), JSON.stringify(L));
ok('兔子用兔子的音色，括号不念', L[0].who === '兔子' && L[0].voice === 'Ethan' && L[0].text === '就你？', JSON.stringify(L[0]));
ok('内心话标成 os、用乌龟的音色', L[1].kind === 'os' && L[1].voice === 'Arthur', JSON.stringify(L[1]));
ok('旁白用项目音色', L[2].who === '' && L[2].voice === 'Cherry' && L[2].text === '第二天。');
ok('没写说话人的行用项目音色', L[3].voice === 'Cherry' && L[3].text === '很久很久以前');
ok('不在角色表里的「xx：」照原样念', L[4].text === '注意：别念错');
ok('没有角色表：走老的整段配音', canvas._dialogueLines([], cfg, '兔子：你好') === null);

// ---- 整个流程 ----
const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-cast-'));
const ffBundled = path.join(os.homedir(), '.shuttle-admin-profile/runtimes/ffmpeg/ffmpeg');
const ff = fs.existsSync(ffBundled) ? ffBundled : execFileSync('which', ['ffmpeg']).toString().trim();
const FREQ = { Ethan: 300, Arthur: 150, Cherry: 600 };
const ttsCalls = [];
function sine(sec, hz) {
  const sr = 24000;
  const n = Math.round(sec * sr);
  const pcm = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / sr) * 8000), i * 2);
  return Buffer.concat([tts.wavHeader(sr, 1, 16, pcm.length), pcm]);
}
canvas.init({
  T: (k, p) => k + (p ? JSON.stringify(p) : ''),
  lang: () => 'zh',
  defaultWorkspace: () => ws,
  emit: () => {},
  notifyDone: () => {},
  trash: async (f) => fs.rmSync(f, { force: true }),
  findFfmpeg: () => ff,
  imageModels: () => [],
  videoModels: () => [],
  ttsModel: () => ({ credits: 100 }),
  hdFactor: 2,
  tts: async (a, root) => {
    ttsCalls.push({ text: a.text, voice: a.voice });
    const abs = path.join(root, a.path);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const sec = Math.max(0.5, [...a.text].length / 4);
    fs.writeFileSync(abs, sine(sec, FREQ[a.voice] || 440));
    let srtAbs = null;
    if (a.subtitles) fs.writeFileSync((srtAbs = abs.replace(/\.wav$/, '.srt')), `1\n00:00:00,000 --> 00:00:01,000\n${a.text}\n`);
    return { abs, srtAbs, seconds: sec, billed: 0 };
  },
});
const waitVoices = async (id) => {
  for (let i = 0; i < 100 && canvas.open(id).shots.some((s) => s.voice?.status === 'running'); i++) await new Promise((r) => setTimeout(r, 50));
};

// 上一版龟兔赛跑已经生成好的图当素材（没有就用纯色图）
const old = path.join(os.homedir(), '.shuttle-admin-profile/Documents/Shuttle/画布/龟兔赛跑·新编-d9e6/shots');
let imgs = [];
try {
  imgs = fs.readdirSync(old).map((d) => fs.readdirSync(path.join(old, d)).filter((f) => /^img-.*\.png$/.test(f)).map((f) => path.join(old, d, f))[0]).filter(Boolean).slice(0, 4);
} catch {}
while (imgs.length < 4) {
  const f = path.join(ws, `c${imgs.length}.png`);
  execFileSync(ff, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=0x${['ff8844', '44aa66', '4488ff', 'eeee44'][imgs.length]}:s=720x1280`, '-frames:v', '1', f]);
  imgs.push(f);
}
console.log(`素材：${imgs.length} 张${imgs[0].includes('d9e6') ? '（上一版龟兔赛跑的图）' : '（纯色图）'}`);

const p = canvas.create('龟兔测试');
canvas.deleteShots(p.id, p.shots.map((x) => x.id));
const aids = canvas.importAssets(p.id, imgs);
// 定妆图分镜 + 两个剧情分镜
const sRabbit = canvas.addShot(p.id, { title: '兔子定妆' });
const sTurtle = canvas.addShot(p.id, { title: '乌龟定妆' });
canvas.assetAsVersion(p.id, sRabbit, aids[0]);
canvas.assetAsVersion(p.id, sTurtle, aids[1]);
let r = canvas.setCast(p.id, [
  { name: '兔子', voice: 'Ethan', look: '白兔，红色棒球帽', shot: sRabbit },
  { name: '乌龟', voice: 'Arthur', look: '绿壳，绿色围巾', shot: sTurtle },
  { name: '猫头鹰', voice: 'NoSuchVoice' },
]);
let v = canvas.open(p.id);
ok('角色表有 3 个角色', v.cast.length === 3);
ok('定妆图复制进素材库（不依赖分镜）', v.cast[0].asset && fs.existsSync(v.cast[0].path), JSON.stringify(v.cast[0]));
ok('不存在的音色给出提示', r.warnings.some((w) => /canvasCastBadVoice/.test(w)));
canvas.deleteShots(p.id, [sRabbit, sTurtle]);
ok('删掉定妆分镜后角色的定妆图还在', fs.existsSync(canvas.open(p.id).cast[0].path));

const s1 = canvas.addShot(p.id, { title: '起跑线', narration: '兔子：（伸懒腰）就你？我睡一觉都比你快。\n乌龟：那……送你个枕头。', motion: 'zoom_in' });
const s2 = canvas.addShot(p.id, { title: '兔子石化', narration: '', hold: 2.5, motion: 'none' });
const s3 = canvas.addShot(p.id, { title: '终点', narration: '乌龟：该我睡了。', hold: 1 });
canvas.assetAsVersion(p.id, s1, aids[2]);
canvas.assetAsVersion(p.id, s2, aids[3]);
canvas.assetAsVersion(p.id, s3, aids[1]);

const q = canvas.voiceQuote(p.id);
ok('报价按说话人列出音色', /兔子\[Ethan\]：就你？/.test(q.shots[0].text) && /乌龟\[Arthur\]/.test(q.shots[0].text), q.shots[0]?.text);
ok('报价的字数不算括号和名字', q.chars === tts.billedChars('就你？我睡一觉都比你快。那……送你个枕头。该我睡了。'), q.chars);

canvas.generateVoices(p.id);
await waitVoices(p.id);
v = canvas.open(p.id);
const sh1 = v.shots.find((s) => s.id === s1);
ok('第 1 镜配音完成', sh1.voice?.status === 'done', JSON.stringify(sh1.voice));
ok('两个角色各用各的音色', ttsCalls.some((c) => c.voice === 'Ethan' && c.text === '就你？我睡一觉都比你快。') && ttsCalls.some((c) => c.voice === 'Arthur' && c.text === '那……送你个枕头。'), JSON.stringify(ttsCalls));
const srt = fs.readFileSync(sh1.voice.srtPath, 'utf8');
ok('字幕里没有名字和括号', !/兔子|乌龟|伸懒腰/.test(srt) && /就你/.test(srt), srt);
ok('拼好的配音时长 ≈ 两行 + 停顿', Math.abs(sh1.voice.duration - (12 / 4 + 9 / 4 + 0.35)) < 0.1, sh1.voice.duration);
ok('逐行的临时文件删掉了', !fs.readdirSync(path.join(v.dir, 'shots', s1)).some((f) => f.startsWith('line-')));

// 改乌龟的音色：只有乌龟说话的分镜要重配
canvas.setCast(p.id, [{ name: '乌龟', voice: 'Kai' }]);
v = canvas.open(p.id);
ok('改乌龟音色：第 1、3 镜要重配', v.shots.find((s) => s.id === s1).voice.stale && v.shots.find((s) => s.id === s3).voice.stale);
canvas.updateShot(p.id, s3, { narration: '兔子：该我睡了。' });
canvas.setCast(p.id, [{ name: '乌龟', voice: 'Arthur' }]);
v = canvas.open(p.id);
ok('改回来后第 1 镜不用重配', !v.shots.find((s) => s.id === s1).voice.stale);
canvas.updateShot(p.id, s3, { narration: '乌龟：该我睡了。' });
ok('第 3 镜台词改回原样也不用重配', !canvas.open(p.id).shots.find((s) => s.id === s3).voice.stale);

// 合成：运镜、停留
const c = await canvas.compose(p.id, { aspect: '9:16', subtitles: 'voice' });
for (let i = 0; i < 600; i++) {
  const rec = canvas.open(p.id).composes.find((x) => x.id === c.id);
  if (rec.status !== 'running') break;
  await new Promise((r) => setTimeout(r, 200));
}
const rec = canvas.open(p.id).composes.find((x) => x.id === c.id);
if (process.env.KEEP && rec.status === 'done') fs.copyFileSync(rec.path, process.env.KEEP);
ok('合成成功', rec.status === 'done', rec.error);
const want = (12 / 4 + 9 / 4 + 0.35 + 0.5) + 2.5 + (9 / 4 + 0.5 + 1);
ok(`成片时长含停留（${rec.seconds} 秒，预计约 ${want.toFixed(1)}）`, Math.abs(rec.seconds - want) < 1.5, rec.seconds);

// 下一集：从这个项目拿角色
const p2 = canvas.create('龟兔第二集');
const got = canvas.importCast(p2.id, p.id, ['兔子']);
const v2 = canvas.open(p2.id);
ok('第二集拿到兔子（音色、外形、定妆图）', got.join() === '兔子' && v2.cast[0].voice === 'Ethan' && v2.cast[0].look && fs.existsSync(v2.cast[0].path));
ok('定妆图复制到了第二集自己的文件夹', v2.cast[0].path.startsWith(v2.dir));

// AI 读项目能看到角色表
ok('AI 摘要里有角色表', /canvasCast/.test(canvas.aiSummary(p.id)) && /红色棒球帽/.test(canvas.aiSummary(p.id)));

fs.rmSync(ws, { recursive: true, force: true });
if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\n全部通过');
