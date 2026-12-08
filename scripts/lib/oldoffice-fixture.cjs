// 测试用：按 [MS-CFB] / [MS-XLS] / [MS-PPT] 生成最小的老格式文件（.xls、.ppt），给 test-oldoffice 用。
// 生成的 .xls 在 macOS 上用系统自带的 Office 预览（qlmanage）能打开，说明是合法文件。
const SIG = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

/** 复合文档：streams = [{ name, data }]（每个流都放大扇区，不用迷你流：流小于 4096 时补齐到 4096） */
function cfb(streams) {
  const SEC = 512;
  const pad = (b, n) => Buffer.concat([b, Buffer.alloc((n - (b.length % n)) % n)]);
  const datas = streams.map((s) => pad(s.data.length < 4096 ? Buffer.concat([s.data, Buffer.alloc(4096 - s.data.length)]) : s.data, SEC));
  const dirCount = streams.length + 1;
  const dirSecs = Math.ceil((dirCount * 128) / SEC);
  const dataSecs = datas.reduce((n, d) => n + d.length / SEC, 0);
  let fatSecs = 1;
  while (fatSecs * 128 < dirSecs + dataSecs + fatSecs) fatSecs++;
  const total = fatSecs + dirSecs + dataSecs;
  const fat = new Array(fatSecs * 128).fill(0xffffffff);
  for (let i = 0; i < fatSecs; i++) fat[i] = 0xfffffffd;
  let s = fatSecs;
  const chainFrom = (start, n) => {
    for (let i = 0; i < n; i++) fat[start + i] = i === n - 1 ? 0xfffffffe : start + i + 1;
  };
  const dirStart = s;
  chainFrom(s, dirSecs);
  s += dirSecs;
  const starts = datas.map((d) => {
    const st = s;
    chainFrom(s, d.length / SEC);
    s += d.length / SEC;
    return st;
  });
  const head = Buffer.alloc(SEC);
  SIG.copy(head, 0);
  head.writeUInt16LE(0x3e, 0x18);
  head.writeUInt16LE(3, 0x1a);
  head.writeUInt16LE(0xfffe, 0x1c);
  head.writeUInt16LE(9, 0x1e);
  head.writeUInt16LE(6, 0x20);
  head.writeUInt32LE(fatSecs, 0x2c);
  head.writeUInt32LE(dirStart, 0x30);
  head.writeUInt32LE(4096, 0x38);
  head.writeUInt32LE(0xfffffffe, 0x3c);
  head.writeUInt32LE(0, 0x40);
  head.writeUInt32LE(0xfffffffe, 0x44);
  head.writeUInt32LE(0, 0x48);
  for (let i = 0; i < 109; i++) head.writeUInt32LE(i < fatSecs ? i : 0xffffffff, 0x4c + i * 4);
  const fatBuf = Buffer.alloc(fatSecs * SEC);
  fat.forEach((v, i) => fatBuf.writeUInt32LE(v >>> 0, i * 4));
  const dir = Buffer.alloc(dirSecs * SEC);
  const entry = (i, name, type, start, size, child = 0xffffffff, left = 0xffffffff, right = 0xffffffff) => {
    const o = i * 128;
    dir.write(name, o, 'utf16le');
    dir.writeUInt16LE((name.length + 1) * 2, o + 0x40);
    dir[o + 0x42] = type;
    dir[o + 0x43] = 1;
    dir.writeUInt32LE(left, o + 0x44);
    dir.writeUInt32LE(right, o + 0x48);
    dir.writeUInt32LE(child, o + 0x4c);
    dir.writeUInt32LE(start >>> 0, o + 0x74);
    dir.writeUInt32LE(size, o + 0x78);
  };
  // 根下面的流排成一条右链（简单合法的红黑树）
  entry(0, 'Root Entry', 5, 0xfffffffe, 0, 1);
  streams.forEach((st, i) => entry(i + 1, st.name, 2, starts[i], Math.max(st.data.length, 4096), 0xffffffff, 0xffffffff, i + 2 <= streams.length ? i + 2 : 0xffffffff));
  for (let i = dirCount; i < (dirSecs * SEC) / 128; i++) dir.writeUInt32LE(0xffffffff, i * 128 + 0x44), dir.writeUInt32LE(0xffffffff, i * 128 + 0x48), dir.writeUInt32LE(0xffffffff, i * 128 + 0x4c);
  void total;
  return Buffer.concat([head, fatBuf, dir, ...datas]);
}

