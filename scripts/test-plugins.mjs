// 插件：读清单（Shuttle 写法 / Claude Code 写法）、装、启停、连接器命名、快捷命令、技能、改完文件自动检查、示例插件的 MCP 服务
import { createRequire } from 'module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const plugins = require('../src/plugins.js');
const skills = require('../src/skills.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let failed = 0;
const eq = (name, a, b) => (JSON.stringify(a) === JSON.stringify(b) ? console.log('ok -', name) : (failed++, console.log('FAIL -', name, JSON.stringify(a)?.slice(0, 300), '!==', JSON.stringify(b)?.slice(0, 300))));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-plug-'));
const dir = path.join(tmp, 'plugins');
let disabled = [];
plugins.init({ dir, disabled: () => disabled });
skills.init({ dir: path.join(tmp, 'skills'), extra: () => plugins.skillDirs() });

// ---------- 示例插件：先准备、确认后再装 ----------
const prep = await plugins.prepare(path.join(ROOT, 'plugins', 'git-digest'));
eq('准备：读到名字', prep.plugin.name, 'git-digest');
eq('准备：列出要运行的命令（装好后的路径）', prep.run.length === 1 && prep.run[0].kind === 'mcp' && prep.run[0].line === 'node ' + path.join(dir, 'git-digest', 'server.js'), true);
eq('准备时还没装', plugins.list().length, 0);
plugins.commit(prep, 'local-test');
eq('装好了', plugins.list().map((p) => p.name), ['git-digest']);
const gd = plugins.list()[0];
eq('${PLUGIN_DIR} 换成安装目录', gd.mcpServers.git.args[0], path.join(dir, 'git-digest', 'server.js'));
eq('连接器名字带插件名', Object.keys(plugins.mcpServers()), ['git-digest_git']);
eq('连接器标了来自哪个插件', plugins.mcpServers()['git-digest_git'].plugin, 'git-digest');
eq('commands/*.md 读成命令', gd.commands.map((c) => c.name).sort(), ['digest', 'todos']);
eq('插件技能出现在技能列表', skills.list().filter((s) => s.source === 'plugin').map((s) => [s.name, s.plugin]), [['change-summary', 'git-digest']]);
eq('插件技能能读', !!skills.read('change-summary', '', []), true);
eq('插件技能不能单独删', skills.remove('change-summary'), false);

// 快捷命令
const cmd = plugins.findCommand('digest');
eq('找到命令', cmd?.plugin, 'git-digest');
eq('$ARGUMENTS 换成参数', plugins.expand(cmd, '14').includes('最近 14 天'), true);
eq('/插件:命令 也能找到', plugins.findCommand('git-digest:todos')?.name, 'todos');
eq('不存在的命令', plugins.findCommand('nope'), undefined);
eq('没写 $ARGUMENTS 的模板参数接在后面', plugins.expand({ prompt: 'hi' }, 'there'), 'hi\n\nthere');

// 停用：连接器、技能、命令都跟着没了
disabled = ['git-digest'];
plugins.clearCache();
skills.clearCache();
eq('停用后没有连接器', plugins.mcpServers(), {});
eq('停用后没有命令', plugins.commands().length, 0);
eq('停用后技能也不在', skills.list().some((s) => s.source === 'plugin'), false);
disabled = [];
plugins.clearCache();
skills.clearCache();

// ---------- 改完文件自动检查 ----------
plugins.commit(await plugins.prepare(path.join(ROOT, 'plugins', 'syntax-check')), 'local-test');
const work = path.join(tmp, 'work');
fs.mkdirSync(work);
const good = path.join(work, 'a.js');
const bad = path.join(work, 'b.js');
const badJson = path.join(work, 'c.json');
const esm = path.join(work, 'd.js');
fs.writeFileSync(good, 'const a = 1;\nmodule.exports = a;\n');
fs.writeFileSync(bad, 'function x( {\n');
fs.writeFileSync(badJson, '{\n  "a": 1,\n}\n');
fs.writeFileSync(esm, 'import fs from "fs";\nexport const x = fs;\n');
eq('没问题时不报', await plugins.runAfterEdit(good), '');
eq('JS 语法错误会报', /SyntaxError/.test(await plugins.runAfterEdit(bad)), true);
eq('JSON 语法错误会报（带行号）', /line 3/.test(await plugins.runAfterEdit(badJson)), true);
eq('ESM 写法不误报', await plugins.runAfterEdit(esm), '');
eq('不匹配的文件不检查', await plugins.runAfterEdit(path.join(work, 'x.py')), '');

// ---------- Claude Code 写法的插件 ----------
const cc = path.join(tmp, 'cc-plugin');
fs.mkdirSync(path.join(cc, '.claude-plugin'), { recursive: true });
fs.mkdirSync(path.join(cc, 'commands'));
fs.mkdirSync(path.join(cc, 'hooks'));
fs.writeFileSync(path.join(cc, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'CC Demo', description: 'demo', author: { name: 'someone' } }));
fs.writeFileSync(path.join(cc, '.mcp.json'), JSON.stringify({ mcpServers: { srv: { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/s.js'] }, web: { type: 'http', url: 'https://example.com/mcp' }, bad: { url: 'file:///etc' } } }));
fs.writeFileSync(path.join(cc, 'commands', 'hello.md'), '---\ndescription: say hi\n---\nSay hi to $ARGUMENTS');
fs.writeFileSync(path.join(cc, 'hooks', 'hooks.json'), '{}');
const ccp = await plugins.prepare(cc);
eq('Claude Code 插件：名字规范化', ccp.plugin.name, 'cc-demo');
eq('Claude Code 插件：作者', ccp.plugin.author, 'someone');
eq('Claude Code 插件：${CLAUDE_PLUGIN_ROOT}', ccp.plugin.mcpServers.srv.args[0], path.join(dir, 'cc-demo', 's.js'));
eq('Claude Code 插件：远程连接器', ccp.plugin.mcpServers.web.url, 'https://example.com/mcp');
eq('不是 http 的地址不要', 'bad' in ccp.plugin.mcpServers, false);
eq('Claude Code 插件：命令', ccp.plugin.commands.map((c) => c.description), ['say hi']);
eq('不支持的 hooks 会提示', ccp.plugin.warnings, ['hooks']);
plugins.discard(ccp);
eq('取消后临时文件删掉', fs.existsSync(ccp.tmp), false);

// 不是插件
const notPlugin = path.join(tmp, 'empty');
fs.mkdirSync(notPlugin);
let err = '';
try {
  await plugins.prepare(notPlugin);
} catch (e) {
  err = e.message;
}
eq('没有 plugin.json 报错', err, 'no plugin.json found');
eq('失败后不留临时目录', fs.readdirSync(dir).filter((n) => n.startsWith('.tmp-')), []);

// 连接器名字最长 32 个字符
const long = plugins.mcpServerName('a-very-long-plugin-name-indeed-yes', 'server-name-long');
eq('连接器名字不超过 32 个字符', long.length <= 32 && /^[A-Za-z0-9_-]+$/.test(long), true);

// 更新：同名插件覆盖安装，来源记下来
fs.writeFileSync(path.join(work, 'plugin.json'), JSON.stringify({ name: 'syntax-check', version: '9.9.9' }));
const up = await plugins.prepare(work);
eq('同名插件是更新', up.update, true);
plugins.commit(up, work);
eq('更新后是新版本', plugins.list().find((p) => p.name === 'syntax-check').version, '9.9.9');
eq('更新后没有留下旧目录', fs.readdirSync(dir).filter((n) => n.includes('.old-')), []);

// ---------- 示例插件的 MCP 服务：真的跑起来调用一次 ----------
async function mcpCall(server, calls) {
  const p = spawn(process.execPath, [server], { stdio: ['pipe', 'pipe', 'inherit'] });
  const out = [];
  let buf = '';
  p.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) (out.push(JSON.parse(buf.slice(0, i))), (buf = buf.slice(i + 1)));
  });
  const msgs = [{ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05' } }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, ...calls.map((c, i) => ({ jsonrpc: '2.0', id: i + 2, method: 'tools/call', params: c }))];
  for (const m of msgs) p.stdin.write(JSON.stringify(m) + '\n');
  const want = msgs.filter((m) => m.id !== undefined).length;
  const t0 = Date.now();
  while (out.length < want && Date.now() - t0 < 20000) await new Promise((r) => setTimeout(r, 50));
  p.kill();
  return out.sort((a, b) => a.id - b.id);
}
const server = path.join(ROOT, 'plugins', 'git-digest', 'server.js');
const r = await mcpCall(server, [
  { name: 'git_changes', arguments: { repo: ROOT, days: 30 } },
  { name: 'todo_scan', arguments: { repo: ROOT, limit: 5 } },
  { name: 'git_changes', arguments: { repo: 'relative/path' } },
  { name: 'git_changes', arguments: { repo: tmp } },
]);
eq('MCP 初始化', r[0]?.result?.serverInfo?.name, 'git-digest');
eq('MCP 列出两个工具', r[1]?.result?.tools?.map((t) => t.name), ['git_changes', 'todo_scan']);
eq('git_changes 有提交和文件', /commit\(s\)/.test(r[2]?.result?.content?.[0]?.text) && /Most changed files/.test(r[2].result.content[0].text), true);
eq('git_changes 不按人统计', /author/i.test(r[2]?.result?.content?.[0]?.text || ''), false);
eq('todo_scan 有结果', /TODO\/FIXME/.test(r[3]?.result?.content?.[0]?.text || ''), true);
eq('相对路径报错', r[4]?.result?.isError, true);
eq('不是仓库报错', /not a git repository/.test(r[5]?.result?.content?.[0]?.text || ''), true);

// ---------- 稳定性：坏插件、坏检查、坏连接器都不能拖垮别的 ----------
const mcp = require('../src/mcp.js');
plugins.init({ dir, disabled: () => 'not-an-array', resolve: (c) => mcp.resolveCommand(c) }); // 设置里的值坏了也不报错
eq('停用列表不是数组也不崩', plugins.list().length >= 1, true);

// 清单坏掉的插件：跳过，不影响别的插件
fs.mkdirSync(path.join(dir, 'broken'));
fs.writeFileSync(path.join(dir, 'broken', 'plugin.json'), '{ this is not json');
fs.mkdirSync(path.join(dir, 'weird'));
fs.writeFileSync(path.join(dir, 'weird', 'plugin.json'), JSON.stringify({ name: 'weird', mcpServers: 5, commands: 'x', hooks: { afterEdit: [null, { run: 'notarray' }, { match: '(', run: ['x'] }] }, instructions: 42 }));
plugins.clearCache();
let names = [];
try {
  names = plugins.list().map((p) => p.name);
} catch (e) {
  names = ['THREW ' + e.message];
}
eq('坏清单跳过、怪字段忽略', names.includes('broken') === false && names.includes('weird') && names.includes('syntax-check'), true);
eq('怪字段的插件什么都不带', JSON.stringify(plugins.list().find((p) => p.name === 'weird')?.hooks), JSON.stringify({ afterEdit: [] }));
fs.rmSync(path.join(dir, 'broken'), { recursive: true });
fs.rmSync(path.join(dir, 'weird'), { recursive: true });

// 安装到一半退出留下的目录：启动时清理；只剩旧版本时放回去
fs.mkdirSync(path.join(dir, '.tmp-123-abcd', 'x'), { recursive: true });
fs.cpSync(path.join(dir, 'syntax-check'), path.join(dir, 'syntax-check.old-1'), { recursive: true });
fs.cpSync(path.join(dir, 'syntax-check'), path.join(dir, 'lost.old-2'), { recursive: true });
fs.writeFileSync(path.join(dir, 'lost.old-2', 'plugin.json'), JSON.stringify({ name: 'lost', version: '1.0.0' }));
plugins.init({ dir, disabled: () => [], resolve: (c) => mcp.resolveCommand(c) });
plugins.clearCache();
eq('启动时清掉临时目录和旧版本', fs.readdirSync(dir).filter((n) => n.startsWith('.tmp-') || n.includes('.old-')), []);
eq('只剩旧版本的插件放回原处', plugins.list().some((p) => p.name === 'lost'), true);
eq('同名插件只出现一次', plugins.list().filter((p) => p.name === 'syntax-check').length, 1);
fs.rmSync(path.join(dir, 'lost'), { recursive: true });

// 检查程序：卡住、留下子进程、找不到、输出巨大、一直报错
const hk = path.join(dir, 'hooky');
fs.mkdirSync(hk);
const js = (code) => ['node', '-e', code];
fs.writeFileSync(path.join(hk, 'plugin.json'), JSON.stringify({ name: 'hooky', hooks: { afterEdit: [
  { match: 'hang\\.txt$', run: js('setInterval(()=>{},1000)'), timeout: 1000 },
  { match: 'orphan\\.txt$', run: js("require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},30000)'],{stdio:'inherit'}); console.log('bad'); process.exit(1)"), timeout: 3000 },
  { match: 'missing\\.txt$', run: ['definitely-not-a-command-xyz', '${FILE}'] },
  { match: 'huge\\.txt$', run: js("process.stdout.write('x'.repeat(5000000)); process.exit(1)") },
  { match: 'flaky\\.txt$', run: js("process.exit(require('fs').existsSync(process.env.SHUTTLE_FILE + '.ok') ? 0 : 2)") },
] } }));
plugins.clearCache();
const f = (n) => {
  const p = path.join(work, n);
  fs.writeFileSync(p, 'x');
  return p;
};
let t0 = Date.now();
eq('卡住的检查按超时结束、不报问题', await plugins.runAfterEdit(f('hang.txt')), '');
eq('卡住的检查 1 秒左右就放弃', Date.now() - t0 < 4000, true);
t0 = Date.now();
eq('留下子进程的检查照常报告', /bad/.test(await plugins.runAfterEdit(f('orphan.txt'))), true);
eq('不会等子进程（30 秒）', Date.now() - t0 < 5000, true);
eq('命令找不到不报问题', await plugins.runAfterEdit(f('missing.txt')), '');
eq('找不到的命令会列出来', (await plugins.missingHookCommands(plugins.list().find((p) => p.name === 'hooky'))).map((m) => m.command), ['definitely-not-a-command-xyz']);
const huge = await plugins.runAfterEdit(f('huge.txt'));
eq('巨大输出截短', huge.length > 100 && huge.length < 4000, true);
const flaky = f('flaky.txt');
const reports = [];
for (let i = 0; i < 7; i++) reports.push(!!(await plugins.runAfterEdit(flaky)));
eq('同一个文件连续报错 5 次后不再报（不让模型无限循环）', reports, [true, true, true, true, true, false, false]);
fs.writeFileSync(flaky + '.ok', '');
eq('通过一次后', await plugins.runAfterEdit(flaky), '');
fs.rmSync(flaky + '.ok');
eq('之后再出错又会报', !!(await plugins.runAfterEdit(flaky)), true);
fs.rmSync(hk, { recursive: true });
plugins.clearCache();

// 插件说明再多也有上限
for (let i = 0; i < 5; i++) {
  fs.mkdirSync(path.join(dir, 'ins' + i));
  fs.writeFileSync(path.join(dir, 'ins' + i, 'plugin.json'), JSON.stringify({ name: 'ins' + i, instructions: 'y'.repeat(4000) }));
}
plugins.clearCache();
eq('所有插件说明合计不超过 8000 字', plugins.instructionsSection(false).length < 8200, true);
for (let i = 0; i < 5; i++) fs.rmSync(path.join(dir, 'ins' + i), { recursive: true });
plugins.clearCache();

// 连接器：启动后崩溃会自动重启；乱输出不会撑爆内存；崩溃时正在进行的调用立刻失败（不干等 3 分钟）
const srvDir = path.join(tmp, 'srv');
fs.mkdirSync(srvDir);
const crashy = path.join(srvDir, 'crashy.js');
fs.writeFileSync(crashy, `
const fs = require('fs'); const mark = process.argv[2];
const first = !fs.existsSync(mark); fs.writeFileSync(mark, String(Number(fs.existsSync(mark) ? fs.readFileSync(mark, 'utf8') : 0) + 1));
process.stdin.on('data', (d) => { for (const line of String(d).split('\\n').filter(Boolean)) { const m = JSON.parse(line); if (m.id == null) continue;
  if (m.method === 'initialize') out(m.id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'c' } });
  else if (m.method === 'tools/list') out(m.id, { tools: [{ name: 'boom', inputSchema: { type: 'object' } }] });
  else if (m.method === 'tools/call') { if (first) process.exit(3); out(m.id, { content: [{ type: 'text', text: 'fine' }] }); } } });
function out(id, result) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n'); }
`);
const noisy = path.join(srvDir, 'noisy.js');
fs.writeFileSync(noisy, `process.stdout.write('z'.repeat(20 * 1024 * 1024)); setInterval(() => {}, 1000);`);
const mark = path.join(srvDir, 'mark');
mcp.init({ extraPath: () => [path.dirname(process.execPath)] });
mcp.apply({ crashy: { command: process.execPath, args: [crashy, mark] }, noisy: { command: process.execPath, args: [noisy] } });
await mcp.waitSettled('crashy', 20000);
eq('连接器启动', mcp.status().find((s) => s.name === 'crashy')?.status, 'ready');
const toolN = [...mcp.toolDefinitions()].map((t) => t.function.name).find((n) => /boom/.test(n));
t0 = Date.now();
let callErr = '';
try {
  await mcp.call(toolN, {});
} catch (e) {
  callErr = e.message;
}
eq('崩溃时调用立刻失败', !!callErr && Date.now() - t0 < 5000, true);
let revived = false;
for (let i = 0; i < 40 && !revived; i++) {
  await new Promise((r) => setTimeout(r, 250));
  revived = mcp.status().find((s) => s.name === 'crashy')?.status === 'ready';
}
eq('崩溃后自动重启', revived, true);
eq('重启后能正常调用', (await mcp.call(toolN, {})).text, 'fine');
eq('狂打输出的连接器不拖垮进程', process.memoryUsage().rss < 1.5 * 1024 * 1024 * 1024, true);
mcp.stopAll();

fs.rmSync(tmp, { recursive: true, force: true });
if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\n全部通过');
