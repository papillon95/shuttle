// 解压 zip（src/unzip.js）：中文 Windows 打的 GBK 文件名不乱码、UTF-8 文件名照常、压缩/不压缩都能解、
// 防 zip 穿越、加密包识别出来交给调用方。测试包用 Python 的 zipfile 现场生成（能精确控制文件名编码）。
import { createRequire } from 'module';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
const require = createRequire(import.meta.url);
const { extractZip, listEntries } = require('../src/unzip.js');

let failed = 0;
const eq = (name, a, b) => (JSON.stringify(a) === JSON.stringify(b) ? console.log('ok -', name) : (failed++, console.log('FAIL -', name, JSON.stringify(a), '!==', JSON.stringify(b))));
const ok = (name, v) => eq(name, !!v, true);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shuttle-unzip-'));
const py = (code) => execFileSync('python3', ['-c', code], { stdio: ['ignore', 'pipe', 'inherit'] });

// 1. 中文 Windows 打的包：文件名 GBK、不带 UTF-8 标记；一个压缩、一个不压缩、一个空文件、一个文件夹
const gbkZip = path.join(dir, 'gbk.zip');
// Python 遇到非 ASCII 文件名会自动按 UTF-8 写并打标记；要做出「真正的」GBK 包：先用同样字节长度的占位名写，再把字节换成 GBK
// （这样的包 macOS 自带的 tar / unzip 直接解压失败：Illegal byte sequence）
py(`
import zipfile
names = ['技术规范书/', '技术规范书/室外轮式巡检机器人.txt', '技术规范书/参数表（2026）.csv', '空文件.txt']
gb = [n.encode('gbk') for n in names]
ph = [(chr(65 + i) * (len(b) - 1)) + ('/' if n.endswith('/') else 'x') for i, (n, b) in enumerate(zip(names, gb))]
with zipfile.ZipFile(r'''${gbkZip}''', 'w') as z:
    z.writestr(zipfile.ZipInfo(ph[0]), '')
    i = zipfile.ZipInfo(ph[1]); i.compress_type = zipfile.ZIP_DEFLATED
    z.writestr(i, ('最高车速 1.5m/s\\n' * 2000).encode('utf-8'))
    i = zipfile.ZipInfo(ph[2]); i.compress_type = zipfile.ZIP_STORED
    z.writestr(i, '型号,速度\\nA,1.5\\n'.encode('utf-8'))
    z.writestr(zipfile.ZipInfo(ph[3]), b'')
data = open(r'''${gbkZip}''', 'rb').read()
for a, b in zip(ph, gb):
    data = data.replace(a.encode(), b)
open(r'''${gbkZip}''', 'wb').write(data)
`);
const names = listEntries(gbkZip).map((e) => e.name);
ok('GBK 文件名认出来了', names.includes('技术规范书/室外轮式巡检机器人.txt') && names.includes('技术规范书/参数表（2026）.csv'));
let out = path.join(dir, 'out1');
let r = await extractZip(gbkZip, out);
eq('解压成功', r.ok, true);
ok('压缩的文件内容完整', fs.readFileSync(path.join(out, '技术规范书', '室外轮式巡检机器人.txt'), 'utf8') === '最高车速 1.5m/s\n'.repeat(2000));
eq('不压缩的文件内容', fs.readFileSync(path.join(out, '技术规范书', '参数表（2026）.csv'), 'utf8'), '型号,速度\nA,1.5\n');
eq('空文件', fs.readFileSync(path.join(out, '空文件.txt'), 'utf8'), '');

// 2. 带 UTF-8 标记的（新版压缩软件、macOS）
const utf8Zip = path.join(dir, 'utf8.zip');
py(`
import zipfile
with zipfile.ZipFile(r'''${utf8Zip}''', 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr('报告/第一季度 总结.md', '# 总结')
    z.writestr('日本語/テスト.txt', 'ok')
`);
out = path.join(dir, 'out2');
r = await extractZip(utf8Zip, out);
ok('UTF-8 文件名照常', r.ok && fs.existsSync(path.join(out, '报告', '第一季度 总结.md')) && fs.existsSync(path.join(out, '日本語', 'テスト.txt')));

// 3. zip 穿越：../ 和绝对路径的条目不能写到解压目录外面
const evilZip = path.join(dir, 'evil.zip');
py(`
import zipfile
with zipfile.ZipFile(r'''${evilZip}''', 'w') as z:
    z.writestr(zipfile.ZipInfo('../../逃出去.txt'), 'x')
    z.writestr(zipfile.ZipInfo('/etc/逃出去2.txt'), 'x')
    z.writestr('正常.txt', 'ok')
`);
out = path.join(dir, 'out3', 'inner');
r = await extractZip(evilZip, out);
ok('正常文件解出来', fs.existsSync(path.join(out, '正常.txt')));
ok('../ 条目没写到外面', !fs.existsSync(path.join(dir, '逃出去.txt')) && !fs.existsSync(path.join(dir, 'out3', '逃出去.txt')));
ok('绝对路径条目只能落在解压目录里', !fs.existsSync('/etc/逃出去2.txt'));

// 4. 加密的包：返回 encrypted，让调用方提示「有密码」
const encZip = path.join(dir, 'enc.zip');
fs.copyFileSync(utf8Zip, encZip);
{
  const b = fs.readFileSync(encZip);
  // 把中央目录和本地头的「加密」位打上
  for (let i = 0; i + 4 <= b.length; i++) {
    const sig = b.readUInt32LE(i);
    if (sig === 0x02014b50) b.writeUInt16LE(b.readUInt16LE(i + 8) | 1, i + 8);
    if (sig === 0x04034b50) b.writeUInt16LE(b.readUInt16LE(i + 6) | 1, i + 6);
  }
  fs.writeFileSync(encZip, b);
}
r = await extractZip(encZip, path.join(dir, 'out4'));
eq('加密包识别出来', r.error, 'encrypted');

// 5. 不是 zip：返回错误、不崩溃
fs.writeFileSync(path.join(dir, 'fake.zip'), 'not a zip at all');
r = await extractZip(path.join(dir, 'fake.zip'), path.join(dir, 'out5'));
eq('不是 zip 时报错', r.ok, false);

// 6. 大文件边读边解：40MB 的内容，解压过程中内存不跟着涨太多
const bigZip = path.join(dir, 'big.zip');
py(`
import zipfile
with zipfile.ZipFile(r'''${bigZip}''', 'w', zipfile.ZIP_DEFLATED) as z:
    with z.open('数据/大日志.log', 'w') as f:
        for i in range(400000): f.write(('%08d 一行日志内容 abcdefghijklmnopqrstuvwxyz\\n' % i).encode('utf-8'))
`);
const rss0 = process.memoryUsage().rss;
r = await extractZip(bigZip, path.join(dir, 'out6'));
const grew = (process.memoryUsage().rss - rss0) / 1048576;
const bigOut = path.join(dir, 'out6', '数据', '大日志.log');
ok('大文件解压成功', r.ok && fs.statSync(bigOut).size > 20 * 1048576);
ok(`内存没有整包读进来（增长 ${grew.toFixed(0)}MB）`, grew < 60);

fs.rmSync(dir, { recursive: true, force: true });
if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log('\n全部通过');
