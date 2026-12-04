// Markdown 渲染：主窗口和快捷小窗共用。
// 依赖页面里先定义好的 esc()（HTML 转义）和 T()（文案），这里只用函数声明，调用时才去取它们。
// ---------- Markdown ----------
// 够用的 Markdown：标题、段落、列表（两级）、引用、表格、分隔线、代码块，行内的代码 / 粗体 / 斜体 / 删除线 / 链接
// 所有内容先转义再加标签，模型输出里的 HTML 不会被执行；链接点击后用系统浏览器打开（只允许 http/https）
// 本地文件：完整路径（C:\…、/Users/…、file:///…）。点一下用系统默认程序打开，旁边的小图标在文件夹里显示
const LOCAL_PATH = /^(?:[A-Za-z]:[\\/]|\/(?!\/)|file:\/\/)/;
const FILE_EXT = 'xlsx|xlsm|xls|csv|docx|doc|pptx|ppt|pdf|md|txt|json|html?|png|jpe?g|gif|webp|svg|mp4|mov|mp3|wav|zip|rar|7z|py|js|ts|sql|log|xml|ya?ml';
function fileLink(p, label) {
  const name = label || p.split(/[\\/]/).filter(Boolean).pop() || p;
  return `<span class="file-link"><a data-file="${p}" title="${p}">📄 ${name}</a><a class="file-reveal" data-reveal="${p}" title="${T('revealInFolder')}">⤴</a></span>`;
}
function mdInline(t) {
  const codes = [];
  const links = [];
  const keep = (h) => `\u0001${links.push(h) - 1}\u0001`;
  let s = esc(t).replace(/`([^`]+)`/g, (_, c) => (LOCAL_PATH.test(c.trim()) && new RegExp(`\\.(${FILE_EXT})$`, 'i').test(c.trim()) ? keep(fileLink(c.trim())) : `\u0000${codes.push(c) - 1}\u0000`));
  s = s
    // 本地文件链接：[名字](</C:/a b/x.xlsx>)、[名字](C:/x.xlsx)、[名字](file:///…)
    .replace(/\[([^\]]+)\]\(&lt;([^&]+?)&gt;\)/g, (m, txt, p) => (LOCAL_PATH.test(p) ? keep(fileLink(p, txt)) : m))
    .replace(/\[([^\]]+)\]\(((?:[A-Za-z]:[\\/]|\/(?!\/)|file:\/\/)[^\s)]+)\)/g, (_, txt, p) => keep(fileLink(p, txt)))
    // 正文里直接写的完整路径（以文件扩展名结尾）
    .replace(new RegExp(`(^|[\\s（(：:"“])((?:[A-Za-z]:[\\\\/]|/(?:Users|home|tmp|private|var|Volumes|mnt|opt)/)[^\\s<>"”，。；、）)\\u0000\\u0001]+?\\.(?:${FILE_EXT}))(?=$|[\\s，。；、）)"”])`, 'gi'), (_, pre, p) => `${pre}${keep(fileLink(p))}`);
  s = s
    // 图片：不直接加载外部图片（会泄露访问记录），显示成可点开的链接
    .replace(/!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g, (_, alt, url) => `<a data-href="${url}" title="${url}">🖼 ${alt || 'image'}</a>`)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, txt, url) => `<a data-href="${url}" title="${url}">${txt}</a>`)
    .replace(/&lt;(https?:\/\/[^\s&]+)&gt;/g, (_, url) => `<a data-href="${url}">${url}</a>`)
    .replace(/(^|[\s（(：:])(https?:\/\/[^\s<）)，。]+)/g, (_, pre, url) => `${pre}<a data-href="${url}">${url}</a>`)
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/__([^_]+)__/g, '<b>$1</b>')
    .replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\*)/g, '$1<i>$2</i>')
    .replace(/~~([^~]+)~~/g, '<s>$1</s>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[i]}</code>`).replace(/\u0001(\d+)\u0001/g, (_, i) => links[i]);
}
const isTableSep = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);
// 单元格里转义的竖线（\|）不算分隔
const tableCells = (l) => l.trim().replace(/^\|/, '').replace(/(^|[^\\])\|$/, '$1').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
function mdBlock(text) {
  const lines = text.split('\n');
  let out = '';
  let para = [];
  const flushPara = () => {
    if (para.length) out += `<p>${para.map(mdInline).join('<br>')}</p>`;
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if (!line.trim()) {
      flushPara();
      continue;
    }
    // 标题
    if ((m = /^(#{1,6})\s+(.*)$/.exec(line))) {
      flushPara();
      const lv = Math.min(m[1].length, 4);
      out += `<div class="h h${lv}">${mdInline(m[2].replace(/\s#+\s*$/, ''))}</div>`;
      continue;
    }
    // 分隔线
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      flushPara();
      out += '<hr>';
      continue;
    }
    // 表格：表头 + 分隔行
    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      flushPara();
      const head = tableCells(line);
      const aligns = tableCells(lines[i + 1]).map((c) => (/^:-+:$/.test(c) ? 'center' : /-+:$/.test(c) ? 'right' : ''));
      const rows = [];
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) rows.push(tableCells(lines[i++]));
      i--;
      const td = (tag, c, k) => `<${tag}${aligns[k] ? ` style="text-align:${aligns[k]}"` : ''}>${mdInline(c)}</${tag}>`;
      out += `<div class="table-wrap"><table><thead><tr>${head.map((c, k) => td('th', c, k)).join('')}</tr></thead><tbody>${rows
        .map((r) => `<tr>${head.map((_, k) => td('td', r[k] ?? '', k)).join('')}</tr>`).join('')}</tbody></table></div>`;
      continue;
    }
    // 引用
    if (/^\s*>/.test(line)) {
      flushPara();
      const q = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, ''));
      i--;
      out += `<blockquote>${mdBlock(q.join('\n'))}</blockquote>`;
      continue;
    }
    // 列表（缩进 2 个空格以上算第二级）
    if (/^\s*([-*+•]|\d+[.)、])\s+/.test(line)) {
      flushPara();
      const items = [];
      const isItem = (l) => /^\s*([-*+•]|\d+[.)、])\s+/.test(l || '');
      for (;;) {
        // 列表项之间隔着空行（AI 常这样写）也算同一个列表，不然每项都从 1 开始编号
        if (i < lines.length && !lines[i].trim() && items.length) {
          let j = i;
          while (j < lines.length && !lines[j].trim()) j++;
          // 只合并同一种列表（编号接编号、圆点接圆点）
          if (isItem(lines[j]) && /^\s*\d/.test(lines[j]) === items[items.length - 1].ordered) { i = j; continue; }
          break;
        }
        if (!(i < lines.length && (isItem(lines[i]) || (/^\s{2,}\S/.test(lines[i]) && items.length)))) break;
        const l = lines[i++];
        const lm = /^(\s*)([-*+•]|\d+[.)、])\s+(.*)$/.exec(l);
        if (lm) items.push({ indent: lm[1].replace(/\t/g, '  ').length, ordered: /\d/.test(lm[2]), num: parseInt(lm[2], 10), text: lm[3] });
        else items[items.length - 1].text += ' ' + l.trim();
      }
      i--;
      const base = items[0].indent;
      let html = '';
      const stack = [];
      for (const it of items) {
        // 最多三级；一次只能往里进一级；同一级里圆点和编号可以混着嵌
        const want = it.indent <= base + 1 ? 0 : it.indent <= base + 5 ? 1 : 2;
        const lv = Math.min(want, stack.length);
        const tag = it.ordered ? 'ol' : 'ul';
        while (stack.length > lv + 1) html += `</li></${stack.pop()}>`;
        if (stack.length === lv + 1 && stack[stack.length - 1] !== tag) html += `</li></${stack.pop()}>`;
        if (stack.length === lv) {
          // 编号不从 1 开始（比如中间被段落隔开后接着写 3.）时保留原来的编号
          html += tag === 'ol' && it.num > 1 ? `<ol start="${it.num}">` : `<${tag}>`;
          stack.push(tag);
        } else html += '</li>';
        // 待办列表：- [ ] / - [x]
        const task = /^\[([ xX])\]\s+(.*)$/.exec(it.text);
        html += task ? `<li class="task-item"><span class="task-box${task[1] === ' ' ? '' : ' done'}">${task[1] === ' ' ? '☐' : '☑'}</span> ${mdInline(task[2])}` : `<li>${mdInline(it.text)}`;
      }
      while (stack.length) html += `</li></${stack.pop()}>`;
      out += html;
      continue;
    }
    para.push(line);
  }
  flushPara();
  return out;
}
// ---------- 代码高亮 ----------
// 轻量的通用高亮：注释、字符串、数字、关键字、类型名、函数名、注解。不追求完全准确，按语言族挑注释写法和关键字。
const HL_KW = new Set(('abstract and as assert async await break case catch class const continue def default defer del delete do elif else enum export extends ' +
  'final finally fn for from func function go goto if impl implements import in instanceof interface is lambda let loop match mod module mut namespace new ' +
  'nonlocal not or package pass private protected pub public raise return select static struct super switch synchronized this throw throws trait try type ' +
  'typeof use val var void volatile when where while with yield true false null nil None True False undefined self Self ' +
  'then fi done esac echo export local function source sudo ' +
  'SELECT FROM WHERE INSERT INTO VALUES UPDATE SET DELETE CREATE TABLE ALTER DROP INDEX JOIN LEFT RIGHT INNER OUTER ON GROUP BY ORDER HAVING LIMIT AND OR NOT NULL AS DISTINCT UNION PRIMARY KEY DEFAULT IS IN LIKE BETWEEN COUNT').split(' '));
