// 背景音乐曲库（不连 COS、不花钱）：用假的网络请求测清单缓存、按需下载、按情绪挑曲，
// 再用本机 ffmpeg 真合成一段带曲库音乐的视频，检查署名记进了合成记录。
// 用法：node scripts/test-bgm.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const bgm = require('../src/bgm.js');
const canvas = require('../src/canvas.js');

let failed = 0;
const ok = (name, v, extra = '') => (v ? console.log('ok -', name) : (failed++, console.log('FAIL -', name, extra)));
const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-bgm-'));
const ffBundled = path.join(os.homedir(), '.shuttle-admin-profile/runtimes/ffmpeg/ffmpeg');
const ff = fs.existsSync(ffBundled) ? ffBundled : execFileSync('which', ['ffmpeg']).toString().trim();

// 假的 COS：两首 3 秒的 mp3
const remote = path.join(ws, 'remote');
fs.mkdirSync(remote);
for (const [f, hz] of [['a-fun.mp3', 440], ['b-fun.mp3', 660], ['c-warm.mp3', 330]]) execFileSync(ff, ['-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=${hz}:duration=3`, '-b:a', '64k', path.join(remote, f)]);
const size = (f) => fs.statSync(path.join(remote, f)).size;
const credit = (t) => `"${t}" Kevin MacLeod (incompetech.com)\nLicensed under Creative Commons: By Attribution 4.0`;
let list = {
  version: 1,
  moods: [{ id: 'funny', zh: '搞笑', en: 'Funny' }, { id: 'warm', zh: '温馨感动', en: 'Heartwarming' }],
  tracks: [
    { id: 'a-fun', title: 'A Fun', mood: 'funny', file: 'a-fun.mp3', seconds: 20, bytes: size('a-fun.mp3'), credit: credit('A Fun') },
    { id: 'b-fun', title: 'B Fun', mood: 'funny', file: 'b-fun.mp3', seconds: 200, bytes: size('b-fun.mp3'), credit: credit('B Fun') },
    { id: 'c-warm', title: 'C Warm', mood: 'warm', file: 'c-warm.mp3', seconds: 90, bytes: size('c-warm.mp3'), credit: credit('C Warm') },
  ],
};
const calls = [];
let offline = false;
let corrupt = '';
const fakeFetch = async (u) => {
  calls.push(u);
  if (offline) throw new Error('offline');
  const name = decodeURIComponent(u.slice(bgm.BASE.length));
  if (name === 'bgm.json') return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(list)) };
  if (!fs.existsSync(path.join(remote, name))) return { ok: false, status: 404 };
  let buf = fs.readFileSync(path.join(remote, name));
  if (corrupt === name) buf = buf.subarray(0, 100);
  return { ok: true, status: 200, arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length) };
};
const local = path.join(ws, 'userData-bgm');
bgm.init({ dir: () => local, fetch: fakeFetch });

// 清单
let c = await bgm.catalog();
ok('第一次读清单：从 COS 取', c.tracks.length === 3 && calls.length === 1);
await bgm.catalog();
ok('一天内再读：不再请求', calls.length === 1);
bgm.init({ dir: () => local, fetch: fakeFetch }); // 模拟重启
await bgm.catalog();
ok('重启后一天内：读本机缓存，不请求', calls.length === 1);
fs.utimesSync(path.join(local, 'bgm.json'), new Date(Date.now() - 2 * 86400000), new Date(Date.now() - 2 * 86400000));
bgm.init({ dir: () => local, fetch: fakeFetch });
offline = true;
c = await bgm.catalog();
ok('缓存过期又断网：继续用旧清单', c.tracks.length === 3 && calls.length === 2);
offline = false;
bgm.init({ dir: () => local, fetch: fakeFetch });
fs.utimesSync(path.join(local, 'bgm.json'), new Date(Date.now() - 2 * 86400000), new Date(Date.now() - 2 * 86400000));
const good = list;
list = { ...list, tracks: [{ id: '../evil', file: '../../x.mp3', mood: 'funny' }] };
c = await bgm.catalog();
ok('COS 上的清单格式不对：不用它，继续用旧的', c.tracks.length === 3 && c.tracks[0].id === 'a-fun');
list = good;

