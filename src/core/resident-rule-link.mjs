/**
 * 天工（TianGong）常驻规则接入（§2.4 AG 规则列、§6.5、§11）
 * - 天工学到的常驻规则写在 <天工目录>/rules/global.md，经一次性引用接入宿主（AG）的用户级规则 <AG 配置目录>/AGENTS.md
 * - 接入：经用户确认后在用户级规则末尾追加一行引用（global.md 不存在时创建）；撤销：只删除整行就是这条引用的行，
 *   不改用户手写的其他内容；引用夹在其他文字里的行不动，提示手工处理
 * - 是否已接入以读到的规则文件内容为准（手工加的引用同样识别），引用写法支持 ~、file:// 与绝对路径
 * - 写入时机：引用或被引用文件一改，所有运行中会话下一轮整段缓存失效（W0 第 3 项），默认排队到「没有热缓存」时写，
 *   写入前一刻重新判定；也可选择立即写入
 * - 按原编码读写（UTF-8 含 BOM、UTF-16 LE / BE、GBK）：只追加或删除那一行的字节，其余字节与换行风格不变；编码无法识别时拒绝写入；
 *   新建文件 UTF-8 无 BOM；规则文件是符号链接（含链接链、悬空链接）时读写都作用在最终目标上，链接本身保留；
 *   零第三方运行时依赖，全链路 Fail-Open
 */

import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync, readFileSyncWithRetry, withFileLockSync } from './atomic-fs.mjs';
import { requireCredentialFree } from './checked-json.mjs';
import { evaluateHostCacheState } from './host-cache-state.mjs';
import { resolveHostConfigRoot } from './prefix-fingerprint.mjs';
import { resolveRuleReference, residentPathKey } from './resident-rules.mjs';
import { decodeTextFile, describeEncoding, encodeAppendedLine, encodeText, splitLinesWithByteRanges } from './text-file-encoding.mjs';
import { assertManagedFile, readManagedRecord, resolveTiangongHomeForData, unsafeMemoryPath } from './tiangong-home.mjs';

export const TIANGONG_RULES_REL = 'rules/global.md';
export const RESIDENT_RULE_TITLE = '天工常驻规则';
const REFERENCE_RE = /@\[[^\]\r\n]*\]\(([^)\r\n]+)\)/g;
const MAX_RULE_FILE_BYTES = 1024 * 1024;
const MAX_LINK_HOPS = 32;
const STATE_VERSION = 1;

const DEFAULT_GLOBAL_RULES = [
  `# ${RESIDENT_RULE_TITLE}`,
  '',
  '<!-- 由天工维护：升到常驻档（T4）的跨项目经验经审批后写在这里，你手写的规则请放在宿主自己的规则文件里。 -->',
  ''
].join('\n');

function nowOf(now) {
  const n = Number(now);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : Date.now();
}

function homeOf(opts = {}) {
  return opts.tiangongHome ? resolve(opts.tiangongHome) : resolveTiangongHomeForData(opts.dataDir);
}

export function getTiangongRulesPath(opts) {
  return join(homeOf(opts), ...TIANGONG_RULES_REL.split('/'));
}

export function getHostUserRulesPath({ appDataDir, configRoot } = {}) {
  return join(resolveHostConfigRoot({ appDataDir, configRoot }), 'AGENTS.md');
}

function getStatePath(opts) {
  return join(homeOf(opts), 'state', 'resident-rules.json');
}

function readState(opts) {
  try {
    const p = getStatePath(opts);
    if (!existsSync(p)) return { version: STATE_VERSION, pending: null, lastAction: null, connectInfo: null };
    const parsed = readManagedRecord(homeOf(opts), p).value;
    return {
      version: STATE_VERSION,
      pending: parsed?.pending && typeof parsed.pending === 'object' ? parsed.pending : null,
      lastAction: parsed?.lastAction && typeof parsed.lastAction === 'object' ? parsed.lastAction : null,
      connectInfo: parsed?.connectInfo && typeof parsed.connectInfo === 'object' ? parsed.connectInfo : null
    };
  } catch {
    return { version: STATE_VERSION, pending: null, lastAction: null, connectInfo: null };
  }
}

