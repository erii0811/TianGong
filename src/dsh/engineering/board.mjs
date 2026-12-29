/** 看板只是用户可编辑的进度文本。恢复只追加待办，不复制授权、回执和执行命令。 */
import { mkdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { realpathWithNearestAncestor } from '../../upstream/workspace-key.mjs';
import { atomicWriteFileSync, withFileLockSync } from '../../upstream/atomic-fs.mjs';
import { assertSafeMemoryPath } from '../memory/paths.mjs';
import { findCredentialsWithBidiCuts, redactTextForOutput, stripControlAndBidi } from '../memory/types.mjs';
import { parseBoard } from '../context/inputs.mjs';
import { digest, readStable, reject } from './ledger.mjs';
import { workspaceIdentity } from './claims.mjs';

const name = '.tiangong-dsh/task-board.md';
const limit = 65536;
function validate(text) {
  if (typeof text !== 'string' || text.length > limit || Buffer.byteLength(text) > limit
    || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) || !text.isWellFormed()
    || stripControlAndBidi(text) !== text || findCredentialsWithBidiCuts(text).length
    || redactTextForOutput(text) !== text) reject('unsafe-board');
  return text;
}

function localOnly(base) {
  if ([base,realpathWithNearestAncestor(base)].some(path => path.split(/[\\/]/)
    .some(section => /^\.tiangong[. ]*$/i.test(section)))) reject('path-violation');
}

function load(root, legacy) {
  localOnly(root);
  const bytes = readStable(root, name, limit);
  const text = bytes === null ? '' : validate(new TextDecoder('utf8', { fatal:true, ignoreBOM:true }).decode(bytes));
  const version = digest(JSON.stringify([workspaceIdentity(root), bytes === null ? null : digest(bytes), legacy]));
  return {text, version, exists:bytes !== null};
}

export function boardOverview(root, legacy = []) {
  try {
    const current = load(root, legacy);
    const checks = [];
    const counts = parseBoard(current.text, checks);
    return { ...current, ...counts, checks, legacy, readOnly:false, reason:'' };
  } catch {
    return { text:'', version:'', readOnly:true, reason:'unsafe', checks:[], legacy:[] };
  }
}

function directory(root, path) {
  const dir = assertSafeMemoryPath(root, path, {expectDirectory:true});
  mkdirSync(dir, {recursive:true, mode:0o700});
  assertSafeMemoryPath(root, dir, {expectDirectory:true, allowMissing:false});
  return dir;
}

export function writeBoard(root, {version, text}, legacy, home, recheck) {
  validate(text);
  localOnly(home);
  const check = () => {
    recheck();
    const latest = load(root, legacy);
    if (!version || version !== latest.version) reject('conflict');
    return latest;
  };
  const original = check();
  if (original.text === text) return boardOverview(root, legacy);
  const dir = directory(root, '.tiangong-dsh');
  const lock = assertSafeMemoryPath(root, join(dir, 'task-board.md.lock'));
  return withFileLockSync(lock, () => {
    const prior = check();
    if (prior.exists) {
      // 快照在 profile 内，避免把历史记录带入提交或写入外部目录。
      const folder = directory(home, join('tiangong', 'board-backups', workspaceIdentity(root)));
      const file = assertSafeMemoryPath(home, join(folder, digest(prior.text) + '.md'));
      const old = readStable(home, file, limit);
      if (old && !old.equals(Buffer.from(prior.text))) reject('conflict');
      if (!old) atomicWriteFileSync(file, prior.text, { beforeReplace() {
        assertSafeMemoryPath(home, file);
        if (lstatSync(file, {throwIfNoEntry:false})) reject('conflict');
      } });
      if (!readStable(home, file, limit)?.equals(Buffer.from(prior.text))) reject('conflict');
    }
    atomicWriteFileSync(assertSafeMemoryPath(root, name), text, {beforeReplace:check});
    const result = boardOverview(root, legacy);
    if (result.readOnly || result.text !== text) reject('conflict');
    return result;
  }, {timeoutMs:100});
}

export function recoverBoard(root, input, legacy, home, recheck) {
  const {ids, confirmed, version} = input;
  if (confirmed !== true || !Array.isArray(ids) || !ids.length || ids.length > 64
    || new Set(ids).size !== ids.length) reject('invalid-argument');
  const {text, version:current} = load(root, legacy);
  if (current !== version) reject('conflict');
  const activeLines = new Set();
  const prior = parseBoard(text, undefined, activeLines);
  const append = [];
  for (const id of ids) {
    const task = legacy.find(row => row.id === id);
    if (!task) reject('conflict');
    const marker = '<!-- tg-recovery-' + digest(JSON.stringify([id,task.title,task.dependsOn])) + ' -->';
    const title = task.title.replace(/[<>\[\]]/g,' ').replace(/\s+/g,' ').trim();
    const deps = task.dependsOn.length ? '（依赖 ' + task.dependsOn.join('、') + '）' : '';
    const body = id + ' · ' + title + deps + ' ' + marker;
    const matching = text.split(/\r?\n/).filter(line => line.includes(marker)
      || line.replace(/^\s*(?:[-+*]|\d+\.)\s+\[[ xX]\]\s+/, '').startsWith(id + ' · '));
    if (matching.length) {
      if (matching.length !== 1 || !activeLines.has(matching[0])
        || matching[0].replace(/^- \[[ xX]\] /, '') !== body) reject('conflict');
      continue;
    }
    append.push('- [ ] ' + body);
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const updated = append.length ? text + (text && !text.endsWith('\n') ? eol : '') + append.join(eol) + eol : text;
  // 未闭合的 Markdown 围栏会吞掉追加的复原项，交还用户处理。
  if (parseBoard(updated).pending !== prior.pending + append.length) reject('conflict');
  return writeBoard(root, {version, text:updated}, legacy, home, recheck);
}
