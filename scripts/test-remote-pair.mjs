// 手机配对密钥：配对后发密钥、之后必须带对密钥；老网页（不声明 _pkv）照旧可用
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const remote = require('../src/remote.js');

let trusted = [];
const replies = [];
let approve = true;
remote.init({
  trusted: () => structuredClone(trusted), // 和真实设置一样：每次读出来是新副本
  setTrusted: (l) => (trusted = l),
  askPair: async () => approve,
  handlers: { ping: async () => ({ name: 'PC' }), list_convs: async (p) => ({ got: p }) },
  api: async (_u, { body }) => (replies.push(...body.events.filter((e) => e.type === 'reply')), { ok: true }),
  onStatus: () => {},
});
let failed = 0;
const eq = (name, a, b) => (JSON.stringify(a) === JSON.stringify(b) ? console.log('ok -', name) : (failed++, console.log('FAIL -', name, JSON.stringify(a), '!==', JSON.stringify(b))));
let n = 0;
async function send(type, payload, sid = 's1', wid = 'w1') {
  const id = 'c' + ++n;
  await remote._handleForTest({ id, sid, type, payload, from: { wid, name: 'phone' } });
  await new Promise((r) => setTimeout(r, 300)); // 等批量发送
  return replies.find((x) => x.id === id);
}

// 新网页配对：拿到密钥
const p = await send('pair', { code: '123456', _pkv: 1 });
eq('配对成功', p.ok, true);
const pk = p.data.pk;
eq('发了密钥', typeof pk === 'string' && pk.length > 20, true);
eq('只存哈希', !!trusted[0].pkhPending && !JSON.stringify(trusted).includes(pk), true);
eq('先记成待生效', !!trusted[0].pkhPending && !trusted[0].pkh, true);
eq('待生效期间不带密钥也放行（防并发请求被锁）', (await send('list_convs', { _pkv: 1 })).ok, true);
// 带对密钥：能用，并正式生效；处理函数拿不到 _pk
const ok = await send('list_convs', { a: 1, _pkv: 1, _pk: pk });
eq('带上后正式生效', !!trusted[0].pkh && !trusted[0].pkhPending, true);
eq('带对密钥能执行', ok.ok, true);
eq('密钥不传给处理函数', ok.data.got, { a: 1 });
// 不带 / 带错密钥：拒绝
eq('不带密钥被拒', (await send('list_convs', { _pkv: 1 })).error, 'not_paired');
eq('密钥错误被拒', (await send('list_convs', { _pkv: 1, _pk: 'x' })).error, 'not_paired');
// 同一部手机重新登录（新 sid、同 wid）：带对密钥可以，不带不行
eq('重新登录带密钥可以', (await send('list_convs', { _pkv: 1, _pk: pk }, 's2')).ok, true);
eq('知道设备号但没密钥不行', (await send('list_convs', { _pkv: 1 }, 's3')).error, 'not_paired');

// 升级前配对的老记录：老网页照常可用；新网页 ping 时补发密钥，之后就必须带
trusted = [{ sid: 'old', wid: 'wold', name: 'old phone', at: 1 }];
eq('老网页照常可用', (await send('list_convs', {}, 'old', 'wold')).ok, true);
const pg = await send('ping', { _pkv: 1 }, 'old', 'wold');
eq('老记录 ping 时补发密钥', typeof pg.data.pk === 'string', true);
eq('补发后、手机还没带上时照常可用', (await send('list_convs', {}, 'old', 'wold')).ok, true);
const pg2 = await send('ping', { _pkv: 1 }, 'old', 'wold'); // 同时 ping 两次：拿到两把，前一把作废
eq('前一把密钥先放行不锁死', (await send('list_convs', { _pk: pg.data.pk, _pkv: 1 }, 'old', 'wold')).ok, true);
eq('最新的密钥生效', (await send('list_convs', { _pk: pg2.data.pk, _pkv: 1 }, 'old', 'wold')).ok, true);
eq('生效后不带密钥被拒', (await send('list_convs', {}, 'old', 'wold')).error, 'not_paired');
eq('生效后旧密钥被拒', (await send('list_convs', { _pk: pg.data.pk, _pkv: 1 }, 'old', 'wold')).error, 'not_paired');

// 老网页配对（不声明 _pkv）：不发密钥，照旧
trusted = [];
const po = await send('pair', { code: '123456' }, 'o2', 'wo2');
eq('老网页配对不发密钥', po.data.pk, undefined);
eq('老网页配对后可用', (await send('list_convs', {}, 'o2', 'wo2')).ok, true);

// 手机重新登录（新 sid、同 wid）后，电脑要把进度发给新的 sid（以前 sid 没更新，回答到不了手机）
{
  trusted = [];
  const events = [];
  let polls = 0;
  remote.init({
    trusted: () => structuredClone(trusted),
    setTrusted: (l) => (trusted = l),
    askPair: async () => true,
    enabled: () => true,
    name: () => 'PC',
    handlers: { ping: async () => ({ name: 'PC' }), send: async () => ({ convId: 'c1' }) },
    api: async (u, opts = {}) => {
      if (u.endsWith('/poll')) return (polls++, await new Promise((r) => setTimeout(r, 20)), { ok: true, data: { commands: [] } });
      if (u.endsWith('/events')) (events.push(opts.body), replies.push(...opts.body.events.filter((e) => e.type === 'reply')));
      return { ok: true, data: {} };
    },
    onStatus: () => {},
  });
  await remote.start();
  const pr = await send('pair', { code: '123456', _pkv: 1 }, 'p1', 'wp');
  const key = pr.data.pk;
  await send('ping', { _pkv: 1, _pk: key }, 'p1', 'wp');
  eq('配对密钥存下来了', !!trusted[0].pkh, true);
  await send('bye', {}, 'p1', 'wp');
  eq('换会话后能发命令', (await send('send', { _pkv: 1, _pk: key, text: 'hi' }, 'p2', 'wp')).ok, true);
  eq('授权记录换成新会话', trusted[0].sid, 'p2');
  events.length = 0;
  remote.forward({ type: 'assistant-delta', convId: 'c1', text: '答案' });
  remote.forward({ type: 'done', convId: 'c1' });
  await new Promise((r) => setTimeout(r, 400));
  const got = events.filter((b) => b.to.includes('p2')).flatMap((b) => b.events.map((e) => e.type));
  eq('回答转发给新会话的手机', got, ['assistant-delta', 'done']);
  await remote.stop(false);
}

if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\n全部通过');
process.exit(0);
