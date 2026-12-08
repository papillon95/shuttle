// 端到端冒烟测试：启动一个真的 Shuttle（开发代码），用 Chrome 调试协议把关键功能走一遍。发版前跑一次。
//
//   node scripts/smoke-e2e.mjs                 # 不调用模型（不花额度）：界面、渲染、设置、画布、快捷键、输入框候选
//   node scripts/smoke-e2e.mjs --chat          # 再加真实对话：发消息、停止后保留已写内容、插话（会花少量额度）
//
// 用的数据目录：环境变量 SHUTTLE_SMOKE_PROFILE（默认 ~/.shuttle-admin-profile，需要已登录）。
// 测试自己建的对话、画布项目，结束时都会删掉；同一个数据目录的 Shuttle 不能同时开着（会自动关掉再测）。
import { spawn, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROFILE = process.env.SHUTTLE_SMOKE_PROFILE || path.join(os.homedir(), '.shuttle-admin-profile');
const PORT = Number(process.env.SHUTTLE_SMOKE_PORT || 9373);
const WITH_CHAT = process.argv.includes('--chat');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 启动 ----------
// 只关本项目开发版的 Electron（node_modules 里那个），不会碰正式安装的 Shuttle
const DEV_ELECTRON = path.join(ROOT, 'node_modules', 'electron', 'dist');
function killDev() {
  if (process.platform === 'win32') return;
  try {
    execSync(`pkill -f "${DEV_ELECTRON}"`, { stdio: 'ignore' });
  } catch {}
}
killDev(); // 同一个数据目录的旧实例先关掉（两个实例不能共用一个数据目录）
await sleep(1500);
// 窗口在后台时 Chromium 会暂停界面刷新、放慢定时器：测试时关掉，不然流式文字要等写完才一次性显示，「写到一半」的用例会测不准
const app = spawn(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['electron', '.', `--remote-debugging-port=${PORT}`, '--disable-renderer-backgrounding', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows'], {
  cwd: ROOT,
  env: { ...process.env, AGENT_USER_DATA: PROFILE },
  stdio: 'ignore',
});
let ws;
let seq = 0;
const pending = new Map();
async function connect() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const t = list.find((x) => x.type === 'page' && /renderer[\\/]index\.html/.test(x.url));
      if (t) {
        ws = new WebSocket(t.webSocketDebuggerUrl);
        await new Promise((r, j) => ((ws.onopen = r), (ws.onerror = j)));
        ws.onmessage = (e) => {
          const m = JSON.parse(e.data);
          pending.get(m.id)?.(m);
          pending.delete(m.id);
        };
        return;
      }
    } catch {}
    await sleep(500);
  }
  throw new Error('客户端没有启动起来');
}
/** 在界面里执行一段代码（可以 await），返回结果 */
async function run(js) {
  const id = ++seq;
  const p = new Promise((r) => pending.set(id, r));
  ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: `(async()=>{${js}})()`, awaitPromise: true, returnByValue: true } }));
  const m = await p;
  if (m.result?.exceptionDetails) throw new Error(m.result.exceptionDetails.exception?.description || m.result.exceptionDetails.text);
  return m.result?.result?.value;
}

/** SMOKE_SHOTS=目录 时把关键界面截图存下来（给人看效果用） */
async function shot(name) {
  if (!process.env.SMOKE_SHOTS) return;
  const id = ++seq;
  const p = new Promise((r) => pending.set(id, r));
  ws.send(JSON.stringify({ id, method: 'Page.captureScreenshot', params: { format: 'png' } }));
  const m = await p;
  if (m.result?.data) fs.writeFileSync(path.join(process.env.SMOKE_SHOTS, name + '.png'), Buffer.from(m.result.data, 'base64'));
}

// ---------- 用例 ----------
let failed = 0;
const results = [];
async function check(name, fn) {
  const t0 = Date.now();
  try {
    const r = await fn();
    if (r !== true) throw new Error(typeof r === 'string' ? r : JSON.stringify(r));
    results.push(`ok   - ${name} (${Date.now() - t0}ms)`);
  } catch (e) {
    failed++;
    results.push(`FAIL - ${name}: ${String(e.message || e).slice(0, 300)}`);
  }
  console.log(results[results.length - 1]);
}
const cleanup = { convs: new Set(), projects: new Set() };

