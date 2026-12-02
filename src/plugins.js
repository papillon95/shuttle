// 插件：把「连接器（MCP）+ 技能 + 快捷命令 + 自动检查 + 额外说明」打成一个包，一次装好、一键启停。
//
// 插件就是一个文件夹（GitHub 仓库 / 子目录、zip、本地文件夹都能装），装到 userData/plugins/<名字>/。
// 两种写法都认：
//
// 1) Shuttle 写法：根目录 plugin.json
//    {
//      "name": "git-digest", "displayName": "Git 改动小结", "version": "1.0.0", "description": "...", "author": "...",
//      "mcpServers": { "git": { "command": "node", "args": ["${PLUGIN_DIR}/server.js"] } },   // 也可以放 .mcp.json
//      "commands": [{ "name": "digest", "description": "...", "prompt": "总结最近 $ARGUMENTS 天的改动" }], // 也可以放 commands/*.md
//      "instructions": "（每次对话附加给模型的说明，可选）",
//      "hooks": { "afterEdit": [{ "match": "\\.(js|mjs)$", "run": ["node", "${PLUGIN_DIR}/check.js", "${FILE}"] }] }
//    }
//    技能：skills/<技能>/SKILL.md（和单独装的技能一样）
//
// 2) Claude Code 插件写法：.claude-plugin/plugin.json + commands/*.md + skills/ + .mcp.json（${CLAUDE_PLUGIN_ROOT} 同样会替换）。
//    Claude Code 的 hooks、agents 不认（工具名、事件都不一样），装的时候会提示「这部分不支持」。
//
// 安全：
//   - 装之前先把要运行的命令（连接器启动命令、自动检查命令）列给用户确认（见 main.js 的 plugins:install）
//   - 自动检查用 execFile 直接跑（不经过 shell），文件路径作为单独的参数传，不会被拼进命令里
//   - 插件的连接器和别的连接器一样，工具调用默认要用户确认
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const skills = require('./skills');

let dir = path.join(os.homedir(), '.shuttle-plugins');
let disabled = () => []; // 停用的插件名（main.js 注入，存在设置里）
let resolveCmd = async (c) => ({ exe: c, PATH: process.env.PATH }); // 找命令（main.js 注入 mcp.resolveCommand）
function init(opts = {}) {
  if (opts.dir) dir = opts.dir;
  if (opts.disabled) disabled = opts.disabled;
  if (opts.resolve) resolveCmd = opts.resolve;
  cleanup();
}
// 上次安装 / 更新到一半退出（断电、强退）留下的临时目录和旧版本目录：启动时清掉
function cleanup() {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    const m = /^(.+)\.old-\d+$/.exec(n);
    if (n.startsWith('.tmp-')) fs.rmSync(path.join(dir, n), { recursive: true, force: true });
    else if (m) {
      // 新版本没装进去（只剩旧目录）就把旧的放回去，否则删掉旧的
      if (!fs.existsSync(path.join(dir, m[1]))) {
        try {
          fs.renameSync(path.join(dir, n), path.join(dir, m[1]));
          continue;
        } catch {}
      }
      fs.rmSync(path.join(dir, n), { recursive: true, force: true });
    }
  }
}
const offList = () => {
  try {
    const v = disabled();
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const safeName = (s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
const readJson = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, ''));
  } catch {
    return null;
  }
};
const str = (v, max = 500) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

