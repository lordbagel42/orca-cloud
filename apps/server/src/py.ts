// Python semantics the HTTP contract depends on: json.loads/json.dumps formatting and error
// messages, float repr and rounding, int()/float() parsing, str()/repr(), and str whitespace rules.
// The Python backend's responses, configuration IDs and hashes are reproduced byte for byte.

import { createHash } from "node:crypto";

/** A JSON number that Python holds as a float, so it serializes as `20.0` rather than `20`. */
export class PyFloat {
  constructor(readonly value: number) {}
  valueOf(): number {
    return this.value;
  }
}

/** A JSON object that keeps its source key order even for integer-like keys (openapi.json). */
export class PyDict {
  constructor(readonly entries: [string, unknown][]) {}
}

export class PyError extends Error {
  constructor(
    readonly pyType: string,
    message: string,
  ) {
    super(message);
  }
  /** str(exc) in Python. KeyError shows the repr of its argument. */
  override toString(): string {
    return this.pyType === "KeyError" ? repr(this.message) : this.message;
  }
}
export class ValueError extends PyError {
  constructor(message: string, pyType = "ValueError") {
    super(pyType, message);
  }
}
export class JSONDecodeError extends ValueError {
  constructor(message: string) {
    super(message, "JSONDecodeError");
  }
}
export class KeyError extends PyError {
  constructor(message: string) {
    super("KeyError", message);
  }
}
export class TypeError_ extends PyError {
  constructor(message: string) {
    super("TypeError", message);
  }
}
export class OverflowError extends PyError {
  constructor(message: string) {
    super("OverflowError", message);
  }
}
export class RuntimeError extends PyError {
  constructor(message: string) {
    super("RuntimeError", message);
  }
}

/** str(exc) for any thrown value. */
export function excStr(exc: unknown): string {
  if (exc instanceof PyError) return exc.toString();
  if (exc instanceof Error) return exc.message;
  return String(exc);
}

// ---------------------------------------------------------------------------------------------
// Value helpers

export function isDict(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof PyFloat) && !(v instanceof PyDict);
}

export function typeName(v: unknown): string {
  if (v === null || v === undefined) return "NoneType";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "bigint") return "int";
  if (v instanceof PyFloat) return "float";
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "float";
  if (typeof v === "string") return "str";
  if (Array.isArray(v)) return "list";
  return "dict";
}

/** Python truthiness of a JSON value. */
export function truthy(v: unknown): boolean {
  if (v === null || v === undefined || v === false) return false;
  if (v === true) return true;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "bigint") return v !== 0n;
  if (v instanceof PyFloat) return v.value !== 0;
  if (typeof v === "string") return v.length > 0;
  if (Array.isArray(v)) return v.length > 0;
  if (v instanceof PyDict) return v.entries.length > 0;
  if (typeof v === "object") return Object.keys(v).length > 0;
  return true;
}

function numericValue(v: unknown): number | bigint | null {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number" || typeof v === "bigint") return v;
  if (v instanceof PyFloat) return v.value;
  return null;
}

/** Python `a == b` for JSON values. */
export function pyEqual(a: unknown, b: unknown): boolean {
  const na = numericValue(a);
  const nb = numericValue(b);
  if (na !== null && nb !== null) {
    // eslint-disable-next-line eqeqeq
    return na == nb;
  }
  if (na !== null || nb !== null) return false;
  if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
  if (typeof a === "string" || typeof b === "string") return a === b;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((x, i) => pyEqual(x, b[i]));
  }
  if (isDict(a) && isDict(b)) {
    const ka = Object.keys(a);
    if (ka.length !== Object.keys(b).length) return false;
    return ka.every((k) => Object.hasOwn(b, k) && pyEqual(a[k], b[k]));
  }
  return false;
}

/** Python's code point string ordering (JS `<` compares UTF-16 units). */
export function cmpStr(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    let x = a.charCodeAt(i);
    let y = b.charCodeAt(i);
    if (x !== y) {
      if (x >= 0xd800 && y >= 0xd800) {
        x = x >= 0xe000 ? x - 0x800 : x + 0x2000;
        y = y >= 0xe000 ? y - 0x800 : y + 0x2000;
      }
      return x - y;
    }
  }
  return a.length - b.length;
}

