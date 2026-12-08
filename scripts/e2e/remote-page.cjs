// 手机远程控制网页（ruoyi-admin/.../aidesk-web）端到端测试：模拟服务器转发 + 模拟电脑端，打开真实网页点一遍。
// 盯着这些年出过的问题：回答送不到、切后台回来确认卡片没了、命令一直等、只发出一张图、通知点进来开错对话……
const path = require('path');
const { startServer, json, sleep, openPage, eq, ok, run } = require('../lib/webtest.cjs');

const WEB = path.join(__dirname, '..', '..', '..', 'ruoyi-admin', 'src', 'main', 'resources', 'aidesk-web');

// ---------- 模拟服务器 + 电脑 ----------
let seq = 0;
const events = []; // {seq, ...e}
const waiters = [];
const cmds = []; // 电脑收到的命令
let cmdN = 0;
const desk = {
  paired: true,
  pk: 'PK-1',
  convs: {}, // id -> conv
  confirmDone: true,
  holdSend: 0, // send 命令延迟多久回复
  silent: new Set(), // 这些命令不回复
};
function emit(e) {
  events.push({ ...e, seq: ++seq });
  while (waiters.length) waiters.shift()();
}
const reply = (id, data, okv = true, error) => emit({ type: 'reply', id, ok: okv, data, error });
function deskHandle(c) {
  cmds.push(c);
  if (desk.silent.has(c.type)) return;
  const p = c.payload || {};
  const r = (d) => reply(c.id, d);
  switch (c.type) {
    case 'ping':
      return r({ name: '测试电脑', paired: desk.paired, running: [] });
    case 'pair':
      desk.paired = true;
      return r({ pk: desk.pk });
    case 'get_models':
      return r({ platform: [{ id: 'm1', name: '模型A', label: '模型A' }], own: [], current: 'P::m1' });
    case 'list_experts':
      return r({ list: [], default: '' });
    case 'list_workspaces':
      return r({ list: [] });
    case 'list_convs':
      return r(Object.values(desk.convs).map((x) => ({ id: x.id, title: x.title, updatedAt: Date.now(), running: x.running })));
    case 'get_conv': {
      const x = desk.convs[p.id];
      return x ? r(x) : reply(c.id, null, false, 'not_found');
    }
    case 'send': {
      const id = p.convId || 'c-new';
      desk.convs[id] ||= { id, title: '新对话', messages: [], running: true };
      desk.convs[id].messages.push({ role: 'user', text: p.text, files: (p.files || []).map((f) => f.name) });
      return setTimeout(() => r({ convId: id, title: '新对话' }), desk.holdSend);
    }
    case 'confirm':
      return r({ done: desk.confirmDone });
    case 'stop':
      return r({});
    default:
      return r({});
  }
}

