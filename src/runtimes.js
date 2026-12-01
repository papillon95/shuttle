// 运行环境一键安装：MCP 服务需要的 Node.js、uv，画布合成视频需要的 ffmpeg，终端面板需要的 node-pty，搜索用的 ripgrep
//
// 装在 Shuttle 自己的数据目录（userData/runtimes/），不需要管理员密码，也不改动用户电脑上已有的环境；
// 启动 MCP 服务时把这里的 bin 目录加进 PATH。
// 下载后用官方公布的 SHA-256 校验，校验不过就不安装。
// 国内网络优先走镜像（npmmirror、清华 PyPI），失败再换官方源。
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const isWin = process.platform === 'win32';
let baseDir = path.join(os.homedir(), '.shuttle-runtimes');
let preferMirror = true;

function init({ dir, mirrorFirst }) {
  if (dir) baseDir = dir;
  if (mirrorFirst !== undefined) preferMirror = mirrorFirst;
}
const nodeDir = () => path.join(baseDir, 'node');
const uvDir = () => path.join(baseDir, 'uv');
const ffmpegDir = () => path.join(baseDir, 'ffmpeg');
const ptyDir = () => path.join(baseDir, 'node-pty');
const rgDir = () => path.join(baseDir, 'ripgrep');
// 搜索组件 ripgrep：大项目里搜索快几十倍。官方发布的程序（github.com/BurntSushi/ripgrep，已核对官方 SHA-256）
// 单独打成小包放在 COS（约 2MB），第一次搜索时在后台自动装好，不弹窗；校验值写死在这里
const RG = {
  version: '14.1.1',
  base: 'https://mamahug-1256157831.cos.ap-guangzhou.myqcloud.com/shuttle/runtimes/',
  sha256: {
    'darwin-arm64': '150adcfe87f097c074bc5ec1b99d1ec8bd76bd485b27a1c83312d210dfaf5d2a',
    'darwin-x64': '0b39005b7befa11506ea9d78c1ab7dab16d68830b64635eee373c1332d366c34',
    'win32-x64': '86f904a27db00cd37931ddff9a0a23a2e47c1b0354223bb05e2b7f3e1f20d69e',
  },
};
/** 已装好的 rg 程序路径，没装返回 null */
function rgPath() {
  const f = path.join(rgDir(), isWin ? 'rg.exe' : 'rg');
  return fs.existsSync(f) ? f : null;
}
const rgInstallable = () => !!RG.sha256[`${process.platform}-${process.arch}`];
// 终端组件 node-pty：不放进安装包，第一次打开终端时下载。我们自己从 npm 的 node-pty 包里
// 只挑出本平台的预编译文件（不含调试符号）打成小包放在 COS，校验值写死在这里
const PTY = {
  version: '1.1.0',
  base: 'https://mamahug-1256157831.cos.ap-guangzhou.myqcloud.com/shuttle/runtimes/',
  sha256: {
    'darwin-arm64': '11dbb7126f9cb47112336f7ef528ab4eb29b6b7ae26086d46d366d6a316dd3d1',
    'darwin-x64': '52a92a8af1edb76e287240947dcf7e36f676ad9f6abb0ffff0e0bc4582a8b6ff',
    'win32-x64': '0eefc29c871289486fd2c8dd206e3c5c910947546f7e6a5fd767f50d91f18a46',
  },
};
const ptyKey = () => `${process.platform}-${process.arch}`;
/** 已装好的终端组件目录（可以直接 require），没装返回 null */
function nodePtyPath() {
  const d = path.join(ptyDir(), 'node-pty');
  return fs.existsSync(path.join(d, 'package.json')) && fs.existsSync(path.join(d, 'prebuilds', ptyKey())) ? d : null;
}
const nodePtyInstallable = () => !!PTY.sha256[ptyKey()];
/** Shuttle 自己装的 ffmpeg（没装返回 null） */
function ffmpegPath() {
  const f = path.join(ffmpegDir(), isWin ? 'ffmpeg.exe' : 'ffmpeg');
  return fs.existsSync(f) ? f : null;
}

/** 已安装运行环境的 bin 目录（加进 MCP 服务的 PATH 最前面） */
function binDirs() {
  const out = [];
  const nb = isWin ? nodeDir() : path.join(nodeDir(), 'bin');
  if (fs.existsSync(path.join(nb, isWin ? 'node.exe' : 'node'))) out.push(nb);
  const ub = path.join(uvDir(), 'bin');
  if (fs.existsSync(path.join(ub, isWin ? 'uv.exe' : 'uv'))) out.push(ub);
  return out;
}
/** 能自动安装的运行环境（python 系统级安装、docker 需要用户自己装） */
const canInstall = (rt) => rt === 'node' || rt === 'uv' || rt === 'ffmpeg' || (rt === 'node-pty' && nodePtyInstallable()) || (rt === 'ripgrep' && rgInstallable());

