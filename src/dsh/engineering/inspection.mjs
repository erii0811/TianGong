import { lstatSync } from 'node:fs';
import { isAbsolute, join, posix } from 'node:path';
import { redactSensitiveText } from '../../upstream/privacy-redact.mjs';
import { findCredentialsWithBidiCuts, stripControlAndBidi } from '../memory/types.mjs';
import { assertSafeMemoryPath } from '../memory/paths.mjs';
import { digest, readStable, reject } from './ledger.mjs';

const JS = /\.[cm]?[jt]sx?$/i;
const MAX_FILE = 256 * 1024;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_FILES = 256;
const MAX_SCOPE = 128;
const EXTENSIONS = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx', '.json'];
const hash = value => digest(JSON.stringify(value));

function safeName(name) {
  if (typeof name !== 'string' || !name || name.length > 240 || /[\p{C}\p{Zl}\p{Zp}<>:"|?*\\]/u.test(name)
    || stripControlAndBidi(name) !== name || findCredentialsWithBidiCuts(name).length
    || redactSensitiveText(name) !== name) return false;
  return !name.split('/').some(part => !part || /[. ]$/.test(part)
    || /^(?:\.git|\.dsh|\.tiangong(?:-dsh)?|\.ssh|\.aws|\.gnupg|node_modules)$/i.test(part)
    || /^(?:\.env|\.npmrc|\.netrc|\.pypirc|id_rsa|id_ed25519|credentials|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part)
    || /\.(?:pem|key|pfx|p12|node)$/i.test(part));
}

// 只追踪 JS/TS 字面量。未知表达式单独标记，绝不按字符串前缀猜测目标。
function localImports(name, text) {
  const imports = new Set();
  function include(literal) {
    if (literal.length < 2 || literal.at(-1) !== literal[0]) reject();
    const spec = literal.slice(1, -1);
    if (/^(?:file:|[a-z]:|\/)|\\/i.test(spec)) reject();
    if (spec !== '.' && spec !== '..' && !/^\.\.?\//.test(spec)) return;
    if (spec.length > 240 || /[%?#]/.test(spec)) reject();
    // Explicit "." and ".." resolve directories, never the adjacent <name>.js.
    const file = posix.join(posix.dirname(name), /(?:^|\/)\.{1,2}$/.test(spec) ? spec + '/' : spec);
    if (imports.has(file)) return;
    if (imports.size >= 32 || !safeName(file.replace(/\/$/, ''))) reject();
    imports.add(file);
  }
  const tokens = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:[^"\\\r\n]|\\[\s\S])*"?|'(?:[^'\\\r\n]|\\[\s\S])*'?|\x60(?:[^\x60\\]|\\[\s\S])*\x60?|[\w$]+|\S/g;
  let prev = '';
  let before = '';
  let receiver = '';
  let argument = false;
  let unknown = false;
  let pending = '';
  for (const [token] of text.matchAll(tokens)) {
    if (token.startsWith('//') || token.startsWith('/*')) continue;
    if (pending) {
      if (token === ')' || token === ',') include(pending);
      else unknown = true;
      pending = '';
    }
    const quoted = token.startsWith("'") || token.startsWith('"');
    if (argument) {
      if (quoted || (token.startsWith('`') && !token.includes('${'))) pending = token;
      else unknown = true;
    } else if (quoted && (prev === 'from' || prev === 'import')) include(token);
    argument = token === '(' && ((before !== '.' && (prev === 'require' || prev === 'import'))
      || (receiver === 'module' && before === '.' && prev === 'require'));
    receiver = before;
    before = prev;
    prev = token;
  }
  return { imports, unknown: unknown || argument || !!pending };
}

// 每次采样独立解析。只接受唯一的仓内候选，目录含包入口时不猜测运行时加载规则。
function localResolver(root) {
  const resolved = new Map();
  let probes = 1024;
  function probe(parent, name) {
    if (--probes < 0) reject();
    const stat = lstatSync(join(parent, name), { throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isDirectory()) return 'directory';
    if (stat.isFile() && stat.nlink === 1) return 'file';
    reject();
  }
  return spec => {
    if (posix.extname(spec) && !spec.endsWith('/')) return spec;
    if (resolved.has(spec)) return resolved.get(spec);
    const path = spec.replace(/\/$/, '');
    const name = posix.basename(path);
    const parent = assertSafeMemoryPath(root, posix.dirname(path), { expectDirectory: true, allowMissing: false });
    const kind = probe(parent, name);
    const candidates = [];
    if (!spec.endsWith('/')) {
      if (probe(parent, name + '.node')) reject();
      if (kind === 'file') candidates.push(path);
      for (const ext of EXTENSIONS) {
        if (probe(parent, name + ext) === 'file') candidates.push(path + ext);
      }
    }
    if (kind === 'directory') {
      const dir = assertSafeMemoryPath(root, path, { expectDirectory: true, allowMissing: false });
      if (probe(dir, 'package.json') || probe(dir, 'index.node')) reject();
      for (const ext of EXTENSIONS) {
        if (probe(dir, 'index' + ext) === 'file') candidates.push(path + '/index' + ext);
      }
    }
    if (candidates.length !== 1 || !safeName(candidates[0])) reject();
    resolved.set(spec, candidates[0]);
    return candidates[0];
  };
}

// 所有任务共享一次有界采样。沿局部引用广度遍历，Set 同时处理循环和重复引用。
function explore(root, tasks, read, dependenciesOnly = false) {
  if (!isAbsolute(root) || tasks.length > 64) reject();
  const cache = new Map();
  const resolveLocal = localResolver(root);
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
        const refs = JS.test(name) ? localImports(name, text) : { imports: [] };
        result = {
          hash: digest(bytes), lines: text ? text.split('\n').length : 0,
          imports: new Set([...refs.imports].map(resolveLocal)), unknown: refs.unknown,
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
export function projectInputs(root, tasks, read, uncertain) {
  const inputs = new Map();
  for (const [id, { declared, files, complete }] of explore(root, tasks, read, true)) {
    if (!complete) { inputs.set(id, ''); continue; }
    if ([...files.values()].some(file=>file.unknown)) uncertain?.add(id);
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
      if (file.unknown) limited = true;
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
  if ([...scope.files.values()].some(file => file.unknown)) details.push('动态路径需人工补查');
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
