// 网页版聊天（shuttle-site/chat）端到端测试：模拟后端，打开真实页面走一遍登录、提问、切对话、带图、生图、云端同步。
const path = require('path');
const { startServer, json, sleep, openPage, eq, ok, run } = require('../lib/webtest.cjs');

const REPO = path.join(__dirname, '..', '..', '..');
const CHAT = path.join(REPO, 'shuttle-site', 'chat');
const WEB = path.join(REPO, 'ruoyi-admin', 'src', 'main', 'resources', 'aidesk-web');

const llmCalls = []; // 每次问答请求的 body
let llm = null; // (body, res) => 自定义回答；null 用默认
const cloud = new Map(); // 云端对话 id -> {id,title,model,updatedAt,messages}
const puts = [];
const deletes = [];
let imgGen = null;

function sse(res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  return {
    send: (obj) => res.write('data: ' + JSON.stringify(obj) + '\n\n'),
    delta: (text) => res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: text } }] }) + '\n\n'),
    end: () => (res.write('data: [DONE]\n\n'), res.end()),
  };
}
async function until(fn, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (fn()) return true;
  return !!fn();
}
const quota = { planName: '免费版', planLevel: 0, dailyQuota: 0, monthlyQuota: 3000000, extraTokens: 0, remaining: 2500000 };

