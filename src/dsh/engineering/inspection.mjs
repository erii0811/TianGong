import { isAbsolute, posix } from 'node:path';
import { redactSensitiveText } from '../../upstream/privacy-redact.mjs';
import { findCredentialsWithBidiCuts, stripControlAndBidi } from '../memory/types.mjs';
import { digest, readStable, reject } from './ledger.mjs';

const JS = /\.[cm]?[jt]sx?$/i;
const MAX_FILE = 256 * 1024;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_FILES = 256;
const MAX_SCOPE = 128;
const hash = value => digest(JSON.stringify(value));

function safeName(name) {
  if (typeof name !== 'string' || !name || name.length > 240 || /[\p{C}\p{Zl}\p{Zp}<>:"|?*\\]/u.test(name)
    || stripControlAndBidi(name) !== name || findCredentialsWithBidiCuts(name).length
    || redactSensitiveText(name) !== name) return false;
  return !name.split('/').some(part => !part || /[. ]$/.test(part)
    || /^(?:\.git|\.dsh|\.tiangong(?:-dsh)?|\.ssh|\.aws|\.gnupg|node_modules)$/i.test(part)
    || /^(?:\.env|\.npmrc|\.netrc|\.pypirc|id_rsa|id_ed25519|credentials|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part)
    || /\.(?:pem|key|pfx|p12)$/i.test(part));
}

// 只追踪可直接定位的 JS/TS 字面量。不执行源码，不解析包、别名、模板或拼接表达式。
function localImports(name, text) {
  const imports = new Set();
  function include(literal) {
    if (literal.at(-1) !== literal[0]) reject();
    const spec = literal.slice(1, -1);
    if (/^(?:file:|[a-z]:|\/)|\\/i.test(spec)) reject();
    if (!/^\.\.?\//.test(spec)) return;
    if (spec.length > 240 || /[%?#]/.test(spec)) reject();
    const file = posix.join(posix.dirname(name), spec);
    if (imports.has(file)) return;
    if (imports.size >= 32 || !safeName(file)) reject();
    imports.add(file);
  }
  const tokens = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:[^"\\\r\n]|\\[\s\S])*"?|'(?:[^'\\\r\n]|\\[\s\S])*'?|\x60(?:[^\x60\\]|\\[\s\S])*\x60?|[\w$]+|\S/g;
  let prev = '';
  let before = '';
  let pending = '';
  for (const [token] of text.matchAll(tokens)) {
    if (token.startsWith('//') || token.startsWith('/*')) continue;
    if (pending && token === ')') include(pending);
    pending = '';
    if (token.startsWith("'") || token.startsWith('"')) {
      if (prev === 'from' || prev === 'import') include(token);
      else if ((before === 'require' || before === 'import') && prev === '(') pending = token;
    }
    before = prev;
    prev = token;
  }
  return imports;
}

// 所有任务共享一次有界采样。沿局部引用广度遍历，Set 同时处理循环和重复引用。
function explore(root, tasks, read, dependenciesOnly = false) {
  if (!isAbsolute(root) || tasks.length > 64) reject();
  const cache = new Map();
  let remaining = MAX_BYTES;
  function sample(name) {
    if (cache.has(name)) return cache.get(name);
    if (cache.size >= MAX_FILES) return null;
    let result = null;
    try {
      const limit = Math.min(MAX_FILE, remaining);
      const bytes = read ? read(name) : readStable(root, name, limit);
      if (bytes && bytes.length <= limit) {
        remaining -= bytes.length;
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (text.includes('\0')) reject();
        result = {
          hash: digest(bytes), lines: text ? text.split('\n').length : 0,
          imports: JS.test(name) ? localImports(name, text) : [],
        };
      }
    } catch { /* 不回显文件、凭据或系统错误。覆盖不全的切片不得复用。 */ }
    cache.set(name, result);
    return result;
  }
  const scopes = new Map();
  for (const task of tasks) {
    const entry = /^node --test (?:--test-isolation=none )?([\w./-]+\.[cm]?js)$/.exec(task.command)?.[1];
    const declared = new Set(task.files);
    if (entry) declared.add(entry);
    const queue = new Set(declared);
    const files = new Map();
    let complete = true;
    for (const name of queue) {
      if (dependenciesOnly && declared.has(name) && !JS.test(name)) continue;
      if (!safeName(name)) { complete = false; continue; }
      const file = sample(name);
      if (!file) { complete = false; continue; }
      files.set(name, file);
      for (const dep of file.imports) {
        if (queue.size >= MAX_SCOPE && !queue.has(dep)) { complete = false; break; }
        queue.add(dep);
      }
    }
    scopes.set(task.id, { declared, files, complete });
  }
  return scopes;
}

// 无额外依赖时沿用旧验收指纹。空串表示拒绝采信，不能当成“无额外依赖”。
export function projectInputs(root, tasks, read) {
  const inputs = new Map();
  for (const [id, { declared, files, complete }] of explore(root, tasks, read, true)) {
    if (!complete) { inputs.set(id, ''); continue; }
    const extra = [...files].filter(([name]) => !declared.has(name));
    if (extra.length) inputs.set(id, hash(extra.map(([name, file]) => [name, file.hash])));
  }
  return inputs;
}

// 按用户请求临时生成，不监听目录，也不把源码或文件哈希交给客户端。
export function localGraph(root, tasks) {
  const paths = new Set();
  const edges = new Map();
  let limited = false;
  for (const { files, complete } of explore(root, tasks).values()) {
    if (!complete) limited = true;
    for (const [name, file] of files) {
      paths.add(name);
      for (const target of file.imports) {
        if (!files.has(target)) continue;
        if (edges.size >= 512) { limited = true; break; }
        edges.set(name + '\0' + target, [name, target]);
      }
    }
  }
  return { nodes: paths.size, edges: [...edges.values()], limited };
}

function summarize(scope, reviewFiles, invalidatedBy, needsTest, complete) {
  const details = [
    complete ? '仅作复核索引' : '范围不完整，需人工全量复核',
    '复核 ' + reviewFiles.length + '/' + scope.files.size,
    needsTest ? '需重新测试' : '测试以宿主回执为准',
  ];
  if (invalidatedBy.length) details.push('前置变化 ' + invalidatedBy.join(', '));
  const review = new Set(reviewFiles);
  const names = [...reviewFiles, ...[...scope.files.keys()].filter(name => !review.has(name))];
  for (const name of names) {
    const file = scope.files.get(name);
    details.push((review.has(name) ? '复核 ' : '未变 ') + (scope.declared.has(name) ? '' : '依赖 ')
      + name + ' (' + file.lines + 'L)');
  }
  let summary = '';
  for (const detail of details) {
    if (summary.length + detail.length > 1018) return summary + ' …';
    summary += (summary ? ' · ' : '') + detail;
  }
  return summary;
}

// 输入为 evaluate 已校验的任务图。快照只记录摘要，不能授予验收、读写权限或替代测试。
export function inspectProject(root, tasks, previous = {}) {
  const scopes = explore(root, tasks);
  const snapshot = { version: 1, root: digest(root), files: {}, tasks: {} };
  const prior = previous?.version === snapshot.version && previous.root === snapshot.root ? previous : {};
  const byId = new Map(tasks.map(task => [task.id, task]));
  const done = new Map();
  function visit(id) {
    if (done.has(id)) return done.get(id);
    const task = byId.get(id);
    const scope = scopes.get(id);
    const parents = task.dependsOn.map(visit);
    const invalidatedBy = parents.filter(item => item.changed).map(item => item.id);
    const complete = scope.complete && parents.every(item => item.complete) && !task.snapshotUnavailable;
    const names = [...scope.files.keys()];
    const shape = hash([id, task.title, task.acceptance, task.command, task.files, task.dependsOn, names]);
    const before = prior.tasks?.[id];
    const delta = [];
    const hashes = names.map(name => {
      const key = digest(name);
      const value = scope.files.get(name).hash;
      snapshot.files[key] = value;
      if (prior.files?.[key] !== value) delta.push(name);
      return value;
    });
    const fingerprint = complete ? hash([shape, hashes, task.proof, parents.map(item => item.fingerprint)]) : '';
    const changed = !complete || before?.fingerprint !== fingerprint || invalidatedBy.length > 0 || delta.length > 0;
    // 依赖图、验收条件、测试配置等变更无法缩到单文件时退回当前任务全量复核。
    const full = !complete || before?.shape !== shape || invalidatedBy.length || (changed && !delta.length);
    const reviewFiles = full ? names : delta;
    const reusedFiles = full ? [] : names.filter(name => !delta.includes(name));
    const receipt = task.receiptId ? digest(task.receiptId) : '';
    const stale = Boolean(receipt && before?.receipt === receipt && (changed || before.stale));
    const needsTest = !complete || !receipt || stale || (task.status !== 'verified' && !task.canVerify);
    const summary = summarize(scope, reviewFiles, invalidatedBy, needsTest, complete);
    snapshot.tasks[id] = { fingerprint, shape, receipt, stale };
    const item = { id, summary, fingerprint, complete, changed, reviewFiles, reusedFiles, invalidatedBy, needsTest };
    done.set(id, item);
    return item;
  }
  const items = tasks.map(task => visit(task.id));
  const reviewFiles = [...new Set(items.flatMap(item => item.reviewFiles))];
  const commands = [...new Set(tasks.filter(task => done.get(task.id).needsTest).map(task => task.command))];
  return { items, reviewFiles, commands, limited: items.some(item => !item.complete), snapshot };
}
