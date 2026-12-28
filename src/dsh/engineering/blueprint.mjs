import { workspaceIdentity } from './claims.mjs';
import { projectInputs } from './inspection.mjs';
import { opendirSync } from 'node:fs';
import { matchesGlob } from 'node:path';
import { redactSensitiveText } from '../../upstream/privacy-redact.mjs';
import { findCredentialsWithBidiCuts, stripControlAndBidi } from '../memory/types.mjs';
import { assertSafeMemoryPath } from '../memory/paths.mjs';
import { digest, readStable, reject } from './ledger.mjs';

const DAY = 24 * 60 * 60 * 1000;
const TEST = /^(?:npm test|node --test(?: --test-isolation=none)?(?: ([\w./-]+\.[cm]?js))?|(?:python -m )?pytest|cargo test|go test \.\/\.\.\.)$/;
const MANIFESTS = {
  node: ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'],
  npm: ['jest', 'vitest', 'vite'].flatMap(name =>
    ['js', 'ts', 'mjs', 'cjs', 'mts', 'cts', 'json'].map(ext => name + '.config.' + ext)),
  python: ['pyproject.toml', 'pytest.ini', 'requirements.txt', 'setup.cfg', 'tox.ini'],
  cargo: ['Cargo.toml', 'Cargo.lock'],
  go: ['go.mod', 'go.sum'],
};

function text(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) reject();
  if (/[\x00-\x1f\x7f]/.test(value) || value !== stripControlAndBidi(value)
    || findCredentialsWithBidiCuts(value).length || redactSensitiveText(value) !== value) reject('secret-detected');
  return value.trim();
}

function key(value) {
  const id = text(value, 64);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id) || Object.hasOwn(Object.prototype, id)) reject();
  return id;
}

function fileName(value) {
  const path = text(value, 240).replaceAll('\\', '/');
  if (/[<>:"|?*]/.test(path) || path.split('/').some((part) => !part
    || /[. ]$/.test(part) || /^(?:\.git|\.tiangong(?:-dsh)?|\.env(?:\..*)?|con|prn|aux|nul|com\d|lpt\d)$/i.test(part))) {
    reject('path-violation');
  }
  return path;
}

function list(raw, parse) {
  if (!Array.isArray(raw) || raw.length > 64) reject();
  const values = raw.map(parse);
  if (values.length !== new Set(values).size) reject();
  return values.sort();
}

export function testCommand(value) {
  if (typeof value !== 'string' || value.length > 256) return '';
  const result = TEST.exec(value.trim());
  if (!result || (result[0].includes('--test-isolation=none') && !result[1]) || result[1]?.startsWith('-')) return '';
  if (result[1]) fileName(result[1]);
  return result[0];
}

export function plan(root, payload) {
  const title = text(payload.title, 160);
  if (!Array.isArray(payload.tasks) || payload.tasks.length > 64) reject();
  let totalFiles = 0;
  const tasks = payload.tasks.map((item) => {
    const id = key(item?.id);
    const files = list(item.files, fileName);
    const resources = list(item.resources ?? [], value => {
      const name = text(value,96).toLowerCase();
      if (!/^[\w.-]+:[\w./-]+$/.test(name) || name.includes('..')) reject();
      return name;
    });
    const command = testCommand(text(item.command ?? 'npm test', 256));
    totalFiles += files.length;
    if (!files.length || !command || totalFiles > 128) reject();
    for (const path of files) assertSafeMemoryPath(root, path);
    return { id, title: text(item.title, 160), acceptance: text(item.acceptance, 512),
      dependsOn: list(item.dependsOn ?? [], key), command, files,
      ...(resources.length ? {resources}:{}), ...(item.liveRequired === true ? {liveRequired:true}:{}) };
  });
  const byId = new Map(tasks.map((item) => [item.id, item]));
  if (byId.size !== tasks.length) reject();
  const done = new Set();
  const stack = new Set();
  function visit(id) {
    if (done.has(id)) return;
    if (stack.has(id) || !byId.has(id)) reject('invalid-dependency');
    stack.add(id);
    for (const dependency of byId.get(id).dependsOn) visit(dependency);
    stack.delete(id);
    done.add(id);
  }
  for (const task of tasks) visit(task.id);
  return { title, tasks };
}

function manifests(command) {
  if (command.endsWith('pytest')) return MANIFESTS.python;
  if (command === 'cargo test') return MANIFESTS.cargo;
  if (command === 'go test ./...') return MANIFESTS.go;
  return command === 'npm test' ? [...MANIFESTS.node, ...MANIFESTS.npm] : MANIFESTS.node;
}

