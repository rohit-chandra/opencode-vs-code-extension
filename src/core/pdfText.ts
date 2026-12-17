import * as zlib from 'node:zlib';

/**
 * Text of a PDF, page by page, without a dependency: enough of the format to read the text
 * that most PDFs carry (reports, specifications, exported documents). Objects are found by
 * scanning the file (so a damaged cross-reference table does not matter), compressed object
 * streams are opened, pages are taken in the order of the page tree, and the text operators of
 * each page's content are read with the page's fonts (their `ToUnicode` maps where there are
 * some). Scanned pages (images only) have no text; an encrypted file is refused.
 *
 * Pure Node (`node:zlib`); no `vscode`.
 */

export interface PdfText {
  /** Text of each page that was read, in order (at most `maxPages`). */
  pages: string[];
  /** How many pages the document has. */
  totalPages: number;
}

export class PdfError extends Error {}

type Value = number | string | boolean | null | Name | Ref | Value[] | Dict | Bytes | Op;
interface Name {
  k: 'name';
  v: string;
}
interface Ref {
  k: 'ref';
  n: number;
}
interface Bytes {
  k: 'str';
  v: Buffer;
}
interface Op {
  k: 'op';
  v: string;
}
interface Dict {
  k: 'dict';
  v: Map<string, Value>;
}
interface PdfObject {
  value: Value;
  /** Raw (still encoded) stream data, when the object is a stream. */
  stream?: Buffer;
}

const WS = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIM = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

const isName = (v: Value | undefined): v is Name => !!v && typeof v === 'object' && !Array.isArray(v) && (v as Name).k === 'name';
const isRef = (v: Value | undefined): v is Ref => !!v && typeof v === 'object' && !Array.isArray(v) && (v as Ref).k === 'ref';
const isDict = (v: Value | undefined): v is Dict => !!v && typeof v === 'object' && !Array.isArray(v) && (v as Dict).k === 'dict';
const isStr = (v: Value | undefined): v is Bytes => !!v && typeof v === 'object' && !Array.isArray(v) && (v as Bytes).k === 'str';
const isOp = (v: Value | undefined): v is Op => !!v && typeof v === 'object' && !Array.isArray(v) && (v as Op).k === 'op';

/** Reads PDF values (and, for content streams, operators) from a buffer. */
class Lexer {
  constructor(
    readonly buf: Buffer,
    public pos = 0,
  ) {}

  private skip(): void {
    const b = this.buf;
    while (this.pos < b.length) {
      const c = b[this.pos];
      if (WS.has(c)) this.pos++;
      else if (c === 0x25) {
        while (this.pos < b.length && b[this.pos] !== 0x0a && b[this.pos] !== 0x0d) this.pos++;
      } else break;
    }
  }

  private word(): string {
    const b = this.buf;
    const start = this.pos;
    while (this.pos < b.length && !WS.has(b[this.pos]) && !DELIM.has(b[this.pos])) this.pos++;
    return b.toString('latin1', start, this.pos);
  }

