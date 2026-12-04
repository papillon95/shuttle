// 录整个屏幕 / 其他程序的窗口（screen_record 的 area=screen / app）。
//
// 用系统的屏幕采集（和截图提问同一个能力，macOS 需要「屏幕录制」权限）：一个隐藏的小窗口拿到画面流，
// 用 MediaRecorder 连续录成 webm，数据交给主进程写文件；停止后由 screenrec.js 用 ffmpeg 转成 MP4。
// 录制期间屏幕顶上有一条「正在录屏」提示（带计时和停止按钮），这条提示本身不会被录进去（setContentProtection）。
const fs = require('fs');
const path = require('path');
const { BrowserWindow, desktopCapturer, screen, systemPreferences, ipcMain, shell, session } = require('electron');

let cur = null;
let inited = false;

// 录制页用单独的会话：主界面的会话只许主窗口用麦克风，其他媒体请求一律拒绝；这里只放行「录制页拿屏幕画面」
const PARTITION = 'shuttle-deskrec';
const isRecorder = (wc) => !!cur && !!cur.win && !cur.win.isDestroyed() && wc === cur.win.webContents;
function init() {
  if (inited) return;
  inited = true;
  const ses = session.fromPartition(PARTITION);
  ses.setPermissionRequestHandler((wc, permission, callback) => callback(permission === 'media' && isRecorder(wc)));
  ses.setPermissionCheckHandler((wc, permission) => permission === 'media' && isRecorder(wc));
  const mine = (e) => cur && cur.win && !cur.win.isDestroyed() && e.sender === cur.win.webContents;
  ipcMain.on('deskrec:chunk', (e, buf) => {
    if (!mine(e) || !cur.out) return;
    cur.bytes += buf.byteLength || buf.length || 0;
    cur.out.write(Buffer.from(buf));
  });
  ipcMain.on('deskrec:started', (e) => mine(e) && cur.onStarted?.());
  ipcMain.on('deskrec:fail', (e, msg) => mine(e) && cur.onFail?.(msg));
  ipcMain.on('deskrec:done', (e) => mine(e) && cur.onDone?.());
  ipcMain.on('deskrec:stop-click', (e) => {
    if (cur && cur.badge && !cur.badge.isDestroyed() && e.sender === cur.badge.webContents) cur.onBadgeStop?.();
  });
}

/** macOS 的屏幕录制权限：granted / denied / restricted / not-determined；其他系统都当 granted */
function permission() {
  if (process.platform !== 'darwin') return 'granted';
  try {
    return systemPreferences.getMediaAccessStatus('screen');
  } catch {
    return 'granted';
  }
}
const openPermissionSettings = () => shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture');

/** 能录的屏幕和窗口（窗口只列有标题的，去掉 Shuttle 自己的小窗口） */
async function listSources() {
  const list = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: false });
  const displays = screen.getAllDisplays();
  return list
    .filter((s) => s.id.startsWith('screen') || (s.name && !/^Shuttle (recorder)?$/.test(s.name)))
    .map((s) => {
      const d = s.id.startsWith('screen') ? displays.find((x) => String(x.id) === String(s.display_id)) : null;
      return { id: s.id, name: s.name, kind: s.id.startsWith('screen') ? 'screen' : 'window', displayId: s.display_id || '', ...(d ? { width: Math.round(d.size.width * d.scaleFactor), height: Math.round(d.size.height * d.scaleFactor), primary: d.id === screen.getPrimaryDisplay().id } : {}) };
    });
}

function badgeWindow(displayId, info) {
  const d = screen.getAllDisplays().find((x) => String(x.id) === String(displayId)) || screen.getPrimaryDisplay();
  const W = 340;
  const H = 52;
  const b = new BrowserWindow({
    x: Math.round(d.workArea.x + (d.workArea.width - W) / 2),
    y: d.workArea.y + 8,
    width: W,
    height: H,
    frame: false,
    transparent: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    focusable: false,
    hasShadow: false,
    show: false,
    webPreferences: { preload: path.join(__dirname, 'deskrec-preload.js'), contextIsolation: true, nodeIntegration: false },
  });
  b.setContentProtection(true); // 提示条不录进视频
  b.setAlwaysOnTop(true, 'screen-saver');
  b.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  b.loadFile(path.join(__dirname, 'renderer', 'recbadge.html'));
  b.webContents.once('did-finish-load', () => {
    b.webContents.send('deskrec:info', info);
    b.showInactive();
  });
  return b;
}

/**
 * 开始录。source：listSources 里的一项；file：webm 写到哪；info：提示条上的文字 { what, stopText }；
 * onBadgeStop：用户点了提示条上的「停止」。返回 Promise（开始录了才 resolve；拿不到画面会 reject）
 */
function start({ source, file, fps = 15, maxWidth = 2560, maxHeight = 1600, info, onBadgeStop }) {
  init();
  if (cur) return Promise.reject(new Error('already_recording'));
  const win = new BrowserWindow({
    show: false,
    width: 320,
    height: 200,
    title: 'Shuttle recorder',
    skipTaskbar: true,
    webPreferences: { preload: path.join(__dirname, 'deskrec-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false, partition: PARTITION },
  });
  cur = { win, file, out: fs.createWriteStream(file), bytes: 0, onBadgeStop };
  const c = cur;
  return new Promise((resolve, reject) => {
    const fail = (msg) => {
      clearTimeout(t);
      cleanup(c);
      reject(new Error(msg || 'capture_failed'));
    };
    const t = setTimeout(() => fail('capture_timeout'), 15000);
    c.onFail = fail;
    c.onStarted = () => {
      clearTimeout(t);
      c.onFail = null;
      c.badge = badgeWindow(source.kind === 'screen' ? source.displayId || '' : screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id, info);
      resolve();
    };
    win.loadFile(path.join(__dirname, 'renderer', 'deskrec.html'));
    win.webContents.once('did-finish-load', () => win.webContents.send('deskrec:start', { sourceId: source.id, fps, maxWidth, maxHeight }));
    win.on('closed', () => {
      if (cur === c && !c.stopping) c.onBadgeStop?.(); // 意外关掉：当作停止
    });
  });
}

function cleanup(c) {
  try {
    if (c.badge && !c.badge.isDestroyed()) c.badge.destroy();
  } catch {}
  try {
    if (c.win && !c.win.isDestroyed()) c.win.destroy();
  } catch {}
  try {
    c.out?.end();
  } catch {}
  if (cur === c) cur = null;
}

/** 停止：等录制页把最后的数据交过来，关掉文件。返回写好的 webm 大小（字节） */
function stop() {
  const c = cur;
  if (!c) return Promise.resolve(0);
  if (c.stopping) return c.stopping;
  c.stopping = new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(t);
      try {
        if (c.badge && !c.badge.isDestroyed()) c.badge.destroy();
      } catch {}
      c.out.end(() => {
        try {
          if (c.win && !c.win.isDestroyed()) c.win.destroy();
        } catch {}
        if (cur === c) cur = null;
        resolve(c.bytes);
      });
    };
    const t = setTimeout(finish, 8000);
    c.onDone = finish;
    if (c.win && !c.win.isDestroyed()) c.win.webContents.send('deskrec:stop');
    else finish();
  });
  return c.stopping;
}

module.exports = { listSources, permission, openPermissionSettings, start, stop, isActive: () => !!cur };