// npm test 的包脚本也必须直接调用测试器。打印伪造的摘要、命令串和自定义包装均不采信。
function npmRunner(raw) {
  try {
    const scripts = JSON.parse(raw.toString('utf8')).scripts;
    if (scripts.pretest || scripts.posttest || typeof scripts.test !== 'string') return false;
    // A limit on parallel files does not change discovery. The manifest itself remains fingerprinted.
    const command = scripts.test.replace(/^node --test --test-concurrency=[1-9]\d? /,'node --test ');
    return /^(?:node --test(?: (?:[\w.-]+\/)*[\w.*-]+\.[cm]?js)*|vitest run|jest)$/.test(command)
      && !command.includes('..') ? command : '';
  } catch { return false; }
}

// 自动发现命令必须连同测试入口集合一起校验。超出小项目预算时要求显式指定测试文件。
function discoverTests(root, command) {
  const chosen = [];
  const explicit = command.startsWith('node --test ') ? command.slice(12).split(' ') : [];
  const pending = [''];
  let count = 0;
  let dirs = 0;
  while (pending.length) {
    const path = pending.pop();
    if (++dirs > 128) return null;
    const directory = opendirSync(path ? assertSafeMemoryPath(root, path, { expectDirectory: true, allowMissing: false }) : root);
    try {
      let entry;
      while ((entry = directory.readSync())) {
        if (++count > 4096) return null;
        // 不把其他测试器的排除规则施加到 Node 自动发现的目录。
        if (/^(?:\.git|\.tiangong(?:-dsh)?|node_modules)$/.test(entry.name)) continue;
        if (command === 'cargo test' && entry.name === 'target') continue;
        if (command.endsWith('pytest') && /^(?:\.venv|__pycache__)$/.test(entry.name)) continue;
        const name = path ? path + '/' + entry.name : entry.name;
        if (entry.isSymbolicLink()) return null;
        if (entry.isDirectory()) { pending.push(name); continue; }
        if (!entry.isFile()) continue;
        const test = explicit.length ? explicit.some(pattern => matchesGlob(name, pattern))
          : command.endsWith('pytest') ? /(?:^|\/)(?:test[^/]*|[^/]+_test|conftest)\.py$/i.test(name)
          : command === 'cargo test' ? /\.rs$/.test(name)
          : command === 'go test ./...' ? /_test\.go$/.test(name)
          : /(?:^|\/)(?:tests?|__tests__|spec)\/.*\.[cm]?[jt]sx?$|(?:^|[./_-])(?:test|spec)(?:[._-][^/]*)?\.[cm]?[jt]sx?$/i.test(name);
        if (test) chosen.push(fileName(name));
        if (chosen.length > 256) return null;
      }
    } finally { directory.closeSync(); }
  }
  if (!chosen.length || explicit.some(pattern => !chosen.some(name => matchesGlob(name, pattern)))) return null;
  return chosen.sort();
}

// 只在总览、蓝图写入和明确命中声明命令时采样。一个文件在本次采样内最多读一次。
export function snapshot(root, tasks, command = '') {
  const files = new Map();
  const proofs = new Map();
  const byId = new Map(tasks.map((task) => [task.id, task]));
  let remaining = 16 * 1024 * 1024;
  let safeNpm = false;
  const entries = new Map();
  const content = new Map();
  function hash(path) {
    if (!files.has(path)) {
      let value = '';
      try {
        const bytes = readStable(root, path, Math.min(remaining, 4 * 1024 * 1024));
        if (bytes !== null) {
          remaining -= bytes.length;
          value = digest(bytes);
          content.set(path, bytes);
          if (path === 'package.json') safeNpm = npmRunner(bytes);
        } else {
          value = null;
        }
      } catch { /* 不可读、超限、硬链接或竞态都不能作为有效快照。 */ }
      files.set(path, value);
    }
    return files.get(path);
  }
  function entriesFor(command) {
    if (command === 'npm test') hash('package.json');
    const runner = command === 'npm test' ? safeNpm : command;
    if (!entries.has(runner)) {
      try { entries.set(runner, runner ? discoverTests(root, runner) : null); }
      catch { entries.set(runner, null); }
    }
    return entries.get(runner);
  }
  // 自动发现的 JS 测试与显式入口共用依赖采样。仅扩展取证范围，绝不扩展任务文件授权。
  const scopes = tasks.map(task => {
    if (!['node --test', 'npm test'].includes(task.command)) return task;
    const tests = entriesFor(task.command);
    return tests ? { ...task, files: [...task.files, ...tests] } : task;
  });
  const local = projectInputs(root, scopes, name => {
    if (hash(name) === '') reject('evidence-unavailable');
    return content.get(name) ?? null;
  });
  content.clear();
  function proof(task) {
    if (proofs.has(task.id)) return proofs.get(task.id);
    const dependencies = task.dependsOn.map((id) => proof(byId.get(id)));
    const extraTest = TEST.exec(task.command)?.[1];
    const inputs = [...task.files, ...(extraTest ? [extraTest] : [])].map(hash);
    if (local.has(task.id)) inputs.push(local.get(task.id));
    const config = manifests(task.command).map(hash);
    const tests = extraTest ? [] : entriesFor(task.command)?.map(name => [name, hash(name)]) ?? null;
    const valid = tests && tests.every(([, value]) => value) && dependencies.every(Boolean) && inputs.every(Boolean) && !config.includes('')
      && (task.command !== 'npm test' || safeNpm);
    const value = valid ? digest(JSON.stringify([task, inputs, config, dependencies, tests])) : '';
    proofs.set(task.id, value);
    return value;
  }
  for (const task of tasks) if (!command || command === task.command) proof(task);
  return { files, proofs };
}

