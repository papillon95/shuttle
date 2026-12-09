// 内置浏览器：窗口右侧的浏览器面板，AI 通过工具读取页面、点击、输入，用户也可以随时自己操作（比如登录、输验证码）。
//
// 用 Electron 的 WebContentsView 叠在主窗口上，位置由界面里的占位元素决定（界面把它的位置大小发过来）。
// 登录状态等数据存在单独的 persist:shuttle-browser 分区，和 Shuttle 自己的界面、用户的 Chrome 都分开。
// 网页内容永远只是数据：这里不执行网页给的任何「指令」，只按 AI 的工具调用操作。
const { WebContentsView, net, nativeImage } = require('electron');
const nodeUrl = require('url');
const fs = require('fs');
const path = require('path');

// 每个对话有自己的浏览器页面（切换对话时页面跟着切换，A 对话打开的网页不会出现在 B 对话里）。
// 所有页面共用同一个登录分区，所以在一个对话里登录过的网站，其他对话也是登录状态。
// AI 在后台对话里操作浏览器时，用的是那个对话自己的页面，不会挡住用户正在看的对话。
let win = null;
let suspended = false; // 界面弹窗盖住时暂时隐藏（原生视图总在网页内容之上，会挡住弹窗）
let bounds = { x: 0, y: 0, width: 0, height: 0 };
let onEvent = () => {};
let activeKeyFn = () => '__new'; // 界面当前显示的对话
let runKeyFn = () => null; // 正在执行工具的对话（后台任务），没有就是界面当前的对话
const MAX_VIEWS = 4; // 最多同时保留几个对话的页面，再多就关掉最久没用的（省内存）
const slots = new Map(); // 对话 id -> { key, view, visible, issues, used }
let sessionHooked = false;

const activeKey = () => activeKeyFn() || '__new';
/** 当前要操作的对话页面：工具调用时是发起调用的那个对话，界面操作时是当前显示的对话 */
function S() {
  const k = runKeyFn() || activeKey();
  let s = slots.get(k);
  if (!s) slots.set(k, (s = { key: k, view: null, visible: false, issues: [], used: 0 }));
  s.used = Date.now();
  return s;
}
const isActive = (s) => s.key === activeKey();
// 当前页面的问题记录（换页时清空）：控制台报错、加载失败的资源
const addIssue = (s, msg) => {
  if (s.issues.length < 40 && !s.issues.includes(msg)) s.issues.push(msg);
};

function init(opts) {
  win = opts.window;
  onEvent = opts.onEvent || onEvent;
  if (opts.activeKey) activeKeyFn = opts.activeKey;
  if (opts.runKey) runKeyFn = opts.runKey;
}

function state(s = S()) {
  const wc = s.view?.webContents;
  return {
    type: 'browser-state',
    url: wc ? wc.getURL() : '',
    title: wc ? wc.getTitle() : '',
    loading: wc ? wc.isLoading() : false,
    canBack: wc ? wc.navigationHistory.canGoBack() : false,
    canForward: wc ? wc.navigationHistory.canGoForward() : false,
  };
}
// 只把界面当前对话的页面状态发给界面
const emit = (s) => {
  if (isActive(s)) onEvent(state(s));
};

/** 页面里还没有打开过任何网址（新建的空视图）：这时执行脚本会一直等下去，不会返回 */
const hasPage = (s = S()) => !!s.view?.webContents.getURL();
/**
 * 在页面里执行脚本，带超时：没打开网页、页面崩溃或卡住时报错，而不是让 AI 一直等
 * （Electron 的 executeJavaScript 在页面没加载过 / 卡住时不会返回）
 */
function js(s, code, timeout = 15000) {
  const wc = s.view?.webContents;
  if (!wc || !hasPage(s)) return Promise.reject(Object.assign(new Error('no_page'), { code: 'no_page' }));
  if (wc.isCrashed()) return Promise.reject(Object.assign(new Error('page_crashed'), { code: 'page_crashed' }));
  let t;
  return Promise.race([
    wc.executeJavaScript(code, true),
    new Promise((_, reject) => (t = setTimeout(() => reject(Object.assign(new Error('page_timeout'), { code: 'page_timeout' })), timeout))),
  ]).finally(() => clearTimeout(t));
}

const slotByWc = (id) => [...slots.values()].find((x) => x.view && x.view.webContents.id === id);
// 共用的登录分区只能挂一个监听：按页面 id 找到是哪个对话的
function hookSession(session) {
  if (sessionHooked) return;
  sessionHooked = true;
  session.webRequest.onCompleted({ urls: ['*://*/*'] }, (d) => {
    const s = slotByWc(d.webContentsId);
    if (s && d.statusCode >= 400 && d.resourceType !== 'mainFrame') addIssue(s, `[HTTP ${d.statusCode}] ${d.resourceType} ${d.url.slice(0, 200)}`);
  });
  session.webRequest.onErrorOccurred({ urls: ['file://*/*'] }, (d) => {
    const s = slotByWc(d.webContentsId);
    if (s) addIssue(s, `[资源加载失败] ${d.error} ${d.url.slice(0, 200)}`);
  });
}

