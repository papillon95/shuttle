// 外援（Claude Code）接回 Shuttle：MCP 端点（审批、提问）、启动参数、会话续接、套餐额度用完的识别。
// 用一个假的 claude 脚本代替真的 Claude Code，不花任何额度。  node scripts/test-expert-bridge.mjs
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const bridge = require('../src/expert-bridge.js');
const experts = require('../src/experts.js');

let fails = 0;
const ok = (cond, name, info = '') => {
  if (cond) console.log('  ✓ ' + name);
  else {
    fails++;
    console.log('  ✗ ' + name + (info ? ' — ' + info : ''));
  }
};
const rpc = async (b, body, token = b.token) => {
  const r = await fetch(b.url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  return { status: r.status, json: r.status === 200 ? await r.json() : null };
};

console.log('MCP 端点');
const calls = [];
const b = await bridge.open({
  approve: async (tool, input) => (calls.push(['approve', tool, input]), tool === 'Bash' && input.command === 'npm test' ? { allow: true } : { allow: false, message: 'no' }),
  ask: async (args) => (calls.push(['ask', args]), '用户选了：' + args.options[0]),
});
ok(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(b.url), '只监听本机', b.url);
let r = await rpc(b, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
ok(r.json?.result?.serverInfo?.name === 'shuttle' && r.json.result.protocolVersion === '2025-06-18', 'initialize');
r = await rpc(b, { jsonrpc: '2.0', method: 'notifications/initialized' });
ok(r.status === 202, '通知回 202');
r = await rpc(b, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
ok(r.json?.result?.tools?.map((t) => t.name).join(',') === 'approve,ask_user', 'tools/list');
r = await rpc(b, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'npm test' }, tool_use_id: 'x' } } });
let d = JSON.parse(r.json?.result?.content?.[0]?.text || '{}');
ok(d.behavior === 'allow' && d.updatedInput?.command === 'npm test', '同意：原样带回 updatedInput', JSON.stringify(d));
r = await rpc(b, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'rm -rf /' } } } });
d = JSON.parse(r.json?.result?.content?.[0]?.text || '{}');
ok(d.behavior === 'deny' && d.message === 'no', '拒绝：带上原因');
r = await rpc(b, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'ask_user', arguments: { question: '用哪种？', options: ['A', 'B'] } } });
ok(r.json?.result?.content?.[0]?.text === '用户选了：A', 'ask_user 拿到回答');
r = await rpc(b, { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'approve', arguments: { tool_name: 'Bash', input: { command: 'x' } } } }, 'wrong-token');
ok(r.status === 401, '令牌不对：拒绝');
b.close();
r = await rpc(b, { jsonrpc: '2.0', id: 7, method: 'tools/list' });
ok(r.status === 401, '用完关掉后令牌作废');
const cfg = JSON.parse(bridge.mcpConfig({ url: 'http://127.0.0.1:1/mcp', token: 't' }));
ok(cfg.mcpServers.shuttle.type === 'http' && cfg.mcpServers.shuttle.headers.Authorization === 'Bearer t', 'mcp-config 格式');

console.log('启动参数');
const claude = experts.presetOf('claude');
let a = experts.claudeArgs(claude.editArgs, { resume: 'S1', bridgeInfo: { url: 'http://127.0.0.1:1/mcp', token: 't' }, allowEdits: true });
ok(a[a.indexOf('--allowedTools') + 1].endsWith(',mcp__shuttle__ask_user'), '提问工具预先放行');
ok(a.includes('--permission-prompt-tool') && a[a.indexOf('--permission-prompt-tool') + 1] === 'mcp__shuttle__approve', '改文件模式：审批接回 Shuttle');
ok(a[a.indexOf('--disallowedTools') + 1] === 'AskUserQuestion', '关掉 Claude Code 自带的提问');
ok(a[a.indexOf('--resume') + 1] === 'S1', '接着上次的会话');
a = experts.claudeArgs(claude.args, { bridgeInfo: { url: 'u', token: 't' }, allowEdits: false });
ok(!a.includes('--permission-prompt-tool') && !a.includes('--resume'), '只读模式不接审批（没放行的照旧拒绝）');

console.log('运行（假的 claude）');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-fake-claude-'));
const fake = path.join(dir, 'claude');
fs.writeFileSync(fake, `#!/usr/bin/env node
const args = process.argv.slice(2);
const say = (o) => console.log(JSON.stringify(o));
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const mode = process.env.FAKE_MODE;
  if (mode === 'resume-gone' && args.includes('--resume')) {
    say({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'No conversation found with session ID: S-old', session_id: 'x' });
    process.exit(1);
  }
  say({ type: 'system', subtype: 'init', model: 'claude-sonnet-5-5', session_id: 'S-new' });
  if (mode === 'limit') {
    say({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1900000000 }, session_id: 'S-new' });
    say({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your limit", session_id: 'S-new' });
    process.exit(1);
  }
  say({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] }, session_id: 'S-new' });
  say({ type: 'result', subtype: 'success', is_error: false, result: 'answer:' + (args.includes('--resume') ? 'resumed' : 'fresh'), session_id: 'S-new' });
  if (mode === 'hang') setInterval(() => {}, 1000); // 拿到结果后不退出（收尾卡住）
});
`);
fs.chmodSync(fake, 0o755);
const run = (mode, extra = {}) => {
  process.env.FAKE_MODE = mode;
  return experts.run({ recipe: claude, bin: fake, prompt: 'q', cwd: dir, allowEdits: false, timeout: 30000, ...extra });
};
let x = await run('ok');
ok(x.ok && x.text === 'answer:fresh' && x.sessionId === 'S-new' && x.model === 'Claude Sonnet 5.5', '正常回答，记下会话 id', JSON.stringify(x));
x = await run('ok', { resume: 'S-new' });
ok(x.ok && x.text === 'answer:resumed', '带 --resume 接着问');
x = await run('resume-gone', { resume: 'S-old' });
ok(!x.ok && x.error === 'session_missing', '会话找不到：交给调用方重开', JSON.stringify(x));
x = await run('limit');
ok(!x.ok && x.error === 'usage_limit' && x.limit?.type === 'five_hour' && x.limit.resetsAt === 1900000000 * 1000, '套餐额度用完：带上类型和恢复时间', JSON.stringify(x));
const t0 = Date.now();
x = await run('hang');
ok(x.ok && x.text === 'answer:fresh' && Date.now() - t0 < 12000, '拿到结果后进程不退：几秒后收掉，结果照常用', `${Date.now() - t0}ms`);
fs.rmSync(dir, { recursive: true, force: true });
bridge.stop();

if (fails) {
  console.log(`\n${fails} 项没通过`);
  process.exit(1);
}
console.log('\n全部通过');
