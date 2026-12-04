// 录屏（整个屏幕 / 其他窗口）用的两个小窗口的 preload：隐藏的录制页、屏幕角上的「正在录屏」条
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('deskrec', {
  // 录制页
  onStart: (fn) => ipcRenderer.on('deskrec:start', (_e, opts) => fn(opts)),
  onStop: (fn) => ipcRenderer.on('deskrec:stop', () => fn()),
  chunk: (buf) => ipcRenderer.send('deskrec:chunk', buf),
  started: () => ipcRenderer.send('deskrec:started'),
  done: () => ipcRenderer.send('deskrec:done'),
  fail: (msg) => ipcRenderer.send('deskrec:fail', String(msg || '')),
  // 「正在录屏」条
  onInfo: (fn) => ipcRenderer.on('deskrec:info', (_e, info) => fn(info)),
  stopClicked: () => ipcRenderer.send('deskrec:stop-click'),
});