// ---------- 下载工具 ----------
const sha256File = (file) =>
  new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });

async function fetchText(url, ms = 20000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(ms), redirect: 'follow' });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return r.text();
}
// 依次尝试多个地址，返回第一个成功的结果
async function firstOk(urls, fn) {
  let last;
  for (const u of urls) {
    try {
      return await fn(u);
    } catch (e) {
      last = e;
    }
  }
  throw last;
}
async function download(url, dest, onProgress) {
  const r = await fetch(url, { signal: AbortSignal.timeout(15 * 60 * 1000), redirect: 'follow' });
  if (!r.ok || !r.body) throw new Error(`HTTP ${r.status} ${url}`);
  const total = Number(r.headers.get('content-length')) || 0;
  const out = fs.createWriteStream(dest);
  let got = 0;
  let lastReport = 0;
  const reader = r.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.length;
      if (!out.write(Buffer.from(value))) await new Promise((res) => out.once('drain', res));
      if (onProgress && Date.now() - lastReport > 300) {
        lastReport = Date.now();
        onProgress(total ? Math.round((got / total) * 100) : null, got);
      }
    }
  } finally {
    await new Promise((res) => out.end(res));
  }
  if (total && got !== total) throw new Error('download incomplete');
}
// 解压：macOS / Linux / Windows 10+ 都自带 tar（Windows 的 bsdtar 也能解 zip）
function extract(archive, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const tar = isWin ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  return new Promise((resolve, reject) =>
    execFile(tar, ['-xf', archive, '-C', destDir], { maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (e, _o, err) =>
      e ? reject(new Error('extract failed: ' + (err || e.message))) : resolve()
    )
  );
}
function tmpDir(name) {
  const d = path.join(baseDir, '.tmp-' + name + '-' + Date.now());
  fs.mkdirSync(d, { recursive: true });
  return d;
}
const rm = (p) => {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch {}
};

// ---------- Node.js ----------
function nodeAsset(version) {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  if (process.platform === 'darwin') return `node-${version}-darwin-${arch}.tar.gz`;
  if (isWin) return `node-${version}-win-${arch}.zip`;
  return `node-${version}-linux-${arch}.tar.gz`;
}
async function installNode(onProgress) {
  const official = 'https://nodejs.org/dist';
  const mirror = 'https://npmmirror.com/mirrors/node';
  const bases = preferMirror ? [mirror, official] : [official, mirror];
  onProgress({ phase: 'resolve' });
  // 最新的 LTS 版本
  const { base, version } = await firstOk(bases, async (b) => {
    const list = JSON.parse(await fetchText(`${b}/index.json`));
    const lts = list.find((v) => v.lts);
    if (!lts) throw new Error('no LTS');
    return { base: b, version: lts.version };
  });
  const asset = nodeAsset(version);
  const sums = await firstOk([base, ...bases.filter((b) => b !== base)], (b) => fetchText(`${b}/${version}/SHASUMS256.txt`));
  const line = sums.split('\n').find((l) => l.trim().endsWith(' ' + asset));
  if (!line) throw new Error(`no checksum for ${asset}`);
  const expected = line.trim().split(/\s+/)[0];

  const tmp = tmpDir('node');
  try {
    const file = path.join(tmp, asset);
    await firstOk([base, ...bases.filter((b) => b !== base)], async (b) => {
      await download(`${b}/${version}/${asset}`, file, (pct, bytes) => onProgress({ phase: 'download', pct, bytes, version }));
      if ((await sha256File(file)) !== expected) throw new Error('checksum mismatch');
    });
    onProgress({ phase: 'extract', version });
    const out = path.join(tmp, 'x');
    await extract(file, out);
    const inner = fs.readdirSync(out).find((d) => d.startsWith('node-'));
    if (!inner) throw new Error('unexpected archive layout');
    rm(nodeDir());
    fs.renameSync(path.join(out, inner), nodeDir());
    return { version };
  } finally {
    rm(tmp);
  }
}

// ---------- uv（Python 生态的 MCP 服务大多用 uvx 启动；uv 会按需自动下载 Python） ----------
function uvWheelTag() {
  if (process.platform === 'darwin') return process.arch === 'arm64' ? /macosx_\d+_\d+_arm64/ : /macosx_\d+_\d+_x86_64/;
  if (isWin) return process.arch === 'arm64' ? /win_arm64/ : /win_amd64/;
  return process.arch === 'arm64' ? /manylinux.*aarch64/ : /manylinux.*x86_64/;
}
// 版本和校验值：优先 PyPI 官方 JSON；连不上时解析清华镜像的 simple 页（链接里带 #sha256=）
async function uvRelease() {
  return pypiWheel('uv');
}
// PyPI 上某个包适合本机的 wheel：版本、文件名、校验值、下载地址
async function pypiWheel(pkg) {
  const tag = uvWheelTag();
  try {
    const j = JSON.parse(await fetchText(`https://pypi.org/pypi/${pkg}/json`));
    const f = j.urls.find((u) => u.filename.endsWith('.whl') && tag.test(u.filename));
    if (f) return { version: j.info.version, filename: f.filename, sha256: f.digests.sha256, urlPath: new URL(f.url).pathname };
  } catch {}
  const html = await fetchText(`https://pypi.tuna.tsinghua.edu.cn/simple/${pkg}/`);
  const links = [...html.matchAll(/href="([^"]+?)#sha256=([0-9a-f]{64})"[^>]*>([^<]+\.whl)</g)]
    .map((m) => ({ href: m[1], sha256: m[2], filename: m[3] }))
    .filter((l) => tag.test(l.filename) && !/[a-z]\d*\.whl$|rc|dev/.test(l.filename.split('-')[1]));
  const ver = (f) => f.split('-')[1].split('.').map(Number);
  links.sort((a, b) => {
    const x = ver(a.filename), y = ver(b.filename);
    for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (y[i] || 0) - (x[i] || 0);
    return 0;
  });
  const l = links[0];
  if (!l) throw new Error(`${pkg} wheel not found`);
  return { version: l.filename.split('-')[1], filename: l.filename, sha256: l.sha256, url: new URL(l.href, `https://pypi.tuna.tsinghua.edu.cn/simple/${pkg}/`).href };
}
async function installUv(onProgress) {
  onProgress({ phase: 'resolve' });
  const rel = await uvRelease();
  const urls = rel.url
    ? [rel.url]
    : preferMirror
      ? [`https://pypi.tuna.tsinghua.edu.cn${rel.urlPath}`, `https://files.pythonhosted.org${rel.urlPath}`]
      : [`https://files.pythonhosted.org${rel.urlPath}`, `https://pypi.tuna.tsinghua.edu.cn${rel.urlPath}`];
  const tmp = tmpDir('uv');
  try {
    const file = path.join(tmp, rel.filename.replace(/\.whl$/, '.zip'));
    await firstOk(urls, async (u) => {
      await download(u, file, (pct, bytes) => onProgress({ phase: 'download', pct, bytes, version: rel.version }));
      if ((await sha256File(file)) !== rel.sha256) throw new Error('checksum mismatch');
    });
    onProgress({ phase: 'extract', version: rel.version });
    const out = path.join(tmp, 'x');
    await extract(file, out);
    const scripts = fs.readdirSync(out).find((d) => d.endsWith('.data'));
    const src = scripts && path.join(out, scripts, 'scripts');
    if (!src || !fs.existsSync(src)) throw new Error('unexpected wheel layout');
    rm(uvDir());
    const bin = path.join(uvDir(), 'bin');
    fs.mkdirSync(bin, { recursive: true });
    for (const f of fs.readdirSync(src)) {
      fs.copyFileSync(path.join(src, f), path.join(bin, f));
      if (!isWin) fs.chmodSync(path.join(bin, f), 0o755);
    }
    return { version: rel.version };
  } finally {
    rm(tmp);
  }
}

// ---------- ffmpeg（画布合成视频、视频封面、配音转 MP3） ----------
// 用 PyPI 上的 imageio-ffmpeg 包：里面带着各平台编好的 ffmpeg 程序（BSD 许可的封装），国内走清华镜像
async function installFfmpeg(onProgress) {
  onProgress({ phase: 'resolve' });
  const rel = await pypiWheel('imageio-ffmpeg');
  const urls = rel.url
    ? [rel.url]
    : preferMirror
      ? [`https://pypi.tuna.tsinghua.edu.cn${rel.urlPath}`, `https://files.pythonhosted.org${rel.urlPath}`]
      : [`https://files.pythonhosted.org${rel.urlPath}`, `https://pypi.tuna.tsinghua.edu.cn${rel.urlPath}`];
  const tmp = tmpDir('ffmpeg');
  try {
    const file = path.join(tmp, rel.filename.replace(/\.whl$/, '.zip'));
    await firstOk(urls, async (u) => {
      await download(u, file, (pct, bytes) => onProgress({ phase: 'download', pct, bytes, version: rel.version }));
      if ((await sha256File(file)) !== rel.sha256) throw new Error('checksum mismatch');
    });
    onProgress({ phase: 'extract', version: rel.version });
    const out = path.join(tmp, 'x');
    await extract(file, out);
    const binDir = path.join(out, 'imageio_ffmpeg', 'binaries');
    const exe = fs.existsSync(binDir) && fs.readdirSync(binDir).find((f) => /^ffmpeg/i.test(f) && (!isWin || /\.exe$/i.test(f)));
    if (!exe) throw new Error('unexpected wheel layout');
    rm(ffmpegDir());
    fs.mkdirSync(ffmpegDir(), { recursive: true });
    const dest = path.join(ffmpegDir(), isWin ? 'ffmpeg.exe' : 'ffmpeg');
    fs.copyFileSync(path.join(binDir, exe), dest);
    if (!isWin) fs.chmodSync(dest, 0o755);
    // 装完跑一下确认能用（架构不对、被系统拦截都会在这里发现）
    await new Promise((resolve, reject) => execFile(dest, ['-version'], { timeout: 20000, windowsHide: true }, (e, o) => (e ? reject(new Error('ffmpeg check failed: ' + e.message)) : resolve(o))));
    return { version: rel.version, path: dest };
  } finally {
    rm(tmp);
  }
}

// ---------- 终端组件 node-pty ----------
async function installNodePty(onProgress) {
  const sha = PTY.sha256[ptyKey()];
  if (!sha) throw new Error('terminal is not supported on ' + ptyKey());
  const name = `node-pty-${PTY.version}-${ptyKey()}.tar.gz`;
  const tmp = tmpDir('pty');
  try {
    const file = path.join(tmp, name);
    await download(PTY.base + name, file, (pct, bytes) => onProgress({ phase: 'download', pct, bytes, version: PTY.version }));
    if ((await sha256File(file)) !== sha) throw new Error('checksum mismatch');
    onProgress({ phase: 'extract', version: PTY.version });
    const out = path.join(tmp, 'x');
    await extract(file, out);
    if (!fs.existsSync(path.join(out, 'node-pty', 'package.json'))) throw new Error('unexpected archive layout');
    rm(ptyDir());
    fs.mkdirSync(baseDir, { recursive: true });
    fs.renameSync(out, ptyDir());
    const helper = path.join(ptyDir(), 'node-pty', 'prebuilds', ptyKey(), 'spawn-helper');
    if (fs.existsSync(helper)) fs.chmodSync(helper, 0o755);
    return { version: PTY.version, path: nodePtyPath() };
  } finally {
    rm(tmp);
  }
}

// ---------- 搜索组件 ripgrep ----------
async function installRipgrep(onProgress) {
  const key = `${process.platform}-${process.arch}`;
  const sha = RG.sha256[key];
  if (!sha) throw new Error('ripgrep is not available for ' + key);
  const name = `ripgrep-${RG.version}-${key}.tar.gz`;
  const tmp = tmpDir('rg');
  try {
    const file = path.join(tmp, name);
    await download(RG.base + name, file, (pct, bytes) => onProgress({ phase: 'download', pct, bytes, version: RG.version }));
    if ((await sha256File(file)) !== sha) throw new Error('checksum mismatch');
    const out = path.join(tmp, 'x');
    await extract(file, out);
    const bin = path.join(out, isWin ? 'rg.exe' : 'rg');
    if (!fs.existsSync(bin)) throw new Error('unexpected archive layout');
    if (!isWin) fs.chmodSync(bin, 0o755);
    // 能跑起来才算装好（比如被系统拦了就不用它，继续走自带的搜索）
    await new Promise((resolve, reject) => execFile(bin, ['--version'], { timeout: 20000, windowsHide: true }, (e) => (e ? reject(new Error('rg check failed: ' + e.message)) : resolve())));
    rm(rgDir());
    fs.mkdirSync(baseDir, { recursive: true });
    fs.renameSync(out, rgDir());
    return { version: RG.version, path: rgPath() };
  } finally {
    rm(tmp);
  }
}

// 同一个运行环境同时只装一次
const running = new Map();
function install(rt, onProgress = () => {}) {
  if (!canInstall(rt)) return Promise.reject(new Error(`cannot auto-install ${rt}`));
  if (running.has(rt)) return running.get(rt);
  fs.mkdirSync(baseDir, { recursive: true });
  const p = (rt === 'node' ? installNode(onProgress) : rt === 'ffmpeg' ? installFfmpeg(onProgress) : rt === 'node-pty' ? installNodePty(onProgress) : rt === 'ripgrep' ? installRipgrep(onProgress) : installUv(onProgress)).finally(() => running.delete(rt));
  running.set(rt, p);
  return p;
}
const isInstalling = (rt) => running.has(rt);

module.exports = { init, binDirs, canInstall, install, isInstalling, ffmpegPath, nodePtyPath, nodePtyInstallable, rgPath, rgInstallable };
