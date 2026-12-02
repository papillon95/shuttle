// Git 改动小结：一个不依赖任何第三方包的 MCP 服务（stdio，一行一个 JSON-RPC 消息）。
// 只读：只运行 git log / git grep / git rev-parse，不改仓库。
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const TOOLS = [
  {
    name: 'git_changes',
    description: 'Summarize recent changes of a git repository: commit subjects, changed files ranked by lines changed, totals. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Absolute path of the project folder (a git repository)' },
        days: { type: 'number', description: 'How many days back to look (default 7, max 365)' },
        path: { type: 'string', description: 'Only look at this sub-folder or file (optional, relative to repo)' },
      },
      required: ['repo'],
    },
  },
  {
    name: 'todo_scan',
    description: 'List TODO / FIXME / HACK / XXX comments in tracked files of a git repository, grouped by file. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Absolute path of the project folder (a git repository)' },
        limit: { type: 'number', description: 'Max lines to return (default 200)' },
      },
      required: ['repo'],
    },
  },
];

function git(repo, args, maxBuffer = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) =>
    execFile('git', ['-C', repo, ...args], { maxBuffer, timeout: 60000, windowsHide: true }, (e, out, err) => {
      // git grep 没找到时退出码是 1，不算错
      if (e && !(args[0] === 'grep' && e.code === 1)) return reject(new Error(String(err || e.message).trim()));
      resolve(String(out));
    })
  );
}
async function checkRepo(repo) {
  if (!repo || !path.isAbsolute(repo)) throw new Error('repo must be the absolute path of the project folder');
  if (!fs.existsSync(repo)) throw new Error('folder not found: ' + repo);
  try {
    return (await git(repo, ['rev-parse', '--show-toplevel'])).trim();
  } catch {
    throw new Error('not a git repository: ' + repo);
  }
}

async function gitChanges({ repo, days, path: sub }) {
  const root = await checkRepo(repo);
  const d = Math.min(365, Math.max(1, Number(days) || 7));
  const scope = sub ? ['--', String(sub)] : [];
  // 每个提交：一行 \x01<hash>\x02<日期>\x02<标题>，下面跟 numstat
  const out = await git(root, ['log', `--since=${d}.days`, '--no-merges', '--date=short', '--format=%x01%h%x02%ad%x02%s', '--numstat', ...scope]);
  const commits = [];
  const files = new Map();
  for (const block of out.split('\x01').slice(1)) {
    const [head, ...rest] = block.split('\n');
    const [hash, date, subject] = head.split('\x02');
    commits.push({ hash, date, subject });
    for (const line of rest) {
      const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
      if (!m) continue;
      const f = files.get(m[3]) || { file: m[3], added: 0, deleted: 0, commits: 0 };
      f.added += m[1] === '-' ? 0 : Number(m[1]);
      f.deleted += m[2] === '-' ? 0 : Number(m[2]);
      f.commits++;
      files.set(m[3], f);
    }
  }
  const ranked = [...files.values()].sort((a, b) => b.added + b.deleted - (a.added + a.deleted));
  const total = ranked.reduce((n, f) => ({ added: n.added + f.added, deleted: n.deleted + f.deleted }), { added: 0, deleted: 0 });
  const lines = [
    `Repository: ${root}`,
    `Last ${d} day(s): ${commits.length} commit(s), ${files.size} file(s) changed, +${total.added} / -${total.deleted} lines`,
    '',
    'Commits (newest first):',
    ...commits.slice(0, 80).map((c) => `- ${c.date} ${c.hash} ${c.subject}`),
    commits.length > 80 ? `…and ${commits.length - 80} more` : '',
    '',
    'Most changed files:',
    ...ranked.slice(0, 30).map((f) => `- ${f.file}  +${f.added} -${f.deleted}  (${f.commits} commit(s))`),
  ];
  return lines.filter((x, i) => x !== '' || lines[i - 1] !== '').join('\n');
}

async function todoScan({ repo, limit }) {
  const root = await checkRepo(repo);
  const max = Math.min(1000, Math.max(1, Number(limit) || 200));
  const out = await git(root, ['grep', '-n', '-I', '-E', '\\b(TODO|FIXME|HACK|XXX)\\b']);
  const byFile = new Map();
  let total = 0;
  for (const line of out.split('\n')) {
    const m = /^(.+?):(\d+):(.*)$/.exec(line);
    if (!m) continue;
    total++;
    if (!byFile.has(m[1])) byFile.set(m[1], []);
    byFile.get(m[1]).push(`  ${m[2]}: ${m[3].trim().slice(0, 200)}`);
  }
  const res = [`Repository: ${root}`, `${total} TODO/FIXME/HACK/XXX line(s) in ${byFile.size} file(s)`, ''];
  let shown = 0;
  for (const [f, ls] of [...byFile].sort((a, b) => b[1].length - a[1].length)) {
    if (shown >= max) break;
    res.push(`${f} (${ls.length})`);
    for (const l of ls.slice(0, max - shown)) (res.push(l), shown++);
  }
  if (shown < total) res.push(`…${total - shown} more not shown`);
  return res.join('\n');
}

// ---------- MCP（stdio） ----------
function reply(id, result, error) {
  process.stdout.write(JSON.stringify(error ? { jsonrpc: '2.0', id, error } : { jsonrpc: '2.0', id, result }) + '\n');
}
async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return; // 通知，不用回
  if (method === 'initialize') return reply(id, { protocolVersion: params?.protocolVersion || '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'git-digest', version: '1.0.0' } });
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') return reply(id, { tools: TOOLS });
  if (method === 'tools/call') {
    const fn = { git_changes: gitChanges, todo_scan: todoScan }[params?.name];
    if (!fn) return reply(id, null, { code: -32602, message: 'unknown tool: ' + params?.name });
    try {
      return reply(id, { content: [{ type: 'text', text: await fn(params.arguments || {}) }] });
    } catch (e) {
      return reply(id, { content: [{ type: 'text', text: 'Error: ' + e.message }], isError: true });
    }
  }
  reply(id, null, { code: -32601, message: 'method not found: ' + method });
}
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    handle(msg).catch((e) => msg.id != null && reply(msg.id, null, { code: -32603, message: e.message }));
  }
});
process.stdin.on('end', () => process.exit(0));