function destroyView(s) {
  if (!s.view) return;
  try {
    win.contentView.removeChildView(s.view);
    s.view.webContents.close();
  } catch {}
  s.view = null;
  s.visible = false;
  s.issues = [];
}
// 页面太多时关掉最久没用的（不关当前显示的对话和正在用的这个）
function evict(keep) {
  const withView = [...slots.values()].filter((x) => x.view);
  if (withView.length < MAX_VIEWS) return;
  const old = withView.filter((x) => x !== keep && !isActive(x)).sort((a, b) => a.used - b.used)[0];
  if (old) destroyView(old);
}

// 内置浏览器打开的是不可信网页：麦克风、摄像头、定位、通知、拉起外部程序（ms-msdt:、vscode: 这类协议）一律拒绝，
// 只放行复制到剪贴板、全屏这类无害的权限。Electron 默认是全部批准，所以必须显式设置
const SAFE_WEB_PERMS = new Set(['clipboard-sanitized-write', 'fullscreen', 'pointerLock']);
const lockedSessions = new WeakSet();
function lockDownSession(ses) {
  if (!ses || lockedSessions.has(ses)) return;
  lockedSessions.add(ses);
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(SAFE_WEB_PERMS.has(permission)));
  ses.setPermissionCheckHandler((_wc, permission) => SAFE_WEB_PERMS.has(permission));
  // 本地网页（file://）默认能读整台电脑的文件：只放行工作文件夹和当前打开的网页所在文件夹里的，其他一律拒绝
  ses.protocol.handle('file', (req) => {
    let p;
    try {
      p = nodeUrl.fileURLToPath(req.url);
    } catch {
      return new Response('Bad request', { status: 400 });
    }
    if (!fileAllowed(p)) return new Response('Blocked: outside the working folder', { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    // 文件夹：浏览器自带的目录列表经过这里会失败，自己生成一个简单的
    try {
      if (fs.statSync(p).isDirectory()) return new Response(dirListing(p), { headers: { 'content-type': 'text/html; charset=utf-8' } });
    } catch {}
    // 分段读取（视频、音频拖进度条）：自己按范围读，返回 206，不然播放器没法跳到中间
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.get('range') || '');
    if (range) {
      try {
        const size = fs.statSync(p).size;
        let start = range[1] === '' ? Math.max(0, size - Number(range[2] || 0)) : Number(range[1]);
        let end = range[1] === '' || range[2] === '' ? size - 1 : Math.min(Number(range[2]), size - 1);
        if (start >= size || start > end) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
        const len = end - start + 1;
        const buf = Buffer.alloc(len);
        const fd = fs.openSync(p, 'r');
        try {
          fs.readSync(fd, buf, 0, len, start);
        } finally {
          fs.closeSync(fd);
        }
        return new Response(buf, { status: 206, headers: { 'content-type': MEDIA_TYPES[path.extname(p).toLowerCase()] || 'application/octet-stream', 'content-range': `bytes ${start}-${end}/${size}`, 'accept-ranges': 'bytes', 'content-length': String(len) } });
      } catch {}
    }
    return net.fetch(req, { bypassCustomProtocolHandlers: true });
  });
}
const MEDIA_TYPES = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.ogv': 'video/ogg', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.aac': 'audio/aac', '.pdf': 'application/pdf' };
function dirListing(dir) {
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  let items = [];
  try {
    items = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => !d.name.startsWith('.'));
  } catch {}
  items.sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
  const href = (name, isDir) => encodeURIComponent(name) + (isDir ? '/' : '');
  const rows = items.slice(0, 2000).map((d) => `<li><a href="${href(d.name, d.isDirectory())}">${esc(d.name)}${d.isDirectory() ? '/' : ''}</a></li>`).join('');
  return `<!doctype html><meta charset="utf-8"><title>${esc(path.basename(dir) || dir)}</title><style>body{font:14px/1.6 -apple-system,system-ui,sans-serif;margin:24px}a{text-decoration:none}li{list-style:none}</style><h3>${esc(dir)}</h3><ul><li><a href="../">../</a></li>${rows}</ul>`;
}
const fileRoots = new Set(); // 允许本地网页读取的文件夹（真实路径），按加入先后排列，最多留 20 个
const fileExact = new Set(); // 只允许读这一个文件（打开的网页就在根目录、用户主目录这种大范围里时）
const realOf = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
// 太大的范围不放开：磁盘根目录、用户主目录、用户目录的上一级
function tooBroad(dir) {
  const d = realOf(dir);
  const home = realOf(require('os').homedir());
  return path.dirname(d) === d || d === home || d === path.dirname(home) || /^[A-Za-z]:[\\/]?$/.test(d);
}
function allowFileRoot(dir) {
  if (!dir || tooBroad(dir)) return;
  const r = realOf(dir);
  fileRoots.delete(r);
  fileRoots.add(r);
  while (fileRoots.size > 20) fileRoots.delete(fileRoots.values().next().value);
}
/** 用户或 AI 打开的本地地址：是文件就放开它所在的文件夹，是文件夹就只放开它自己；范围太大时只放行这一个地址 */
function allowOpened(p) {
  let isDir = false;
  try {
    isDir = fs.statSync(p).isDirectory();
  } catch {}
  const dir = isDir ? p : path.dirname(p);
  if (tooBroad(dir)) {
    fileExact.add(realOf(p));
    while (fileExact.size > 50) fileExact.delete(fileExact.values().next().value);
  }
  else allowFileRoot(dir);
}
function fileAllowed(p) {
  const real = realOf(p);
  if (fileExact.has(real)) return true;
  for (const r of fileRoots) {
    const rel = path.relative(r, real);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) return true;
  }
  return false;
}
function ensureView(s = S()) {
  if (s.view) return s.view;
  evict(s);
  const view = new WebContentsView({
    webPreferences: { partition: 'persist:shuttle-browser', contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  s.view = view;
  const wc = view.webContents;
  lockDownSession(wc.session);
  // 去掉 UA 里的 Electron / Shuttle 字样，有些网站会把它当成异常浏览器
  wc.setUserAgent(wc.getUserAgent().replace(/\s*(Electron|Shuttle|shuttle)\/[\d.]+/g, ''));
  // 新窗口（target=_blank）在当前视图里打开
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) wc.loadURL(url);
    return { action: 'deny' };
  });
  for (const ev of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page', 'page-title-updated']) wc.on(ev, () => emit(s));
  // 记录页面问题，读取页面时一起交给 AI，方便它检查自己做的网页对不对
  wc.on('did-start-navigation', (d) => {
    if (d.isMainFrame && !d.isSameDocument) s.issues = [];
  });
  wc.on('console-message', (_e, level, message, line, sourceId) => {
    if (level >= 3) addIssue(s, `[console.error] ${String(message).slice(0, 300)}${sourceId ? ` (${sourceId.split('/').pop()}:${line})` : ''}`);
  });
  wc.on('render-process-gone', (_e, d) => {
    addIssue(s, `[页面崩溃] ${d?.reason || ''}`);
    emit(s);
  });
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (code !== -3) addIssue(s, `[${isMainFrame ? '页面打不开' : '资源加载失败'}] ${desc} ${url}`);
  });
  hookSession(wc.session);
  view.setBackgroundColor('#ffffff');
  win.contentView.addChildView(view);
  applyBounds();
  return view;
}

