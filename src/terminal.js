// 终端面板：右侧的多标签终端，每个标签是一个真正的终端（node-pty）。
// 用户可以自己敲命令；AI 也能在这里运行命令（开发服务器这类一直跑的程序，用户看得见、随时能停），
// 还能读取终端里最近的输出（用户问「这个报错是什么意思」时）。
//
// 第一次打开终端时如果还没装 node-pty，available() 返回 { ok: false, installable: true }，界面提示一键安装；
// 装好之前 AI 也拿不到终端工具。
const fs = require('fs');
const os = require('os');
const path = require('path');

// node-pty 不在安装包里：第一次打开终端时下载到 Shuttle 的数据目录（runtimes.js）。
// 开发时直接用 node_modules 里的（设了 SHUTTLE_PTY_FROM_RUNTIME 就和用户一样走下载的那份）
let pty = null;
let ptyDir = '';
let loadError = '';
function loadPty() {
  if (pty) return true;
  const runtimes = require('./runtimes');
  const tries = [];
  if (!process.env.SHUTTLE_PTY_FROM_RUNTIME) tries.push(() => path.dirname(require.resolve('node-pty/package.json')));
  tries.push(() => runtimes.nodePtyPath());
  for (const t of tries) {
    try {
      const dir = t();
      if (!dir) continue;
      pty = require(dir);
      ptyDir = dir;
      fixSpawnHelper();
      return true;
    } catch (e) {
      loadError = String(e && e.message);
    }
  }
  if (!loadError) loadError = 'not installed';
  return false;
}
// 给 AI 读的纯文本用无界面的 xterm 还原：折行、光标移动、清屏都按真实终端处理，和用户看到的一致
let Headless = null;
try {
  Headless = require('./vendor/xterm/xterm-headless.js').Terminal;
} catch {}

const KEEP = 256 * 1024; // 每个标签最多保留的输出（字符），超出丢掉最早的
const MAX_TABS = 8;
const sessions = new Map(); // id -> session
let seq = 0;
let emit = () => {};
let activeId = null;
// 界面上最近一次的终端尺寸：AI 新开的标签按这个大小启动，免得 shell 先按错的宽度排版
let lastSize = { cols: 100, rows: 30 };

function init(onEvent) {
  emit = onEvent;
}

// macOS 上 node-pty 靠 spawn-helper 启动 shell；npm 解压 / 打包有时会丢掉它的可执行权限，
// 那样所有终端都会报 posix_spawnp failed
function fixSpawnHelper() {
  if (!pty || process.platform !== 'darwin') return;
  try {
    const dir = path.join(ptyDir, 'prebuilds', `darwin-${process.arch}`).replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep);
    const helper = path.join(dir, 'spawn-helper');
    const st = fs.statSync(helper);
    if (!(st.mode & 0o111)) fs.chmodSync(helper, st.mode | 0o755);
  } catch {}
}

/** ok：能用；installable：没装但可以一键装（Mac、Windows x64） */
function available() {
  const ok = loadPty();
  return { ok, installable: !ok && require('./runtimes').canInstall('node-pty'), reason: ok ? '' : loadError };
}

function defaultShell() {
  if (process.platform === 'win32') return { file: 'powershell.exe', args: ['-NoLogo'], name: 'PowerShell' };
  const file = process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : fs.existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/bash';
  // 登录 shell：从程序坞打开的应用拿不到用户在 .zprofile 里配的 PATH（brew、nvm 等），登录 shell 会加载它们
  return { file, args: ['-l'], name: path.basename(file) };
}

function info(s) {
  return { id: s.id, title: s.title, name: s.name || '', fg: s.fg || '', cwd: s.cwd, byAi: s.byAi, exited: s.exited, code: s.code, active: s.id === activeId };
}
/** 显示用的名字：用户改过的名字 > 正在跑的程序 > shell 名 */
function label(s) {
  return s.name || s.fg || s.title;
}
function list() {
  return [...sessions.values()].map(info);
}

/**
 * 开一个新终端。cwd 不存在时退回用户主目录。
 * extraEnv：额外的环境变量（用户保存的密钥、内置运行环境的 PATH）
 */