function writeState(state, opts) {
  try {
    readManagedRecord(homeOf(opts), getStatePath(opts)).write({ ...state, version: STATE_VERSION });
    return true;
  } catch {
    return false;
  }
}

/**
 * 读取宿主规则文件：按原编码严格解码（UTF-8 含 BOM、UTF-16 LE / BE、GBK）。
 * 返回 { exists, buf, decoded, text }；不是普通文件或超过 1MB 时 text 为 null；编码无法识别时 decoded.ok 为 false、text 为 null
 */
export function readRuleFile(filePath, maxBytes = MAX_RULE_FILE_BYTES) {
  try {
    const st = statSync(filePath, { throwIfNoEntry: false });
    if (!st) return { exists: false, buf: null, decoded: null, text: '' };
    if (!st.isFile() || st.size > maxBytes) return { exists: true, buf: null, decoded: null, text: null };
    const buf = readFileSync(filePath);
    const decoded = decodeTextFile(buf);
    return { exists: true, buf, decoded, text: decoded.ok ? decoded.text : null };
  } catch {
    return { exists: true, buf: null, decoded: null, text: null };
  }
}

function pathInsideOrEqual(base, target) {
  const b = residentPathKey(base);
  const t = residentPathKey(target);
  return Boolean(b) && (t === b || t.startsWith(`${b.replace(/\/$/, '')}/`));
}

// 网络共享与设备命名空间（\\服务器\共享、\\?\、\\.\）以及 POSIX 的设备与内核伪文件系统
function isNetworkOrDevicePath(p) {
  const s = String(p || '');
  if (/^[\\/]{2}/.test(s)) return true;
  return process.platform !== 'win32' && /^\/(?:dev|proc|sys)(?:\/|$)/.test(s);
}

function realpathOrResolve(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/**
 * 规则文件的实际读写位置（先 lstat，不跟随链接）：
 * - 不是符号链接：就是规则文件本身（不存在时接入在原处创建）
 * - 是符号链接（含链接链、悬空链接）：逐级读链接解析到最终目标，读写与撤销都作用在最终目标上，绝不把链接替换成普通文件；
 *   最终目标不存在时在目标处创建。以下情况拒绝并提示手工处理：目标所在目录不存在（不替用户建目录）；目标落在天工目录里
 *   （常驻规则会引用它自己）；链接指向网络共享或设备路径（不跟随访问，网络断开时会长时间卡住）；链接成环或层数过多；读不到链接
 * 返回 { path, link: { target, dangling } | null, blocked: { reason, target } | null }
 */
export function resolveRuleFileTarget(filePath, opts = {}) {
  const start = resolve(filePath);
  let cur = start;
  for (let hops = 0; ; hops += 1) {
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      const missing = err?.code === 'ENOENT' || err?.code === 'ENOTDIR';
      // 规则文件本身读不到时交给 readRuleFile 按原有口径处理（不存在即创建、读失败即拒绝）
      if (cur === start) return { path: start, link: null, blocked: null };
      if (!missing) return { path: cur, link: { target: cur, dangling: true }, blocked: { reason: 'unreadable', target: cur } };
      return checkLinkTarget(cur, true, opts);
    }
    if (!st.isSymbolicLink()) {
      const result = cur === start ? { path: start, link: null, blocked: null } : checkLinkTarget(cur, false, opts);
      if (!result.blocked && st.isFile() && st.nlink > 1) result.blocked = { reason: 'hardlink', target: cur };
      return result;
    }
    if (hops >= MAX_LINK_HOPS) return { path: cur, link: { target: cur, dangling: false }, blocked: { reason: 'loop', target: cur } };
    let next;
    try {
      next = String(readlinkSync(cur));
    } catch {
      return { path: cur, link: { target: cur, dangling: false }, blocked: { reason: 'unreadable', target: cur } };
    }
    const resolved = resolve(dirname(cur), next);
    if (isNetworkOrDevicePath(next) || isNetworkOrDevicePath(resolved)) {
      return { path: resolved, link: { target: next, dangling: false }, blocked: { reason: 'out_of_range', target: next } };
    }
    cur = resolved;
  }
}

