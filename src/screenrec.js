// 录屏：录 Shuttle 自己的窗口（连同内置浏览器里的网页），或只录内置浏览器。
//
// 不用系统的屏幕录制权限：定时截窗口内容（capturePage），内置浏览器是叠在窗口上的独立视图，
// 窗口截图里那块是空的，所以单独截网页再贴回原位置。画面没变的帧不重复存，只延长上一帧的时长。
// 结束时按每帧的真实时间用 ffmpeg 合成 MP4，同时给出录制过程中的时间点（AI 每次调用工具、手动打的标记），
// 剪辑时按时间点找片段。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { nativeImage } = require('electron');
const { runFfmpeg } = require('./ff');
const deskrec = require('./deskrec');
const { probe } = require('./videoedit');

let rec = null; // 同一时间只录一个
let last = null; // 最近一次录完的结果（用户点屏幕上的「停止」结束时，AI 之后还能拿到）

const isRecording = () => !!rec && !rec.stopping;
const status = () => (rec ? { recording: !rec.stopping, convId: rec.convId, secs: (Date.now() - rec.t0) / 1000, frames: rec.frames.length, area: rec.area, untilStop: rec.untilStop, source: rec.source?.name } : null);

/** 把网页截图贴到窗口截图的对应位置（两张图都是本机原生像素格式，按行复制） */
function composite(main, web, rect, scale) {
  const { width: MW, height: MH } = main.getSize();
  const rx = Math.round(rect.x * scale);
  const ry = Math.round(rect.y * scale);
  const rw = Math.min(Math.round(rect.width * scale), MW - rx);
  const rh = Math.min(Math.round(rect.height * scale), MH - ry);
  if (rw < 4 || rh < 4 || rx < 0 || ry < 0) return main;
  const mb = Buffer.from(main.toBitmap());
  const wb = web.resize({ width: rw, height: rh, quality: 'good' }).toBitmap();
  for (let y = 0; y < rh; y++) wb.copy(mb, ((ry + y) * MW + rx) * 4, y * rw * 4, (y + 1) * rw * 4);
  return nativeImage.createFromBitmap(mb, { width: MW, height: MH });
}

async function grab() {
  const r = rec;
  let img;
  if (r.area === 'browser') {
    const b = await r.browserCapture({ hd: true });
    if (!b) return null;
    img = b.image;
  } else {
    img = await r.win.webContents.capturePage();
    const cssW = r.win.getContentBounds().width || img.getSize().width;
    const dpr = img.getSize().width / cssW;
    const b = await r.browserCapture();
    if (b) img = composite(img, b.image, b.rect, dpr);
    // 记下网页在画面里的位置（按最终视频的像素），剪辑时可以直接裁出网页部分
    const k = dpr * Math.min(1, r.maxWidth / img.getSize().width);
    r.browserRect = b ? { x: Math.round(b.rect.x * k), y: Math.round(b.rect.y * k), w: Math.round(b.rect.width * k), h: Math.round(b.rect.height * k) } : r.browserRect;
  }
  const { width } = img.getSize();
  if (width > r.maxWidth) img = img.resize({ width: r.maxWidth, quality: 'good' });
  return img;
}

async function tick() {
  const r = rec;
  if (!r || r.stopping) return;
  const t = Date.now();
  try {
    const img = await grab();
    if (img && rec === r && !r.stopping) {
      const bmp = img.toBitmap();
      const h = crypto.createHash('md5').update(bmp).digest('hex');
      if (h !== r.lastHash) {
        r.lastHash = h;
        const f = path.join(r.framesDir, `${String(r.frames.length).padStart(6, '0')}.jpg`);
        fs.writeFileSync(f, img.toJPEG(82));
        const { width, height } = img.getSize();
        r.frames.push({ f, ts: (t - r.t0) / 1000, w: width, h: height });
      }
    }
  } catch (e) {
    r.errors = (r.errors || 0) + 1;
    r.lastError = e.message;
  }
  if (rec !== r || r.stopping) return;
  if (Date.now() - r.t0 >= r.maxSecs * 1000) {
    r.onAutoStop?.(stop());
    return;
  }
  r.timer = setTimeout(tick, Math.max(0, r.interval - (Date.now() - t)));
}