export function sortedStrings(items: Iterable<string>): string[] {
  return [...items].sort(cmpStr);
}

// ---------------------------------------------------------------------------------------------
// str methods

const WHITESPACE = new Set(
  [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000]
    .concat(Array.from({ length: 11 }, (_, i) => 0x2000 + i)),
);

export function isSpace(code: number): boolean {
  return WHITESPACE.has(code);
}

export function strip(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && isSpace(s.charCodeAt(start))) start++;
  while (end > start && isSpace(s.charCodeAt(end - 1))) end--;
  return s.slice(start, end);
}

export function lstrip(s: string): string {
  let start = 0;
  while (start < s.length && isSpace(s.charCodeAt(start))) start++;
  return s.slice(start);
}

/** str.split() with no arguments. */
export function split(s: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && isSpace(s.charCodeAt(i))) i++;
    if (i >= s.length) break;
    const start = i;
    while (i < s.length && !isSpace(s.charCodeAt(i))) i++;
    out.push(s.slice(start, i));
  }
  return out;
}

const LINE_BREAKS = new Set([0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x85, 0x2028, 0x2029]);

/** str.splitlines(). */
export function splitlines(s: string): string[] {
  const out: string[] = [];
  let start = 0;
  let i = 0;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (LINE_BREAKS.has(c)) {
      out.push(s.slice(start, i));
      i += c === 0x0d && s.charCodeAt(i + 1) === 0x0a ? 2 : 1;
      start = i;
    } else {
      i++;
    }
  }
  if (start < s.length) out.push(s.slice(start));
  return out;
}

/** Python's built-in `str.lower()`; JS implements the same full Unicode case mapping. */
export function lower(s: string): string {
  return s.toLowerCase();
}

// ---------------------------------------------------------------------------------------------
// repr / str

const NONPRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u;

function hex(n: number, width: number): string {
  return n.toString(16).padStart(width, "0");
}

export function reprStr(s: string): string {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ch === quote || ch === "\\") out += "\\" + ch;
    else if (ch === "\t") out += "\\t";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (c < 0x20 || c === 0x7f) out += "\\x" + hex(c, 2);
    else if (c < 0x7f) out += ch;
    else if (ch !== " " && NONPRINTABLE.test(ch)) {
      if (c <= 0xff) out += "\\x" + hex(c, 2);
      else if (c <= 0xffff) out += "\\u" + hex(c, 4);
      else out += "\\U" + hex(c, 8);
    } else out += ch;
  }
  return out + quote;
}

export function repr(v: unknown): string {
  if (v === null || v === undefined) return "None";
  if (v === true) return "True";
  if (v === false) return "False";
  if (typeof v === "string") return reprStr(v);
  if (typeof v === "bigint") return v.toString();
  if (v instanceof PyFloat) return floatRepr(v.value);
  if (typeof v === "number") return Number.isInteger(v) && !Object.is(v, -0) ? String(v) : floatRepr(v);
  if (Array.isArray(v)) return "[" + v.map(repr).join(", ") + "]";
  if (v instanceof PyDict) return "{" + v.entries.map(([k, x]) => `${reprStr(k)}: ${repr(x)}`).join(", ") + "}";
  if (typeof v === "object") {
    return "{" + Object.entries(v as object).map(([k, x]) => `${reprStr(k)}: ${repr(x)}`).join(", ") + "}";
  }
  return String(v);
}

/** str(value). */
export function pyStr(v: unknown): string {
  return typeof v === "string" ? v : repr(v);
}

// ---------------------------------------------------------------------------------------------
// Floats: exact decimal expansion, repr, round(), format

/** |x| as N / 10^k exactly. */
function exactDecimal(x: number): { n: bigint; k: number } {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, Math.abs(x));
  const hi = view.getUint32(0);
  const lo = view.getUint32(4);
  const biased = (hi >>> 20) & 0x7ff;
  let mantissa = (BigInt(hi & 0xfffff) << 32n) | BigInt(lo);
  let exp: number;
  if (biased === 0) {
    exp = -1074;
  } else {
    mantissa |= 1n << 52n;
    exp = biased - 1075;
  }
  if (mantissa === 0n) return { n: 0n, k: 0 };
  if (exp >= 0) return { n: mantissa << BigInt(exp), k: 0 };
  return { n: mantissa * 5n ** BigInt(-exp), k: -exp };
}