function create({ cwd, cols = lastSize.cols, rows = lastSize.rows, title, byAi = false, extraEnv = {}, extraPath = [] } = {}) {
  if (!loadPty()) throw new Error('terminal unavailable: ' + loadError);
  const alive = [...sessions.values()].filter((s) => !s.exited);
  if (alive.length >= MAX_TABS) throw new Error(`too many terminals (${MAX_TABS})`);
  let dir = cwd;
  try {
    if (!dir || !fs.statSync(dir).isDirectory()) dir = os.homedir();
  } catch {
    dir = os.homedir();
  }
  const sh = defaultShell();
  const env = { ...process.env, ...extraEnv, TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'Shuttle' };
  if (process.platform !== 'win32' && !env.LANG) env.LANG = 'en_US.UTF-8';
  if (extraPath.length) env.PATH = [...extraPath, env.PATH || env.Path || ''].join(path.delimiter);
  delete env.ELECTRON_RUN_AS_NODE;
  const id = 't' + ++seq;
  const proc = pty.spawn(sh.file, sh.args, { name: 'xterm-256color', cols: Math.max(20, cols | 0), rows: Math.max(5, rows | 0), cwd: dir, env, useConpty: true });
  const s = { id, proc, cols: Math.max(20, cols | 0), title: title || sh.name, name: '', fg: '', fgSince: 0, watchUntil: 0, cwd: dir, byAi, buf: '', dropped: 0, exited: false, code: null, lastData: Date.now(), waiters: [] };
  sessions.set(id, s);
  proc.onData((d) => {
    s.buf += d;
    // 超出一截再统一裁掉（每来一块都裁会反复复制整段 256KB，刷屏时很费）
    if (s.buf.length > KEEP * 1.5) {
      const cut = s.buf.length - KEEP;
      s.buf = s.buf.slice(cut);
      s.dropped += cut;
    }
    s.lastData = Date.now();
    s.waiters.splice(0).forEach((f) => f());
    emit({ type: 'data', id, data: d });
  });
  proc.onExit(({ exitCode, signal }) => {
    s.exited = true;
    s.code = exitCode ?? signal ?? null;
    s.fg = '';
    s.waiters.splice(0).forEach((f) => f());
    emit({ type: 'exit', id, code: s.code });
  });
  activeId = id;
  emit({ type: 'created', tab: info(s) });
  startPoll();
  return info(s);
}

function get(id) {
  return sessions.get(String(id || '')) || null;
}
function write(id, data) {
  const s = get(id);
  if (!s || s.exited) return;
  const d = String(data);
  // 按了回车：接下来一段时间盯紧这个标签有没有程序在跑（Windows 上查进程比较费，只查这种时候）
  if (/[\r\n]/.test(d)) s.watchUntil = Date.now() + 15000;
  s.proc.write(d);
}
function resize(id, cols, rows) {
  const s = get(id);
  if (!s || s.exited) return;
  lastSize = { cols: Math.max(20, cols | 0), rows: Math.max(5, rows | 0) };
  s.cols = lastSize.cols;
  try {
    s.proc.resize(lastSize.cols, lastSize.rows);
  } catch {}
}
function kill(id) {
  const s = get(id);
  if (!s) return;
  if (!s.exited) {
    try {
      s.proc.kill();
    } catch {}
  }
  sessions.delete(s.id);
  if (activeId === s.id) activeId = [...sessions.keys()].pop() || null;
  emit({ type: 'closed', id: s.id });
}
function killAll() {
  for (const s of sessions.values()) {
    if (!s.exited) {
      try {
        s.proc.kill();
      } catch {}
    }
  }
}
function setActive(id) {
  if (sessions.has(id)) activeId = id;
}
function rename(id, name) {
  const s = get(id);
  if (!s) return;
  s.name = String(name || '').trim().slice(0, 40);
  emit({ type: 'tab', tab: info(s) });
}
/** 界面重新加载时恢复每个标签已有的输出 */
function snapshot(id) {
  return get(id)?.buf || '';
}

