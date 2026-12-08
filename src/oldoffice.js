// 老版 Excel（.xls / WPS .et）和老版 PowerPoint（.ppt / WPS .dps）读文字。
// 外层复合文档由 olefile.js 打开，这里解析里面的「Workbook」和「PowerPoint Document」流。
// 格式见 [MS-XLS]（BIFF8）和 [MS-PPT]。只读文字和数字，不管格式、图表、公式本身（公式取计算好的结果）。
// 不依赖任何 npm 包；国内政府、企业里老格式还很常见，不能只回一句「请另存为新格式」。

// ---------- Excel 97-2003（BIFF8） ----------

/** 把流切成记录：[{ type, data, off }]，CONTINUE 记录保留原样（SST 要按段处理） */
function records(buf) {
  const out = [];
  for (let p = 0; p + 4 <= buf.length; ) {
    const type = buf.readUInt16LE(p);
    const len = buf.readUInt16LE(p + 2);
    out.push({ type, data: buf.subarray(p + 4, Math.min(buf.length, p + 4 + len)), off: p });
    p += 4 + len;
  }
  return out;
}

/**
 * 读一个跨 CONTINUE 记录的字节序列（SST 用）：字符串内容跨段时，新段开头多一个「是否双字节」的标志字节
 */
class SegReader {
  constructor(segs) {
    this.segs = segs;
    this.i = 0;
    this.p = 0;
  }
  get seg() {
    return this.segs[this.i];
  }
  ensure(n) {
    while (this.seg && this.p + n > this.seg.length && this.p >= this.seg.length) {
      this.i++;
      this.p = 0;
    }
    return !!this.seg;
  }
  u8() {
    this.ensure(1);
    return this.seg ? this.seg[this.p++] : 0;
  }
  u16() {
    return this.u8() | (this.u8() << 8);
  }
  u32() {
    return (this.u16() | (this.u16() << 16)) >>> 0;
  }
  skip(n) {
    while (n > 0 && this.seg) {
      const k = Math.min(n, this.seg.length - this.p);
      this.p += k;
      n -= k;
      if (this.p >= this.seg.length && n > 0) {
        this.i++;
        this.p = 0;
      }
    }
  }
  /** 读 cch 个字符：跨段时新段开头是标志字节 */
  chars(cch, high) {
    let s = '';
    while (cch > 0 && this.seg) {
      if (this.p >= this.seg.length) {
        this.i++;
        this.p = 0;
        if (!this.seg) break;
        high = this.seg[this.p++] & 1;
        continue;
      }
      const per = high ? 2 : 1;
      const n = Math.min(cch, Math.floor((this.seg.length - this.p) / per));
      if (n <= 0) {
        this.p = this.seg.length;
        continue;
      }
      s += high ? this.seg.toString('utf16le', this.p, this.p + n * 2) : this.seg.toString('latin1', this.p, this.p + n);
      this.p += n * per;
      cch -= n;
    }
    return s;
  }
}

/** XLUnicodeRichExtendedString（SST 里的每一项） */
function readRichString(r) {
  const cch = r.u16();
  const flags = r.u8();
  const rich = flags & 8 ? r.u16() : 0;
  const ext = flags & 4 ? r.u32() : 0;
  const s = r.chars(cch, flags & 1);
  r.skip(rich * 4 + ext);
  return s;
}
/** 单个记录里的 XLUnicodeString（LABEL / STRING 记录）：cch(2) flags(1) 字符 */
function readUniString(d, off = 0) {
  const cch = d.readUInt16LE(off);
  const high = d[off + 2] & 1;
  return high ? d.toString('utf16le', off + 3, off + 3 + cch * 2) : d.toString('latin1', off + 3, off + 3 + cch);
}
function rkValue(rk) {
  let v;
  if (rk & 2) v = rk >> 2;
  else {
    const b = Buffer.alloc(8);
    b.writeUInt32LE(0, 0);
    b.writeUInt32LE((rk & 0xfffffffc) >>> 0, 4);
    v = b.readDoubleLE(0);
  }
  return rk & 1 ? v / 100 : v;
}
const BUILTIN_DATE = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47, 57, 58]);
function isDateFormat(code) {
  // 去掉引号里的文字、方括号里的颜色 / 条件，再看有没有年月日时
  const s = String(code || '').replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '').replace(/\\./g, '');
  return /[ymdhs年月日]/i.test(s) && !/^[#0.,%\s]*$/.test(s);
}
function serialToDate(v, date1904) {
  const ms = Math.round((v - (date1904 ? -1462 : 0) - 25569) * 86400000);
  const d = new Date(ms);
  if (isNaN(d)) return String(v);
  const iso = d.toISOString();
  return v % 1 ? iso.slice(0, 16).replace('T', ' ') : iso.slice(0, 10);
}
const fmtNum = (v) => (Number.isInteger(v) ? String(v) : String(Math.round(v * 1e10) / 1e10));