/**
 * 开始录。win：主窗口；browserCapture：browser.visibleCapture；out：最终 MP4 的完整路径。
 * area：window（整个窗口，默认）/ browser（只录内置浏览器的网页）
 */
function start({ win, browserCapture, browserRelease, out, ff, area = 'window', fps = 8, maxSecs = 300, maxWidth = 1920, convId, untilStop = false, onAutoStop }) {
  if (rec) throw new Error('already_recording');
  if (!win || win.isDestroyed()) throw new Error('no_window');
  const framesDir = fs.mkdtempSync(path.join(path.dirname(out), '.rec-'));
  rec = {
    win, browserCapture, browserRelease, out, ff, framesDir, convId, untilStop, onAutoStop,
    area: area === 'browser' ? 'browser' : 'window',
    interval: Math.round(1000 / Math.max(2, Math.min(15, Number(fps) || 8))),
    maxSecs: Math.max(5, Math.min(1800, Number(maxSecs) || 300)),
    maxWidth: Math.max(640, Math.min(3840, Number(maxWidth) || 1920)),
    t0: Date.now(), frames: [], marks: [], lastHash: '',
  };
  rec.timer = setTimeout(tick, 0);
  return { out, area: rec.area, maxSecs: rec.maxSecs };
}

/**
 * 录整个屏幕 / 其他程序的窗口（deskrec.js）：source 是 deskrec.listSources 里的一项。
 * 默认一直录到 stop（用户在别的程序里操作，AI 这一轮早就回答完了）；用户点屏幕上的「停止」也会结束。
 */
async function startDesktop({ source, out, ff, maxSecs = 600, convId, untilStop = true, onAutoStop, info, fps = 15 }) {
  if (rec) throw new Error('already_recording');
  const framesDir = fs.mkdtempSync(path.join(path.dirname(out), '.rec-'));
  const r = (rec = {
    desktop: true, source, out, ff, framesDir, convId, untilStop, onAutoStop,
    area: source.kind === 'screen' ? 'screen' : 'app',
    webm: path.join(framesDir, 'raw.webm'),
    maxSecs: Math.max(5, Math.min(3600, Number(maxSecs) || 600)),
    t0: Date.now(), frames: [], marks: [],
  });
  try {
    await deskrec.start({ source, file: r.webm, fps: Math.max(5, Math.min(30, Number(fps) || 15)), info, onBadgeStop: () => r.onAutoStop?.(stop()) });
  } catch (e) {
    fs.rmSync(framesDir, { recursive: true, force: true });
    if (rec === r) rec = null;
    throw e;
  }
  r.t0 = Date.now();
  r.timer = setTimeout(() => r.onAutoStop?.(stop()), r.maxSecs * 1000);
  return { out, area: r.area, maxSecs: r.maxSecs };
}

/** 取最近一次还没交给 AI 的录屏结果（只取一次） */
function takeLast() {
  const x = last;
  last = null;
  return x;
}

/** 打个时间点（剪辑时按它找片段） */
function mark(label) {
  if (!rec || rec.stopping) return null;
  const m = { t: +((Date.now() - rec.t0) / 1000).toFixed(2), label: String(label || '').replace(/\s+/g, ' ').slice(0, 120) };
  rec.marks.push(m);
  if (rec.marks.length > 2000) rec.marks.shift();
  return m;
}