try {
  await connect();
  // 等界面初始化完（登录信息、对话列表）
  for (let i = 0; i < 40; i++) {
    if (await run(`return typeof currentUser !== 'undefined' && !!currentUser && document.querySelectorAll('.conv').length >= 0 && typeof newChatIn === 'function'`).catch(() => false)) break;
    await sleep(300);
  }
  await run(`window.__smokeErrs = []; addEventListener('error', (e) => __smokeErrs.push(e.message)); addEventListener('unhandledrejection', (e) => __smokeErrs.push(String(e.reason))); return true`);

  await check('已登录、界面正常启动', () => run(`return !!currentUser && !!document.getElementById('input') || '没有登录：先在这个数据目录里登录一次'`));

  await check('Markdown：公式、表格、待办、金额不误判、代码块里不渲染', () =>
    run(`const h = md('面积 $\\\\pi r^2$\\n\\n| a | b |\\n|---|---|\\n| \`x \\\\| y\` | 2 |\\n\\n- [x] 完成\\n\\n苹果 $5，香蕉 $10\\n\\n\`$x$\`');
      const ok = h.includes('<math') && h.includes('<table') && h.includes('task-item') && h.includes('苹果 $5') && h.includes('<code>$x$</code>') && h.includes('x | y');
      return ok || h.slice(0, 400);`));

  await check('选模型：弹出列表里有推荐小标签，按钮上不带标签', async () => {
    await run(`await newChatIn(''); document.querySelector('.pick-btn.pick-model').click(); await new Promise(r => setTimeout(r, 200)); return true`);
    await shot('model-tags');
    return run(`const tags = [...document.querySelectorAll('.pick-pop .pick-tag')].map((x) => x.textContent);
      const btn = document.querySelector('.pick-btn.pick-model').textContent;
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await new Promise(r => setTimeout(r, 100));
      document.querySelector('.pick-pop') && document.body.click();
      return (tags.length >= 4 && tags.every((t) => t.length <= 6) && !/代码|文档|看图/.test(btn)) || JSON.stringify({ tags, btn });`);
  });
  await check('模型不搭：输入框上方一行提示，可换可关，不报错', async () => {
    await run(`const to = settings.platformModels.find((m) => /deepseek.*economy/i.test(m.value)) || settings.platformModels[0]; showModelTip({ rule: 'pricey', to }); return true`);
    await shot('model-tip');
    return run(`const d = document.getElementById('modelTip'); if (!d) return '没有提示条'; const t = d.textContent; d.querySelectorAll('button')[1].click();
      return (!document.getElementById('modelTip') && t.length > 5 && __smokeErrs.length === 0) || t;`);
  });
  await check('浏览器：导入登录弹窗能选浏览器、搜索、勾选网站（用假数据，不读真实浏览器）', async () => {
    await run(`ck.list = [{ id: 'chrome', name: 'Chrome', profiles: [{ id: 'Default', name: '工作' }, { id: 'Profile 1', name: '个人' }] }, { id: 'firefox', name: 'Firefox', profiles: [{ id: 'x', name: 'default' }] }];
      ck.domains = [{ domain: 'zhihu.com', count: 42 }, { domain: 'xiaohongshu.com', count: 31 }, { domain: 'bilibili.com', count: 18 }, { domain: 'weibo.com', count: 12 }, { domain: 'github.com', count: 9 }];
      ck.browserId = 'chrome'; ck.profileId = 'Default'; ck.checked = new Set(['zhihu.com']); ck.q = '';
      $('ckModal').classList.remove('hidden'); $('ckGo').classList.remove('hidden'); await renderCookieImport(false); return true`);
    await shot('cookie-import');
    return run(`const rows = document.querySelectorAll('#ckList .ck-row').length; const first = document.querySelector('#ckList .ck-row span').textContent;
      const q = $('ckQ'); q.value = 'bili'; q.dispatchEvent(new Event('input')); const filtered = document.querySelectorAll('#ckList .ck-row').length;
      const go = $('ckGo').textContent; const opts = $('ckFrom').options.length;
      $('ckModal').classList.add('hidden');
      return (rows === 5 && first === 'zhihu.com' && filtered === 1 && /1/.test(go) && opts === 3 && __smokeErrs.length === 0) || JSON.stringify({ rows, first, filtered, go, opts, errs: __smokeErrs });`);
  });
  await check('设置：每个页面都能打开、没有报错', () =>
    run(`for (const tab of ['account','models','behavior','safety','appearance','mcp','remote','experts','schedules','usage','feedback','data','about']) { openSettings(tab); await new Promise(r => setTimeout(r, 250)); }
      document.getElementById('settingsModal').classList.add('hidden');
      return __smokeErrs.length === 0 || __smokeErrs.join(' | ');`));

  await check('输入框：/ 弹出命令列表，Esc 关闭', () =>
    run(`await newChatIn(''); const ta = $('input'); ta.focus(); ta.value = '/'; ta.selectionStart = ta.selectionEnd = 1; ta.dispatchEvent(new Event('input'));
      await new Promise(r => setTimeout(r, 120)); const n = document.querySelectorAll('.cmp-sug .pick-item').length;
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); ta.value = '';
      return (n >= 5 && !document.querySelector('.cmp-sug')) || ('命令数 ' + n);`));

  await check('插件：页面能打开，已装插件的命令出现在 / 列表、状态不报错', () =>
    run(`const before = __smokeErrs.length; connMode = 'plugin'; await openConnectors('mine');
      const list = (await window.api.pluginsList()).plugins || []; const cmds = await window.api.pluginsCommands();
      // 插件卡片是异步渲染的（机器忙时 800ms 不一定画完）：等卡片数对上，最多 6 秒
      let cards = 0;
      for (let i = 0; i < 60 && (cards = document.querySelectorAll('#connGrid .conn-item').length) !== list.length; i++) await new Promise(r => setTimeout(r, 100)); $('connModal').classList.add('hidden'); connMode = 'mcp';
      const bad = list.filter((p) => p.enabled && pluginHealth(p)?.cls === 'err').map((p) => p.name);
      return (__smokeErrs.length === before && cards === list.length && cmds.length === list.filter((p) => p.enabled).reduce((n, p) => n + p.commands.length, 0) && !bad.length) || JSON.stringify({ errs: __smokeErrs.slice(before), cards, n: list.length, bad });`));

  await check('打开不存在的对话：提示、不报错', () =>
    run(`const before = __smokeErrs.length; await openConv('zzsmokemissing'); await new Promise(r => setTimeout(r, 200));
      return (__smokeErrs.length === before && [...document.querySelectorAll('.toast')].some(t => t.textContent.includes(T('convMissing')))) || __smokeErrs.slice(before).join(' | ') || '没有提示';`));

  await check('任务清单：最终回答时自动打勾（模型没再调用 update_plan），重新打开对话也显示全部完成', () =>
    run(`const plan = { items: [{ content: '读资料', status: 'completed' }, { content: '出偏差表', status: 'in_progress' }] };
      const msgs = [{ role: 'system', content: 's' }, { role: 'user', content: '做个表' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'p1', type: 'function', function: { name: 'update_plan', arguments: JSON.stringify(plan) } }] },
        { role: 'tool', tool_call_id: 'p1', content: '已更新计划' },
        { role: 'assistant', content: '做好了', planDone: true }];
      clearPlanDock();
      renderRange(msgs, 0, msgs.length, null, {}, false);
      const ok = planItems && planItems.length === 2 && planItems.every((x) => x.status === 'completed');
      const msgs2 = msgs.map((m) => ({ ...m, planDone: undefined }));
      clearPlanDock();
      renderRange(msgs2, 0, msgs2.length, null, {}, false);
      const still = planItems && planItems[1].status === 'in_progress';
      clearPlanDock();
      return (ok && still) || JSON.stringify({ ok, still });`));

  const pid = await run(`const p = (await window.api.canvasCall('create', '冒烟测试-临时')).data; await window.api.canvasCall('addShot', p.id, { title: '二' }); return p.id`);
  cleanup.projects.add(pid);
  await check('新对话选了文件夹后能点 × 取消关联，变回纯聊天', () =>
    run(`const dir = ${JSON.stringify(os.tmpdir())};
      await newChatIn(dir);
      await new Promise((r) => setTimeout(r, 300));
      const b = document.getElementById('wsClear');
      if (!b || b.classList.contains('hidden')) return '选了文件夹后没有出现 ×';
      b.click();
      await new Promise((r) => setTimeout(r, 500));
      if (settings.workspace) return '点了 × 还关联着：' + settings.workspace;
      if (!b.classList.contains('hidden')) return '取消后 × 还在';
      return document.getElementById('wsName').textContent.length > 0 || '文件夹按钮没有文字';`));
  await check('画布：打开、卡片、适应全部、快捷键缩放', () =>
    run(`await canvasUI.open('${pid}'); await new Promise(r => setTimeout(r, 500)); const st = canvasUI.state; document.activeElement?.blur();
      const K = (key, o = {}) => document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...o }));
      const cards = document.querySelectorAll('.cv-card[data-id]').length; K('='); const zin = st.zoom; K('0'); const fit = st.zoom;
      return (cards === 2 && zin > 1 && fit <= 1) || { cards, zin, fit };`));
  await check('画布：教程弹窗能打开、内容简短', async () => {
    await run(`document.getElementById('cvHelp').click(); await new Promise(r => setTimeout(r, 200)); return true`);
    await shot('canvas-help');
    return run(`const box = document.querySelector('#cvModalBox .cv-help'); const n = box ? box.textContent.length : 0; document.querySelector('#cvModalBox [data-close]')?.click(); await new Promise(r => setTimeout(r, 100));
      return (n > 100 && n < 500) || ('字数 ' + n);`);
  });
  await check('画布：一键出片弹出样片 / 全片两个选项和价格，取消不生成', async () => {
    await run(`document.getElementById('cvProduce').click(); for (let i = 0; i < 40 && !document.querySelector('#cvModalBox .cvpd-opt'); i++) await new Promise(r => setTimeout(r, 150));`);
    await shot('produce-dialog');
    return run(`const opts = document.querySelectorAll('#cvModalBox .cvpd-opt').length;
      const txt = document.getElementById('cvModalBox').textContent; document.querySelector('#cvModalBox [data-close]')?.click(); await new Promise(r => setTimeout(r, 100));
      const pipe = document.getElementById('cvPipe').textContent.trim();
      return (opts === 2 && /额度|credits/.test(txt) && document.getElementById('cvModal').classList.contains('hidden') && !pipe) || { opts, txt: txt.slice(0, 200), pipe };`);
  });
  await check('画布：勾选后按 Delete 弹出应用内确认框，Esc 关闭', () =>
    run(`const cb = document.querySelector('.cv-card[data-id] .cvc-sel input'); cb.focus(); cb.click(); await new Promise(r => setTimeout(r, 120));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true })); await new Promise(r => setTimeout(r, 150));
      const shown = !document.getElementById('cvModal').classList.contains('hidden');
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); await new Promise(r => setTimeout(r, 100));
      return (shown && document.getElementById('cvModal').classList.contains('hidden') && canvasUI.state.open) || { shown };`));
  await check('画布：画风卡片有 6 张样图，点一张写进项目', async () => {
    await run(`document.getElementById('cvStyle').click(); for (let i = 0; i < 30 && !document.querySelector('#cvModalBox .cvs-card img'); i++) await new Promise(r => setTimeout(r, 100));
      await Promise.all([...document.querySelectorAll('#cvModalBox .cvs-card img')].map(im => im.complete ? 0 : new Promise(r => (im.onload = im.onerror = r)))); return true`);
    await shot('canvas-styles');
    return run(`const imgs = [...document.querySelectorAll('#cvModalBox .cvs-card img')]; const loaded = imgs.filter(im => im.naturalWidth > 0).length; const cards = document.querySelectorAll('#cvModalBox .cvs-card').length;
      document.querySelector('#cvModalBox .cvs-card[data-ok="anime"]').click(); await new Promise(r => setTimeout(r, 400));
      const st = (await window.api.canvasCall('open', '${pid}')).data.style; const btn = document.getElementById('cvStyle').textContent;
      return (imgs.length === 6 && loaded === 6 && cards === 7 && st === 'anime' && /日系|Anime/.test(btn)) || { imgs: imgs.length, loaded, cards, st, btn };`);
  });
  await check('画布：配音弹窗有试听按钮，样音能放', async () => {
    await run(`const p = (await window.api.canvasCall('open', '${pid}')).data; await window.api.canvasCall('updateShot', '${pid}', p.shots[1].id, { narration: '从前有一只小兔子。' });
      await canvasUI.open('${pid}'); await new Promise(r => setTimeout(r, 300));
      document.getElementById('cvVoice').click(); for (let i = 0; i < 30 && !document.getElementById('cvvListen'); i++) await new Promise(r => setTimeout(r, 100)); return true`);
    return run(`const b = document.getElementById('cvvListen'); if (!b) return '没有试听按钮';
      const au = new Audio('samples/voices/Kiki.mp3'); const dur = await new Promise(r => { au.onloadedmetadata = () => r(au.duration); au.onerror = () => r(-1); });
      document.querySelector('#cvModalBox [data-close]')?.click(); await new Promise(r => setTimeout(r, 100));
      return (dur > 1 && dur < 15) || ('样音时长 ' + dur);`);
  });
  await check('画布：同一镜两个版本能并排对比，重做按钮写着价格', async () => {
    const sample = path.join(ROOT, 'src', 'renderer', 'samples', 'styles');
    await run(`const p = (await window.api.canvasCall('open', '${pid}')).data; const sid = p.shots[0].id;
      const a = (await window.api.canvasCall('importAssets', '${pid}', [${JSON.stringify(path.join(sample, 'clay.jpg'))}, ${JSON.stringify(path.join(sample, 'ink.jpg'))}])).data;
      const ids = (Array.isArray(a) ? a : a.added || []).map(x => x.id || x);
      for (const id of ids) await window.api.canvasCall('assetAsVersion', '${pid}', sid, id);
      await new Promise(r => setTimeout(r, 400)); document.querySelector('.cv-card[data-id="' + sid + '"]').click(); await new Promise(r => setTimeout(r, 400));
      const cmp = document.querySelector('#cvpVers [data-a="cmp"]'); window.__cmpId = cmp?.closest('.cvv')?.dataset.id; cmp?.click(); for (let i = 0; i < 20 && !document.querySelector('#cvModalBox .cvc'); i++) await new Promise(r => setTimeout(r, 100));
      await Promise.all([...document.querySelectorAll('#cvModalBox .cvc img')].map(im => im.complete ? 0 : new Promise(r => (im.onload = im.onerror = r)))); return true`);
    await shot('canvas-compare');
    return run(`const cols = document.querySelectorAll('#cvModalBox .cvc-col').length; const gen = document.getElementById('cvpGen')?.textContent || '';
      document.querySelector('#cvModalBox [data-ok]')?.click(); await new Promise(r => setTimeout(r, 400));
      const p = (await window.api.canvasCall('open', '${pid}')).data; const s = p.shots[0]; const adoptedOld = !!window.__cmpId && s.adopted.image === window.__cmpId;
      return (cols === 2 && /重新生成|Regenerate/.test(gen) && /约|about/.test(gen) && adoptedOld) || { cols, gen, adoptedOld };`);
  });
  await check('画布：镜头都做好了时一键出片只问要不要合成（不扣额度），点了打开合成窗口', async () => {
    await run(`const p = (await window.api.canvasCall('open', '${pid}')).data; await window.api.canvasCall('updateShot', '${pid}', p.shots[1].id, { narration: '' }); // 去掉上一项写的台词：不然要配音，不算「都做好了」
      await canvasUI.open('${pid}'); await new Promise(r => setTimeout(r, 300));
      document.getElementById('cvProduce').click(); for (let i = 0; i < 40 && !document.querySelector('#cvModalBox .cvpd-done'); i++) await new Promise(r => setTimeout(r, 150)); return true`);
    await shot('produce-all-done');
    return run(`const box = document.getElementById('cvModalBox'); const done = !!box.querySelector('.cvpd-done'); const opts = box.querySelectorAll('.cvpd-opt').length; const blank = /二/.test(box.textContent);
      box.querySelector('[data-ok]').click(); for (let i = 0; i < 40 && !document.querySelector('#cvModalBox select, #cvModalBox .cvc-opt, #cvModalBox input'); i++) await new Promise(r => setTimeout(r, 150));
      const composeOpen = !document.getElementById('cvModal').classList.contains('hidden'); document.querySelector('#cvModalBox [data-close]')?.click(); await new Promise(r => setTimeout(r, 150));
      return (done && opts === 0 && blank && composeOpen) || { done, opts, blank, composeOpen };`);
  });
  await check('画布：设置盖在上面时 Esc 只关设置', () =>
    run(`openSettings('about'); await new Promise(r => setTimeout(r, 200)); document.activeElement?.blur();
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); await new Promise(r => setTimeout(r, 150));
      const ok = document.getElementById('settingsModal').classList.contains('hidden') && canvasUI.state.open; canvasUI.close(); return ok || '画布被一起关了';`));

  await check('侧栏快捷键：Mac 认 ⌘B、不认 Ctrl+B', () =>
    run(`if (!/Mac/.test(navigator.platform)) return true; const c0 = document.body.classList.contains('side-collapsed');
      const K = (o) => document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true, cancelable: true, ...o }));
      K({ ctrlKey: true }); const a = document.body.classList.contains('side-collapsed') !== c0; K({ metaKey: true }); const b = document.body.classList.contains('side-collapsed') !== c0; if (b) K({ metaKey: true });
      return (!a && b) || { ctrlB: a, cmdB: b };`));

  await check('运行中排队：显示在输入框上方，↑ 拿回修改、× 删掉，结束后自动合成一条发出', () =>
    run(`const cid0 = currentConvId; currentConvId = 'smoke-queue'; setRunning(true);
      $('input').value = '第一条'; await submit(); $('input').value = '第二条'; await submit();
      const shown = document.querySelectorAll('#msgQueue .mq-item').length;
      $('input').value = ''; $('input').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })); await new Promise(r => setTimeout(r, 50));
      const pulled = $('input').value; const left = document.querySelectorAll('#msgQueue .mq-item').length;
      $('input').value = ''; await submit(); // 空输入 + 没附件 = 停止（这里没在跑，只是不报错）
      document.querySelector('#msgQueue .mq-del').click(); await new Promise(r => setTimeout(r, 50));
      const gone = !document.getElementById('msgQueue');
      $('input').value = '第三条'; await submit(); $('input').value = '第四条'; await submit();
      let sent = null; const sub0 = submit; submit = async () => { sent = $('input').value; $('input').value = ''; };
      setRunning(false); flushQueue('smoke-queue', true); submit = sub0;
      currentConvId = cid0; drawQueue();
      return (shown === 2 && pulled === '第二条' && left === 1 && gone && sent === '第三条\\n\\n第四条' && !document.getElementById('msgQueue')) || { shown, pulled, left, gone, sent };`));

  if (WITH_CHAT) {
    const wait = `const tw = Date.now(); await new Promise(r => setTimeout(r, 1500)); while (running && Date.now() - tw < 120000) await new Promise(r => setTimeout(r, 300));`;
    await check('对话：发消息能收到回复', async () => {
      const r = await run(`await newChatIn(''); $('input').value = '只回复两个字：正常'; await submit(); ${wait} return { id: currentConvId, text: [...document.querySelectorAll('.msg.assistant')].pop()?.textContent || '' }`);
      cleanup.convs.add(r.id);
      return r.text.includes('正常') || r.text.slice(0, 80) || '没有回复';
    });
    await check('对话：停止后保留已写内容（标记已停止）', async () => {
      const r = await run(`await newChatIn(''); $('input').value = '写一篇 1500 字的文章，按顺序介绍中国历代王朝'; await submit(); // 内容要长：停止时回答一定还在写
        const t0 = Date.now(); while (!(streamEl && streamText.length >= 120) && Date.now() - t0 < 60000) await new Promise(r => setTimeout(r, 100)); // 直接看这次回答已收到的文字，不依赖界面刷新
        window.api.stop(currentConvId); await new Promise(r => setTimeout(r, 1500));
        const c = await window.api.openConv(currentConvId); return { id: currentConvId, last: c.messages[c.messages.length - 1] };`);
      cleanup.convs.add(r.id);
      return (r.last?.role === 'assistant' && r.last.stopped === true && r.last.content.length > 50) || JSON.stringify(r.last || {}).slice(0, 200);
    });
    await check('对话：回答中途插话，不打断，写完后接着回答插的话', async () => {
      const r = await run(`await newChatIn(''); $('input').value = '用 5 句话介绍咖啡的历史'; await submit();
        const t0 = Date.now(); while (!(streamEl && streamText.length >= 20) && Date.now() - t0 < 60000) await new Promise(r => setTimeout(r, 100));
        $('input').value = '另外，1+1 等于几？只回数字'; await submit(); const queued = document.querySelectorAll('#msgQueue .mq-item').length; ${wait}
        const c = await window.api.openConv(currentConvId); return { id: currentConvId, queued, roles: c.messages.map(m => m.role + (m.stopped ? '!' : '') + (m.steer ? '^' : '')), last: c.messages[c.messages.length - 1]?.content || '' };`);
      cleanup.convs.add(r.id);
      const roles = r.roles.join(',');
      // 插话可能赶上（同一轮里接着答：user^），也可能刚好没赶上（结束后自动作为下一条发出：user）；都不能打断第一段回答
      return (r.queued === 1 && /^system,user,assistant,user\^?,assistant$/.test(roles) && /2/.test(r.last)) || { roles, queued: r.queued, last: r.last.slice(0, 80) };
    });
    await check('对话：刚发出就插话（还没开始回答）也能收下', async () => {
      const r = await run(`await newChatIn(''); $('input').value = '用 3 句话介绍茶的历史'; await submit();
        await new Promise(r => setTimeout(r, 300)); $('input').value = '改成只要 1 句英文'; await submit(); ${wait}
        const c = await window.api.openConv(currentConvId); return { id: currentConvId, steered: c.messages.some(m => m.role === 'user' && m.steer) };`);
      cleanup.convs.add(r.id);
      return r.steered || '插话被拒收了';
    });
  }

  await check('提问卡片：点选项就作答，卡片变成已答', async () => {
    await run(`await newChatIn(''); showConfirm({ id: 'smoke-ask', convId: currentConvId, tool: 'ask_user', title: '这份周报按什么格式整理？', ask: { options: [{ label: '表格', detail: '一行一项，适合汇报' }, { label: '分点列表', detail: '简洁好读' }, { label: '完整文档', detail: '带标题和小结' }] } }); await new Promise(r => setTimeout(r, 200)); return true`);
    await shot('ask-card');
    return run(`const c = document.getElementById('ask-smoke-ask'); const n = c?.querySelectorAll('.ask-opt').length; c.querySelector('.ask-opt[data-i="1"]').click(); await new Promise(r => setTimeout(r, 100));
      const done = c.classList.contains('done') && /分点列表/.test(c.textContent); c.remove(); return (n === 3 && done) || { n, done, t: c.textContent.slice(0, 80) };`);
  });
  await check('全程没有界面报错', () => run(`return __smokeErrs.length === 0 || __smokeErrs.join(' | ')`));
} catch (e) {
  failed++;
  console.log('FAIL - 运行出错：' + e.message);
} finally {
  // ---------- 清理测试数据 ----------
  try {
    for (const id of cleanup.projects) await run(`await window.api.canvasCall('remove', '${id}'); return true`);
    for (const id of cleanup.convs) await run(`await window.api.deleteConv('${id}'); return true`);
    await run(`canvasUI.close(); await newChatIn(''); return true`);
  } catch {}
  try {
    ws?.close();
  } catch {}
  app.kill();
  killDev();
}
console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
process.exit(failed ? 1 : 0);
