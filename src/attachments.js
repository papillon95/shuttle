// 对话里的图片：存成单独的文件（用户数据目录/attachments/<哈希>.<扩展名>），消息里只记一个引用 shuttle-img:<文件名>。
// 以前图片以 base64 直接写在对话文件里：带几张截图的对话就有几 MB，每次保存、打开、搜索、同步都要整份读写。
//
// 引用在不同地方换成不同的样子：
//   发给模型   → data:image/...;base64,...（模型只认这个）
//   界面显示   → file:// 地址
//   云端同步   → 上传前换回 base64（云端格式不变，别的设备、老版本都能看）；下载后再拆出来存成文件
// 老对话里直接写着的 base64 图片照样能用，不强制迁移。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL, fileURLToPath } = require('url');

const PREFIX = 'shuttle-img:';
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
let dir = null; // init 时传进来（用户数据目录下的 attachments）

function init(d) {
  dir = d;
}
const isRef = (u) => typeof u === 'string' && u.startsWith(PREFIX);
const nameOf = (ref) => String(ref).slice(PREFIX.length).replace(/[^a-zA-Z0-9._-]/g, '');
const fileOfRef = (ref) => path.join(dir, nameOf(ref));

/** data URL → 存成文件，返回引用；不是图片的 data URL 原样返回 */
function store(dataUrl) {
  const m = /^data:(image\/[a-z+.-]+);base64,(.+)$/i.exec(String(dataUrl || ''));
  if (!m || !dir) return dataUrl;
  const ext = EXT[m[1].toLowerCase()] || 'png';
  const buf = Buffer.from(m[2], 'base64');
  const name = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24) + '.' + ext; // 同一张图只存一份
  const file = path.join(dir, name);
  try {
    if (!fs.existsSync(file)) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file + '.tmp', buf);
      fs.renameSync(file + '.tmp', file);
    }
  } catch {
    return dataUrl; // 写不了文件就还是内嵌，图片不能丢
  }
  return PREFIX + name;
}
/** 界面传来的图片（data URL、引用、或者 attachments 目录里的 file:// 地址）→ 存进消息的样子 */
function toStored(u) {
  if (isRef(u)) return u;
  if (/^file:/i.test(String(u || '')) && dir) {
    try {
      const p = fileURLToPath(u);
      if (path.dirname(p) === dir) return PREFIX + path.basename(p);
    } catch {}
    return null; // 附件目录以外的本地文件不能当图片发（模型也读不了 file:// 地址）
  }
  return store(u);
}
/** 引用 → data URL（发给模型、云同步用）。文件丢了返回 null */
const dataCache = new Map(); // 最近用过的几张：一次任务里会反复发同一张图
function toDataUrl(u) {
  if (!isRef(u)) return u;
  if (dataCache.has(u)) return dataCache.get(u);
  try {
    const file = fileOfRef(u);
    const ext = path.extname(file).slice(1).toLowerCase();
    const d = `data:${MIME[ext] || 'image/png'};base64,` + fs.readFileSync(file).toString('base64');
    dataCache.set(u, d);
    while (dataCache.size > 8) dataCache.delete(dataCache.keys().next().value);
    return d;
  } catch {
    return null;
  }
}
/** 引用 → file:// 地址（界面显示用） */
function toFileUrl(u) {
  if (!isRef(u)) return u;
  return pathToFileURL(fileOfRef(u)).href;
}

/** 把一条消息里的图片地址换一种样子；没有图片的消息原样返回（不复制） */
function mapMessage(m, fn) {
  if (!m || !Array.isArray(m.content) || !m.content.some((p) => p?.type === 'image_url')) return m;
  return {
    ...m,
    content: m.content.map((p) => {
      if (p?.type !== 'image_url' || !p.image_url?.url) return p;
      const u = fn(p.image_url.url);
      return u ? { ...p, image_url: { ...p.image_url, url: u } } : { type: 'text', text: '[image missing]' };
    }),
  };
}
const mapMessages = (list, fn) => (list || []).map((m) => mapMessage(m, fn));

/** 对话里引用到的图片文件名（清理没人用的图片时用） */
function refsIn(text) {
  const out = new Set();
  for (const m of String(text).matchAll(/shuttle-img:([a-zA-Z0-9._-]+)/g)) out.add(m[1]);
  return out;
}
/**
 * 清理没有任何对话再引用的图片：删对话时图片文件不会立刻删（分叉出去的对话可能还在用），
 * 启动一会儿后扫一遍所有对话，没人引用、而且放了超过一天的才删
 */
async function prune(convDirs) {
  if (!dir || !fs.existsSync(dir)) return 0;
  const used = new Set();
  for (const d of convDirs) {
    let names = [];
    try {
      names = await fs.promises.readdir(d);
    } catch {
      continue;
    }
    for (const n of names) {
      if (!n.endsWith('.json')) continue;
      try {
        const t = await fs.promises.readFile(path.join(d, n), 'utf8');
        if (t.includes(PREFIX)) for (const r of refsIn(t)) used.add(r);
      } catch {}
    }
  }
  let removed = 0;
  const dayAgo = Date.now() - 86400000;
  for (const n of await fs.promises.readdir(dir)) {
    if (used.has(n) || n.endsWith('.tmp')) continue;
    try {
      const st = await fs.promises.stat(path.join(dir, n));
      if (st.mtimeMs > dayAgo) continue;
      await fs.promises.rm(path.join(dir, n), { force: true });
      removed++;
    } catch {}
  }
  return removed;
}

module.exports = { PREFIX, init, isRef, store, toStored, toDataUrl, toFileUrl, mapMessage, mapMessages, refsIn, prune };
