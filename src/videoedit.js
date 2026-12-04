// 剪辑和检查成片（本机 ffmpeg，不调模型、不扣费）
//
// render：按「剪辑单」把录屏、视频、图片剪成一个成片。每个片段单独渲染成同样尺寸、帧率、音频格式的小段，
//   片段可以截取时间、裁切画面区域、变速、放进画面里的指定框（竖版里放横版录屏）、配字幕和配音；
//   最后拼起来，再叠加整片的配音、字幕和背景音乐。
// inspect：给成片（或任意视频）抽帧拼成一张缩略图，标上时间；同时找出黑屏、没声音、画面长时间不动的时间段，
//   让模型剪完自己检查一遍。
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { runFfmpeg, canDrawText, subtitleFont, filterPath } = require('./ff');

const FPS = 30;
const SIZES = { '9:16': [1080, 1920], '16:9': [1920, 1080], '1:1': [1080, 1080], '4:5': [1080, 1350], '3:4': [1080, 1440], '4:3': [1440, 1080] };
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp']);
const even = (n) => Math.max(2, Math.round(n / 2) * 2);
const num = (v, d) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function parseSize(s) {
  if (!s) return SIZES['9:16'];
  if (SIZES[s]) return SIZES[s];
  const m = /^(\d{2,4})\s*[x×*]\s*(\d{2,4})$/i.exec(String(s).trim());
  if (!m) throw new Error(`size 不认识：${s}（可以用 9:16、16:9、1:1、4:5、3:4、4:3，或 1080x1920 这样的像素）`);
  return [even(clamp(Number(m[1]), 160, 3840)), even(clamp(Number(m[2]), 160, 3840))];
}

/** 读视频信息：时长、宽高、帧率、有没有声音 */
function probe(ff, file) {
  return new Promise((resolve) => {
    const c = spawn(ff, ['-hide_banner', '-i', file], { windowsHide: true });
    let err = '';
    c.stderr.on('data', (d) => (err += d.toString()));
    const done = () => {
      const d = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err);
      const v = /Stream #[^\n]*Video:[^\n]*?(\d{2,5})x(\d{2,5})/.exec(err);
      const f = /Stream #[^\n]*Video:[^\n]*?([\d.]+) fps/.exec(err);
      resolve({
        duration: d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : null,
        width: v ? Number(v[1]) : null,
        height: v ? Number(v[2]) : null,
        fps: f ? Number(f[1]) : null,
        audio: /Stream #[^\n]*Audio:/.test(err),
      });
    };
    c.on('close', done);
    c.on('error', () => resolve({ duration: null, width: null, height: null, fps: null, audio: false }));
  });
}

// ---------- 文字：自动换行，每行一个 drawtext（居中） ----------
const wide = (ch) => /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u3000-\u303f]/.test(ch);
/** 自动换行：先按最大宽度算要几行，再按平均宽度重排，免得第二行只剩一两个字 */
function wrap(text, maxPx, size) {
  const greedy = wrapGreedy(text, maxPx, size);
  if (greedy.length < 2) return greedy;
  const total = [...String(text).replace(/\n/g, '')].reduce((a, ch) => a + (wide(ch) ? size : size * 0.56), 0);
  const target = Math.min(maxPx, total / greedy.length + size * 1.2);
  const even = wrapGreedy(text, target, size);
  return even.length === greedy.length ? even : greedy;
}
function wrapGreedy(text, maxPx, size) {
  const out = [];
  for (const para of String(text).replace(/\r/g, '').split('\n')) {
    let line = '';
    let w = 0;
    let lastSpace = -1;
    for (const ch of para) {
      const cw = wide(ch) ? size : size * 0.56;
      if (w + cw > maxPx && line) {
        if (lastSpace > 0 && !wide(ch)) {
          out.push(line.slice(0, lastSpace));
          line = line.slice(lastSpace + 1);
        } else {
          out.push(line);
          line = '';
        }
        w = [...line].reduce((a, c) => a + (wide(c) ? size : size * 0.56), 0);
        lastSpace = -1;
      }
      if (ch === ' ') lastSpace = line.length;
      line += ch;
      w += cw;
    }
    out.push(line);
  }
  return out.map((l) => l.trim()).filter(Boolean);
}
// ---------- 监控风格 ----------
/** "18:42:05" → 一天里的秒数；不合法返回 null */
function hmsSec(t) {
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(t || '').trim());
  if (!m || +m[1] > 23 || +m[2] > 59 || +(m[3] || 0) > 59) return null;
  return +m[1] * 3600 + +m[2] * 60 + +(m[3] || 0);
}
/** 一行不换行的文字（监控画面角落的标签）；expand：打开 drawtext 的 %{...} 展开（跳秒的时间用） */
function labelFilter(ctx, text, x, y, size, { expand = false } = {}) {
  const tf = path.join(ctx.work, `t${ctx.n++}.txt`);
  fs.writeFileSync(tf, text);
  return `drawtext=fontfile=${filterPath(ctx.font)}:textfile=${filterPath(tf)}:expansion=${expand ? 'normal' : 'none'}:fontsize=${size}:fontcolor=white:borderw=${Math.max(1, Math.round(size / 15))}:bordercolor=black@0.75:x=${x}:y=${y}`;
}
/**
 * 监控画面：去色 / 夜视、颗粒、四周压暗，左上日期 + 逐秒走的时间，右上闪烁的 REC，左下摄像头名。
 * base：这段开始时监控上显示的时间（一天里的秒数）；night：红外夜视（黑白偏绿）
 */
