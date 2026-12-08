// 画布质检的纯函数（不调模型、不花钱）：ffmpeg 输出解析、视频 / 成片判断、看图模型回复解析
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const q = require('../src/canvas-qa.js');
let fail = 0;
const ok = (c, m) => { console.log((c ? 'ok - ' : 'FAIL - ') + m); if (!c) fail++; };
const m = q.parseProbe('Duration: 00:00:05.04, start\nStream #0:1: Audio: aac\n[blackdetect] black_start:0 black_end:2 black_duration:2\nlavfi.freezedetect.freeze_start: 3\nmax_volume: -40.2 dB');
ok(m.duration === 5.04 && m.black === 2 && Math.abs(m.frozen - 2.04) < 0.01 && m.maxVol === -40.2, '解析时长、黑屏、卡到结尾的卡帧、音量');
const keys = q.judgeVideo(m, { duration: 5, speaks: true }).map((x) => x.key);
ok(keys.includes('qaBlack') && keys.includes('qaNoVoice') && !keys.includes('qaFrozen') && !keys.includes('qaDuration'), '判断：黑屏 2 秒、该说话没声音；卡 2 秒不算');
ok(q.judgeVideo(q.parseProbe('Duration: 00:00:05.00\nStream #0:1: Audio: aac\nmax_volume: -12 dB'), { duration: 5, speaks: true }).length === 0, '正常视频不报');
ok(q.judgeFinal({ black: 1, blackStart: 0, audio: true, lra: 8 }).length === 0, '成片开头淡入的黑不算');
ok(q.judgeFinal({ black: 2, blackStart: 10, audio: true, lra: 18 }).map((x) => x.key).join() === 'qaFinalBlack,qaLoudness', '成片中间黑屏、音量忽大忽小');
const r = q.parseImageQa('好的\n```json\n{"ok":false,"issues":[{"type":"text","detail":"乱码"},{"type":"别的","detail":"x"}]}\n```');
ok(r && !r.ok && r.issues.length === 1 && r.issues[0].key === 'qaImg_text', '看图回复：读出 JSON，只认四类问题');
ok(q.parseImageQa('无法判断') === null, '读不出来当作没查');
ok(q.parseImageQa('{"ok":true,"issues":[]}').ok === true, '没问题');
ok(/边缘/.test(q.imageQaPrompt({ names: ['兔子'], prompt: 'x' })) && /frame edge/.test(q.imageQaPrompt({ names: ['R'], prompt: 'x', lang: 'en' })), '提示词里说明画面边缘伸进来的别的角色不算多余肢体');
process.exit(fail ? 1 : 0);
