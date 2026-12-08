// 发布插件市场：把 plugins/ 下每个插件打成 zip，连同 market.json 传到 COS 的 shuttle/plugins/
//   node scripts/publish-plugins.mjs            打包并上传
//   node scripts/publish-plugins.mjs --dry      只打包到 dist/plugins，不上传（看看内容）
// 客户端「连接器 → 插件 → 发现」读的就是这里的 market.json（不经过后端）
// 密钥同 upload-site-asset.mjs（环境变量或主仓库配置文件，不打印）
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'plugins');
const OUT = path.join(ROOT, 'dist', 'plugins');
const BASE = 'https://mamahug-1256157831.cos.ap-guangzhou.myqcloud.com/shuttle/plugins/';
const dry = process.argv.includes('--dry');

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const market = [];
for (const name of fs.readdirSync(SRC).sort()) {
  const dir = path.join(SRC, name);
  const mf = path.join(dir, 'plugin.json');
  if (!fs.existsSync(mf)) continue;
  const p = JSON.parse(fs.readFileSync(mf, 'utf8'));
  if (p.name !== name) throw new Error(`${name}: plugin.json 里的 name 要和文件夹同名`);
  if (!p.version) throw new Error(`${name}: 缺 version`);
  const zip = `${name}-${p.version}.zip`;
  // 用 Python zipfile 打包：中文文件名会带 UTF-8 标记，Windows 自带 tar 解压才不乱码；排除 .DS_Store
  const py = 'import os,sys,zipfile\nout,name=sys.argv[1],sys.argv[2]\nwith zipfile.ZipFile(out,"w",zipfile.ZIP_DEFLATED) as z:\n  for r,ds,fs in os.walk(name):\n    ds.sort()\n    for f in sorted(fs):\n      if f!=".DS_Store": z.write(os.path.join(r,f))\n';
  fs.rmSync(path.join(OUT, zip), { force: true });
  execFileSync('python3', ['-I', '-c', py, path.join(OUT, zip), name], { cwd: SRC });
  market.push({
    name,
    displayName: p.displayName || name,
    ...(p.displayNameEn ? { displayNameEn: p.displayNameEn } : {}),
    description: p.description || '',
    ...(p.descriptionEn ? { descriptionEn: p.descriptionEn } : {}),
    version: p.version,
    author: p.author || '',
    ...(p.color ? { color: p.color } : {}),
    source: BASE + zip,
  });
}
fs.writeFileSync(path.join(OUT, 'market.json'), JSON.stringify({ updatedAt: new Date().toISOString(), plugins: market }, null, 2));
console.log(`打包了 ${market.length} 个插件 → ${OUT}`);
if (dry) process.exit(0);

const upload = (file, rel, extraEnv = {}) =>
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'upload-site-asset.mjs'), file, rel], { stdio: 'inherit', env: { ...process.env, COS_PREFIX: 'shuttle/plugins/', ...extraEnv } });
for (const m of market) upload(path.join(OUT, `${m.name}-${m.version}.zip`), `${m.name}-${m.version}.zip`);
upload(path.join(OUT, 'market.json'), 'market.json', { COS_CACHE: 'no-cache' });
