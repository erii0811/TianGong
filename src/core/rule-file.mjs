/**
 * 宿主规则、项目规则及常驻引用共用的只读边界。先检查目录与链接，再按最终目标的原字节严格解码。
 * 路径解析失败、越界、指向非常规文件或无法确认完整性时，接入拒写，送达按没有常驻内容处理。
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readlinkSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { decodeTextFile } from './text-file-encoding.mjs';
import { resolveTiangongHomeForData, unsafeMemoryPath } from './tiangong-home.mjs';
import { realpathWithNearestAncestor } from './workspace-key.mjs';

export const MAX_HOST_RULE_BYTES = 1024 * 1024;
export const MAX_PROJECT_RULE_BYTES = 512 * 1024;
export const TIANGONG_RULES_REL = 'rules/global.md';
export const RESIDENT_RULE_TITLE = '天工常驻规则';
export const PROJECT_CLAUDE_MD = 'CLAUDE.md';
export const AGENTS_RULE_REL = '.agents/AGENTS.md';
const MAX_LINK_HOPS = 32;

export function residentPathKey(p) {
  const raw = String(p || '').trim();
  if (!raw) return '';
  const abs = resolve(raw).replace(/\\/g, '/');
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

// 逐层 lstat，避免在检查链接本身之前通过父目录联接进入网络共享、设备或受保护目录。
// 允许缺失的后缀，供明确接入时创建普通文件。
function safeRuleLocation(filePath) {
  try {
    if (isNetworkOrDevicePath(filePath) || unsafeMemoryPath(filePath)) return false;
    const parent = dirname(resolve(filePath));
    let dir = parse(parent).root;
    for (const part of parent.slice(dir.length).split(sep)) {
      if (!part) continue;
      dir = join(dir, part);
      const st = lstatSync(dir, { throwIfNoEntry: false });
      if (!st) break;
      if (!st.isDirectory() || st.isSymbolicLink()) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** 只读普通文件，调用方须先解析允许接入的符号链接。拒绝部分读取后把前缀当成整个文件。 */
export function readRuleFile(filePath, maxBytes = MAX_HOST_RULE_BYTES) {
  const unreadable = { exists: true, buf: null, decoded: null, text: null };
  let fd;
  try {
    if (!safeRuleLocation(filePath)) return unreadable;
    const before = lstatSync(filePath, { throwIfNoEntry: false });
    if (!before) return { exists: false, buf: null, decoded: null, text: '' };
    if (!before.isFile() || before.nlink > 1 || before.size > maxBytes) return unreadable;
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink > 1 || st.dev !== before.dev || st.ino !== before.ino || st.size !== before.size) return unreadable;
    const buf = Buffer.allocUnsafe(st.size);
    for (let offset = 0; offset < buf.length;) {
      const n = readSync(fd, buf, offset, buf.length - offset, offset);
      if (n <= 0) return unreadable;
      offset += n;
    }
    const after = fstatSync(fd);
    if (after.size !== st.size || after.mtimeMs !== st.mtimeMs) return unreadable;
    const decoded = decodeTextFile(buf);
    return { exists: true, buf, decoded, text: decoded.ok ? decoded.text : null, mtimeMs: Math.round(st.mtimeMs) };
  } catch {
    return unreadable;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* 读取失败不影响宿主 */ }
    }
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
    if (!safeRuleLocation(cur)) {
      return { path: cur, link: cur === start ? null : { target: cur, dangling: false }, blocked: { reason: 'unsafe_path', target: cur } };
    }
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
  const home = resolveTiangongHomeForData(opts);
  if (pathInsideOrEqual(home, realTarget) || pathInsideOrEqual(realpathOrResolve(home), realTarget) || pathInsideOrEqual(home, target)) {
    return { path: target, link, blocked: { reason: 'inside_tiangong_home', target } };
  }
  return { path: target, link, blocked: null };
}

// 面板只确认了本仓库的规则。共享文件必须仍是仓库内的 Markdown，不能指向引用源、Git 内部文件或天工数据。
export function projectRuleTarget(root, opts) {
  const file = join(root, AGENTS_RULE_REL);
  try {
    const target = resolveRuleFileTarget(file, opts);
    if (target.blocked) return null;
    if (!target.link) return target.path;
    const actual = realpathWithNearestAncestor(target.path);
    const rel = relative(realpathSync(root), actual);
    if (!rel || isAbsolute(rel) || /^(?:\.\.|\.git|\.tiangong)(?:[\\/]|$)/i.test(rel) || !/\.md$/i.test(rel)) return null;
    const source = join(root, PROJECT_CLAUDE_MD);
    if (lstatSync(source, { throwIfNoEntry: false }) && residentPathKey(actual) === residentPathKey(realpathSync(source))) return null;
    const st = lstatSync(actual, { throwIfNoEntry: false });
    if (st && (st.nlink > 1 || st.isSymbolicLink())) return null;
    return actual;
  } catch {
    return null;
  }
}
