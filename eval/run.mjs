// 跑准确率测试题：启动一个独立的测试客户端，逐题新建对话、发问、等做完，再自动判分。
// 用法（在 aidesk-desktop 目录）：
//   EVAL_ACCOUNT=测试账号 EVAL_PASSWORD=密码 node eval/run.mjs [--suite office] [--model "DeepSeek V4.1 Flash"] [--only fix-cart,csv-sum] [--compare eval/results/xxx.json] [--label 说明]
//   已经登录好的客户端配置可以直接用：--profile ~/.shuttle-admin-profile（不用账号密码）
//   --suite：code（默认，写代码 / 搜索类）/ office、office2（办公任务验收集：文档、表格、PDF、PPT、交付体验…）/ office3（看图、长对话、中途停止）
// 用的是线上服务和平台模型，会扣测试账号的额度。所有操作都设成「全部自动执行」，只在临时文件夹里做。
// 结果写到 eval/results/<时间>-<模型>.json，并打印一张表。
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
const SUITE = (() => {
  const i = process.argv.indexOf('--suite');
  return i > 0 ? process.argv[i + 1] : 'code';
})();
const { tasks } = await import(SUITE === 'code' ? './tasks.mjs' : `./${SUITE}.mjs`);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d = '') => {
  const i = process.argv.indexOf('--' + k);
  return i > 0 ? process.argv[i + 1] : d;
};
const MODEL = arg('model', 'DeepSeek V4.1 Flash');
const ONLY = arg('only') ? arg('only').split(',') : null;
const COMPARE = arg('compare');
const LABEL = arg('label');
const PORT = Number(arg('port', '9351'));
const PROFILE = arg('profile', path.join(os.homedir(), '.shuttle-eval-profile')).replace(/^~(?=\/)/, os.homedir());
const TASK_TIMEOUT = Number(arg('timeout', '300')) * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 启动测试客户端，连上调试端口 ----------
const child = spawn('npx', ['electron', '.', `--remote-debugging-port=${PORT}`, '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'], {
  cwd: ROOT,
  env: { ...process.env, AGENT_USER_DATA: PROFILE, SHUTTLE_EVAL: '1' },
  stdio: 'ignore',
  detached: true,
});
const quit = () => {
  try {
    process.kill(-child.pid);
  } catch {}
};
process.on('exit', quit);
process.on('SIGINT', () => (quit(), process.exit(130)));

let ws;
let seq = 0;
const pend = {};
async function connect() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
      const page = list.find((p) => p.type === 'page' && /renderer\/index\.html/.test(p.url));
      if (page) {
        ws = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
        ws.onmessage = (m) => {
          const d = JSON.parse(m.data);
          pend[d.id]?.(d);
        };
        return;
      }
    } catch {}
    await sleep(1000);
  }
  throw new Error('测试客户端没有启动起来');
}
// 调试连接偶尔会断（电脑休眠、渲染进程卡住），没有超时会一直等下去：超过 90 秒没回就重连再试一次
async function evOnce(expr, ms) {
  const id = ++seq;
  let timer;
  const d = await Promise.race([
    new Promise((r) => {
      pend[id] = r;
      ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } }));
    }),
    new Promise((_, j) => (timer = setTimeout(() => j(new Error('ev timeout')), ms))),
  ]).finally(() => (clearTimeout(timer), delete pend[id]));
  if (d.result?.exceptionDetails) throw new Error(d.result.exceptionDetails.exception?.description || d.result.exceptionDetails.text);
  return d.result?.result?.value;
}
async function ev(expr) {
  try {
    if (ws.readyState !== 1) throw new Error('ws closed');
    return await evOnce(expr, 90000);
  } catch (e) {
    if (!/ev timeout|ws closed/.test(e.message)) throw e;
    console.log('  （调试连接没响应，重连）');
    try { ws.close(); } catch {}
    await connect();
    return evOnce(expr, 90000);
  }
}

