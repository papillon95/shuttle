// 老版 Office 文件（Word 97-2003 的 .doc、加密的 Office 文档等）外面是一层「复合文档」（OLE / CFB），
// 像一个小文件系统，里面放着几个「流」。这里只做读取：按目录找到某个流，拼出它的全部字节。
// 格式见 [MS-CFB]。不依赖任何 npm 包。

const SIG = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
const FREE = 0xffffffff;
const END = 0xfffffffe;

const isOle = (buf) => buf.length >= 512 && buf.subarray(0, 8).equals(SIG);

/** 打开复合文档：返回 { names: [流名], read(name) → Buffer | null } */
function openOle(buf) {
  if (!isOle(buf)) throw new Error('not an OLE file');
  const secShift = buf.readUInt16LE(0x1e);
  const miniShift = buf.readUInt16LE(0x20);
  const secSize = 1 << secShift;
  const miniSize = 1 << miniShift;
  const nFatSec = buf.readUInt32LE(0x2c);
  const dirStart = buf.readUInt32LE(0x30);
  const miniCutoff = buf.readUInt32LE(0x38);
  const miniFatStart = buf.readUInt32LE(0x3c);
  const nMiniFat = buf.readUInt32LE(0x40);
  let difatSec = buf.readUInt32LE(0x44);
  const nDifat = buf.readUInt32LE(0x48);
  const secOff = (s) => (s + 1) * secSize;
  const sector = (s) => {
    const o = secOff(s);
    if (o + secSize > buf.length + secSize) throw new Error('bad sector');
    return buf.subarray(o, Math.min(buf.length, o + secSize));
  };

  // FAT 扇区列表：头里前 109 个，其余在 DIFAT 链里
  const fatSecs = [];
  for (let i = 0; i < 109 && fatSecs.length < nFatSec; i++) {
    const v = buf.readUInt32LE(0x4c + i * 4);
    if (v !== FREE) fatSecs.push(v);
  }
  for (let k = 0; k < nDifat && difatSec !== END && difatSec !== FREE && fatSecs.length < nFatSec; k++) {
    const d = sector(difatSec);
    const per = secSize / 4 - 1;
    for (let i = 0; i < per && fatSecs.length < nFatSec; i++) {
      const v = d.readUInt32LE(i * 4);
      if (v !== FREE) fatSecs.push(v);
    }
    difatSec = d.readUInt32LE(per * 4);
  }
  const fat = [];
  for (const s of fatSecs) {
    const d = sector(s);
    for (let i = 0; i + 4 <= d.length; i += 4) fat.push(d.readUInt32LE(i));
  }
  const chain = (start, table) => {
    const out = [];
    const seen = new Set();
    for (let s = start; s !== END && s !== FREE && s < table.length; s = table[s]) {
      if (seen.has(s)) throw new Error('loop in sector chain');
      seen.add(s);
      out.push(s);
    }
    return out;
  };
  const readChain = (start) => Buffer.concat(chain(start, fat).map(sector));

  // 目录：每项 128 字节
  const dirBuf = readChain(dirStart);
  const entries = [];
  for (let o = 0; o + 128 <= dirBuf.length; o += 128) {
    const nameLen = dirBuf.readUInt16LE(o + 0x40);
    const type = dirBuf[o + 0x42];
    if (!type || nameLen < 2) continue;
    entries.push({
      name: dirBuf.toString('utf16le', o, o + Math.min(64, nameLen) - 2),
      type, // 1 存储（文件夹）、2 流、5 根
      start: dirBuf.readUInt32LE(o + 0x74),
      size: dirBuf.readUInt32LE(o + 0x78), // v3 只用低 32 位
    });
  }
  const root = entries.find((e) => e.type === 5);
  // 小于 miniCutoff 的流放在「迷你流」里，按 64 字节一块
  let miniFat = null;
  let miniStream = null;
  const mini = () => {
    if (!miniFat) {
      miniFat = [];
      if (nMiniFat && miniFatStart !== END) {
        const d = readChain(miniFatStart);
        for (let i = 0; i + 4 <= d.length; i += 4) miniFat.push(d.readUInt32LE(i));
      }
      miniStream = root ? readChain(root.start) : Buffer.alloc(0);
    }
  };
  return {
    names: entries.filter((e) => e.type === 2).map((e) => e.name),
    read(name) {
      const e = entries.find((x) => x.type === 2 && x.name === name);
      if (!e) return null;
      if (e.size < miniCutoff) {
        mini();
        const parts = chain(e.start, miniFat).map((s) => miniStream.subarray(s * miniSize, (s + 1) * miniSize));
        return Buffer.concat(parts).subarray(0, e.size);
      }
      return readChain(e.start).subarray(0, e.size);
    },
  };
}

