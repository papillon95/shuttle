// 语法检查：node check.js <文件>。没问题退出码 0、不输出；有问题退出码 1，输出错误位置
const fs = require('fs');
const { execFileSync } = require('child_process');
const file = process.argv[2];
if (!file || !fs.existsSync(file)) process.exit(0);
if (/\.json$/i.test(file)) {
  const text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  try {
    JSON.parse(text);
  } catch (e) {
    const m = /position (\d+)/.exec(e.message);
    let where = '';
    if (m) {
      const before = text.slice(0, Number(m[1]));
      where = ` (line ${before.split('\n').length}, column ${before.length - before.lastIndexOf('\n')})`;
    }
    console.log(`JSON syntax error in ${file}${where}: ${e.message}`);
    process.exit(1);
  }
  process.exit(0);
}
try {
  execFileSync(process.execPath, ['--check', file], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000 });
} catch (e) {
  const out = String(e.stderr || e.stdout || e.message).trim();
  // ESM 语法（import/export）在 .js 里被当成 CommonJS 检查时会误报：换成按模块检查一次
  if (/Cannot use import statement|Unexpected token 'export'/.test(out)) {
    try {
      execFileSync(process.execPath, ['--input-type=module', '--check'], { input: fs.readFileSync(file), stdio: ['pipe', 'pipe', 'pipe'], timeout: 10000 });
      process.exit(0);
    } catch (e2) {
      console.log(String(e2.stderr || e2.message).trim().replace(/\[stdin\]/g, file));
      process.exit(1);
    }
  }
  console.log(out);
  process.exit(1);
}