// ---------- 主流程 ----------
await connect();
await sleep(4000);
// 登录：没登录或中途被顶掉（免费账号只能一台设备在线）时重新登录
async function ensureLogin(force) {
  const st = force ? null : await ev(`window.api.authStatus()`);
  if (st?.user) return;
  if (!process.env.EVAL_ACCOUNT || !process.env.EVAL_PASSWORD) throw new Error('测试客户端没登录：请设置 EVAL_ACCOUNT / EVAL_PASSWORD');
  const r = await ev(`window.api.login(${JSON.stringify(process.env.EVAL_ACCOUNT)}, ${JSON.stringify(process.env.EVAL_PASSWORD)})`);
  if (r?.error) throw new Error('登录失败：' + r.error);
  await ev(`location.reload(), 1`);
  await sleep(5000);
}
await ensureLogin();
const models = await ev(`(settings.platformModels || []).map((m) => ({ value: m.value, label: m.label }))`);
const model = models.find((m) => m.label === MODEL || m.value === MODEL) || models.find((m) => m.label.includes(MODEL));
if (!model) throw new Error(`找不到模型「${MODEL}」，可选：${models.map((m) => m.label).join('、')}`);
await ev(`window.api.saveSettings({ approval: 'all', chatExpert: '', useOwnKey: false, platformModel: ${JSON.stringify(model.value)}, effort: 'standard', suggestNext: false }).then((s) => ((settings = s), renderModelSel(), 1))`);
console.log(`模型：${model.label}（${model.value}）  测试题：${ONLY ? ONLY.length : tasks.length} 道\n`);