/** 停止并合成。返回 Promise<{ abs, duration, frames, width, height, marks, marksFile }> */
function stop({ discard = false } = {}) {
  const r = rec;
  if (!r) return Promise.resolve(null);
  if (r.stopping) return r.stopping;
  clearTimeout(r.timer);
  try {
    r.browserRelease?.();
  } catch {}
  r.stopping = (async () => {
    const end = (Date.now() - r.t0) / 1000;
    try {
      if (r.desktop) {
        const bytes = await deskrec.stop();
        if (discard) return { discarded: true };
        if (!bytes) throw new Error('no_frames');
        fs.mkdirSync(path.dirname(r.out), { recursive: true });
        // 画面没变化时系统不发新帧：补齐到 30 帧/秒，末尾补帧再按真实时长截断
        await runFfmpeg(r.ff, ['-y', '-i', r.webm, '-vf', `scale=trunc(iw/2)*2:trunc(ih/2)*2,tpad=stop_mode=clone:stop_duration=5,fps=30,format=yuv420p`, '-t', end.toFixed(3), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-movflags', '+faststart', r.out]);
        const info = await probe(r.ff, r.out);
        const marksFile = r.out.replace(/\.mp4$/i, '') + '.marks.json';
        fs.writeFileSync(marksFile, JSON.stringify({ duration: +end.toFixed(2), width: info.width, height: info.height, source: r.source.name, marks: r.marks }, null, 1));
        const res = { abs: r.out, duration: end, frames: null, width: info.width, height: info.height, browserRect: null, source: r.source.name, marks: r.marks, marksFile };
        last = res;
        return res;
      }
      if (discard) return { discarded: true };
      if (!r.frames.length) throw new Error(r.area === 'browser' ? 'no_browser_frames' : `no_frames${r.lastError ? ': ' + r.lastError : ''}`);
      // 按真实时间：每帧显示到下一帧出现为止，最后一帧显示到停止时
      const W = r.frames[0].w - (r.frames[0].w % 2);
      const H = r.frames[0].h - (r.frames[0].h % 2);
      const lines = ['ffconcat version 1.0'];
      r.frames.forEach((x, i) => {
        const d = (i + 1 < r.frames.length ? r.frames[i + 1].ts : Math.max(end, x.ts + 0.2)) - x.ts;
        lines.push(`file '${x.f.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`, `duration ${Math.max(0.001, d).toFixed(3)}`);
      });
      const list = path.join(r.framesDir, 'list.ffconcat');
      fs.writeFileSync(list, lines.join('\n') + '\n');
      fs.mkdirSync(path.dirname(r.out), { recursive: true });
      // 窗口中途改过大小：统一缩放到第一帧的尺寸，多出来的地方补黑边。
      // 最后一帧的 duration 有的 ffmpeg 版本会忽略：末尾补帧再按真实总时长截断，两种版本时长都对
      // （不能按老办法把最后一帧再列一次：新版本会把它的时长再算一遍，静止画面多的录屏会被拉长一倍）
      const lastDur = Math.max(0.2, end - r.frames[r.frames.length - 1].ts);
      const total = Math.max(end, r.frames[r.frames.length - 1].ts + 0.2);
      await runFfmpeg(r.ff, ['-y', '-f', 'concat', '-safe', '0', '-i', list, '-vf', `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,tpad=stop_mode=clone:stop_duration=${lastDur.toFixed(3)},fps=30,format=yuv420p`, '-t', total.toFixed(3), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-movflags', '+faststart', r.out]);
      const marksFile = r.out.replace(/\.mp4$/i, '') + '.marks.json';
      const browserRect = r.area === 'window' ? r.browserRect || null : null;
      fs.writeFileSync(marksFile, JSON.stringify({ duration: +end.toFixed(2), width: W, height: H, ...(browserRect ? { browserRect } : {}), marks: r.marks }, null, 1));
      const res = { abs: r.out, duration: end, frames: r.frames.length, width: W, height: H, browserRect, marks: r.marks, marksFile };
      last = res;
      return res;
    } finally {
      fs.rmSync(r.framesDir, { recursive: true, force: true });
      if (rec === r) rec = null;
    }
  })();
  return r.stopping;
}

module.exports = { start, startDesktop, stop, mark, status, isRecording, takeLast };