function checkLinkTarget(target, dangling, opts) {
  const link = { target, dangling };
  let realDir = '';
  try {
    realDir = realpathSync(dirname(target));
    if (!statSync(realDir).isDirectory()) throw new Error('not a directory');
  } catch {
    return { path: target, link, blocked: { reason: 'dir_missing', target } };
  }
  const realTarget = join(realDir, basename(target));
  if (isNetworkOrDevicePath(realTarget)) return { path: target, link, blocked: { reason: 'out_of_range', target } };
  const home = homeOf(opts);
  if (pathInsideOrEqual(home, realTarget) || pathInsideOrEqual(realpathOrResolve(home), realTarget) || pathInsideOrEqual(home, target)) {
    return { path: target, link, blocked: { reason: 'inside_tiangong_home', target } };
  }
  return { path: target, link, blocked: null };
}

// 悬空链接的目标确定不存在（目标目录不存在，或要新建的目标落在天工目录里）：撤销时视为未接入
function danglingWithoutTarget(target) {
  return Boolean(target.link?.dangling) && (target.blocked?.reason === 'dir_missing' || target.blocked?.reason === 'inside_tiangong_home');
}

function linkBlockedResult(target, verb) {
  const t = target.blocked?.target || target.path;
  const messages = {
    hardlink: '宿主用户级规则有多个硬链接，自动改写会切断链接。请手工在规则文件中加入或删除引用行。',
    dir_missing: `宿主用户级规则文件是指向 ${t} 的符号链接，目标所在的目录不存在；天工不替换这个链接，也不替你创建目录，未${verb}。请先建好该目录或改正链接后重试，也可以手工在目标文件末尾加入引用行`,
    inside_tiangong_home: `宿主用户级规则文件是指向 ${t} 的符号链接，目标在天工目录里（接入后天工常驻规则会引用它自己），未${verb}；请把链接改指向你自己的规则文件`,
    out_of_range: `宿主用户级规则文件是指向 ${t} 的符号链接，目标是网络共享或设备路径，天工不跟随这类链接读写（网络断开时会长时间卡住），未${verb}；请手工在目标文件末尾加入或删除引用行`,
    loop: `宿主用户级规则文件是符号链接，但链接成环或层数过多，找不到实际的文件，未${verb}；请改正链接`,
    unreadable: `读不到宿主用户级规则文件链接的目标 ${t}，未${verb}；请检查链接与权限`
  };
  const reason = target.blocked?.reason || 'unreadable';
  return { ok: false, code: 'RULES_LINK_UNSUPPORTED', reason, linkTarget: t, message: messages[reason] || messages.unreadable };
}

function unreadableResult(file, verb) {
  if (file.decoded && !file.decoded.ok) {
    return {
      ok: false,
      code: 'RULES_ENCODING_UNSUPPORTED',
      ...(file.decoded.reason ? { reason: file.decoded.reason } : {}),
      message: file.decoded.reason === 'ambiguous_encoding'
        ? `宿主用户级规则文件使用${describeEncoding(file.decoded)}，未${verb}。请手工在文件末尾加入或删除引用行，或把文件另存为 UTF-8 后重试`
        : `宿主用户级规则文件的编码无法识别（支持 UTF-8、UTF-16、GBK），天工不改写这个文件，未${verb}；请手工在文件末尾加入或删除引用行`
    };
  }
  return { ok: false, code: 'RULES_UNREADABLE', message: `宿主用户级规则文件不是普通文件或超过 1MB，未${verb}` };
}

/**
 * 写进规则的引用路径：天工目录在默认位置时写 ~/.tiangong/rules/global.md，否则写绝对路径（正斜杠）
 */
