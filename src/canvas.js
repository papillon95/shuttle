// 无限画布（分镜板）：一个项目里排一串分镜卡，每张卡可以分别生成图片和视频，保留全部版本，
// 选一个「采用」的版本显示在卡片上；最后按顺序预览，或用本机 ffmpeg 合成一个 MP4。
//
// 所有东西都存在用户电脑上：文稿/Shuttle/画布/<项目名-编号>/
//   project.json        项目设置、分镜、版本记录、合成记录
//   assets/             素材库（用户导入的图片、视频）
//   shots/<分镜>/        每个分镜生成的图片和视频（每个版本一个文件）
//   exports/            合成的视频、导出的已采用作品
// 生成用的是平台的生图 / 视频接口（和对话里一样扣会员额度）；视频任务的编号记在版本里，关掉软件再打开会接着查进度、下载。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { runFfmpeg } = require('./ff');
const videoedit = require('./videoedit');
const tts = require('./tts');
const styles = require('./canvas-styles');

let deps = null; // main.js 传进来的：api、token、模型列表、尺寸换算、图片压缩、ffmpeg、通知……
const IMAGE_ASPECTS = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'];
const VIDEO_ASPECTS = ['16:9', '9:16', '1:1'];
const VIDEO_RES = ['480p', '720p', '1080p'];
const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp)$/i;
const VIDEO_EXT = /\.(mp4|mov|m4v|webm|mkv|avi)$/i;
const MAX_REFS_IMAGE = 4;
const MAX_REFS_VIDEO = 7;
const MAX_PARALLEL = 3;
const MOTIONS = ['auto', 'none', 'zoom_in', 'zoom_out', 'pan_left', 'pan_right', 'pan_up', 'pan_down'];
const VIDEO_PARALLEL = 2; // 和服务器的「每个账号同时最多 2 条视频」一致

function init(d) {
  deps = d;
}
const T = (k, p) => deps.T(k, p);
const newId = (p) => p + Date.now().toString(36) + crypto.randomBytes(2).toString('hex');
function root() {
  return path.join(deps.defaultWorkspace(), deps.lang() === 'en' ? 'Canvas' : '画布');
}
function stamp() {
  const d = new Date();
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
}
function safeName(s) {
  return String(s || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40) || 'project';
}

