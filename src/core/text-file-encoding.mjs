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

// 短标题里的外来词、动词和日常用语不能单独作强证据。与 GBK 读法比较时才把这类音节计入。
const KOREAN_TITLE_SYLLABLES = new Set(
  '각갔갖같객것겨격견곁곧골곱곳과괴굴궁극급길깃깅깊까께꼭꽃꿈꿉뀐끝낌날남납낮널넷녁놀누눈뉴느닌닐닫달당댑더덱델돈되두뒷듈득듣등따딸' +
  '또뜻락람랑랜런렉렌령론롬롭롯루룹르른름릴립링막많맑맞매맥맵머먹먼멈못물믹밀밋박밤방밴번벌벤벽볼봄북붙브빈빌빙빛빠삭산살새샘셋션속' +
  '손솔솟송쇼순숨숫슨슬습승쌍쓰씨아암앞애액앨앱약억얻얼엄없열온옴옵완울워월웨윈육으읽잇있잘잠재쟁적젯져족존좋즈직짐집짧찾채천첨첫쳐' +
  '추축취친칭칸캐커컬컴케쿠큰클키킬탕턴텍텐템툴튼틴팀팁팅페편펼평폰폴푸퓨픈플핑학핵햇향험헤혼홍활회획효휴흐흔히힌힘'
);

// 只需比较 GB2312 与韩文音节重合的部分。常用汉字取自项目说明、更新记录及源码中的中文，另含日常用字。
// 两边全是常用字时再核对相邻字组。这里只保留同样能读成两个常用韩文音节的高频组合或常用词。
// 固定字表，不在读取用户规则时访问语料或加载分词词典。
const GBK_TITLE_CHARS = new Set(
  '丁七三不且丢两个串临举久么乐九乱了二互交产京亮亲人仅今介仍从仓付代令们件价任份企会传估伴但低何你例供侧便促保倍倒候借假偏健偶储僵' +
  '充光克免兜入全八公六共关其具典兼内册冒冗军冰冲决况冷冻净减凑几凡凭出击函分切划列刚创初判别到刻前剖剥剪副劈力办功加动包化北匹区千' +
  '半单南卡即却卷厂历去参叉及反发取变叠口句另可号吃各合名后吗否吧含启呈告命和品哈哪唤嘛器囊回固国地场均坏坑块坚垂垫城基堆塞境壳处备' +
  '复多够大夹奇契女好如妈姑娘媒存孤安官定宝客家容宽密富察寸对导封将尔尝就尺尽局层居屏峰崩嵌巢工差己布带帮常幂幅干平年并广库底废度康' +
  '建开弃弟弱弹强归当录彩彻径待律得徽必忍忙快忽急恒恢恰悄患情感慢懒成戒或截戳户房扁才扑打扛扣扩扰批承技把抖抗抛抢护报披抵抽担拆拉拍' +
  '拒拟拦括拼拿持挂按挡挤挪捕换据捷掉排掘接控描插搬搭摩摸撑撤播操擎擦改攻放故敏救敛料斥断方旁旗既日旦旧明春普景暗暴曲更朋服期末本机' +
  '权李村杜杠来板极构林枚果架柄某染查标栏核根格框案档桥检棒棵概榜槛槽模横次欧歌此步歧残段毁母每毒比毫民气求汇汉池沉没法泛波洁洞活派' +
  '流浅测浑浪浮淀混清渐渡溃滑滚满滤漂漏激火灯灰灵点炼热焦然熔燃爆爱父爸片版牌牛狗独猜率环班理瓷男画界留略病登白百的皮监盖盘目盲看眠' +
  '矩短码破础确碍碑碰磁票禁离秋秒积称程稿空穿窗立竞端笔符第等答策签简管箭篇类粒粗精紧累纠红级纪纯纳经绑结绕绘给络绝继绿缓编缝缺美群' +
  '翻老考而耗聊联聚背胶能脉脑脚腐膨航舱节花若苹范草荐荣荷获菜落蒙蓝蔽藏蜂补表被裁裸裹覆见观规览觉角解触警计订认让记论访评词诚话该请' +
  '读调谱豁负败购贵费赋赖起超趋跑距跟跨路踩车轨轮软轻较辅辑边达迁过近返还进连迟迭迷迹逆递逗逻遍道避那邻部都配采里量金鉴钩钮铺链错锚' +
  '键镜长门闭间队防阶附际陈降除隆隔集雕零露静非靠面韩顶顿领频额风餐饭馈驱驳驾骨高黄默齐'
);
const GBK_TITLE_PAIRS = new Set([
  '且全 且单 且可 且抗 且按 且标 且距 令前 令标 令模 令里 价格 价模 价版 价目 价覆 传给 何内 何凭 何可 何模 例后 例如 促其',
  '免前 免单 免后 免覆 免规 全且 全包 全局 全归 全目 全策 全表 全角 全静 公开 其后 其固 具备 具栏 具里 内其 内刚 内单 内可',
  '内按 内滚 内版 内配 决策 凭记 切模 刚刚 刚开 前全 前内 前历 前可 前后 前快 前按 前没 前版 前登 前目 加后 加固 加给 包内',
  '包包 包废 单价 单内 单决 单屏 单标 单模 单记 单里 去历 变场 变技 叠加 可合 可归 可扩 可按 可撤 可标 可等 可见 可访 可配',
  '合标 合规 后可 后合 后必 后按 后标 后没 后目 后立 后覆 后过 哪里 器内 器单 器可 器按 器连 器配 场记 塞其 备凭 如何 如开',
  '家盲 尔开 局内 局广 局目 局记 局配 局静 屏切 屏后 屏器 废弃 康评 开单 开后 开器 开场 开官 开局 开过 开配 弃后 归前 归后',
  '归档 归纳 快乐 按内 按历 按合 按固 按归 按标 按模 按没 按父 按目 按角 按记 按过 救急 某切 标可 标必 标按 标模 标目 标脚',
  '标记 栏内 栏可 栏开 栏版 栏角 格单 格可 格按 框包 框快 档模 档记 概览 榜单 没变 没给 没记 泛泛 流表 混合 滚全 炼后 炼目',
  '炼规 炼过 父目 版前 版可 登记 目且 目内 目切 目前 目可 目开 目按 目标 目目 目策 目聚 目表 目规 目记 目连 目配 目里 盲目',
  '秒开 积滚 积累 立全 立开 立盲 立配 等价 等具 累加 累积 纳标 纳聚 给模 给父 绝覆 老版 聚合 背包 航栏 荐基 荐模 表内 表决',
  '表单 表格 表登 表里 见开 规格 规模 规登 览副 览器 角标 角配 记登 记目 记覆 记记 记过 记里 评价 败前 败后 败抛 败记 辑器',
  '辑等 辑记 辑采 过且 过前 过包 过单 过历 过可 过后 过按 过父 过记 配且 配全 配合 配器 配表 采积 采纳 里全 里前 里单 里可',
  '里合 里后 里哪 里某 里标 里没 里记 阿里 风格'
].join(' ').split(' '));

