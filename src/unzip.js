// 解压 zip（用户发来的压缩包）。不用系统 tar 解 zip 的原因：中文 Windows 打的 zip 文件名是 GBK 编码、
// 不带「UTF-8」标记，tar / unzip 会解成一串乱码（技术规范书 → ╝╝╩⌡╣µ…），AI 就认不出文件了。
// 这里自己读中央目录：带 UTF-8 标记或本身是合法 UTF-8 的按 UTF-8，否则按 GBK；逐个文件边读边解压，大包也不占内存。
// 只支持「不压缩」和「deflate」（绝大多数 zip）；加密、其他压缩算法返回 unsupported，由调用方退回系统 tar。
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');

let gbk = null;
function decodeName(bytes, utf8Flag) {
  if (utf8Flag) return bytes.toString('utf8');
  // 全是 ASCII，或者本身就是合法 UTF-8（macOS / 新版压缩软件常不打标记）：按 UTF-8
  const asUtf8 = bytes.toString('utf8');
  if (!asUtf8.includes('�')) return asUtf8;
  try {
    gbk ||= new TextDecoder('gbk', { fatal: false });
    return gbk.decode(bytes);
  } catch {
    return asUtf8;
  }
}

function readAt(fd, pos, len) {
  const b = Buffer.alloc(len);
  const n = fs.readSync(fd, b, 0, len, pos);
  return b.subarray(0, n);
}

/** 读中央目录：[{ name, method, flags, compSize, size, localOff, dir }] */
function listEntries(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const tailLen = Math.min(size, 22 + 0xffff + 20);
    const tail = readAt(fd, size - tailLen, tailLen);
    let e = -1;
    for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) {
      e = i;
      break;
    }
    if (e < 0) throw new Error('not_zip');
    let count = tail.readUInt16LE(e + 10);
    let cdSize = tail.readUInt32LE(e + 12);
    let cdOff = tail.readUInt32LE(e + 16);
    // ZIP64：超过 4GB / 65535 个文件时真正的数值在 ZIP64 结束记录里
    if (e >= 20 && tail.readUInt32LE(e - 20) === 0x07064b50) {
      const z64Off = Number(tail.readBigUInt64LE(e - 20 + 8));
      const z = readAt(fd, z64Off, 56);
      if (z.readUInt32LE(0) === 0x06064b50) {
        count = Number(z.readBigUInt64LE(32));
        cdSize = Number(z.readBigUInt64LE(40));
        cdOff = Number(z.readBigUInt64LE(48));
      }
    }
    const cd = readAt(fd, cdOff, cdSize);
    const out = [];
    for (let p = 0, n = 0; n < count && p + 46 <= cd.length; n++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error('bad_zip');
      const flags = cd.readUInt16LE(p + 8);
      const method = cd.readUInt16LE(p + 10);
      let compSize = cd.readUInt32LE(p + 20);
      let usize = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      let localOff = cd.readUInt32LE(p + 42);
      const nameBytes = cd.subarray(p + 46, p + 46 + nameLen);
      // ZIP64 扩展字段：被设成 0xFFFFFFFF 的值按顺序放在这里
      const extra = cd.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen);
      for (let q = 0; q + 4 <= extra.length; ) {
        const id = extra.readUInt16LE(q);
        const len = extra.readUInt16LE(q + 2);
        if (id === 0x0001) {
          let r = q + 4;
          if (usize === 0xffffffff) (usize = Number(extra.readBigUInt64LE(r))), (r += 8);
          if (compSize === 0xffffffff) (compSize = Number(extra.readBigUInt64LE(r))), (r += 8);
          if (localOff === 0xffffffff) localOff = Number(extra.readBigUInt64LE(r));
        }
        q += 4 + len;
      }
      const name = decodeName(nameBytes, flags & 0x800).replace(/\\/g, '/');
      out.push({ name, method, flags, compSize, size: usize, localOff, dir: name.endsWith('/') });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

/** 解压到 dest。返回 { ok: true, files } 或 { ok: false, error: 'unsupported' | 'encrypted' | ... } */
async function extractZip(file, dest) {
  let entries;
  try {
    entries = listEntries(file);
  } catch (e) {
    return { ok: false, error: e.message };
  }
  if (entries.some((x) => x.flags & 1)) return { ok: false, error: 'encrypted' };
  if (entries.some((x) => !x.dir && x.method !== 0 && x.method !== 8)) return { ok: false, error: 'unsupported' };
  const root = path.resolve(dest);
  fs.mkdirSync(root, { recursive: true });
  const fd = fs.openSync(file, 'r');
  let files = 0;
  try {
    for (const x of entries) {
      // 防「zip 穿越」：../ 或绝对路径的条目不解
      const rel = x.name.replace(/^\/+/, '');
      const out = path.resolve(root, rel);
      if (out !== root && !out.startsWith(root + path.sep)) continue;
      if (x.dir) {
        fs.mkdirSync(out, { recursive: true });
        continue;
      }
      fs.mkdirSync(path.dirname(out), { recursive: true });
      const lh = readAt(fd, x.localOff, 30);
      if (lh.readUInt32LE(0) !== 0x04034b50) throw new Error('bad_zip');
      const start = x.localOff + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
      if (x.compSize === 0) {
        fs.writeFileSync(out, '');
        files++;
        continue;
      }
      const src = fs.createReadStream(file, { start, end: start + x.compSize - 1 });
      const sink = fs.createWriteStream(out);
      if (x.method === 8) await pipeline(src, zlib.createInflateRaw(), sink);
      else await pipeline(src, sink);
      files++;
    }
  } catch (e) {
    return { ok: false, error: e.message || 'bad_zip' };
  } finally {
    fs.closeSync(fd);
  }
  return { ok: true, files };
}

module.exports = { extractZip, listEntries, decodeName };
