/**
 * 天工（TianGong）文本文件编码识别与按原编码的增删行（用户手写的规则文件只追加或删除天工的那一行）
 * - 识别：UTF-8（含 BOM）、UTF-16 LE / BE（含 BOM；无 BOM 时按零字节分布判断，不含 ASCII 的中日文文本按解码结果判断）、GBK；
 *   严格解码，解不开的一律视为无法识别
 * - 无 BOM 的判定顺序：零字节分布像 UTF-16 → 严格 UTF-8 → 无 BOM 的 UTF-16（解码结果全是中日文文本常用字符）→ GBK
 *   （解码结果没有控制字符、以汉字为主）；又像 Shift-JIS、Big5、EUC-KR 或西欧编码时拒绝写入
 * - GBK 编码表按 Node 内置的 GBK 解码器反推（零第三方依赖）；解码后再编码回来必须与原字节完全一致，否则视为无法识别
 * - 增删行在字节层面完成：只追加或删除那一行的字节，文件其余字节（含 BOM、换行风格）保持不变
 */

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const UTF16LE_BOM = Buffer.from([0xff, 0xfe]);
const UTF16BE_BOM = Buffer.from([0xfe, 0xff]);
// 无 BOM、零字节分布又不像 UTF-16 时，按解码结果认 UTF-16 至少要有这么多个字符（太短的字节串随机落进常用区段的概率不可忽略）
const UTF16_TEXT_MIN_CHARS = 8;
const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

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
    if (encoding === 'shift_jis') return strictDecoder('shift_jis')?.decode(buf) ?? null;
    if (encoding === 'euc-kr') return strictDecoder('euc-kr')?.decode(buf) ?? null;
  } catch {
    return null;
  }
  return null;
}

/** 仅用于约定为 UTF-8 的文本。拒绝非法字节与 NUL（含无 BOM 的 UTF-16 ASCII 文本），不猜其他编码。 */
export function decodeUtf8Text(buf) {
  return buf.includes(0) ? null : decodeStrict(buf, 'utf8');
}

function isHanCodePoint(cp) {
  return (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0xf900 && cp <= 0xfaff);
}

function isKanaCodePoint(cp) {
  return cp >= 0x3041 && cp <= 0x30ff;
}

// 中日文行文里与汉字相伴的标点：CJK 标点、全角字符、常用标点（破折号、引号、省略号、间隔号等）
function isCjkPunctCodePoint(cp) {
  return (cp >= 0x3000 && cp <= 0x303f) || (cp >= 0xff00 && cp <= 0xffef) ||
    (cp >= 0x2010 && cp <= 0x2027) || (cp >= 0x2030 && cp <= 0x205e) || cp === 0x00b7;
}

// GBK 字符集里中文文档常用的符号：上面的标点之外，还有 Latin-1 符号、拼音字母、希腊与西里尔字母、数字形式、箭头、
// 数学与技术符号、带圈数字、制表符、几何图形、杂项符号、CJK 兼容字符与竖排标点
function isGbkDocumentSymbolCodePoint(cp) {
  return isCjkPunctCodePoint(cp) ||
    (cp >= 0x00a0 && cp <= 0x024f) || (cp >= 0x0370 && cp <= 0x04ff) || cp === 0x20ac ||
    (cp >= 0x2100 && cp <= 0x23ff) || (cp >= 0x2460 && cp <= 0x26ff) ||
    (cp >= 0x3200 && cp <= 0x33ff) || (cp >= 0xfe30 && cp <= 0xfe6f);
}

/**
 * 无 BOM、零字节分布又不像 UTF-16 的字节按 UTF-16 解码后是否像中日文文本：每个字符都落在中日文文本的常用区段
 * （制表换行与 ASCII 可打印字符、Latin-1 补充、常用标点、CJK 标点、假名、CJK 表意文字、全角字符），且汉字与假名过半。
 * 返回字符数（不像时返回 0）。GBK 常用汉字的字节两两拼成的 UTF-16 码元落在谚文、彝文与私用区，过不了这一关
 */
