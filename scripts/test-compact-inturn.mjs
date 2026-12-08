// A1：同一轮里较早的大段工具结果只留头尾，最近 4 个不动（从 main.js 抽出 compactMessages 单独跑）
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
const src = fs.readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
const pick = (re) => src.match(re)[0];
const fnStart = src.indexOf('function compactMessages(');
const fnEnd = src.indexOf('\n}\n', fnStart) + 3;
const code = [
  pick(/^const OLD_REASONING_CHARS = .*$/m), pick(/^const CONTEXT_BUDGET_CHARS = .*$/m),
  pick(/^const OLD_TOOL_CHARS = .*$/m), pick(/^const OLD_TOOL_HEAD = .*$/m), pick(/^const OLD_TOOL_TAIL = .*$/m),
  pick(/^const TURN_CLIP_AT = .*$/m), pick(/^const TURN_CLIP_TO = .*$/m), pick(/^const TURN_TOOL_KEEP = .*$/m),
  pick(/^const IN_TURN_KEEP = .*$/m), pick(/^const IN_TURN_CHARS = .*$/m),
  'const charsOf = (l) => JSON.stringify(l).length;',
  src.slice(src.indexOf('function fixToolPairs('), src.indexOf('\n}\n', src.indexOf('function fixToolPairs(')) + 3),
  src.slice(fnStart, fnEnd),
  'globalThis.compactMessages = compactMessages;',
].join('\n');
const ctx = { path, T: (k) => '[' + k + ']', attachments: { mapMessage: (m) => m, toDataUrl: (x) => x }, loadSettings: () => ({}), ctxLimit: () => 1e9, ctxRatioOf: () => 0.4, globalThis: {} };
ctx.globalThis = ctx;
vm.createContext(ctx);
vm.runInContext(code, ctx);
let fail = 0;
const ok = (c, m) => { console.log((c ? '✓ ' : '✗ ') + m); if (!c) fail++; };

const big = (n) => 'x'.repeat(n);
const msgs = [{ role: 'system', content: 'sys' }, { role: 'user', content: '做个任务' }];
for (let i = 0; i < 8; i++) {
  msgs.push({ role: 'assistant', content: '', tool_calls: [{ id: 't' + i, type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ cmd: 'ls', content: i === 0 ? big(9000) : 'a' }) } }] });
  msgs.push({ role: 'tool', tool_call_id: 't' + i, content: big(i === 6 ? 2000 : 10000) });
}
const out = ctx.compactMessages(msgs, {});
const tools = out.filter((m) => m.role === 'tool');
ok(tools.slice(0, 4).every((m) => m.content.length < 4000 && m.content.includes('[oldToolClipped]')), '较早 4 个大结果只留头尾');
ok(tools.slice(4).every((m, i) => m.content.length === (i === 2 ? 2000 : 10000)), '最近 4 个原样');
ok(JSON.parse(out[2].tool_calls[0].function.arguments).content.length < 4000, '较早的大段写入参数只留头尾');
ok(msgs[3].content.length === 10000, '原对话记录不变（只裁发给模型的副本）');
const again = ctx.compactMessages(msgs, {});
ok(JSON.stringify(again.slice(0, 6)) === JSON.stringify(out.slice(0, 6)), '同样输入结果稳定（开头不变，缓存能命中）');
process.exit(fail ? 1 : 0);
