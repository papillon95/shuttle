// 画布画风：选了画风，生图时自动接在提示词后面；AI 照抄过就不重复加；没选不动
import { createRequire } from 'module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const S = require('../src/canvas-styles.js');
const canvas = require('../src/canvas.js');
let failed = 0;
const ok = (name, v, extra = '') => (v ? console.log('ok -', name) : (failed++, console.log('FAIL -', name, extra)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

ok('6 个画风，每个都有样图', S.STYLES.length === 6 && S.STYLES.every((s) => fs.existsSync(new URL(`../src/renderer/samples/styles/${s.id}.jpg`, import.meta.url))));
const tts = require('../src/tts.js');
ok('每个音色都有试听', Object.keys(tts.VOICES).every((v) => fs.existsSync(new URL(`../src/renderer/samples/voices/${v}.mp3`, import.meta.url))));
ok('没选画风：提示词不变', S.withStyle('橘猫看雨', '', 'zh') === '橘猫看雨');
ok('选了画风：接在后面', S.withStyle('橘猫看雨。', 'anime', 'zh') === '橘猫看雨。画风：' + S.byId('anime').prompt.zh);
ok('英文界面用英文描述', S.withStyle('A cat', 'clay', 'en').endsWith('Style: ' + S.byId('clay').prompt.en));
const once = S.withStyle('橘猫看雨', 'ink', 'zh');
ok('已经写过：不重复加', S.withStyle(once, 'ink', 'zh') === once);
ok('空提示词不加', S.withStyle('  ', 'ink', 'zh') === '  ');
ok('不认识的画风不加', S.withStyle('x', 'nope', 'zh') === 'x');

const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'cvstyle-'));
const bodies = [];
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
canvas.init({
  T: (k, p) => k + (p ? JSON.stringify(p) : ''),
  lang: () => 'zh',
  defaultWorkspace: () => ws,
  emit: () => {},
  notifyDone: () => {},
  trash: async (f) => fs.rmSync(f, { force: true, recursive: true }),
  findFfmpeg: () => null,
  imageModels: () => [{ provider: 'x', id: 'img', credits: 50000 }],
  videoModels: () => [],
  ttsModel: () => ({ credits: 100 }),
  hdFactor: 2,
  imageSize: () => '1024x768',
  token: () => 't',
  watermark: () => false,
  quota: () => {},
  authExpired: () => {},
  api: async (url, o) => {
    bodies.push(o.body);
    return { ok: true, data: { images: [{ b64: PNG, format: 'png' }], billed: 50000 } };
  },
});
const p = canvas.create('画风测试');
const sid = p.shots[0].id;
canvas.updateShot(p.id, sid, { image: { prompt: '橘猫看雨' } });
canvas.generate(p.id, [sid], 'image');
await sleep(200);
ok('没选画风：原样发', bodies[0]?.prompt === '橘猫看雨', bodies[0]?.prompt);
ok('setStyle 不认识的值记成不指定', canvas.setStyle(p.id, 'bad') === '');
canvas.setStyle(p.id, 'watercolor');
canvas.generate(p.id, [sid], 'image');
await sleep(200);
ok('选了水彩：生图时带上画风', bodies[1]?.prompt === S.withStyle('橘猫看雨', 'watercolor', 'zh'), bodies[1]?.prompt);
const d = canvas.open(p.id);
ok('版本里记下用的画风，显示的提示词还是用户写的', d.shots[0].versions[0].style === 'watercolor' && d.shots[0].versions[0].prompt === '橘猫看雨');
ok('AI 看到的项目信息里有画风', /canvasStyleAi/.test(canvas.aiSummary(p.id)));
ok('分镜列表前的空行还在', /\n\n1\. /.test(canvas.aiSummary(p.id)));
fs.rmSync(ws, { recursive: true, force: true });
if (failed) process.exit(1);
console.log('\n全部通过');
process.exit(0);
