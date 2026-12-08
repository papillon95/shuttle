// 背景音乐曲库：曲目清单和 mp3 放在 COS 的 shuttle/bgm/ 下（incompetech，CC BY 4.0，发视频要署名）。
// 清单一天刷新一次；曲子用到哪首才下哪首，下过的存在本机，之后不再下载。
const fs = require('fs');
const path = require('path');

const BASE = 'https://mamahug-1256157831.cos.ap-guangzhou.myqcloud.com/shuttle/bgm/';
const DAY = 24 * 3600 * 1000;
let deps = { dir: () => '', fetch: (...a) => fetch(...a) };
let mem = null; // { at, data }

function init(d) {
  deps = { ...deps, ...d };
  mem = null;
}
const dir = () => {
  const d = deps.dir();
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const listFile = () => path.join(dir(), 'bgm.json');

function valid(d) {
  return d && Array.isArray(d.tracks) && Array.isArray(d.moods) && d.tracks.every((t) => t && /^[a-z0-9-]+$/.test(t.id) && /^[a-z0-9-]+\.mp3$/.test(t.file));
}

/** 曲目清单：本机缓存不到一天就直接用；过期了从 COS 取，取不到继续用旧的 */
async function catalog() {
  if (mem && Date.now() - mem.at < DAY) return mem.data;
  let cached = null;
  try {
    const st = fs.statSync(listFile());
    cached = { at: st.mtimeMs, data: JSON.parse(fs.readFileSync(listFile(), 'utf8')) };
    if (!valid(cached.data)) cached = null;
  } catch {}
  if (cached && Date.now() - cached.at < DAY) return (mem = cached).data;
  try {
    const r = await deps.fetch(BASE + 'bgm.json', { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const data = await r.json();
    if (!valid(data)) throw new Error('bad catalog');
    fs.writeFileSync(listFile(), JSON.stringify(data));
    return (mem = { at: Date.now(), data }).data;
  } catch (e) {
    if (cached) return (mem = { at: Date.now(), data: cached.data }).data;
    throw e;
  }
}

async function track(id) {
  const c = await catalog();
  return c.tracks.find((t) => t.id === id) || null;
}

/** 曲子的本机路径：没下过就从 COS 下（先写临时文件，下完整了再改名，断网不会留下半截文件） */
async function ensure(id) {
  const t = await track(id);
  if (!t) throw new Error('unknown track: ' + id);
  const f = path.join(dir(), t.file);
  try {
    if (fs.statSync(f).size === t.bytes || !t.bytes) return f;
  } catch {}
  const r = await deps.fetch(BASE + encodeURIComponent(t.file));
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  if (t.bytes && buf.length !== t.bytes) throw new Error('incomplete download');
  const tmp = f + '.part';
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, f);
  return f;
}

/**
 * 把「曲子编号」或「情绪」换成一首曲子。
 * 情绪：挑这一类里时长够长的（不够长会循环，听得出来），有几首就随机一首，免得每部片子都一样。
 */
async function pick(x, seconds = 0) {
  const c = await catalog();
  const key = String(x || '').trim().toLowerCase();
  const byId = c.tracks.find((t) => t.id === key);
  if (byId) return byId;
  const mood = c.moods.find((m) => m.id === key || m.zh === String(x).trim() || m.en?.toLowerCase() === key);
  if (!mood) return null;
  const all = c.tracks.filter((t) => t.mood === mood.id);
  const long = all.filter((t) => !seconds || t.seconds >= seconds);
  const pool = long.length ? long : all;
  return pool[Math.floor(Math.random() * pool.length)] || null;
}

module.exports = { init, catalog, track, ensure, pick, BASE };
