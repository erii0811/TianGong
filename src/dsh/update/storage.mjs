// 发布包按只读快照管理。已有目录（包括用户的开发检出）绝不覆盖或删除。
import { lstatSync, realpathSync, readFileSync, readdirSync, mkdirSync, writeFileSync, mkdtempSync, renameSync, existsSync } from 'node:fs';
import { resolve, join, dirname, relative, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { inspectRelease, packageEntries } from '../../../scripts/release-attestation.mjs';
import { compareVersions, updateMode, verifyReceipt, validateKeys } from './feed.mjs';
import { PACKAGE_NAME } from '../shared/constants.mjs';

export function ensure(ok) {
  if (!ok) throw new Error('Update precondition failed');
}

export function local(path, directory = false) {
  ensure(typeof path === 'string' && isAbsolute(path) && resolve(path) === path
    && !/^(?:\\\\|\/\/)/.test(path) && !/(?:^|[\\/])\.tiangong(?:-dsh)?(?:[\\/]|$)/i.test(path));
  const stat = lstatSync(path);
  ensure((directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1)
    && realpathSync.native(path) === path);
  return stat;
}

export function distribution(archive, sha256) {
  local(archive);
  const meta = inspectRelease(archive);
  ensure(sha256 === meta.artifact && compareVersions(meta.version, meta.version) === 0);
  const entries = new Map(packageEntries(archive, sha256));
  const pkg = JSON.parse(entries.get('package.json'));
  ensure(pkg.type === 'module' && pkg.dsh?.bundle?.patch === './cordis.patch.yml'
    && pkg.dsh.client?.platform === 'web' && pkg.dsh.compatibility?.dshReleases?.['0.3.0-rc.1'] === 'compatible'
    && !['dependencies','peerDependencies','optionalDependencies','bundledDependencies','bundleDependencies','bin','workspaces']
      .some(key => Object.hasOwn(pkg, key))
    && !Object.keys(pkg.scripts ?? {}).some(k => /^(?:pre|post)?(?:install|prepare|pack|publish|publishOnly|uninstall|dependencies)$/i.test(k)));
  ensure(entries.get('cordis.patch.yml')?.toString().replaceAll('\r\n','\n').trim() ===
    "- insert:\n    - id: tiangong-dsh\n      name: '@erii0811/tiangong-dsh'");
  return { entries, version: meta.version };
}

function verifyTree(path, entries, installed = false) {
  const dirs = new Set(['']);
  for (const [name, bytes] of entries) {
    const file = join(path, name);
    for (let d = dirname(relative(path, file)); d !== '.'; d = dirname(d)) dirs.add(d);
    // pnpm may hard-link an installed file to its store. Read only, never write
    // through this tree. Controller-owned snapshots still forbid hard links.
    const stat = installed ? lstatSync(file) : local(file);
    ensure(stat.isFile() && (!installed || realpathSync.native(file) === file) &&
      stat.size === bytes.length && readFileSync(file).equals(bytes));
  }
  function scan(dir) {
    local(dir, true);
    for (const child of readdirSync(dir)) {
      const full = join(dir, child), name = relative(path, full);
      if (dirs.has(name)) scan(full);
      else ensure(entries.has(name.replaceAll('\\','/')));
    }
  }
  scan(path);
}

export function installedTree(profile, name) {
  local(profile, true);
  const modules = join(profile, 'node_modules');
  local(modules, true);
  const link = join(modules, name);
  const actual = realpathSync.native(link);
  if (actual !== link) {
    const store = join(modules, '.pnpm');
    local(store, true);
    const parts = relative(store, actual).split(/[\\/]/);
    ensure(parts.length === 4 && parts[0] !== '..' && parts.slice(1).join('/') === 'node_modules/' + name);
  }
  local(actual, true);
  return actual;
}

export function primaryTree(profile) {
  const path = installedTree(profile, PACKAGE_NAME);
  // In DSH rc.1 an isolated pnpm junction can keep serving the previous
  // module after a successful manager switch. Never start that transaction.
  ensure(path === join(profile, 'node_modules', PACKAGE_NAME));
  return path;
}

export function verifyInstalled(profile, item) {
  const { entries, version } = distribution(item.archive, item.sha256);
  ensure(item.version === version);
  verifyTree(primaryTree(profile), entries, true);
}

export function snapshot(policy, ref, activate) {
  const { initial, root, keys, mode } = policy;
  let { path, archive, sha256 } = initial ?? {};
  if (ref !== null) {
    ensure(typeof ref.slot === 'string' && /^slot-[0-9a-f]{64}$/.test(ref.slot));
    const dir = join(root, ref.slot);
    local(dir, true);
    archive = join(dir, 'release.tgz');
    path = join(dir, 'plugin');
    // 过期后仍可恢复已接受的旧包。新激活必须再次检查当前时间、渠道与版本。
    const s = verifyReceipt(ref.envelope, activate ? { keys, mode, current: activate.current, channel: activate.channel }
      : { keys, mode, current: '0.0.0-alpha.0', channel: 'rc', archived: true, now: ref.envelope.statement.issuedAt });
    sha256 = s.sha256;
    ensure(ref.slot === 'slot-' + sha256 && local(archive).size === s.bytes);
  }
  local(path, true);
  const { entries, version } = distribution(archive, sha256);
  if (ref !== null) ensure(ref.envelope.statement.version === version);
  verifyTree(path, entries);
  if (ref?.sourceId !== undefined) {
    ensure(!activate && mode === 'github' && policy.profile && /^[a-f0-9]{64}$/.test(ref.sourceId));
    return { path, version, sha256, archive, sourceId: ref.sourceId };
  }
  return { path, version, sha256 };
}

export function stage(policy, update, trust) {
  const s = verifyReceipt(update.envelope, { current: trust.current, channel: trust.channel,
    mode: policy.mode, keys: policy.keys });
  ensure(update.bytes.length === s.bytes);
  local(policy.root, true);
  // 反复切换渠道或取消待安装包后，相同摘要复用已核验快照，绝不重写。
  const ref = { slot: 'slot-' + s.sha256, envelope: update.envelope };
  const destination = join(policy.root, ref.slot);
  if (existsSync(destination)) {
    snapshot(policy, ref, trust);
    return ref;
  }
  const dir = mkdtempSync(join(policy.root, 'staging-'));
  const archive = join(dir, 'release.tgz');
  const options = { flag: 'wx', mode: 0o600, flush: true };
  writeFileSync(archive, update.bytes, options);
  const { entries, version } = distribution(archive, s.sha256);
  ensure(version === s.version);
  for (const [file, bytes] of entries) {
    const target = join(dir, 'plugin', file);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    local(dirname(target), true);
    writeFileSync(target, bytes, options);
  }
  renameSync(dir, destination);
  return ref;
}

// 事务锁与持久日志分离。进程退出自动释放锁，重启仍能识别未完成的切换。
export function acquire(policy) {
  const mode = updateMode(policy);
  if (mode === 'signed') validateKeys(policy.keys);
  const initial = policy.initial?.sha256 ?? null;
  ensure(initial !== null || (mode === 'github' && policy.profile));
  local(policy.root, true);
  const open = name => {
    const path = join(policy.root, name);
    if (existsSync(path)) local(path);
    return new DatabaseSync(path);
  };
  const lease = open('controller.lock.db');
  let journal;
  const close = () => { try { journal?.close(); } finally { lease.close(); } };
  try {
    lease.exec('BEGIN EXCLUSIVE');
    journal = open('journal.db');
    journal.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS state(id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
    const value = journal.prepare('SELECT value FROM state WHERE id=1').get()?.value;
    const state = value === undefined ? {
      initial, mode, enabled: true, channel: policy.channel ?? 'stable',
      active: null, pending: null, switching: false, rejected: null, lastCheck: null,
    } : JSON.parse(value);
    ensure((state.mode ?? 'signed') === mode && state.initial === initial && ['stable','rc'].includes(state.channel)
      && (initial !== null || state.active || (!state.pending && !state.switching))
      && typeof state.enabled === 'boolean' && typeof state.switching === 'boolean'
      && (!state.switching || state.pending) && (state.lastCheck === null || Number.isSafeInteger(state.lastCheck)));
    const write = journal.prepare('INSERT OR REPLACE INTO state VALUES(1,?)');
    return { state, save: value => write.run(JSON.stringify(value)), close };
  } catch (error) { close(); throw error; }
}