// ---------- 读清单 ----------
function manifestFile(root) {
  for (const f of ['plugin.json', path.join('.claude-plugin', 'plugin.json')]) if (fs.existsSync(path.join(root, f))) return path.join(root, f);
  return null;
}
/** 替换 ${PLUGIN_DIR} / ${CLAUDE_PLUGIN_ROOT} */
function subst(v, root) {
  if (typeof v === 'string') return v.replace(/\$\{(PLUGIN_DIR|CLAUDE_PLUGIN_ROOT)\}/g, root);
  if (Array.isArray(v)) return v.map((x) => subst(x, root));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, subst(x, root)]));
  return v;
}
// commands/*.md：开头可以有 --- description: ... ---，正文是提示词模板
function readCommandFiles(root) {
  const d = path.join(root, 'commands');
  const out = [];
  let names = [];
  try {
    names = fs.readdirSync(d).filter((n) => n.endsWith('.md')).slice(0, 50);
  } catch {
    return out;
  }
  for (const n of names) {
    try {
      const text = fs.readFileSync(path.join(d, n), 'utf8').slice(0, 40000);
      const { meta, body } = skills.parseFrontmatter(text);
      out.push({ name: n.slice(0, -3), description: meta.description || '', prompt: body.trim() });
    } catch {}
  }
  return out;
}
/**
 * 读插件目录，返回规范化后的清单；不是插件返回 null。
 * warnings：装的时候告诉用户哪些部分不支持
 */
// at：插件最终放在哪（装之前预览时，清单在临时目录里，但给用户看的命令要用装好后的路径）
function readPlugin(root, at = root) {
  const mf = manifestFile(root);
  if (!mf) return null;
  const raw = readJson(mf);
  if (!raw || typeof raw !== 'object') return null;
  const name = safeName(raw.name) || safeName(path.basename(root));
  if (!NAME_RE.test(name)) return null;
  const claudeStyle = mf.includes('.claude-plugin');
  const warnings = [];

  // 连接器：plugin.json 里的 mcpServers，或者 .mcp.json（{ mcpServers: {...} } 或直接 {...}）
  let servers = raw.mcpServers && typeof raw.mcpServers === 'object' ? raw.mcpServers : null;
  if (typeof raw.mcpServers === 'string') servers = readJson(path.join(root, raw.mcpServers));
  if (!servers) {
    const j = readJson(path.join(root, '.mcp.json'));
    servers = j ? j.mcpServers || j : null;
  }
  const mcpServers = {};
  for (const [k, c] of Object.entries(servers || {}).slice(0, 10)) {
    if (!c || typeof c !== 'object' || !/^[A-Za-z0-9_-]{1,32}$/.test(k)) continue;
    const cfg = subst(c, at);
    if (cfg.command) mcpServers[k] = { command: String(cfg.command), args: (cfg.args || []).map(String), ...(cfg.env ? { env: cfg.env } : {}), cwd: cfg.cwd ? String(cfg.cwd) : at };
    else if (/^https?:\/\//i.test(cfg.url || '')) mcpServers[k] = { url: cfg.url, ...(cfg.type ? { type: cfg.type } : {}), ...(cfg.headers ? { headers: cfg.headers } : {}) };
  }

  // 快捷命令
  const cmdMap = new Map();
  for (const c of [...readCommandFiles(root), ...(Array.isArray(raw.commands) ? raw.commands : [])]) {
    const n = safeName(c?.name);
    const prompt = str(c?.prompt, 20000);
    if (n && prompt) cmdMap.set(n, { name: n, description: str(c.description, 200), prompt });
  }

  // 自动检查：改完文件后跑一下（比如语法检查），有问题就把输出告诉模型
  const afterEdit = [];
  for (const h of (raw.hooks && Array.isArray(raw.hooks.afterEdit) ? raw.hooks.afterEdit : []).slice(0, 10)) {
    const run = Array.isArray(h?.run) ? h.run.map(String).slice(0, 20) : null;
    if (!run?.length) continue;
    try {
      new RegExp(h.match || '.');
    } catch {
      continue;
    }
    afterEdit.push({ match: String(h.match || '.'), run: subst(run, at), timeout: Math.min(60000, Math.max(1000, Number(h.timeout) || 20000)) });
  }
  if (claudeStyle && (fs.existsSync(path.join(root, 'hooks')) || raw.hooks)) warnings.push('hooks');
  if (fs.existsSync(path.join(root, 'agents'))) warnings.push('agents');

  const skillDir = path.join(root, 'skills');
  let skillNames = [];
  try {
    if (fs.statSync(skillDir).isDirectory()) skillNames = skills.scanDir(skillDir).map((s) => s.name);
  } catch {}

  const author = typeof raw.author === 'string' ? raw.author : str(raw.author?.name, 80);
  return {
    name,
    displayName: str(raw.displayName, 60) || str(raw.name, 60) || name,
    displayNameEn: str(raw.displayNameEn, 60),
    descriptionEn: str(raw.descriptionEn, 600),
    version: str(raw.version, 30),
    description: str(raw.description, 600),
    author: str(author, 80),
    homepage: /^https:\/\//i.test(raw.homepage || '') ? raw.homepage : '',
    dir: root,
    mcpServers,
    commands: [...cmdMap.values()].slice(0, 30),
    instructions: str(raw.instructions, 4000),
    hooks: { afterEdit },
    skills: skillNames,
    skillDir: skillNames.length ? skillDir : null,
    warnings,
  };
}
/** 装之前给用户看的「会在你电脑上运行什么」 */
function commandsToRun(p) {
  const out = [];
  for (const [k, c] of Object.entries(p.mcpServers)) out.push({ kind: 'mcp', name: k, line: c.command ? [c.command, ...c.args].join(' ') : c.url });
  for (const h of p.hooks.afterEdit) out.push({ kind: 'hook', name: h.match, line: h.run.join(' ') });
  return out;
}

// ---------- 列表 ----------
let cache = null;
function list() {
  const off = new Set(offList());
  if (!cache || Date.now() - cache.at > 5000) {
    const out = [];
    let names = [];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && !/\.old-\d+$/.test(e.name)).map((e) => e.name);
    } catch {}
    const seen = new Set();
    for (const n of names.sort()) {
      let p = null;
      try {
        p = readPlugin(path.join(dir, n)); // 一个插件的清单坏了，不影响别的插件
      } catch {}
      if (!p || seen.has(p.name)) continue;
      seen.add(p.name);
      try {
        p.origin = fs.readFileSync(path.join(p.dir, '.shuttle-source'), 'utf8').trim();
      } catch {
        p.origin = '';
      }
      out.push(p);
    }
    cache = { at: Date.now(), out };
  }
  return cache.out.map((p) => ({ ...p, enabled: !off.has(p.name) }));
}
const enabled = () => list().filter((p) => p.enabled);
function clearCache() {
  cache = null;
}

