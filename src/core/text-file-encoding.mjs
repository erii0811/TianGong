/**
 * 天工（TianGong）文本文件编码识别与按原编码的增删行（用户手写的规则文件只追加或删除天工的那一行）
 * - 识别：UTF-8（含 BOM）、UTF-16 LE / BE（含 BOM，无 BOM 时按零字节分布判断）、GBK；严格解码，解不开的一律视为无法识别
 * - GBK 编码表按 Node 内置的 GBK 解码器反推（零第三方依赖）；解码后再编码回来必须与原字节完全一致，否则视为无法识别
 * - 增删行在字节层面完成：只追加或删除那一行的字节，文件其余字节（含 BOM、换行风格）保持不变
 */

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const UTF16LE_BOM = Buffer.from([0xff, 0xfe]);
const UTF16BE_BOM = Buffer.from([0xfe, 0xff]);

export const SUPPORTED_TEXT_ENCODINGS = Object.freeze(['utf8', 'utf16le', 'utf16be', 'gbk']);

let gbkEncodeMap = null;

function strictDecoder(label) {
  try {
    return new TextDecoder(label, { fatal: true });
  } catch {
    return null;
  }
}

/**
 * 由内置 GBK 解码器反推出「字符 -> GBK 字节」编码表（只在第一次需要时构建）
 */
function getGbkEncodeMap() {
  if (gbkEncodeMap) return gbkEncodeMap;
  const map = new Map();
  let decoder;
  try {
    decoder = new TextDecoder('gbk');
  } catch {
    gbkEncodeMap = map;
    return map;
  }
  const pairs = [];
  const bytes = [];
  for (let lead = 0x81; lead <= 0xfe; lead += 1) {
    for (let trail = 0x40; trail <= 0xfe; trail += 1) {
      if (trail === 0x7f) continue;
      pairs.push([lead, trail]);
      // 每个双字节后跟一个换行：无效序列时解码器会把换行留给下一段，按换行切分仍一一对应
      bytes.push(lead, trail, 0x0a);
    }
  }
  const parts = decoder.decode(Buffer.from(bytes)).split('\n');
  for (let i = 0; i < pairs.length && i < parts.length; i += 1) {
    const ch = parts[i];
    if (ch.length === 1 && ch !== '\uFFFD' && !map.has(ch)) map.set(ch, Buffer.from(pairs[i]));
  }
  const euro = decoder.decode(Buffer.from([0x80]));
  if (euro.length === 1 && euro !== '\uFFFD' && !map.has(euro)) map.set(euro, Buffer.from([0x80]));
  gbkEncodeMap = map;
  return map;
}

function encodeGbk(text) {
  const map = getGbkEncodeMap();
  const out = [];
  for (const ch of String(text ?? '')) {
    const cp = ch.codePointAt(0);
    if (cp < 0x80) {
      out.push(Buffer.from([cp]));
      continue;
    }
    const enc = map.get(ch);
    if (!enc) return null;
    out.push(enc);
  }
  return Buffer.concat(out);
}

/**
 * 按指定编码把文本编成字节（不含 BOM）；有字符无法用该编码表示时返回 null
 */
export function encodeText(text, encoding) {
  const str = String(text ?? '');
  if (encoding === 'utf8') return Buffer.from(str, 'utf8');
  if (encoding === 'utf16le') return Buffer.from(str, 'utf16le');
  if (encoding === 'utf16be') return Buffer.from(str, 'utf16le').swap16();
  if (encoding === 'gbk') return encodeGbk(str);
  return null;
}

function decodeStrict(buf, encoding) {
  try {
    if (encoding === 'utf8') return strictDecoder('utf-8')?.decode(buf) ?? null;
    if (encoding === 'utf16le') return buf.length % 2 === 0 ? strictDecoder('utf-16le')?.decode(buf) ?? null : null;
    if (encoding === 'utf16be') return buf.length % 2 === 0 ? strictDecoder('utf-16be')?.decode(buf) ?? null : null;
    if (encoding === 'gbk') return strictDecoder('gbk')?.decode(buf) ?? null;
  } catch {
    return null;
  }
  return null;
}

function guessUtf16WithoutBom(buf) {
  if (buf.length < 4 || buf.length % 2 !== 0) return '';
  let evenZero = 0;
  let oddZero = 0;
  const pairs = buf.length / 2;
  for (let i = 0; i < buf.length; i += 2) {
    if (buf[i] === 0) evenZero += 1;
    if (buf[i + 1] === 0) oddZero += 1;
  }
  if (oddZero >= pairs * 0.3 && evenZero <= pairs * 0.05) return 'utf16le';
  if (evenZero >= pairs * 0.3 && oddZero <= pairs * 0.05) return 'utf16be';
  return '';
}