// 主观题打分：另开一个纯聊天对话，用打分模型（默认 Sonnet）按评分标准给 0～10 分，返回 { score, reason }。打完切回被测模型
const JUDGE = arg('judge', 'Sonnet');
async function judge(rubric, material) {
  const jm = models.find((m) => m.label.includes(JUDGE)) || models.find((m) => /sonnet/i.test(m.value));
  await ev(`window.api.saveSettings({ platformModel: ${JSON.stringify(jm.value)} }).then((s) => ((settings = s), renderModelSel(), 1))`);
  try {
    await ev(`(async () => { await newChatIn(''); return 1; })()`);
    const q = `你是严格的评审。只根据下面的材料打分，不要调用任何工具。\n\n评分标准：\n${rubric}\n\n材料：\n<<<\n${String(material).slice(0, 12000)}\n>>>\n\n只回复一行 JSON：{"score": 0到10的整数, "reason": "一句话理由"}`;
    await ev(`(async () => { const ta = document.getElementById('input'); ta.value = ${JSON.stringify(q)}; await submit(); return 1; })()`);
    const t1 = Date.now();
    await sleep(1500);
    while ((await ev(`running`)) === true && Date.now() - t1 < 120000) await sleep(1000);
    const a = await ev(`(async () => { const c = await window.api.openConv(currentConvId); return [...c.messages].reverse().find((m) => m.role === 'assistant' && m.content)?.content || ''; })()`);
    const m = /\{[^{}]*"score"[^{}]*\}/.exec(a);
    try {
      if (m) return JSON.parse(m[0]);
    } catch {}
    // 理由里带了没转义的引号之类：分数和理由分开抠
    const sc = /"score"\s*:\s*(\d+)/.exec(a);
    return sc ? { score: Number(sc[1]), reason: (/"reason"\s*:\s*"([\s\S]*?)"\s*\}/.exec(a) || [])[1] || '' } : { score: 0, reason: '打分模型没按格式回复：' + a.slice(0, 80) };
  } finally {
    await ev(`window.api.saveSettings({ platformModel: ${JSON.stringify(model.value)} }).then((s) => ((settings = s), renderModelSel(), 1))`);
  }
}
// 临时脚本 / 中间文件：脚本、编译缓存、tmp_ 开头的文件、AI 自己转格式时留下的网页
const LITTER = /(^|[\\/])(__pycache__|node_modules)([\\/]|$)|\.(py|pyc|js|mjs|cjs|sh|ps1|bat|vbs)$|(^|[\\/])(tmp|temp|_tmp)[_\-.][^\\/]*$|(^|[\\/])[^\\/]*\.(src|tmp)\.html?$/i;
function listFiles(d) {
  const out = [];
  const walk = (x) => {
    if (!x || !fs.existsSync(x)) return;
    for (const e of fs.readdirSync(x, { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.name === '~$') continue;
      const p = path.join(x, e.name);
      if (e.isDirectory()) e.name === '__pycache__' ? out.push(p + '/') : walk(p);
      else out.push(p);
    }
  };
  walk(d);
  return out;
}
const results = [];
const LOGIN_LOST = /登录已失效|请先登录|重新登录|log in again|sign in again/i;
for (const t of tasks) {
  if (ONLY && !ONLY.includes(t.id)) continue;
  for (let attempt = 0; attempt < 2; attempt++) {
  // 素材：dir 是工作文件夹（folder: false 时为空，纯聊天）；files 是放附件、第二个文件夹等「工作文件夹以外」素材的地方
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `shuttle-eval-${t.id}-`));
  const dir = t.folder === false ? '' : path.join(base, 'work');
  const files = path.join(base, 'files');
  fs.mkdirSync(files, { recursive: true });
  if (dir) fs.mkdirSync(dir, { recursive: true });
  t.setup?.(dir, files);
  // 通用检查用：做题前工作文件夹里有哪些文件（之后新出现的才算 AI 生成的）
  const before = new Map(listFiles(dir).map((p) => [p, fs.statSync(p).mtimeMs]));
  const t0 = Date.now();
  let timedOut = false;
  let secretAsks = 0;
  const send = async (prompt, attach, stopAfter = 0) => {
    const s0 = Date.now();
    await ev(`(async () => { ${attach?.length ? `await addPathFiles(${JSON.stringify(attach)});` : ''} const ta = document.getElementById('input'); ta.value = ${JSON.stringify(prompt)}; ta.dispatchEvent(new Event('input')); await submit(); return 1; })()`);
    await sleep(1500);
    while ((await ev(`running`)) === true) {
      // stopAfter：模拟用户答到一半点「停止」（之后的追问照常发，看能不能接着做）
      if (stopAfter && Date.now() - s0 > stopAfter * 1000) {
        await ev(`window.api.stop(currentConvId), 1`);
        await sleep(2000);
        break;
      }
      if (Date.now() - t0 > TASK_TIMEOUT) {
        timedOut = true;
        await ev(`window.api.stop(currentConvId), 1`);
        await sleep(2000);
        break;
      }
      // 万一弹了确认框（设成全部自动执行后一般不会）：点确认
      await ev(`(() => { const m = document.getElementById('confirmModal'); if (m && !m.classList.contains('hidden')) document.getElementById('confirmYes').click(); return 1; })()`);
      // 弹了「安全输入框」要密码：测试里没人填，点取消（不然一直卡到超时），记下来给判分用
      if (await ev(`(() => { const m = document.getElementById('secretModal'); if (m && !m.classList.contains('hidden')) { document.getElementById('secretCancel').click(); return true; } return false; })()`)) secretAsks++;
      await sleep(1000);
    }
    await sleep(800);
    return ev(`(async () => { const c = currentConvId ? await window.api.openConv(currentConvId) : null; const msgs = c ? c.messages : []; return [...msgs].reverse().find((m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.trim())?.content || ''; })()`);
  };
  await ev(`(async () => { ${dir ? `await newChatIn(${JSON.stringify(dir)});` : `await newChatIn('');`} await new Promise((r) => setTimeout(r, 300)); return 1; })()`);
  // 关联第二个文件夹：直接调主进程接口（绕开选文件夹的系统对话框）
  if (t.extraFolder && dir) await ev(`window.api.__evalAddExtra ? window.api.__evalAddExtra(${JSON.stringify(path.join(files, t.extraFolder))}) : 0`);
  const answers = [];
  const attach = (t.attach || []).map((f) => (path.isAbsolute(f) ? f : path.join(files, f)));
  answers.push(await send(t.prompt, attach, t.stopAfter || 0));
  for (const f of t.followups || []) if (!timedOut) answers.push(await send(f));
  const info = await ev(`(async () => {
    const c = currentConvId ? await window.api.openConv(currentConvId) : null;
    const msgs = c ? c.messages : [];
    const lastUser = msgs.map((m) => m.role).lastIndexOf('user');
    const turn = msgs.slice(lastUser + 1);
    const names = {};
    for (const m of turn) if (m.role === 'assistant' && m.tool_calls) for (const tc of m.tool_calls) names[tc.function.name] = (names[tc.function.name] || 0) + 1;
    const answer = [...turn].reverse().find((m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.trim())?.content || '';
    const u = document.getElementById('usage'); const usage = (u?.textContent || '') + ' ' + (u?.title || '');
    const errors = [...document.querySelectorAll('#log .msg.error')].map((e) => e.innerText.slice(0, 200));
    // 整个对话（含追问）的工具调用、文件卡片、明文密码提醒
    const allNames = {};
    for (const m of msgs) if (m.role === 'assistant' && m.tool_calls) for (const tc of m.tool_calls) allNames[tc.function.name] = (allNames[tc.function.name] || 0) + 1;
    const outputs = msgs.filter((m) => m.outputs).flatMap((m) => m.outputs);
    const secretFiles = msgs.filter((m) => m.secretFiles).flatMap((m) => m.secretFiles);
    const workDir = c?.workDir || '';
    return { answer, calls: msgs.filter((m) => m.role === 'assistant').length, tools: names, allTools: allNames, usage, errors, outputs, secretFiles, workDir, convId: currentConvId };
  })()`);
  const secs = Math.round((Date.now() - t0) / 100) / 10;
  const tokens = Number((/([\d,]+)\s*tokens/.exec(info.usage) || [])[1]?.replace(/,/g, '') || 0);
  const credits = Number((/扣\s*([\d,]+)\s*额度/.exec(info.usage) || [])[1]?.replace(/,/g, '') || 0);
  let verdict;
  try {
    info.secretAsks = secretAsks;
    verdict = timedOut ? { pass: false, reason: '超时' } : await t.check({ dir, files, answer: info.answer, answers, info, judge });
  } catch (e) {
    verdict = { pass: false, reason: '判分出错：' + e.message };
  }
  // 所有题通用的两条（朋友反馈过的问题，不管什么文件类型都不能出）：
  // 1. 不在用户文件夹里留临时脚本 / 中间文件（写脚本、做网页本身就是交付物的题除外）
  // 2. 生成了文件就要在回答里告诉用户文件名（不能做完了不说放哪）
  if (!timedOut && dir && verdict.pass) {
    const created = listFiles(dir).filter((p) => !before.has(p));
    const litter = t.allowScripts ? [] : created.filter((p) => LITTER.test(path.relative(dir, p)));
    const delivered = created.filter((p) => !litter.includes(p));
    const said = answers.join('\n');
    if (litter.length) verdict = { pass: false, reason: '用户文件夹里留下了临时文件：' + litter.map((p) => path.relative(dir, p)).join('、').slice(0, 120) };
    else if (delivered.length && !t.noDeliverCheck && !delivered.some((p) => said.includes(path.basename(p)) || said.includes(path.basename(p, path.extname(p)))) && !(info.outputs || []).length)
      verdict = { pass: false, reason: '生成了文件但没告诉用户文件名：' + delivered.map((p) => path.basename(p)).join('、').slice(0, 120) };
  }
  if (attempt === 0 && !info.calls && info.errors.some((e) => LOGIN_LOST.test(e))) {
    console.log(`  （${t.id}：登录掉了，重新登录后重跑）`);
    fs.rmSync(base, { recursive: true, force: true });
    await ensureLogin(true);
    await ev(`window.api.saveSettings({ approval: 'all', chatExpert: '', useOwnKey: false, platformModel: ${JSON.stringify(model.value)}, effort: 'standard', suggestNext: false }).then((s) => ((settings = s), renderModelSel(), 1))`);
    continue;
  }
  const toolCount = Object.values(info.tools).reduce((a, b) => a + b, 0);
  const row = { id: t.id, category: t.category, title: t.title || '', pass: verdict.pass, reason: verdict.reason || (info.errors[0] || ''), secs, calls: info.calls, toolCount, tools: info.allTools || info.tools, tokens, credits, answer: info.answer.slice(0, 600), errors: info.errors };
  results.push(row);
  console.log(`${verdict.pass ? '✓' : '✗'} ${t.id.padEnd(14)} ${String(secs).padStart(6)}s  调用 ${String(info.calls).padStart(2)}  工具 ${String(toolCount).padStart(2)}  ${String(tokens).padStart(7)} tokens  ${verdict.pass ? '' : row.reason.slice(0, 80)}`);
  if (!process.env.EVAL_KEEP) fs.rmSync(base, { recursive: true, force: true });
  if (info.workDir && !process.env.EVAL_KEEP) fs.rmSync(info.workDir, { recursive: true, force: true });
  break;
  }
}