// 未收录的音节不等于乱码。按 Unicode NFD 拆为初声、中声、终声，用已有常用音节
// 核对相同声韵、声母与收音、韵母与收音的组合。只用于短标题的双解保护。
let koreanSpelling;
function koreanSyllableSupport(ch) {
  const [initial, vowel, final = ''] = ch.normalize('NFD');
  // 谚文的十个基本元音。复合元音不从其他音节类推。
  if (!/[ᅡᅣᅥᅧᅩᅭᅮᅲᅳᅵ]/u.test(vowel)) return 0;
  if (!koreanSpelling) {
    const inventory = new Set([...KOREAN_DOCUMENT_SYLLABLES, ...KOREAN_TITLE_SYLLABLES]);
    const bases = new Map();
    const consonants = new Set();
    const rhymes = new Set();
    const finals = new Set();
    for (const syllable of inventory) {
      const [i, v, f = ''] = syllable.normalize('NFD');
      bases.set(i + v, (bases.get(i + v) || 0) + 1);
      if (KOREAN_DOCUMENT_SYLLABLES.has(syllable)) consonants.add(i + f);
      rhymes.add(v + f);
      finals.add(f);
    }
    koreanSpelling = { inventory, bases, consonants, rhymes, finals };
  }
  const { inventory, bases, consonants, rhymes, finals } = koreanSpelling;
  if (!final) return consonants.has(initial) && rhymes.has(vowel) ? 1 : 0;
  if (!finals.has(final) || !inventory.has((initial + vowel).normalize('NFC'))) return 0;
  if (consonants.has(initial + final) && rhymes.has(vowel + final)) return 2;
  // 同一开音节已有至少三种收音变体，单独记为弱证据。
  return bases.get(initial + vowel) >= 4 ? 1 : 0;
}

