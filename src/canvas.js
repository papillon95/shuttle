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

let deps = null; // main.js 传进来的：api、token、模型列表、尺寸换算、图片压缩、ffmpeg、通知……
const IMAGE_ASPECTS = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'];
const VIDEO_ASPECTS = ['16:9', '9:16', '1:1'];
const VIDEO_RES = ['480p', '720p', '1080p'];
const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp)$/i;
const VIDEO_EXT = /\.(mp4|mov|m4v|webm|mkv|avi)$/i;
const MAX_REFS_IMAGE = 4;
const MAX_REFS_VIDEO = 7;
const MAX_PARALLEL = 3;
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
  // 配音设置（整个项目一个音色，方言也在这里选）
  d.voiceCfg = { voice: 'Cherry', language: '', ...(d.voiceCfg || {}) };
  for (const s of d.shots) {
    if (typeof s.narration !== 'string') s.narration = '';
    if (s.voice && s.voice.status === 'running' && !voicing.has(s.id)) s.voice.status = 'failed'; // 上次没配完就关了软件
    s.mode ||= 'image';
    s.image = { prompt: '', aspect: '16:9', quality: 'standard', refs: [], ...(s.image || {}) };
    s.video = { prompt: '', aspect: '16:9', resolution: '480p', duration: 5, refs: [], ...(s.video || {}) };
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
  return {
    ...d,
    dir: p.dir,
    assets: d.assets.map((a) => ({ ...a, path: abs(a.file) })),
    shots: d.shots.map((s) => ({
      ...s,
      versions: s.versions.map((v) => ({ ...v, path: abs(v.file) })),
      ...(s.voice ? { voice: { ...s.voice, path: abs(s.voice.file), srtPath: abs(s.voice.srt), stale: !!s.voice.sig && s.voice.sig !== voiceSig(s, d.voiceCfg) } } : {}),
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
  return normalize({ shots: [{ id: newId('s'), title: fields.title || T('canvasShotName', { n: String(n).padStart(2, '0') }), mode: fields.mode, image: fields.image, video: fields.video, narration: typeof fields.narration === 'string' ? fields.narration.slice(0, 1000) : '', versions: [], adopted: {} }] }).shots[0];
}
function addShot(id, fields = {}, afterId) {
  const p = get(id);
  const s = newShot(p.data, fields);
  const i = afterId ? p.data.shots.findIndex((x) => x.id === afterId) : -1;
  if (i >= 0) p.data.shots.splice(i + 1, 0, s);
  else p.data.shots.push(s);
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
  if (patch.image) {
    const im = patch.image;
    if (typeof im.prompt === 'string') s.image.prompt = im.prompt.slice(0, 4000);
    if (IMAGE_ASPECTS.includes(im.aspect)) s.image.aspect = im.aspect;
    if (im.quality === 'standard' || im.quality === 'hd') s.image.quality = im.quality;
    if (Array.isArray(im.refs)) s.image.refs = cleanRefs(p, im.refs, MAX_REFS_IMAGE);
  }
  if (patch.video) {
    const vd = patch.video;
    if (typeof vd.prompt === 'string') s.video.prompt = vd.prompt.slice(0, 4000);
    if (VIDEO_ASPECTS.includes(vd.aspect)) s.video.aspect = vd.aspect;
    if (VIDEO_RES.includes(vd.resolution)) s.video.resolution = vd.resolution;
    if (vd.duration != null) s.video.duration = Math.max(1, Math.min(15, Math.round(Number(vd.duration) || 5)));
    if (Array.isArray(vd.refs)) s.video.refs = cleanRefs(p, vd.refs, MAX_REFS_VIDEO);
  }
  save(p);
  return true;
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
async function quote(id, shotIds, kind) {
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
    const detail = kind === 'image' ? `${st.aspect} · ${st.quality === 'hd' ? T('canvasHd') : T('canvasStd')}` : `${st.resolution} · ${st.duration}s · ${st.aspect}`;
    items.push({ id: s.id, title: s.title, detail, refs: st.refs.length, credits: creditsOf(s, kind) });
  }
  const total = items.reduce((n, x) => n + x.credits, 0);
  let remaining = null;
  const q = await deps.api('/aidesk/billing/quota', { token: deps.token() }).catch(() => null);
  if (q?.ok) remaining = Number(q.data.remaining);
  return { kind, items, skipped, total, remaining };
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
    const v = { id: newId('v'), kind, status: 'running', phase: 'queued', progress: 0, prompt: st.prompt, params: kind === 'image' ? { aspect: st.aspect, quality: st.quality } : { aspect: st.aspect, resolution: st.resolution, duration: st.duration }, refs: st.refs.length, createdAt: Date.now(), billed: 0, estimate: creditsOf(s, kind) };
    s.versions.unshift(v);
    n++;
    // 参考的是别的分镜的图、而那张图还在生成（比如一起生成全部分镜，后面的都参考第 1 张定角色）：
    // 等它出来再提交，不然参考图是空的，角色就对不上了。在排队之外等，免得占着并发名额
    const refShots = st.refs.filter((r) => r.type === 'shot').map((r) => r.id);
    const go = () => {
      const refs = refsFor(p, st.refs, kind === 'image' ? 2048 : 1536);
      if (kind === 'image') enqueue(() => runImage(p, s, v, refs));
      else enqueueVideo(() => runVideo(p, s, v, refs));
    };
    if (refShots.length) waitRefs(p, refShots).then(go);
    else go();
  }
  if (n) save(p);
  return n;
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
    body: { model: `${m.provider}:${m.id}`, prompt: v.prompt, size, watermark: deps.watermark(), ...(refs.length ? { images: refs } : {}) },
  });
  if (!r.ok) return finish(p, s, v, { status: 'failed', error: errText(r) });
  const img = r.data.images[0];
  const file = path.join('shots', s.id, `img-${v.id}.${img.format === 'jpeg' ? 'jpg' : 'png'}`);
  fs.mkdirSync(path.join(p.dir, 'shots', s.id), { recursive: true });
  fs.writeFileSync(path.join(p.dir, file), Buffer.from(img.b64, 'base64'));
  deps.quota({ billed: r.data.billed, remaining: r.data.remaining });
  finish(p, s, v, { status: 'done', file, billed: Number(r.data.billed) || v.estimate, size: img.size || size, doneAt: Date.now() });
}
async function runVideo(p, s, v, refs) {
  v.phase = 'submitting';
  save(p);
  const submit = () =>
    deps.api('/aidesk/video/generations', {
      method: 'POST',
      token: deps.token(),
      timeout: 120000,
      body: { prompt: v.prompt, duration: v.params.duration, resolution: v.params.resolution, aspect_ratio: v.params.aspect, ...(refs.length ? { images: refs } : {}) },
    });
  let r = await submit();
  // 别处（对话里、另一个画布）也在生成视频，占满了服务器给的名额：排着等，最多等 30 分钟，不算失败
  for (let i = 0; !r.ok && r.error === 'video_pending' && i < 90; i++) {
    v.phase = 'queued';
    save(p);
    await new Promise((ok) => setTimeout(ok, 20000));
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
  }
}

// ---------- 台词配音：每个分镜一段台词，用整个项目的音色配成语音（平台配音，按字数扣额度），同时生成按真实时长对齐的字幕 ----------
const voiceSig = (s, cfg) => crypto.createHash('sha1').update(`${String(s.narration || '').trim()}|${cfg.voice}|${cfg.language || ''}`).digest('hex').slice(0, 12);
/** 这个分镜的配音能不能直接用（有台词、配好了、台词和音色都没改过） */
function voiceReady(p, s) {
  return !!(s.narration?.trim() && s.voice?.status === 'done' && s.voice.sig === voiceSig(s, p.data.voiceCfg) && s.voice.file && fs.existsSync(path.join(p.dir, s.voice.file)));
}
function setVoiceCfg(id, cfg = {}) {
  const p = get(id);
  if (cfg.voice && tts.VOICES[cfg.voice]) p.data.voiceCfg.voice = cfg.voice;
  if (cfg.language !== undefined) p.data.voiceCfg.language = tts.LANGS[cfg.language] ? cfg.language : '';
  save(p);
  return view(p).voiceCfg;
}
/** 配音报价：这些分镜要配多少字、预计扣多少额度（已经配好且没改过的跳过） */
function voiceQuote(id, shotIds) {
  const p = get(id);
  const list = (shotIds?.length ? shotIds.map((x) => p.data.shots.find((s) => s.id === x)) : p.data.shots).filter((s) => s && s.narration?.trim() && !voiceReady(p, s));
  const chars = list.reduce((n, s) => n + tts.billedChars(s.narration), 0);
  const credits = Number(deps.ttsModel?.()?.credits || 0);
  return { shots: list.map((s) => ({ id: s.id, title: s.title, text: s.narration })), chars, credits: credits ? Math.ceil((chars * credits) / 1000) : null, voice: p.data.voiceCfg.voice };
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
      const sig = voiceSig(s, cfg);
      try {
        const rel = path.join('shots', s.id, `voice-${sig}.wav`);
        const r = await deps.tts({ text: s.narration, voice: cfg.voice, language: cfg.language || undefined, path: rel, subtitles: true }, p.dir);
        if (r.error || r.failed || r.rejected) throw new Error(r.error || (r.failed ? r.failed.map((f) => f.error).join('；') : T('canvasVoiceFailed')));
        // 旧的配音文件放进废纸篓（台词改过、换了音色）
        const old = s.voice?.file && s.voice.file !== rel ? [s.voice.file, s.voice.srt].filter(Boolean) : [];
        s.voice = { status: 'done', sig, file: path.relative(p.dir, r.abs), srt: r.srtAbs ? path.relative(p.dir, r.srtAbs) : '', duration: +Number(r.seconds || 0).toFixed(2), voice: cfg.voice, billed: (Number(s.voice?.billed) || 0) + (Number(r.billed) || 0), at: Date.now() };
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
function composePlan(id, shotIds) {
  const p = get(id);
  const items = [];
  const skipped = [];
  const voiceMissing = [];
  for (const sid of shotIds || p.data.shots.map((s) => s.id)) {
    const s = p.data.shots.find((x) => x.id === sid);
    if (!s) continue;
    const vid = s.versions.find((x) => x.id === s.adopted.video && x.status === 'done');
    const img = s.versions.find((x) => x.id === s.adopted.image && x.status === 'done');
    const use = vid || img;
    if (!use || !fs.existsSync(path.join(p.dir, use.file))) {
      skipped.push({ id: s.id, title: s.title });
      continue;
    }
    const ready = voiceReady(p, s);
    if (s.narration?.trim() && !ready) voiceMissing.push({ id: s.id, title: s.title });
    items.push({
      id: s.id, title: s.title, kind: use.kind, path: path.join(p.dir, use.file), thumb: use.thumb ? path.join(p.dir, use.thumb) : '',
      duration: use.kind === 'video' ? Number(use.params?.duration) || null : null,
      narration: s.narration || '', voice: ready ? Number(s.voice.duration) || null : null,
    });
  }
  return { items, skipped, voiceMissing, ffmpeg: !!deps.findFfmpeg() };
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
  const musicFile = music && fs.existsSync(music) ? music : '';
  // 监控风格：日期、摄像头名、起始时间；分镜标题以时间开头（如「23:47 深夜开柜」）就把监控时间跳到那个时刻
  const cc = opts.cctv && typeof opts.cctv === 'object' ? opts.cctv : null;
  const cctv = cc ? { date: String(cc.date || '').trim().slice(0, 30), cam: String(cc.cam || '').trim().slice(0, 30) || 'CAM-01', time: /^\d{1,2}:\d{2}(:\d{2})?$/.test(String(cc.time || '').trim()) ? String(cc.time).trim() : '20:00:00', nosignal: !!cc.nosignal } : null;
  const timeOf = (t) => (/^\s*(\d{1,2}:\d{2}(?::\d{2})?)(?=\s|$)/.exec(String(t || '')) || [])[1];
  // 标题里用方括号写摄像头名（如「18:42:11 [餐桌 CAM-02] 拿小梨」）：这个镜头换成那个机位
  const camOf = (t) => ((/\[([^\]]{1,24})\]/.exec(String(t || '')) || [])[1] || '').trim();
  const rec = { id: cid, status: 'running', progress: 0, file, aspect, shots: plan.items.map((x) => x.id), createdAt: Date.now(), transition, subtitles, ...(cctv ? { style: 'cctv' } : {}), ...(musicFile ? { music: path.basename(musicFile) } : {}) };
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
        const v = voiceReady(p, s) ? s.voice : null;
        // 图片和成片比例差不多：铺满（不留边）；差得多：完整显示 + 模糊背景
        const ar = it.kind === 'image' ? await imgAr(it.path) : null;
        const fill = ar && Math.abs(ar - W / H) / (W / H) < 0.12;
        clips.push({
          src: it.path,
          fit: fill || cctv ? 'cover' : 'contain',
          ...(cctv && timeOf(it.title) ? { cctv_time: timeOf(it.title) } : {}),
          ...(cctv && camOf(it.title) ? { cam: camOf(it.title) } : {}),
          ...(it.kind === 'image' && !v ? { duration: sec } : {}),
          ...(v ? { voice: path.join(p.dir, v.file) } : {}),
          ...(v && subtitles === 'voice' && v.srt ? { srt: path.join(p.dir, v.srt) } : {}),
          ...(subtitles === 'title' ? { subtitle: cctv ? String(it.title).replace(/^\s*\d{1,2}:\d{2}(:\d{2})?\s*/, '').replace(/\[[^\]]*\]\s*/, '') : it.title } : {}),
          // 没配音、也没字幕选项时，有台词就把台词当字幕
          ...(subtitles === 'voice' && !v && s.narration?.trim() ? { subtitle: s.narration.trim() } : {}),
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

// ---------- 给 AI 用：读项目、写分镜 ----------
function aiSummary(id) {
  const p = get(id);
  const d = p.data;
  const rows = d.shots.map((s, i) => {
    const vi = s.versions.find((x) => x.id === s.adopted.image && x.status === 'done');
    const vv = s.versions.find((x) => x.id === s.adopted.video && x.status === 'done');
    const run = s.versions.filter((x) => x.status === 'running').map((x) => x.kind);
    const fail = s.versions.find((x) => x.status === 'failed' && !s.versions.some((y) => y.kind === x.kind && y.status === 'done'));
    const refs = (k) => s[k].refs.map((r) => (r.type === 'shot' ? `#${d.shots.findIndex((x) => x.id === r.id) + 1}` : T('canvasAsset'))).join(',');
    const vo = s.voice;
    const voice = !s.narration?.trim() ? '' : voiceReady(p, s) ? `${T('canvasVoiceDone', { sec: vo.duration })} ${path.join(p.dir, vo.file)}` : vo?.status === 'running' ? T('canvasVoiceRunning') : vo?.status === 'failed' ? T('canvasVoiceFailedShort', { e: vo.error || '' }) : T('canvasVoiceNone');
    return [
      `${i + 1}. [${s.id}] ${s.title}  ${T('canvasMode')}:${s.mode}`,
      `   ${T('canvasImage')}: ${s.image.prompt || '—'}  (${s.image.aspect}${s.image.refs.length ? ', ' + T('canvasRefsShort', { r: refs('image') }) : ''})${vi ? `\n     ${T('canvasAdoptedFile')}: ${path.join(p.dir, vi.file)}` : ''}`,
      `   ${T('canvasVideo')}: ${s.video.prompt || '—'}  (${s.video.resolution}, ${s.video.duration}s, ${s.video.aspect}${s.video.refs.length ? ', ' + T('canvasRefsShort', { r: refs('video') }) : ''})${vv ? `\n     ${T('canvasAdoptedFile')}: ${path.join(p.dir, vv.file)}` : ''}`,
      s.narration?.trim() ? `   ${T('canvasNarration')}: ${s.narration.trim()}  [${voice}]` : '',
      run.length ? '   ' + T('canvasRunningKinds', { k: run.join('/') }) : '',
      fail ? `   ${T('canvasLastFailed', { k: fail.kind, e: String(fail.error || '').slice(0, 120) })}` : '',
    ].filter(Boolean).join('\n');
  });
  const last = d.composes.find((c) => c.status === 'done');
  return [
    `${T('canvasProject')}: ${d.name} [${d.id}]`,
    `${T('canvasFolder')}: ${p.dir}`,
    `${T('canvasAssetsCount', { n: d.assets.length })}  ${T('canvasVoiceCfg', { v: d.voiceCfg.voice })}`,
    last ? `${T('canvasLastCompose')}: ${path.join(p.dir, last.file)}` : '',
    '',
    rows.join('\n') || T('canvasNoShots'),
  ].filter((x, i) => x || i === 4).join('\n');
}

module.exports = {
  init, root, list, create, open, rename, remove, addShot, updateShot, deleteShots, reorder, adopt, deleteVersion,
  importAssets, deleteAsset, assetAsVersion, quote, generate, retrySave, resume, composePlan, compose, cancelCompose, deleteCompose,
  setVoiceCfg, voiceQuote, generateVoices, voiceReady,
  exportAdopted, aiSummary, IMAGE_ASPECTS, VIDEO_ASPECTS, VIDEO_RES,
};