// 只显示界面当前对话的页面，其他对话的页面藏起来（还在后台，AI 照样能操作）
// 最近一次有效的面板尺寸：面板被弹窗暂时盖住、或网页在后台时，也按这个尺寸排版，
// 不然隐藏的网页宽度是 0，AI 读到的就是挤成一团的页面
let lastGood = { x: 0, y: 0, width: 900, height: 700 };
function applyBounds() {
  const sized = bounds.width > 20 && bounds.height > 20;
  if (sized) lastGood = bounds;
  const ok = !suspended && sized;
  for (const s of slots.values()) {
    if (!s.view) continue;
    const show = ok && s.visible && isActive(s);
    s.view.setVisible(show);
    s.view.setBounds(show ? bounds : lastGood);
  }
}

/** 界面告诉我们面板占位元素的位置（CSS 像素，和窗口内容坐标一致） */
function setBounds(r) {
  bounds = { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
  applyBounds();
}
function setSuspended(v) {
  suspended = !!v;
  applyBounds();
}
function show() {
  const s = S();
  s.visible = true;
  ensureView(s);
  applyBounds();
  if (isActive(s)) {
    onEvent({ type: 'browser-show' });
    emit(s);
  }
}
function hide() {
  S().visible = false;
  applyBounds();
}
const isOpen = () => S().visible;
/**
 * 录屏用：界面上正在显示的网页截图和它在窗口里的位置（CSS 像素）；没在显示返回 null。
 * hd：按 2 倍清晰度截（只录网页时用：面板一般只有几百像素宽，放进竖版视频会糊）。
 * 用调试接口重新按 2 倍渲染截图，录制期间一直挂着，结束时 releaseCapture 断开；失败就退回普通截图。
 */
const recDbg = new Set();
async function visibleCapture({ hd = false } = {}) {
  if (suspended || !(bounds.width > 20 && bounds.height > 20)) return null;
  for (const s of slots.values()) {
    if (!s.view || !s.visible || !isActive(s) || !hasPage(s)) continue;
    const wc = s.view.webContents;
    if (hd) {
      try {
        if (!wc.debugger.isAttached()) {
          wc.debugger.attach('1.3');
          recDbg.add(wc);
        }
        // 截当前看得到的那一屏（页面滚动过时 clip 要用滚动后的位置）
        const vp = (await wc.debugger.sendCommand('Page.getLayoutMetrics')).cssVisualViewport;
        const r = await wc.debugger.sendCommand('Page.captureScreenshot', { format: 'jpeg', quality: 90, clip: { x: vp.pageX, y: vp.pageY, width: vp.clientWidth, height: vp.clientHeight, scale: 2 } });
        return { image: nativeImage.createFromBuffer(Buffer.from(r.data, 'base64')), rect: { ...bounds } };
      } catch {}
    }
    return { image: await wc.capturePage(), rect: { ...bounds } };
  }
  return null;
}
function releaseCapture() {
  demoMode = false;
  for (const s of slots.values()) if (s.view && hasPage(s)) js(s, `document.getElementById('__shuttle_ptr')?.remove()`).catch(() => {});
  for (const wc of recDbg) {
    try {
      if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach();
    } catch {}
  }
  recDbg.clear();
}

/** 界面切换了对话：显示那个对话自己的页面；它没打开过浏览器就把面板收起来 */
function refresh() {
  applyBounds();
  const s = slots.get(activeKey());
  if (s?.visible && s.view) {
    onEvent({ type: 'browser-show' });
    onEvent(state(s));
  } else onEvent({ type: 'browser-hide' });
}
/** 新对话发出第一条消息后有了 id：把它在「新对话」里打开的页面归到这个 id 下 */
function rekey(from, to) {
  const s = slots.get(from);
  if (!s || slots.has(to)) return;
  slots.delete(from);
  s.key = to;
  slots.set(to, s);
}
/** 对话删除时关掉它的页面 */
function drop(key) {
  const s = slots.get(key);
  if (!s) return;
  destroyView(s);
  slots.delete(key);
  refresh();
}

// ---------- 导航 ----------
// 可选的搜索站点：AI 按内容挑（经验种草 → 小红书，观点问答 → 知乎，视频 → B站…）；
// 地址栏里也可以写「知乎 关键词」「小红书 关键词」。知乎、小红书、微博要登录才能看全，用户在内置浏览器里登录一次就行
// （搜狗微信搜索、抖音网页版对自动打开的页面返回空白，暂不支持）
const SEARCH_SITES = {
  baidu: { names: ['百度', 'baidu'], url: 'https://www.baidu.com/s?wd=' },
  bing: { names: ['必应', 'bing'], url: 'https://cn.bing.com/search?q=' },
  zhihu: { names: ['知乎', 'zhihu'], url: 'https://www.zhihu.com/search?type=content&q=' },
  xiaohongshu: { names: ['小红书', 'xhs', 'xiaohongshu'], url: 'https://www.xiaohongshu.com/search_result?keyword=' },
  bilibili: { names: ['b站', '哔哩哔哩', 'bilibili'], url: 'https://search.bilibili.com/all?keyword=' },
  weibo: { names: ['微博', 'weibo'], url: 'https://s.weibo.com/weibo?q=' },
};
function searchUrl(site, q, lang) {
  const s = SEARCH_SITES[site] || (lang === 'en' ? SEARCH_SITES.bing : SEARCH_SITES.baidu);
  return s.url + encodeURIComponent(q);
}
function normalizeUrl(input, lang, site) {
  const s = String(input || '').trim();
  if (!s) return 'about:blank';
  if (/^(https?|file):\/\//i.test(s)) return s;
  // 本机地址（本地开发服务器）用 http
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?(\/.*)?$/i.test(s)) return 'http://' + s;
  if (/^[\w-]+(\.[\w-]+)+(:\d+)?(\/.*)?$/.test(s)) return 'https://' + s;
  // 不像网址就当搜索词：指定了站点用那个站点搜；「知乎 xxx」这种写法也认
  if (site && SEARCH_SITES[site]) return searchUrl(site, s, lang);
  const m = s.match(/^(\S+)\s+(.+)$/);
  if (m) {
    const hit = Object.keys(SEARCH_SITES).find((k) => SEARCH_SITES[k].names.includes(m[1].toLowerCase()));
    if (hit) return searchUrl(hit, m[2], lang);
  }
  return searchUrl(null, s, lang);
}
// 等页面加载完（最多 timeout 毫秒），再多等一会儿让脚本渲染
function settle(s, timeout = 15000) {
  const wc = s.view.webContents;
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(t);
      wc.removeListener('did-stop-loading', onStop);
      setTimeout(resolve, 600);
    };
    const onStop = () => finish();
    const t = setTimeout(finish, timeout);
    // 给点击触发的导航一点时间开始
    setTimeout(() => {
      if (!wc.isLoading()) finish();
      else wc.once('did-stop-loading', onStop);
    }, 350);
  });
}
async function navigate(input, lang, site) {
  show();
  const s = S();
  const url = normalizeUrl(input, lang, site);
  // 用户或 AI 主动打开的本地网页：它所在的文件夹允许读取（页面里的图片、样式、脚本）
  if (/^file:/i.test(url)) {
    try {
      allowOpened(nodeUrl.fileURLToPath(url));
    } catch {}
  }
  try {
    await s.view.webContents.loadURL(url);
  } catch (e) {
    // 重定向、被中断等情况 loadURL 会抛错，但页面通常已经打开了
    if (!/ERR_ABORTED/.test(e.message)) throw e;
  }
  await settle(s);
  return url;
}
async function back() {
  const s = S();
  ensureView(s);
  if (!s.view.webContents.navigationHistory.canGoBack()) return false;
  s.view.webContents.navigationHistory.goBack();
  await settle(s);
  return true;
}
function forward() {
  const v = S().view;
  if (v?.webContents.navigationHistory.canGoForward()) v.webContents.navigationHistory.goForward();
}
function reload() {
  S().view?.webContents.reload();
}
// 当前打开的本地文件（file://）路径，不是本地文件时返回 null
function currentFile() {
  const u = S().view?.webContents.getURL() || '';
  if (!/^file:\/\//i.test(u)) return null;
  try {
    return require('url').fileURLToPath(u.split('#')[0].split('?')[0]);
  } catch {
    return null;
  }
}

// ---------- 读取页面 ----------
// 给可操作的元素编号（data-shuttle-id），返回编号列表和正文。编号在同一页面里保持不变。
const SNAPSHOT_JS = (maxText, maxEls) => `(() => {
  const SEL = 'a[href], button, input, textarea, select, summary, [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [role=radio], [role=textbox], [role=combobox], [role=option], [contenteditable=""], [contenteditable=true], [onclick]';
  window.__shuttleSeq = window.__shuttleSeq || 0;
  const vh = innerHeight, vw = innerWidth;
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05;
  };
  const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const kind = (el) => {
    const t = el.tagName.toLowerCase();
    const role = el.getAttribute('role');
    if (t === 'a' || role === 'link') return 'link';
    if (t === 'button' || role === 'button' || t === 'summary') return 'button';
    if (t === 'select' || role === 'combobox') return 'select';
    if (t === 'textarea' || role === 'textbox' || el.isContentEditable) return 'textbox';
    if (t === 'input') {
      const ty = (el.type || 'text').toLowerCase();
      if (['submit', 'button', 'reset', 'image'].includes(ty)) return 'button';
      if (ty === 'checkbox' || ty === 'radio') return ty;
      if (ty === 'password') return 'password';
      return 'textbox';
    }
    return role || 'clickable';
  };
  const items = [];
  for (const el of document.querySelectorAll(SEL)) {
    if (!visible(el) || el.disabled) continue;
    const r = el.getBoundingClientRect();
    const inView = r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
    let id = el.getAttribute('data-shuttle-id');
    if (!id) { id = String(++window.__shuttleSeq); el.setAttribute('data-shuttle-id', id); }
    const k = kind(el);
    const name = clean(el.getAttribute('aria-label') || (k === 'textbox' || k === 'password' || k === 'select' ? '' : el.innerText) || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') || el.value || el.getAttribute('name') || '').slice(0, 80);
    const extra = [];
    if ((k === 'textbox') && el.getAttribute('placeholder')) extra.push('提示:' + clean(el.getAttribute('placeholder')).slice(0, 40));
    if ((k === 'textbox') && el.value) extra.push('当前值:' + clean(el.value).slice(0, 40));
    if (k === 'checkbox' || k === 'radio') extra.push(el.checked ? '已选' : '未选');
    if (k === 'select' && el.selectedOptions && el.selectedOptions[0]) extra.push('当前:' + clean(el.selectedOptions[0].text).slice(0, 30));
    if (!name && k === 'link' && !extra.length) continue;
    items.push({ id, k, name, extra: extra.join(' '), inView, top: r.top });
  }
  // 先列当前屏幕里的，再列下面的
  items.sort((a, b) => (a.inView === b.inView ? a.top - b.top : a.inView ? -1 : 1));
  const text = clean(document.body ? document.body.innerText : '').slice(0, ${maxText});
  // 页面体检：显示不出来的图片、横向超出屏幕的内容、几乎空白的页面
  const checks = [];
  const broken = [...document.images].filter((im) => im.complete && im.naturalWidth === 0 && (im.currentSrc || im.src)).map((im) => (im.currentSrc || im.src).split('/').pop().slice(0, 60));
  if (broken.length) checks.push('图片显示不出来：' + broken.slice(0, 8).join('、'));
  const sw = document.documentElement.scrollWidth;
  if (sw > vw + 4) {
    const wide = [...document.querySelectorAll('body *')].filter((el) => { const r = el.getBoundingClientRect(); return r.right > vw + 4 && r.width > 0 && getComputedStyle(el).position !== 'fixed'; }).slice(0, 3)
      .map((el) => el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.classList[0] ? '.' + el.classList[0] : ''));
    checks.push('内容横向超出屏幕（页面宽 ' + sw + 'px，窗口 ' + vw + 'px）' + (wide.length ? '，超出的元素：' + wide.join('、') : ''));
  }
  if (document.body && clean(document.body.innerText).length < 5 && !document.querySelector('img, svg, canvas, video')) checks.push('页面几乎是空白的');
  return {
    checks,
    url: location.href,
    title: document.title,
    text,
    scroll: { y: Math.round(scrollY), max: Math.round(Math.max(0, document.documentElement.scrollHeight - vh)) },
    elements: items.slice(0, ${maxEls}),
    total: items.length,
  };
})()`;

async function snapshot(maxText = 6000, maxEls = 120) {
  const s = S();
  ensureView(s);
  try {
    const snap = await js(s, SNAPSHOT_JS(maxText, maxEls));
    snap.issues = s.issues.slice();
    snap.size = { width: bounds.width, height: bounds.height };
    return snap;
  } catch (e) {
    return { url: s.view.webContents.getURL(), title: s.view.webContents.getTitle(), text: '', elements: [], total: 0, error: e.code || e.message };
  }
}

// 元素信息：用于确认弹窗和安全判断
async function elementInfo(id) {
  const s = S();
  ensureView(s);
  return js(
    s,
    `(() => { const el = document.querySelector('[data-shuttle-id="${String(id).replace(/[^0-9]/g, '')}"]');
      if (!el) return null;
      const t = el.tagName.toLowerCase();
      const form = el.form || el.closest('form');
      return { tag: t, type: (el.type || '').toLowerCase(), name: String(el.getAttribute('aria-label') || el.innerText || el.value || el.getAttribute('placeholder') || el.getAttribute('title') || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
        password: t === 'input' && (el.type || '').toLowerCase() === 'password',
        sensitiveField: /card|cvv|cvc|身份证|银行卡|卡号|支付密码/i.test((el.getAttribute('name') || '') + ' ' + (el.getAttribute('autocomplete') || '') + ' ' + (el.getAttribute('placeholder') || '')) || /cc-/.test(el.getAttribute('autocomplete') || ''),
        submitsForm: !!form && (t === 'button' ? (el.type || 'submit') === 'submit' : ['submit', 'image'].includes((el.type || '').toLowerCase())) };
    })()`
  );
}

// 把元素滚到屏幕中间，返回它的中心坐标
async function center(s, id) {
  return js(
    s,
    `(() => { const el = document.querySelector('[data-shuttle-id="${String(id).replace(/[^0-9]/g, '')}"]');
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: r.width, h: r.height };
    })()`
  );
}

// ---------- 操作 ----------
// 用真实的鼠标、键盘事件，前端框架（React / Vue）也能正常响应
// 录屏演示模式：录屏时点击、输入前在目标位置画一个指针和光圈（录屏里看不到真鼠标），输入逐字打出来，观众看得清在做什么
let demoMode = false;
function setDemo(on) {
  demoMode = !!on;
}
async function demoPointer(s, c, kind) {
  if (!demoMode || !(c.w > 0 && c.h > 0)) return;
  await js(
    s,
    `(() => {
      const x = ${Math.round(c.x)}, y = ${Math.round(c.y)};
      let p = document.getElementById('__shuttle_ptr');
      if (!p) {
        p = document.createElement('div');
        p.id = '__shuttle_ptr';
        p.style.cssText = 'position:fixed;z-index:2147483647;pointer-events:none;width:22px;height:22px;transition:left .45s ease,top .45s ease;';
        p.innerHTML = '<svg width="22" height="22" viewBox="0 0 22 22"><path d="M3 2 L3 18 L7.5 13.5 L10.5 20 L13 19 L10 12.5 L16 12.5 Z" fill="#fff" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/></svg>';
        p.style.left = (x - 60) + 'px'; p.style.top = (y + 40) + 'px';
        document.documentElement.appendChild(p);
        p.getBoundingClientRect();
      }
      p.style.left = (x - 3) + 'px'; p.style.top = (y - 2) + 'px';
      setTimeout(() => {
        const r = document.createElement('div');
        r.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;left:' + (x - 18) + 'px;top:' + (y - 18) + 'px;width:36px;height:36px;border-radius:50%;border:3px solid ${kind === 'type' ? '#3b82f6' : '#f43f5e'};background:${kind === 'type' ? 'rgba(59,130,246,.18)' : 'rgba(244,63,94,.2)'};transform:scale(.4);opacity:1;transition:transform .5s ease-out,opacity .7s ease-out;';
        document.documentElement.appendChild(r);
        r.getBoundingClientRect();
        r.style.transform = 'scale(1.5)'; r.style.opacity = '0';
        setTimeout(() => r.remove(), 900);
      }, 450);
    })()`
  ).catch(() => {});
  await new Promise((r) => setTimeout(r, 750));
}

async function click(id) {
  const s = S();
  ensureView(s);
  const c = await center(s, id);
  if (!c) return false;
  await demoPointer(s, c, 'click');
  await new Promise((r) => setTimeout(r, 120));
  const wc = s.view.webContents;
  if (c.w > 0 && c.h > 0) {
    wc.sendInputEvent({ type: 'mouseMove', x: c.x, y: c.y });
    wc.sendInputEvent({ type: 'mouseDown', x: c.x, y: c.y, button: 'left', clickCount: 1 });
    wc.sendInputEvent({ type: 'mouseUp', x: c.x, y: c.y, button: 'left', clickCount: 1 });
  } else {
    await js(s, `document.querySelector('[data-shuttle-id="${String(id).replace(/[^0-9]/g, '')}"]').click()`);
  }
  await settle(s);
  return true;
}

async function type(id, text, { clear = true, submit = false } = {}) {
  const s = S();
  ensureView(s);
  const c = await center(s, id);
  if (!c) return false;
  await demoPointer(s, c, 'type');
  const wc = s.view.webContents;
  // 先点一下获得焦点，再全选（清空原有内容）后输入
  wc.sendInputEvent({ type: 'mouseDown', x: c.x, y: c.y, button: 'left', clickCount: 1 });
  wc.sendInputEvent({ type: 'mouseUp', x: c.x, y: c.y, button: 'left', clickCount: 1 });
  await js(
    s,
    `(() => { const el = document.querySelector('[data-shuttle-id="${String(id).replace(/[^0-9]/g, '')}"]'); if (!el) return; el.focus();
      ${clear ? `if ('value' in el && typeof el.select === 'function') el.select(); else if (el.isContentEditable) document.execCommand('selectAll');` : ''} })()`
  );
  if (clear) wc.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' }), wc.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' });
  // 录屏时逐字输入（不太长的话），像真人在打字
  const chars = [...String(text)];
  if (demoMode && chars.length <= 120) {
    for (const ch of chars) {
      await wc.insertText(ch);
      await new Promise((r) => setTimeout(r, 70));
    }
    await new Promise((r) => setTimeout(r, 350));
  } else await wc.insertText(String(text));
  if (submit) await press('Enter');
  else await new Promise((r) => setTimeout(r, 300));
  return true;
}