/** 插件带的连接器：名字是「插件名_服务名」（最多 32 个字符，连接器名字的限制） */
function mcpServerName(plugin, server) {
  const full = `${plugin}_${server}`;
  if (full.length <= 32) return full;
  return (plugin.slice(0, 31 - Math.min(server.length, 12)) + '_' + server.slice(0, 12)).slice(0, 32);
}
function mcpServers() {
  const out = {};
  for (const p of enabled()) for (const [k, c] of Object.entries(p.mcpServers)) out[mcpServerName(p.name, k)] = { ...c, plugin: p.name };
  return out;
}
function skillDirs() {
  return enabled().filter((p) => p.skillDir).map((p) => ({ dir: p.skillDir, plugin: p.name }));
}
function commands() {
  const out = [];
  for (const p of enabled()) for (const c of p.commands) out.push({ ...c, plugin: p.name, pluginName: p.displayName });
  return out;
}
function findCommand(name) {
  // 「/插件名:命令」或「/命令」
  const [a, b] = String(name).toLowerCase().split(':');
  const all = commands();
  return b ? all.find((c) => c.plugin === a && c.name === b) : all.find((c) => c.name === a);
}
/** 模板里的 $ARGUMENTS 换成用户在命令后面打的字；模板没写 $ARGUMENTS 就接在后面 */
function expand(cmd, args) {
  const a = String(args || '').trim();
  if (/\$ARGUMENTS/.test(cmd.prompt)) return cmd.prompt.replace(/\$ARGUMENTS/g, a);
  return a ? cmd.prompt + '\n\n' + a : cmd.prompt;
}
function instructionsSection(en) {
  // 所有插件的说明加起来最多 8000 字：装了很多插件也不会把系统提示撑爆
  let left = 8000;
  const parts = [];
  for (const p of enabled().filter((x) => x.instructions)) {
    const t = `[${p.displayName}]\n${p.instructions}`.slice(0, left);
    if (!t) break;
    parts.push(t);
    left -= t.length;
  }
  if (!parts.length) return '';
  return (en ? '\n\nInstructions from the user\'s installed plugins:\n' : '\n\n用户安装的插件附带的说明：\n') + parts.join('\n\n');
}