/** Round N/10^k half-to-even to f fraction digits (f may be negative); returns q with value q/10^f. */
function roundScaled(n: bigint, k: number, f: number): bigint {
  const shift = k - f;
  if (shift <= 0) return n * 10n ** BigInt(-shift);
  const d = 10n ** BigInt(shift);
  const q = n / d;
  const r2 = (n % d) * 2n;
  if (r2 > d || (r2 === d && q % 2n === 1n)) return q + 1n;
  return q;
}

function placeDecimals(q: bigint, f: number): string {
  if (f <= 0) return q.toString() + "0".repeat(-f);
  const s = q.toString().padStart(f + 1, "0");
  return s.slice(0, s.length - f) + "." + s.slice(s.length - f);
}

function negative(x: number): boolean {
  return x < 0 || Object.is(x, -0);
}

/** repr(float). */
export function floatRepr(x: number): string {
  if (Number.isNaN(x)) return "nan";
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
  const sign = negative(x) ? "-" : "";
  if (x === 0) return sign + "0.0";
  const [mant, expStr] = Math.abs(x).toExponential().split("e");
  const digits = mant.replace(".", "");
  const decpt = Number(expStr) + 1;
  if (decpt <= -4 || decpt > 16) {
    const exp = decpt - 1;
    const expPart = (exp < 0 ? "-" : "+") + String(Math.abs(exp)).padStart(2, "0");
    return sign + digits[0] + (digits.length > 1 ? "." + digits.slice(1) : "") + "e" + expPart;
  }
  if (decpt <= 0) return sign + "0." + "0".repeat(-decpt) + digits;
  if (decpt >= digits.length) return sign + digits + "0".repeat(decpt - digits.length) + ".0";
  return sign + digits.slice(0, decpt) + "." + digits.slice(decpt);
}

/** round(x, ndigits) for a float. */
export function pyRound(x: number, ndigits: number): number {
  if (!Number.isFinite(x)) return x;
  const { n, k } = exactDecimal(x);
  const q = roundScaled(n, k, ndigits);
  return Number.parseFloat((negative(x) ? "-" : "") + placeDecimals(q, ndigits));
}

/** f"{x:.{digits}f}". */
export function formatFixed(x: number, digits: number): string {
  if (Number.isNaN(x)) return "nan";
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
  const { n, k } = exactDecimal(x);
  return (negative(x) ? "-" : "") + placeDecimals(roundScaled(n, k, digits), digits);
}

/** f"{x:g}" (precision 6). */
export function formatG(x: number, precision = 6): string {
  if (Number.isNaN(x)) return "nan";
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
  const sign = negative(x) ? "-" : "";
  if (x === 0) return sign + "0";
  const { n, k } = exactDecimal(x);
  let e10 = n.toString().length - 1 - k;
  let f = precision - 1 - e10;
  let q = roundScaled(n, k, f);
  if (q.toString().length > precision) {
    e10 += 1;
    f -= 1;
    q = q / 10n;
  }
  const stripZeros = (s: string) => (s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s);
  if (e10 >= -4 && e10 < precision) return sign + stripZeros(placeDecimals(q, f));
  const ds = q.toString();
  const mant = stripZeros(ds[0] + "." + ds.slice(1));
  return sign + mant + "e" + (e10 < 0 ? "-" : "+") + String(Math.abs(e10)).padStart(2, "0");
}

// ---------------------------------------------------------------------------------------------
// int() / float()

