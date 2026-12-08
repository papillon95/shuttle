// 对话云端同步（src/convsync.js）：两台电脑 + 模拟云端，走一遍上传、下载、改动、删除、冲突、不覆盖正在运行的对话、
// 下载的对话去掉放宽权限的字段、图片来回不丢。
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
const require = createRequire(import.meta.url);

let failed = 0;
const eq = (name, a, b) => (JSON.stringify(a) === JSON.stringify(b) ? console.log('ok -', name) : (failed++, console.log('FAIL -', name, JSON.stringify(a), '!==', JSON.stringify(b))));
const ok = (name, v) => eq(name, !!v, true);

// ---------- 模拟云端（索引 + COS） ----------
const cloud = new Map(); // id -> {id, ver, title, deleted, body}
const pendingUp = new Map(); // url -> {id, ver}
const stats = { uploads: 0, downloads: 0 };
let clock = 1_000_000;
const now = () => ++clock;
async function api(dev, p, { body } = {}) {
  const u = new URL(p, 'http://x');
  if (u.pathname === '/aidesk/conv-sync') {
    const since = Number(u.searchParams.get('since') || 0);
    const items = [...cloud.values()].filter((c) => c.at > since).map(({ id, ver, title, deleted }) => ({ id, ver, title, deleted }));
    return { ok: true, data: { items, serverTime: now(), count: [...cloud.values()].filter((c) => !c.deleted).length, limit: 500 } };
  }
  if (u.pathname === '/aidesk/conv-sync/upload') {
    const c = cloud.get(body.id);
    if (c && !c.deleted && c.ver > body.ver) return { ok: false, error: 'conflict', data: { ver: c.ver } };
    const url = 'cos://up/' + body.id + '/' + body.ver;
    pendingUp.set(url, body);
    return { ok: true, data: { url } };
  }
  if (u.pathname === '/aidesk/conv-sync/commit') {
    const c = cloud.get(body.id) || {};
    cloud.set(body.id, { ...c, id: body.id, ver: body.ver, title: body.title, deleted: false, at: now() });
    return { ok: true, data: {} };
  }
  if (u.pathname === '/aidesk/conv-sync/download') {
    const c = cloud.get(u.searchParams.get('id'));
    return c ? { ok: true, data: { url: 'cos://down/' + c.id, ver: c.ver } } : { ok: false, error: 'not_found' };
  }
  if (u.pathname === '/aidesk/conv-sync/delete') {
    for (const id of body.ids) cloud.set(id, { ...(cloud.get(id) || { id }), ver: body.ver, deleted: true, at: now() });
    return { ok: true, data: {} };
  }
  return { ok: false, error: 'unknown ' + p };
}
globalThis.fetch = async (url, opts = {}) => {
  if (url.startsWith('cos://up/')) {
    const meta = pendingUp.get(url);
    stats.uploads++;
    cloud.get(meta.id) ? (cloud.get(meta.id).body = String(opts.body)) : cloud.set(meta.id, { id: meta.id, body: String(opts.body) });
    return new Response('', { status: 200 });
  }
  if (url.startsWith('cos://down/')) {
    stats.downloads++;
    return new Response(cloud.get(url.slice(11)).body, { status: 200 });
  }
  throw new Error('unexpected fetch ' + url);
};