// ---------- 改完文件后的自动检查 ----------
// 稳定性：
//   - 每个检查有超时；超时连同它启动的子进程一起结束（不会因为检查程序卡住让对话一直等）
//   - 命令找不到、被杀掉、输出不正常都当作「没问题」，不影响正常干活
//   - 同一个文件连续报错 5 次后不再报（模型改不好时不让它无限循环），检查通过后重新计数
const failStreak = new Map(); // 插件|文件 → 连续报错次数
const MAX_REPORTS = 5;
function runOne(exe, args, { cwd, env, timeout }) {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    let proc;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    const killTree = () => {
      if (!proc?.pid) return;
      if (process.platform === 'win32') execFile('taskkill', ['/pid', String(proc.pid), '/t', '/f'], { windowsHide: true }, () => {});
      else {
        try {
          process.kill(-proc.pid, 'SIGKILL');
        } catch {
          try {
            proc.kill('SIGKILL');
          } catch {}
        }
      }
    };
    const timer = setTimeout(() => (killTree(), finish(null)), timeout);
    try {
      proc = spawn(exe, args, { cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      return finish(null);
    }
    const take = (d) => {
      if (out.length < 64 * 1024) out += d;
    };
    proc.stdout.on('data', take);
    proc.stderr.on('data', take);
    proc.on('error', () => finish(null));
    // 用 exit 不用 close：检查程序留下的子进程占着输出管道时，close 会一直等
    proc.on('exit', (code, signal) => {
      setTimeout(() => {
        if (signal || code === null) return finish(null);
        finish({ code, out: out.trim() });
      }, 50); // 给最后一点输出留时间
    });
  });
}
/**
 * file：刚改过的文件（绝对路径）。返回需要告诉模型的问题（没问题返回空字符串）。
 * 检查程序退出码不是 0 才算有问题。
 */
async function runAfterEdit(file, { cwd } = {}) {
  const jobs = [];
  for (const p of enabled()) {
    for (const h of p.hooks.afterEdit) {
      let re;
      try {
        re = new RegExp(h.match, 'i');
      } catch {
        continue;
      }
      if (!re.test(file)) continue;
      const key = p.name + '|' + file;
      jobs.push(
        (async () => {
          try {
            const argv = h.run.map((a) => a.replace(/\$\{FILE\}/g, file));
            const { exe, PATH } = await resolveCmd(argv[0]);
            if (!exe) return '';
            const r = await runOne(exe, argv.slice(1), { cwd: cwd || path.dirname(file), env: { ...process.env, PATH: PATH || process.env.PATH, SHUTTLE_FILE: file }, timeout: h.timeout });
            if (!r) return '';
            if (r.code === 0) {
              failStreak.delete(key);
              return '';
            }
            // Windows 上找不到命令时 cmd 返回 9009，shell 是 127：不算文件有问题
            if (r.code === 127 || r.code === 9009) return '';
            const n = (failStreak.get(key) || 0) + 1;
            failStreak.set(key, n);
            if (n > MAX_REPORTS) return '';
            const text = (r.out || `exit code ${r.code}`).slice(0, 3000);
            return `[${p.displayName}]\n${text}`;
          } catch {
            return '';
          }
        })()
      );
    }
  }
  return (await Promise.all(jobs)).filter(Boolean).join('\n\n');
}
/** 插件的检查命令找不到（比如没装 Node.js）：返回缺的运行环境名，插件页提示一键安装 */
async function missingHookCommands(p) {
  const out = [];
  for (const h of p.hooks.afterEdit) {
    try {
      const r = await resolveCmd(h.run[0]);
      if (!r.exe) out.push({ command: h.run[0], runtime: r.runtime || null });
    } catch {}
  }
  return out;
}