export function buildReferenceTarget(globalPath) {
  const abs = resolve(globalPath).replace(/\\/g, '/');
  const home = resolve(homedir()).replace(/\\/g, '/');
  const lowerAbs = process.platform === 'win32' ? abs.toLowerCase() : abs;
  const lowerHome = process.platform === 'win32' ? home.toLowerCase() : home;
  if (lowerAbs.startsWith(`${lowerHome}/`)) return `~${abs.slice(home.length)}`;
  return abs;
}

export function buildReferenceLine(globalPath) {
  return `@[${RESIDENT_RULE_TITLE}](${buildReferenceTarget(globalPath)})`;
}

/**
 * 在规则正文里找指向 global.md 的引用：返回 { referenced, lines: [行号], inlineOnly }
 * lines 为整行就是这条引用的行（撤销时只删这些行）；inlineOnly 表示引用只出现在含其他文字的行里
 */
export function findResidentRuleReferences(text, { rulesFilePath, globalPath }) {
  const lines = String(text ?? '').split(/\r\n?|\n/);
  return findReferencesInLines(lines, { rulesFilePath, globalPath });
}

function findReferencesInLines(lines, { rulesFilePath, globalPath }) {
  const target = residentPathKey(globalPath);
  const baseDir = dirname(rulesFilePath);
  const whole = [];
  let inline = false;
  lines.forEach((line, idx) => {
    for (const m of String(line).matchAll(REFERENCE_RE)) {
      if (residentPathKey(resolveRuleReference(m[1], baseDir)) !== target) continue;
      if (String(line).trim() === m[0]) whole.push(idx);
      else inline = true;
    }
  });
  return { referenced: whole.length > 0 || inline, lines: whole, inlineOnly: whole.length === 0 && inline };
}

/**
 * 接入状态（以读到的规则文件内容为准）；规则文件是符号链接时读链接的最终目标，rulesFileLink 记目标与是否悬空，
 * linkBlocked 记目标写不了的原因（面板据此不提供接入与撤销，只给手工说明）
 */
export function getResidentRuleStatus(opts = {}) {
  const rulesFilePath = getHostUserRulesPath(opts);
  const globalPath = getTiangongRulesPath(opts);
  const target = resolveRuleFileTarget(rulesFilePath, opts);
  const file = target.blocked && target.blocked.reason !== 'hardlink'
    ? { exists: false, buf: null, decoded: null, text: '' } : readRuleFile(target.path);
  const refs = file.text === null ? { referenced: false, lines: [], inlineOnly: false } : findResidentRuleReferences(file.text, { rulesFilePath, globalPath });
  const state = readState(opts);
  let globalBytes = 0;
  try {
    globalBytes = statSync(globalPath, { throwIfNoEntry: false })?.size || 0;
  } catch {
    globalBytes = 0;
  }
  return {
    host: 'antigravity',
    rulesFilePath,
    rulesFileExists: file.exists,
    rulesFileReadable: file.text !== null,
    rulesFileEncoding: file.decoded ? describeEncoding(file.decoded) : (file.exists ? '' : 'UTF-8'),
    encodingSupported: !file.decoded || file.decoded.ok,
    rulesFileLink: target.link ? { target: target.link.target, dangling: target.link.dangling } : null,
    writeTarget: target.path,
    linkBlocked: target.blocked ? { reason: target.blocked.reason, message: linkBlockedResult(target, '接入').message } : null,
    globalPath,
    globalExists: existsSync(globalPath),
    globalBytes,
    referenceLine: buildReferenceLine(globalPath),
    connected: refs.referenced,
    inlineOnly: refs.inlineOnly,
    referenceCount: refs.lines.length,
    pending: state.pending,
    lastAction: state.lastAction
  };
}

function ensureGlobalRulesFile(globalPath) {
  assertManagedFile(dirname(dirname(globalPath)), globalPath);
  if (existsSync(globalPath)) return false;
  atomicWriteFileSync(globalPath, DEFAULT_GLOBAL_RULES, { beforeReplace() {
    assertManagedFile(dirname(dirname(globalPath)), globalPath);
    if (existsSync(globalPath)) throw new Error('常驻规则已变化，已保留原件');
  } });
  return true;
}