// ---------- BIFF8 ----------
const rec = (type, data) => {
  const h = Buffer.alloc(4);
  h.writeUInt16LE(type, 0);
  h.writeUInt16LE(data.length, 2);
  return Buffer.concat([h, data]);
};
const u16 = (v) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(v);
  return b;
};
const u32 = (v) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v >>> 0);
  return b;
};
const uniStr = (s, lenBytes = 2) => Buffer.concat([lenBytes === 2 ? u16(s.length) : Buffer.from([s.length]), Buffer.from([1]), Buffer.from(s, 'utf16le')]);
const bof = (dt) => rec(0x0809, Buffer.concat([u16(0x0600), u16(dt), u16(0x0dbb), u16(0x07cc), u32(0), u32(6)]));
function xf(fmt, style) {
  const b = Buffer.alloc(20);
  b.writeUInt16LE(0, 0);
  b.writeUInt16LE(fmt, 2);
  b.writeUInt16LE(style ? 0xfff5 : 0x0001, 4);
  b.writeUInt16LE(0x20, 6);
  return rec(0x00e0, b);
}
/**
 * sheets: [{ name, cells: [[row, col, value]] }]，value：字符串 → SST；数字 → NUMBER；{ date: 序列号 } → 日期格式的 NUMBER；
 * { rk: 数 } → RK；{ formulaStr: '...' } → 公式（字符串结果）；{ mulrk: [数...] } → MULRK；{ bool: true }
 * opts.longSst：塞一个很长的字符串，让 SST 跨 CONTINUE 记录
 */
function xls(sheets, opts = {}) {
  const strings = [];
  const idx = (s) => (strings.includes(s) ? strings.indexOf(s) : strings.push(s) - 1);
  for (const sh of sheets) for (const [, , v] of sh.cells) if (typeof v === 'string') idx(v);
  if (opts.longSst) idx(opts.longSst);
  const font = rec(0x0031, Buffer.concat([u16(200), u16(0), u16(0x7fff), u16(400), u16(0), Buffer.from([0, 0, 0, 0]), Buffer.from([5, 1]), Buffer.from('Arial', 'utf16le')]));
  const xfs = [];
  for (let i = 0; i < 15; i++) xfs.push(xf(0, true));
  xfs.push(xf(0, false)); // 15：普通单元格
  xfs.push(xf(14, false)); // 16：日期
  // SST：按 8224 字节切成 SST + CONTINUE，字符串跨段时新段开头写标志字节
  const items = strings.map((s) => ({ head: Buffer.concat([u16(s.length), Buffer.from([1])]), body: Buffer.from(s, 'utf16le') }));
  const segs = [];
  let cur = Buffer.concat([u32(strings.length), u32(strings.length)]);
  const MAX = 8224;
  for (const it of items) {
    if (cur.length + it.head.length + 2 > MAX) (segs.push(cur), (cur = Buffer.alloc(0)));
    cur = Buffer.concat([cur, it.head]);
    let body = it.body;
    while (body.length) {
      const room = (MAX - cur.length) & ~1;
      if (room <= 0) {
        segs.push(cur);
        cur = Buffer.from([1]);
        continue;
      }
      cur = Buffer.concat([cur, body.subarray(0, room)]);
      body = body.subarray(room);
      if (body.length) (segs.push(cur), (cur = Buffer.from([1])));
    }
  }
  segs.push(cur);
  const sst = Buffer.concat(segs.map((d, i) => rec(i ? 0x003c : 0x00fc, d)));
  const sheetBufs = sheets.map((sh) => {
    const cells = sh.cells.map(([r, c, v]) => {
      const rc = Buffer.concat([u16(r), u16(c)]);
      if (typeof v === 'string') return rec(0x00fd, Buffer.concat([rc, u16(15), u32(idx(v))]));
      if (typeof v === 'number') {
        const d = Buffer.alloc(8);
        d.writeDoubleLE(v);
        return rec(0x0203, Buffer.concat([rc, u16(15), d]));
      }
      if (v.date != null) {
        const d = Buffer.alloc(8);
        d.writeDoubleLE(v.date);
        return rec(0x0203, Buffer.concat([rc, u16(16), d]));
      }
      if (v.rk != null) return rec(0x027e, Buffer.concat([rc, u16(15), u32(Number.isInteger(v.rk) ? ((v.rk << 2) | 2) >>> 0 : rkDouble(v.rk))]));
      if (v.mulrk) return rec(0x00bd, Buffer.concat([rc, ...v.mulrk.map((n) => Buffer.concat([u16(15), u32(((n << 2) | 2) >>> 0)])), u16(c + v.mulrk.length - 1)]));
      if (v.bool != null) return rec(0x0205, Buffer.concat([rc, u16(15), Buffer.from([v.bool ? 1 : 0, 0])]));
      if (v.formulaStr != null) {
        const val = Buffer.from([0, 0, 0, 0, 0, 0, 0xff, 0xff]);
        const f = rec(0x0006, Buffer.concat([rc, u16(15), val, u16(0), u32(0), u16(3), Buffer.from([0x17, 0, 0])]));
        return Buffer.concat([f, rec(0x0207, uniStr(v.formulaStr))]);
      }
      throw new Error('unknown cell');
    });
    return Buffer.concat([bof(0x0010), rec(0x0200, Buffer.concat([u32(0), u32(1000), u16(0), u16(50), u16(0)])), ...cells, rec(0x023e, Buffer.concat([u16(0x06b6), u16(0), u16(0), u16(0x40), u16(0), u16(0), u32(0), u16(0)])), rec(0x000a, Buffer.alloc(0))]);
  });
  // 先算全局部分长度，确定每个工作表的偏移
  const bsData = (name, off) => Buffer.concat([u32(off), Buffer.from([0, 0]), uniStr(name, 1)]);
  const globalsNoBs = [bof(0x0005), rec(0x0042, u16(1200)), rec(0x0022, u16(0)), rec(0x003d, Buffer.concat([u16(0), u16(0), u16(0x4000), u16(0x3000), u16(0x38), u16(0), u16(0), u16(1), u16(0x258)])), font, ...xfs];
  const bsLen = sheets.reduce((n, sh) => n + 4 + bsData(sh.name, 0).length, 0);
  let off = globalsNoBs.reduce((n, b) => n + b.length, 0) + bsLen + sst.length + 4;
  const bss = sheets.map((sh, i) => {
    const r = rec(0x0085, bsData(sh.name, off));
    off += sheetBufs[i].length;
    return r;
  });
  const wb = Buffer.concat([...globalsNoBs, ...bss, sst, rec(0x000a, Buffer.alloc(0)), ...sheetBufs]);
  return cfb([{ name: 'Workbook', data: wb }]);
}
function rkDouble(v) {
  const b = Buffer.alloc(8);
  b.writeDoubleLE(v);
  return b.readUInt32LE(4) & 0xfffffffc;
}

