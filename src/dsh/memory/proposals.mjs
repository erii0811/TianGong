/**
 * 每个工作区一份独立的本地提案记录。只保存用户提交的内容、裁决及撤销所必需的旧正文，
 * 不复制会话、索引或健康扫描结果。只读查看不建目录、不建锁。
 */
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { acquireFileLockSync, atomicWriteFileSync } from '../../upstream/atomic-fs.mjs';
import { parseLosslessJson } from '../../upstream/checked-json.mjs';
import { realpathWithNearestAncestor, workspaceHash } from '../../upstream/workspace-key.mjs';
import { resolveDshHome } from '../config/store.mjs';
import { MEMORY_LIMITS } from '../shared/constants.mjs';
import { assertSafeMemoryPath } from './paths.mjs';
import {
  assertNoSecretsInMemoryInput, createMemoryError, MEMORY_ERROR_CODES as ERR, stripControlAndBidi,
} from './types.mjs';

const MAX_ROWS = 100;
const MAX_BYTES = 2 * 1024 * 1024;
const HASH = /^[0-9a-f]{16}$/;
const FIELDS = new Set([
  'id', 'kind', 'status', 'scope', 'key', 'title', 'body', 'reason', 'source',
  'createdMs', 'decidedMs', 'previousBody', 'expectedHash', 'appliedHash', 'transition', 'fileIdentity',
  'expectedIdentity', 'metadataHash', 'sourceRoot', 'taskId', 'receiptId', 'fingerprint', 'evidence',
  'stagedKey', 'stagedHash', 'stagedIdentity', 'stagedDeleted',
]);

function invalid() {
  throw createMemoryError(ERR.CONFLICT, '提案记录无效或已被修改，原件保持不变。');
}

function validate(rows) {
  if (!Array.isArray(rows) || rows.length > MAX_ROWS) invalid();
  const ids = new Set();
  for (const item of rows) {
    if (!item || Object.keys(item).some(k => !FIELDS.has(k))
      || typeof item.id !== 'string' || !/^[0-9a-f-]{36}$/.test(item.id) || ids.has(item.id)
      || !['experience', 'correction'].includes(item.kind)
      || !['project', 'global'].includes(item.scope)
      || !['pending', 'approved', 'rejected', 'undone'].includes(item.status)
      || !Number.isSafeInteger(item.createdMs) || item.createdMs <= 0
      || !Number.isSafeInteger(item.decidedMs) || item.decidedMs < 0
      || (item.fileIdentity !== undefined && !HASH.test(item.fileIdentity))
      || !['', 'approve', 'undo'].includes(item.transition)) invalid();
    ids.add(item.id);
    for (const field of ['expectedIdentity', 'stagedHash', 'stagedIdentity']) {
      if (item[field] !== undefined && !HASH.test(item[field])) invalid();
    }
    for (const field of ['metadataHash', 'sourceRoot', 'fingerprint', 'evidence']) {
      if (item[field] !== undefined && (typeof item[field] !== 'string' || !/^[a-f0-9]{64}$/.test(item[field]))) invalid();
    }
    if (item.stagedKey !== undefined && (!item.transition || typeof item.stagedKey !== 'string'
      || !item.stagedKey.startsWith(item.scope + ':') || !/^(project|global):[^\\/:]+\.md$/i.test(item.stagedKey))) invalid();
    if (item.stagedDeleted !== undefined && (item.stagedDeleted !== true || item.transition !== 'undo'
      || item.kind !== 'experience' || item.status !== 'approved')) invalid();
    if (item.taskId !== undefined || item.receiptId !== undefined || item.sourceRoot !== undefined) {
      if (item.kind !== 'experience' || item.scope !== 'project' || !item.sourceRoot
        || ![item.taskId, item.receiptId].every(id => typeof id === 'string' && /^[\w.-]{1,128}$/.test(id))
        || item.source !== item.taskId + ' · ' + item.receiptId) invalid();
    }
    if ((item.fingerprint !== undefined || item.evidence !== undefined)
      && (!item.fingerprint || !item.evidence || item.taskId || item.kind !== 'experience')) invalid();
    for (const [field, limit] of [
      ['key', 300], ['title', MEMORY_LIMITS.maxTitleChars], ['body', MEMORY_LIMITS.maxBodyChars],
      ['previousBody', MEMORY_LIMITS.maxBodyChars], ['reason', MEMORY_LIMITS.maxReasonChars],
      ['source', MEMORY_LIMITS.maxDescriptionChars], ['expectedHash', 16], ['appliedHash', 16],
    ]) {
      const value = item[field];
      if (typeof value !== 'string' || stripControlAndBidi(value).trim() !== value || Array.from(value).length > limit) invalid();
    }
    const correction = item.kind === 'correction';
    const applied = item.status === 'approved' || item.status === 'undone';
    if (!item.title || !item.body
      || (correction ? !item.previousBody || !HASH.test(item.expectedHash) : item.previousBody || item.expectedHash)
      || (applied ? !HASH.test(item.appliedHash) : item.appliedHash)
      || (correction || applied
        ? !item.key.startsWith(item.scope + ':') || !/^(project|global):[^\\/:]+\.md$/i.test(item.key)
        : item.key !== '')) invalid();
    assertNoSecretsInMemoryInput({ ...item, description: item.source, why: item.previousBody });
    assertNoSecretsInMemoryInput(item.key);
  }
}