const FLOAT_RE = /^[+-]?(?:\d(?:_?\d)*(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?$/;
const SPECIAL_RE = /^([+-]?)(inf|infinity|nan)$/i;

const DIGIT = /\p{Nd}/u;

/** int() and float() accept any Unicode decimal digit; map them to ASCII. */
function asciiDigits(s: string): string {
  if (/^[\x00-\x7f]*$/.test(s)) return s;
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (cp > 0x7f && DIGIT.test(ch)) {
      let start = cp;
      while (DIGIT.test(String.fromCodePoint(start - 1))) start--;
      out += String((cp - start) % 10);
    } else out += ch;
  }
  return out;
}

/** float(s) for a str; throws ValueError like Python. */
export function parseFloatStr(s: string): number {
  const t = asciiDigits(strip(s));
  if (FLOAT_RE.test(t)) return Number(t.replaceAll("_", ""));
  const special = SPECIAL_RE.exec(t);
  if (special) {
    if (special[2].toLowerCase() === "nan") return NaN;
    return special[1] === "-" ? -Infinity : Infinity;
  }
  throw new ValueError(`could not convert string to float: ${reprStr(s)}`);
}

/** float(value) for any JSON value. */
export function pyFloat(v: unknown): number {
  if (typeof v === "string") return parseFloatStr(v);
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  if (v instanceof PyFloat) return v.value;
  throw new TypeError_(`float() argument must be a string or a real number, not '${typeName(v)}'`);
}

const INT_RE = /^[+-]?\d(?:_?\d)*$/;

/** int(s) for a str; returns a bigint beyond the safe integer range. */
export function parseIntStr(s: string): number | bigint {
  const t = asciiDigits(strip(s));
  if (!INT_RE.test(t)) throw new ValueError(`invalid literal for int() with base 10: ${reprStr(s)}`);
  const big = BigInt(t.replaceAll("_", ""));
  return big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
}

/** int(value) for any JSON value. */
export function pyInt(v: unknown): number | bigint {
  if (typeof v === "string") return parseIntStr(v);
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "bigint") return v;
  const num = typeof v === "number" ? v : v instanceof PyFloat ? v.value : null;
  if (num === null) {
    throw new TypeError_(`int() argument must be a string, a bytes-like object or a real number, not '${typeName(v)}'`);
  }
  if (Number.isNaN(num)) throw new ValueError("cannot convert float NaN to integer");
  if (!Number.isFinite(num)) throw new OverflowError("cannot convert float infinity to integer");
  const t = Math.trunc(num);
  return Number.isSafeInteger(t) ? t + 0 : BigInt(t);
}

/** Iterate a JSON value the way a Python for-loop would. */
export function pyIter(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (typeof v === "string") return [...v];
  if (isDict(v)) return Object.keys(v);
  throw new TypeError_(`'${typeName(v)}' object is not iterable`);
}

/** `a, b, c = value`. */
export function unpack3(v: unknown): [unknown, unknown, unknown] {
  if (!(Array.isArray(v) || typeof v === "string" || isDict(v))) {
    throw new TypeError_(`cannot unpack non-iterable ${typeName(v)} object`);
  }
  const items = pyIter(v);
  if (items.length < 3) throw new ValueError(`not enough values to unpack (expected 3, got ${items.length})`);
  if (items.length > 3) throw new ValueError("too many values to unpack (expected 3)");
  return [items[0], items[1], items[2]];
}

// ---------------------------------------------------------------------------------------------
// bytes.decode("utf-8") with Python's error messages

export function decodeUtf8Strict(bytes: Uint8Array): string {
  const fatal = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    return fatal.decode(bytes);
  } catch {
    // Locate the first error to reproduce UnicodeDecodeError's message.
  }
  let i = 0;
  const len = bytes.length;
  while (i < len) {
    const b = bytes[i];
    if (b < 0x80) {
      i++;
      continue;
    }
    let need: number;
    let lo = 0x80;
    let hi = 0xbf;
    if (b >= 0xc2 && b <= 0xdf) need = 1;
    else if (b >= 0xe0 && b <= 0xef) {
      need = 2;
      if (b === 0xe0) lo = 0xa0;
      if (b === 0xed) hi = 0x9f;
    } else if (b >= 0xf0 && b <= 0xf4) {
      need = 3;
      if (b === 0xf0) lo = 0x90;
      if (b === 0xf4) hi = 0x8f;
    } else {
      throw unicodeError(b, i, i + 1, "invalid start byte");
    }
    let j = 1;
    for (; j <= need; j++) {
      if (i + j >= len) throw unicodeError(b, i, len, "unexpected end of data");
      const c = bytes[i + j];
      const min = j === 1 ? lo : 0x80;
      const max = j === 1 ? hi : 0xbf;
      if (c < min || c > max) throw unicodeError(b, i, i + j, "invalid continuation byte");
    }
    i += need + 1;
  }
  return fatal.decode(bytes);
}

