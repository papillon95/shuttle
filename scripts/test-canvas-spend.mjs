// 画布的花钱规则（不调平台、不花钱）：批量生成跳过已有作品的分镜；重做必须点名、报价单单独标出；
// 换了图之后，用旧图做的视频标「待复核」，不自动重做。
// 用法：node scripts/test-canvas-spend.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const canvas = require('../src/canvas.js');

let failed = 0;
const ok = (name, v, extra = '') => (v ? console.log('ok -', name) : (failed++, console.log('FAIL -', name, extra)));
const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-spend-'));
const apiCalls = [];
canvas.init({
  T: (k, p) => k + (p ? JSON.stringify(p) : ''),
  lang: () => 'zh',
  defaultWorkspace: () => ws,
  emit: () => {},
  notifyDone: () => {},
  trash: async (f) => fs.rmSync(f, { force: true }),
  findFfmpeg: () => null,
  loggedIn: () => true,
  token: () => 't',
  imageModels: () => [{ id: 'img', credits: 100 }],
  videoModels: () => [{ id: 'vid', credits: { '480p': 50 } }],
  hdFactor: 2,
  shrinkDataUrl: (x) => x,
  imageSize: () => '1024x1024',
  // 只放行查额度；提交生成一律失败（测试里绝不真的生成）
  api: async (u) => {
    apiCalls.push(u);
    return /quota/.test(u) ? { ok: true, data: { remaining: 100000 } } : { ok: false, error: 'test_no_generate' };
  },
});
const png = path.join(ws, 'a.png');
fs.writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
const p = canvas.create('花钱规则');
canvas.deleteShots(p.id, p.shots.map((x) => x.id));
const [a1, a2] = canvas.importAssets(p.id, [png, png]);
const s1 = canvas.addShot(p.id, { title: '一', image: { prompt: '兔子' }, video: { prompt: '兔子跑' } });
const s2 = canvas.addShot(p.id, { title: '二', image: { prompt: '乌龟' }, video: { prompt: '乌龟爬' } });
canvas.assetAsVersion(p.id, s1, a1); // 第 1 镜已经有图了

let q = await canvas.quote(p.id, [s1, s2], 'image');
ok('批量报价：已有作品的第 1 镜跳过', q.items.length === 1 && q.items[0].id === s2 && q.skipped.some((x) => x.id === s1 && /canvasAlreadyDone/.test(x.reason)), JSON.stringify(q));
ok('批量报价：只算第 2 镜的钱', q.total === 100 && q.redo === 0);
q = await canvas.quote(p.id, [s1], 'image', { redo: true });
ok('点名重做：算进来并标出「重做」', q.items.length === 1 && q.items[0].redo === true && q.redo === 1, JSON.stringify(q));
q = await canvas.quote(p.id, [s2], 'image', { redo: true });
ok('点名一个还没作品的镜头：不算重做', q.items[0] && !q.items[0].redo);

// 视频记下用哪一版图当首帧
const img1 = canvas.open(p.id).shots.find((s) => s.id === s1).adopted.image;
canvas.generate(p.id, [s1], 'video');
await new Promise((r) => setTimeout(r, 300));
let sh = canvas.open(p.id).shots.find((s) => s.id === s1);
const vv = sh.versions.find((v) => v.kind === 'video');
ok('视频版本记下了首帧用的图', vv.params.fromImage === img1, JSON.stringify(vv.params));
ok('测试里没有真的提交成功', vv.status !== 'done');

// 纯函数
const rv = vv;
const asDone = (o) => ({ ...sh, versions: sh.versions.map((v) => (v.id === rv.id ? { ...v, status: 'done' } : v)), ...o });
ok('纯函数：视频用的就是当前的图 → 不待复核', canvas._videoStale(asDone({ adopted: { image: img1, video: rv.id } })) === false);
ok('纯函数：之后换了图 → 待复核', canvas._videoStale(asDone({ adopted: { image: 'other', video: rv.id } })) === true);
ok('纯函数：没记首帧的老视频 → 不乱标', canvas._videoStale({ versions: [{ id: 'v', status: 'done', params: {} }], adopted: { image: 'x', video: 'v' } }) === false);

// 实际流程：采用一条做好的视频，再换一版图
const vid2 = canvas.assetAsVersion(p.id, s1, a2); // 第 2 版图
canvas.adopt(p.id, s1, img1);
const dir = canvas.open(p.id).dir;
const data = JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8'));
const st = data.shots.find((s) => s.id === s1);
const vrec = st.versions.find((v) => v.kind === 'video');
vrec.status = 'done';
vrec.file = 'shots/fake.mp4';
st.adopted.video = vrec.id;
fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(data));
// 重新读项目（清缓存：换个模块实例）
delete require.cache[require.resolve('../src/canvas.js')];
const c2 = require('../src/canvas.js');
c2.init({ findFfmpeg: () => null, T: (k, p) => k + (p ? JSON.stringify(p) : ''), lang: () => 'zh', defaultWorkspace: () => ws, emit: () => {}, notifyDone: () => {}, trash: async () => {}, imageModels: () => [], videoModels: () => [], hdFactor: 2, loggedIn: () => true });
ok('用当前图做的视频：卡片不标待复核', c2.open(p.id).shots.find((s) => s.id === s1).videoStale === false);
c2.adopt(p.id, s1, vid2);
ok('换成第 2 版图后：视频标待复核', c2.open(p.id).shots.find((s) => s.id === s1).videoStale === true);
ok('AI 摘要里提示待复核、不要自己重做', /canvasVideoStaleAi/.test(c2.aiSummary(p.id)));
ok('没有自动重做视频', c2.open(p.id).shots.find((s) => s.id === s1).versions.filter((v) => v.kind === 'video').length === 1);
c2.adopt(p.id, s1, img1);
ok('换回原来的图：不再待复核', c2.open(p.id).shots.find((s) => s.id === s1).videoStale === false);

fs.rmSync(ws, { recursive: true, force: true });
if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\n全部通过');
