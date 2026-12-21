// Minimal ZIP reader and writer for 3MF archives (what Python's zipfile did for the backend).

import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";

export class BadZipFile extends Error {}

export interface ZipEntry {
  name: string;
  method: number;
  flags: number;
  crc: number;
  compressedSize: number;
  fileSize: number;
  localHeaderOffset: number;
}

const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

function decodeName(bytes: Uint8Array, utf8: boolean): string {
  if (utf8) return new TextDecoder().decode(bytes);
  // cp437 agrees with latin-1 for ASCII names, which is all a .model suffix check needs.
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return s;
}

/** Parse the central directory, like zipfile.ZipFile(path). */
export function readZip(data: Uint8Array): { entries: ZipEntry[]; concat: number } {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const len = data.length;
  if (len < 22) throw new BadZipFile("File is not a zip file");
  let eocd = -1;
  if (view.getUint32(len - 22, true) === EOCD_SIG && view.getUint16(len - 2, true) === 0) {
    eocd = len - 22;
  } else {
    const floor = Math.max(0, len - (65535 + 22));
    for (let i = len - 22; i >= floor; i--) {
      if (view.getUint32(i, true) === EOCD_SIG) {
        eocd = i;
        break;
      }
    }
  }
  if (eocd < 0) throw new BadZipFile("File is not a zip file");

  let sizeCd = view.getUint32(eocd + 12, true);
  let offsetCd = view.getUint32(eocd + 16, true);
  let endOfDirectory = eocd;

  const locator = eocd - 20;
  if (locator >= 0 && view.getUint32(locator, true) === ZIP64_LOCATOR_SIG) {
    const z64 = locator - 56;
    if (z64 < 0 || view.getUint32(z64, true) !== ZIP64_EOCD_SIG) {
      throw new BadZipFile("Corrupt zip64 end of central directory record");
    }
    sizeCd = Number(view.getBigUint64(z64 + 40, true));
    offsetCd = Number(view.getBigUint64(z64 + 48, true));
    endOfDirectory = z64;
  }

  const concat = endOfDirectory - sizeCd - offsetCd;
  if (concat < 0) throw new BadZipFile("Bad offset for central directory");
  let pos = offsetCd + concat;
  const end = pos + sizeCd;
  const entries: ZipEntry[] = [];
  while (pos < end) {
    if (pos + 46 > len) throw new BadZipFile("Truncated central directory");
    if (view.getUint32(pos, true) !== CENTRAL_SIG) throw new BadZipFile("Bad magic number for central directory");
    const flags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const crc = view.getUint32(pos + 16, true);
    let compressedSize = view.getUint32(pos + 20, true);
    let fileSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    let localHeaderOffset = view.getUint32(pos + 42, true);
    if (pos + 46 + nameLen + extraLen + commentLen > len) throw new BadZipFile("Truncated central directory");
    const name = decodeName(data.subarray(pos + 46, pos + 46 + nameLen), (flags & 0x800) !== 0);

    let extra = pos + 46 + nameLen;
    const extraEnd = extra + extraLen;
    while (extra + 4 <= extraEnd) {
      const id = view.getUint16(extra, true);
      const size = view.getUint16(extra + 2, true);
      if (id === 0x0001) {
        let p = extra + 4;
        if (fileSize === 0xffffffff && p + 8 <= extra + 4 + size) {
          fileSize = Number(view.getBigUint64(p, true));
          p += 8;
        }
        if (compressedSize === 0xffffffff && p + 8 <= extra + 4 + size) {
          compressedSize = Number(view.getBigUint64(p, true));
          p += 8;
        }
        if (localHeaderOffset === 0xffffffff && p + 8 <= extra + 4 + size) {
          localHeaderOffset = Number(view.getBigUint64(p, true));
        }
      }
      extra += 4 + size;
    }
    entries.push({ name, method, flags, crc, compressedSize, fileSize, localHeaderOffset: localHeaderOffset + concat });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  // Like zipfile, read entries up to the central directory size rather than the entry count.
  return { entries, concat };
}

/** Read and decompress one entry, checking its CRC like ZipFile.open(). */
export function extractEntry(data: Uint8Array, entry: ZipEntry): Uint8Array {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const at = entry.localHeaderOffset;
  if (at + 30 > data.length || view.getUint32(at, true) !== LOCAL_SIG) throw new BadZipFile("Bad magic number for file header");
  const nameLen = view.getUint16(at + 26, true);
  const extraLen = view.getUint16(at + 28, true);
  const start = at + 30 + nameLen + extraLen;
  const raw = data.subarray(start, start + entry.compressedSize);
  let out: Uint8Array;
  if (entry.method === 0) out = raw;
  else if (entry.method === 8) out = inflateRawSync(raw);
  else throw new BadZipFile(`compression type ${entry.method} not supported`);
  if (out.length !== entry.fileSize || (crc32(out) >>> 0) !== entry.crc) throw new BadZipFile(`Bad CRC-32 for file '${entry.name}'`);
  return out;
}

function dosDateTime(date: Date): [number, number] {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return [time, day];
}

/** Write a deflated ZIP, like ZipFile(path, "w", ZIP_DEFLATED) with writestr() per entry. */
export function writeZip(files: { name: string; data: Uint8Array }[]): Uint8Array {
  const [dosTime, dosDate] = dosDateTime(new Date());
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const file of files) {
    const name = new TextEncoder().encode(file.name);
    const compressed = deflateRawSync(file.data, { level: 6 });
    const crc = crc32(file.data) >>> 0;
    const flags = /[^\x00-\x7f]/.test(file.name) ? 0x800 : 0;

    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, LOCAL_SIG, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, 8, true);
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, compressed.length, true);
    lv.setUint32(22, file.data.length, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);

    const central = new Uint8Array(46 + name.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, CENTRAL_SIG, true);
    cv.setUint16(4, (3 << 8) | 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, 8, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, compressed.length, true);
    cv.setUint32(24, file.data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(38, (0o600 << 16) >>> 0, true);
    cv.setUint32(42, offset, true);
    central.set(name, 46);

    locals.push(local, compressed);
    centrals.push(central);
    offset += local.length + compressed.length;
  }
  const centralSize = centrals.reduce((n, c) => n + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, EOCD_SIG, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + centralSize + 22);
  let at = 0;
  for (const part of [...locals, ...centrals, eocd]) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
