// 任务护栏：发现绕圈子（同样的调用拿到同样的结果、反复读同一个文件、连续几步没有新进展），
// 以及步数超出预计。只返回提示 / 判断，不直接动消息，方便单独测试。
const crypto = require('crypto');

const hash = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 16);
const EDIT_TOOLS = new Set(['edit_file', 'write_file']);
// 等待 / 查进度类的调用，结果一样是正常的（比如视频还在生成），不算绕圈
const POLL_RE = /canvas|wait|status|command_output|screen_record/;

// 预计步数：普通聊天少、有项目的多、深度编程更多；有任务清单按清单长度放宽
function budgetFor({ workspace, agentMode, planItems = 0 } = {}) {
  const base = agentMode ? 60 : workspace ? 30 : 16;
  return Math.max(base, planItems * 6);
}

function createGuard(opts = {}) {
  const seenCall = new Map(); // 名字+参数+结果 → 次数
  const seenResult = new Set(); // 出现过的结果
  const reads = new Map(); // 路径 → 自上次改动以来读了几次
  let stale = 0; // 连续几步所有结果都是见过的
  let hinted = 0; // 发了绕圈提示之后又绕了几次
  let budget = budgetFor(opts);
  let warnedHalf = false;
  let overAt = -1;
  let used = 0; // 算进预算的步数（只在等视频生成 / 查进度的步不算）
  let real = false; // 这一步有没有不是等待类的调用

  return {
    get budget() {
      return budget;
    },
    setPlan(n) {
      budget = Math.max(budget, budgetFor({ ...opts, planItems: n }));
    },
    // 每个工具结果调用一次；返回要附在结果后面的提示 key（或空）
    onTool(name, argsStr, result, args = {}) {
      const r = hash(result);
      const k = name + '|' + hash(argsStr) + '|' + r;
      const n = (seenCall.get(k) || 0) + 1;
      seenCall.set(k, n);
      const fresh = !seenResult.has(r);
      seenResult.add(r);
      this._fresh = this._fresh || fresh;
      const p = String(args.path || args.file || '');
      if (EDIT_TOOLS.has(name) && p) for (const key of [...reads.keys()]) if (key.startsWith(p + '|')) reads.delete(key);
      let hint = '';
      if (POLL_RE.test(name)) return ((this._fresh = true), ''); // 等待类不算没进展
      real = true;
      if (n >= 3) hint = 'loopSameCall';
      else if (name === 'read_file' && p) {
        const rk = p + '|' + hash(argsStr); // 分段读大文件不算重复
        const c = (reads.get(rk) || 0) + 1;
        reads.set(rk, c);
        if (c >= 3) hint = 'loopReread';
      }
      if (hint) hinted++;
      return hint;
    },
    // 每一步（一次模型回复的工具都执行完）调用一次
    onStep() {
      if (real) used++;
      real = false;
      stale = this._fresh ? 0 : stale + 1;
      this._fresh = false;
      let hint = '';
      if (stale >= 4) {
        hint = 'loopNoProgress';
        hinted++;
        stale = 0;
      }
      const out = { hint, stop: hinted >= 4, note: '' };
      const done = used;
      if (!warnedHalf && done >= Math.ceil(budget / 2) && budget >= 20) {
        warnedHalf = true;
        out.note = 'budgetHalf';
      }
      if (overAt < 0 && done >= budget) {
        overAt = done;
        out.note = 'budgetOver';
      } else if (overAt >= 0 && done >= overAt + 2) out.stop = true;
      out.over = overAt >= 0;
      out.used = used;
      return out;
    },
  };
}

module.exports = { createGuard, budgetFor };