const KEYS = { enter: 'Enter', tab: 'Tab', escape: 'Escape', esc: 'Escape', backspace: 'Backspace', up: 'Up', down: 'Down', left: 'Left', right: 'Right', pagedown: 'PageDown', pageup: 'PageUp', space: 'Space', arrowup: 'Up', arrowdown: 'Down', arrowleft: 'Left', arrowright: 'Right' };
async function press(key) {
  const s = S();
  ensureView(s);
  const k = KEYS[String(key).toLowerCase()] || key;
  const wc = s.view.webContents;
  wc.sendInputEvent({ type: 'keyDown', keyCode: k });
  if (k === 'Enter') wc.sendInputEvent({ type: 'char', keyCode: '\r' });
  wc.sendInputEvent({ type: 'keyUp', keyCode: k });
  await settle(s, 10000);
  return true;
}

async function scroll(direction) {
  const s = S();
  ensureView(s);
  await js(s, `window.scrollBy({ top: ${direction === 'up' ? -1 : 1} * Math.round(innerHeight * 0.8), behavior: 'instant' })`);
  await new Promise((r) => setTimeout(r, 400));
}

// 截图（给能看图的模型用）：返回 JPEG 的 data URL，宽度缩到 1024 以内
async function screenshot() {
  const s = S();
  ensureView(s);
  if (!hasPage(s)) throw Object.assign(new Error('no_page'), { code: 'no_page' });
  let t;
  const img = await Promise.race([
    s.view.webContents.capturePage(),
    new Promise((_, reject) => (t = setTimeout(() => reject(Object.assign(new Error('page_timeout'), { code: 'page_timeout' })), 15000))),
  ]).finally(() => clearTimeout(t));
  const size = img.getSize();
  const scaled = size.width > 1024 ? img.resize({ width: 1024 }) : img;
  return 'data:image/jpeg;base64,' + scaled.toJPEG(70).toString('base64');
}

