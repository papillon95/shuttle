// 设置云端同步（src/settingsync.js）：读设置每次都是新副本；等服务器回复期间别处改的设置不能被盖掉；冲突时重试一次
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { create } = require('../src/settingsync.js');

let failed = 0;
const eq = (name, a, b) => (JSON.stringify(a) === JSON.stringify(b) ? console.log('ok -', name) : (failed++, console.log('FAIL -', name, JSON.stringify(a), '!==', JSON.stringify(b))));

let disk = { theme: 'dark', fontSize: 14, remoteTrusted: [], syncVersion: 3 };
const load = () => structuredClone(disk); // 和真实 loadSettings 一样
const save = (s) => (disk = structuredClone(s));
let server = { version: 3, settings: { theme: 'dark', fontSize: 14 } };
const calls = [];
let during = null; // 服务器处理请求期间要做的事（模拟别处同时改设置）
async function api(p, { method = 'GET', body } = {}) {
  calls.push({ method, body });
  await new Promise((r) => setTimeout(r, 20));
  during?.();
  if (method === 'GET') return { ok: true, data: server.settings ? { settings: server.settings, version: server.version } : {} };
  if (body.version !== server.version) return { ok: false, error: 'conflict', data: { version: server.version } };
  server = { version: server.version + 1, settings: body.settings };
  return { ok: true, data: { version: server.version } };
}
const applied = [];
const sync = create({ api, load, save, keys: ['theme', 'fontSize', 'language'], loggedIn: () => true, token: () => 't', onApplied: (s) => applied.push(s.theme) });

// 1. 推送：只推同步的字段，成功后记下新版本号
disk.fontSize = 16;
await sync.push();
eq('推上去的是要同步的字段', Object.keys(calls.at(-1).body.settings).sort(), ['fontSize', 'language', 'theme']);
eq('服务器拿到新字号', server.settings.fontSize, 16);
eq('本机记下新版本号', disk.syncVersion, 4);

// 2. 等服务器回复期间，手机授权记录被改了：不能被推送前读出的旧副本盖掉
during = () => (disk.remoteTrusted = [{ wid: 'phone1' }]);
disk.theme = 'light';
await sync.push();
during = null;
eq('期间新加的手机授权还在', disk.remoteTrusted, [{ wid: 'phone1' }]);
eq('版本号也更新了', disk.syncVersion, 5);

// 3. 别的电脑改过（版本冲突）：拿最新版本号再提交一次，以本机为准
server.version = 9;
server.settings = { theme: 'dark', fontSize: 20 };
disk.fontSize = 18;
await sync.push();
eq('冲突后以本机为准', server.settings.fontSize, 18);
eq('冲突后版本号对上', disk.syncVersion, server.version);
// 一直冲突时只重试一次，不会死循环
const n = calls.length;
const realApi = api;
let puts = 0;
const sync2 = create({ api: async (p, o) => (o?.method === 'PUT' ? (puts++, { ok: false, error: 'conflict', data: { version: 99 } }) : realApi(p, o)), load, save, keys: ['theme'], loggedIn: () => true, token: () => 't' });
await sync2.push();
eq('一直冲突只重试一次', puts, 2);
void n;

// 4. 拉取：用服务器上的值覆盖同步字段，本机其他设置不动，并应用主题
server = { version: 20, settings: { theme: 'light', fontSize: 12 } };
disk.remoteTrusted = [{ wid: 'phone1' }];
await sync.pull();
eq('拉到服务器的主题', disk.theme, 'light');
eq('拉到服务器的字号', disk.fontSize, 12);
eq('本机的手机授权不受影响', disk.remoteTrusted, [{ wid: 'phone1' }]);
eq('版本号对上', disk.syncVersion, 20);
eq('应用了新主题', applied.at(-1), 'light');

// 5. 服务器上还没有设置：把本机的推上去
server = { version: 0, settings: null };
disk.theme = 'dark';
await sync.pull();
eq('服务器为空时推本机设置', server.settings?.theme, 'dark');

// 6. 没登录不推
const sync3 = create({ api: async () => (failed++, console.log('FAIL - 没登录也发了请求'), { ok: true, data: {} }), load, save, keys: ['theme'], loggedIn: () => false, token: () => '' });
await sync3.push();
console.log('ok - 没登录不推');

if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\n全部通过');