// 按需下载
calls.length = 0;
const f1 = await bgm.ensure('a-fun');
ok('第一次用：下载到本机', fs.existsSync(f1) && fs.statSync(f1).size === size('a-fun.mp3') && calls.some((u) => u.endsWith('a-fun.mp3')));
calls.length = 0;
await bgm.ensure('a-fun');
ok('第二次用：不再下载', calls.length === 0);
corrupt = 'b-fun.mp3';
let err = '';
try {
  await bgm.ensure('b-fun');
} catch (e) {
  err = e.message;
}
ok('下载不完整：报错，不留半截文件', /incomplete/.test(err) && !fs.existsSync(path.join(local, 'b-fun.mp3')) && !fs.existsSync(path.join(local, 'b-fun.mp3.part')), err);
corrupt = '';
err = '';
try {
  await bgm.ensure('nope');
} catch (e) {
  err = e.message;
}
ok('没有这首：报错', /unknown track/.test(err));

// 挑曲
ok('按曲子编号', (await bgm.pick('c-warm')).id === 'c-warm');
ok('按情绪中文名', (await bgm.pick('温馨感动')).id === 'c-warm');
const picks = new Set();
for (let i = 0; i < 20; i++) picks.add((await bgm.pick('funny', 60)).id);
ok('片子 60 秒：只挑够长的那首（不循环）', picks.size === 1 && picks.has('b-fun'), [...picks].join());
const picks2 = new Set();
for (let i = 0; i < 40; i++) picks2.add((await bgm.pick('funny', 10)).id);
ok('都够长：随机挑，不总是同一首', picks2.size === 2);
ok('不认识的情绪：null', (await bgm.pick('rock')) === null);

// 合成：bgm:情绪
canvas.init({
  T: (k, p) => k + (p ? JSON.stringify(p) : ''),
  lang: () => 'zh',
  defaultWorkspace: () => path.join(ws, 'docs'),
  emit: () => {},
  notifyDone: () => {},
  trash: async (f) => fs.rmSync(f, { force: true }),
  findFfmpeg: () => ff,
  imageModels: () => [],
  videoModels: () => [],
  hdFactor: 2,
  bgm,
});
const png = path.join(ws, 'a.png');
execFileSync(ff, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=orange:s=540x960', '-frames:v', '1', png]);
const p = canvas.create('配乐');
canvas.deleteShots(p.id, p.shots.map((x) => x.id));
const [a1] = canvas.importAssets(p.id, [png]);
const s1 = canvas.addShot(p.id, { title: '一' });
canvas.assetAsVersion(p.id, s1, a1);
const bad = await canvas.compose(p.id, { aspect: '9:16', music: 'bgm:rock', imageSec: 2 });
ok('不认识的情绪：合成直接报错，不悄悄不加音乐', /canvasBgmUnknown/.test(bad.error || ''), JSON.stringify(bad));
const r = await canvas.compose(p.id, { aspect: '9:16', music: 'bgm:warm', imageSec: 2, subtitles: 'none' });
for (let i = 0; i < 300; i++) {
  const rec = canvas.open(p.id).composes.find((x) => x.id === r.id);
  if (rec.status !== 'running') break;
  await new Promise((res) => setTimeout(res, 200));
}
const rec = canvas.open(p.id).composes.find((x) => x.id === r.id);
ok('合成成功', rec.status === 'done', rec.error);
ok('合成记录里有曲名、编号和署名', rec.music === 'C Warm' && rec.musicId === 'c-warm' && /Kevin MacLeod/.test(rec.credit || ''), JSON.stringify(rec));
const probe = (() => {
  try {
    execFileSync(ff, ['-i', rec.path], { stdio: 'pipe' });
  } catch (e) {
    return String(e.stderr);
  }
  return '';
})();
ok('成片里有音轨', /Audio:/.test(probe));

fs.rmSync(ws, { recursive: true, force: true });
console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