// ---------- 给 AI 读的纯文本：去掉颜色和光标控制，回车覆盖（进度条）只留最后一次 ----------
function plainText(raw) {
  const noEsc = raw
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '') // OSC（窗口标题、超链接）
    .replace(/\x1b\[[0-9;?<>=!]*[ -\/]*[@-~]/g, '') // CSI（颜色、光标移动、清屏）
    .replace(/\x1b[()][A-Za-z0-9]/g, '')
    .replace(/\x1b[=>78DEHMNOcZ]/g, '')
    .replace(/[\x00-\x07\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g, (c) => (c === '\x08' ? c : ''));
  return noEsc
    .split('\n')
    .map((line) => {
      const parts = line.replace(/\r+$/, '').split('\r');
      let t = parts[parts.length - 1];
      // 退格：删掉前一个字符
      while (/[^\x08]\x08/.test(t)) t = t.replace(/[^\x08]\x08/, '');
      return t.replace(/\x08/g, '').replace(/\s+$/, '');
    })
    .join('\n');
}
/** 把原始输出按终端规则还原成文字；自动折行的几行拼回一行（长命令、长 Key 不会被拆开） */
async function screenText(raw, cols) {
  if (!Headless) return plainText(raw);
  const t = new Headless({ cols, rows: 50, scrollback: 20000, allowProposedApi: true });
  try {
    await new Promise((resolve) => t.write(raw, resolve));
    const b = t.buffer.active;
    const out = [];
    let full = false; // 上一行写满了整行宽度：zsh 这类 shell 折行时自己换行（不是终端自动折行），也算同一行
    for (let i = 0; i < b.length; i++) {
      const line = b.getLine(i);
      if (!line) continue;
      const text = line.translateToString(true);
      if ((line.isWrapped || full) && out.length) out[out.length - 1] += text;
      else out.push(text);
      full = text.length >= cols;
    }
    return out.map((l) => l.replace(/\s+$/, '')).join('\n');
  } catch {
    return plainText(raw);
  } finally {
    t.dispose();
  }
}
async function readText(id, lines = 80, from = 0) {
  const s = get(id);
  if (!s) return null;
  const raw = from > 0 ? s.buf.slice(Math.max(0, from - s.dropped)) : s.buf;
  const all = (await screenText(raw, s.cols || lastSize.cols)).split('\n');
  while (all.length && !all[all.length - 1].trim()) all.pop();
  const n = Math.min(400, Math.max(1, lines | 0));
  return { text: all.slice(-n).join('\n'), cut: all.length > n, total: s.dropped + s.buf.length };
}
/** 已经输出过的总长度（含丢掉的部分），用来只读「这之后」的新输出 */
function mark(id) {
  const s = get(id);
  return s ? s.dropped + s.buf.length : 0;
}

/**
 * 等输出安静下来：最长 maxMs；拿到输出后连续 quietMs 没有新输出就提前返回（命令跑完、服务器启动完成）。
 * 进程结束也立即返回。
 */
function waitQuiet(id, maxMs, quietMs = 1500, signal) {
  const s = get(id);
  if (!s) return Promise.resolve();
  const start = Date.now();
  return new Promise((resolve) => {
    let timer = null;
    const finish = () => {
      clearTimeout(timer);
      resolve();
    };
    const tick = () => {
      if (s.exited || signal?.aborted) return finish();
      const now = Date.now();
      if (now - start >= maxMs) return finish();
      if (now - s.lastData >= quietMs && now - start >= quietMs) return finish();
      timer = setTimeout(tick, 250);
    };
    signal?.addEventListener('abort', finish, { once: true });
    tick();
  });
}

// ---------- 前台程序：标签名显示正在跑什么、AI 判断「还在运行」、长命令跑完提醒 ----------
const DONE_NOTIFY_MS = 20000; // 跑了这么久的命令结束时才提醒
const shellBase = () => path.basename(defaultShell().file).replace(/\.exe$/i, '').toLowerCase();
function unixForeground(s) {
  try {
    // node-pty 在 macOS / Linux 上给的是终端前台进程的名字；和 shell 一样就是空闲
    const fg = path.basename(String(s.proc.process || '')).replace(/^-/, '');
    return fg && fg.toLowerCase() !== shellBase() ? fg : '';
  } catch {
    return '';
  }
}
function setFg(s, fg) {
  if (s.exited || fg === s.fg) return;
  const prev = s.fg;
  const now = Date.now();
  if (!prev && fg) s.fgSince = now;
  s.fg = fg;
  emit({ type: 'tab', tab: info(s) });
  if (prev && !fg && now - s.fgSince >= DONE_NOTIFY_MS) emit({ type: 'done', id: s.id, name: s.name || s.title, prog: prev, ms: now - s.fgSince });
}
// Windows：查 shell 的直接子进程（ConPTY 下 shell 启动的程序都是它的子进程）
let winQuery = null;
function winChildren(pids) {
  if (winQuery) return winQuery;
  const filter = pids.map((p) => `ParentProcessId=${p | 0}`).join(' OR ');
  winQuery = new Promise((resolve) => {
    require('child_process').execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process -Filter '${filter}' | ForEach-Object { [string]$_.ParentProcessId + ' ' + $_.Name }`],
      { windowsHide: true, timeout: 8000 },
      (err, out) => {
        const map = new Map();
        if (!err)
          for (const line of String(out).split(/\r?\n/)) {
            const m = /^(\d+)\s+(.+)$/.exec(line.trim());
            if (!m || /^(conhost|openconsole)\.exe$/i.test(m[2])) continue;
            if (!map.has(Number(m[1]))) map.set(Number(m[1]), m[2].replace(/\.exe$/i, ''));
          }
        resolve(err ? null : map);
      },
    );
  }).finally(() => (winQuery = null));
  return winQuery;
}
let pollTimer = null;
let lastWinPoll = 0;
async function poll() {
  const live = [...sessions.values()].filter((s) => !s.exited);
  if (!live.length) {
    clearInterval(pollTimer);
    pollTimer = null;
    return;
  }
  if (process.platform !== 'win32') {
    for (const s of live) setFg(s, unixForeground(s));
    return;
  }
  // Windows：只查最近按过回车、或者已知有程序在跑的标签；最快 2 秒一次
  const now = Date.now();
  const watch = live.filter((s) => s.fg || s.watchUntil > now);
  if (!watch.length || now - lastWinPoll < 2000) return;
  lastWinPoll = now;
  const map = await winChildren(watch.map((s) => s.proc.pid));
  if (!map) return;
  for (const s of watch) setFg(s, map.get(s.proc.pid) || '');
}
function startPoll() {
  if (pollTimer) return;
  pollTimer = setInterval(() => poll().catch(() => {}), 1000);
  pollTimer.unref?.();
}

/** 有没有程序在前台跑（shell 本身之外） */
function busy(id) {
  const s = get(id);
  if (!s || s.exited) return false;
  if (process.platform !== 'win32') setFg(s, unixForeground(s));
  return !!s.fg;
}
/** Windows 上前台程序是隔一会儿查一次的：AI 要判断状态前先刷新一次 */
async function refreshBusy(id) {
  const s = get(id);
  if (!s || s.exited) return false;
  if (process.platform === 'win32') {
    const map = await winChildren([s.proc.pid]);
    if (map) setFg(s, map.get(s.proc.pid) || '');
  }
  return busy(id);
}

/**
 * 等新输出：从 since（mark 的返回值）之后有了新输出、并且安静了 quietMs 才返回；最长 maxMs。进程结束也返回。
 */
function waitNew(id, since, maxMs, quietMs = 1500, signal) {
  const s = get(id);
  if (!s) return Promise.resolve();
  const start = Date.now();
  return new Promise((resolve) => {
    let timer = null;
    const finish = () => {
      clearTimeout(timer);
      resolve();
    };
    const tick = () => {
      const now = Date.now();
      if (s.exited || signal?.aborted || now - start >= maxMs) return finish();
      if (s.dropped + s.buf.length > since && now - s.lastData >= quietMs) return finish();
      timer = setTimeout(tick, 250);
    };
    signal?.addEventListener('abort', finish, { once: true });
    tick();
  });
}

module.exports = { init, available, list, create, write, resize, kill, killAll, setActive, rename, snapshot, readText, mark, waitQuiet, waitNew, busy, refreshBusy, label: (id) => (get(id) ? label(get(id)) : ''), plainText, activeId: () => activeId };
