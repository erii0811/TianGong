/** 只读已获取的本地裸仓库。只解析树、普通 blob 和本分支维护的矩阵，不检出或执行候选代码。 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evidenceRows } from './check-acceptance.mjs';
import { UPSTREAM_WHITELIST } from './sync-upstream.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const pinned = '96a54ed1c03324a4bd69ae11f52d03c14b7328ea';
const prior = 'a0df6c9e2f495963f27ad99bb4b8b9146ef930fb';
const sha = /^[a-f0-9]{40}$/;
const source = /^src\/.*\.[cm]?[jt]sx?$/;
const digest = data => createHash('sha256').update(data).digest('hex');
const sorted = set => [...set].sort();
const local = path => readFileSync(join(root, path), 'utf8');
const decode = bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
const safePath = path => path.length <= 512 && !/[\p{C}\\:]/u.test(path)
  && !path.split('/').some(part => !part || part === '.' || part === '..');

function repository(directory) {
  assert.ok(directory && !directory.startsWith('-') && lstatSync(directory).isDirectory(), '需要独立裸仓库目录');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, { GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '' });
  const git = (args, input = '') => execFileSync('git', ['--git-dir=' + resolve(directory), ...args], {
    env, input, windowsHide: true, timeout: 30000, maxBuffer: 32 * 1024 * 1024, stdio: 'pipe',
  });
  const query = (...args) => decode(git(args)).trim();
  assert.equal(query('rev-parse', '--is-bare-repository'), 'true', '只接受裸仓库');
  const tip = query('rev-parse', '--verify', 'refs/heads/main^{commit}');
  assert.match(tip, sha);

  function load(commit) {
    assert.match(commit, sha);
    assert.equal(query('cat-file', '-t', commit), 'commit', '只接受本地提交对象');
    const files = new Map();
    const blobs = new Map();
    let bytes = 0;
    for (const line of decode(git(['ls-tree', '-rlz', commit])).split('\0')) {
      if (!line) continue;
      const [head, path] = line.split('\t');
      assert.ok(line.indexOf('\t') === line.lastIndexOf('\t') && safePath(path), '不安全的仓库路径');
      const [mode, , oid, size] = head.split(/\s+/);
      assert.match(oid, sha);
      files.set(path, mode + ':' + oid);
      if (!source.test(path) && !['package.json', 'hooks.json'].includes(path)) continue;
      assert.match(mode, /^100(?:644|755)$/, '待分析源码或清单必须是普通文件');
      bytes += Number(size);
      assert.ok(Number(size) <= 2 ** 20 && bytes <= 24 * 2 ** 20, '超出离线源码分析预算');
      blobs.set(path, { oid, size: Number(size) });
    }
    // 仅传对象 ID，按长度读帧，不把上游路径、脚本或提交说明插入命令。
    const raw = git(['cat-file', '--batch'], [...blobs.values()].map(b => b.oid).join('\n') + '\n');
    const texts = new Map();
    let offset = 0;
    for (const [path, { oid, size }] of blobs) {
      const end = raw.indexOf(10, offset);
      assert.ok(end > offset && raw.toString('ascii', offset, end) === oid + ' blob ' + size, '对象读取失败');
      const next = end + 1 + size;
      assert.equal(raw[next], 10, '对象截断');
      texts.set(path, decode(raw.subarray(end + 1, next)));
      offset = next + 1;
    }
    assert.equal(offset, raw.length);
    return { files, texts };
  }
  function compare(a, b) {
    const shared = query('merge-base', a, b);
    assert.ok(shared === a || shared === b, '候选与基线不在同一提交链');
    return Number(query('rev-list', '--count', a + '...' + b));
  }
  return { load, tip, compare };
}

// 检测直接导入、重导出、字面量 import() 和 require()。动态表达式仅报告，不尝试求值。
function references(text) {
  const imports = new Set();
  const tokens = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:[^"\\\r\n]|\\[\s\S])*"?|'(?:[^'\\\r\n]|\\[\s\S])*'?|\x60(?:[^\x60\\]|\\[\s\S])*\x60?|[\w$]+|=>|\S/g;
  const regexpBody = /(?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|[^\\[/\r\n])+\/[dgimsuvy]*/y;
  let prev = '', before = '', pending = '', dynamic = false;
  let match;
  while ((match = tokens.exec(text))) {
    let token = match[0];
    if (/^\/[/*]/.test(token)) continue;
    // 源码分析器自身也会使用匹配 import(...) 的正则，不能算作实际依赖。
    if (token === '/' && /^(?:[({[=,:;!?&|+*%~^-]|=>|return|throw|yield|case|await|void|typeof|else)?$/.test(prev)) {
      regexpBody.lastIndex = tokens.lastIndex;
      if (regexpBody.test(text)) {
        tokens.lastIndex = regexpBody.lastIndex;
        token = '<regexp>';
      }
    }
    if (/^\x60/.test(token) && token.includes('\u0024{') && /\b(?:require|import)\s*\(/.test(token)) dynamic = true;
    if (token === 'createRequire' || token === 'eval' || token === 'Function') dynamic = true;
    if (pending) {
      if (token === ')' || token === ',') imports.add(pending);
      else dynamic = true;
      pending = '';
    }
    const literal = /^['"]/.test(token) && token.at(-1) === token[0] ? token.slice(1, -1) : '';
    if (literal && (prev === 'from' || prev === 'import')) imports.add(literal);
    if (prev === '(' && (before === 'require' || before === 'import')) {
      if (literal) pending = literal;
      else dynamic = true;
    }
    before = prev;
    prev = token;
  }
  return { imports, dynamic: dynamic || Boolean(pending) };
}

function diff(before, after) {
  return {
    added: sorted([...after.keys()].filter(k => !before.has(k))),
    removed: sorted([...before.keys()].filter(k => !after.has(k))),
    modified: sorted([...after.keys()].filter(k => before.has(k) && before.get(k) !== after.get(k))),
  };
}

function inventory({ files, texts }, whitelist) {
  const pkg = JSON.parse(texts.get('package.json'));
  assert.equal(pkg.name, 'tiangong', '包名与上游不一致');
  assert.match(pkg.version, /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/);
  const sections = {};
  for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'scripts']) {
    const content = pkg[section] ?? {};
    assert.ok(typeof content === 'object' && !Array.isArray(content) && Object.values(content).every(v => typeof v === 'string'));
    sections[section] = new Map(Object.entries(content));
  }
  const hooks = texts.has('hooks.json') ? JSON.parse(texts.get('hooks.json')).tiangong : {};
  assert.ok(hooks && typeof hooks === 'object' && !Array.isArray(hooks));
  sections.hooks = new Map(Object.entries(hooks).map(([key, value]) => [key, JSON.stringify(value)]));
  const tools = sections.tools = new Map();
  const mcp = texts.get('src/mcp/server.mjs') ?? '';
  const registrations = [...mcp.matchAll(/\bserver\.registerTool\(\s*['"]([\w.-]+)['"]/g)];
  for (const [i, match] of registrations.entries()) {
    assert.ok(!tools.has(match[1]), '重复的工具名');
    // 同名注册区块变化也需要复核参数和行为，摘要本身不等同于接口不兼容。
    tools.set(match[1], digest(mcp.slice(match.index, registrations[i + 1]?.index)));
  }
  const cli = sections.cli = new Map();
  const schemas = sections.schemas = new Map();
  const exports = sections.exports = new Map();
  const edges = new Map();
  const unresolved = [];
  const deprecated = new Map();
  const issues = [];
  for (const file of whitelist) if (!texts.has(file)) issues.push({ file, reason: 'missing' });
  for (const [file, text] of texts) {
    if (!source.test(file)) continue;
    const { imports, dynamic } = references(text);
    const deps = [];
    if (dynamic) {
      unresolved.push(file);
      if (whitelist.has(file)) issues.push({ file, reason: 'dynamic' });
    }
    for (const spec of imports) {
      if (spec.startsWith('node:') && isBuiltin(spec)) continue;
      const path = posix.join(posix.dirname(file), spec);
      const relative = /^\.\.?\//.test(spec);
      if (relative && files.has(path)) deps.push(path);
      if (whitelist.has(file) && (!/^\.\/[\w.-]+\.mjs$/.test(spec) || !whitelist.has(path))) {
        issues.push({ file, reason: relative ? 'outside-whitelist' : 'external' });
      }
    }
    edges.set(file, deps);
    if (file.startsWith('src/cli/')) {
      for (const m of text.matchAll(/\b(?:command|cmd|subcommand)\s*===?\s*['"]([\w.-]+)['"]/g)) cli.set(file + '#' + m[1], true);
    }
    for (const m of text.matchAll(/^\s*export\s+((?:async\s+)?(?:const|let|var|function\*?|class|interface|type|enum))\s+([\w$]+)(\s*\([^)]{0,1024}\))?/gm)) {
      exports.set(file + '#' + m[2], m[1] + (m[3] || ''));
    }
    for (const m of text.matchAll(/\b(\w*(?:SCHEMA|FORMAT|STORE|CACHE)_VERSION)\s*=\s*['"]?([\d.]+)/g)) {
      schemas.set(file + '#' + m[1], m[2]);
    }
    if (/@deprecated\b|已废弃|已弃用/i.test(text)) deprecated.set(file, files.get(file));
  }
  return { version: pkg.version, sections, edges, unresolved, deprecated, issues };
}

const experiments = {
  U: '同一份匿名事件分别冷读、热读、增量读和强制重算，核对总量、缺失项与耗时。',
  M: '在临时双根保存、读取、撤销同一条合成记忆，检查脱敏、跨根隔离和恢复。',
  A: '用一组相关任务和一个独立任务跑验收，改变一处局部依赖，检查旧回执失效与独立任务保留。',
  Q: '向内存守卫提交一对安全与危险的合成请求，比较决策、提示、审计脱敏和同轮限制，不执行命令。',
  D: '在隔离配置启动本地样例，分别检查端口占用、健康响应与停止后的资源清理。',
  P: '用旧配置副本启动和重启，检查原生服务、迁移失败只读、双语槽位与卸载清理。',
  X: '对照可选服务缺失与模拟可用两种状态，检查默认无调用、权限限制及关闭清理。',
};

// 两棵树都参与传播，删除的入口和断开的依赖仍需复核。
export function compareSnapshots(base, next, rows, whitelist) {
  const before = inventory(base, whitelist);
  const after = inventory(next, whitelist);
  const interfaces = Object.fromEntries(Object.keys(before.sections)
    .map(key => [key, diff(before.sections[key], after.sections[key])]));
  const stats = {};
  const review = [];
  const touched = new Set();
  for (const file of sorted(new Set([...base.files.keys(), ...next.files.keys()]))) {
    const old = base.files.get(file), current = next.files.get(file);
    if (old === current) continue;
    const code = !old ? 'A' : !current ? 'D' : old.slice(0, 3) === current.slice(0, 3) ? 'M' : 'T';
    stats[code] = (stats[code] ?? 0) + 1;
    const ids = [...rows].filter(([, row]) => row.upstream === file).map(([id]) => id);
    review.push({ file, code, ids });
    touched.add(file);
  }
  const affected = new Set(touched);
  for (const { edges } of [before, after]) {
    const parents = new Map();
    for (const [path, deps] of edges) for (const dep of deps) {
      if (!parents.has(dep)) parents.set(dep, []);
      parents.get(dep).push(path);
    }
    const queue = new Set(touched);
    for (const file of queue) for (const parent of parents.get(file) ?? []) queue.add(parent);
    for (const path of queue) affected.add(path);
  }
  const scenarios = [];
  for (const [id, row] of rows) {
    if (!affected.has(row.upstream)) continue;
    const change = !next.files.has(row.upstream) ? 'removed' : touched.has(row.upstream) ? 'direct' : 'dependency';
    scenarios.push({ id, ...row, change });
  }
  return {
    version: after.version, baseVersion: before.version, files: next.files.size, groups: rows.size,
    tests: [...next.files.keys()].filter(x => x.startsWith('test/')).length, stats,
    tools: [...after.sections.tools.keys()], interfaces, deprecationSignals: diff(before.deprecated, after.deprecated),
    closure: { checked: whitelist.size, issues: after.issues }, unresolvedImports: after.unresolved,
    review, scenarios, unmapped: review.filter(row => !row.ids.length).map(row => row.file),
    experiments: Object.fromEntries([...new Set(scenarios.map(row => row.id[0]))].map(group => [group, experiments[group]])),
    behavior: '未验证。文件、导出名、注册区块与弃用标记只用于选择复核范围。动态、间接注册和运行时配置需人工补查。',
    followUp: [
      '逐项复核未映射、删除及弃用信号，补充场景和验收表。保留不适用项的原因。',
      '按场景 tests 前缀运行本地回归，先在隔离宿主复现实例，再比较候选适配的同一输入、输出、成本和卸载结果。',
      '重新检查目标宿主的原生服务、槽位、权限和工具契约，原生能力覆盖原有场景后再评估简化或取消适配。',
      '检查依赖、锁文件、许可证和存储格式。用数据副本演练旧版读取、损坏只读与回滚，闭包异常不得直接复用。',
      '记录版本与精确提交、差异、验证结果和回滚依据。人工审核通过后才可升级并更新矩阵与复用账本。',
    ],
  };
}

function matrix(files) {
  const acceptance = evidenceRows();
  const rows = new Map();
  for (const line of local('docs/INHERITANCE.md').split(/\r?\n/)) {
    if (!/^\| [A-Z]\d{2} \|/.test(line)) continue;
    const [, id, upstream, target] = line.split('|').map(s => s.replaceAll(String.fromCharCode(96), '').trim());
    assert.ok(files.has(upstream) && safePath(target), id + ' 无效映射');
    const path = join(root, target.startsWith('scripts/') ? '' : 'src/dsh', target);
    assert.ok(target === '无' || ['', '.js', '.mjs'].some(ext => existsSync(path + ext)), id + ' 本地实现不存在');
    const [status, scenario, cases] = acceptance.get(id);
    rows.set(id, { upstream, target, status, scenario, tests: cases.split('<br>').map(s => s.slice(1, -1)) });
  }
  assert.equal(rows.size, acceptance.size);
  return rows;
}

export function checkInheritance(args) {
  assert.ok(args.length === 1 || args.length === 2, '用法 node scripts/check-inheritance.mjs <裸仓库> [完整提交]');
  const [directory, candidate = pinned] = args;
  assert.match(candidate, sha);
  const repo = repository(directory);
  const baseline = candidate === pinned ? prior : pinned;
  const commitsApart = repo.compare(baseline, candidate);
  const base = repo.load(baseline);
  const next = repo.load(candidate);
  const reuse = baseline === prior ? base : candidate === prior ? next : repo.load(prior);
  const rows = matrix((candidate === pinned ? next : base).files);
  const whitelist = new Set(UPSTREAM_WHITELIST.map(item => 'src/core/' + item.name));
  const ledger = new Map();
  for (const line of local('docs/REUSE.md').split(/\r?\n/)) {
    if (!line.startsWith('| ' + String.fromCharCode(96) + 'src/upstream/')) continue;
    const [, file, upstream, checksum] = line.split('|').map(s => s.replaceAll(String.fromCharCode(96), '').trim());
    assert.ok(!ledger.has(file) && upstream === file.replace('src/upstream/', 'src/core/') && whitelist.has(upstream));
    ledger.set(file, checksum);
  }
  assert.equal(ledger.size, whitelist.size);
  const modules = readdirSync(join(root, 'src/upstream')).sort();
  assert.deepEqual(modules, UPSTREAM_WHITELIST.map(item => item.name).sort());
  const changedModules = [];
  for (const name of modules) {
    const file = 'src/upstream/' + name;
    const path = 'src/core/' + name;
    assert.ok(lstatSync(join(root, file)).isFile());
    const actual = digest(readFileSync(join(root, file)));
    assert.equal(actual, ledger.get(file), file + ' 白名单哈希不符');
    assert.equal(digest(reuse.texts.get(path)), actual, '历史来源不匹配');
    if (!next.texts.has(path) || digest(next.texts.get(path)) !== actual) changedModules.push(name);
  }
  return { candidate, baseline, localMain: repo.tip, commitsApart, matrixBaseline: pinned, reuseBaseline: prior,
    changedModules, ...compareSnapshots(base, next, rows, whitelist) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(checkInheritance(process.argv.slice(2)), null, 2));
  } catch {
    console.error('离线核验失败，请检查参数、裸仓库对象、矩阵及复用账本。仅支持完整的 40 位小写十六进制提交号。');
    process.exitCode = 1;
  }
}
