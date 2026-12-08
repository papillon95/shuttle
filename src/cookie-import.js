// 从用户自己的浏览器导入某几个网站的登录状态（cookie）到内置浏览器，省得在内置浏览器里再登录一遍。
//
// 规矩：
// - 只有用户自己点「导入」（或在 AI 的确认框里点同意）才会读，而且只导入用户勾选的网站，不整个搬。
// - 读到的 cookie 只写进内置浏览器的登录分区（persist:shuttle-browser），不上传、不写日志、不给 AI 看。
// - 目前只支持 macOS：Chrome 系（Chrome、Edge、Brave、Arc、Chromium）的 cookie 用钥匙串里的密钥加密，
//   读密钥时 macOS 会弹窗问用户要不要允许；Firefox 的 cookie 本来就没加密。
//   Windows 上新版 Chrome 用了「应用绑定加密」，就是专门不让别的程序读的，我们不去绕（和盗号木马一个做法，也会被杀毒软件拦）。
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const MAC_CHROMIUM = [
  { id: 'chrome', name: 'Chrome', dir: 'Google/Chrome', service: 'Chrome Safe Storage' },
  { id: 'edge', name: 'Edge', dir: 'Microsoft Edge', service: 'Microsoft Edge Safe Storage' },
  { id: 'brave', name: 'Brave', dir: 'BraveSoftware/Brave-Browser', service: 'Brave Safe Storage' },
  { id: 'arc', name: 'Arc', dir: 'Arc/User Data', service: 'Arc Safe Storage' },
  { id: 'chromium', name: 'Chromium', dir: 'Chromium', service: 'Chromium Safe Storage' },
];

