// 视频自己说台词时不再叠配音（不调平台、不花钱）：
// 龟兔实测里视频提示词写了「兔子说：『哈！还挺懂事！』」，视频模型生成了兔子的人声，合成时又叠了一层 TTS，同一句话两个声音。
// 现在：采用的视频提示词里写了台词 → 这一镜用视频原声（不压低）、不配音、字幕用台词文字；没写台词的照旧配音。
// 用法：node scripts/test-canvas-native-voice.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const canvas = require('../src/canvas.js');

let failed = 0;
const ok = (name, v, extra = '') => (v ? console.log('ok -', name) : (failed++, console.log('FAIL -', name, extra)));
const ffBundled = path.join(os.homedir(), '.shuttle-admin-profile/runtimes/ffmpeg/ffmpeg');
const ff = fs.existsSync(ffBundled) ? ffBundled : execFileSync('which', ['ffmpeg']).toString().trim();

// 1) 认得出提示词里写了台词
const S = canvas.promptSpeaks;
ok('「@兔子 说：「…」」算写了台词', S('中景固定。@兔子 仰头大笑。@兔子 说：「哈！还挺懂事！」'));
ok('带声音描述的写法也算', S('@兔子（清亮的少年音，语速快）说：「先让它爬一会儿。」'));
ok('英文 says "…" 也算', S('The rabbit laughs and says: "Thanks!"'));
ok('「无人说话」不算', !S('远景固定。@乌龟 慢慢爬进来。无人说话，只有鸟叫。'));
ok('「说明：」不算', !S('说明：画面要亮一点'));
ok('空提示词不算', !S(''));

// 2) 画布：两个分镜，一个视频自己说台词，一个视频不开口
const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-native-'));
canvas.init({
  T: (k, p) => k + (p ? JSON.stringify(p) : ''),
  lang: () => 'zh',
  defaultWorkspace: () => ws,
  emit: () => {},
  notifyDone: () => {},
  trash: async (f) => fs.rmSync(f, { force: true }),
  findFfmpeg: () => ff,
  imageModels: () => [],
  videoModels: () => [],
  hdFactor: 2,
});
const src = path.join(ws, 'src');
fs.mkdirSync(src);
// 带声音的视频（440Hz 正弦当「人声」），素材名就是视频提示词
const talk = path.join(src, '@兔子 说：「哈！还挺懂事！」.mp4');
const quiet = path.join(src, '乌龟慢慢走开，无人说话.mp4');
for (const f of [talk, quiet]) execFileSync(ff, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=green:s=540x960:d=2', '-f', 'lavfi', '-i', 'sine=f=440:d=2', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', f]);
const p = canvas.create('原声');
canvas.deleteShots(p.id, p.shots.map((x) => x.id));
canvas.setCast(p.id, [{ name: '兔子', voice: 'Ethan' }, { name: '乌龟', voice: 'Andre' }]);
const [aTalk, aQuiet] = canvas.importAssets(p.id, [talk, quiet]);
const s1 = canvas.addShot(p.id, { title: '抢枕头', narration: '兔子：（大笑）哈！还挺懂事！' });
const s2 = canvas.addShot(p.id, { title: '乌龟走开', narration: '乌龟（OS）：慢慢来。' });
canvas.assetAsVersion(p.id, s1, aTalk);
canvas.assetAsVersion(p.id, s2, aQuiet);

const view = canvas.open(p.id);
ok('视频自己说台词的分镜：界面标「视频原声」', view.shots.find((x) => x.id === s1).nativeVoice === true);
ok('视频不开口的分镜：没有这个标记', !view.shots.find((x) => x.id === s2).nativeVoice);

const q = canvas.voiceQuote(p.id, null);
ok('配音报价跳过视频自己说的分镜，只配 OS 那句', q.shots.length === 1 && q.shots[0].id === s2, JSON.stringify(q.shots));

const plan = canvas.composePlan(p.id, null);
const it1 = plan.items.find((x) => x.id === s1);
ok('合成计划：视频原声的分镜不算「缺配音」', !plan.voiceMissing.some((x) => x.id === s1), JSON.stringify(plan.voiceMissing));
ok('合成计划：没写台词的视频分镜仍提示缺配音', plan.voiceMissing.some((x) => x.id === s2));
ok('合成计划：标记为原声', it1.native === true && it1.voice === null);
ok('字幕文字去掉说话人和动作提示', canvas.lineText(p.id, s1) === '哈！还挺懂事！', canvas.lineText(p.id, s1));
ok('AI 看到的摘要写明用视频原声', canvas.aiSummary(p.id, { brief: true }).includes('canvasVoiceNative'));

// 3) 真合成：原声不被压到 25%
const vd = (f) => {
  const r = require('child_process').spawnSync(ff, ['-hide_banner', '-i', f, '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' });
  const m = /mean_volume: (-?[\d.]+) dB/.exec(r.stderr);
  return m ? Number(m[1]) : null;
};
const before = vd(talk);
const r = await canvas.compose(p.id, { aspect: '9:16', shots: [s1], subtitles: 'voice', transition: 'none' });
ok('合成能开始（不因为缺配音拦下）', !r.error, JSON.stringify(r));
for (let i = 0; i < 300 && !r.error; i++) {
  const rec = canvas.open(p.id).composes.find((x) => x.id === r.id);
  if (rec.status !== 'running') break;
  await new Promise((res) => setTimeout(res, 200));
}
const rec = canvas.open(p.id).composes.find((x) => x.id === r.id);
ok('合成成功', rec?.status === 'done', rec?.error);
const after = rec?.path ? vd(rec.path) : null;
ok(`原声音量基本不变（原 ${before} dB → 成片 ${after} dB，压到 25% 会低约 12 dB）`, after != null && before - after < 6);

fs.rmSync(ws, { recursive: true, force: true });
console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