function cctvFilters(ctx, cc, { base, night, cam }) {
  const { W, H } = ctx;
  const size = Math.round(Math.min(W, H) * 0.042);
  const pad = Math.round(size * 1.1);
  const out = night
    ? ['format=gray', 'format=rgb24', 'colorchannelmixer=rr=0.9:gg=1.0:bb=0.9', 'eq=contrast=0.9:brightness=0.01', 'noise=alls=24:allf=t']
    : ['eq=saturation=0.38:contrast=0.92:brightness=-0.02', 'noise=alls=15:allf=t'];
  out.push('vignette=PI/4.3');
  if (!ctx.font) return out;
  const date = String(cc.date || '').slice(0, 30);
  let x = pad;
  if (date) {
    out.push(labelFilter(ctx, date, pad, pad, size));
    x = `${pad}+${Math.round(size * ([...date].reduce((n, ch) => n + (wide(ch) ? 1 : 0.55), 0) + 0.8))}`;
  }
  out.push(labelFilter(ctx, `%{pts:gmtime:${Math.round(base)}:%H\\:%M\\:%S}`, x, pad, size, { expand: true }));
  out.push(labelFilter(ctx, 'REC', `w-${Math.round(size * 2.6 + pad)}`, pad, size));
  out.push(`drawbox=x=iw-${Math.round(size * 3.4 + pad)}:y=${Math.round(pad + size * 0.22)}:w=${Math.round(size * 0.6)}:h=${Math.round(size * 0.6)}:color=red@0.95:t=fill:enable='lt(mod(t,1),0.6)'`);
  const camName = String(cam || cc.cam || 'CAM-01').slice(0, 30) + (night ? '  [夜视]' : '');
  out.push(labelFilter(ctx, camName, pad, `h-${Math.round(pad + size * 1.2)}`, size));
  return out;
}

/**
 * 一段文字的 drawtext 滤镜（多行）。anchor：'top' 时 y 是第一行顶部，'bottom' 时 y 是最后一行底部。
 * enable：只在某个时间段显示，如 between(t,1,3)
 */
function textFilters(ctx, text, { size, y, anchor = 'bottom', color = 'white', box = true, maxWidth, enable }) {
  if (!ctx.font || !String(text || '').trim()) return [];
  const lines = wrap(text, maxWidth || ctx.W * 0.88, size);
  const lh = Math.round(size * 1.45);
  const top = anchor === 'top' ? y : y - lines.length * lh;
  return lines.map((line, i) => {
    const tf = path.join(ctx.work, `t${ctx.n++}.txt`);
    fs.writeFileSync(tf, line);
    const style = box
      ? `box=1:boxcolor=black@0.5:boxborderw=${Math.round(size * 0.3)}`
      : `borderw=${Math.max(2, Math.round(size / 11))}:bordercolor=black@0.8:shadowx=0:shadowy=${Math.max(1, Math.round(size / 18))}:shadowcolor=black@0.45`;
    return `drawtext=fontfile=${filterPath(ctx.font)}:textfile=${filterPath(tf)}:expansion=none:fontsize=${size}:fontcolor=${safeColor(color)}:${style}:x=(w-text_w)/2:y=${Math.round(top + i * lh + (lh - size) / 2)}${enable ? `:enable='${enable}'` : ''}`;
  });
}
const safeColor = (c) => (/^(#[0-9a-f]{6}|#[0-9a-f]{3}|[a-z]{3,20})(@[0-9.]+)?$/i.test(String(c || '')) ? String(c).replace(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i, '#$1$1$2$2$3$3') : 'white');

// ---------- SRT 字幕 ----------
function parseSrt(text) {
  const t = (s) => {
    const m = /(\d+):(\d+):(\d+)[,.](\d+)/.exec(s);
    return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, '0').slice(0, 3)) / 1000 : null;
  };
  const cues = [];
  for (const block of String(text).replace(/\r/g, '').split(/\n\s*\n/)) {
    const lines = block.split('\n').filter((l) => l.trim());
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, b] = lines[i].split('-->');
    const s = t(a);
    const e = t(b);
    const txt = lines.slice(i + 1).join('\n').trim();
    if (s !== null && e !== null && e > s && txt) cues.push({ start: s, end: e, text: txt });
  }
  return cues;
}