/**
 * 识别一段文件字节的编码并严格解码：返回 { ok, encoding, bom（BOM 字节，可能为空）, text } 或 { ok: false, reason }
 * 空文件按 UTF-8 无 BOM 处理
 */
export function decodeTextFile(buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (data.length === 0) return { ok: true, encoding: 'utf8', bom: Buffer.alloc(0), text: '' };
  if (data.length >= 4 && ((data[0] === 0xff && data[1] === 0xfe && data[2] === 0 && data[3] === 0) || (data[0] === 0 && data[1] === 0 && data[2] === 0xfe && data[3] === 0xff))) {
    return { ok: false, reason: 'utf32' };
  }
  const candidates = [];
  if (data.subarray(0, 3).equals(UTF8_BOM)) candidates.push({ encoding: 'utf8', bom: UTF8_BOM });
  else if (data.subarray(0, 2).equals(UTF16LE_BOM)) candidates.push({ encoding: 'utf16le', bom: UTF16LE_BOM });
  else if (data.subarray(0, 2).equals(UTF16BE_BOM)) candidates.push({ encoding: 'utf16be', bom: UTF16BE_BOM });
  else {
    const utf16 = guessUtf16WithoutBom(data);
    if (utf16) candidates.push({ encoding: utf16, bom: Buffer.alloc(0) });
    candidates.push({ encoding: 'utf8', bom: Buffer.alloc(0) }, { encoding: 'gbk', bom: Buffer.alloc(0) });
  }
  for (const c of candidates) {
    const body = data.subarray(c.bom.length);
    const text = decodeStrict(body, c.encoding);
    if (text === null) continue;
    if (c.encoding === 'gbk' || c.encoding === 'utf16le' || c.encoding === 'utf16be') {
      // 解码后能原样编码回去才算识别成功（GBK 解码器也接受 GB18030 四字节序列，这类文件无法按原编码追加）
      const back = encodeText(text, c.encoding);
      if (!back || !back.equals(body)) continue;
    }
    return { ok: true, encoding: c.encoding, bom: c.bom, text };
  }
  return { ok: false, reason: 'unknown_encoding' };
}

function newlineUnit(encoding, ch) {
  const code = ch === '\n' ? 0x0a : 0x0d;
  if (encoding === 'utf16le') return Buffer.from([code, 0x00]);
  if (encoding === 'utf16be') return Buffer.from([0x00, code]);
  return Buffer.from([code]);
}

/**
 * 按原编码在字节层面切行：返回 [{ start, contentEnd, end, text }]（start / end 为相对整份文件的字节位置，end 含换行；
 * 不含 BOM）。只用于已经 decodeTextFile 成功的文件
 */
export function splitLinesWithByteRanges(buf, decoded) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  const { encoding, bom } = decoded;
  const unit = encoding === 'utf16le' || encoding === 'utf16be' ? 2 : 1;
  const lf = newlineUnit(encoding, '\n');
  const cr = newlineUnit(encoding, '\r');
  const lines = [];
  let start = bom.length;
  let i = bom.length;
  while (i + unit <= data.length) {
    if (data.subarray(i, i + unit).equals(lf)) {
      let contentEnd = i;
      if (contentEnd - unit >= start && data.subarray(contentEnd - unit, contentEnd).equals(cr)) contentEnd -= unit;
      lines.push({ start, contentEnd, end: i + unit });
      start = i + unit;
    }
    i += unit;
  }
  if (start < data.length) lines.push({ start, contentEnd: data.length, end: data.length });
  for (const line of lines) {
    line.text = decodeStrict(data.subarray(line.start, line.contentEnd), encoding) ?? '';
  }
  return lines;
}

/**
 * 编码的展示名（面板与报错提示用）
 */
export function describeEncoding(decoded) {
  if (!decoded?.ok) return '无法识别的编码';
  const bom = decoded.bom && decoded.bom.length > 0 ? '（带 BOM）' : '';
  if (decoded.encoding === 'utf8') return `UTF-8${bom}`;
  if (decoded.encoding === 'utf16le') return `UTF-16 LE${bom}`;
  if (decoded.encoding === 'utf16be') return `UTF-16 BE${bom}`;
  if (decoded.encoding === 'gbk') return 'GBK';
  return decoded.encoding;
}