function replaceRuleBytes(opts, path, original, bytes) {
  const check = () => {
    const target = resolveRuleFileTarget(getHostUserRulesPath(opts), opts);
    if (target.blocked || target.path !== path || unsafeMemoryPath(path)) throw new Error('规则写入目标已变化');
    const latest = readFileSyncWithRetry(path, { encoding: null });
    if (original ? !latest?.equals(original) : latest) throw new Error('规则内容已变化，已保留原件');
  };
  check();
  atomicWriteFileSync(path, bytes, { beforeReplace: check });
}

/**
 * 接入：只在文件末尾按原编码追加这一行的字节（原文件没有结尾换行时先补一个换行，并在状态里记下，撤销时一并去掉）；
 * 规则文件不存在时新建 UTF-8 无 BOM 文件（是悬空符号链接时在链接目标处新建）；编码无法识别、引用行里有该编码表示不了的
 * 字符、或链接目标写不了时拒绝写入
 */
function applyConnect(opts, nowMs) {
  const rulesFilePath = getHostUserRulesPath(opts);
  const globalPath = getTiangongRulesPath(opts);
  return withFileLockSync(`${getStatePath(opts)}.lock`, () => {
    const target = resolveRuleFileTarget(rulesFilePath, opts);
    if (target.blocked) return linkBlockedResult(target, '写入');
    const writePath = target.path;
    const linkInfo = target.link ? { linkTarget: writePath } : {};
    const file = readRuleFile(writePath);
    if (file.text === null) return unreadableResult(file, '写入');
    requireCredentialFree(file.text);
    const refs = findResidentRuleReferences(file.text, { rulesFilePath, globalPath });
    if (refs.referenced) {
      const createdGlobal = ensureGlobalRulesFile(globalPath);
      return { ok: true, changed: false, alreadyConnected: true, createdGlobal, rulesFilePath, globalPath, ...linkInfo };
    }
    const line = buildReferenceLine(globalPath);
    if (!file.exists) {
      const createdGlobal = ensureGlobalRulesFile(globalPath);
      replaceRuleBytes(opts, writePath, null, line + '\n');
      const state = readState(opts);
      state.connectInfo = { rulesFilePath, writeTarget: writePath, addedLeadingEol: false, eol: '\n', encoding: 'utf8', at: nowMs };
      if (!writeState(state, opts)) throw new Error('引用已追加，接入状态未能保存，请检查');
      return { ok: true, changed: true, createdRulesFile: true, createdGlobal, rulesFilePath, globalPath, encoding: 'UTF-8', ...linkInfo };
    }
    const { eol, addedLeadingEol, appended } = encodeAppendedLine(file.decoded, line);
    if (!appended) {
      return {
        ok: false,
        code: 'RULES_ENCODING_UNSUPPORTED',
        message: `引用行里有 ${describeEncoding(file.decoded)} 表示不了的字符，天工不改写这个文件；请手工在末尾加入引用行`
      };
    }
    const createdGlobal = ensureGlobalRulesFile(globalPath);
    replaceRuleBytes(opts, writePath, file.buf, Buffer.concat([file.buf, appended]));
    const state = readState(opts);
    state.connectInfo = { rulesFilePath, writeTarget: writePath, addedLeadingEol, eol, encoding: file.decoded.encoding, at: nowMs };
    if (!writeState(state, opts)) throw new Error('引用已追加，接入状态未能保存，请检查');
    return { ok: true, changed: true, createdRulesFile: false, createdGlobal, rulesFilePath, globalPath, encoding: describeEncoding(file.decoded), ...linkInfo };
  }, { timeoutMs: 5000, staleMs: 60 * 1000 });
}

