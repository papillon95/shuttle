// 补丁更新全流程（src/updater.js + boot.js）：检查 → 下载 → 校验指纹和签名 → 下次启动加载补丁 → 坏补丁自动回退。
// 正式公钥不能换、也不用发布私钥：把 boot.js / updater.js 复制到临时目录，只在副本里换成测试密钥，
// main.js 换成一个打印「加载的是哪份代码」就退出的替身，再用 Electron 真实启动。
import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import asar from '@electron/asar';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const electron = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'electron.cmd' : 'electron');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-updater-'));
let failed = 0;
const eq = (name, a, b) => (JSON.stringify(a) === JSON.stringify(b) ? console.log('ok -', name) : (failed++, console.log('FAIL -', name, JSON.stringify(a), '!==', JSON.stringify(b))));
const ok = (name, v) => eq(name, !!v, true);

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const other = crypto.generateKeyPairSync('ed25519').privateKey;
const PUB = publicKey.export({ type: 'spki', format: 'pem' }).trim();
const KEY_RE = /-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/;
const withTestKey = (src) => {
  if (!KEY_RE.test(src)) throw new Error('没找到公钥');
  return src.replace(KEY_RE, PUB);
};

// 替身 main.js：STUB=check 时调 updater.check()；STUB=ok 时调 markBootOk；打印加载的是哪份
const STUB = (which) => `const { app } = require('electron');
const up = require('./updater.js');
(async () => {
  const out = { which: ${JSON.stringify(which)}, version: up.currentVersion() };
  if (process.env.STUB === 'check') out.check = await up.check();
  if (process.env.STUB === 'ok' || process.env.STUB_OK === '1') up.markBootOk();
  ${which === 'bad-patch' ? "throw new Error('补丁代码有 bug');" : ''}
  console.log('RESULT ' + JSON.stringify(out));
  app.exit(0);
})().catch((e) => { console.log('RESULT ' + JSON.stringify({ which: ${JSON.stringify(which)}, error: e.message })); app.exit(0); });
`;
function makeApp(dir, version, which) {
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'shuttle', version, main: 'boot.js' }));
  fs.writeFileSync(path.join(dir, 'boot.js'), withTestKey(fs.readFileSync(path.join(root, 'boot.js'), 'utf8')));
  fs.writeFileSync(path.join(dir, 'src', 'updater.js'), withTestKey(fs.readFileSync(path.join(root, 'src', 'updater.js'), 'utf8')));
  fs.writeFileSync(path.join(dir, 'src', 'main.js'), STUB(which));
}
// 安装包自带的代码：0.5.19
const APP = path.join(tmp, 'app');
makeApp(APP, '0.5.19', 'bundled');
// 补丁的同步模块（boot.js 同步 require 补丁里的 main.js；这里的替身是异步的，抛错要同步抛才会被 boot 接住）
async function buildPatch(version, which) {
  const stage = path.join(tmp, 'stage-' + version + '-' + which);
  makeApp(stage, version, which);
  if (which === 'bad-patch') fs.writeFileSync(path.join(stage, 'src', 'main.js'), "throw new Error('补丁代码有 bug');\n");
  fs.rmSync(path.join(stage, 'boot.js'));
  const file = path.join(tmp, `p-${version}-${which}.asar`);
  await asar.createPackage(stage, file);
  return fs.readFileSync(file);
}
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const sign = (ver, hash, key = privateKey) => crypto.sign(null, Buffer.from(`${ver}\n${hash}`), key).toString('base64');

