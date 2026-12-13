/**
 * 跨平台原子文件读写与轻量文件锁工具
 * - Windows EPERM/EBUSY/EACCES 短退避重试；目标被目录占用、锁路径被目录或链接占用这类非暂时性错误立即放弃，不空等
 * - 读重试区分 ENOENT 与瞬态锁冲突，避免上层 RMW 用空对象覆盖磁盘原文件
 * - 基于 openSync('wx') 的轻量排他文件锁，防止 Swarm 多路并发覆写丢失
 */

import {
  appendFileSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync
} from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

const RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
// 空锁的宽限期：取锁进程创建锁文件后立即写入内容，超过这个时间仍为空即视为崩溃残留
export const EMPTY_LOCK_GRACE_MS = 2000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export function sleepSyncMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, Math.round(ms));
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // 极短回退等待
    }
  }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

/**
 * 带 Windows 瞬态锁重试的同步读文件
 * - 文件不存在（ENOENT）返回 null
 * - 遭遇 EPERM/EBUSY/EACCES 时短退避重试，仍失败则抛出异常（交由调用方决定 Fail-Open 或中止写回）
 */
export function readFileSyncWithRetry(targetPath, { encoding = 'utf8', maxRetries = 5 } = {}) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return encoding ? readFileSync(targetPath, encoding) : readFileSync(targetPath);
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      if (attempt < maxRetries && RETRYABLE_CODES.has(err?.code)) {
        sleepSyncMs(10 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  return null;
}

/**
 * 带 Windows 瞬态锁重试的同步追加写入
 */
export function appendFileSyncWithRetry(targetPath, content, { maxRetries = 6 } = {}) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const isBinary = Buffer.isBuffer(content) || content instanceof Uint8Array;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      if (isBinary) {
        appendFileSync(targetPath, content);
      } else {
        appendFileSync(targetPath, content, 'utf8');
      }
      return;
    } catch (err) {
      if (attempt < maxRetries && RETRYABLE_CODES.has(err?.code)) {
        sleepSyncMs(10 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

// 锁路径上的非暂时性错误：等多久都不会变好，立即放弃取锁（调用方按取锁失败 Fail-Open）
const NON_TRANSIENT_LOCK_CODES = new Set(['EISDIR', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG', 'EINVAL']);
// 创建锁时连续多少次报权限错误、而锁路径确实不存在（不是别的进程正占着或正在删的锁文件）就判定为目录不可写
const LOCK_PERMISSION_STREAK_LIMIT = 3;

function lockUnusableError(lockPath, detail) {
  const err = new Error(`文件锁路径不可用（${detail}），放弃取锁：${lockPath}`);
  err.code = 'ELOCKUNUSABLE';
  return err;
}

function isDirectoryPath(p) {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 锁路径当前是什么：missing（不存在）| file（普通文件）| unusable（目录、符号链接或其他非普通文件，带 detail）| unknown（查不到，按暂时性处理）
 */
function inspectLockPath(lockPath, noWait = false) {
  try {
    const st = noWait ? lstatSync(lockPath, { throwIfNoEntry: false }) : lstatSync(lockPath);
    if (!st) return { kind: 'missing' };
    if (st.isFile()) return st.nlink > 1 ? { kind: 'unusable', detail: '是硬链接' } : { kind: 'file' };
    if (st.isDirectory()) return { kind: 'unusable', detail: '被目录占用' };
    if (st.isSymbolicLink()) return { kind: 'unusable', detail: '是符号链接' };
    return { kind: 'unusable', detail: '不是普通文件' };
  } catch (err) {
    if (err?.code === 'ENOENT') return { kind: 'missing' };
    if (NON_TRANSIENT_LOCK_CODES.has(err?.code)) return { kind: 'unusable', detail: err.code };
    return { kind: 'unknown' };
  }
}

// 仅在创建失败时解析现有锁、处理宽限期和退避，首次成功取锁无需编译这段逻辑。
function handleLockConflict(err, lockPath, staleMs, deadline, permissionStreak) {
  const code = err?.code;
  if (code === 'EEXIST') {
    permissionStreak = 0;
    const found = inspectLockPath(lockPath);
    if (found.kind === 'unusable') throw lockUnusableError(lockPath, found.detail);
    if (found.kind === 'file') {
      try {
        const raw = readFileSync(lockPath, 'utf8');
        let parsed = null;
        try {
          parsed = raw ? JSON.parse(raw) : null;
        } catch {
          parsed = null;
        }
        const at = Number(parsed?.at || 0);
        const pid = Number(parsed?.pid || 0);
        let isStale = (at > 0 && Date.now() - at > staleMs) || (pid > 0 && !isPidAlive(pid));
        if (!isStale && !(at > 0) && !(pid > 0)) {
          // 空锁或内容残缺的锁（进程在「创建锁」与「写入锁内容」之间崩溃留下）：写入只需几毫秒，
          // 按修改时间超过宽限期（不超过 staleMs）即视为过期，避免永远取不到锁
          const mtimeMs = Number(statSync(lockPath).mtimeMs || 0);
          isStale = mtimeMs > 0 && Date.now() - mtimeMs > Math.min(staleMs, EMPTY_LOCK_GRACE_MS);
        }
        if (isStale) {
          try { unlinkSync(lockPath); return 0; } catch { /* 按冲突处理 */ }
        }
      } catch (readErr) {
        if (NON_TRANSIENT_LOCK_CODES.has(readErr?.code)) throw lockUnusableError(lockPath, readErr.code);
        // 其余（锁文件正在写入、刚被释放、被短暂占用）短暂等待后重试
      }
    }
    // 锁刚被释放（missing）或暂时查不到（unknown）：同样短暂等待后重试
    if (Date.now() >= deadline) {
      throw new Error(`获取文件锁超时：${lockPath}`);
    }
    sleepSyncMs(8 + (randomBytes(1)[0] % 10));
    return permissionStreak;
  }
  if (NON_TRANSIENT_LOCK_CODES.has(code)) throw lockUnusableError(lockPath, code);
  if (RETRYABLE_CODES.has(code) && Date.now() < deadline) {
    // Windows：锁文件被别的进程短暂占用或正在删除时创建会报 EPERM / EACCES，属于暂时性；
    // 锁路径确实不存在而仍报权限错误，是锁所在目录不可写，连续几次即放弃
    permissionStreak = code !== 'EBUSY' && inspectLockPath(lockPath).kind === 'missing' ? permissionStreak + 1 : 0;
    if (permissionStreak >= LOCK_PERMISSION_STREAK_LIMIT) throw err;
    sleepSyncMs(10);
    return permissionStreak;
  }
  throw err;
}

/**
 * 轻量排他文件锁（保护跨进程短临界区 Read-Modify-Write）
 * - 锁被别的进程持有时等待，持有者已退出、超过 staleMs，或空锁、残缺锁超过宽限期时按过期清理
 * - 锁路径被目录、符号链接等非普通文件占用，或读锁时报 EISDIR 这类非暂时性错误时立即放弃（抛出 code 为 ELOCKUNUSABLE 的错误），
 *   不空转等到超时；不跟随锁路径上的链接创建或删除文件
 * - 创建锁时报权限错误而锁路径并不存在（目录不可写），连续几次即放弃，不等满超时
 */
export function withFileLockSync(lockPath, fn, { timeoutMs = 1500, staleMs = 15000 } = {}) {
  // 限时送达通常已有状态目录且锁不存在。省去重复建目录与正常缺锁的异常构造。
  const parent = dirname(lockPath);
  const dir = timeoutMs === 0 && lstatSync(parent, { throwIfNoEntry: false });
  if (!dir) mkdirSync(parent, { recursive: true });
  else if (!dir.isDirectory() || dir.isSymbolicLink()) throw lockUnusableError(lockPath, '父目录不可用');
  const nonce = `${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const deadline = Date.now() + timeoutMs;
  let permissionStreak = 0;

  while (true) {
    // Windows 上以 wx 打开悬空的符号链接会跟随链接在目标处建文件：锁路径是链接或目录时先行放弃
    const before = inspectLockPath(lockPath, timeoutMs === 0);
    if (before.kind === 'unusable') throw lockUnusableError(lockPath, before.detail);
    let fd = null;
    try {
      fd = openSync(lockPath, 'wx');
    } catch (err) {
      permissionStreak = handleLockConflict(err, lockPath, staleMs, deadline, permissionStreak);
      continue;
    }
    try {
      // 锁记录只含 ASCII 数字、十六进制和固定键名。直接写入已排他打开的描述符，短写视为失败。
      const record = JSON.stringify({ pid: process.pid, nonce, at: Date.now() });
      if (writeSync(fd, record) !== record.length) throw new Error('文件锁写入不完整');
    } catch (writeErr) {
      // 锁内容写不进去（磁盘满等）：删掉自己刚建的空锁再报错，不留下要等宽限期才能清理的残锁
      try { closeSync(fd); } catch { /* noop */ }
      fd = null;
      try { unlinkSync(lockPath); } catch { /* noop */ }
      throw writeErr;
    } finally {
      if (fd !== null) closeSync(fd);
    }
    break;
  }

  try {
    return fn();
  } finally {
    releaseFileLock(lockPath, nonce);
  }
}

function releaseFileLock(lockPath, nonce) {
  try {
    if (inspectLockPath(lockPath, true).kind !== 'file') return;
    const raw = readFileSync(lockPath, 'utf8');
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed?.nonce === nonce) unlinkSync(lockPath);
  } catch {
    // 清理锁失败忽略
  }
}

/**
 * 以 UTF-8（无 BOM）或原始二进制原子写入文件，避免并发读写截断与 Windows rename 锁冲突。
 * beforeReplace 在临时文件写好后、每次改名前调用，供用户文件核对原版本。抛错即停止，不替换目标。
 */
export function atomicWriteFileSync(targetPath, content, { maxRetries = 6, beforeReplace } = {}) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const suffix = `${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`;
  const tmpPath = `${targetPath}.${suffix}.tmp`;
  const isBinary = Buffer.isBuffer(content) || content instanceof Uint8Array;

  try {
    if (isBinary) {
      writeFileSync(tmpPath, content);
    } else {
      writeFileSync(tmpPath, content, 'utf8');
    }
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      beforeReplace?.(targetPath);
      try {
        renameSync(tmpPath, targetPath);
        return;
      } catch (err) {
        // 目标位置被目录占用时改名报 EPERM，等多久都不会变好：不再退避重试（钩子路径不空等约 250 ms）
        if (attempt < maxRetries && RETRYABLE_CODES.has(err?.code) && !isDirectoryPath(targetPath)) {
          sleepSyncMs(12 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* 清理失败忽略 */ }
    throw err;
  }
}
