// 屏幕角上的「正在录屏」条：显示录的是什么、录了多久，点「停止」结束
let t0 = Date.now();
window.deskrec.onInfo((info) => {
  t0 = Date.now() - (info.elapsed || 0);
  document.getElementById('what').textContent = info.what || '';
  document.getElementById('stop').textContent = info.stopText || 'Stop';
});
setInterval(() => {
  const s = Math.floor((Date.now() - t0) / 1000);
  document.getElementById('time').textContent = `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}, 500);
document.getElementById('stop').onclick = () => window.deskrec.stopClicked();