// ---------- 项目读写 ----------
const cache = new Map(); // id -> { dir, data }
const voicing = new Set(); // 正在配音的分镜
function writeJson(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}
function scan() {
  const r = root();
  let dirs = [];
  try {
    dirs = fs.readdirSync(r, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {}
  for (const d of dirs) {
    const dir = path.join(r, d.name);
    try {
      const data = JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8'));
      if (data?.id && !cache.has(data.id)) cache.set(data.id, { dir, data: normalize(data) });
      else if (data?.id) cache.get(data.id).dir = dir;
    } catch {}
  }
  // 文件夹被用户删掉了的：从缓存里去掉
  for (const [id, p] of cache) if (!fs.existsSync(path.join(p.dir, 'project.json'))) cache.delete(id);
}
function normalize(d) {
  d.assets ||= [];
  d.shots ||= [];
  d.composes ||= [];
  // 角色表：短剧里每个角色一个固定音色和一张定妆图（素材库里的图），台词写成「兔子：……」就用兔子的音色配
  d.cast = (Array.isArray(d.cast) ? d.cast : []).filter((c) => c && c.name);
  // 配音设置（整个项目一个音色，方言也在这里选；有角色表时它是旁白和没写说话人的台词用的音色）
  d.voiceCfg = { voice: 'Cherry', language: '', ...(d.voiceCfg || {}) };
  // 画风（用户在卡片里点选）：生图时自动接在提示词后面；空 = 不指定，全看提示词
  if (!styles.byId(d.style)) d.style = '';
  for (const s of d.shots) {
    if (typeof s.narration !== 'string') s.narration = '';
    if (s.voice && s.voice.status === 'running' && !voicing.has(s.id)) s.voice.status = 'failed'; // 上次没配完就关了软件
    s.mode ||= 'image';
    if (!MOTIONS.includes(s.motion)) s.motion = 'auto';
    s.hold = Math.max(0, Math.min(10, Number(s.hold) || 0));
    s.image = { prompt: '', aspect: '16:9', quality: 'standard', refs: [], ...(s.image || {}) };
    s.video = { prompt: '', aspect: '16:9', resolution: '720p', duration: 5, refs: [], ...(s.video || {}) };
    for (const k of ['image', 'video']) s[k].waitCast = cleanNames(s[k].waitCast);
    s.versions ||= [];
    s.adopted ||= {};
  }
  return d;
}
function get(id) {
  if (!cache.has(id)) scan();
  const p = cache.get(id);
  if (!p) throw new Error(T('canvasNoProject'));
  return p;
}
function save(p) {
  p.data.updatedAt = Date.now();
  writeJson(path.join(p.dir, 'project.json'), p.data);
  emit(p);
}
let emitTimers = new Map();
// 给界面的项目数据：文件都换成绝对路径（界面用 file:// 显示）
function view(p) {
  const abs = (f) => (f ? path.join(p.dir, f) : '');
  const d = p.data;
  // 排队的视频：第几位（服务器同时只做 2 条，其余排队，不算失败）
  const queued = d.shots.flatMap((s) => s.versions.filter((v) => v.kind === 'video' && v.status === 'running' && v.phase === 'queued')).sort((a, b) => a.createdAt - b.createdAt).map((v) => v.id);
  return {
    ...d,
    dir: p.dir,
    assets: d.assets.map((a) => ({ ...a, path: abs(a.file) })),
    cast: d.cast.map((c) => ({ ...c, path: abs(d.assets.find((a) => a.id === c.asset)?.file) })),
    shots: d.shots.map((s) => ({
      ...s,
      versions: s.versions.map((v) => ({ ...v, path: abs(v.file), ...(queued.includes(v.id) ? { queuePos: queued.indexOf(v.id) + 1 } : {}) })),
      videoStale: videoStale(s),
      ...(s.voice ? { voice: { ...s.voice, path: abs(s.voice.file), srtPath: abs(s.voice.srt), stale: !!s.voice.sig && s.voice.sig !== sigOf(p, s) } } : {}),
      ...(videoTalks(p, s) ? { nativeVoice: true } : {}),
    })),
    voices: Object.entries(tts.VOICES).map(([id, label]) => ({ id, label })),
    composes: d.composes.map((c) => ({ ...c, path: abs(c.file) })),
    // 价格：界面上实时显示「预计扣多少额度」
    prices: { image: Number(imageModel()?.credits || 0) || null, video: videoModel()?.credits || null, hdFactor: deps.hdFactor, tts: Number(deps.ttsModel?.()?.credits || 0) || null },
    billedTotal: d.shots.reduce((n, s) => n + s.versions.reduce((m, v) => m + (Number(v.billed) || 0), 0) + (Number(s.voice?.billed) || 0), 0),
  };
}
function emit(p) {
  // 生成中的进度会频繁变：合并成每 300ms 一次
  clearTimeout(emitTimers.get(p.data.id));
  emitTimers.set(
    p.data.id,
    setTimeout(() => deps.emit({ type: 'project', project: view(p) }), 120),
  );
}

function list() {
  scan();
  return [...cache.values()]
    .map((p) => ({ id: p.data.id, name: p.data.name, updatedAt: p.data.updatedAt, shots: p.data.shots.length, dir: p.dir, cover: coverOf(p) }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}
function coverOf(p) {
  for (const s of p.data.shots) {
    const v = s.versions.find((x) => x.id === s.adopted.image) || s.versions.find((x) => x.id === s.adopted.video && x.thumb);
    if (v) return path.join(p.dir, v.thumb || v.file);
  }
  return '';
}
function create(name) {
  const id = newId('p');
  const nm = safeName(name || T('canvasDefaultName', { n: list().length + 1 }));
  const dir = path.join(root(), `${nm}-${id.slice(-4)}`);
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  const data = normalize({ id, name: nm, createdAt: Date.now(), updatedAt: Date.now(), shots: [] });
  data.shots.push(newShot(data));
  const p = { dir, data };
  cache.set(id, p);
  writeJson(path.join(dir, 'project.json'), data);
  return view(p);
}
function open(id) {
  const p = get(id);
  fillThumbs(p);
  return view(p);
}
// 装 ffmpeg 之前生成的视频没有封面：打开项目时补上（后台慢慢做，做完刷新界面）
let filling = false;
async function fillThumbs(p) {
  if (filling || !deps.findFfmpeg()) return;
  const todo = [];
  for (const s of p.data.shots) for (const v of s.versions) if (v.kind === 'video' && v.status === 'done' && v.file && !v.thumb) todo.push(v);
  if (!todo.length) return;
  filling = true;
  try {
    for (const v of todo) await makeThumb(p, v);
    save(p);
  } finally {
    filling = false;
  }
}
function rename(id, name) {
  const p = get(id);
  p.data.name = safeName(name);
  // 文件夹名跟着改（方便用户在访达里找）；有任务在跑、在合成时先不动，免得写到旧路径
  const busy = p.data.shots.some((s) => s.versions.some((v) => v.status === 'running')) || p.data.composes.some((c) => c.status === 'running');
  const want = path.join(path.dirname(p.dir), `${p.data.name}-${p.data.id.slice(-4)}`);
  if (!busy && want !== p.dir && !fs.existsSync(want)) {
    try {
      fs.renameSync(p.dir, want);
      p.dir = want;
    } catch {}
  }
  save(p);
  return view(p);
}
async function remove(id) {
  const p = get(id);
  if (p.data.shots.some((s) => s.versions.some((v) => v.status === 'running'))) throw new Error(T('canvasBusyDelete'));
  // 放进废纸篓 / 回收站，误删还能找回来
  await deps.trash(p.dir);
  cache.delete(id);
  return true;
}

// ---------- 分镜 ----------
function newShot(d, fields = {}) {
  const n = d.shots.length + 1;
  return normalize({ shots: [{ id: newId('s'), title: fields.title || T('canvasShotName', { n: String(n).padStart(2, '0') }), mode: fields.mode, image: fields.image, video: fields.video, narration: typeof fields.narration === 'string' ? fields.narration.slice(0, 1000) : '', motion: fields.motion, hold: fields.hold, versions: [], adopted: {} }] }).shots[0];
}
function addShot(id, fields = {}, afterId) {
  const p = get(id);
  const s = newShot(p.data, fields);
  const i = afterId ? p.data.shots.findIndex((x) => x.id === afterId) : -1;
  if (i >= 0) p.data.shots.splice(i + 1, 0, s);
  else p.data.shots.push(s);
  resolveWaitCast(p);
  save(p);
  return s.id;
}
function shotOf(p, shotId) {
  const s = p.data.shots.find((x) => x.id === shotId);
  if (!s) throw new Error(T('canvasNoShot'));
  return s;
}
/** 界面改了分镜设置（标题、模式、描述、比例、参考素材…）：只接受认识的字段 */
function updateShot(id, shotId, patch = {}) {
  const p = get(id);
  const s = shotOf(p, shotId);
  if (typeof patch.title === 'string') s.title = patch.title.slice(0, 40);
  if (patch.mode === 'image' || patch.mode === 'video') s.mode = patch.mode;
  if (typeof patch.narration === 'string') s.narration = patch.narration.slice(0, 1000);
  if (MOTIONS.includes(patch.motion)) s.motion = patch.motion;
  if (patch.hold != null) s.hold = Math.max(0, Math.min(10, Number(patch.hold) || 0));
  if (patch.image) {
    const im = patch.image;
    if (typeof im.prompt === 'string') s.image.prompt = im.prompt.slice(0, 4000);
    if (IMAGE_ASPECTS.includes(im.aspect)) s.image.aspect = im.aspect;
    if (im.quality === 'standard' || im.quality === 'hd') s.image.quality = im.quality;
    if (Array.isArray(im.refs)) s.image.refs = cleanRefs(p, im.refs, MAX_REFS_IMAGE);
    if (Array.isArray(im.refs) || Array.isArray(im.waitCast)) s.image.waitCast = cleanNames(im.waitCast);
  }
  if (patch.video) {
    const vd = patch.video;
    if (typeof vd.prompt === 'string') s.video.prompt = vd.prompt.slice(0, 4000);
    if (VIDEO_ASPECTS.includes(vd.aspect)) s.video.aspect = vd.aspect;
    if (VIDEO_RES.includes(vd.resolution)) s.video.resolution = vd.resolution;
    if (vd.duration != null) s.video.duration = Math.max(1, Math.min(15, Math.round(Number(vd.duration) || 5)));
    if (Array.isArray(vd.refs)) s.video.refs = cleanRefs(p, vd.refs, MAX_REFS_VIDEO);
    if (Array.isArray(vd.refs) || Array.isArray(vd.waitCast)) s.video.waitCast = cleanNames(vd.waitCast);
  }
  resolveWaitCast(p);
  save(p);
  return true;
}
const cleanNames = (list) => [...new Set((Array.isArray(list) ? list : []).map((x) => String(x || '').trim().replace(/^@/, '').slice(0, 12)).filter(Boolean))].slice(0, 6);
/**
 * 参考图写的是角色名、但角色表里还没有这个角色（先写分镜、后设角色）：名字先记在 waitCast 里，
 * 角色设好、有了定妆图就自动换成定妆图参考，不用再一个个分镜补。
 */
function resolveWaitCast(p) {
  for (const s of p.data.shots) {
    for (const [k, max] of [['image', MAX_REFS_IMAGE], ['video', MAX_REFS_VIDEO]]) {
      const wait = s[k].waitCast;
      if (!wait?.length) continue;
      const left = [];
      for (const n of wait) {
        const c = castOf(p, n);
        if (c?.asset) s[k].refs = cleanRefs(p, [...s[k].refs, { type: 'asset', id: c.asset }], max);
        else left.push(n);
      }
      s[k].waitCast = left;
    }
  }
}
// 参考素材：素材库里的图片，或者别的分镜采用的图片
function cleanRefs(p, refs, max) {
  const out = [];
  for (const r of refs) {
    if (r?.type === 'asset' && p.data.assets.some((a) => a.id === r.id && a.kind === 'image')) out.push({ type: 'asset', id: r.id });
    else if (r?.type === 'shot' && p.data.shots.some((s) => s.id === r.id)) out.push({ type: 'shot', id: r.id });
    if (out.length >= max) break;
  }
  return out.filter((r, i) => out.findIndex((x) => x.type === r.type && x.id === r.id) === i);
}
function deleteShots(id, shotIds) {
  const p = get(id);
  const del = new Set(shotIds);
  if (p.data.shots.some((s) => del.has(s.id) && s.versions.some((v) => v.status === 'running'))) throw new Error(T('canvasBusyDeleteShot'));
  p.data.shots = p.data.shots.filter((s) => !del.has(s.id));
  for (const s of p.data.shots) for (const k of ['image', 'video']) s[k].refs = s[k].refs.filter((r) => !(r.type === 'shot' && del.has(r.id)));
  save(p);
  return true;
}
function reorder(id, shotIds) {
  const p = get(id);
  const map = new Map(p.data.shots.map((s) => [s.id, s]));
  const next = shotIds.map((x) => map.get(x)).filter(Boolean);
  for (const s of p.data.shots) if (!next.includes(s)) next.push(s);
  p.data.shots = next;
  save(p);
  return true;
}
function adopt(id, shotId, versionId) {
  const p = get(id);
  const s = shotOf(p, shotId);
  const v = s.versions.find((x) => x.id === versionId && x.status === 'done');
  if (!v) throw new Error(T('canvasNoVersion'));
  s.adopted[v.kind] = v.id;
  save(p);
  return true;
}
function deleteVersion(id, shotId, versionId) {
  const p = get(id);
  const s = shotOf(p, shotId);
  const v = s.versions.find((x) => x.id === versionId);
  if (!v || v.status === 'running') return false;
  s.versions = s.versions.filter((x) => x !== v);
  if (s.adopted[v.kind] === v.id) s.adopted[v.kind] = s.versions.find((x) => x.kind === v.kind && x.status === 'done')?.id;
  // 文件留着（费用已经花了）：放进废纸篓
  if (v.file) deps.trash(path.join(p.dir, v.file)).catch(() => {});
  save(p);
  return true;
}

// ---------- 素材库 ----------
function importAssets(id, files) {
  const p = get(id);
  const dir = path.join(p.dir, 'assets');
  fs.mkdirSync(dir, { recursive: true });
  const added = [];
  for (const f of files || []) {
    const kind = IMAGE_EXT.test(f) ? 'image' : VIDEO_EXT.test(f) ? 'video' : null;
    if (!kind || !fs.existsSync(f)) continue;
    const st = fs.statSync(f);
    if (!st.isFile() || st.size > (kind === 'image' ? 20 : 200) * 1024 * 1024) continue;
    const aid = newId('a');
    const name = path.basename(f);
    const file = path.join('assets', `${aid}${path.extname(f).toLowerCase()}`);
    fs.copyFileSync(f, path.join(p.dir, file));
    const a = { id: aid, kind, name, file, addedAt: Date.now() };
    p.data.assets.push(a);
    added.push(a.id);
  }
  if (added.length) save(p);
  return added;
}
function deleteAsset(id, assetId) {
  const p = get(id);
  const a = p.data.assets.find((x) => x.id === assetId);
  if (!a) return false;
  p.data.assets = p.data.assets.filter((x) => x !== a);
  for (const s of p.data.shots) for (const k of ['image', 'video']) s[k].refs = s[k].refs.filter((r) => !(r.type === 'asset' && r.id === assetId));
  for (const c of p.data.cast) if (c.asset === assetId) c.asset = '';
  // 已经「放进分镜」的素材是复制过去的，不受影响
  deps.trash(path.join(p.dir, a.file)).catch(() => {});
  save(p);
  return true;
}
/** 素材直接当这个分镜的作品（自己拍的视频、做好的图），合成视频时能用；不花额度 */
function assetAsVersion(id, shotId, assetId) {
  const p = get(id);
  const s = shotOf(p, shotId);
  const a = p.data.assets.find((x) => x.id === assetId);
  if (!a) throw new Error(T('canvasNoAsset'));
  const vid = newId('v');
  const file = path.join('shots', s.id, `${a.kind === 'image' ? 'img' : 'vid'}-${vid}${path.extname(a.file)}`);
  fs.mkdirSync(path.join(p.dir, 'shots', s.id), { recursive: true });
  fs.copyFileSync(path.join(p.dir, a.file), path.join(p.dir, file));
  const v = { id: vid, kind: a.kind, status: 'done', file, source: 'asset', prompt: a.name, createdAt: Date.now(), billed: 0 };
  s.versions.unshift(v);
  if (!s.adopted[a.kind]) s.adopted[a.kind] = vid;
  if (a.kind === 'video') makeThumb(p, v).then(() => save(p));
  save(p);
  return vid;
}

// ---------- 角色表 ----------
// 每个角色：name 名字、voice 音色、look 外形描述（写提示词时照抄，保证每张图一样）、asset 定妆图（素材库里的图）。
// 定妆图从分镜复制进素材库：分镜删了、换了版本，角色长相也不会跟着变；也方便下一集的项目直接拿过去用。
function castOf(p, name) {
  const n = String(name || '').trim();
  return n ? p.data.cast.find((c) => c.name === n) : null;
}
function copyToAssets(p, file, name) {
  const dir = path.join(p.dir, 'assets');
  fs.mkdirSync(dir, { recursive: true });
  const aid = newId('a');
  const rel = path.join('assets', `${aid}${path.extname(file).toLowerCase()}`);
  fs.copyFileSync(file, path.join(p.dir, rel));
  p.data.assets.push({ id: aid, kind: 'image', name, file: rel, addedAt: Date.now() });
  return aid;
}
/**
 * 设置角色（有同名的就改，没有就加）。list: [{ name, voice?, look?, shot? (用哪个分镜当前采用的图当定妆图), remove? }]
 * 返回 { cast, warnings }
 */
function setCast(id, list = []) {
  const p = get(id);
  const warnings = [];
  for (const x of list) {
    const name = String(x?.name || '').trim().slice(0, 12);
    if (!name) continue;
    if (x.remove) {
      p.data.cast = p.data.cast.filter((c) => c.name !== name);
      continue;
    }
    let c = castOf(p, name);
    if (!c) {
      c = { name, voice: '', look: '', asset: '' };
      p.data.cast.push(c);
    }
    if (x.voice) {
      if (tts.VOICES[x.voice]) c.voice = x.voice;
      else warnings.push(T('canvasCastBadVoice', { name, voice: x.voice }));
    }
    if (typeof x.look === 'string') c.look = x.look.slice(0, 600);
    if (x.shot) {
      const s = p.data.shots.find((y) => y.id === x.shot);
      const v = s && s.versions.find((y) => y.id === s.adopted.image && y.status === 'done');
      if (v && fs.existsSync(path.join(p.dir, v.file))) {
        c.asset = copyToAssets(p, path.join(p.dir, v.file), `${name}${path.extname(v.file)}`);
        c.shot = s.id; // 记下定妆图来自哪个分镜：合成成片时默认跳过它
      } else warnings.push(T('canvasCastNoImage', { name }));
    }
  }
  resolveWaitCast(p);
  save(p);
  return { cast: p.data.cast, warnings };
}
/** 从别的项目（比如上一集）把角色拿过来：音色、外形描述、定妆图都复制，不花钱 */
function importCast(id, fromId, names) {
  const p = get(id);
  const src = get(fromId);
  const want = names?.length ? new Set(names.map((n) => String(n).trim())) : null;
  const got = [];
  for (const c of src.data.cast) {
    if (want && !want.has(c.name)) continue;
    const a = c.asset && src.data.assets.find((x) => x.id === c.asset);
    const f = a && path.join(src.dir, a.file);
    const asset = f && fs.existsSync(f) ? copyToAssets(p, f, a.name) : '';
    p.data.cast = p.data.cast.filter((x) => x.name !== c.name);
    p.data.cast.push({ name: c.name, voice: c.voice, look: c.look, asset });
    got.push(c.name);
  }
  resolveWaitCast(p);
  save(p);
  return got;
}

// ---------- 报价和生成 ----------
function imageModel() {
  return deps.imageModels()[0] || null;
}
function videoModel() {
  return deps.videoModels()[0] || null;
}
function creditsOf(s, kind) {
  if (kind === 'image') {
    const m = imageModel();
    return m ? Math.ceil(Number(m.credits || 0) * (s.image.quality === 'hd' ? deps.hdFactor : 1)) : 0;
  }
  const m = videoModel();
  return m ? Number((m.credits || {})[s.video.resolution] || 0) * s.video.duration : 0;
}
/** 报价：每个分镜要扣多少额度 + 当前剩余额度；描述为空的分镜列出来、不生成 */
/** 这个分镜已经有采用的作品了（再生成就是重做、要再付一次钱） */
function hasDone(s, kind) {
  return s.versions.some((v) => v.id === s.adopted[kind] && v.status === 'done');
}
/**
 * 报价。opts.redo：已经有作品的分镜也算进来（重做，报价单上单独标出来）；
 * 不传时只报还没作品的分镜（批量「生成全部」不会把做好的再做一遍、再扣一次钱）
 */
async function quote(id, shotIds, kind, opts = {}) {
  const p = get(id);
  if (!deps.loggedIn()) return { error: T('imageNeedsPlatform') };
  if (kind === 'image' && !imageModel()) return { error: T('err_model_unavailable') };
  if (kind === 'video' && !videoModel()) return { error: T('canvasVideoNeedsPlan') };
  const items = [];
  const skipped = [];
  for (const sid of shotIds) {
    const s = p.data.shots.find((x) => x.id === sid);
    if (!s) continue;
    const st = s[kind];
    if (!st.prompt.trim()) {
      skipped.push({ id: s.id, title: s.title, reason: T('canvasNoPrompt') });
      continue;
    }
    if (s.versions.some((v) => v.kind === kind && v.status === 'running')) {
      skipped.push({ id: s.id, title: s.title, reason: T('canvasRunning') });
      continue;
    }
    const redo = hasDone(s, kind);
    if (redo && !opts.redo) {
      skipped.push({ id: s.id, title: s.title, reason: T('canvasAlreadyDone') });
      continue;
    }
    const detail = kind === 'image' ? `${st.aspect} · ${st.quality === 'hd' ? T('canvasHd') : T('canvasStd')}` : `${st.resolution} · ${st.duration}s · ${st.aspect}`;
    items.push({ id: s.id, title: s.title, detail, refs: refsOf(s, kind).length, credits: creditsOf(s, kind), ...(redo ? { redo: true } : {}) });
  }
  const total = items.reduce((n, x) => n + x.credits, 0);
  let remaining = null;
  const q = await deps.api('/aidesk/billing/quota', { token: deps.token() }).catch(() => null);
  if (q?.ok) remaining = Number(q.data.remaining);
  return { kind, items, skipped, total, remaining, redo: items.filter((x) => x.redo).length };
}
// 同时跑的生成任务不超过上限，其余排队。图片和视频分开排：
// 服务器每个账号同时最多生成 VIDEO_PARALLEL 条视频（多了直接拒），视频要一直占着名额到生成完
function makeQueue(max) {
  let running = 0;
  const queue = [];
  const pump = () => {
    while (running < max && queue.length) queue.shift()();
  };
  return (fn) =>
    new Promise((resolve) => {
      queue.push(async () => {
        running++;
        try {
          resolve(await fn());
        } catch (e) {
          resolve({ error: e.message });
        } finally {
          running--;
          pump();
        }
      });
      pump();
    });
}
const enqueue = makeQueue(MAX_PARALLEL);
const enqueueVideo = makeQueue(VIDEO_PARALLEL);
/** 开始生成：每个分镜先建一个「排队中」的版本，然后排队提交。返回建好的版本数 */
function generate(id, shotIds, kind) {
  const p = get(id);
  let n = 0;
  for (const sid of shotIds) {
    const s = p.data.shots.find((x) => x.id === sid);
    if (!s || !s[kind].prompt.trim() || s.versions.some((v) => v.kind === kind && v.status === 'running')) continue;
    const st = s[kind];
    const useRefs = refsOf(s, kind);
    // 视频记下用的是这个分镜哪一版图当首帧：以后换了图，这个视频就标「待复核」（不自动重做）
    const fromImage = kind === 'video' && useRefs.some((r) => r.type === 'shot' && r.id === s.id) ? s.adopted.image || s.versions.find((x) => x.kind === 'image' && x.status === 'running')?.id || '' : '';
    const v = { id: newId('v'), kind, status: 'running', phase: 'queued', progress: 0, prompt: st.prompt, params: kind === 'image' ? { aspect: st.aspect, quality: st.quality } : { aspect: st.aspect, resolution: st.resolution, duration: st.duration, ...(fromImage ? { fromImage } : {}) }, refs: useRefs.length, createdAt: Date.now(), billed: 0, estimate: creditsOf(s, kind), ...(p.data.style ? { style: p.data.style } : {}) };
    s.versions.unshift(v);
    n++;
    // 参考的是别的分镜的图、而那张图还在生成（比如一起生成全部分镜，后面的都参考第 1 张定角色）：
    // 等它出来再提交，不然参考图是空的，角色就对不上了。在排队之外等，免得占着并发名额
    const refShots = useRefs.filter((r) => r.type === 'shot').map((r) => r.id);
    const go = () => {
      const refs = refsFor(p, useRefs, kind === 'image' ? 2048 : 1536);
      if (kind === 'image') enqueue(() => runImage(p, s, v, refs));
      else enqueueVideo(() => runVideo(p, s, v, refs));
    };
    if (refShots.length) waitRefs(p, refShots).then(go);
    else go();
  }
  if (n) save(p);
  return n;
}
// 视频没单独设参考图时，用这个分镜自己的图当首帧：先出图再出视频是常规做法，
// 不传图的话视频只按文字生成，画风和角色跟图完全对不上
/** 采用的视频是用旧图做的（之后换了图）：要用户复核，可能要重做 */
function videoStale(s) {
  const v = s.versions.find((x) => x.id === s.adopted.video && x.status === 'done');
  return !!(v && v.params?.fromImage && s.adopted.image && v.params.fromImage !== s.adopted.image);
}
function refsOf(s, kind) {
  const st = s[kind];
  if (kind !== 'video' || st.refs.length) return st.refs;
  const hasImage = s.adopted.image || s.versions.some((v) => v.kind === 'image' && v.status === 'running');
  return hasImage ? [{ type: 'shot', id: s.id }] : [];
}
/** 等这些分镜的图片都生成完（最多 10 分钟） */
async function waitRefs(p, shotIds) {
  const t0 = Date.now();
  const busy = () => shotIds.some((id) => p.data.shots.find((x) => x.id === id)?.versions.some((v) => v.kind === 'image' && v.status === 'running'));
  while (busy() && Date.now() - t0 < 600000) await new Promise((r) => setTimeout(r, 1500));
}
function refFile(p, r) {
  if (r.type === 'asset') {
    const a = p.data.assets.find((x) => x.id === r.id);
    return a ? path.join(p.dir, a.file) : null;
  }
  const s = p.data.shots.find((x) => x.id === r.id);
  const v = s && s.versions.find((x) => x.id === s.adopted.image);
  return v ? path.join(p.dir, v.file) : null;
}
function refsFor(p, refs, maxSide) {
  const out = [];
  for (const r of refs) {
    const f = refFile(p, r);
    if (!f || !fs.existsSync(f)) continue;
    const ext = path.extname(f).toLowerCase();
    const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    out.push(deps.shrinkDataUrl(`data:${mime};base64,${fs.readFileSync(f).toString('base64')}`, maxSide));
  }
  return out;
}
function finish(p, s, v, fields) {
  Object.assign(v, fields);
  delete v.phase;
  // 新生成成功的版本自动采用（重新生成就是想用新的；不然合成时还在用旧版本，很容易没注意到）。想用旧版可以在版本里切回去
  if (v.status === 'done') s.adopted[v.kind] = v.id;
  save(p);
}
function errText(r) {
  if (r.error === 'unauthorized') deps.authExpired();
  const raw = String(r.data?.detail || '');
  if (/Sensitive|sensitive|审核|违规|risk/i.test(raw)) return T('canvasRejected');
  const key = 'err_' + r.error;
  const t = T(key, { limit: r.data?.limit ?? '', category: r.data?.category ?? '' });
  return (t !== key ? t : T('err_server_error')) + (raw ? `（${raw.slice(0, 160)}）` : '');
}
async function runImage(p, s, v, refs) {
  const m = imageModel();
  if (!m) return finish(p, s, v, { status: 'failed', error: T('err_model_unavailable') });
  v.phase = 'generating';
  save(p);
  const size = deps.imageSize({ aspect: v.params.aspect, size: v.params.quality === 'hd' ? '2K' : '1K' });
  const r = await deps.api('/aidesk/image/generations', {
    method: 'POST',
    token: deps.token(),
    timeout: 180000,
    body: { model: `${m.provider}:${m.id}`, prompt: styles.withStyle(v.prompt, v.style, deps.lang()), size, watermark: deps.watermark(), ...(refs.length ? { images: refs } : {}) },
  });
  if (!r.ok) return finish(p, s, v, { status: 'failed', error: errText(r) });
  const img = r.data.images[0];
  const file = path.join('shots', s.id, `img-${v.id}.${img.format === 'jpeg' ? 'jpg' : 'png'}`);
  fs.mkdirSync(path.join(p.dir, 'shots', s.id), { recursive: true });
  fs.writeFileSync(path.join(p.dir, file), Buffer.from(img.b64, 'base64'));
  deps.quota({ billed: r.data.billed, remaining: r.data.remaining });
  finish(p, s, v, { status: 'done', file, billed: Number(r.data.billed) || v.estimate, size: img.size || size, doneAt: Date.now() });
}
// 视频提示词里写了谁说什么（「@兔子 说：「……」」）：让视频模型自己配人声、口型对得上，合成时用视频原声，不再叠配音
const SPEAKS_RE = /(说|喊|问|叫|嚷|嘟囔|嘀咕|答|笑道|骂)[^：:\n「“"]{0,8}[：:]\s*[「“"『]|\b(says?|said|shouts?|asks?|whispers?|yells?)\b[^\n"“]{0,20}["“]/i;
const promptSpeaks = (prompt) => SPEAKS_RE.test(String(prompt || ''));
/** 这个分镜的台词由采用的视频自己说（视频提示词里写了台词）：不用另配音，合成用原声 */
function videoTalks(p, s) {
  if (!s?.narration?.trim()) return false;
  const vv = s.versions.find((x) => x.id === s.adopted.video && x.status === 'done' && x.kind === 'video');
  return !!(vv && promptSpeaks(vv.prompt));
}
/** 字幕用的台词：去掉「兔子：」说话人和括号里的动作提示 */
function lineText(p, s) {
  const ls = linesOf(p, s);
  const t = ls ? ls.map((l) => l.text).join(' ') : String(s.narration || '').replace(STAGE, '');
  return t.replace(/\s+/g, ' ').trim();
}
// 分镜有台词、视频提示词里没写谁说话（台词另外配音、按配音出字幕）：视频模型自己会编人声，说的话和时间都跟配音对不上。
// 提交时在提示词后面加一句不要开口说话（只发给模型，卡片上的提示词不变）
const NO_SPEECH_ZH = '（人物不开口说话、没有对白和口型，只保留环境声和动作声；台词会另外配音）';
const NO_SPEECH_EN = ' (No one speaks: no dialogue or lip movement, only ambient and action sounds; the lines are voiced separately.)';
function videoPromptFor(s, prompt) {
  if (!s.narration?.trim() || promptSpeaks(prompt) || /不开口|没有对白|no dialogue|no one speaks/i.test(prompt)) return prompt;
  return prompt + (/[\u4e00-\u9fff]/.test(prompt) ? NO_SPEECH_ZH : NO_SPEECH_EN);
}
async function runVideo(p, s, v, refs) {
  v.phase = 'submitting';
  save(p);
  const submit = () =>
    deps.api('/aidesk/video/generations', {
      method: 'POST',
      token: deps.token(),
      timeout: 120000,
      body: { prompt: refs.length ? videoPromptFor(s, v.prompt) : styles.withStyle(videoPromptFor(s, v.prompt), v.style, deps.lang()), duration: v.params.duration, resolution: v.params.resolution, aspect_ratio: v.params.aspect, ...(refs.length ? { images: refs } : {}) },
    });
  let r = await submit();
  // 别处（对话里、另一个画布）也在生成视频，占满了服务器给的名额；或者一分钟内提交太多次（服务器限每分钟 5 次）：
  // 排着等，最多等 30 分钟，不算失败。间隔带点随机，几个分镜一起等时别同时撞上去
  for (let i = 0; !r.ok && (r.error === 'video_pending' || r.error === 'too_many_requests') && i < 60; i++) {
    v.phase = 'queued';
    save(p);
    await new Promise((ok) => setTimeout(ok, 25000 + Math.random() * 10000));
    v.phase = 'submitting';
    r = await submit();
  }
  if (!r.ok) return finish(p, s, v, { status: 'failed', error: errText(r) });
  v.jobId = r.data.id;
  v.phase = 'generating';
  save(p);
  return pollVideo(p, s, v);
}
// 查视频进度直到完成（软件重启后也从这里接着查）
async function pollVideo(p, s, v) {
  const t0 = Date.now();
  for (let i = 0; i < 150; i++) {
    await new Promise((ok) => setTimeout(ok, 8000));
    const st = await deps.api(`/aidesk/video/generations/${v.jobId}`, { token: deps.token(), timeout: 40000 }).catch(() => null);
    if (!st?.ok) {
      if (st?.error === 'not_found') return finish(p, s, v, { status: 'failed', error: T('canvasJobGone') });
      continue;
    }
    if (st.data.status === 'failed') return finish(p, s, v, { status: 'failed', error: T('videoFailed', { reason: st.data.error || '' }) });
    if (st.data.status === 'completed') {
      v.phase = 'saving';
      save(p);
      const file = path.join('shots', s.id, `vid-${v.id}.mp4`);
      for (let k = 0; k < 4; k++) {
        try {
          const res = await fetch(`${deps.serverUrl()}/aidesk/video/generations/${v.jobId}/content`, { headers: { Authorization: `Bearer ${deps.token()}` }, signal: AbortSignal.timeout(300000) });
          if (res.ok) {
            fs.mkdirSync(path.join(p.dir, 'shots', s.id), { recursive: true });
            fs.writeFileSync(path.join(p.dir, file), Buffer.from(await res.arrayBuffer()));
            deps.quota({ billed: st.data.billed, remaining: st.data.remaining });
            const done = { status: 'done', file, billed: Number(st.data.billed) || v.estimate, doneAt: Date.now() };
            Object.assign(v, done);
            await makeThumb(p, v);
            return finish(p, s, v, done);
          }
        } catch {}
        await new Promise((ok) => setTimeout(ok, 5000));
      }
      // 视频已经生成好（也扣了额度），只是没下载下来：保留任务编号，界面上可以点「重试保存」
      return finish(p, s, v, { status: 'failed', error: T('canvasSaveFailed'), canRetrySave: true });
    }
    const prog = Number(st.data.progress || 0);
    if (prog !== v.progress) {
      v.progress = prog;
      v.elapsed = Math.round((Date.now() - t0) / 1000);
      save(p);
    }
  }
  return finish(p, s, v, { status: 'failed', error: T('videoTimeout'), canRetrySave: true });
}
/** 视频已经生成好了只是下载失败：重新下载（不会重新生成、不会再扣费） */
function retrySave(id, shotId, versionId) {
  const p = get(id);
  const s = shotOf(p, shotId);
  const v = s.versions.find((x) => x.id === versionId);
  if (!v || !v.jobId || v.status === 'running') return false;
  Object.assign(v, { status: 'running', phase: 'generating', error: '', canRetrySave: false });
  save(p);
  pollVideo(p, s, v).catch(() => {});
  return true;
}
/** 视频的第一帧做封面（有 ffmpeg 才做；没有的话界面直接用视频本身显示） */
async function makeThumb(p, v) {
  const ff = deps.findFfmpeg();
  if (!ff || !v.file) return;
  const thumb = v.file.replace(/\.[^.]+$/, '.jpg');
  const ok = await runFfmpeg(ff, ['-y', '-ss', '0.1', '-i', path.join(p.dir, v.file), '-frames:v', '1', '-vf', 'scale=640:-2', path.join(p.dir, thumb)]).then(
    () => true,
    () => false,
  );
  if (ok) v.thumb = thumb;
}
/** 启动时：接着查没跑完的视频任务；没跑完的图片（请求随软件关掉断了）标成中断 */
let resumed = false;
function resume() {
  if (resumed || !deps.loggedIn()) return;
  resumed = true;
  scan();
  for (const p of cache.values()) {
    let changed = false;
    for (const s of p.data.shots) {
      for (const v of s.versions) {
        if (v.status !== 'running') continue;
        if (v.kind === 'video' && v.jobId) pollVideo(p, s, v).catch(() => {});
        else {
          Object.assign(v, { status: 'failed', error: T('canvasInterrupted') });
          delete v.phase;
          changed = true;
        }
      }
    }
    if (changed) save(p);
    // 一键出片没跑完就关了软件：接着跑（已经生成的不会再生成，被打断的不自动重来）
    if (p.data.pipeline?.status === 'running') runPipeline(p).catch(() => {});
  }
}

// ---------- 台词配音：每个分镜一段台词配成语音（平台配音，按字数扣额度），同时生成按真实时长对齐的字幕 ----------
// 没有角色表：整段台词用项目音色配（旁白式）。
// 有角色表：台词按行写「兔子：……」「乌龟（OS）：……」「旁白：……」，每行用说话角色的音色配，再拼成一段；
// 括号里的动作、语气提示（「（伸懒腰）」）不念、也不进字幕；没写说话人、或说话人不在角色表里的行用项目音色。
const NARRATOR = /^(旁白|画外音|VO|Narrator|narrator)$/;
const STAGE = /[（(][^（）()]*[）)]/g;
function dialogueLines(cast, cfg, narration) {
  if (!cast?.length) return null;
  const out = [];
  for (const raw of String(narration || '').split(/\n+/)) {
    const m = /^\s*([^\s：:（()）]{1,12})\s*(?:[（(]\s*(OS|VO|内心|画外|心声)\s*[)）])?\s*[：:]\s*(.*)$/i.exec(raw);
    const c = m && cast.find((x) => x.name === m[1]);
    const who = c ? c.name : m && NARRATOR.test(m[1]) ? '' : null;
    const body = who === null ? raw : m[3];
    const text = body.replace(STAGE, '').replace(/\s+/g, ' ').trim();
    if (!text || !/[\p{L}\p{N}]/u.test(text)) continue;
    out.push({ who: who || '', kind: !who ? 'vo' : m[2] ? 'os' : 'say', voice: (c && c.voice) || cfg.voice, text });
  }
  return out;
}
const linesOf = (p, s) => dialogueLines(p.data.cast, p.data.voiceCfg, s.narration);
const voiceSig = (s, cfg, lines) =>
  crypto.createHash('sha1').update(lines ? `${lines.map((l) => `${l.voice}|${l.text}`).join('\n')}|${cfg.language || ''}` : `${String(s.narration || '').trim()}|${cfg.voice}|${cfg.language || ''}`).digest('hex').slice(0, 12);
const sigOf = (p, s) => voiceSig(s, p.data.voiceCfg, linesOf(p, s));
/** 这个分镜的配音能不能直接用（有台词、配好了、台词和音色都没改过） */
function voiceReady(p, s) {
  return !!(s.narration?.trim() && s.voice?.status === 'done' && s.voice.sig === sigOf(p, s) && s.voice.file && fs.existsSync(path.join(p.dir, s.voice.file)));
}
/** 选画风（'' = 不指定）。只影响之后生成的图和视频，已经生成的不动 */
function setStyle(id, styleId) {
  const p = get(id);
  p.data.style = styles.byId(styleId) ? styleId : '';
  save(p);
  return p.data.style;
}
function setVoiceCfg(id, cfg = {}) {
  const p = get(id);
  if (cfg.voice && tts.VOICES[cfg.voice]) p.data.voiceCfg.voice = cfg.voice;
  if (cfg.language !== undefined) p.data.voiceCfg.language = tts.LANGS[cfg.language] ? cfg.language : '';
  save(p);
  return view(p).voiceCfg;
}
/** 配音报价：这些分镜要配多少字、预计扣多少额度（已经配好且没改过的跳过）；有角色表时 text 里每行标出谁、用哪个音色 */
function voiceQuote(id, shotIds) {
  const p = get(id);
  const list = (shotIds?.length ? shotIds.map((x) => p.data.shots.find((s) => s.id === x)) : p.data.shots).filter((s) => s && s.narration?.trim() && !voiceReady(p, s) && !videoTalks(p, s));
  const said = (s) => {
    const ls = linesOf(p, s);
    return ls ? ls.map((l) => l.text).join('') : s.narration;
  };
  const chars = list.reduce((n, s) => n + tts.billedChars(said(s)), 0);
  const credits = Number(deps.ttsModel?.()?.credits || 0);
  const show = (s) => {
    const ls = linesOf(p, s);
    return ls ? ls.map((l) => `${l.who || T('canvasNarrator')}${l.kind === 'os' ? '(OS)' : ''}[${l.voice}]：${l.text}`).join(' / ') : s.narration;
  };
  const unknown = [...new Set(list.flatMap((s) => (linesOf(p, s) || []).filter((l) => l.who && !castOf(p, l.who)?.voice).map((l) => l.who)))];
  return { shots: list.map((s) => ({ id: s.id, title: s.title, text: show(s) })), chars, credits: credits ? Math.ceil((chars * credits) / 1000) : null, voice: p.data.voiceCfg.voice, noVoice: unknown };
}
/** 配一个分镜：返回 { abs, srtAbs, seconds, billed, remaining }；多角色时逐行配、拼起来 */
async function voiceShot(p, s, sig) {
  const cfg = p.data.voiceCfg;
  const rel = path.join('shots', s.id, `voice-${sig}.wav`);
  const fail = (r) => new Error(r.error || (r.failed ? r.failed.map((f) => f.error).join('；') : T('canvasVoiceFailed')));
  const lines = linesOf(p, s);
  if (!lines) {
    const r = await deps.tts({ text: s.narration, voice: cfg.voice, language: cfg.language || undefined, path: rel, subtitles: true }, p.dir);
    if (r.error || r.failed || r.rejected) throw fail(r);
    return r;
  }
  if (!lines.length) throw new Error(T('canvasVoiceNoText'));
  // 每行单独配（tts 自己按句缓存：只改了一行，其他行不重复扣额度），再拼成一个文件，行与行之间停 0.35 秒
  const bufs = [];
  const tmp = [];
  let billed = 0;
  let remaining = null;
  try {
    for (let i = 0; i < lines.length; i++) {
      const lrel = path.join('shots', s.id, `line-${sig}-${i}.wav`);
      tmp.push(path.join(p.dir, lrel));
      const r = await deps.tts({ text: lines[i].text, voice: lines[i].voice, language: cfg.language || undefined, path: lrel }, p.dir);
      if (r.error || r.failed || r.rejected) throw fail(r);
      bufs.push(fs.readFileSync(r.abs));
      billed += Number(r.billed) || 0;
      if (r.remaining != null) remaining = r.remaining;
    }
    const j = tts.joinWavs(bufs, 350);
    const abs = path.join(p.dir, rel);
    fs.writeFileSync(abs, j.wav);
    const srtAbs = abs.replace(/\.wav$/, '.srt');
    fs.writeFileSync(srtAbs, tts.buildSrt(lines.map((l) => l.text), j.durations, j.gapMs));
    return { abs, srtAbs, seconds: j.total / 1000, billed, remaining };
  } finally {
    for (const f of tmp) fs.rmSync(f, { force: true });
  }
}
/** 生成配音（后台一个个做，界面实时看到状态）；shotIds 为空 = 所有需要配的 */
function generateVoices(id, shotIds) {
  const p = get(id);
  if (!deps.tts) throw new Error(T('canvasVoiceUnavailable'));
  const q = voiceQuote(id, shotIds);
  const todo = q.shots.map((x) => p.data.shots.find((s) => s.id === x.id)).filter((s) => s && !voicing.has(s.id));
  for (const s of todo) {
    voicing.add(s.id);
    s.voice = { ...(s.voice || {}), status: 'running', error: '' };
  }
  if (todo.length) save(p);
  (async () => {
    for (const s of todo) {
      const cfg = p.data.voiceCfg;
      const sig = sigOf(p, s);
      try {
        const r = await voiceShot(p, s, sig);
        const rel = path.relative(p.dir, r.abs);
        // 旧的配音文件放进废纸篓（台词改过、换了音色）
        const old = s.voice?.file && s.voice.file !== rel ? [s.voice.file, s.voice.srt].filter(Boolean) : [];
        const lines = linesOf(p, s);
        s.voice = { status: 'done', sig, file: rel, srt: r.srtAbs ? path.relative(p.dir, r.srtAbs) : '', duration: +Number(r.seconds || 0).toFixed(2), voice: lines ? [...new Set(lines.map((l) => l.voice))].join('+') : cfg.voice, billed: (Number(s.voice?.billed) || 0) + (Number(r.billed) || 0), at: Date.now() };
        for (const f of old) if (fs.existsSync(path.join(p.dir, f))) deps.trash(path.join(p.dir, f)).catch(() => {});
        if (r.remaining != null) deps.quota?.({ billed: r.billed, remaining: r.remaining });
      } catch (e) {
        s.voice = { ...(s.voice || {}), status: 'failed', error: String(e.message || e).slice(0, 300) };
      } finally {
        voicing.delete(s.id);
        save(p);
      }
    }
  })();
  return { started: todo.length };
}

// ---------- 合成视频（本机 ffmpeg，不调模型、不扣费） ----------
const COMPOSE_SIZE = { '16:9': [1920, 1080], '9:16': [1080, 1920], '1:1': [1080, 1080] };

/** 合成前检查：每个分镜用哪个作品（优先采用的视频，没有就用采用的图片），没作品的跳过；有台词但配音还没好的列出来 */
// 定妆图分镜（setCast 时用过的分镜）：只是给角色定长相，不进成片
function sheetShotIds(p) {
  return new Set(p.data.cast.map((c) => c.shot).filter(Boolean));
}
/** shotIds 不填：全部分镜，但跳过定妆图分镜；填了就按填的来（用户自己挑的，定妆图也照样合） */
function composePlan(id, shotIds) {
  const p = get(id);
  const items = [];
  const skipped = [];
  const voiceMissing = [];
  const sheets = [];
  const sheetIds = shotIds?.length ? new Set() : sheetShotIds(p);
  for (const sid of shotIds?.length ? shotIds : p.data.shots.map((s) => s.id)) {
    const s = p.data.shots.find((x) => x.id === sid);
    if (!s) continue;
    if (sheetIds.has(s.id)) {
      sheets.push({ id: s.id, title: s.title });
      continue;
    }
    const vid = s.versions.find((x) => x.id === s.adopted.video && x.status === 'done');
    const img = s.versions.find((x) => x.id === s.adopted.image && x.status === 'done');
    const use = vid || img;
    if (!use || !fs.existsSync(path.join(p.dir, use.file))) {
      skipped.push({ id: s.id, title: s.title });
      continue;
    }
    const talks = use.kind === 'video' && videoTalks(p, s);
    const ready = !talks && voiceReady(p, s);
    if (s.narration?.trim() && !ready && !talks) voiceMissing.push({ id: s.id, title: s.title });
    items.push({
      id: s.id, title: s.title, kind: use.kind, path: path.join(p.dir, use.file), thumb: use.thumb ? path.join(p.dir, use.thumb) : '',
      duration: use.kind === 'video' ? Number(use.params?.duration) || null : null,
      narration: s.narration || '', voice: ready ? Number(s.voice.duration) || null : null,
      ...(talks ? { native: true } : {}),
    });
  }
  return { items, skipped, sheets, voiceMissing, ffmpeg: !!deps.findFfmpeg() };
}
const composing = new Map(); // composeId -> AbortController
/**
 * 合成成片（用 videoedit 剪辑引擎）：
 * - 每个分镜一段；有配音的按配音长短决定这段多长（视频比配音短就停在最后一帧），字幕跟着配音一句句出
 * - 图片慢慢推近 / 平移（motion）；画面比例和成片不一样时用同一画面的模糊版铺底（background=blur）
 * - 顶部系列名（title）、片尾字卡（endCard / endSub）、淡入淡出、背景音乐（有人声时自动压低）
 * subtitles：voice 台词字幕（默认）/ title 分镜名 / none
 */
async function compose(id, opts = {}) {
  const { shotIds, aspect = '16:9', imageSec = 3, transition = 'fade', subtitles = 'voice', music = '', musicVolume = 0.3, title = '', endCard = '', endSub = '', motion = true, background = 'blur' } = opts;
  const ff = deps.findFfmpeg();
  if (!ff) return { error: 'no_ffmpeg' };
  const p = get(id);
  const plan = composePlan(id, shotIds);
  if (plan.items.length < 1) return { error: T('canvasComposeEmpty') };
  const [W, H] = COMPOSE_SIZE[aspect] || COMPOSE_SIZE['16:9'];
  const portrait = H > W;
  const sec = Math.max(1, Math.min(60, Number(imageSec) || 3));
  const cid = newId('c');
  const file = path.join('exports', `${deps.lang() === 'en' ? 'video' : '合成'}-${stamp()}.mp4`);
  // 背景音乐：本机文件路径，或者曲库里的「bgm:曲子编号」/「bgm:情绪」（用到时才下载）
  let musicFile = '';
  let track = null;
  if (/^bgm:/.test(music || '')) {
    if (!deps.bgm) return { error: T('canvasBgmFail', { e: 'no library' }) };
    try {
      const est = plan.items.reduce((n, x) => n + (x.voice || x.duration || sec), 0);
      track = await deps.bgm.pick(music.slice(4), est);
      if (!track) return { error: T('canvasBgmUnknown', { x: music.slice(4) }) };
      musicFile = await deps.bgm.ensure(track.id);
    } catch (e) {
      return { error: T('canvasBgmFail', { e: e.message }) };
    }
  } else if (music && fs.existsSync(music)) musicFile = music;
  // 监控风格：日期、摄像头名、起始时间；分镜标题以时间开头（如「23:47 深夜开柜」）就把监控时间跳到那个时刻
  const cc = opts.cctv && typeof opts.cctv === 'object' ? opts.cctv : null;
  const cctv = cc ? { date: String(cc.date || '').trim().slice(0, 30), cam: String(cc.cam || '').trim().slice(0, 30) || 'CAM-01', time: /^\d{1,2}:\d{2}(:\d{2})?$/.test(String(cc.time || '').trim()) ? String(cc.time).trim() : '20:00:00', nosignal: !!cc.nosignal } : null;
  const timeOf = (t) => (/^\s*(\d{1,2}:\d{2}(?::\d{2})?)(?=\s|$)/.exec(String(t || '')) || [])[1];
  // 标题里用方括号写摄像头名（如「18:42:11 [餐桌 CAM-02] 拿小梨」）：这个镜头换成那个机位
  const camOf = (t) => ((/\[([^\]]{1,24})\]/.exec(String(t || '')) || [])[1] || '').trim();
  const rec = { id: cid, status: 'running', progress: 0, file, aspect, shots: plan.items.map((x) => x.id), createdAt: Date.now(), transition, subtitles, ...(cctv ? { style: 'cctv' } : {}), ...(track ? { music: track.title, musicId: track.id, credit: track.credit } : musicFile ? { music: path.basename(musicFile) } : {}) };
  p.data.composes.unshift(rec);
  save(p);
  const ac = new AbortController();
  composing.set(cid, ac);
  const imgAr = async (f) => {
    const i = await videoedit.probe(ff, f);
    return i.width && i.height ? i.width / i.height : null;
  };
  (async () => {
    try {
      const clips = [];
      for (const it of plan.items) {
        const s = p.data.shots.find((x) => x.id === it.id);
        // 视频自己说台词：用原声（不压低），不叠配音；字幕用台词文字
        const talks = !!it.native;
        const v = !talks && voiceReady(p, s) ? s.voice : null;
        // 图片和成片比例差不多：铺满（不留边）；差得多：完整显示 + 模糊背景
        const ar = it.kind === 'image' ? await imgAr(it.path) : null;
        const fill = ar && Math.abs(ar - W / H) / (W / H) < 0.12;
        clips.push({
          src: it.path,
          fit: fill || cctv ? 'cover' : 'contain',
          ...(cctv && timeOf(it.title) ? { cctv_time: timeOf(it.title) } : {}),
          ...(cctv && camOf(it.title) ? { cam: camOf(it.title) } : {}),
          ...(it.kind === 'image' && !v ? { duration: s.hold || sec } : {}),
          // 多停几秒（反应镜头、包袱后的留白）：配音说完后画面再停 hold 秒；视频不够长就停在最后一帧
          ...(s.hold && (v || it.kind === 'video') ? { duration: Math.max(it.kind === 'video' ? it.duration || 0 : 0, v ? Number(v.duration) + 0.5 : 0) + s.hold } : {}),
          // 分镜指定了运镜（慢推、慢拉、平移）就用它，没指定（auto）按顺序轮换
          ...(!cctv && s.motion !== 'auto' ? { motion: s.motion } : {}),
          // 有配音：视频原声压到 25%（留环境声），人声只听配音，不会两个声音叠在一起
          ...(v ? { voice: path.join(p.dir, v.file), volume: 0.25 } : {}),
          ...(v && subtitles === 'voice' && v.srt ? { srt: path.join(p.dir, v.srt) } : {}),
          ...(subtitles === 'title' ? { subtitle: cctv ? String(it.title).replace(/^\s*\d{1,2}:\d{2}(:\d{2})?\s*/, '').replace(/\[[^\]]*\]\s*/, '') : it.title } : {}),
          // 没配音（含视频自己说台词）时，按台词出字幕，去掉说话人和动作提示
          ...(subtitles === 'voice' && !v && s.narration?.trim() && lineText(p, s) ? { subtitle: lineText(p, s) } : {}),
        });
      }
      if (String(endCard || '').trim()) clips.push({ card: { text: String(endCard).trim().slice(0, 60), sub: String(endSub || '').trim().slice(0, 80) }, duration: 2.5, title: '' });
      const spec = {
        output: path.join(p.dir, file),
        size: `${W}x${H}`,
        background: background === 'black' ? 'black' : 'blur',
        // 监控画面是固定机位、硬切：不推拉、不淡入淡出
        motion: motion && !cctv ? 'auto' : 'none',
        transition: transition === 'fade' && !cctv ? 'fade' : 'none',
        ...(cctv ? { cctv } : {}),
        ...(String(title || '').trim() ? { title: { text: String(title).trim().slice(0, 30), y: Math.round(H * (portrait ? 0.065 : 0.05)), size: Math.round(Math.min(W, H) * (portrait ? 0.07 : 0.06)) } } : {}),
        subtitle_style: { style: 'outline', size: Math.round(Math.min(W, H) * (portrait ? 0.062 : 0.052)), y: Math.round(H * (portrait ? 0.86 : 0.92)) },
        ...(musicFile ? { music: { src: musicFile, volume: Math.max(0, Math.min(1, Number(musicVolume) || 0.3)) } } : {}),
        clips,
      };
      const r = await videoedit.render(spec, {
        ff,
        root: p.dir,
        signal: ac.signal,
        onProgress: (pct) => {
          rec.progress = Math.min(99, Math.round(pct));
          save(p);
        },
      });
      if (r.warnings?.length) rec.warning = r.warnings.join('；');
      const mb = (fs.statSync(path.join(p.dir, file)).size / 1048576).toFixed(1);
      Object.assign(rec, { status: 'done', progress: 100, mb, seconds: +Number(r.duration || 0).toFixed(1), doneAt: Date.now() });
      deps.notifyDone(T('canvasComposeDoneTitle'), T('canvasComposeDoneBody', { name: p.data.name, mb }), p.data.id);
    } catch (e) {
      Object.assign(rec, { status: rec.status === 'cancelled' || ac.signal.aborted ? 'cancelled' : 'failed', error: String(e.message || e).slice(0, 300) });
    } finally {
      composing.delete(cid);
      save(p);
    }
  })();
  return { id: cid };
}
function cancelCompose(id, cid) {
  const p = get(id);
  const rec = p.data.composes.find((x) => x.id === cid);
  if (rec && rec.status === 'running') {
    rec.status = 'cancelled';
    composing.get(cid)?.abort();
    save(p);
  }
  return true;
}
function deleteCompose(id, cid) {
  const p = get(id);
  const rec = p.data.composes.find((x) => x.id === cid);
  if (!rec || rec.status === 'running') return false;
  p.data.composes = p.data.composes.filter((x) => x !== rec);
  if (rec.file && fs.existsSync(path.join(p.dir, rec.file))) deps.trash(path.join(p.dir, rec.file)).catch(() => {});
  save(p);
  return true;
}

/** 导出已采用作品：按分镜顺序编号复制到 exports/已采用-时间/，附一份参数清单 */
function exportAdopted(id) {
  const p = get(id);
  const dir = path.join(p.dir, 'exports', `${deps.lang() === 'en' ? 'adopted' : '已采用'}-${stamp()}`);
  fs.mkdirSync(dir, { recursive: true });
  const lines = [`# ${p.data.name}`, ''];
  let n = 0;
  p.data.shots.forEach((s, i) => {
    const no = String(i + 1).padStart(2, '0');
    lines.push(`## ${no} ${s.title}`);
    for (const kind of ['image', 'video']) {
      const v = s.versions.find((x) => x.id === s.adopted[kind]);
      if (!v || !fs.existsSync(path.join(p.dir, v.file))) continue;
      const out = `${no}-${safeName(s.title)}-${kind === 'image' ? T('canvasImage') : T('canvasVideo')}${path.extname(v.file)}`;
      fs.copyFileSync(path.join(p.dir, v.file), path.join(dir, out));
      n++;
      lines.push(`- ${out}`, `  ${T('canvasPromptLabel')}: ${v.prompt || ''}`, `  ${T('canvasParamsLabel')}: ${JSON.stringify(v.params || {})}`);
    }
    lines.push('');
  });
  fs.writeFileSync(path.join(dir, deps.lang() === 'en' ? 'details.md' : '参数清单.md'), lines.join('\n'));
  return { dir, n };
}

// ---------- 一键出片：先样片、再全片（画布自己按顺序跑，不用 AI 在对话里一步步调） ----------
// 生图 → 生视频 → 质检 → 配音（只配视频不自己说的台词）→ 合成 → 成片质检。
// 只花报价时用户确认过的钱：失败的、关掉软件被打断的都不自动重来，最后列出来、标好重做价格，用户点了才重做。
// 质检不过默认也不重做；用户开了「质检不过自动重做一次」才重做，每镜最多一次。
const qa = require('./canvas-qa');
const piping = new Set(); // 正在跑流水线的项目
/** 流水线要处理的分镜：sample = 1 个关键镜头；all = 全部（定妆图分镜只出图、不进成片） */
function produceTargets(p, stage, shotIds) {
  const shots = p.data.shots;
  // 定妆图分镜：角色表用过的；还没设角色表时，被别的镜头当参考图、自己又没视频没台词的也算
  const sheets = sheetShotIds(p);
  const referred = new Set(shots.flatMap((s) => s.image.refs.filter((r) => r.type === 'shot' && r.id !== s.id).map((r) => r.id)));
  for (const s of shots) if (referred.has(s.id) && !s.video.prompt.trim() && !s.narration?.trim()) sheets.add(s.id);
  let targets = shotIds?.length ? shotIds.filter((id) => shots.some((s) => s.id === id)) : shots.filter((s) => !sheets.has(s.id)).map((s) => s.id);
  if (stage === 'sample') {
    const key = targets.find((id) => shotOf(p, id).video.prompt.trim()) || targets[0];
    targets = key ? [key] : [];
  }
  // 这些分镜参考的别的分镜（比如定妆图）也要有图
  const refShots = new Set();
  for (const id of targets) for (const r of shotOf(p, id).image.refs) if (r.type === 'shot') refShots.add(r.id);
  return { targets, imageIds: [...new Set([...refShots, ...targets])] };
}
/** 看图质检用的参照：这一镜参考的定妆图（角色名）或别的分镜图（分镜名），最多 3 张 */
function qaSheets(p, s) {
  const out = [];
  for (const r of s.image.refs) {
    const f = refFile(p, r);
    if (!f || !fs.existsSync(f)) continue;
    const name = r.type === 'asset' ? p.data.cast.find((c) => c.asset === r.id)?.name || T('canvasAsset') : p.data.shots.find((x) => x.id === r.id)?.title || '';
    out.push({ name, path: f });
  }
  return out.slice(0, 3);
}
const QA_CREDITS = 4000; // 看图质检一张约 3700 token（实测 10 张平均），按 4000 估
const doneOf = (s, kind) => s.versions.find((v) => v.id === s.adopted[kind] && v.status === 'done' && v.kind === kind);
const runningOf = (s, kind) => s.versions.some((v) => v.kind === kind && v.status === 'running');
// 这次流水线开始后失败过的（含被关软件打断的）：不自动再来，等用户点重做
const failedSince = (s, kind, t) => s.versions.some((v) => v.kind === kind && v.status === 'failed' && v.createdAt >= t);
function needImage(p, id, since = Infinity) {
  const s = shotOf(p, id);
  return !!s.image.prompt.trim() && !doneOf(s, 'image') && !runningOf(s, 'image') && !failedSince(s, 'image', since);
}
function needVideo(p, id, since = Infinity) {
  const s = shotOf(p, id);
  return !!s.video.prompt.trim() && !doneOf(s, 'video') && !runningOf(s, 'video') && !failedSince(s, 'video', since);
}
/** 报价：图片、视频、配音分开列，总价一次说清；样片时顺带估一下全片 */
async function produceQuote(id, opts = {}) {
  const p = get(id);
  const stage = opts.stage === 'sample' ? 'sample' : 'all';
  const { targets, imageIds } = produceTargets(p, stage, opts.shotIds);
  if (!targets.length) return { error: T('canvasComposeEmpty') };
  const one = async (st) => {
    const t = produceTargets(p, st, opts.shotIds);
    const img = await quote(id, t.imageIds.filter((x) => needImage(p, x)), 'image');
    const vid = videoModel() ? await quote(id, t.targets.filter((x) => needVideo(p, x)), 'video') : { items: [], total: 0 };
    // 配音：视频提示词里写了台词的镜头视频自己说，不另配
    const vIds = t.targets.filter((x) => !promptSpeaks(shotOf(p, x).video.prompt));
    const vq = vIds.length ? voiceQuote(id, vIds) : { shots: [], credits: 0 }; // 空列表在 voiceQuote 里是「全部」
    // 看图质检：要做视频、还没视频的镜头每张图查一次（有看图模型时）
    const qaN = deps.imageQa ? t.targets.filter((x) => shotOf(p, x).video.prompt.trim() && !doneOf(shotOf(p, x), 'video') && !doneOf(shotOf(p, x), 'image')?.qa).length : 0;
    return { img, vid, voice: { n: vq.shots.length, credits: vq.credits || 0 }, qa: { n: qaN, credits: qaN * QA_CREDITS }, total: (img.total || 0) + (vid.total || 0) + (vq.credits || 0) + qaN * QA_CREDITS, remaining: img.remaining ?? vid.remaining ?? null, shots: t.targets.length };
  };
  const cur = await one(stage);
  if (cur.img.error) return { error: cur.img.error };
  const full = stage === 'sample' ? await one('all') : null;
  const perShot = cur.vid.items?.length ? Math.round(cur.vid.total / cur.vid.items.length) : 0;
  return {
    stage, targets, imageIds,
    image: { n: cur.img.items.length, credits: cur.img.total || 0, items: cur.img.items },
    video: { n: cur.vid.items?.length || 0, credits: cur.vid.total || 0, items: cur.vid.items || [], perShot },
    voice: cur.voice, qa: cur.qa, total: cur.total, remaining: cur.remaining,
    ...(full ? { full: { total: full.total, shots: full.shots } } : {}),
  };
}
/** 开始一键出片：记进项目文件（关掉软件再打开接着跑） */
function startProduce(id, opts = {}) {
  const p = get(id);
  if (p.data.pipeline?.status === 'running' && piping.has(id)) return { error: T('canvasPipeBusy') };
  const stage = opts.stage === 'sample' ? 'sample' : 'all';
  const { targets, imageIds } = produceTargets(p, stage, opts.shotIds);
  if (!targets.length) return { error: T('canvasComposeEmpty') };
  p.data.pipeline = {
    id: newId('pl'), stage, targets, imageIds, status: 'running', step: 'image', startedAt: Date.now(),
    autoRedo: !!opts.autoRedo, redone: [], compose: stage === 'all' && opts.compose ? opts.compose : null, failures: [], issues: [],
  };
  save(p);
  runPipeline(p).catch((e) => {
    Object.assign(p.data.pipeline, { status: 'failed', error: String(e.message || e).slice(0, 300) });
    save(p);
  });
  return { ok: true, pipeline: p.data.pipeline };
}
/** 用户看过质检问题后选「照样做视频」或「重做这张图」：从拦下的单子里去掉 */
function releaseHeld(id, shotId) {
  const p = get(id);
  const pl = p.data.pipeline;
  if (!pl) return false;
  pl.held = (pl.held || []).filter((x) => x !== shotId);
  const s = p.data.shots.find((x) => x.id === shotId);
  const v = s && doneOf(s, 'image');
  if (v?.qa) v.qa.released = true; // 这张图用户看过、决定照用（重做图的话新图会重新查）
  pl.heldList = (pl.heldList || []).filter((x) => x.shot !== shotId);
  save(p);
  return true;
}
function cancelProduce(id) {
  const p = get(id);
  if (p.data.pipeline?.status === 'running') {
    p.data.pipeline.status = 'cancelled';
    save(p);
  }
  return true;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function runPipeline(p) {
  const id = p.data.id;
  if (piping.has(id)) return;
  piping.add(id);
  const pl = p.data.pipeline;
  const live = () => p.data.pipeline === pl && pl.status === 'running';
  const step = (k) => {
    pl.step = k;
    save(p);
  };
  const waitIdle = async (ids, kind, maxMs) => {
    const t0 = Date.now();
    const busy = () => ids.some((x) => p.data.shots.some((s) => s.id === x) && (kind === 'voice' ? shotOf(p, x).voice?.status === 'running' : runningOf(shotOf(p, x), kind)));
    while (busy() && live() && Date.now() - t0 < maxMs) await sleep(2000);
  };
  const exists = (x) => p.data.shots.some((s) => s.id === x);
  try {
    // 1. 图片（参考的定妆图 / 第 1 镜先出，generate 里会等参考图）
    if (pl.step === 'image') {
      const ids = pl.imageIds.filter((x) => exists(x) && needImage(p, x, pl.startedAt));
      if (ids.length) generate(id, ids, 'image');
      await waitIdle(pl.imageIds, 'image', 20 * 60000);
      if (!live()) return;
      step('imgqa');
    }
    // 1.5 看图质检：图有明显问题的镜头先不做视频（视频贵，别在坏图上花钱），跑完列出来让用户选「重做这张图」或「照样做视频」
    if (pl.step === 'imgqa') {
      pl.held ||= [];
      for (const x of pl.targets) {
        if (!exists(x) || !deps.imageQa || !live()) continue;
        const s = shotOf(p, x);
        const v = doneOf(s, 'image');
        if (!v || !s.video.prompt.trim() || doneOf(s, 'video')) continue;
        if (v.qa) {
          // 查过了：有问题、用户还没点「照样做视频」的，再跑一次也照样拦下
          if (v.qa.issues?.length && !v.qa.released && !pl.held.includes(x)) pl.held.push(x);
          continue;
        }
        const r = await deps.imageQa({ image: path.join(p.dir, v.file), sheets: qaSheets(p, s), prompt: s.image.prompt }).catch((e) => ({ error: e.message }));
        if (r?.error === 'no_vision_model') break; // 没有能看图的模型：整步跳过
        if (r?.error || r?.ok == null) continue; // 查失败 / 读不出结果：当作没查，不拦
        v.qa = { issues: r.issues, at: Date.now() };
        if (r.issues.length && !pl.held.includes(x)) pl.held.push(x);
        save(p);
      }
      if (!live()) return;
      step('video');
    }
    // 2. 视频（有图才做，首帧就是这一镜的图）
    if (pl.step === 'video') {
      const ids = pl.targets.filter((x) => exists(x) && !(pl.held || []).includes(x) && doneOf(shotOf(p, x), 'image') && needVideo(p, x, pl.startedAt));
      if (ids.length && videoModel()) generate(id, ids, 'video');
      await waitIdle(pl.targets, 'video', 90 * 60000);
      if (!live()) return;
      step('qa');
    }
    // 3. 质检（本机 ffmpeg，不花钱）
    if (pl.step === 'qa') {
      const ff = deps.findFfmpeg();
      for (const x of pl.targets) {
        if (!exists(x) || !ff) continue;
        const s = shotOf(p, x);
        let v = doneOf(s, 'video');
        if (!v || v.qa) continue;
        v.qa = await qa.checkVideo(ff, path.join(p.dir, v.file), { duration: Number(v.params?.duration) || 0, speaks: promptSpeaks(v.prompt) }).catch(() => ({ issues: [], at: Date.now() }));
        save(p);
        // 用户开了「质检不过自动重做一次」：每镜最多重做一次
        if (v.qa.issues.length && pl.autoRedo && !pl.redone.includes(x) && live()) {
          pl.redone.push(x);
          generate(id, [x], 'video');
          await waitIdle([x], 'video', 30 * 60000);
          v = doneOf(shotOf(p, x), 'video');
          if (v && !v.qa) {
            v.qa = await qa.checkVideo(ff, path.join(p.dir, v.file), { duration: Number(v.params?.duration) || 0, speaks: promptSpeaks(v.prompt) }).catch(() => ({ issues: [], at: Date.now() }));
            save(p);
          }
        }
      }
      if (!live()) return;
      step('voice');
    }
    // 4. 配音（视频自己说台词的镜头不配）
    if (pl.step === 'voice') {
      const ids = pl.targets.filter(exists);
      if (ids.length && deps.tts && voiceQuote(id, ids).shots.length) generateVoices(id, ids);
      await waitIdle(ids, 'voice', 20 * 60000);
      if (!live()) return;
      step(pl.compose ? 'compose' : 'done');
    }
    // 5. 合成 + 成片质检
    if (pl.step === 'compose') {
      // 只合这次的镜头、按分镜顺序（定妆图不进成片）
      const shotIds = p.data.shots.map((s) => s.id).filter((x) => pl.targets.includes(x));
      const plan = composePlan(id, shotIds);
      // 有镜头被看图质检拦下、还没做视频：先不合成（不然图片视频混剪），等用户处理完再合
      if (plan.items.length && !plan.voiceMissing.length && !(pl.held || []).some(exists) && deps.findFfmpeg()) {
        const r = await compose(id, { ...pl.compose, shotIds });
        if (r.id) {
          pl.composeId = r.id;
          save(p);
          let rec;
          for (;;) {
            rec = p.data.composes.find((c) => c.id === r.id);
            if (!rec || rec.status !== 'running') break;
            await sleep(1500);
          }
          if (rec?.status === 'done') {
            rec.qa = await qa.checkFinal(deps.findFfmpeg(), path.join(p.dir, rec.file)).catch(() => ({ issues: [], at: Date.now() }));
            save(p);
          }
        }
      }
      step('done');
    }
  } finally {
    piping.delete(id);
    if (p.data.pipeline === pl && pl.status === 'running' && pl.step === 'done') {
      // 汇总：哪几镜没做出来（失败原因、重做价格）、哪几镜质检有问题
      const fail = [];
      const issues = [];
      for (const x of pl.targets.filter(exists)) {
        const s = shotOf(p, x);
        if ((pl.held || []).includes(x) && !doneOf(s, 'video')) continue; // 单独列在 held 里
        for (const kind of ['image', 'video']) {
          if (!s[kind].prompt.trim() || doneOf(s, kind) || (kind === 'video' && !videoModel())) continue;
          const last = s.versions.find((v) => v.kind === kind && v.status === 'failed');
          fail.push({ shot: x, title: s.title, kind, error: String(last?.error || '').slice(0, 160), credits: creditsOf(s, kind) });
        }
        if (s.narration?.trim() && s.voice?.status === 'failed') fail.push({ shot: x, title: s.title, kind: 'voice', error: String(s.voice.error || '').slice(0, 160), credits: 0 });
        const v = doneOf(s, 'video');
        if (v?.qa?.issues?.length) issues.push({ shot: x, title: s.title, issues: v.qa.issues, credits: creditsOf(s, 'video') });
      }
      const held = (pl.held || []).filter(exists).map((x) => shotOf(p, x)).filter((s) => !doneOf(s, 'video')).map((s) => ({ shot: s.id, title: s.title, issues: doneOf(s, 'image')?.qa?.issues || [], image: creditsOf(s, 'image'), video: creditsOf(s, 'video') }));
      Object.assign(pl, { status: 'done', failures: fail, issues, heldList: held, finishedAt: Date.now() });
      save(p);
      deps.notifyDone(T(pl.stage === 'sample' ? 'canvasPipeSampleDone' : 'canvasPipeDone'), p.data.name, p.data.id);
    }
  }
}
/** 给 AI / 界面的流水线结果说明 */
function pipeSummary(id) {
  const p = get(id);
  const pl = p.data.pipeline;
  if (!pl) return '';
  const tr = (i) => T(i.key, i);
  const lines = [T('canvasPipeState', { stage: T(pl.stage === 'sample' ? 'canvasPipeSample' : 'canvasPipeAll'), status: T('canvasPipeStatus_' + pl.status), step: T('canvasPipeStep_' + pl.step) })];
  for (const f of pl.failures || []) lines.push('✗ ' + T('canvasPipeFail', { title: f.title, kind: T(f.kind === 'image' ? 'canvasImage' : f.kind === 'video' ? 'canvasVideo' : 'canvasVoiceShort'), e: f.error, n: f.credits }));
  for (const h of pl.heldList || []) lines.push('⏸ ' + T('canvasPipeHeld', { title: h.title, list: h.issues.map(tr).join('；'), img: h.image, vid: h.video }));
  for (const q of pl.issues || []) lines.push('⚠ ' + T('canvasPipeIssue', { title: q.title, list: q.issues.map(tr).join('；'), n: q.credits }));
  if (pl.heldList?.length && pl.compose) lines.push(T('canvasPipeHeldNoCompose'));
  const rec = pl.composeId && p.data.composes.find((c) => c.id === pl.composeId);
  if (rec?.status === 'done') lines.push(T('canvasComposeDoneAi', { path: path.join(p.dir, rec.file), sec: rec.seconds || '?', mb: rec.mb }) + (rec.qa?.issues?.length ? '\n⚠ ' + rec.qa.issues.map(tr).join('；') : ''));
  else if (rec?.status === 'failed') lines.push('✗ ' + T('canvasComposeFailedAi', { e: rec.error || '' }));
  return lines.join('\n');
}

// ---------- 给 AI 用：读项目、写分镜 ----------
/**
 * brief：给 add_shots、cast、voice、wait 这些操作的返回用——提示词只留开头、不列文件路径，状态照样全给。
 * 完整版（read）每次都把十几个分镜的长提示词再发一遍，一部片子下来对话里多出几十万 token，又慢又贵。
 */
function aiSummary(id, opts = {}) {
  const p = get(id);
  const d = p.data;
  const brief = !!opts.brief;
  const cut = (t) => (brief && [...t].length > 40 ? [...t].slice(0, 40).join('') + '…' : t);
  const file = (f) => (brief ? ' ✓' : `\n     ${T('canvasAdoptedFile')}: ${path.join(p.dir, f)}`);
  const sheetIds = sheetShotIds(p);
  const rows = d.shots.map((s, i) => {
    const vi = s.versions.find((x) => x.id === s.adopted.image && x.status === 'done');
    const vv = s.versions.find((x) => x.id === s.adopted.video && x.status === 'done');
    const run = s.versions.filter((x) => x.status === 'running').map((x) => x.kind);
    const fail = s.versions.find((x) => x.status === 'failed' && !s.versions.some((y) => y.kind === x.kind && y.status === 'done'));
    const refs = (k) => [...s[k].refs.map((r) => (r.type === 'shot' ? `#${d.shots.findIndex((x) => x.id === r.id) + 1}` : d.cast.find((c) => c.asset === r.id)?.name || T('canvasAsset'))), ...(s[k].waitCast || []).map((n) => T('canvasWaitCast', { name: n }))].join(',');
    const vo = s.voice;
    const voice = !s.narration?.trim() ? '' : videoTalks(p, s) ? T('canvasVoiceNative') : voiceReady(p, s) ? `${T('canvasVoiceDone', { sec: vo.duration })}${brief ? '' : ' ' + path.join(p.dir, vo.file)}` : vo?.status === 'running' ? T('canvasVoiceRunning') : vo?.status === 'failed' ? T('canvasVoiceFailedShort', { e: vo.error || '' }) : T('canvasVoiceNone');
    return [
      `${i + 1}. [${s.id}] ${s.title}  ${T('canvasMode')}:${s.mode}${s.motion !== 'auto' ? `  motion:${s.motion}` : ''}${s.hold ? `  hold:${s.hold}s` : ''}${sheetIds.has(s.id) ? `  【${T('canvasSheetShot')}】` : ''}`,
      `   ${T('canvasImage')}: ${cut(s.image.prompt) || '—'}  (${s.image.aspect}${s.image.refs.length || s.image.waitCast?.length ? ', ' + T('canvasRefsShort', { r: refs('image') }) : ''})${vi ? file(vi.file) : ''}`,
      `   ${T('canvasVideo')}: ${cut(s.video.prompt) || '—'}  (${s.video.resolution}, ${s.video.duration}s, ${s.video.aspect}${s.video.refs.length || s.video.waitCast?.length ? ', ' + T('canvasRefsShort', { r: refs('video') }) : ''})${vv ? file(vv.file) : ''}`,
      s.narration?.trim() ? `   ${T('canvasNarration')}: ${s.narration.trim()}  [${voice}]` : '',
      run.length ? '   ' + T('canvasRunningKinds', { k: run.join('/') }) : '',
      videoStale(s) ? '   ' + T('canvasVideoStaleAi') : '',
      fail ? `   ${T('canvasLastFailed', { k: fail.kind, e: String(fail.error || '').slice(0, 120) })}` : '',
    ].filter(Boolean).join('\n');
  });
  const last = d.composes.find((c) => c.status === 'done');
  return [
    `${T('canvasProject')}: ${d.name} [${d.id}]`,
    `${T('canvasFolder')}: ${p.dir}`,
    `${T('canvasAssetsCount', { n: d.assets.length })}  ${T('canvasVoiceCfg', { v: d.voiceCfg.voice })}`,
    d.style ? T('canvasStyleAi', { name: styles.byId(d.style)[deps.lang() === 'en' ? 'en' : 'zh'], desc: styles.byId(d.style).prompt[deps.lang() === 'en' ? 'en' : 'zh'] }) : '',
    d.cast.length
      ? `${T('canvasCast')}:\n` +
        d.cast
          .map((c) => {
            const a = c.asset && d.assets.find((x) => x.id === c.asset);
            return `  - ${c.name}  ${T('canvasCastVoice')}:${c.voice || T('canvasCastNoVoice')}  ${T('canvasCastSheet')}:${a ? path.join(p.dir, a.file) : T('canvasCastNoSheet')}${c.look ? `\n    ${T('canvasCastLook')}: ${c.look}` : ''}`;
          })
          .join('\n')
      : '',
    last ? `${T('canvasLastCompose')}: ${path.join(p.dir, last.file)}` : '',
    '',
    rows.join('\n') || T('canvasNoShots'),
    brief && d.shots.length ? '\n' + T('canvasBriefNote') : '',
  ].filter((x, i) => x || i === 6).join('\n'); // 第 6 行是分镜列表前的空行
}

module.exports = {
  _videoPromptFor: videoPromptFor,
  _refsOf: refsOf,
  _dialogueLines: dialogueLines,
  _videoStale: videoStale,
  init, root, list, create, open, rename, remove, addShot, updateShot, deleteShots, reorder, adopt, deleteVersion,
  importAssets, deleteAsset, assetAsVersion, quote, generate, retrySave, resume, composePlan, compose, cancelCompose, deleteCompose,
  produceQuote, startProduce, cancelProduce, releaseHeld, pipeSummary,
  setStyle, setVoiceCfg, voiceQuote, generateVoices, voiceReady, videoTalks, promptSpeaks, lineText: (id, shotId) => { const p = get(id); return lineText(p, shotOf(p, shotId)); }, setCast, importCast, MOTIONS,
  exportAdopted, aiSummary, IMAGE_ASPECTS, VIDEO_ASPECTS, VIDEO_RES,
};