function unicodeError(byte: number, start: number, end: number, reason: string): ValueError {
  const where =
    end - start === 1
      ? `byte 0x${hex(byte, 2)} in position ${start}`
      : `bytes in position ${start}-${end - 1}`;
  return new ValueError(`'utf-8' codec can't decode ${where}: ${reason}`, "UnicodeDecodeError");
}

/** bytes.decode("utf-8", errors="replace"). */
export function decodeUtf8Replace(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

// ---------------------------------------------------------------------------------------------
// json.loads

const JSON_WS = new Set([0x20, 0x09, 0x0a, 0x0d]);

class Parser {
  constructor(
    readonly s: string,
    readonly ordered: boolean,
  ) {}

  error(msg: string, pos: number): JSONDecodeError {
    const before = this.s.slice(0, pos);
    const cpPos = [...before].length;
    const lineno = before.split("\n").length;
    const lastNl = before.lastIndexOf("\n");
    const colno = lastNl === -1 ? cpPos + 1 : cpPos - [...before.slice(0, lastNl)].length;
    return new JSONDecodeError(`${msg}: line ${lineno} column ${colno} (char ${cpPos})`);
  }

  ws(i: number): number {
    while (i < this.s.length && JSON_WS.has(this.s.charCodeAt(i))) i++;
    return i;
  }

  /** scan_once; returns [value, nextIndex] or throws StopIteration as {stop: idx}. */
  value(i: number): [unknown, number] {
    const s = this.s;
    if (i >= s.length) throw { stop: i };
    const c = s[i];
    if (c === '"') return this.string(i + 1);
    if (c === "{") return this.object(i + 1);
    if (c === "[") return this.array(i + 1);
    if (c === "n" && s.startsWith("null", i)) return [null, i + 4];
    if (c === "t" && s.startsWith("true", i)) return [true, i + 4];
    if (c === "f" && s.startsWith("false", i)) return [false, i + 5];
    if (c === "N" && s.startsWith("NaN", i)) return [new PyFloat(NaN), i + 3];
    if (c === "I" && s.startsWith("Infinity", i)) return [new PyFloat(Infinity), i + 8];
    if (c === "-" && s.startsWith("-Infinity", i)) return [new PyFloat(-Infinity), i + 9];
    return this.number(i);
  }

  number(start: number): [unknown, number] {
    const s = this.s;
    const end = s.length - 1;
    const digit = (j: number) => j <= end && s.charCodeAt(j) >= 48 && s.charCodeAt(j) <= 57;
    let i = start;
    if (s[i] === "-") {
      i++;
      if (i > end) throw { stop: start };
    }
    if (s[i] >= "1" && s[i] <= "9") {
      i++;
      while (digit(i)) i++;
    } else if (s[i] === "0") {
      i++;
    } else {
      throw { stop: start };
    }
    let isFloat = false;
    if (i < end && s[i] === "." && digit(i + 1)) {
      isFloat = true;
      i += 2;
      while (digit(i)) i++;
    }
    if (i < end && (s[i] === "e" || s[i] === "E")) {
      const eStart = i;
      i++;
      if (i < end && (s[i] === "-" || s[i] === "+")) i++;
      while (digit(i)) i++;
      if (digit(i - 1)) isFloat = true;
      else i = eStart;
    }
    const text = s.slice(start, i);
    if (isFloat) return [new PyFloat(Number(text)), i];
    const big = BigInt(text);
    const value = big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) + 0 : big;
    return [value, i];
  }

  string(end: number): [string, number] {
    const s = this.s;
    const len = s.length;
    const begin = end - 1;
    let out = "";
    for (;;) {
      let next = end;
      let c = 0;
      for (; next < len; next++) {
        c = s.charCodeAt(next);
        if (c === 0x22 || c === 0x5c) break;
        if (c <= 0x1f) throw this.error("Invalid control character at", next);
      }
      if (c !== 0x22 && c !== 0x5c) throw this.error("Unterminated string starting at", begin);
      if (next >= len) throw this.error("Unterminated string starting at", begin);
      out += s.slice(end, next);
      next++;
      if (c === 0x22) return [out, next];
      if (next === len) throw this.error("Unterminated string starting at", begin);
      const esc = s[next];
      if (esc !== "u") {
        end = next + 1;
        const map: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
        if (!Object.hasOwn(map, esc)) throw this.error("Invalid \\escape", end - 2);
        out += map[esc];
        continue;
      }
      next++;
      end = next + 4;
      if (end >= len) throw this.error("Invalid \\uXXXX escape", next - 1);
      const h1 = s.slice(next, end);
      if (!/^[0-9a-fA-F]{4}$/.test(h1)) throw this.error("Invalid \\uXXXX escape", end - 5);
      let code = Number.parseInt(h1, 16);
      next = end;
      if (code >= 0xd800 && code <= 0xdbff && end + 6 < len && s[next] === "\\" && s[next + 1] === "u") {
        const h2 = s.slice(next + 2, next + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(h2)) throw this.error("Invalid \\uXXXX escape", end + 6 - 5);
        const c2 = Number.parseInt(h2, 16);
        if (c2 >= 0xdc00 && c2 <= 0xdfff) {
          end += 6;
          out += String.fromCharCode(code, c2);
          continue;
        }
      }
      out += String.fromCharCode(code);
    }
  }

  object(i: number): [unknown, number] {
    const s = this.s;
    const end = s.length - 1;
    const entries: [string, unknown][] = [];
    i = this.ws(i);
    if (i > end || s[i] !== "}") {
      for (;;) {
        if (i > end || s[i] !== '"') throw this.error("Expecting property name enclosed in double quotes", i);
        const [key, afterKey] = this.string(i + 1);
        i = this.ws(afterKey);
        if (i > end || s[i] !== ":") throw this.error("Expecting ':' delimiter", i);
        i = this.ws(i + 1);
        let val: unknown;
        try {
          [val, i] = this.value(i);
        } catch (e) {
          if (e && typeof e === "object" && "stop" in e) throw this.error("Expecting value", (e as { stop: number }).stop);
          throw e;
        }
        entries.push([key, val]);
        i = this.ws(i);
        if (i <= end && s[i] === "}") break;
        if (i > end || s[i] !== ",") throw this.error("Expecting ',' delimiter", i);
        const comma = i;
        i = this.ws(i + 1);
        if (i <= end && s[i] === "}") throw this.error("Illegal trailing comma before end of object", comma);
      }
    }
    if (this.ordered) {
      const seen = new Map<string, number>();
      const out: [string, unknown][] = [];
      for (const [k, v] of entries) {
        const at = seen.get(k);
        if (at === undefined) {
          seen.set(k, out.length);
          out.push([k, v]);
        } else out[at] = [k, v];
      }
      return [new PyDict(out), i + 1];
    }
    const obj: Record<string, unknown> = {};
    for (const [k, v] of entries) setKey(obj, k, v);
    return [obj, i + 1];
  }

  array(i: number): [unknown, number] {
    const s = this.s;
    const end = s.length - 1;
    const out: unknown[] = [];
    i = this.ws(i);
    if (i > end || s[i] !== "]") {
      for (;;) {
        let val: unknown;
        try {
          [val, i] = this.value(i);
        } catch (e) {
          if (e && typeof e === "object" && "stop" in e) throw this.error("Expecting value", (e as { stop: number }).stop);
          throw e;
        }
        out.push(val);
        i = this.ws(i);
        if (i <= end && s[i] === "]") break;
        if (i > end || s[i] !== ",") throw this.error("Expecting ',' delimiter", i);
        const comma = i;
        i = this.ws(i + 1);
        if (i <= end && s[i] === "]") throw this.error("Illegal trailing comma before end of array", comma);
      }
    }
    return [out, i + 1];
  }
}