// atempo 每级只能 0.5～2（老版本 ffmpeg），超出就串几级
function atempo(speed) {
  const parts = [];
  let s = speed;
  while (s > 2) (parts.push('atempo=2'), (s /= 2));
  while (s < 0.5) (parts.push('atempo=0.5'), (s /= 0.5));
  if (Math.abs(s - 1) > 0.001) parts.push(`atempo=${s.toFixed(4)}`);
  return parts;
}

function resolveFile(root, p, what) {
  if (!p) throw new Error(`${what} 没填文件路径`);
  const abs = path.isAbsolute(p) ? p : path.join(root, p);
  if (!fs.existsSync(abs)) throw new Error(`${what} 文件不存在：${p}`);
  return abs;
}
function boxOf(b, W, H) {
  if (!b) return { x: 0, y: 0, w: W, h: H };
  const x = clamp(Math.round(num(b.x, 0)), 0, W - 2);
  const y = clamp(Math.round(num(b.y, 0)), 0, H - 2);
  return { x, y, w: even(clamp(num(b.w, W - x), 2, W - x)), h: even(clamp(num(b.h, H - y), 2, H - y)) };
}

/**
 * 剪辑。spec 见 main.js 里 video_edit 工具的说明。返回 { abs, duration, timeline, warnings }
 */