function utf16CjkTextLength(text) {
  if (typeof text !== 'string' || !text) return 0;
  let total = 0;
  let cjk = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    total += 1;
    if (isHanCodePoint(cp) || isKanaCodePoint(cp)) {
      cjk += 1;
      continue;
    }
    if (cp === 0x09 || cp === 0x0a || cp === 0x0d || (cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff)) continue;
    if (isCjkPunctCodePoint(cp)) continue;
    return 0;
  }
  return cjk * 2 > total ? total : 0;
}

/**
 * 按 GBK 解码的结果是否像中文文本（以汉字为主）：没有控制字符（制表、换行、回车除外），没有 GBK 用户自定义区
 * （私用区）的字符；有汉字时，汉字不少于中文文档常用符号之外的其他非 ASCII 字符；没有汉字时，非 ASCII 字符须全是
 * 中文文档常用符号（如只用了顿号、制表符的说明）。无 BOM 的 UTF-16 文本误按 GBK 解码时常夹着控制字符
 */
function looksLikeGbkChineseText(text) {
  if (typeof text !== 'string' || CONTROL_CHAR_RE.test(text)) return false;
  let han = 0;
  let symbols = 0;
  let other = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp < 0x80) continue;
    if (cp >= 0xe000 && cp <= 0xf8ff) return false;
    if (isHanCodePoint(cp)) han += 1;
    else if (isGbkDocumentSymbolCodePoint(cp)) symbols += 1;
    else other += 1;
  }
  return han > 0 ? han >= other : other === 0 && symbols > 0;
}

/**
 * 同一份字节按 Shift-JIS 严格解码是否也像日文：全角假名不少于半角片假名，或只有汉字、全角标点与 ASCII。
 * 只用来认出歧义（天工不支持按 Shift-JIS 写入）：GBK 常用汉字的字节在 Shift-JIS 里多半落在半角片假名区，
 * 严格解码成功本身不能说明是日文
 */
function shiftJisAmbiguity(buf) {
  const text = decodeStrict(buf, 'shift_jis');
  if (text === null || CONTROL_CHAR_RE.test(text)) return '';
  let fullKana = 0;
  let halfKana = 0;
  let kanji = 0;
  let other = false;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (isKanaCodePoint(cp)) fullKana += 1;
    else if (cp >= 0xff61 && cp <= 0xff9f) halfKana += 1;
    else if (isHanCodePoint(cp)) kanji += 1;
    else if (cp >= 0x80 && !isFullwidthPunctuation(cp)) other = true;
  }
  if (fullKana > 0 && fullKana >= halfKana) return 'sjis';
  return kanji >= 2 && !other && !fullKana && !halfKana ? 'sjis_kanji' : '';
}

function isFullwidthPunctuation(cp) {
  return (cp >= 0x3000 && cp <= 0x303f) || (cp >= 0xff01 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffef);
}

// 通用词、助词、技术文档常用字的音节集合。仅用于判断短标题双解时是否应拒写。
// 不能只数谚文或看有无收音，例如 GBK「技能目录」「个人环境笔记」也能解出形似韩文的短串。
const KOREAN_DOCUMENT_SYLLABLES = new Set(
  '가간갈감값강개거건검게결경계고공관광교구국권규그근글금기긴나내너네년녕노는늘능니다단답대데도동된드들디때' +
  '라래램량러레려력련로록료류를리림마만말메면명모목무문미민바반받발배백버법베변별보복본부분불블비' +
  '사상색생서석선설성세소수술스시식신실심안않알야어언업에엔여역연영예오외요용우운움원웹위유은을음응의이인일임입' +
  '자작장저전절점접정제젝조종주준줄중증지진질차참책처청체초최출측치칙침코크타태터테토통트파판패포표품프피필하한할함합항해행허현형호화확환후'
);