/**
 * Word 97-2003（.doc）的正文文字。文字按「片段表」存放：每段要么是 UTF-16，要么是压缩过的单字节（cp1252）。
 * 格式见 [MS-DOC]：FIB 里的 fcClx / lcbClx 指向表格流（0Table / 1Table）里的 Clx。
 */
function readDocText(ole) {
  const wd = ole.read('WordDocument');
  if (!wd || wd.length < 0x1aa) throw new Error('no WordDocument stream');
  if (wd.readUInt16LE(0) !== 0xa5ec) throw new Error('not a Word document');
  const flags = wd.readUInt16LE(0x0a);
  if (flags & 0x0100) throw new Error('encrypted'); // fEncrypted
  const table = ole.read(flags & 0x0200 ? '1Table' : '0Table');
  if (!table) throw new Error('no table stream');
  const fcClx = wd.readUInt32LE(0x1a2);
  const lcbClx = wd.readUInt32LE(0x1a6);
  const clx = table.subarray(fcClx, fcClx + lcbClx);
  let p = 0;
  // 跳过 Prc（0x01 开头，每个带一段属性）
  while (p < clx.length && clx[p] === 0x01) p += 3 + clx.readUInt16LE(p + 1);
  if (clx[p] !== 0x02) throw new Error('bad piece table');
  const lcb = clx.readUInt32LE(p + 1);
  const plc = clx.subarray(p + 5, p + 5 + lcb);
  const n = Math.floor((plc.length - 4) / 12); // n+1 个 CP（4 字节）+ n 个 PCD（8 字节）
  let text = '';
  for (let i = 0; i < n; i++) {
    const cpA = plc.readUInt32LE(i * 4);
    const cpB = plc.readUInt32LE((i + 1) * 4);
    const pcd = 4 * (n + 1) + i * 8;
    let fc = plc.readUInt32LE(pcd + 2);
    const compressed = (fc & 0x40000000) !== 0;
    const len = Math.max(0, cpB - cpA);
    if (compressed) {
      fc = (fc & 0x3fffffff) >>> 1;
      text += Buffer.from(wd.subarray(fc, fc + len)).toString('latin1');
    } else {
      text += wd.toString('utf16le', fc, fc + len * 2);
    }
  }
  return cleanWordText(text);
}

/** Word 里的控制字符：段落、换行、表格单元格；域代码（0x13 指令 0x14 结果 0x15）只留结果 */
function cleanWordText(s) {
  let out = '';
  const stack = []; // 域：true = 还在指令部分（不输出）
  for (const ch of s) {
    const c = ch.charCodeAt(0);
    if (c === 0x13) {
      stack.push(true);
      continue;
    }
    if (c === 0x14) {
      if (stack.length) stack[stack.length - 1] = false;
      continue;
    }
    if (c === 0x15) {
      stack.pop();
      continue;
    }
    if (stack.some((x) => x)) continue;
    if (c === 0x0d || c === 0x0b || c === 0x0c) out += '\n';
    else if (c === 0x07) out += '\t'; // 单元格结束
    else if (c === 0x09) out += '\t';
    else if (c === 0x1e) out += '-'; // 不间断连字符
    else if (c < 0x20 || c === 0xfffc) continue; // 图片、对象占位
    else out += ch;
  }
  return out
    .replace(/\t\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

module.exports = { isOle, openOle, readDocText };