// 模拟 COS：清单 + 补丁文件
let manifest = null;
const files = new Map();
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/stable.json') {
    if (!manifest) return (res.writeHead(404), res.end());
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(manifest));
  }
  const f = files.get(u.pathname);
  if (!f) return (res.writeHead(404), res.end());
  res.writeHead(200);
  res.end(f);
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${srv.address().port}`;

const UD = path.join(tmp, 'userData');
const stateFile = path.join(UD, 'updates', 'current.json');
const readState = () => (fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : null);
function launch(env = {}) {
  return new Promise((resolve) => {
    // 用异步 spawn：模拟 COS 的 HTTP 服务也在这个进程里，同步等会把它卡住
    import('child_process').then(({ spawn }) => {
      const p = spawn(electron, [path.join(APP, 'boot.js')], { env: { ...process.env, AGENT_USER_DATA: UD, SHUTTLE_UPDATE_MANIFEST: base + '/stable.json', ELECTRON_ENABLE_LOGGING: '', ...env } });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', () => {});
      const t = setTimeout(() => p.kill(), 30000);
      p.on('exit', () => {
        clearTimeout(t);
        const line = out.split('\n').find((l) => l.startsWith('RESULT '));
        resolve(line ? JSON.parse(line.slice(7)) : { none: true });
      });
    });
  });
}
void spawnSync;

// 1. 清单打不开：报错，不影响使用
let r = await launch({ STUB: 'check' });
eq('没有更新时加载自带代码', r.which, 'bundled');
eq('清单打不开返回 error', r.check?.status, 'error');

// 2. 清单版本不比当前新：已是最新
manifest = { version: '0.5.19', notes: 'x' };
r = await launch({ STUB: 'check' });
eq('同版本是最新', r.check?.status, 'latest');

// 3. 补丁要求更新的安装包（Electron 升级）：提示下载完整安装包
manifest = { version: '0.6.0', notes: '大版本', full: { 'mac-arm64': 'A', 'mac-x64': 'B', 'win-x64': 'C', 'linux-x64': 'D' }, patch: { url: base + '/p.asar', minShell: '0.6.0', sha256: 'x', signature: 'x' } };
r = await launch({ STUB: 'check' });
eq('安装包太旧时要求下载完整安装包', r.check?.status, 'full');
ok('给出对应平台的下载地址', ['A', 'B', 'C', 'D'].includes(r.check?.url));
eq('没下载补丁', readState(), null);

// 4. 指纹不对：拒绝
const p20 = await buildPatch('0.5.20', 'patch');
files.set('/p20.asar', p20);
manifest = { version: '0.5.20', notes: '修复', patch: { url: base + '/p20.asar', size: p20.length, minShell: '0.5.0', sha256: 'deadbeef', signature: sign('0.5.20', 'deadbeef') } };
r = await launch({ STUB: 'check' });
eq('指纹不对时报错', r.check?.status, 'error');
ok('报错说明是校验失败', /sha256/.test(r.check?.error || ''));
eq('指纹不对时不落盘', readState(), null);

// 5. 签名不是我们的私钥：拒绝
manifest.patch.sha256 = sha(p20);
manifest.patch.signature = sign('0.5.20', sha(p20), other);
r = await launch({ STUB: 'check' });
eq('签名不对时报错', r.check?.status, 'error');
ok('报错说明是签名无效', /签名/.test(r.check?.error || ''));
eq('签名不对时不落盘', readState(), null);

// 6. 签名对、但签的是别的版本号（拿旧补丁冒充新版本）：拒绝
manifest.patch.signature = sign('0.5.99', sha(p20));
r = await launch({ STUB: 'check' });
eq('版本号对不上时拒绝', r.check?.status, 'error');

// 7. 正常补丁：下载好，下次启动加载补丁
manifest.patch.signature = sign('0.5.20', sha(p20));
r = await launch({ STUB: 'check' });
eq('正常补丁下载好', r.check?.status, 'ready');
eq('记下待生效的版本', readState()?.version, '0.5.20');
r = await launch({ STUB: 'check' });
eq('补丁已下载时不重复下载', r.check?.status, 'latest');
eq('重启后加载的是补丁', [r.which, r.version], ['patch', '0.5.20']);
eq('启动计数 +1（页面没打开前）', readState()?.pendingBoot, 1);
r = await launch({ STUB: 'ok' });
eq('页面正常打开后计数清零', readState()?.pendingBoot, 0);

// 8. 补丁能加载但窗口连续打不开：第 3 次启动时放弃补丁，用自带代码
r = await launch();
r = await launch();
eq('连续失败两次计数为 2', readState()?.pendingBoot, 2);
r = await launch();
eq('第三次启动回退到自带代码', r.which, 'bundled');
ok('补丁被标记为坏的', readState()?.bad);
r = await launch({ STUB: 'check' });
eq('坏补丁之后不再加载', r.which, 'bundled');
eq('同一个坏补丁不会重新下载', r.check?.status, 'latest');
ok('坏标记还在', readState()?.bad);

// 9. 下载后被别的程序篡改：启动时重新校验，拒绝加载
const p21 = await buildPatch('0.5.21', 'patch');
files.set('/p21.asar', p21);
manifest = { version: '0.5.21', notes: '再修', patch: { url: base + '/p21.asar', size: p21.length, minShell: '0.5.0', sha256: sha(p21), signature: sign('0.5.21', sha(p21)) } };
r = await launch({ STUB: 'check' });
eq('新补丁下载好', r.check?.status, 'ready');
ok('旧补丁文件清理掉', !fs.existsSync(path.join(UD, 'updates', 'shuttle-0.5.20.asar')));
const f21 = readState().file;
const bytes = fs.readFileSync(f21);
fs.writeFileSync(f21, Buffer.concat([bytes, Buffer.from('evil')]));
r = await launch();
eq('被篡改的补丁不加载', r.which, 'bundled');
eq('标记原因是签名校验失败', readState()?.badReason, 'signature check failed');

// 10. 补丁代码一加载就出错：标记为坏的并重启，重启后用自带代码
const p22 = await buildPatch('0.5.22', 'bad-patch');
files.set('/p22.asar', p22);
manifest = { version: '0.5.22', notes: '有 bug 的补丁', patch: { url: base + '/p22.asar', size: p22.length, minShell: '0.5.0', sha256: sha(p22), signature: sign('0.5.22', sha(p22)) } };
r = await launch({ STUB: 'check' });
eq('有 bug 的补丁也能下载（签名是对的）', r.check?.status, 'ready');
r = await launch();
ok('加载出错时标记为坏补丁', readState()?.bad && /bug/.test(readState()?.badReason || ''));
await new Promise((res) => setTimeout(res, 3000)); // 等它自己重启的那个进程退出
r = await launch({ STUB: 'check' });
eq('之后启动用自带代码', r.which, 'bundled');
eq('有 bug 的补丁不会被重新下载', r.check?.status, 'latest');
r = await launch();
eq('再启动还是自带代码', r.which, 'bundled');

srv.close();
fs.rmSync(tmp, { recursive: true, force: true });
if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\n全部通过');