// 多种宽度下的页面体检：只查和宽度有关的问题（横向超出、图片坏、空白、手机上字太小、按钮太小）
const WIDTH_CHECK_JS = (mobile) => `(() => {
  // 手机模式下内容超宽时浏览器会自动缩小，innerWidth 跟着变大；按布局宽度（clientWidth）算才查得出来
  const vw = document.documentElement.clientWidth || innerWidth;
  const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const tag = (el) => el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.classList[0] ? '.' + el.classList[0] : '');
  const shown = (el) => { const r = el.getBoundingClientRect(); if (r.width < 1 || r.height < 1) return false; const cs = getComputedStyle(el); return cs.visibility !== 'hidden' && cs.display !== 'none'; };
  const out = [];
  const sw = document.documentElement.scrollWidth;
  if (sw > vw + 4) {
    const wide = [...document.querySelectorAll('body *')].filter((el) => { const r = el.getBoundingClientRect(); return r.right > vw + 4 && r.width > 0 && getComputedStyle(el).position !== 'fixed'; }).slice(0, 3).map(tag);
    out.push('内容横向超出屏幕（页面宽 ' + sw + 'px，屏幕 ' + vw + 'px）' + (wide.length ? '，超出的元素：' + wide.join('、') : ''));
  }
  const broken = [...document.images].filter((im) => im.complete && im.naturalWidth === 0 && (im.currentSrc || im.src)).map((im) => (im.currentSrc || im.src).split('/').pop().slice(0, 60));
  if (broken.length) out.push('图片显示不出来：' + broken.slice(0, 6).join('、'));
  if (document.body && clean(document.body.innerText).length < 5 && !document.querySelector('img, svg, canvas, video')) out.push('页面几乎是空白的');
  if (${mobile ? 'true' : 'false'}) {
    const tiny = new Set();
    for (const el of document.querySelectorAll('body *')) {
      if (tiny.size >= 4) break;
      if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim().length > 1) || !shown(el)) continue;
      const fs = parseFloat(getComputedStyle(el).fontSize);
      if (fs && fs < 12) tiny.add(tag(el) + '（' + Math.round(fs) + 'px）');
    }
    if (tiny.size) out.push('手机上文字太小，看不清：' + [...tiny].join('、'));
    const small = [...document.querySelectorAll('a[href], button, input:not([type=hidden]), select, [role=button]')].filter((el) => { if (!shown(el)) return false; const r = el.getBoundingClientRect(); return r.width < 24 || r.height < 24; }).slice(0, 4).map((el) => clean(el.innerText || el.getAttribute('aria-label') || el.value || '').slice(0, 20) || tag(el));
    if (small.length) out.push('按钮 / 链接太小，手指不好点（小于 24px）：' + small.join('、'));
  }
  return { problems: out, height: document.documentElement.scrollHeight };
})()`;
/**
 * 在几种屏幕宽度下检查当前页面：每个宽度跑一遍体检、截第一屏。
 * 用调试协议临时改页面宽度（右侧面板里会短暂看到页面变窄），查完恢复。
 * 某个宽度查不了就记成「没检查」，不算通过。
 */