run(async () => {
  const srv = await startServer([{ prefix: '/', dir: WEB }], async (req, res, body, u) => {
    const p = u.pathname;
    if (!p.startsWith('/aidesk/')) return false;
    if (p === '/aidesk/auth/me') return json(res, { code: 200, data: { quota: { planName: '免费版', dailyQuota: 0, monthlyQuota: 1000000, extraTokens: 0, remaining: 800000 } } });
    if (p === '/aidesk/settings') return json(res, { code: 200, data: {} });
    if (p === '/aidesk/remote/devices') return json(res, { code: 200, data: { devices: [{ id: 'd1', name: '测试电脑', online: true, seq }] } });
    if (p === '/aidesk/remote/command') {
      const id = 'k' + ++cmdN;
      setTimeout(() => deskHandle({ id, type: body.type, payload: body.payload }), 20);
      return json(res, { code: 200, data: { id } });
    }
    if (p === '/aidesk/remote/events') {
      const after = Number(u.searchParams.get('after') || 0);
      const pick = () => events.filter((e) => e.seq > after);
      if (!pick().length) await Promise.race([new Promise((r) => waiters.push(r)), sleep(800)]);
      return json(res, { code: 200, data: { online: true, seq, events: pick() } });
    }
    if (p === '/aidesk/remote/upload') return json(res, { code: 200, data: { key: 'up/' + body.name, putUrl: '/put/' + encodeURIComponent(body.name) } });
    return json(res, { code: 200, data: {} });
  });
  // 上传：慢一点，好检查「还没传完时」的状态
  const put = srv.log; // 只用来查
  const origin = srv.url;

  const page = await openPage(origin + '/');
  await page.load();
  await page.eval(`localStorage.setItem('shuttle.token','tok');localStorage.setItem('shuttle.uid','u1')`);

  // ---- 1. 配对：没配对的电脑 → 配对页 → 拿到密钥，之后每条命令都带上 ----
  desk.paired = false;
  await page.load();
  ok('没配对时进配对页', await page.waitFor(`!$('pairView').classList.contains('hidden')`));
  ok('配对码 6 位', /^\d{6}$/.test(await page.text('#pairCode')));
  await page.click('#pairBtn');
  ok('配对后进入对话页', await page.waitFor(`!$('chatView').classList.contains('hidden')`));
  eq('配对密钥存下来了', await page.eval(`localStorage.getItem('shuttle.pk:d1')`), 'PK-1');
  await sleep(300);
  const afterPair = cmds.filter((c) => c.type !== 'pair').slice(-1)[0];
  eq('之后的命令带着密钥', afterPair.payload._pk, 'PK-1');
  ok('命令都声明支持密钥', cmds.every((c) => c.payload._pkv === 1));

  // ---- 2. 发一句话 → 流式回答 → 结束后用电脑上的完整内容刷新 ----
  await page.eval(`$('input').value='你好';$('sendBtn').click()`);
  ok('发出 send 命令', await page.waitFor(`convId === 'c-new'`));
  eq('send 带上文字', cmds.find((c) => c.type === 'send').payload.text, '你好');
  ok('出现自己的消息', await page.waitFor(`[...document.querySelectorAll('#log .msg.user, #log .user')].some(x=>x.textContent.includes('你好'))`));
  eq('发出去后输入框清空', await page.eval(`$('input').value`), '');
  ok('发送键变成停止', await page.eval(`$('sendBtn').classList.contains('stop')`));
  emit({ type: 'assistant-start', convId: 'c-new' });
  emit({ type: 'assistant-delta', convId: 'c-new', text: '你好，' });
  emit({ type: 'assistant-delta', convId: 'c-new', text: '我是助手' });
  ok('流式回答显示出来', await page.waitFor(`$('log').textContent.includes('你好，我是助手')`));
  // 别的对话的进度不能画进当前对话
  emit({ type: 'assistant-delta', convId: 'c-other', text: '串台了' });
  await sleep(400);
  ok('别的对话的进度不显示', !(await page.eval(`$('log').textContent.includes('串台了')`)));
  desk.convs['c-new'] = { id: 'c-new', title: '新对话', running: false, messages: [{ role: 'user', text: '你好' }, { role: 'assistant', text: '你好，我是助手（完整版）' }] };
  const getsBefore = cmds.filter((c) => c.type === 'get_conv').length;
  emit({ type: 'done', convId: 'c-new' });
  ok('答完发送键恢复', await page.waitFor(`!$('sendBtn').classList.contains('stop')`));
  ok('答完重新拉一次完整对话', await page.waitFor(`$('log').textContent.includes('完整版')`, 3000));
  ok('get_conv 被调用', cmds.filter((c) => c.type === 'get_conv').length > getsBefore);

  // ---- 3. 回答到一半重新打开：前半段 + 没答的确认卡片都要画回来；确认超时显示「已超时」 ----
  desk.convs['c-run'] = {
    id: 'c-run', title: '跑着的', running: true,
    messages: [{ role: 'user', text: '帮我清理' }],
    partial: '我先看看文件夹里有什么',
    confirms: [{ id: 'cf1', title: '运行命令', tool: 'run_command', command: 'rm -rf tmp' }],
  };
  await page.eval(`openConv('c-run')`);
  ok('写到一半的回答画回来', await page.waitFor(`$('log').textContent.includes('我先看看文件夹里有什么')`));
  ok('确认卡片画回来', await page.waitFor(`!!document.querySelector('.confirm[data-id="cf1"] .yes')`));
  ok('确认卡片显示命令', (await page.text('.confirm[data-id="cf1"] pre')).includes('rm -rf tmp'));
  desk.confirmDone = false; // 电脑上已经处理过 / 任务已停止
  await page.click('.confirm[data-id="cf1"] .yes');
  ok('确认已过期时显示超时，不显示已允许', await page.waitFor(`document.querySelector('.confirm[data-id="cf1"]').classList.contains('done')`));
  const cfText = await page.text('.confirm[data-id="cf1"]');
  ok('卡片文案是超时', cfText.includes(await page.eval(`T('timedOut')`)));
  eq('confirm 命令带着卡片 id', cmds.filter((c) => c.type === 'confirm').slice(-1)[0].payload.id, 'cf1');
  desk.confirmDone = true;

  // ---- 4. 回答中 20 秒没收到进度：自动补拉一次（有确认卡片挂着时不拉，免得卡片被冲掉） ----
  desk.convs['c-run'].confirms = [];
  await page.eval(`openConv('c-run')`);
  await page.waitFor(`convRunning === true && !document.querySelector('.confirm:not(.done)')`);
  desk.convs['c-run'].partial = '我先看看文件夹里有什么，找到 3 个文件';
  const g1 = cmds.filter((c) => c.type === 'get_conv').length;
  await page.eval(`lastLiveAt = Date.now() - 30000`);
  ok('卡住 20 秒后自动补拉', await page.waitFor(`$('log').textContent.includes('找到 3 个文件')`, 4000));
  ok('补拉用的是 get_conv', cmds.filter((c) => c.type === 'get_conv').length > g1);

  // ---- 5. 切到后台：停掉长轮询、告诉服务器；等着回复的命令立即失败，按钮不会一直灰着 ----
  desk.convs['c-run'].running = false;
  await page.eval(`openConv('c-run')`);
  await page.waitFor(`convRunning === false`);
  desk.silent.add('send');
  const byes = () => srv.log.filter((l) => l.path === '/aidesk/remote/bye').length;
  // 5a. 命令已经发到电脑、在等回复时切后台
  await page.eval(`$('input').value='第二句';$('sendBtn').click()`);
  ok('等回复时命令记在等待表里', await page.waitFor(`pending.size === 1`));
  await page.eval(`pauseLoop()`);
  ok('切后台后等待的命令立即失败、按钮恢复', await page.waitFor(`$('sendBtn').disabled === false && pending.size === 0`, 2000));
  await page.eval(`paused = false; startLoop()`);
  // 5b. 命令还在发往服务器的路上就切后台（点完发送马上切走）
  await page.eval(`$('input').value='第二句';$('sendBtn').click()`);
  ok('发送中按钮禁用', await page.waitFor(`$('sendBtn').disabled === true`));
  const b0 = byes();
  await page.eval(`pauseLoop()`);
  ok('切后台后发送按钮恢复可点', await page.waitFor(`$('sendBtn').disabled === false`, 2000));
  ok('切后台时告诉服务器断开', await (async () => { for (let i = 0; i < 40 && byes() <= b0; i++) await sleep(50); return byes() > b0; })());
  eq('等待中的命令清空', await page.eval(`pending.size`), 0);
  desk.silent.delete('send');
  // 切回前台：重新连上、刷新当前对话
  const g2 = cmds.filter((c) => c.type === 'get_conv').length;
  await page.setVisible(false);
  await page.setVisible(true);
  ok('切回前台重新拉当前对话', await page.waitFor(`true`) && (await (async () => { for (let i = 0; i < 40; i++) { if (cmds.filter((c) => c.type === 'get_conv').length > g2) return true; await sleep(50); } return false; })()));

  // ---- 6. 一次选多张照片：上传完之前不能发；全部带上；等回复期间新加的附件留着 ----
  await page.eval(`{
    window.__origFetch ||= window.fetch;
    window.fetch = (u, o) => String(u).startsWith('/put/') ? new Promise(r => setTimeout(() => r(new Response('', {status: 200})), 400)) : window.__origFetch(u, o);
    const dt = new DataTransfer();
    for (const n of ['a.txt','b.txt','c.txt']) dt.items.add(new File(['x'.repeat(100)], n, { type: 'text/plain' }));
    $('fileInput').files = dt.files;
    $('fileInput').dispatchEvent(new Event('change'));
  }`);
  await sleep(60);
  eq('三个文件立刻都在列表里', await page.eval(`pendingFiles.length`), 3);
  const sendsBefore = cmds.filter((c) => c.type === 'send').length;
  await page.eval(`$('input').value='看看这几个';$('sendBtn').click()`);
  await sleep(200);
  eq('没传完不发出去', cmds.filter((c) => c.type === 'send').length, sendsBefore);
  ok('三个都传完', await page.waitFor(`pendingFiles.length === 3 && pendingFiles.every(f => f.key)`, 4000));
  desk.holdSend = 800;
  await page.eval(`$('sendBtn').click()`);
  await sleep(150);
  // 等回复期间又选了一个
  await page.eval(`{
    const dt = new DataTransfer(); dt.items.add(new File(['y'], 'd.txt', { type: 'text/plain' }));
    $('fileInput').files = dt.files; $('fileInput').dispatchEvent(new Event('change'));
  }`);
  ok('send 发出', await page.waitFor(`$('sendBtn').disabled === false`, 3000));
  const sent = cmds.filter((c) => c.type === 'send').slice(-1)[0];
  eq('一次带上全部三个文件', (sent.payload.files || []).map((f) => f.name), ['a.txt', 'b.txt', 'c.txt']);
  eq('等回复期间新加的附件还在', await page.eval(`pendingFiles.map(f => f.name)`), ['d.txt']);
  desk.holdSend = 0;
  await page.eval(`pendingFiles = []; renderFiles(); window.fetch = window.__origFetch; 0`);

  // ---- 7. 锁屏后解锁：重新连上 ----
  await page.eval(`lock()`);
  ok('锁屏遮罩出现', await page.waitFor(`!$('lock').classList.contains('hidden')`));
  const pings = cmds.filter((c) => c.type === 'ping').length;
  await page.click('#unlockBtn');
  ok('解锁后遮罩消失', await page.waitFor(`$('lock').classList.contains('hidden')`));
  ok('解锁时 ping 电脑', cmds.filter((c) => c.type === 'ping').length > pings);

  // ---- 8. 服务器重启（reset）：从最新开始并重新拉当前对话 ----
  // （reset 由服务端返回，这里直接调 handle 路径不好模拟，跳过；长轮询逻辑已覆盖在上面）

  page.close();

  // ---- 9. 从通知点进来：打开通知里的那个对话，而不是新对话 ----
  desk.convs['c-push'] = { id: 'c-push', title: '通知里的对话', running: false, messages: [{ role: 'assistant', text: '这是通知对应的回答' }] };
  const p2 = await openPage(origin + '/');
  await p2.load();
  await p2.eval(`localStorage.setItem('shuttle.token','tok');localStorage.setItem('shuttle.uid','u1');localStorage.setItem('shuttle.pk:d1','PK-1')`);
  await p2.load(origin + '/?conv=c-push&device=d1');
  ok('通知点进来打开对应对话', await p2.waitFor(`convId === 'c-push' && $('log').textContent.includes('这是通知对应的回答')`, 6000));
  ok('地址栏去掉了参数', !(await p2.eval(`location.search`)).includes('conv='));
  await sleep(500);
  eq('之后没被新对话冲掉', await p2.eval(`convId`), 'c-push');
  ok('页面没有报错', !p2.errors.length || (console.log('  页面报错：', p2.errors.slice(0, 3)), false));
  p2.close();
  srv.close();
  void put;
});
