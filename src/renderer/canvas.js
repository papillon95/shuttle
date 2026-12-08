// 无限画布（分镜板）界面。数据和文件都在主进程（canvas.js），这里负责显示和操作。
// 用到 renderer.js 里的全局：$、T、esc、showToast、submit
(() => {
  const api = (m, ...a) => window.api.canvasCall(m, ...a);
  const cv = {
    open: false,
    projects: [],
    p: null, // 当前项目（主进程推过来的完整数据）
    sel: [], // 勾选的分镜（顺序 = 合成顺序）
    active: null, // 右侧正在编辑的分镜
    zoom: 1,
    pan: { x: 0, y: 0 },
    assetFilter: 'all',
    pick: null, // 素材库挑参考图模式：{ shotId, kind }
    imageSec: 3,
    polishing: new Set(), // 正在「AI 帮我写」的 分镜:模式
    polishUndo: null, // { key, prev }：润色前的描述，可以撤销
  };
  const IMAGE_ASPECTS = ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3'];
  const VIDEO_ASPECTS = ['16:9', '9:16', '1:1'];

  function fileUrl(p) {
    if (!p) return '';
    const u = p.replace(/\\/g, '/');
    return 'file://' + (u.startsWith('/') ? '' : '/') + encodeURI(u).replace(/#/g, '%23').replace(/\?/g, '%3F');
  }
  const fmtN = (n) => Number(n || 0).toLocaleString();
  const ago = (t) => {
    const s = Math.round((Date.now() - t) / 1000);
    if (s < 60) return T('canvasJustNow');
    if (s < 3600) return T('canvasMinAgo', { n: Math.floor(s / 60) });
    const d = new Date(t);
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  // 内容没变就不重画：视频生成进度每隔几秒推一次，整块重画会让卡片里的视频重新加载、正在悬停播放的视频被打断
  function setHtml(el, html) {
    if (el._html === html) return false;
    el._html = html;
    el.innerHTML = html;
    return true;
  }
  // 应用内的确认框（系统自带的 confirm 弹窗样式和软件不一致，还会挡住整个窗口）
  async function confirmBox(text, okLabel, danger = true) {
    const ok = await showModal(`<p class="cv-confirm">${esc(text)}</p><div class="row"><div class="spacer"></div><button type="button" class="ghost" data-close>${esc(T('cancel'))}</button><button type="button" class="${danger ? 'danger' : 'primary'}" data-ok>${esc(okLabel || T('delete'))}</button></div>`);
    return !!ok;
  }
  async function call(m, ...a) {
    const r = await api(m, ...a);
    if (r?.error) {
      showToast(r.error);
      return null;
    }
    return r.data;
  }

  // ---------- 骨架 ----------
  const view = $('canvasView');
  view.innerHTML = `
  <div class="cv-top">
    <div class="cv-title"><b>${esc(T('canvasTitle'))}</b><span>${esc(T('canvasSubtitle'))}</span></div>
    <select id="cvProj"></select>
    <button id="cvNew" type="button">${esc(T('canvasNewProject'))}</button>
    <input id="cvName" spellcheck="false" maxlength="40" />
    <span id="cvSaved" class="cv-saved"></span>
    <div class="spacer"></div>
    <button id="cvHelp" type="button" class="ghost">${esc(T('canvasHelp'))}</button>
    <div class="cv-menu-wrap"><button id="cvMenuBtn" type="button">${esc(T('canvasProjectOps'))} ▾</button>
      <div id="cvMenu" class="cv-menu hidden">
        <button id="cvFolder" type="button">${esc(T('canvasOpenFolder'))}</button>
        <button id="cvExport" type="button">${esc(T('canvasExport'))}</button>
        <button id="cvDelete" type="button" class="danger">${esc(T('canvasDeleteProject'))}</button>
      </div></div>
    <button id="cvClose" type="button" class="bp-btn" title="${esc(T('canvasClose'))}"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
  </div>
  <div class="cv-body">
    <aside id="cvAssets" class="cv-assets hidden">
      <div class="cva-head"><b>${esc(T('canvasAssets'))}</b><div class="spacer"></div><button id="cvImport" type="button" class="small primary">${esc(T('canvasImport'))}</button></div>
      <div class="cv-seg" id="cvAssetSeg"><button data-f="all" type="button">${esc(T('canvasAll'))}</button><button data-f="image" type="button">${esc(T('canvasImage'))}</button><button data-f="video" type="button">${esc(T('canvasVideo'))}</button></div>
      <div id="cvPickTip" class="cva-pick hidden"><span>${esc(T('canvasPickTip'))}</span><button id="cvPickCancel" type="button" class="small">${esc(T('cancel'))}</button></div>
      <div id="cvAssetList" class="cva-list"></div>
      <p class="cva-tip">${esc(T('canvasDropTip'))}</p>
    </aside>
    <div class="cv-main">
      <div class="cv-tools">
        <button id="cvAssetsBtn" type="button">${esc(T('canvasAssets'))}</button>
        <button id="cvAiPlan" type="button" class="cv-ai">${esc(T('canvasAiPlan'))}</button>
        <button id="cvProduce" type="button" class="primary" title="${esc(T('canvasProduceTip'))}">${esc(T('canvasProduceBtn'))}</button>
        <div class="spacer"></div>
        <button id="cvZoomOut" type="button" class="small">−</button><span id="cvZoomPct" class="cv-zoom"></span><button id="cvZoomIn" type="button" class="small">+</button>
        <button id="cvFit" type="button" class="small">${esc(T('canvasFit'))}</button>
        <button id="cvAddShot" type="button" class="primary">${esc(T('canvasAddShot'))}</button>
        <button id="cvDelSel" type="button" class="danger"></button>
      </div>
      <div id="cvTip" class="cv-tip hidden"><span>💡 ${esc(T('canvasTip'))}</span><div class="spacer"></div><button id="cvTipTry" type="button" class="small primary">${esc(T('canvasAiPlan'))}</button><button id="cvTipOk" type="button" class="small ghost">${esc(T('canvasGotIt'))}</button></div>
      <div id="cvPipe" class="cv-pipe"></div>
      <div id="cvStage" class="cv-stage"><div id="cvBoard" class="cv-board"></div><div id="cvEmpty" class="cv-empty hidden"><p>${esc(T('canvasEmpty'))}</p><div class="cv-empty-acts"><button id="cvEmptyAi" type="button" class="primary">${esc(T('canvasAiPlan'))}</button><button id="cvEmptyAdd" type="button">${esc(T('canvasAddShot'))}</button></div></div></div>
      <div class="cv-bar">
        <span id="cvSelInfo" class="cv-selinfo"></span>
        <button id="cvSelAll" type="button" class="small">${esc(T('selectAll'))}</button>
        <button id="cvSelNone" type="button" class="small">${esc(T('canvasSelNone'))}</button>
        <button id="cvGenImg" type="button" class="small">${esc(T('canvasGenSelImg'))}</button>
        <button id="cvGenVid" type="button" class="small">${esc(T('canvasGenSelVid'))}</button>
        <button id="cvStyle" type="button" class="small">${esc(T('canvasStyleBtn'))}</button>
        <button id="cvVoice" type="button" class="small">${esc(T('canvasVoiceBtn'))}</button>
        <button id="cvCompose" type="button" class="small">${esc(T('canvasCompose'))}</button>
        <button id="cvPlay" type="button" class="small">${esc(T('canvasPlay'))}</button>
        <div class="spacer"></div>
        <span id="cvBilled" class="cv-billed"></span>
      </div>
      <div id="cvSeq" class="cv-seq"></div>
      <div id="cvComposes" class="cv-composes"></div>
    </div>
    <aside id="cvPanel" class="cv-panel hidden"></aside>
  </div>`;

  // ---------- 打开 / 关闭 ----------
  async function openCanvas(projectId) {
    cv.open = true;
    document.body.classList.add('canvas-on');
    view.classList.remove('hidden');
    $('canvasBtn').classList.add('on');
    // 右侧的浏览器 / 终端面板先收起（网页原生视图会盖住画布）
    if (typeof hideSide === 'function' && sideOpen) hideSide();
    cv.projects = (await call('list')) || [];
    let id = projectId || cv.p?.id || localStorage.getItem('canvasProject');
    if (!cv.projects.some((x) => x.id === id)) id = cv.projects[0]?.id;
    if (!id) {
      const p = await call('create', '');
      if (!p) return;
      cv.projects = (await call('list')) || [];
      id = p.id;
    }
    await loadProject(id);
    layoutBoard();
    // 第一次用画布：提示可以让 AI 写分镜（点过「知道了」或用过一次就不再提示）
    let seen = false;
    try {
      seen = localStorage.getItem('canvasTipSeen') === '1';
    } catch {}
    $('cvTip').classList.toggle('hidden', seen);
  }
  function hideTip() {
    $('cvTip').classList.add('hidden');
    try {
      localStorage.setItem('canvasTipSeen', '1');
    } catch {}
  }
  if (typeof enhanceSelect === 'function') enhanceSelect($('cvProj'), { className: 'pick-field' });
  function closeCanvas() {
    cv.open = false;
    document.body.classList.remove('canvas-on');
    view.classList.add('hidden');
    $('canvasBtn').classList.remove('on');
    stopPlayer();
  }
  async function loadProject(id) {
    const p = await call('open', id);
    if (!p) return;
    if (cv.p?.id !== p.id) {
      cv.sel = [];
      cv.active = null;
      cv.pick = null;
    }
    cv.p = p;
    try {
      localStorage.setItem('canvasProject', id);
    } catch {}
    renderAll();
  }
  $('canvasBtn').onclick = () => (cv.open ? closeCanvas() : openCanvas());
  // 点了侧栏的对话 / 新对话：回到聊天
  document.addEventListener(
    'click',
    (e) => {
      if (cv.open && e.target.closest('#convList .conv, #newBtn, #sideNew')) closeCanvas();
    },
    true,
  );
  $('cvClose').onclick = closeCanvas;
  window.api.onCanvasEvent((e) => {
    if (e.type === 'project') {
      if (cv.p && e.project.id === cv.p.id) {
        cv.p = e.project;
        if (cv.open) renderAll();
      }
      const it = cv.projects.find((x) => x.id === e.project.id);
      if (it) it.name = e.project.name;
    } else if (e.type === 'open') openCanvas(e.id);
    else if (e.type === 'ffmpeg-progress') {
      const bar = document.getElementById('cviBar');
      const txt = document.getElementById('cviText');
      if (!bar || !txt) return;
      if (e.phase === 'download') {
        bar.style.width = (e.pct ?? 0) + '%';
        txt.textContent = T('canvasFfmpegDownloading', { p: e.pct ?? '…', mb: ((e.bytes || 0) / 1048576).toFixed(1) });
      } else if (e.phase === 'extract') {
        bar.style.width = '100%';
        txt.textContent = T('canvasFfmpegExtracting');
      }
    }
  });

  // ---------- 顶栏：项目 ----------
  function renderTop() {
    $('cvProj').innerHTML = cv.projects.map((x) => `<option value="${esc(x.id)}">${esc(x.id === cv.p.id ? cv.p.name : x.name)}</option>`).join('');
    $('cvProj').value = cv.p.id;
    if (document.activeElement !== $('cvName')) $('cvName').value = cv.p.name;
    $('cvSaved').textContent = T('canvasSavedAt', { t: ago(cv.p.updatedAt) });
    const st = window.CanvasStyles?.byId(cv.p.style);
    $('cvStyle').textContent = st ? `${T('canvasStyleBtn')}：${st[lang() === 'en' ? 'en' : 'zh']}` : T('canvasStyleBtn');
  }
  $('cvProj').onchange = (e) => loadProject(e.target.value);
  $('cvNew').onclick = async () => {
    const p = await call('create', '');
    if (!p) return;
    cv.projects = (await call('list')) || [];
    await loadProject(p.id);
    $('cvName').focus();
    $('cvName').select();
  };
  {
    let t = null;
    $('cvName').oninput = () => {
      clearTimeout(t);
      t = setTimeout(() => $('cvName').value.trim() && call('rename', cv.p.id, $('cvName').value.trim()), 500);
    };
  }
  $('cvMenuBtn').onclick = (e) => {
    e.stopPropagation();
    $('cvMenu').classList.toggle('hidden');
  };
  document.addEventListener('click', () => $('cvMenu').classList.add('hidden'));
  $('cvFolder').onclick = () => window.api.canvasOpenPath(cv.p.dir);
  $('cvExport').onclick = async () => {
    const r = await call('exportAdopted', cv.p.id);
    if (!r) return;
    if (!r.n) return showToast(T('canvasExportNone'), 'info');
    showToast(T('canvasExported', { n: r.n }), 'info');
    window.api.canvasOpenPath(r.dir);
  };
  $('cvDelete').onclick = async () => {
    if (!(await confirmBox(T('canvasDeleteConfirm', { name: cv.p.name })))) return;
    if ((await call('remove', cv.p.id)) == null) return;
    cv.p = null;
    cv.projects = (await call('list')) || [];
    if (cv.projects.length) loadProject(cv.projects[0].id);
    else openCanvas();
  };
  $('cvHelp').onclick = () => showModal(`<h3>${esc(T('canvasHelpTitle'))}</h3><div class="cv-help">${T('canvasHelpBody')}</div><div class="row"><div class="spacer"></div><button class="primary" data-close type="button">${esc(T('canvasGotIt'))}</button></div>`);

  // ---------- 画布：平移、缩放 ----------
  function applyTransform() {
    $('cvBoard').style.transform = `translate(${cv.pan.x}px, ${cv.pan.y}px) scale(${cv.zoom})`;
    $('cvZoomPct').textContent = Math.round(cv.zoom * 100) + '%';
  }
  // 卡片按画布区域的宽度换行（右侧面板打开、窗口变窄时不会有卡片跑到看不见的地方）
  // layoutZoom：排版时按哪个缩放比例算宽度（「适应全部」缩小后，卡片按缩小后的宽度多排几列）
  cv.layoutZoom = 1;
  function layoutBoard() {
    const w = $('cvStage').clientWidth;
    if (w > 0) $('cvBoard').style.width = Math.max(300, w / cv.layoutZoom) + 'px';
  }
  new ResizeObserver(() => cv.open && layoutBoard()).observe($('cvStage'));
  function fitAll() {
    const st = $('cvStage');
    const b = $('cvBoard');
    // 从 100% 往下试：按这个比例重新排版后整块能放进画布区域就停（卡片少时停在 100%）
    let z = 1;
    for (; z > 0.3; z = Math.round((z - 0.05) * 100) / 100) {
      cv.layoutZoom = z;
      layoutBoard();
      if (b.offsetHeight * z <= st.clientHeight && b.offsetWidth * z <= st.clientWidth + 1) break;
    }
    cv.zoom = Math.max(0.3, z);
    cv.layoutZoom = cv.zoom;
    layoutBoard();
    cv.pan = { x: 0, y: 0 };
    applyTransform();
  }
  function zoomTo(z, cx, cy) {
    const nz = Math.min(2, Math.max(0.3, z));
    const r = $('cvStage').getBoundingClientRect();
    const px = (cx ?? r.width / 2) - cv.pan.x;
    const py = (cy ?? r.height / 2) - cv.pan.y;
    cv.pan.x -= px * (nz / cv.zoom - 1);
    cv.pan.y -= py * (nz / cv.zoom - 1);
    cv.zoom = nz;
    applyTransform();
  }
  $('cvZoomIn').onclick = () => zoomTo(cv.zoom + 0.1);
  $('cvZoomOut').onclick = () => zoomTo(cv.zoom - 0.1);
  $('cvFit').onclick = fitAll;
  // 双击缩放比例：回到 100%
  $('cvZoomPct').ondblclick = () => {
    cv.zoom = 1;
    cv.layoutZoom = 1;
    layoutBoard();
    cv.pan = { x: 0, y: 0 };
    applyTransform();
  };
  $('cvStage').addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      const r = $('cvStage').getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) zoomTo(cv.zoom * (e.deltaY < 0 ? 1.08 : 1 / 1.08), e.clientX - r.left, e.clientY - r.top);
      else {
        cv.pan.x -= e.deltaX;
        cv.pan.y -= e.deltaY;
        applyTransform();
      }
    },
    { passive: false },
  );
  // 在空白处按住拖动 = 平移
  $('cvStage').addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.target.closest('.cv-card')) return;
    const sx = e.clientX - cv.pan.x;
    const sy = e.clientY - cv.pan.y;
    $('cvStage').classList.add('panning');
    const move = (ev) => {
      cv.pan.x = ev.clientX - sx;
      cv.pan.y = ev.clientY - sy;
      applyTransform();
    };
    const up = () => {
      $('cvStage').classList.remove('panning');
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  });

  // ---------- 分镜卡 ----------
  const verOf = (s, kind) => s.versions.find((v) => v.id === s.adopted[kind]);
  const runningOf = (s, kind) => s.versions.find((v) => v.kind === kind && v.status === 'running');
  const lastFail = (s, kind) => {
    const v = s.versions.find((x) => x.kind === kind);
    return v && v.status === 'failed' ? v : null;
  };
  function statusText(v) {
    if (v.phase === 'queued') return v.queuePos ? T('canvasQueuedN', { n: v.queuePos }) : T('canvasQueued');
    if (v.phase === 'submitting') return T('canvasSubmitting');
    if (v.phase === 'saving') return T('canvasSaving');
    if (v.kind === 'video') return T('canvasVideoProgress', { p: v.progress || 0 });
    return T('canvasGenerating');
  }
  function slotHtml(s, kind) {
    const v = verOf(s, kind);
    const run = runningOf(s, kind);
    const fail = !run && lastFail(s, kind);
    // 还没生成：写了描述就显示描述摘要（看得出每个分镜要拍什么），没写才显示通用提示
    const pr = String(s[kind]?.prompt || '').trim();
    let media = pr ? `<div class="cvc-ph cvc-pr"><span>${esc(pr.slice(0, 160))}</span></div>` : `<div class="cvc-ph">${esc(T(kind === 'image' ? 'canvasImgPh' : 'canvasVidPh'))}</div>`;
    if (v && kind === 'image') media = `<img src="${fileUrl(v.path)}" loading="lazy" draggable="false" />`;
    if (v && kind === 'video') media = `<video src="${fileUrl(v.path)}" ${v.thumb ? `poster="${fileUrl(v.path.replace(/\.[^.]+$/, '.jpg'))}"` : ''} muted loop playsinline preload="metadata"></video><span class="cvc-play">▶</span>`;
    // 质检发现的问题（只标出来，重做由用户决定）
    const qaList = !run && v?.qa?.issues?.length ? v.qa.issues.map((i) => T(i.key, i)).join('；') : '';
    const overlay = run ? `<div class="cvc-run"><i class="cv-spin"></i>${esc(statusText(run))}</div>` : fail ? `<div class="cvc-fail" title="${esc(fail.error || '')}">${esc(T('canvasLastFailed'))}</div>` : qaList ? `<div class="cvc-qa" title="${esc(qaList)}">⚠ ${esc(T('canvasQaTag', { n: v.qa.issues.length }))}</div>` : '';
    return `<div class="cvc-slot ${kind}"><span class="cvc-tag">${esc(T(kind === 'image' ? 'canvasImage' : 'canvasVideo'))}</span>${media}${overlay}</div>`;
  }
  // 卡片上的台词：配好了显示时长，台词改过要重配、配音中、失败分别标出来
  function voiceState(s) {
    if (!s.narration || !s.narration.trim()) return 'none';
    if (s.nativeVoice) return 'native';
    const v = s.voice;
    if (!v) return 'todo';
    if (v.status === 'running') return 'running';
    if (v.status === 'failed') return 'failed';
    if (v.status === 'done' && v.stale) return 'stale';
    return v.status === 'done' ? 'done' : 'todo';
  }
  function lineHtml(s) {
    const st = voiceState(s);
    if (st === 'none') return '';
    const tag = { done: T('canvasVoiceSec', { n: s.voice?.duration ?? 0 }), running: T('canvasVoicing'), failed: T('canvasVoiceFailedTag'), stale: T('canvasVoiceStale'), todo: T('canvasVoiceTodo'), native: T('canvasVoiceNativeTag') }[st];
    return `<div class="cvc-line ${st}" title="${esc(s.narration)}"><span class="cvc-mic">🎙</span><span class="cvc-lt">${esc(s.narration.trim())}</span><span class="cvc-vt">${esc(tag)}</span></div>`;
  }
  function renderBoard() {
    const shots = cv.p.shots;
    cv.sel = cv.sel.filter((id) => shots.some((s) => s.id === id));
    if (cv.active && !shots.some((s) => s.id === cv.active)) cv.active = null;
    const cards =
      shots
        .map((s, i) => {
          const si = cv.sel.indexOf(s.id);
          const nVer = s.versions.filter((v) => v.status === 'done').length;
          return `<div class="cv-card${cv.active === s.id ? ' active' : ''}${si >= 0 ? ' sel' : ''}" data-id="${esc(s.id)}" draggable="true">
            <div class="cvc-head"><span class="cvc-no">${String(i + 1).padStart(2, '0')}</span><b class="cvc-t">${esc(s.title)}</b>
              <label class="cvc-sel"><span>${si >= 0 ? esc(T('canvasSelN', { n: si + 1 })) : ''}</span><input type="checkbox" ${si >= 0 ? 'checked' : ''} /></label></div>
            ${slotHtml(s, 'image')}${slotHtml(s, 'video')}
            ${s.videoStale ? `<div class="cvc-line stale"><span class="cvc-mic">🎬</span><span class="cvc-lt">${esc(T('canvasVideoStale'))}</span></div>` : ''}
            ${lineHtml(s)}
            <div class="cvc-foot">${esc(T('canvasVersions', { n: nVer }))}${s.mode === 'video' ? ' · ' + esc(T('canvasVideo')) : ''}</div>
          </div>`;
        })
        .map((html, i) => ({ id: shots[i].id, html }));
    $('cvEmpty').classList.toggle('hidden', shots.length > 0);
    layoutBoard();
    applyTransform();
    const board = $('cvBoard');
    const existing = [...board.querySelectorAll('.cv-card[data-id]')];
    // 顺序和数量没变：只换内容变了的那几张卡（生成进度更新时别的卡片里的视频不会被打断）
    if (existing.length === cards.length && $('cvAddCard') && existing.every((el, i) => el.dataset.id === cards[i].id)) {
      cards.forEach((c, i) => {
        if (existing[i]._html === c.html) return;
        const t = document.createElement('template');
        t.innerHTML = c.html.trim();
        const n = t.content.firstElementChild;
        n._html = c.html;
        existing[i].replaceWith(n);
        bindCard(n);
      });
      return;
    }
    board.innerHTML = cards.map((c) => c.html).join('') + `<button class="cv-card cv-add" id="cvAddCard" type="button"><span>+</span>${esc(T('canvasAddOne'))}</button>`;
    $('cvAddCard').onclick = () => addShot();
    board.querySelectorAll('.cv-card[data-id]').forEach((el, i) => {
      el._html = cards[i].html;
      bindCard(el);
    });
  }
  function bindCard(el) {
    {
      const id = el.dataset.id;
      el.onclick = (e) => {
        if (e.target.closest('.cvc-sel')) return;
        cv.active = id;
        renderBoard();
        renderPanel(true);
      };
      el.querySelector('.cvc-sel input').onchange = (e) => {
        if (e.target.checked) cv.sel.push(id);
        else cv.sel = cv.sel.filter((x) => x !== id);
        renderBoard();
        renderBar();
      };
      for (const vid of el.querySelectorAll('video')) {
        vid.onmouseenter = () => vid.play().catch(() => {});
        vid.onmouseleave = () => vid.pause();
      }
      // 拖动排序
      el.ondragstart = (e) => {
        e.dataTransfer.setData('text/x-shot', id);
        e.dataTransfer.effectAllowed = 'move';
        el.classList.add('dragging');
      };
      el.ondragend = () => el.classList.remove('dragging');
      el.ondragover = (e) => {
        if (![...e.dataTransfer.types].includes('text/x-shot')) return;
        e.preventDefault();
        const r = el.getBoundingClientRect();
        el.classList.toggle('drop-before', e.clientX < r.left + r.width / 2);
        el.classList.toggle('drop-after', e.clientX >= r.left + r.width / 2);
      };
      el.ondragleave = () => el.classList.remove('drop-before', 'drop-after');
      el.ondrop = (e) => {
        const from = e.dataTransfer.getData('text/x-shot');
        const after = el.classList.contains('drop-after');
        el.classList.remove('drop-before', 'drop-after');
        if (!from || from === id) return;
        e.preventDefault();
        const ids = cv.p.shots.map((s) => s.id).filter((x) => x !== from);
        ids.splice(ids.indexOf(id) + (after ? 1 : 0), 0, from);
        call('reorder', cv.p.id, ids);
      };
    }
  }
  async function addShot() {
    const id = await call('addShot', cv.p.id, {}, cv.active || undefined);
    if (id) {
      cv.active = id;
      renderPanel(true);
    }
  }
  $('cvAddShot').onclick = addShot;
  $('cvDelSel').onclick = async () => {
    if (!cv.sel.length) return;
    if (!(await confirmBox(T('canvasDelShotsConfirm', { n: cv.sel.length })))) return;
    if ((await call('deleteShots', cv.p.id, cv.sel)) != null) cv.sel = [];
  };

  // ---------- 底栏：选择、批量、合成 ----------
  function renderBar() {
    const n = cv.sel.length;
    $('cvSelInfo').textContent = T('canvasSelCount', { n });
    $('cvDelSel').textContent = T('canvasDelSel', { n });
    $('cvDelSel').disabled = !n;
    $('cvGenImg').disabled = !n;
    $('cvGenVid').disabled = !n;
    $('cvBilled').textContent = T('canvasBilledTotal', { n: fmtN(cv.p.billedTotal) });
  }
  $('cvSelAll').onclick = () => {
    cv.sel = cv.p.shots.map((s) => s.id);
    renderBoard();
    renderBar();
  };
  $('cvSelNone').onclick = () => {
    cv.sel = [];
    renderBoard();
    renderBar();
  };
  // 批量生成只做还没作品的分镜；重做要在单个分镜里点（那里会标出「重做」）
  $('cvGenImg').onclick = () => quoteAndGenerate(cv.sel, 'image');
  $('cvGenVid').onclick = () => quoteAndGenerate(cv.sel, 'video');

  // 分镜顺序预览：每个分镜采用的作品，按顺序排一行
  function renderSeq() {
    const seqHtml =
      `<div class="cvs-head"><b>${esc(T('canvasSeqTitle'))}</b><span>${esc(T('canvasSeqTip'))}</span></div><div class="cvs-row">` +
      cv.p.shots
        .map((s, i) => {
          const v = verOf(s, 'video') || verOf(s, 'image');
          const th = v ? (v.kind === 'image' ? v.path : v.thumb ? v.path.replace(/\.[^.]+$/, '.jpg') : '') : '';
          return `<div class="cvs-item${v ? '' : ' blank'}" data-id="${esc(s.id)}">${th ? `<img src="${fileUrl(th)}" />` : v ? '<span class="cvs-v">▶</span>' : ''}<span class="cvs-no">${String(i + 1).padStart(2, '0')}</span><span class="cvs-t">${esc(s.title)}</span><span class="cvs-k">${v ? esc(T(v.kind === 'video' ? 'canvasVideo' : 'canvasImage')) : esc(T('canvasNotYet'))}</span></div>`;
        })
        .join('') +
      '</div>';
    if (!setHtml($('cvSeq'), seqHtml)) return;
    for (const el of $('cvSeq').querySelectorAll('.cvs-item')) {
      el.onclick = () => {
        cv.active = el.dataset.id;
        renderBoard();
        renderPanel(true);
      };
    }
  }
  function renderComposes() {
    const list = cv.p.composes || [];
    const composesHtml = list.length
      ? `<div class="cvs-head"><b>${esc(T('canvasComposeRecords'))}</b></div>` +
        list
          .slice(0, 8)
          .map((c) => {
            const st = (c.status === 'running' ? T('canvasComposing', { p: c.progress || 0 }) : c.status === 'done' ? T('canvasComposeDone', { mb: c.mb || '?' }) : c.status === 'cancelled' ? T('canvasCancelled') : T('canvasFailedWith', { e: c.error || '' })) + (c.warning && c.status === 'done' ? ' · ' + c.warning : '');
            return `<div class="cvx-row" data-id="${esc(c.id)}"><span class="cvx-name">${esc(c.file.split(/[\\/]/).pop())}</span><span class="cvx-st ${c.status}">${esc(st)}</span><span class="cvx-time">${esc(ago(c.createdAt))}</span>
              ${c.status === 'done' && c.credit ? `<button type="button" class="small" data-a="credit" title="${esc(T('canvasBgmCredit'))}">${esc(T('canvasBgmCopy'))}</button>` : ''}
              ${c.status === 'done' ? `<button type="button" class="small" data-a="play">${esc(T('canvasOpen'))}</button><button type="button" class="small" data-a="reveal">${esc(T('canvasReveal'))}</button>` : ''}
              ${c.status === 'running' ? `<button type="button" class="small" data-a="cancel">${esc(T('cancel'))}</button>` : `<button type="button" class="small danger" data-a="del">${esc(T('delete'))}</button>`}</div>`;
          })
          .join('')
      : '';
    if (!setHtml($('cvComposes'), composesHtml)) return;
    for (const row of $('cvComposes').querySelectorAll('.cvx-row')) {
      const c = list.find((x) => x.id === row.dataset.id);
      for (const b of row.querySelectorAll('button')) {
        b.onclick = () => {
          const a = b.dataset.a;
          if (a === 'play') window.api.canvasOpenPath(c.path);
          else if (a === 'reveal') window.api.canvasReveal(c.path);
          else if (a === 'credit') navigator.clipboard.writeText(c.credit).then(() => showToast(T('canvasBgmCopied'), 'info'));
          else if (a === 'cancel') call('cancelCompose', cv.p.id, c.id);
          else if (a === 'del') confirmBox(T('canvasDelComposeConfirm')).then((ok) => ok && call('deleteCompose', cv.p.id, c.id));
        };
      }
    }
  }

  // ---------- 右侧：分镜设置 ----------
  const shotById = (id) => cv.p.shots.find((s) => s.id === id);
  let saveTimer = null;
  let pending = {};
  function queueSave(shotId, patch) {
    // 同一个分镜的修改合并起来，停手半秒再存
    pending[shotId] = deepMerge(pending[shotId] || {}, patch);
    $('cvSaved').textContent = T('canvasSaving2');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushSave, 500);
  }
  function flushSave() {
    const all = pending;
    pending = {};
    for (const [id, patch] of Object.entries(all)) call('updateShot', cv.p.id, id, patch);
  }
  function deepMerge(a, b) {
    const o = { ...a };
    for (const [k, v] of Object.entries(b)) o[k] = v && typeof v === 'object' && !Array.isArray(v) ? deepMerge(a[k] || {}, v) : v;
    return o;
  }
  /** 本地先改（界面马上反映），再排队存盘 */
  function edit(s0, patch) {
    // 面板上的按钮可能还拿着推送前的旧对象：按编号取最新的，改动才会落在界面正在显示的数据上
    const s = shotById(s0.id) || s0;
    for (const [k, v] of Object.entries(patch)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) Object.assign(s[k], v);
      else s[k] = v;
    }
    queueSave(s.id, patch);
  }
  function refThumb(r) {
    if (r.type === 'asset') {
      const a = cv.p.assets.find((x) => x.id === r.id);
      return a ? { url: fileUrl(a.path), name: a.name } : null;
    }
    const s = shotById(r.id);
    const v = s && verOf(s, 'image');
    return s ? { url: v ? fileUrl(v.path) : '', name: T('canvasRefShot', { t: s.title }) } : null;
  }
  function costOf(s, kind) {
    const pr = cv.p.prices || {};
    const m = kind === 'image' ? pr.image : pr.video;
    if (kind === 'image') return m ? Math.ceil(m * (s.image.quality === 'hd' ? pr.hdFactor || 1.5 : 1)) : null;
    return m ? Number(m[s.video.resolution] || 0) * s.video.duration : null;
  }
  function renderPanel(force) {
    const s = cv.active && shotById(cv.active);
    $('cvPanel').classList.toggle('hidden', !s);
    if (!s) return;
    // 正在输入的框：保留内容和光标位置（项目数据更新时整个面板会重画）
    const ae = document.activeElement;
    const keep = ae && $('cvPanel').contains(ae) && ae.id ? { id: ae.id, v: ae.value, a: ae.selectionStart, b: ae.selectionEnd } : null;
    // 正在输入，或者面板里的下拉框正开着：只更新会变的部分（整体重画会让下拉弹层对不上已经被替换的选择框）
    const pickOpen = [...document.querySelectorAll('.pick-pop')].length && $('cvPanel').querySelector('.pick-btn.open');
    if (!force && (pickOpen || (keep && (keep.id === 'cvpPrompt' || keep.id === 'cvpTitle' || keep.id === 'cvpLine')))) {
      renderPanelLive(s);
      return;
    }
    const kind = s.mode;
    const st = s[kind];
    const aspects = kind === 'image' ? IMAGE_ASPECTS : VIDEO_ASPECTS;
    const otherShots = cv.p.shots.filter((x) => x.id !== s.id && verOf(x, 'image'));
    $('cvPanel').innerHTML = `
      <div class="cvp-head"><b>${esc(T('canvasShotSettings'))}</b><div class="spacer"></div><button id="cvpClose" type="button" class="bp-btn"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button></div>
      <label class="cvp-f"><span>${esc(T('canvasShotTitle'))}</span><input id="cvpTitle" maxlength="40" value="${esc(s.title)}" /></label>
      <div class="cvp-f cvp-line"><div class="cvp-lab"><span>${esc(T('canvasLine'))}</span><span class="cvp-hint">${esc(T('canvasLineHint'))}</span></div>
        <textarea id="cvpLine" rows="3" maxlength="1000" placeholder="${esc(T('canvasLinePh'))}">${esc(s.narration || '')}</textarea>
        <div class="cvp-voice" id="cvpVoiceRow"></div></div>
      <div class="cv-seg cvp-mode"><button type="button" data-m="image" class="${kind === 'image' ? 'on' : ''}">${esc(T('canvasImage'))}</button><button type="button" data-m="video" class="${kind === 'video' ? 'on' : ''}">${esc(T('canvasVideo'))}</button></div>
      <div class="cvp-f"><div class="cvp-lab"><span>${esc(T(kind === 'image' ? 'canvasImgPrompt' : 'canvasVidPrompt'))}</span><button id="cvpUndo" type="button" class="small ghost hidden">${esc(T('canvasPolishUndo'))}</button><button id="cvpPolish" type="button" class="small cv-ai" title="${esc(T('canvasPolishTip'))}">${esc(T('canvasPolish'))}</button></div><textarea id="cvpPrompt" data-kind="${kind}" rows="6" placeholder="${esc(T(kind === 'image' ? 'canvasImgPromptPh' : 'canvasVidPromptPh'))}">${esc(st.prompt)}</textarea></div>
      <div class="cvp-grid">
        <label class="cvp-f"><span>${esc(T('canvasAspect'))}</span><select id="cvpAspect">${aspects.map((a) => `<option ${a === st.aspect ? 'selected' : ''}>${a}</option>`).join('')}</select></label>
        ${
          kind === 'image'
            ? `<label class="cvp-f"><span>${esc(T('canvasQuality'))}</span><select id="cvpQuality"><option value="standard" ${st.quality !== 'hd' ? 'selected' : ''}>${esc(T('canvasStd'))}</option><option value="hd" ${st.quality === 'hd' ? 'selected' : ''}>${esc(T('canvasHd'))}</option></select></label>`
            : `<label class="cvp-f"><span>${esc(T('canvasRes'))}</span><select id="cvpRes">${['480p', '720p', '1080p'].map((r) => `<option ${r === st.resolution ? 'selected' : ''}>${r}</option>`).join('')}</select></label>
               <label class="cvp-f"><span>${esc(T('canvasDuration'))}</span><select id="cvpDur">${Array.from({ length: 15 }, (_, i) => i + 1).map((d) => `<option value="${d}" ${d === st.duration ? 'selected' : ''}>${d}s</option>`).join('')}</select></label>`
        }
      </div>
      <div class="cvp-refs-head"><span>${esc(T('canvasRefs'))}</span><span class="cvp-hint">${esc(T(kind === 'image' ? 'canvasRefsImgHint' : 'canvasRefsVidHint'))}</span></div>
      <div class="cvp-refs" id="cvpRefs"></div>
      <div class="cvp-refadd">
        <button id="cvpRefAsset" type="button" class="small">${esc(T('canvasFromAssets'))}</button>
        ${otherShots.length ? `<select id="cvpRefShot"><option value="">${esc(T('canvasFromShot'))}</option>${otherShots.map((x) => `<option value="${esc(x.id)}">${esc(x.title)}</option>`).join('')}</select>` : ''}
      </div>
      <div class="cvp-cost" id="cvpCost"></div>
      <button id="cvpGen" type="button" class="primary cvp-gen"></button>
      <div class="cvp-vers-head"><b>${esc(T('canvasVersionsTitle'))}</b><span id="cvpVerCount"></span></div>
      <div class="cvp-vers" id="cvpVers"></div>`;
    $('cvpClose').onclick = () => {
      cv.active = null;
      renderBoard();
      renderPanel(true);
    };
    $('cvpTitle').oninput = (e) => edit(s, { title: e.target.value });
    $('cvpLine').oninput = (e) => {
      edit(s, { narration: e.target.value });
      renderVoiceRow(shotById(s.id) || s);
    };
    for (const b of $('cvPanel').querySelectorAll('.cvp-mode button')) {
      b.onclick = () => {
        edit(s, { mode: b.dataset.m });
        renderPanel(true);
        renderBoard();
      };
    }
    $('cvpPrompt').oninput = (e) => {
      edit(s, { [kind]: { prompt: e.target.value } });
      $('cvpUndo').classList.add('hidden');
      cv.polishUndo = null; // 自己改过了，就不提供撤销了（撤销会把手改的内容盖掉）
    };
    $('cvpPolish').onclick = () => polishPrompt(s, kind);
    const pkey = s.id + ':' + kind;
    if (cv.polishing.has(pkey)) {
      $('cvpPolish').disabled = true;
      $('cvpPolish').textContent = T('canvasPolishing');
      $('cvpPrompt').readOnly = true;
    }
    // 润色后的「撤销」：面板重画后照样显示
    if (cv.polishUndo?.key === pkey) $('cvpUndo').classList.remove('hidden');
    $('cvpUndo').onclick = () => {
      if (cv.polishUndo?.key !== s.id + ':' + kind) return;
      const prev = cv.polishUndo.prev;
      cv.polishUndo = null;
      $('cvpPrompt').value = prev;
      edit(s, { [kind]: { prompt: prev } });
      $('cvpUndo').classList.add('hidden');
    };
    $('cvpAspect').onchange = (e) => edit(s, { [kind]: { aspect: e.target.value } }) || renderPanelLive(s);
    if (kind === 'image') $('cvpQuality').onchange = (e) => edit(s, { image: { quality: e.target.value } }) || renderPanelLive(s);
    else {
      $('cvpRes').onchange = (e) => edit(s, { video: { resolution: e.target.value } }) || renderPanelLive(s);
      $('cvpDur').onchange = (e) => edit(s, { video: { duration: Number(e.target.value) } }) || renderPanelLive(s);
    }
    $('cvpRefAsset').onclick = () => startPick(s.id, kind);
    if ($('cvpRefShot'))
      $('cvpRefShot').onchange = (e) => {
        if (!e.target.value) return;
        addRef(s, kind, { type: 'shot', id: e.target.value });
        e.target.value = '';
      };
    $('cvpGen').onclick = () => quoteAndGenerate([s.id], kind, { redo: true });
    if (typeof enhanceSelect === 'function') for (const id of ['cvpAspect', 'cvpQuality', 'cvpRes', 'cvpDur', 'cvpRefShot']) $(id) && enhanceSelect($(id), { className: 'pick-field' });
    renderPanelLive(s);
    if (keep) {
      const el = $(keep.id);
      if (el) {
        el.focus();
        if (typeof el.setSelectionRange === 'function' && keep.a != null) el.setSelectionRange(keep.a, keep.b);
      }
    }
  }
  // 面板里会随数据变化的部分：参考素材、价格、版本记录（不碰输入框）
  // 面板里的配音：试听、生成、重配
  const hanChars = (t) => [...String(t || '')].reduce((n, ch) => n + (/\p{Script=Han}/u.test(ch) ? 2 : 1), 0);
  function voiceCost(text) {
    const c = cv.p.prices?.tts;
    return c ? Math.ceil((hanChars(text) * c) / 1000) : null;
  }
  function renderVoiceRow(s) {
    const row = $('cvpVoiceRow');
    if (!row) return;
    const st = voiceState(s);
    const cost = voiceCost(s.narration);
    const genBtn = (label) => `<button id="cvpVoiceGen" type="button" class="small">${esc(label)}${cost ? ` · ${esc(T('canvasAbout', { n: fmtN(cost) }))}` : ''}</button>`;
    const voiceName = (cv.p.voiceCfg && cv.p.voiceCfg.voice) || 'Cherry';
    if (st === 'none') row.innerHTML = `<span class="cvp-hint">${esc(T('canvasLineEmpty'))}</span>`;
    else if (st === 'native') row.innerHTML = `<span class="cvp-hint">${esc(T('canvasVoiceNative'))}</span>`;
    else if (st === 'running') row.innerHTML = `<span class="cvp-voicing">${esc(T('canvasVoicing'))}…</span>`;
    else if (st === 'done') row.innerHTML = `<audio controls preload="none" src="${fileUrl(s.voice.path)}?v=${esc(s.voice.sig)}"></audio><span class="cvp-hint">${esc(T('canvasVoiceSec', { n: s.voice.duration }))} · ${esc(s.voice.voice || voiceName)}</span>`;
    else row.innerHTML = `${st === 'failed' ? `<span class="cvp-err">${esc(T('canvasVoiceFailedTag'))}：${esc(s.voice.error || '')}</span>` : st === 'stale' ? `<span class="cvp-hint">${esc(T('canvasVoiceStaleTip'))}</span>` : ''}${genBtn(T('canvasVoiceGenOne', { v: voiceName }))}`;
    const b = $('cvpVoiceGen');
    if (b)
      b.onclick = async () => {
        flushSave(); // 先把刚打的台词存下来
        b.disabled = true;
        const r = await call('generateVoices', cv.p.id, [s.id]);
        if (r?.error) showToast(r.error);
      };
  }
  // 两个版本并排看（当前采用的在左），点哪边就采用哪边
  async function compareVersions(s, kind, a, b) {
    if (!a || !b) return;
    const media = (v) => (kind === 'image' ? `<img src="${fileUrl(v.path)}" />` : `<video src="${fileUrl(v.path)}" controls muted loop preload="metadata"></video>`);
    const col = (v, i, adopted) => `<div class="cvc-col">
      <div class="cvc-media">${media(v)}</div>
      <div class="cvc-meta">${adopted ? `<b class="cvv-badge">${esc(T('canvasAdopted'))}</b> ` : ''}${esc(ago(v.createdAt))}</div>
      <div class="cvc-prompt" title="${esc(v.prompt || '')}">${esc(v.prompt || '')}</div>
      ${adopted ? `<button type="button" class="ghost" data-close>${esc(T('canvasKeepThis'))}</button>` : `<button type="button" class="primary" data-ok="${i}">${esc(T('canvasUseThis'))}</button>`}
    </div>`;
    const r = await showModal(`<h3 class="cvc-h">${esc(T('canvasCompareTitle', { title: s.title }))}</h3><div class="cvc">${col(a, 0, true)}${col(b, 1, false)}</div>`);
    if (r) call('adopt', cv.p.id, s.id, b.id);
  }
  function renderPanelLive(s) {
    renderVoiceRow(s);
    const kind = s.mode;
    const st = s[kind];
    const max = kind === 'image' ? 4 : 7;
    $('cvpRefs').innerHTML =
      st.refs
        .map((r, i) => {
          const t = refThumb(r);
          return t ? `<div class="cvp-ref" data-i="${i}" title="${esc(t.name)}">${t.url ? `<img src="${t.url}" />` : `<span>${esc(t.name)}</span>`}<button type="button" class="cvp-ref-x">×</button></div>` : '';
        })
        .join('') || `<p class="cvp-none">${esc(T('canvasNoRefs'))}</p>`;
    for (const el of $('cvpRefs').querySelectorAll('.cvp-ref')) {
      el.querySelector('.cvp-ref-x').onclick = () => {
        const refs = st.refs.filter((_, i) => i !== Number(el.dataset.i));
        edit(s, { [kind]: { refs } });
        renderPanelLive(s);
      };
    }
    $('cvpRefAsset').disabled = st.refs.length >= max;
    const c = costOf(s, kind);
    $('cvpCost').textContent = c != null ? T('canvasEstimate', { n: fmtN(c) }) : kind === 'video' ? T('canvasVideoNeedsPlan') : '';
    const run = runningOf(s, kind);
    const hasDone = s.versions.some((v) => v.kind === kind && v.status === 'done');
    // 已经有成品：按钮直接写「重新生成 · 约 N」，不用点进报价才知道重做要花多少
    $('cvpGen').textContent = run ? statusText(run) : hasDone && c != null ? T(kind === 'image' ? 'canvasRedoImgPrice' : 'canvasRedoVidPrice', { n: fmtN(c) }) : T(kind === 'image' ? 'canvasQuoteGenImg' : 'canvasQuoteGenVid');
    $('cvpGen').disabled = !!run;
    const vers = s.versions.filter((v) => v.kind === kind);
    $('cvpVerCount').textContent = vers.length ? `(${vers.length})` : '';
    const versHtml =
      vers
        .map((v) => {
          const adopted = s.adopted[kind] === v.id;
          const thumb = v.status === 'done' ? (kind === 'image' ? `<img src="${fileUrl(v.path)}" />` : v.thumb ? `<img src="${fileUrl(v.path.replace(/\.[^.]+$/, '.jpg'))}" />` : `<video src="${fileUrl(v.path)}" muted preload="metadata"></video>`) : `<span class="cvv-ph">${v.status === 'running' ? '<i class="cv-spin"></i>' : '!'}</span>`;
          const state = v.status === 'running' ? statusText(v) : v.status === 'failed' ? T('canvasFailedWith', { e: v.error || '' }) : v.source === 'asset' ? T('canvasFromAsset') : T('canvasDoneBilled', { n: fmtN(v.billed) });
          const params = v.params ? (kind === 'image' ? `${v.params.aspect} · ${v.params.quality === 'hd' ? T('canvasHd') : T('canvasStd')}` : `${v.params.resolution} · ${v.params.duration}s · ${v.params.aspect}`) : '';
          return `<div class="cvv${adopted ? ' adopted' : ''} ${v.status}" data-id="${esc(v.id)}">
            <div class="cvv-th">${thumb}</div>
            <div class="cvv-info"><div class="cvv-st">${adopted ? `<b class="cvv-badge">${esc(T('canvasAdopted'))}</b>` : ''}${esc(state)}</div>
              <div class="cvv-meta">${esc(ago(v.createdAt))}${params ? ' · ' + esc(params) : ''}</div>
              <div class="cvv-prompt" title="${esc(v.prompt || '')}">${esc(v.prompt || '')}</div>
              <div class="cvv-acts">
                ${v.status === 'done' && !adopted ? `<button type="button" class="small primary" data-a="adopt">${esc(T('canvasAdopt'))}</button>` : ''}
                ${v.status === 'done' && !adopted && verOf(s, kind)?.status === 'done' ? `<button type="button" class="small" data-a="cmp">${esc(T('canvasCompare'))}</button>` : ''}
                ${v.status === 'done' ? `<button type="button" class="small" data-a="open">${esc(T('canvasOpen'))}</button><button type="button" class="small" data-a="reveal">${esc(T('canvasReveal'))}</button>` : ''}
                ${v.status === 'failed' && v.canRetrySave ? `<button type="button" class="small primary" data-a="retry">${esc(T('canvasRetrySave'))}</button>` : ''}
                ${v.status === 'done' && kind === 'image' ? `<button type="button" class="small" data-a="toVideo">${esc(T('canvasUseForVideo'))}</button><button type="button" class="small" data-a="anim">${esc(T('animMakeGif'))}</button>` : ''}
                ${v.status === 'done' && kind === 'video' ? `<button type="button" class="small" data-a="gif">${esc(T('animToGif'))}</button>${/Mac/.test(navigator.platform) ? `<button type="button" class="small" data-a="live">${esc(T('animToLive'))}</button>` : ''}` : ''}
                ${v.status !== 'running' ? `<button type="button" class="small danger" data-a="del">${esc(T('delete'))}</button>` : ''}
              </div></div></div>`;
        })
        .join('') || `<p class="cvp-none">${esc(T('canvasNoVersions'))}</p>`;
    if (!setHtml($('cvpVers'), versHtml)) return;
    for (const row of $('cvpVers').querySelectorAll('.cvv')) {
      const v = vers.find((x) => x.id === row.dataset.id);
      for (const b of row.querySelectorAll('button')) {
        b.onclick = () => {
          const a = b.dataset.a;
          if (a === 'adopt') call('adopt', cv.p.id, s.id, v.id);
          else if (a === 'cmp') compareVersions(s, kind, verOf(s, kind), v);
          else if (a === 'open') window.api.canvasOpenPath(v.path);
          else if (a === 'reveal') window.api.canvasReveal(v.path);
          else if (a === 'retry') call('retrySave', cv.p.id, s.id, v.id);
          else if (a === 'anim') window.openAnimate?.(fileUrl(v.path), 'gif');
          else if (a === 'gif' || a === 'live') {
            // 已生成的视频存成 GIF / 实况照片：本机转换，不花额度
            b.disabled = true;
            const old = b.textContent;
            b.textContent = T('animConverting');
            (async () => {
              let r = await window.api.animateConvert(v.path, a);
              if (r?.needFfmpeg) {
                const ins = await window.api.canvasInstallFfmpeg();
                if (!ins?.error) r = await window.api.animateConvert(v.path, a);
              }
              if (r?.ok) {
                const f = r.gif || r.liveJpg;
                showToast(T(a === 'gif' ? 'animSavedGif' : 'animSavedLive', { path: f }), 'ok');
                window.api.animateReveal(f);
              } else showToast(r?.error || T('animFail'));
            })().finally(() => {
              b.disabled = false;
              b.textContent = old;
            });
          }
          else if (a === 'del') confirmBox(T('canvasDelVersionConfirm')).then((ok) => ok && call('deleteVersion', cv.p.id, s.id, v.id));
          else if (a === 'toVideo') {
            // 用这张图做视频的参考图（首帧），切到视频
            const cur = shotById(s.id) || s;
            if (cur.adopted.image !== v.id) call('adopt', cv.p.id, cur.id, v.id);
            const refs = [{ type: 'shot', id: cur.id }, ...cur.video.refs.filter((r) => !(r.type === 'shot' && r.id === cur.id))].slice(0, 7);
            edit(cur, { mode: 'video', video: { refs, ...(cur.video.prompt ? {} : { prompt: cur.image.prompt }) } });
            renderPanel(true);
            renderBoard();
          }
        };
      }
    }
  }
  // 「AI 帮我写」：把一句话的想法扩写成详细描述；写完可以撤销
  async function polishPrompt(s0, kind) {
    const s = shotById(s0.id) || s0;
    const key = s.id + ':' + kind;
    const b = $('cvpPolish');
    const ta = $('cvpPrompt');
    if (!b || !ta || b.disabled || cv.polishing.has(key)) return;
    const prev = ta.value;
    cv.polishing.add(key); // 等待期间面板可能整个重画：重画时按这个状态显示「正在写」、锁住输入框
    b.disabled = true;
    b.textContent = T('canvasPolishing');
    ta.readOnly = true; // 等待时打的字会被结果盖掉：先锁住
    const r = await window.api.canvasPolish({ kind, title: s.title, text: prev, project: cv.p.name });
    cv.polishing.delete(key);
    // 等待期间可能换了分镜或模式：只改还是这个分镜、这个模式的输入框
    const cur = shotById(s.id);
    const box = $('cvpPrompt');
    const still = cur && cv.active === s.id && cur.mode === kind && box && box.dataset.kind === kind;
    if (still) {
      box.readOnly = false;
      $('cvpPolish').disabled = false;
      $('cvpPolish').textContent = T('canvasPolish');
    }
    if (r?.error || !r?.text) return showToast(r?.error || T('canvasPolishFail'));
    edit(s, { [kind]: { prompt: r.text } });
    cv.polishUndo = { key, prev };
    if (still) {
      box.value = r.text;
      $('cvpUndo').classList.remove('hidden');
    }
    showToast(T('canvasPolished'), 'info');
  }
  function addRef(s0, kind, ref) {
    const s = shotById(s0.id) || s0;
    const max = kind === 'image' ? 4 : 7;
    const refs = s[kind].refs.filter((r) => !(r.type === ref.type && r.id === ref.id));
    if (refs.length >= max) return showToast(T('canvasRefsMax', { n: max }), 'info');
    refs.push(ref);
    edit(s, { [kind]: { refs } });
    renderPanelLive(s);
  }

  // ---------- 素材库 ----------
  function renderAssets() {
    const list = cv.p.assets.filter((a) => cv.assetFilter === 'all' || a.kind === cv.assetFilter).slice().reverse();
    for (const b of $('cvAssetSeg').querySelectorAll('button')) b.classList.toggle('on', b.dataset.f === cv.assetFilter);
    $('cvPickTip').classList.toggle('hidden', !cv.pick);
    $('cvAssets').classList.toggle('picking', !!cv.pick);
    const s = cv.active && shotById(cv.active);
    const assetsHtml =
      list
        .map(
          (a) => `<div class="cva-item" data-id="${esc(a.id)}">
          <div class="cva-th">${a.kind === 'image' ? `<img src="${fileUrl(a.path)}" loading="lazy" />` : `<video src="${fileUrl(a.path)}" muted preload="metadata"></video><span class="cvc-play">▶</span>`}</div>
          <div class="cva-name" title="${esc(a.name)}">${esc(a.name)}</div>
          <div class="cva-acts">
            ${a.kind === 'image' && s ? `<button type="button" class="small" data-a="ref">${esc(T('canvasAsRef'))}</button>` : ''}
            ${s ? `<button type="button" class="small" data-a="ver">${esc(T('canvasAsWork'))}</button>` : ''}
            <button type="button" class="small" data-a="reveal">${esc(T('canvasReveal'))}</button>
            <button type="button" class="small danger" data-a="del">${esc(T('delete'))}</button>
          </div></div>`,
        )
        .join('') || `<p class="cvp-none">${esc(T('canvasNoAssets'))}</p>`;
    if (!setHtml($('cvAssetList'), assetsHtml)) return;
    for (const el of $('cvAssetList').querySelectorAll('.cva-item')) {
      const a = cv.p.assets.find((x) => x.id === el.dataset.id);
      el.onclick = (e) => {
        if (!cv.pick || e.target.closest('button')) return;
        if (a.kind !== 'image') return showToast(T('canvasRefImageOnly'), 'info');
        const sh = shotById(cv.pick.shotId);
        if (sh) addRef(sh, cv.pick.kind, { type: 'asset', id: a.id });
        stopPick();
      };
      for (const b of el.querySelectorAll('button')) {
        b.onclick = async () => {
          const act = b.dataset.a;
          const sh = cv.active && shotById(cv.active);
          if (act === 'ref' && sh) addRef(sh, sh.mode, { type: 'asset', id: a.id });
          else if (act === 'ver' && sh) {
            if (await call('assetAsVersion', cv.p.id, sh.id, a.id)) showToast(T('canvasAssetAdded', { t: sh.title }), 'info');
          } else if (act === 'reveal') window.api.canvasReveal(a.path);
          else if (act === 'del' && (await confirmBox(T('canvasDelAssetConfirm')))) call('deleteAsset', cv.p.id, a.id);
        };
      }
    }
  }
  function startPick(shotId, kind) {
    cv.pick = { shotId, kind };
    cv.assetFilter = 'image';
    $('cvAssets').classList.remove('hidden');
    renderAssets();
  }
  function stopPick() {
    cv.pick = null;
    renderAssets();
  }
  $('cvPickCancel').onclick = stopPick;
  $('cvAssetsBtn').onclick = () => {
    $('cvAssets').classList.toggle('hidden');
    $('cvAssetsBtn').classList.toggle('on', !$('cvAssets').classList.contains('hidden'));
    if (cv.pick) stopPick();
  };
  for (const b of $('cvAssetSeg').querySelectorAll('button')) {
    b.onclick = () => {
      cv.assetFilter = b.dataset.f;
      renderAssets();
    };
  }
  $('cvImport').onclick = async () => {
    const r = await window.api.canvasPickAssets(cv.p.id);
    if (r?.error) showToast(r.error);
    else if (r?.data?.length) showToast(T('canvasImported', { n: r.data.length }), 'info');
  };
  // 把文件拖进画布任意位置：导入素材库
  view.addEventListener('dragover', (e) => {
    if ([...e.dataTransfer.types].includes('Files')) e.preventDefault();
  });
  view.addEventListener('drop', async (e) => {
    if (![...e.dataTransfer.types].includes('Files')) return;
    e.preventDefault();
    const paths = [...e.dataTransfer.files].map((f) => window.api.filePath(f)).filter(Boolean);
    if (!paths.length) return;
    const ids = await call('importAssets', cv.p.id, paths);
    if (ids?.length) {
      showToast(T('canvasImported', { n: ids.length }), 'info');
      $('cvAssets').classList.remove('hidden');
    } else if (ids) showToast(T('canvasImportNone'), 'info');
  });

  // ---------- AI 写分镜 ----------
  async function aiPlan() {
    if (typeof currentUser !== 'undefined' && !currentUser) return showToast(T('needLogin'), 'info');
    if (typeof running !== 'undefined' && running) return showToast(T('waitTask'), 'info');
    const ok = await showModal(
      `<h3>${esc(T('canvasAiPlanTitle'))}</h3><p class="cvq-note">${esc(T('canvasAiPlanTip'))}</p>
      <textarea id="cvaiIdea" class="cv-ai-idea" rows="5" placeholder="${esc(T('canvasAiPlanPh'))}"></textarea>
      <div class="cvp-grid"><label class="cvp-f"><span>${esc(T('canvasAiPlanCount'))}</span><select id="cvaiN">${[3, 4, 5, 6, 8, 10].map((n) => `<option ${n === 5 ? 'selected' : ''}>${n}</option>`).join('')}</select></label></div>
      <div class="row"><div class="spacer"></div><button type="button" class="ghost" data-close>${esc(T('cancel'))}</button><button type="button" class="primary" data-ok>${esc(T('canvasAiPlanGo'))}</button></div>`,
      (box) => {
        setTimeout(() => box.querySelector('#cvaiIdea').focus(), 0);
        return () => ({ idea: box.querySelector('#cvaiIdea').value.trim(), n: Number(box.querySelector('#cvaiN').value) || 5 });
      },
    );
    if (!ok) return;
    if (!ok.idea) return showToast(T('canvasAiPlanEmpty'), 'info');
    if (typeof running !== 'undefined' && running) return showToast(T('waitTask'), 'info'); // 填写期间别的任务开始了
    // 项目里只有完全没动过的空白分镜（新建项目自带一张，标题也还是默认的「分镜 01」）：先清掉，AI 写的分镜从 01 开始
    const untouched = (x, i) => x.title === T('canvasShotName', { n: String(i + 1).padStart(2, '0') }) && !x.image.prompt && !x.video.prompt && !x.versions.length && !x.image.refs.length && !x.video.refs.length;
    if (cv.p.shots.length && cv.p.shots.every(untouched)) await call('deleteShots', cv.p.id, cv.p.shots.map((x) => x.id));
    // 在新对话里交给 AI：它会用画布工具把分镜加进当前项目（只写描述，不生成、不扣生成的额度），加好后画布自动打开
    closeCanvas();
    // 输入框里原来写了一半的话、选好的附件先收起来，发完再放回去（不然会被覆盖、或者被一起发给 AI）
    const draft = $('input').value;
    const keepImgs = typeof pendingImages !== 'undefined' ? pendingImages.splice(0) : [];
    const keepFiles = typeof pendingFiles !== 'undefined' ? pendingFiles.splice(0) : [];
    if (typeof newChatIn === 'function') await newChatIn('');
    $('input').value = T('canvasAiPlanMsg', { name: cv.p.name, id: cv.p.id, n: ok.n, idea: ok.idea });
    if (typeof autosizeInput === 'function') autosizeInput();
    await submit();
    if (draft || keepImgs.length || keepFiles.length) {
      $('input').value = draft;
      if (typeof pendingImages !== 'undefined') pendingImages.push(...keepImgs);
      if (typeof pendingFiles !== 'undefined') pendingFiles.push(...keepFiles);
      if (typeof renderAttachments === 'function') renderAttachments();
      if (typeof autosizeInput === 'function') autosizeInput();
    }
  }
  $('cvAiPlan').onclick = () => (hideTip(), aiPlan());
  $('cvTipTry').onclick = () => (hideTip(), aiPlan());
  $('cvTipOk').onclick = hideTip;
  $('cvEmptyAi').onclick = aiPlan;
  $('cvEmptyAdd').onclick = () => addShot();

  // ---------- 键盘：Esc 关面板 / 关画布，Delete 删所选，⌘A 全选，⌘0 适应全部，⌘+ / ⌘- 缩放 ----------
  // 挂在 window 的捕获阶段：比设置等弹窗自己的 Esc 处理先执行，才能看到「上面还盖着弹窗」，不会弹窗关了画布也跟着关
  window.addEventListener('keydown', (e) => {
    if (!cv.open || e.defaultPrevented || e.isComposing) return;
    if (!$('cvModal').classList.contains('hidden')) {
      if (e.key === 'Escape') $('cvModal')._close?.();
      return;
    }
    // 画布上面盖着别的弹窗（设置等）、或者下拉框 / 弹出菜单正开着：键盘归它们
    if (document.querySelector('.modal:not(.hidden):not(#cvModal), .pick-pop')) return;
    const t = e.target;
    // 焦点在侧栏等画布以外的地方：不处理（侧栏里按 Delete 不该去删分镜）
    if (t && t !== document.body && !view.contains(t)) return;
    // 勾选框、按钮不算「正在打字」：勾几张再按 Delete 是最常见的用法
    const typing = t && (t.isContentEditable || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || (t.tagName === 'INPUT' && !/^(checkbox|radio|button|submit|range|color|file)$/i.test(t.type)));
    const mod = e.metaKey || e.ctrlKey;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (!$('cvMenu').classList.contains('hidden')) $('cvMenu').classList.add('hidden');
      else if (player) stopPlayer();
      else if (cv.pick) stopPick();
      else if (typing) t.blur();
      else if (cv.active) {
        cv.active = null;
        renderBoard();
        renderPanel(true);
      } else closeCanvas();
      return;
    }
    if (typing || player) return; // 打字时、全屏预览时其他快捷键不管
    if ((e.key === 'Delete' || e.key === 'Backspace') && cv.sel.length) {
      e.preventDefault();
      $('cvDelSel').click();
    } else if (mod && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      $('cvSelAll').click();
    } else if (e.key === '0' && !e.altKey) {
      // 缩放：带不带 Ctrl / ⌘ 都行（Mac 默认菜单里 ⌘0 / ⌘+ / ⌘- 是缩放整个窗口，可能被菜单先拦走，单按数字键两边都一样）
      e.preventDefault();
      fitAll();
    } else if ((e.key === '=' || e.key === '+') && !e.altKey) {
      e.preventDefault();
      zoomTo(cv.zoom + 0.1);
    } else if (e.key === '-' && !e.altKey) {
      e.preventDefault();
      zoomTo(cv.zoom - 0.1);
    }
  }, true);
  // 按钮提示里写上快捷键：Windows 显示 Ctrl，Mac 显示 ⌘
  {
    const isMac = /Mac/i.test(navigator.platform || navigator.userAgent);
    const k = isMac ? '⌘' : 'Ctrl+';
    $('cvZoomIn').title = T('canvasKeyZoomIn');
    $('cvZoomOut').title = T('canvasKeyZoomOut');
    $('cvFit').title = T('canvasKeyFit');
    $('cvSelAll').title = T('canvasKeySelAll', { k });
    $('cvDelSel').title = T('canvasKeyDel');
  }


  // ---------- 一键出片：先样片、再全片；顶部显示进度，跑完列出失败和质检问题（带重做价格） ----------
  const PIPE_STEPS = ['image', 'imgqa', 'video', 'qa', 'voice', 'compose'];
  function pipeCounts(pl) {
    const shot = (id) => cv.p.shots.find((s) => s.id === id);
    const ids = pl.targets.filter(shot);
    const imgIds = pl.imageIds.filter(shot).filter((id) => shot(id).image.prompt.trim());
    const vidIds = ids.filter((id) => shot(id).video.prompt.trim());
    const has = (s, k) => s.versions.some((v) => v.id === s.adopted[k] && v.status === 'done');
    const img = imgIds.filter((id) => has(shot(id), 'image')).length;
    const vid = vidIds.filter((id) => has(shot(id), 'video')).length;
    // 粗估剩余时间：图片约 25 秒一张、同时 3 张；视频约 150 秒一段、同时 2 段
    const eta = Math.ceil((imgIds.length - img) / 3) * 25 + Math.ceil((vidIds.length - vid) / 2) * 150;
    return { img, imgN: imgIds.length, vid, vidN: vidIds.length, eta };
  }
  function renderPipe() {
    const el = $('cvPipe');
    const pl = cv.p.pipeline;
    if (!pl || cv.pipeHide === pl.id) return setHtml(el, '');
    const stage = T(pl.stage === 'sample' ? 'canvasPipeSample' : 'canvasPipeAll');
    let html = '';
    if (pl.status === 'running') {
      const c = pipeCounts(pl);
      const steps = PIPE_STEPS.filter((k) => k !== 'compose' || pl.compose)
        .map((k) => `<span class="cvpl-step${k === pl.step ? ' on' : PIPE_STEPS.indexOf(k) < PIPE_STEPS.indexOf(pl.step) ? ' ok' : ''}">${esc(T('canvasPipeStepShort_' + k))}</span>`)
        .join('<i>›</i>');
      const prog = pl.step === 'image' ? T('canvasPipeProg', { a: c.img, b: c.imgN }) : pl.step === 'video' ? T('canvasPipeProg', { a: c.vid, b: c.vidN }) : '';
      const eta = c.eta > 0 && (pl.step === 'image' || pl.step === 'video') ? T('canvasPipeEta', { m: Math.max(1, Math.round(c.eta / 60)) }) : '';
      html = `<div class="cvpl run"><b>${esc(T('canvasPipeTitle', { stage }))}</b><span class="cvpl-steps">${steps}</span><span class="cvpl-prog">${esc([prog, eta].filter(Boolean).join(' · '))}</span><div class="spacer"></div><button type="button" class="small" data-a="cancel">${esc(T('cancel'))}</button></div>`;
    } else {
      const rows = [
        ...(pl.heldList || []).map((h, i) => `<div class="cvpl-row warn"><span>⏸ ${esc(T('canvasPipeHeld', { title: h.title, list: h.issues.map((x) => T(x.key, x)).join('；'), img: fmtN(h.image), vid: fmtN(h.video) }))}</span><button type="button" class="small" data-a="heldImg" data-i="${i}">${esc(T('canvasPipeHeldRedoImg'))}</button><button type="button" class="small primary" data-a="heldVid" data-i="${i}">${esc(T('canvasPipeHeldGoVideo'))}</button></div>`),
        ...(pl.failures || []).map((f, i) => `<div class="cvpl-row bad"><span>✗ ${esc(T('canvasPipeFail', { title: f.title, kind: T(f.kind === 'image' ? 'canvasImage' : f.kind === 'video' ? 'canvasVideo' : 'canvasVoiceShort'), e: f.error || '', n: fmtN(f.credits) }))}</span><button type="button" class="small" data-a="redo" data-i="f${i}">${esc(T('canvasPipeRedo'))}</button></div>`),
        ...(pl.issues || []).map((q, i) => `<div class="cvpl-row warn"><span>⚠ ${esc(T('canvasPipeIssue', { title: q.title, list: q.issues.map((x) => T(x.key, x)).join('；'), n: fmtN(q.credits) }))}</span><button type="button" class="small" data-a="redo" data-i="q${i}">${esc(T('canvasPipeRedo'))}</button></div>`),
      ].join('');
      const head = pl.status === 'done' ? T(pl.stage === 'sample' ? 'canvasPipeSampleDone' : 'canvasPipeDone') + (rows ? '' : ' · ' + T('canvasPipeAllOk')) : T('canvasPipeState', { stage, status: T('canvasPipeStatus_' + pl.status), step: T('canvasPipeStep_' + pl.step) });
      const next = pl.status === 'done' && pl.stage === 'sample' ? `<button type="button" class="small primary" data-a="full">${esc(T('canvasPipeGoFull'))}</button>` : '';
      html = `<div class="cvpl ${pl.status}"><b>${esc(head)}</b><div class="spacer"></div>${next}<button type="button" class="small ghost" data-a="hide">${esc(T('canvasGotIt'))}</button></div>${rows}`;
    }
    if (!setHtml(el, html)) return;
    for (const b of el.querySelectorAll('button')) {
      b.onclick = async () => {
        const a = b.dataset.a;
        if (a === 'cancel') {
          if (await confirmBox(T('canvasPipeCancelAsk'), T('canvasPipeCancelBtn'))) call('cancelProduce', cv.p.id);
        } else if (a === 'hide') {
          cv.pipeHide = pl.id;
          renderPipe();
        } else if (a === 'full') produceDialog('all');
        else if (a === 'heldImg' || a === 'heldVid') {
          const h = pl.heldList[+b.dataset.i];
          // 走正常的报价确认；确认生成了才从拦下的单子里去掉
          const started = await quoteAndGenerate([h.shot], a === 'heldImg' ? 'image' : 'video', { redo: a === 'heldImg' });
          if (started) call('releaseHeld', cv.p.id, h.shot);
        } else if (a === 'redo') {
          const i = b.dataset.i;
          const f = i[0] === 'f' ? pl.failures[+i.slice(1)] : { ...pl.issues[+i.slice(1)], kind: 'video' };
          if (f.kind === 'voice') call('generateVoices', cv.p.id, [f.shot]);
          else quoteAndGenerate([f.shot], f.kind, { redo: true });
        }
      };
    }
  }
  async function produceDialog(prefer) {
    flushSave();
    clearTimeout(saveTimer);
    await new Promise((r) => setTimeout(r, 150)); // 等刚才的修改存好，报价按最新的算
    const [qs, qa] = await Promise.all([call('produceQuote', cv.p.id, { stage: 'sample' }), call('produceQuote', cv.p.id, { stage: 'all' })]);
    if (!qs || !qa) return;
    if (qa.error) return showToast(qa.error);
    // 要做的都做好了（报价是 0）：不再让人在两个「0 额度」的选项里选，直接问要不要合成成片（本机合成，不扣额度）
    const doneShot = (s) => s.versions.some((v) => (v.id === s.adopted.video || v.id === s.adopted.image) && v.status === 'done');
    const blank = qa.targets.map((id) => cv.p.shots.find((s) => s.id === id)).filter((s) => s && !doneShot(s));
    if (!qa.total && blank.length < qa.targets.length) {
      const ok = await showModal(
        `<h3>${esc(T('canvasProduceBtn'))}</h3><p class="cvpd-done">${esc(T('canvasPDAllDone', { n: qa.targets.length - blank.length }))}</p>
         ${blank.length ? `<p class="cvq-note">${esc(T('canvasPDBlank', { list: blank.map((s) => s.title).join('、') }))}</p>` : ''}
         <div class="row"><div class="spacer"></div><button type="button" class="ghost" data-close>${esc(T('cancel'))}</button><button type="button" class="primary" data-ok>${esc(T('canvasPDComposeNow'))}</button></div>`,
      );
      if (!ok) return;
      // 合成按钮按当前勾选的镜头合成；这里是「全部」，先清掉勾选（合成按钮一点下去就读完勾选了）
      const sel = cv.sel;
      cv.sel = [];
      $('cvCompose').click();
      cv.sel = sel;
      return;
    }
    // 已经有做好的视频（样片看过了）：默认做全片
    const hasVideo = cv.p.shots.some((s) => s.versions.some((v) => v.kind === 'video' && v.status === 'done'));
    let stage = prefer || (hasVideo ? 'all' : 'sample');
    const parts = (q) =>
      [q.image.n ? T('canvasPQImage', { n: q.image.n, c: fmtN(q.image.credits) }) : '', q.video.n ? T('canvasPQVideo', { n: q.video.n, c: fmtN(q.video.credits), per: fmtN(q.video.perShot) }) : '', q.voice.n ? T('canvasPQVoice', { n: q.voice.n, c: fmtN(q.voice.credits) }) : '', q.qa?.n ? T('canvasPQQa', { n: q.qa.n, c: fmtN(q.qa.credits) }) : '']
        .filter(Boolean)
        .join(' · ') || T('canvasPQNothing');
    const opt = (k, q, label, tip) => `<label class="cvpd-opt"><input type="radio" name="cvpdStage" value="${k}" ${stage === k ? 'checked' : ''} /><div><b>${esc(label)} · ${esc(T('canvasPQCredits', { c: fmtN(q.total) }))}</b><span>${esc(tip)}</span><span class="cvpd-parts">${esc(parts(q))}</span></div></label>`;
    const rem = qa.remaining != null ? `<p class="cvq-rem">${esc(T('canvasRemaining', { n: fmtN(qa.remaining) }))}</p>` : '';
    const res = await showModal(
      `<h3>${esc(T('canvasProduceBtn'))}</h3>
       ${opt('sample', qs, T('canvasPDSample'), T('canvasPDSampleTip'))}
       ${opt('all', qa, T('canvasPDAll'), T('canvasPDAllTip'))}
       <label class="cvpd-redo"><input type="checkbox" id="cvpdRedo" /> ${esc(T('canvasPQAutoRedo'))}</label>
       <p class="cvq-note">${esc(T('canvasPDNote'))}</p>${rem}
       <div class="row"><div class="spacer"></div><button type="button" class="ghost" data-close>${esc(T('cancel'))}</button><button type="button" class="primary" data-ok>${esc(T('canvasPDStart'))}</button></div>`,
      (box) => () => ({ stage: box.querySelector('input[name=cvpdStage]:checked')?.value || stage, autoRedo: box.querySelector('#cvpdRedo').checked }),
    );
    if (!res) return;
    stage = res.stage;
    const q = stage === 'sample' ? qs : qa;
    if (q.remaining != null && q.remaining < q.total) return showToast(T('canvasPQShort', { need: fmtN(q.total), have: fmtN(q.remaining) }));
    // 合成用的画面比例跟分镜走（竖版短视频最常见）
    const first = cv.p.shots.find((s) => q.targets.includes(s.id));
    const aspect = ['9:16', '16:9', '1:1'].includes(first?.video?.aspect) ? first.video.aspect : '9:16';
    const r = await call('startProduce', cv.p.id, { stage, autoRedo: res.autoRedo, compose: { aspect, subtitles: 'voice', imageSec: 3, transition: 'fade', motion: true, background: 'blur' } });
    if (r?.error) showToast(r.error);
    else if (r) cv.pipeHide = null;
  }
  $('cvProduce').onclick = () => produceDialog();

  // ---------- 报价和生成 ----------
  async function quoteAndGenerate(shotIds, kind, opts = {}) {
    flushSave();
    clearTimeout(saveTimer);
    await new Promise((r) => setTimeout(r, 150)); // 等刚才的修改存好，报价按最新的描述算
    const q = await call('quote', cv.p.id, shotIds, kind, { redo: !!opts.redo });
    if (!q) return;
    if (q.error) return showToast(q.error);
    const kindName = T(kind === 'image' ? 'canvasImage' : 'canvasVideo');
    const rows = q.items.map((x) => `<tr><td>${esc(x.title)}</td><td>${esc(x.detail)}${x.refs ? ' · ' + esc(T('canvasRefsN', { n: x.refs })) : ''}${x.redo ? ` · <b class="cvq-redo">${esc(T('canvasRedoTag'))}</b>` : ''}</td><td class="num">${fmtN(x.credits)}</td></tr>`).join('');
    const skipped = q.skipped.length ? `<p class="cvq-skip">${esc(T('canvasSkipped'))}${q.skipped.map((x) => `${esc(x.title)}（${esc(x.reason)}）`).join('、')}</p>` : '';
    const short = q.remaining != null && q.remaining < q.total;
    const body = q.items.length
      ? `<table class="cvq"><thead><tr><th>${esc(T('canvasShot'))}</th><th>${esc(T('canvasParams'))}</th><th class="num">${esc(T('canvasCredits'))}</th></tr></thead><tbody>${rows}</tbody>
         <tfoot><tr><td colspan="2">${esc(T('canvasTotal'))}</td><td class="num"><b>${fmtN(q.total)}</b></td></tr></tfoot></table>
         ${q.remaining != null ? `<p class="cvq-rem${short ? ' short' : ''}">${esc(T('canvasRemaining', { n: fmtN(q.remaining) }))}${short ? ' · ' + esc(T('canvasNotEnough')) : ''}</p>` : ''}${skipped}
         ${q.redo ? `<p class="cvq-rem short">${esc(T('canvasRedoNote', { n: q.redo }))}</p>` : ''}
         <p class="cvq-note">${esc(T(kind === 'video' ? 'canvasQuoteNoteVid' : 'canvasQuoteNoteImg'))}</p>`
      : `<p>${esc(T('canvasNothingToGen'))}</p>${skipped}`;
    const ok = await showModal(
      `<h3>${esc(T('canvasQuoteTitle', { kind: kindName, n: q.items.length }))}</h3>${body}<div class="row"><div class="spacer"></div><button type="button" class="ghost" data-close>${esc(T('cancel'))}</button>${q.items.length && !short ? `<button type="button" class="primary" data-ok>${esc(T('canvasConfirmGenBtn'))}</button>` : ''}</div>`,
    );
    if (!ok) return;
    const n = await call('generate', cv.p.id, q.items.map((x) => x.id), kind);
    if (n) showToast(T('canvasGenStarted', { n, kind: kindName }), 'info');
    return !!n;
  }

  // ---------- 合成视频 ----------
  $('cvCompose').onclick = async () => {
    // 没选分镜：全部合成，定妆图分镜自动跳过；选了就只合选中的
    const plan = await call('composePlan', cv.p.id, cv.sel.length ? cv.sel.slice() : null);
    if (!plan) return;
    if (!plan.ffmpeg) {
      // 没有 ffmpeg：一键装到 Shuttle 自己的数据目录（不改系统、不要密码），装好接着合成
      const installed = await showModal(
        `<h3>${esc(T('canvasNeedFfmpeg'))}</h3><p>${esc(T('canvasNeedFfmpegBody'))}</p><div class="cvi-prog hidden" id="cviProg"><div class="cvi-bar"><i id="cviBar"></i></div><span id="cviText"></span></div>
        <div class="row"><div class="spacer"></div><button type="button" class="ghost" data-close>${esc(T('cancel'))}</button><button type="button" class="primary" id="cviGo">${esc(T('canvasInstallFfmpeg'))}</button></div>`,
        (box, done) => {
          box.querySelector('#cviGo').onclick = async () => {
            const go = box.querySelector('#cviGo');
            go.disabled = true;
            box.querySelector('#cviProg').classList.remove('hidden');
            box.querySelector('#cviText').textContent = T('canvasFfmpegResolving');
            const r = await window.api.canvasInstallFfmpeg();
            if (r?.error) {
              box.querySelector('#cviText').textContent = T('canvasFfmpegFailed', { e: r.error });
              go.disabled = false;
              go.textContent = T('canvasRetry');
              return;
            }
            done(true);
          };
        },
      );
      if (!installed) return;
      showToast(T('canvasFfmpegDone'), 'info');
      return $('cvCompose').click();
    }
    if (!plan.items.length) return showToast(T('canvasComposeEmpty'), 'info');
    let order = plan.items.slice();
    const render = () =>
      order
        .map(
          (it, i) => `<div class="cvm-it" data-i="${i}">${it.kind === 'image' ? `<img src="${fileUrl(it.path)}" />` : it.thumb ? `<img src="${fileUrl(it.thumb)}" />` : '<span class="cvs-v">▶</span>'}
          <span class="cvm-no">${i + 1}</span><span class="cvm-t">${esc(it.title)}${it.narration ? `<small>🎙 ${esc(it.narration)}</small>` : ''}</span><span class="cvm-k">${esc(T(it.kind === 'video' ? 'canvasVideo' : 'canvasImage'))}${it.native ? ` · ${esc(T('canvasVoiceNativeTag'))}` : it.voice ? ` · ${esc(T('canvasVoiceSec', { n: it.voice }))}` : ''}</span>
          <button type="button" class="small" data-mv="-1" ${i === 0 ? 'disabled' : ''}>↑</button><button type="button" class="small" data-mv="1" ${i === order.length - 1 ? 'disabled' : ''}>↓</button><button type="button" class="small" data-rm>×</button></div>`,
        )
        .join('');
    const ok = await showModal(
      `<h3>${esc(T('canvasComposeTitle'))}</h3>
      <p class="cvq-note">${esc(T('canvasComposeTip'))}</p>
      <div class="cvm-list" id="cvmList">${render()}</div>
      ${plan.skipped.length ? `<p class="cvq-skip">${esc(T('canvasComposeSkipped'))}${plan.skipped.map((x) => esc(x.title)).join('、')}</p>` : ''}
      ${plan.sheets?.length ? `<p class="cvq-skip">${esc(T('canvasComposeSheets', { list: plan.sheets.map((x) => x.title).join('、') }))}</p>` : ''}
      ${plan.voiceMissing?.length ? `<p class="cvq-skip cvm-novoice">${esc(T('canvasComposeNoVoice', { list: plan.voiceMissing.map((x) => x.title).join('、') }))} <button type="button" class="small primary" id="cvmVoiceNow">${esc(T('canvasVoiceFirst'))}</button></p>` : ''}
      <div class="cvp-grid cvm-opts"><label class="cvp-f"><span>${esc(T('canvasAspect'))}</span><select id="cvmAspect"><option value="16:9">${esc(T('canvasLandscape'))}</option><option value="9:16">${esc(T('canvasPortrait'))}</option><option value="1:1">${esc(T('canvasSquare'))}</option></select></label>
      <label class="cvp-f"><span>${esc(T('canvasSubLabel'))}</span><select id="cvmSub"><option value="voice">${esc(T('canvasSubVoice'))}</option><option value="title">${esc(T('canvasSubTitle'))}</option><option value="none">${esc(T('canvasSubNone'))}</option></select></label>
      <label class="cvp-f"><span>${esc(T('canvasImageSec'))}</span><input id="cvmSec" type="number" min="1" max="60" value="${cv.imageSec}" title="${esc(T('canvasImageSecTip'))}" /></label>
      <label class="cvp-f"><span>${esc(T('canvasTransition'))}</span><select id="cvmTrans"><option value="fade">${esc(T('canvasTransFade'))}</option><option value="none">${esc(T('canvasTransNone'))}</option></select></label>
      <label class="cvp-f"><span>${esc(T('canvasBg'))}</span><select id="cvmBg"><option value="blur">${esc(T('canvasBgBlur'))}</option><option value="black">${esc(T('canvasBgBlack'))}</option></select></label>
      <label class="cvp-f cvm-check"><span>${esc(T('canvasMotion'))}</span><label class="cvm-sw"><input type="checkbox" id="cvmMotion" checked /> ${esc(T('canvasMotionTip'))}</label></label>
      <label class="cvp-f"><span>${esc(T('canvasStyle'))}</span><select id="cvmStyle"><option value="">${esc(T('canvasStyleNormal'))}</option><option value="cctv">${esc(T('canvasStyleCctv'))}</option></select></label></div>
      <div class="cvm-cctv hidden" id="cvmCctv"><div class="cvp-grid cvm-texts"><label class="cvp-f"><span>${esc(T('canvasCctvDate'))}</span><input id="cvmCcDate" maxlength="30" placeholder="${esc(T('canvasCctvDatePh'))}" /></label>
      <label class="cvp-f"><span>${esc(T('canvasCctvCam'))}</span><input id="cvmCcCam" maxlength="30" placeholder="CAM-01" /></label>
      <label class="cvp-f"><span>${esc(T('canvasCctvTime'))}</span><input id="cvmCcTime" maxlength="8" placeholder="18:42:05" /></label></div>
      <label class="cvm-sw"><input type="checkbox" id="cvmCcNoSig" /> ${esc(T('canvasCctvNoSignal'))}</label>
      <p class="cvq-note">${esc(T('canvasCctvTip'))}</p></div>
      <div class="cvp-grid cvm-texts"><label class="cvp-f"><span>${esc(T('canvasSeriesTitle'))}</span><input id="cvmTitle" maxlength="30" placeholder="${esc(T('canvasSeriesTitlePh'))}" /></label>
      <label class="cvp-f"><span>${esc(T('canvasEndCard'))}</span><input id="cvmEnd" maxlength="60" placeholder="${esc(T('canvasEndCardPh'))}" /></label>
      <label class="cvp-f"><span>${esc(T('canvasEndSub'))}</span><input id="cvmEndSub" maxlength="80" placeholder="${esc(T('canvasEndSubPh'))}" /></label></div>
      <div class="cvm-music"><span class="cvm-ml">${esc(T('canvasMusic'))}</span><span id="cvmMusicName" class="cvm-mn"></span>
        <button type="button" class="small" id="cvmBgmOpen">${esc(T('canvasBgmLibrary'))}</button><button type="button" class="small ghost" id="cvmMusicPick">${esc(T('canvasMusicPick'))}</button><button type="button" class="small ghost hidden" id="cvmMusicClear">${esc(T('canvasMusicClear'))}</button>
        <label class="cvm-vol hidden" id="cvmVolWrap">${esc(T('canvasMusicVol'))}<input id="cvmVol" type="range" min="5" max="100" step="5" /></label></div>
      <div class="cvm-bgm hidden" id="cvmBgm"></div>
      <div class="row"><div class="spacer"></div><button type="button" class="ghost" data-close>${esc(T('cancel'))}</button><button type="button" class="primary" data-ok>${esc(T('canvasStartCompose'))}</button></div>`,
      (box, closeDlg) => {
        // 默认比例：按第一个分镜实际用的图片 / 视频的形状（竖的 → 9:16，方的 → 1:1），记住的优先
        const aspSel = box.querySelector('#cvmAspect');
        const savedAsp = (() => {
          try {
            return ((JSON.parse(localStorage.getItem('canvasComposePref') || '{}').byProject || {})[cv.p.id] || {}).aspect;
          } catch {
            return '';
          }
        })();
        aspSel.value = savedAsp || '16:9';
        if (!savedAsp) {
          const it0 = order[0];
          const probe = it0.kind === 'image' ? Object.assign(new Image(), { src: fileUrl(it0.path) }) : Object.assign(document.createElement('video'), { src: fileUrl(it0.path), preload: 'metadata' });
          const apply = () => {
            const w = probe.naturalWidth || probe.videoWidth;
            const h = probe.naturalHeight || probe.videoHeight;
            if (w && h) aspSel.value = h > w * 1.2 ? '9:16' : w > h * 1.2 ? '16:9' : '1:1';
          };
          probe.onload = apply;
          probe.onloadedmetadata = apply;
        }
        // 转场、字幕、背景音乐：记住上次的选择
        let pref = {};
        try {
          pref = JSON.parse(localStorage.getItem('canvasComposePref') || '{}');
        } catch {}
        let music = pref.music || '';
        let musicName = pref.musicName || '';
        box.querySelector('#cvmTrans').value = pref.transition || 'fade';
        // 有台词就默认台词字幕；标题、片尾按项目记住
        const hasLines = order.some((it) => it.narration);
        box.querySelector('#cvmSub').value = hasLines ? 'voice' : pref.subtitles && pref.subtitles !== 'voice' ? pref.subtitles : 'none';
        box.querySelector('#cvmBg').value = pref.background || 'blur';
        box.querySelector('#cvmMotion').checked = pref.motion !== false;
        const proj = (pref.byProject || {})[cv.p.id] || {};
        box.querySelector('#cvmTitle').value = proj.title ?? '';
        box.querySelector('#cvmEnd').value = proj.endCard ?? '';
        box.querySelector('#cvmEndSub').value = proj.endSub ?? '';
        // 监控风格：日期、摄像头、起始时间按项目记住
        const cc = proj.cctv || {};
        box.querySelector('#cvmStyle').value = proj.style || '';
        box.querySelector('#cvmCcDate').value = cc.date ?? '';
        box.querySelector('#cvmCcCam').value = cc.cam ?? '';
        box.querySelector('#cvmCcTime').value = cc.time ?? '';
        box.querySelector('#cvmCcNoSig').checked = !!cc.nosignal;
        const showStyle = () => box.querySelector('#cvmCctv').classList.toggle('hidden', box.querySelector('#cvmStyle').value !== 'cctv');
        box.querySelector('#cvmStyle').onchange = showStyle;
        showStyle();
        const vnow = box.querySelector('#cvmVoiceNow');
        if (vnow) vnow.onclick = () => (closeDlg(null), setTimeout(openVoiceDialog, 50));
        box.querySelector('#cvmVol').value = String(Math.round((pref.musicVolume ?? 0.35) * 100));
        const showMusic = () => {
          box.querySelector('#cvmMusicName').textContent = music ? (music.startsWith('bgm:') ? musicName || music.slice(4) : music.split(/[\\/]/).pop()) : T('canvasMusicNone');
          box.querySelector('#cvmMusicClear').classList.toggle('hidden', !music);
          box.querySelector('#cvmVolWrap').classList.toggle('hidden', !music);
        };
        showMusic();
        box.querySelector('#cvmMusicPick').onclick = async () => {
          const f = await window.api.canvasPickMusic();
          if (f) (music = f), (musicName = ''), showMusic();
        };
        box.querySelector('#cvmMusicClear').onclick = () => ((music = ''), (musicName = ''), showMusic());
        // 曲库：按情绪分组，点「试听」才下载那一首（下过的存在本机），「用这首」选中
        const bgmBox = box.querySelector('#cvmBgm');
        const player = new Audio();
        let playing = '';
        let cat = null;
        let mood = '';
        const stop = () => {
          player.pause();
          playing = '';
          renderBgm();
        };
        player.onended = stop;
        // 弹窗关掉时停止试听
        new MutationObserver((_m, ob) => {
          if (!box.isConnected) player.pause(), ob.disconnect();
        }).observe(document.body, { childList: true, subtree: true });
        const mmss = (n) => ((n = Math.round(n)), `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`);
        function renderBgm() {
          if (!cat) return;
          const zh = document.documentElement.lang !== 'en';
          const tabs = cat.moods.map((m) => `<button type="button" class="small${m.id === mood ? ' primary' : ' ghost'}" data-mood="${esc(m.id)}">${esc(zh ? m.zh : m.en)}</button>`).join('');
          const rows = cat.tracks
            .filter((t) => t.mood === mood)
            .map((t) => `<div class="cvm-bt${music === 'bgm:' + t.id ? ' on' : ''}"><span class="cvm-btn">${esc(t.title)}</span><span class="cvm-btd">${mmss(t.seconds)}</span>
              <button type="button" class="small ghost" data-play="${esc(t.id)}">${esc(playing === t.id ? T('canvasBgmStop') : T('canvasBgmPreview'))}</button>
              <button type="button" class="small" data-use="${esc(t.id)}">${esc(T('canvasBgmUse'))}</button></div>`)
            .join('');
          bgmBox.innerHTML = `<div class="cvm-bgt">${tabs}</div><div class="cvm-bgl">${rows}</div><p class="cvq-note">${esc(T('canvasBgmNote'))}</p>`;
        }
        bgmBox.onclick = async (e) => {
          const b = e.target.closest('button');
          if (!b) return;
          if (b.dataset.mood) return (mood = b.dataset.mood), renderBgm();
          const t = cat.tracks.find((x) => x.id === (b.dataset.play || b.dataset.use));
          if (!t) return;
          if (b.dataset.use) {
            music = 'bgm:' + t.id;
            musicName = t.title;
            showMusic();
            return renderBgm();
          }
          if (playing === t.id) return stop();
          b.textContent = T('canvasBgmFetching');
          const r = await window.api.bgmGet(t.id);
          if (r?.error) return showToast(T('canvasBgmFail', { e: r.error })), renderBgm();
          player.src = fileUrl(r.path);
          player.play().catch(() => {});
          playing = t.id;
          renderBgm();
        };
        box.querySelector('#cvmBgmOpen').onclick = async () => {
          if (!bgmBox.classList.toggle('hidden')) {
            if (!cat) {
              bgmBox.innerHTML = `<p class="cvq-note">${esc(T('canvasBgmLoading'))}</p>`;
              const r = await window.api.bgmList();
              if (!r || r.error) return (bgmBox.innerHTML = `<p class="cvq-note">${esc(T('canvasBgmLoadFail', { e: r?.error || '' }))}</p>`);
              cat = r;
              mood = (music.startsWith('bgm:') && cat.tracks.find((t) => 'bgm:' + t.id === music)?.mood) || cat.moods[0]?.id || '';
            }
            renderBgm();
          } else player.pause(), (playing = '');
        };
        box.querySelector('#cvmList').onclick = (e) => {
          const b = e.target.closest('button');
          if (!b) return;
          const i = Number(b.closest('.cvm-it').dataset.i);
          if (b.dataset.rm != null) order.splice(i, 1);
          else {
            const j = i + Number(b.dataset.mv);
            [order[i], order[j]] = [order[j], order[i]];
          }
          box.querySelector('#cvmList').innerHTML = render();
        };
        return () => {
          const o = {
            aspect: box.querySelector('#cvmAspect').value,
            sec: Number(box.querySelector('#cvmSec').value) || 3,
            transition: box.querySelector('#cvmTrans').value,
            subtitles: box.querySelector('#cvmSub').value,
            background: box.querySelector('#cvmBg').value,
            motion: box.querySelector('#cvmMotion').checked,
            title: box.querySelector('#cvmTitle').value.trim(),
            endCard: box.querySelector('#cvmEnd').value.trim(),
            endSub: box.querySelector('#cvmEndSub').value.trim(),
            style: box.querySelector('#cvmStyle').value,
            cctv: { date: box.querySelector('#cvmCcDate').value.trim(), cam: box.querySelector('#cvmCcCam').value.trim(), time: box.querySelector('#cvmCcTime').value.trim(), nosignal: box.querySelector('#cvmCcNoSig').checked },
            music,
            musicName,
            musicVolume: Number(box.querySelector('#cvmVol').value) / 100,
          };
          try {
            const byProject = { ...(pref.byProject || {}), [cv.p.id]: { title: o.title, endCard: o.endCard, endSub: o.endSub, aspect: o.aspect, style: o.style, cctv: o.cctv } };
            localStorage.setItem('canvasComposePref', JSON.stringify({ transition: o.transition, subtitles: o.subtitles, background: o.background, motion: o.motion, music: o.music, musicName: o.musicName, musicVolume: o.musicVolume, byProject }));
          } catch {}
          return o;
        };
      },
    );
    if (!ok || !order.length) return;
    cv.imageSec = ok.sec;
    const r = await call('compose', cv.p.id, { shotIds: order.map((x) => x.id), aspect: ok.aspect, imageSec: ok.sec, transition: ok.transition, subtitles: ok.subtitles, music: ok.music, musicVolume: ok.musicVolume, background: ok.background, motion: ok.motion, title: ok.title, endCard: ok.endCard, endSub: ok.endSub, ...(ok.style === 'cctv' ? { cctv: ok.cctv } : {}) });
    if (r?.error) showToast(r.error === 'no_ffmpeg' ? T('canvasNeedFfmpeg') : r.error);
    else if (r) showToast(T('canvasComposeStarted'), 'info');
  };

  // ---------- 台词配音（整个项目一个音色） ----------
  async function openVoiceDialog() {
    if (typeof currentUser !== 'undefined' && !currentUser) return showToast(T('needLogin'), 'info');
    flushSave();
    const withLine = cv.p.shots.filter((s) => s.narration && s.narration.trim());
    if (!withLine.length) return showToast(T('canvasVoiceNoLines'), 'info');
    const groups = { mandarin: [], dialect: [], english: [] };
    for (const v of cv.p.voices || []) (/英语/.test(v.label) ? groups.english : /话|粤语|闽南/.test(v.label) ? groups.dialect : groups.mandarin).push(v);
    const opt = (v) => `<option value="${esc(v.id)}">${esc(v.id)} · ${esc(v.label)}</option>`;
    let q = await call('voiceQuote', cv.p.id, null);
    const listHtml = () =>
      withLine
        .map((s) => {
          const need = q?.shots?.some((x) => x.id === s.id);
          return `<div class="cvv-it"><b>${esc(s.title)}</b><span>${esc(s.narration.trim())}</span><i class="${need ? 'need' : 'ok'}">${esc(need ? T('canvasVoiceWill') : s.nativeVoice ? T('canvasVoiceNativeTag') : T('canvasVoiceSec', { n: s.voice?.duration || 0 }))}</i></div>`;
        })
        .join('');
    const sumText = () => (q?.shots?.length ? T('canvasVoiceSum', { n: q.shots.length, cost: q.credits != null ? fmtN(q.credits) : '?' }) : T('canvasVoiceAllDone'));
    let listenAu = null;
    const ok = await showModal(
      `<h3>${esc(T('canvasVoiceTitle'))}</h3><p class="cvq-note">${esc(T('canvasVoiceTip'))}</p>
      <label class="cvp-f"><span>${esc(T('canvasVoicePick'))}</span><select id="cvvVoice">
        <optgroup label="${esc(T('canvasVoiceMandarin'))}">${groups.mandarin.map(opt).join('')}</optgroup>
        <optgroup label="${esc(T('canvasVoiceDialect'))}">${groups.dialect.map(opt).join('')}</optgroup>
        <optgroup label="${esc(T('canvasVoiceEnglish'))}">${groups.english.map(opt).join('')}</optgroup></select></label>
      <button type="button" class="small cvv-listen" id="cvvListen">▶ ${esc(T('canvasVoiceListen'))}</button>
      <div class="cvv-list" id="cvvList">${listHtml()}</div>
      <p class="cvq-note" id="cvvSum">${esc(sumText())}</p>
      <div class="row"><div class="spacer"></div><button type="button" class="ghost" data-close>${esc(T('cancel'))}</button><button type="button" class="primary" data-ok id="cvvGo">${esc(T('canvasVoiceGo'))}</button></div>`,
      (box) => {
        const sel = box.querySelector('#cvvVoice');
        sel.value = (cv.p.voiceCfg && cv.p.voiceCfg.voice) || 'Cherry';
        // 试听：随客户端带的一句样音，不花额度
        const lb = box.querySelector('#cvvListen');
        const au = (listenAu = new Audio());
        const idle = () => (lb.textContent = '▶ ' + T('canvasVoiceListen'));
        au.onended = au.onerror = idle;
        lb.onclick = () => {
          if (!au.paused) return au.pause(), idle();
          au.src = `samples/voices/${encodeURIComponent(sel.value)}.mp3`;
          au.play().then(() => (lb.textContent = '■ ' + T('canvasVoiceListenStop'))).catch(idle);
        };

        const go = box.querySelector('#cvvGo');
        go.disabled = !q?.shots?.length;
        // 换音色：所有台词都要按新音色重配，价格跟着变
        sel.onchange = async () => {
          await call('setVoiceCfg', cv.p.id, { voice: sel.value });
          q = await call('voiceQuote', cv.p.id, null);
          box.querySelector('#cvvList').innerHTML = listHtml();
          box.querySelector('#cvvSum').textContent = sumText();
          go.disabled = !q?.shots?.length;
        };
        return () => ({ voice: sel.value });
      },
    );
    listenAu?.pause();
    if (!ok) return;
    await call('setVoiceCfg', cv.p.id, { voice: ok.voice });
    const r = await call('generateVoices', cv.p.id, null);
    if (r?.error) showToast(r.error);
    else if (r?.started) showToast(T('canvasVoiceStarted', { n: r.started }), 'info');
  }
  $('cvVoice').onclick = openVoiceDialog;

  // ---------- 画风：带样图的卡片，点一张就写进项目设置 ----------
  async function openStyleDialog() {
    const cur = cv.p.style || '';
    const L = lang() === 'en' ? 'en' : 'zh';
    const card = (st) => `<button type="button" class="cvs-card${cur === st.id ? ' on' : ''}" data-ok="${esc(st.id)}" title="${esc(st.prompt[L])}"><img src="samples/styles/${esc(st.id)}.jpg" alt="" /><span>${esc(st[L])}</span></button>`;
    let picked = null;
    await showModal(
      `<h3>${esc(T('canvasStyleTitle'))}</h3><p class="cvq-note">${esc(T('canvasStyleTip'))}</p>
      <div class="cvs-grid">${window.CanvasStyles.STYLES.map(card).join('')}
        <button type="button" class="cvs-card cvs-none${cur ? '' : ' on'}" data-ok=""><div class="cvs-blank">${esc(T('canvasStyleNoneTip'))}</div><span>${esc(T('canvasStyleNone'))}</span></button></div>
      <div class="row"><div class="spacer"></div><button type="button" class="ghost" data-close>${esc(T('cancel'))}</button></div>`,
      (box) => {
        for (const b of box.querySelectorAll('.cvs-card')) b.addEventListener('click', () => (picked = b.dataset.ok), true);
      },
    );
    if (picked == null || picked === cur) return;
    const r = await call('setStyle', cv.p.id, picked);
    if (r == null) return;
    cv.p.style = r;
    const st = window.CanvasStyles.byId(r);
    showToast(st ? T('canvasStyleSet', { name: st[L] }) : T('canvasStyleCleared'), 'info');
    renderTop();
  }
  $('cvStyle').onclick = openStyleDialog;

  // ---------- 播放已采用作品 ----------
  let player = null;
  function stopPlayer() {
    if (!player) return;
    clearTimeout(player.timer);
    player.el.remove();
    player = null;
  }
  $('cvPlay').onclick = () => {
    const items = cv.p.shots.map((s) => ({ s, v: verOf(s, 'video') || verOf(s, 'image') })).filter((x) => x.v);
    if (!items.length) return showToast(T('canvasPlayNone'), 'info');
    stopPlayer();
    const el = document.createElement('div');
    el.className = 'cv-player';
    el.innerHTML = `<div class="cvpl-box"><div class="cvpl-stage" id="cvplStage"></div><div class="cvpl-bar"><span id="cvplTitle"></span><div class="spacer"></div>
      <button type="button" class="small" id="cvplPrev">${esc(T('canvasPrev'))}</button><button type="button" class="small" id="cvplNext">${esc(T('canvasNext'))}</button>
      <button type="button" class="small" id="cvplAgain">${esc(T('canvasReplay'))}</button><button type="button" class="small" id="cvplClose">${esc(T('canvasClosePreview'))}</button></div></div>`;
    document.body.append(el);
    player = { el, i: 0, timer: null };
    const show = (i) => {
      clearTimeout(player.timer);
      if (i >= items.length) {
        $('cvplTitle').textContent = T('canvasPlayEnd');
        return;
      }
      player.i = Math.max(0, i);
      const { s, v } = items[player.i];
      $('cvplTitle').textContent = `${player.i + 1}/${items.length} · ${s.title}`;
      if (v.kind === 'video') {
        $('cvplStage').innerHTML = `<video src="${fileUrl(v.path)}" autoplay playsinline controls></video>`;
        $('cvplStage').querySelector('video').onended = () => show(player.i + 1);
      } else {
        $('cvplStage').innerHTML = `<img src="${fileUrl(v.path)}" />`;
        player.timer = setTimeout(() => show(player.i + 1), cv.imageSec * 1000);
      }
    };
    $('cvplPrev').onclick = () => show(player.i - 1);
    $('cvplNext').onclick = () => show(player.i + 1);
    $('cvplAgain').onclick = () => show(0);
    $('cvplClose').onclick = stopPlayer;
    show(0);
  };

  // ---------- 弹窗：返回 true / 自定义值 / null ----------
  function showModal(html, setup) {
    return new Promise((resolve) => {
      const m = $('cvModal');
      const box = $('cvModalBox');
      box.innerHTML = html;
      m.classList.remove('hidden');
      let getter = null;
      const done = (v) => {
        m.classList.add('hidden');
        box.innerHTML = '';
        resolve(v);
      };
      m._close = () => done(null);
      getter = setup ? setup(box, done) : null;
      if (typeof getter !== 'function') getter = null;
      for (const b of box.querySelectorAll('[data-close]')) b.onclick = () => done(null);
      // 焦点移进弹窗：按 Enter 是确定，也不会再次触发后面打开弹窗的那个按钮（有输入框的弹窗由 setup 自己聚焦）
      setTimeout(() => {
        if (!box.contains(document.activeElement)) (box.querySelector('[data-ok]') || box.querySelector('[data-close]'))?.focus();
      }, 0);
      for (const b of box.querySelectorAll('[data-ok]')) b.onclick = () => done(getter ? getter() : true);
      let downOnBg = false;
      m.onmousedown = (e) => (downOnBg = e.target === m);
      m.onclick = (e) => e.target === m && downOnBg && done(null);
    });
  }

  function renderAll() {
    if (!cv.p) return;
    renderTop();
    renderPipe();
    renderBoard();
    renderBar();
    renderSeq();
    renderComposes();
    renderAssets();
    renderPanel(false);
  }
  // 刷新「已保存 x 分钟前」
  setInterval(() => cv.open && cv.p && ($('cvSaved').textContent = T('canvasSavedAt', { t: ago(cv.p.updatedAt) })), 30000);

  window.canvasUI = { open: openCanvas, close: closeCanvas, state: cv };
})();
