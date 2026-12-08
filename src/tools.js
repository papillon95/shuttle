// 本地工具：模型只负责"决定调用哪个工具"，真正读写文件、执行命令的是这里的代码。
// 所有路径都被限制在用户选择的工作目录内。
const fs = require('fs');
const { squeeze } = require('./squeeze');
const path = require('path');
const { exec } = require('child_process');
const { t } = require('./i18n');
const docs = require('./docs');

let lang = 'zh';
const T = (key, vars) => t(lang, key, vars);
function setLang(l) {
  lang = l;
  docs.setLang(l);
}

const DEFAULT_IGNORE = ['node_modules', '.git', 'dist', 'build', '.next', '__pycache__', '.venv', 'venv', '.idea', '.DS_Store',
  'target', '.gradle', 'Pods', 'DerivedData', 'coverage', '.turbo', '.nuxt', '.svelte-kit', '.parcel-cache', '.pytest_cache', '.mypy_cache', '.tox', 'bower_components'];
// 老版本存在设置里的默认忽略列表：用户没改过的话升级成上面的新列表
const OLD_DEFAULT_IGNORE = ['node_modules', '.git', 'dist', 'build', '.next', '__pycache__', '.venv', 'venv', '.idea', '.DS_Store'];
// 单次读文件最多返回 64KB：读出来的内容之后每一步都要重新发给模型，太大很费 token，大文件让模型分段读
const MAX_READ = 64 * 1024;
// PDF / Office 文档体积大但提取出的文字少，上限放宽到 50MB
const MAX_DOC_SIZE = 50 * 1024 * 1024;