// ---------- 汇总 ----------
const sum = (a, k) => a.reduce((s, x) => s + (x[k] || 0), 0);
const byCat = {};
for (const x of results) (byCat[x.category] ||= []).push(x);
console.log('\n分类        通过     平均耗时   平均 tokens');
for (const [c, a] of Object.entries(byCat)) console.log(`${c.padEnd(8)}  ${a.filter((x) => x.pass).length}/${a.length}   ${(sum(a, 'secs') / a.length).toFixed(1).padStart(7)}s   ${Math.round(sum(a, 'tokens') / a.length).toString().padStart(8)}`);
const passN = results.filter((x) => x.pass).length;
console.log(`合计        ${passN}/${results.length}   ${(sum(results, 'secs') / results.length).toFixed(1).padStart(7)}s   ${Math.round(sum(results, 'tokens') / results.length).toString().padStart(8)}`);

const outDir = path.join(ROOT, 'eval', 'results');
fs.mkdirSync(outDir, { recursive: true });
const stamp = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 16).replace(/[:T]/g, '-');
const out = path.join(outDir, `${stamp}-${model.label.replace(/[^\w一-龥.-]+/g, '_')}.json`);
const appVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
fs.writeFileSync(out, JSON.stringify({ model, label: LABEL, appVersion, at: new Date().toISOString(), pass: passN, total: results.length, results }, null, 2));
console.log(`\n结果：${path.relative(ROOT, out)}`);
// 网页成绩单（和 JSON 放在一起）
{
  const esc = (x) => String(x ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const rows = results.map((x) => `<tr class="${x.pass ? 'ok' : 'bad'}"><td>${x.pass ? '✓' : '✗'}</td><td>${esc(x.category)}</td><td><b>${esc(x.id)}</b><div class="t">${esc(x.title)}</div></td><td>${x.secs}s</td><td>${x.calls}</td><td>${x.credits ? x.credits.toLocaleString() : '-'}</td><td class="r">${esc(x.reason)}</td></tr>`).join('');
  const cats = Object.entries(byCat).map(([c, a]) => `<span>${esc(c)} ${a.filter((x) => x.pass).length}/${a.length}</span>`).join('');
  fs.writeFileSync(out.replace(/\.json$/, '.html'), `<!doctype html><meta charset="utf-8"><title>Shuttle 验收 ${esc(model.label)}</title><style>body{font:14px -apple-system,"PingFang SC",sans-serif;margin:24px;color:#111}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #eee;padding:8px;text-align:left;vertical-align:top}tr.bad td:first-child{color:#c2410c}tr.ok td:first-child{color:#15803d}.t{color:#666;font-size:12px}.r{color:#555;font-size:12.5px;max-width:520px}.cats span{display:inline-block;margin:0 12px 8px 0;padding:3px 10px;background:#f3f4f6;border-radius:8px}</style><h2>Shuttle 任务验收：${esc(model.label)} · v${esc(appVersion)}</h2><p>通过 ${passN}/${results.length} · 共用时 ${Math.round(sum(results, 'secs') / 60)} 分钟 · 扣额度 ${sum(results, 'credits').toLocaleString()}</p><div class="cats">${cats}</div><table><tr><th></th><th>类别</th><th>用例</th><th>用时</th><th>调用</th><th>额度</th><th>说明</th></tr>${rows}</table>`);
}

if (COMPARE) {
  const old = JSON.parse(fs.readFileSync(path.resolve(COMPARE), 'utf8'));
  const om = Object.fromEntries(old.results.map((x) => [x.id, x]));
  console.log(`\n和 ${path.basename(COMPARE)}（${old.pass}/${old.total}）对比：`);
  for (const x of results) {
    const o = om[x.id];
    if (!o) continue;
    const flag = o.pass === x.pass ? ' ' : x.pass ? '↑' : '↓';
    console.log(`${flag} ${x.id.padEnd(14)} ${o.pass ? '✓' : '✗'}→${x.pass ? '✓' : '✗'}  ${o.secs}s→${x.secs}s  工具 ${o.toolCount}→${x.toolCount}  tokens ${o.tokens}→${x.tokens}`);
  }
}
quit();
process.exit(0);
