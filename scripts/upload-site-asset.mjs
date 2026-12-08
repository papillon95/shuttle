// 把官网用的静态大文件（视频、封面）传到 COS 的 shuttle/site/ 下，返回公开地址
//   node scripts/upload-site-asset.mjs <本地文件> <COS 上的路径，如 videos/promo.mp4> [...更多成对参数]
// 传到别的目录：COS_PREFIX=shuttle/runtimes/ node scripts/upload-site-asset.mjs ...（比如按需安装的组件包）
// 密钥：COS_SECRET_ID / COS_SECRET_KEY 优先读环境变量；在 mamahug 主仓库里运行、又没设置时，从 ruoyi-admin 的配置文件里读（和 ship.mjs 一样，不打印）
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import COS from 'cos-nodejs-sdk-v5';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MONO = path.resolve(ROOT, '..');
const BUCKET = process.env.COS_BUCKET || 'mamahug-1256157831';
const REGION = process.env.COS_REGION || 'ap-guangzhou';
const BASE = `https://${BUCKET}.cos.${REGION}.myqcloud.com/`;
function yamlValue(file, parents, key) {
  if (!fs.existsSync(file)) return undefined;
  let depth = 0;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = /^(\s*)([\w-]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    if (depth < parents.length && m[2] === parents[depth]) depth++;
    else if (depth === parents.length && m[2] === key) return m[3].replace(/\s+#.*$/, '').replace(/^\$\{[A-Z_]+:(.*)\}$/, '$1').replace(/^["']|["']$/g, '');
  }
}
const cfg = path.join(MONO, 'ruoyi-admin/src/main/resources/application.yml');
const id = process.env.COS_SECRET_ID || yamlValue(cfg, ['tencent', 'cos'], 'secret-id');
const key = process.env.COS_SECRET_KEY || yamlValue(cfg, ['tencent', 'cos'], 'secret-key');
if (!id || !key) throw new Error('缺少 COS 密钥');
const cos = new COS({ SecretId: id, SecretKey: key });
const TYPES = { zip: 'application/zip', json: 'application/json', gz: 'application/gzip', mp4: 'video/mp4', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', mp3: 'audio/mpeg' };
const args = process.argv.slice(2);
if (!args.length || args.length % 2) throw new Error('用法：node scripts/upload-site-asset.mjs <本地文件> <COS 路径> ...');
for (let i = 0; i < args.length; i += 2) {
  const [file, rel] = [args[i], args[i + 1].replace(/^\/+/, '')];
  const k = `${(process.env.COS_PREFIX || 'shuttle/site/').replace(/\/?$/, '/')}${rel}`;
  await cos.uploadFile({ Bucket: BUCKET, Region: REGION, Key: k, FilePath: file, SliceSize: 8 * 1024 * 1024, ContentType: TYPES[file.split('.').pop().toLowerCase()] || 'application/octet-stream', CacheControl: process.env.COS_CACHE || 'public, max-age=2592000' });
  console.log(`已上传 ${(fs.statSync(file).size / 1048576).toFixed(1)} MB → ${BASE}${k}`);
}
