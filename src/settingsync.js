// 设置云端同步：登录后拉一次，本机改了就推上去；服务器用版本号防止两台电脑互相覆盖。
// 每次读设置拿到的都是新副本：等服务器回复期间别处改过的设置（比如手机授权记录）不能被手里的旧副本盖掉，
// 所以收到回复后总是重新读一次再存。
/**
 * deps: { api(path, opts), load(), save(s), keys: string[], loggedIn(), token(), onApplied(s) }
 */
function create(deps) {
  let timer = null;
  async function pull() {
    const r = await deps.api('/aidesk/settings', { token: deps.token() });
    if (!r.ok) return;
    const s = deps.load();
    if (r.data.settings) {
      for (const k of deps.keys) if (r.data.settings[k] !== undefined) s[k] = r.data.settings[k];
      s.syncVersion = r.data.version;
      deps.save(s);
      deps.onApplied?.(s);
    } else {
      s.syncVersion = 0;
      deps.save(s);
      await push(); // 服务器上还没有：把本机设置传上去
    }
  }
  async function push(retry = true) {
    if (!deps.loggedIn()) return;
    const s = deps.load();
    const payload = {};
    for (const k of deps.keys) payload[k] = s[k];
    const r = await deps.api('/aidesk/settings', { method: 'PUT', token: deps.token(), body: { settings: payload, version: s.syncVersion || 0 } });
    if (r.ok) {
      const s1 = deps.load();
      s1.syncVersion = r.data.version;
      deps.save(s1);
    } else if (r.error === 'conflict' && retry) {
      // 别的设备改过：以本机刚保存的为准，拿到最新版本号后再提交一次
      const s2 = deps.load();
      s2.syncVersion = r.data.version;
      deps.save(s2);
      await push(false);
    }
  }
  function schedule(ms = 800) {
    clearTimeout(timer);
    timer = setTimeout(() => push().catch(() => {}), ms);
  }
  return { pull, push, schedule };
}
module.exports = { create };