/**
 * 撤销：按原编码在字节层面删除整行就是这条引用的行，其余字节不变；接入时补过结尾换行、且引用行仍是最后一行时一并去掉那个换行。
 * 规则文件是符号链接时同样作用在链接的最终目标上（悬空链接的目标不存在即视为未接入）
 */
function applyDisconnect(opts) {
  const rulesFilePath = getHostUserRulesPath(opts);
  const globalPath = getTiangongRulesPath(opts);
  return withFileLockSync(`${getStatePath(opts)}.lock`, () => {
    const target = resolveRuleFileTarget(rulesFilePath, opts);
    if (target.blocked) {
      return danglingWithoutTarget(target)
        ? { ok: true, changed: false, alreadyDisconnected: true, rulesFilePath }
        : linkBlockedResult(target, '修改');
    }
    const writePath = target.path;
    const file = readRuleFile(writePath);
    if (!file.exists) return { ok: true, changed: false, alreadyDisconnected: true, rulesFilePath };
    if (file.text === null) return unreadableResult(file, '修改');
    requireCredentialFree(file.text);
    const lines = splitLinesWithByteRanges(file.buf, file.decoded);
    const refs = findReferencesInLines(lines.map((l) => l.text), { rulesFilePath, globalPath });
    if (refs.lines.length === 0) {
      return refs.inlineOnly
        ? { ok: false, code: 'INLINE_REFERENCE', message: '引用写在其他文字中间，天工不改动这一行，请手工删除' }
        : { ok: true, changed: false, alreadyDisconnected: true, rulesFilePath };
    }
    const drop = new Set(refs.lines);
    const kept = [file.buf.subarray(0, file.decoded.bom.length)];
    lines.forEach((l, idx) => {
      if (!drop.has(idx)) kept.push(file.buf.subarray(l.start, l.end));
    });
    let next = Buffer.concat(kept);
    const state = readState(opts);
    const info = state.connectInfo;
    const removedLast = drop.has(lines.length - 1);
    if (info?.addedLeadingEol && removedLast && info.rulesFilePath && residentPathKey(info.rulesFilePath) === residentPathKey(rulesFilePath)) {
      const eolBytes = encodeText(['\r', '\r\n'].includes(info.eol) ? info.eol : '\n', file.decoded.encoding);
      if (eolBytes && next.length - file.decoded.bom.length >= eolBytes.length && next.subarray(next.length - eolBytes.length).equals(eolBytes)) {
        next = next.subarray(0, next.length - eolBytes.length);
      }
    }
    replaceRuleBytes(opts, writePath, file.buf, next);
    state.connectInfo = null;
    if (!writeState(state, opts)) throw new Error('引用已删除，撤销状态未能保存，请检查');
    return { ok: true, changed: true, removedLines: refs.lines.length, rulesFilePath, encoding: describeEncoding(file.decoded), ...(target.link ? { linkTarget: writePath } : {}) };
  }, { timeoutMs: 5000, staleMs: 60 * 1000 });
}

/**
 * 写入前检查（排队前先确认能写，避免排队后才发现编码无法识别或链接目标写不了）；撤销遇到悬空链接时照常走到撤销（视为未接入）
 */
function precheckRuleFile(opts, action) {
  const target = resolveRuleFileTarget(getHostUserRulesPath(opts), opts);
  try {
    const home = homeOf(opts);
    const globalPath = getTiangongRulesPath(opts);
    if ([target.path, getHostUserRulesPath(opts), globalPath].some(unsafeMemoryPath)) throw new Error();
    assertManagedFile(home, getStatePath(opts) + '.lock');
    readManagedRecord(home, getStatePath(opts));
    if (action === 'connect') {
      assertManagedFile(home, globalPath);
      const global = readRuleFile(globalPath);
      if (global.text === null) throw new Error();
      requireCredentialFree(global.text);
    }
  } catch {
    return { ok: false, code: 'RULES_UNSAFE', message: '常驻规则、文件路径或接入状态含疑似凭据或无法检查，已保留原件' };
  }
  if (target.blocked) {
    if (action === 'disconnect' && danglingWithoutTarget(target)) return null;
    return linkBlockedResult(target, action === 'disconnect' ? '修改' : '写入');
  }
  const file = readRuleFile(target.path);
  if (!file.exists) return null;
  if (file.text === null) return unreadableResult(file, '写入');
  if (unsafeMemoryPath(file.text)) return { ok: false, code: 'RULES_UNSAFE', message: '规则含疑似凭据，已保留原件，请手工检查' };
  return null;
}