function looksLikeKorean(buf) {
  const kr = decodeStrict(buf, 'euc-kr');
  if (!kr || CONTROL_CHAR_RE.test(kr)) return false;
  let syllables = 0;
  let others = 0;
  let common = 0;
  for (const ch of kr) {
    const cp = ch.codePointAt(0);
    if (cp < 0x80 || isFullwidthPunctuation(cp)) continue;
    if (cp < 0xac00 || cp > 0xd7a3) {
      others += 1;
      continue;
    }
    syllables += 1;
    if (KOREAN_DOCUMENT_SYLLABLES.has(ch)) common += 1;
  }
  if (syllables < 4 || syllables < others * 8) return false;
  if (syllables >= 12 || (syllables >= 6 && /[가-힣]\s+[가-힣]/.test(kr))) return true;
  // 短标题没有空格也可能是韩文。四五个音节须全部常用，六个起至少三分之二。
  return syllables < 6 ? common === syllables : common * 3 >= syllables * 2;
}

/** GBK 严格往返成功后再核对双字节：Big5 低尾字节、西欧重音字母接 ASCII 等会集中落在 GB2312 区外。 */
function gbkAmbiguity(buf, text) {
  let count = 0;
  let outside = 0;
  let han = 0;
  let korean = true;
  for (let i = 0; i < buf.length; i += 1) {
    const lead = buf[i];
    if (lead < 0x80) continue;
    const trail = lead === 0x80 ? -1 : buf[++i];
    count += 1;
    if (lead < 0xa1 || lead > 0xf7 || trail < 0xa1 || trail > 0xfe) outside += 1;
    if (trail < 0 || (lead >= 0xa1 && lead <= 0xa9)) continue;
    han += 1;
    if (lead < 0xb0 || lead > 0xc8) korean = false;
  }
  if (outside > 0) {
    const runs = text.matchAll(/[^\x00-\x7f]+/g);
    let glued = true;
    for (const { 0: run, index } of runs) {
      if (run.length > 2 || !/[a-z]/i.test(text[index - 1] || '') || !/[a-z]/i.test(text[index + run.length] || '')) {
        glued = false;
        break;
      }
    }
    if (glued) return 'latin1';
    if (count <= 3 ? outside * 2 >= count : outside >= 2 && outside * 4 >= count) return 'big5_or_sjis';
  }
  // EUC-KR 韩文音节恰落在 GB2312 一级汉字区前半。
  if (korean && han >= 4 && looksLikeKorean(buf)) return 'korean';
  return '';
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
 * reason：utf32（不支持）、ambiguous_encoding（同一份字节可按多种编码读成像样的文本，如 Shift-JIS 日文与 GBK）、
 * unknown_encoding（都解不开或解出来不像文本）。空文件按 UTF-8 无 BOM 处理
 */
export function decodeTextFile(buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (data.length === 0) return { ok: true, encoding: 'utf8', bom: Buffer.alloc(0), text: '' };
  if (data.length >= 4 && ((data[0] === 0xff && data[1] === 0xfe && data[2] === 0 && data[3] === 0) || (data[0] === 0 && data[1] === 0 && data[2] === 0xfe && data[3] === 0xff))) {
    return { ok: false, reason: 'utf32' };
  }
  const withBom = data.subarray(0, 3).equals(UTF8_BOM)
    ? { encoding: 'utf8', bom: UTF8_BOM }
    : data.subarray(0, 2).equals(UTF16LE_BOM)
      ? { encoding: 'utf16le', bom: UTF16LE_BOM }
      : data.subarray(0, 2).equals(UTF16BE_BOM) ? { encoding: 'utf16be', bom: UTF16BE_BOM } : null;
  if (withBom) {
    const accepted = acceptCandidate(data, withBom.encoding, withBom.bom);
    return accepted || { ok: false, reason: 'unknown_encoding' };
  }
  const none = Buffer.alloc(0);
  // 1. 零字节分布像 UTF-16（ASCII 为主的 UTF-16 文本）
  const zeroGuess = guessUtf16WithoutBom(data);
  if (zeroGuess) {
    const accepted = acceptCandidate(data, zeroGuess, none);
    if (accepted) return accepted;
  }
  // 2. 严格 UTF-8
  const utf8 = acceptCandidate(data, 'utf8', none);
  if (utf8) return utf8;
  // 3. 无 BOM 的 UTF-16（不含 ASCII 的中日文文本没有零字节）优先于 GBK；4. GBK 只认解码结果像中文的。
  //    同一份字节按 Shift-JIS 也像日文、或两种 UTF-16 字节序都像、或太短而 UTF-16 与 GBK 都像时有歧义：一律拒绝，只给手工说明
  const sjis = shiftJisAmbiguity(data);
  const utf16 = ['utf16le', 'utf16be']
    .map((encoding) => ({ encoding, chars: utf16CjkTextLength(decodeStrict(data, encoding)) }))
    .filter((c) => c.chars > 0);
  if (utf16.length > 1 || (utf16.length === 1 && sjis)) return { ok: false, reason: 'ambiguous_encoding', hint: sjis };
  if (utf16.length === 1 && utf16[0].chars >= UTF16_TEXT_MIN_CHARS) {
    const accepted = acceptCandidate(data, utf16[0].encoding, none);
    if (accepted) return accepted;
  }
  const gbk = acceptCandidate(data, 'gbk', none);
  if (gbk && looksLikeGbkChineseText(gbk.text)) {
    const hint = sjis || gbkAmbiguity(data, gbk.text);
    return hint || utf16.length > 0 ? { ok: false, reason: 'ambiguous_encoding', hint } : gbk;
  }
  return { ok: false, reason: sjis === 'sjis' || utf16.length > 0 ? 'ambiguous_encoding' : 'unknown_encoding' };
}

/**
 * 按指定编码严格解码；UTF-16 与 GBK 要求解码后能原样编码回去（GBK 解码器也接受 GB18030 四字节序列，这类文件无法按原编码追加）
 */
function acceptCandidate(data, encoding, bom) {
  const body = data.subarray(bom.length);
  const text = decodeStrict(body, encoding);
  if (text === null) return null;
  if (encoding === 'gbk' || encoding === 'utf16le' || encoding === 'utf16be') {
    const back = encodeText(text, encoding);
    if (!back || !back.equals(body)) return null;
  }
  return { ok: true, encoding, bom, text };
}

function newlineUnit(encoding, ch) {
  const code = ch === '\n' ? 0x0a : 0x0d;
  if (encoding === 'utf16le') return Buffer.from([code, 0x00]);
  if (encoding === 'utf16be') return Buffer.from([0x00, code]);
  return Buffer.from([code]);
}

/** 沿用第一行的行尾。新文件与单行文件使用 LF。 */
export function textEol(text) {
  return /\r\n?|\n/.exec(text)?.[0] || '\n';
}

/** 追加一行，只生成需要追加的字节。保留补过的换行标记供撤销使用。 */
export function encodeAppendedLine(decoded, line) {
  const text = decoded?.text || '';
  const eol = textEol(text);
  const addedLeadingEol = text.length > 0 && !/[\r\n]$/.test(text);
  const appended = encodeText(`${addedLeadingEol ? eol : ''}${line}${eol}`, decoded?.encoding || 'utf8');
  return { appended, addedLeadingEol, eol };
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
    const ch = data.subarray(i, i + unit);
    if (ch.equals(lf) || ch.equals(cr)) {
      const contentEnd = i;
      if (ch.equals(cr) && data.subarray(i + unit, i + 2 * unit).equals(lf)) i += unit;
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
  if (!decoded?.ok) {
    if (decoded?.reason !== 'ambiguous_encoding') return '无法识别的编码';
    const hint = { big5_or_sjis: 'Big5、Shift-JIS 或西欧 Latin-1', latin1: '西欧 Latin-1', korean: '韩文 EUC-KR', sjis_kanji: 'Shift-JIS' }[decoded.hint];
    return `无法确定的编码（可能是 ${hint || 'Shift-JIS 等'}）`;
  }
  const bom = decoded.bom && decoded.bom.length > 0 ? '（带 BOM）' : '';
  if (decoded.encoding === 'utf8') return `UTF-8${bom}`;
  if (decoded.encoding === 'utf16le') return `UTF-16 LE${bom}`;
  if (decoded.encoding === 'utf16be') return `UTF-16 BE${bom}`;
  if (decoded.encoding === 'gbk') return 'GBK';
  return decoded.encoding;
}
