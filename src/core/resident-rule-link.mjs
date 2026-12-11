/**
 * 天工（TianGong）常驻规则接入（§2.4 AG 规则列、§6.5、§11）
 * - 天工学到的常驻规则写在 <天工目录>/rules/global.md，经一次性引用接入宿主（AG）的用户级规则 <AG 配置目录>/AGENTS.md
 * - 接入：经用户确认后在用户级规则末尾追加一行引用（global.md 不存在时创建）；撤销：只删除整行就是这条引用的行，
 *   不改用户手写的其他内容；引用夹在其他文字里的行不动，提示手工处理
 * - 是否已接入以读到的规则文件内容为准（手工加的引用同样识别），引用写法支持 ~、file:// 与绝对路径
 * - 写入时机：引用或被引用文件一改，所有运行中会话下一轮整段缓存失效（W0 第 3 项），默认排队到「没有热缓存」时写，
 *   写入前一刻重新判定；也可选择立即写入
 * - 写入沿用文件原有换行风格，新建文件 UTF-8 无 BOM；零第三方运行时依赖，全链路 Fail-Open
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync, readFileSyncWithRetry, withFileLockSync } from './atomic-fs.mjs';
import { evaluateHostCacheState } from './host-cache-state.mjs';
import { resolveHostConfigRoot } from './prefix-fingerprint.mjs';
import { resolveRuleReference, residentPathKey } from './resident-rules.mjs';
import { resolveTiangongHomeForData } from './tiangong-home.mjs';

export const TIANGONG_RULES_REL = 'rules/global.md';
export const RESIDENT_RULE_TITLE = '天工常驻规则';
const REFERENCE_RE = /@\[[^\]\r\n]*\]\(([^)\r\n]+)\)/g;
const MAX_RULE_FILE_BYTES = 1024 * 1024;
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
    if (!existsSync(p)) return { version: STATE_VERSION, pending: null, lastAction: null };
    const parsed = JSON.parse(readFileSyncWithRetry(p) || '{}');
    return {
      version: STATE_VERSION,
      pending: parsed?.pending && typeof parsed.pending === 'object' ? parsed.pending : null,
      lastAction: parsed?.lastAction && typeof parsed.lastAction === 'object' ? parsed.lastAction : null
    };
  } catch {
    return { version: STATE_VERSION, pending: null, lastAction: null };
  }
}

function writeState(state, opts) {
  atomicWriteFileSync(getStatePath(opts), `${JSON.stringify({ ...state, version: STATE_VERSION }, null, 2)}\n`);
}

function readRuleFile(filePath) {
  try {
    const st = statSync(filePath, { throwIfNoEntry: false });
    if (!st) return { exists: false, text: '', bom: false };
    if (!st.isFile() || st.size > MAX_RULE_FILE_BYTES) return { exists: true, text: null, bom: false };
    const buf = readFileSync(filePath);
    const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
    return { exists: true, text: buf.subarray(bom ? 3 : 0).toString('utf8'), bom };
  } catch {
    return { exists: true, text: null, bom: false };
  }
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
  const target = residentPathKey(globalPath);
  const baseDir = dirname(rulesFilePath);
  const lines = String(text ?? '').split(/\r?\n/);
  const whole = [];
  let inline = false;
  lines.forEach((line, idx) => {
    for (const m of line.matchAll(REFERENCE_RE)) {
      if (residentPathKey(resolveRuleReference(m[1], baseDir)) !== target) continue;
      if (line.trim() === m[0]) whole.push(idx);
      else inline = true;
    }
  });
  return { referenced: whole.length > 0 || inline, lines: whole, inlineOnly: whole.length === 0 && inline };
}

/**
 * 接入状态（以读到的规则文件内容为准）
 */
export function getResidentRuleStatus(opts = {}) {
  const rulesFilePath = getHostUserRulesPath(opts);
  const globalPath = getTiangongRulesPath(opts);
  const file = readRuleFile(rulesFilePath);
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
  if (existsSync(globalPath)) return false;
  atomicWriteFileSync(globalPath, DEFAULT_GLOBAL_RULES);
  return true;
}

function applyConnect(opts, nowMs) {
  const rulesFilePath = getHostUserRulesPath(opts);
  const globalPath = getTiangongRulesPath(opts);
  return withFileLockSync(`${getStatePath(opts)}.lock`, () => {
    const createdGlobal = ensureGlobalRulesFile(globalPath);
    const file = readRuleFile(rulesFilePath);
    if (file.text === null) return { ok: false, code: 'RULES_UNREADABLE', message: '宿主用户级规则文件不是普通文件或超过 1MB，未写入' };
    const refs = findResidentRuleReferences(file.text, { rulesFilePath, globalPath });
    if (refs.referenced) return { ok: true, changed: false, alreadyConnected: true, createdGlobal, rulesFilePath, globalPath };
    const eol = file.text.includes('\r\n') ? '\r\n' : '\n';
    const prefix = file.text && !file.text.endsWith('\n') ? eol : '';
    const next = `${file.text}${prefix}${buildReferenceLine(globalPath)}${eol}`;
    atomicWriteFileSync(rulesFilePath, file.bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(next, 'utf8')]) : next);
    return { ok: true, changed: true, createdRulesFile: !file.exists, createdGlobal, rulesFilePath, globalPath };
  }, { timeoutMs: 5000, staleMs: 60 * 1000 });
}

function applyDisconnect(opts) {
  const rulesFilePath = getHostUserRulesPath(opts);
  const globalPath = getTiangongRulesPath(opts);
  return withFileLockSync(`${getStatePath(opts)}.lock`, () => {
    const file = readRuleFile(rulesFilePath);
    if (!file.exists) return { ok: true, changed: false, alreadyDisconnected: true, rulesFilePath };
    if (file.text === null) return { ok: false, code: 'RULES_UNREADABLE', message: '宿主用户级规则文件不是普通文件或超过 1MB，未修改' };
    const refs = findResidentRuleReferences(file.text, { rulesFilePath, globalPath });
    if (refs.lines.length === 0) {
      return refs.inlineOnly
        ? { ok: false, code: 'INLINE_REFERENCE', message: '引用写在其他文字中间，天工不改动这一行，请手工删除' }
        : { ok: true, changed: false, alreadyDisconnected: true, rulesFilePath };
    }
    const drop = new Set(refs.lines);
    const parts = file.text.split(/(\r?\n)/);
    const out = [];
    let lineNo = 0;
    for (let i = 0; i < parts.length; i += 2) {
      const line = parts[i];
      const sep = parts[i + 1] ?? '';
      if (!drop.has(lineNo)) out.push(line, sep);
      lineNo += 1;
    }
    const next = out.join('');
    atomicWriteFileSync(rulesFilePath, file.bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(next, 'utf8')]) : next);
    return { ok: true, changed: true, removedLines: refs.lines.length, rulesFilePath };
  }, { timeoutMs: 5000, staleMs: 60 * 1000 });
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
  const cache = mode === 'now' ? null : cacheStateOf(opts, nowMs);
  if (cache && !cache.cold) {
    const state = readState(opts);
    state.pending = { action, requestedAt: nowMs, reason: cache.reason, coolAt: cache.coolAt || 0 };
    writeState(state, opts);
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
  writeState(state, opts);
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
  writeState(state, opts);
  return { ok: true, cancelled: true };
}
