// 画布质检：只用本机 ffmpeg，不调模型、不花钱。只检查、只标问题，要不要重做由用户决定。
// 视频：时长对不对、有没有黑屏、有没有卡住不动、该说话的镜头有没有声音
// 成片：开头结尾以外有没有长黑屏、音量是不是忽大忽小
const { runFfmpeg } = require('./ff');

/** 从 ffmpeg 输出里读出质检要的数字（单独拿出来方便测试） */
function parseProbe(log) {
  const s = String(log || '');
  const num = (re) => {
    const m = re.exec(s);
    return m ? Number(m[1]) : null;
  };
  const dur = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(s);
  const sum = (re) => [...s.matchAll(re)].reduce((n, m) => n + Number(m[1]), 0);
  const duration = dur ? Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]) : null;
  // 一直卡到结尾的那段 ffmpeg 只报 freeze_start、不报时长：算到结尾
  const starts = [...s.matchAll(/freeze_start:\s*([\d.]+)/g)].map((m) => Number(m[1]));
  const ends = [...s.matchAll(/freeze_end:\s*([\d.]+)/g)].length;
  const openFreeze = starts.length > ends && duration ? Math.max(0, duration - starts[starts.length - 1]) : 0;
  return {
    duration,
    audio: /Stream #.*Audio:/.test(s),
    black: sum(/black_duration:\s*([\d.]+)/g),
    blackStart: num(/black_start:\s*([\d.]+)/),
    frozen: sum(/lavfi\.freezedetect\.freeze_duration:\s*([\d.]+)/g) + openFreeze,
    maxVol: num(/max_volume:\s*(-?[\d.]+) dB/),
    meanVol: num(/mean_volume:\s*(-?[\d.]+) dB/),
    lra: num(/LRA:\s*([\d.]+) LU\s*\n\s*LRA low/),
  };
}

/**
 * 一个镜头视频的问题列表（key + 参数，界面和 AI 各自翻译）。
 * want：{ duration 秒, speaks 视频里该有人说话 }
 */
function judgeVideo(m, want = {}) {
  const issues = [];
  if (want.duration && m.duration && Math.abs(m.duration - want.duration) > Math.max(1, want.duration * 0.3)) issues.push({ key: 'qaDuration', got: +m.duration.toFixed(1), want: want.duration });
  if (m.duration && m.black >= Math.max(1, m.duration * 0.25)) issues.push({ key: 'qaBlack', sec: +m.black.toFixed(1) });
  if (m.duration && m.frozen >= Math.max(2.5, m.duration * 0.5)) issues.push({ key: 'qaFrozen', sec: +m.frozen.toFixed(1) });
  if (want.speaks && (!m.audio || (m.maxVol != null && m.maxVol < -35))) issues.push({ key: 'qaNoVoice' });
  return issues;
}

/** 成片的问题 */
function judgeFinal(m) {
  const issues = [];
  // 开头淡入的黑不算；中间出现 1.5 秒以上的黑屏才算
  if (m.black >= 1.5 && (m.blackStart == null || m.blackStart > 0.8)) issues.push({ key: 'qaFinalBlack', sec: +m.black.toFixed(1) });
  if (m.lra != null && m.lra > 15) issues.push({ key: 'qaLoudness', lu: +m.lra.toFixed(1) });
  if (!m.audio) issues.push({ key: 'qaFinalSilent' });
  return issues;
}

async function probe(ff, file, { final = false } = {}) {
  const vf = final ? 'blackdetect=d=1:pix_th=0.08' : 'blackdetect=d=0.5:pix_th=0.08,freezedetect=n=0.003:d=2';
  const af = final ? 'ebur128' : 'volumedetect';
  let log = '';
  try {
    log = await runFfmpeg(ff, ['-i', file, '-vf', vf, '-af', af, '-f', 'null', '-']);
  } catch (e) {
    // 没有音轨时 -af 会报错：只查画面再来一次
    log = await runFfmpeg(ff, ['-i', file, '-vf', vf, '-an', '-f', 'null', '-']).catch(() => String(e.message || ''));
  }
  return parseProbe(log);
}

async function checkVideo(ff, file, want) {
  const m = await probe(ff, file);
  return { issues: judgeVideo(m, want), at: Date.now() };
}
async function checkFinal(ff, file) {
  const m = await probe(ff, file, { final: true });
  return { issues: judgeFinal(m), at: Date.now() };
}


// ---------- 看图质检（用便宜的看图模型，按次花一点钱；只标问题，不自动重做） ----------
/** 给看图模型的话：前面几张是角色定妆图（带名字），最后一张是要检查的分镜图 */
function imageQaPrompt({ names = [], prompt = '', lang = 'zh' }) {
  const en = lang === 'en';
  const cast = names.length ? names.map((n, i) => `${i + 1}. ${n}`).join(en ? '; ' : '；') : en ? 'none' : '无';
  return en
    ? `You check one AI-generated storyboard image before it is turned into video. The first ${names.length} image(s) are character sheets: ${cast}. The LAST image is the shot to check. Shot description: ${prompt.slice(0, 600)}
Check only these, and only report clear problems (ignore style, beauty, small details, background extras that are clearly not the main characters):
- character: a main character in the shot looks clearly different from its sheet (species, colors, outfit, signature accessory), or a character that the description needs is missing, or a wrong one appears
- anatomy: one character has extra or missing limbs, fingers, ears, heads, or a melted face (hands or bodies of another character entering from the frame edge do not count)
- text: garbled or meaningless text, fake characters (normal readable words are fine; ignore the small "AI" watermark)
- composition: the picture clearly does not match the description (wrong place, time of day, or main action)
Reply with JSON only: {"ok": true|false, "issues": [{"type": "character|anatomy|text|composition", "detail": "short reason"}]}`
    : `你在检查一张 AI 生成的分镜图，检查通过才会拿去生成视频。前 ${names.length} 张是角色定妆图：${cast}。最后一张是要检查的分镜图。这一镜的描述：${prompt.slice(0, 600)}
只查下面四类，而且只报明显的问题（画风、好不好看、小细节、背景里明显不是主角的路人都不管）：
- character：主角和定妆图明显不是同一个（物种、颜色、衣服、标志性配饰对不上），或描述里要出场的角色没出现，或多出了不该有的主角
- anatomy：同一个角色身上多手多脚、缺肢体、多耳朵、多个头、脸崩了（从画面边缘伸进来的别的角色的手、身体不算）
- text：画面里有乱码、看不懂的假字（正常能读的字没问题；忽略角落「AI 生成」水印）
- composition：画面明显和描述不符（地点、时间、主要动作不对）
只回 JSON：{"ok": true|false, "issues": [{"type": "character|anatomy|text|composition", "detail": "一句话原因"}]}`;
}
const QA_TYPES = new Set(['character', 'anatomy', 'text', 'composition']);
/** 读模型回的 JSON（可能包在 ```json 里、前后带话）；读不出来返回 null（当作没查，不当作有问题） */
function parseImageQa(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    const issues = (Array.isArray(j.issues) ? j.issues : []).filter((x) => x && QA_TYPES.has(x.type)).map((x) => ({ key: 'qaImg_' + x.type, detail: String(x.detail || '').slice(0, 120) }));
    return { ok: issues.length === 0, issues };
  } catch {
    return null;
  }
}

module.exports = { parseProbe, judgeVideo, judgeFinal, checkVideo, checkFinal, imageQaPrompt, parseImageQa };
