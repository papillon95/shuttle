// 一键出片流水线（不调平台、不花钱：生成接口全是假的，合成和质检用本机 ffmpeg）
// 样片只做 1 个关键镜头；全片按 图 → 视频 → 质检 → 配音 → 合成 跑完；失败的不自动重来；视频自己说台词的镜头不配音。
// 用法：node scripts/test-canvas-produce.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const canvas = require('../src/canvas.js');

let failed = 0;
const ok = (name, v, extra = '') => (v ? console.log('ok -', name) : (failed++, console.log('FAIL -', name, extra)));
const ffBundled = path.join(os.homedir(), '.shuttle-admin-profile/runtimes/ffmpeg/ffmpeg');
const ff = fs.existsSync(ffBundled) ? ffBundled : execFileSync('which', ['ffmpeg']).toString().trim();
const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-produce-'));
// 假素材：一张图、一段 5 秒带声音的视频、一段 1 秒的配音
const png = path.join(ws, 'a.png');
execFileSync(ff, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=360x640:d=1', '-frames:v', '1', png]);
const mp4 = path.join(ws, 'a.mp4');
execFileSync(ff, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=360x640:d=5', '-f', 'lavfi', '-i', 'sine=f=300:d=5', '-shortest', '-pix_fmt', 'yuv420p', mp4]);
const wav = path.join(ws, 'a.wav');
execFileSync(ff, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=500:d=1', wav]);
const server = http.createServer((req, res) => res.end(fs.readFileSync(mp4))).listen(0);
const port = server.address().port;

const calls = { image: [], video: [], tts: 0, qa: [] };
let qaFlag = /乌龟在爬/; // 看图质检：第 2 镜的图「有问题」
let jobN = 0;
canvas.init({
  T: (k, p) => k + (p ? JSON.stringify(p) : ''),
  lang: () => 'zh',
  defaultWorkspace: () => ws,
  emit: () => {},
  notifyDone: () => {},
  trash: async (f) => fs.rmSync(f, { force: true }),
  findFfmpeg: () => ff,
  loggedIn: () => true,
  token: () => 't',
  serverUrl: () => `http://127.0.0.1:${port}`,
  imageModels: () => [{ provider: 'x', id: 'img', credits: 100 }],
  videoModels: () => [{ id: 'vid', credits: { '480p': 50, '720p': 80 } }],
  ttsModel: () => ({ credits: 10 }),
  hdFactor: 2,
  shrinkDataUrl: (x) => x,
  imageSize: () => '720x1280',
  quota: () => {},
  watermark: () => false,
  imageQa: async (o) => {
    calls.qa.push(o.prompt);
    return qaFlag.test(o.prompt) ? { ok: false, issues: [{ key: 'qaImg_anatomy', detail: '多了一只脚' }] } : { ok: true, issues: [] };
  },
  tts: async (o, dir) => {
    calls.tts++;
    const abs = path.join(dir, o.path);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.copyFileSync(wav, abs);
    return { abs, seconds: 1, billed: 10 };
  },
  api: async (u, o = {}) => {
    if (/quota/.test(u)) return { ok: true, data: { remaining: 1e6 } };
    if (/image\/generations/.test(u)) {
      calls.image.push(o.body.prompt);
      if (/坏图/.test(o.body.prompt)) return { ok: false, error: 'server_error' };
      return { ok: true, data: { images: [{ b64: fs.readFileSync(png).toString('base64'), format: 'png' }], billed: 100 } };
    }
    if (/video\/generations$/.test(u)) {
      calls.video.push(o.body.prompt);
      return { ok: true, data: { id: 'job' + ++jobN } };
    }
    if (/video\/generations\/job/.test(u)) return { ok: true, data: { status: 'completed', billed: 400 } };
    return { ok: false, error: 'unknown' };
  },
});
const p = canvas.create('出片');
canvas.deleteShots(p.id, p.shots.map((x) => x.id));
const sheet = canvas.addShot(p.id, { title: '兔子定妆', image: { prompt: '兔子定妆图', aspect: '9:16' } });
const s1 = canvas.addShot(p.id, { title: '起跑', narration: '兔子：我最快！', image: { prompt: '兔子站在起跑线', aspect: '9:16', refs: [{ type: 'shot', id: sheet }] }, video: { prompt: '兔子跳了一下。@兔子 说：「我最快！」', aspect: '9:16', duration: 5 } });
const s2 = canvas.addShot(p.id, { title: '乌龟', narration: '旁白：乌龟慢慢爬。', image: { prompt: '乌龟在爬', aspect: '9:16' }, video: { prompt: '乌龟慢慢往前爬，无人说话', aspect: '9:16', duration: 5 } });
const s3 = canvas.addShot(p.id, { title: '坏镜头', image: { prompt: '坏图', aspect: '9:16' }, video: { prompt: '不会做出来', aspect: '9:16', duration: 5 } });
canvas.setCast(p.id, [{ name: '兔子', shot: sheet }]);

// 1) 报价：样片只算 1 镜（加它参考的定妆图），并估出全片价
const qs = await canvas.produceQuote(p.id, { stage: 'sample' });
ok('样片只做 1 个关键镜头', qs.targets.length === 1 && qs.targets[0] === s1, JSON.stringify(qs.targets));
ok('样片的图含参考的定妆图', qs.image.n === 2 && qs.imageIds.includes(sheet));
ok('样片：视频 1 段，第 1 镜视频自己说台词、不配音', qs.video.n === 1 && qs.voice.n === 0, JSON.stringify(qs.voice));
ok('样片顺带给出全片估价', qs.full && qs.full.shots === 3 && qs.full.total > qs.total, JSON.stringify(qs.full));
ok('总价 = 图 + 视频 + 配音 + 看图质检', qs.total === qs.image.credits + qs.video.credits + qs.voice.credits + qs.qa.credits && qs.qa.n === 1, JSON.stringify(qs.qa));

const waitDone = async (ms = 120000) => {
  const t0 = Date.now();
  while (canvas.open(p.id).pipeline?.status === 'running' && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 500));
  return canvas.open(p.id).pipeline;
};
// 2) 样片
canvas.startProduce(p.id, { stage: 'sample' });
let pl = await waitDone();
let proj = canvas.open(p.id);
const sh = (id) => proj.shots.find((s) => s.id === id);
ok('样片跑完', pl.status === 'done', JSON.stringify(pl));
ok('样片：定妆图和第 1 镜出了图，其他镜没动', calls.image.length === 2 && !sh(s2).versions.length);
ok('样片：第 1 镜视频做好并质检过', !!sh(s1).versions.find((v) => v.kind === 'video' && v.status === 'done' && v.qa));
ok('样片：视频自己说台词，没有另配音', calls.tts === 0);
ok('样片：不合成', !proj.composes.length);
ok('样片：关键镜头的图做了看图质检，定妆图不查', calls.qa.length === 1 && !!sh(s1).versions.find((v) => v.kind === 'image' && v.status === 'done').qa);

// 3) 全片
const qa = await canvas.produceQuote(p.id, { stage: 'all' });
ok('全片报价不再算已做好的第 1 镜', qa.video.n === 2 && qa.image.n === 2, JSON.stringify({ v: qa.video.n, i: qa.image.n }));
canvas.startProduce(p.id, { stage: 'all', compose: { aspect: '9:16', subtitles: 'voice', imageSec: 3, transition: 'fade', motion: true, background: 'blur' } });
pl = await waitDone(240000);
proj = canvas.open(p.id);
ok('全片跑完', pl.status === 'done' && pl.step === 'done', JSON.stringify({ s: pl.status, step: pl.step, e: pl.error }));
ok('第 1 镜没重复生成', calls.video.filter((x) => /我最快/.test(x)).length === 1 && calls.image.filter((x) => x === '兔子站在起跑线').length === 1);
ok('坏镜头的图失败后没有视频、没自动重试', calls.image.filter((x) => x === '坏图').length === 1 && !calls.video.some((x) => /不会做出来/.test(x)));
ok('失败的镜头列出来并标了重做价格', pl.failures.some((f) => f.shot === s3 && f.kind === 'image' && f.credits === 100) && pl.failures.some((f) => f.shot === s3 && f.kind === 'video'), JSON.stringify(pl.failures));
ok('看图质检拦下第 2 镜：没做视频', !calls.video.some((x) => /乌龟慢慢/.test(x)) && pl.held.includes(s2));
ok('拦下的镜头单独列出，带重做图 / 照样做视频两个价格，不算进失败', pl.heldList.length === 1 && pl.heldList[0].shot === s2 && pl.heldList[0].image === 100 && pl.heldList[0].video === 400 && !pl.failures.some((f) => f.shot === s2), JSON.stringify(pl.heldList));
ok('有镜头被拦下：先不合成（不图片视频混剪）', !pl.composeId && !proj.composes.length);
let sum = canvas.pipeSummary(p.id);
ok('给 AI 的汇总里有拦下的镜头和先不合成的说明', /canvasPipeHeld/.test(sum) && /canvasPipeHeldNoCompose/.test(sum), sum);
ok('配音照常（第 2 镜台词另配）', calls.tts === 1 && sh(s2).voice?.status === 'done');

// 没点按钮直接再跑一次全片：第 2 镜照样拦下（不花视频钱）
canvas.startProduce(p.id, { stage: 'all', compose: { aspect: '9:16' } });
pl = await waitDone(60000);
ok('没放行就再跑：第 2 镜仍被拦下、没做视频', pl.held.includes(s2) && !calls.video.some((x) => /乌龟慢慢/.test(x)), JSON.stringify(pl.held));
// 用户选「照样做视频」：放行后再跑一次全片，补上第 2 镜视频并合成
canvas.releaseHeld(p.id, s2);
qaFlag = /^$/;
canvas.startProduce(p.id, { stage: 'all', compose: { aspect: '9:16', subtitles: 'voice', imageSec: 3, transition: 'fade', motion: true, background: 'blur' } });
pl = await waitDone(240000);
proj = canvas.open(p.id);
ok('放行后第 2 镜视频做了，第 1 镜没重复', calls.video.filter((x) => /乌龟慢慢/.test(x)).length === 1 && calls.video.filter((x) => /我最快/.test(x)).length === 1);
ok('已查过的图不再重复看图质检', calls.qa.filter((x) => /乌龟在爬/.test(x)).length === 1, JSON.stringify(calls.qa));
const rec = proj.composes.find((c) => c.id === pl.composeId);
ok('合成好成片并做了成片质检', rec?.status === 'done' && Array.isArray(rec.qa?.issues), JSON.stringify(rec && { s: rec.status, e: rec.error }));
ok('定妆图不进成片（2 个镜头 + 片段）', rec && rec.seconds > 6 && rec.seconds < 16, rec?.seconds);
sum = canvas.pipeSummary(p.id);
ok('给 AI 的汇总里有失败和成片路径', /canvasPipeFail/.test(sum) && /canvasComposeDoneAi/.test(sum), sum);

// 4) 再跑一次全片：没新东西要生成，失败的那镜要重新报价（用户再点开始才算同意花钱）
const q2 = await canvas.produceQuote(p.id, { stage: 'all' });
ok('再报价只剩坏镜头', q2.image.n === 1 && q2.video.n === 1 && q2.voice.n === 0 && q2.qa.n === 1, JSON.stringify({ i: q2.image.n, v: q2.video.n, vo: q2.voice.n, qa: q2.qa }));

server.close();
fs.rmSync(ws, { recursive: true, force: true });
console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
