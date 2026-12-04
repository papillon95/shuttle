// 剪辑 / 检查成片的测试：node scripts/test-video.mjs（需要 ffmpeg：环境变量 FFMPEG，或 PATH 里有）
// 用 ffmpeg 现做素材（测试图案录屏、图片、配音、字幕、音乐），剪一个竖版成片，再检查时长、尺寸、缩略图和检测结果
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const ve = require('../src/videoedit.js');
// 找 ffmpeg：环境变量 FFMPEG → Shuttle 装的 → PATH 里的；都没有就跳过（不影响提交）
const findFf = () => {
  const cands = [process.env.FFMPEG, path.join(os.homedir(), '.shuttle-runtimes', 'ffmpeg', 'ffmpeg'), ...['.shuttle-test1-profile', '.shuttle-admin-profile'].map((p) => path.join(os.homedir(), p, 'runtimes', 'ffmpeg', 'ffmpeg'))].filter(Boolean);
  for (const c of cands) if (fs.existsSync(c)) return c;
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return 'ffmpeg';
  } catch {
    return null;
  }
};
const ff = findFf();
if (!ff) {
  console.log('没有找到 ffmpeg，跳过剪辑测试');
  process.exit(0);
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-video-'));
const run = (args) => execFileSync(ff, ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
let fails = 0;
const ok = (cond, msg) => {
  console.log((cond ? '✓ ' : '✗ ') + msg);
  if (!cond) fails++;
};
const near = (a, b, tol = 0.25) => Math.abs(a - b) <= tol;

// 素材
run(['-f', 'lavfi', '-i', 'testsrc2=s=1920x1200:r=30:d=10', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(dir, 'rec.mp4')]);
run(['-f', 'lavfi', '-i', 'testsrc=s=800x600:d=1', '-frames:v', '1', path.join(dir, 'pic.png')]);
run(['-f', 'lavfi', '-i', 'sine=f=440:d=4', path.join(dir, 'vo.mp3')]);
run(['-f', 'lavfi', '-i', 'sine=f=220:d=3', path.join(dir, 'music.mp3')]);
run(['-f', 'lavfi', '-i', 'sine=f=330:d=12', path.join(dir, 'long.mp3')]);
fs.writeFileSync(path.join(dir, 'vo.srt'), '1\n00:00:00,000 --> 00:00:02,000\n第一句字幕\n\n2\n00:00:02,000 --> 00:00:04,000\n第二句字幕，比较长一些，看看会不会自动换行显示在画面下方\n');

// 小工具
ok(ve.parseSize('9:16').join('x') === '1080x1920', 'parseSize 9:16');
ok(ve.parseSize('1281x721').join('x') === '1282x722', 'parseSize 取偶数');
ok(ve.parseSrt(fs.readFileSync(path.join(dir, 'vo.srt'), 'utf8')).length === 2, 'parseSrt 两句');
ok(ve.wrap('一二三四五六七八九十', 100, 20).length === 2, 'wrap 中文按宽度换行');
ok(ve.wrap('hello world foo bar', 60, 20).every((l) => !l.startsWith(' ')), 'wrap 英文在空格处换行');

const ns = ve.normalizeSpec({ title: '{"text":"标题","y":100}', clips: '[{"src":"a.mp4","crop":"{\\"x\\":1,\\"y\\":2,\\"w\\":3,\\"h\\":4}"}]' });
ok(ns.title.text === '标题' && ns.clips[0].crop.w === 3, '参数写成 JSON 字符串也能认');
ok(ve.normalizeSpec({ title: '普通标题' }).title === '普通标题', '普通文字标题不变');

// 1. 竖版：录屏截一段、裁切、放进框里，2 倍速；图片 + 配音 + 字幕；整体标题、淡入淡出、背景音乐
const t0 = Date.now();
const r = await ve.render(
  {
    output: 'out/cut.mp4',
    size: '9:16',
    background: '#1b1f2a',
    title: { text: 'AI 程序员的一天' },
    transition: 'fade',
    box: { x: 0, y: 285, w: 1080, h: 1350 },
    clips: [
      { src: 'rec.mp4', start: 1, end: 5, crop: { x: 320, y: 0, w: 1600, h: 1200 }, speed: 2, subtitle: '先问 AI 今天有哪些任务' },
      { src: 'pic.png', voice: 'vo.mp3', srt: 'vo.srt', fit: 'cover' },
      { src: 'rec.mp4', start: 6, end: 9, duration: 1.5, title: '' },
    ],
    music: { src: 'music.mp3', volume: 0.2 },
  },
  { ff, root: dir },
);
console.log(`  渲染 ${(Date.now() - t0) / 1000}s`, JSON.stringify(r.timeline), r.warnings);
const info = await ve.probe(ff, r.abs);
ok(info.width === 1080 && info.height === 1920, `尺寸 1080x1920（${info.width}x${info.height}）`);
// 片段 1：4 秒 / 2 倍速 = 2 秒；片段 2：配音 4 秒 + 0.15 + 0.3 = 4.45；片段 3：强制 1.5 秒
ok(near(r.timeline[0].duration, 2) && near(r.timeline[1].duration, 4.45) && near(r.timeline[2].duration, 1.5), '各片段时长对');
ok(near(info.duration, 7.95, 0.3), `总时长约 7.95 秒（${info.duration}）`);
ok(info.audio, '成片有音轨');
ok(r.warnings.length === 0, '没有警告');

// 2. 检查成片
const ins = await ve.inspect(r.abs, { ff, sheetPath: path.join(dir, 'out', 'sheet.jpg'), count: 8 });
ok(fs.existsSync(ins.sheet) && fs.statSync(ins.sheet).size > 5000, '缩略图生成了');
ok(ins.times.length === 8 && ins.times[0] > 0 && ins.times[7] < info.duration, '8 个抽帧时间点在范围内');
console.log('  black', ins.black, 'silence', ins.silence, 'freeze', ins.freeze);

// 3. 整片配音比画面长：自动延长最后一帧并提示
const r2 = await ve.render({ output: 'out/long.mp4', size: '16:9', clips: [{ src: 'rec.mp4', start: 0, end: 3 }], voiceover: { src: 'long.mp3', srt: 'vo.srt', delay: 0.5 } }, { ff, root: dir });
const i2 = await ve.probe(ff, r2.abs);
ok(r2.warnings.length === 1 && near(i2.duration, 12.8, 0.4), `配音更长时延长画面（${i2.duration}s）并提示`);

// 4. 检测：前 2 秒黑屏、后面画面不动且没声音
run(['-f', 'lavfi', '-i', 'color=c=black:s=640x360:r=30:d=2', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', path.join(dir, 'black.mp4')]);
run(['-loop', '1', '-i', path.join(dir, 'pic.png'), '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '6', '-vf', 'scale=640:360', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', path.join(dir, 'still.mp4')]);
const r3 = await ve.render({ output: 'out/bad.mp4', size: '640x360', clips: [{ src: 'black.mp4' }, { src: 'still.mp4' }] }, { ff, root: dir });
const i3 = await ve.inspect(r3.abs, { ff, sheetPath: path.join(dir, 'out', 'bad.jpg'), count: 4 });
ok(i3.black.length >= 1 && i3.black[0][0] < 0.5, `找到开头黑屏 ${JSON.stringify(i3.black)}`);
ok(i3.silence.length >= 1, `找到没声音 ${JSON.stringify(i3.silence)}`);
ok(i3.freeze.length >= 1, `找到画面不动 ${JSON.stringify(i3.freeze)}`);
ok(i3.changes.some(([a]) => Math.abs(a - 2) < 0.2) && i3.changes.length <= 3, `找到画面变化的时间（约 2 秒） ${JSON.stringify(i3.changes)}`);

// 5. 画布用的组合：竖版、模糊背景、图片推近 / 平移、视频片段、配音 + 字幕（描边样式）、片尾字卡、音乐避让人声
const r5 = await ve.render(
  {
    output: 'out/canvas.mp4',
    size: '9:16',
    background: 'blur',
    motion: 'auto',
    title: '猫咪打工人',
    subtitle_style: { style: 'outline' },
    transition: 'fade',
    clips: [
      { src: 'pic.png', voice: 'vo.mp3', srt: 'vo.srt' },
      { src: 'rec.mp4', start: 0, end: 2, voice: 'vo.mp3', srt: 'vo.srt' },
      { src: 'pic.png', duration: 2 },
      { card: { text: '第 1 集 完', sub: '下集见' }, title: '' },
    ],
    music: { src: 'long.mp3', volume: 0.3 },
  },
  { ff, root: dir },
);
const i5 = await ve.probe(ff, r5.abs);
ok(i5.width === 1080 && i5.height === 1920 && i5.audio, `画布组合能出片（${i5.width}x${i5.height}）`);
// 图片 4.45 + 视频（2 秒素材，配音 4 秒 → 盖住配音 4.5）+ 图片 2 + 字卡 2.5
ok(near(r5.timeline[0].duration, 4.5, 0.1) && near(r5.timeline[1].duration, 4.5, 0.1) && near(r5.timeline[3].duration, 2.5), `时长按配音走：${r5.timeline.map((x) => x.duration).join(' / ')}`);
ok(near(i5.duration, 13.5, 0.4), `总长约 13.5 秒（${i5.duration}）`);
// 推近：同一张图前后两帧不一样（静止的图会完全一样）
const fr = (t, f) => execFileSync(ff, ['-hide_banner', '-loglevel', 'error', '-ss', String(t), '-i', r5.abs, '-frames:v', '1', '-vf', 'crop=540:540:270:690,scale=32:32', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
const diff = (a, b) => a.reduce((n, x, k) => n + Math.abs(x - b[k]), 0) / a.length;
ok(diff(fr(0.5), fr(3.8)) > 2, `图片有推近动效（前后两帧差 ${diff(fr(0.5), fr(3.8)).toFixed(1)}）`);
ok(diff(fr(9.6), fr(10.6)) > 1, `第二张图也在动（${diff(fr(9.6), fr(10.6)).toFixed(1)}）`);
// 模糊背景：竖版上方不是纯黑
const top = execFileSync(ff, ['-hide_banner', '-loglevel', 'error', '-ss', '6', '-i', r5.abs, '-frames:v', '1', '-vf', 'crop=1080:200:0:100,scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'])[0];
ok(top > 25, `视频片段上方是模糊背景而不是黑边（亮度 ${top}）`);
// 字卡：画面中间有白字
const mid = execFileSync(ff, ['-hide_banner', '-loglevel', 'error', '-ss', '12.5', '-i', r5.abs, '-frames:v', '1', '-vf', 'crop=1080:300:0:800', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']).filter((x) => x > 200).length;
ok(mid > 500, `片尾字卡有字（中间白色像素 ${mid}）`);
const sh5 = await ve.inspect(r5.abs, { ff, sheetPath: path.join(dir, 'out', 'canvas.jpg'), count: 8 });
if (process.env.KEEP_SHEET) fs.copyFileSync(sh5.sheet, process.env.KEEP_SHEET);

// 5b. 监控风格：时间戳、夜视自动切换、结尾「信号中断」
const r6 = await ve.render(
  {
    output: 'out/cctv.mp4',
    size: '1280x720',
    cctv: { date: '永兴元年 腊月初八', cam: '客厅 CAM-01', time: '18:42:05', nosignal: true },
    clips: [
      { src: 'rec.mp4', start: 0, end: 2 },
      { src: 'rec.mp4', start: 2, end: 4, cctv_time: '23:47:31' },
      { card: { text: '完' }, duration: 1.5 },
    ],
  },
  { ff, root: dir },
);
ok(r6.timeline.length === 4 && /信号中断/.test(r6.timeline[2].src) && /完/.test(r6.timeline[3].src), `信号中断插在片尾字卡前面：${r6.timeline.map((x) => x.src).join(' / ')}`);
const px = (t, vf) => execFileSync(ff, ['-hide_banner', '-loglevel', 'error', '-ss', String(t), '-i', r6.abs, '-frames:v', '1', '-vf', vf, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
// 夜视（23:47）是黑白：中间区域 R、G、B 几乎一样；白天的片段还留着一点颜色
const sat = (buf) => { let d = 0; for (let k = 0; k < buf.length; k += 3) d += Math.max(buf[k], buf[k + 1], buf[k + 2]) - Math.min(buf[k], buf[k + 1], buf[k + 2]); return d / (buf.length / 3); };
const daySat = sat(px(1, 'crop=400:300:440:200,scale=40:30'));
const nightSat = sat(px(3, 'crop=400:300:440:200,scale=40:30'));
ok(nightSat < daySat * 0.3 && nightSat < 20, `23:47 自动变夜视黑白（偏绿）（白天色差 ${daySat.toFixed(1)}，夜视 ${nightSat.toFixed(1)}）`);
// 左上角有时间戳文字（白色像素）
const tl = px(1, 'crop=520:60:0:0').filter((x) => x > 220).length;
ok(tl > 300, `左上角有日期和时间（白色像素 ${tl}）`);
// 时间戳在走：同一个片段 0.2 秒和 1.6 秒的左上角不一样
const stamp1 = px(0.2, 'crop=200:60:330:0');
const stamp2 = px(1.6, 'crop=200:60:330:0');
ok(stamp1.some((x, k) => Math.abs(x - stamp2[k]) > 60), '时间戳逐秒在走');

// 6. 出错提示要能看懂
for (const [spec, re, name] of [
  [{ clips: [{ src: 'nope.mp4' }] }, /不存在/, '文件不存在'],
  [{ clips: [{ src: 'rec.mp4', start: 8, end: 3 }] }, /start\/end/, 'start/end 反了'],
  [{ clips: [] }, /至少/, '没有片段'],
  [{ size: 'abc', clips: [{ src: 'rec.mp4' }] }, /size/, 'size 写错'],
]) {
  let msg = '';
  await ve.render(spec, { ff, root: dir }).catch((e) => (msg = e.message));
  ok(re.test(msg), `${name}：${msg}`);
}
ok(!fs.readdirSync(path.join(dir, 'out')).some((f) => f.startsWith('.cut-') || f.startsWith('.sheet-')), '临时文件清理干净');

fs.rmSync(dir, { recursive: true, force: true });
console.log(fails ? `\n${fails} 项失败` : '\n全部通过');
process.exit(fails ? 1 : 0);