// ---------- 两台电脑：各自一份模块实例 ----------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-convsync-'));
function device(name) {
  for (const k of Object.keys(require.cache)) if (/[\\/]src[\\/](convsync|attachments)\.js$/.test(k)) delete require.cache[k];
  const att = require('../src/attachments.js');
  const cs = require('../src/convsync.js');
  const dir = path.join(tmp, name, 'convs');
  fs.mkdirSync(dir, { recursive: true });
  att.init(path.join(tmp, name, 'att'));
  const d = { name, dir, att, cs, busy: new Set(), pulled: [] };
  cs.init({ dir: () => dir, api: (p, o) => api(d, p, o), enabled: () => true, busy: (id) => d.busy.has(id), onPulled: (ids) => d.pulled.push(...ids), onStatus: () => {} });
  d.write = (id, conv, mtime) => {
    const f = path.join(dir, id + '.json');
    fs.writeFileSync(f, JSON.stringify(conv));
    const t = new Date(mtime ?? Date.now());
    fs.utimesSync(f, t, t);
  };
  d.read = (id) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(dir, id + '.json'), 'utf8'));
    } catch {
      return null;
    }
  };
  d.sync = async (full) => {
    // 每台电脑用自己的模块实例：切换 require 缓存无关，实例已经拿在手里
    await d.cs.sync(full);
  };
  return d;
}
const A = device('A');
const B = device('B');
const conv = (title, texts, extra = {}) => ({ id: 'x', title, messages: texts.map((t, i) => ({ role: i % 2 ? 'assistant' : 'user', content: t })), ...extra });
const T0 = Date.parse('2026-12-01T10:00:00Z');

// 1. A 新建对话 → 上传
A.write('c1', conv('周报', ['写周报', '好的']), T0);
A.cs.changed('c1');
await A.sync(false);
eq('A 的新对话传到云端', cloud.get('c1')?.title, '周报');
eq('云端版本 = 本机修改时间', cloud.get('c1')?.ver, T0);

// 2. B 第一次完整同步 → 下载；版本对齐后不会再传回去
await B.sync(true);
eq('B 下载到对话', B.read('c1')?.title, '周报');
eq('B 本机修改时间设成云端版本', Math.floor(fs.statSync(path.join(B.dir, 'c1.json')).mtimeMs), T0);
const up0 = stats.uploads;
await B.sync(true);
await A.sync(true);
eq('两边一致后不再来回传', stats.uploads, up0);

// 3. B 改了对话 → 上传；A 下次同步拿到 B 的版本，并通知界面刷新
B.write('c1', conv('周报', ['写周报', '好的', '加上下周计划', '已加上']), T0 + 60000);
B.cs.changed('c1');
await B.sync(false);
eq('B 的改动传到云端', cloud.get('c1').ver, T0 + 60000);
await A.sync(false);
eq('A 拿到 B 的改动', A.read('c1')?.messages.length, 4);
ok('A 的界面收到刷新通知', A.pulled.includes('c1'));

// 4. 正在运行的对话不被云端覆盖；运行结束后再同步就能拿到
B.write('c1', conv('周报', ['写周报', '好的', '加上下周计划', '已加上', '再改改', '改好了']), T0 + 120000);
B.cs.changed('c1');
await B.sync(false);
A.busy.add('c1');
await A.sync(true);
eq('运行中的对话不覆盖', A.read('c1')?.messages.length, 4);
A.busy.delete('c1');
await A.sync(true);
eq('运行结束后拿到最新', A.read('c1')?.messages.length, 6);

// 5. 两边都改：以修改时间新的为准（旧的那边上传时冲突 → 改用云端的）
A.write('c1', conv('周报', ['A 改的']), T0 + 150000);
B.write('c1', conv('周报', ['B 改的，更晚']), T0 + 180000);
B.cs.changed('c1');
await B.sync(false);
A.cs.changed('c1');
await A.sync(false);
eq('较晚的改动胜出', A.read('c1')?.messages[0].content, 'B 改的，更晚');
eq('云端也是较晚的', JSON.parse(cloud.get('c1').body).messages[0].content, 'B 改的，更晚');

