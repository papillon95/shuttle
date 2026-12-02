// 让图片动起来的格式转换：视频 → GIF（≤ 5 MB）、视频 → 实况照片（JPG + MOV，配对编号一致）
// 需要 ffmpeg：PATH 里的，或者 Shuttle 装在用户数据目录里的；都没有就跳过（不算失败）
import { createRequire } from 'module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const animate = require('../src/animate.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let failed = 0;
const eq = (name, a, b) => (JSON.stringify(a) === JSON.stringify(b) ? console.log('ok -', name) : (failed++, console.log('FAIL -', name, JSON.stringify(a), '!==', JSON.stringify(b))));

function findFfmpeg() {
  const cands = [process.env.FFMPEG, ...['.shuttle-admin-profile', '.shuttle-test1-profile', 'Library/Application Support/Shuttle'].map((d) => path.join(os.homedir(), d, 'runtimes', 'ffmpeg', 'ffmpeg'))];
  for (const c of cands) if (c && fs.existsSync(c)) return c;
  try {
    return execFileSync(process.platform === 'win32' ? 'where' : 'which', ['ffmpeg'], { encoding: 'utf8' }).split(/\r?\n/)[0].trim() || null;
  } catch {
    return null;
  }
}
const ff = findFfmpeg();
if (!ff) {
  console.log('skip - 没有 ffmpeg');
  process.exit(0);
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-anim-'));
const src = path.join(tmp, 'in.mp4');
// 4 秒、16:9 的测试视频（彩色测试图 + 移动的方块，颜色多一点，GIF 才有压力）
execFileSync(ff, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', src]);

eq('读得出时长', Math.round(await animate.duration(ff, src)), 4);

// ---------- GIF ----------
const gif = await animate.toGif(ff, src, path.join(tmp, 'out.gif'));
const head = fs.readFileSync(gif.path).subarray(0, 6).toString('latin1');
eq('GIF 文件头', head, 'GIF89a');
eq('GIF 不超过 5 MB', gif.bytes <= animate.GIF_MAX, true);
eq('GIF 宽度不超过 480', gif.width <= 480, true);
const gi = (() => {
  try {
    execFileSync(ff, ['-hide_banner', '-i', gif.path], { stdio: 'pipe' });
  } catch (e) {
    return String(e.stderr);
  }
  return '';
})();
eq('GIF 能被读出来、宽度对', /gif.*?\b480x270\b/.test(gi), true);

// ---------- 实况照片（只在 Mac 上） ----------
if (!animate.liveSupported()) console.log('skip - 实况照片只在 macOS 上生成');
else {
  const script = fs.readFileSync(path.join(ROOT, 'src', 'livephoto.jxa.js'), 'utf8');
  const lp = await animate.toLivePhoto(ff, src, path.join(tmp, 'live'), 'IMG_TEST', script);
  eq('生成 JPG 和 MOV', [fs.existsSync(lp.jpg), fs.existsSync(lp.mov)], [true, true]);
  eq('最长 3 秒', lp.seconds <= animate.LIVE_MAX_SEC, true);
  // 照片里的配对编号（MakerApple 17）
  const photoId = execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', `ObjC.import('Foundation'); ObjC.import('ImageIO'); const s=$.CGImageSourceCreateWithURL($.NSURL.fileURLWithPath(${JSON.stringify(lp.jpg)}), $()); const p=ObjC.castRefToObject($.CGImageSourceCopyPropertiesAtIndex(s,0,$())); const m=p.objectForKey($('{MakerApple}')); m && !m.isNil() ? m.objectForKey($('17')).js : ''`], { encoding: 'utf8' }).trim();
  eq('照片里有配对编号', photoId, lp.id);
  let mi = '';
  try {
    execFileSync(ff, ['-hide_banner', '-i', lp.mov], { stdio: 'pipe' });
  } catch (e) {
    mi = String(e.stderr);
  }
  eq('视频里是同一个配对编号', mi.includes(`com.apple.quicktime.content.identifier: ${lp.id}`), true);
  eq('视频有封面时刻轨道', /Data: none \(mebx/.test(mi), true);
  eq('视频是 H.264', /Video: h264/.test(mi), true);
  // 系统能不能真的认成实况照片：有 swift 就用 Photos 框架加载一次（只读文件，不碰相册）
  let swift = '';
  try {
    swift = execFileSync('xcrun', ['--find', 'swift'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {}
  if (!swift) console.log('skip - 没有 swift，跳过系统加载检查');
  else {
    const chk = path.join(tmp, 'check.swift');
    fs.writeFileSync(chk, `import Foundation
import Photos
import AppKit
let a = CommandLine.arguments
var done = false
PHLivePhoto.request(withResourceFileURLs: [URL(fileURLWithPath: a[1]), URL(fileURLWithPath: a[2])], placeholderImage: nil, targetSize: .zero, contentMode: .aspectFit) { lp, info in
  if (info[PHLivePhotoInfoIsDegradedKey] as? Bool) == true { return }
  print(lp != nil ? "ok" : "nil"); done = true
}
let t0 = Date()
while !done && Date().timeIntervalSince(t0) < 20 { RunLoop.current.run(until: Date().addingTimeInterval(0.05)) }
`);
    const out = execFileSync('xcrun', ['swift', chk, lp.jpg, lp.mov], { encoding: 'utf8', timeout: 180000 }).trim().split('\n').pop();
    eq('系统 Photos 框架认得出是实况照片', out, 'ok');
  }
}

fs.rmSync(tmp, { recursive: true, force: true });
if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\n全部通过');
