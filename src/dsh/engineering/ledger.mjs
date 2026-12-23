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
// 密钥只在显式保存蓝图时新建。密钥或旧账本损坏时保持原件并拒绝覆盖。
export function workspaceLedger(home, root) {
  const scope = digest(process.platform === 'win32' ? root.toLowerCase() : root);
  const directory = join(home, 'tiangong', 'engineering');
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