// ---------- 安装 / 更新 / 卸载 ----------
/** 找到来源里的插件目录（清单可能在子目录里，比如 zip 解压后多一层） */
function findPluginRoot(root, depth = 0) {
  if (manifestFile(root)) return root;
  if (depth > 2) return null;
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules');
  } catch {}
  for (const e of entries) {
    const r = findPluginRoot(path.join(root, e.name), depth + 1);
    if (r) return r;
  }
  return null;
}
/**
 * 第一步：把插件下载 / 复制到临时目录并读清单（还没装）。返回 { tmp, plugin, run }，
 * 用户确认后调用 commit(prepared, source)；取消就 discard(prepared)
 */
async function prepare(source, onProgress) {
  const src = String(source || '').trim();
  if (!src) throw new Error('empty source');
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, '.tmp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6));
  fs.mkdirSync(tmp, { recursive: true });
  try {
    const x = path.join(tmp, 'x');
    const gh = skills.parseGithub(src);
    if (/^https?:\/\//i.test(src) && /\.zip(\?|$)/i.test(src)) {
      const f = path.join(tmp, 'p.zip');
      await skills.download(src, f);
      await skills.extractZip(f, x);
      fs.rmSync(f);
    } else if (gh) {
      await skills.fetchGithubDir(gh, x, onProgress, (paths) => paths.some((p) => /(^|\/)(plugin\.json|\.claude-plugin\/plugin\.json)$/.test(p)));
    } else if (fs.existsSync(src)) {
      if (fs.statSync(src).isDirectory()) fs.cpSync(src, x, { recursive: true, filter: (f) => !/[\\/](node_modules|\.git)([\\/]|$)/.test(f.slice(src.length)) });
      else if (/\.zip$/i.test(src)) await skills.extractZip(src, x);
      else throw new Error('unsupported file');
    } else throw new Error('unsupported source');
    const root = findPluginRoot(x);
    if (!root) throw new Error('no plugin.json found');
    const first = readPlugin(root);
    if (!first) throw new Error('invalid plugin.json');
    const plugin = readPlugin(root, path.join(dir, first.name));
    return { tmp, root, plugin, run: commandsToRun(plugin), update: fs.existsSync(path.join(dir, plugin.name)) };
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}
function discard(prepared) {
  if (prepared?.tmp) fs.rmSync(prepared.tmp, { recursive: true, force: true });
}
function commit(prepared, source) {
  try {
    const dest = path.join(dir, prepared.plugin.name);
    const old = dest + '.old-' + Date.now();
    const hadOld = fs.existsSync(dest);
    if (hadOld) fs.renameSync(dest, old);
    try {
      try {
        fs.renameSync(prepared.root, dest);
      } catch {
        fs.cpSync(prepared.root, dest, { recursive: true });
      }
    } catch (e) {
      // 新版本放不进去：旧版本原样放回，插件照常能用
      fs.rmSync(dest, { recursive: true, force: true });
      if (hadOld) fs.renameSync(old, dest);
      throw e;
    }
    try {
      fs.rmSync(old, { recursive: true, force: true });
    } catch {}
    if (source) fs.writeFileSync(path.join(dest, '.shuttle-source'), String(source));
    clearCache();
    return readPlugin(dest);
  } finally {
    discard(prepared);
  }
}
/** 卸载：移到回收站由 main.js 做（shell.trashItem）；这里只返回目录 */
function dirOf(name) {
  const p = list().find((x) => x.name === name);
  return p ? p.dir : null;
}

module.exports = { init, cleanup, missingHookCommands, list, enabled, clearCache, readPlugin, commandsToRun, mcpServers, mcpServerName, skillDirs, commands, findCommand, expand, instructionsSection, runAfterEdit, prepare, commit, discard, dirOf, get dir() { return dir; } };