const definitions = [
  {
    type: 'function',
    function: {
      name: 'list_dir',
      description: '列出目录内容。path 为相对工作目录的路径，"." 表示根目录。depth 为递归深度（默认 2）。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, depth: { type: 'integer' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description:
        '读取文本文件，返回带行号的内容。可选 start_line / end_line 只读一部分。也支持 .pdf / .docx / .xlsx / .pptx 和老格式 .doc / .xls / .ppt（含 WPS 的 .wps / .et / .dps）：返回提取出的文字（PDF、PPT 按页标注，Excel 每个工作表输出为 Markdown 表格，Word 表格也转为 Markdown 表格），行号和 start_line / end_line 针对提取后的文字。图片文件（png/jpg/webp/heic 等）和扫描版 PDF 会直接把图交给你看（扫描件一次 6 页，用 pages 翻页），不要另外装 OCR 或写脚本识别文字。压缩包（.zip / .rar / .7z / .tar.gz）会自动解压并返回里面的文件清单，不要自己跑 unzip。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          start_line: { type: 'integer' },
          end_line: { type: 'integer' },
          pages: { type: 'string', description: '扫描版 PDF 要看的页码，如 "7-12"（默认从第 1 页起 6 页）' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search',
      description:
        '按内容搜索（代替 grep），返回 文件:行号: 内容 和匹配总数。pattern 是正则，literal=true 按普通文字；path 限定目录或文件；glob 过滤文件名如 "*.java"；ignore_case 忽略大小写；context 带前后几行（0～5）。也会搜 Word / Excel / PPT / PDF（含老格式）里的文字，行号和 read_file 读这份文档时一致：在一堆文档里找某个参数、条款时先搜，再按行号读附近，不要一段段翻。',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          path: { type: 'string' },
          glob: { type: 'string' },
          ignore_case: { type: 'boolean' },
          literal: { type: 'boolean' },
          context: { type: 'integer' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'find_files',
      description:
        '按文件名找文件（代替 find），返回相对路径。pattern 不带通配符时匹配「文件名包含这段文字」（不分大小写），也可用 "*.sql"、"src/**/test_*.py"；path 限定目录。',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string' },
          path: { type: 'string' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description:
        '修改已有文件：把 old_string 替换为 new_string。old_string 要在文件中唯一出现（带够上下文），照 read_file 看到的原文抄写（不要带行号）。修改前务必先 read_file。同一个文件要改好几处时，用 edits 一次传完（按顺序依次替换，比分多次调用省时省钱）；replace_all=true 把所有出现的地方都换掉（比如改变量名）。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
          replace_all: { type: 'boolean', description: '替换所有出现的地方（old_string 不必唯一）' },
          edits: {
            type: 'array',
            description: '同一个文件里的多处修改，按顺序执行；用了 edits 就不用填 old_string / new_string',
            items: {
              type: 'object',
              properties: { old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' } },
              required: ['old_string', 'new_string'],
            },
          },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: '创建新文件或整体覆盖文件。修改已有文件的局部内容时请优先用 edit_file。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: '在工作目录下执行 shell 命令（如运行测试、git status）。有超时限制。启动开发服务器、监听编译、很久才跑完的构建或测试时设 background=true：立即返回编号，命令在后台继续运行；它结束时系统会自动把退出码和最后几行输出附在你下一次工具结果里，不用反复查。中途想看进度用 command_output，要停止用 command_stop。',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          background: { type: 'boolean', description: '放到后台运行（不等它结束）' },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'command_output',
      description: '查看后台命令的状态和新输出（上次查看之后的部分）。wait 秒数内命令结束就提前返回，适合等构建 / 测试跑完。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '后台命令编号，如 bg1；不填则列出全部后台命令' },
          wait: { type: 'number', description: '最多等几秒（0～120），默认 0' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'command_stop',
      description: '停止一个后台命令（连同它启动的子进程）。',
      parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    },
  },
];

// 对话除了工作文件夹，还可以关联几个别的文件夹（用户手动加的）：里面的文件也能读写，用完整路径访问
let extraRootsOf = () => [];
function setExtraRoots(fn) {
  extraRootsOf = fn;
}
function safePath(root, p) {
  const abs = path.resolve(root, p || '.');
  const inside = (base, target) => {
    const rel = path.relative(base, target);
    return !(rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel));
  };
  if (!inside(root, abs)) {
    const extra = (extraRootsOf() || []).find((r) => r && inside(r, abs));
    if (!extra) throw new Error(T('pathEscape', { p }));
    root = extra;
  }
  // 再按真实路径判断一次：工作文件夹里的符号链接（快捷方式）可能指向外面，比如 docs -> ~
  // 目标还不存在（要新建的文件）时，看它最近一个已经存在的上级目录
  let realRoot = root;
  try { realRoot = fs.realpathSync(root); } catch {}
  let anc = abs;
  const rest = [];
  while (!fs.existsSync(anc) && path.dirname(anc) !== anc) {
    rest.unshift(path.basename(anc));
    anc = path.dirname(anc);
  }
  let real = abs;
  try { real = path.join(fs.realpathSync(anc), ...rest); } catch {}
  if (!inside(realRoot, real)) throw new Error(T('pathEscape', { p }));
  return abs;
}

// ---------- .gitignore：没有 rg 时的自带搜索、找文件、列目录也认，编译产物、依赖目录不会被搜进来 ----------
const giCache = new Map(); // 目录 -> 规则（没有 .gitignore 为 null）
function gitGlob(p) {
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        if (p[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i++;
        }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const j = p.indexOf(']', i + 1);
      if (j > i) {
        re += '[' + p.slice(i + 1, j).replace(/^!/, '^').replace(/\\/g, '\\\\') + ']';
        i = j;
      } else re += '\\[';
    } else re += c.replace(/[.+^${}()|\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$');
}
function gitignoreRules(dir) {
  if (giCache.has(dir)) return giCache.get(dir);
  let rules = null;
  try {
    const txt = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
    rules = [];
    for (let line of txt.split(/\r?\n/)) {
      line = line.replace(/\s+$/, '');
      if (!line || line.startsWith('#')) continue;
      let neg = false;
      if (line.startsWith('!')) {
        neg = true;
        line = line.slice(1);
      } else if (line.startsWith('\\')) line = line.slice(1);
      const dirOnly = line.endsWith('/');
      if (dirOnly) line = line.slice(0, -1);
      const anchored = line.includes('/'); // 带斜杠的规则相对 .gitignore 所在目录；不带的匹配任意一层的名字
      line = line.replace(/^\//, '');
      if (line) rules.push({ neg, dirOnly, anchored, re: gitGlob(line) });
    }
    if (!rules.length) rules = null;
  } catch {}
  if (giCache.size > 5000) giCache.clear();
  giCache.set(dir, rules);
  return rules;
}
// stack：从工作区根到当前目录、各层有 .gitignore 的 { base: 相对根的目录, rules }；后面的规则覆盖前面的
function gitIgnored(stack, rel, isDir) {
  let ignored = false;
  for (const { base, rules } of stack) {
    if (base && !rel.startsWith(base + '/')) continue;
    const sub = base ? rel.slice(base.length + 1) : rel;
    const name = sub.slice(sub.lastIndexOf('/') + 1);
    for (const r of rules) {
      if (r.dirOnly && !isDir) continue;
      if (r.re.test(r.anchored ? sub : name)) ignored = !r.neg;
    }
  }
  return ignored;
}
// 从工作区根到 dir（含）各层的 .gitignore
function gitStackTo(root, dir) {
  const stack = [];
  const relDir = path.relative(root, dir).split(path.sep).join('/');
  const parts = relDir ? relDir.split('/') : [];
  for (let i = 0; i <= parts.length; i++) {
    const base = parts.slice(0, i).join('/');
    const rules = gitignoreRules(path.join(root, ...parts.slice(0, i)));
    if (rules) stack.push({ base, rules });
  }
  return stack;
}
const relOf = (root, full) => path.relative(root, full).split(path.sep).join('/');

function listDir(root, p, depth = 2, ignore = DEFAULT_IGNORE) {
  const IGNORE = new Set(ignore);
  const base = safePath(root, p);
  const lines = [];
  const walk = (dir, level, prefix, stack) => {
    if (lines.length > 500) return;
    const own = dir === base ? null : gitignoreRules(dir);
    if (own) stack = [...stack, { base: relOf(root, dir), rules: own }];
    let entries = fs.readdirSync(dir, { withFileTypes: true });
    entries = entries
      .filter((e) => !IGNORE.has(e.name) && !gitIgnored(stack, relOf(root, path.join(dir, e.name)), e.isDirectory()))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      lines.push(prefix + e.name + (e.isDirectory() ? '/' : ''));
      if (e.isDirectory() && level < depth) walk(path.join(dir, e.name), level + 1, prefix + '  ', stack);
    }
  };
  walk(base, 1, '', gitStackTo(root, base));
  return lines.join('\n') || T('emptyDir');
}

// 文本文件同步返回字符串；PDF / Office 文档返回 Promise（调用方 executeTool 会 await）
function readFile(root, p, start, end) {
  return readFileAt(safePath(root, p), start, end);
}
// 文档（Word / Excel / PPT / PDF）提取出的文字按「路径 + 修改时间 + 大小」缓存：
// 同一份文档 AI 先搜索再分段读、或者多次搜索，不用每次重新解析
const docCache = new Map();
async function docText(abs, stat = fs.statSync(abs)) {
  const key = abs + '|' + stat.mtimeMs + '|' + stat.size;
  if (docCache.has(key)) {
    const v = docCache.get(key);
    docCache.delete(key);
    docCache.set(key, v); // 最近用过的放到最后
    if (v instanceof Error) throw v; // 加密 / 损坏的文档：文件没改过就不再重新解析
    return v;
  }
  let text;
  try {
    text = await docs.readDocument(abs);
  } catch (e) {
    docCache.set(key, e);
    throw e;
  }
  docCache.set(key, text);
  let total = 0;
  for (const v of docCache.values()) total += v.length || 0;
  // 最多留 60 份 / 约 40M 字符
  while (docCache.size > 60 || total > 40e6) {
    const [k, v] = docCache.entries().next().value;
    docCache.delete(k);
    total -= v.length || 0;
  }
  return text;
}
// 搜索时顺带搜文档里的文字（rg / 普通文本搜索会把 docx、pdf 当二进制跳过）。
// 行号和 read_file 读这份文档时的行号一致，AI 搜到后可以直接按行号去读上下文
const DOC_SEARCH_MAX_FILES = 300;
const DOC_SEARCH_MS = 8000;
async function searchDocs(root, start, re, glob, ctx, ignore, acc) {
  const match = globMatcher(glob);
  const t0 = Date.now();
  let n = 0;
  let skipped = 0;
  await walkFiles(root, start, ignore, async (full, rel) => {
    if (!docs.isDocument(full) || !match(rel)) return;
    if (++n > DOC_SEARCH_MAX_FILES || Date.now() - t0 > DOC_SEARCH_MS) {
      skipped++;
      return;
    }
    let text;
    try {
      const st = await fs.promises.stat(full);
      if (st.size > MAX_DOC_SIZE) return;
      text = await docText(full, st);
    } catch {
      return; // 加密、损坏的文档：搜索时安静跳过，读的时候再报原因
    }
    const lines = text.split('\n');
    const idx = [];
    for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) idx.push(i);
    if (!idx.length) return;
    const isHit = new Set(idx);
    let last = -1;
    for (const i of idx) {
      for (let k = Math.max(i - ctx, last + 1); k <= Math.min(lines.length - 1, i + ctx); k++) {
        accAdd(acc, rel, isHit.has(k) ? ':' : '-', k + 1, lines[k]);
        last = k;
      }
    }
  });
  return skipped;
}

// 不做工作目录检查：只用于用户自己拖进来 / 选择的附件
function readFileAt(abs, start, end) {
  const stat = fs.statSync(abs);
  if (docs.isDocument(abs)) {
    if (stat.size > MAX_DOC_SIZE) throw new Error(T('tooLarge'));
    return docText(abs, stat)
      .catch((e) => {
        throw new Error(T('docReadFailed', { msg: e.message }));
      })
      .then((text) => numberLines(text.split('\n'), start, end));
  }
  // 大文件（日志、导出的 SQL、生成的代码……）不整份读进来：流式只取需要的那几行
  if (stat.size > MAX_READ * 5) return readBigFile(abs, stat.size, start, end);
  return numberLines(fs.readFileSync(abs, 'utf8').split('\n'), start, end);
}
// 流式按行读大文件：只留 start..end 之间的行，凑够 MAX_READ 就停，不管文件多大内存都不涨
function readBigFile(abs, size, start, end) {
  const readline = require('readline');
  const s = Math.max(1, start || 1);
  const e = end && end >= s ? end : Infinity;
  const mb = (size / 1048576).toFixed(1);
  return new Promise((resolve, reject) => {
    const stream = fs.createReadStream(abs, { encoding: 'utf8', highWaterMark: 256 * 1024 });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let no = 0;
    let out = '';
    let last = 0;
    let full = false;
    let finished = false;
    const finish = (eof) => {
      if (finished) return;
      finished = true;
      if (!out) return resolve(T('bigFileEmpty', { mb, n: no, from: s }));
      resolve(out + (eof && last >= no ? T('bigFileEnd', { mb, n: no, from: s, to: last }) : T('bigFilePart', { mb, from: s, to: last })));
    };
    rl.on('line', (line) => {
      no++;
      if (no < s || full) return;
      if (no > e) {
        rl.close();
        stream.destroy();
        return;
      }
      out += `${String(no).padStart(5)}  ${line.length > 2000 ? line.slice(0, 2000) + '…' : line}\n`;
      last = no;
      if (out.length > MAX_READ) {
        full = true;
        rl.close();
        stream.destroy();
      }
    });
    rl.on('close', () => finish(!full && e === Infinity));
    stream.on('error', (err) => (finished ? null : reject(err)));
  });
}

// 按 start/end 截取并加行号，总长度受 MAX_READ 限制
function numberLines(lines, start, end) {
  const s = Math.max(1, start || 1);
  const e = Math.min(lines.length, end || lines.length);
  let out = '';
  for (let i = s; i <= e; i++) {
    out += `${String(i).padStart(5)}  ${lines[i - 1]}\n`;
    if (out.length > MAX_READ) {
      out += T('truncated', { n: lines.length });
      break;
    }
  }
  return out;
}

// ---------- 搜索内容 / 按文件名找文件 ----------
// 都是异步的：大文件夹里搜索不会卡住界面。电脑上装了 ripgrep（rg）就用它，快很多；没装用下面的 Node 实现，结果格式一样。
const SEARCH_FULL_HITS = 50; // 匹配不超过这么多处：全部列出（带上下文）
const SEARCH_PREVIEW_HITS = 20; // 超过时：列每个文件的匹配数，再给前这么多处
const SEARCH_MAX_FILES_LISTED = 100;
const SEARCH_MAX_CHARS = 24 * 1024;
const FIND_MAX = 200;
const MAX_FILES_SCANNED = 60000;
const BINARY_EXT = /\.(png|jpe?g|gif|webp|ico|bmp|tiff?|pdf|zip|gz|tgz|7z|rar|jar|war|class|so|dylib|dll|exe|bin|o|a|pyc|woff2?|ttf|otf|eot|mp[34]|mov|avi|wav|flac|ogg|sqlite|db|psd|ai|sketch|xlsx?|docx?|pptx?)$/i;

// 通配符转正则：** 跨目录，* 和 ? 不跨目录，{a,b} 多选一；不带 / 的只和文件名比
function globToRegExp(glob, ignoreCase = true) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') i++, (re += '(?:.*/)?');
        else re += '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = glob.indexOf('}', i);
      if (end < 0) re += '\\{';
      else {
        re += '(?:' + glob.slice(i + 1, end).split(',').map((s) => s.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('|') + ')';
        i = end;
      }
    } else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$', ignoreCase ? 'i' : '');
}
function globMatcher(glob) {
  if (!glob) return () => true;
  const g = glob.replace(/\\/g, '/').replace(/^\.\//, '');
  const re = globToRegExp(g);
  return g.includes('/') ? (rel) => re.test(rel) : (rel) => re.test(rel.slice(rel.lastIndexOf('/') + 1));
}
// 遍历目录（跳过忽略的目录），对每个文件调用 onFile(绝对路径, 相对路径)；返回 false 停止
async function walkFiles(root, start, ignore, onFile) {
  const IGNORE = new Set(ignore);
  let count = 0;
  let stop = false;
  let truncated = false;
  const visit = async (dir, stack) => {
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const own = dir === start ? null : gitignoreRules(dir);
    if (own) stack = [...stack, { base: relOf(root, dir), rules: own }];
    for (const e of entries) {
      if (stop) return;
      if (IGNORE.has(e.name)) continue;
      const full = path.join(dir, e.name);
      const rel = relOf(root, full);
      if (stack.length && gitIgnored(stack, rel, e.isDirectory())) continue;
      if (e.isDirectory()) await visit(full, stack);
      else if (e.isFile()) {
        if (++count > MAX_FILES_SCANNED) {
          truncated = true;
          stop = true;
        } else if ((await onFile(full, rel)) === false) stop = true;
      }
    }
  };
  const st = await fs.promises.stat(start);
  if (st.isFile()) await onFile(start, relOf(root, start));
  else await visit(start, gitStackTo(root, start));
  return { count, truncated };
}

let rgPath; // 系统里的 rg：undefined = 还没找过；null = 没装
// Shuttle 自己装的 rg（runtimes 目录）优先；都没有时通知一次，由主进程在后台装上，装好后下一次搜索就用上
let rgProvider = null;
let rgMissing = null;
let rgMissingSent = false;
function setRgProvider(getPath, onMissing) {
  rgProvider = getPath;
  rgMissing = onMissing;
}
function findRg() {
  const own = rgProvider?.();
  if (own) return own;
  if (rgPath === undefined) {
    const names = process.platform === 'win32' ? ['rg.exe'] : ['rg'];
    const dirs = [...(process.env.PATH || '').split(path.delimiter), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
    rgPath = null;
    outer: for (const d of dirs) {
      for (const n of names) {
        const p = path.join(d, n);
        try {
          if (fs.statSync(p).isFile()) {
            rgPath = p;
            break outer;
          }
        } catch {}
      }
    }
  }
  if (!rgPath && !rgMissingSent && rgMissing) {
    rgMissingSent = true;
    try {
      rgMissing();
    } catch {}
  }
  return rgPath;
}

// 搜索结果先按文件收集，再统一排版：匹配不多就全列出；太多就列每个文件的匹配数和前几处，让模型缩小范围再搜
function newAcc() {
  return { files: new Map(), hits: 0 };
}
function accAdd(acc, rel, kind, lineNo, text) {
  let f = acc.files.get(rel);
  if (!f) acc.files.set(rel, (f = { count: 0, lines: [] }));
  if (kind === ':') {
    f.count++;
    acc.hits++;
  }
  // 只留够排版用的行（每个文件最多 60 行），匹配再多也不占内存
  if (f.lines.length < 60) f.lines.push({ kind, no: lineNo, text: text.replace(/\r$/, '').trim().slice(0, 300) });
}
function formatSearch(acc, ctx) {
  if (!acc.hits) return T('noMatch');
  const files = [...acc.files.entries()].filter(([, f]) => f.count);
  const head = T('searchSummary', { n: acc.hits, files: files.length });
  const render = (limitHits) => {
    const out = [];
    let shown = 0;
    let chars = 0;
    for (const [rel, f] of files) {
      let last = -2;
      for (const l of f.lines) {
        if (l.kind === ':' && shown >= limitHits) break;
        if (ctx && last >= 0 && l.no > last + 1) out.push('--');
        const s = `${rel}${l.kind}${l.no}: ${l.text}`;
        out.push(s);
        chars += s.length + 1;
        last = l.no;
        if (l.kind === ':') shown++;
      }
      if (ctx) out.push('--');
      if (shown >= limitHits || chars > SEARCH_MAX_CHARS) break;
    }
    while (out[out.length - 1] === '--') out.pop();
    return out.join('\n');
  };
  if (acc.hits <= SEARCH_FULL_HITS) return head + '\n' + render(SEARCH_FULL_HITS);
  const list = files.slice(0, SEARCH_MAX_FILES_LISTED).map(([rel, f]) => `${rel} (${f.count})`).join('\n');
  return head + T('searchTooMany', { n: SEARCH_PREVIEW_HITS }) + '\n' + list + (files.length > SEARCH_MAX_FILES_LISTED ? '\n…' : '') + '\n\n' + render(SEARCH_PREVIEW_HITS);
}

// opts: { path, glob, ext, ignore_case, literal, context }
async function search(root, pattern, opts = {}, ignore = DEFAULT_IGNORE) {
  if (!pattern) throw new Error(T('noPattern'));
  const start = safePath(root, opts.path || '.');
  if (!fs.existsSync(start)) throw new Error(T('notExist', { path: opts.path }));
  const ctx = Math.max(0, Math.min(5, Number(opts.context) || 0));
  const glob = opts.glob || (opts.ext ? '*' + (opts.ext.startsWith('.') ? opts.ext : '.' + opts.ext) : '');
  let re;
  try {
    re = new RegExp(opts.literal ? pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : pattern, opts.ignore_case ? 'i' : '');
  } catch (e) {
    throw new Error(T('badPattern', { err: e.message }));
  }
  const withDocs = async (acc, tail = '') => {
    const skipped = await searchDocs(root, start, re, glob, ctx, ignore, acc);
    return formatSearch(acc, ctx) + tail + (skipped ? T('docSearchSkipped', { n: skipped }) : '');
  };
  const rg = findRg();
  if (rg) {
    let acc = null;
    try {
      acc = await searchRg(rg, root, start, pattern, { ...opts, glob, ctx }, ignore);
    } catch {
      // rg 出错（版本太旧、参数不支持等）就用 Node 实现
    }
    if (acc) return withDocs(acc);
  }
  const match = globMatcher(glob);
  const acc = newAcc();
  const walked = await walkFiles(root, start, ignore, async (full, rel) => {
    if (!match(rel) || BINARY_EXT.test(rel)) return;
    let text;
    try {
      const st = await fs.promises.stat(full);
      if (st.size > 2 * 1024 * 1024) return;
      text = await fs.promises.readFile(full, 'utf8');
    } catch {
      return;
    }
    if (text.includes('\u0000')) return; // 二进制
    const lines = text.split('\n');
    const idx = [];
    for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) idx.push(i);
    if (!idx.length) return;
    const isHit = new Set(idx);
    let last = -1;
    for (const i of idx) {
      for (let k = Math.max(i - ctx, last + 1); k <= Math.min(lines.length - 1, i + ctx); k++) {
        accAdd(acc, rel, isHit.has(k) ? ':' : '-', k + 1, lines[k]);
        last = k;
      }
    }
  });
  return withDocs(acc, walked.truncated ? T('scanTruncated', { n: MAX_FILES_SCANNED }) : '');
}

function searchRg(rg, root, start, pattern, o, ignore) {
  const { spawn } = require('child_process');
  const args = ['--line-number', '--no-heading', '--color', 'never', '--hidden', '--no-require-git', '--max-columns', '300', '--max-columns-preview', '--max-filesize', '2M'];
  if (o.ignore_case) args.push('-i');
  if (o.literal) args.push('-F');
  if (o.ctx) args.push('-C', String(o.ctx));
  if (o.glob) args.push('--iglob', o.glob.includes('/') ? o.glob : '**/' + o.glob);
  for (const d of ignore) args.push('--glob', '!' + d);
  args.push('-e', pattern, '--', path.relative(root, start) || '.');
  return new Promise((resolve, reject) => {
    const child = spawn(rg, args, { cwd: root });
    const acc = newAcc();
    let buf = '';
    let err = '';
    const take = (line) => {
      const m = /^(.+?)([:-])(\d+)[:-](.*)$/.exec(line || '');
      if (m) accAdd(acc, m[1].replace(/^\.\//, '').split(path.sep).join('/'), m[2], Number(m[3]), m[4]);
    };
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      const parts = buf.split('\n');
      buf = parts.pop();
      parts.forEach(take);
      if (acc.hits > 5000) child.kill(); // 匹配太多：已经够说明问题了
    });
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => {
      take(buf);
      if (code === 2 && !acc.hits) return reject(new Error(err || 'rg failed'));
      resolve(acc);
    });
  });
}

async function findFiles(root, pattern, sub, ignore = DEFAULT_IGNORE) {
  if (!pattern) throw new Error(T('noPattern'));
  const start = safePath(root, sub || '.');
  if (!fs.existsSync(start)) throw new Error(T('notExist', { path: sub }));
  const p = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  const wild = /[*?{]/.test(p);
  const needle = p.toLowerCase();
  const match = wild ? globMatcher(p) : (rel) => rel.slice(rel.lastIndexOf('/') + 1).toLowerCase().includes(needle) || (needle.includes('/') && rel.toLowerCase().includes(needle));
  let found = null;
  let truncated = false;
  const rg = findRg();
  if (rg) {
    try {
      found = (await rgFiles(rg, root, start, ignore)).filter((rel) => match(rel));
    } catch {
      found = null; // rg 出错就用自带遍历
    }
  }
  if (!found) {
    found = [];
    truncated = (
      await walkFiles(root, start, ignore, (full, rel) => {
        if (match(rel)) found.push(rel);
      })
    ).truncated;
  }
  found.sort();
  if (!found.length) return T('noFiles') + (truncated ? T('scanTruncated', { n: MAX_FILES_SCANNED }) : '');
  return T('findSummary', { n: found.length }) + (found.length > FIND_MAX ? T('findTruncated', { n: FIND_MAX }) : '') + '\n' + found.slice(0, FIND_MAX).join('\n') + (truncated ? T('scanTruncated', { n: MAX_FILES_SCANNED }) : '');
}
// 列出整个工作区的文件（生成项目地图用）：有 rg 就用 rg --files，否则自带遍历；都认 .gitignore
async function listAllFiles(root, ignore = DEFAULT_IGNORE) {
  const rg = findRg();
  if (rg) {
    try {
      const files = await rgFiles(rg, root, root, ignore);
      return { files: files.slice(0, MAX_FILES_SCANNED), truncated: files.length > MAX_FILES_SCANNED };
    } catch {}
  }
  const files = [];
  const { truncated } = await walkFiles(root, root, ignore, (full, rel) => {
    files.push(rel);
  });
  return { files, truncated };
}
// rg --files：列出 start 下所有文件（相对工作区根），认 .gitignore 和忽略目录
function rgFiles(rg, root, start, ignore) {
  const { spawn } = require('child_process');
  const args = ['--files', '--hidden', '--no-require-git', '--color', 'never'];
  for (const d of ignore) args.push('--glob', '!' + d);
  args.push('--', path.relative(root, start) || '.');
  return new Promise((resolve, reject) => {
    const child = spawn(rg, args, { cwd: root });
    let buf = '';
    let err = '';
    child.stdout.on('data', (d) => {
      buf += d;
      if (buf.length > 64 * 1024 * 1024) child.kill();
    });
    child.stderr.on('data', (d) => (err += d));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0 && code !== 1) return reject(new Error(err || 'rg --files failed'));
      resolve(buf.split('\n').filter(Boolean).map((l) => l.replace(/\\/g, '/').replace(/^\.\//, '')));
    });
  });
}

// ---------- 改文件：先精确匹配，匹配不上再宽松匹配，还不行就把最接近的原文给模型 ----------
// 模型常因为一个空格、缩进、Windows 换行（\r\n）或误带了 read_file 的行号而匹配失败，然后反复重试。
const LINE_NO_RE = /^\s*\d+ {2}/; // read_file 输出的行号前缀「   12  」
const squash = (l) => l.trim().replace(/\s+/g, ' ');
const indentOf = (l) => /^[ \t]*/.exec(l)[0];
function countOf(text, s) {
  let n = 0;
  for (let i = text.indexOf(s); i >= 0; i = text.indexOf(s, i + s.length)) n++;
  return n;
}
function lineNosOf(text, s, max = 5) {
  const out = [];
  for (let i = text.indexOf(s); i >= 0 && out.length < max; i = text.indexOf(s, i + s.length)) out.push(text.slice(0, i).split('\n').length);
  return out;
}
// 两行有多像（0～1）：去掉空白后按相邻两个字符的重合度算
function similar(a, b) {
  a = a.replace(/\s+/g, '');
  b = b.replace(/\s+/g, '');
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const m = new Map();
  for (let i = 0; i < a.length - 1; i++) m.set(a.slice(i, i + 2), (m.get(a.slice(i, i + 2)) || 0) + 1);
  let hit = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const k = b.slice(i, i + 2);
    const n = m.get(k);
    if (n) (hit++, m.set(k, n - 1));
  }
  return (2 * hit) / (a.length + b.length - 2);
}
// 找文件里和 oldLines 最像的一段，返回带行号的原文；不够像就返回空
function closestSnippet(lines, oldLines) {
  const olds = oldLines.slice(0, 30);
  const n = olds.length;
  if (!n || lines.length > 30000) return '';
  let best = 0;
  let at = -1;
  for (let i = 0; i + n <= lines.length || (i === 0 && lines.length); i++) {
    let sc = 0;
    for (let k = 0; k < n && i + k < lines.length; k++) sc += similar(lines[i + k], olds[k]);
    if (sc > best) (best = sc), (at = i);
    if (i + n > lines.length) break;
  }
  if (at < 0 || best / n < 0.5) return '';
  const s = Math.max(0, at - 2);
  const e = Math.min(lines.length, at + oldLines.length + 2, s + 60);
  return lines.slice(s, e).map((l, i) => `${String(s + i + 1).padStart(5)}  ${l}`).join('\n');
}
/** 算出改完后的全文。返回 { newText, startLine, oldShown, newShown, how }；找不到 / 不唯一时抛错（错误里带最接近的原文或出现的行号） */
function applyEdit(text, oldStr, newStr) {
  if (!oldStr) throw new Error(T('editEmptyOld'));
  // Windows 换行：文件全是 \r\n 时，统一按 \n 匹配，写回时再换回去
  const crlf = text.includes('\r\n') && !/(^|[^\r])\n/.test(text);
  const t = crlf ? text.replace(/\r\n/g, '\n') : text;
  let o = oldStr.replace(/\r\n/g, '\n');
  let nw = newStr.replace(/\r\n/g, '\n');
  const done = (newText, startLine, oldShown, newShown, how) => ({ newText: crlf ? newText.replace(/\n/g, '\r\n') : newText, startLine, oldShown, newShown, how });
  const exact = (o2, n2, how) => {
    const c = countOf(t, o2);
    if (c > 1) throw new Error(T('notUnique', { n: c }) + T('editAtLines', { lines: lineNosOf(t, o2).join('、') }));
    if (c === 1) {
      const i = t.indexOf(o2);
      return done(t.slice(0, i) + n2 + t.slice(i + o2.length), t.slice(0, i).split('\n').length, o2, n2, how);
    }
    return null;
  };
  let r = exact(o, nw, '');
  if (r) return r;
  // 误带了 read_file 的行号：每一行都有就去掉再试
  const oLines0 = o.split('\n');
  if (oLines0.filter((l) => l.trim()).every((l) => LINE_NO_RE.test(l))) {
    o = oLines0.map((l) => l.replace(LINE_NO_RE, '')).join('\n');
    if (nw.split('\n').filter((l) => l.trim()).every((l) => LINE_NO_RE.test(l))) nw = nw.split('\n').map((l) => l.replace(LINE_NO_RE, '')).join('\n');
    r = exact(o, nw, 'lineno');
    if (r) return r;
  }
  // 按整行、忽略行首行尾和多余空白再匹配一次
  const lines = t.split('\n');
  const oLines = o.split('\n');
  while (oLines.length > 1 && !oLines[0].trim()) oLines.shift();
  while (oLines.length > 1 && !oLines[oLines.length - 1].trim()) oLines.pop();
  const want = oLines.map(squash);
  if (want.some(Boolean)) {
    const hits = [];
    for (let i = 0; i + want.length <= lines.length; i++) {
      let ok = true;
      for (let k = 0; k < want.length && ok; k++) ok = squash(lines[i + k]) === want[k];
      if (ok) hits.push(i);
    }
    if (hits.length > 1) throw new Error(T('notUnique', { n: hits.length }) + T('editAtLines', { lines: hits.slice(0, 5).map((i) => i + 1).join('、') }));
    if (hits.length === 1) {
      const i = hits[0];
      // 缩进按文件里的来：模型写的缩进和原文差多少，新内容就整体挪多少
      const k0 = oLines.findIndex((l) => l.trim());
      const from = indentOf(oLines[k0]);
      const to = indentOf(lines[i + k0]);
      const nLines = nw.split('\n').map((l) => (from === to || !l.trim() ? l : l.startsWith(from) ? to + l.slice(from.length) : l));
      const out = [...lines.slice(0, i), ...nLines, ...lines.slice(i + oLines.length)];
      return done(out.join('\n'), i + 1, lines.slice(i, i + oLines.length).join('\n'), nLines.join('\n'), 'loose');
    }
  }
  const near = closestSnippet(lines, oLines);
  throw new Error(near ? T('notFoundNear') + '\n' + near : T('notFound'));
}

/**
 * 逐行对比改动前后的全文，只列出改了的行，前后各带 context 行原文（像 git diff）。
 * 返回 [{type:'ctx'|'del'|'add'|'gap', no, text}]：no 是行号（删掉的行用旧行号，其余用新行号），gap 表示中间省略了没改的行。
 * 先去掉开头结尾相同的部分，中间再做 LCS；中间部分太大时退化成「整段删、整段加」，免得卡住。
 */
function lineDiff(oldText, newText, context = 2, maxRows = 400) {
  const a = oldText ? String(oldText).split('\n') : [];
  const b = newText ? String(newText).split('\n') : [];
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const am = a.slice(pre, a.length - suf);
  const bm = b.slice(pre, b.length - suf);
  // ops：按顺序的 [type, 旧行下标, 新行下标]（下标是全文里的）
  const ops = [];
  for (let i = 0; i < pre; i++) ops.push(['ctx', i, i]);
  if (am.length * bm.length <= 4_000_000) {
    const n = am.length, m = bm.length;
    const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = am[i] === bm[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && am[i] === bm[j]) ops.push(['ctx', pre + i++, pre + j++]);
      else if (j < m && (i >= n || L[i][j + 1] > L[i + 1][j])) ops.push(['add', -1, pre + j++]);
      else ops.push(['del', pre + i++, -1]);
    }
  } else {
    am.forEach((_, k) => ops.push(['del', pre + k, -1]));
    bm.forEach((_, k) => ops.push(['add', -1, pre + k]));
  }
  for (let k = 0; k < suf; k++) ops.push(['ctx', a.length - suf + k, b.length - suf + k]);
  // 只留改动的行和它们前后 context 行
  const keep = new Array(ops.length).fill(false);
  ops.forEach((o, k) => {
    if (o[0] === 'ctx') return;
    for (let d = Math.max(0, k - context); d <= Math.min(ops.length - 1, k + context); d++) keep[d] = true;
  });
  const rows = [];
  let last = -1;
  for (let k = 0; k < ops.length && rows.length < maxRows; k++) {
    if (!keep[k]) continue;
    if (last >= 0 && k > last + 1) rows.push({ type: 'gap', no: 0, text: '' });
    const [t, ia, ib] = ops[k];
    rows.push({ type: t, no: (t === 'del' ? ia : ib) + 1, text: t === 'del' ? a[ia] : b[ib] });
    last = k;
  }
  return rows;
}
// 对比结果里加了几行、删了几行
const diffStats = (rows) => ({ add: rows.filter((r) => r.type === 'add').length, del: rows.filter((r) => r.type === 'del').length });

/** 全部替换：old 出现几处换几处（只按原文精确匹配） */
function replaceAll(text, oldStr, newStr) {
  if (!oldStr) throw new Error(T('editEmptyOld'));
  const crlf = text.includes('\r\n') && !/(^|[^\r])\n/.test(text);
  const t = crlf ? text.replace(/\r\n/g, '\n') : text;
  const o = oldStr.replace(/\r\n/g, '\n');
  const n = countOf(t, o);
  if (!n) throw new Error(T('notFound'));
  const out = t.split(o).join(newStr.replace(/\r\n/g, '\n'));
  return { newText: crlf ? out.replace(/\n/g, '\r\n') : out, startLine: t.slice(0, t.indexOf(o)).split('\n').length, how: '', count: n };
}
/** 一次多处修改：按顺序在上一处改完的结果上继续改；任何一处找不到 / 不唯一就整体失败（文件不动），错误里写明是第几处 */
function applyEdits(text, edits) {
  if (!Array.isArray(edits) || !edits.length) throw new Error(T('editEmptyOld'));
  if (edits.length > 50) throw new Error(T('tooManyEdits'));
  let cur = text;
  let first = null;
  let how = '';
  edits.forEach((e, i) => {
    try {
      const r = e.replace_all ? replaceAll(cur, e.old_string, e.new_string ?? '') : applyEdit(cur, e.old_string, e.new_string ?? '');
      cur = r.newText;
      if (first == null) first = r.startLine;
      if (r.how === 'loose') how = 'loose';
    } catch (err) {
      throw new Error(T('editNth', { n: i + 1, total: edits.length }) + err.message);
    }
  });
  return { newText: cur, startLine: first || 1, how };
}
// 生成 diff 预览，供用户确认；newText 是改完后的全文。args：{old_string, new_string, replace_all, edits}
function makeEditPreview(root, p, args) {
  const abs = safePath(root, p);
  const text = fs.readFileSync(abs, 'utf8');
  const { newText, startLine, how } = Array.isArray(args.edits) && args.edits.length
    ? applyEdits(text, args.edits)
    : args.replace_all
      ? replaceAll(text, args.old_string, args.new_string ?? '')
      : applyEdit(text, args.old_string, args.new_string ?? '');
  const diff = lineDiff(text, newText);
  return { abs, text, newText, diff, startLine, how };
}

function backup(backupDir, abs) {
  if (!fs.existsSync(abs)) return;
  const dest = path.join(backupDir, `${Date.now()}_${path.basename(abs)}`);
  fs.mkdirSync(backupDir, { recursive: true });
  fs.copyFileSync(abs, dest);
}

// extraPath：额外加到 PATH 最前面的目录（Shuttle 自己装的 Node.js / uv，技能脚本常用）
// 用户安全保存的密钥：执行命令时作为同名环境变量注入（main.js 设置来源，值不经过模型）
let secretEnv = () => ({});
function setSecretEnv(fn) {
  secretEnv = typeof fn === 'function' ? fn : () => ({});
}
function runCommand(root, command, signal, timeoutSec = 60, extraPath = []) {
  return new Promise((resolve) => {
    // Windows 没有 SHELL 环境变量，用系统自带的 cmd.exe；先切到 UTF-8 代码页，否则中文 Windows 上输出是乱码
    const isWin = process.platform === 'win32';
    const shell = isWin ? process.env.ComSpec || 'cmd.exe' : process.env.SHELL || '/bin/zsh';
    const cmd = isWin ? `chcp 65001>nul & ${command}` : command;
    const env = { ...process.env, ...secretEnv(), ...(extraPath.length ? { PATH: [...extraPath, process.env.PATH || ''].join(require('path').delimiter) } : {}) };
    const child = exec(cmd, { cwd: root, timeout: timeoutSec * 1000, maxBuffer: 4 * 1024 * 1024, shell, windowsHide: true, env },
      (err, stdout, stderr) => {
        let out = '';
        if (stdout) out += stdout;
        if (stderr) out += (out ? '\n' : '') + '[stderr]\n' + stderr;
        if (err) out += '\n' + T('exitCode', { code: err.code ?? '?', killed: err.killed ? T('killedTimeout') : '' });
        // 交给模型之前瘦身：去颜色码、进度条、重复行；很长时只留开头、结尾和出错处
        out = squeeze(out, { similar: T('sqSimilar'), repeat: T('sqRepeat'), skipped: T('sqSkipped'), cut: T('midTruncated') }, !!err);
        resolve(out || T('noOutput'));
      });
    signal?.addEventListener('abort', () => child.kill());
  });
}

// ---------- 后台命令：开发服务器、监听编译、跑很久的构建 ----------
const BG_MAX = 5; // 同时最多几个
const BG_KEEP = 200 * 1024; // 每个最多保留多少字符的输出（超出丢掉最早的）
const bgJobs = new Map(); // id -> { child, command, root, out, readPos, dropped, done, code, startedAt }
let bgSeq = 0;
function bgAppend(job, chunk) {
  job.out += chunk;
  if (job.out.length > BG_KEEP * 1.5) {
    const cut = job.out.length - BG_KEEP;
    job.out = job.out.slice(cut);
    job.dropped += cut;
    job.readPos = Math.max(0, job.readPos - cut);
  }
}
function startBackground(root, command, extraPath = []) {
  const running = [...bgJobs.values()].filter((j) => !j.done);
  if (running.length >= BG_MAX) return T('bgCmdTooMany', { n: BG_MAX, list: running.map((j) => `${j.id}: ${j.command}`).join('\n') });
  const isWin = process.platform === 'win32';
  const shell = isWin ? process.env.ComSpec || 'cmd.exe' : process.env.SHELL || '/bin/zsh';
  const args = isWin ? ['/d', '/s', '/c', `chcp 65001>nul & ${command}`] : ['-c', command];
  const env = { ...process.env, ...secretEnv(), ...(extraPath.length ? { PATH: [...extraPath, process.env.PATH || ''].join(path.delimiter) } : {}), FORCE_COLOR: '0' };
  // 非 Windows 用独立进程组，停止时能连子进程一起结束
  const child = require('child_process').spawn(shell, args, { cwd: root, env, windowsHide: true, detached: !isWin });
  // 已结束的后台命令：超过 30 分钟或多于 20 条就丢掉最早的（输出和进程对象一直留着会慢慢占内存）
  const doneJobs = [...bgJobs.values()].filter((j) => j.done);
  for (const [k, j] of doneJobs.entries()) if (doneJobs.length - k > 20 || Date.now() - (j.endedAt || j.startedAt) > 30 * 60 * 1000) bgJobs.delete(j.id);
  const id = 'bg' + ++bgSeq;
  const job = { id, child, command, root, out: '', readPos: 0, dropped: 0, done: false, code: null, startedAt: Date.now(), waiters: [] };
  bgJobs.set(id, job);
  child.stdout.on('data', (d) => bgAppend(job, d.toString()));
  child.stderr.on('data', (d) => bgAppend(job, d.toString()));
  const finish = (code) => {
    if (job.done) return;
    job.done = true;
    job.endedAt = Date.now();
    job.code = code;
    job.waiters.splice(0).forEach((f) => f());
  };
  child.on('exit', (code, sig) => finish(code ?? sig ?? '?'));
  child.on('error', (e) => (bgAppend(job, String(e.message)), finish('error')));
  return T('bgCmdStarted', { id });
}
function bgKill(job) {
  if (job.done) return;
  try {
    if (process.platform === 'win32') require('child_process').exec(`taskkill /pid ${job.child.pid} /T /F`, { windowsHide: true });
    else process.kill(-job.child.pid, 'SIGTERM');
  } catch {
    try { job.child.kill(); } catch {}
  }
}
function fmtAge(ms) {
  const s = Math.round(ms / 1000);
  return s < 60 ? s + 's' : Math.floor(s / 60) + 'm' + (s % 60) + 's';
}
async function bgOutput(id, wait = 0, signal) {
  if (!id) {
    if (!bgJobs.size) return T('bgCmdNone');
    return [...bgJobs.values()].map((j) => `${j.id}  ${j.done ? T('bgCmdExited', { code: j.code }) : T('bgCmdRunning', { t: fmtAge(Date.now() - j.startedAt) })}  $ ${j.command}`).join('\n');
  }
  const job = bgJobs.get(String(id));
  if (!job) return T('bgCmdNotFound', { id });
  const w = Math.min(120, Math.max(0, Number(wait) || 0));
  if (w && !job.done) {
    await new Promise((resolve) => {
      const t = setTimeout(resolve, w * 1000);
      job.waiters.push(() => (clearTimeout(t), resolve()));
      signal?.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
    });
  }
  const fresh = job.out.slice(job.readPos);
  job.readPos = job.out.length;
  if (job.done) job.reported = true; // 模型自己查到结束了，就不用再通知
  const head = job.done ? T('bgCmdExited', { code: job.code }) : T('bgCmdRunning', { t: fmtAge(Date.now() - job.startedAt) });
  const body = squeeze(fresh, { similar: T('sqSimilar'), repeat: T('sqRepeat'), skipped: T('sqSkipped'), cut: T('midTruncated') }, job.done && job.code !== 0);
  return `${job.id} ${head}\n${body || T('bgCmdNoNew')}`;
}
function bgStop(id) {
  const job = bgJobs.get(String(id));
  if (!job) return T('bgCmdNotFound', { id });
  if (job.done) return T('bgCmdExited', { code: job.code });
  bgKill(job);
  return T('bgCmdStopped', { id: job.id });
}
/** 刚结束、模型还不知道的后台命令（每条只报一次）：[{ id, command, code, tail }]。任务进行中附在工具结果后面告诉模型，模型不用反复去查 */
function takeFinished(root) {
  const out = [];
  for (const j of bgJobs.values()) {
    if (!j.done || j.reported || (root && j.root !== root)) continue;
    j.reported = true;
    const lines = j.out.slice(j.readPos).replace(/\s+$/, '').split('\n');
    out.push({ id: j.id, command: j.command, code: j.code, secs: Math.round(((j.endedAt || Date.now()) - j.startedAt) / 1000), tail: lines.slice(-8).join('\n').slice(-1200) });
    j.readPos = j.out.length;
  }
  return out;
}
/** 还在运行的后台命令（给「到哪了」用） */
function bgList() {
  return [...bgJobs.values()].filter((j) => !j.done).map((j) => ({ id: j.id, command: j.command, ms: Date.now() - j.startedAt }));
}
/** 退出应用时：停掉所有后台命令 */
function bgKillAll() {
  for (const j of bgJobs.values()) bgKill(j);
}

module.exports = {
  setExtraRoots,
  startBackground, bgOutput, bgStop, bgKillAll, bgList, takeFinished, setSecretEnv, setRgProvider,
  lineDiff,
  diffStats, setLang, DEFAULT_IGNORE, OLD_DEFAULT_IGNORE, listAllFiles, definitions, safePath, listDir, readFile, readFileAt, search, findFiles, globToRegExp, applyEdit, applyEdits, replaceAll, makeEditPreview, backup, runCommand };
