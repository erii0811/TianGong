/**
 * 用户手工编辑的记忆文件：备份、记录暂停原因与人工恢复前的字节核对。
 * 只从受管记忆目录取数据，状态文件里的路径不作为任意文件写入授权。
 */
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { atomicWriteFileSync, withFileLockSync } from './atomic-fs.mjs';
import { findCredentials, redactCredentials } from './privacy-redact.mjs';
import { decodeTextFile } from './text-file-encoding.mjs';
import { getTiangongMemoryDir, isManagedHomePath } from './tiangong-home.mjs';

const ISSUES = 'memory-encoding-blocked.json';
const BACKUPS = 'memory-file-backups.json';
const sha = (data) => createHash('sha256').update(data).digest('hex');
const pathId = (path) => sha(process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path));

export function fileGuardError(code, message) {
  return Object.assign(new Error(redactCredentials(message).text), { code, memoryFileGuard: true });
}

function requireManaged(home, path) {
  if (!isManagedHomePath(home, path)) throw fileGuardError('FILE_LINKED', '备份或状态路径含链接或不可用，已保留原文件');
}

function readItems(home, path) {
  requireManaged(home, path);
  if (!lstatSync(path, { throwIfNoEntry: false })) return [];
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path)));
  if (!Array.isArray(data?.items)) throw new Error('记忆文件状态损坏');
  return data.items;
}

function updateItems(home, name, fn) {
  const path = join(home, 'state', name);
  requireManaged(home, path);
  return withFileLockSync(path + '.lock', () => {
    const items = readItems(home, path);
    const before = JSON.stringify(items);
    const result = fn(items);
    if (JSON.stringify(items) !== before) {
      atomicWriteFileSync(path, JSON.stringify({ items }, null, 2) + '\n', {
        beforeReplace: () => requireManaged(home, path)
      });
    }
    return result;
  }, { timeoutMs: 500, staleMs: 10000 });
}

export function listMemoryFileIssues(home) {
  try {
    return readItems(home, join(home, 'state', ISSUES));
  } catch {
    return [];
  }
}

export function clearMemoryFileIssue(home, path, hash) {
  try {
    const key = pathId(path);
    if (!listMemoryFileIssues(home).some((item) => item.key === key)) return;
    updateItems(home, ISSUES, (items) => {
      const index = items.findIndex((item) => item.key === key && (hash === undefined || item.hash === hash));
      if (index >= 0) items.splice(index, 1);
    });
  } catch {
    // 待处理提示未能清除时由下轮对账重试，不撤销已完成的数据写入。
  }
}

function isBackup(home, path, digest) {
  try {
    const root = join(home, 'backups');
    return typeof path === 'string' && isManagedHomePath(home, path) &&
      isManagedHomePath(root, path) && sha(readFileSync(path)) === digest;
  } catch {
    return false;
  }
}

// 非 UTF-8 不能安全地做文本替换。常用编码任一解码结果含疑似凭据，就只保留原件，禁用覆盖。
function unsafeToCopy(bytes) {
  for (const encoding of ['utf-8', 'utf-16le', 'utf-16be', 'gbk', 'big5', 'euc-kr', 'shift_jis', 'windows-1252']) {
    try {
      if (findCredentials(new TextDecoder(encoding).decode(bytes)).length) return true;
    } catch {
      return true;
    }
  }
  return false;
}

export function backupMemoryEdit(home, parsed, now) {
  const { filePath, bytes, encodingBlocked } = parsed;
  let copy = bytes;
  if (encodingBlocked) {
    if (unsafeToCopy(bytes)) return '';
  } else {
    const clean = redactCredentials(bytes.toString('utf8'));
    if (clean.failed) throw fileGuardError('FILE_BUSY', '文件脱敏失败，已保留原件，请稍后重试');
    if (clean.count) copy = Buffer.from(clean.text);
  }
  const key = pathId(filePath);
  const digest = sha(copy);
  const sourceHash = sha(bytes);
  try {
    return updateItems(home, BACKUPS, (items) => {
      const existing = items.find((x) => x.key === key && x.sourceHash === sourceHash);
      if (existing && isBackup(home, existing.path, digest)) return existing.path;
      const stamp = new Date(now).toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(4).toString('hex');
      const base = join(home, 'backups', stamp, 'memory');
      const rel = relative(getTiangongMemoryDir(home), filePath);
      const dest = join(base, findCredentials(rel).length ? key + '.md' : rel);
      if (!dest.startsWith(base + sep)) throw new Error('记忆文件越界');
      const check = () => {
        requireManaged(home, dest);
        if (lstatSync(dest, { throwIfNoEntry: false })) throw new Error('备份目标被占用');
      };
      check();
      atomicWriteFileSync(dest, copy, { beforeReplace: check });
      if (!isBackup(home, dest, digest)) throw new Error('备份校验失败');
      const record = { key, sourceHash, digest, path: dest, at: now };
      if (existing) Object.assign(existing, record);
      else items.push(record);
      return dest;
    });
  } catch {
    throw fileGuardError('FILE_BUSY', '记忆文件备份未完成，原件未覆盖，请检查备份目录后重试');
  }
}

export function noteMemoryFileIssue(home, path, memory, parsed, now) {
  const key = pathId(path);
  const linked = !parsed;
  let backupPath = '';
  let detected = '';
  let backupFailed = false;
  if (!linked) {
    try {
      backupPath = backupMemoryEdit(home, parsed, now);
    } catch {
      backupFailed = true;
    }
    try {
      const result = decodeTextFile(parsed.bytes);
      detected = result.ok && result.encoding !== 'utf8' ? result.encoding : '无法确定';
    } catch {
      detected = '无法确定';
    }
  }
  const issue = {
    key, path: redactCredentials(path).text, memoryId: memory?.id || 0,
    code: linked ? 'FILE_LINKED' : 'ENCODING_BLOCKED', hash: parsed?.contentHash || '',
    detected, backupPath, backupFailed, since: now,
    priorLoss: Boolean(memory && [memory.title, memory.body, memory.guidance].some((s) => s?.includes('\uFFFD')))
  };
  updateItems(home, ISSUES, (items) => {
    const last = items.find((x) => x.key === key);
    if (last) {
      if (last.hash === issue.hash) issue.since = last.since;
      Object.assign(last, issue);
    } else items.push(issue);
  });
  return issue;
}

export function requireVerifiedBackup(home, memory, parsed, hash) {
  const key = pathId(memory.filePath);
  const item = listMemoryFileIssues(home).find((x) => x.key === key && x.memoryId === memory.id);
  if (!item || !hash || hash !== item.hash || !parsed?.encodingBlocked ||
      parsed.contentHash !== hash || !isBackup(home, item.backupPath, sha(parsed.bytes))) {
    throw fileGuardError('CONFLICT', '原文件或备份已变化，未放弃任何修改。请重新同步并核对备份');
  }
}
