// 外援（本机的 Claude Code）回调 Shuttle 用的 MCP 端点：只监听 127.0.0.1，每次调用外援发一个一次性令牌。
//   approve   外援要执行命令、改工作文件夹外的文件等需要同意的操作时，Claude Code 通过 --permission-prompt-tool 调它，
//             Shuttle 按自己的审批规则决定，需要时在对话里弹审批卡片
//   ask_user  外援要问用户时调它（同时用 --disallowedTools AskUserQuestion 关掉 Claude Code 自带的提问），显示成 Shuttle 的选项卡片
// 用 HTTP 而不是另起一个进程：打包后的 Shuttle 关掉了 RunAsNode，没法把自己当 node 跑一个 MCP 脚本。
// 协议只实现用得到的部分（MCP Streamable HTTP 的 JSON 应答，不开 SSE）。纯 Node，方便单测（scripts/test-expert-bridge.mjs）。
const http = require('http');
const crypto = require('crypto');

const TOOLS = [
  {
    name: 'approve',
    description: 'Permission check used by the host app. Not for direct use.',
    inputSchema: {
      type: 'object',
      properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } },
      required: ['tool_name', 'input'],
    },
  },
  {
    name: 'ask_user',
    description:
      'Ask the user a question in the Shuttle app and wait for the answer. Use it only when a choice really changes the result and you cannot decide it yourself: one question, 2-4 short options (the recommended one first). Do not ask about details you can look up or decide.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'The question, in the user\'s language' },
        options: { type: 'array', items: { type: 'string' }, description: '2-4 short options, recommended first' },
        multi: { type: 'boolean', description: 'true if several options may be chosen' },
      },
      required: ['question', 'options'],
    },
  },
];

let server = null;
let port = 0;
let starting = null;
const sessions = new Map(); // 令牌 -> { approve(toolName, input), ask(args) }

function ensure() {
  if (server && port) return Promise.resolve(port);
  if (starting) return starting;
  starting = new Promise((resolve, reject) => {
    const s = http.createServer(handle);
    s.on('error', (e) => {
      starting = null;
      reject(e);
    });
    s.listen(0, '127.0.0.1', () => {
      server = s;
      port = s.address().port;
      starting = null;
      resolve(port);
    });
  });
  return starting;
}

/** 开一个会话：返回 { url, token, close() }；handlers = { approve(toolName, input) => {allow, message}, ask(args) => 文字 } */
async function open(handlers) {
  await ensure();
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, handlers);
  return { url: `http://127.0.0.1:${port}/mcp`, token, close: () => sessions.delete(token) };
}

/** 给 claude --mcp-config 的配置 */
function mcpConfig(b) {
  return JSON.stringify({ mcpServers: { shuttle: { type: 'http', url: b.url, headers: { Authorization: `Bearer ${b.token}` } } } });
}

function reply(res, status, body) {
  res.writeHead(status, body === undefined ? {} : { 'Content-Type': 'application/json' });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

function handle(req, res) {
  const token = /^Bearer\s+(\S+)$/.exec(req.headers.authorization || '')?.[1] || '';
  const h = token && sessions.get(token);
  if (!h || req.url.split('?')[0] !== '/mcp') return reply(res, 401, { error: 'unauthorized' });
  if (req.method === 'DELETE') return reply(res, 200);
  if (req.method !== 'POST') return reply(res, 405, { error: 'method not allowed' });
  let body = '';
  req.on('data', (d) => {
    body += d;
    if (body.length > 2_000_000) req.destroy();
  });
  req.on('end', async () => {
    let msg;
    try {
      msg = JSON.parse(body);
    } catch {
      return reply(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
    }
    const list = Array.isArray(msg) ? msg : [msg];
    const out = [];
    for (const m of list) {
      const r = await dispatch(h, m);
      if (r) out.push(r);
    }
    if (!out.length) return reply(res, 202);
    reply(res, 200, Array.isArray(msg) ? out : out[0]);
  });
}

async function dispatch(h, m) {
  if (!m || m.id === undefined || m.id === null) return null; // 通知，不用回
  const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id: m.id, error: { code, message } });
  switch (m.method) {
    case 'initialize':
      return ok({ protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'shuttle', version: '1' } });
    case 'ping':
      return ok({});
    case 'tools/list':
      return ok({ tools: TOOLS });
    case 'tools/call': {
      const name = m.params?.name;
      const args = m.params?.arguments || {};
      try {
        if (name === 'approve') {
          const d = await h.approve(String(args.tool_name || ''), args.input && typeof args.input === 'object' ? args.input : {});
          // Claude Code 要的是裸的 JSON 文字：{"behavior":"allow","updatedInput":…} 或 {"behavior":"deny","message":…}
          const text = d?.allow ? JSON.stringify({ behavior: 'allow', updatedInput: args.input || {} }) : JSON.stringify({ behavior: 'deny', message: String(d?.message || 'The user did not allow this.') });
          return ok({ content: [{ type: 'text', text }] });
        }
        if (name === 'ask_user') return ok({ content: [{ type: 'text', text: String(await h.ask(args)) }] });
        return fail(-32602, 'unknown tool: ' + name);
      } catch (e) {
        return ok({ content: [{ type: 'text', text: 'Error: ' + (e?.message || e) }], isError: true });
      }
    }
    default:
      return fail(-32601, 'method not found: ' + m.method);
  }
}

function stop() {
  try {
    server?.close();
  } catch {}
  server = null;
  port = 0;
  sessions.clear();
}

module.exports = { open, mcpConfig, stop, TOOLS };
