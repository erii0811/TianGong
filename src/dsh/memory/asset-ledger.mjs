// 插件自有、小型、有界控制文件。只读查询不创建目录或锁。
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { acquireFileLockSync, atomicWriteFileSync } from '../../upstream/atomic-fs.mjs';
import { parseLosslessJson } from '../../upstream/checked-json.mjs';
import { realpathWithNearestAncestor } from '../../upstream/workspace-key.mjs';
import { resolveDshHome } from '../config/store.mjs';
import { assertSafeMemoryPath } from './paths.mjs';
import { createMemoryError, MEMORY_ERROR_CODES as ERR } from './types.mjs';

export const digest = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
export const conflict = () => createMemoryError(ERR.CONFLICT, '资产、授权或来源已变更，请刷新重试。');
export const invalid = () => createMemoryError(ERR.VALIDATION, '资产参数无效。');

export function assetLedger(dshHome, area, name, empty, validate) {
  const home = resolveDshHome({ dshHome });
  const file = join(home, 'tiangong', area, name + '.json');
  const limit = 1024 * 1024;
  const guard = () => {
    if ([file, realpathWithNearestAncestor(home)].some(path => path.split(/[\\/]/).some(part => /^\.tiangong$/i.test(part)))) {
      throw createMemoryError(ERR.PATH_VIOLATION, '外部记忆目录只读。');
    }
    assertSafeMemoryPath(home, file);
  };
  const bytes = () => {
    guard();
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st) return null;
    if (st.size > limit || !st.isFile() || st.nlink !== 1) throw conflict();
    const data = readFileSync(file);
    if (data.length !== st.size) throw conflict();
    return data;
  };
  const decode = data => {
    if (!data) return empty();
    try {
      const doc = parseLosslessJson(new TextDecoder('utf-8', { fatal: true }).decode(data));
      if (doc.version !== 1 || doc.name !== name || doc.digest !== digest([area, name, doc.state])) throw conflict();
      validate(doc.state);
      return doc.state;
    } catch { throw conflict(); }
  };
  async function transact(fn) {
    guard();
    assertSafeMemoryPath(home, file + '.lock');
    const release = acquireFileLockSync(file + '.lock', { timeoutMs: 0 });
    try {
      let original = bytes();
      const state = decode(original);
      const unchanged = () => {
        const now = bytes();
        if (now && original ? !now.equals(original) : now !== original) throw conflict();
      };
      const commit = () => {
        validate(state);
        const next = Buffer.from(JSON.stringify({ version: 1, name, state, digest: digest([area, name, state]) }) + '\n');
        if (next.length > limit) throw conflict();
        atomicWriteFileSync(file, next, { beforeReplace: unchanged });
        original = next;
        unchanged();
      };
      return await fn(state, commit, unchanged);
    } finally { release(); }
  }
  return { read: () => decode(bytes()), transact };
}
