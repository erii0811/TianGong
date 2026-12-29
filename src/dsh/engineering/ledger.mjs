import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync, withFileLockSync } from '../../upstream/atomic-fs.mjs';
import { realpathWithNearestAncestor } from '../../upstream/workspace-key.mjs';
import { assertSafeMemoryPath } from '../memory/paths.mjs';

export const digest = (value) => createHash('sha256').update(value).digest('hex');

export function reject(reason = 'invalid-argument') {
  throw Object.assign(new Error('Engineering request rejected (' + reason + ').'), { code: 'tiangong/' + reason });
}

// 只读受限长度的普通文件，读取期间若被修改、替换、链接或截断则不产生依据。
export function readStable(root, path, budget) {
  const target = assertSafeMemoryPath(root, path);
  const before = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (!before) return null;
  if (!before.isFile() || before.nlink !== 1n || before.size > budget) reject('evidence-unavailable');
  const fd = openSync(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const matches = (st) => st.isFile() && before.ino === st.ino && before.dev === st.dev
    && st.nlink === 1n && before.size === st.size && before.mtimeNs === st.mtimeNs && before.ctimeNs === st.ctimeNs;
  try {
    if (!matches(fstatSync(fd, { bigint: true }))) reject('evidence-unavailable');
    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!n) reject('evidence-unavailable');
      offset += n;
    }
    assertSafeMemoryPath(root, target, { allowMissing: false });
    if (!matches(lstatSync(target, { bigint: true }))) reject('evidence-unavailable');
    return bytes;
  } finally {
    closeSync(fd);
  }
}

// 工作树不可提供或覆写验收记录。按真实根目录隔离，受信任边界为当前 DSH profile。
// 密钥只在显式取证或协作时新建。密钥或旧账本损坏时保持原件并拒绝覆盖。
function signedStore(home, root, area) {
  const scope = digest(process.platform === 'win32' ? root.toLowerCase() : root);
  const directory = join(home, 'tiangong', area);
  const file = join(directory, scope + '.json');
  const keyPath = join(directory, scope + '.key');
  const maxSize = 1024 * 1024;

  function signature(data, create) {
    let key = readStable(home, keyPath, 32);
    if (create && key === null) {
      key = randomBytes(32);
      writeFileSync(keyPath, key, { mode: 0o600, flag: 'wx' });
    }
    if (key?.length !== 32) reject('corrupt-evidence');
    return createHmac('sha256', key).update(scope).update(JSON.stringify(data)).digest();
  }

  function read() {
    try {
      const raw = readStable(home, file, maxSize);
      if (!raw) return { version: 1, revision: 0, title: '', tasks: [], accepted: {}, runs: [] };
      const { data, tag } = JSON.parse(raw.toString('utf8'));
      if (data?.version !== 1 || !/^[a-f0-9]{64}$/.test(tag)
        || !timingSafeEqual(signature(data, false), Buffer.from(tag, 'hex'))) reject('corrupt-evidence');
      return data;
    } catch {
      reject('corrupt-evidence');
    }
  }

  function update(change, { create = false } = {}) {
    if ([home, realpathWithNearestAncestor(home)].some((path) =>
      path.split(/[\\/]/).some((part) => /^\.tiangong$/i.test(part)))) reject('path-violation');
    assertSafeMemoryPath(home, directory, { expectDirectory: true });
    if (create) mkdirSync(directory, { recursive: true, mode: 0o700 });
    assertSafeMemoryPath(home, directory, { expectDirectory: true, allowMissing: false });
    return withFileLockSync(file + '.lock', () => {
      const data = read();
      const changed = change(data);
      if (changed === false) return data;
      const raw = JSON.stringify({ data, tag: signature(data, create).toString('hex') });
      if (Buffer.byteLength(raw) > maxSize) reject('invalid-argument');
      atomicWriteFileSync(file, raw, {
        beforeReplace: () => assertSafeMemoryPath(home, file),
      });
      return data;
    }, { timeoutMs: 50 });
  }

  return { read, update };
}

export function readHistory(home, root) {
  return signedStore(home, root, 'engineering').read();
}

// 新证据与旧记录物理隔离。只续接旧所有权、写入隔离和未决事务，不转移验收权。
export function workspaceLedger(home, root) {
  const current = signedStore(home, root, 'delivery');
  function recover(data) {
    const old = readHistory(home, root);
    // 旧宿主仍在写或记录已经换代时，不能让两套调度器各自继续。
    const ref = digest(JSON.stringify(old));
    if (data.historyRef) {
      if (data.historyRef !== ref) reject('conflict');
      return;
    }
    if (data.revision || data.coordination) {
      if (old.coordination) reject('conflict');
      return;
    }
    data.historyRef = ref;
    const control = old.coordination;
    if (!control) return;
    data.binding = old.binding;
    data.coordination = control;
    data.revision = old.revision;
    data.exceptionAudit = old.exceptionAudit;
    // 未完成的原生操作必须保留原任务和代次，不能根据看板文本解冻。
    if (control.records?.some(r => !r.end || ['paused','uncertain'].includes(r.end) || r.writes?.length || r.control)
      || control.checkpoint || control.transfer || control.rootLeases?.length) data.tasks = old.tasks;
    for (const r of control.records ?? []) {
      delete r.verified;
      delete r.returnProof;
    }
  }
  const read = () => {
    const data = current.read();
    recover(data);
    return data;
  };
  function update(change, options = {}) {
    return current.update(data => {
      recover(data);
      return change(data);
    }, {create: true, ...options});
  }
  return {read, update};
}