let chineseSegmenter;
function chineseWordAcrossGap(runs, missing) {
  try {
    chineseSegmenter ??= new Intl.Segmenter('zh', { granularity: 'word' });
    for (const { start, word } of runs) {
      for (const { segment, index } of chineseSegmenter.segment(word)) {
        if (segment.length < 2) continue;
        // 只有同一个词跨过韩文读法中已知和未知音节的交界，才可佐证这处是中文。
        const at = start + index;
        for (let i = at + 1; i < at + segment.length; i += 1) {
          if (missing.has(i) !== missing.has(at)) return true;
        }
      }
    }
  } catch { /* 无分词能力时无法确认中文，保留原件 */ }
  return false;
}

function ambiguousShortTitle(text, kr, syllables, common, familiar) {
  let han = 0;
  let pairs = 0;
  let repeats = 0;
  let prev = '';
  let count = 0;
  const runs = [];
  for (const ch of text) {
    if (!isHanCodePoint(ch.codePointAt(0))) {
      prev = '';
      continue;
    }
    if (!prev) runs.push({ start: count, word: '' });
    runs.at(-1).word += ch;
    count += 1;
    if (GBK_TITLE_CHARS.has(ch)) han += 1;
    if (prev === ch) repeats += 1;
    else if (prev && GBK_TITLE_PAIRS.has(prev + ch)) pairs += 1;
    prev = ch;
  }
  // 两边都缺乏常用字时也要比较。计数持平且中文没有相邻搭配，不推定为 GBK。
  if (count !== syllables || familiar > han || (familiar === han && !pairs)) return true;
  // 两种读法均全是常用字时，单个偶合的词不足以确认中文。叠词还需有不同汉字组成的常用字组。
  const chinesePhrase = pairs >= 2 || (pairs > 0 && repeats >= 2);
  if (chinesePhrase) return false;
  if (familiar === syllables) return true;
  if (pairs && familiar < han && common !== syllables - 1) return false;

  const missing = new Set();
  let strong = 0;
  let weak = 0;
  let index = 0;
  for (const ch of kr) {
    if (ch < '가' || ch > '힣') continue;
    if (!KOREAN_DOCUMENT_SYLLABLES.has(ch) && !KOREAN_TITLE_SYLLABLES.has(ch)) {
      missing.add(index);
      const support = koreanSyllableSupport(ch);
      if (support === 2) strong += 1;
      else if (support === 1) weak += 1;
    }
    index += 1;
  }
  // 差一个字时核对未收录的音节。差多个字时，至少半数须已知，且缺口只能由强证据补齐。
  if (!strong && !weak) return false;
  if (han > familiar + 1 && (familiar * 2 < syllables || familiar + strong < han)) return false;
  return !chineseWordAcrossGap(runs, missing);
}

function looksLikeKorean(buf, gbk) {
  const kr = decodeStrict(buf, 'euc-kr');
  if (!kr || CONTROL_CHAR_RE.test(kr)) return false;
  let syllables = 0;
  let others = 0;
  let common = 0;
  let extra = 0;
  for (const ch of kr) {
    const cp = ch.codePointAt(0);
    if (cp < 0x80 || isFullwidthPunctuation(cp)) continue;
    if (cp < 0xac00 || cp > 0xd7a3) {
      others += 1;
      continue;
    }
    syllables += 1;
    if (KOREAN_DOCUMENT_SYLLABLES.has(ch)) common += 1;
    else if (KOREAN_TITLE_SYLLABLES.has(ch)) extra += 1;
  }
  if (syllables < 4 || syllables < others * 8) return false;
  if (syllables >= 12 || (syllables >= 6 && /[가-힣]\s+[가-힣]/.test(kr))) return true;
  // 保留高置信的韩文判据，剩余 4～11 音节纯韩文候选再比较两种读法。
  if (syllables < 6 ? common === syllables : common * 3 >= syllables * 2) return true;
  return others === 0 && ambiguousShortTitle(gbk, kr, syllables, common, common + extra);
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
  if (korean && han >= 4 && looksLikeKorean(buf, text)) return 'korean';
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
    const hint = { big5_or_sjis: 'Big5、Shift-JIS 或西欧 Latin-1', latin1: '西欧 Latin-1', korean: 'GBK 或韩文 EUC-KR', sjis_kanji: 'Shift-JIS' }[decoded.hint];
    return `无法确定的编码（可能是 ${hint || 'Shift-JIS 等'}）`;
  }
  const bom = decoded.bom && decoded.bom.length > 0 ? '（带 BOM）' : '';
  if (decoded.encoding === 'utf8') return `UTF-8${bom}`;
  if (decoded.encoding === 'utf16le') return `UTF-16 LE${bom}`;
  if (decoded.encoding === 'utf16be') return `UTF-16 BE${bom}`;
  if (decoded.encoding === 'gbk') return 'GBK';
  return decoded.encoding;
}
