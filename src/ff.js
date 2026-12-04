// ffmpeg 小工具：画布合成、录屏、剪辑共用
const fs = require('fs');
const { spawn } = require('child_process');

function runFfmpeg(ff, args, onLine, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    const c = spawn(ff, ['-hide_banner', '-nostdin', ...args], { windowsHide: true });
    let err = '';
    const kill = () => c.kill('SIGKILL');
    signal?.addEventListener('abort', kill, { once: true });
    c.stderr.on('data', (d) => {
      err = (err + d.toString()).slice(-8000);
      onLine?.(d.toString());
    });
    c.on('error', reject);
    c.on('close', (code) => {
      signal?.removeEventListener('abort', kill);
      if (signal?.aborted) return reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      code === 0 ? resolve(err) : reject(new Error(err.split('\n').filter(Boolean).slice(-3).join(' ') || 'ffmpeg ' + code));
    });
  });
}
function hasAudio(ff, file) {
  return new Promise((resolve) => {
    const c = spawn(ff, ['-hide_banner', '-i', file], { windowsHide: true });
    let err = '';
    c.stderr.on('data', (d) => (err += d.toString()));
    c.on('close', () => resolve(/Stream #.*Audio:/.test(err)));
    c.on('error', () => resolve(false));
  });
}
/** 片段时长（秒）：从 ffmpeg 的输出里读 Duration；读不到返回 null */
function mediaDuration(ff, file) {
  return new Promise((resolve) => {
    const c = spawn(ff, ['-hide_banner', '-i', file], { windowsHide: true });
    let err = '';
    c.stderr.on('data', (d) => (err += d.toString()));
    c.on('close', () => {
      const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err);
      resolve(m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null);
    });
    c.on('error', () => resolve(null));
  });
}
/** 这个 ffmpeg 能不能画字（drawtext 要 libfreetype，有的系统自带 ffmpeg 没编进去） */
let drawtextOk = null;
function canDrawText(ff) {
  if (drawtextOk !== null) return Promise.resolve(drawtextOk);
  return new Promise((resolve) => {
    const c = spawn(ff, ['-hide_banner', '-filters'], { windowsHide: true });
    let out = '';
    c.stdout.on('data', (d) => (out += d.toString()));
    c.on('close', () => resolve((drawtextOk = /\sdrawtext\s/.test(out))));
    c.on('error', () => resolve((drawtextOk = false)));
  });
}
/** 字幕用的中文字体：按系统找一个自带的 */
function subtitleFont() {
  const cands =
    process.platform === 'win32'
      ? ['C:\\Windows\\Fonts\\msyh.ttc', 'C:\\Windows\\Fonts\\msyhbd.ttc', 'C:\\Windows\\Fonts\\simhei.ttf', 'C:\\Windows\\Fonts\\simsun.ttc']
      : process.platform === 'darwin'
        ? ['/System/Library/Fonts/STHeiti Medium.ttc', '/System/Library/Fonts/Hiragino Sans GB.ttc', '/System/Library/Fonts/PingFang.ttc', '/Library/Fonts/Arial Unicode.ttf']
        : ['/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc', '/usr/share/fonts/truetype/wqy/wqy-microhei.ttc'];
  return cands.find((f) => fs.existsSync(f)) || '';
}
/** 放进 ffmpeg 滤镜参数里的文件路径：反斜杠换成斜杠，冒号和单引号转义（Windows 的盘符 C: 也要转） */
const filterPath = (p) => "'" + String(p).replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'") + "'";

module.exports = { runFfmpeg, hasAudio, mediaDuration, canDrawText, subtitleFont, filterPath };