function createImporter(opts = {}) {
  const platform = opts.platform || process.platform;
  const home = opts.home || os.homedir();
  const appSupport = path.join(home, 'Library', 'Application Support');
  const sqlitePath = opts.sqlite || '/usr/bin/sqlite3';
  const run = opts.exec || ((file, args) => new Promise((resolve, reject) => {
    execFile(file, args, { maxBuffer: 64 * 1024 * 1024, timeout: 60000 }, (err, stdout, stderr) => (err ? reject(Object.assign(err, { stderr })) : resolve(stdout)));
  }));
  const keyCache = new Map(); // 本次运行内记住钥匙串密钥，不落盘

  const supported = () => platform === 'darwin';

  // ---------- 找浏览器和用户 ----------
  function chromiumProfiles(b) {
    const root = path.join(appSupport, b.dir);
    if (!fs.existsSync(root)) return [];
    let names = {};
    try {
      names = JSON.parse(fs.readFileSync(path.join(root, 'Local State'), 'utf8'))?.profile?.info_cache || {};
    } catch {}
    const out = [];
    for (const d of fs.readdirSync(root)) {
      if (d !== 'Default' && !/^Profile \d+$/.test(d)) continue;
      const file = [path.join(root, d, 'Network', 'Cookies'), path.join(root, d, 'Cookies')].find((f) => fs.existsSync(f));
      if (file) out.push({ id: d, name: names[d]?.name || d, file, mtime: fs.statSync(file).mtimeMs });
    }
    return out.sort((a, b2) => (a.id === 'Default' ? -1 : b2.id === 'Default' ? 1 : b2.mtime - a.mtime));
  }
  function firefoxProfiles() {
    const root = path.join(appSupport, 'Firefox', 'Profiles');
    if (!fs.existsSync(root)) return [];
    return fs.readdirSync(root)
      .map((d) => ({ id: d, name: d.replace(/^[^.]+\./, ''), file: path.join(root, d, 'cookies.sqlite') }))
      .filter((p) => fs.existsSync(p.file))
      .map((p) => ({ ...p, mtime: fs.statSync(p.file).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
  }
  /** 这台电脑上能导入的浏览器：[{ id, name, profiles: [{ id, name }] }] */
  function detect() {
    if (!supported()) return [];
    const list = [];
    for (const b of MAC_CHROMIUM) {
      const profiles = chromiumProfiles(b);
      if (profiles.length) list.push({ id: b.id, name: b.name, profiles: profiles.map(({ id, name }) => ({ id, name })) });
    }
    const ff = firefoxProfiles();
    if (ff.length) list.push({ id: 'firefox', name: 'Firefox', profiles: ff.map(({ id, name }) => ({ id, name })) });
    return list;
  }
  function profileFile(browserId, profileId) {
    const profiles = browserId === 'firefox' ? firefoxProfiles() : chromiumProfiles(MAC_CHROMIUM.find((b) => b.id === browserId) || {});
    const p = profiles.find((x) => x.id === profileId) || profiles[0];
    if (!p) throw new Error('browser_not_found');
    return p.file;
  }

  // ---------- 读数据库（浏览器开着时文件被占用：复制一份到临时目录再读，连同 -wal 一起，最近的改动才不会丢） ----------
  async function query(dbFile, sql) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-ck-'));
    try {
      const copy = path.join(tmp, 'db.sqlite');
      fs.copyFileSync(dbFile, copy);
      for (const ext of ['-wal', '-journal']) if (fs.existsSync(dbFile + ext)) fs.copyFileSync(dbFile + ext, copy + ext);
      const out = await run(sqlitePath, ['-json', copy, sql]);
      return String(out || '').trim() ? JSON.parse(out) : [];
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  /** 按网站（主域名）汇总：[{ domain, count }]，cookie 多的排前面。只看域名，不解密、不读内容 */
  async function domains(browserId, profileId) {
    const file = profileFile(browserId, profileId);
    const col = browserId === 'firefox' ? 'host' : 'host_key';
    const table = browserId === 'firefox' ? 'moz_cookies' : 'cookies';
    const rows = await query(file, `SELECT ${col} AS h, COUNT(*) AS n FROM ${table} GROUP BY ${col}`);
    const m = new Map();
    for (const r of rows) {
      const d = siteOf(r.h);
      if (d) m.set(d, (m.get(d) || 0) + Number(r.n || 0));
    }
    return [...m].map(([domain, count]) => ({ domain, count })).sort((a, b) => b.count - a.count || a.domain.localeCompare(b.domain));
  }

  // ---------- Chrome 系解密 ----------
  async function chromiumKey(browserId) {
    if (keyCache.has(browserId)) return keyCache.get(browserId);
    const b = MAC_CHROMIUM.find((x) => x.id === browserId);
    let pass;
    try {
      // 这一步 macOS 会弹窗，问用户是否允许 Shuttle 读取「xxx Safe Storage」
      pass = String(await run('/usr/bin/security', ['find-generic-password', '-w', '-s', b.service])).trim();
    } catch {
      throw new Error('keychain_denied');
    }
    if (!pass) throw new Error('keychain_denied');
    const key = crypto.pbkdf2Sync(pass, 'saltysalt', 1003, 16, 'sha1');
    keyCache.set(browserId, key);
    return key;
  }

  /** 导入：domains 是用户勾选的主域名（含子域名）。返回 { imported, failed, skipped } */
  async function importCookies({ browserId, profileId, domains: want, session }) {
    if (!supported()) throw new Error('unsupported_platform');
    const sites = [...new Set((want || []).map((d) => String(d).toLowerCase().replace(/^\.+/, '')).filter(Boolean))];
    if (!sites.length) return { imported: 0, failed: 0, skipped: 0 };
    const file = profileFile(browserId, profileId);
    const match = (h) => {
      const host = String(h || '').toLowerCase().replace(/^\./, '');
      return sites.some((d) => host === d || host.endsWith('.' + d));
    };
    const cookies = [];
    if (browserId === 'firefox') {
      const rows = await query(file, 'SELECT host, name, value, path, expiry, isSecure AS secure, isHttpOnly AS httpOnly, sameSite FROM moz_cookies');
      for (const r of rows) {
        if (!match(r.host)) continue;
        // Firefox 的 expiry 有的版本是毫秒
        const exp = Number(r.expiry || 0);
        cookies.push({ host: r.host, name: r.name, value: r.value, path: r.path, secure: !!r.secure, httpOnly: !!r.httpOnly, expires: exp > 1e11 ? exp / 1000 : exp, sameSite: ['no_restriction', 'lax', 'strict'][r.sameSite] || 'unspecified' });
      }
    } else {
      const meta = await query(file, "SELECT value FROM meta WHERE key = 'version'").catch(() => []);
      const version = Number(meta[0]?.value || 0);
      const rows = await query(file, 'SELECT host_key, name, value, hex(encrypted_value) AS ev, path, expires_utc, has_expires, is_secure, is_httponly, samesite FROM cookies');
      const hits = rows.filter((r) => match(r.host_key));
      const key = hits.some((r) => r.ev) ? await chromiumKey(browserId) : null;
      for (const r of hits) {
        let value = r.value || '';
        if (r.ev) {
          try {
            value = decryptChromium(Buffer.from(r.ev, 'hex'), key, version);
          } catch {
            value = null;
          }
        }
        if (value == null) {
          cookies.push({ bad: true });
          continue;
        }
        // Chrome 的时间从 1601 年起算、单位微秒
        const exp = r.has_expires && Number(r.expires_utc) ? Number(r.expires_utc) / 1e6 - 11644473600 : 0;
        cookies.push({ host: r.host_key, name: r.name, value, path: r.path, secure: !!r.is_secure, httpOnly: !!r.is_httponly, expires: exp, sameSite: { '-1': 'unspecified', 0: 'no_restriction', 1: 'lax', 2: 'strict' }[r.samesite] || 'unspecified' });
      }
    }
    let imported = 0;
    let failed = 0;
    let skipped = 0;
    const now = Date.now() / 1000;
    for (const c of cookies) {
      if (c.bad) {
        failed++;
        continue;
      }
      if (c.expires && c.expires < now) {
        skipped++;
        continue;
      }
      try {
        await session.cookies.set(toElectronCookie(c));
        imported++;
      } catch {
        failed++;
      }
    }
    return { imported, failed, skipped };
  }

  /** 哪些浏览器里有这个网站的 cookie（AI 请用户导入时，帮用户挑好浏览器） */
  async function whoHas(domain) {
    const out = [];
    for (const b of detect()) {
      for (const p of b.profiles) {
        try {
          const list = await domains(b.id, p.id);
          const hit = list.find((x) => x.domain === siteOf(domain));
          if (hit) out.push({ browserId: b.id, browserName: b.name, profileId: p.id, profileName: p.name, count: hit.count });
        } catch {}
      }
    }
    return out.sort((a, b) => b.count - a.count);
  }

  return { supported, detect, domains, importCookies, whoHas };
}

function decryptChromium(buf, key, version) {
  const tag = buf.subarray(0, 3).toString('latin1');
  if (tag !== 'v10' && tag !== 'v11') throw new Error('unknown_cookie_format');
  const d = crypto.createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '));
  let out = Buffer.concat([d.update(buf.subarray(3)), d.final()]);
  // 新版 Chrome（数据库版本 24 起）在明文前面加了 32 字节的域名哈希
  if (version >= 24) out = out.subarray(32);
  return out.toString('utf8');
}

function toElectronCookie(c) {
  const host = String(c.host || '').replace(/^\./, '');
  const p = c.path || '/';
  const o = { url: `${c.secure ? 'https' : 'http'}://${host}${p.startsWith('/') ? p : '/' + p}`, name: c.name, value: c.value, path: p, secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite };
  // 以点开头的是整个域名都能用的 cookie；不带点的只给这个主机（不能写 domain）；__Host- 开头的规定不能带 domain
  if (String(c.host).startsWith('.') && !/^__Host-/.test(c.name)) o.domain = c.host;
  if (c.expires) o.expirationDate = c.expires;
  return o;
}

// 主域名：取最后两段，常见的两段后缀（com.cn、co.uk…）取三段
const TWO_PART = /\.(com|net|org|gov|edu|ac|co)\.(cn|hk|tw|uk|jp|au|kr|nz|sg)$/;
function siteOf(h) {
  const host = String(h || '').toLowerCase().replace(/^\.+/, '').replace(/:\d+$/, '');
  if (!host || /^[\d.]+$/.test(host) || host === 'localhost') return host;
  const parts = host.split('.');
  if (parts.length <= 2) return host;
  return parts.slice(TWO_PART.test(host) ? -3 : -2).join('.');
}

module.exports = { createImporter, decryptChromium, toElectronCookie, siteOf, MAC_CHROMIUM };