/** Set obj[key] as an own data property, even for "__proto__". */
export function setKey(obj: Record<string, unknown>, key: string, value: unknown) {
  if (key === "__proto__") Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
  else obj[key] = value;
}

/** json.loads(text): floats become PyFloat, oversized ints become bigint. */
export function loads(text: string, options: { ordered?: boolean } = {}): unknown {
  const p = new Parser(text, options.ordered ?? false);
  if (text.startsWith("\ufeff")) throw p.error("Unexpected UTF-8 BOM (decode using utf-8-sig)", 0);
  let value: unknown;
  let end: number;
  try {
    [value, end] = p.value(p.ws(0));
  } catch (e) {
    if (e && typeof e === "object" && "stop" in e) throw p.error("Expecting value", (e as { stop: number }).stop);
    throw e;
  }
  end = p.ws(end);
  if (end !== text.length) throw p.error("Extra data", end);
  return value;
}

// ---------------------------------------------------------------------------------------------
// json.dumps

export interface DumpOptions {
  sortKeys?: boolean;
  separators?: [string, string];
  ensureAscii?: boolean;
  allowNan?: boolean;
  indent?: number;
}

function encodeString(s: string, ensureAscii: boolean): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x22) out += '\\"';
    else if (c === 0x5c) out += "\\\\";
    else if (c === 0x0a) out += "\\n";
    else if (c === 0x0d) out += "\\r";
    else if (c === 0x09) out += "\\t";
    else if (c === 0x08) out += "\\b";
    else if (c === 0x0c) out += "\\f";
    else if (c < 0x20 || (ensureAscii && c > 0x7e)) out += "\\u" + hex(c, 4);
    else out += s[i];
  }
  return out + '"';
}