// 不自动删除待裁决提案或仍可撤销的批准记录。
export function appendProposal(rows, item) {
  if (rows.length >= MAX_ROWS) {
    const pos = rows.findLastIndex(row => ['rejected', 'undone'].includes(row.status));
    if (pos < 0) throw createMemoryError(ERR.CONFLICT, '本工作区已达 100 条提案上限，请先处理待审记录。');
    rows.splice(pos, 1);
  }
  rows.unshift(item);
}

export function openProposalLedger(dshHome, workspaceRoot) {
  const home = resolveDshHome({ dshHome });
  const workspace = workspaceHash(workspaceRoot, { requireExists: true });
  const file = join(home, 'tiangong', 'reviews', workspace + '.json');
  const lock = file + '.lock';
  const guard = path => {
    if ([path, realpathWithNearestAncestor(home)].some(value =>
      value.split(/[\\/]/).some(part => part.toLowerCase() === '.tiangong'))) {
      throw createMemoryError(ERR.PATH_VIOLATION, '禁止写入外部记忆目录。');
    }
    assertSafeMemoryPath(home, path);
  };

  function bytes() {
    guard(file);
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st) return null;
    if (st.size > MAX_BYTES || !st.isFile() || st.nlink > 1) invalid();
    const data = readFileSync(file);
    if (data.length !== st.size) invalid();
    return data;
  }

  function decode(data) {
    if (!data) return [];
    let value;
    try {
      value = parseLosslessJson(new TextDecoder('utf-8', { fatal: true }).decode(data));
    } catch {
      invalid();
    }
    if (value?.version !== 1 || value.workspace !== workspace || Object.keys(value).length !== 3) invalid();
    validate(value.rows);
    return value.rows;
  }

  async function transact(fn) {
    guard(file);
    guard(lock);
    const release = acquireFileLockSync(lock, { timeoutMs: 0 });
    try {
      let original = bytes();
      const rows = decode(original);
      function commit() {
        validate(rows);
        const next = Buffer.from(JSON.stringify({ version: 1, workspace, rows }) + '\n');
        if (next.length > MAX_BYTES) throw createMemoryError(ERR.CONFLICT, '工作区提案记录超过 2 MiB 限额。');
        atomicWriteFileSync(file, next, {
          beforeReplace() {
            const current = bytes();
            if (current === null || original === null ? current !== original : !current.equals(original)) invalid();
          },
        });
        original = next;
      }
      return await fn(rows, commit);
    } finally {
      release();
    }
  }

  return { read: () => decode(bytes()), transact };
}