async function checkWidths(widths = [1440, 768, 390]) {
  const s = S();
  ensureView(s);
  if (!hasPage(s)) throw Object.assign(new Error('no_page'), { code: 'no_page' });
  const wc = s.view.webContents;
  const dbg = wc.debugger;
  let attached = false;
  if (!dbg.isAttached()) {
    dbg.attach('1.3');
    attached = true;
  }
  const results = [];
  try {
    for (const width of widths) {
      const mobile = width < 600;
      const height = mobile ? 844 : width < 1000 ? 1024 : 900;
      try {
        await dbg.sendCommand('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
        await new Promise((r) => setTimeout(r, 700)); // 等媒体查询、图片按新宽度重新排版
        const r = await js(s, WIDTH_CHECK_JS(mobile), 15000);
        const shot = await dbg.sendCommand('Page.captureScreenshot', { format: 'jpeg', quality: 70, clip: { x: 0, y: 0, width, height: Math.min(height, Math.max(200, r.height || height)), scale: width > 1000 ? 0.6 : 1 } });
        results.push({ width, mobile, problems: r.problems || [], image: Buffer.from(shot.data, 'base64') });
      } catch (e) {
        results.push({ width, mobile, error: e.code || e.message || 'failed' });
      }
    }
  } finally {
    try {
      await dbg.sendCommand('Emulation.clearDeviceMetricsOverride');
    } catch {}
    if (attached) {
      try {
        dbg.detach();
      } catch {}
    }
  }
  return { url: wc.getURL(), title: wc.getTitle(), issues: s.issues.slice(), results };
}

/**
 * 整页截图（PNG，超长自动分成几张）或存成 PDF。
 * 先逐屏滚到底，让懒加载的图片（公众号文章等）都加载出来，再回到顶部。
 */
async function capture({ pdf = false } = {}) {
  const s = S();
  ensureView(s);
  if (!hasPage(s)) throw Object.assign(new Error('no_page'), { code: 'no_page' });
  const wc = s.view.webContents;
  await js(s, `(async () => {
    const sleep = (t) => new Promise((r) => setTimeout(r, t));
    const fix = () => document.querySelectorAll('img[data-src]').forEach((i) => { if (!i.getAttribute('src') || i.src.startsWith('data:')) i.src = i.dataset.src; });
    fix();
    let y = 0;
    for (let i = 0; i < 120 && y < document.documentElement.scrollHeight; i++) {
      y += Math.max(300, innerHeight * 0.85);
      scrollTo(0, y);
      await sleep(220);
    }
    fix();
    await sleep(800);
    scrollTo(0, 0);
    await sleep(300);
    return document.documentElement.scrollHeight;
  })()`, 60000);
  if (pdf) return { pdf: await wc.printToPDF({ printBackground: true }) };
  const dbg = wc.debugger;
  let attached = false;
  if (!dbg.isAttached()) {
    dbg.attach('1.3');
    attached = true;
  }
  try {
    const m = await dbg.sendCommand('Page.getLayoutMetrics');
    const size = m.cssContentSize || m.contentSize;
    const width = Math.ceil(size.width);
    const height = Math.ceil(size.height);
    // 窄页面（手机版文章）放大 2 倍更清楚；每段不超过约 16000 像素高，最多 12 段
    const scale = width <= 1000 ? 2 : 1;
    const seg = Math.floor(16000 / scale);
    const images = [];
    for (let y = 0; y < height && images.length < 12; y += seg) {
      const r = await dbg.sendCommand('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true, clip: { x: 0, y, width, height: Math.min(seg, height - y), scale } });
      images.push(Buffer.from(r.data, 'base64'));
    }
    return { images, width, height, truncated: height > seg * 12 };
  } finally {
    if (attached) {
      try {
        dbg.detach();
      } catch {}
    }
  }
}

module.exports = { allowFileRoot, capture, checkWidths, SEARCH_SITES, normalizeUrl, refresh, rekey, drop, hasPage, currentFile, init, show, hide, isOpen, setBounds, setSuspended, navigate, back, forward, reload, snapshot, elementInfo, click, type, press, scroll, screenshot, state, visibleCapture, releaseCapture, setDemo };
