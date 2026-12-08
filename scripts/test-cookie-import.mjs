// 从本机浏览器导入登录状态：用假的 Chrome / Firefox 数据目录测试（不碰真实浏览器、不读真实钥匙串）
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { createImporter, siteOf, toElectronCookie } = require('../src/cookie-import.js');

let fail = 0;
const ok = (c, msg) => {
  console.log((c ? '✓ ' : '✗ ') + msg);
  if (!c) fail++;
};
if (process.platform !== 'darwin' || !fs.existsSync('/usr/bin/sqlite3')) {
  console.log('（不是 macOS 或没有 sqlite3，跳过）\n全部通过');
  process.exit(0);
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-ck-test-'));
const AS = path.join(home, 'Library', 'Application Support');
const PASS = 'test-keychain-pass';
const key = crypto.pbkdf2Sync(PASS, 'saltysalt', 1003, 16, 'sha1');
const enc = (host, value) => {
  const c = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '));
  const plain = Buffer.concat([crypto.createHash('sha256').update(host).digest(), Buffer.from(value)]); // 版本 24：前面 32 字节域名哈希
  return Buffer.concat([Buffer.from('v10'), c.update(plain), c.final()]).toString('hex');
};
const sql = (file, s) => execFileSync('/usr/bin/sqlite3', [file, s]);
const future = (Date.now() / 1000 + 86400 * 30 + 11644473600) * 1e6;
const past = (Date.now() / 1000 - 86400 + 11644473600) * 1e6;

// 假 Chrome：Default 和 Profile 1
const chrome = path.join(AS, 'Google', 'Chrome');
fs.mkdirSync(path.join(chrome, 'Default', 'Network'), { recursive: true });
fs.mkdirSync(path.join(chrome, 'Profile 1'), { recursive: true });
fs.writeFileSync(path.join(chrome, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: '工作' }, 'Profile 1': { name: '个人' } } } }));
const db = path.join(chrome, 'Default', 'Network', 'Cookies');
sql(db, "CREATE TABLE meta(key TEXT, value TEXT); INSERT INTO meta VALUES('version','24'); CREATE TABLE cookies(host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, has_expires INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER);");
const rows = [
  ['.zhihu.com', 'z_c0', 'zhihu-session-token', '/', future, 1, 1, 1, 1],
  ['www.zhihu.com', 'host_only', 'abc', '/', future, 1, 1, 0, -1],
  ['.zhihu.com', 'old', 'expired', '/', past, 1, 1, 0, 0],
  ['.zhihu.com', 'sess', 'session-only', '/', 0, 0, 1, 0, 0],
  ['www.xiaohongshu.com', '__Host-id', 'xhs', '/', future, 1, 1, 1, 2],
  ['.bank.example.com.cn', 'secret', 'do-not-touch', '/', future, 1, 1, 1, 0],
  ['.evilzhihu.com', 'x', 'nope', '/', future, 1, 1, 0, 0],
];
for (const [h, n, v, p, e, he, s, ho, ss] of rows) sql(db, `INSERT INTO cookies VALUES('${h}','${n}','',X'${enc(h, v)}','${p}',${Math.round(e)},${he},${s},${ho},${ss});`);
fs.writeFileSync(path.join(chrome, 'Profile 1', 'Cookies'), '');
sql(path.join(chrome, 'Profile 1', 'Cookies'), 'CREATE TABLE meta(key TEXT, value TEXT); CREATE TABLE cookies(host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, has_expires INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER);');

// 假 Firefox（不加密）
const ffp = path.join(AS, 'Firefox', 'Profiles', 'abcd1234.default-release');
fs.mkdirSync(ffp, { recursive: true });
sql(path.join(ffp, 'cookies.sqlite'), `CREATE TABLE moz_cookies(host TEXT, name TEXT, value TEXT, path TEXT, expiry INTEGER, isSecure INTEGER, isHttpOnly INTEGER, sameSite INTEGER);
  INSERT INTO moz_cookies VALUES('.weibo.com','SUB','weibo-sub','/',${Math.round(Date.now() / 1000 + 86400)},1,1,0);
  INSERT INTO moz_cookies VALUES('.weibo.com','MS','ms','/',${Date.now() + 86400000},1,0,1);`);

let keychainCalls = 0;
const realExec = (file, args) => {
  if (file === '/usr/bin/security') {
    keychainCalls++;
    return Promise.resolve(PASS + '\n');
  }
  return Promise.resolve(execFileSync(file, args, { maxBuffer: 1 << 26 }).toString());
};
const imp = createImporter({ platform: 'darwin', home, exec: realExec });
const fakeSession = () => {
  const set = [];
  return { set, cookies: { set: async (c) => (c.name === 'boom' ? Promise.reject(new Error('x')) : set.push(c)) } };
};