// ---------- PPT（只放读文字需要的记录：文档容器里的 SlideListWithText + 每页的 SlideContainer 文本框） ----------
const prec = (type, body, { container = false, inst = 0 } = {}) => {
  const h = Buffer.alloc(8);
  h.writeUInt16LE(((inst << 4) | (container ? 0xf : 0)) & 0xffff, 0);
  h.writeUInt16LE(type, 2);
  h.writeUInt32LE(body.length, 4);
  return Buffer.concat([h, body]);
};
/** slides: [{ placeholders: [文字], boxes: [文字] }] */
function ppt(slides) {
  const slwt = prec(0x0ff0, Buffer.concat(slides.flatMap((s, i) => [prec(0x03f3, Buffer.concat([u32(i + 1), u32(0), u32(s.placeholders.length), u32(256 + i), u32(0)])), ...s.placeholders.map((t) => prec(0x0fa0, Buffer.from(t.replace(/\n/g, '\r'), 'utf16le')))])), { container: true, inst: 0 });
  const masterJunk = prec(0x03f8, prec(0x0fa0, Buffer.from('单击此处编辑母版标题样式', 'utf16le')), { container: true });
  const doc = prec(0x03e8, slwt, { container: true });
  const box = (t) => prec(0xf00d, prec(0x0fa0, Buffer.from(t, 'utf16le')), { container: true });
  const slideCs = slides.map((s) => prec(0x03ee, prec(0x040c, Buffer.concat(s.boxes.map(box)), { container: true }), { container: true }));
  const stream = Buffer.concat([doc, masterJunk, ...slideCs]);
  return cfb([
    { name: 'PowerPoint Document', data: stream },
    { name: 'Current User', data: Buffer.alloc(20) },
  ]);
}

module.exports = { cfb, xls, ppt };