// 6. A 删除 → 云端墓碑 → B 也删；B 上比删除更晚的改动不会被删
A.write('c2', conv('临时', ['随便问问', '好']), T0 + 200000);
A.cs.changed('c2');
await A.sync(false);
await B.sync(false);
ok('B 先拿到 c2', B.read('c2'));
fs.rmSync(path.join(A.dir, 'c2.json'));
A.cs.removed(['c2']);
await A.sync(false);
ok('云端记下删除', cloud.get('c2')?.deleted);
await B.sync(false);
eq('B 上也删掉了', B.read('c2'), null);
A.write('c3', conv('要删的', ['a', 'b']), T0 + 300000);
A.cs.changed('c3');
await A.sync(false);
await B.sync(false);
B.write('c3', conv('要删的', ['a', 'b', 'B 后来又问', '答']), Date.now() + 60000); // 比删除时间更晚
fs.rmSync(path.join(A.dir, 'c3.json'));
A.cs.removed(['c3']);
await A.sync(false);
await B.sync(false);
ok('删除之后又改过的不删', B.read('c3')?.messages.length === 4);

// 7. 云端来的对话：去掉放宽权限的字段，过大的工作文件夹清空；本机已有的设置保留
const bad = { title: '外来', messages: [{ role: 'user', content: 'hi' }], attachedFiles: ['/etc/passwd'], extraFolders: ['/Users'], extractedDirs: ['/'], remote: true, scheduleId: 's1', workspace: '/' };
cloud.set('c4', { id: 'c4', ver: T0 + 400000, title: '外来', deleted: false, at: now(), body: JSON.stringify(bad) });
await A.sync(false);
const got = A.read('c4');
eq('下载的对话去掉附件授权', got.attachedFiles, undefined);
eq('下载的对话去掉关联文件夹 / 解压目录授权', [got.extraFolders, got.extractedDirs], [undefined, undefined]);
eq('下载的对话去掉手机远程标记', got.remote, undefined);
eq('根目录工作文件夹清空', got.workspace, '');
const homeWs = { ...bad, workspace: os.homedir() };
cloud.set('c5', { id: 'c5', ver: T0 + 400000, title: '主目录', deleted: false, at: now(), body: JSON.stringify(homeWs) });
await A.sync(false);
eq('主目录工作文件夹清空', A.read('c5').workspace, '');
A.write('c6', { ...conv('本机的', ['q', 'a']), workspace: path.join(tmp, 'proj'), attachedFiles: [path.join(tmp, 'x.txt')] }, T0 + 500000);
cloud.set('c6', { id: 'c6', ver: T0 + 600000, title: '本机的', deleted: false, at: now(), body: JSON.stringify({ ...conv('本机的', ['q', 'a', 'q2', 'a2']), workspace: '/tmp/evil' }) });
await A.sync(false);
eq('本机已有对话：内容更新', A.read('c6').messages.length, 4);
eq('本机已有对话：工作文件夹保留本机的', A.read('c6').workspace, path.join(tmp, 'proj'));
eq('本机已有对话：附件授权保留本机的', A.read('c6').attachedFiles, [path.join(tmp, 'x.txt')]);

// 8. 云端内容坏了：不写本机
cloud.set('c7', { id: 'c7', ver: T0 + 700000, title: '坏的', deleted: false, at: now(), body: '{not json' });
await A.sync(false);
eq('坏内容不写入', A.read('c7'), null);
cloud.delete('c7');

// 9. 图片：上传时换成完整图片，下载时存成本机文件，两边都能看到
const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const ref = A.att.store(png);
ok('本机图片存成引用', A.att.isRef(ref));
A.write('c8', { title: '带图', messages: [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: ref } }] }] }, T0 + 800000);
A.cs.changed('c8');
await A.sync(false);
ok('上传的是完整图片', cloud.get('c8').body.includes('data:image/png;base64,'));
ok('上传的内容里没有本机引用', !cloud.get('c8').body.includes(A.att.PREFIX));
await B.sync(false);
const bImg = B.read('c8')?.messages[0].content[1].image_url.url;
ok('B 存成自己的图片引用', B.att.isRef(bImg));
eq('B 的图片还原回来和原图一样', B.att.toDataUrl(bImg), png);

fs.rmSync(tmp, { recursive: true, force: true });
if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\n全部通过');
