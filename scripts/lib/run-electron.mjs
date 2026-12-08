// 用 Electron 跑 scripts/e2e/ 下的网页端到端测试，把输出原样打出来，失败就返回非 0
import { spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

export function runElectronSpec(spec, timeout = 180000) {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const electron = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'electron.cmd' : 'electron');
  const r = spawnSync(electron, [path.join(root, 'scripts', 'e2e', spec)], { encoding: 'utf8', timeout, env: { ...process.env, ELECTRON_ENABLE_LOGGING: '' } });
  const out = (r.stdout || '').split('\n').filter((l) => /^(ok|FAIL) -|全部通过|项失败|^\s/.test(l) || l.startsWith('  '));
  console.log(out.join('\n'));
  if (r.status !== 0) {
    if (!out.some((l) => l.startsWith('FAIL'))) console.error('Electron 异常退出', r.signal || r.status, (r.stderr || '').slice(-800));
    process.exit(1);
  }
}