function cacheStateOf(opts, nowMs) {
  return typeof opts.cacheStateFn === 'function'
    ? opts.cacheStateFn()
    : evaluateHostCacheState({ appDataDir: opts.appDataDir, settings: opts.settings, now: nowMs });
}

/**
 * 接入或撤销：action 为 connect | disconnect；mode 为 auto（默认，没有热缓存才写，否则排队）或 now（立即写）。
 * 调用方负责在此之前取得用户确认。返回 { ok, applied, queued, result?, cache? }
 */
export function requestResidentRuleChange(action, opts = {}) {
  if (action !== 'connect' && action !== 'disconnect') return { ok: false, code: 'INVALID_PARAMS', message: 'action 必须为 connect 或 disconnect' };
  const nowMs = nowOf(opts.now);
  const mode = opts.mode === 'now' ? 'now' : 'auto';
  const blocked = precheckRuleFile(opts, action);
  if (blocked) return { ok: false, applied: false, queued: false, result: blocked };
  const cache = mode === 'now' ? null : cacheStateOf(opts, nowMs);
  if (cache && !cache.cold) {
    const state = readState(opts);
    state.pending = { action, requestedAt: nowMs, reason: cache.reason, coolAt: cache.coolAt || 0 };
    if (!writeState(state, opts)) return { ok: false, applied: false, queued: false, code: 'STATE_WRITE_FAILED' };
    return { ok: true, applied: false, queued: true, cache };
  }
  return applyNow(action, opts, nowMs, cache);
}

function applyNow(action, opts, nowMs, cache) {
  let result;
  try {
    result = action === 'connect' ? applyConnect(opts, nowMs) : applyDisconnect(opts);
  } catch (err) {
    result = { ok: false, code: 'WRITE_FAILED', message: `写入宿主规则失败：${String(err?.message || err)}` };
  }
  const state = readState(opts);
  state.pending = null;
  state.lastAction = { action, at: nowMs, ok: result.ok !== false, changed: Boolean(result.changed), ...(result.code ? { code: result.code } : {}) };
  if (!writeState(state, opts)) return { ok: false, applied: result.ok !== false, queued: false, result, code: 'STATE_WRITE_FAILED' };
  return { ok: result.ok !== false, applied: result.ok !== false, queued: false, result, ...(cache ? { cache } : {}) };
}

/**
 * Sidecar 定时调用：有排队的接入或撤销且此刻没有热缓存时执行（写入前一刻重新判定）
 */
export function processPendingResidentRuleChange(opts = {}) {
  const state = readState(opts);
  if (!state.pending || (state.pending.action !== 'connect' && state.pending.action !== 'disconnect')) {
    return { ok: true, processed: false };
  }
  const nowMs = nowOf(opts.now);
  const cache = cacheStateOf(opts, nowMs);
  if (!cache.cold) return { ok: true, processed: false, waiting: true, cache };
  const blocked = precheckRuleFile(opts, state.pending.action);
  if (blocked) return { ok: false, processed: false, result: blocked };
  const res = applyNow(state.pending.action, opts, nowMs, cache);
  return { ok: res.ok, processed: true, ...res };
}

/**
 * 取消排队中的接入或撤销
 */
export function cancelPendingResidentRuleChange(opts = {}) {
  const state = readState(opts);
  if (!state.pending) return { ok: true, cancelled: false };
  state.pending = null;
  if (!writeState(state, opts)) return { ok: false, cancelled: false, code: 'STATE_WRITE_FAILED' };
  return { ok: true, cancelled: true };
}