run(async () => {
  const srv = await startServer(
    [
      { prefix: '/aidesk/web/', dir: WEB },
      { prefix: '/chat/', dir: CHAT },
    ],
    async (req, res, body, u) => {
      const p = u.pathname;
      if (!p.startsWith('/aidesk/') || p.startsWith('/aidesk/web/')) return false;
      if (p === '/aidesk/auth/login') return json(res, body.password === 'pw' ? { code: 200, data: { token: 'tok', user: { id: 7, userName: 'tester', nickName: '测试' } } } : { code: 500, msg: 'bad_credentials' });
      if (p === '/aidesk/auth/me') return json(res, { code: 200, data: { user: { id: 7, userName: 'tester', nickName: '测试' }, quota } });
      if (p === '/aidesk/catalog')
        return json(res, {
          code: 200,
          data: {
            providers: [
              { code: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', label: 'DeepSeek V3' }] },
              { code: 'openrouter', name: 'OpenRouter', models: [{ id: 'anthropic/claude-haiku-5.5', label: 'Claude Haiku', supportsVision: true }] },
            ],
            imageModels: [{ provider: 'doubao', id: 'seedream' }],
          },
        });
      if (p === '/aidesk/llm/chat/completions') {
        llmCalls.push(body);
        if (llm) return (await llm(body, res), true);
        const s = sse(res);
        s.delta('收到：');
        s.delta(String(body.messages.at(-1).content?.[0]?.text ?? body.messages.at(-1).content).slice(0, 20));
        s.send({ x_quota: { billed: 1234, remaining: 2498766 } });
        s.end();
        return true;
      }
      if (p === '/aidesk/image/generations') return imgGen ? (await imgGen(body, res), true) : json(res, { code: 200, data: { images: [] } });
      if (p === '/aidesk/webchat/convs' && req.method === 'GET') return json(res, { code: 200, data: { convs: [...cloud.values()].map(({ messages, ...c }) => c) } });
      const m = /^\/aidesk\/webchat\/convs\/(.+)$/.exec(p);
      if (m && req.method === 'PUT') {
        puts.push({ id: m[1], ...body });
        cloud.set(m[1], { id: m[1], ...body });
        return json(res, { code: 200, data: {} });
      }
      if (m && req.method === 'GET') {
        const c = cloud.get(m[1]);
        return json(res, c ? { code: 200, data: c } : { code: 500, msg: 'not_found' });
      }
      if (m && req.method === 'DELETE') return (deletes.push(m[1]), cloud.delete(m[1]), json(res, { code: 200, data: {} }));
      return json(res, { code: 200, data: {} });
    },
  );
  const URL0 = srv.url + '/chat/';
  const page = await openPage(URL0, { width: 1280, height: 860 });
  await page.load();
  ok('模型列表加载', await page.waitFor(`catalog.length === 2 && model === 'deepseek:deepseek-chat'`));

  // ---- 1. 没登录先提问 → 弹登录 → 登录后自动把这句发出去 ----
  await page.eval(`input.value = '你好呀'; autosize(); $('composer').requestSubmit()`);
  ok('没登录时弹出登录框', await page.waitFor(`!$('authModal').classList.contains('hidden')`));
  await page.eval(`$('lgAccount').value='tester'; $('lgPassword').value='wrong'; $('loginForm').requestSubmit()`);
  ok('密码错误时提示', await page.waitFor(`$('lgErr').textContent.length > 0`));
  await page.eval(`$('lgPassword').value='pw'; $('loginForm').requestSubmit()`);
  ok('登录后自动发出刚才那句', await until(() => llmCalls.length === 1));
  const first = llmCalls[0];
  eq('请求用的是选中的模型', first.model, 'deepseek:deepseek-chat');
  eq('第一条是系统提示', first.messages[0].role, 'system');
  eq('最后一条是用户的话', first.messages.at(-1), { role: 'user', content: '你好呀' });
  ok('回答显示出来', await page.waitFor(`$('log').textContent.includes('收到：你好呀')`));
  ok('显示这次消耗', await page.waitFor(`$('log').textContent.includes('消耗')`));
  ok('剩余额度跟着更新', await page.waitFor(`me.quota.remaining === 2498766`));
  ok('对话上传到云端', await page.waitFor(`true`) && (await (async () => { for (let i = 0; i < 40 && !puts.length; i++) await sleep(50); return puts.length > 0; })()));
  const convA = await page.eval(`cur.id`);
  eq('云端保存了一问一答', cloud.get(convA)?.messages?.map((m) => m.role), ['user', 'assistant']);

  // ---- 2. 回答过程中新建对话：已经答出来的写回原对话，不写进新对话 ----
  llm = async (body, res) => {
    const s = sse(res);
    s.delta('第一段，');
    await sleep(1500);
    s.delta('第二段');
    s.end();
  };
  await page.eval(`input.value = '慢慢说'; autosize(); $('composer').requestSubmit()`);
  ok('回答进行中', await page.waitFor(`busy && $('log').textContent.includes('第一段')`));
  await page.click('#newChat');
  ok('新对话是空的', await page.waitFor(`!busy && cur === null`));
  await sleep(300);
  const a = await page.eval(`convs.find(c => c.id === ${JSON.stringify(convA)}).messages.map(m => [m.role, m.content, m.error || ''])`);
  eq('原对话还是 4 条', a.length, 4);
  ok('答了一半的内容留在原对话', a[3][1].includes('第一段'));
  eq('新对话里没有任何消息', await page.eval(`$('log').querySelectorAll('.msg').length`), 0);
  ok('原对话被停后也上传了', puts.filter((x) => x.id === convA).length >= 2);

  // ---- 3. 中途断流：保留已有内容并提示可能不完整 ----
  llm = async (body, res) => {
    const s = sse(res);
    s.delta('前半句');
    s.send({ error: { code: 'upstream_error', message: 'boom' } });
    s.end();
  };
  await page.eval(`input.value = '断流测试'; autosize(); $('composer').requestSubmit()`);
  ok('断流提示可能不完整', await page.waitFor(`!busy && $('log').textContent.includes('中途断了')`));
  ok('已有内容保留', await page.eval(`$('log').textContent.includes('前半句')`));

  // ---- 4. 只思考没写回答且扣了费：提示「只思考」 ----
  llm = async (body, res) => {
    const s = sse(res);
    s.send({ choices: [{ delta: { reasoning_content: '嗯……' } }] });
    s.send({ x_quota: { billed: 500 } });
    s.end();
  };
  await page.eval(`input.value = '空回答测试'; autosize(); $('composer').requestSubmit()`);
  ok('扣了费的空回答提示只思考', await page.waitFor(`!busy && $('log').textContent.includes('只思考')`));

  // ---- 5. 额度用完：提示并给出免费模型入口 ----
  llm = async (body, res) => json(res, { code: 500, msg: 'quota_exceeded' });
  await page.eval(`input.value = '没额度了'; autosize(); $('composer').requestSubmit()`);
  ok('额度用完给出免费模型入口', await page.waitFor(`!busy && !!document.querySelector('#log [data-free-model]')`));
  llm = null;

  // ---- 6. 带图：不能看图的模型拦住；能看图的模型只在最后一条带图；换回不能看图的模型还能接着聊 ----
  await page.eval(`newChat()`);
  await page.eval(`{
    const c = document.createElement('canvas'); c.width = 400; c.height = 300;
    const g = c.getContext('2d'); g.fillStyle = '#c33'; g.fillRect(0, 0, 400, 300);
    c.toBlob(b => addFiles([new File([b], 'red.png', { type: 'image/png' })]), 'image/png');
  }`);
  ok('图片读好了', await page.waitFor(`attachments.length === 1 && attachments[0].status === 'ready'`));
  ok('图片转成 JPEG', await page.eval(`attachments[0].dataUrl.startsWith('data:image/jpeg')`));
  const n0 = llmCalls.length;
  await page.eval(`input.value = '这是什么颜色'; autosize(); $('composer').requestSubmit()`);
  await sleep(400);
  eq('不能看图的模型不发请求', llmCalls.length, n0);
  eq('图片还留在待发送里', await page.eval(`attachments.length`), 1);
  await page.eval(`model = 'openrouter:anthropic/claude-haiku-5.5'; renderModels(); $('composer').requestSubmit()`);
  ok('换成能看图的模型后发出', await until(() => llmCalls.length === n0 + 1));
  const withImg = llmCalls.at(-1).messages.at(-1);
  ok('最后一条带着图片', Array.isArray(withImg.content) && withImg.content.some((x) => x.type === 'image_url'));
  await page.waitFor(`!busy`);
  await page.eval(`input.value = '再说说'; autosize(); $('composer').requestSubmit()`);
  ok('追问发出', await until(() => llmCalls.length === n0 + 2));
  await page.waitFor(`!busy`);
  const follow = llmCalls.at(-1).messages;
  ok('追问时旧图片不再重发', follow.every((m) => typeof m.content === 'string'));
  await page.eval(`model = 'deepseek:deepseek-chat'; renderModels(); input.value = '换模型接着聊'; autosize(); $('composer').requestSubmit()`);
  ok('换成不能看图的模型还能接着聊', await until(() => llmCalls.length === n0 + 3));
  ok('请求里没有图片', llmCalls.at(-1).messages.every((m) => typeof m.content === 'string'));

  // ---- 7. 生成图片：点停止马上结束，不一直转圈 ----
  imgGen = async (body, res) => {
    await sleep(4000);
    if (!res.writableEnded && !res.destroyed) json(res, { code: 200, data: { images: [{ b64: 'iVBORw0KGgo=', format: 'png' }], billed: 1000 } });
  };
  await page.eval(`newChat(); setImgMode(true); input.value = '一只猫'; autosize(); $('composer').requestSubmit()`);
  ok('开始画图', await page.waitFor(`busy && $('log').textContent.includes('正在画图')`));
  await page.eval(`$('composer').requestSubmit()`); // 忙的时候再点 = 停止
  ok('点停止后马上结束', await page.waitFor(`!busy`, 1500));
  ok('显示已停止', await page.waitFor(`$('log').textContent.includes('已停止')`));
  imgGen = async (body, res) => json(res, { code: 200, data: { images: [{ b64: 'iVBORw0KGgo=', format: 'png' }], billed: 1000, remaining: 2400000 } });
  await page.eval(`input.value = '一只狗'; autosize(); $('composer').requestSubmit()`);
  ok('生成成功显示张数', await page.waitFor(`!busy && $('log').textContent.includes('已生成 1 张图片')`));
  await page.eval(`setImgMode(false)`);
  ok('页面没有报错', !page.errors.length || (console.log('  页面报错：', page.errors.slice(0, 3)), false));
  page.close();

  // ---- 8. 重新打开页面：云端同步（本机没传上去的补传；云端新的列出来；别处删掉的本机也删） ----
  const p2 = await openPage(URL0, { width: 1280, height: 860 });
  await p2.load();
  const now = Date.now();
  cloud.set('remote-only', { id: 'remote-only', title: '别的设备上的对话', model: 'deepseek:deepseek-chat', updatedAt: now, messages: [{ role: 'user', content: '在手机上问的' }, { role: 'assistant', content: '手机上的回答' }] });
  cloud.set('stale', { id: 'stale', title: '本机改过', model: 'deepseek:deepseek-chat', updatedAt: now - 60000, messages: [{ role: 'user', content: '旧' }] });
  await p2.eval(`localStorage.setItem('shuttle.token','tok'); localStorage.setItem('shuttle.webchat.convs.7', JSON.stringify([
    { id: 'stale', title: '本机改过', model: 'deepseek:deepseek-chat', updatedAt: ${now}, synced: false, messages: [{ role: 'user', content: '旧' }, { role: 'user', content: '本机新加的' }] },
    { id: 'deleted-elsewhere', title: '别处删了', updatedAt: ${now - 5000}, synced: true, messages: [] },
  ])); 0`);
  const putsBefore = puts.length;
  await p2.load();
  ok('云端新对话出现在列表', await p2.waitFor(`$('convList').textContent.includes('别的设备上的对话')`));
  ok('别处删掉的本机也删', await p2.waitFor(`!$('convList').textContent.includes('别处删了')`));
  ok('本机没传上去的补传', await (async () => { for (let i = 0; i < 60; i++) { if (puts.slice(putsBefore).some((x) => x.id === 'stale')) return true; await sleep(50); } return false; })());
  eq('补传后云端是本机的新内容', cloud.get('stale').messages.length, 2);
  await p2.eval(`openConv('remote-only')`);
  ok('打开云端对话会下载内容', await p2.waitFor(`$('log').textContent.includes('手机上的回答')`));

  // ---- 9. 登录过期：回答请求返回 401 → 退出登录 ----
  llm = async (body, res) => json(res, { code: 401, msg: 'unauthorized' });
  await p2.eval(`newChat(); input.value = '过期了'; autosize(); $('composer').requestSubmit()`);
  ok('登录过期后变成未登录', await p2.waitFor(`!token && !$('loginBtn').classList.contains('hidden')`));
  ok('页面没有报错', !p2.errors.length || (console.log('  页面报错：', p2.errors.slice(0, 3)), false));
  p2.close();
  srv.close();
});