// 有的模型会把对象参数写成 JSON 字符串（"{\"text\": ...}"）：先还原，免得把 JSON 原文画到画面上
function unjson(v) {
  if (typeof v !== 'string' || !/^\s*[[{]/.test(v)) return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}
function normalizeSpec(spec) {
  const s = { ...spec };
  for (const k of ['title', 'box', 'subtitle_style', 'voiceover', 'music', 'clips', 'cctv']) s[k] = unjson(s[k]);
  if (Array.isArray(s.clips)) s.clips = s.clips.map((c) => { const o = { ...unjson(c) }; for (const k of ['crop', 'box', 'title', 'card']) o[k] = unjson(o[k]); return o; });
  if (s.cctv === true) s.cctv = {};
  if (s.cctv && typeof s.cctv === 'object' && s.cctv.nosignal && Array.isArray(s.clips) && !s.clips.some((c) => c.nosignal)) {
    // 「信号中断」放在最后一个画面片段后面、片尾字卡前面
    let k = s.clips.length;
    while (k > 0 && !s.clips[k - 1].src && s.clips[k - 1].card) k--;
    s.clips.splice(k, 0, { nosignal: true, duration: num(s.cctv.nosignal_duration, 1.6) });
  }
  return s;
}

async function render(spec, { ff, root, signal, onProgress } = {}) {
  if (!ff) throw new Error('no_ffmpeg');
  spec = normalizeSpec(spec);
  const clips = Array.isArray(spec.clips) ? spec.clips : [];
  if (!clips.length) throw new Error('clips 至少要有一个片段');
  if (clips.length > 200) throw new Error('片段太多了（最多 200 个）');
  const [W, H] = parseSize(spec.size);
  const out = path.resolve(root, spec.output || `videos/成片-${stamp()}.mp4`);
  if (!/\.mp4$/i.test(out)) throw new Error('output 要以 .mp4 结尾');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const work = fs.mkdtempSync(path.join(path.dirname(out), '.cut-'));
  const warnings = [];
  const font = (await canDrawText(ff)) ? subtitleFont() : '';
  const wantsText = spec.title || spec.cctv || clips.some((c) => c.subtitle || c.srt || c.title || c.card) || spec.voiceover?.srt;
  if (wantsText && !font) warnings.push('这台电脑的 ffmpeg 不能画字或找不到中文字体，标题和字幕这次没加上');
  const ctx = { W, H, work, font, n: 0 };
  const sub = spec.subtitle_style || {};
  const subSize = Math.round(num(sub.size, Math.min(W, H) * 0.05));
  const subY = Math.round(num(sub.y, H - H * 0.07)); // 字幕最后一行的底部
  const subColor = sub.color || 'white';
  const subBox = sub.style !== 'outline'; // outline：白字黑描边（短视频常见），默认半透明黑底
  const bgFile = spec.background && !/^#|^[a-z]+$/i.test(spec.background) ? resolveFile(root, spec.background, '背景图') : '';
  const bgColor = bgFile ? '' : spec.background === 'blur' ? '#111111' : safeColor(spec.background || 'black');
  const titleOf = (c) => {
    const t = c.title !== undefined ? c.title : spec.title;
    if (!t) return null;
    return typeof t === 'string' ? { text: t } : t;
  };
  const defBox = spec.box ? boxOf(spec.box, W, H) : null;
  const cc = spec.cctv && typeof spec.cctv === 'object' ? spec.cctv : null;
  let cctvClock = cc ? hmsSec(cc.time) ?? 20 * 3600 : 0; // 监控上的时间：每段接着上一段往下走，片段可以用 cctv_time 跳到别的时刻
  const gTrans = spec.transition === 'fade' ? 'fade' : 'none';

  try {
    const segs = [];
    const timeline = [];
    let at = 0;
    for (let i = 0; i < clips.length; i++) {
      const c = clips[i] || {};
      const label = `第 ${i + 1} 个片段`;
      // 文字卡片（片头、片尾字卡）：没有素材，只有背景和大字
      const card = c.nosignal ? { text: '信号中断', sub: 'NO SIGNAL', bg: '#1b2430', noise: true, cam: c.cam || cc?.cam } : !c.src && c.card ? (typeof c.card === 'string' ? { text: c.card } : c.card) : null;
      const src = card ? null : resolveFile(root, c.src, label);
      const isImage = card ? false : IMAGE_EXT.has(path.extname(src).toLowerCase());
      const info = card ? { duration: null, audio: false } : await probe(ff, src);
      if (!card && !isImage && !info.duration) throw new Error(`${label} 读不出时长，可能不是视频文件：${c.src}`);
      let speed = clamp(num(c.speed, 1), 0.25, 16);
      let start = 0;
      let raw = 0;
      if (!card && !isImage) {
        start = clamp(num(c.start, 0), 0, info.duration);
        const end = clamp(num(c.end, info.duration), 0, info.duration);
        if (end - start < 0.05) throw new Error(`${label} 的 start/end 不对：start=${c.start} end=${c.end}，素材只有 ${info.duration.toFixed(2)} 秒`);
        raw = end - start;
      }
      let voice = null;
      if (c.voice) {
        const vabs = resolveFile(root, c.voice, `${label} 的配音`);
        const vi = await probe(ff, vabs);
        if (!vi.duration) throw new Error(`${label} 的配音读不出时长：${c.voice}`);
        voice = { abs: vabs, dur: vi.duration, delay: clamp(num(c.voice_delay, 0.15), 0, 10) };
      }
      // 时长：图片默认 3 秒、文字卡片 2.5 秒；视频 = 截取长度 / 速度；有配音时至少盖住配音（fit=speed 时改速度让画面正好和配音一样长）
      let D;
      if (card || isImage) D = num(c.duration, voice ? voice.dur + voice.delay + 0.35 : card ? 2.5 : 3);
      else {
        if (voice && c.fit === 'speed') speed = clamp(raw / (voice.dur + voice.delay + 0.2), 0.25, 16);
        D = raw / speed;
        if (c.duration !== undefined) D = num(c.duration, D);
        else if (voice) D = Math.max(D, voice.dur + voice.delay + 0.35);
      }
      D = clamp(D, 0.2, 3600);
      const box = c.box ? boxOf(c.box, W, H) : defBox || boxOf(null, W, H);
      const fit = c.fit === 'cover' ? 'cover' : 'contain';
      const blur = !card && (c.background ?? spec.background) === 'blur';
      // 画面动效：图片慢慢推近 / 拉远 / 平移，免得静止的图看着呆；auto 时图片按顺序轮换几种，视频不动
      const MOTIONS = ['zoom_in', 'pan_right', 'zoom_out', 'pan_left'];
      let motion = c.motion ?? spec.motion ?? 'none';
      if (motion === 'auto') motion = isImage ? MOTIONS[i % MOTIONS.length] : 'none';
      if (!['zoom_in', 'zoom_out', 'pan_left', 'pan_right', 'pan_up', 'pan_down'].includes(motion)) motion = 'none';

      const args = ['-y'];
      // 0：背景
      if (bgFile) args.push('-loop', '1', '-framerate', String(FPS), '-t', D.toFixed(3), '-i', bgFile);
      else args.push('-f', 'lavfi', '-i', `color=c=${card?.bg ? safeColor(card.bg) : bgColor}:s=${W}x${H}:r=${FPS}:d=${D.toFixed(3)}`);
      // 1：素材（文字卡片没有）
      if (!card) {
        if (isImage) args.push('-loop', '1', '-framerate', String(FPS), '-t', D.toFixed(3), '-i', src);
        else args.push('-ss', start.toFixed(3), '-t', raw.toFixed(3), '-i', src);
      }
      // 配音（可选）；最后：静音垫底，保证每段都有同样长度的音轨
      const voiceIdx = card ? 1 : 2;
      if (voice) args.push('-i', voice.abs);
      const silentIdx = voiceIdx + (voice ? 1 : 0);
      args.push('-f', 'lavfi', '-t', D.toFixed(3), '-i', 'anullsrc=r=44100:cl=stereo');

      const v = [];
      v.push(bgFile ? `[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1,fps=${FPS}[base]` : `[0:v]setsar=1,fps=${FPS}[base]`);
      let post;
      if (card) {
        v.push('[base]null[bg]');
        post = [];
        const big = Math.round(num(card.size, Math.min(W, H) * 0.085));
        const small = Math.round(Math.min(W, H) * 0.042);
        post.push(...textFilters(ctx, card.text || '', { size: big, y: Math.round(H * 0.5), anchor: 'bottom', color: card.color || 'white', box: false }));
        if (card.sub) post.push(...textFilters(ctx, card.sub, { size: small, y: Math.round(H * 0.5 + small * 0.9), anchor: 'top', color: card.sub_color || '#d4d4d8', box: false }));
        if (card.noise) post.unshift('noise=alls=40:allf=t');
        if (c.nosignal && ctx.font) post.push(labelFilter(ctx, String(card.cam || 'CAM-01').slice(0, 30), Math.round(Math.min(W, H) * 0.046), `h-${Math.round(Math.min(W, H) * 0.096)}`, Math.round(Math.min(W, H) * 0.042)));
        v.push(`[bg]${['format=yuv420p', ...post].join(',')}[pre]`);
        post = [];
      } else {
        // 素材：裁切、变速、补帧到足够长
        const pre = [];
        let sw = info.width || 1280;
        let sh = info.height || 720;
        if (c.crop) {
          const cw = Math.max(2, Math.round(num(c.crop.w, 0)));
          const ch = Math.max(2, Math.round(num(c.crop.h, 0)));
          if (!c.crop.w || !c.crop.h) throw new Error(`${label} 的 crop 要有 x、y、w、h（素材像素）`);
          pre.push(`crop=${cw}:${ch}:${Math.max(0, Math.round(num(c.crop.x, 0)))}:${Math.max(0, Math.round(num(c.crop.y, 0)))}`);
          sw = cw;
          sh = ch;
        }
        if (!isImage) pre.push(`setpts=(PTS-STARTPTS)/${speed.toFixed(4)}`);
        pre.push(`fps=${FPS}`, 'setsar=1', `tpad=stop_mode=clone:stop_duration=${(D + 1).toFixed(3)}`);
        v.push(`[1:v]${pre.join(',')}${blur ? ',split=2[src][srcb]' : '[src]'}`);
        // 模糊背景：同一画面铺满、虚化、压暗，竖版里放横版素材时上下不再是黑边
        if (blur) v.push(`[srcb]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},boxblur=28:2,eq=brightness=-0.10:saturation=0.85,setsar=1[bgb]`, `[base][bgb]overlay=0:0:shortest=1[bg]`);
        else v.push('[base]null[bg]');
        // 前景放进框里的大小：铺满（cover）就是框的大小，完整显示（contain）按比例算
        let fw;
        let fh;
        if (fit === 'cover') (fw = box.w), (fh = box.h);
        else {
          const k = Math.min(box.w / sw, box.h / sh);
          fw = even(sw * k);
          fh = even(sh * k);
        }
        const fg = [];
        if (motion === 'none') {
          if (fit === 'cover') fg.push(`scale=${fw}:${fh}:force_original_aspect_ratio=increase`, `crop=${fw}:${fh}`);
          else fg.push(`scale=${fw}:${fh}`);
        } else {
          // 先放大 2 倍再用 zoompan 取景（直接在原尺寸上缩放，画面会一抖一抖）
          const N = Math.max(1, Math.round(D * FPS));
          const A = 0.12;
          const cx = 'iw/2-(iw/zoom/2)';
          const cy = 'ih/2-(ih/zoom/2)';
          const zp = {
            zoom_in: [`1+${A}*on/${N}`, cx, cy],
            zoom_out: [`${1 + A}-${A}*on/${N}`, cx, cy],
            pan_right: [`${1 + A}`, `(iw-iw/zoom)*on/${N}`, cy],
            pan_left: [`${1 + A}`, `(iw-iw/zoom)*(1-on/${N})`, cy],
            pan_down: [`${1 + A}`, cx, `(ih-ih/zoom)*on/${N}`],
            pan_up: [`${1 + A}`, cx, `(ih-ih/zoom)*(1-on/${N})`],
          }[motion];
          fg.push(`scale=${fw * 2}:${fh * 2}:force_original_aspect_ratio=increase`, `crop=${fw * 2}:${fh * 2}`, `zoompan=z='${zp[0]}':x='${zp[1]}':y='${zp[2]}':d=1:s=${fw}x${fh}:fps=${FPS}`);
        }
        fg.push('setsar=1');
        v.push(`[src]${fg.join(',')}[fg]`);
        post = [`overlay=x=${box.x}+(${box.w}-overlay_w)/2:y=${box.y}+(${box.h}-overlay_h)/2:eof_action=repeat`];
        if (cc) {
          const jump = hmsSec(c.cctv_time);
          if (jump !== null) cctvClock = jump;
          const hour = Math.floor(cctvClock / 3600) % 24;
          const night = c.night ?? (cc.night === 'auto' || cc.night === undefined ? hour >= 22 || hour < 6 : !!cc.night);
          post.push(...cctvFilters(ctx, cc, { base: cctvClock, night, cam: c.cam }));
        }
      }
      if (cc) cctvClock += D;
      const tt = titleOf(c);
      if (tt && !card) post.push(...textFilters(ctx, tt.text, { size: Math.round(num(tt.size, Math.min(W, H) * 0.065)), y: Math.round(num(tt.y, H * 0.05)), anchor: 'top', color: tt.color || 'white', box: false }));
      if (c.subtitle) post.push(...textFilters(ctx, c.subtitle, { size: subSize, y: subY, color: subColor, box: subBox }));
      if (c.srt) {
        const cues = parseSrt(fs.readFileSync(resolveFile(root, c.srt, `${label} 的字幕`), 'utf8'));
        const off = voice ? voice.delay : 0;
        for (const q of cues) post.push(...textFilters(ctx, q.text, { size: subSize, y: subY, color: subColor, box: subBox, enable: `between(t,${(q.start + off).toFixed(2)},${(q.end + off).toFixed(2)})` }));
      }
      const trans = c.transition || gTrans;
      const fd = Math.min(0.35, D / 4);
      if (trans === 'fade') post.push(`fade=t=in:st=0:d=${fd.toFixed(2)}`, `fade=t=out:st=${(D - fd).toFixed(3)}:d=${fd.toFixed(2)}`);
      post.push('format=yuv420p');
      v.push(card ? `[pre]${post.join(',')}[v]` : `[bg][fg]${post.join(',')}[v]`);

      // 声音：素材原声（没静音、有声音时）+ 配音 + 静音垫底
      const a = [];
      const mixIn = [];
      const norm = 'aformat=sample_rates=44100:channel_layouts=stereo';
      if (!card && !isImage && info.audio && !c.mute) {
        a.push(`[1:a]asetpts=PTS-STARTPTS,${[...atempo(speed), ...(cc ? ['highpass=f=300', 'lowpass=f=3400'] : []), `volume=${clamp(num(c.volume, cc ? 0.7 : 1), 0, 4)}`, norm].join(',')}[a1]`);
        mixIn.push('[a1]');
      }
      if (voice) {
        const ms = Math.round(voice.delay * 1000);
        a.push(`[${voiceIdx}:a]${[norm, `volume=${clamp(num(c.voice_volume, 1), 0, 4)}`, ...(ms ? [`adelay=${ms}|${ms}`] : [])].join(',')}[a2]`);
        mixIn.push('[a2]');
      }
      a.push(`[${silentIdx}:a]${norm}[a0]`);
      mixIn.push('[a0]');
      const fadeA = trans === 'fade' ? `,afade=t=in:st=0:d=${fd.toFixed(2)},afade=t=out:st=${(D - fd).toFixed(3)}:d=${fd.toFixed(2)}` : '';
      const mix = (n) => (mixIn.length > 1 ? `${mixIn.join('')}amix=inputs=${mixIn.length}:duration=longest${n ? ':normalize=0' : ''}${fadeA}[a]` : `[a0]anull${fadeA}[a]`);
      const seg = path.join(work, `seg${String(i).padStart(3, '0')}.mp4`);
      const run = (n) =>
        runFfmpeg(ff, [...args, '-filter_complex', [...v, ...a, mix(n)].join(';'), '-map', '[v]', '-map', '[a]', '-t', D.toFixed(3), '-r', String(FPS), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '44100', '-ac', '2', seg], null, signal);
      try {
        await run(true);
      } catch (e) {
        if (e.name === 'AbortError' || !/normalize/i.test(e.message)) throw new Error(`${label} 渲染失败：${e.message}`);
        await run(false);
      }
      segs.push(seg);
      timeline.push({ clip: i + 1, at: +at.toFixed(2), duration: +D.toFixed(2), src: card ? `[card] ${card.text || ''}` : c.src, ...(voice ? { voice: +voice.dur.toFixed(2) } : {}), ...(card || isImage ? {} : { from: +start.toFixed(2), to: +(start + raw).toFixed(2), speed: +speed.toFixed(2) }) });
      at += D;
      onProgress?.(Math.round(((i + 1) / (clips.length + 1)) * 100));
    }

    // 拼接 + 整片配音 / 字幕 / 背景音乐
    const list = path.join(work, 'list.txt');
    fs.writeFileSync(list, segs.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'));
    let total = at;
    const args = ['-y', '-f', 'concat', '-safe', '0', '-i', list];
    const vf = [];
    const af = ['[0:a]aformat=sample_rates=44100:channel_layouts=stereo[x0]'];
    const mixIn = ['[x0]'];
    let idx = 1;
    const vo = spec.voiceover;
    if (vo?.src) {
      const vabs = resolveFile(root, vo.src, '整片配音');
      const vi = await probe(ff, vabs);
      const delay = clamp(num(vo.delay, 0), 0, 3600);
      const end = delay + (vi.duration || 0);
      if (end > total + 0.05) {
        warnings.push(`整片配音到 ${end.toFixed(1)} 秒才结束，画面只有 ${total.toFixed(1)} 秒：已把最后一帧延长 ${(end - total).toFixed(1)} 秒。更好的做法是加长画面片段`);
        vf.push(`tpad=stop_mode=clone:stop_duration=${(end - total + 0.3).toFixed(3)}`);
        total = end + 0.3;
      }
      args.push('-i', vabs);
      const ms = Math.round(delay * 1000);
      af.push(`[${idx}:a]aformat=sample_rates=44100:channel_layouts=stereo,volume=${clamp(num(vo.volume, 1), 0, 4)}${ms ? `,adelay=${ms}|${ms}` : ''}[x${idx}]`);
      mixIn.push(`[x${idx}]`);
      idx++;
      if (vo.srt) {
        const cues = parseSrt(fs.readFileSync(resolveFile(root, vo.srt, '整片字幕'), 'utf8'));
        for (const q of cues) vf.push(...textFilters(ctx, q.text, { size: subSize, y: subY, color: subColor, enable: `between(t,${(q.start + delay).toFixed(2)},${(q.end + delay).toFixed(2)})` }));
      }
    }
    const mu = typeof spec.music === 'string' ? { src: spec.music } : spec.music;
    if (mu?.src) {
      const mabs = resolveFile(root, mu.src, '背景音乐');
      args.push('-stream_loop', '-1', '-i', mabs);
      const vol = clamp(num(mu.volume, 0.25), 0, 2);
      const m = `[${idx}:a]aformat=sample_rates=44100:channel_layouts=stereo,volume=${vol},afade=t=out:st=${Math.max(0, total - 2).toFixed(2)}:d=2`;
      // 有人声（配音）时音乐自动让一让：说话时压低，停下来再回来
      const duck = mu.duck !== false && clips.some((c) => c.voice);
      if (duck) {
        af[0] = af[0].replace(/\[x0\]$/, ',asplit=2[x0][key]');
        af.push(`${m}[mraw]`, `[mraw][key]sidechaincompress=threshold=0.02:ratio=8:attack=20:release=400[x${idx}]`);
      } else af.push(`${m}[x${idx}]`);
      mixIn.push(`[x${idx}]`);
      idx++;
    }
    const vChain = vf.length ? `[0:v]${vf.join(',')},format=yuv420p[v]` : '[0:v]format=yuv420p[v]';
    const aChain = (n) => (mixIn.length > 1 ? `${af.join(';')};${mixIn.join('')}amix=inputs=${mixIn.length}:duration=first${n ? ':normalize=0' : ''},apad[a]` : `${af.join(';')};[x0]apad[a]`);
    const fin = (n) =>
      runFfmpeg(ff, [...args, '-filter_complex', `${vChain};${aChain(n)}`, '-map', '[v]', '-map', '[a]', '-t', total.toFixed(3), '-r', String(FPS), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', cc ? '24' : '20', ...(cc ? ['-maxrate', `${Math.round((W * H) / 300000)}M`, '-bufsize', `${Math.round((W * H) / 150000)}M`] : []), '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '44100', '-ac', '2', '-movflags', '+faststart', out], null, signal);
    try {
      await fin(true);
    } catch (e) {
      if (e.name === 'AbortError' || !/normalize/i.test(e.message)) throw new Error(`合成成片失败：${e.message}`);
      await fin(false);
    }
    onProgress?.(100);
    const info = await probe(ff, out);
    return { abs: out, duration: info.duration || total, width: W, height: H, timeline, warnings };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

/** 找黑屏、没声音、画面不动的时间段 */
async function detect(ff, file, { start = 0, dur, audio, freeze = true, signal } = {}) {
  // 最后再挑出「画面明显变了」的帧（场景变化），给看不了图的模型当文字线索
  const vf = [`blackdetect=d=0.8:pix_th=0.08`, ...(freeze ? ['freezedetect=n=0.002:d=4'] : []), "select='gt(scene,0.006)'", 'showinfo'].join(',');
  const args = ['-ss', String(start), ...(dur ? ['-t', String(dur)] : []), '-i', file, '-vf', vf, ...(audio ? ['-af', 'silencedetect=n=-45dB:d=2'] : ['-an']), '-f', 'null', '-'];
  let log = '';
  try {
    await runFfmpeg(ff, args, (l) => (log += l), signal);
  } catch (e) {
    if (e.name === 'AbortError') throw e;
  }
  const r = (re) => [...log.matchAll(re)];
  const black = r(/black_start:([\d.]+)\s+black_end:([\d.]+)/g).map((m) => [Number(m[1]) + start, Number(m[2]) + start]);
  const pair = (a, b) => {
    const s = r(a).map((m) => Number(m[1]) + start);
    const e = r(b).map((m) => Number(m[1]) + start);
    return s.map((x, i) => [x, e[i] ?? start + (dur || 0)]);
  };
  // 画面变化的时间点：0.6 秒内的多次变化算一次（滚动、打字会连续变化），最多 40 个
  const changes = [];
  for (const m of r(/pts_time:([\d.]+)/g)) {
    const t = Number(m[1]) + start;
    if (!changes.length || t - changes[changes.length - 1].end > 0.6) changes.push({ start: t, end: t });
    else changes[changes.length - 1].end = t;
  }
  return {
    changes: changes.slice(0, 40).map((c) => [c.start, c.end]),
    black,
    silence: audio ? pair(/silence_start:\s*([\d.]+)/g, /silence_end:\s*([\d.]+)/g) : [],
    freeze: freeze ? pair(/freeze_start:\s*([\d.]+)/g, /freeze_end:\s*([\d.]+)/g) : [],
  };
}

/**
 * 检查视频：抽 count 帧拼成一张缩略图（每格标时间），再找黑屏 / 没声音 / 画面不动的时间段。
 * 返回 { info, sheet（图片路径）, times, black, silence, freeze }
 */
async function inspect(file, { ff, sheetPath, start, end, count = 12, signal } = {}) {
  if (!ff) throw new Error('no_ffmpeg');
  const info = await probe(ff, file);
  if (!info.duration) throw new Error('读不出视频时长，可能不是视频文件');
  const a = clamp(num(start, 0), 0, info.duration);
  const b = clamp(num(end, info.duration), a + 0.1, info.duration);
  const n = clamp(Math.round(num(count, 12)), 2, 30);
  const cols = n <= 4 ? n : n <= 9 ? 3 : n <= 16 ? 4 : 5;
  const rows = Math.ceil(n / cols);
  const portrait = (info.height || 9) > (info.width || 16);
  const tw = even(Math.min(portrait ? 300 : 480, 1800 / cols));
  const work = fs.mkdtempSync(path.join(path.dirname(sheetPath), '.sheet-'));
  try {
    const font = (await canDrawText(ff)) ? subtitleFont() : '';
    const times = [];
    for (let k = 0; k < n; k++) times.push(+(a + ((k + 0.5) * (b - a)) / n).toFixed(2));
    for (let k = 0; k < n; k++) {
      const label = path.join(work, `l${k}.txt`);
      fs.writeFileSync(label, `${times[k].toFixed(1)}s`);
      const fs_ = Math.max(14, Math.round(tw / 12));
      const vf = [`scale=${tw}:-2`, ...(font ? [`drawtext=fontfile=${filterPath(font)}:textfile=${filterPath(label)}:expansion=none:fontsize=${fs_}:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=4:x=6:y=6`] : [])];
      await runFfmpeg(ff, ['-y', '-ss', String(times[k]), '-i', file, '-frames:v', '1', '-vf', vf.join(','), '-q:v', '3', path.join(work, `f${String(k).padStart(3, '0')}.jpg`)], null, signal).catch((e) => {
        if (e.name === 'AbortError') throw e;
      });
    }
    // 个别帧抽失败（比如最后一帧）：用前一帧补上，免得拼图错位
    for (let k = 0; k < n; k++) {
      const f = path.join(work, `f${String(k).padStart(3, '0')}.jpg`);
      if (!fs.existsSync(f)) {
        const prev = path.join(work, `f${String(Math.max(0, k - 1)).padStart(3, '0')}.jpg`);
        if (fs.existsSync(prev)) fs.copyFileSync(prev, f);
      }
    }
    if (!fs.existsSync(path.join(work, 'f000.jpg'))) throw new Error('抽不出画面');
    fs.mkdirSync(path.dirname(sheetPath), { recursive: true });
    await runFfmpeg(ff, ['-y', '-framerate', '1', '-i', path.join(work, 'f%03d.jpg'), '-vf', `tile=${cols}x${rows}:padding=6:margin=6:color=white`, '-frames:v', '1', '-q:v', '3', sheetPath], null, signal);
    const found = await detect(ff, file, { start: a, dur: b - a, audio: info.audio, signal });
    return { info, sheet: sheetPath, times, range: [a, b], ...found };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

const stamp = () => new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
const fmtRanges = (list, max = 12) => list.slice(0, max).map(([s, e]) => `${s.toFixed(1)}–${e.toFixed(1)}s`).join('，') + (list.length > max ? ` 等 ${list.length} 处` : '');

module.exports = { normalizeSpec, render, inspect, probe, parseSize, parseSrt, wrap, fmtRanges, SIZES };