const HL_TYPES = new Set('int long short byte char float double boolean bool string str number any unknown never object u8 u16 u32 u64 i8 i16 i32 i64 f32 f64 usize isize dict list tuple set'.split(' '));
function hlRegex(lang) {
  const l = lang.toLowerCase();
  const hash = /^(py|python|sh|bash|zsh|shell|console|ruby|rb|yaml|yml|toml|r|perl|pl|ps1|powershell|dockerfile|makefile|conf|ini)$/.test(l);
  const sql = /^(sql|mysql|pgsql|postgres|sqlite)$/.test(l);
  const com = hash ? '#.*' : sql ? '--.*|\\/\\*[\\s\\S]*?\\*\\/' : '\\/\\/.*|\\/\\*[\\s\\S]*?\\*\\/' + (/^(html|xml|vue|svg)$/.test(l) ? '|<!--[\\s\\S]*?-->' : '');
  return new RegExp(
    '(' + com + ')' + // 1 注释
    '|("""[\\s\\S]*?"""|\'\'\'[\\s\\S]*?\'\'\'|"(?:[^"\\\\\\n]|\\\\.)*"|\'(?:[^\'\\\\\\n]|\\\\.)*\'|`(?:[^`\\\\]|\\\\.)*`)' + // 2 字符串
    '|(@[A-Za-z_][\\w.]*|\\$\\{?[A-Za-z_]\\w*\\}?)' + // 3 注解 / shell 变量
    '|\\b(0x[\\da-fA-F]+|\\d[\\d_]*(?:\\.\\d+)?(?:[eE][+-]?\\d+)?[lLfFdD]?)\\b' + // 4 数字
    '|([A-Za-z_][\\w]*)(?=\\s*\\()' + // 5 函数调用
    '|([A-Za-z_][\\w]*)', // 6 标识符
    'g'
  );
}
function highlight(code, lang) {
  const l = String(lang || '').toLowerCase();
  if (!l || /^(text|txt|plain|plaintext|md|markdown|output|log|diff)$/.test(l) || code.length > 60000) return esc(code);
  const json = l === 'json' || l === 'jsonc';
  const shellish = /^(sh|bash|zsh|shell|console|ps1|powershell|bat|cmd)$/.test(l);
  const re = hlRegex(l);
  let out = '';
  let last = 0;
  let mt;
  const span = (cls, t) => `<span class="tk-${cls}">${esc(t)}</span>`;
  while ((mt = re.exec(code))) {
    out += esc(code.slice(last, mt.index));
    last = re.lastIndex;
    const [t, c, s, a, n, f, id] = mt;
    if (c) out += span('com', c);
    else if (s) out += span(json && /^\s*:/.test(code.slice(last)) ? 'attr' : 'str', s);
    else if (a) out += span('attr', a);
    else if (n) out += span('num', n);
    else if (f) out += HL_KW.has(f) ? span('kw', f) : span('fn', f);
    else if (id) out += HL_KW.has(id) || (/^(sql|mysql|pgsql|postgres|sqlite)$/.test(l) && HL_KW.has(id.toUpperCase())) ? span('kw', id) : HL_TYPES.has(id) || (!shellish && /^[A-Z][a-z]\w*$/.test(id)) ? span('type', id) : esc(id);
    else out += esc(t);
  }
  return out + esc(code.slice(last));
}
// ---------- 数学公式 ----------
// $…$、\(…\) 是行内公式，$$…$$、\[…\] 是独立一行的公式。用 KaTeX 转成 MathML，由浏览器自己排版（不需要字体文件）。
// 代码块、行内代码里的不动；$5 到 $10 这种金额不当公式（结尾 $ 前不能是空格、后面不能紧跟数字或字母）
const MATH_RE = /(`+)[\s\S]*?\1|\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|(?<![\\$\w])\$(?=[^\s$])([^$\n]+?)(?<=[^\s$\\])\$(?![\w$])/g;
function renderMath(tex, display) {
  try {
    const h = katex.renderToString(tex.trim(), { output: 'mathml', displayMode: display, throwOnError: false, strict: 'ignore', trust: false, maxExpand: 500 });
    return display ? `<div class="math-block">${h}</div>` : h;
  } catch {
    return esc(display ? `$$${tex}$$` : `$${tex}$`);
  }
}
function mdMath(text) {
  if (typeof katex === 'undefined' || !/\$|\\\(|\\\[/.test(text)) return mdBlock(text);
  const maths = [];
  const put = (tex, display) => `${maths.push({ tex, display }) - 1}`;
  const src = text.replace(MATH_RE, (m, tick, d1, d2, i1, i2) => {
    if (tick) return m;
    if (d1 != null || d2 != null) return '\n\n' + put(d1 ?? d2, true) + '\n\n';
    return put(i1 ?? i2, false);
  });
  if (!maths.length) return mdBlock(text);
  return mdBlock(src)
    .replace(/<p>(\d+)<\/p>/g, (_, k) => renderMath(maths[k].tex, maths[k].display))
    .replace(/(\d+)/g, (_, k) => renderMath(maths[k].tex, maths[k].display));
}
function md(text) {
  // 流式输出时最后一个代码块可能还没闭合：先当作代码块显示
  const fences = (text.match(/```/g) || []).length;
  if (fences % 2 === 1) text += '\n```';
  const parts = text.split(/```([\w+#.-]*)[^\n]*\n?([\s\S]*?)```/g);
  let html = '';
  for (let i = 0; i < parts.length; i += 3) {
    html += mdMath(parts[i]);
    if (i + 2 < parts.length) {
      const lang = parts[i + 1] || '';
      html += `<div class="code"><div class="code-head"><span>${esc(lang || 'text')}</span><button class="code-copy" type="button">${esc(T('copy'))}</button></div><pre><code>${highlight(parts[i + 2].replace(/\n$/, ''), lang)}</code></pre></div>`;
    }
  }
  return html;
}
