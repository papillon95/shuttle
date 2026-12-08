// 网页端到端测试的小工具（在 Electron 主进程里跑）：起一个本地 HTTP 服务（静态文件 + 模拟接口），
// 用隐藏窗口打开真实网页，再用 executeJavaScript 点按钮、读页面。不依赖 Playwright 之类的额外安装。
const { app, BrowserWindow, session } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');

app.on('window-all-closed', () => {});
app.commandLine.appendSwitch('disable-gpu');

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.woff2': 'font/woff2' };

/**
 * mounts: [{ prefix: '/', dir }]，handler(req, res, body) 返回 true 表示已处理（模拟接口）
 * 返回 { url, close, log }，log 记下每个请求 { method, path, body }
 */
function startServer(mounts, handler) {
  const log = [];
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks);
    let body = raw;
    if (/json/.test(req.headers['content-type'] || '')) {
      try {
        body = JSON.parse(raw.toString() || 'null');
      } catch {}
    }
    const u = new URL(req.url, 'http://x');
    log.push({ method: req.method, path: u.pathname, query: u.search, body, at: Date.now() });
    try {
      if (await handler(req, res, body, u)) return;
    } catch (e) {
      res.writeHead(500);
      return res.end(String(e.stack || e));
    }
    for (const m of mounts) {
      if (!u.pathname.startsWith(m.prefix)) continue;
      let rel = decodeURIComponent(u.pathname.slice(m.prefix.length)) || 'index.html';
      if (rel.endsWith('/')) rel += 'index.html';
      const f = path.join(m.dir, rel);
      if (!f.startsWith(m.dir) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) continue;
      res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(f));
    }
    res.writeHead(404);
    res.end('not found');
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close(), log })));
}

const json = (res, obj, status = 200) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
  return true;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 打开一个隐藏窗口；页面里 document.visibilityState 固定成 visible（可用 page.setVisible 切换） */
async function openPage(url, { width = 390, height = 844 } = {}) {
  const ses = session.fromPartition('webtest-' + Date.now() + Math.random());
  const win = new BrowserWindow({ show: false, width, height, webPreferences: { session: ses, backgroundThrottling: false, contextIsolation: true, sandbox: true } });
  const errors = [];
  win.webContents.on('console-message', (e) => {
    const lvl = e.level ?? e.params?.level;
    const msg = e.message ?? e.params?.message;
    if (lvl === 'error' || lvl === 3) errors.push(msg);
  });
  win.webContents.on('did-finish-load', () => win.webContents.executeJavaScript(VIS_PATCH).catch(() => {}));
  const page = {
    win,
    errors,
    async load(u = url) {
      await win.loadURL(u);
      await win.webContents.executeJavaScript(VIS_PATCH);
    },
    eval: (code) => win.webContents.executeJavaScript(code),
    /** 等页面里的表达式为真，返回它的值；超时返回 undefined */
    async waitFor(expr, ms = 8000) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const v = await win.webContents.executeJavaScript(`(()=>{try{return ${expr}}catch{return undefined}})()`).catch(() => undefined);
        if (v) return v;
        await sleep(50);
      }
      return undefined;
    },
    click: (sel) => win.webContents.executeJavaScript(`(()=>{const el=document.querySelector(${JSON.stringify(sel)});if(!el)return false;el.click();return true})()`),
    text: (sel) => win.webContents.executeJavaScript(`document.querySelector(${JSON.stringify(sel)})?.textContent ?? null`),
    setVisible: (v) => win.webContents.executeJavaScript(`window.__vis=${JSON.stringify(v ? 'visible' : 'hidden')};document.dispatchEvent(new Event('visibilitychange'))`),
    close: () => win.destroy(),
  };
  return page;
}
const VIS_PATCH = `(()=>{if(window.__visPatched)return;window.__visPatched=1;window.__vis='visible';
Object.defineProperty(document,'visibilityState',{configurable:true,get:()=>window.__vis});
Object.defineProperty(document,'hidden',{configurable:true,get:()=>window.__vis!=='visible'});})()`;

/** 断言与汇总：eq / ok 打印 ok - / FAIL -；done() 打印结果并退出 */
let failed = 0;
const results = [];
function eq(name, a, b) {
  const pass = JSON.stringify(a) === JSON.stringify(b);
  if (!pass) failed++;
  console.log(pass ? 'ok -' : 'FAIL -', name, pass ? '' : `${JSON.stringify(a)} !== ${JSON.stringify(b)}`);
  results.push({ name, pass });
}
const ok = (name, v) => eq(name, !!v, true);

function run(fn, { timeout = 90000 } = {}) {
  const t = setTimeout(() => {
    console.log('FAIL - 整体超时');
    app.exit(1);
  }, timeout);
  app.whenReady().then(async () => {
    try {
      await fn();
    } catch (e) {
      failed++;
      console.log('FAIL - 出错：', e.stack || e);
    }
    clearTimeout(t);
    console.log(failed ? `\n${failed} 项失败` : '\n全部通过');
    app.exit(failed ? 1 : 0);
  });
}

module.exports = { startServer, json, sleep, openPage, eq, ok, run };