  /** The next value, `undefined` at the end; `]` and `>>` come back as operators. */
  next(): Value | undefined {
    this.skip();
    const b = this.buf;
    if (this.pos >= b.length) return undefined;
    const c = b[this.pos];
    if (c === 0x2f) {
      this.pos++;
      return { k: 'name', v: this.word().replace(/#([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))) };
    }
    if (c === 0x28) return this.literal();
    if (c === 0x3c) {
      if (b[this.pos + 1] === 0x3c) {
        this.pos += 2;
        return this.dict();
      }
      return this.hex();
    }
    if (c === 0x3e && b[this.pos + 1] === 0x3e) {
      this.pos += 2;
      return { k: 'op', v: '>>' };
    }
    if (c === 0x5b) {
      this.pos++;
      const arr: Value[] = [];
      for (;;) {
        const v = this.next();
        if (v === undefined || (isOp(v) && v.v === ']')) break;
        arr.push(v);
      }
      return arr;
    }
    if (c === 0x5d || c === 0x29 || c === 0x3e || c === 0x7b || c === 0x7d) {
      this.pos++;
      return { k: 'op', v: String.fromCharCode(c) };
    }
    const w = this.word();
    if (w === '') {
      this.pos++;
      return { k: 'op', v: '' };
    }
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(w)) {
      const n = Number(w);
      // `12 0 R`: a reference.
      if (/^\d+$/.test(w)) {
        const save = this.pos;
        this.skip();
        const g = this.word();
        if (/^\d+$/.test(g)) {
          this.skip();
          if (this.buf[this.pos] === 0x52 && (this.pos + 1 >= b.length || WS.has(b[this.pos + 1]) || DELIM.has(b[this.pos + 1]))) {
            this.pos++;
            return { k: 'ref', n };
          }
        }
        this.pos = save;
      }
      return n;
    }
    if (w === 'true') return true;
    if (w === 'false') return false;
    if (w === 'null') return null;
    return { k: 'op', v: w };
  }

  private dict(): Dict {
    const map = new Map<string, Value>();
    for (;;) {
      const key = this.next();
      if (key === undefined || (isOp(key) && key.v === '>>')) break;
      if (!isName(key)) continue;
      const value = this.next();
      if (value === undefined) break;
      if (isOp(value) && value.v === '>>') break;
      map.set(key.v, value);
    }
    return { k: 'dict', v: map };
  }

  private literal(): Bytes {
    const b = this.buf;
    this.pos++;
    const out: number[] = [];
    let depth = 1;
    while (this.pos < b.length) {
      const c = b[this.pos++];
      if (c === 0x5c) {
        const e = b[this.pos++];
        if (e === 0x6e) out.push(0x0a);
        else if (e === 0x72) out.push(0x0d);
        else if (e === 0x74) out.push(0x09);
        else if (e === 0x62) out.push(0x08);
        else if (e === 0x66) out.push(0x0c);
        else if (e === 0x0d) {
          if (b[this.pos] === 0x0a) this.pos++;
        } else if (e === 0x0a) {
          /* line continuation */
        } else if (e >= 0x30 && e <= 0x37) {
          let oct = e - 0x30;
          for (let i = 0; i < 2 && b[this.pos] >= 0x30 && b[this.pos] <= 0x37; i++) oct = oct * 8 + (b[this.pos++] - 0x30);
          out.push(oct & 0xff);
        } else if (e !== undefined) out.push(e);
      } else if (c === 0x28) {
        depth++;
        out.push(c);
      } else if (c === 0x29) {
        if (--depth === 0) break;
        out.push(c);
      } else out.push(c);
    }
    return { k: 'str', v: Buffer.from(out) };
  }

  private hex(): Bytes {
    const b = this.buf;
    this.pos++;
    let digits = '';
    while (this.pos < b.length && b[this.pos] !== 0x3e) {
      const c = b[this.pos++];
      if (!WS.has(c)) digits += String.fromCharCode(c);
    }
    this.pos++;
    if (digits.length % 2) digits += '0';
    return { k: 'str', v: Buffer.from(digits.replace(/[^0-9a-fA-F]/g, '0'), 'hex') };
  }
}

/* --------------------------------------------------------------- filters */

function inflate(data: Buffer): Buffer {
  try {
    return zlib.inflateSync(data);
  } catch {
    // A stream cut short or with a bad checksum: take what inflates.
    try {
      return zlib.inflateSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
    } catch {
      try {
        return zlib.inflateRawSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
      } catch {
        return Buffer.alloc(0);
      }
    }
  }
}

function unpredict(data: Buffer, parms: Dict | undefined): Buffer {
  const predictor = num(parms?.v.get('Predictor')) ?? 1;
  if (predictor < 10) return data;
  const colors = num(parms?.v.get('Colors')) ?? 1;
  const bpc = num(parms?.v.get('BitsPerComponent')) ?? 8;
  const columns = num(parms?.v.get('Columns')) ?? 1;
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  const rowLen = Math.ceil((colors * bpc * columns) / 8);
  const out = Buffer.alloc(Math.floor(data.length / (rowLen + 1)) * rowLen);
  let prev = Buffer.alloc(rowLen);
  for (let r = 0, o = 0; (r + 1) * (rowLen + 1) <= data.length; r++) {
    const type = data[r * (rowLen + 1)];
    const row = Buffer.from(data.subarray(r * (rowLen + 1) + 1, (r + 1) * (rowLen + 1)));
    for (let i = 0; i < rowLen; i++) {
      const left = i >= bpp ? row[i - bpp] : 0;
      const up = prev[i];
      const ul = i >= bpp ? prev[i - bpp] : 0;
      if (type === 1) row[i] = (row[i] + left) & 0xff;
      else if (type === 2) row[i] = (row[i] + up) & 0xff;
      else if (type === 3) row[i] = (row[i] + ((left + up) >> 1)) & 0xff;
      else if (type === 4) {
        const p = left + up - ul;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - ul);
        row[i] = (row[i] + (pa <= pb && pa <= pc ? left : pb <= pc ? up : ul)) & 0xff;
      }
    }
    row.copy(out, o);
    o += rowLen;
    prev = row;
  }
  return out;
}

