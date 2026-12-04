// 隐藏的录制页：拿到屏幕 / 窗口的画面流，用 MediaRecorder 录成 webm，每秒把数据交给主进程写文件
let rec = null;
let stream = null;
window.deskrec.onStart(async ({ sourceId, fps, maxWidth, maxHeight }) => {
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: sourceId, maxWidth, maxHeight, maxFrameRate: fps, minFrameRate: Math.min(5, fps) } },
    });
    const types = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
    const mimeType = types.find((t) => MediaRecorder.isTypeSupported(t)) || '';
    rec = new MediaRecorder(stream, { ...(mimeType ? { mimeType } : {}), videoBitsPerSecond: 8_000_000 });
    rec.ondataavailable = async (e) => {
      if (e.data && e.data.size) window.deskrec.chunk(new Uint8Array(await e.data.arrayBuffer()));
    };
    rec.onstop = () => {
      stream?.getTracks().forEach((t) => t.stop());
      // 最后一块数据的 ondataavailable 先于 onstop 触发，但读数据是异步的：稍等再报告结束
      setTimeout(() => window.deskrec.done(), 400);
    };
    // 被录的窗口关掉了：画面流结束，当作停止
    stream.getVideoTracks()[0]?.addEventListener('ended', () => rec?.state === 'recording' && rec.stop());
    rec.start(1000);
    window.deskrec.started();
  } catch (e) {
    window.deskrec.fail(e && e.message ? e.message : e);
  }
});
window.deskrec.onStop(() => {
  if (rec && rec.state !== 'inactive') rec.stop();
  else window.deskrec.done();
});