function encodeFloat(x: number, allowNan: boolean): string {
  if (Number.isFinite(x)) return floatRepr(x);
  const text = Number.isNaN(x) ? "NaN" : x > 0 ? "Infinity" : "-Infinity";
  if (!allowNan) throw new ValueError(`Out of range float values are not JSON compliant: ${floatRepr(x)}`);
  return text;
}

export function dumps(value: unknown, options: DumpOptions = {}): string {
  const indent = options.indent;
  const [itemSep, keySep] = options.separators ?? (indent === undefined ? [", ", ": "] : [",", ": "]);
  const ensureAscii = options.ensureAscii ?? true;
  const allowNan = options.allowNan ?? true;
  const sortKeys = options.sortKeys ?? false;

  const enc = (v: unknown, level: number): string => {
    if (v === null || v === undefined) return "null";
    if (v === true) return "true";
    if (v === false) return "false";
    if (typeof v === "string") return encodeString(v, ensureAscii);
    if (typeof v === "bigint") return v.toString();
    if (v instanceof PyFloat) return encodeFloat(v.value, allowNan);
    if (typeof v === "number") {
      if (Number.isInteger(v) && !Object.is(v, -0) && Math.abs(v) < 1e21) return String(v);
      return encodeFloat(v, allowNan);
    }
    const open = (ch: string, items: string[], close: string) => {
      if (items.length === 0) return ch + close;
      if (indent === undefined) return ch + items.join(itemSep) + close;
      const pad = "\n" + " ".repeat(indent * (level + 1));
      return ch + pad + items.join(itemSep + pad) + "\n" + " ".repeat(indent * level) + close;
    };
    if (Array.isArray(v)) return open("[", v.map((x) => enc(x, level + 1)), "]");
    let entries: [string, unknown][] = v instanceof PyDict ? [...v.entries] : Object.entries(v as object);
    if (sortKeys) entries = entries.sort((a, b) => cmpStr(a[0], b[0]));
    return open("{", entries.map(([k, x]) => encodeString(k, ensureAscii) + keySep + enc(x, level + 1)), "}");
  };
  return enc(value, 0);
}

/** json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=True, allow_nan=False). */
export function canonicalJson(value: unknown): string {
  return dumps(value, { sortKeys: true, separators: [",", ":"], ensureAscii: true, allowNan: false });
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export function canonicalSha256(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

/** A deep copy through JSON, like json.loads(json.dumps(x)). */
export function deepCopy<T>(value: T): T {
  return loads(dumps(value)) as T;
}
