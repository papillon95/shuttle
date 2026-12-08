// 定妆图分镜不进成片（不调平台、不花钱）：setCast 记下定妆图来自哪个分镜；
// composePlan 不指定分镜时跳过它，指定了就照用户挑的来。
// 用法：node scripts/test-canvas-sheets.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const canvas = require('../src/canvas.js');

let failed = 0;
const ok = (name, v, extra = '') => (v ? console.log('ok -', name) : (failed++, console.log('FAIL -', name, extra)));
const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-sheets-'));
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
  videoModels: () => [],
  hdFactor: 2,
  shrinkDataUrl: (x) => x,
  imageSize: () => '1024x1024',
  api: async () => ({ ok: false, error: 'test_no_generate' }),
});
const png = path.join(ws, 'a.png');
fs.writeFileSync(png, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
const p = canvas.create('定妆图');
canvas.deleteShots(p.id, p.shots.map((x) => x.id));
const assets = canvas.importAssets(p.id, [png, png, png, png]);
const sheet1 = canvas.addShot(p.id, { title: '兔子定妆' });
const sheet2 = canvas.addShot(p.id, { title: '乌龟定妆' });
const st1 = canvas.addShot(p.id, { title: '起跑' });
const st2 = canvas.addShot(p.id, { title: '终点' });
[sheet1, sheet2, st1, st2].forEach((s, i) => canvas.assetAsVersion(p.id, s, assets[i]));

let plan = canvas.composePlan(p.id);
ok('还没设角色：四个分镜都合', plan.items.length === 4 && plan.sheets.length === 0, JSON.stringify(plan.items.map((x) => x.title)));

const r = canvas.setCast(p.id, [{ name: '兔子', shot: sheet1 }, { name: '乌龟', shot: sheet2 }]);
ok('setCast 记下定妆图分镜', r.cast.find((c) => c.name === '兔子').shot === sheet1 && r.cast.find((c) => c.name === '乌龟').shot === sheet2, JSON.stringify(r.cast));

plan = canvas.composePlan(p.id);
ok('不指定分镜：跳过两张定妆图', plan.items.map((x) => x.id).join() === [st1, st2].join(), JSON.stringify(plan.items.map((x) => x.title)));
ok('列出跳过的定妆图', plan.sheets.map((x) => x.title).join() === '兔子定妆,乌龟定妆');
plan = canvas.composePlan(p.id, null);
ok('传 null（画布界面没选分镜）也跳过', plan.items.length === 2);
plan = canvas.composePlan(p.id, []);
ok('传空数组也跳过', plan.items.length === 2);

plan = canvas.composePlan(p.id, [st2, sheet1]);
ok('指定分镜：照用户挑的合，顺序也照填的', plan.items.map((x) => x.id).join() === [st2, sheet1].join() && plan.sheets.length === 0);

const sum = canvas.aiSummary(p.id);
ok('AI 看项目时定妆图分镜有标记', (sum.match(/canvasSheetShot/g) || []).length === 2, sum);

// 改设定妆图来源后，旧分镜回到成片里
canvas.setCast(p.id, [{ name: '兔子', shot: st1 }]);
plan = canvas.composePlan(p.id);
ok('兔子换用第 3 镜当定妆图：第 1 镜回到成片，第 3 镜跳过', plan.items.map((x) => x.id).join() === [sheet1, st2].join(), JSON.stringify(plan.items.map((x) => x.title)));

// 从上一集拿角色：新项目里没有定妆图分镜，不跳过任何分镜
const p2 = canvas.create('第二集');
canvas.deleteShots(p2.id, p2.shots.map((x) => x.id));
const [b1] = canvas.importAssets(p2.id, [png]);
const t1 = canvas.addShot(p2.id, { title: '开场' });
canvas.assetAsVersion(p2.id, t1, b1);
canvas.importCast(p2.id, p.id);
plan = canvas.composePlan(p2.id);
ok('导入角色的新一集：分镜照常合成', plan.items.length === 1 && plan.sheets.length === 0);

fs.rmSync(ws, { recursive: true, force: true });
console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
