// 护栏单元测试：node scripts/test-guard.mjs
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { createGuard, budgetFor } = require('../src/guard.js');
let fail = 0;
const ok = (c, m) => { console.log((c ? '✓ ' : '✗ ') + m); if (!c) fail++; };

ok(budgetFor({}) === 16 && budgetFor({ workspace: true }) === 30 && budgetFor({ agentMode: true }) === 60, '预计步数：聊天 16 / 项目 30 / 深度 60');
ok(budgetFor({ workspace: true, planItems: 7 }) === 42, '清单 7 步放宽到 42');

// 同样的调用拿到同样的结果
let g = createGuard({ workspace: true });
ok(g.onTool('run_command', '{"cmd":"ls"}', 'a') === '' && g.onTool('run_command', '{"cmd":"ls"}', 'a') === '', '前两次不提示');
ok(g.onTool('run_command', '{"cmd":"ls"}', 'a') === 'loopSameCall', '第 3 次同样结果 → loopSameCall');
ok(g.onTool('run_command', '{"cmd":"ls"}', 'b') === '', '结果变了不提示');

// 反复读同一段；分段读、改过之后再读不算
g = createGuard({ workspace: true });
const rd = (a, r) => g.onTool('read_file', JSON.stringify(a), r, a);
rd({ path: 'x.js' }, '1'); rd({ path: 'x.js', offset: 200 }, '2'); rd({ path: 'x.js', offset: 400 }, '3');
ok(rd({ path: 'x.js', offset: 600 }, '4') === '', '分段读大文件不提示');
rd({ path: 'y.js' }, 'v1');
g.onTool('edit_file', '{"path":"y.js"}', 'ok', { path: 'y.js' });
rd({ path: 'y.js' }, 'v2');
ok(rd({ path: 'y.js' }, 'v2b') === '', '改过之后重新计数');
ok(rd({ path: 'y.js' }, 'v2c') === 'loopReread', '没改过读第 3 次 → loopReread');

// 等待类（画布、查命令输出）不算绕圈、不占预算
g = createGuard({});
for (let i = 0; i < 30; i++) { ok.q = g.onTool('canvas', '{"action":"status"}', 'running'); g.onStep(); }
const s0 = g.onStep();
ok(ok.q === '' && s0.used === 0 && !s0.over && !s0.hint, '等视频 30 步：不提示、不占预算');

// 没有新进展
g = createGuard({ workspace: true });
g.onTool('search', '{"q":"a"}', 'R'); g.onStep();
let h = '';
for (let i = 0; i < 4; i++) { g.onTool('search', `{"q":"b${i}"}`, 'R'); h = g.onStep().hint || h; }
ok(h === 'loopNoProgress', '连续 4 步结果都见过 → loopNoProgress');

// 预算：一半提醒、超出、超出后再 2 步要停
g = createGuard({ workspace: true });
const notes = [];
let stopAt = -1;
for (let i = 1; i <= 34; i++) { g.onTool('run_command', `{"i":${i}}`, 'r' + i); const o = g.onStep(); if (o.note) notes.push(i + ':' + o.note); if (o.stop && stopAt < 0) stopAt = i; }
ok(notes.join(',') === '15:budgetHalf,30:budgetOver', '第 15 步一半提醒、第 30 步超出 ' + notes.join(','));
ok(stopAt === 32, '超出后又做 2 步 → stop（' + stopAt + '）');

// 清单放宽
g = createGuard({ workspace: true });
g.setPlan(7);
ok(g.budget === 42, 'update_plan 7 步 → 预算 42');

// 一直绕圈：提示 4 次 → stop
g = createGuard({ workspace: true });
let st = false;
for (let i = 0; i < 6; i++) { g.onTool('run_command', '{"cmd":"x"}', 'same'); st = g.onStep().stop || st; }
ok(st, '同一调用一直重复 → stop');

// 改过文件之后一直试命令、多数失败、不再改文件 → loopNoChange，再继续 → stop
g = createGuard({ workspace: true, agentMode: true });
g.onTool('edit_file', '{"path":"a.js"}', '已修改 a.js', { path: 'a.js' }); g.onStep();
let hints = [], stopped = -1;
for (let i = 1; i <= 16; i++) { g.onTool('run_command', `{"cmd":"try${i}"}`, `out${i}\n[退出码 1]`); const o = g.onStep(); if (o.hint) hints.push(i + ':' + o.hint); if (o.stop && stopped < 0) stopped = i; }
ok(hints.join(',') === '8:loopNoChange', '改完文件后连续失败 8 步 → loopNoChange ' + hints.join(','));
ok(stopped === 14, '再继续到第 14 步 → stop（' + stopped + '）');
// 中间又改了文件：重新计数
g = createGuard({ workspace: true, agentMode: true });
g.onTool('write_file', '{"path":"a.js"}', '已写入', { path: 'a.js' }); g.onStep();
hints = [];
for (let i = 1; i <= 12; i++) { if (i === 6) g.onTool('edit_file', '{"path":"a.js"}', '已修改', { path: 'a.js' }); g.onTool('run_command', `{"cmd":"t${i}"}`, `o${i}\n[退出码 1]`); const o = g.onStep(); if (o.hint) hints.push(i + ':' + o.hint); }
ok(!hints.length, '中间改过文件：不提示 ' + hints.join(','));
// 没改过文件（看代码、回答问题）：读很多步、命令失败都不算
g = createGuard({ workspace: true, agentMode: true });
hints = [];
for (let i = 1; i <= 20; i++) { g.onTool('run_command', `{"cmd":"grep ${i}"}`, `r${i}\n[退出码 1]`); const o = g.onStep(); if (o.hint) hints.push(i + ':' + o.hint); }
ok(!hints.length, '没改过文件：不提示 ' + hints.join(','));
// 改完文件后一路成功（装依赖、构建、提交）：不算卡住
g = createGuard({ workspace: true, agentMode: true });
g.onTool('edit_file', '{"path":"a.js"}', '已修改', { path: 'a.js' }); g.onStep();
hints = [];
for (let i = 1; i <= 12; i++) { g.onTool('run_command', `{"cmd":"ok${i}"}`, `fine ${i}`); const o = g.onStep(); if (o.hint) hints.push(i + ':' + o.hint); }
ok(!hints.length, '改完后命令都成功：不提示 ' + hints.join(','));

process.exit(fail ? 1 : 0);
