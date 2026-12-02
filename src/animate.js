// 让图片动起来之后的格式转换：视频 → GIF 动图 / 实况照片（Live Photo）。都在本机用 ffmpeg 做，不花额度。
//   GIF：先算调色板再上色（颜色比直接转好很多），超过 5 MB 就缩小尺寸 / 降帧率再转（微信表情、聊天发送有大小限制）
//   实况照片：一张 JPEG + 一段 3 秒以内的 MOV，两边写同一个配对编号（只在 macOS 上能生成，见 livephoto.jxa.js）
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const GIF_MAX = 5 * 1024 * 1024;
const LIVE_MAX_SEC = 3;

function run(bin, args, timeout = 180000) {
  return new Promise((resolve, reject) =>
    execFile(bin, args, { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (e, out, err) => (e ? reject(new Error(String(err || e.message).trim().split('\n').slice(-3).join(' '))) : resolve(String(out))))
  );
}
/** 视频时长（秒），读不到返回 0 */
function duration(ff, src) {
  // ffmpeg -i 只给输入不给输出会以错误退出，时长在完整的 stderr 里（run() 只留最后几行，这里自己读）
  return new Promise((resolve) =>
    execFile(ff, ['-hide_banner', '-i', src], { timeout: 30000, windowsHide: true }, (_e, _out, err) => {
      const m = /Duration: (\d+):(\d+):([\d.]+)/.exec(String(err || ''));
      resolve(m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : 0);
    })
  );
}

/** 视频 → GIF。返回 { path, bytes, width, fps } */
async function toGif(ff, src, dst) {
  const tries = [
    [480, 12],
    [400, 10],
    [320, 10],
    [240, 8],
  ];
  let last = null;
  for (const [w, fps] of tries) {
    const vf = `fps=${fps},scale='min(${w},iw)':-2:flags=lanczos,split[a][b];[a]palettegen=max_colors=192:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`;
    const tmp = dst + '.tmp.gif';
    await run(ff, ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-filter_complex', vf, '-loop', '0', tmp]);
    const bytes = fs.statSync(tmp).size;
    fs.renameSync(tmp, dst);
    last = { path: dst, bytes, width: w, fps };
    if (bytes <= GIF_MAX) return last;
  }
  return last; // 最小的设置也超过 5 MB：照样给（极少见，长视频才会）
}

const liveSupported = () => process.platform === 'darwin';

/**
 * 视频 → 实况照片：在 dir 里生成 <base>.JPG 和 <base>.MOV（同名，照片 App 导入时也按名字配对）。
 * scriptSrc：livephoto.jxa.js 的内容（打包后在 asar 里，osascript 读不到，先写到临时目录）
 */
async function toLivePhoto(ff, src, dir, base, scriptSrc) {
  if (!liveSupported()) throw new Error('live_photo_mac_only');
  fs.mkdirSync(dir, { recursive: true });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-live-'));
  try {
    const dur = Math.min(LIVE_MAX_SEC, (await duration(ff, src)) || LIVE_MAX_SEC);
    // 统一成 H.264（iPhone 认的格式），最多 3 秒；不要声音（AI 视频的环境音意义不大，也省得对不齐）
    const mov = path.join(work, 'in.mov');
    await run(ff, ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-t', String(dur), '-an', '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', mov]);
    const stillSec = Math.max(0, dur / 2);
    const still = path.join(work, 'still.jpg');
    await run(ff, ['-hide_banner', '-loglevel', 'error', '-y', '-ss', stillSec.toFixed(3), '-i', mov, '-frames:v', '1', '-q:v', '2', still]);
    const script = path.join(work, 'livephoto.js');
    fs.writeFileSync(script, scriptSrc);
    const id = crypto.randomUUID().toUpperCase();
    const jpg = path.join(dir, base + '.JPG');
    const out = path.join(dir, base + '.MOV');
    await run('/usr/bin/osascript', ['-l', 'JavaScript', script, mov, still, jpg, out, id, stillSec.toFixed(3)], 120000);
    if (!fs.existsSync(jpg) || !fs.existsSync(out)) throw new Error('live photo not created');
    return { jpg, mov: out, id, seconds: dur };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

module.exports = { toGif, toLivePhoto, liveSupported, duration, GIF_MAX, LIVE_MAX_SEC };