/** 返回 [{ name, rows: string[][] }] */
function readXls(ole) {
  const buf = ole.read('Workbook');
  if (!buf) throw new Error('old_biff'); // 只有「Book」流：Excel 95 及更早
  const recs = records(buf);
  // FILEPASS：设了打开密码（包括 WPS / Excel 的「文档保护」默认密码），后面的内容都是加密的
  if (recs.some((r) => r.type === 0x002f)) throw new Error('encrypted');
  const sheets = []; // { name, off, rows }
  const sst = [];
  const xfFmt = [];
  const formats = new Map();
  let date1904 = false;
  // 全局部分
  for (let i = 0; i < recs.length; i++) {
    const { type, data } = recs[i];
    if (type === 0x0085 && data.length >= 8) {
      const cch = data[6];
      const high = data[7] & 1;
      const name = high ? data.toString('utf16le', 8, 8 + cch * 2) : data.toString('latin1', 8, 8 + cch);
      if (data[5] === 0) sheets.push({ name, off: data.readUInt32LE(0), rows: [] }); // 只要普通工作表（不要图表页、宏表）
    } else if (type === 0x041e && data.length >= 5) formats.set(data.readUInt16LE(0), readUniString(data, 2));
    else if (type === 0x00e0 && data.length >= 4) xfFmt.push(data.readUInt16LE(2));
    else if (type === 0x0022 && data.length >= 2) date1904 = data.readUInt16LE(0) === 1;
    else if (type === 0x00fc) {
      const segs = [data];
      for (let j = i + 1; j < recs.length && recs[j].type === 0x003c; j++) segs.push(recs[j].data);
      const r = new SegReader(segs);
      r.skip(4);
      const n = r.u32();
      for (let k = 0; k < n && r.seg; k++) sst.push(readRichString(r));
    }
  }
  const isDate = (ixfe) => {
    const f = xfFmt[ixfe];
    return f != null && (BUILTIN_DATE.has(f) || (formats.has(f) && isDateFormat(formats.get(f))));
  };
  const num = (v, ixfe) => (isDate(ixfe) ? serialToDate(v, date1904) : fmtNum(v));
  // 各工作表：从 BOUNDSHEET 记下的偏移开始，到 EOF 为止
  const byOff = new Map(sheets.map((s) => [s.off, s]));
  let cur = null;
  let pendingFormula = null; // 公式结果是字符串时，下一条 STRING 记录里才是值
  const put = (row, col, val) => {
    if (!cur) return;
    (cur.rows[row] ||= [])[col] = val;
  };
  for (const { type, data, off } of recs) {
    if (type === 0x0809 && byOff.has(off)) cur = byOff.get(off);
    if (!cur) continue;
    if (type === 0x000a) {
      cur = null;
      continue;
    }
    if (data.length < 6) continue;
    const row = data.readUInt16LE(0);
    const col = data.readUInt16LE(2);
    const ixfe = data.readUInt16LE(4);
    if (type === 0x00fd && data.length >= 10) put(row, col, sst[data.readUInt32LE(6)] ?? '');
    else if (type === 0x0203 && data.length >= 14) put(row, col, num(data.readDoubleLE(6), ixfe));
    else if (type === 0x027e && data.length >= 10) put(row, col, num(rkValue(data.readUInt32LE(6)), ixfe));
    else if (type === 0x00bd) {
      const last = data.readUInt16LE(data.length - 2);
      for (let c = col, p = 4; c <= last && p + 6 <= data.length - 2; c++, p += 6) put(row, c, num(rkValue(data.readUInt32LE(p + 2)), data.readUInt16LE(p)));
    } else if (type === 0x0204 && data.length >= 9) put(row, col, readUniString(data, 6));
    else if (type === 0x0205 && data.length >= 8) put(row, col, data[7] ? '#ERR' : data[6] ? 'TRUE' : 'FALSE');
    else if (type === 0x0006 && data.length >= 14) {
      if (data.readUInt16LE(12) === 0xffff) {
        const kind = data[6];
        if (kind === 0) pendingFormula = { row, col };
        else if (kind === 1) put(row, col, data[8] ? 'TRUE' : 'FALSE');
        else if (kind === 2) put(row, col, '#ERR');
      } else put(row, col, num(data.readDoubleLE(6), ixfe));
    } else if (type === 0x0207 && pendingFormula && data.length >= 3) {
      put(pendingFormula.row, pendingFormula.col, readUniString(data, 0));
      pendingFormula = null;
    }
  }
  return sheets.map((s) => ({ name: s.name, rows: Array.from(s.rows, (r) => Array.from(r || [], (c) => (c == null ? '' : String(c)))) }));
}