export function evaluate(root, data, now = Date.now()) {
  const { files, proofs } = snapshot(root, data.tasks);
  const byId = new Map(data.tasks.map((task) => [task.id, task]));
  const rows = new Map();
  const receipts = data.runs.filter((item) => item.at).map((run) => ({
    id: run.id, command: run.command, at: run.at,
    valid: false, taskIds: [], passed: run.passed,
  }));
  // 只提示没有前后依赖的交叉职责。排好顺序的任务可以重用同一文件。
  const ancestors = new Map();
  function parents(id) {
    if (ancestors.has(id)) return ancestors.get(id);
    const set = new Set();
    for (const dep of byId.get(id).dependsOn) {
      set.add(dep);
      for (const inherited of parents(dep)) set.add(inherited);
    }
    ancestors.set(id, set);
    return set;
  }
  const owners = new Map();
  const overlap = new Map(data.tasks.map(item => [item.id, new Set()]));
  for (const { id, files } of data.tasks) for (const file of files) {
    const key = process.platform === 'win32' ? file.toLowerCase() : file;
    if (!owners.has(key)) owners.set(key, new Set());
    for (const other of owners.get(key)) {
      if (other === id || parents(id).has(other) || parents(other).has(id)) continue;
      overlap.get(other).add(id);
      overlap.get(id).add(other);
    }
    owners.get(key).add(id);
  }
  let workspace;
  if (data.runs.length) {
    try { workspace = workspaceIdentity(root); }
    catch { /* Unavailable workspace cannot substantiate a previous run. */ }
  }
  function evaluateTask(task) {
    const { id, command } = task;
    if (rows.has(id)) return rows.get(id);
    const proof = proofs.get(id);
    const prior = data.accepted[id];
    const last = data.runs.find((run) => run.command === command);
    const hasReceipt = Boolean(proof && workspace && last?.workspace === workspace && last.passed > 0
      && last.at && last.at <= now && now - last.at <= DAY && last.proofs?.[id] === proof);
    const blockedBy = task.dependsOn.filter((dep) => evaluateTask(byId.get(dep)).status !== 'verified');
    if (hasReceipt) {
      const receipt = receipts.find((run) => run.id === last.id);
      receipt.taskIds.push(id);
      receipt.valid = true;
    }
    const verified = hasReceipt && prior?.proof === proof && prior.receiptId === last.id && !blockedBy.length;
    const status = blockedBy.length ? 'blocked' : verified ? 'verified' : prior ? 'stale' : 'ready';
    const changedFiles = [];
    const reusedFiles = [];
    for (const path of task.files) {
      if (files.get(path) && prior?.files[path] === files.get(path)) reusedFiles.push(path);
      else changedFiles.push(path);
    }
    const row = { ...task, status, blockedBy, changedFiles, reusedFiles,
      snapshotUnavailable: !proof, sharedWith: [...overlap.get(id)],
      canVerify: hasReceipt && !blockedBy.length && !verified,
      verifiedAt: verified ? prior.at : null, receiptId: hasReceipt ? last.id : null };
    rows.set(id, row);
    return row;
  }
  return { tasks: data.tasks.map(evaluateTask), receipts, files, proofs };
}