function ascii85(data: Buffer): Buffer {
  const s = data.toString('latin1').replace(/\s+/g, '').replace(/^<~/, '').replace(/~>.*$/, '');
  const out: number[] = [];
  let group: number[] = [];
  for (const ch of s) {
    if (ch === 'z' && group.length === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    group.push(ch.charCodeAt(0) - 33);
    if (group.length === 5) {
      let n = 0;
      for (const g of group) n = n * 85 + g;
      out.push((n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
      group = [];
    }
  }
  if (group.length > 1) {
    const len = group.length;
    while (group.length < 5) group.push(84);
    let n = 0;
    for (const g of group) n = n * 85 + g;
    const bytes = [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
    out.push(...bytes.slice(0, len - 1));
  }
  return Buffer.from(out);
}

function asciiHex(data: Buffer): Buffer {
  let s = data.toString('latin1').replace(/[^0-9a-fA-F>]/g, '');
  s = s.split('>')[0];
  if (s.length % 2) s += '0';
  return Buffer.from(s, 'hex');
}

function num(v: Value | undefined): number | undefined {
  return typeof v === 'number' ? v : undefined;
}

/* -------------------------------------------------------------- document */

class Doc {
  readonly objects = new Map<number, PdfObject>();
  private decoded = new Map<number, Buffer>();

  constructor(readonly buf: Buffer) {
    this.scan();
    this.openObjectStreams();
  }

  /** Every `n g obj … endobj` in the file; a later definition (an incremental update) replaces an earlier one. */
  private scan(): void {
    const text = this.buf.toString('latin1');
    const re = /(\d+)\s+(\d+)\s+obj\b/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const n = Number(m[1]);
      const lex = new Lexer(this.buf, m.index + m[0].length);
      let value: Value | undefined;
      try {
        value = lex.next();
      } catch {
        continue;
      }
      if (value === undefined) continue;
      const obj: PdfObject = { value };
      if (isDict(value)) {
        const after = text.slice(lex.pos, lex.pos + 32);
        const sm = /^\s*stream(\r\n|\n|\r)/.exec(after);
        if (sm) {
          const start = lex.pos + sm[0].length;
          const declared = num(value.v.get('Length'));
          let end = declared !== undefined && start + declared <= this.buf.length && /^\s*endstream/.test(text.slice(start + declared, start + declared + 20)) ? start + declared : -1;
          if (end < 0) {
            end = text.indexOf('endstream', start);
            if (end < 0) end = this.buf.length;
            // The end-of-line before `endstream` is not data.
            if (text[end - 1] === '\n') end--;
            if (text[end - 1] === '\r') end--;
          }
          obj.stream = this.buf.subarray(start, end);
          re.lastIndex = end;
        }
      }
      this.objects.set(n, obj);
    }
  }

  private openObjectStreams(): void {
    for (const [, obj] of [...this.objects]) {
      if (!obj.stream || !isDict(obj.value) || !isName(obj.value.v.get('Type')) || (obj.value.v.get('Type') as Name).v !== 'ObjStm') continue;
      const data = this.data(obj);
      const count = num(obj.value.v.get('N')) ?? 0;
      const first = num(obj.value.v.get('First')) ?? 0;
      const head = new Lexer(data);
      const entries: [number, number][] = [];
      for (let i = 0; i < count; i++) {
        const n = head.next();
        const off = head.next();
        if (typeof n !== 'number' || typeof off !== 'number') break;
        entries.push([n, off]);
      }
      for (const [n, off] of entries) {
        if (this.objects.has(n)) continue;
        try {
          const v = new Lexer(data, first + off).next();
          if (v !== undefined) this.objects.set(n, { value: v });
        } catch {
          /* a broken entry: skipped */
        }
      }
    }
  }

  resolve(v: Value | undefined, depth = 0): Value | undefined {
    while (isRef(v) && depth++ < 32) v = this.objects.get(v.n)?.value;
    return v;
  }

  dict(v: Value | undefined): Dict | undefined {
    const r = this.resolve(v);
    return isDict(r) ? r : undefined;
  }

  /** The decoded data of a stream object. */
  data(obj: PdfObject, id?: number): Buffer {
    if (id !== undefined && this.decoded.has(id)) return this.decoded.get(id)!;
    let data = obj.stream ?? Buffer.alloc(0);
    const dict = isDict(obj.value) ? obj.value : undefined;
    const f = this.resolve(dict?.v.get('Filter'));
    const filters = (Array.isArray(f) ? f : f ? [f] : []).map((x) => (isName(x) ? x.v : ''));
    const p = this.resolve(dict?.v.get('DecodeParms'));
    const parms = (Array.isArray(p) ? p : [p]).map((x) => this.dict(x));
    filters.forEach((name, i) => {
      if (name === 'FlateDecode' || name === 'Fl') data = unpredict(inflate(data), parms[i]);
      else if (name === 'ASCII85Decode' || name === 'A85') data = ascii85(data);
      else if (name === 'ASCIIHexDecode' || name === 'AHx') data = asciiHex(data);
      else data = Buffer.alloc(0); // LZW, images and the like: nothing to read as text.
    });
    if (id !== undefined) this.decoded.set(id, data);
    return data;
  }

  streamOf(v: Value | undefined): Buffer {
    if (!isRef(v)) return Buffer.alloc(0);
    const obj = this.objects.get(v.n);
    return obj?.stream ? this.data(obj, v.n) : Buffer.alloc(0);
  }

  encrypted(): boolean {
    const tail = this.buf.toString('latin1', Math.max(0, this.buf.length - 4096));
    if (/\/Encrypt\s*\d+\s+\d+\s+R/.test(tail) || /trailer[\s\S]*\/Encrypt\b/.test(tail)) return true;
    for (const obj of this.objects.values()) {
      if (isDict(obj.value) && isName(obj.value.v.get('Type')) && (obj.value.v.get('Type') as Name).v === 'XRef' && obj.value.v.has('Encrypt')) return true;
    }
    return false;
  }

  /** The pages in reading order, each with its resources (inherited from the tree where needed). */
  pages(): { page: Dict; resources: Dict | undefined }[] {
    let root: Dict | undefined;
    for (const obj of this.objects.values()) {
      if (isDict(obj.value) && isName(obj.value.v.get('Type')) && (obj.value.v.get('Type') as Name).v === 'Catalog') root = obj.value;
    }
    const out: { page: Dict; resources: Dict | undefined }[] = [];
    const seen = new Set<Dict>();
    const walk = (node: Dict | undefined, inherited: Dict | undefined, depth: number) => {
      if (!node || seen.has(node) || depth > 64) return;
      seen.add(node);
      const resources = this.dict(node.v.get('Resources')) ?? inherited;
      const kids = this.resolve(node.v.get('Kids'));
      const type = node.v.get('Type');
      if (Array.isArray(kids) && !(isName(type) && type.v === 'Page')) for (const k of kids) walk(this.dict(k), resources, depth + 1);
      else out.push({ page: node, resources });
    };
    walk(this.dict(root?.v.get('Pages')), undefined, 0);
    if (out.length) return out;
    // No usable page tree: every page object, in the order of the file.
    for (const obj of this.objects.values()) {
      if (isDict(obj.value) && isName(obj.value.v.get('Type')) && (obj.value.v.get('Type') as Name).v === 'Page') out.push({ page: obj.value, resources: this.dict(obj.value.v.get('Resources')) });
    }
    return out;
  }
}

/* ----------------------------------------------------------------- fonts */

/** Turns the bytes of a shown string into text, for one font, and says how wide it is (in thousandths of the font size). */
interface FontDecoder {
  decode(bytes: Buffer): { text: string; width: number };
}

/** Glyph widths of a font, by code; `fallback` for codes it does not list. */
function fontWidths(doc: Doc, font: Dict | undefined): { of(code: number): number } {
  const map = new Map<number, number>();
  let fallback = 500;
  const subtype = isName(font?.v.get('Subtype')) ? (font!.v.get('Subtype') as Name).v : '';
  if (subtype === 'Type0') {
    const desc = doc.resolve(font?.v.get('DescendantFonts'));
    const cid = doc.dict(Array.isArray(desc) ? desc[0] : undefined);
    fallback = num(doc.resolve(cid?.v.get('DW'))) ?? 1000;
    const w = doc.resolve(cid?.v.get('W'));
    if (Array.isArray(w)) {
      for (let i = 0; i < w.length; ) {
        const first = num(doc.resolve(w[i]));
        const next = doc.resolve(w[i + 1]);
        if (first === undefined) break;
        if (Array.isArray(next)) {
          next.forEach((x, j) => map.set(first + j, num(doc.resolve(x)) ?? fallback));
          i += 2;
        } else {
          const last = num(next) ?? first;
          const width = num(doc.resolve(w[i + 2])) ?? fallback;
          for (let c = first; c <= last && c - first < 65536; c++) map.set(c, width);
          i += 3;
        }
      }
    }
  } else {
    const first = num(doc.resolve(font?.v.get('FirstChar'))) ?? 0;
    const widths = doc.resolve(font?.v.get('Widths'));
    if (Array.isArray(widths)) widths.forEach((x, j) => map.set(first + j, num(doc.resolve(x)) ?? 0));
    const descriptor = doc.dict(font?.v.get('FontDescriptor'));
    fallback = num(doc.resolve(descriptor?.v.get('MissingWidth'))) || 500;
  }
  return { of: (code) => map.get(code) ?? fallback };
}

/** The few WinAnsi codes that differ from Latin-1 and turn up in text. */
const WIN_ANSI: Record<number, string> = { 0x80: '€', 0x82: '‚', 0x84: '„', 0x85: '…', 0x86: '†', 0x87: '‡', 0x89: '‰', 0x8a: 'Š', 0x8b: '‹', 0x8c: 'Œ', 0x91: '‘', 0x92: '’', 0x93: '“', 0x94: '”', 0x95: '•', 0x96: '–', 0x97: '—', 0x99: '™', 0x9a: 'š', 0x9b: '›', 0x9c: 'œ', 0x9f: 'Ÿ' };
/** Glyph names a `Differences` array commonly uses for punctuation and ligatures. */
const GLYPHS: Record<string, string> = { space: ' ', quoteright: '’', quoteleft: '‘', quotedblleft: '“', quotedblright: '”', endash: '–', emdash: '—', bullet: '•', fi: 'fi', fl: 'fl', ff: 'ff', ffi: 'ffi', ffl: 'ffl', ellipsis: '…', hyphen: '-', minus: '−', period: '.', comma: ',', colon: ':', semicolon: ';', parenleft: '(', parenright: ')', percent: '%', dollar: '$', cent: '¢', Euro: '€', euro: '€', slash: '/', ampersand: '&', at: '@', question: '?', exclam: '!', quotesingle: "'", quotedbl: '"', numbersign: '#', plus: '+', equal: '=', underscore: '_', asterisk: '*', zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9' };

function glyphText(name: string): string | undefined {
  if (GLYPHS[name]) return GLYPHS[name];
  if (/^[A-Za-z]$/.test(name)) return name;
  const uni = /^uni([0-9A-Fa-f]{4,6})$/.exec(name) ?? /^u([0-9A-Fa-f]{4,6})$/.exec(name);
  if (uni) return String.fromCodePoint(parseInt(uni[1], 16));
  return undefined;
}

function utf16be(buf: Buffer): string {
  let s = '';
  for (let i = 0; i + 1 < buf.length; i += 2) s += String.fromCharCode((buf[i] << 8) | buf[i + 1]);
  return s;
}

/** A `ToUnicode` CMap: code space (byte widths) and code → text. */
function parseCMap(data: Buffer): { widths: number[]; map: Map<number, string>; ranges: { lo: number; hi: number; bytes: number }[] } {
  const lex = new Lexer(data);
  const map = new Map<number, string>();
  const ranges: { lo: number; hi: number; bytes: number }[] = [];
  const stack: Value[] = [];
  const code = (b: Bytes) => b.v.reduce((n, x) => n * 256 + x, 0);
  for (let v = lex.next(), guard = 0; v !== undefined && guard < 2_000_000; v = lex.next(), guard++) {
    if (!isOp(v)) {
      stack.push(v);
      continue;
    }
    if (v.v === 'endcodespacerange') {
      for (let i = 0; i + 1 < stack.length; i += 2) {
        const a = stack[i];
        const b = stack[i + 1];
        if (isStr(a) && isStr(b)) ranges.push({ lo: code(a), hi: code(b), bytes: a.v.length });
      }
    } else if (v.v === 'endbfchar') {
      for (let i = 0; i + 1 < stack.length; i += 2) {
        const a = stack[i];
        const b = stack[i + 1];
        if (isStr(a) && isStr(b)) map.set(code(a), utf16be(b.v));
      }
    } else if (v.v === 'endbfrange') {
      for (let i = 0; i + 2 < stack.length; i += 3) {
        const a = stack[i];
        const b = stack[i + 1];
        const dst = stack[i + 2];
        if (!isStr(a) || !isStr(b)) continue;
        const lo = code(a);
        const hi = Math.min(code(b), lo + 65535);
        if (isStr(dst)) {
          const base = Buffer.from(dst.v);
          for (let c = lo; c <= hi; c++) {
            const out = Buffer.from(base);
            // The last byte counts up (carrying into the one before).
            let add = c - lo;
            for (let k = out.length - 1; k >= 0 && add > 0; k--) {
              const s = out[k] + add;
              out[k] = s & 0xff;
              add = s >> 8;
            }
            map.set(c, utf16be(out));
          }
        } else if (Array.isArray(dst)) {
          dst.forEach((d, j) => {
            if (isStr(d) && lo + j <= hi) map.set(lo + j, utf16be(d.v));
          });
        }
      }
    }
    stack.length = 0;
  }
  const widths = [...new Set(ranges.map((r) => r.bytes))].sort();
  return { widths: widths.length ? widths : [1], map, ranges };
}

function fontDecoder(doc: Doc, font: Dict | undefined): FontDecoder {
  const widths = fontWidths(doc, font);
  const subtype = isName(font?.v.get('Subtype')) ? (font!.v.get('Subtype') as Name).v : '';
  const composite = subtype === 'Type0';
  const toUnicode = font?.v.get('ToUnicode');
  if (toUnicode && isRef(toUnicode)) {
    const cmap = parseCMap(doc.streamOf(toUnicode));
    if (cmap.map.size) {
      const fixed = composite && cmap.ranges.length === 0 ? 2 : undefined;
      return {
        decode(bytes) {
          let out = '';
          let width = 0;
          for (let i = 0; i < bytes.length; ) {
            let size = fixed ?? 1;
            if (!fixed && cmap.ranges.length) {
              // The shortest code space range the bytes fall into.
              for (const w of [1, 2, 3, 4]) {
                if (i + w > bytes.length) break;
                const c = bytes.subarray(i, i + w).reduce((n, x) => n * 256 + x, 0);
                if (cmap.ranges.some((r) => r.bytes === w && c >= r.lo && c <= r.hi)) {
                  size = w;
                  break;
                }
              }
            }
            const c = bytes.subarray(i, i + size).reduce((n, x) => n * 256 + x, 0);
            out += cmap.map.get(c) ?? (size === 1 && !composite ? simpleChar(c) : '');
            width += widths.of(c);
            i += size;
          }
          return { text: out, width };
        },
      };
    }
  }
  if (composite) {
    // Two-byte glyph ids without a map to Unicode: the glyphs cannot be read as text.
    return {
      decode(bytes) {
        let width = 0;
        for (let i = 0; i + 1 < bytes.length; i += 2) width += widths.of((bytes[i] << 8) | bytes[i + 1]);
        return { text: '', width };
      },
    };
  }
  const differences = new Map<number, string>();
  const enc = doc.resolve(font?.v.get('Encoding'));
  const diffs = isDict(enc) ? doc.resolve(enc.v.get('Differences')) : undefined;
  if (Array.isArray(diffs)) {
    let at = 0;
    for (const d of diffs) {
      if (typeof d === 'number') at = d;
      else if (isName(d)) {
        const t = glyphText(d.v);
        if (t !== undefined) differences.set(at, t);
        at++;
      }
    }
  }
  return {
    decode(bytes) {
      let out = '';
      let width = 0;
      for (const b of bytes) {
        out += differences.get(b) ?? simpleChar(b);
        width += widths.of(b);
      }
      return { text: out, width };
    },
  };
}

function simpleChar(c: number): string {
  if (WIN_ANSI[c]) return WIN_ANSI[c];
  if (c < 0x20 && c !== 0x09) return '';
  return String.fromCharCode(c);
}

/* --------------------------------------------------------------- content */

/**
 * Reads the text operators of a content stream into lines. Where each piece of text starts is
 * followed (the text and line matrices, without rotation) and compared with where the piece
 * before it ended: a new line where the baseline moves, a space where there is a gap.
 */
function contentText(doc: Doc, data: Buffer, resources: Dict | undefined, depth = 0, out: string[] = []): string[] {
  const fonts = doc.dict(resources?.v.get('Font'));
  const xobjects = doc.dict(resources?.v.get('XObject'));
  const decoders = new Map<string, FontDecoder>();
  const decoderFor = (name: string) => {
    let d = decoders.get(name);
    if (!d) decoders.set(name, (d = fontDecoder(doc, doc.dict(fonts?.v.get(name)))));
    return d;
  };
  let font: FontDecoder = { decode: (b) => ({ text: b.toString('latin1'), width: b.length * 500 }) };
  let size = 12;
  let charSpace = 0;
  let wordSpace = 0;
  let scale = 1;
  let leading = 0;
  // Line matrix origin and the text matrix's scale; the point where the last text ended.
  let lineX = 0;
  let lineY = 0;
  let a = 1;
  let d = 1;
  let x = 0;
  let endX: number | undefined;
  let endY: number | undefined;
  let line = '';
  const lex = new Lexer(data);
  const stack: Value[] = [];
  const newline = () => {
    if (line.trim()) out.push(line.replace(/\s+$/, ''));
    line = '';
  };
  const show = (bytes: Buffer) => {
    const { text, width } = font.decode(bytes);
    const em = Math.abs(size * a) || 1;
    if (endY !== undefined && Math.abs(lineY - endY) > 0.5 * Math.abs(size * d || em)) newline();
    else if (endX !== undefined && line && !line.endsWith(' ') && !text.startsWith(' ') && (x - endX > 0.18 * em || endX - x > 4 * em)) line += ' ';
    line += text;
    const spaces = (text.match(/ /g) ?? []).length;
    x += ((width / 1000) * size + charSpace * bytes.length + wordSpace * spaces) * scale * a;
    endX = x;
    endY = lineY;
  };
  const moveText = (tx: number, ty: number) => {
    lineX += tx * a;
    lineY += ty * d;
    x = lineX;
  };
  for (let v = lex.next(), guard = 0; v !== undefined && guard < 5_000_000; v = lex.next(), guard++) {
    if (!isOp(v)) {
      stack.push(v);
      continue;
    }
    const op = v.v;
    const nums = stack.map((n) => (typeof n === 'number' ? n : 0));
    const last = stack[stack.length - 1];
    switch (op) {
      case 'BT':
        lineX = lineY = x = 0;
        a = d = 1;
        break;
      case 'Tf': {
        const n = stack[stack.length - 2];
        if (isName(n)) font = decoderFor(n.v);
        size = nums[nums.length - 1] || size;
        break;
      }
      case 'Tc':
        charSpace = nums[0] ?? 0;
        break;
      case 'Tw':
        wordSpace = nums[0] ?? 0;
        break;
      case 'Tz':
        scale = (nums[0] ?? 100) / 100;
        break;
      case 'TL':
        leading = nums[0] ?? 0;
        break;
      case 'Td':
        moveText(nums[0] ?? 0, nums[1] ?? 0);
        break;
      case 'TD':
        leading = -(nums[1] ?? 0);
        moveText(nums[0] ?? 0, nums[1] ?? 0);
        break;
      case 'Tm':
        [a, , , d, lineX, lineY] = nums.length >= 6 ? nums : [1, 0, 0, 1, 0, 0];
        a ||= 1;
        d ||= 1;
        x = lineX;
        break;
      case 'T*':
        moveText(0, -leading);
        break;
      case 'Tj':
        if (isStr(last)) show(last.v);
        break;
      case "'":
      case '"':
        moveText(0, -leading);
        if (isStr(last)) show(last.v);
        break;
      case 'TJ':
        if (Array.isArray(last)) {
          for (const item of last) {
            if (isStr(item)) show(item.v);
            else if (typeof item === 'number') x -= (item / 1000) * size * scale * a;
          }
        }
        break;
      case 'Do': {
        if (!isName(last) || depth > 4) break;
        const ref = xobjects?.v.get(last.v);
        const obj = isRef(ref) ? doc.objects.get(ref.n) : undefined;
        if (!obj?.stream || !isDict(obj.value)) break;
        const sub = obj.value.v.get('Subtype');
        if (!isName(sub) || sub.v !== 'Form') break;
        newline();
        endX = endY = undefined;
        contentText(doc, doc.data(obj, isRef(ref) ? ref.n : undefined), doc.dict(obj.value.v.get('Resources')) ?? resources, depth + 1, out);
        break;
      }
      case 'BI': {
        // An inline image: its data is not text. Skip to `EI`.
        const rest = data.indexOf('EI', lex.pos, 'latin1');
        lex.pos = rest < 0 ? data.length : rest + 2;
        break;
      }
      default:
        break;
    }
    stack.length = 0;
  }
  newline();
  return out;
}

/**
 * The text of each page (up to `maxPages`) and how many pages there are.
 * Throws `PdfError` with a plain message for a file that is not a PDF or is encrypted.
 */
export function extractPdfText(buf: Buffer, maxPages = 100): PdfText {
  if (buf.subarray(0, 1024).indexOf('%PDF-') < 0) throw new PdfError('This file is not a PDF.');
  const doc = new Doc(buf);
  if (doc.encrypted()) throw new PdfError('This PDF is encrypted (password-protected), so its text cannot be read here.');
  const pages = doc.pages();
  const texts: string[] = [];
  for (const { page, resources } of pages.slice(0, maxPages)) {
    const contents = page.v.get('Contents');
    const parts = Array.isArray(doc.resolve(contents)) ? (doc.resolve(contents) as Value[]) : [contents];
    const data = Buffer.concat(parts.flatMap((p) => [doc.streamOf(p as Value), Buffer.from('\n')]));
    let lines: string[];
    try {
      lines = contentText(doc, data, resources);
    } catch {
      lines = [];
    }
    texts.push(lines.join('\n').replace(/[ \t]+/g, ' ').trim());
  }
  return { pages: texts, totalPages: pages.length };
}