try {
  const list = imp.detect();
  ok(list.map((b) => b.id).join(',') === 'chrome,firefox', '找到 Chrome 和 Firefox：' + list.map((b) => b.name).join('、'));
  ok(list[0].profiles[0].id === 'Default' && list[0].profiles[0].name === '工作' && list[0].profiles.length === 2, 'Chrome 的用户名用浏览器里起的名字，Default 排第一');

  const ds = await imp.domains('chrome', 'Default');
  ok(ds[0].domain === 'zhihu.com' && ds[0].count === 4, '按主域名汇总（www.zhihu.com 归到 zhihu.com）');
  ok(ds.some((d) => d.domain === 'example.com.cn') && ds.some((d) => d.domain === 'evilzhihu.com'), '两段后缀的域名、长得像的域名分开算');
  ok(keychainCalls === 0, '只列网站不读钥匙串（不弹授权框）');

  let s = fakeSession();
  const r = await imp.importCookies({ browserId: 'chrome', profileId: 'Default', domains: ['zhihu.com'], session: s });
  ok(r.imported === 3 && r.skipped === 1 && r.failed === 0, `只导入勾选的网站：导入 ${r.imported}、过期跳过 ${r.skipped}`);
  ok(keychainCalls === 1, '导入时才读一次钥匙串');
  const z = s.set.find((c) => c.name === 'z_c0');
  ok(z && z.value === 'zhihu-session-token' && z.domain === '.zhihu.com' && z.secure && z.httpOnly && z.sameSite === 'lax', '解密正确（新版 Chrome 去掉前面 32 字节），属性保留');
  ok(Math.abs(z.expirationDate - (Date.now() / 1000 + 86400 * 30)) < 120, '过期时间换算正确（Chrome 从 1601 年起算）');
  const ho = s.set.find((c) => c.name === 'host_only');
  ok(ho && !ho.domain && ho.url === 'https://www.zhihu.com/', '只给某个主机的 cookie 不写 domain');
  ok(!s.set.find((c) => c.name === 'sess').expirationDate, '会话 cookie 不加过期时间');
  ok(!s.set.some((c) => /bank|evil/.test(c.url)), '没勾的网站、长得像的网站一个都不碰');

  s = fakeSession();
  await imp.importCookies({ browserId: 'chrome', profileId: 'Default', domains: ['xiaohongshu.com'], session: s });
  ok(s.set.length === 1 && !s.set[0].domain && s.set[0].secure, '__Host- 开头的不带 domain');
  ok(keychainCalls === 1, '同一个浏览器第二次导入不再弹授权框');

  s = fakeSession();
  const rf = await imp.importCookies({ browserId: 'firefox', profileId: 'abcd1234.default-release', domains: ['weibo.com'], session: s });
  ok(rf.imported === 2 && s.set.find((c) => c.name === 'SUB').value === 'weibo-sub', 'Firefox 导入');
  ok(s.set.every((c) => Math.abs(c.expirationDate - (Date.now() / 1000 + 86400)) < 120), 'Firefox 毫秒 / 秒两种过期时间都对');

  const who = await imp.whoHas('www.zhihu.com');
  ok(who.length === 1 && who[0].browserId === 'chrome' && who[0].profileId === 'Default', '找出哪个浏览器里有这个网站的登录');

  const denied = createImporter({ platform: 'darwin', home, exec: (f, a) => (f === '/usr/bin/security' ? Promise.reject(new Error('51')) : realExec(f, a)) });
  let err = '';
  try {
    await denied.importCookies({ browserId: 'chrome', profileId: 'Default', domains: ['zhihu.com'], session: fakeSession() });
  } catch (e) {
    err = e.message;
  }
  ok(err === 'keychain_denied', '用户在授权框点了拒绝：给出明确原因');

  const win = createImporter({ platform: 'win32', home });
  ok(!win.supported() && win.detect().length === 0, 'Windows 暂不支持，不去读');
  ok(siteOf('.a.b.zhihu.com') === 'zhihu.com' && siteOf('x.sina.com.cn') === 'sina.com.cn' && siteOf('localhost') === 'localhost', '主域名计算');
  ok(toElectronCookie({ host: '.a.com', name: '__Host-x', value: '1', path: '/', secure: true }).domain === undefined, '__Host- 规则');
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
console.log(fail ? `\n${fail} 项不通过` : '\n全部通过');
process.exit(fail ? 1 : 0);
