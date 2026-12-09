const $ = (id) => document.getElementById(id);
// 按系统加 class：Windows / Linux 没有红绿灯，顶栏右边让出系统按钮的位置，滚动条用自绘的细滚动条
// 调试：localStorage 里 shuttle.fakeOs = win 时在 Mac 上也按 Windows 的样式显示（检查 Windows 界面用）
const FAKE_OS = (() => { try { return localStorage.getItem('shuttle.fakeOs'); } catch { return null; } })();
// 配色主题：先用上次存在本机的，避免启动时先闪一下默认配色（设置读到后再以设置为准）
try { const p = localStorage.getItem('shuttle.palette'); if (p && p !== 'default') document.documentElement.dataset.palette = p; } catch {}
document.documentElement.classList.add(FAKE_OS === 'win' ? 'os-win' : /Mac/.test(navigator.platform) ? 'os-mac' : /Win/.test(navigator.platform) ? 'os-win' : 'os-linux');
let settings;
let running = false;
let currentCpOrdinals = []; // 当前对话里哪些用户消息之后 AI 改过文件（倒回时可一起恢复）
let thinkingEl = null;
let toolEls = {};
let currentConvId = null;
// 界面报错自动上报（主进程去掉隐私信息、合并同类后再发）
window.addEventListener('error', (e) => window.api?.reportError?.({ message: e.message || String(e.error || ''), stack: e.error?.stack || `${e.filename}:${e.lineno}:${e.colno}`, source: 'error' }));
window.addEventListener('unhandledrejection', (e) => window.api?.reportError?.({ message: e.reason?.message || String(e.reason || ''), stack: e.reason?.stack || '', source: 'promise' }));

// ---------- 多语言 ----------
const lang = () => (settings && settings.language) || 'zh';
// 新对话页的小图标（线条风格，和软件其他图标一致）
const EF_ICONS = {
  canvas: '<svg class="ef-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m10 9.5 4.5 2.5-4.5 2.5z"/></svg>',
  folder: '<svg class="ef-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
  shot: '<svg class="ef-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"/><circle cx="12" cy="12" r="3"/></svg>',
  swap: '<svg class="ef-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3h5v5"/><path d="M21 3l-7 7"/><path d="M8 21H3v-5"/><path d="M3 21l7-7"/></svg>',
  chat: '<svg class="ef-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8 8 0 0 1-11.8 7L4 20l1.1-4.6A8 8 0 1 1 21 12z"/></svg>',
};

const T = (key, vars) => window.I18N.t(lang(), key, vars);
const pName = (p) => (lang() === 'en' && p.nameEn) || p.name;
const mLabel = (m) => (lang() === 'en' && m.labelEn) || m.label;
function applyI18n() {
  document.documentElement.lang = lang() === 'en' ? 'en' : 'zh-CN';
  document.title = T('version', { v: '' }).replace(/ v$/, '');
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    let vars;
    try {
      vars = el.dataset.i18nVars ? JSON.parse(el.dataset.i18nVars) : undefined; // 文案里的 {占位符}
    } catch {}
    el.textContent = T(el.dataset.i18n, vars);
  });
  document.querySelectorAll('[data-i18n-ph]').forEach((el) => (el.placeholder = T(el.dataset.i18nPh)));
  document.querySelectorAll('[data-i18n-title]').forEach((el) => (el.title = T(el.dataset.i18nTitle)));
}
// 切换语言后，把动态生成的部分也重新渲染一遍
function rerenderAll() {
  applyI18n();
  renderModelSel();
  renderWorkspace();
  setRunning(running);
  if ($('emptyHint')) clearLog();
  else if (currentConvId && !running) openConv(currentConvId); // 重新渲染当前对话里的工具卡片
  refreshConvs();
  if (currentUser) loadBanners();
}
async function setLanguage(l) {
  settings = await window.api.saveSettings({ language: l });
  rerenderAll();
  window.dispatchEvent(new Event('shuttle:lang'));
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const baseName = (p) => (p ? String(p).split(/[\\/]/).filter(Boolean).pop() || p : '');

// Markdown 渲染（md / mdBlock / mdInline）在 markdown.js 里，和快捷小窗共用
// 聊天区里的链接用系统浏览器打开；代码块「复制」
document.addEventListener('click', (e) => {
  const f = e.target.closest('a[data-file], a[data-reveal]');
  if (f) {
    e.preventDefault();
    if (f.dataset.reveal) window.api.revealFile(f.dataset.reveal).then((ok) => ok || showToast(T('fileGone')));
    else window.api.openFile(f.dataset.file).then((r) => r === 'missing' && showToast(T('fileGone')));
    return;
  }
  const a = e.target.closest('a[data-href]');
  if (a) {
    e.preventDefault();
    if (/^https?:\/\//i.test(a.dataset.href)) window.api.openExternal(a.dataset.href);
    return;
  }
  const btn = e.target.closest('.code-copy');
  if (btn) {
    const code = btn.closest('.code').querySelector('code').textContent;
    const done = () => {
      btn.textContent = T('copied');
      setTimeout(() => (btn.textContent = T('copy')), 1500);
    };
    navigator.clipboard.writeText(code).then(done, () => {
      const ta = document.createElement('textarea');
      ta.value = code;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      done();
    });
  }
});

// ---------- 聊天区 ----------
function clearLog() {
  currentCpOrdinals = [];
  clearPlanDock();
  stickBottom = true;
  setSuggestion('');
  hideLongBanner();
  const w = settings?.workspace || '';
  const isDefault = w && w === settings.defaultWorkspace;
  const sugs = (w ? ['sug1', 'sug2', 'sug3', 'sug4'] : ['sugChat1', 'sugChat2', 'sugChat3', 'sugChat4']).map((k) => T(k));
  $('log').innerHTML = `<div class="empty" id="emptyHint">
      <img class="empty-logo" src="../assets/icon-128.png" alt="" />
      <h2>${esc(T('emptyTitle'))}</h2>
      <p>${esc(T(w ? 'emptyBody' : 'emptyBodyChat'))}</p>
      <div class="sugs">${sugs.map((t) => `<button class="sug" type="button">${esc(t)}</button>`).join('')}</div>
      <div class="empty-feats">
        <button type="button" class="ef" data-act="canvas">${EF_ICONS.canvas}${esc(T('efCanvas'))}</button>
        ${w ? '' : `<button type="button" class="ef" data-act="files">${EF_ICONS.folder}${esc(T('efFiles'))}</button>`}
        <button type="button" class="ef" data-act="shot">${EF_ICONS.shot}${esc(T('efShot'))}</button>
        <button type="button" class="ef" data-act="models">${EF_ICONS.swap}${esc(T('efModels'))}</button>
      </div>
      <div class="empty-ws">${w ? `${EF_ICONS.folder}${esc(T(isDefault ? 'emptyWsDefault' : 'emptyWs', { name: baseName(w) }))} · <a id="emptyWsChange">${esc(T('changeWs'))}</a>` : `${EF_ICONS.chat}${esc(T('emptyNoFolder'))} · <a id="emptyWsChange">${esc(T('chooseFolderForFiles'))}</a>`}</div>
      ${w && !isDefault ? `<div class="empty-notes"><a id="genNotes">${esc(T('genNotesLink'))}</a><span class="hint">${esc(T('genNotesHint'))}</span></div>` : ''}
    </div>`;
  $('genNotes')?.addEventListener('click', () => {
    $('input').value = T('genNotesPrompt');
    autosizeInput();
    submit();
  });
  $('log').querySelectorAll('.sug').forEach((b) => (b.onclick = () => {
    $('input').value = b.textContent;
    autosizeInput();
    $('input').focus();
  }));
  $('emptyWsChange').onclick = () => $('wsBtn').click();
  $('log').querySelectorAll('.empty-feats .ef').forEach((b) => (b.onclick = () => (b.dataset.act === 'shot' ? $('shotBtn').click() : OB_ACTIONS[b.dataset.act]?.())));
  toolEls = {};
  thinkingEl = null;
  hiddenUsers = 0;
  renderedConv = null;
  clearInterval(thinkTimer);
  thinkEl = null;
  $('usage').textContent = '';
  renderCtx(null);
}
// ---------- 跟随到底部：用户往上翻看时不强行拉回；离开底部时显示「回到最新」按钮（运行中显示省略号） ----------
let stickBottom = true;
function scrollToEnd(force) {
  const log = $('log');
  if (force) stickBottom = true;
  if (stickBottom) log.scrollTop = log.scrollHeight;
  updateToBottom();
}
function updateToBottom() {
  const log = $('log');
  const b = $('toBottom');
  if (!b) return;
  const far = log.scrollHeight - log.scrollTop - log.clientHeight > 160;
  b.classList.toggle('hidden', !far);
  b.classList.toggle('busy', running);
  b.title = T(running ? 'toBottomBusy' : 'toBottom');
}
$('log').addEventListener('scroll', () => {
  const log = $('log');
  stickBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  updateToBottom();
}, { passive: true });
$('toBottom').onclick = () => {
  stickBottom = true;
  $('log').scrollTo({ top: $('log').scrollHeight, behavior: 'smooth' });
};
function append(el) {
  $('emptyHint')?.remove();
  const log = $('log');
  log.insertBefore(el, thinkingEl && thinkingEl.parentNode ? thinkingEl : null);
  if (!bulkRender) scrollToEnd(); // 一次画很多条时（打开对话）每加一条都去读高度会反复强制排版，最后统一滚一次
}
var bulkRender = false;
// ---------- 这一轮生成的文件：回答下面一张卡片，点开 / 在文件夹中显示 / 复制路径 ----------
const OUT_ICON = (name) => (/\.(xlsx|xlsm|xls|csv)$/i.test(name) ? '📊' : /\.(docx?|md)$/i.test(name) ? '📝' : /\.(pptx?)$/i.test(name) ? '📽' : /\.pdf$/i.test(name) ? '📕' : /\.(png|jpe?g|gif|webp|svg)$/i.test(name) ? '🖼' : /\.(mp4|mov)$/i.test(name) ? '🎬' : /\.(mp3|wav)$/i.test(name) ? '🎵' : '📄');
function outputsCard(outputs) {
  const box = document.createElement('div');
  box.className = 'out-card';
  box.innerHTML = `<div class="out-head">${esc(T('outputsTitle', { n: outputs.length }))}</div>` +
    outputs.map((f, i) => {
      const dir = f.path.slice(0, f.path.length - f.name.length).replace(/[\\/]$/, '');
      return `<div class="out-row" data-i="${i}"><span class="out-ic">${OUT_ICON(f.name)}</span><span class="out-main"><a class="out-name" title="${esc(f.path)}">${esc(f.name)}</a><span class="out-sub">${f.secret ? `<span class="out-secret" title="${esc(T('secretFileTip'))}">⚠ ${esc(T('secretFileBadge'))}</span> · ` : ''}${esc(f.created ? T('outputsNew') : T('outputsChanged'))} · ${fmtSize(f.size)} · <span class="out-dir" title="${esc(dir)}">${esc(shortDir(dir))}</span></span></span>` +
        `<span class="out-acts"><button type="button" class="small out-open">${esc(T('outputsOpen'))}</button><button type="button" class="small ghost out-reveal">${esc(T('revealInFolder'))}</button><button type="button" class="small ghost out-copy">${esc(T('outputsCopyPath'))}</button></span></div>`;
    }).join('');
  box.onclick = (e) => {
    const row = e.target.closest('.out-row');
    if (!row) return;
    const f = outputs[Number(row.dataset.i)];
    if (e.target.closest('.out-open, .out-name')) window.api.openFile(f.path).then((r) => r === 'missing' && showToast(T('fileGone')));
    else if (e.target.closest('.out-reveal')) window.api.revealFile(f.path).then((ok) => ok || showToast(T('fileGone')));
    else if (e.target.closest('.out-copy')) navigator.clipboard.writeText(f.path).then(() => showToast(T('copied'), 'info'));
  };
  return box;
}
/** 文件夹显示成短的：系统临时目录写「临时文件夹」，用户目录写成 ~，层级太深只留最后两级（完整路径放在悬停提示里） */
function shortDir(dir) {
  const d = String(dir || '');
  if (/^(\/private)?\/var\/folders\/|^(\/private)?\/tmp\/|[\\/]AppData[\\/]Local[\\/]Temp[\\/]/i.test(d)) return T('tempFolder');
  const t = d.replace(/^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)/, '~');
  const parts = t.split(/[\\/]/).filter(Boolean);
  return parts.length > 3 ? `${parts[0] === '~' ? '~' : ''}/…/${parts.slice(-2).join('/')}` : t;
}
function addOutputs(outputs, secretFiles) {
  if (outputs?.length) append(outputsCard(outputs));
  // 写了明文密码、但不在文件卡片里的（脚本、SQL、配置）：单独一行提醒
  const shown = new Set((outputs || []).map((f) => f.path));
  const rest = (secretFiles || []).filter((p) => !shown.has(p));
  if (rest.length) {
    const n = document.createElement('div');
    n.className = 'out-secret-note';
    n.innerHTML = `⚠ ${esc(T('secretFilesNote', { files: rest.map(baseName).join('、') }))}`;
    n.title = rest.join('\n');
    append(n);
  }
}
function addMsg(cls, html) {
  const d = document.createElement('div');
  d.className = 'msg ' + cls;
  d.innerHTML = html;
  append(d);
  return d;
}
// 用户消息下面的「复制」「重新发送」：模型半天没回、报错时，不用重新打字
const USER_ACT_ICONS = {
  copy: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>',
  resend: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 0 1 15.5-6.2L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15.5 6.2L3 16"/><path d="M3 21v-5h5"/></svg>',
  fork: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="7" r="2"/><path d="M6 7v10"/><path d="M18 9c0 5-6 4-12 8"/></svg>',
  swap: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3h5v5"/><path d="M21 3l-7 7"/><path d="M8 21H3v-5"/><path d="M3 21l7-7"/></svg>',
  speak: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13"/></svg>',
  edit: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
};
/** payload：{ text, images: [dataURL], files: [{name, path, size}] } */
function addUserMsg(html, payload) {
  if (planAllDone()) clearPlanDock();
  const el = addMsg('user', html);
  const acts = document.createElement('div');
  acts.className = 'user-acts';
  el._payload = payload;
  acts.innerHTML = `<button type="button" class="ua-copy" title="${esc(T('copy'))}">${USER_ACT_ICONS.copy}</button><button type="button" class="ua-edit" title="${esc(T('editMsg'))}">${USER_ACT_ICONS.edit}</button><button type="button" class="ua-resend" title="${esc(T('resend'))}">${USER_ACT_ICONS.resend}</button>`;
  acts.querySelector('.ua-copy').onclick = () => navigator.clipboard.writeText(payload.text || '').then(() => showToast(T('copied'), 'info'));
  acts.querySelector('.ua-edit').onclick = () => startEditUser(el);
  acts.querySelector('.ua-resend').onclick = () => resendUser(payload);
  // 最新一条的按钮一直显示（模型没回时最需要它），之前的悬停才显示
  document.querySelectorAll('.user-acts.latest').forEach((x) => x.classList.remove('latest'));
  acts.classList.add('latest');
  el.after(acts);
  return el;
}
// 助手回复下面的「复制」「有问题」：回答不对、没做完、报错时点一下，带上对话发给我们
const BAD_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M17 14V2"/><path d="M9 18.1 10 14H4.2a2 2 0 0 1-1.9-2.6l2.3-7A2 2 0 0 1 6.5 3H17v11l-4.3 6.5a1.5 1.5 0 0 1-2.7-.9z"/></svg>';
// ---------- 通用弹出菜单（样式沿用下拉框的 .pick-pop）：items = [{ group } | { label, value, on, disabled, title }] ----------
let popMenuClose = null;
function popMenu(anchor, items, onPick, { up = false } = {}) {
  popMenuClose?.();
  const pop = document.createElement('div');
  pop.className = 'pick-pop';
  for (const it of items) {
    const d = document.createElement('div');
    if (it.group) {
      d.className = 'pick-group';
      d.textContent = it.group;
    } else {
      d.className = 'pick-item' + (it.on ? ' on' : '') + (it.disabled ? ' disabled' : '');
      d.innerHTML = '<span class="pick-label"></span>';
      d.querySelector('.pick-label').textContent = it.label;
      if (it.title) d.title = it.title;
      d.onmouseenter = () => d.classList.add('kb');
      d.onmouseleave = () => d.classList.remove('kb');
      if (!it.disabled) d.onclick = () => (close(), onPick(it.value));
    }
    pop.appendChild(d);
  }
  document.body.appendChild(pop);
  const r = anchor.getBoundingClientRect();
  pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - pop.offsetWidth - 8)) + 'px';
  const below = window.innerHeight - r.bottom - 12;
  const above = r.top - 12;
  const goUp = up ? above > 160 || above > below : below < 240 && above > below;
  pop.style.maxHeight = Math.min(420, goUp ? above : below) + 'px';
  if (goUp) pop.style.bottom = window.innerHeight - r.top + 6 + 'px';
  else pop.style.top = r.bottom + 6 + 'px';
  pop.classList.add(goUp ? 'up' : 'down');
  const onDown = (e) => !pop.contains(e.target) && !anchor.contains(e.target) && close();
  const onKey = (e) => e.key === 'Escape' && (e.preventDefault(), close());
  let closed = false;
  setTimeout(() => !closed && document.addEventListener('mousedown', onDown, true), 0);
  document.addEventListener('keydown', onKey, true);
  function close() {
    closed = true;
    pop.remove();
    document.removeEventListener('mousedown', onDown, true);
    document.removeEventListener('keydown', onKey, true);
    if (popMenuClose === close) popMenuClose = null;
  }
  popMenuClose = close;
  return close;
}
/** 分叉：从这条回复所在的那一轮往前的内容复制成新对话并打开（原对话不变） */
async function forkAt(replyEl) {
  if (!currentConvId) return;
  if (runningConvs.has(currentConvId)) return showToast(T('forkBusy'), 'info');
  let u = replyEl.previousElementSibling;
  while (u && !u.classList.contains('user')) u = u.previousElementSibling;
  const ord = u ? userOrdinal(u) : -1;
  if (ord < 0) return;
  const r = await window.api.forkConv(currentConvId, ord);
  if (!r?.ok) return showToast(T('forkFail'), 'error');
  await openConv(r.id);
  refreshConvs();
  showToast(T('forkDone'), 'ok');
}
/** 「换个模型重答」：列出顶部下拉框里的所有模型（含本机 AI 工具），选中后切过去并重新回答最后一个问题 */
function openRegenModelMenu(btn) {
  if (running) return showToast(T('editBusy'), 'info');
  const sel = $('modelSel');
  const cur = currentModelValue();
  const items = [];
  for (const g of sel.children) {
    if (g.tagName !== 'OPTGROUP') continue;
    items.push({ group: g.label });
    for (const o of g.children) items.push({ label: o.textContent, value: o.value, on: o.value === cur, title: o.title });
  }
  popMenu(btn, items, async (v) => {
    if (v !== cur) {
      sel.value = v;
      if (!(await pickModel(v))) return;
    }
    // 本机 AI 工具：先确认能用（装了、登录了），不能用就不发
    if (v.startsWith('X::')) {
      const id = v.slice(3);
      await checkChatExpert(id, false);
      if (expertHealth[id] && !expertHealth[id].ok) return;
    }
    const users = $('log').querySelectorAll('.msg.user');
    const last = users[users.length - 1];
    if (last?._payload) rewindAndSend(last, last._payload);
  });
}
/** 用时：85 → 「1 分 25 秒」 */
const fmtSecs = (n) => (n >= 60 ? T('durMinSec', { m: Math.floor(n / 60), s: n % 60 }) : T('durSec', { s: n }));
function addReplyActs(el, text, secs) {
  if (!el || !String(text || '').trim()) return;
  if (el.nextElementSibling?.classList.contains('reply-acts')) el.nextElementSibling.remove();
  const acts = document.createElement('div');
  acts.className = 'reply-acts';
  acts.innerHTML = `<button type="button" class="ra-copy" title="${esc(T('copy'))}">${USER_ACT_ICONS.copy}</button><button type="button" class="ra-regen" title="${esc(T('regenTip'))}">${USER_ACT_ICONS.resend}</button><button type="button" class="ra-model" title="${esc(T('regenModelTip'))}">${USER_ACT_ICONS.swap}<span>${esc(T('regenModelBtn'))}</span></button><button type="button" class="ra-fork" title="${esc(T('forkTip'))}">${USER_ACT_ICONS.fork}</button>${window.speechSynthesis ? `<button type="button" class="ra-speak" title="${esc(T('speakTip'))}">${USER_ACT_ICONS.speak}</button>` : ''}<button type="button" class="ra-bad" title="${esc(T('fbReplyTip'))}">${BAD_ICON}<span>${esc(T('fbReplyBtn'))}</span></button>`;
  if (secs) acts.insertAdjacentHTML('beforeend', `<span class="ra-time" title="${esc(T('totalTimeTip'))}">${esc(T('totalTime', { t: fmtSecs(secs) }))}</span>`);
  acts.querySelector('.ra-copy').onclick = () => navigator.clipboard.writeText(text).then(() => showToast(T('copied'), 'info'));
  acts.querySelector('.ra-regen').onclick = () => {
    const users = $('log').querySelectorAll('.msg.user');
    const last = users[users.length - 1];
    if (last?._payload) rewindAndSend(last, last._payload);
  };
  acts.querySelector('.ra-fork').onclick = () => forkAt(el);
  const sp = acts.querySelector('.ra-speak');
  if (sp) sp.onclick = () => speakReply(text, sp);
  acts.querySelector('.ra-model').onclick = (e) => openRegenModelMenu(e.currentTarget);
  acts.querySelector('.ra-bad').onclick = () => openReplyFeedback(text);
  document.querySelectorAll('.reply-acts.latest').forEach((x) => x.classList.remove('latest'));
  acts.classList.add('latest');
  el.after(acts);
}
// ---------- 朗读回答：用系统自带的语音（不联网、不花钱），声音和语速在设置 → 外观里选 ----------
let speakingBtn = null;
function speakableText(md) {
  return String(md || '')
    .replace(/```[\s\S]*?```/g, ` ${T('speakCodeSkipped')} `)
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/^\s*[|:-]+\s*$/gm, '')
    .replace(/[#*_>|~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function pickVoice() {
  const voices = speechSynthesis.getVoices();
  const want = settings.speakVoice;
  if (want) {
    const v = voices.find((x) => x.voiceURI === want);
    if (v) return v;
  }
  const zh = (settings.language || 'zh') !== 'en';
  return voices.find((x) => (zh ? /^zh/i : /^en/i).test(x.lang) && x.localService) || null;
}
function speakReply(text, btn) {
  const was = speakingBtn;
  speechSynthesis.cancel();
  speakingBtn?.classList.remove('on');
  speakingBtn = null;
  if (was === btn) return; // 再点一次 = 停止
  const t = speakableText(text);
  if (!t) return;
  // 太长的按句子分段读（有的系统一段太长会读到一半停掉）
  const parts = t.match(/[^。！？!?.\n]{1,180}[。！？!?.]?/g) || [t];
  const voice = pickVoice();
  const rate = Number(settings.speakRate) || 1;
  parts.forEach((p, i) => {
    const u = new SpeechSynthesisUtterance(p);
    if (voice) u.voice = voice;
    else u.lang = (settings.language || 'zh') === 'en' ? 'en-US' : 'zh-CN';
    u.rate = rate;
    if (i === parts.length - 1) u.onend = u.onerror = () => {
      if (speakingBtn === btn) (btn.classList.remove('on'), (speakingBtn = null));
    };
    speechSynthesis.speak(u);
  });
  btn.classList.add('on');
  speakingBtn = btn;
}
function fillVoiceOptions() {
  const sel = $('speakVoice');
  if (!sel || !window.speechSynthesis) return;
  const zh = (settings.language || 'zh') !== 'en';
  const voices = speechSynthesis.getVoices().filter((v) => (zh ? /^(zh|yue|cmn)/i : /^en/i).test(v.lang));
  sel.innerHTML = `<option value="">${esc(T('speakVoiceAuto'))}</option>` + voices.map((v) => `<option value="${esc(v.voiceURI)}">${esc(v.name)}${v.lang ? ' · ' + esc(v.lang) : ''}</option>`).join('');
  sel.value = voices.some((v) => v.voiceURI === settings.speakVoice) ? settings.speakVoice : '';
  sel.dispatchEvent(new Event('options-changed'));
}
if (window.speechSynthesis) speechSynthesis.onvoiceschanged = fillVoiceOptions;
const FB_REASONS = ['wrong', 'incorrect', 'unfinished', 'slow', 'error', 'other'];
let fbReplyText = '';
function openReplyFeedback(text) {
  if (!currentUser) return showToast(T('needLogin'), 'info');
  fbReplyText = text;
  $('fbReasons').innerHTML = FB_REASONS.map((r) => `<button type="button" class="fb-reason" data-r="${r}">${esc(T('fbR_' + r))}</button>`).join('');
  $('fbReasons').querySelectorAll('.fb-reason').forEach((b) => (b.onclick = () => b.classList.toggle('on')));
  $('fbReplyNote').value = '';
  $('fbReplyAttach').checked = true;
  $('fbReplySend').disabled = false;
  $('replyFbModal').classList.remove('hidden');
  $('fbReplyNote').focus();
}
$('fbReplyCancel').onclick = () => $('replyFbModal').classList.add('hidden');
$('fbReplySend').onclick = async () => {
  const reasons = [...$('fbReasons').querySelectorAll('.fb-reason.on')].map((b) => T('fbR_' + b.dataset.r));
  const note = $('fbReplyNote').value.trim();
  if (!reasons.length && !note) return showToast(T('fbReplyEmpty'), 'info');
  $('fbReplySend').disabled = true;
  const r = await window.api.replyFeedback({ convId: currentConvId, text: fbReplyText, reasons, note, attach: $('fbReplyAttach').checked });
  $('fbReplySend').disabled = false;
  if (!r?.ok) return showToast(errText(r || {}), 'error');
  $('replyFbModal').classList.add('hidden');
  showToast(T('fbReplyThanks'), 'ok');
};

/** 重新发送：把这条消息（文字、图片、附件）原样再发一次 */
function resendUser(payload) {
  if (running) return showToast(T('resendBusy'), 'info');
  $('input').value = payload.text || '';
  pendingImages = (payload.images || []).map((url) => ({ url }));
  pendingFiles = (payload.files || []).filter((f) => f && f.path).map((f) => ({ name: f.name, path: f.path, size: f.size }));
  renderAttachments();
  submit();
}
/** 这条用户消息是对话里的第几条（从 0 数，和主进程的计数一致） */
function userOrdinal(el) {
  const i = [...$('log').querySelectorAll('.msg.user')].indexOf(el);
  return i < 0 ? -1 : i + hiddenUsers;
}
/** 改写提问 / 重新回答：对话退回到这条消息之前，再把（改过的）内容发出去 */
async function rewindAndSend(el, payload, restoreFiles) {
  if (running) return showToast(T('editBusy'), 'info');
  const ord = userOrdinal(el);
  if (ord < 0 || !currentConvId) return;
  const r = await window.api.rewind(currentConvId, ord, restoreFiles);
  if (!r?.ok) return showToast(T('rewindFail'), 'error');
  if (r.restored?.length) showToast(T('rewindRestored', { n: r.restored.length }), 'ok');
  await openConv(currentConvId);
  resendUser(payload);
}
/** 在消息气泡里直接改：回车发送，Esc 取消 */
function startEditUser(el) {
  if (running) return showToast(T('editBusy'), 'info');
  if (el.classList.contains('editing')) return;
  const payload = el._payload || { text: '' };
  const old = el.innerHTML;
  el.classList.add('editing');
  const ord = userOrdinal(el);
  const hasFiles = !!settings.workspace && currentCpOrdinals.some((o) => o >= ord);
  el.innerHTML = `<textarea class="edit-ta" rows="2"></textarea><div class="edit-row">${hasFiles ? `<label class="edit-hint edit-restore"><input type="checkbox" class="edit-files" />${esc(T('editRestoreFiles'))}</label>` : settings.workspace ? `<span class="edit-hint">${esc(T('editHint'))}</span>` : '<span></span>'}<span class="edit-btns"><button type="button" class="ghost small edit-cancel">${esc(T('cancel'))}</button><button type="button" class="primary small edit-send">${esc(T('send'))}</button></span></div>`;
  const ta = el.querySelector('.edit-ta');
  ta.value = payload.text || '';
  const size = () => {
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 300) + 'px';
  };
  ta.addEventListener('input', size);
  const cancel = () => {
    el.classList.remove('editing');
    el.innerHTML = old;
  };
  const go = () => {
    const t = ta.value.trim();
    if (!t && !payload.images?.length && !payload.files?.length) return;
    const restore = !!el.querySelector('.edit-files')?.checked;
    if (t === (payload.text || '').trim() && !restore) return cancel();
    rewindAndSend(el, { ...payload, text: t }, restore);
  };
  el.querySelector('.edit-cancel').onclick = cancel;
  el.querySelector('.edit-send').onclick = go;
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      go();
    } else if (e.key === 'Escape') cancel();
  });
  size();
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
}
// ---------- 设置里的「记忆」：查看、逐条删除、清空（删除立即生效） ----------
async function renderMemory() {
  const box = $('memoryList');
  if (!box) return;
  const r = await window.api.memoryList();
  const items = r?.items || [];
  if (!items.length) {
    box.innerHTML = `<div class="memory-empty">${esc(T('memoryEmpty'))}</div>`;
    return;
  }
  box.innerHTML = items.map((x) => `<div class="memory-item" data-id="${esc(x.id)}"><span class="mt">${esc(x.text)}</span><button type="button" class="memory-del" title="${esc(T('memoryDel'))}">×</button></div>`).join('')
    + `<div class="memory-foot"><span>${esc(T('memoryCount', { n: items.length, max: r.max }))}</span><button type="button" class="link-btn memory-clear">${esc(T('memoryClear'))}</button></div>`;
  box.querySelectorAll('.memory-del').forEach((b) => (b.onclick = async () => {
    await window.api.memoryDelete(b.closest('.memory-item').dataset.id);
    renderMemory();
  }));
  box.querySelector('.memory-clear').onclick = async () => {
    if (!(await uiConfirm(T('memoryClearAsk')))) return;
    await window.api.memoryClear();
    renderMemory();
  };
}
/** 从保存的消息里取出重新发送需要的内容 */
function userPayload(m) {
  const parts = Array.isArray(m.content) ? m.content : null;
  const text = m.attachments ? m.userText || '' : parts ? parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n') : String(m.content || '');
  // 图片：老对话里是 base64，新的是图片文件的地址（重发时原样交回去）
  const images = parts ? parts.filter((p) => p.type === 'image_url' && /^(data:image\/|file:)/.test(p.image_url?.url || '')).map((p) => p.image_url.url) : [];
  return { text, images, files: m.attachments || [] };
}

// 用户消息：纯文字，或 [{type:'text'}, {type:'image_url'}] 这种图文混合
const FILE_ICON = {doc:'📄',docx:'📄',pdf:'📕',xlsx:'📊',csv:'📊',tsv:'📊',pptx:'📽️'};
function fileChips(files, removable) {
  if (!files?.length) return '';
  return `<div class="file-chips">${files.map((f, i) => {
    const ext = (f.name.split('.').pop() || '').toLowerCase();
    return `<span class="file-chip" title="${esc(f.path || f.name)}"><i>${FILE_ICON[ext] || '📝'}</i><span class="fn">${esc(f.name)}</span><span class="fs">${esc(fmtSizeShort(f.size))}</span>${removable ? `<button type="button" data-rm="${i}" title="${esc(T('removeImage'))}">×</button>` : ''}</span>`;
  }).join('')}</div>`;
}
function fmtSizeShort(n) {
  n = Number(n) || 0;
  return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
}
/** 用户消息文字：开头「> 」引用的几行（引用追问）显示成引用块 */
function userTextHtml(t) {
  const m = /^((?:> ?[^\n]*(?:\n|$))+)\s*/.exec(String(t || ''));
  if (!m) return esc(t);
  const q = m[1].replace(/\n$/, '').split('\n').map((l) => l.replace(/^> ?/, '')).join('\n');
  return `<div class="uq">${esc(q)}</div>` + esc(String(t).slice(m[0].length));
}
function userHtml(content, files) {
  if (files?.length) {
    if (typeof content === 'string') return userTextHtml(content) + fileChips(files);
    return userHtml(content) + fileChips(files);
  }
  if (typeof content === 'string') return userTextHtml(content);
  const text = content.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
  const imgs = content.filter((p) => p.type === 'image_url' && /^(data:image\/|file:)/.test(p.image_url?.url || ''));
  return (
    userTextHtml(text) +
    (imgs.length ? `<div class="imgs">${imgs.map((p) => `<img src="${esc(p.image_url.url)}" alt="">`).join('')}</div>` : '')
  );
}
function fileUrl(p) {
  const norm = String(p).replace(/\\/g, '/');
  return 'file://' + (norm.startsWith('/') ? '' : '/') + norm.split('/').map(encodeURIComponent).join('/').replace(/^\/([A-Za-z])%3A/, '/$1:');
}
// 批量生图：每生成一张就往网格里加一张缩略图
function showToolImageGrid(callId, absPath) {
  const el = toolEls[callId];
  revealTool(el);
  if (!el) return;
  let grid = el.querySelector('.gen-grid');
  if (!grid) {
    grid = document.createElement('div');
    grid.className = 'gen-grid';
    el.insertBefore(grid, el.querySelector('pre'));
  }
  if ([...grid.children].some((x) => x.title === absPath)) return;
  const img = document.createElement('img');
  img.src = fileUrl(absPath) + '?t=' + Date.now();
  img.title = absPath;
  img.loading = 'lazy';
  img.onclick = () => window.api.openImage(absPath);
  img.onerror = () => img.remove();
  grid.appendChild(img);
  el.open = true;
  scrollToEnd();
}
function showToolImage(callId, absPath) {
  const el = toolEls[callId];
  revealTool(el);
  if (!el || el.querySelector('.gen-img')) return;
  const img = document.createElement('img');
  img.className = 'gen-img';
  img.src = fileUrl(absPath) + '?t=' + Date.now();
  img.title = absPath;
  img.onclick = () => window.api.openImage(absPath);
  img.onerror = () => img.remove();
  el.insertBefore(img, el.querySelector('pre'));
  el.open = true;
  scrollToEnd();
}

// 配音结果：在工具卡片里放一个播放器
function showToolAudio(callId, absPath) {
  const el = toolEls[callId];
  revealTool(el);
  if (!el || el.querySelector('.gen-audio')) return;
  const au = document.createElement('audio');
  au.className = 'gen-audio';
  au.controls = true;
  au.preload = 'metadata';
  au.src = fileUrl(absPath) + '?t=' + Date.now();
  au.title = absPath;
  au.onerror = () => au.remove();
  el.insertBefore(au, el.querySelector('pre'));
  el.open = true;
  scrollToEnd();
}

// AI 生成的视频：对话里直接播放，左上角标「AI 生成」
function showToolVideo(callId, absPath, plain) {
  const el = toolEls[callId];
  revealTool(el);
  if (!el || el.querySelector('.gen-video')) return;
  const box = document.createElement('div');
  box.className = 'gen-video';
  const v = document.createElement('video');
  v.controls = true;
  v.preload = 'metadata';
  v.playsInline = true;
  v.src = fileUrl(absPath) + '?t=' + Date.now();
  v.title = absPath;
  v.onerror = () => box.remove();
  const tag = document.createElement('span');
  tag.className = 'ai-tag';
  tag.textContent = T('aiGenerated');
  // 播放器自带的「下载」在桌面端不生效：自己放「另存为」和「在文件夹中显示」
  const bar = document.createElement('div');
  bar.className = 'gen-video-bar';
  const save = document.createElement('button');
  save.textContent = T('videoSaveAs');
  save.onclick = async () => {
    const r = await window.api.videoSave(absPath);
    if (r) showToast(T('videoSavedTo', { path: r }), 'ok');
  };
  const reveal = document.createElement('button');
  reveal.textContent = T(navigator.platform.startsWith('Mac') ? 'imgReveal' : 'imgRevealWin');
  reveal.onclick = () => window.api.videoReveal(absPath);
  bar.append(save, reveal, ...animConvertButtons(absPath));
  // 录屏、剪辑出来的是用户自己的画面，不标「AI 生成」
  box.append(...(plain ? [v, bar] : [v, tag, bar]));
  el.insertBefore(box, el.querySelector('pre'));
  el.open = true;
  scrollToEnd();
}

const SEND_ICONS = {
  send: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>',
  stop: '<svg viewBox="0 0 24 24" width="14" height="14"><rect x="5" y="5" width="14" height="14" rx="2.5" fill="currentColor"/></svg>',
};
// 输入框随内容长高（最多约 10 行）
function autosizeInput() {
  const ta = $('input');
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 240) + 'px';
}
$('input').addEventListener('input', autosizeInput);
$('sendBtn').innerHTML = SEND_ICONS.send;

/** 发送按钮：空闲 = 发送；运行中输入框为空 = 停止；运行中有字 = 插话（AI 做完这一步就看到） */
function updateSendBtn() {
  const steer = running && !!$('input').value.trim();
  const mode = !running ? 'send' : steer ? 'steer' : 'stop';
  if ($('sendBtn').dataset.mode === mode) return;
  $('sendBtn').dataset.mode = mode;
  $('sendBtn').innerHTML = mode === 'stop' ? SEND_ICONS.stop : SEND_ICONS.send;
  $('sendBtn').title = mode === 'stop' ? T('stop') : mode === 'steer' ? T('steerTip') : T('send');
  $('sendBtn').classList.toggle('stop', mode === 'stop');
}
$('input').addEventListener('input', () => updateSendBtn());
// 任务进行中显示「已用时」：每秒刷新一次（切到别的对话再切回来，从切回来的时候算起）
let elapsedTimer = null;
const runStarts = new Map(); // 对话 id -> 开始时间
function tickElapsed() {
  const el = $('elapsed');
  if (!el) return;
  const key = currentConvId || '__new';
  // 新对话刚发出时还没有 id：先记在 __new 上，拿到 id 后接着算
  if (running && !runStarts.has(key)) runStarts.set(key, runStarts.get('__new') || Date.now());
  const t0 = runStarts.get(key);
  el.classList.toggle('hidden', !running || !t0);
  if (running && t0) el.textContent = T('elapsedNow', { t: fmtSecs(Math.max(0, Math.round((Date.now() - t0) / 1000))) });
}
// 本次任务用量：平台模型显示实际扣的额度（缓存命中只按一成扣，原始 token 数看着吓人）；自己的 Key 显示 token
function showTaskUsage(evt) {
  const el = $('usage');
  if (evt.taskBilled) {
    el.textContent = T('taskBilled', { n: fmtNum(evt.taskBilled), calls: evt.taskCalls || 1 });
    el.title = T('taskBilledTip', { tokens: evt.taskTokens ? fmtNum(evt.taskTokens) : '-' });
  } else {
    el.textContent = T('tokens', { n: evt.taskTokens ? fmtNum(evt.taskTokens) : '-', calls: evt.taskCalls || 1 });
    el.title = '';
  }
}
function setRunning(v) {
  running = v;
  updateWsClear();
  if (v) {
    if (!elapsedTimer) elapsedTimer = setInterval(tickElapsed, 1000);
  } else {
    runStarts.delete(currentConvId || '__new');
    runStarts.delete('__new');
    clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
  tickElapsed();
  document.body.classList.toggle('busy', v);
  updateSendBtn();
  updateToBottom();
  if (!v && thinkingEl) {
    thinkingEl.remove();
    thinkingEl = null;
  }
}

// MCP 工具名：mcp__服务__工具 → 「MCP · 服务 / 工具」
function toolLabel(name) {
  const m = /^mcp__(.+?)__(.+)$/.exec(name || '');
  return m ? `MCP · ${m[1]} / ${m[2]}` : T('tool_' + name);
}
function toolSummary(name, a) {
  if (name === 'mcp_call_tool') return `${a.server || ''} / ${a.tool || ''}  ${JSON.stringify(a.arguments || {}).slice(0, 120)}`;
  if (name === 'mcp_find_tools') return a.query || '';
  if (/^mcp__/.test(name || '')) return JSON.stringify(a || {}).slice(0, 160);
  if (/^mcp_/.test(name || '')) return a.name || '';
  if (name === 'browser_open') return a.url || '';
  if (name === 'browser_click') return '#' + (a.id || '');
  if (name === 'browser_type') return `#${a.id || ''}  ${(a.text || '').slice(0, 80)}${a.submit ? ' ⏎' : ''}`;
  if (name === 'browser_press') return a.key || '';
  if (name === 'browser_scroll') return a.direction === 'up' ? '↑' : '↓';
  if (/^browser_/.test(name || '')) return '';
  if (name === 'explore') return a.task || '';
  if (name === 'memory') return a.text || a.id || '';
  if (name === 'browser_capture') return (a.format === 'pdf' ? 'PDF' : T('fullPage')) + (a.filename ? '  ' + a.filename : '');
  if (name === 'run_command') return (a.background ? '⏵ ' : '') + (a.command || '');
  if (name === 'command_output') return (a.id || '') + (a.wait ? `  ≤${a.wait}s` : '');
  if (name === 'command_stop') return a.id || '';
  if (name === 'run_in_terminal') return [a.tab, a.interrupt ? 'Ctrl+C' : '', a.cwd && !a.tab ? a.cwd + ' $' : '', a.command].filter(Boolean).join('  ');
  if (name === 'read_terminal') return (a.tab || '') + (a.wait ? `  ≤${a.wait}s` : '');
  if (name === 'close_terminal') return a.tab || '';
  if (name === 'search') return a.pattern;
  if (name === 'run_command') return a.command;
  if (name === 'generate_image') return a.prompt;
  if (name === 'generate_video') return `${a.resolution || '720p'} · ${a.duration || 5}s · ${a.prompt || ''}`;
  if (name === 'text_to_speech') return (a.voice ? a.voice + ' · ' : '') + String(a.text || a.text_file || '').slice(0, 80);
  if (name === 'generate_images') return T('batchToolSummary', { n: (a.items || []).length });
  if (name === 'screen_record') return [T('rec_' + a.action) || a.action, a.label || (a.action === 'wait' && a.seconds ? a.seconds + 's' : '') || a.path || ''].filter(Boolean).join(' · ');
  if (name === 'video_edit') return a.action === 'render' ? T('cutSummary', { n: (a.clips || []).length, size: a.size || '9:16' }) + (a.output ? ' · ' + a.output : '') : (a.action === 'inspect' ? T('cutInspect') : 'probe') + ' · ' + (a.file || '') + (a.start !== undefined || a.end !== undefined ? ` ${a.start ?? 0}–${a.end ?? ''}s` : '');
  if (name === 'ai_visibility' || name === 'geo_content') return a.brand || a.project || '';
  if (name === 'ask_expert') return (a.expert ? a.expert + ' · ' : '') + (a.question || '');
  return a.path || '';
}
// 逐行对比（改文件 / 写文件、确认框共用）：del 红、add 绿、ctx 原样、gap 表示中间省略了没改的行
function diffHtml(rows) {
  return rows
    .map((l) =>
      l.type === 'gap'
        ? '<div class="line gap"><span class="no">⋯</span><span></span></div>'
        : `<div class="line ${l.type}"><span class="no">${l.no}</span><span class="sign">${l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' '}</span><span>${esc(l.text)}</span></div>`
    )
    .join('');
}
// ---------- 撤销这次修改：任务结束后，AI 改过文件就显示一条，点一下全部恢复成改之前的样子 ----------
function renderUndoBar(cp) {
  document.getElementById('undoBar')?.remove();
  if (!cp?.files?.length) return;
  const bar = document.createElement('div');
  bar.id = 'undoBar';
  bar.className = 'undo-bar';
  const names = cp.files.slice(0, 6).map(baseName).join('、') + (cp.files.length > 6 ? T('andMore', { n: cp.files.length }) : '');
  bar.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/></svg>
    <span class="ub-text" title="${esc(cp.files.join('\n'))}">${esc(T('undoBarText', { n: cp.files.length }))}<small>${esc(names)}</small></span>
    ${cp.git ? `<button type="button" class="ghost small ub-git">${esc(T('gitCommitBtn'))}</button>` : ''}<button type="button" class="ghost small ub-undo">${esc(T('undoBtn'))}</button>`;
  bar.querySelector('.ub-git')?.addEventListener('click', () => {
    if (running) return;
    bar.remove();
    $('input').value = T('gitCommitMsg');
    submit();
  });
  bar.querySelector('.ub-undo').onclick = async () => {
    const convId = currentConvId;
    let r = await window.api.undoCheckpoint(convId, false);
    if (!r.ok && r.error === 'changed') {
      if (!(await uiConfirm(T('undoChangedConfirm', { files: r.changed.join('\n') })))) return;
      r = await window.api.undoCheckpoint(convId, true);
    }
    if (!r.ok) return showToast(T(r.error === 'running' ? 'undoRunning' : 'undoNone'), 'info');
    bar.remove();
    addMsg('note undo-note', esc(T('undoNote', { files: r.files.join('、') })));
    showToast(T('undoDone', { n: r.files.length }), 'ok');
  };
  append(bar);
}
// 上次任务做到一半软件就关了（退出、崩溃、关机）：告诉用户已做的都在，可以接着做
function renderInterruptedBar(convId) {
  document.getElementById('interruptBar')?.remove();
  const bar = document.createElement('div');
  bar.id = 'interruptBar';
  bar.className = 'undo-bar interrupt-bar';
  bar.innerHTML = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M10 9v6M14 9v6"/></svg>
    <span class="ub-text">${esc(T('interruptedText'))}<small>${esc(T('interruptedSub'))}</small></span>
    <button type="button" class="ghost small ib-done">${esc(T('interruptedDone'))}</button><button type="button" class="primary small ib-go">${esc(T('interruptedGo'))}</button>`;
  bar.querySelector('.ib-done').onclick = () => {
    bar.remove();
    window.api.dismissInterrupted(convId);
  };
  bar.querySelector('.ib-go').onclick = () => {
    if (running || currentConvId !== convId) return;
    bar.remove();
    $('input').value = T('interruptedMsg');
    submit();
  };
  append(bar);
}
// ---------- 任务清单：AI 调用 update_plan 时显示，钉在输入框上方，跟着进度原地更新 ----------
// 对话再长、AI 输出再多也一直看得见；可以收成一行；全部完成后可关掉，下一条消息时自动清掉
let planItems = null;
const PLAN_ST = ['pending', 'in_progress', 'completed'];
const PLAN_CHEVRON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';
function renderPlan(raw) {
  const items = (Array.isArray(raw) ? raw : []).map((x) => ({ content: String(x?.content || '').slice(0, 80), status: PLAN_ST.includes(x?.status) ? x.status : 'pending' })).filter((x) => x.content).slice(0, 12);
  if (!items.length) return;
  planItems = items;
  drawPlanDock();
}
const allDone = (items) => (Array.isArray(items) ? items : []).map((x) => ({ ...x, status: 'completed' }));
function planAllDone() {
  return !!planItems && planItems.every((x) => x.status === 'completed');
}
function clearPlanDock() {
  planItems = null;
  drawPlanDock();
}
function planFolded() {
  try {
    return localStorage.getItem('planDockFolded') === '1';
  } catch {
    return false;
  }
}
function drawPlanDock() {
  const dock = $('planDock');
  if (!dock) return;
  if (!planItems) {
    dock.classList.add('hidden');
    dock.innerHTML = '';
    return;
  }
  const items = planItems;
  const done = items.filter((x) => x.status === 'completed').length;
  const all = done === items.length;
  const cur = items.find((x) => x.status === 'in_progress') || items.find((x) => x.status === 'pending');
  const folded = planFolded();
  dock.className = 'plan-dock' + (all ? ' all-done' : '') + (folded ? ' folded' : '');
  dock.innerHTML =
    `<div class="plan-head" role="button" tabindex="0" title="${esc(T(folded ? 'planUnfold' : 'planFold'))}">` +
    `<span class="plan-title">${esc(T('planTitle'))}</span>` +
    `<span class="plan-cur">${esc(all ? T('planAllDone') : cur?.content || '')}</span>` +
    `<span class="plan-count">${done}/${items.length}</span>` +
    `<span class="plan-fold">${PLAN_CHEVRON}</span>` +
    (all ? `<button type="button" class="plan-x" title="${esc(T('planClose'))}">×</button>` : '') +
    `</div><ul>${items.map((x) => `<li class="${x.status}"><i></i><span>${esc(x.content)}</span></li>`).join('')}</ul>`;
  const head = dock.querySelector('.plan-head');
  const toggle = () => {
    try {
      localStorage.setItem('planDockFolded', planFolded() ? '0' : '1');
    } catch {}
    drawPlanDock();
  };
  head.onclick = (e) => !e.target.closest('.plan-x') && toggle();
  head.onkeydown = (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggle());
  const x = dock.querySelector('.plan-x');
  if (x) x.onclick = clearPlanDock;
  // 清单长了在面板里滚动：让正在做的那一步留在视野里
  const ul = dock.querySelector('ul');
  const li = ul.querySelector('li.in_progress') || ul.querySelector('li.pending');
  if (!folded && li && ul.scrollHeight > ul.clientHeight) ul.scrollTop = Math.max(0, li.offsetTop - ul.clientHeight / 2);
}
function renderTool(evt) {
  if (evt.name === 'update_plan') return; // 不显示成工具行，由清单卡片显示
  let el = toolEls[evt.id];
  if (!el) {
    el = document.createElement('details');
    el.className = 'tool';
    el.dataset.name = evt.name;
    el.innerHTML = `<summary><span class="st">⏳</span><span class="name">${esc(toolLabel(evt.name))}</span><span class="arg">${esc(
      toolSummary(evt.name, evt.args || {})
    )}</span></summary><pre></pre>`;
    toolEls[evt.id] = el;
    append(el);
  }
  if (evt.status === 'done') {
    const failed = /^(错误|用户拒绝|已中断|Error|User rejected|Interrupted)/.test(evt.result);
    el.querySelector('.st').textContent = failed ? '⚠️' : '✓';
    // 结果全文等展开时再放进去：长对话里几百个折叠着的工具结果，一次全塞进页面很占内存、打开也慢
    const pre = el.querySelector('pre');
    pre.textContent = '';
    el._result = evt.result;
    const fill = () => {
      if (el._result == null) return;
      pre.textContent = el._result;
      el._result = null;
    };
    if (el.open) fill();
    else el.addEventListener('toggle', fill, { once: true });
    // 改了文件：标题后面显示 +几 -几，展开就是逐行对比（改动不多时默认展开）
    if (evt.diff && evt.diff.rows?.length && !failed && !el.querySelector('.diff')) {
      el.querySelector('summary').insertAdjacentHTML('beforeend', `<span class="dstat"><b class="a">+${evt.diff.add}</b> <b class="d">-${evt.diff.del}</b></span>`);
      el.querySelector('pre').insertAdjacentHTML('beforebegin', `<div class="diff tool-diff">${diffHtml(evt.diff.rows)}</div>`);
      el.querySelector('pre').classList.add('hidden');
      el.classList.add('has-diff');
      if (evt.diff.rows.length <= 60) el.open = true;
    }
    scheduleFold();
  }
}
// ---------- 连着的普通工具步骤收成一行「已完成 N 步」：正在做的那步、改了文件的、带图片 / 音视频的、用户自己展开的照常显示 ----------
const FOLD_MIN = 3;
const TOOL_MEDIA = '.gen-img, .gen-grid, .gen-audio, .gen-video, .tool-diff';
function revealTool(el) {
  const g = el?.closest?.('.tool-group');
  if (g) g.open = true;
}
function foldable(el) {
  return el.tagName === 'DETAILS' && el.classList.contains('tool') && !el.open && !el.classList.contains('has-diff') && !el.querySelector(TOOL_MEDIA) && el.querySelector('.st')?.textContent !== '⏳';
}
let foldTimer = 0;
function scheduleFold() {
  if (bulkRender || foldTimer) return;
  // 用定时器而不是 requestAnimationFrame：窗口在后台时不重绘，rAF 会一直不触发
  foldTimer = setTimeout(() => {
    foldTimer = 0;
    foldTools();
  }, 30);
}
function foldTools() {
  const log = $('log');
  if (!log) return;
  let run = [];
  const flush = () => {
    const tools = run.filter((x) => !x.classList.contains('tool-group'));
    let g = run.find((x) => x.classList.contains('tool-group'));
    const total = tools.length + (g ? g.querySelectorAll('.tg-body > .tool').length : 0);
    if (total >= FOLD_MIN) {
      if (!g) {
        g = document.createElement('details');
        g.className = 'tool-group';
        g.innerHTML = '<summary><span class="st">✓</span><span class="name"></span><span class="arg"></span></summary><div class="tg-body"></div>';
        log.insertBefore(g, run[0]);
      }
      const body = g.querySelector('.tg-body');
      // 按原来的先后顺序放进去（合并相邻的两组时也一样）
      for (const x of run) {
        if (x === g) continue;
        if (x.classList.contains('tool-group')) {
          body.append(...x.querySelector('.tg-body').children);
          x.remove();
        } else body.appendChild(x);
      }
      paintGroup(g);
    }
    run = [];
  };
  for (const el of [...log.children]) {
    if (el.classList.contains('tool-group') || foldable(el)) run.push(el);
    else flush();
  }
  flush();
}
function paintGroup(g) {
  const tools = [...g.querySelectorAll('.tg-body > .tool')];
  const failed = tools.filter((x) => x.querySelector('.st')?.textContent === '⚠️').length;
  const counts = new Map();
  for (const x of tools) {
    const k = toolLabel(x.dataset.name || '') || x.querySelector('.name')?.textContent || '';
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, n]) => (n > 1 ? `${k} ×${n}` : k));
  g.querySelector('.st').textContent = failed ? '⚠️' : '✓';
  g.querySelector('.name').textContent = T('tgDone', { n: tools.length }) + (failed ? T('tgFailed', { n: failed }) : '');
  g.querySelector('.arg').textContent = top.join('、') + (counts.size > 4 ? '…' : '');
  g.title = failed ? T('tgFailedTip') : '';
}

// ---------- 外援（Claude Code / Codex） ----------
let expertsAvail = []; // 检测到的外援
const EXPERT_NAMES = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini CLI', qwen: 'Qwen Code', cursor: 'Cursor Agent', copilot: 'GitHub Copilot CLI', opencode: 'OpenCode', aider: 'Aider' };
const expertName = (id) => [...expertsAvail, ...expertsAllR].find((x) => x.id === id)?.name || EXPERT_NAMES[id] || id;
const EXPERT_ICON = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.8 4.6L18.5 9l-4.7 1.4L12 15l-1.8-4.6L5.5 9l4.7-1.4z"/></svg>';
const expertTag = (name) => `<div class="expert-tag">${EXPERT_ICON}${esc(T('expertFrom', { name }))}</div>`;
async function loadExperts(force) {
  try {
    expertsAvail = (await window.api.expertsList(force)).list || [];
  } catch {
    expertsAvail = [];
  }
  renderExpertBar();
  // 模型列表里的「本机 AI 工具」一组跟着更新；选着外援的话，后台先查一下它能不能用
  try {
    expertHealth = (await window.api.expertsHealth()) || {};
  } catch {}
  renderModelSel();
  if (settings?.chatExpert && expertsAvail.some((x) => x.id === settings.chatExpert)) checkChatExpert(settings.chatExpert, false);
  return expertsAvail;
}
let expertHealth = {}; // id -> { ok, error }：选中时检查过的结果
const expertChecking = {}; // 正在检查的：同一个外援同时只查一次，提示也只弹一次
async function checkChatExpert(id, announce) {
  if (expertChecking[id]) return expertChecking[id];
  expertChecking[id] = window.api.expertsCheck(id).catch(() => null);
  const h = await expertChecking[id];
  delete expertChecking[id];
  if (!h) return;
  expertHealth[id] = h;
  renderModelSel();
  if (!h.ok && settings.chatExpert === id) showToast(h.error, 'error');
  else if (h.ok && announce) showToast(T('chatExpertReady', { name: expertName(id) }), 'info');
}
function hideExpertBar() {
  document.getElementById('expertBar')?.remove();
}
/** 最后一条是 Shuttle 的回答、没在运行、电脑上装了外援时，在回答下面显示「回答不满意？让 xx 回答」 */
function renderExpertBar() {
  hideExpertBar();
  if (running || !expertsAvail.length || (currentConvId && runningConvs.has(currentConvId))) return;
  // 看界面上最后一条：是一段回答（不是工具、报错、确认框）才显示
  const log = $('log');
  // 回答下面那排「复制 / 重新回答 / 有问题」按钮不算内容，跳过它看真正的最后一条
  const lastEl = [...log.children].reverse().find((el) => !el.classList.contains('thinking') && !el.classList.contains('reply-acts'));
  if (!lastEl || !lastEl.matches('.msg.assistant') || !log.querySelector('.msg.user, .msg.expert-ask')) return;
  const bar = document.createElement('div');
  bar.id = 'expertBar';
  bar.className = 'expert-bar';
  // 一排小头像按钮：默认外援排第一，最多放 3 个，其他的收进「+N」
  // 选着某个本机 AI 工具时，它自己就不用再列在「换个 AI 回答」里了
  const pool = expertsAvail.filter((x) => x.id !== settings.chatExpert);
  if (!pool.length) return;
  const def = pool.find((x) => x.id === settings.expertDefault);
  const ordered = def ? [def, ...pool.filter((x) => x !== def)] : pool;
  const shown = ordered.length > 3 ? ordered.slice(0, 2) : ordered;
  const rest = ordered.slice(shown.length);
  bar.innerHTML =
    `<span class="eb-lead">${EXPERT_ICON}${esc(T('expertBarLead'))}</span>` +
    shown.map((x) => `<button type="button" class="eb-ask" data-id="${esc(x.id)}" title="${esc(T('expertBarBtn', { name: x.name }))}">${expertBadge(x)}<span>${esc(expertShort(x.name))}</span></button>`).join('') +
    (rest.length ? `<button type="button" class="eb-more" title="${esc(T('expertBarMore'))}">${rest.slice(0, 3).map((x) => expertBadge(x)).join('')}<span>+${rest.length}</span></button>` : '');
  const setBusy = (v) => bar.querySelectorAll('button').forEach((x) => (x.disabled = v));
  const ask = async (id) => {
    setBusy(true);
    const r = await window.api.expertAsk(id);
    if (r?.error) {
      showToast(r.error, 'error');
      setBusy(false);
    } else if (r?.cancelled) setBusy(false);
  };
  bar.querySelectorAll('.eb-ask').forEach((b) => (b.onclick = () => ask(b.dataset.id)));
  bar.querySelector('.eb-more')?.addEventListener('click', (e) => {
    e.stopPropagation();
    openExpertMenu(e.currentTarget, rest, ask);
  });
  append(bar);
}
// 外援的小头像：各家的品牌色 + 首字母；自己添加的工具用灰色
const EXPERT_COLORS = { claude: '#d97757', codex: '#111827', gemini: '#4285f4', qwen: '#615ced', cursor: '#1f2937', copilot: '#6e40c9', opencode: '#f97316', aider: '#14b8a6' };
function expertBadge(x) {
  const color = EXPERT_COLORS[x.id] || '#8b8f96';
  const letter = (expertShort(String(x.name || x.id)).trim()[0] || '?').toUpperCase();
  return `<i class="eb-badge" style="background:${color}">${esc(letter)}</i>`;
}
/** 按钮上用短名字：去掉「CLI」「GitHub」「Agent」这类后缀 */
function expertShort(name) {
  return String(name || '').replace(/^GitHub\s+/i, '').replace(/\s+(CLI|Agent|Code CLI)$/i, '').trim() || name;
}
let expertsAllR = []; // 设置页：全部检测结果（含没找到的、自己添加的）
function expertTags(e) {
  const tags = [];
  if (e.found) tags.push(`<span class="xtag ${e.readOnly === true ? 'ok' : 'warn'}">${esc(T(e.readOnly === true ? 'expertTagReadOnly' : 'expertTagUnknown'))}</span>`);
  if (e.custom) tags.push(`<span class="xtag">${esc(T('expertTagCustom'))}</span>`);
  else if (e.manual) tags.push(`<span class="xtag">${esc(T('expertTagManual'))}</span>`);
  return tags.join('');
}
/** 行内的「指定路径」编辑框 */
function pathEditor(row, e) {
  row.querySelector('.x-edit')?.remove();
  const ed = document.createElement('div');
  ed.className = 'x-edit';
  ed.innerHTML = `<div class="x-path"><input class="x-path-in" spellcheck="false" placeholder="${esc(T('expertPathPh'))}" value="${esc(e.manual ? e.path : '')}" /><button type="button" class="ghost small x-browse">${esc(T('expertBrowse'))}</button><button type="button" class="primary small x-ok">${esc(T('expertSave'))}</button>${e.manual ? `<button type="button" class="ghost small x-auto">${esc(T('expertAutoPath'))}</button>` : ''}<button type="button" class="ghost small x-cancel">${esc(T('cancel'))}</button></div><div class="hint">${esc(T('expertPathHow'))}</div><div class="x-msg"></div>`;
  row.appendChild(ed);
  const inp = ed.querySelector('.x-path-in');
  inp.focus();
  ed.querySelector('.x-browse').onclick = async () => {
    const p = await window.api.expertsPick();
    if (p) inp.value = p;
  };
  ed.querySelector('.x-cancel').onclick = () => ed.remove();
  const save = async (val) => {
    ed.querySelector('.x-msg').textContent = '';
    const r = await window.api.expertsSet(e.id, { path: val });
    if (r.error) return (ed.querySelector('.x-msg').textContent = r.error);
    applyExpertsView(r);
  };
  ed.querySelector('.x-ok').onclick = () => save(inp.value.trim());
  ed.querySelector('.x-auto')?.addEventListener('click', () => save(''));
  inp.onkeydown = (ev) => ev.key === 'Enter' && save(inp.value.trim());
}
async function testExpert(row, target) {
  const msg = row.querySelector('.x-result') || row.appendChild(Object.assign(document.createElement('div'), { className: 'x-result' }));
  msg.className = 'x-result';
  msg.innerHTML = `<i class="spin-sm"></i>${esc(T('expertTesting'))}`;
  const r = await window.api.expertsTest(target);
  msg.className = 'x-result ' + (r.ok ? 'ok' : 'err');
  msg.textContent = r.ok ? T('expertTestOk', { s: Math.round(r.ms / 100) / 10, text: r.text.replace(/\s+/g, ' ').slice(0, 80) }) : r.error;
  return r;
}
function expertRow(e) {
  const row = document.createElement('div');
  row.className = 'expert-row' + (e.found ? ' ok' : '');
  const sub = e.found
    ? `<div class="hint mono">${esc(e.path)}</div>${e.custom ? `<div class="hint mono">${esc(e.name)} ${esc(e.argsLine || '')}</div>` : e.login ? `<div class="hint">${esc(T('expertLoginFirst', { cmd: e.login }))}</div>` : ''}`
    : `<div class="hint">${esc(e.install ? T('expertInstall', { cmd: e.install }) : e.path || '')}</div>`;
  const acts = e.found
    ? `<button type="button" class="ghost small x-test">${esc(T('expertTest'))}</button>${e.custom ? `<button type="button" class="ghost small x-editc">${esc(T('expertEdit'))}</button><button type="button" class="ghost small danger x-del">${esc(T('expertRemove'))}</button>` : `<button type="button" class="ghost small x-path-btn">${esc(T('expertChangePath'))}</button>`}`
    : e.custom ? `<button type="button" class="ghost small danger x-del">${esc(T('expertRemove'))}</button>` : `<button type="button" class="ghost small x-path-btn">${esc(T('expertSetPath'))}</button>`;
  row.innerHTML = `<div class="x-main"><div class="expert-ic">${EXPERT_ICON}</div><div class="tx"><div class="x-title"><b>${esc(e.name)}</b>${e.found && e.version ? `<span class="x-ver">v${esc(e.version)}</span>` : ''}${expertTags(e)}</div>${sub}<div class="x-acts">${acts}</div></div>${e.found ? `<label class="switch"><input type="checkbox" class="x-on" ${e.enabled ? 'checked' : ''} /><i></i></label>` : ''}</div>`;
  row.querySelector('.x-on')?.addEventListener('change', async (ev) => applyExpertsView(await window.api.expertsSet(e.id, { enabled: ev.target.checked })));
  row.querySelector('.x-test')?.addEventListener('click', (ev) => {
    ev.target.disabled = true;
    testExpert(row, { id: e.id }).finally(() => (ev.target.disabled = false));
  });
  row.querySelector('.x-path-btn')?.addEventListener('click', () => pathEditor(row, e));
  row.querySelector('.x-del')?.addEventListener('click', async () => {
    if ((await uiConfirm(T('expertRemoveConfirm', { name: e.name })))) applyExpertsView(await window.api.expertsRemoveCustom(e.id));
  });
  row.querySelector('.x-editc')?.addEventListener('click', () => {
    const c = expertsAllR.find((x) => x.id === e.id);
    openExpertAdd({ name: c.name, path: c.path, argsLine: c.argsLine, output: 'text', readOnly: c.readOnly === true }, e.id);
  });
  return row;
}
function applyExpertsView(r) {
  if (!r || r.error) return r?.error && showToast(r.error, 'error');
  expertsAllR = r.all || [];
  expertsAvail = r.avail || expertsAvail;
  const found = expertsAllR.filter((e) => e.found || e.custom);
  const missing = expertsAllR.filter((e) => !e.found && !e.custom);
  const box = $('expertList');
  box.innerHTML = found.length ? '' : `<div class="hint">${esc(T('expertsFoundNone'))}</div>`;
  found.forEach((e) => box.appendChild(expertRow(e)));
  const mb = $('expertMissing');
  mb.innerHTML = '';
  missing.forEach((e) => mb.appendChild(expertRow(e)));
  mb.closest('details').classList.toggle('hidden', !missing.length);
  $('expertOpts').classList.toggle('hidden', !expertsAvail.length);
  const sel = $('expertDefault');
  sel.innerHTML = expertsAvail.map((x) => `<option value="${esc(x.id)}">${esc(x.name)}</option>`).join('');
  sel.value = expertsAvail.some((x) => x.id === settings.expertDefault) ? settings.expertDefault : expertsAvail[0]?.id || '';
  $('expertAuto').checked = settings.expertAuto !== false;
  $('expertAllowEdits').checked = !!settings.expertAllowEdits;
  renderExpertBar();
}
/** 「▾」弹出其他外援（样式和模型下拉一样） */
function openExpertMenu(anchor, list, onPick) {
  document.getElementById('expertMenu')?.remove();
  const pop = document.createElement('div');
  pop.id = 'expertMenu';
  pop.className = 'pick-pop';
  pop.innerHTML = `<div class="pick-group">${esc(T('expertBarOthers'))}</div>` + list.map((x) => `<div class="pick-item eb-item" data-id="${esc(x.id)}">${expertBadge(x)}<span class="pick-label">${esc(T('expertBarBtn', { name: x.name }))}</span></div>`).join('');
  document.body.appendChild(pop);
  const r = anchor.getBoundingClientRect();
  pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - pop.offsetWidth - 8)) + 'px';
  const below = window.innerHeight - r.bottom - 12;
  if (below < pop.offsetHeight && r.top > below) {
    pop.style.bottom = window.innerHeight - r.top + 6 + 'px';
    pop.classList.add('up');
  } else pop.style.top = r.bottom + 6 + 'px';
  const close = () => {
    pop.remove();
    document.removeEventListener('mousedown', outside, true);
    document.removeEventListener('keydown', esc_, true);
  };
  const outside = (e) => !pop.contains(e.target) && e.target !== anchor && close();
  const esc_ = (e) => e.key === 'Escape' && close();
  pop.querySelectorAll('.pick-item').forEach((it) => {
    it.onmousemove = () => {
      pop.querySelectorAll('.kb').forEach((x) => x.classList.remove('kb'));
      it.classList.add('kb');
    };
    it.onclick = () => {
      close();
      onPick(it.dataset.id);
    };
  });
  setTimeout(() => {
    document.addEventListener('mousedown', outside, true);
    document.addEventListener('keydown', esc_, true);
  });
}
async function refreshExpertsPane(force) {
  const r = await window.api.expertsList(force);
  applyExpertsView(r);
}
/** 添加其他工具：选程序 → 分析用法 → 确认 / 修改 → 测试 → 保存。editId：编辑已添加的 */
function openExpertAdd(draft, editId) {
  const box = $('expertAdd');
  box.classList.remove('hidden');
  const d = draft || { path: '' };
  box.innerHTML = `<div class="x-step1"><div class="x-path"><input class="x-path-in" spellcheck="false" placeholder="${esc(T('expertPathPh'))}" value="${esc(d.path || '')}" /><button type="button" class="ghost small x-browse">${esc(T('expertBrowse'))}</button><button type="button" class="primary small x-analyze">${esc(T('expertAnalyze'))}</button><button type="button" class="ghost small x-close">${esc(T('cancel'))}</button></div><div class="hint">${esc(T('expertPathHow'))}</div><div class="x-msg"></div></div><div class="x-form hidden"></div>`;
  const inp = box.querySelector('.x-path-in');
  const msg = box.querySelector('.x-msg');
  box.querySelector('.x-close').onclick = () => box.classList.add('hidden');
  box.querySelector('.x-browse').onclick = async () => {
    const p = await window.api.expertsPick();
    if (p) inp.value = p;
  };
  const showForm = (f) => {
    const form = box.querySelector('.x-form');
    form.classList.remove('hidden');
    form.innerHTML = `${f.notes ? `<div class="hint x-notes">${esc(T('expertFormNotes', { notes: f.notes }))}</div>` : ''}
      <label class="x-field"><span>${esc(T('expertFormName'))}</span><input class="f-name" value="${esc(f.name || '')}" /></label>
      <label class="x-field"><span>${esc(T('expertFormArgs'))}</span><div class="x-cmd"><code>${esc((f.path || '').split(/[\\/]/).pop())}</code><input class="f-args mono" spellcheck="false" value="${esc(f.argsLine || '')}" /></div></label>
      <div class="hint">${esc(T('expertFormArgsHint'))}</div>
      <div class="x-field"><span>${esc(T('expertFormOutput'))}</span><label class="x-radio"><input type="radio" name="fout" value="text" ${f.output !== 'json' ? 'checked' : ''}/> ${esc(T('expertFormText'))}</label><label class="x-radio"><input type="radio" name="fout" value="json" ${f.output === 'json' ? 'checked' : ''}/> ${esc(T('expertFormJson'))}</label><input class="f-field mono" placeholder="response" value="${esc(f.jsonField || '')}" /></div>
      <label class="x-check"><input type="checkbox" class="f-ro" ${f.readOnly ? 'checked' : ''}/> ${esc(T('expertFormReadOnly'))}</label>
      <div class="x-acts"><button type="button" class="ghost small f-test">${esc(T('expertTest'))}</button><button type="button" class="primary small f-save">${esc(T('expertSave'))}</button></div>
      <div class="x-result"></div>`;
    const read = () => ({
      name: form.querySelector('.f-name').value,
      path: f.path,
      argsLine: form.querySelector('.f-args').value,
      output: form.querySelector('input[name=fout]:checked').value,
      jsonField: form.querySelector('.f-field').value,
      readOnly: form.querySelector('.f-ro').checked,
    });
    form.querySelector('.f-test').onclick = async (ev) => {
      ev.target.disabled = true;
      await testExpert(form, { draft: read() });
      ev.target.disabled = false;
    };
    form.querySelector('.f-save').onclick = async () => {
      const r = await window.api.expertsSaveCustom(read(), editId);
      if (r.error) return (form.querySelector('.x-result').textContent = r.error);
      box.classList.add('hidden');
      applyExpertsView(r);
    };
  };
  box.querySelector('.x-analyze').onclick = async (ev) => {
    const p = inp.value.trim();
    if (!p) return inp.focus();
    ev.target.disabled = true;
    msg.className = 'x-msg';
    msg.innerHTML = `<i class="spin-sm"></i>${esc(T('expertAnalyzing'))}`;
    const r = await window.api.expertsAnalyze(p);
    ev.target.disabled = false;
    if (r.ok) {
      msg.textContent = '';
      showForm(r.draft);
    } else {
      msg.className = 'x-msg err';
      msg.textContent = r.error;
      // 分析不了也可以手动填
      if (!/找不到|not found|运行不了|cannot be run/i.test(r.error)) showForm({ path: p, name: p.split(/[\\/]/).pop(), argsLine: '', output: 'text' });
    }
  };
  if (editId) showForm(d);
  box.scrollIntoView({ block: 'nearest' });
}
$('expertAddBtn').onclick = () => openExpertAdd();
$('expertsRefresh').onclick = async (e) => {
  const b = e.currentTarget;
  if (b.disabled) return;
  b.disabled = true;
  b.classList.add('loading');
  const old = b.textContent;
  b.innerHTML = `<i class="spin-sm"></i>${esc(T('expertsDetecting'))}`;
  try {
    // 检测通常很快：转圈至少显示一小会儿，结束后提示结果，不然像没反应
    await Promise.all([refreshExpertsPane(true), new Promise((r) => setTimeout(r, 700))]);
    showToast(T('expertsDetected', { n: expertsAllR.filter((x) => x.found).length }), 'info');
  } finally {
    b.disabled = false;
    b.classList.remove('loading');
    b.textContent = old;
  }
};
$('expertDefault').onchange = async (e) => (settings = await window.api.saveSettings({ expertDefault: e.target.value }));
$('expertAuto').onchange = async (e) => (settings = await window.api.saveSettings({ expertAuto: e.target.checked }));
$('expertAllowEdits').onchange = async (e) => {
  if (e.target.checked && !(await uiConfirm(T('expertEditsHint')))) return (e.target.checked = false);
  settings = await window.api.saveSettings({ expertAllowEdits: e.target.checked });
};

// 把保存的消息历史重新渲染出来
let toolDiffsOf = null; // 当前对话里改文件的逐行对比（callId -> {rows, add, del}），渲染历史时用
// 长对话：打开时只画最后一段（按用户消息切开），更早的点顶部按钮再画，避免几百个工具卡片一次全画出来卡住
const RENDER_TAIL = 80;
let renderedConv = null; // { messages, start, calls }
let hiddenUsers = 0; // 没画出来的那段里有几条（会显示成气泡的）用户消息：算消息序号时补上
const visibleUser = (m) => m.role === 'user' && !m.expertAsk && !m.autoContinue;
function renderMessages(messages, compact, toolDiffs) {
  toolDiffsOf = toolDiffs || null;
  setSuggestion('');
  hideLongBanner();
  clearLog();
  let start = 0;
  if (messages.length > RENDER_TAIL * 1.5) {
    for (let i = messages.length - RENDER_TAIL; i > 1; i--) if (visibleUser(messages[i])) {
      start = i;
      break;
    }
  }
  const calls = {};
  renderedConv = { messages, compact, start, calls };
  hiddenUsers = 0;
  if (start > 0) {
    let lastPlan = null;
    for (let i = 0; i < start; i++) {
      const m = messages[i];
      if (visibleUser(m)) hiddenUsers++;
      for (const c of m.tool_calls || []) if (c.function?.name === 'update_plan') lastPlan = c;
      if (m.planDone && lastPlan) lastPlan = { function: { arguments: JSON.stringify({ items: allDone(JSON.parse(lastPlan.function.arguments || '{}').items) }) } };
    }
    if (lastPlan) {
      try {
        renderPlan(JSON.parse(lastPlan.function.arguments || '{}').items);
      } catch {}
    }
    addLoadEarlier();
  }
  renderRange(messages, start, messages.length, compact, calls, false);
  foldTools();
  if (planAllDone()) clearPlanDock();
  renderExpertBar();
}
function addLoadEarlier() {
  const b = document.createElement('button');
  b.type = 'button';
  b.id = 'loadEarlier';
  b.className = 'load-earlier';
  b.textContent = T('loadEarlier', { n: renderedConv.start });
  b.onclick = showEarlier;
  $('log').prepend(b);
}
/** 把更早的一段画出来：先照常追加到末尾，再整体挪到最前面；滚动位置保持不动 */
function showEarlier() {
  const rc = renderedConv;
  if (!rc || rc.start <= 0) return;
  const log = $('log');
  let from = 0;
  for (let i = rc.start - RENDER_TAIL * 2; i > 1; i--) if (visibleUser(rc.messages[i])) {
    from = i;
    break;
  }
  const keepFromBottom = log.scrollHeight - log.scrollTop;
  const before = new Set(log.children);
  const stick = stickBottom;
  stickBottom = false;
  // 画旧消息时 addUserMsg / addReplyActs 会把「最新」标记挪到旧消息上：记下来，画完还原
  const latest = [...log.querySelectorAll('.user-acts.latest, .reply-acts.latest')];
  renderRange(rc.messages, from, rc.start, rc.compact, rc.calls, true);
  log.querySelectorAll('.user-acts.latest, .reply-acts.latest').forEach((x) => x.classList.remove('latest'));
  latest.forEach((x) => x.classList.add('latest'));
  const added = [...log.children].filter((x) => !before.has(x));
  const btn = $('loadEarlier');
  const anchor = btn ? btn.nextSibling : log.firstChild;
  for (const el of added) log.insertBefore(el, anchor);
  foldTools();
  for (let i = from; i < rc.start; i++) if (visibleUser(rc.messages[i])) hiddenUsers--;
  rc.start = from;
  if (from <= 0) btn?.remove();
  else if (btn) btn.textContent = T('loadEarlier', { n: from });
  log.scrollTop = log.scrollHeight - keepFromBottom;
  stickBottom = stick;
}
function renderRange(messages, from, to, compact, calls, noPlan) {
  bulkRender = true;
  try {
    renderRangeInner(messages, from, to, compact, calls, noPlan);
  } finally {
    bulkRender = false;
  }
  if (!noPlan) scrollToEnd();
}
function renderRangeInner(messages, from, to, compact, calls, noPlan) {
  for (let i = from; i < to; i++) {
    const m = messages[i];
    if (compact?.upto === i) addCompactDivider();
    if (m.role === 'user' && m.expertAsk) addMsg('expert-ask', esc(T('expertAskMsg', { name: expertName(m.expertAsk) })));
    else if (m.role === 'user' && m.toolImages) continue; // 工具产出的检查缩略图（给模型看的），工具卡片里已经显示过
    else if (m.role === 'user' && m.autoContinue) {
      // 自动「提醒继续」的消息不是用户打的字：显示成一行灰色提示
      const n = document.createElement('div');
      n.className = 'notice-line';
      n.textContent = T('autoContinueNotice');
      append(n);
    } else if (m.role === 'user') addUserMsg(m.attachments ? userHtml(m.userText ?? '', m.attachments) + imgOnly(m.content) : userHtml(m.content), userPayload(m));
    else if (m.role === 'assistant' && m.undoNote) addMsg('note undo-note', esc(m.content));
    else if (m.role === 'assistant') {
      const think = m.thinking || m.reasoning_content;
      if (think && String(think).trim()) append(thinkBlock(think, m.thinkSecs ? T('thinkDone', { n: m.thinkSecs }) : T('thinkDoneNoTime'), false));
      if (m.content) addReplyActs(addMsg('assistant' + (m.expert ? ' from-expert' : ''), (m.expert ? expertTag(expertName(m.expert) + (m.expertModel ? `（${m.expertModel}）` : '')) : '') + md(m.content)), typeof m.content === 'string' ? m.content : '', m.secs);
      if (m.outputs || m.secretFiles) addOutputs(m.outputs, m.secretFiles);
      if (m.stopped) {
        // 回答写到一半停止了：下面标一行，用户知道这段不完整（可以说「继续」接着写）
        const n = document.createElement('div');
        n.className = 'notice-line';
        n.textContent = T('stopped');
        append(n);
      }
      for (const c of m.tool_calls || []) {
        let args = {};
        try {
          args = JSON.parse(c.function.arguments || '{}');
        } catch {}
        calls[c.id] = { name: c.function.name, args };
        if (c.function.name === 'update_plan') noPlan || renderPlan(args.items);
        else renderTool({ id: c.id, ...calls[c.id], status: 'running' });
      }
      // 最终回答时主进程自动把清单打了勾（模型没有再调 update_plan）
      if (m.planDone && planItems && !noPlan) renderPlan(allDone(planItems));
    } else if (m.role === 'tool') {
      const call = calls[m.tool_call_id] || { name: '?' };
      renderTool({ id: m.tool_call_id, ...call, status: 'done', result: m.content, diff: toolDiffsOf?.[m.tool_call_id] });
      // 生成的图片：从工具结果里取出保存路径（相对工作区），显示预览
      const voiced = call.name === 'text_to_speech' && /(?:已保存配音|Saved voice-over) (.+?)(?:（| \()/.exec(m.content || '');
      if (voiced && settings.workspace) showToolAudio(m.tool_call_id, settings.workspace.replace(/[\\/]+$/, '') + '/' + voiced[1]);
      const saved = call.name === 'generate_image' && /(?:已保存图片|Saved image) (.+?)(?:（| \()/.exec(m.content || '');
      if (saved && settings.workspace) showToolImage(m.tool_call_id, settings.workspace.replace(/[\\/]+$/, '') + '/' + saved[1]);
      const video = call.name === 'generate_video' && /(?:已生成视频并保存到|Video saved to) (.+?\.mp4)/.exec(m.content || '');
      // 新版本工具结果里是完整路径（没关联文件夹时也能找到），老记录是相对工作区的路径
      if (video && /^(\/|[A-Za-z]:[\\/])/.test(video[1])) showToolVideo(m.tool_call_id, video[1]);
      else if (video && settings.workspace) showToolVideo(m.tool_call_id, settings.workspace.replace(/[\\/]+$/, '') + '/' + video[1]);
      // 录屏、剪辑出来的视频（结果里是完整路径）
      const cut = (call.name === 'screen_record' || call.name === 'video_edit') && /(?:录屏已保存：|成片已生成：|Recording saved: |Video created: )(.+?\.mp4)/.exec(m.content || '');
      if (cut) showToolVideo(m.tool_call_id, cut[1], true);
      if (call.name === 'browser_check') {
        for (const x of String(m.content || '').matchAll(/^(?:截图（\d+px）：|Screenshot \(\d+px\): )(.+\.jpg)$/gm)) showToolImageGrid(m.tool_call_id, x[1]);
      }
      if (call.name === 'browser_capture') {
        const shots = [...String(m.content || '').matchAll(/^(?:已保存截图|Saved screenshot) (.+\.png)$/gm)].map((x) => x[1]);
        for (const f of shots) shots.length > 1 ? showToolImageGrid(m.tool_call_id, f) : showToolImage(m.tool_call_id, f);
      }
      if (call.name === 'generate_images' && settings.workspace) {
        for (const mm of String(m.content || '').matchAll(/^(?:已保存|Saved) (.+\.(?:png|jpe?g|webp))$/gim)) showToolImageGrid(m.tool_call_id, settings.workspace.replace(/[\\/]+$/, '') + '/' + mm[1]);
      }
    }
  }
}

// ---------- 侧边栏：历史对话 ----------
function timeAgo(t) {
  const d = (Date.now() - t) / 1000;
  if (d < 60) return T('justNow');
  if (d < 3600) return T('minAgo', { n: Math.floor(d / 60) });
  if (d < 86400) return T('hourAgo', { n: Math.floor(d / 3600) });
  return new Date(t).toLocaleDateString(lang() === 'en' ? 'en-US' : 'zh-CN');
}
// 侧边栏有两个视图：历史对话 / 已归档
let showArchived = false;
// 历史对话按时间分组
var folderLabels = new Map(); // 侧栏里文件夹显示的名字（同名的带上一级目录）
const folderLabel = (k) => folderLabels.get(k) || baseName(k);
function convGroup(t) {
  const d0 = new Date();
  d0.setHours(0, 0, 0, 0);
  const day = 86400000;
  if (t >= d0.getTime()) return 'grpToday';
  if (t >= d0.getTime() - day) return 'grpYesterday';
  if (t >= d0.getTime() - 7 * day) return 'grpWeek';
  if (t >= d0.getTime() - 30 * day) return 'grpMonth';
  return 'grpOlder';
}
let convQuery = '';
// 侧边栏里就地改名：回车保存，Esc 取消
function startRename(el, c) {
  const t = el.querySelector('.t');
  const inp = document.createElement('input');
  inp.className = 'conv-rename';
  inp.value = c.title;
  t.replaceWith(inp);
  el.classList.add('editing');
  inp.focus();
  inp.select();
  let done = false;
  const finish = async (save) => {
    if (done) return;
    done = true;
    if (save && inp.value.trim() && inp.value.trim() !== c.title) await window.api.renameConv(c.id, inp.value);
    refreshConvs();
  };
  inp.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.isComposing) finish(true);
    if (e.key === 'Escape') finish(false);
  };
  inp.onblur = () => finish(true);
  inp.onclick = (e) => e.stopPropagation();
}
const CONV_ICONS = {"archive":"<svg viewBox=\"0 0 24 24\"><rect x=\"3\" y=\"4\" width=\"18\" height=\"5\" rx=\"1.5\"/><path d=\"M5 9v9a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9M10 13h4\"/></svg>","unarchive":"<svg viewBox=\"0 0 24 24\"><path d=\"M3 12a9 9 0 1 0 3-6.7L3 8\"/><path d=\"M3 3v5h5\"/></svg>","del":"<svg viewBox=\"0 0 24 24\"><path d=\"M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3\"/></svg>","rename":"<svg viewBox=\"0 0 24 24\"><path d=\"M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z\"/><path d=\"m13.5 6.5 4 4\"/></svg>"};
// 侧边栏的一条对话。flat：不分组时（搜索、已归档）标出文件夹
function convItem(c, { flat, needConfirm }) {
  const el = document.createElement('div');
  el.className = 'conv' + (c.id === currentConvId ? ' active' : '') + (selectMode ? ' selecting' : '') + (selectedConvs.has(c.id) ? ' selected' : '');
  el.dataset.id = c.id;
  const badge = needConfirm.has(c.id) && c.id !== currentConvId
    ? `<span class="conv-badge confirm" title="${esc(T('bgNeedConfirm'))}">${esc(T('bgNeedConfirm'))}</span>`
    : runningConvs.has(c.id)
      ? `<span class="conv-badge run" title="${esc(T('bgRunning'))}"></span>`
      : unreadConvs.has(c.id)
        ? `<span class="conv-badge unread" title="${esc(T('bgNewResult'))}"></span>`
        : '';
  const archBtn = showArchived
    ? `<button class="c-unarch" title="${esc(T('unarchive'))}">${CONV_ICONS.unarchive}</button>`
    : `<button class="c-arch" title="${esc(T('archive'))}">${CONV_ICONS.archive}</button>`;
  const where = flat ? `<span class="c-where" title="${esc(c.workspace || '')}">${esc(c.workspace ? folderLabel(c.workspace) : T('noFolder'))}</span>` : '';
  el.innerHTML = `<span class="conv-check"></span><div class="c-row"><div class="t">${badge}${esc(c.title)}</div><span class="c-time" title="${esc(new Date(c.updatedAt).toLocaleString())}">${esc(timeAgo(c.updatedAt))}</span></div>${where}<div class="conv-acts"><button class="c-ren" title="${esc(T('rename'))}">${CONV_ICONS.rename}</button>${archBtn}<button class="del" title="${esc(T('delete'))}">${CONV_ICONS.del}</button></div>`;
  el.onclick = (e) => {
    if (selectMode || e.metaKey || e.ctrlKey) return toggleSelect(c.id, e.shiftKey);
    openConv(c.id);
  };
  el.querySelector('.c-ren').onclick = (e) => {
    e.stopPropagation();
    startRename(el, c);
  };
  el.oncontextmenu = (e) => {
    e.preventDefault();
    const at = { getBoundingClientRect: () => ({ left: e.clientX, right: e.clientX, top: e.clientY, bottom: e.clientY }), contains: () => false };
    popMenu(at, [{ label: T('rename'), value: 'ren' }, { label: T('exportMd'), value: 'export' }], (v) => (v === 'export' ? exportConvCmd(c.id) : startRename(el, c)));
  };
  el.querySelector('.t').ondblclick = (e) => {
    e.stopPropagation();
    startRename(el, c);
  };
  el.querySelector('.c-arch, .c-unarch').onclick = async (e) => {
    e.stopPropagation();
    if (running && c.id === currentConvId) return showToast(T('waitTask'));
    const ok = await window.api.archiveConv(c.id, !showArchived);
    if (!ok) return;
    if (!showArchived && c.id === currentConvId) clearLog();
    if (showArchived && c.id === currentConvId) $('archNotice')?.remove();
    showToast(showArchived ? T('unarchivedToast') : T('archivedToast', { title: c.title }), 'info');
    refreshConvs();
  };
  el.querySelector('.del').onclick = async (e) => {
    e.stopPropagation();
    if (!(await uiConfirm(T('deleteChatConfirm', { title: c.title })))) return;
    await window.api.deleteConv(c.id);
    if (c.id === currentConvId) clearLog();
    refreshConvs();
  };
  return el;
}
const FOLDER_ICONS = {
  arrow: '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>',
  folder: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/></svg>',
  chat: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.4A8 8 0 1 1 21 12z"/></svg>',
  plus: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
};
function folderCollapsed() {
  try {
    return new Set(JSON.parse(localStorage.getItem('folderCollapsed') || '[]'));
  } catch {
    return new Set();
  }
}
function saveFolderCollapsed(set) {
  try {
    localStorage.setItem('folderCollapsed', JSON.stringify([...set].slice(-100)));
  } catch {}
}
/** 新对话：folder 为空 = 不关联文件夹（纯聊天） */
async function newChatIn(folder) {
  // 当前任务在跑也能新开（跟顶部「新对话」一样，原来的任务在后台继续）
  settings = await window.api.setWorkspace(folder || '');
  currentConvId = null;
  setRunning(false);
  renderWorkspace();
  clearLog();
  refreshConvs();
  $('input').focus();
}
async function refreshConvs() {
  const { list, currentId, archivedCount, running: runIds = [], confirming = [] } = await window.api.listConvs(showArchived, convQuery);
  if (!expectRun) currentConvId = currentId;
  updateWsClear();
  runningConvs.clear();
  runIds.forEach((id) => runningConvs.add(id));
  const needConfirm = new Set([...confirming, ...confirmQueue.keys()]);
  $('sideLabel').textContent = T(showArchived ? 'archived' : 'history');
  $('archBack').classList.toggle('hidden', !showArchived);
  const entry = $('archEntry');
  entry.classList.toggle('hidden', showArchived || !archivedCount);
  if (!showArchived) entry.textContent = T('archivedEntry', { n: archivedCount || 0 });
  const box = $('convList');
  box.innerHTML = list.length ? '' : `<div class="conv-empty">${esc(T(convQuery ? 'searchEmpty' : showArchived ? 'archivedEmpty' : 'noChats'))}</div>`;
  const shown = []; // 实际显示出来的（折叠的分组不算），Shift 多选按这个顺序
  const addItem = (c, flat) => {
    box.appendChild(convItem(c, { flat, needConfirm }));
    shown.push(c.id);
  };
  if (convQuery || showArchived) {
    // 搜索结果和已归档列表：不分组，标出文件夹
    for (const c of list) addItem(c, true);
  } else {
    // 按文件夹分组（最近用过的在前），「未关联文件夹」也是一组；每条对话右边显示时间
    const groups = new Map();
    for (const c of list) {
      const k = c.workspace || '';
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(c);
    }
    const collapsed = folderCollapsed();
    // 同名文件夹（比如好几个都叫 work）：名字后面带上一级目录，分得清是哪个
    const nameCount = {};
    for (const k of groups.keys()) if (k) nameCount[baseName(k)] = (nameCount[baseName(k)] || 0) + 1;
    folderLabels = new Map([...groups.keys()].filter(Boolean).map((k) => [k, nameCount[baseName(k)] > 1 ? `${baseName(k)} · ${baseName(k.replace(/[\\/]+[^\\/]+[\\/]*$/, '')) || '/'}` : baseName(k)]));
    for (const [k, items] of groups) {
      // 只有一个对话的文件夹：不单独占一行标题，对话后面标出文件夹名
      if (k && items.length === 1 && !collapsed.has(k)) {
        addItem(items[0], true);
        continue;
      }
      const fold = collapsed.has(k);
      const h = document.createElement('div');
      h.className = 'folder-group' + (fold ? ' folded' : '') + ((settings.workspace || '') === k && !currentConvId ? ' current' : '');
      h.title = k || T('noFolderTip');
      h.innerHTML = `<span class="fg-arrow">${FOLDER_ICONS.arrow}</span><span class="fg-ic">${k ? FOLDER_ICONS.folder : FOLDER_ICONS.chat}</span><span class="fg-name">${esc(k ? folderLabel(k) : T('noFolder'))}</span><span class="fg-count">${items.length}</span><button class="fg-new" type="button" title="${esc(T(k ? 'newChatInFolder' : 'newChat'))}">${FOLDER_ICONS.plus}</button>`;
      h.onclick = () => {
        const set = folderCollapsed();
        set.has(k) ? set.delete(k) : set.add(k);
        saveFolderCollapsed(set);
        refreshConvs();
      };
      h.querySelector('.fg-new').onclick = (e) => {
        e.stopPropagation();
        newChatIn(k);
      };
      box.appendChild(h);
      if (!fold) for (const c of items) addItem(c, false);
    }
  }
  visibleConvIds = shown;
  for (const id of [...selectedConvs]) if (!visibleConvIds.includes(id)) selectedConvs.delete(id);
  updateBatchBar();
}

// ---------- 批量选择：删除 / 归档 ----------
var selectMode = false;
var selectedConvs = new Set();
var visibleConvIds = [];
var lastPicked = null;
function setSelectMode(on) {
  selectMode = on;
  if (!on) selectedConvs.clear();
  lastPicked = null;
  refreshConvs();
}
function toggleSelect(id, range) {
  if (!selectMode) selectMode = true;
  if (range && lastPicked && visibleConvIds.includes(lastPicked)) {
    // Shift 点选：选中上次点的和这次之间的全部
    const a = visibleConvIds.indexOf(lastPicked);
    const b = visibleConvIds.indexOf(id);
    for (const x of visibleConvIds.slice(Math.min(a, b), Math.max(a, b) + 1)) selectedConvs.add(x);
  } else if (selectedConvs.has(id)) selectedConvs.delete(id);
  else selectedConvs.add(id);
  lastPicked = id;
  refreshConvs();
}
function updateBatchBar() {
  $('batchBar').classList.toggle('hidden', !selectMode);
  $('selectBtn').classList.toggle('hidden', selectMode);
  $('batchCount').textContent = T('batchCount', { n: selectedConvs.size });
  const all = visibleConvIds.length && visibleConvIds.every((id) => selectedConvs.has(id));
  $('batchAll').textContent = T(all ? 'selectNone' : 'selectAll');
  $('batchArch').textContent = T(showArchived ? 'unarchive' : 'archive');
  $('batchDel').disabled = $('batchArch').disabled = !selectedConvs.size;
}
$('selectBtn').onclick = () => setSelectMode(true);
$('batchCancel').onclick = () => setSelectMode(false);
$('batchAll').onclick = () => {
  const all = visibleConvIds.every((id) => selectedConvs.has(id));
  if (all) selectedConvs.clear();
  else visibleConvIds.forEach((id) => selectedConvs.add(id));
  refreshConvs();
};
async function batchApply(fn) {
  let done = 0;
  let skipped = 0;
  for (const id of [...selectedConvs]) {
    if (runningConvs.has(id)) {
      skipped++;
      continue;
    }
    if (await fn(id)) {
      done++;
      if (id === currentConvId) clearLog();
    } else skipped++;
  }
  return { done, skipped };
}
$('batchDel').onclick = async () => {
  const n = selectedConvs.size;
  if (!n || !(await uiConfirm(T('batchDeleteConfirm', { n })))) return;
  const r = await batchApply((id) => window.api.deleteConv(id));
  showToast(T('batchDeleted', { n: r.done }) + (r.skipped ? T('batchSkipped', { n: r.skipped }) : ''), 'info');
  setSelectMode(false);
};
$('batchArch').onclick = async () => {
  if (!selectedConvs.size) return;
  const r = await batchApply((id) => window.api.archiveConv(id, !showArchived));
  showToast(T(showArchived ? 'batchUnarchived' : 'batchArchived', { n: r.done }) + (r.skipped ? T('batchSkipped', { n: r.skipped }) : ''), 'info');
  setSelectMode(false);
};
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && selectMode && !document.querySelector('.modal:not(.hidden)')) setSelectMode(false);
});
{
  let t;
  $('convSearch').addEventListener('input', (e) => {
    clearTimeout(t);
    t = setTimeout(() => {
      convQuery = e.target.value.trim();
      refreshConvs();
    }, 200);
  });
  $('convSearch').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.target.value = '';
      convQuery = '';
      refreshConvs();
    }
  });
}
$('archEntry').onclick = () => {
  showArchived = true;
  refreshConvs();
};
$('archBack').onclick = () => {
  showArchived = false;
  refreshConvs();
};
async function openConv(id) {
  const c = await window.api.openConv(id);
  if (!c) return;
  if (c.missing) {
    showToast(T('convMissing'), 'info');
    if (currentConvId === id) clearLog();
    refreshConvs();
    return;
  }
  currentConvId = c.id;
  unreadConvs.delete(c.id);
  if (c.workspaceMissing) {
    showToast(T('workspaceMissing'), 'info');
    c.workspace = settings.workspace;
  }
  settings.workspace = c.workspace || '';
  renderWorkspace();
  renderMessages(c.messages, c.compact, c.toolDiffs);
  currentCpOrdinals = c.cpOrdinals || [];
  if (c.lastCheckpoint && !c.running) renderUndoBar(c.lastCheckpoint);
  if (c.interrupted && !c.running) renderInterruptedBar(c.id);
  window.api.convContext().then((ctx) => currentConvId === c.id && renderCtx(ctx));
  streamEl = null;
  thinkingEl = null;
  if (c.running) {
    runningConvs.add(c.id);
    if (c.partialThink && !c.partial) {
      addThinkDelta(c.partialThink, c.thinkAt);
    }
    if (c.partial) {
      streamText = c.partial;
      streamEl = document.createElement('div');
      streamEl.className = 'msg assistant';
      append(streamEl);
      renderStream(false);
    } else if (!c.partialThink) showThinking(T('thinking'));
  }
  setRunning(runningConvs.has(c.id));
  drawQueue();
  if (!c.running && msgQueues.has(c.id)) setTimeout(() => flushQueue(c.id, !queueHold.delete(c.id)), 0);
  if (pendingAsks.has(c.id) && !confirmQueue.has(c.id)) showAskCard(pendingAsks.get(c.id));
  if (confirmQueue.has(c.id)) {
    showConfirm(confirmQueue.get(c.id));
    confirmQueue.delete(c.id);
  }
  if (c.archived) {
    const n = document.createElement('div');
    n.id = 'archNotice';
    n.className = 'arch-notice';
    n.textContent = T('archivedNotice');
    $('log').prepend(n);
  }
  refreshConvs();
}
$('newBtn').onclick = async () => {
  await window.api.newConv();
  settings.workspace = ''; // 新对话默认不关联文件夹（纯聊天）
  currentConvId = null;
  setRunning(false);
  renderWorkspace();
  clearLog();
  refreshConvs();
  $('input').focus();
};

// ---------- 顶栏：工作目录、模型 ----------
// 一个下拉框两组：平台模型（扣会员额度）+ 我的 Key（填了 Key 的厂商，不扣额度），选哪个用哪个
// 选着本机 AI 工具时：思考档位用不上，先藏起来；输入框提示写给谁发；「换个 AI 回答」里不列它自己
function applyModelMode() {
  const xp = !!settings?.chatExpert && expertsAvail.some((x) => x.id === settings.chatExpert);
  $('effortSel').nextElementSibling?.classList.toggle('hidden', xp);
  if (!suggestion) $('input').placeholder = inputPh();
  if (document.getElementById('expertBar')) renderExpertBar();
}
// 输入框的提示：选着本机 AI 工具时写「给 Claude Code 发消息…」
function inputPh() {
  const id = settings?.chatExpert;
  return id && expertsAvail.some((x) => x.id === id) ? T('inputPhExpert', { name: expertName(id) }) : T('inputPh');
}
function currentModelValue() {
  if (settings.chatExpert && expertsAvail.some((x) => x.id === settings.chatExpert)) return 'X::' + settings.chatExpert;
  if (settings.useOwnKey) {
    const cur = settings.selectedModels[settings.provider] || settings.allModels[settings.provider]?.[0]?.id;
    return 'O::' + settings.provider + '::' + cur;
  }
  return 'P::' + settings.platformModel;
}
function renderModelSel() {
  const sel = $('modelSel');
  sel.innerHTML = '';
  renderPlatformModels(sel);
  for (const [pid, p] of Object.entries(settings.providers)) {
    const models = settings.allModels[pid];
    if (!models.length || !settings.hasKey[pid]) continue;
    const g = document.createElement('optgroup');
    g.label = T('ownKeyGroup', { name: pName(p) });
    for (const m of models) {
      const o = document.createElement('option');
      o.value = 'O::' + pid + '::' + m.id;
      o.textContent = mLabel(m).replace(/\s*[（(][^）)]*[）)]\s*$/, '').trim();
      g.appendChild(o);
    }
    sel.appendChild(g);
  }
  // 本机的 AI 工具（Claude Code、Codex…）：选中后消息直接交给它回答，用用户自己的账号，不扣额度
  if (expertsAvail.length) {
    const g = document.createElement('optgroup');
    g.label = T('localAiGroup');
    for (const x of expertsAvail) {
      const o = document.createElement('option');
      o.value = 'X::' + x.id;
      const h = expertHealth[x.id];
      o.textContent = x.name + (h && !h.ok ? ' · ' + T(h.notLoggedIn ? 'expertNeedsLogin' : 'expertUnavailable') : '');
      g.appendChild(o);
    }
    sel.appendChild(g);
  }
  sel.value = currentModelValue();
  if (!sel.value && sel.options.length) sel.selectedIndex = 0;
  applyModelMode();
  $('effortSel').value = settings.effort || 'standard';
}
function renderWorkspace() {
  setTimeout(renderPlanChip, 0);
  const w = settings.workspace;
  $('wsName').textContent = w ? baseName(w) : T('noFolderBtn');
  $('wsBtn').classList.toggle('ws-none', !w);
  $('wsBtn').title = w && w === settings.defaultWorkspace ? T('defaultWsTitle', { path: w }) : w || T('noFolderBtnTip');
  renderExtraFolders();
  updateWsClear();
}
// 选了文件夹但还没开始聊：可以点 × 取消关联（选错了、只想纯聊天）；聊起来以后文件夹跟着对话走，换文件夹会开新对话
function updateWsClear() {
  const b = $('wsClear');
  if (!b) return;
  b.classList.toggle('hidden', !settings.workspace || !!currentConvId || running);
  b.title = T('wsClearTip');
}
$('wsClear').onclick = async () => {
  if (running || currentConvId) return;
  await newChatIn('');
  showToast(T('wsCleared'), 'info');
};
// 对话关联的其他文件夹：工作文件夹旁边一排小标签，点 × 移除；「+」再加一个
async function renderExtraFolders(list) {
  const w = settings.workspace;
  $('wsAdd').classList.toggle('hidden', !w);
  $('wsAdd').title = T('extraAddTip');
  if (!list) list = w ? await window.api.extraFolders() : [];
  const box = $('wsExtras');
  box.innerHTML = (list || []).map((p) => `<span class="ws-extra" title="${esc(p)}">${esc(baseName(p))}<button type="button" data-rm="${esc(p)}" title="${esc(T('extraRemoveTip'))}">×</button></span>`).join('');
}
$('wsAdd').onclick = async () => {
  if (running) return showToast(T('extraBusy'));
  const r = await window.api.addExtraFolder();
  if (!r) return;
  if (r.error) showToast(r.error);
  else showToast(T('extraAdded'), 'info');
  renderExtraFolders(r.list);
};
$('wsExtras').onclick = async (e) => {
  const b = e.target.closest('button[data-rm]');
  if (!b) return;
  if (running) return showToast(T('extraBusy'));
  const r = await window.api.removeExtraFolder(b.dataset.rm);
  renderExtraFolders(r.list);
};
enhanceSelect($('modelSel'), { className: 'pick-model' });
enhanceSelect($('effortSel'), { className: 'pick-effort' });
// 思考档位：快速 / 标准 / 深入（所有对话共用；深入会多用一些额度）
$('effortSel').onchange = async (e) => {
  settings = await window.api.saveSettings({ effort: e.target.value });
  if (e.target.value === 'deep') showToast(T('effortDeepHint'), 'info');
};
enhanceSelect($('approvalSel'), { up: true, className: 'pick-perm' });
for (const id of ['approvalSel2', 'uiZoom', 'autoArchiveDays', 'fontFamily', 'language', 'sfType', 'fbType', 'expertDefault', 'remoteBrowseScope']) enhanceSelect($(id), { className: 'pick-field' });
$('modelSel').onchange = (e) => pickModel(e.target.value);
// 这次任务大部分时间在等模型出字：回答下面提示一次可以换更快的模型，一键切换（只影响之后的消息）
function addSpeedTip(tip) {
  const d = document.createElement('div');
  d.className = 'speed-tip';
  d.innerHTML = `<span>${esc(T('speedTip', { pct: tip.waitPct, speed: tip.speed, name: tip.name }))}</span><button type="button" class="small primary">${esc(T('speedTipSwitch', { name: tip.name }))}</button><button type="button" class="small ghost">${esc(T('speedTipNo'))}</button>`;
  const [yes, no] = d.querySelectorAll('button');
  yes.onclick = async () => {
    if (await pickModel('P::' + tip.model)) {
      $('modelSel').value = 'P::' + tip.model;
      showToast(T('speedTipDone', { name: tip.name }), 'info');
      d.remove();
    }
  };
  no.onclick = () => d.remove();
  $('log').appendChild(d);
  d.scrollIntoView({ block: 'nearest' });
}
// ---------- 模型推荐提示：任务和模型明显不搭时，输入框上方一行，可一键换、可关；同一类只提示一次 ----------
const loopTipConvs = new Set(); // 已经提示过「换个更稳的模型」的对话
function modelTipSeen() {
  try {
    return JSON.parse(localStorage.getItem('modelTipSeen') || '{}');
  } catch {
    return {};
  }
}
function modelTipCheck(images) {
  $('modelTip')?.remove();
  if (!window.ModelTips || settings.useOwnKey || (settings.chatExpert && expertsAvail.some((x) => x.id === settings.chatExpert))) return null;
  const models = settings.platformModels || [];
  const tip = ModelTips.check({ model: models.find((x) => x.value === settings.platformModel), models, level: userLevel(), images, workspace: !!settings.workspace, seen: modelTipSeen() });
  if (!tip) return null;
  if (!tip.block) {
    try {
      localStorage.setItem('modelTipSeen', JSON.stringify({ ...modelTipSeen(), [tip.rule]: 1 }));
    } catch {}
  }
  if (tip.to) showModelTip(tip);
  return tip;
}
function showModelTip(tip) {
  const name = ((lang() === 'en' && tip.to.labelEn) || tip.to.label).replace(/\s*[（(][^）)]*[）)]\s*$/, '').trim();
  const d = document.createElement('div');
  d.id = 'modelTip';
  d.className = 'model-tip';
  d.innerHTML = `<span>${esc(T('modelTip_' + tip.rule, { name }))}</span><button type="button" class="small">${esc(T('modelTipSwitch'))}</button><button type="button" class="small ghost" title="${esc(T('modelTipClose'))}">×</button>`;
  const [yes, no] = d.querySelectorAll('button');
  yes.onclick = async () => {
    if (await pickModel('P::' + tip.to.value)) {
      $('modelSel').value = 'P::' + tip.to.value;
      showToast(T('modelTipDone', { name }), 'info');
      d.remove();
    }
  };
  no.onclick = () => d.remove();
  $('input').closest('.composer-box').before(d);
}
/** 切换模型（顶部下拉框、「换个模型重答」共用）。返回 false：没切成（比如需要更高会员） */
async function pickModel(v) {
  if (v.startsWith('X::')) {
    const id = v.slice(3);
    settings = await window.api.saveSettings({ chatExpert: id });
    applyModelMode();
    showToast(T('chatExpertPicked', { name: expertName(id) }), 'info');
    checkChatExpert(id, false);
    return true;
  }
  if (v.startsWith('P::')) {
    const m = settings.platformModels.find((x) => x.value === v.slice(3));
    if (m && m.minPlanLevel > userLevel()) {
      sel_revert();
      openPlans('plan_required', m.minPlanLevel);
      return false;
    }
    settings = await window.api.saveSettings({ platformModel: v.slice(3), useOwnKey: false, chatExpert: '' });
    applyModelMode();
    renderQuota();
    return true;
  }
  const [, provider, model] = v.split('::');
  settings = await window.api.saveSettings({ useOwnKey: true, provider, models: { [provider]: model }, chatExpert: '' });
  applyModelMode();
  renderQuota();
  return true;
}
// 切到「全部自动执行」先确认风险；取消就退回原来的选项
async function confirmApprovalAll(sel, prev) {
  if (sel.value !== 'all' || prev === 'all') return true;
  if ((await uiConfirm(T('approvalAllConfirm')))) return true;
  sel.value = prev;
  return false;
}
function markApproval() {
  document.querySelector('.composer .perm')?.classList.toggle('perm-all', $('approvalSel').value === 'all');
}
$('approvalSel').onchange = async (e) => {
  if (!(await confirmApprovalAll(e.target, settings.approval))) return;
  settings = await window.api.saveSettings({ approval: e.target.value });
  markApproval();
};
$('approvalSel2').addEventListener('change', (e) => confirmApprovalAll(e.target, settings.approval));
$('wsBtn').onclick = async () => {
  if (running) return;
  const r = await window.api.chooseWorkspace();
  if (!r) return;
  settings.workspace = r.path;
  renderWorkspace();
  if (r.attached) {
    // 正在聊的对话直接关联上这个文件夹，接着聊
    showToast(T('folderAttached', { name: baseName(r.path) }), 'info');
  } else {
    currentConvId = null;
    clearLog();
  }
  refreshConvs();
};

// ---------- 发送 ----------
// ---------- 下一句建议：输入框为空时显示成灰字，按 Tab 填入 ----------
let suggestion = '';
function setSuggestion(text) {
  suggestion = text || '';
  const inp = $('input');
  inp.placeholder = suggestion || inputPh();
  inp.classList.toggle('has-suggest', !!suggestion);
  $('suggestHint').classList.toggle('hidden', !suggestion || !!inp.value);
}
$('input').addEventListener('input', () => $('suggestHint').classList.toggle('hidden', !suggestion || !!$('input').value));

// ---------- 图片上标注「AI生成」：关闭前说明责任，确认后立即保存 ----------
$('imageWatermark').onchange = async (e) => {
  if (!e.target.checked && !(await uiConfirm(T('imageWatermarkOffConfirm')))) {
    e.target.checked = true;
    return;
  }
  settings = await window.api.saveSettings({ imageWatermark: e.target.checked });
};

// ---------- 左侧会话栏：一键隐藏 / 展开（Ctrl/⌘ + B），记住上次的状态 ----------
function setSideCollapsed(v) {
  document.body.classList.toggle('side-collapsed', v);
  $('sideToggle').title = T(v ? 'sideShow' : 'sideHide') + (navigator.platform.startsWith('Mac') ? '（⌘B）' : '（Ctrl+B）');
  try {
    localStorage.setItem('sideCollapsed', v ? '1' : '');
  } catch {}
}
try {
  setSideCollapsed(localStorage.getItem('sideCollapsed') === '1');
} catch {
  setSideCollapsed(false);
}
$('sideToggle').onclick = () => setSideCollapsed(!document.body.classList.contains('side-collapsed'));
$('sideNew').onclick = () => $('newBtn').click();
// Ctrl+`：打开 / 收起终端（两个系统都是 Ctrl，和 VS Code 一样；按钮平时隐藏着，这是不用找按钮的入口）
document.addEventListener('keydown', (e) => {
  if (!e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || (e.key !== '`' && e.code !== 'Backquote')) return;
  if (document.querySelector('.modal:not(.hidden)')) return;
  if (e.target?.closest?.('.xterm')) return; // 终端里按的：终端自己已经处理了，别再切换一次
  e.preventDefault();
  $('termBtn').click();
});
// 收起 / 展开侧栏：Mac 上 ⌘B，Windows 上 Ctrl+B。焦点在终端里时不拦（Ctrl+B 是命令行常用键：光标左移、tmux 前缀）
document.addEventListener('keydown', (e) => {
  const isMac = /Mac/.test(navigator.platform);
  const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  if (!mod || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'b') return;
  if (e.target?.closest?.('.xterm')) return;
  e.preventDefault();
  $('sideToggle').click();
});

// ---------- 上下文用量：输入框旁的小圆圈，点开看明细、手动整理 ----------
let ctxNow = null;
const fmtK = (n) => (n >= 10000 ? (n / 1000).toFixed(0) + 'k' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n || 0));
function ctxPct(ctx) {
  return Math.min(100, Math.round((ctx.used / ctx.limit) * 100));
}
function renderCtx(ctx) {
  ctxNow = ctx && ctx.limit ? ctx : null;
  const el = $('ctxRing');
  if (!ctxNow) {
    el.classList.add('hidden');
    $('ctxPop').classList.add('hidden');
    return;
  }
  const pct = ctxPct(ctxNow);
  el.classList.remove('hidden');
  el.classList.toggle('warn', pct >= 60 && pct < 80);
  el.classList.toggle('hot', pct >= 80);
  const C = 2 * Math.PI * 7.5;
  el.querySelector('.fg').style.strokeDasharray = `${((C * Math.max(pct, 2)) / 100).toFixed(1)} ${C.toFixed(1)}`;
  el.querySelector('.ctx-pct').textContent = pct + '%';
  el.title = T('ctxTitle', { pct });
  if (!$('ctxPop').classList.contains('hidden')) fillCtxPop();
}
function fillCtxPop() {
  const c = ctxNow;
  const pop = $('ctxPop');
  if (!c) return pop.classList.add('hidden');
  const pct = ctxPct(c);
  const rows = [
    ['messages', T('ctxMessages'), c.messages],
    ['tools', T('ctxTools'), c.tools],
    ['system', T('ctxSystem'), c.system],
  ];
  const bar = rows.map(([k, , v]) => `<i class="seg ${k}" style="width:${Math.min(100, (v / c.limit) * 100).toFixed(2)}%"></i>`).join('');
  pop.innerHTML = `<div class="cp-head"><b>${esc(T('ctxHead'))}</b><span>${c.estimated ? '≈' : ''}${fmtK(c.used)} / ${fmtK(c.limit)}</span></div>
    <div class="cp-pct">${esc(T('ctxUsedPct', { pct }))}</div>
    <div class="cp-bar">${bar}</div>
    ${rows.map(([k, label, v]) => `<div class="cp-row"><i class="dot ${k}"></i><span>${esc(label)}</span><span class="v">${fmtK(v)}</span><span class="p">${((v / c.limit) * 100).toFixed(1)}%</span></div>`).join('')}
    <div class="cp-row free"><i class="dot"></i><span>${esc(T('ctxFree'))}</span><span class="v">${fmtK(Math.max(0, c.limit - c.used))}</span><span class="p">${(100 - Math.min(100, (c.used / c.limit) * 100)).toFixed(1)}%</span></div>
    <div class="cp-note">${esc(T('ctxNote'))}${c.compacts ? ' ' + esc(T('ctxCompacts', { n: c.compacts })) : ''}</div>
    <button class="primary small cp-btn" type="button" ${running ? 'disabled' : ''}>${esc(T(running ? 'ctxBusy' : 'ctxCompactNow'))}</button>`;
  pop.querySelector('.cp-btn').onclick = async (e) => {
    const b = e.currentTarget;
    b.disabled = true;
    b.textContent = T('ctxCompacting');
    const r = await window.api.compactConv();
    if (r?.ok) {
      showToast(T('ctxCompactOk'), 'info');
      pop.classList.add('hidden');
    } else {
      showToast(compactFailText(r));
      b.disabled = false;
      b.textContent = T('ctxCompactNow');
    }
  };
}
$('ctxRing').onclick = (e) => {
  e.stopPropagation();
  const pop = $('ctxPop');
  if (!pop.classList.contains('hidden')) return pop.classList.add('hidden');
  fillCtxPop();
  pop.classList.remove('hidden');
};
document.addEventListener('click', (e) => {
  if (!e.target.closest('#ctxPop') && !e.target.closest('#ctxRing')) $('ctxPop').classList.add('hidden');
});
function addCompactDivider() {
  const d = document.createElement('div');
  d.className = 'compact-divider';
  d.innerHTML = `<span>${esc(T('compactedDivider'))}</span>`;
  append(d);
}

// ---------- 长对话提示：单次请求带的历史超过约 4 万 token 时，建议总结后新开 ----------
const LONG_CONV_TOKENS = 40000;
const longDismissed = new Set();
function hideLongBanner() {
  $('longBanner').classList.add('hidden');
}
function showLongBanner(promptTokens) {
  if (longDismissed.has(currentConvId)) return;
  const el = $('longBanner');
  const zh = lang() !== 'en';
  const n = zh ? (promptTokens / 10000).toFixed(1) : Math.round(promptTokens / 1000);
  el.innerHTML = `<span class="lb-text">${esc(T('longConv', { n }))}</span><div class="spacer"></div>
    <button class="primary small lb-sum">${esc(T('longConvSummary'))}</button><button class="ghost small lb-new">${esc(T('longConvNew'))}</button><button class="ghost small lb-x" title="${esc(T('close'))}">×</button>`;
  el.classList.remove('hidden');
  el.querySelector('.lb-x').onclick = () => {
    longDismissed.add(currentConvId);
    hideLongBanner();
  };
  el.querySelector('.lb-new').onclick = () => $('newBtn').click();
  el.querySelector('.lb-sum').onclick = async (e) => {
    if (running) return;
    const b = e.currentTarget;
    b.disabled = true;
    b.textContent = T('longConvBusy');
    const summary = await window.api.summarizeConv();
    if (!summary) {
      b.disabled = false;
      b.textContent = T('longConvSummary');
      return showToast(T('longConvFail'));
    }
    await window.api.newConv();
    clearLog();
    refreshConvs();
    const inp = $('input');
    inp.value = T('continueFrom', { summary });
    inp.dispatchEvent(new Event('input'));
    inp.focus();
    inp.setSelectionRange(inp.value.length, inp.value.length);
  };
}

// ---------- 方案模式：只在文件夹对话里可用；AI 先只查看、写方案，点「按方案执行」后再动手 ----------
let planMode = false;
let runWasPlan = false;
function renderPlanChip() {
  const b = $('planModeBtn');
  if (!b) return;
  b.classList.toggle('hidden', !settings.workspace);
  b.classList.toggle('on', planMode && !!settings.workspace);
}
$('planModeBtn').onclick = () => {
  planMode = !planMode;
  renderPlanChip();
  showToast(T(planMode ? 'planModeOn' : 'planModeOff'), 'info');
};
/** 方案写完：回复下面给「按方案执行」「修改方案」 */
function addPlanGo() {
  const replies = $('log').querySelectorAll('.msg.assistant');
  const last = replies[replies.length - 1];
  if (!last) return;
  const anchor = last.nextElementSibling?.classList.contains('reply-acts') ? last.nextElementSibling : last;
  const box = document.createElement('div');
  box.className = 'plan-go';
  box.innerHTML = `<button type="button" class="primary small pg-run">${esc(T('planGo'))}</button><button type="button" class="ghost small pg-edit">${esc(T('planEdit'))}</button>`;
  box.querySelector('.pg-run').onclick = () => {
    box.remove();
    planMode = false;
    renderPlanChip();
    $('input').value = T('planGoMsg');
    submit();
  };
  box.querySelector('.pg-edit').onclick = () => {
    box.remove();
    $('input').focus();
  };
  anchor.after(box);
  scrollToEnd();
}

// ---------- 运行中问进度：短句、像在问进度就本地回答 ----------
const PROGRESS_RE = /(到哪|进度(怎|如何|呢|多少|$)|什么进度|^进度|做到(哪|第)|执行到|跑到|进行到|第几步|哪一步|完成了?[吗没么]|好了?[吗没么]|结束了?[吗没么]|做完了?[吗没么]|弄完|搞定了?[吗没么]|还要多久|要多久|还有多久|怎么样了|在干[嘛啥什]|在做什么|卡住|^status|^progress|doneyet|how'?s?(is)?itgoing|stillrunning|isitdone|areyoudone)/i;
function isProgressAsk(t) {
  const x = String(t || '').replace(/[\s，。？！?!,.~～…]/g, '');
  return x.length > 0 && x.length <= 20 && PROGRESS_RE.test(x);
}
function fmtDur(ms) {
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return T('durSec', { s: sec });
  const m = Math.floor(sec / 60);
  return m < 60 ? T('durMin', { m, s: sec % 60 }) : T('durHour', { h: Math.floor(m / 60), m: m % 60 });
}
async function showProgress(question) {
  const ask = document.createElement('div');
  ask.className = 'msg ask-local';
  ask.textContent = question;
  append(ask);
  const p = await window.api.progress(currentConvId);
  const lines = [];
  if (!p?.running) lines.push(T('progDone'));
  else {
    lines.push(T('progRunning', { t: fmtDur(p.elapsed) }));
    const items = p.plan || [];
    if (items.length) {
      const done = items.filter((x) => x.status === 'completed').length;
      const cur = items.findIndex((x) => x.status === 'in_progress');
      lines.push(cur >= 0 ? T('progPlanAt', { done, total: items.length, k: cur + 1, step: items[cur].content }) : T('progPlan', { done, total: items.length }));
    }
    if (p.confirming) lines.push(T('progConfirm'));
    else if (p.tool) {
      const sum = String(toolSummary(p.tool.name, p.tool.args || {}) || '').slice(0, 80);
      lines.push(T('progTool', { tool: toolLabel(p.tool.name), arg: sum ? '：' + sum : '', t: fmtDur(p.tool.ms) }));
    } else lines.push(T(p.writing ? 'progWriting' : 'progThinking'));
    if (p.calls) lines.push(T('progCalls', { n: p.calls, tokens: Number(p.tokens || 0).toLocaleString() }));
    for (const b of p.bg || []) lines.push(T('progBg', { id: b.id, cmd: b.command.slice(0, 60), t: fmtDur(b.ms) }));
    lines.push(T('progHint'));
  }
  const note = document.createElement('div');
  note.className = 'progress-note';
  note.innerHTML = lines.map((l, i) => `<div${i === lines.length - 1 && p?.running ? ' class="pn-hint"' : ''}>${esc(l)}</div>`).join('');
  append(note);
}

// ---------- 运行中排队的消息（仿 Claude）----------
// AI 干活时照样可以发消息：先显示在输入框上方的「排队中」，不打断当前任务。
// steer：已交给主进程，AI 做完当前这一步就会看到（那时才进对话记录）；
// after：带图片 / 文件、或刚好没赶上的，等这次回答结束后和其他排队的消息合成一条自动发出。
// 排队中的消息可以删掉，也可以拿回输入框改（输入框为空时按 ↑ 拿回最后一条）。
const msgQueues = new Map(); // convId -> [{ kind, text, images, files }]
const queueHold = new Set(); // 在后台停止 / 出错的对话：排队的消息回来时放回输入框
const queueOf = (cid) => msgQueues.get(cid) || [];
function setQueue(cid, q) {
  if (q.length) msgQueues.set(cid, q);
  else msgQueues.delete(cid);
  if (cid === currentConvId) drawQueue();
}
function drawQueue() {
  let box = $('msgQueue');
  const q = currentConvId ? queueOf(currentConvId) : [];
  if (!q.length) return box?.remove();
  if (!box) {
    box = document.createElement('div');
    box.id = 'msgQueue';
    box.className = 'msg-queue';
    document.querySelector('.composer-box').before(box);
  }
  box.innerHTML =
    `<div class="mq-head">${esc(T('queueHead'))}</div>` +
    q
      .map((x, i) => {
        const extra = x.images.length + x.files.length;
        return `<div class="mq-item" data-i="${i}"><span class="mq-text">${esc(x.text || '')}${extra ? `<small>📎 ${extra}</small>` : ''}</span><button type="button" class="mq-edit" title="${esc(T('queueEdit'))}">✎</button><button type="button" class="mq-del" title="${esc(T('queueDel'))}">×</button></div>`;
      })
      .join('');
  box.querySelectorAll('.mq-item').forEach((el) => {
    const i = Number(el.dataset.i);
    el.querySelector('.mq-del').onclick = () => unqueue(currentConvId, i, false);
    el.querySelector('.mq-edit').onclick = () => unqueue(currentConvId, i, true);
  });
}
/** 拿掉排队中的第 i 条；edit=true 时放回输入框 */
async function unqueue(cid, i, edit) {
  const q = queueOf(cid).slice();
  const it = q[i];
  if (!it) return;
  if (it.kind === 'steer') {
    const idx = q.slice(0, i).filter((x) => x.kind === 'steer').length;
    const r = await window.api.steerRemove(cid, idx, it.text);
    if (!r?.ok) return showToast(T('queueTaken'), 'info'); // 已经交给 AI 了
  }
  q.splice(i, 1);
  setQueue(cid, q);
  if (edit) {
    const cur = $('input').value.trim();
    $('input').value = [it.text, cur].filter(Boolean).join('\n');
    pendingImages = [...pendingImages, ...it.images.map((url) => ({ url }))];
    pendingFiles = [...pendingFiles, ...it.files];
    renderAttachments();
    autosizeInput();
    updateSendBtn();
    $('input').focus();
  }
}
// AI 看到了插话：这时才把它们放进对话记录
function queueApplied(cid) {
  const q = queueOf(cid);
  const taken = q.filter((x) => x.kind === 'steer');
  if (!taken.length) return;
  if (cid === currentConvId) for (const x of taken) addUserMsg(userHtml(x.text), { text: x.text, images: [], files: [] });
  setQueue(cid, q.filter((x) => x.kind !== 'steer'));
}
// 任务结束：排队的合成一条接着发（send=false：停止 / 出错，放回输入框由用户决定）
function flushQueue(cid, send) {
  const q = queueOf(cid);
  if (!q.length || running || cid !== currentConvId) return;
  setQueue(cid, []);
  const text = q.map((x) => x.text).filter(Boolean).join('\n\n');
  pendingImages = [...pendingImages, ...q.flatMap((x) => x.images.map((url) => ({ url })))];
  pendingFiles = [...pendingFiles, ...q.flatMap((x) => x.files)];
  const cur = $('input').value.trim();
  $('input').value = [text, cur].filter(Boolean).join('\n');
  autosizeInput();
  renderAttachments();
  updateSendBtn();
  if (send && !cur) submit();
  else showToast(T('steerBack'), 'info');
}
async function submit() {
  document.querySelectorAll('.plan-go').forEach((x) => x.remove());
  document.getElementById('undoBar')?.remove();
  document.getElementById('interruptBar')?.remove();
  if (running) {
    const t = $('input').value.trim();
    const withFiles = pendingImages.length + pendingFiles.length > 0;
    if (!t && !withFiles) {
      window.api.stop(currentConvId);
      return;
    }
    // 问「到哪了 / 好了吗」：直接按运行状态回答，不交给模型、不打断
    if (!withFiles && isProgressAsk(t)) {
      $('input').value = '';
      autosizeInput();
      updateSendBtn();
      stickBottom = true;
      return showProgress(t);
    }
    // 运行中发消息：进排队，不打断。纯文字马上交给主进程（做完当前这一步 AI 就看到）；带图片 / 文件的等这次回答结束后发
    const cid = currentConvId;
    if (!cid) return showToast(T('steerLate'), 'info'); // 新对话刚发出、还没拿到编号（不到一秒）：先留在输入框
    const r = withFiles ? null : await window.api.steer(cid, t);
    const item = { kind: r?.ok ? 'steer' : 'after', text: t, images: pendingImages.map((i) => i.url), files: pendingFiles.slice() };
    $('input').value = '';
    pendingImages = [];
    pendingFiles = [];
    renderAttachments();
    autosizeInput();
    updateSendBtn();
    setQueue(cid, [...queueOf(cid), item]);
    return;
  }
  const text0 = $('input').value.trim();
  if (!text0 && !pendingImages.length && !pendingFiles.length) return;
  setSuggestion('');
  // 任务和模型明显不搭：输入框上方一行提示，可一键换（图片发给看不了图的模型：先不发，图片留在输入框里）
  const tip = modelTipCheck(pendingImages.length);
  if (tip?.block) {
    if (!tip.to) showToast(T('err_model_no_vision'));
    return;
  }
  let text = text0;
  if (text && looksSecret(text)) {
    text = await confirmSendSecret(text);
    if (text === null) return;
  }
  const images = pendingImages.map((i) => i.url);
  const files = pendingFiles.slice();
  $('input').value = '';
  autosizeInput();
  pendingImages = [];
  pendingFiles = [];
  renderAttachments();
  lastAskText = text;
  // 「发送后滚到底部」关掉时：用户正往上翻着看就停在原处
  if (settings.scrollOnSend !== false) stickBottom = true;
  addUserMsg(userHtml(images.length ? [{ type: 'text', text }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))] : text, files), { text, images, files });
  setRunning(true);
  expectRun = !currentConvId;
  if (currentConvId) runningConvs.add(currentConvId);
  runWasPlan = planMode && !!settings.workspace;
  const started = await window.api.send(images.length || files.length || runWasPlan ? { text, images, files: files.map((f) => f.path), ...(runWasPlan ? { planMode: true } : {}) } : text);
  if (started === false || (started && started.ok === false)) {
    expectRun = false;
    if (currentConvId) runningConvs.delete(currentConvId);
    setRunning(false);
    if (started && started.message) showToast(started.message);
    return;
  }
  // 跑得久的任务提示一下：可以去做别的（最多提示 3 次）
  clearTimeout(bgHintTimer);
  bgHintTimer = setTimeout(() => {
    let n = 0;
    try {
      n = Number(localStorage.getItem('bgHintShown') || 0);
    } catch {}
    if (!running || n >= 3) return;
    showToast(T('bgHint'), 'info');
    try {
      localStorage.setItem('bgHintShown', String(n + 1));
    } catch {}
  }, 20000);
}

// ---------- 图片附件：点 📎 选择、粘贴、拖进输入区 ----------
let pendingImages = [];
const MAX_IMAGES = 4;
const MAX_SIDE = 1600;
// 缩小到最长边 1600、转 JPEG，省流量也省额度
function downscale(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const k = Math.min(1, MAX_SIDE / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.width * k));
      c.height = Math.max(1, Math.round(img.height * k));
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0, c.width, c.height);
      resolve(c.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('decode'));
    };
    img.src = url;
  });
}
async function addImageFiles(files) {
  for (const f of files) {
    if (!/^image\//.test(f.type)) continue;
    if (pendingImages.length >= MAX_IMAGES) {
      showToast(T('imageLimit'));
      break;
    }
    try {
      pendingImages.push({ url: await downscale(f) });
    } catch {
      showToast(T('imageReadFail'));
    }
  }
  renderAttachments();
}
function imgOnly(content) {
  if (!Array.isArray(content)) return '';
  return userHtml(content.filter((p) => p.type === 'image_url'));
}
let pendingFiles = [];
async function addAnyFiles(files) {
  const imgs = files.filter((f) => /^image\/(png|jpeg|webp|gif)$/.test(f.type));
  if (imgs.length) await addImageFiles(imgs);
  const others = files.filter((f) => !imgs.includes(f));
  if (!others.length) return;
  const paths = [];
  for (const f of others) {
    const p = window.api.filePath(f);
    if (p) paths.push(p);
    else showToast(T('fileNoPath', { name: f.name }));
  }
  if (!paths.length) return;
  await addPathFiles(paths);
}
/** 按完整路径加附件（拖进来的文件、@ 选中的文件） */
async function addPathFiles(paths) {
  for (const info of await window.api.attachInfo(paths)) {
    if (info.error) {
      showToast(T({ folder: 'fileFolder', unsupported: 'fileUnsupported', too_large: 'fileTooLarge' }[info.error] || 'fileMissing', { name: info.name }));
      continue;
    }
    if (pendingFiles.some((x) => x.path === info.path)) continue;
    if (pendingFiles.length >= 10) {
      showToast(T('fileLimit'));
      break;
    }
    pendingFiles.push(info);
  }
  renderAttachments();
}
function renderAttachments() {
  const box = $('attachStrip');
  box.classList.toggle('hidden', !pendingImages.length && !pendingFiles.length);
  box.innerHTML = (pendingImages.length ? `<span class="attach-count">${esc(T('attachCount', { n: pendingImages.length }))}</span>` : '') + fileChips(pendingFiles, true);
  box.querySelectorAll('[data-rm]').forEach((b) => (b.onclick = () => {
    pendingFiles.splice(Number(b.dataset.rm), 1);
    renderAttachments();
  }));
  pendingImages.forEach((img, i) => {
    const d = document.createElement('div');
    d.className = 'thumb';
    d.innerHTML = `<img src="${esc(img.url)}" alt=""><button title="${esc(T('removeImage'))}">×</button>`;
    d.querySelector('button').onclick = () => {
      pendingImages.splice(i, 1);
      renderAttachments();
    };
    box.appendChild(d);
  });
}
// 浮在最上层的短提示（弹窗打开时也看得到）。kind: error / ok
function showToast(text, kind = 'error') {
  let box = $('toasts');
  if (!box) {
    box = document.createElement('div');
    box.id = 'toasts';
    document.body.appendChild(box);
  }
  const d = document.createElement('div');
  d.className = 'toast ' + kind;
  d.textContent = text;
  box.appendChild(d);
  // 「弹出提示一直显示」：点一下才关（看字慢的用户来得及读完）
  if (settings?.toastSticky) {
    d.classList.add('sticky');
    d.title = T('close');
    d.onclick = () => d.remove();
  } else setTimeout(() => d.remove(), 4000);
}
$('attachBtn').onclick = () => $('fileInput').click();
$('fileInput').onchange = async (e) => {
  await addAnyFiles([...e.target.files]);
  e.target.value = '';
};
$('input').addEventListener('paste', (e) => {
  // 截图等图片直接加；从访达复制的文件也能粘贴
  const files = [...(e.clipboardData?.files || [])];
  if (!files.length) return;
  e.preventDefault();
  addAnyFiles(files);
});
{
  const comp = document.querySelector('.composer');
  comp.addEventListener('dragover', (e) => {
    if ([...(e.dataTransfer?.items || [])].some((i) => i.kind === 'file')) {
      e.preventDefault();
      comp.classList.add('drag');
    }
  });
  comp.addEventListener('dragleave', () => comp.classList.remove('drag'));
  comp.addEventListener('drop', (e) => {
    comp.classList.remove('drag');
    const files = [...(e.dataTransfer?.files || [])];
    if (!files.length) return;
    e.preventDefault();
    addAnyFiles(files);
  });
}
// 防止把图片拖到窗口别处时 Electron 直接打开它
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());
$('sendBtn').onclick = submit;
// ---------- 选中回复里的一段文字：浮出「引用追问」，点了把这段作为引用放进输入框 ----------
let quoteBtn = null;
function hideQuoteBtn() {
  quoteBtn?.remove();
  quoteBtn = null;
}
$('log').addEventListener('mouseup', () => setTimeout(() => {
  const sel = window.getSelection();
  const text = sel && !sel.isCollapsed ? sel.toString().trim() : '';
  if (!text || !sel.rangeCount) return hideQuoteBtn();
  const node = sel.anchorNode?.nodeType === 1 ? sel.anchorNode : sel.anchorNode?.parentElement;
  if (!node?.closest('.msg.assistant, .think-block')) return hideQuoteBtn();
  const r = sel.getRangeAt(0).getBoundingClientRect();
  hideQuoteBtn();
  quoteBtn = document.createElement('button');
  quoteBtn.type = 'button';
  quoteBtn.className = 'quote-btn';
  quoteBtn.textContent = T('quoteAsk');
  quoteBtn.style.left = Math.max(8, Math.min(r.left + r.width / 2 - 40, window.innerWidth - 120)) + 'px';
  quoteBtn.style.top = Math.max(8, r.top - 36) + 'px';
  quoteBtn.onmousedown = (e) => e.preventDefault();
  quoteBtn.onclick = () => {
    const q = text.length > 1500 ? text.slice(0, 1500) + '…' : text;
    const quoted = q.split('\n').map((l) => '> ' + l).join('\n') + '\n\n';
    const ta = $('input');
    ta.value = quoted + ta.value.replace(/^\s+/, '');
    hideQuoteBtn();
    window.getSelection()?.removeAllRanges();
    autosizeInput();
    updateSendBtn();
    ta.focus();
    ta.selectionStart = ta.selectionEnd = ta.value.length;
  };
  document.body.appendChild(quoteBtn);
}, 0));
$('log').addEventListener('scroll', hideQuoteBtn, { passive: true });
document.addEventListener('mousedown', (e) => e.target !== quoteBtn && hideQuoteBtn(), true);
// ---------- 输入框里的 @ 引用文件、/ 命令：在输入框上方弹出候选，上下键选、回车或 Tab 确定、Esc 关 ----------
const SLASH_CMDS = [
  { k: 'new', run: () => $('newBtn').click() },
  { k: 'model', run: () => document.querySelector('.pick-model')?.click() },
  { k: 'effort', run: () => document.querySelector('.pick-effort')?.click() },
  { k: 'plan', ws: true, run: () => $('planModeBtn').click() },
  { k: 'compact', run: () => compactNowCmd() },
  { k: 'export', run: () => currentConvId ? exportConvCmd(currentConvId) : showToast(T('exportEmpty'), 'info') },
  { k: 'folder', run: () => $('wsBtn').click() },
  { k: 'browser', run: () => openBrowserPane() },
  { k: 'terminal', run: () => $('termBtn').click() },
  { k: 'attach', run: () => $('attachBtn').click() },
  { k: 'settings', run: () => openSettings() },
];
let pluginCmds = [];
async function refreshPluginCmds() {
  try {
    pluginCmds = (await window.api.pluginsCommands()) || [];
  } catch {
    pluginCmds = [];
  }
}
refreshPluginCmds();
function insertSlashCmd(name) {
  const ta = $('input');
  ta.value = '/' + name + ' ' + ta.value.replace(/^\s+/, '');
  ta.selectionStart = ta.selectionEnd = name.length + 2;
  autosizeInput();
  updateSendBtn();
  ta.focus();
}
function compactFailText(r) {
  if (r?.reason === 'short') return T('ctxShort');
  if (r?.reason === 'busy') return T('ctxBusy');
  if (r?.reason === 'nokey') return T('ctxCompactNoKey');
  return r?.error ? T('ctxCompactFailWhy', { err: r.error }) : T('ctxCompactFail');
}
async function compactNowCmd() {
  if (running) return showToast(T('ctxBusy'));
  showToast(T('ctxCompacting'), 'info');
  const r = await window.api.compactConv();
  showToast(r?.ok ? T('ctxCompactOk') : compactFailText(r), r?.ok ? 'info' : undefined);
}
async function exportConvCmd(id) {
  const r = await window.api.exportConv(id);
  if (r?.ok) showToast(T('exportDone', { path: r.path }), 'ok');
  else if (!r?.canceled) showToast(T('exportFail'), 'error');
}
let wsFileList = null; // { ws, at, files }
async function wsFilesFor(ws) {
  if (wsFileList && wsFileList.ws === ws && Date.now() - wsFileList.at < 60000) return wsFileList.files;
  const r = await window.api.wsFiles(ws);
  wsFileList = { ws, at: Date.now(), files: r.files || [] };
  return wsFileList.files;
}
function rankFiles(files, q) {
  q = q.toLowerCase();
  const out = [];
  for (const f of files) {
    const lf = f.toLowerCase();
    const base = lf.slice(lf.lastIndexOf('/') + 1);
    let score;
    if (!q) score = 10 + f.split('/').length; // 没输入：浅层的文件在前
    else if (base.startsWith(q)) score = 0;
    else if (base.includes(q)) score = 1;
    else if (lf.includes(q)) score = 2;
    else {
      // 依次出现的字母（比如 rendjs 匹配 renderer.js）：文件名里就能对上的排前面，字母挨得越紧越靠前
      const sub = (str) => {
        let i = 0;
        let first = -1;
        let last = -1;
        for (let k = 0; k < str.length && i < q.length; k++) if (str[k] === q[i]) {
          if (first < 0) first = k;
          last = k;
          i++;
        }
        return i < q.length ? -1 : (last - first + 1) / str.length;
      };
      const b = sub(base);
      if (b >= 0) score = 3 + b;
      else {
        const p = sub(lf);
        if (p < 0) continue;
        score = 5 + p;
      }
    }
    out.push([score, f.length, f, score < 3]);
    if (!q && out.length > 400) break;
  }
  out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return out.slice(0, 12).map((x) => ({ f: x[2], strong: x[3] }));
}
// nav：用户按过上下键；ws：列文件时用的文件夹
const cmpSug = { el: null, items: [], cur: 0, kind: '', start: 0, seq: 0, nav: false, ws: '' };
function closeCmpSug() {
  cmpSug.el?.remove();
  cmpSug.el = null;
  cmpSug.items = [];
  cmpSug.kind = '';
}
function drawCmpSug() {
  if (!cmpSug.items.length) return closeCmpSug();
  popMenuClose?.(); // 别的弹出菜单（换模型、右键菜单）先关掉，免得叠在一起
  if (!cmpSug.el) {
    cmpSug.el = document.createElement('div');
    cmpSug.el.className = 'pick-pop up cmp-sug';
    document.body.appendChild(cmpSug.el);
  }
  const box = document.querySelector('.composer-box').getBoundingClientRect();
  Object.assign(cmpSug.el.style, { left: box.left + 'px', width: Math.min(520, box.width) + 'px', bottom: window.innerHeight - box.top + 6 + 'px', maxHeight: Math.min(360, box.top - 16) + 'px' });
  cmpSug.el.innerHTML = cmpSug.items.map((it, i) => `<div class="pick-item${i === cmpSug.cur ? ' kb' : ''}" data-i="${i}"><span class="pick-label"><b>${esc(it.main)}</b>${it.sub ? `<span class="cs-sub">${esc(it.sub)}</span>` : ''}</span></div>`).join('');
  cmpSug.el.querySelectorAll('.pick-item').forEach((d) => {
    d.onmousedown = (e) => {
      e.preventDefault();
      pickCmpSug(Number(d.dataset.i));
    };
    d.onmousemove = () => {
      if (cmpSug.cur === Number(d.dataset.i)) return;
      cmpSug.cur = Number(d.dataset.i);
      cmpSug.el.querySelectorAll('.pick-item').forEach((x, j) => x.classList.toggle('kb', j === cmpSug.cur));
    };
  });
  cmpSug.el.querySelector('.kb')?.scrollIntoView({ block: 'nearest' });
}
async function updateCmpSug() {
  const ta = $('input');
  const before = ta.value.slice(0, ta.selectionStart);
  const seq = ++cmpSug.seq;
  const slash = /^\/(\S*)$/.exec(before);
  if (slash) {
    const q = slash[1].toLowerCase();
    cmpSug.kind = 'slash';
    cmpSug.start = 0;
    cmpSug.items = SLASH_CMDS.filter((c) => !c.ws || settings.workspace)
      .map((c) => ({ c, main: '/' + c.k + '  ' + T('slash_' + c.k), sub: T('slashD_' + c.k) }))
      .filter((x) => !q || x.c.k.startsWith(q) || T('slash_' + x.c.k).toLowerCase().includes(q));
    // 插件的快捷命令：选中后把「/命令 」放进输入框，接着打参数，回车发送
    for (const pc of pluginCmds) {
      const full = pluginCmds.filter((x) => x.name === pc.name).length > 1 ? pc.plugin + ':' + pc.name : pc.name;
      if (q && !full.startsWith(q) && !pc.pluginName.toLowerCase().includes(q)) continue;
      cmpSug.items.push({ c: { k: full, run: () => insertSlashCmd(full) }, main: '/' + full + '  ' + pc.pluginName, sub: pc.description || T('pluginCmdHint') });
    }
    cmpSug.cur = 0;
    cmpSug.nav = false;
    return drawCmpSug();
  }
  const at = settings.workspace && /(^|\s)@([^\s@]*)$/.exec(before);
  if (at) {
    const ws = settings.workspace;
    const files = await wsFilesFor(ws);
    if (seq !== cmpSug.seq || document.activeElement !== ta) return; // 期间又打了字 / 输入框已失焦：作废
    cmpSug.kind = 'file';
    cmpSug.ws = ws;
    cmpSug.start = before.length - at[2].length - 1;
    // 没有匹配就不弹（不挡住回车发送，比如消息里本来就有 @Override、@某人）
    cmpSug.items = rankFiles(files, at[2]).map(({ f, strong }) => {
      const k = f.lastIndexOf('/');
      return { f, strong, main: f.slice(k + 1), sub: k > 0 ? f.slice(0, k) : '' };
    });
    cmpSug.cur = 0;
    cmpSug.nav = false;
    return drawCmpSug();
  }
  closeCmpSug();
}
function pickCmpSug(i) {
  const it = cmpSug.items[i];
  const ta = $('input');
  const kind = cmpSug.kind;
  const start = cmpSug.start;
  const ws = cmpSug.ws;
  closeCmpSug();
  if (!it) return;
  // 光标挪过（点了别处、按了左右键）：@xxx / /xxx 已经不在光标前面了，只关候选，不改文字
  const end = ta.selectionStart;
  const typed = ta.value.slice(start, end);
  if (end < start || (kind === 'slash' ? !/^\/\S*$/.test(typed) || start !== 0 : !/^@[^\s@]*$/.test(typed))) return;
  // 把 @xxx / /xxx 这段打的字去掉
  ta.value = ta.value.slice(0, start) + ta.value.slice(end);
  ta.selectionStart = ta.selectionEnd = start;
  autosizeInput();
  updateSendBtn();
  if (kind === 'slash') setTimeout(() => it.c.run(), 0); // 等这次鼠标按下的事件走完，不然刚打开的下拉框会被它当成「点了外面」关掉
  else if (kind === 'file') {
    const sep = /^[A-Za-z]:\\/.test(ws) ? '\\' : '/';
    addPathFiles([ws.replace(/[\\/]+$/, '') + sep + it.f.split('/').join(sep)]);
  }
  ta.focus();
}
$('input').addEventListener('input', updateCmpSug);
// 光标挪动（点击、左右键、Home/End）也重新判断；上下键 / 回车 / Tab / Esc 是在操作候选，不算
$('input').addEventListener('click', () => (cmpSug.el || /[@/]/.test($('input').value)) && updateCmpSug());
$('input').addEventListener('keyup', (e) => {
  if (['ArrowUp', 'ArrowDown', 'Enter', 'Tab', 'Escape', 'Shift', 'Control', 'Alt', 'Meta'].includes(e.key)) return;
  if (cmpSug.el && !e.isComposing) updateCmpSug();
});
$('input').addEventListener('blur', () => {
  cmpSug.seq++; // 还在等文件列表的请求作废
  setTimeout(closeCmpSug, 120);
});
// 输入框为空时按 ↑：把最后一条排队中的消息拿回来改（仿 Claude）
$('input').addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowUp' || e.isComposing || cmpSug.el || $('input').value || !currentConvId) return;
  const q = queueOf(currentConvId);
  if (!q.length) return;
  e.preventDefault();
  unqueue(currentConvId, q.length - 1, true);
});
$('input').addEventListener('keydown', (e) => {
  if (!cmpSug.el || e.isComposing) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    e.stopImmediatePropagation();
    const n = cmpSug.items.length;
    cmpSug.cur = (cmpSug.cur + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
    cmpSug.nav = true;
    drawCmpSug();
  } else if (e.key === 'Enter' && !e.shiftKey && cmpSug.kind === 'file' && !cmpSug.nav && !cmpSug.items[cmpSug.cur]?.strong) {
    // @ 后面的词只是模糊对上了某个文件（比如消息里写的 @property）：回车照常发送；要选文件就按上下键或 Tab
    closeCmpSug();
  } else if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
    e.preventDefault();
    e.stopImmediatePropagation();
    pickCmpSug(cmpSug.cur);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    e.stopImmediatePropagation();
    closeCmpSug();
  }
}, true);
$('input').addEventListener('keydown', (e) => {
  if (e.defaultPrevented) return; // 已被别处处理（下拉框选中、@ / 候选）：别再当成发送
  if (e.key === 'Tab' && !e.shiftKey && suggestion && !$('input').value && !e.isComposing) {
    e.preventDefault();
    $('input').value = suggestion;
    setSuggestion('');
    $('input').dispatchEvent(new Event('input')); // 让输入框按内容撑高
    return;
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    submit();
  }
});

function showThinking(text) {
  if (!thinkingEl) {
    thinkingEl = document.createElement('div');
    thinkingEl.className = 'thinking';
    $('log').appendChild(thinkingEl);
  }
  thinkingEl.textContent = text;
  scrollToEnd();
}
function hideThinking() {
  thinkingEl?.remove();
  thinkingEl = null;
}

// 流式输出：文字一块块到达，合并到下一帧再渲染，避免频繁重绘
let streamEl = null;
let streamText = '';
let streamExpert = ''; // 正在显示的是外援（Claude Code / Codex）的回答
let renderQueued = false;
// 已经写完的段落（空行结束、且不在代码块里）只渲染一次固定下来，每帧只重画最后没写完的那段：长回答不会越写越卡
function streamCut(text, from) {
  let cut = from;
  let fences = 0;
  let i = from;
  for (;;) {
    const nl = text.indexOf('\n\n', i);
    const fence = text.indexOf('```', i);
    if (fence >= 0 && (nl < 0 || fence < nl)) {
      fences++;
      i = fence + 3;
      continue;
    }
    if (nl < 0) break;
    if (fences % 2 === 0) cut = nl + 2;
    i = nl + 2;
  }
  return cut;
}
function renderStream(final) {
  renderQueued = false;
  if (!streamEl) return;
  const tag = streamExpert ? expertTag(streamExpert) : '';
  if (final) {
    // 写完了整段重画一次，保证列表编号、跨段落的格式都正确
    streamEl.innerHTML = tag + md(streamText);
    streamEl._sf = null;
    scrollToEnd();
    return;
  }
  if (!streamEl._sf || streamEl._sn > streamText.length) {
    streamEl.innerHTML = tag + '<div class="s-done"></div><div class="s-tail"></div>';
    streamEl._sf = streamEl.querySelector('.s-done');
    streamEl._st = streamEl.querySelector('.s-tail');
    streamEl._sn = 0;
  }
  const cut = streamCut(streamText, streamEl._sn);
  if (cut > streamEl._sn) {
    streamEl._sf.insertAdjacentHTML('beforeend', md(streamText.slice(streamEl._sn, cut)));
    streamEl._sn = cut;
  }
  streamEl._st.innerHTML = md(streamText.slice(streamEl._sn)) + '<span class="cursor"></span>';
  scrollToEnd();
}

// ---------- 思考过程：边想边显示在一个可折叠的灰色区块里，开始回答后自动收起 ----------
var thinkEl = null; // var：clearLog 可能在脚本初始化早期就被调用
var thinkText = '';
var thinkT0 = 0;
var thinkTimer = null;
var thinkQueued = false;
function thinkBlock(text, label, open) {
  const d = document.createElement('details');
  d.className = 'think-block';
  d.open = !!open;
  d.innerHTML = `<summary><span class="tb-label"></span></summary><div class="tb-body"></div>`;
  d.querySelector('.tb-label').textContent = label;
  d.querySelector('.tb-body').textContent = text;
  return d;
}
function thinkLabel() {
  return T('thinkLive', { n: Math.max(1, Math.round((Date.now() - thinkT0) / 1000)) });
}
function addThinkDelta(text, startedAt) {
  if (!thinkEl) {
    hideThinking();
    thinkText = '';
    thinkT0 = startedAt || Date.now();
    thinkEl = thinkBlock('', thinkLabel(), true);
    thinkEl.classList.add('live');
    append(thinkEl);
    clearInterval(thinkTimer);
    thinkTimer = setInterval(() => thinkEl && (thinkEl.querySelector('.tb-label').textContent = thinkLabel()), 1000);
  }
  thinkText += text;
  if (thinkQueued) return;
  thinkQueued = true;
  requestAnimationFrame(() => {
    thinkQueued = false;
    if (!thinkEl) return;
    const body = thinkEl.querySelector('.tb-body');
    const atEnd = body.scrollHeight - body.scrollTop - body.clientHeight < 30;
    body.textContent = thinkText;
    if (atEnd) body.scrollTop = body.scrollHeight;
    scrollToEnd();
  });
}
function endThink(discard) {
  clearInterval(thinkTimer);
  thinkTimer = null;
  if (!thinkEl) return;
  if (discard) thinkEl.remove();
  else {
    thinkEl.querySelector('.tb-body').textContent = thinkText;
    thinkEl.querySelector('.tb-label').textContent = T('thinkDone', { n: Math.max(1, Math.round((Date.now() - thinkT0) / 1000)) });
    thinkEl.classList.remove('live');
    thinkEl.open = false;
  }
  thinkEl = null;
}

// ---------- 后台运行：多个对话可以同时跑，界面只显示当前对话的输出 ----------
const CONV_EVENTS = new Set(['steer-applied', 'steer-left', 'context', 'compacted', 'notice', 'expert-start', 'thinking', 'status', 'assistant-start', 'assistant-delta', 'assistant-end', 'reasoning-delta', 'reasoning-end', 'tool', 'plan', 'image', 'audio', 'confirm', 'confirm-timeout', 'usage', 'error', 'platform-error', 'done', 'suggestion']);
const runningConvs = new Set(); // 正在运行的对话
const unreadConvs = new Set(); // 在后台跑完、用户还没看的对话
const confirmQueue = new Map(); // convId -> 等用户确认的事件（后台对话的确认，打开对话时再弹）
let expectRun = false; // 刚从「新对话」发出消息，等主进程告诉我们新对话的 id
let bgHintTimer = null;
function backgroundEvent(evt) {
  if (evt.type === 'confirm') confirmQueue.set(evt.convId, evt);
  else if (evt.type === 'confirm-timeout') confirmQueue.delete(evt.convId);
  else if (evt.type === 'done') {
    confirmQueue.delete(evt.convId);
    if (!evt.stopped) unreadConvs.add(evt.convId);
    // 后台对话里排队的消息：停止 / 出错的，回到这个对话时放回输入框，不自动发
    if ((evt.stopped || evt.failed) && msgQueues.has(evt.convId)) queueHold.add(evt.convId);
  } else if (evt.type === 'steer-applied') return queueApplied(evt.convId);
  else if (evt.type === 'steer-left') return setQueue(evt.convId, queueOf(evt.convId).map((x) => (x.kind === 'steer' ? { ...x, kind: 'after' } : x)));
  else return;
  refreshConvs();
}
window.api.onEvent((evt) => {
  if (evt.type === 'convs-changed' && evt.runId) {
    runningConvs.add(evt.runId);
    // 从新对话发出的消息：主进程新建的对话就是当前对话
    if (expectRun && evt.currentId === evt.runId) {
      currentConvId = evt.runId;
      expectRun = false;
    }
  }
  if (evt.convId && CONV_EVENTS.has(evt.type)) {
    if (evt.type === 'done') runningConvs.delete(evt.convId);
    if (evt.convId !== currentConvId) return backgroundEvent(evt);
  }
  switch (evt.type) {
    case 'steer-applied':
      queueApplied(currentConvId);
      break;
    case 'steer-left':
      // 插话没赶上（任务刚好结束 / 停止 / 出错）：留在排队里，任务结束时一起处理（正常结束自动发，停止出错放回输入框）
      setQueue(currentConvId, queueOf(currentConvId).map((x) => (x.kind === 'steer' ? { ...x, kind: 'after' } : x)));
      break;
    case 'memory-changed':
      if (!$('settingsModal')?.classList.contains('hidden')) renderMemory();
      break;
    case 'context':
      renderCtx(evt.ctx);
      break;
    case 'compacted':
      addCompactDivider();
      renderCtx(evt.ctx);
      break;
    case 'notice': {
      // 一行灰色的小提示（比如这次换成了备用模型）
      const n = document.createElement('div');
      n.className = 'notice-line';
      n.textContent = evt.text;
      // 步数用完：给一个「继续」按钮，点了接着做
      if (evt.maxSteps) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'primary small continue-btn';
        b.textContent = T('continueBtn');
        b.onclick = () => {
          b.remove();
          $('input').value = T('continueMsg');
          submit();
        };
        n.appendChild(b);
      }
      // 超出预计 / 没有进展：停下来让用户选
      if (evt.overBudget) {
        const row = document.createElement('span');
        row.className = 'guard-chips';
        for (const [label, msg, cls] of [['guardContinue', 'guardContinueMsg', 'primary'], ['guardOther', 'guardOtherMsg', ''], ['guardEnough', '', '']]) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = (cls + ' small continue-btn').trim();
          b.textContent = T(label);
          b.onclick = () => {
            row.remove();
            if (!msg) return;
            $('input').value = T(msg);
            submit();
          };
          row.appendChild(b);
        }
        n.appendChild(row);
      }
      append(n);
      break;
    }
    case 'ui-font':
      useUiFont(evt.url);
      break;
    case 'catalog-changed':
      // 后台改了模型：重新拿模型列表，下拉框跟着更新
      window.api.getSettings().then((s) => {
        settings = s;
        renderModelSel();
        renderQuota();
      });
      break;
    case 'thinking':
      showThinking(T('thinking'));
      break;
    case 'status':
      if (!streamEl && !thinkEl) showThinking(evt.text);
      break;
    case 'reasoning-delta':
      addThinkDelta(evt.text);
      break;
    case 'reasoning-end':
      endThink();
      break;
    case 'expert-start':
      hideExpertBar();
      if (!evt.direct) addMsg('expert-ask', esc(T('expertAskMsg', { name: evt.name })));
      setRunning(true);
      showThinking(T('expertWorking', { name: evt.name }));
      break;
    case 'assistant-start':
      endThink();
      hideThinking();
      hideExpertBar();
      streamText = '';
      streamExpert = evt.expert || '';
      streamEl = document.createElement('div');
      streamEl.className = 'msg assistant' + (streamExpert ? ' from-expert' : '');
      append(streamEl);
      break;
    case 'assistant-delta':
      streamText += evt.text;
      if (!renderQueued) {
        renderQueued = true;
        requestAnimationFrame(() => renderStream(false));
      }
      break;
    case 'assistant-discard':
      // 这次回复中途出错 / 是空的，马上会自动重试：把没写完的那段去掉，免得重试后出现两遍
      endThink(true);
      if (streamEl) {
        streamEl.remove();
        streamEl = null;
        streamText = '';
      }
      break;
    case 'assistant-end':
      endThink();
      renderStream(true);
      addReplyActs(streamEl, streamText);
      streamEl = null;
      break;
    case 'tool':
      endThink();
      renderTool(evt);
      break;
    case 'plan':
      renderPlan(evt.items);
      break;
    case 'image':
      if (evt.multi) showToolImageGrid(evt.callId, evt.path);
      else showToolImage(evt.callId, evt.path);
      break;
    case 'audio':
      showToolAudio(evt.callId, evt.path);
      break;
    case 'video':
      showToolVideo(evt.callId, evt.path, evt.plain);
      break;
    case 'toast':
      showToast(evt.text, evt.kind || 'info');
      break;
    case 'confirm':
      showConfirm(evt);
      break;
    case 'ui-dialog':
      uiDialog({ title: evt.title, message: evt.message, kind: evt.kind, okText: evt.okText, cancelText: evt.cancelText, checkbox: evt.checkbox, focusCancel: evt.focusCancel }).then((x) => window.api.uiDialogReply(evt.id, x.ok, x.checked));
      break;
    case 'screenshot':
      addImageDataUrl(evt.dataUrl);
      $('input').focus();
      break;
    case 'screenshot-denied':
      showScreenPermission();
      break;
    case 'image-copied':
      showToast(T(evt.ok ? 'imgCopied' : 'imgCopyFail'), evt.ok ? 'ok' : 'error');
      break;
    case 'confirm-timeout':
      if (confirmingId === evt.id) {
        $('confirmModal').classList.add('hidden');
        showToast(T('confirmTimedOut'), 'info');
      }
      break;
    case 'new-chat':
      $('settingsModal').classList.add('hidden');
      $('newBtn').click();
      break;
    case 'open-conv':
      $('settingsModal').classList.add('hidden');
      openConv(evt.id);
      break;
    case 'schedules-changed':
      if (!$('settingsModal').classList.contains('hidden')) loadSchedules();
      break;
    case 'quota':
      if (quota) {
        quota.remaining = evt.quota.remaining;
        renderQuota();
      }
      clearTimeout(quotaTimer);
      quotaTimer = setTimeout(refreshQuota, 1500);
      break;
    case 'animate-open':
      openAnimate(evt.src);
      break;
    case 'animate-progress':
      onAnimateProgress(evt);
      break;
    case 'plugins-changed':
      refreshPluginCmds();
      break;
    case 'plugin-progress':
      if (!$('pluginModal').classList.contains('hidden')) $('pluginMsg').textContent = T('skillProgress', { done: evt.done, total: evt.total });
      break;
    case 'skill-progress':
      if ($('skillMsg') && !$('skillModal').classList.contains('hidden')) $('skillMsg').textContent = T('skillProgress', { done: evt.done, total: evt.total });
      break;
    case 'secret-request':
      showSecretRequest(evt);
      break;
    case 'runtime-install':
      onRuntimeInstall(evt);
      break;
    case 'mcp-status':
      mcpStatus = evt.status;
      renderConnectors();
      renderMcpList();
      renderMcpBanners();
      break;
    case 'update-ready':
      showPatchBanner(evt);
      break;
    case 'platform-error':
      endThink();
      showPlatformError(evt);
      break;
    case 'usage':
      showTaskUsage(evt);
      break;
    case 'auth-expired':
      currentUser = null;
      $('settingsModal').classList.add('hidden');
      showAuth('login');
      $('loginError').textContent = T('sessionExpired');
      break;
    case 'convs-changed':
      refreshConvs();
      break;
    case 'conv-synced':
      // 别的设备改了 / 删了对话：刷新列表；当前打开的对话被更新就重新打开
      refreshConvs();
      if (currentConvId && evt.ids.includes(currentConvId) && !runningConvs.has(currentConvId)) {
        window.api.listConvs(false, '').then(({ list }) => (list.some((c) => c.id === currentConvId) ? openConv(currentConvId) : clearLog()));
      }
      break;
    case 'remote-status':
      renderRemoteChip(evt.status);
      if (!$('settingsModal').classList.contains('hidden')) refreshRemote();
      break;
    case 'confirm-answered':
      // 在手机上点了允许 / 拒绝：电脑上的确认框关掉
      confirmQueue.delete(evt.convId);
      pendingAsks.delete(evt.convId);
      document.getElementById('ask-' + evt.id)?.remove();
      if (confirmingId === evt.id) {
        $('confirmModal').classList.add('hidden');
        showToast(T(evt.ok ? 'remoteConfirmedYes' : 'remoteConfirmedNo'), 'info');
      }
      refreshConvs();
      break;
    case 'conv-sync-status':
      renderSyncStatus(evt.status);
      break;
    case 'browser-show':
      openBrowserPane();
      break;
    case 'browser-hide':
      // 切到了没开过浏览器的对话：只收起面板（主进程那边已经藏好了页面）
      if (browserOpen) closeBrowserPane(true);
      break;
    case 'browser-state':
      renderBrowserState(evt);
      break;
    case 'browser-busy':
      $('bpBusy').classList.toggle('hidden', !evt.on);
      $('browserPane').classList.toggle('ai-busy', !!evt.on);
      break;
    case 'suggestion':
      if (!running) setSuggestion(evt.text);
      break;
    case 'error': {
      endThink();
      const el = addMsg('error', esc(evt.text));
      // 出错了给一个「重试」按钮：接着刚才的任务做，不用用户把问题再打一遍
      if (el && evt.text !== T('stopped')) addRetryBtn(el);
      break;
    }
    case 'done':
      endThink();
      drawPlanDock();
      if (evt.checkpoint) {
        setTimeout(() => renderUndoBar(evt.checkpoint), 0);
        if (evt.checkpoint.ordinal >= 0) currentCpOrdinals = [...new Set([...currentCpOrdinals, evt.checkpoint.ordinal])];
      }
      if (streamEl) {
        renderStream(true);
        addReplyActs(streamEl, streamText, evt.secs);
        streamEl = null;
      }
      // 回答写完时操作栏已经加上了：把「共用时」补到最后一条回答的操作栏上
      if (evt.secs && (!evt.convId || evt.convId === currentConvId)) {
        const acts = [...$('log').querySelectorAll('.reply-acts')].pop();
        if (acts && !acts.querySelector('.ra-time')) acts.insertAdjacentHTML('beforeend', `<span class="ra-time" title="${esc(T('totalTimeTip'))}">${esc(T('totalTime', { t: fmtSecs(evt.secs) }))}</span>`);
      }
      if ((evt.outputs || evt.secretFiles) && (!evt.convId || evt.convId === currentConvId)) addOutputs(evt.outputs, evt.secretFiles);
      if (evt.speedTip && (!evt.convId || evt.convId === currentConvId)) addSpeedTip(evt.speedTip);
      if (!evt.stopped && !evt.failed && (!evt.convId || evt.convId === currentConvId)) maybeSuggestConnector();
      // 经济模型在原地打转：输入框上方提示换个更稳的模型（每个对话只提示一次）
      if (evt.loopy && (!evt.convId || evt.convId === currentConvId) && window.ModelTips && !settings.useOwnKey && !loopTipConvs.has(currentConvId)) {
        const models = settings.platformModels || [];
        const tip = ModelTips.stronger(models.find((x) => x.value === settings.platformModel), models, userLevel());
        if (tip) {
          loopTipConvs.add(currentConvId);
          $('modelTip')?.remove();
          showModelTip(tip);
        }
      }
      renderExtraFolders(); // 解压的工程包会自动关联成文件夹
      setRunning(false);
      refreshConvs();
      renderExpertBar();
      if (runWasPlan && !evt.stopped && !evt.failed) setTimeout(addPlanGo, 0);
      runWasPlan = false;
      // 运行中排队的消息：正常结束就接着发；停止 / 出错就放回输入框
      setTimeout(() => flushQueue(currentConvId, !evt.stopped && !evt.failed), 0);
      break;
  }
});

// ---------- 确认弹窗 ----------
let confirmingId = null;
// ---------- 通用提示 / 确认框：代替系统自带的 confirm()、alert()（Windows 上的系统弹框很难看） ----------
// uiConfirm(文字, 选项) → Promise<true/false>；uiAlert(文字) → Promise；uiDialog 返回 { ok, checked }。
// 文字里第一段是一句短话时，作为标题加粗显示，其余作为正文。会删东西、清空、无法恢复的操作自动用红色按钮。
const dlgQueue = [];
let dlgCur = null;
const DLG_DANGER = /删除|清空|注销|移除|撤销授权|取消.{0,4}授权|无法恢复|无法撤销|会丢|丢掉|丢失|delete|remove|clear all|cannot be undone|revoke|discard|will be lost/i;
const DLG_ICONS = {
  question: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9.5"/><path d="M9.3 9.2a2.8 2.8 0 0 1 5.4 1c0 1.9-2.7 2.5-2.7 4.1"/><path d="M12 17.6h.01"/></svg>',
  danger: '<svg viewBox="0 0 24 24"><path d="M10.3 3.9 2.6 17.5A2 2 0 0 0 4.3 20.5h15.4a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9.5v4.2"/><path d="M12 17.2h.01"/></svg>',
  info: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9.5"/><path d="M12 11v5.5"/><path d="M12 7.6h.01"/></svg>',
};
DLG_ICONS.warning = DLG_ICONS.danger;
function dlgSplit(msg) {
  const s = String(msg ?? '').trim();
  const parts = s.split(/\n\s*\n/);
  if (parts.length > 1 && parts[0].length <= 60 && !parts[0].includes('\n')) return { title: parts[0], body: parts.slice(1).join('\n\n') };
  if (s.length <= 60 && !s.includes('\n')) return { title: s, body: '' };
  return { title: '', body: s };
}
function dlgOkText(kind, text) {
  if (kind !== 'danger') return T('dlgOk');
  if (/删除|delete/i.test(text)) return T('delete');
  if (/清空|clear/i.test(text)) return T('dlgClear');
  if (/移除|remove/i.test(text)) return T('dlgRemove');
  return T('dlgOk');
}
function uiDialog(opts = {}) {
  return new Promise((resolve) => {
    dlgQueue.push({ opts, resolve });
    if (!dlgCur) dlgNext();
  });
}
function dlgNext() {
  dlgCur = dlgQueue.shift() || null;
  if (!dlgCur) return;
  const o = dlgCur.opts;
  const { title, body } = o.title !== undefined ? { title: o.title, body: o.message || '' } : dlgSplit(o.message);
  const all = `${title}\n${body}`;
  const kind = o.kind || (o.alert ? 'info' : DLG_DANGER.test(all) ? 'danger' : 'question');
  $('dlgCard').className = 'card dlg-card ' + kind;
  $('dlgIcon').innerHTML = DLG_ICONS[kind] || DLG_ICONS.question;
  $('dlgTitle').textContent = title;
  $('dlgTitle').classList.toggle('hidden', !title);
  $('dlgBody').textContent = body;
  $('dlgBody').classList.toggle('hidden', !body);
  $('dlgCheckRow').classList.toggle('hidden', !o.checkbox);
  $('dlgCheck').checked = false;
  $('dlgCheckLabel').textContent = o.checkbox || '';
  const ok = $('dlgOk');
  const cancel = $('dlgCancel');
  ok.textContent = o.okText || (o.alert ? T('dlgGotIt') : dlgOkText(kind, all));
  ok.classList.toggle('danger-fill', kind === 'danger');
  cancel.textContent = o.cancelText || T('cancel');
  cancel.classList.toggle('hidden', !!o.alert);
  $('dlgModal').classList.remove('hidden');
  // 危险操作默认聚焦「取消」，免得顺手按回车就删了
  setTimeout(() => ((kind === 'danger' || o.focusCancel) && !o.alert ? cancel : ok).focus(), 0);
}
function dlgClose(okClicked) {
  if (!dlgCur) return;
  const { resolve, opts } = dlgCur;
  $('dlgModal').classList.add('hidden');
  resolve({ ok: !!okClicked || !!opts.alert, checked: !!$('dlgCheck').checked && !!okClicked });
  dlgNext();
}
$('dlgOk').onclick = () => dlgClose(true);
$('dlgCancel').onclick = () => dlgClose(false);
$('dlgModal').addEventListener('mousedown', (e) => {
  if (e.target === $('dlgModal')) dlgClose(false);
});
// 弹框打开时：Esc 取消、回车按当前聚焦的按钮；不让按键传到下面的界面（比如 Esc 关掉设置）
document.addEventListener(
  'keydown',
  (e) => {
    if (!dlgCur) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      dlgClose(false);
    } else if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      e.stopPropagation();
      const f = document.activeElement;
      if (f === $('dlgCancel')) dlgClose(false);
      else if (f === $('dlgCheck')) $('dlgCheck').checked = !$('dlgCheck').checked;
      else dlgClose(true);
    } else if (e.key === 'Tab') {
      // 焦点只在弹框里转
      const items = [$('dlgCheck'), $('dlgCancel'), $('dlgOk')].filter((x) => x.offsetParent);
      const i = items.indexOf(document.activeElement);
      e.preventDefault();
      items[(i + (e.shiftKey ? items.length - 1 : 1)) % items.length]?.focus();
    }
  },
  true
);
const uiConfirm = (message, o = {}) => uiDialog({ message, ...o }).then((r) => r.ok);
const uiAlert = (message, o = {}) => uiDialog({ message, alert: true, ...o });

// AI 提的选择题：显示在对话里的选项卡，点一下就答；可多选、可自己填、可跳过
const pendingAsks = new Map(); // convId -> evt（切走再切回来还能看到）
function showAskCard(evt) {
  if (evt.convId) pendingAsks.set(evt.convId, evt);
  document.getElementById('ask-' + evt.id)?.remove();
  const { options = [], multi } = evt.ask || {};
  const d = document.createElement('div');
  d.className = 'ask-card';
  d.id = 'ask-' + evt.id;
  d.innerHTML = `<div class="ask-q">${esc(evt.title)}${multi ? `<span class="ask-multi">${esc(T('askMultiHint'))}</span>` : ''}</div>
    <div class="ask-opts">${options.map((o, i) => `<button type="button" class="ask-opt" data-i="${i}"><b>${esc(o.label)}</b>${o.detail ? `<span>${esc(o.detail)}</span>` : ''}</button>`).join('')}</div>
    <div class="ask-other"><input type="text" placeholder="${esc(T('askOtherPh'))}" aria-label="${esc(T('askOther'))}" /></div>
    <div class="ask-foot"><button type="button" class="small ghost ask-skip">${esc(T('askSkip'))}</button>${multi ? `<button type="button" class="small primary ask-ok">${esc(T('askOk'))}</button>` : ''}</div>`;
  const picked = new Set();
  const finish = (ok, answer) => {
    pendingAsks.delete(evt.convId);
    window.api.confirmReply(evt.id, ok, ok ? { answer } : {});
    d.classList.add('done');
    d.innerHTML = `<div class="ask-q">${esc(evt.title)}</div><div class="ask-result">${esc(ok ? T('askDoneLabel') + answer : T('askSkippedLabel'))}</div>`;
  };
  const input = d.querySelector('.ask-other input');
  const answerText = () => [...[...picked].sort().map((i) => options[i].label), input.value.trim()].filter(Boolean).join('；');
  d.querySelectorAll('.ask-opt').forEach((b) => {
    b.onclick = () => {
      const i = Number(b.dataset.i);
      if (!multi) return finish(true, options[i].label);
      picked.has(i) ? picked.delete(i) : picked.add(i);
      b.classList.toggle('on', picked.has(i));
    };
  });
  input.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.isComposing && answerText()) {
      e.preventDefault();
      finish(true, answerText());
    }
  };
  d.querySelector('.ask-skip').onclick = () => finish(false);
  const okBtn = d.querySelector('.ask-ok');
  if (okBtn) okBtn.onclick = () => answerText() && finish(true, answerText());
  append(d);
  d.scrollIntoView({ block: 'nearest' });
}
function showConfirm(evt) {
  if (evt.ask) return showAskCard(evt);
  confirmingId = evt.id;
  $('confirmTitle').textContent = evt.title;
  const body = $('confirmBody');
  body.classList.toggle('diff', !evt.detail);
  if (evt.detail) {
    // 团队操作（开会员、设客服等）：说明 + 可选项（客服类型、有效期）
    body.innerHTML = `<div class="confirm-detail">${esc(evt.detail)}</div>` + (evt.choices || []).map((c) =>
      `<label class="confirm-choice"><span>${esc(c.label)}</span><select data-key="${esc(c.key)}">${c.options.map((o) =>
        `<option value="${esc(String(o.value))}"${String(o.value) === String(c.value) ? ' selected' : ''}>${esc(o.label)}</option>`).join('')}</select></label>`).join('');
  } else if (evt.command) {
    body.innerHTML = `<div class="cmd">${evt.tool === 'run_command' || evt.tool === 'run_in_terminal' ? '$ ' : ''}${esc(evt.command)}</div>`
      + (evt.allowKey ? `<label class="confirm-always"><input type="checkbox" id="confirmAlways" /><span>${esc(T('allowAlways', { cmd: evt.allowKey }))}</span></label>` : '');
  } else {
    body.innerHTML = diffHtml(evt.diff);
  }
  $('confirmYes').textContent = evt.yes || T('allow');
  $('confirmNo').textContent = evt.detail ? T('cancel') : T('reject');
  $('confirmModal').classList.remove('hidden');
  const done = (ok) => {
    $('confirmModal').classList.add('hidden');
    const values = {};
    body.querySelectorAll('select[data-key]').forEach((sel) => {
      const c = (evt.choices || []).find((x) => x.key === sel.dataset.key);
      const opt = c?.options.find((o) => String(o.value) === sel.value);
      values[sel.dataset.key] = opt ? opt.value : sel.value;
    });
    if (ok && document.getElementById('confirmAlways')?.checked) values.always = true;
    window.api.confirmReply(evt.id, ok, values);
  };
  $('confirmYes').onclick = () => done(true);
  $('confirmNo').onclick = () => done(false);
}

// ---------- 右侧面板：浏览器和终端共用，顶上一排标签切换 ----------
// 浏览器的网页是主进程的原生视图，叠在 #browserView 上；这里负责把占位区域的位置同步过去，
// 不在看浏览器（切到了终端、面板收起、弹窗打开、正在拖宽度）时让原生视图暂时让开（它总在最上层，会挡住别的东西）。
// 终端的每个标签对应主进程里的一个终端（node-pty），这里用 xterm 显示、把按键发回去。
// 收起面板不会结束终端，里面的程序继续跑；点终端标签上的 × 才结束。
let sideOpen = false;
let sideView = 'term'; // 'browser' | 'term'
let browserOpen = false; // 浏览器标签在不在
let modalPaused = false;
let paneResizing = false;
const terms = new Map(); // id -> { term, fit, search, el, tabEl, tab }
let termActive = null;
let termAvail = null;

function applyBrowserSuspend() {
  window.api.browserSuspend(modalPaused || paneResizing || !sideOpen || sideView !== 'browser' || !browserOpen);
}
function syncBrowserBounds() {
  if (!browserOpen || !sideOpen || sideView !== 'browser') return;
  const r = $('browserView').getBoundingClientRect();
  window.api.browserBounds({ x: r.left, y: r.top, width: r.width, height: r.height });
}
function renderSide() {
  $('sidePane').classList.toggle('hidden', !sideOpen);
  $('browserPane').classList.toggle('hidden', sideView !== 'browser');
  $('termPane').classList.toggle('hidden', sideView !== 'term');
  $('spBrowserTab').classList.toggle('hidden', !browserOpen);
  $('spBrowserTab').classList.toggle('active', sideView === 'browser');
  for (const t of terms.values()) termRenderTab(t);
  $('browserBtn').classList.toggle('on', sideOpen && sideView === 'browser');
  $('termBtn').classList.toggle('on', sideOpen && sideView === 'term');
  updatePaneButtons();
  applyBrowserSuspend();
  requestAnimationFrame(() => {
    syncBrowserBounds();
    if (sideView === 'term') termFitActive();
  });
}
// 顶栏的「浏览器」「终端」按钮：用到时才显示（和 Claude 一样）。
// 浏览器：这个对话开着网页时；终端：有终端标签时。没用到时可以用 /browser、/terminal 或 Ctrl+` 打开
function updatePaneButtons() {
  $('browserBtn').classList.toggle('hidden', !browserOpen);
  $('termBtn').classList.toggle('hidden', !terms.size);
}
function showSide(view) {
  sideOpen = true;
  sideView = view;
  renderSide();
}
// 收起整个面板：浏览器关掉（和以前一样，下次点「浏览器」再打开）；终端留着在后台跑
function hideSide() {
  if (browserOpen) {
    browserOpen = false;
    window.api.browserHide();
  }
  sideOpen = false;
  renderSide();
}

// ---------- 浏览器 ----------
function openBrowserPane() {
  const first = !browserOpen;
  browserOpen = true;
  showSide('browser');
  if (first) requestAnimationFrame(() => window.api.browserShow());
}
// fromMain：主进程已经藏好了页面（切到了没开过浏览器的对话）
function closeBrowserPane(fromMain) {
  if (!browserOpen) return;
  browserOpen = false;
  if (fromMain !== true) window.api.browserHide();
  if (sideView === 'browser') {
    if (terms.size && sideOpen) sideView = 'term';
    else sideOpen = false;
  }
  renderSide();
}
function renderBrowserState(s) {
  if (document.activeElement !== $('bpUrl')) $('bpUrl').value = s.url && s.url !== 'about:blank' ? s.url : '';
  $('bpBack').disabled = !s.canBack;
  $('bpFwd').disabled = !s.canForward;
  $('bpLoading').classList.toggle('hidden', !s.loading);
}
// 顶栏「浏览器」：正在看浏览器就关掉它；浏览器开着但在看终端就切过去；没开就打开
$('browserBtn').onclick = () => {
  if (sideOpen && sideView === 'browser') closeBrowserPane();
  else openBrowserPane();
};
$('spBrowserTab').onclick = (e) => {
  if (e.target.closest('.tp-x')) return;
  showSide('browser');
};
$('bpClose').onclick = () => closeBrowserPane();
$('spClose').onclick = () => hideSide();
$('bpBack').onclick = () => window.api.browserBack();
$('bpFwd').onclick = () => window.api.browserForward();
$('bpReload').onclick = () => window.api.browserReload();
// ---------- 从本机浏览器导入登录状态：选浏览器 → 勾网站 → 导入（只导入勾选的，不上传） ----------
const ck = { list: [], domains: [], checked: new Set(), browserId: '', profileId: '', q: '' };
async function openCookieImport(preset) {
  const st = await window.api.browserState().catch(() => ({}));
  let host = '';
  try {
    host = new URL(st.url || '').hostname.replace(/^www\./, '');
  } catch {}
  const site = (h) => {
    const p = String(h || '').split('.');
    return p.length <= 2 ? h : p.slice(/\.(com|net|org|gov|edu|ac|co)\.\w\w$/.test(h) ? -3 : -2).join('.');
  };
  ck.checked = new Set([preset || (host && site(host))].filter(Boolean));
  ck.q = '';
  $('ckModal').classList.remove('hidden');
  const r = await window.api.cookieBrowsers();
  ck.list = r.list || [];
  if (!r.supported || !ck.list.length) {
    $('ckBody').innerHTML = `<div class="ck-empty">${esc(T(r.supported ? 'ckNoBrowser' : 'ckWinNote'))}</div>`;
    $('ckNote').textContent = '';
    $('ckGo').classList.add('hidden');
    return;
  }
  $('ckGo').classList.remove('hidden');
  const b = ck.list.find((x) => x.id === ck.browserId) || ck.list[0];
  ck.browserId = b.id;
  ck.profileId = (b.profiles.find((p) => p.id === ck.profileId) || b.profiles[0]).id;
  renderCookieImport(true);
}
async function renderCookieImport(reload) {
  const b = ck.list.find((x) => x.id === ck.browserId);
  const opts = ck.list.flatMap((x) => x.profiles.map((p) => ({ v: x.id + '|' + p.id, t: x.name + (x.profiles.length > 1 ? ' · ' + p.name : '') })));
  $('ckBody').innerHTML = `<div class="ck-pick"><select id="ckFrom" aria-label="${esc(T('ckFrom'))}">${opts.map((o) => `<option value="${esc(o.v)}"${o.v === ck.browserId + '|' + ck.profileId ? ' selected' : ''}>${esc(o.t)}</option>`).join('')}</select></div>
    <input id="ckQ" class="ck-search" placeholder="${esc(T('ckSearch'))}" value="${esc(ck.q)}" /><div class="ck-list" id="ckList"><div class="ck-empty">${esc(T('ckLoading'))}</div></div>`;
  $('ckNote').textContent = b.id === 'firefox' ? '' : T('ckMacNote', { browser: b.name === 'Edge' ? 'Microsoft Edge' : b.name });
  $('ckFrom').onchange = (e) => {
    [ck.browserId, ck.profileId] = e.target.value.split('|');
    renderCookieImport(true);
  };
  $('ckQ').oninput = (e) => {
    ck.q = e.target.value.trim().toLowerCase();
    drawCookieList();
  };
  if (reload) {
    const r = await window.api.cookieDomains({ browserId: ck.browserId, profileId: ck.profileId });
    ck.domains = r.ok ? r.list : [];
    if (!r.ok) $('ckList').innerHTML = `<div class="ck-empty">${esc(T('ckErrOther', { err: r.error }))}</div>`;
  }
  drawCookieList();
}
function drawCookieList() {
  const box = $('ckList');
  if (!box) return;
  // 勾上的排前面；搜索时只显示匹配的
  const list = ck.domains.filter((d) => !ck.q || d.domain.includes(ck.q)).sort((a, b) => ck.checked.has(b.domain) - ck.checked.has(a.domain));
  box.innerHTML = list.length
    ? list.slice(0, 300).map((d) => `<label class="ck-row"><input type="checkbox" data-d="${esc(d.domain)}"${ck.checked.has(d.domain) ? ' checked' : ''} /><span>${esc(d.domain)}</span><em>${esc(T('ckCount', { n: d.count }))}</em></label>`).join('')
    : `<div class="ck-empty">${esc(T(ck.q ? 'ckNoMatch' : 'ckEmptyList'))}</div>`;
  box.onchange = (e) => {
    const d = e.target.dataset.d;
    if (!d) return;
    e.target.checked ? ck.checked.add(d) : ck.checked.delete(d);
    updateCookieGo();
  };
  updateCookieGo();
}
function updateCookieGo() {
  const n = ck.checked.size;
  $('ckGo').textContent = n ? T('ckGo', { n }) : T('ckGoNone');
}
$('bpCookies').onclick = () => openCookieImport();
$('ckCancel').onclick = () => $('ckModal').classList.add('hidden');
$('ckModal').addEventListener('click', (e) => e.target === $('ckModal') && $('ckModal').classList.add('hidden'));
$('ckGo').onclick = async () => {
  if (!ck.checked.size) return showToast(T('ckGoNone'), 'info');
  $('ckGo').disabled = true;
  try {
    const r = await window.api.cookieImport({ browserId: ck.browserId, profileId: ck.profileId, domains: [...ck.checked] });
    if (!r.ok) return showToast(r.error === 'keychain_denied' ? T('ckErr_keychain_denied') : T('ckErrOther', { err: r.error }));
    $('ckModal').classList.add('hidden');
    showToast(T('ckDone', { n: r.imported }), 'info');
  } finally {
    $('ckGo').disabled = false;
  }
};
$('bpForm').onsubmit = (e) => {
  e.preventDefault();
  const v = $('bpUrl').value.trim();
  if (v) window.api.browserNavigate(v);
  $('bpUrl').blur();
};
new ResizeObserver(syncBrowserBounds).observe($('browserView'));
window.addEventListener('resize', syncBrowserBounds);
// 任何弹窗打开时暂时隐藏网页
{
  const anyModal = () => [...document.querySelectorAll('.modal')].some((m) => !m.classList.contains('hidden')) || !$('authScreen').classList.contains('hidden');
  const check = () => {
    const s = anyModal();
    if (s === modalPaused) return;
    modalPaused = s;
    $('bpPaused').classList.toggle('hidden', !s);
    applyBrowserSuspend();
  };
  const mo = new MutationObserver(check);
  document.querySelectorAll('.modal, #authScreen').forEach((m) => mo.observe(m, { attributes: true, attributeFilter: ['class'] }));
}
// 拖动左边缘调整宽度（浏览器和终端共用一个宽度）
{
  const pane = $('sidePane');
  let startX = 0;
  let startW = 0;
  const move = (e) => {
    pane.style.width = Math.min(Math.max(startW + (startX - e.clientX), 360), window.innerWidth - 560) + 'px';
    syncBrowserBounds();
  };
  const up = () => {
    document.removeEventListener('mousemove', move);
    document.removeEventListener('mouseup', up);
    document.body.classList.remove('resizing');
    paneResizing = false;
    applyBrowserSuspend();
    syncBrowserBounds();
    try {
      localStorage.setItem('sidePaneWidth', pane.style.width);
    } catch {}
  };
  $('spResize').addEventListener('mousedown', (e) => {
    startX = e.clientX;
    startW = pane.getBoundingClientRect().width;
    document.body.classList.add('resizing');
    paneResizing = true; // 拖动时网页会吃掉鼠标事件，先隐藏
    applyBrowserSuspend();
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  });
  try {
    const w = localStorage.getItem('sidePaneWidth') || localStorage.getItem('browserPaneWidth');
    if (w) pane.style.width = w;
  } catch {}
}

// ---------- 终端 ----------
const TERM_LIGHT = {
  black: '#1f2328', red: '#c4312b', green: '#1a7f37', yellow: '#9a6700', blue: '#2f6fde', magenta: '#8250df', cyan: '#1b7c83', white: '#6e7781',
  brightBlack: '#57606a', brightRed: '#d1242f', brightGreen: '#2da44e', brightYellow: '#bf8700', brightBlue: '#3b82f6', brightMagenta: '#a475f9', brightCyan: '#3192aa', brightWhite: '#8c959f',
};
function termTheme() {
  const cs = getComputedStyle(document.body);
  const v = (n) => cs.getPropertyValue(n).trim();
  const dark = matchMedia('(prefers-color-scheme: dark)').matches;
  return { background: v('--panel') || (dark ? '#242423' : '#ffffff'), foreground: v('--text') || (dark ? '#e9e8e4' : '#1f2328'), cursor: v('--accent'), cursorAccent: v('--panel'), selectionBackground: dark ? '#3a4d75' : '#c9d9f7', ...(dark ? {} : TERM_LIGHT) };
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  const th = termTheme();
  for (const t of terms.values()) t.term.options.theme = th;
});
function termFitActive() {
  const t = terms.get(termActive);
  if (!t || !sideOpen || sideView !== 'term') return;
  try {
    t.fit.fit();
  } catch {}
}
const termLabel = (tab) => tab.name || tab.fg || tab.title;
function termRenderTab(t) {
  const tab = t.tab;
  t.tabEl.classList.toggle('active', sideView === 'term' && tab.id === termActive);
  t.tabEl.classList.toggle('exited', !!tab.exited);
  t.tabEl.querySelector('.tp-run').classList.toggle('hidden', !tab.fg || !!tab.exited);
  const nameEl = t.tabEl.querySelector('.tp-name');
  if (nameEl) nameEl.textContent = termLabel(tab);
  t.tabEl.title = `${termLabel(tab)}\n${tab.cwd}${tab.byAi ? '\n' + T('termByAi') : ''}\n${T('termRenameTip')}`;
}
function termSelect(id) {
  if (!terms.has(id)) return;
  termActive = id;
  for (const [tid, t] of terms) t.el.classList.toggle('hidden', tid !== id);
  showSide('term');
  termHideQuote();
  window.api.termFocus(id);
  setTimeout(() => {
    termFitActive();
    terms.get(id)?.term.focus();
  }, 0);
}
// 终端里的网址：本机的开发服务器（localhost）在内置浏览器里打开，其他的用系统浏览器
function termOpenLink(_e, uri) {
  const local = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?(\/|$)/i.test(uri);
  if (!local) return window.api.openExternal(uri);
  window.api.browserNavigate(uri.replace('://0.0.0.0', '://localhost'));
  openBrowserPane();
}
function termAdd(tab, buffer) {
  if (terms.has(tab.id)) return terms.get(tab.id);
  const term = new Terminal({
    fontFamily: 'Menlo, Monaco, "SF Mono", Consolas, "Cascadia Mono", "Courier New", monospace',
    fontSize: 12.5,
    lineHeight: 1.15,
    cursorBlink: true,
    scrollback: 5000,
    macOptionIsMeta: true,
    allowProposedApi: true, // 搜索高亮要用
    theme: termTheme(),
  });
  const fit = new FitAddon.FitAddon();
  const search = new SearchAddon.SearchAddon();
  term.loadAddon(fit);
  term.loadAddon(search);
  term.loadAddon(new WebLinksAddon.WebLinksAddon(termOpenLink));
  const el = document.createElement('div');
  el.className = 'tp-term hidden';
  $('tpBody').append(el);
  term.open(el);
  term.onData((d) => window.api.termWrite(tab.id, d));
  term.onResize(({ cols, rows }) => window.api.termResize(tab.id, cols, rows));
  term.onSelectionChange(() => {
    if (tab.id !== termActive) return;
    const sel = term.hasSelection() ? term.getSelection().trim() : '';
    $('tpQuote').classList.toggle('hidden', !sel);
  });
  search.onDidChangeResults?.((r) => {
    if (tab.id !== termActive) return;
    $('tpSearchCount').textContent = r && r.resultCount ? `${r.resultIndex + 1}/${r.resultCount}` : $('tpSearchInput').value ? '0' : '';
  });
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown' || !(e.metaKey || e.ctrlKey)) return true;
    // Ctrl+`：在终端里也能收起终端（不然会被终端当成控制字符吃掉）
    if (e.ctrlKey && !e.metaKey && !e.altKey && (e.key === '`' || e.code === 'Backquote')) {
      e.preventDefault();
      $('termBtn').click();
      return false;
    }
    // 有选中文字时 Cmd/Ctrl+C 复制，没选中时照常发给终端（中断程序）
    if (e.key === 'c' && term.hasSelection()) {
      navigator.clipboard.writeText(term.getSelection()).catch(() => {});
      return false;
    }
    // 搜索：Mac 上 Cmd+F；Windows 上 Ctrl+Shift+F（Ctrl+F 留给 shell）
    const isMac = /Mac/.test(navigator.platform);
    // Windows / Linux：Ctrl+V、Ctrl+Shift+V 粘贴，Ctrl+Shift+C 复制（和系统自带终端一样；不处理的话 Ctrl+V 会变成控制字符发给命令行）
    if (!isMac && e.ctrlKey && !e.altKey && !e.metaKey) {
      const k = e.key.toLowerCase();
      if (k === 'v') {
        e.preventDefault();
        navigator.clipboard.readText().then((t) => t && term.paste(t)).catch(() => {});
        return false;
      }
      if (k === 'c' && e.shiftKey) {
        e.preventDefault();
        if (term.hasSelection()) navigator.clipboard.writeText(term.getSelection()).catch(() => {});
        return false;
      }
    }
    if (e.key.toLowerCase() === 'f' && !e.altKey && (isMac ? e.metaKey && !e.shiftKey : e.ctrlKey && e.shiftKey)) {
      e.preventDefault();
      termOpenSearch();
      return false;
    }
    // Mac 上 Cmd+K 清屏（只清显示，和系统终端一样）
    if (isMac && e.metaKey && e.key === 'k') {
      e.preventDefault();
      term.clear();
      return false;
    }
    return true;
  });
  if (buffer) term.write(buffer);
  const tabEl = document.createElement('div');
  tabEl.className = 'tp-tab';
  tabEl.innerHTML = `${tab.byAi ? '<i class="tp-ai"></i>' : ''}<i class="tp-run hidden"></i><span class="tp-name"></span><button type="button" class="tp-x"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>`;
  tabEl.querySelector('.tp-x').title = T('termCloseTab');
  tabEl.onclick = (e) => {
    if (e.target.closest('.tp-x') || e.target.closest('.tp-name-edit')) return;
    termSelect(tab.id);
  };
  tabEl.ondblclick = (e) => {
    if (!e.target.closest('.tp-x')) termStartRename(tab.id);
  };
  tabEl.querySelector('.tp-x').onclick = () => window.api.termKill(tab.id);
  $('tpTabs').append(tabEl);
  const t = { term, fit, search, el, tabEl, tab };
  terms.set(tab.id, t);
  termRenderTab(t);
  updatePaneButtons();
  return t;
}
function termStartRename(id) {
  const t = terms.get(id);
  if (!t || t.tabEl.querySelector('.tp-name-edit')) return;
  const nameEl = t.tabEl.querySelector('.tp-name');
  const inp = document.createElement('input');
  inp.className = 'tp-name-edit';
  inp.value = t.tab.name || termLabel(t.tab);
  nameEl.replaceWith(inp);
  inp.focus();
  inp.select();
  let done = false;
  const finish = (save) => {
    if (done) return;
    done = true;
    const span = document.createElement('span');
    span.className = 'tp-name';
    inp.replaceWith(span);
    if (save) {
      // 清空 = 恢复自动名字（正在跑的程序 / shell）
      t.tab.name = inp.value.trim() === (t.tab.fg || t.tab.title) ? '' : inp.value.trim();
      window.api.termRename(id, t.tab.name);
    }
    termRenderTab(t);
    t.term.focus();
  };
  inp.onkeydown = (e) => {
    if (e.key === 'Enter') finish(true);
    else if (e.key === 'Escape') finish(false);
    e.stopPropagation();
  };
  inp.onblur = () => finish(true);
}
function termRemove(id) {
  const t = terms.get(id);
  if (!t) return;
  t.term.dispose();
  t.el.remove();
  t.tabEl.remove();
  terms.delete(id);
  updatePaneButtons();
  if (termActive !== id) return;
  termActive = null;
  termHideQuote();
  const next = [...terms.keys()].pop();
  if (next) termSelect(next);
  else if (browserOpen && sideOpen) showSide('browser');
  else {
    sideOpen = false;
    renderSide();
  }
}
// 新终端按面板大小启动（还没有 xterm 可以量，按字宽估算；打开后会再精确适配一次）
function termGuessSize() {
  const t0 = terms.get(termActive);
  if (t0) return { cols: t0.term.cols, rows: t0.term.rows };
  const r = $('tpBody').getBoundingClientRect();
  return r.width > 100 ? { cols: Math.floor((r.width - 30) / 7.6), rows: Math.floor((r.height - 14) / 16.6) } : {};
}
let termInstalling = false;
async function termEnsureAvail() {
  if (!termAvail?.ok) termAvail = await window.api.termAvailable();
  if (termAvail.ok) return true;
  // 终端组件不在安装包里：第一次用时一键安装（很小，几秒钟）
  if (termAvail.installable) {
    if (termInstalling || !(await uiConfirm(T('termNeedInstall')))) return false;
    termInstalling = true;
    showToast(T('termInstalling'), 'info');
    try {
      termAvail = await window.api.termInstall();
    } finally {
      termInstalling = false;
    }
    if (termAvail.ok) {
      showToast(T('termInstalled'), 'info');
      return true;
    }
    showToast(T('termInstallFailed', { e: termAvail.error || termAvail.reason || '' }));
    return false;
  }
  showToast(T('termUnsupported'));
  return false;
}
async function termNew() {
  if (!(await termEnsureAvail())) return;
  if (!sideOpen || sideView !== 'term') showSide('term'); // 先显示出来，才量得到面板大小
  const r = await window.api.termCreate(termGuessSize());
  if (r?.error) showToast(T('termCreateFail', { e: r.error }));
  // 标签由主进程的 created 事件加进来
}
// 顶栏「终端」：正在看终端就收起面板；否则切到终端（还没有就新开一个）
$('termBtn').onclick = async () => {
  if (sideOpen && sideView === 'term') return hideSide();
  if (!(await termEnsureAvail())) return;
  if (!terms.size) return termNew();
  termSelect(termActive && terms.has(termActive) ? termActive : [...terms.keys()].pop());
};
$('tpNew').onclick = () => termNew();

// 选中终端里的文字 → 「发给 AI」：放进输入框，用户补一句问题再发
function termHideQuote() {
  $('tpQuote').classList.add('hidden');
}
$('tpQuote').onmousedown = (e) => e.preventDefault(); // 别让点击把选区清掉
$('tpQuote').onclick = () => {
  const t = terms.get(termActive);
  const sel = t?.term.getSelection().replace(/\s+$/gm, '').trim();
  if (!sel) return termHideQuote();
  const inp = $('input');
  const block = `${T('termQuoteHead', { name: termLabel(t.tab) })}\n\`\`\`\n${sel}\n\`\`\`\n`;
  inp.value = inp.value.trim() ? `${inp.value.replace(/\s+$/, '')}\n\n${block}` : block;
  inp.dispatchEvent(new Event('input'));
  t.term.clearSelection();
  termHideQuote();
  inp.focus();
  inp.setSelectionRange(inp.value.length, inp.value.length);
};

// Cmd/Ctrl+F 搜索
function termOpenSearch() {
  $('tpSearch').classList.remove('hidden');
  $('termPane').classList.add('searching');
  const t = terms.get(termActive);
  const sel = t?.term.hasSelection() ? t.term.getSelection().split('\n')[0].trim() : '';
  if (sel) $('tpSearchInput').value = sel;
  $('tpSearchInput').focus();
  $('tpSearchInput').select();
  if ($('tpSearchInput').value) termFind(true, true);
  requestAnimationFrame(termFitActive);
}
function termCloseSearch() {
  $('tpSearch').classList.add('hidden');
  $('termPane').classList.remove('searching');
  $('tpSearchCount').textContent = '';
  for (const t of terms.values()) t.search.clearDecorations();
  requestAnimationFrame(termFitActive);
  terms.get(termActive)?.term.focus();
}
function termFind(next = true, incremental = false) {
  const t = terms.get(termActive);
  const q = $('tpSearchInput').value;
  if (!t) return;
  if (!q) {
    t.search.clearDecorations();
    $('tpSearchCount').textContent = '';
    return;
  }
  const dark = matchMedia('(prefers-color-scheme: dark)').matches;
  const opts = {
    incremental,
    decorations: { matchBackground: dark ? '#5a4a12' : '#fff1a8', matchOverviewRuler: '#d4a72c', activeMatchBackground: dark ? '#b8860b' : '#ffb340', activeMatchColorOverviewRuler: '#ff8c00' },
  };
  const found = next ? t.search.findNext(q, opts) : t.search.findPrevious(q, opts);
  if (!found) $('tpSearchCount').textContent = '0';
}
$('tpSearchInput').oninput = () => termFind(true, true);
$('tpSearchInput').onkeydown = (e) => {
  if (e.key === 'Enter') termFind(!e.shiftKey);
  else if (e.key === 'Escape') termCloseSearch();
};
$('tpSearchNext').onclick = () => termFind(true);
$('tpSearchPrev').onclick = () => termFind(false);
$('tpSearchClose').onclick = () => termCloseSearch();

window.api.onTermEvent((e) => {
  if (e.type === 'data') terms.get(e.id)?.term.write(e.data);
  else if (e.type === 'created') {
    termAdd(e.tab);
    // AI 开的终端：把面板打开给用户看；用户自己点「+」开的也切过去
    termSelect(e.tab.id);
  } else if (e.type === 'tab') {
    const t = terms.get(e.tab.id);
    if (t) {
      Object.assign(t.tab, e.tab);
      termRenderTab(t);
    }
  } else if (e.type === 'exit') {
    const t = terms.get(e.id);
    if (t) {
      t.tab.exited = true;
      t.tab.fg = '';
      t.term.write(`\r\n\x1b[2m${T('termExitedLine', { code: e.code ?? '?' })}\x1b[0m\r\n`);
      termRenderTab(t);
    }
  } else if (e.type === 'closed') termRemove(e.id);
  else if (e.type === 'reveal') termSelect(e.id); // 点了「命令跑完了」的系统通知
  else if (e.type === 'password') {
    // 终端在等密码：切过去、把光标放进终端，提示用户自己输入
    termSelect(e.id);
    showToast(T('termPasswordToast'), 'info');
  }
});
// 界面重新加载（比如更新后）：把主进程里还开着的终端接回来
window.api.termList().then((list) => {
  for (const tab of list || []) termAdd(tab, tab.buffer);
  if (list?.length) termActive = (list.find((x) => x.active) || list[list.length - 1]).id;
});
new ResizeObserver(() => termFitActive()).observe($('tpBody'));
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && termFitActive());

// ---------- 设置弹窗 ----------
const SAVE_TABS = ['models', 'behavior', 'safety'];
function switchTab(name) {
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  document.querySelectorAll('.tab-body section').forEach((sec) => sec.classList.toggle('hidden', sec.dataset.pane !== name));
  // 「保存 / 取消」只在要点保存才生效的页面显示；其他页面改了立即生效，右上角关闭即可
  $('settingsFoot').classList.toggle('hidden', !SAVE_TABS.includes(name));
  if (name === 'data') refreshDataInfo();
  if (name === 'remote') refreshRemote();
  if (name === 'experts') refreshExpertsPane();
  if (name === 'mcp') loadMcp();
  if (name === 'account') loadAccount();
  if (name === 'team') loadTeam();
  if (name === 'usage') loadUsage();
  if (name === 'feedback') loadFeedback();
  if (name === 'about') loadAbout();
  if (name === 'schedules') loadSchedules();
}
document.querySelectorAll('.tabs button').forEach((b) => (b.onclick = () => (switchTab(b.dataset.tab), markSettingsHits(b.dataset.tab))));
// 设置里搜索：只留下有匹配内容的分页，跳到第一个，并把匹配的设置项标出来
const settingsQuery = () => $('settingsSearch').value.trim().toLowerCase();
function markSettingsHits(tab) {
  document.querySelectorAll('#settingsModal .search-hit').forEach((x) => x.classList.remove('search-hit'));
  const q = settingsQuery();
  const pane = q && document.querySelector(`.tab-body section[data-pane="${tab}"]`);
  if (!pane) return [];
  const hits = [...pane.querySelectorAll('.field, h4, .seg, .theme-cards')].filter((f) => f.textContent.toLowerCase().includes(q));
  hits.forEach((f) => f.classList.add('search-hit'));
  hits[0]?.scrollIntoView({ block: 'center' });
  return hits;
}
$('settingsSearch').oninput = () => {
  const q = settingsQuery();
  let first = null;
  for (const b of document.querySelectorAll('.card.settings .tabs button[data-tab]')) {
    const pane = document.querySelector(`.tab-body section[data-pane="${b.dataset.tab}"]`);
    const ok = !q || b.textContent.toLowerCase().includes(q) || !!pane?.textContent.toLowerCase().includes(q);
    b.classList.toggle('search-miss', !ok);
    if (q && ok && !first && !b.classList.contains('hidden')) first = b.dataset.tab;
  }
  document.querySelectorAll('.card.settings .tabs .tabs-sep').forEach((x) => x.classList.toggle('hidden', !!q));
  if (first) switchTab(first);
  markSettingsHits(first || '');
  $('settingsNoHit').classList.toggle('hidden', !q || !!first);
};
$('settingsSearch').onkeydown = (e) => {
  if (e.key === 'Escape' && e.target.value) {
    e.stopPropagation();
    e.target.value = '';
    $('settingsSearch').oninput();
  }
};

const fmtSize = (n) => (n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB');
// ---------- 手机远程控制 ----------
function renderRemoteChip(st) {
  const active = (st?.active || []).length;
  $('remoteChip').classList.toggle('hidden', !active);
  $('remoteChip').title = active ? T('remoteChipTip', { names: st.active.filter(Boolean).join('、') || '-' }) : '';
}
$('remoteChip').onclick = () => openSettings('remote');
async function refreshRemote() {
  const st = await window.api.remoteStatus();
  const on = !!settings.remoteEnabled;
  $('remoteEnabled').checked = on;
  $('remoteKeepAwake').checked = settings.remoteKeepAwake !== false;
  $('remoteBrowseScope').value = settings.remoteBrowseScope || 'common';
  $('remoteMore').classList.toggle('hidden', !on);
  const info = $('remoteInfo');
  info.classList.toggle('err', !!(on && st.error));
  info.textContent = !on ? T('remoteOff') : st.error ? T('remoteErr', { err: st.error }) : st.online ? (st.active.length ? T('remoteActive', { names: st.active.filter(Boolean).join('、') || '-' }) : T('remoteOnline')) : T('remoteConnecting');
  renderRemoteChip(st);
  if (!on) return;
  $('remoteUrl').textContent = st.url;
  if (document.activeElement !== $('remoteName')) $('remoteName').value = settings.remoteName || '';
  $('remoteName').placeholder = st.defaultName || '';
  $('remoteQr').src = await window.api.remoteQr();
  const box = $('remoteTrustedList');
  box.innerHTML = st.trusted.length ? '' : `<div class="hint">${esc(T('remoteNoTrusted'))}</div>`;
  for (const t of st.trusted.slice().reverse()) {
    const row = document.createElement('div');
    row.className = 'data-row';
    row.innerHTML = `<div><b>${esc(t.name || T('remotePhone'))}</b><div class="hint">${esc(T('remoteTrustedAt', { time: new Date(t.at).toLocaleString(), ip: t.ip || '-' }))}</div></div><button class="ghost danger small" type="button">${esc(T('remoteRevoke'))}</button>`;
    row.querySelector('button').onclick = async () => {
      if (!(await uiConfirm(T('remoteRevokeConfirm', { name: t.name || T('remotePhone') })))) return;
      await window.api.remoteUntrust(t.sid);
      settings = await window.api.getSettings();
      refreshRemote();
    };
    box.appendChild(row);
  }
}
$('remoteEnabled').onchange = async (e) => {
  const on = e.target.checked;
  if (on && !(await uiConfirm(T('remoteEnableConfirm')))) {
    e.target.checked = false;
    return;
  }
  settings = await window.api.saveSettings({ remoteEnabled: on });
  setTimeout(refreshRemote, 800);
};
$('remoteBrowseScope').onchange = async (e) => (settings = await window.api.saveSettings({ remoteBrowseScope: e.target.value }));
$('remoteKeepAwake').onchange = async (e) => {
  settings = await window.api.saveSettings({ remoteKeepAwake: e.target.checked });
};
$('remoteName').onchange = async (e) => {
  settings = await window.api.saveSettings({ remoteName: e.target.value.trim().slice(0, 40) });
  showToast(T('remoteNameSaved'), 'info');
};
$('remoteCopy').onclick = () => {
  navigator.clipboard.writeText($('remoteUrl').textContent);
  showToast(T('copied'), 'ok');
};
window.api.remoteStatus().then(renderRemoteChip).catch(() => {});
function renderSyncStatus(st) {
  const box = $('convSyncInfo');
  if (!box) return;
  const on = !!settings.convSync;
  $('convSync').checked = on;
  $('convSyncNow').classList.toggle('hidden', !on);
  $('convSyncNow').disabled = !!st?.busy;
  box.classList.toggle('err', !!(on && st?.error));
  if (!on) return (box.textContent = T('convSyncOff'));
  if (st?.busy) return (box.textContent = T('convSyncBusy'));
  if (st?.error === 'conv_limit') return (box.textContent = T('convSyncLimit', { n: st.limit || 2000 }));
  if (st?.error) return (box.textContent = T('convSyncFail', { err: st.error }));
  if (!st?.lastSync) return (box.textContent = T('convSyncNever'));
  const d = new Date(st.lastSync);
  const time = d.toDateString() === new Date().toDateString() ? d.toTimeString().slice(0, 5) : d.toLocaleString();
  box.textContent = T('convSyncOk', { time, n: st.count || 0 });
}
$('convSync').onchange = async (e) => {
  const on = e.target.checked;
  if (!(await uiConfirm(T(on ? 'convSyncOnConfirm' : 'convSyncOffConfirm')))) {
    e.target.checked = !on;
    return;
  }
  settings = await window.api.saveSettings({ convSync: on });
  renderSyncStatus(await window.api.convSyncStatus());
};
$('convSyncNow').onclick = async () => {
  renderSyncStatus({ busy: true });
  renderSyncStatus(await window.api.convSyncNow());
  refreshConvs();
};
async function refreshDataInfo() {
  window.api.convSyncStatus().then(renderSyncStatus);
  const d = await window.api.dataInfo();
  $('backupInfo').textContent = T('backupInfo', { count: d.backups.count, size: fmtSize(d.backups.size) });
  $('convInfo').textContent = T('chatInfo', { count: d.convs.count, size: fmtSize(d.convs.size) });
  $('cacheInfo').textContent = T('cacheInfo', { size: fmtSize(d.cache?.size || 0) });
  $('autoArchiveDays').value = String(Number(settings.autoArchiveDays) || 0);
  paintOutputDir(await window.api.outputDirGet());
  $('dataDirInfo').textContent = d.dataDir;
  $('versionInfo').textContent = T('version', { v: d.version });
}

// 配色：[id, 浅色版的 侧栏 / 对话区 / 强调色]（只用来画选择卡片）
const PALETTES = [
  ['default', '#121830', '#ffffff', '#4a6bff'],
  ['forest', '#11261b', '#ffffff', '#2f855a'],
  ['ocean', '#0e2331', '#ffffff', '#0e7490'],
  ['lavender', '#1c1634', '#ffffff', '#7c5cd6'],
  ['sand', '#2a1d13', '#fffdfa', '#c2410c'],
  ['rose', '#2a1322', '#ffffff', '#c93c66'],
];
// Windows：右上角最小化 / 关闭按钮那一块的底色跟顶栏一致（换配色、深浅色时都要更新）
function syncTitleBar() {
  if (document.documentElement.classList.contains('os-mac') || !window.api.titleBar) return;
  requestAnimationFrame(() => {
    const top = document.querySelector('.topbar');
    if (!top) return;
    const hex = (c) => {
      const m = String(c).match(/\d+(\.\d+)?/g);
      return m && m.length >= 3 ? '#' + m.slice(0, 3).map((x) => Math.round(+x).toString(16).padStart(2, '0')).join('') : null;
    };
    const color = hex(getComputedStyle(top).backgroundColor);
    const symbolColor = hex(getComputedStyle(document.body).color);
    if (color && symbolColor) window.api.titleBar({ color, symbolColor });
  });
}
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncTitleBar);
function applyPalette(id) {
  const p = PALETTES.some((x) => x[0] === id) ? id : 'default';
  if (p === 'default') delete document.documentElement.dataset.palette;
  else document.documentElement.dataset.palette = p;
  syncTitleBar();
  try { localStorage.setItem('shuttle.palette', p); } catch {}
  document.querySelectorAll('#paletteCards button').forEach((b) => b.classList.toggle('on', b.dataset.palette === p));
}
function renderPaletteCards() {
  const box = $('paletteCards');
  box.innerHTML = '';
  for (const [id, side, main, accent] of PALETTES) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.palette = id;
    b.innerHTML = `<span class="pal-pv" style="--ps:${side};--pm:${main};--pa:${accent}"></span><span>${esc(T('palette_' + id))}</span>`;
    b.onclick = async () => {
      applyPalette(id);
      settings = await window.api.saveSettings({ palette: id });
    };
    box.appendChild(b);
  }
  applyPalette(settings?.palette);
}

const CHAT_WIDTHS = { narrow: 'min(760px, 92%)', normal: 'min(1100px, max(780px, 82%))', wide: 'min(1600px, 94%)' };
function applyAppearance() {
  applyPalette(settings.palette);
  document.body.style.setProperty('--chat-font', (settings.fontSize || 14) + 'px');
  document.body.style.setProperty('--chat-w', CHAT_WIDTHS[settings.chatWidth] || CHAT_WIDTHS.normal);
  document.body.classList.toggle('view-focus', settings.transcriptView === 'focus');
  applyFontFamily(settings.fontFamily);
  applyBackground();
}

// ---------- Windows / Linux：右上角系统按钮的底色跟着界面走 ----------
// 系统按钮是系统画的一块纯色，盖在界面右上角。每秒看一次那块地方界面实际是什么颜色（把叠在一起的半透明层混合起来），变了就告诉主进程。
if (!document.documentElement.classList.contains('os-mac')) {
  const parse = (c) => {
    const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/.exec(c || '');
    return m ? [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]] : null;
  };
  const over = (top, base) => [0, 1, 2].map((i) => top[i] * top[3] + base[i] * (1 - top[3]));
  let bgAvg = null;
  let bgAvgFor = '';
  let last = '';
  const sample = async () => {
    const x = innerWidth - 70;
    const y = 24;
    const layers = []; // 从上到下
    let base = null;
    for (const el of document.elementsFromPoint(x, y)) {
      if (el.id === 'fakeCaption') continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || +cs.opacity === 0) continue;
      if (el.classList.contains('app-bg-img')) {
        // 背景图：图片（带透明度）叠在页面底色上，再盖一层遮罩
        const p = settings?.bgImage || '';
        if (p !== bgAvgFor) (bgAvgFor = p, (bgAvg = p ? await window.api.bgAvg(p) : null));
        const pageBg = parse(getComputedStyle(document.body).backgroundColor) || [255, 255, 255, 1];
        let c = bgAvg ? over([...bgAvg, +cs.opacity], pageBg) : pageBg.slice(0, 3);
        const dim = parse(getComputedStyle(el.parentElement, '::after').backgroundColor);
        const dimOp = +getComputedStyle(el.parentElement, '::after').opacity;
        if (dim) c = over([dim[0], dim[1], dim[2], dim[3] * dimOp], c);
        base = c;
        break;
      }
      const c = parse(cs.backgroundColor);
      if (!c || c[3] === 0) continue;
      const a = c[3] * (+cs.opacity || 1);
      if (a >= 0.999) {
        base = c.slice(0, 3);
        break;
      }
      layers.push([c[0], c[1], c[2], a]);
    }
    if (!base) base = (parse(getComputedStyle(document.body).backgroundColor) || [255, 255, 255]).slice(0, 3);
    for (const l of layers.reverse()) base = over(l, base);
    const hex = '#' + base.map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('');
    const lum = 0.2126 * base[0] + 0.7152 * base[1] + 0.0722 * base[2];
    const symbol = lum < 128 ? '#d4d3ce' : '#3b3f45';
    if (hex + symbol !== last) {
      last = hex + symbol;
      window.api.setCaption({ color: hex, symbol });
      window.__captionLast = last;
    }
  };
  // 只在界面可能变色时检查：深浅色切换、窗口大小变化、弹窗开关 / 配色 / 背景图（class、style 变化），合并到下一帧做一次
  let queued = false;
  const tick = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => ((queued = false), sample().catch(() => {})));
  };
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => setTimeout(tick, 50));
  addEventListener('resize', tick);
  addEventListener('focus', tick);
  // 对话内容、终端（光标每秒闪烁都会改 class）、输入框里的变化不影响标题栏颜色：跳过，免得一直在算样式
  const IGNORE_IN = '#log, .xterm, #termPane, .composer-box, #convList, .pick-pop';
  new MutationObserver((recs) => {
    if (recs.some((r) => !(r.target.closest && r.target.closest(IGNORE_IN)))) tick();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-palette'], subtree: true });
  setInterval(tick, 5000); // 兜底
  tick();
  window.__captionSample = sample;
}

// ---------- 背景图：图片 + 填充方式、透明度、模糊、遮罩、界面通透度 ----------
const BG_DEFAULTS = { bgFit: 'cover', bgOpacity: 100, bgBlur: 0, bgDim: 50, bgGlass: 60 };
const bgVal = (k) => (settings?.[k] ?? BG_DEFAULTS[k]);
function applyBackground() {
  const on = !!settings?.bgImage;
  document.body.classList.toggle('has-bg', on);
  const img = document.querySelector('#appBg .app-bg-img');
  const st = document.body.style;
  if (on) {
    const fit = bgVal('bgFit');
    img.style.backgroundImage = `url("${fileUrl(settings.bgImage)}")`;
    img.style.backgroundSize = fit === 'cover' || fit === 'contain' ? fit : 'auto';
    img.style.backgroundRepeat = fit === 'tile' ? 'repeat' : 'no-repeat';
    st.setProperty('--bg-opacity', bgVal('bgOpacity') / 100);
    st.setProperty('--bg-blur', bgVal('bgBlur') + 'px');
    st.setProperty('--bg-dim', bgVal('bgDim') / 100);
    st.setProperty('--glass', bgVal('bgGlass') + '%');
    // 侧栏是深色底白字：玻璃再透也至少留 62% 的底色，不然背景图一亮字就看不见了
    st.setProperty('--glass-side', Math.max(62, Number(bgVal('bgGlass')) + 5) + '%');
    st.setProperty('--glass-strong', Math.min(100, Number(bgVal('bgGlass')) + 15) + '%');
  } else img.style.backgroundImage = '';
  renderBgControls();
}
function renderBgControls() {
  const on = !!settings?.bgImage;
  const pv = $('bgPreview');
  pv.style.backgroundImage = on ? `url("${fileUrl(settings.bgImage)}")` : '';
  pv.classList.toggle('on', on);
  $('bgClear').classList.toggle('hidden', !on);
  $('bgControls').classList.toggle('disabled', !on);
  document.querySelectorAll('#bgFitSeg button').forEach((b) => b.classList.toggle('active', b.dataset.fit === bgVal('bgFit')));
  for (const [k, id, unit] of [['bgOpacity', 'bgOpacity', '%'], ['bgBlur', 'bgBlur', 'px'], ['bgDim', 'bgDim', '%'], ['bgGlass', 'bgGlass', '%']]) {
    if (document.activeElement !== $(id)) $(id).value = bgVal(k);
    $(id + 'Val').textContent = bgVal(k) + unit;
  }
}
const chooseBg = async () => {
  const r = await window.api.chooseBg();
  if (!r) return;
  if (r.error) return showToast(T('bgTooBig'));
  settings = await window.api.getSettings();
  applyBackground();
};
$('bgChoose').onclick = chooseBg;
$('bgPreview').onclick = chooseBg;
$('bgClear').onclick = async () => {
  await window.api.clearBg();
  settings = await window.api.getSettings();
  applyBackground();
};
document.querySelectorAll('#bgFitSeg button').forEach((b) => (b.onclick = async () => {
  settings.bgFit = b.dataset.fit;
  applyBackground();
  settings = await window.api.saveSettings({ bgFit: b.dataset.fit });
}));
for (const k of ['bgOpacity', 'bgBlur', 'bgDim', 'bgGlass']) {
  // 拖动时实时预览，松手再保存
  $(k).oninput = (e) => {
    settings[k] = Number(e.target.value);
    applyBackground();
  };
  $(k).onchange = async (e) => (settings = await window.api.saveSettings({ [k]: Number(e.target.value) }));
}
$('bgReset').onclick = async () => {
  Object.assign(settings, BG_DEFAULTS);
  applyBackground();
  settings = await window.api.saveSettings({ ...BG_DEFAULTS });
};

// ---------- Windows / Linux 默认界面字体：下载好的思源黑体（英文数字仍用 Segoe UI） ----------
function useUiFont(url) {
  if (!url || document.getElementById('uiFontFace')) return;
  const st = document.createElement('style');
  st.id = 'uiFontFace';
  st.textContent = `@font-face { font-family: "Shuttle Sans"; src: url("${url}") format("woff2"); font-weight: 100 900; font-display: swap; }
:root.os-win, :root.os-linux { --font: "Shuttle Sans", "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif; }
:root.os-win body, :root.os-linux body { font-weight: 450; }`;
  document.head.appendChild(st);
}
if (!document.documentElement.classList.contains('os-mac')) window.api.uiFont().then(useUiFont).catch(() => {});

// ---------- 字体 ----------
// 常用字体按系统里有没有装来显示；另外列出本机已安装的全部字体（Local Font Access）
const FALLBACK_FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
const FONT_PRESETS = [
  { id: 'hei', label: 'fontHei', families: ['Source Han Sans SC', 'Noto Sans CJK SC', 'Noto Sans SC', '思源黑体'] },
  { id: 'song', label: 'fontSong', families: ['Songti SC', 'STSong', 'SimSun', 'Source Han Serif SC', 'Noto Serif CJK SC', 'Noto Serif SC'], tail: 'serif' },
  { id: 'kai', label: 'fontKai', families: ['Kaiti SC', 'STKaiti', 'KaiTi', 'BiauKai'], tail: 'serif' },
  { id: 'fangsong', label: 'fontFangsong', families: ['STFangsong', 'FangSong', 'FangSong_GB2312'], tail: 'serif' },
  { id: 'yuan', label: 'fontYuan', families: ['Yuanti SC', 'YouYuan', 'Yuppy SC'] },
  { id: 'wenkai', label: 'fontWenkai', families: ['LXGW WenKai', 'LXGW WenKai Screen', '霞鹜文楷'] },
  { id: 'serif', label: 'fontSerifEn', families: ['Georgia', 'Songti SC', 'STSong', 'SimSun', 'Noto Serif CJK SC'], tail: 'serif', always: true },
  { id: 'rounded', label: 'fontRounded', families: ['ui-rounded', 'SF Pro Rounded', 'Yuanti SC', 'PingFang SC'], mac: true },
];
const q = (f) => (/^ui-/.test(f) ? f : `"${f}"`);
function fontStack(id) {
  if (!id || id === 'system') return '';
  if (id.startsWith('local:')) return `${q(id.slice(6))}, ${FALLBACK_FONT}`;
  const p = FONT_PRESETS.find((x) => x.id === id);
  if (!p) return '';
  return [...p.families.map(q), p.tail === 'serif' ? 'serif' : FALLBACK_FONT].join(', ');
}
function applyFontFamily(id) {
  const st = fontStack(id);
  if (st) document.documentElement.style.setProperty('--font', st);
  else document.documentElement.style.removeProperty('--font');
}
// 判断字体装没装：用中英文混排的样张量宽度，和兜底字体不一样就说明装了
function fontInstalled(family) {
  const c = fontInstalled.c || (fontInstalled.c = document.createElement('canvas').getContext('2d'));
  const sample = '梭子字体 Shuttle Font 0123';
  return ['monospace', 'serif'].some((base) => {
    c.font = `40px ${base}`;
    const w0 = c.measureText(sample).width;
    c.font = `40px "${family}", ${base}`;
    return c.measureText(sample).width !== w0;
  });
}
let localFonts = null;
async function loadLocalFonts() {
  if (localFonts) return localFonts;
  try {
    const list = await window.queryLocalFonts();
    localFonts = [...new Set(list.map((f) => f.family))].filter((f) => !/^\.|LastResort|Emoji|Symbol|Wingdings|Webdings|Dingbats/i.test(f)).sort((a, b) => a.localeCompare(b, 'zh'));
  } catch {
    localFonts = [];
  }
  return localFonts;
}
async function renderFontOptions() {
  const sel = $('fontFamily');
  const cur = settings.fontFamily || 'system';
  const isMac = /Mac/.test(navigator.platform);
  const presets = FONT_PRESETS.filter((p) => (p.mac ? isMac : true) && (p.always || p.families.some(fontInstalled)));
  const opt = (v, t) => `<option value="${esc(v)}">${esc(t)}</option>`;
  let html = opt('system', T('fontSystem'));
  html += `<optgroup label="${esc(T('fontGroupPreset'))}">${presets.map((p) => opt(p.id, T(p.label))).join('')}</optgroup>`;
  sel.innerHTML = html;
  sel.value = cur;
  const fonts = await loadLocalFonts();
  if (fonts.length) {
    sel.insertAdjacentHTML('beforeend', `<optgroup label="${esc(T('fontGroupLocal'))}">${fonts.map((f) => `<option value="local:${esc(f)}" style="font-family:${esc(q(f))}">${esc(f)}</option>`).join('')}</optgroup>`);
  }
  if (cur.startsWith('local:') && ![...sel.options].some((o) => o.value === cur)) sel.insertAdjacentHTML('beforeend', opt(cur, cur.slice(6)));
  sel.value = cur;
}
$('fontFamily').onchange = async (e) => {
  applyFontFamily(e.target.value);
  settings = await window.api.saveSettings({ fontFamily: e.target.value });
};

// 「更多模型」输入框 → 模型 ID 列表。用户常把显示名（如「Gemma 4 31B」）当模型名填进来：
// 先按逗号/换行分，能对上内置模型显示名的换成它的 ID；其余按空格再分（模型 ID 里没有空格）
function parseExtraModels(value, p) {
  const norm = (x) => String(x || '').toLowerCase().replace(/[（(].*$/, '').replace(/\s+/g, ' ').trim();
  const out = [];
  for (const part of String(value || '').replace(/[（(][^）)]*[）)]/g, '').split(/[,，;；\n]+/).map((x) => x.trim()).filter(Boolean)) {
    const hit = (p?.models || []).find((m) => [m.id, m.label, m.labelEn].some((l) => l && norm(l) === norm(part)));
    if (hit) out.push(hit.id);
    else out.push(...part.split(/\s+/).filter(Boolean));
  }
  return [...new Set(out)];
}
function openSettings(tab = 'models') {
  if ($('settingsSearch').value) {
    $('settingsSearch').value = '';
    $('settingsSearch').oninput();
  }
  refreshTeamTab();
  const list = $('keyList');
  list.innerHTML = '';
  let codingHead = false;
  for (const [id, p] of Object.entries(settings.providers)) {
    if (p.coding && !codingHead) {
      codingHead = true;
      const h = document.createElement('div');
      h.className = 'keygroup';
      h.innerHTML = `<b>${esc(T('codingPlanTitle'))}</b><span>${esc(T('codingPlanTip'))}</span>`;
      list.appendChild(h);
    }
    const row = document.createElement('div');
    row.className = 'keyrow';
    const builtin = p.models.map((m) => m.id);
    const extra = settings.allModels[id].map((m) => m.id).filter((m) => !builtin.includes(m));
    row.innerHTML = `<span title="${esc(pName(p))}">${esc(pName(p))}</span>
      <input type="password" data-key="${id}" placeholder="${settings.hasKey[id] ? esc(T('keySaved')) : 'sk-...'}" />
      <input data-models="${id}" value="${esc(extra.join(', '))}" placeholder="${esc(id === 'custom' ? T('customRequired') : T('extraModelsPh'))}" title="${esc(T('extraModelsTip'))}" />
      <button class="ghost test-btn">${esc(T('test'))}</button>
      ${p.keyUrl ? `<a>${esc(T('getKey'))}</a>` : '<span></span>'}
      <div class="test-result"></div>`;
    if (p.keyUrl) row.querySelector('a').onclick = () => window.api.openExternal(p.keyUrl);
    row.querySelector('.test-btn').onclick = async () => {
      const out = row.querySelector('.test-result');
      out.className = 'test-result';
      out.textContent = T('testing');
      const key = row.querySelector('[data-key]').value.trim();
      const firstExtra = parseExtraModels(row.querySelector('[data-models]').value, p)[0];
      const r = await window.api.testProvider(id, {
        key: key || undefined,
        model: firstExtra || undefined, // 填了「额外模型名」就测第一个，方便确认模型名对不对
        baseUrl: id === 'custom' ? $('customBaseUrl').value.trim() : undefined,
      });
      out.className = 'test-result ' + (r.ok ? 'ok' : 'fail');
      out.textContent = (r.ok ? '✓ ' : '✗ ') + r.msg;
    };
    list.appendChild(row);
  }
  $('customBaseUrl').value = settings.customBaseUrl || '';

  $('customInstructions').value = settings.customInstructions || '';
  $('memoryOn').checked = settings.memory !== false;
  renderMemory();
  $('temperature').value = settings.temperature;
  $('tempVal').textContent = settings.temperature;
  $('maxSteps').value = Number(settings.maxSteps) === 40 ? 60 : settings.maxSteps;
  $('suggestNext').checked = settings.suggestNext !== false;
  for (const k of ['notifyDone', 'notifyAsk', 'notifyAttention', 'notifySound']) $(k).checked = settings[k] !== false;
  $('openAtLogin').checked = !!settings.openAtLogin;
  $('keepAwakeWhileWorking').checked = settings.keepAwakeWhileWorking !== false;
  $('trayIcon').checked = !!settings.trayIcon;
  $('suggestConnectors').checked = settings.suggestConnectors !== false;
  document.querySelectorAll('#styleSeg button').forEach((b) => b.classList.toggle('on', b.dataset.style === (settings.replyStyle || 'default')));
  $('errorReports').checked = settings.errorReports !== false;
  $('imageWatermark').checked = settings.imageWatermark !== false;
  $('approvalSel2').value = settings.approval;
  $('blockedCommands').value = (settings.blockedCommands || []).join('\n');
  $('allowedCommands').value = (settings.allowedCommands || []).join('\n');
  $('chatTools').checked = settings.chatTools !== false;
  renderSecrets();
  $('commandTimeout').value = settings.commandTimeout;
  $('ignoreDirs').value = (settings.ignoreDirs || []).join(', ');
  $('language').value = lang();
  $('theme').value = settings.theme;
  $('fontSize').value = String(settings.fontSize);
  syncAppearanceUI();
  // 自带 Key 是高级用法：没填过 Key 时默认折叠，免得新用户以为必须配置
  $('ownKeySection').open = !!settings.useOwnKey || Object.values(settings.hasKey || {}).some(Boolean);
  switchTab(tab);
  $('settingsModal').classList.remove('hidden');
}
$('temperature').oninput = (e) => ($('tempVal').textContent = e.target.value);
$('settingsBtn').onclick = () => openSettings();

// 关设置前把还没来得及存的改动存掉
async function closeSettings() {
  $('settingsModal').classList.add('hidden');
  if (autoSaveTimer) {
    clearTimeout(autoSaveTimer);
    autoSaveTimer = null;
    await saveSettingsForm();
  }
}
$('settingsClose').onclick = closeSettings;
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || $('settingsModal').classList.contains('hidden')) return;
  // 设置上面还盖着别的弹窗时，先关那个
  if ([...document.querySelectorAll('.modal:not(.hidden)')].some((m) => m.id !== 'settingsModal')) return;
  closeSettings();
});
$('backupsBtn').onclick = () => window.api.openBackups();
$('dataDirBtn').onclick = () => window.api.openDataDir();
$('clearBackupsBtn').onclick = async () => {
  if (!(await uiConfirm(T('clearBackupsConfirm')))) return;
  await window.api.dataClear('backups');
  refreshDataInfo();
};
function paintOutputDir(o) {
  if (!o) return;
  $('outputDirInfo').textContent = o.path;
  $('outputDirReset').classList.toggle('hidden', !o.custom);
}
$('outputDirBtn').onclick = async () => {
  const r = await window.api.outputDirChoose(false);
  if (r?.error) showToast(r.error, 'error');
  paintOutputDir(await window.api.outputDirGet());
  settings = await window.api.getSettings?.() || settings;
};
$('outputDirReset').onclick = async () => {
  await window.api.outputDirChoose(true);
  paintOutputDir(await window.api.outputDirGet());
};
$('autoArchiveDays').onchange = async (e) => {
  settings = await window.api.saveSettings({ autoArchiveDays: Number(e.target.value) || 0 });
};
$('clearCacheBtn').onclick = async () => {
  if (runningConvs.size) return uiAlert(T('waitTask'));
  const ok = await window.api.dataClear('cache');
  if (!ok) return uiAlert(T('waitTask'));
  await refreshDataInfo();
  showToast(T('cacheCleared'), 'ok');
};
$('clearHistoryBtn').onclick = async () => {
  if (runningConvs.size) return uiAlert(T('waitTask'));
  if (!(await uiConfirm(T(settings.convSync ? 'clearHistoryConfirmCloud' : 'clearHistoryConfirm')))) return;
  await window.api.dataClear('history');
  clearLog();
  refreshConvs();
  refreshDataInfo();
};
// 设置统一自动保存：改完停 0.6 秒就存，底部提示「已保存」
var autoSaveTimer = null;
let autoSaveHintTimer = null;
function scheduleAutoSave(delay = 600) {
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(async () => {
    autoSaveTimer = null;
    await saveSettingsForm();
  }, delay);
}
{
  const pane = (el) => el.closest('[data-pane]')?.dataset.pane;
  const onEdit = (e) => {
    const el = e.target;
    if (!el.matches('input, textarea, select') || !SAVE_TABS.includes(pane(el))) return;
    // 打字时等停下来再存；勾选、下拉立即存
    scheduleAutoSave(e.type === 'input' && el.type !== 'range' ? 800 : 150);
  };
  $('settingsModal').addEventListener('input', onEdit);
  $('settingsModal').addEventListener('change', onEdit);
}
async function saveSettingsForm() {
  const keys = {};
  const extraModels = {};
  document.querySelectorAll('#keyList input[data-key]').forEach((i) => {
    if (i.value.trim()) keys[i.dataset.key] = i.value.trim();
  });
  document.querySelectorAll('#keyList input[data-models]').forEach((i) => {
    extraModels[i.dataset.models] = parseExtraModels(i.value, settings.providers[i.dataset.models]);
  });
  const clampNum = (v, lo, hi, d) => Math.min(hi, Math.max(lo, Number(v) || d));
  settings = await window.api.saveSettings({
    keys,
    extraModels,
    customBaseUrl: $('customBaseUrl').value.trim(),
    customInstructions: $('customInstructions').value.trim(),
    memory: $('memoryOn').checked,
    temperature: Number($('temperature').value),
    maxSteps: clampNum($('maxSteps').value, 5, 200, 60),
    suggestNext: $('suggestNext').checked,
    notifyDone: $('notifyDone').checked,
    notifyAsk: $('notifyAsk').checked,
    notifyAttention: $('notifyAttention').checked,
    notifySound: $('notifySound').checked,
    openAtLogin: $('openAtLogin').checked,
    keepAwakeWhileWorking: $('keepAwakeWhileWorking').checked,
    trayIcon: $('trayIcon').checked,
    suggestConnectors: $('suggestConnectors').checked,
    errorReports: $('errorReports').checked,
    approval: $('approvalSel2').value,
    blockedCommands: $('blockedCommands').value.split('\n').map((l) => l.trim()).filter(Boolean),
    chatTools: $('chatTools').checked,
    allowedCommands: $('allowedCommands').value.split('\n').map((l) => l.trim().replace(/\s+/g, ' ')).filter(Boolean),
    commandTimeout: clampNum($('commandTimeout').value, 5, 3600, 60),
    ignoreDirs: $('ignoreDirs').value.split(/[,，]+/).map((x) => x.trim()).filter(Boolean),
    theme: $('theme').value,
    language: $('language').value,
    fontSize: Number($('fontSize').value),
  });
  await fixOwnKeySelection();
  renderModelSel();
  renderQuota();
  $('approvalSel').value = settings.approval;
  markApproval();
  const hint = $('autosaveHint');
  hint.textContent = T('autoSaved');
  hint.classList.add('on');
  clearTimeout(autoSaveHintTimer);
  autoSaveHintTimer = setTimeout(() => {
    hint.classList.remove('on');
    hint.textContent = T('autoSaveHint');
  }, 1800);
}

// ---------- 外观：语言、主题选完立即生效（不用点保存） ----------
$('language').onchange = (e) => setLanguage(e.target.value);
$('theme').onchange = async (e) => {
  settings = await window.api.saveSettings({ theme: e.target.value });
};
function syncAppearanceUI() {
  renderFontOptions();
  renderPaletteCards();
  document.querySelectorAll('#themeCards button').forEach((b) => b.classList.toggle('on', b.dataset.themeOpt === $('theme').value));
  document.querySelectorAll('#fontSeg button').forEach((b) => b.classList.toggle('on', b.dataset.font === $('fontSize').value));
  document.querySelectorAll('#widthSeg button').forEach((b) => b.classList.toggle('on', b.dataset.width === (settings.chatWidth || 'normal')));
  document.querySelectorAll('#styleSeg button').forEach(
  (b) =>
    (b.onclick = async () => {
      settings = await window.api.saveSettings({ replyStyle: b.dataset.style });
      document.querySelectorAll('#styleSeg button').forEach((x) => x.classList.toggle('on', x === b));
    })
);
document.querySelectorAll('#viewSeg button').forEach((b) => b.classList.toggle('on', b.dataset.view === (settings.transcriptView || 'normal')));
  $('scrollOnSend').checked = settings.scrollOnSend !== false;
  fillVoiceOptions();
  $('speakRate').value = String(Number(settings.speakRate) || 1);
  $('toastSticky').checked = !!settings.toastSticky;
  $('uiZoom').value = String(Number(settings.uiZoom) || 1);
}
document.querySelectorAll('#widthSeg button').forEach(
  (b) =>
    (b.onclick = async () => {
      settings = await window.api.saveSettings({ chatWidth: b.dataset.width });
      syncAppearanceUI();
      applyAppearance();
    })
);
document.querySelectorAll('#viewSeg button').forEach(
  (b) =>
    (b.onclick = async () => {
      settings = await window.api.saveSettings({ transcriptView: b.dataset.view });
      syncAppearanceUI();
      applyAppearance();
    })
);
$('speakVoice').onchange = async (e) => (settings = await window.api.saveSettings({ speakVoice: e.target.value }));
$('speakRate').onchange = async (e) => (settings = await window.api.saveSettings({ speakRate: Number(e.target.value) || 1 }));
$('speakTest').onclick = () => speakReply(T('speakSample'), $('speakTest'));
for (const k of ['scrollOnSend', 'toastSticky']) $(k).onchange = async (e) => (settings = await window.api.saveSettings({ [k]: e.target.checked }));
$('uiZoom').onchange = async (e) => {
  settings = await window.api.saveSettings({ uiZoom: Number(e.target.value) });
};
document.querySelectorAll('#themeCards button').forEach(
  (b) =>
    (b.onclick = () => {
      $('theme').value = b.dataset.themeOpt;
      $('theme').dispatchEvent(new Event('change'));
      syncAppearanceUI();
    })
);
document.querySelectorAll('#fontSeg button').forEach(
  (b) =>
    (b.onclick = async () => {
      $('fontSize').value = b.dataset.font;
      syncAppearanceUI();
      // 和主题、语言一样立即生效，不用再点保存
      settings = await window.api.saveSettings({ fontSize: Number(b.dataset.font) });
      applyAppearance();
    })
);

// ---------- 登录 / 注册 ----------
let currentUser = null;
function showAuth(tab = 'login') {
  $('authScreen').classList.remove('hidden');
  switchAuthTab(tab);
  $('serverUrl').value = settings.serverUrl || '';
  setTimeout(() => $(tab === 'login' ? 'loginAccount' : 'regUsername').focus(), 50);
}
function switchAuthTab(tab) {
  document.querySelectorAll('.auth-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.auth === tab));
  $('loginForm').classList.toggle('hidden', tab !== 'login');
  $('registerForm').classList.toggle('hidden', tab !== 'register');
  $('loginError').textContent = '';
  $('registerError').textContent = '';
  if (tab === 'register') loadCaptcha();
}
// 注册用的图形验证码（算术题），点图片换一张；每次提交后都换新的
let captchaUuid = '';
async function loadCaptcha() {
  $('regCaptcha').value = '';
  const r = await window.api.captcha();
  if (r.ok) {
    captchaUuid = r.data.uuid;
    $('regCaptchaImg').src = r.data.img;
  } else {
    captchaUuid = '';
    $('regCaptchaImg').removeAttribute('src');
  }
}
$('regCaptchaImg').onclick = loadCaptcha;
document.querySelectorAll('.auth-tabs button').forEach((b) => (b.onclick = () => switchAuthTab(b.dataset.auth)));
$('authLang').onclick = () => setLanguage(lang() === 'en' ? 'zh' : 'en');
$('serverSave').onclick = async () => {
  settings = await window.api.saveSettings({ serverUrl: $('serverUrl').value.trim() });
  $('serverSave').textContent = T('serverSaved');
  setTimeout(() => ($('serverSave').textContent = T('save')), 1200);
};

async function withBusy(btn, busyKey, idleKey, fn) {
  btn.disabled = true;
  btn.textContent = T(busyKey);
  try {
    return await fn();
  } finally {
    btn.disabled = false;
    btn.textContent = T(idleKey);
  }
}
$('loginForm').onsubmit = async (e) => {
  e.preventDefault();
  $('loginError').textContent = '';
  const r = await withBusy($('loginSubmit'), 'loggingIn', 'login', () =>
    window.api.login($('loginAccount').value.trim(), $('loginPassword').value)
  );
  if (r.error) return ($('loginError').textContent = T('err_' + r.error));
  $('loginPassword').value = '';
  enterApp(r.user);
};
// 《用户协议》链接（登录页、注册页、关于页）：用系统浏览器打开服务器上的网页
document.querySelectorAll('.terms-link').forEach((a) => (a.onclick = (e) => {
  e.preventDefault();
  e.stopPropagation(); // 注册页的链接在勾选框的 label 里，点链接不要顺便勾上
  window.api.openTerms(a.dataset.doc || 'terms');
}));
$('regAgree').onchange = () => $('regAgree').checked && $('registerError').textContent === T('termsRequired') && ($('registerError').textContent = '');
$('registerForm').onsubmit = async (e) => {
  e.preventDefault();
  $('registerError').textContent = '';
  if (!$('regAgree').checked) return ($('registerError').textContent = T('termsRequired'));
  if ($('regPassword').value !== $('regConfirm').value) return ($('registerError').textContent = T('passwordMismatch'));
  const r = await withBusy($('registerSubmit'), 'registering', 'createAccount', () =>
    window.api.register({ username: $('regUsername').value.trim(), email: $('regEmail').value.trim(), password: $('regPassword').value, captchaUuid, captchaCode: $('regCaptcha').value.trim() })
  );
  if (r.error) {
    loadCaptcha();
    return ($('registerError').textContent = T('err_' + r.error));
  }
  $('regPassword').value = $('regConfirm').value = '';
  enterApp(r.user);
};
// 头像菜单：账号 / 用量 / 退出登录（退出不再常驻侧栏，免得误点）
{
  const chip = $('userChip'), menu = $('userMenu');
  const close = () => menu.classList.add('hidden');
  chip.onclick = (e) => {
    if (menu.contains(e.target)) return;
    menu.classList.toggle('hidden');
  };
  chip.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); chip.click(); } };
  document.addEventListener('mousedown', (e) => { if (!chip.contains(e.target)) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  $('umAccount').onclick = () => { close(); openSettings('account'); };
  $('umUsage').onclick = () => { close(); openSettings('usage'); };
}
$('logoutBtn').onclick = async () => {
  $('userMenu').classList.add('hidden');
  if (running || !(await uiConfirm(T('logoutConfirm')))) return;
  await window.api.logout();
  currentUser = null;
  clearLog();
  showAuth('login');
};

// 头像：有图片显示图片，没有显示名字首字（图片加载失败也退回首字）
function paintAvatar(el) {
  const name = currentUser.nickname || currentUser.username;
  el.textContent = '';
  el.classList.remove('has-img');
  if (currentUser.avatarUrl) {
    const img = document.createElement('img');
    img.alt = '';
    img.src = currentUser.avatarUrl;
    img.onerror = () => {
      img.remove();
      el.classList.remove('has-img');
      el.textContent = name.slice(0, 1).toUpperCase();
    };
    el.appendChild(img);
    el.classList.add('has-img');
  } else el.textContent = name.slice(0, 1).toUpperCase();
}
function renderUser() {
  if (!currentUser) return;
  paintAvatar($('userAvatar'));
  if ($('profAvatar')) {
    paintAvatar($('profAvatar'));
    $('avatarRemove').classList.toggle('hidden', !currentUser.avatarUrl);
  }
  $('userName').textContent = currentUser.username;
  $('userName').title = currentUser.email || currentUser.username;
  $('userBadge').classList.toggle('hidden', currentUser.role !== 'admin');
}
async function enterApp(user) {
  currentUser = user;
  $('authScreen').classList.add('hidden');
  // 登录时主进程已从服务器同步了设置和模型目录，重新读一遍
  settings = await window.api.getSettings();
  $('approvalSel').value = settings.approval;
  markApproval();
  applyAppearance();
  applyI18n();
  renderModelSel();
  renderWorkspace();
  renderUser();
  refreshQuota();
  loadBanners();
  clearLog();
  refreshConvs();
  await fixOwnKeySelection();
  if (!settings.onboarded) $('onboardModal').classList.remove('hidden');
}

// ---------- 新用户引导：看过一次就不再显示 ----------
async function finishOnboarding() {
  $('onboardModal').classList.add('hidden');
  settings = await window.api.saveSettings({ onboarded: true });
}
$('obStart').onclick = () => {
  finishOnboarding();
  $('input').focus();
};
// 每张卡片点了直接带用户去试这个功能
const OB_ACTIONS = {
  chat: () => {
    $('input').value = T('sugChat1');
    autosizeInput();
    $('input').focus();
  },
  files: () => $('wsBtn').click(),
  canvas: async () => {
    await window.canvasUI?.open();
    setTimeout(() => $('cvAiPlan')?.click(), 300);
  },
  models: () => setTimeout(() => document.querySelector('.pick-model')?.click(), 50),
  phone: () => openSettings('remote'),
  quick: () => window.api.quickToggle(),
};
document.querySelectorAll('#onboardModal .ob-act').forEach((b) => {
  b.onclick = async () => {
    await finishOnboarding();
    OB_ACTIONS[b.dataset.act]?.();
  };
});
{
  // 快捷提问的快捷键按系统显示
  const k = navigator.platform.startsWith('Mac') ? '⌘⇧Space' : 'Ctrl+Shift+Space';
  const p = document.querySelector('#onboardModal [data-i18n="ob_quick"]');
  if (p) p.dataset.i18nVars = JSON.stringify({ k });
}

// ---------- 账号 ----------
const fmtNum = (n) => Number(n || 0).toLocaleString(lang() === 'en' ? 'en-US' : 'zh-CN');
const fmtTime = (t) => (t ? new Date(t).toLocaleString(lang() === 'en' ? 'en-US' : 'zh-CN', { hour12: false }) : '-');
function formMsg(id, ok, text) {
  $(id).className = 'form-msg ' + (ok ? 'ok' : 'err');
  $(id).textContent = text;
  if (ok) setTimeout(() => ($(id).textContent = ''), 3000);
}
const errText = (r) => T('err_' + r.error);

async function loadAccount() {
  const r = await window.api.call('GET', '/aidesk/auth/me');
  if (!r.ok) return;
  const me = r.data;
  currentUser = me.user;
  renderUser();
  quota = me.quota;
  renderQuota();
  $('planBox').innerHTML = quotaDetailHtml(me.quota) + `<div class="row"><button class="ghost small" id="planBoxUpgrade">${esc(T('upgrade'))}</button></div>`;
  $('planBoxUpgrade').onclick = () => openPlans();
  $('profNickname').value = me.user.nickname || '';
  $('profEmail').value = me.user.email || '';
  $('dangerZone').classList.toggle('hidden', me.user.role === 'admin');
  loadDevices();
  loadMcpTokens();
  $('mcpUrlText').textContent = mcpUrl();
  $('mcpTokenNew').classList.add('hidden');
  newMcpToken = '';
}
async function loadDevices() {
  const r = await window.api.call('GET', '/aidesk/account/sessions');
  const box = $('deviceList');
  if (!r.ok) return (box.textContent = errText(r));
  box.innerHTML = '';
  for (const d of r.data.sessions) {
    const el = document.createElement('div');
    el.className = 'device';
    el.innerHTML = `<div><b>${esc(d.deviceName || d.platform)}</b>${d.current ? `<span class="tag">${esc(T('thisDevice'))}</span>` : ''}
      <div class="hint">${esc(d.platform)} · ${esc(d.appVersion || '')} · ${esc(d.ip || '')} · ${esc(T('lastActive', { t: fmtTime(d.lastActiveAt) }))}</div></div>
      ${d.current ? '' : `<button class="ghost small">${esc(T('signOutDevice'))}</button>`}`;
    el.querySelector('button')?.addEventListener('click', async () => {
      await window.api.call('DELETE', '/aidesk/account/sessions/' + d.id);
      loadDevices();
    });
    box.appendChild(el);
  }
}
// ---------- MCP 令牌：在 Claude、Cursor 等工具里连 Shuttle 平台，查额度、用量、会员 ----------
const mcpUrl = () => (settings.serverUrl || 'https://richbrian.site').replace(/\/$/, '') + '/aidesk/mcp';
async function loadMcpTokens() {
  const r = await window.api.call('GET', '/aidesk/mcp-tokens');
  const box = $('mcpTokenList');
  box.innerHTML = '';
  if (!r.ok) return;
  for (const t of r.data.tokens) {
    const el = document.createElement('div');
    el.className = 'device';
    const used = t.lastUsedAt ? T('mcpTokenUsed', { t: fmtTime(t.lastUsedAt) }) : T('mcpTokenNeverUsed');
    const oauth = !!t.clientId;
    el.innerHTML = `<div><b>${esc(t.name || T('mcpTokenUnnamed'))}</b>${oauth ? `<span class="tag">${esc(T('mcpTokenOAuth'))}</span>` : ''}
      <div class="hint">${oauth ? '' : esc(t.tokenPrefix) + '… · '}${esc(T(oauth ? 'mcpTokenAuthorized' : 'mcpTokenCreated', { t: fmtTime(t.createTime) }))} · ${esc(used)}${!oauth && t.expiresAt ? ' · ' + esc(T('mcpTokenExpires', { t: fmtTime(t.expiresAt) })) : ''}</div></div>
      <button class="ghost small">${esc(T('mcpTokenRevoke'))}</button>`;
    el.querySelector('button').addEventListener('click', async () => {
      if (!(await uiConfirm(T('mcpTokenRevokeConfirm', { name: t.name || t.tokenPrefix })))) return;
      await window.api.call('DELETE', '/aidesk/mcp-tokens/' + t.id);
      loadMcpTokens();
    });
    box.appendChild(el);
  }
}
let newMcpToken = '';
const mcpJson = (tk) => JSON.stringify({ mcpServers: { shuttle: { type: 'http', url: mcpUrl(), headers: { Authorization: 'Bearer ' + tk } } } }, null, 2);
const copyMsg = async (text) => {
  await navigator.clipboard.writeText(text);
  formMsg('mcpTokenMsg', true, T('copied'));
};
$('mcpTokenCreate').onclick = async () => {
  const r = await window.api.call('POST', '/aidesk/mcp-tokens', { name: $('mcpTokenName').value.trim() });
  if (!r.ok) return formMsg('mcpTokenMsg', false, r.error === 'too_many_tokens' ? T('mcpTokenTooMany') : errText(r));
  newMcpToken = r.data.token;
  $('mcpTokenValue').textContent = newMcpToken;
  $('mcpTokenNew').classList.remove('hidden');
  $('mcpTokenName').value = '';
  loadMcpTokens();
};
$('mcpTokenCopy').onclick = () => copyMsg(newMcpToken);
$('mcpUrlCopy').onclick = () => copyMsg(mcpUrl());
$('mcpTokenCopyJson').onclick = () => copyMsg(mcpJson(newMcpToken));
$('mcpTokenCopyCli').onclick = () => copyMsg(`claude mcp add --transport http shuttle ${mcpUrl()} --header "Authorization: Bearer ${newMcpToken}"`);
$('mcpTokenInstall').onclick = async () => {
  const r = await window.api.mcpInstallPlatform(newMcpToken);
  formMsg('mcpTokenMsg', !!r?.ok, r?.ok ? T('mcpTokenInstalled') : r?.error || T('mcpTokenInstallFailed'));
};
// ---------- 团队：超级管理员 / 管理员生成团队令牌，客服绑定后对话里能查用户、开会员、加额度、确认收款 ----------
const teamErr = (r) => {
  const k = 'teamErr_' + (r?.error || '');
  const t = T(k);
  return t !== k ? t : r?.error && /[一-龥]/.test(r.error) ? r.error : errText(r);
};
let teamMe = null;
async function loadTeam() {
  const r = await window.api.call('GET', '/aidesk/team/me');
  if (!r.ok) return;
  teamMe = r.data;
  $('teamRole').textContent = T('teamRole_' + (teamMe.role || 'none'));
  if (teamMe.canManage) {
    loadTeamMembers();
    loadTeamLogs();
  }
}
// 「团队」菜单只有超级管理员、管理员看得到
async function refreshTeamTab() {
  const r = await window.api.call('GET', '/aidesk/team/me').catch(() => null);
  const show = !!r?.ok && !!r.data.canManage;
  document.querySelector('.tabs button[data-tab="team"]')?.classList.toggle('hidden', !show);
  if (!show && !document.querySelector('[data-pane="team"]').classList.contains('hidden')) switchTab('account');
}
async function loadTeamMembers() {
  const r = await window.api.call('GET', '/aidesk/team/members');
  const box = $('teamMemberList');
  box.innerHTML = '';
  if (!r.ok) return;
  for (const m of r.data.members) {
    const el = document.createElement('div');
    el.className = 'device';
    const canRemove = m.role !== 'owner' && (m.role !== 'admin' || teamMe?.isOwner);
    const exp = m.expiresAt ? (m.expired ? T('teamExpired') : T('teamUntil', { t: fmtTime(m.expiresAt) })) : T('teamForever');
    el.innerHTML = `<div><b>${esc(m.nickname || m.username)}</b>${m.nickname && m.nickname !== m.username ? `<span class="hint"> @${esc(m.username)}</span>` : ''}<span class="tag team-role-${esc(m.role)}">${esc(T('teamRole_' + m.role))}</span>
      <div class="hint">${esc(exp)}${m.tokenName ? ' · ' + esc(T('teamViaToken', { name: m.tokenName })) : ''}${m.grantedBy ? ' · ' + esc(T('teamGrantedBy', { u: m.grantedBy })) : ''}</div></div>
      ${canRemove ? `<button class="ghost small danger-text">${esc(T('teamRemove'))}</button>` : '<span></span>'}`;
    el.querySelector('button')?.addEventListener('click', async () => {
      if (!(await uiConfirm(T('teamRemoveConfirm', { u: m.username, role: T('teamRole_' + m.role) })))) return;
      const x = await window.api.call('DELETE', '/aidesk/team/members/' + m.userId);
      if (!x.ok) uiAlert(teamErr(x));
      loadTeam();
    });
    box.appendChild(el);
  }
}
async function loadTeamLogs() {
  const r = await window.api.call('GET', '/aidesk/team/logs?limit=50');
  const box = $('teamLogList');
  box.innerHTML = '';
  if (!r.ok) return;
  if (!r.data.logs.length) box.innerHTML = `<div class="hint">${esc(T('teamNoLogs'))}</div>`;
  for (const l of r.data.logs) {
    const el = document.createElement('div');
    el.className = 'team-log';
    el.innerHTML = `<span class="tl-time">${esc(fmtTime(l.createTime))}</span><span class="tl-who">${esc(l.operatorName)}</span><span class="tl-what">${esc(l.summary)}${l.source === 'chat' ? `<span class="tag">${esc(T('teamViaChat'))}</span>` : ''}</span>`;
    box.appendChild(el);
  }
}
$('revokeOthers').onclick = async () => {
  const r = await window.api.call('POST', '/aidesk/account/sessions/revoke-others');
  if (r.ok) loadDevices();
};
// 选图 → 居中裁成正方形、缩到 256×256、转 JPEG → 上传
function squareAvatar(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const side = Math.min(img.width, img.height);
      const c = document.createElement('canvas');
      c.width = c.height = 256;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, 256, 256);
      ctx.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, 256, 256);
      resolve(c.toDataURL('image/jpeg', 0.9));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('decode'));
    };
    img.src = url;
  });
}
$('avatarPick').onclick = () => $('avatarFile').click();
$('avatarFile').onchange = async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  let image;
  try {
    image = await squareAvatar(f);
  } catch {
    return formMsg('profMsg', false, T('err_invalid_image'));
  }
  $('avatarPick').disabled = true;
  const r = await window.api.call('POST', '/aidesk/account/avatar', { image });
  $('avatarPick').disabled = false;
  if (!r.ok) return formMsg('profMsg', false, errText(r));
  currentUser = r.data.user;
  renderUser();
  formMsg('profMsg', true, T('avatarUploaded'));
};
$('avatarRemove').onclick = async () => {
  const r = await window.api.call('DELETE', '/aidesk/account/avatar');
  if (!r.ok) return formMsg('profMsg', false, errText(r));
  currentUser = r.data.user;
  renderUser();
  formMsg('profMsg', true, T('avatarRemoved'));
};
$('profSave').onclick = async () => {
  const r = await window.api.call('PUT', '/aidesk/account/profile', { nickname: $('profNickname').value, email: $('profEmail').value });
  if (!r.ok) return formMsg('profMsg', false, errText(r));
  currentUser = r.data.user;
  renderUser();
  formMsg('profMsg', true, T('saved'));
};
$('pwSave').onclick = async () => {
  if ($('pwNew').value !== $('pwConfirm').value) return formMsg('pwMsg', false, T('passwordMismatch'));
  const r = await window.api.call('POST', '/aidesk/account/password', { oldPassword: $('pwOld').value, newPassword: $('pwNew').value });
  if (!r.ok) return formMsg('pwMsg', false, errText(r));
  $('pwOld').value = $('pwNew').value = $('pwConfirm').value = '';
  formMsg('pwMsg', true, T('pwChanged', { n: r.data.revokedSessions }));
  loadDevices();
};
$('deleteAccountBtn').onclick = async () => {
  if (!$('delPassword').value || !(await uiConfirm(T('deleteAccountConfirm')))) return;
  const r = await window.api.call('POST', '/aidesk/account/delete', { password: $('delPassword').value });
  $('delPassword').value = '';
  if (!r.ok) return formMsg('delMsg', false, errText(r));
  await window.api.logout();
  currentUser = null;
  $('settingsModal').classList.add('hidden');
  clearLog();
  showAuth('login');
};

// ---------- 用量 ----------
async function loadUsage() {
  const r = await window.api.call('GET', '/aidesk/usage/summary');
  if (!r.ok) return ($('usageStats').textContent = errText(r));
  const u = r.data;
  const stat = (v, l) => `<div class="stat"><div class="v">${fmtNum(v)}</div><div class="l">${esc(T(l))}</div></div>`;
  $('usageStats').innerHTML =
    stat(u.today.billed ?? u.today.tokens, 'statTodayBilled') + stat(u.today.calls, 'statTodayCalls') + stat(u.month.billed ?? u.month.tokens, 'statMonthBilled') + stat(u.month.calls, 'statMonthCalls');
  // 平台模式按「扣除额度」显示：命中缓存的输入只按一小部分扣
  // 补齐最近 7 天（没有用量的日子显示 0）
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const row = u.daily.find((x) => x.day === key);
    days.push({ key, tokens: row ? row.billed ?? row.tokens : 0 });
  }
  const max = Math.max(1, ...days.map((d) => d.tokens));
  $('usageDaily').innerHTML = days
    .map((d) => `<div class="b" title="${d.key}: ${fmtNum(d.tokens)}"><span>${d.tokens ? fmtNum(d.tokens) : ''}</span><i style="height:${(d.tokens / max) * 80}%"></i><span>${d.key.slice(5)}</span></div>`)
    .join('');
  // 模型名：服务器记的是厂商的模型编号（claude-sonnet-5-5、anthropic/claude-sonnet-5.5 这种），换成界面上的名字，同一个模型的几行合并
  const normId = (x) => String(x || '').toLowerCase().split(/[:/]/).pop().replace(/@.*$/, '').replace(/[._]/g, '-');
  const labelOf = (id) => {
    const n = normId(id);
    const list = settings.platformModels || [];
    // 平台登记的编号常带版本后缀（deepseek-v4-1-flash-economy-261017），服务器记的不带：先找完全一样的，再按前缀找
    const pm = list.find((m) => normId(m.value) === n) || list.find((m) => normId(m.value).startsWith(n + '-'));
    return pm ? ((lang() === 'en' && pm.labelEn) || pm.label).replace(/\s*[（(][^）)]*[）)]\s*$/, '').trim() : id;
  };
  const rows = [];
  for (const m of u.byModel) {
    const name = labelOf(m.model);
    const hit = rows.find((r) => r.name === name);
    if (hit) {
      hit.tokens += Number(m.tokens) || 0;
      hit.billed += Number(m.billed ?? m.tokens) || 0;
      hit.calls += Number(m.calls) || 0;
    } else rows.push({ name, tokens: Number(m.tokens) || 0, billed: Number(m.billed ?? m.tokens) || 0, calls: Number(m.calls) || 0 });
  }
  rows.sort((a, b) => b.billed - a.billed);
  $('usageByModel').innerHTML = rows.length
    ? `<tr><th>${esc(T('colModel'))}</th><th class="num">${esc(T('colTokens'))}</th><th class="num">${esc(T('colBilled'))}</th><th class="num">${esc(T('colCalls'))}</th></tr>` +
      rows.map((m) => `<tr><td>${esc(m.name)}</td><td class="num">${fmtNum(m.tokens)}</td><td class="num">${fmtNum(m.billed)}</td><td class="num">${fmtNum(m.calls)}</td></tr>`).join('')
    : `<tr><td class="hint">${esc(T('noData'))}</td></tr>`;
}

// ---------- 反馈 ----------
async function loadFeedback() {
  const r = await window.api.call('GET', '/aidesk/feedback/mine');
  const box = $('fbList');
  if (!r.ok) return (box.textContent = errText(r));
  if (!r.data.feedback.length) return (box.innerHTML = `<div class="hint">${esc(T('noFeedback'))}</div>`);
  box.innerHTML = r.data.feedback
    .map((f) => `<div class="fb-item"><div class="meta">${esc(T('fb' + f.type[0].toUpperCase() + f.type.slice(1)))} · ${esc(T('fbStatus_' + f.status))} · ${esc(fmtTime(f.createTime))}</div>
      <div class="content">${esc(f.content)}</div>${f.reply ? `<div class="reply">${esc(T('adminReply'))}${esc(f.reply)}</div>` : ''}</div>`)
    .join('');
}
$('fbSubmit').onclick = async () => {
  const r = await window.api.call('POST', '/aidesk/feedback', {
    type: $('fbType').value, content: $('fbContent').value, contact: $('fbContact').value, appVersion: settings.appVersion, platform: settings.platform,
  });
  if (!r.ok) return formMsg('fbMsg', false, errText(r));
  $('fbContent').value = '';
  formMsg('fbMsg', true, T('fbSent'));
  loadFeedback();
};

// ---------- 公告与版本更新横幅 ----------
function dismissedIds() {
  try {
    return JSON.parse(localStorage.getItem('dismissedAnnouncements') || '[]');
  } catch {
    return [];
  }
}
async function loadBanners() {
  const box = $('banners');
  box.innerHTML = '';
  const [ann, ver] = await Promise.all([
    window.api.call('GET', '/aidesk/announcements'),
    window.api.call('GET', `/aidesk/app/version?platform=${settings.platform}&arch=${settings.arch}&current=${settings.appVersion}`),
  ]);
  if (ver.ok && ver.data.updateAvailable) {
    const v = ver.data.latest;
    const notes = (lang() === 'en' && v.releaseNotesEn) || v.releaseNotes || '';
    const el = document.createElement('div');
    el.className = 'banner ' + (ver.data.force ? 'critical' : 'info');
    el.innerHTML = `<div class="bt"><b>${esc(T(ver.data.force ? 'updateForce' : 'updateAvailable', { v: v.version }))}</b>${esc(notes.split('\n')[0])}</div>
      <button>${esc(T('download'))}</button>${ver.data.force ? '' : `<button class="x">${esc(T('dismiss'))}</button>`}`;
    el.querySelector('button').onclick = () => window.api.openExternal(v.downloadUrl);
    el.querySelector('.x')?.addEventListener('click', () => el.remove());
    box.appendChild(el);
  }
  if (ann.ok) {
    const hidden = dismissedIds();
    for (const a of ann.data.announcements.filter((x) => !hidden.includes(x.id))) {
      const title = (lang() === 'en' && a.titleEn) || a.title;
      const content = (lang() === 'en' && a.contentEn) || a.content;
      const el = document.createElement('div');
      el.className = 'banner ' + a.level;
      el.innerHTML = `<div class="bt"><b>${esc(title)}</b>${esc(content)}</div><button>${esc(T('dismiss'))}</button>`;
      el.querySelector('button').onclick = () => {
        try {
          localStorage.setItem('dismissedAnnouncements', JSON.stringify([...dismissedIds(), a.id]));
        } catch {}
        el.remove();
      };
      box.appendChild(el);
    }
  }
}

// ---------- 平台模型、额度、会员 ----------
let quota = null;
let quotaTimer = null;
const userLevel = () => (quota && quota.level) || 0;
const levelName = (l) => T('level' + l);
const fmtTok = (n) => {
  n = Number(n || 0);
  if (lang() === 'en') return n >= 1e6 ? (n / 1e6).toFixed(n % 1e6 ? 1 : 0) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'K' : String(n);
  if (n >= 1e8) return (n / 1e8).toFixed(n % 1e8 ? 1 : 0).replace(/\.0$/, '') + ' 亿';
  return n >= 1e4 ? (n / 1e4).toFixed(n % 1e4 ? 1 : 0).replace(/\.0$/, '') + ' 万' : String(n);
};
const yuan = (cents) => (cents / 100).toFixed(cents % 100 ? 2 : 0);
function sel_revert() {
  $('modelSel').value = currentModelValue();
}

function renderPlatformModels(sel) {
  const groups = {};
  for (const m of settings.platformModels || []) (groups[m.group || m.provider] ||= { m, list: [] }).list.push(m);
  for (const { m: first, list } of Object.values(groups)) {
    const g = document.createElement('optgroup');
    g.label = (lang() === 'en' && first.nameEn) || first.name;
    for (const m of list) {
      const o = document.createElement('option');
      o.value = 'P::' + m.value;
      const locked = m.minPlanLevel > userLevel();
      // 只显示模型名：去掉「（通用，便宜）」这类括号说明；需要更高会员的只加一个小锁
      const name = ((lang() === 'en' && m.labelEn) || m.label).replace(/\s*[（(][^）)]*[）)]\s*$/, '').trim();
      // 名字后面标上扣额度的倍数（免费的标「免费」），用户选之前就知道贵不贵
      const mul = Number(m.multiplier ?? 1);
      const tag = mul === 0 ? T('modelFreeTag') : `×${+mul.toFixed(2)}`;
      o.textContent = `${name} ${tag}` + (locked ? ' 🔒' : '');
      o.title = locked ? T('modelNeedPlan', { plan: levelName(m.minPlanLevel) }) : mul === 0 ? T('modelFreeTip') : T('modelMulTip', { mul: +mul.toFixed(2) });
      // 推荐小标签（代码 / 文档 / 看图 / 省…），只在弹出列表里显示
      const tags = window.ModelTips ? ModelTips.tagsFor(m.value) : [];
      if (tags.length) o.dataset.tags = JSON.stringify(tags.map((k) => ({ t: ModelTips.tagLabel(k, lang()), k: ModelTips.tagKind(k) })));
      g.appendChild(o);
    }
    sel.appendChild(g);
  }
}

async function fixOwnKeySelection() {
  if (settings.useOwnKey && !settings.hasKey[settings.provider]) {
    settings = await window.api.saveSettings({ useOwnKey: false });
    renderModelSel();
  }
}
async function refreshQuota() {
  if (!currentUser) return;
  const r = await window.api.call('GET', '/aidesk/billing/quota');
  if (!r.ok) return;
  quota = r.data;
  renderQuota();
  renderModelSel();
  refreshCheckin();
}

// ---------- 每日签到：每天送额度，连续 7 / 15 / 30 天额外送 ----------
let checkin = null;
async function refreshCheckin() {
  const r = await window.api.call('GET', '/aidesk/checkin');
  checkin = r.ok ? r.data : null;
  renderCheckinBtn();
}
function renderCheckinBtn() {
  const b = $('checkinBtn');
  b.classList.toggle('hidden', !checkin || !currentUser);
  if (!checkin) return;
  b.classList.toggle('done', !!checkin.today);
  $('checkinBtnText').textContent = T(checkin.today ? 'checkinDoneShort' : 'checkinBtn');
}
function renderCheckinModal() {
  const c = checkin;
  if (!c) return;
  const cycle = c.cycle || 30;
  const marks = new Map((c.bonuses || []).map((x) => [x.day, x.tokens]));
  // 今天签到能拿多少（今天正好是连续奖励那天就加上）
  const todayDay = c.today ? c.streak : c.streak + 1;
  const todayReward = c.daily + (marks.get(todayDay) || 0);
  $('checkinStreak').textContent = c.streak;
  $('checkinToday').textContent = '+' + fmtTok(todayReward);
  $('checkinTodayLabel').textContent = T(c.today ? 'checkinTodayGot' : 'checkinTodayCan');
  $('checkinTotal').textContent = fmtTok(c.totalReward || 0);
  // 离下一个连续奖励还要签几次（今天还没签的话，今天这次也算）
  const next = c.nextBonusDay ? T('checkinNext', { n: Math.max(1, c.nextBonusDay - c.streak), day: c.nextBonusDay, bonus: fmtTok(c.nextBonus) }) : '';
  $('checkinSub').textContent = c.today ? T('checkinSubDone', { next }) : T('checkinSub', { daily: fmtTok(c.daily), next });
  // 进度条：0～30 天，三个奖励节点
  $('checkinFill').style.width = Math.min(100, (c.streak / cycle) * 100) + '%';
  $('checkinMiles').innerHTML = (c.bonuses || [])
    .map((x) => `<div class="ck-mile${c.streak >= x.day ? ' got' : ''}" style="left:${(x.day / cycle) * 100}%"><i>${c.streak >= x.day ? '✓' : ''}</i><b>+${esc(fmtTok(x.tokens))}</b><span>${esc(T('checkinDay', { d: x.day }))}</span></div>`)
    .join('');
  $('checkinGo').disabled = !!c.today;
  $('checkinGo').classList.toggle('done', !!c.today);
  $('checkinGo').textContent = c.today ? T('checkinDone') : T('checkinGo', { n: fmtTok(todayReward) });
}
$('checkinBtn').onclick = async () => {
  // 每次打开都重新问服务器：可能已经在别的电脑 / 手机上签过了，或者已经过了零点
  if (checkin) {
    renderCheckinModal();
    $('checkinModal').classList.remove('hidden');
  }
  await refreshCheckin();
  if (!checkin) return;
  renderCheckinModal();
  $('checkinModal').classList.remove('hidden');
};
// 切回 Shuttle 时刷新签到状态（在别的设备签了、或者跨了天，按钮马上变过来）；最多 1 分钟问一次
{
  let lastCk = 0;
  const again = () => {
    if (!currentUser || document.hidden || Date.now() - lastCk < 60000) return;
    lastCk = Date.now();
    refreshCheckin();
  };
  window.addEventListener('focus', again);
  document.addEventListener('visibilitychange', again);
}
$('checkinClose').onclick = () => $('checkinModal').classList.add('hidden');
$('checkinModal').addEventListener('click', (e) => e.target === $('checkinModal') && $('checkinModal').classList.add('hidden'));
$('checkinGo').onclick = async () => {
  $('checkinGo').disabled = true;
  const r = await window.api.call('POST', '/aidesk/checkin', {});
  if (!r.ok && r.error !== 'already_checked_in') {
    $('checkinGo').disabled = false;
    return showToast(errText(r), 'error');
  }
  if (!r.ok) showToast(T('checkinAlready'), 'info'); // 今天已经在别的设备上签过了
  if (r.ok) {
    showToast(r.data.bonus ? T('checkinGotBonus', { n: fmtTok(r.data.reward), d: r.data.streak, bonus: fmtTok(r.data.bonus) }) : T('checkinGot', { n: fmtTok(r.data.reward) }), 'ok');
    if (r.data.quota) {
      quota = r.data.quota;
      renderQuota();
    }
  }
  await refreshCheckin();
  renderCheckinModal();
};
function renderQuota() {
  const chip = $('quotaChip');
  chip.classList.toggle('hidden', !quota || !currentUser);
  if (!quota) return;
  const name = (lang() === 'en' && quota.planNameEn) || quota.planName || '-';
  $('quotaPlan').textContent = name;
  const total = quota.dailyQuota + quota.monthlyQuota + quota.extraTokens;
  const pct = total > 0 ? Math.min(100, (quota.remaining / total) * 100) : 0;
  $('quotaBar').style.width = pct + '%';
  chip.classList.toggle('low', pct < 10);
  const key = quota.dailyQuota > 0 && quota.monthlyQuota === 0 ? 'quotaLeftToday' : 'quotaLeftMonth';
  $('quotaText').textContent = T(key, { n: fmtTok(quota.remaining) });
}
function quotaDetailHtml(q) {
  if (!q) return '';
  const name = (lang() === 'en' && q.planNameEn) || q.planName || '-';
  const rows = [`<div><b>${esc(T('planLine', { plan: name }))}</b>${q.expireTime ? ` <span class="hint">${esc(T('expireAt', { t: q.expireTime }))}</span>` : ''}</div>`];
  if (q.dailyQuota) rows.push(`<div class="hint">${esc(T('quotaDaily', { used: fmtTok(q.dailyUsed), quota: fmtTok(q.dailyQuota) }))}</div>`);
  if (q.monthlyQuota) rows.push(`<div class="hint">${esc(T('quotaMonthly', { used: fmtTok(q.monthlyUsed), quota: fmtTok(q.monthlyQuota), t: q.monthlyResetTime || '-' }))}</div>`);
  if (q.extraTokens) rows.push(`<div class="hint">${esc(T('quotaExtra', { n: fmtTok(q.extraTokens) }))}</div>`);
  rows.push(`<div class="hint">${esc(T('quotaRemaining', { n: fmtTok(q.remaining) }))}</div>`);
  if (q.freeModelDaily) rows.push(`<div class="hint">${esc(T('freeModelLeft', { n: q.freeModelLeft ?? q.freeModelDaily, total: q.freeModelDaily }))}</div>`);
  return rows.join('');
}
$('upgradeBtn').onclick = () => openPlans();

/** 「重试」按钮：在当前对话上接着跑，不发新消息（模型接着回答原来的问题） */
function addRetryBtn(el) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'primary small continue-btn';
  b.textContent = T('retryBtn');
  b.onclick = async () => {
    b.remove();
    stickBottom = true;
    setRunning(true);
    if (currentConvId) runningConvs.add(currentConvId);
    const started = await window.api.resume();
    if (started === false || (started && started.ok === false)) {
      if (currentConvId) runningConvs.delete(currentConvId);
      setRunning(false);
      if (started && started.message) showToast(started.message);
    }
  };
  el.appendChild(b);
}
// 服务暂时出错这一类：提示里说了「稍后再试」，就给一个能点的「重试」
const RETRYABLE_PLATFORM = new Set(['upstream_error', 'upstream_unreachable', 'upstream_empty', 'server_error', 'too_many_requests', 'no_platform_key']);
function showPlatformError(evt) {
  const d = document.createElement('div');
  d.className = 'msg error';
  d.textContent = evt.code === 'plan_required' ? T('needLevel', { level: levelName(evt.data?.requiredLevel || 1) }) : evt.text;
  // 额度用完 / 免费总量满了 / 选了需要会员的模型：先给一个免费继续用的办法（切到 Shuttle 自带模型），会员只作为可选项，不主动弹窗
  if (['quota_exceeded', 'free_busy', 'plan_required'].includes(evt.code)) {
    const free = document.createElement('button');
    free.className = 'primary small upgrade-inline';
    free.textContent = T('switchFreeModel');
    free.onclick = async () => {
      settings = await window.api.saveSettings({ platformModel: FREE_MODEL, useOwnKey: false, chatExpert: '' });
      renderModelSel();
      showToast(T('switchedFreeModel'), 'ok');
      free.disabled = true;
    };
    d.appendChild(free);
    const more = document.createElement('button');
    more.className = 'link-btn upgrade-inline';
    more.textContent = T('seePlans');
    more.onclick = () => openPlans(evt.code, evt.data?.requiredLevel);
    d.appendChild(more);
  }
  if (RETRYABLE_PLATFORM.has(evt.code)) addRetryBtn(d);
  append(d);
  refreshQuota();
}
const FREE_MODEL = 'openrouter:anthropic/claude-haiku-5.5'; // Claude Haiku（免费，不扣额度）

// 会员开通弹窗
let plansCache = [];
let plansPromo = null; // 首月优惠 { planCode, priceCents }
let planPeriod = 'month';
// 兑换码：在闲鱼等平台买到的码，输入后自动开通
$('redeemBtn').onclick = async () => {
  const code = $('redeemInput').value.trim();
  if (!code) return $('redeemInput').focus();
  $('redeemBtn').disabled = true;
  $('redeemMsg').textContent = '';
  const r = await window.api.call('POST', '/aidesk/redeem', { code });
  $('redeemBtn').disabled = false;
  if (!r.ok) {
    $('redeemMsg').className = 'hint bad';
    $('redeemMsg').textContent = errText(r);
    return;
  }
  $('redeemInput').value = '';
  $('redeemMsg').className = 'hint ok';
  $('redeemMsg').textContent = T('redeemOk', { plan: r.data.planName + (r.data.units > 1 ? ' × ' + r.data.units : '') });
  if (r.data.quota) {
    quota = r.data.quota;
    renderQuota();
  }
  refreshQuota();
  loadOrders();
};
$('redeemInput').addEventListener('keydown', (e) => e.key === 'Enter' && $('redeemBtn').click());
async function openPlans(reason, requiredLevel) {
  $('redeemMsg').textContent = '';
  $('planReason').textContent = reason === 'plan_required' ? T('needLevel', { level: levelName(requiredLevel || 1) }) : reason === 'quota_exceeded' ? T('err_quota_exceeded') : T('membershipHint');
  $('orderBox').classList.add('hidden');
  $('planModal').classList.remove('hidden');
  const [r, ch] = await Promise.all([window.api.call('GET', '/aidesk/billing/plans'), window.api.call('GET', '/aidesk/pay/channels')]);
  if (r.ok) {
    plansCache = r.data.plans;
    plansPromo = r.data.promo || null;
  }
  payChannels = ch.ok ? ch.data.channels || [] : [];
  payManual = ch.ok ? ch.data.manual || {} : {};
  renderPlans();
  loadOrders();
}
// 会员说明里的重点上色：额度数字、能用的模型、优惠（说明是纯文字，显示时按规则高亮；分号分成几行）
function hlPlanText(s) {
  let h = esc(s || '');
  h = h.replace(/(\d[\d.,]*\s*(?:万|亿)\s*(?:tokens?)?|约\s*\d+\s*个(?:国产模型|干活)?任务|（?Opus\s*约\s*\d+\s*个）?|每天(?:合计)?\s*\d+\s*次|\d[\d,.]*[KM] tokens|~\d+ tasks)/g, '<b class="hl-num">$1</b>');
  h = h.replace(/(全部模型|Claude (?:Opus|Sonnet|Haiku)(?: \d[\d.]*)?|Fable(?: \d[\d.]*)?|GPT-6(?:\.2)? (?:Astra|Sol|Luna)|Gemini 4|Gemini Flash Lite|DeepSeek|Grok|All models)/g, '<span class="hl-model">$1</span>');
  h = h.replace(/(首次开通首月\s*9\.9\s*元|首月\s*[¥￥]?\d+(?:\.\d+)?\s*元?|年付省\s*\d+\s*个月|永不过期|不扣额度|免费用|never expire|2 months free)/gi, '<span class="hl-deal">$1</span>');
  return h.split(/[；;]\s*/).filter(Boolean).map((x) => `<div class="pd-line">${x}</div>`).join('');
}
function renderPlans() {
  document.querySelectorAll('.period-switch button').forEach((b) => b.classList.toggle('active', b.dataset.period === planPeriod));
  const card = (p) => {
    const isCurrent = quota && quota.planCode === p.code;
    const per = p.kind === 'pack' ? '' : p.period === 'year' ? T('perYear') : p.period === 'month' ? T('perMonth') : '';
    const quotaText = p.kind === 'pack' ? T('packTokens', { n: fmtTok(p.tokenAmount) })
      : p.dailyTokenQuota ? T('dailyTokens', { n: fmtTok(p.dailyTokenQuota) }) : T('monthlyTokens', { n: fmtTok(p.monthlyTokenQuota) });
    const btn = p.priceCents > 0 ? `<button class="${p.level === 2 ? 'primary' : 'ghost'}" data-code="${esc(p.code)}">${esc(T(p.kind === 'pack' ? 'buy' : isCurrent ? 'renew' : 'subscribe'))}</button>` : '';
    return `<div class="plan${isCurrent ? ' current' : ''}${p.level === 2 && p.kind !== 'pack' ? ' recommend' : ''}">
      ${isCurrent ? `<span class="tag">${esc(T('currentPlan'))}</span>` : p.level === 2 && p.kind !== 'pack' ? `<span class="tag">${esc(T('recommended'))}</span>` : ''}
      <div class="pn">${esc((lang() === 'en' && p.nameEn) || p.name)}</div>
      ${plansPromo && plansPromo.planCode === p.code
        ? `<div class="pp">¥${yuan(plansPromo.priceCents)}<small>${esc(T('firstMonth'))}</small> <s class="pp-old">¥${yuan(p.priceCents)}</s></div><div class="pp-note">${esc(T('firstMonthNote', { price: yuan(p.priceCents) }))}</div>`
        : `<div class="pp">¥${yuan(p.priceCents)}<small>${esc(per)}</small></div>`}
      <div class="pd"><div class="pd-quota">${hlPlanText(quotaText)}</div>${p.kind === 'pack' ? '' : `<div class="pd-dev">${esc(T('devicesN', { n: p.maxDevices }))}</div>`}${hlPlanText((lang() === 'en' && p.descriptionEn) || p.description || '')}</div>
      ${btn}</div>`;
  };
  const subs = plansCache.filter((p) => p.kind !== 'pack' && (p.level === 0 || p.period === planPeriod));
  $('planGrid').innerHTML = subs.map(card).join('');
  $('packGrid').innerHTML = plansCache.filter((p) => p.kind === 'pack').map(card).join('');
  document.querySelectorAll('#planGrid button[data-code], #packGrid button[data-code]').forEach((b) => (b.onclick = () => createOrder(b.dataset.code)));
}
document.querySelectorAll('.period-switch button').forEach((b) => (b.onclick = () => ((planPeriod = b.dataset.period), renderPlans())));
$('planClose').onclick = () => $('planModal').classList.add('hidden');

let payChannels = []; // 服务端开放的支付方式；空 = 还没接在线支付，走「联系客服付款」
let payManual = {}; // 联系客服付款时显示的内容：{wechat 客服微信号, qr 客服二维码, payQr 收款码, note 说明}（管理后台参数设置里配）
async function createOrder(planCode) {
  const r = await window.api.call('POST', '/aidesk/billing/orders', { planCode, units: 1 });
  const box = $('orderBox');
  if (!r.ok) return (box.classList.remove('hidden'), (box.textContent = T('err_' + r.error)));
  const o = r.data.order;
  loadOrders();
  if (payChannels.includes('wechat')) return payOrder(o.orderNo);
  showManualPay(o, true);
}
// 订单有效期：在等客服确认截图的不会过期；其余显示「请在 x 前付款」
function orderExpireText(o) {
  if (o.status !== 'pending') return '';
  if (o.waitingReview) return T('orderWaitingReview');
  if (!o.expireTime) return '';
  const d = new Date(String(o.expireTime).replace(' ', 'T') + '+08:00');
  const p2 = (n) => String(n).padStart(2, '0');
  return T('orderExpireAt', { t: `${d.getMonth() + 1}/${d.getDate()} ${p2(d.getHours())}:${p2(d.getMinutes())}` });
}
// 还没接在线支付：显示订单号（可复制）、收款码、客服微信，让用户转账时备注订单号，客服确认收款后开通
function showManualPay(o, justCreated) {
  const box = $('orderBox');
  box.classList.remove('hidden');
  const m = payManual || {};
  // 客服微信可能配了好几个（「A 或 B」「A、B」），拆开分别显示、分别复制
  const wechats = String(m.wechat || '').split(/\s*(?:或|、|,|，|\/|\s)\s*/).map((x) => x.trim()).filter(Boolean);
  const img = (src, label) => (/^https?:\/\//.test(src || '') ? `<figure class="pay-img"><img src="${esc(src)}" alt="" data-zoom="${esc(src)}" title="${esc(T('payQrZoom'))}"><figcaption>${esc(label)}</figcaption>
    <div class="pay-img-acts"><button class="ghost small" data-zoom="${esc(src)}">${esc(T('payQrZoom'))}</button><button class="ghost small" data-save="${esc(src)}">${esc(T('payQrSave'))}</button></div></figure>` : '');
  const copyBtn = (v, label) => `<button class="ghost small" data-copy="${esc(v)}">${esc(label || T('copy'))}</button>`;
  box.innerHTML = `<b>${esc(T(justCreated ? 'orderCreated' : 'manualPayTitle'))}</b>
    <div class="pay-sorry">${esc(T('paySorry'))}</div>
    <div class="manual-row">${esc(T('orderInfo', { no: o.orderNo, plan: o.planName || '', amount: yuan(o.amountCents) }))} ${copyBtn(o.orderNo, T('copyOrderNo'))}</div>
    ${orderExpireText(o) ? `<div class="hint order-expire">${esc(orderExpireText(o))}</div>` : ''}
    <div class="pay-step"><b>${esc(T('payStep1'))}</b><div class="hint">${esc(T('payStep1Hint', { amount: yuan(o.amountCents) }))}</div>
      ${m.payQr ? `<div class="pay-imgs">${img(m.payQr, T('manualPayQr'))}</div>` : `<div class="hint">${esc(T('payPending'))}</div>`}</div>
    <div class="pay-step"><b>${esc(T('payStep2'))}</b>
      <div class="pay-way"><div><b>${esc(T('payWay1'))}</b><span class="tag-rec">${esc(T('payRecommended'))}</span></div>
        <div class="hint">${esc(T('payWay1Hint'))}</div>
        <div class="manual-row"><button class="primary small" data-proof="${esc(o.orderNo)}">${esc(T('proofUpload'))}</button><span class="hint" id="proofResult"></span></div></div>
      ${wechats.length || m.qr ? `<div class="pay-way"><div><b>${esc(T('payWay2'))}</b></div>
        <div class="hint">${esc(T('payWay2Hint'))}</div>
        ${wechats.map((w) => `<div class="manual-row">${esc(T('supportWechatId'))}<code class="wx-id">${esc(w)}</code>${copyBtn(w)}</div>`).join('')}
        ${m.qr ? `<div class="pay-imgs">${img(m.qr, T('manualSupportQr'))}</div>` : ''}</div>` : ''}
    </div>`;
  box.querySelector('[data-proof]').onclick = () => pickProof(o.orderNo);
  box.querySelectorAll('[data-zoom]').forEach((el) => (el.onclick = () => zoomQr(el.dataset.zoom)));
  box.querySelectorAll('[data-save]').forEach((el) => (el.onclick = async () => {
    if (await window.api.imageSaveUrl(el.dataset.save)) showToast(T('payQrSaved'), 'ok');
  }));
  box.querySelectorAll('[data-copy]').forEach((b) => (b.onclick = async () => {
    try { await navigator.clipboard.writeText(b.dataset.copy); showToast(T('copied'), 'info'); } catch {}
  }));
}

// 收款码放大：盖住整个窗口，方便手机扫；点空白处或按 Esc 关闭
function zoomQr(src) {
  let v = document.getElementById('qrZoom');
  if (!v) {
    v = document.createElement('div');
    v.id = 'qrZoom';
    v.className = 'qr-zoom';
    v.innerHTML = `<img alt=""><p></p><div class="qr-zoom-acts"><button class="primary" data-act="save"></button><button class="ghost" data-act="close"></button></div>`;
    document.body.appendChild(v);
    v.onclick = (e) => { if (e.target === v || e.target.dataset.act === 'close') v.remove(); };
    document.addEventListener('keydown', function esc(e) { if (e.key === 'Escape' && document.getElementById('qrZoom')) { document.getElementById('qrZoom').remove(); } });
  }
  v.querySelector('img').src = src;
  v.querySelector('p').textContent = T('payQrZoomHint');
  v.querySelector('[data-act="save"]').textContent = T('payQrSave');
  v.querySelector('[data-act="close"]').textContent = T('close');
  v.querySelector('[data-act="save"]').onclick = async () => { if (await window.api.imageSaveUrl(src)) showToast(T('payQrSaved'), 'ok'); };
}

// ---------- 微信扫码付款：显示二维码，每 2 秒查一次订单，付了就开通 ----------
let payPoll = null;
function stopPay() {
  clearTimeout(payPoll);
  payPoll = null;
}
async function payOrder(orderNo) {
  stopPay();
  const qrBox = $('payQr');
  const st = $('payStatus');
  qrBox.className = 'pay-qr';
  qrBox.textContent = T('payLoading');
  st.className = 'pay-status';
  st.textContent = '';
  $('payPlan').textContent = '';
  $('payAmount').textContent = '';
  $('payModal').classList.remove('hidden');
  const r = await window.api.call('POST', '/aidesk/pay/wechat/' + encodeURIComponent(orderNo));
  if (!r.ok) {
    qrBox.textContent = '';
    st.className = 'pay-status err';
    st.textContent = T(r.error === 'order_expired' ? 'payExpired' : r.error === 'order_not_pending' ? 'payNotPending' : 'payFailed');
    return;
  }
  $('payPlan').textContent = r.data.planName || '';
  $('payAmount').textContent = '¥' + yuan(r.data.amountCents);
  const img = await window.api.makeQr(r.data.codeUrl);
  qrBox.innerHTML = img ? `<img src="${img}" alt="">` : '';
  st.textContent = T('payScan');
  const expireAt = r.data.expireAt || Date.now() + 30 * 60000;
  const tick = async () => {
    if ($('payModal').classList.contains('hidden')) return stopPay();
    if (Date.now() > expireAt) {
      qrBox.textContent = '';
      st.className = 'pay-status err';
      st.textContent = T('payExpired');
      return stopPay();
    }
    const s = await window.api.call('GET', '/aidesk/pay/orders/' + encodeURIComponent(orderNo));
    if (s.ok && s.data.status === 'paid') {
      stopPay();
      qrBox.className = 'pay-qr done';
      qrBox.innerHTML = `<span class="ok">✓</span><span>${esc(T('paySuccess'))}</span>`;
      st.textContent = T('payActivated');
      refreshQuota();
      loadOrders();
      if (!$('planModal').classList.contains('hidden')) openPlans();
      return;
    }
    payPoll = setTimeout(tick, 2000);
  };
  payPoll = setTimeout(tick, 2000);
}
$('payClose').onclick = () => {
  stopPay();
  $('payModal').classList.add('hidden');
};

// 上传付款截图：压缩成长边 1600 的 JPEG 发给服务端，AI 核对后通知客服确认（预审通过的先开 8 小时临时会员）
let proofFor = null;
const proofInput = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*', hidden: true });
document.body.appendChild(proofInput);
function pickProof(orderNo) {
  proofFor = orderNo;
  proofInput.value = '';
  proofInput.click();
}
async function shrinkToDataUrl(file) {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
  const c = Object.assign(document.createElement('canvas'), { width: Math.round(bmp.width * k), height: Math.round(bmp.height * k) });
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.85);
}
proofInput.onchange = async () => {
  const f = proofInput.files[0];
  if (!f || !proofFor) return;
  const out = $('proofResult');
  const say = (t, cls) => {
    if (out) {
      out.textContent = t;
      out.className = 'hint ' + (cls || '');
    } else showToast(t, cls === 'bad' ? 'error' : 'info');
  };
  say(T('proofChecking'));
  let image;
  try {
    image = await shrinkToDataUrl(f);
  } catch {
    return say(T('proofBadImage'), 'bad');
  }
  const r = await window.api.call('POST', '/aidesk/support/proof', { orderNo: proofFor, image });
  if (!r.ok) return say(r.data?.message || T('err_' + r.error), 'bad');
  const d = r.data;
  if (d.pass) say(T(d.provisional ? 'proofPassProvisional' : 'proofPass'), 'ok');
  else say(T(d.invalid ? 'proofInvalid' : 'proofFail', { why: (d.fails || []).join('；') }), 'bad');
  loadOrders();
  if (d.provisional) refreshQuota();
};

async function loadOrders() {
  const [r, pr] = await Promise.all([window.api.call('GET', '/aidesk/billing/orders'), window.api.call('GET', '/aidesk/support/proofs')]);
  if (!r.ok) return;
  const proofs = pr.ok ? pr.data.proofs || [] : [];
  // 待付款订单传过截图的，显示核对状态（核对中 / 被驳回）
  const proofTag = (o) => {
    const p = proofs.find((x) => x.orderNo === o.orderNo);
    return p ? ` <span class="proof-tag ${p.status}">${esc(T('proofStatus_' + p.status))}</span>` : '';
  };
  const canPay = (o) => o.status === 'pending' && payChannels.includes('wechat') && Date.now() - new Date(String(o.createTime).replace(' ', 'T') + '+08:00').getTime() < 29 * 60000;
  $('orderList').innerHTML = r.data.orders.length
    ? `<table class="tbl">${r.data.orders.map((o, i) => `<tr><td><span class="order-no" data-copy-no="${esc(o.orderNo)}" title="${esc(T('copyOrderNo'))}">${esc(o.orderNo)}</span></td><td>${esc(o.planName || '')}</td><td class="num">¥${yuan(o.amountCents)}</td><td>${canPay(o) ? `<button class="ghost small" data-pay="${esc(o.orderNo)}">${esc(T('payNow'))}</button>` : o.status === 'pending' && !payChannels.includes('wechat') ? `<button class="ghost small" data-manual="${i}">${esc(T('manualPayHow'))}</button>${proofTag(o)}${orderExpireText(o) ? `<div class="hint small-hint">${esc(orderExpireText(o))}</div>` : ''}` : esc(T('orderStatus_' + o.status))}</td><td>${esc(o.createTime || '')}</td></tr>`).join('')}</table>`
    : `<div class="hint">${esc(T('noOrders'))}</div>`;
  $('orderList').querySelectorAll('[data-pay]').forEach((b) => (b.onclick = () => payOrder(b.dataset.pay)));
  // 点订单号就复制（发给客服、转账备注用）
  $('orderList').querySelectorAll('[data-copy-no]').forEach((el) => (el.onclick = async () => {
    try {
      await navigator.clipboard.writeText(el.dataset.copyNo);
      showToast(T('copied'), 'info');
    } catch {}
  }));
  // 待人工确认收款的订单：点「怎么付款」再看一次订单号、收款码和客服
  $('orderList').querySelectorAll('[data-manual]').forEach((b) => (b.onclick = () => showManualPay(r.data.orders[Number(b.dataset.manual)], false)));
}

// ---------- 关于 / 检查更新 ----------
let fullUpdateUrl = null;

async function loadAbout() {
  const info = await window.api.updateInfo();
  $('aboutVersion').textContent = T('currentVersion', { v: info.version });
  $('aboutShell').textContent = info.patched ? T('shellVersionLine', { v: info.shellVersion }) : '';
  if (info.staged) showUpdateState({ status: 'ready', version: info.staged });
}
function showUpdateState(r) {
  $('restartUpdateBtn').classList.toggle('hidden', r.status !== 'ready');
  $('downloadFullBtn').classList.toggle('hidden', r.status !== 'full' || !r.url);
  $('checkUpdateBtn').classList.toggle('hidden', r.status === 'ready');
  const msg = {
    latest: [true, T('upToDate')],
    ready: [true, T('updateReady', { v: r.version })],
    full: [false, T('needFullUpdate', { v: r.version })],
    error: [false, T('updateError', { e: r.error })],
  }[r.status];
  if (msg) {
    $('updateStatus').className = 'form-msg ' + (msg[0] ? 'ok' : 'err');
    $('updateStatus').textContent = msg[1];
  }
  const notes = (lang() === 'en' ? r.notesEn : r.notes) || '';
  $('updateNotes').classList.toggle('hidden', !notes || r.status === 'latest');
  $('updateNotes').textContent = notes;
  fullUpdateUrl = r.url || null;
}
$('checkUpdateBtn').onclick = async () => {
  $('checkUpdateBtn').disabled = true;
  $('updateStatus').className = 'form-msg';
  $('updateStatus').textContent = T('checkingUpdate');
  try {
    showUpdateState(await window.api.checkUpdate());
  } finally {
    $('checkUpdateBtn').disabled = false;
  }
};
async function restartToUpdate() {
  if (!(await window.api.restartToUpdate())) uiAlert(T('busyNoRestart'));
}
$('restartUpdateBtn').onclick = restartToUpdate;
$('downloadFullBtn').onclick = () => fullUpdateUrl && window.api.openExternal(fullUpdateUrl);

// 后台下载好补丁后的横幅
// ---------- MCP ----------
let mcpStatus = [];
let mcpSecrets = {}; // 服务名 -> 已保存的密钥名（只有名字，没有值）
const installProgress = {}; // runtime -> { phase, pct, error, version }
const MCP_EXAMPLE = {
  mcpServers: {
    memory: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'] },
    fetch: { command: 'uvx', args: ['mcp-server-fetch'] },
    remote: { url: 'https://example.com/mcp' },
  },
};
function progressText(rt, name) {
  const p = installProgress[rt] || {};
  const phase = T('rtPhase_' + (p.phase || 'resolve'));
  return T('mcpInstalling', { runtime: name, phase: phase + (p.phase === 'download' && p.pct != null ? ` ${p.pct}%` : '') });
}
function mcpStateText(s) {
  if (s.status === 'ready') return T('mcpReady', { n: s.tools.length });
  if (s.status === 'missing') return T('mcpMissing', { runtime: s.runtimeName });
  if (s.status === 'installing') return progressText(s.missing, s.runtimeName);
  return T('mcpSt_' + s.status);
}
function renderMcpList() {
  const box = $('mcpList');
  if (!box) return;
  box.innerHTML = mcpStatus.length ? '' : `<div class="hint">${esc(T('mcpEmpty'))}</div>`;
  for (const s of mcpStatus) {
    const el = document.createElement('div');
    el.className = 'mcp-item';
    const on = s.status !== 'disabled';
    const err = installProgress[s.missing]?.phase === 'error' ? installProgress[s.missing].error : '';
    let need = '';
    if (s.status === 'missing') {
      need = `<div class="need">${esc(T(s.canInstall ? 'mcpNeedInstallAuto' : 'mcpNeedInstall', { runtime: s.runtimeName }))}
        ${s.canInstall ? `<button class="primary small one">${esc(T('mcpOneClick'))}</button>` : ''}
        <button class="${s.canInstall ? 'ghost' : 'primary'} small inst">${esc(T(s.canInstall ? 'mcpManual' : 'mcpInstall', { runtime: s.runtimeName }))}</button>
        <button class="ghost small re">${esc(T('mcpRecheck'))}</button>
        ${err ? `<div class="err" style="width:100%">${esc(T('mcpInstallFail', { runtime: s.runtimeName, msg: err }))}</div>` : ''}</div>`;
    } else if (s.status === 'auth') {
      need = `<div class="need info">${esc(T('mcpNeedLogin'))} <button class="primary small login">${esc(T('mcpLogin'))}</button></div>`;
    }
    el.innerHTML = `<div class="top"><span class="dot ${esc(s.status)}"></span><span class="nm">${esc(s.name)}</span>
        ${s.remote ? `<span class="remote-tag">${esc(T('mcpRemoteTag'))}</span>` : ''}
        <span class="st">${esc(mcpStateText(s))}</span>
        ${s.remote && s.loggedIn ? `<button class="ghost small logout">${esc(T('mcpLogout'))}</button>` : ''}
        ${on && s.status !== 'installing' && s.status !== 'authorizing' ? `<button class="ghost small re">${esc(T('mcpRestart'))}</button>` : ''}
        <button class="ghost small tg">${esc(T(on ? 'mcpDisable' : 'mcpEnable'))}</button></div>
      ${mcpSecrets[s.name]?.length ? `<div class="sec">🔒 ${esc(T('mcpSecretsSaved', { keys: mcpSecrets[s.name].join(', ') }))}</div>` : ''}
      ${need}
      ${s.status === 'error' && s.error ? `<div class="err">${esc(s.error)}</div>` : ''}
      ${s.status === 'auth' && s.error ? `<div class="err">${esc(s.error)}</div>` : ''}
      <details class="mcp-detail"><summary>${esc(T('mcpDetail'))}${s.tools.length ? ` · ${esc(T('mcpTools', { n: s.tools.length }))}` : ''}</summary>
        <div class="cmd">${esc(s.command)}</div>
        ${s.tools.length ? `<ul>${s.tools.map((t) => `<li><code>${esc(t.name)}</code> ${esc(t.description)}</li>`).join('')}</ul>` : ''}</details>`;
    el.querySelectorAll('.re').forEach((b) => b.addEventListener('click', async () => (mcpStatus = await window.api.mcpRestart(s.name), renderMcpList())));
    el.querySelector('.inst')?.addEventListener('click', () => window.api.openExternal(s.installUrl));
    el.querySelector('.one')?.addEventListener('click', () => installRuntime(s.missing));
    el.querySelector('.login')?.addEventListener('click', async () => (mcpStatus = await window.api.mcpLogin(s.name), renderMcpList()));
    el.querySelector('.logout')?.addEventListener('click', async () => (mcpStatus = await window.api.mcpLogout(s.name), renderMcpList()));
    el.querySelector('.tg').addEventListener('click', async () => {
      mcpStatus = await window.api.mcpToggle(s.name, !on);
      renderMcpList();
      const r = await window.api.mcpGet();
      $('mcpConfig').value = JSON.stringify({ mcpServers: r.config }, null, 2);
    });
    box.appendChild(el);
  }
}
function installRuntime(rt) {
  installProgress[rt] = { phase: 'resolve' };
  window.api.mcpInstall(rt);
  renderMcpList();
  renderMcpBanners();
}
function onRuntimeInstall(evt) {
  installProgress[evt.runtime] = evt;
  if (evt.phase === 'done' && connMode === 'plugin') refreshPlugins().then(renderConnectors); // 装好后自动检查的命令就有了
  renderConnectors();
  renderMcpList();
  renderMcpBanners();
}
// 缺少运行环境时：
//  - 「全部自动执行」模式：主进程直接安装，这里只显示进度；
//  - 其他模式：弹窗问用户要不要装（每种环境每次启动只问一次），不装就在顶部留提示条。
const mcpBannerDismissed = new Set();
const mcpAsked = new Set();
function missingByRuntime() {
  const by = {};
  for (const s of mcpStatus) if (s.status === 'missing' || s.status === 'installing') (by[s.missing] ||= { ...s, names: [] }).names.push(s.name);
  return by;
}
function renderMcpBanners() {
  const box = $('mcpBanners');
  box.innerHTML = '';
  for (const [rt, r] of Object.entries(missingByRuntime())) {
    const p = installProgress[rt];
    const busy = r.status === 'installing' || (p && !['done', 'error'].includes(p.phase));
    if (!busy && mcpBannerDismissed.has(rt)) continue;
    const el = document.createElement('div');
    el.className = 'banner warning';
    if (busy) {
      el.innerHTML = `<div class="bt"><b>${esc(progressText(rt, r.runtimeName))}</b>${esc(T('mcpInstallingBody', { names: r.names.join('、') }))}</div>`;
    } else {
      const failed = p?.phase === 'error' ? T('mcpInstallFail', { runtime: r.runtimeName, msg: p.error }) : '';
      el.innerHTML = `<div class="bt"><b>${esc(T('mcpBannerTitle', { runtime: r.runtimeName }))}</b>${esc(failed || T('mcpBannerBody', { names: r.names.join('、'), runtime: r.runtimeName }))}</div>
        ${r.canInstall ? `<button class="one">${esc(T('mcpOneClick'))}</button>` : ''}
        <button class="i">${esc(T(r.canInstall ? 'mcpManual' : 'mcpInstall', { runtime: r.runtimeName }))}</button><button class="c">${esc(T('mcpRecheck'))}</button><button class="x">${esc(T('dismiss'))}</button>`;
      el.querySelector('.one')?.addEventListener('click', () => installRuntime(rt));
      el.querySelector('.i').onclick = () => window.api.openExternal(r.installUrl);
      el.querySelector('.c').onclick = async () => {
        for (const n of r.names) mcpStatus = await window.api.mcpRestart(n);
        renderMcpBanners();
      };
      el.querySelector('.x').onclick = () => {
        mcpBannerDismissed.add(rt);
        el.remove();
      };
    }
    box.appendChild(el);
  }
  askToInstall();
}
function askToInstall() {
  if (($('approvalSel').value || settings.approval) === 'all') return; // 主进程会自动装
  if (!$('askModal').classList.contains('hidden') || !$('confirmModal').classList.contains('hidden')) return;
  for (const [rt, r] of Object.entries(missingByRuntime())) {
    if (!r.canInstall || r.status !== 'missing' || mcpAsked.has(rt) || installProgress[rt]) continue;
    mcpAsked.add(rt);
    $('askTitle').textContent = T('mcpAskTitle', { runtime: r.runtimeName });
    $('askBody').textContent = T('mcpAskBody', { names: r.names.join('、'), runtime: r.runtimeName });
    $('askYes').textContent = T('mcpAskYes');
    $('askNo').textContent = T('mcpAskNo');
    $('askModal').classList.remove('hidden');
    $('askYes').onclick = () => {
      $('askModal').classList.add('hidden');
      installRuntime(rt);
    };
    $('askNo').onclick = () => {
      $('askModal').classList.add('hidden');
      askToInstall(); // 可能还有别的环境要问
    };
    return;
  }
}
async function loadMcp() {
  const r = await window.api.mcpGet();
  mcpStatus = r.status;
  mcpSecrets = r.secrets || {};
  $('mcpConfig').value = Object.keys(r.config).length ? JSON.stringify({ mcpServers: r.config }, null, 2) : '';
  $('mcpConfig').placeholder = JSON.stringify(MCP_EXAMPLE, null, 2);
  $('mcpMsg').textContent = '';
  renderMcpList();
}
$('mcpSave').onclick = async () => {
  const r = await window.api.mcpSave($('mcpConfig').value);
  $('mcpMsg').className = 'form-msg ' + (r.ok ? 'ok' : 'err');
  $('mcpMsg').textContent = r.ok ? T('mcpSaved') : r.error;
  if (r.ok) {
    mcpStatus = r.status;
    renderMcpList();
    renderMcpBanners();
  }
};
$('mcpExample').onclick = () => {
  $('mcpConfig').value = JSON.stringify(MCP_EXAMPLE, null, 2);
  $('mcpMsg').textContent = '';
};

// ---------- 安全输入框 ----------
function showSecretRequest(evt) {
  $('secretTitle').textContent = T('secretTitle', { title: evt.title, server: evt.server });
  $('secretDesc').textContent = evt.description || '';
  const help = $('secretHelp');
  help.classList.toggle('hidden', !evt.helpUrl);
  help.textContent = T('secretHelp');
  help.onclick = () => window.api.openExternal(evt.helpUrl);
  $('secretNote').textContent = T('secretNote');
  $('secretInput').value = '';
  $('secretInput').type = 'password';
  $('secretShow').textContent = T('secretShow');
  $('secretShow').onclick = () => {
    const hidden = $('secretInput').type === 'password';
    $('secretInput').type = hidden ? 'text' : 'password';
    $('secretShow').textContent = T(hidden ? 'secretHide' : 'secretShow');
  };
  $('secretOk').textContent = T('save');
  $('secretCancel').textContent = T('cancel');
  $('secretModal').classList.remove('hidden');
  setTimeout(() => $('secretInput').focus(), 50);
  const done = (value) => {
    $('secretModal').classList.add('hidden');
    $('secretInput').value = '';
    window.api.secretReply(evt.id, value);
  };
  $('secretOk').onclick = () => {
    const v = $('secretInput').value.trim();
    if (v) done(v);
  };
  $('secretCancel').onclick = () => done(null);
  $('secretInput').onkeydown = (e) => {
    if (e.key === 'Enter') $('secretOk').click();
    if (e.key === 'Escape') done(null);
  };
}

// 发送前检查：消息里像是密码 / Token，提醒用户（内容会发给模型厂商并保存在聊天记录里）
// 设置 → 安全：已安全保存的密钥（只显示名字，可删除；值永远不回到界面）
async function renderSecrets() {
  const box = $('secretList');
  if (!box) return;
  const names = (await window.api.secretList().catch(() => [])) || [];
  if (!names.length) {
    box.innerHTML = `<div class="memory-empty">${esc(T('savedSecretsEmpty'))}</div>`;
    return;
  }
  box.innerHTML = names
    .map((n) => `<div class="memory-item" data-name="${esc(n)}"><span class="mt"><code>${esc('$' + n)}</code></span><button type="button" class="memory-del" title="${esc(T('savedSecretsDel'))}">×</button></div>`)
    .join('');
  box.querySelectorAll('.memory-del').forEach((b) => (b.onclick = async () => {
    const n = b.closest('.memory-item').dataset.name;
    if (!(await uiConfirm(T('savedSecretsDelAsk', { name: n })))) return;
    await window.api.secretDelete(n);
    renderSecrets();
  }));
}

// 疑似密码 / 密钥：发送前提醒，推荐「安全保存」——值加密存在本机，消息里换成 $名字，AI 只看到名字
const SECRET_FINDERS = [
  { re: /(密码|口令|password|passwd|pwd)\s*(?:是|为|[:：=])\s*([^\s，。、；：！？（）一-鿿]{4,})/gi, group: 2, name: 'PASSWORD' },
  { re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g, name: 'ANTHROPIC_API_KEY' },
  { re: /\bsk-[A-Za-z0-9_-]{20,}/g, name: 'API_KEY' },
  { re: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gh[ousr]_[A-Za-z0-9]{20,})/g, name: 'GITHUB_TOKEN' },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, name: 'AWS_ACCESS_KEY_ID' },
  { re: /\bAIza[0-9A-Za-z_-]{35}\b/g, name: 'GOOGLE_API_KEY' },
  { re: /\bxox[bpa]-[A-Za-z0-9-]{10,}/g, name: 'SLACK_TOKEN' },
  { re: /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/g, name: 'JWT_TOKEN' },
];
/** 找出消息里的疑似密钥：[{ value, name }]（同一个值只算一次；sk-ant- 不会再被当成普通 sk-） */
function findSecrets(text) {
  const found = new Map();
  for (const f of SECRET_FINDERS) {
    for (const m of text.matchAll(f.re)) {
      const v = (f.group ? m[f.group] : m[0]).replace(/[，。,.;；!！)）」』"'`]+$/, '');
      if (v.length < 4 || found.has(v) || [...found.keys()].some((k) => k.includes(v))) continue;
      found.set(v, f.name);
    }
  }
  return [...found].map(([value, name]) => ({ value, name }));
}
const looksSecret = (text) => findSecrets(text).length > 0;
/** 返回要发送的文字；null = 返回修改 */
async function confirmSendSecret(text) {
  const hits = findSecrets(text);
  const existing = new Set((await window.api.secretList().catch(() => [])) || []);
  // 起名：不和已保存的重名（不覆盖用户之前存的），同名加 _2、_3
  const used = new Set(existing);
  for (const h of hits) {
    let n = h.name;
    for (let i = 2; used.has(n); i++) n = `${h.name}_${i}`;
    used.add(n);
    h.name = n;
  }
  const choice = await new Promise((resolve) => {
    $('askTitle').textContent = T('pasteSecretTitle');
    $('askBody').textContent = T('pasteSecretDesc', { n: hits.length, example: '$' + hits[0].name });
    $('askYes').textContent = T('pasteSecretSave');
    $('askNo').textContent = T('secretWarnBack');
    const send = document.createElement('button');
    send.className = 'ghost';
    send.textContent = T('pasteSecretSend');
    $('askNo').before(send);
    $('askModal').classList.remove('hidden');
    const done = (v) => {
      $('askModal').classList.add('hidden');
      send.remove();
      resolve(v);
    };
    $('askYes').onclick = () => done('save');
    $('askNo').onclick = () => done('back');
    send.onclick = () => done('send');
  });
  if (choice === 'back') return null;
  if (choice === 'send') return text;
  let out = text;
  const saved = [];
  for (const h of hits) {
    if (!(await window.api.secretSave(h.name, h.value))) continue;
    out = out.split(h.value).join('$' + h.name);
    saved.push(h.name);
  }
  if (saved.length) showToast(T('pasteSecretSaved', { names: saved.join('、') }), 'ok');
  return out;
}

// ---------- 连接器 ----------
let connList = [];
let connConfig = {};
let connTab = 'discover';
let connMode = 'mcp'; // mcp 连接器 / skill 技能 / plugin 插件
let skillList = [];
const skillBusy = new Set();
let connCat = 'all';
const connBusy = new Set();
const CONN_CATS = ['all', 'featured', 'office', 'dev', 'design', 'map', 'search', 'other'];
const cName = (c) => (lang() === 'en' && c.nameEn) || c.name;
const cDesc = (c) => (lang() === 'en' && c.descriptionEn) || c.description || '';
// 随客户端打包的连接器 / 技能图标（src/renderer/connector-icons/<code>.png，128px）
const BUNDLED_ICONS = new Set(
  ('amap atlassian baidu-map bocha context7 didi fetch figma gitee github linear memory minimax notion pixso sentry ' +
    'sequential-thinking skill-docx skill-flyai skill-frontend-design skill-kdocs skill-lark skill-pdf skill-pptx skill-qqmail ' +
    'skill-taobao skill-xlsx tencent-docs tencent-map tianyancha time yuque zhipu-search').split(' ')
);
function connIcon(c) {
  if (c.code && BUNDLED_ICONS.has(c.code)) return `<div class="conn-ico img"><img src="connector-icons/${esc(c.code)}.png" alt=""></div>`;
  if (c.icon && /^https:\/\//.test(c.icon)) return `<div class="conn-ico img"><img src="${esc(c.icon)}" alt=""></div>`;
  const color = /^#[0-9a-fA-F]{3,8}$/.test(c.color || '') ? c.color : '#64748B';
  return `<div class="conn-ico" style="background:${color};border-color:${color}">${esc((cName(c) || '?').slice(0, 1).toUpperCase())}</div>`;
}
// ---------- 推荐连接器：用户提到某个服务、而对应的连接器还没接入时，在回答下面提示一下（本地匹配，不花 token） ----------
let lastAskText = '';
const CONN_HINTS = {
  'tencent-docs': /腾讯文档|docs\.qq\.com/i,
  amap: /高德/,
  'baidu-map': /百度地图/,
  'tencent-map': /腾讯地图/,
  notion: /\bnotion\b/i,
  github: /\bgithub\b/i,
  yuque: /语雀|yuque/i,
  linear: /\blinear\.app\b|\blinear (issue|任务)/i,
  atlassian: /\bjira\b|\bconfluence\b/i,
  sentry: /\bsentry\b/i,
  figma: /\bfigma\b/i,
  tianyancha: /天眼查|工商信息|企业信息|股东信息/,
  didi: /打车|叫车|滴滴/,
  gitee: /gitee|码云/i,
  pixso: /pixso/i,
};
const connSuggested = new Set(); // 每个对话最多提示一次
async function maybeSuggestConnector() {
  const text = lastAskText;
  lastAskText = '';
  if (!text || settings.suggestConnectors === false || connSuggested.has(currentConvId)) return;
  const hit = Object.keys(CONN_HINTS).filter((k) => CONN_HINTS[k].test(text) && !(settings.connSuggestDismissed || []).includes(k));
  if (!hit.length) return;
  const r = await window.api.connectorList(false).catch(() => null);
  if (!r) return;
  const used = new Set(Object.entries(r.config || {}).map(([k, v]) => v?.connector || k));
  const c = (r.connectors || []).find((x) => hit.includes(x.code) && x.kind !== 'skill' && !used.has(x.code));
  if (!c) return;
  connSuggested.add(currentConvId);
  const en = (settings.language || 'zh') === 'en';
  const name = (en && c.nameEn) || c.name;
  const d = document.createElement('div');
  d.className = 'conn-suggest';
  d.innerHTML = `<span>💡 ${esc(T('connSuggest', { name, what: (en && c.descriptionEn) || c.description || '' }))}</span><button type="button" class="small primary cs-add">${esc(T('connSuggestAdd'))}</button><button type="button" class="small ghost cs-no">${esc(T('connSuggestNo'))}</button>`;
  d.querySelector('.cs-add').onclick = async () => {
    d.remove();
    const x = await window.api.connectorAdd(c.code);
    if (x?.ok) showToast(T('connSuggestDone', { name }), 'ok');
    else if (x && !x.cancelled && x.error) showToast(x.error, 'error');
  };
  d.querySelector('.cs-no').onclick = async () => {
    d.remove();
    settings = await window.api.saveSettings({ connSuggestDismissed: [...(settings.connSuggestDismissed || []), c.code].slice(-40) });
  };
  $('log').appendChild(d);
  scrollToEnd();
}
async function openConnectors(tab) {
  connTab = tab || connTab;
  $('connModal').classList.remove('hidden');
  refreshSkills().then(() => connMode === 'skill' && renderConnectors());
  if (connMode === 'plugin') refreshPlugins().then(renderConnectors);
  const r = await window.api.connectorList(false);
  applyConnData(r);
  renderConnectors();
  // 后台刷新一次目录（服务器上新增的连接器）
  window.api.connectorList(true).then((r2) => {
    applyConnData(r2);
    renderConnectors();
  });
}
let connLoadFailed = false;
let skillCatalog = [];
function applyConnData(r) {
  connList = r.connectors || [];
  skillCatalog = connList.filter((c) => c.kind === 'skill');
  connList = connList.filter((c) => c.kind !== 'skill');
  connLoadFailed = !!r.loadFailed;
  mcpStatus = r.status || mcpStatus;
  connConfig = r.config || {};
}
function connState(code) {
  return mcpStatus.find((s) => s.name === code);
}
function renderConnectors() {
  if ($('connModal').classList.contains('hidden')) return;
  document.querySelectorAll('#connModes button').forEach((b) => b.classList.toggle('active', b.dataset.mode === connMode));
  $('connCustom').classList.toggle('hidden', connMode !== 'mcp');
  $('skillInstallBtn').classList.toggle('hidden', connMode !== 'skill');
  $('pluginInstallBtn').classList.toggle('hidden', connMode !== 'plugin');
  $('connSearch').placeholder = T(connMode === 'skill' ? 'skillSearch' : connMode === 'plugin' ? 'pluginSearch' : 'connSearch');
  document.querySelector('#connTabs [data-ctab=mine]').textContent = T(connMode === 'skill' ? 'skillMine' : connMode === 'plugin' ? 'pluginMine' : 'connMine');
  if (connMode === 'skill') return renderSkills();
  if (connMode === 'plugin') return renderPlugins();
  document.querySelectorAll('#connTabs button').forEach((b) => b.classList.toggle('active', b.dataset.ctab === connTab));
  $('connCats').classList.toggle('hidden', connTab !== 'discover');
  $('connCats').innerHTML = CONN_CATS.filter((c) => c === 'all' || c === 'featured' || connList.some((x) => x.category === c))
    .map((c) => `<button data-cat="${c}" class="${c === connCat ? 'active' : ''}">${esc(T(c === 'all' ? 'connAll' : c === 'featured' ? 'connFeatured' : 'cat_' + c))}</button>`).join('');
  $('connCats').querySelectorAll('button').forEach((b) => (b.onclick = () => ((connCat = b.dataset.cat), renderConnectors())));
  const q = $('connSearch').value.trim().toLowerCase();
  const match = (c) => !q || [c.name, c.nameEn, c.description, c.descriptionEn, c.publisher, c.code].some((v) => (v || '').toLowerCase().includes(q));
  let items;
  if (connTab === 'discover') {
    items = connList.filter((c) => (connCat === 'all' || (connCat === 'featured' ? c.featured : c.category === connCat)) && match(c));
  } else {
    // 已添加：目录里的 + 用户自己配置的（自定义）
    const added = Object.keys(connConfig);
    items = added.map((name) => connList.find((c) => c.code === name) || { code: name, name, custom: true, description: connState(name)?.command || '' }).filter(match);
  }
  const grid = $('connGrid');
  if (connTab === 'discover' && connLoadFailed) {
    grid.innerHTML = `<div class="conn-empty">${esc(T('connLoadFailed'))}<br><br><button class="primary small" id="connRetry">${esc(T('connRetry'))}</button></div>`;
    $('connRetry').onclick = async () => {
      applyConnData(await window.api.connectorList(true));
      renderConnectors();
    };
    return;
  }
  grid.innerHTML = items.length ? '' : `<div class="conn-empty">${esc(T(connTab === 'mine' && !q ? 'connMineEmpty' : 'connEmpty'))}</div>`;
  for (const c of items) {
    const st = connState(c.code);
    const added = !!connConfig[c.code];
    const el = document.createElement('div');
    el.className = 'conn-item';
    const tags = [];
    if (c.custom) tags.push(`<span class="conn-tag">${esc(T('connCustomTag'))}</span>`);
    if (c.scope === 'enterprise') tags.push(`<span class="conn-tag ent" title="${esc(T('connEnterpriseHint'))}">${esc(T('connEnterprise'))}</span>`);
    if (!added && c.authType === 'oauth') tags.push(`<span class="conn-tag">${esc(T('connNeedLogin'))}</span>`);
    if (!added && c.authType === 'secret') tags.push(`<span class="conn-tag">${esc(T('connNeedKey'))}</span>`);
    if (!added && c.transport === 'local') tags.push(`<span class="conn-tag">${esc(T('connLocal'))}</span>`);
    // 右侧只放按钮；状态文字放在名称下方（长的状态文字不会把卡片挤变形）
    let act = '';
    let stateLine = '';
    if (connBusy.has(c.code)) stateLine = `<div class="conn-state"><span class="dot starting"></span>${esc(T('connAdding'))}</div>`;
    else if (!added) act = `<button class="primary conn-plus" title="${esc(T('connAdd'))}">+</button>`;
    else {
      const ready = st?.status === 'ready';
      stateLine = `<div class="conn-state"><span class="dot ${esc(st?.status || 'starting')}"></span>${esc(ready ? T('connAdded') + (st.tools.length ? ` · ${T('mcpTools', { n: st.tools.length })}` : '') : st ? mcpStateText(st) : T('mcpSt_starting'))}</div>`;
      if (st?.status === 'auth') act += `<button class="primary small c-login">${esc(T('mcpLogin'))}</button>`;
      if (st?.status === 'missing' && st.canInstall) act += `<button class="primary small c-inst">${esc(T('mcpOneClick'))}</button>`;
      if (st?.status === 'error') act += `<button class="ghost small c-re">${esc(T('mcpRestart'))}</button>`;
      act += `<button class="ghost small c-rm">${esc(T('connRemove'))}</button>`;
    }
    el.innerHTML = `${c.custom ? connIcon({ name: c.name, color: '#64748B' }) : connIcon(c)}
      <div class="conn-body">
        <div class="conn-name">${esc(cName(c))} ${tags.join('')}</div>
        ${stateLine}
        <div class="conn-desc" title="${esc(cDesc(c))}">${esc(cDesc(c))}</div>
        <div class="conn-meta">${c.publisher ? esc(T('connBy', { who: c.publisher })) : ''}${c.helpUrl ? ` · <a class="c-help">${esc(T('connHelp'))}</a>` : ''}</div>
        ${added && st?.status === 'error' && st.error ? `<div class="err" style="font-size:11px;margin-top:4px;max-height:60px;overflow:auto">${esc(st.error.slice(0, 300))}</div>` : ''}
      </div>
      <div class="conn-act">${act}</div>`;
    el.querySelector('.conn-plus')?.addEventListener('click', () => addConnector(c));
    el.querySelector('.c-login')?.addEventListener('click', async () => ((mcpStatus = await window.api.mcpLogin(c.code)), renderConnectors()));
    el.querySelector('.c-inst')?.addEventListener('click', () => installRuntime(st.missing));
    el.querySelector('.c-re')?.addEventListener('click', async () => ((mcpStatus = await window.api.mcpRestart(c.code)), renderConnectors()));
    el.querySelector('.c-help')?.addEventListener('click', () => window.api.openExternal(c.helpUrl));
    el.querySelector('.c-rm')?.addEventListener('click', async () => {
      if (!(await uiConfirm(T('connRemoveConfirm', { name: cName(c) })))) return;
      const r = await window.api.connectorRemove(c.code);
      mcpStatus = r.status;
      delete connConfig[c.code];
      renderConnectors();
    });
    grid.appendChild(el);
  }
}
async function addConnector(c) {
  connBusy.add(c.code);
  renderConnectors();
  try {
    const r = await window.api.connectorAdd(c.code);
    if (r.ok) connConfig[c.code] = true;
    else if (r.error) showToast(r.error);
    // 连接状态可能在返回前就通过事件更新过了，这里重新取一次最新的，避免被旧状态覆盖
    mcpStatus = (await window.api.mcpGet()).status;
  } finally {
    connBusy.delete(c.code);
    renderConnectors();
  }
}
// ---------- 技能 ----------
async function refreshSkills() {
  skillList = (await window.api.skillsList()).skills || [];
}
function renderSkills() {
  document.querySelectorAll('#connTabs button').forEach((b) => b.classList.toggle('active', b.dataset.ctab === connTab));
  const q = $('connSearch').value.trim().toLowerCase();
  const match = (...vals) => !q || vals.some((v) => (v || '').toLowerCase().includes(q));
  const grid = $('connGrid');
  if (connTab === 'discover') {
    $('connCats').classList.remove('hidden');
    $('connCats').innerHTML = CONN_CATS.filter((c) => c === 'all' || c === 'featured' || skillCatalog.some((x) => x.category === c))
      .map((c) => `<button data-cat="${c}" class="${c === connCat ? 'active' : ''}">${esc(T(c === 'all' ? 'connAll' : c === 'featured' ? 'connFeatured' : 'cat_' + c))}</button>`).join('');
    $('connCats').querySelectorAll('button').forEach((b) => (b.onclick = () => ((connCat = b.dataset.cat), renderConnectors())));
    if (connLoadFailed) {
      grid.innerHTML = `<div class="conn-empty">${esc(T('connLoadFailed'))}</div>`;
      return;
    }
    const items = skillCatalog.filter((c) => (connCat === 'all' || (connCat === 'featured' ? c.featured : c.category === connCat)) && match(c.name, c.nameEn, c.description, c.descriptionEn, c.publisher));
    grid.innerHTML = items.length ? '' : `<div class="conn-empty">${esc(T('connEmpty'))}</div>`;
    for (const c of items) {
      const installed = skillList.some((s) => s.origin && s.origin === c.url);
      const el = document.createElement('div');
      el.className = 'conn-item';
      const act = skillBusy.has(c.url) ? '' : installed ? '' : `<button class="primary conn-plus" title="${esc(T('connAdd'))}">+</button>`;
      el.innerHTML = `${connIcon(c)}
        <div class="conn-body">
          <div class="conn-name">${esc(cName(c))} ${installed ? `<span class="conn-tag ok">${esc(T('skillInstalledTag'))}</span>` : ''}</div>
          ${skillBusy.has(c.url) ? `<div class="conn-state"><span class="dot starting"></span>${esc(T('skillDownloading'))}</div>` : ''}
          <div class="conn-desc" title="${esc(cDesc(c))}">${esc(cDesc(c))}</div>
          <div class="conn-meta">${c.publisher ? esc(T('connBy', { who: c.publisher })) : ''}${c.helpUrl ? ` · <a class="c-help">${esc(T('connHelp'))}</a>` : ''}</div>
        </div>
        <div class="conn-act">${act}</div>`;
      el.querySelector('.conn-plus')?.addEventListener('click', () => installSkill(c.url));
      el.querySelector('.c-help')?.addEventListener('click', () => window.api.openExternal(c.helpUrl));
      grid.appendChild(el);
    }
    return;
  }
  // 已安装
  $('connCats').classList.add('hidden');
  const items = skillList.filter((s) => match(s.name, s.title, s.description));
  grid.innerHTML = items.length ? '' : `<div class="conn-empty">${esc(T(q ? 'connEmpty' : 'skillMineEmpty'))}</div>`;
  for (const s of items) {
    const cat = skillCatalog.find((c) => c.url === s.origin);
    const el = document.createElement('div');
    el.className = 'conn-item';
    el.innerHTML = `${connIcon(cat ? { ...cat, name: s.title } : { name: s.title, color: '#64748B' })}
      <div class="conn-body">
        <div class="conn-name">${esc(s.title)} <span class="conn-tag">${esc(s.source === 'plugin' ? T('skillFromPlugin', { name: s.plugin || '' }) : T(s.source === 'shuttle' ? 'skillSourceShuttle' : 'skillSourceExternal'))}</span>${s.enabled ? '' : ` <span class="conn-tag">${esc(T('skillDisabled'))}</span>`}</div>
        <div class="conn-desc" title="${esc(s.description)}">${esc(s.description)}</div>
        <div class="conn-meta"><a class="c-open">${esc(T('skillOpen'))}</a></div>
      </div>
      <div class="conn-act">
        <button class="ghost small s-tg">${esc(T(s.enabled ? 'skillDisable' : 'skillEnable'))}</button>
        ${s.source === 'shuttle' ? `<button class="ghost small s-rm">${esc(T('skillRemove'))}</button>` : ''}
      </div>`;
    el.querySelector('.c-open').onclick = () => window.api.skillsOpen(s.name);
    el.querySelector('.s-tg').onclick = async () => {
      skillList = (await window.api.skillsToggle(s.name, !s.enabled)).skills;
      renderConnectors();
    };
    el.querySelector('.s-rm')?.addEventListener('click', async () => {
      if (!(await uiConfirm(T('skillRemoveConfirm', { name: s.title })))) return;
      skillList = (await window.api.skillsRemove(s.name)).skills;
      renderConnectors();
    });
    grid.appendChild(el);
  }
}
async function installSkill(source) {
  skillBusy.add(source);
  renderConnectors();
  try {
    const r = await window.api.skillsInstall(source);
    if (r.ok) {
      skillList = r.skills;
      showToast(T('skillInstalled', { names: r.names.join('、') }), 'ok');
    } else showToast(T('skillInstallFail', { msg: r.error }));
    return r;
  } finally {
    skillBusy.delete(source);
    renderConnectors();
  }
}
document.querySelectorAll('#connModes button').forEach((b) => (b.onclick = async () => {
  connMode = b.dataset.mode;
  connTab = 'discover';
  connCat = 'all';
  if (connMode === 'skill') await refreshSkills();
  if (connMode === 'plugin') await refreshPlugins();
  renderConnectors();
}));
$('skillInstallBtn').onclick = () => {
  $('skillSource').value = '';
  $('skillMsg').textContent = '';
  $('skillModal').classList.remove('hidden');
  setTimeout(() => $('skillSource').focus(), 50);
};
$('skillCancel').onclick = () => $('skillModal').classList.add('hidden');
$('skillPick').onclick = async () => {
  const dir = await window.api.skillsPickLocal();
  if (dir) $('skillSource').value = dir;
};
$('skillGo').onclick = async () => {
  const src = $('skillSource').value.trim();
  if (!src) return;
  $('skillGo').disabled = true;
  $('skillMsg').className = 'form-msg';
  $('skillMsg').textContent = T('skillDownloading');
  const r = await installSkill(src);
  $('skillGo').disabled = false;
  if (r?.ok) {
    $('skillModal').classList.add('hidden');
    connTab = 'mine';
    renderConnectors();
  } else {
    $('skillMsg').className = 'form-msg err';
    $('skillMsg').textContent = T('skillInstallFail', { msg: r?.error || '' });
  }
};

// ---------- 插件 ----------
let pluginList = [];
let pluginMarket = [];
let pluginMarketFailed = false;
const pluginBusy = new Set();
async function refreshPlugins() {
  const [mine, market] = await Promise.all([window.api.pluginsList(), window.api.pluginsMarket()]);
  pluginList = mine.plugins || [];
  pluginMarket = market.plugins || [];
  pluginMarketFailed = !!market.loadFailed;
}
const plName = (p) => (lang() === 'en' && p.displayNameEn) || p.displayName || p.name;
const plDesc = (p) => (lang() === 'en' && p.descriptionEn) || p.description || '';
// 插件里有什么：连接器 / 技能 / 命令 / 自动检查
function pluginParts(p) {
  const out = [];
  if (p.mcp?.length) out.push(T('pluginPartMcp', { n: p.mcp.length }));
  if (p.skills?.length) out.push(T('pluginPartSkill', { n: p.skills.length }));
  if (p.commands?.length) out.push(p.commands.map((c) => '/' + c.name).join(' '));
  if (p.hooks) out.push(T('pluginPartHook'));
  if (p.instructions) out.push(T('pluginPartInstr'));
  return out;
}
// 插件是不是真的在起作用：连接器的状态（实时，跟着 mcp-status 更新）+ 自动检查要用的命令在不在
function pluginHealth(p) {
  if (!p.enabled) return null;
  const sts = (p.mcp || []).map((n) => mcpStatus.find((s) => s.name === n)).filter(Boolean);
  const miss = sts.find((s) => s.status === 'missing' || s.status === 'installing') || (p.hooksMissing || [])[0];
  if (miss) {
    const rt = miss.missing || miss.runtime;
    const busy = miss.status === 'installing' || (installProgress[rt] && !['done', 'error'].includes(installProgress[rt].phase));
    return { cls: 'warn', text: busy ? T('pluginInstallingRt', { runtime: miss.runtimeName }) : T('pluginNeedRt', { runtime: miss.runtimeName }), install: !busy && miss.canInstall ? rt : null };
  }
  const bad = sts.find((s) => s.status === 'error');
  if (bad) return { cls: 'err', text: T('pluginMcpError', { msg: String(bad.error || '').split('\n')[0].slice(0, 120) }), retry: bad.name };
  if (sts.some((s) => s.status === 'starting')) return { cls: 'starting', text: T('pluginStarting') };
  if (sts.length < (p.mcp || []).length) return { cls: 'starting', text: T('pluginStarting') };
  return { cls: 'ok', text: T('pluginRunning') };
}
function renderPlugins() {
  document.querySelectorAll('#connTabs button').forEach((b) => b.classList.toggle('active', b.dataset.ctab === connTab));
  $('connCats').classList.add('hidden');
  const q = $('connSearch').value.trim().toLowerCase();
  const match = (...vals) => !q || vals.some((v) => (v || '').toLowerCase().includes(q));
  const grid = $('connGrid');
  if (connTab === 'discover') {
    if (pluginMarketFailed && !pluginMarket.length) {
      grid.innerHTML = `<div class="conn-empty">${esc(T('connLoadFailed'))}</div>`;
      return;
    }
    const items = pluginMarket.filter((p) => match(p.name, p.displayName, p.displayNameEn, p.description, p.descriptionEn, p.author));
    grid.innerHTML = items.length ? '' : `<div class="conn-empty">${esc(T('connEmpty'))}</div>`;
    for (const p of items) {
      const mine = pluginList.find((x) => x.name === p.name);
      const canUpdate = mine && p.version && mine.version && p.version !== mine.version;
      const el = document.createElement('div');
      el.className = 'conn-item';
      const busy = pluginBusy.has(p.source);
      el.innerHTML = `${connIcon({ ...p, name: plName(p) })}
        <div class="conn-body">
          <div class="conn-name">${esc(plName(p))} ${mine ? `<span class="conn-tag ok">${esc(T('skillInstalledTag'))}</span>` : ''}</div>
          ${busy ? `<div class="conn-state"><span class="dot starting"></span>${esc(T('skillDownloading'))}</div>` : ''}
          <div class="conn-desc" title="${esc(plDesc(p))}">${esc(plDesc(p))}</div>
          <div class="conn-meta">${p.author ? esc(T('connBy', { who: p.author })) : ''}${p.version ? ' · v' + esc(p.version) : ''}</div>
        </div>
        <div class="conn-act">${busy ? '' : !mine ? `<button class="primary conn-plus" title="${esc(T('connAdd'))}">+</button>` : canUpdate ? `<button class="ghost small p-up">${esc(T('pluginUpdate'))}</button>` : ''}</div>`;
      el.querySelector('.conn-plus')?.addEventListener('click', () => startPluginInstall(p.source));
      el.querySelector('.p-up')?.addEventListener('click', () => startPluginInstall(p.source));
      grid.appendChild(el);
    }
    return;
  }
  const items = pluginList.filter((p) => match(p.name, plName(p), p.description));
  grid.innerHTML = items.length ? '' : `<div class="conn-empty">${esc(T(q ? 'connEmpty' : 'pluginMineEmpty'))}</div>`;
  for (const p of items) {
    const m = pluginMarket.find((x) => x.name === p.name);
    const el = document.createElement('div');
    el.className = 'conn-item';
    el.innerHTML = `${connIcon(m ? { ...m, name: plName(p) } : { name: plName(p), color: '#7C3AED' })}
      <div class="conn-body">
        <div class="conn-name">${esc(plName(p))}${p.version ? ` <span class="conn-tag">v${esc(p.version)}</span>` : ''}${p.enabled ? '' : ` <span class="conn-tag">${esc(T('skillDisabled'))}</span>`}</div>
        ${(() => {
          const h = pluginHealth(p);
          if (!h) return '';
          return `<div class="conn-state"><span class="dot ${h.cls === 'ok' ? 'ready' : h.cls === 'err' ? 'error' : h.cls === 'warn' ? 'missing' : 'starting'}"></span>${esc(h.text)}${h.install ? ` <a class="p-rt" data-rt="${esc(h.install)}">${esc(T('mcpOneClick'))}</a>` : ''}${h.retry ? ` <a class="p-retry" data-n="${esc(h.retry)}">${esc(T('pluginRetry'))}</a>` : ''}</div>`;
        })()}
        <div class="conn-desc" title="${esc(plDesc(p))}">${esc(plDesc(p))}</div>
        <div class="conn-meta">${esc(pluginParts(p).join(' · '))}</div>
        <div class="conn-meta">${p.origin ? `<a class="p-up">${esc(T('pluginUpdate'))}</a> · ` : ''}<a class="c-open">${esc(T('skillOpen'))}</a></div>
      </div>
      <div class="conn-act">
        <button class="ghost small s-tg">${esc(T(p.enabled ? 'skillDisable' : 'skillEnable'))}</button>
        <button class="ghost small s-rm">${esc(T('skillRemove'))}</button>
      </div>`;
    el.querySelector('.c-open').onclick = () => window.api.pluginsOpen(p.name);
    el.querySelector('.p-rt')?.addEventListener('click', (e) => installRuntime(e.target.dataset.rt));
    el.querySelector('.p-retry')?.addEventListener('click', async (e) => {
      mcpStatus = await window.api.mcpRestart(e.target.dataset.n);
      renderConnectors();
    });
    el.querySelector('.p-up')?.addEventListener('click', () => startPluginInstall(p.origin));
    el.querySelector('.s-tg').onclick = async () => {
      const r = await window.api.pluginsToggle(p.name, !p.enabled);
      if (r.ok === false) showToast(r.error);
      else pluginList = r.plugins;
      refreshSkills();
      renderConnectors();
    };
    el.querySelector('.s-rm').onclick = async () => {
      if (!(await uiConfirm(T('pluginRemoveConfirm', { name: plName(p) })))) return;
      const r = await window.api.pluginsRemove(p.name);
      if (r.ok === false) showToast(r.error);
      else pluginList = r.plugins;
      refreshSkills();
      renderConnectors();
    };
    grid.appendChild(el);
  }
}
// 安装 / 更新：先下载读清单，把「里面有什么、会在电脑上运行哪些命令」给用户看，确认后才装
let pluginPending = null; // { id }
function pluginModalReset() {
  if (pluginPending) window.api.pluginsCancel(pluginPending.id);
  pluginPending = null;
  $('pluginStep1').classList.remove('hidden');
  $('pluginStep2').classList.add('hidden');
  $('pluginPick').classList.remove('hidden');
  $('pluginGo').textContent = T('pluginNext');
  $('pluginGo').disabled = false;
  $('pluginMsg').className = 'form-msg';
  $('pluginMsg').textContent = '';
}
function startPluginInstall(source) {
  pluginModalReset();
  $('pluginSource').value = source || '';
  $('pluginModal').classList.remove('hidden');
  if (source) $('pluginGo').click();
  else setTimeout(() => $('pluginSource').focus(), 50);
}
function showPluginReview(r) {
  const p = r.plugin;
  const parts = pluginParts(p);
  const runs = r.run || [];
  $('pluginStep1').classList.add('hidden');
  $('pluginPick').classList.add('hidden');
  const box = $('pluginStep2');
  box.classList.remove('hidden');
  box.innerHTML = `<h3>${esc(T(r.update ? 'pluginReviewUpdate' : 'pluginReviewTitle', { name: plName(p) }))}</h3>
    <p class="hint">${esc(plDesc(p))}</p>
    <div class="plugin-kv">${p.author ? `<div><b>${esc(T('pluginAuthor'))}</b>${esc(p.author)}</div>` : ''}${p.version ? `<div><b>${esc(T('pluginVersion'))}</b>${esc(p.version)}</div>` : ''}
    <div><b>${esc(T('pluginContains'))}</b>${esc(parts.join(' · ') || T('pluginNothing'))}</div></div>
    ${runs.length ? `<div class="plugin-run"><div class="plugin-run-t">${esc(T('pluginWillRun'))}</div>${runs.map((x) => `<code>${esc(x.line)}</code>`).join('')}<div class="hint">${esc(T('pluginTrustHint'))}</div></div>` : ''}
    ${p.warnings?.length ? `<div class="hint">${esc(T('pluginUnsupported', { what: p.warnings.join(', ') }))}</div>` : ''}`;
  $('pluginGo').textContent = T(r.update ? 'pluginUpdate' : 'skillInstallBtn');
  $('pluginMsg').textContent = '';
}
$('pluginInstallBtn').onclick = () => startPluginInstall('');
$('pluginCancel').onclick = () => {
  pluginModalReset();
  $('pluginModal').classList.add('hidden');
};
$('pluginPick').onclick = async () => {
  const dir = await window.api.pluginsPickLocal();
  if (dir) $('pluginSource').value = dir;
};
$('pluginGo').onclick = async () => {
  const go = $('pluginGo');
  if (go.disabled) return;
  go.disabled = true;
  try {
    if (!pluginPending) {
      const src = $('pluginSource').value.trim();
      if (!src) return;
      $('pluginMsg').className = 'form-msg';
      $('pluginMsg').textContent = T('skillDownloading');
      pluginBusy.add(src);
      renderConnectors();
      const r = await window.api.pluginsPrepare(src).finally(() => (pluginBusy.delete(src), renderConnectors()));
      if ($('pluginModal').classList.contains('hidden')) return r.ok && window.api.pluginsCancel(r.id);
      if (!r.ok) {
        $('pluginMsg').className = 'form-msg err';
        $('pluginMsg').textContent = T('pluginInstallFail', { msg: r.error || '' });
        return;
      }
      pluginPending = { id: r.id };
      showPluginReview(r);
      return;
    }
    const r = await window.api.pluginsInstall(pluginPending.id);
    pluginPending = null;
    if (!r.ok) {
      $('pluginMsg').className = 'form-msg err';
      $('pluginMsg').textContent = T('pluginInstallFail', { msg: r.error || '' });
      return;
    }
    pluginList = r.plugins;
    $('pluginModal').classList.add('hidden');
    pluginModalReset();
    showToast(T('pluginInstalled', { name: plName(pluginList.find((x) => x.name === r.name) || { name: r.name }) }), 'ok');
    refreshSkills();
    connMode = 'plugin';
    connTab = 'mine';
    renderConnectors();
  } finally {
    go.disabled = false;
  }
};

$('mcpOpenConn').onclick = () => {
  $('settingsModal').classList.add('hidden');
  connMode = 'mcp';
  openConnectors('discover');
};
$('connBtn').onclick = () => openConnectors('discover');
$('connClose').onclick = () => $('connModal').classList.add('hidden');
$('connSearch').oninput = () => renderConnectors();
$('connCustom').onclick = () => {
  $('connModal').classList.add('hidden');
  openSettings('mcp');
};
document.querySelectorAll('#connTabs button').forEach((b) => (b.onclick = () => ((connTab = b.dataset.ctab), renderConnectors())));

function showPatchBanner(evt) {
  $('patchBanner')?.remove();
  const el = document.createElement('div');
  el.id = 'patchBanner';
  el.className = 'banner info';
  el.innerHTML = `<div class="bt"><b>${esc(T('updateReadyBanner', { v: evt.version }))}</b>${esc(((lang() === 'en' ? evt.notesEn : evt.notes) || '').split('\n')[0])}</div>
    <button class="r">${esc(T('restartNow'))}</button><button class="x">${esc(T('dismiss'))}</button>`;
  el.querySelector('.r').onclick = restartToUpdate;
  el.querySelector('.x').onclick = () => el.remove();
  $('banners').prepend(el);
}

async function init() {
  settings = await window.api.getSettings();
  window.api.mcpGet().then((r) => {
    mcpStatus = r.status;
    renderMcpBanners();
  });
  applyI18n();
  renderModelSel();
  renderWorkspace();
  $('approvalSel').value = settings.approval;
  markApproval();
  applyAppearance();
  clearLog();
  setTimeout(() => loadExperts(), 6000); // 主进程启动 5 秒后检测外援，这里稍后再取
  // 一进来先检查登录状态：已登录直接进入，否则显示登录 / 注册页
  const status = await window.api.authStatus();
  document.body.classList.remove('booting');
  if (status.user) enterApp(status.user);
  else {
    showAuth('login');
    if (status.error && status.error !== 'unauthorized') $('loginError').textContent = T('err_' + status.error);
  }
}
init();

// ---------- 语音输入：点麦克风开始 / 结束，或在输入框里按住 Option（Alt）说话 ----------
// 用 AudioContext 采集 PCM（MediaRecorder 只能录 webm，腾讯云不支持），停止后编码成 16k WAV 发给后端识别。
{
  const MAX_SEC = 60;
  let rec = null; // { stream, ctx, node, chunks, started, timer }
  let busy = false; // 识别中
  const btn = $('micBtn');
  const setUi = (state, sec) => {
    btn.classList.toggle('recording', state === 'rec');
    btn.classList.toggle('busy', state === 'busy');
    $('micTime').classList.toggle('hidden', state !== 'rec');
    if (state === 'rec') $('micTime').textContent = `0:${String(sec || 0).padStart(2, '0')}`;
  };
  async function start() {
    if (rec || busy) return;
    if (!(await window.api.micRequest())) return showToast(T('voiceNoMic'));
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (e) {
      return showToast(T(/NotFound|DevicesNotFound/.test(e.name) ? 'voiceNoDevice' : 'voiceNoMic'));
    }
    const ctx = new AudioContext();
    const src = ctx.createMediaStreamSource(stream);
    const node = ctx.createScriptProcessor(4096, 1, 1);
    const chunks = [];
    node.onaudioprocess = (e) => chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
    src.connect(node);
    node.connect(ctx.destination);
    rec = { stream, ctx, node, chunks, started: Date.now() };
    setUi('rec', 0);
    rec.timer = setInterval(() => {
      const sec = Math.floor((Date.now() - rec.started) / 1000);
      setUi('rec', sec);
      if (sec >= MAX_SEC) stop();
    }, 250);
  }
  // 不识别、直接丢掉（误触：按住 Option / Alt 时又按了别的键、切走了窗口）
  function cancel() {
    if (!rec) return;
    const r = rec;
    rec = null;
    clearInterval(r.timer);
    try {
      r.node.disconnect();
      r.stream.getTracks().forEach((t) => t.stop());
      r.ctx.close();
    } catch {}
    setUi('idle');
  }
  async function stop() {
    if (!rec) return;
    const r = rec;
    rec = null;
    clearInterval(r.timer);
    r.node.disconnect();
    r.stream.getTracks().forEach((t) => t.stop());
    const rate = r.ctx.sampleRate;
    r.ctx.close();
    const samples = r.chunks.reduce((n, c) => n + c.length, 0);
    if (samples < rate * 0.5) {
      setUi('idle');
      return showToast(T('voiceTooShort'));
    }
    busy = true;
    setUi('busy');
    try {
      const wav = window.ShuttleVoice.toWav16k(r.chunks, rate);
      const res = await window.api.call('POST', '/aidesk/asr', { audio: window.ShuttleVoice.bytesToBase64(wav) });
      // api:call 返回 { ok, error, data }
      const text = res && res.ok ? String(res.data.text || '').trim() : '';
      if (res && res.error === 'too_many_requests') showToast(T('voiceBusy'));
      else if (!res || !res.ok) showToast(T('voiceFail', { msg: (res && res.error) || '' }));
      else if (!text) showToast(T('voiceEmpty'));
      else {
        const inp = $('input');
        inp.value = inp.value ? inp.value.replace(/\s*$/, '') + (/[\s，。！？,.!?]$/.test(inp.value) ? '' : ' ') + text : text;
        inp.dispatchEvent(new Event('input'));
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
      }
    } catch (e) {
      showToast(T('voiceFail', { msg: e.message }));
    } finally {
      busy = false;
      setUi('idle');
    }
  }
  btn.onclick = () => (rec ? stop() : start());
  // 点麦克风不抢输入框的焦点：不然识别失败后焦点留在按钮上，之后按回车 / 空格又会打开麦克风
  btn.addEventListener('mousedown', (e) => e.preventDefault());
  // 按住 Option / Alt 0.6 秒开始录音，松开结束。只在输入框里、单独按 Option / Alt 时生效；
  // 按住期间按了别的键（Option+方向键、Alt+Tab 切窗口）、点了鼠标、窗口失去焦点，都算误触：不录 / 录了也丢掉
  let holdTimer = null;
  let holding = false;
  const abortHold = () => {
    clearTimeout(holdTimer);
    holdTimer = null;
    if (holding) {
      holding = false;
      cancel();
    }
  };
  $('input').addEventListener('keydown', (e) => {
    if (e.key !== 'Alt' || e.repeat || e.ctrlKey || e.metaKey || e.shiftKey || rec || busy) return;
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => {
      holdTimer = null;
      if (!document.hasFocus() || document.activeElement !== $('input')) return;
      holding = true;
      start().then(() => !holding && cancel()); // 申请麦克风期间已经松开 / 误触：丢掉
    }, 600);
  });
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Alt' && (holdTimer || holding)) abortHold();
    },
    true
  );
  window.addEventListener('mousedown', () => (holdTimer || holding) && abortHold(), true);
  window.addEventListener('blur', abortHold);
  document.addEventListener('visibilitychange', () => document.hidden && abortHold());
  window.addEventListener('keyup', (e) => {
    if (e.key !== 'Alt') return;
    clearTimeout(holdTimer);
    holdTimer = null;
    if (holding) {
      holding = false;
      stop();
    }
  });
}

// ---------- 设置 → 定时任务 ----------
{
  const WD = () => (lang() === 'en' ? ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] : ['一', '二', '三', '四', '五', '六', '日']);
  let editingId = null;
  const fmtAt = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  function syncFormFields() {
    const t = $('sfType').value;
    const show = (cls, on) => document.querySelector('#schedForm .' + cls).classList.toggle('hidden', !on);
    show('sf-week', t === 'weekly');
    show('sf-day', t === 'monthly');
    show('sf-time', t === 'daily' || t === 'weekly' || t === 'monthly');
    show('sf-minutes', t === 'interval');
    show('sf-at', t === 'once');
  }
  function openForm(item) {
    editingId = item ? item.id : null;
    const r = item ? item.rule : { type: 'daily', time: '09:00' };
    $('sfTitle').value = item ? item.title : '';
    $('sfPrompt').value = item ? item.prompt : '';
    $('sfType').value = r.type;
    $('sfTime').value = r.time || '09:00';
    $('sfDay').value = r.day || 1;
    $('sfMinutes').value = r.minutes || 60;
    const tomorrow = new Date(Date.now() + 86400000);
    const p = (n) => String(n).padStart(2, '0');
    $('sfAt').value = r.at || `${tomorrow.getFullYear()}-${p(tomorrow.getMonth() + 1)}-${p(tomorrow.getDate())}T09:00`;
    $('sfWeek').innerHTML = WD().map((w, i) => `<button type="button" data-d="${i + 1}" class="${(r.weekdays || [1, 2, 3, 4, 5]).includes(i + 1) ? 'on' : ''}">${esc(w)}</button>`).join('');
    $('sfWeek').querySelectorAll('button').forEach((b) => (b.onclick = () => b.classList.toggle('on')));
    $('sfWs').textContent = (item && item.workspace) || settings.workspace || '';
    $('sfMsg').textContent = '';
    syncFormFields();
    $('schedForm').classList.remove('hidden');
    $('sfTitle').focus();
  }
  $('sfType').onchange = syncFormFields;
  $('schedAdd').onclick = () => openForm(null);
  // 和 AI 一起建：开一个新对话，让 AI 用选项卡片问清楚做什么、多久一次、几点，再帮你建好
  $('schedAddAi').onclick = async () => {
    await closeSettings();
    $('newBtn').click();
    setTimeout(() => {
      $('input').value = T('schedAiPrompt');
      submit();
    }, 300);
  };
  $('aboutSupport').onclick = () => switchTab('feedback');
  // 一键示例：填好表单，用户看一眼点保存就行
  const tpls = () => [
    { key: 'schedTplNews', rule: { type: 'daily', time: '09:00' } },
    { key: 'schedTplWeekly', rule: { type: 'weekly', time: '17:00', weekdays: [5] } },
    { key: 'schedTplBackup', rule: { type: 'daily', time: '21:00' } },
  ];
  function renderSchedTpls() {
    $('schedTpls').innerHTML = tpls().map((t, i) => `<button type="button" class="chip" data-i="${i}">${esc(T(t.key))}</button>`).join('');
    $('schedTpls').querySelectorAll('button').forEach((b) => (b.onclick = () => {
      const t = tpls()[b.dataset.i];
      openForm({ title: T(t.key), prompt: T(t.key + 'P'), rule: t.rule });
      editingId = null;
    }));
  }
  renderSchedTpls();
  window.addEventListener('shuttle:lang', renderSchedTpls);
  $('sfCancel').onclick = () => $('schedForm').classList.add('hidden');
  $('sfSave').onclick = async () => {
    const type = $('sfType').value;
    const rule = { type };
    if (type === 'daily' || type === 'weekly' || type === 'monthly') rule.time = $('sfTime').value;
    if (type === 'weekly') rule.weekdays = [...$('sfWeek').querySelectorAll('button.on')].map((b) => Number(b.dataset.d));
    if (type === 'monthly') rule.day = Number($('sfDay').value);
    if (type === 'interval') rule.minutes = Number($('sfMinutes').value);
    if (type === 'once') rule.at = $('sfAt').value;
    const r = await window.api.schedulesSave({ id: editingId || undefined, title: $('sfTitle').value, prompt: $('sfPrompt').value, rule, workspace: $('sfWs').textContent || undefined });
    if (!r.ok) return formMsg('sfMsg', false, r.error);
    $('schedForm').classList.add('hidden');
    loadSchedules();
  };
  window.loadSchedules = async function loadSchedules() {
    const all = await window.api.schedulesList();
    const box = $('schedList');
    // 搜索（标题和要做的事）+ 隐藏已结束的（一次性任务跑完了、不会再执行）
    const q = $('schedSearch').value.trim().toLowerCase();
    const hideDone = $('schedHideDone').checked;
    const list = all.filter((it) => (!q || `${it.title}\n${it.prompt}`.toLowerCase().includes(q)) && !(hideDone && !it.nextAt && it.lastRunAt));
    box.innerHTML = list.length ? '' : `<div class="hint sched-empty">${esc(T(all.length ? 'schedNoMatch' : 'schedEmpty'))}</div>`;
    if (!list.length) return;
    const group = document.createElement('div');
    group.className = 'set-group';
    for (const it of list) {
      const row = document.createElement('div');
      row.className = 'set-row sched-row' + (it.enabled === false ? ' off' : '');
      const last = it.lastRunAt ? T('schedLastAt', { at: fmtAt(it.lastRunAt) }) + ' · ' + T('schedLast_' + (it.lastStatus || 'ok')) : '';
      row.innerHTML = `<div class="sched-info"><b>${esc(it.title)}</b><div class="hint">${esc(it.describe)}${it.nextAt ? ' · ' + esc(T('schedNextAt', { at: fmtAt(it.nextAt) })) : ''}</div>
          <div class="hint sched-prompt">${esc(it.prompt)}</div>${last ? `<div class="hint">${esc(last)}${it.lastConvId ? ` · <a class="s-open">${esc(T('schedOpenLast'))}</a>` : ''}</div>` : ''}</div>
        <div class="sched-acts"><input type="checkbox" class="s-on" ${it.enabled === false ? '' : 'checked'} />
          <button class="ghost small s-run">${esc(T('schedRunNow'))}</button><button class="ghost small s-edit">${esc(T('schedEdit'))}</button><button class="ghost small danger s-del">${esc(T('schedDelete'))}</button></div>`;
      row.querySelector('.s-on').onchange = async (e) => {
        await window.api.schedulesSave({ id: it.id, enabled: e.target.checked });
        loadSchedules();
      };
      row.querySelector('.s-run').onclick = async () => {
        const r = await window.api.schedulesRun(it.id);
        if (!r.ok) return showToast(r.error);
        showToast(T('schedStarted', { title: it.title }), 'info');
      };
      row.querySelector('.s-edit').onclick = () => openForm(it);
      row.querySelector('.s-del').onclick = async () => {
        if (!(await uiConfirm(T('schedDeleteConfirm', { title: it.title })))) return;
        await window.api.schedulesDelete(it.id);
        loadSchedules();
      };
      const open = row.querySelector('.s-open');
      if (open) open.onclick = () => {
        $('settingsModal').classList.add('hidden');
        openConv(it.lastConvId);
      };
      group.appendChild(row);
    }
    box.appendChild(group);
  };
}

$('schedSearch').oninput = () => window.loadSchedules?.();
$('schedHideDone').onchange = () => window.loadSchedules?.();
// 设置 → 行为：快捷提问小窗、截图提问的快捷键（可以改）和「试一下」
const IS_MAC = navigator.platform.startsWith('Mac');
function prettyKey(acc) {
  const map = IS_MAC ? { CommandOrControl: '⌘', Command: '⌘', Cmd: '⌘', Control: '⌃', Ctrl: '⌃', Shift: '⇧', Alt: '⌥', Option: '⌥' } : { CommandOrControl: 'Ctrl', Control: 'Ctrl', Ctrl: 'Ctrl', Shift: 'Shift', Alt: 'Alt', Super: 'Win' };
  return String(acc || '').split('+').map((k) => map[k] || k).join(IS_MAC ? ' ' : ' + ');
}
function paintShortcuts(st) {
  if (!st) return;
  for (const [w, kbd] of [['quick', 'quickKbd'], ['shot', 'shotKbd']]) {
    $(kbd).textContent = prettyKey(st[w + 'Key']) + (st[w] ? '' : ' · ' + T('shortcutTaken'));
    $(kbd).classList.toggle('kbd-taken', !st[w]);
  }
  // 全局快捷键被别的软件占用了：按钮提示里也标出来（不然用户按了没反应也不知道为什么）
  $('shotBtn').title = T('screenshotBtn') + (st.shot ? ' · ' + prettyKey(st.shotKey) : ' · ' + T('shortcutTaken'));
}
window.api.shortcutsStatus?.().then(paintShortcuts).catch(() => {});
// 录新的快捷键：按下组合键就保存；Esc 取消，Backspace / Delete 恢复默认
const KEY_NAMES = { Space: 'Space', Enter: 'Enter', Tab: 'Tab', Backquote: '`', Minus: '-', Equal: '=', Comma: ',', Period: '.', Slash: '/', Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']', Backslash: '\\', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right' };
function recordShortcut(which) {
  const kbd = $(which === 'shot' ? 'shotKbd' : 'quickKbd');
  kbd.textContent = T('shortcutPress');
  kbd.classList.add('kbd-rec');
  const done = async (acc) => {
    window.removeEventListener('keydown', onKey, true);
    kbd.classList.remove('kbd-rec');
    if (acc !== null) {
      const r = await window.api.setShortcut(which, acc);
      if (!r.ok) showToast(T('shortcutTakenTry'), 'error');
    }
    paintShortcuts(await window.api.shortcutsStatus());
  };
  const onKey = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') return done(null);
    if ((e.key === 'Backspace' || e.key === 'Delete') && !e.metaKey && !e.ctrlKey && !e.altKey) return done('');
    if (['Meta', 'Control', 'Shift', 'Alt'].includes(e.key)) return; // 还在按修饰键
    const code = e.code;
    const key = /^Key[A-Z]$/.test(code) ? code.slice(3) : /^Digit\d$/.test(code) ? code.slice(5) : /^F\d{1,2}$/.test(code) ? code : KEY_NAMES[code];
    if (!key) return;
    const mods = [];
    if (e.metaKey) mods.push(IS_MAC ? 'Command' : 'Super');
    if (e.ctrlKey) mods.push('Control');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    // 至少一个 Cmd / Ctrl / Alt（单独按字母会把正常打字也拦掉）；F 键可以单独用
    if (!/^F\d/.test(key) && !mods.some((m) => m !== 'Shift')) {
      kbd.textContent = T('shortcutNeedMod');
      return;
    }
    done([...mods, key].join('+'));
  };
  window.addEventListener('keydown', onKey, true);
}
$('quickKeyEdit').onclick = () => recordShortcut('quick');
$('shotKeyEdit').onclick = () => recordShortcut('shot');
$('quickTry').onclick = () => {
  $('settingsModal').classList.add('hidden');
  window.api.quickToggle();
};

// ---------- 截图提问：快捷键 Cmd/Ctrl+Shift+X 或输入框旁的按钮，框选后加进附件 ----------
// dataURL 转成 File 走原来的图片附件逻辑（压缩、数量限制）。CSP 不允许 fetch(data:)，手动解码
function addImageDataUrl(dataUrl) {
  const m = /^data:([^;]+);base64,(.*)$/.exec(dataUrl || '');
  if (!m) return;
  const bin = atob(m[2]);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  addImageFiles([new File([bytes], 'screenshot.png', { type: m[1] })]);
}
function showScreenPermission() {
  // macOS 没有「屏幕录制」权限：给一个能直接打开系统设置的提示
  let box = $('toasts');
  if (!box) {
    box = document.createElement('div');
    box.id = 'toasts';
    document.body.appendChild(box);
  }
  const d = document.createElement('div');
  d.className = 'toast error toast-action';
  d.innerHTML = `<span>${esc(T('screenshotDenied'))}</span><button type="button">${esc(T('screenshotOpenSettings'))}</button>`;
  d.querySelector('button').onclick = () => {
    window.api.captureOpenSettings();
    d.remove();
  };
  box.appendChild(d);
  setTimeout(() => d.remove(), 12000);
}
$('shotBtn').onclick = () => window.api.captureStart();
$('shotBtn').title = T('screenshotBtn') + (navigator.platform.startsWith('Mac') ? '（⌘⇧X）' : '（Ctrl+Shift+X）');

// ---------- 让图片动起来：图 → 几秒视频，可以存成 GIF 动图或实况照片 ----------
// 入口：对话里图片的「动起来」按钮 / 右键菜单、画布里图片版本的「做成动图」。生成前显示要扣多少额度
const anim = { src: '', dur: 3, fmt: 'gif', info: null, busy: false, rid: '', open: false };
function animEl() {
  let m = $('animModal');
  if (m) return m;
  m = document.createElement('div');
  m.className = 'modal hidden';
  m.id = 'animModal';
  m.innerHTML = `<div class="card anim-card">
    <h3>${esc(T('animTitle'))}</h3>
    <div class="anim-body" id="animBody">
      <div class="anim-src"><img id="animSrc" alt="" /></div>
      <div class="anim-form">
        <label class="anim-l">${esc(T('animHow'))}</label>
        <textarea id="animPrompt" rows="3" maxlength="500" placeholder="${esc(T('animHowPh'))}"></textarea>
        <label class="anim-l">${esc(T('animDur'))}</label>
        <div class="seg anim-seg" id="animDur">${[2, 3, 5].map((d) => `<button type="button" data-v="${d}">${esc(T('animSec', { n: d }))}</button>`).join('')}</div>
        <label class="anim-l">${esc(T('animFmt'))}</label>
        <div class="seg anim-seg" id="animFmt"><button type="button" data-v="gif">${esc(T('animGif'))}</button><button type="button" data-v="live">${esc(T('animLive'))}</button><button type="button" data-v="mp4">${esc(T('animMp4'))}</button></div>
        <p class="hint anim-hint" id="animHint"></p>
      </div>
    </div>
    <div class="anim-result hidden" id="animResult"></div>
    <div class="form-msg" id="animMsg"></div>
    <div class="row"><span class="hint" id="animCost"></span><div class="spacer"></div><button type="button" class="ghost" id="animCancel">${esc(T('cancel'))}</button><button type="button" class="primary" id="animGo">${esc(T('animGo'))}</button></div>
  </div>`;
  document.body.appendChild(m);
  m.querySelectorAll('#animDur button').forEach((b) => (b.onclick = () => ((anim.dur = Number(b.dataset.v)), animRender())));
  m.querySelectorAll('#animFmt button').forEach((b) => (b.onclick = () => {
    if (b.classList.contains('off')) return;
    anim.fmt = b.dataset.v;
    animRender();
  }));
  $('animCancel').onclick = () => animClose();
  $('animGo').onclick = () => animGo();
  m.addEventListener('keydown', (e) => e.key === 'Escape' && animClose());
  return m;
}
function animClose() {
  $('animModal')?.classList.add('hidden');
  anim.open = false;
}
function animRender() {
  const info = anim.info || {};
  document.querySelectorAll('#animDur button').forEach((b) => b.classList.toggle('active', Number(b.dataset.v) === anim.dur));
  document.querySelectorAll('#animFmt button').forEach((b) => {
    b.classList.toggle('active', b.dataset.v === anim.fmt);
    const off = b.dataset.v === 'live' && !info.live;
    b.classList.toggle('off', off);
    b.title = off ? T('animLiveMacOnly') : '';
  });
  const hint = [T(anim.fmt === 'gif' ? 'animGifHint' : anim.fmt === 'live' ? 'animLiveHint' : 'animMp4Hint')];
  if (anim.fmt !== 'mp4' && !info.ffmpeg) hint.push(T('animFfmpegHint'));
  $('animHint').textContent = hint.join(' ');
  $('animCost').textContent = info.perSec ? T('animCost', { n: (info.perSec * anim.dur).toLocaleString() }) : '';
}
async function openAnimate(src, fmt) {
  if (!src) return;
  if (typeof currentUser !== 'undefined' && !currentUser) return showToast(T('needLogin'), 'info');
  const m = animEl();
  if (anim.busy) {
    m.classList.remove('hidden');
    anim.open = true;
    return;
  }
  anim.src = src;
  if (fmt) anim.fmt = fmt;
  anim.info = await window.api.animateInfo();
  if (!anim.info.live && anim.fmt === 'live') anim.fmt = 'gif';
  $('animSrc').src = src;
  $('animPrompt').value = '';
  $('animBody').classList.remove('hidden');
  $('animResult').classList.add('hidden');
  $('animResult').innerHTML = '';
  $('animMsg').className = 'form-msg';
  $('animMsg').textContent = '';
  $('animGo').classList.remove('hidden');
  $('animGo').disabled = false;
  $('animCancel').textContent = T('cancel');
  animRender();
  m.classList.remove('hidden');
  anim.open = true;
  setTimeout(() => $('animPrompt').focus(), 50);
}
function onAnimateProgress(e) {
  if (e.rid !== anim.rid) return;
  const txt = e.stage === 'submit' ? T('animSubmitting') : e.stage === 'convert' ? T('animConverting') : T('animProgress', { p: e.pct || 0 });
  $('animMsg').className = 'form-msg';
  $('animMsg').textContent = txt;
}
async function animGo() {
  if (anim.busy) return;
  const info = anim.info || {};
  anim.busy = true;
  $('animGo').disabled = true;
  try {
    // GIF / 实况照片要 ffmpeg：第一次一键装（装在 Shuttle 自己的目录里）
    if (anim.fmt !== 'mp4' && !info.ffmpeg) {
      $('animMsg').textContent = T('animInstallingFfmpeg');
      const r = await window.api.canvasInstallFfmpeg();
      if (r?.error) throw new Error(T('canvasFfmpegFailed', { e: r.error }));
      info.ffmpeg = true;
    }
    anim.rid = Date.now().toString(36);
    $('animMsg').textContent = T('animSubmitting');
    const r = await window.api.animateStart({ src: anim.src, prompt: $('animPrompt').value.trim(), duration: anim.dur, format: anim.fmt, rid: anim.rid });
    if (!r?.ok) throw new Error(r?.error || T('animFail'));
    animShowResult(r);
  } catch (e) {
    $('animMsg').className = 'form-msg err';
    $('animMsg').textContent = e.message;
    $('animGo').disabled = false;
  } finally {
    anim.busy = false;
  }
}
function animShowResult(r) {
  const main = r.gif || r.liveJpg || r.video;
  const media = r.gif ? `<img src="${fileUrl(r.gif)}" alt="" />` : r.liveJpg ? `<div class="anim-live"><video src="${fileUrl(r.liveMov)}" autoplay muted loop playsinline></video><span class="anim-badge">${esc(T('animLiveBadge'))}</span></div>` : `<video src="${fileUrl(r.video)}" controls autoplay muted loop playsinline></video>`;
  const note = r.convertError ? T('animConvertFailKept', { msg: r.convertError }) : r.gif ? T('animDoneGif', { mb: (r.bytes / 1048576).toFixed(1) }) : r.liveJpg ? T('animDoneLive') : T('animDoneMp4');
  $('animBody').classList.add('hidden');
  const box = $('animResult');
  box.classList.remove('hidden');
  box.innerHTML = `<div class="anim-media">${media}</div><p class="hint">${esc(note)}</p>
    <div class="row anim-acts"><button type="button" class="small" id="animOpenF">${esc(T('animOpen'))}</button><button type="button" class="small" id="animReveal">${esc(T(navigator.platform.startsWith('Mac') ? 'imgReveal' : 'imgRevealWin'))}</button></div>`;
  $('animOpenF').onclick = () => window.api.animateOpen(main);
  $('animReveal').onclick = () => window.api.animateReveal(main);
  $('animMsg').textContent = '';
  $('animGo').classList.add('hidden');
  $('animCancel').textContent = T('animDone');
  if (!anim.open) showToast(T('animDoneToast'), 'ok');
}
/** 生成好的视频卡片下面：存为 GIF / 实况照片（本机转换，不花额度） */
function animConvertButtons(absPath) {
  const out = [];
  const mk = (fmt, label) => {
    const b = document.createElement('button');
    b.textContent = T(label);
    b.onclick = async () => {
      if (b.disabled) return;
      b.disabled = true;
      const old = b.textContent;
      b.textContent = T('animConverting');
      try {
        let r = await window.api.animateConvert(absPath, fmt);
        if (r?.needFfmpeg) {
          const ins = await window.api.canvasInstallFfmpeg();
          if (ins?.error) throw new Error(T('canvasFfmpegFailed', { e: ins.error }));
          r = await window.api.animateConvert(absPath, fmt);
        }
        if (!r?.ok) throw new Error(r?.error || T('animFail'));
        const f = r.gif || r.liveJpg;
        showToast(T(fmt === 'gif' ? 'animSavedGif' : 'animSavedLive', { path: f }), 'ok');
        window.api.animateReveal(f);
      } catch (e) {
        showToast(e.message);
      } finally {
        b.disabled = false;
        b.textContent = old;
      }
    };
    out.push(b);
  };
  mk('gif', 'animToGif');
  if (navigator.platform.startsWith('Mac')) mk('live', 'animToLive');
  return out;
}
window.openAnimate = openAnimate;
window.animConvert = (p, fmt) => window.api.animateConvert(p, fmt);

// ---------- 对话里的图片：悬停显示「复制 / 另存为」，右键弹出菜单 ----------
{
  const IMG_SEL = '#log img.gen-img, #log .imgs img';
  const bar = document.createElement('div');
  bar.className = 'img-actions hidden';
  bar.innerHTML = `<button type="button" data-act="copy" title="${esc(T('imgCopy'))}"><svg viewBox="0 0 24 24"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg></button><button type="button" data-act="save" title="${esc(T('imgSaveAs'))}"><svg viewBox="0 0 24 24"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg></button><button type="button" data-act="anim" class="ia-anim" title="${esc(T('animBtnTip'))}"><svg viewBox="0 0 24 24"><path d="M7 4v16l13-8z"/></svg><span>${esc(T('animBtn'))}</span></button>`;
  document.body.appendChild(bar);
  let target = null;
  const place = () => {
    if (!target || !target.isConnected) return bar.classList.add('hidden');
    const r = target.getBoundingClientRect();
    bar.style.top = r.top + 8 + 'px';
    bar.style.left = r.right - bar.offsetWidth - 8 + 'px';
  };
  $('log').addEventListener('mouseover', (e) => {
    const img = e.target.closest(IMG_SEL);
    if (!img) return;
    target = img;
    bar.classList.remove('hidden');
    bar.querySelectorAll('button')[0].title = T('imgCopy');
    bar.querySelectorAll('button')[1].title = T('imgSaveAs');
    place();
  });
  $('log').addEventListener('mouseout', (e) => {
    if (!e.target.closest(IMG_SEL)) return;
    if (e.relatedTarget && (bar.contains(e.relatedTarget) || e.relatedTarget === target)) return;
    bar.classList.add('hidden');
  });
  bar.addEventListener('mouseleave', (e) => {
    if (e.relatedTarget !== target) bar.classList.add('hidden');
  });
  $('log').addEventListener('scroll', place);
  bar.addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b || !target) return;
    if (b.dataset.act === 'anim') {
      bar.classList.add('hidden');
      openAnimate(target.src);
    } else if (b.dataset.act === 'copy') {
      const ok = await window.api.imageCopy(target.src);
      showToast(T(ok ? 'imgCopied' : 'imgCopyFail'), ok ? 'ok' : 'error');
    } else window.api.imageSave(target.src);
  });
  $('log').addEventListener('contextmenu', (e) => {
    const img = e.target.closest(IMG_SEL);
    if (!img) return;
    e.preventDefault();
    window.api.imageMenu(img.src);
  });
}