// ---------- PowerPoint 97-2003 ----------

const RT = { SLWT: 0x0ff0, SlidePersist: 0x03f3, TextChars: 0x0fa0, TextBytes: 0x0fa8, Slide: 0x03ee, Notes: 0x03f0, MainMaster: 0x03f8, Document: 0x03e8 };

/** 返回每页的文字段落：string[][] */
function readPpt(ole) {
  const buf = ole.read('PowerPoint Document');
  if (!buf) throw new Error('no_ppt');
  const slwtSlides = []; // 来自 SlideListWithText（标题、正文占位符）
  const containers = []; // 来自每个 SlideContainer（另外画的文本框）
  const textOf = (type, d) => (type === RT.TextChars ? d.toString('utf16le') : d.toString('latin1')).replace(/\r/g, '\n').replace(/\u000b/g, '\n');
  const walk = (start, end, ctx) => {
    for (let p = start; p + 8 <= end; ) {
      const verInst = buf.readUInt16LE(p);
      const type = buf.readUInt16LE(p + 2);
      const len = buf.readUInt32LE(p + 4);
      const body = p + 8;
      const stop = Math.min(end, body + len);
      if (len > end - body + 8) break; // 坏记录：不往下解析了
      const ver = verInst & 0xf;
      const inst = verInst >> 4;
      if (ver === 0xf) {
        if (type === RT.Notes || type === RT.MainMaster) {
          // 备注页、母版：母版里都是「单击此处编辑标题」这类模板字，跳过
        } else if (type === RT.SLWT) walk(body, stop, { slwt: inst === 0 });
        else if (type === RT.Slide) {
          const texts = [];
          containers.push(texts);
          walk(body, stop, { box: texts });
        } else walk(body, stop, ctx);
      } else if (type === RT.SlidePersist && ctx.slwt) slwtSlides.push([]);
      else if (type === RT.TextChars || type === RT.TextBytes) {
        const t = textOf(type, buf.subarray(body, stop)).trim();
        if (t) {
          if (ctx.slwt && slwtSlides.length) slwtSlides[slwtSlides.length - 1].push(t);
          else if (ctx.box) ctx.box.push(t);
        }
      }
      p = stop;
    }
  };
  // 加密的演示文稿：开头就不是正常的文档容器
  if (buf.length >= 8 && buf.readUInt16LE(2) !== RT.Document && !ole.names.includes('Current User')) throw new Error('encrypted');
  walk(0, buf.length, {});
  if (!slwtSlides.length && !containers.length && buf.length > 4096) throw new Error('encrypted');
  const n = Math.max(slwtSlides.length, containers.length);
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = slwtSlides[i] || [];
    const extra = (containers[i] || []).filter((t) => !a.includes(t));
    out.push([...a, ...extra]);
  }
  return out;
}

module.exports = { readXls, readPpt, _isDateFormat: isDateFormat, _rkValue: rkValue };
