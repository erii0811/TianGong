/** 只读提交前扫描。暂存区直接读 Git 对象，不用工作树覆盖待提交版本。 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  BIDI_CONTROL_RE, WIN_USER_PATH_RE, POSIX_USER_PATH_RE, SECRET_PLACEHOLDER_RE,
  findCredentials, isPlaceholderUsername,
} from '../../upstream/privacy-redact.mjs';
import { matchGlob } from '../../upstream/path-glob.mjs';
import { redactTextForOutput } from '../memory/types.mjs';

const MAX_BYTES = 1024 * 1024;
const MAX_BATCH = 8 * MAX_BYTES;
const EXCLUDED = /(?:^|\/)(?:\.git|node_modules|dist)(?:\/|$)/i;
const RULE_FILE = /(?:^|\/)(?:(?:AGENTS|CLAUDE|GEMINI)\.md|rules\/[^/]+\.md)$/i;
const TEST_FILE = /(?:^|\/)(?:tests?|spec|__tests__|__fixtures__|fixtures?)(?:\/|$)|\.(?:spec|test)\./i;

function git(root, args, input) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
  Object.assign(env, {
    GIT_NO_LAZY_FETCH: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1',
  });
  return execFileSync('git', ['-C', root, '-c', 'core.fsmonitor=false', ...args], {
    shell: false, windowsHide: true, timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'],
    env, input, maxBuffer: MAX_BATCH + MAX_BYTES,
  });
}

// 拒绝越界、符号链接和 Windows 目录联接。项目规则、清单、工作树共用同一只读边界。
function localPath(root, path, fileOnly = true) {
  if (!root || !path || isAbsolute(path) || path.includes('\0') || /^[\\/]{2}/.test(root)) return '';
  const rel = relative(root, resolve(root, path));
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return '';
  let current = root;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    if (lstatSync(current).isSymbolicLink()) return '';
  }
  if (fileOnly && !lstatSync(current).isFile()) return '';
  return current;
}

function readLocal(root, path, limit) {
  const file = localPath(root, path);
  if (!file || lstatSync(file).size > limit) return null;
  const buffer = readFileSync(file);
  return buffer.length <= limit ? buffer : null;
}

export function reviewChecklist(root) {
  for (const path of ['docs/review-checklist.md', '.tiangong-dsh/review-checklist.md', '.tiangong/review-checklist.md']) {
    try {
      if (localPath(root, path)) return path;
    } catch {
      // 缺失时继续向兼容目录只读查找。
    }
  }
  return '';
}

function loadRules(root) {
  for (const path of ['.tiangong-dsh/hygiene.json', '.tiangong/hygiene.json']) {
    try {
      const bytes = readLocal(root, path, 65536);
      if (!bytes) return {};
      const raw = JSON.parse(bytes.toString('utf8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
      const globs = (list) => Array.isArray(list)
        ? list.filter((s) => typeof s === 'string' && s.length > 0 && s.length <= 200).slice(0, 64) : [];
      // 只允许有界字面量，不执行来自仓库的正则表达式或代码。
      const custom = Array.isArray(raw.customRules) ? raw.customRules.slice(0, 32).flatMap((rule) => {
        const pattern = rule?.pattern ?? rule?.literal;
        if (typeof pattern !== 'string' || !pattern.trim() || pattern.length > 256) return [];
        const severity = rule.severity ?? rule.level ?? 'warn';
        if (!['warn', 'block'].includes(severity)) return [];
        return [{ pattern, severity, files: globs(rule.files ?? (rule.glob ? [rule.glob] : [])) }];
      }) : [];
      return {
        ignore: globs(raw.ignore),
        noEmoji: raw.noEmoji === true ? ['**'] : globs(raw.noEmoji),
        personalPaths: ['always', 'warn_only', 'remote_only'].includes(raw.personalPaths) ? raw.personalPaths : undefined,
        custom,
      };
    } catch (error) {
      if (error?.code !== 'ENOENT') return {};
    }
  }
  return {};
}

function stagedFiles(root) {
  const entries = git(root, ['diff', '--cached', '--raw', '-z', '--no-abbrev',
    '--no-renames', '--no-ext-diff', '--no-textconv', '--diff-filter=ACMRT', '--']).toString('utf8').split('\0');
  const files = [];
  for (let i = 0; i + 1 < entries.length; i += 2) {
    const [, mode, , oid] = entries[i].split(' ');
    files.push({ path: entries[i + 1], oid, regular: /^100[0-7]{3}$/.test(mode) && /^[a-f0-9]{40,64}$/.test(oid) });
  }
  return files;
}

function* stagedContents(root, files) {
  const wanted = files.filter((item) => item.regular && !EXCLUDED.test(item.path));
  if (!wanted.length) return;
  const input = wanted.map((item) => item.oid).join('\n') + '\n';
  const lengths = git(root, ['cat-file', '--batch-check=%(objectsize)'], input).toString().trim().split('\n').map(Number);
  // 分批读取原始 blob，用字节长度分帧，避免按文件启动进程或解析文件名中的换行。
  let batch = [];
  let size = 0;
  function* flush() {
    const buffer = git(root, ['cat-file', '--batch'], batch.map((item) => item.oid).join('\n') + '\n');
    let offset = 0;
    for (const item of batch) {
      const end = buffer.indexOf(10, offset);
      if (end < 0 || buffer.toString('ascii', offset, end) !== item.oid + ' blob ' + item.bytes) return;
      offset = end + 1;
      yield [item.path, buffer.subarray(offset, offset + item.bytes)];
      offset += item.bytes + 1;
    }
  }
  for (let i = 0; i < wanted.length; i++) {
    const bytes = lengths[i];
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_BYTES) continue;
    if (size + bytes + 96 > MAX_BATCH) {
      yield* flush();
      batch = [];
      size = 0;
    }
    batch.push({ ...wanted[i], bytes });
    size += bytes + 96;
  }
  if (batch.length) yield* flush();
}

function* worktreeContents(root, trackedOnly, selected) {
  const names = (args) => git(root, args).toString('utf8').split('\0').filter(Boolean);
  const paths = selected ?? new Set(names(['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--']));
  if (!trackedOnly && !selected) {
    for (const path of names(['ls-files', '--others', '--exclude-standard', '-z'])) paths.add(path);
  }
  for (const path of paths) {
    if (EXCLUDED.test(path)) continue;
    try {
      const bytes = readLocal(root, path, MAX_BYTES);
      if (bytes) yield [path, bytes];
    } catch {
      // 已删除、无法读取或正在变动的文件不影响其余扫描。
    }
  }
}

function hasPersonalPath(text) {
  for (const match of text.matchAll(WIN_USER_PATH_RE)) if (!isPlaceholderUsername(match[2])) return true;
  for (const match of text.matchAll(POSIX_USER_PATH_RE)) if (!isPlaceholderUsername(match[3])) return true;
  return false;
}

function brokenLink(root, path, text) {
  let checked = 0;
  for (const match of text.matchAll(/\]\(\s*<?([^>\s)#?]{1,512})/g)) {
    if (++checked > 128) break;
    const target = match[1];
    if (/^(?:[a-z]+:|\/|\\|#)/i.test(target)) continue;
    try {
      if (!localPath(root, join(dirname(path), decodeURIComponent(target)), false)) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function inspectFile(root, path, bytes, rules, personalLevel, report) {
  if (bytes.includes(0) || rules.ignore?.some((pattern) => matchGlob(pattern, path))) return;
  const text = bytes.toString('utf8');
  const add = (level, label) => report(level, path, label, bytes);
  if (findCredentials(text).some(({ start, end }) => !SECRET_PLACEHOLDER_RE.test(text.slice(start, end)))) {
    add('block', '疑似明文凭据');
  }
  if (text.search(BIDI_CONTROL_RE) !== -1) add('block', 'Unicode Bidi 控制字符');
  if (/\.json$/i.test(path) && text.startsWith('\uFEFF')) add('block', 'JSON UTF-8 BOM');
  if (!TEST_FILE.test(path) && hasPersonalPath(text)) add(personalLevel, '个人绝对路径');
  if (RULE_FILE.test(path)) {
    if (bytes.length > 24576) add('block', '规则文件超过 24 KB');
    else if (bytes.length > 16384) add('warn', '规则文件超过 16 KB');
  }
  if (/\.mdx?$/i.test(path) && brokenLink(root, path, text)) add('warn', '本地链接可能失效');
  if (rules.noEmoji?.some((glob) => matchGlob(glob, path)) && /\p{Extended_Pictographic}/u.test(text)) {
    add('warn', '项目规则不建议使用表情符号');
  }
  for (const rule of rules.custom || []) {
    if (rule.files.length && !rule.files.some((glob) => matchGlob(glob, path))) continue;
    if (text.includes(rule.pattern)) add(rule.severity, '命中项目自定义规则');
  }
}

export function inspectRepoHygiene(cwd, { personalPaths = 'remote_only', includeTracked = false, paths = [], include = false } = {}) {
  const block = [];
  const warn = [];
  let root = cwd;
  let fingerprint;
  const report = (level, path, label, bytes) => {
    const findings = level === 'block' ? block : warn;
    if (level === 'block') (fingerprint ??= createHash('sha256')).update(path).update(label).update(bytes);
    if (findings.length >= 12) return;
    const safe = redactTextForOutput(path).replace(/\s+/g, ' ').slice(0, 100);
    findings.push(label + '（' + safe + '）');
  };
  try {
    if (!cwd || !isAbsolute(cwd) || /^[\\/]{2}/.test(cwd)) return { root: '', block, warn, fingerprint: '' };
    if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return { root: '', block, warn, fingerprint: '' };
    root = realpathSync(git(cwd, ['rev-parse', '--show-toplevel']).toString().trimEnd());
    const rules = loadRules(root);
    const policy = rules.personalPaths || personalPaths;
    const remote = policy === 'remote_only' && git(root, ['remote']).toString().trim();
    const personalLevel = policy === 'always' || remote ? 'block' : 'warn';
    const files = stagedFiles(root);
    // Git 按调用目录解析 pathspec，--full-name 把匹配项还原为仓库内路径。
    // -a 以当前跟踪文件为准。--include 保留其余暂存项，显式路径默认只提交匹配项。
    let selected;
    if (paths.length) {
      selected = new Set(git(cwd, ['ls-files', '--cached', '--full-name', '-z', '--', ...paths])
        .toString('utf8').split('\0').filter(Boolean));
    } else if (includeTracked) {
      selected = new Set(files.map(entry => entry.path));
      const names = git(root, ['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--']);
      for (const name of names.toString('utf8').split('\0')) if (name) selected.add(name);
    }
    if (!selected || include) {
      const staged = selected ? files.filter(entry => !selected.has(entry.path)) : files;
      for (const [path, bytes] of stagedContents(root, staged)) inspectFile(root, path, bytes, rules, personalLevel, report);
    }
    if (selected || !files.length) {
      for (const [path, bytes] of worktreeContents(root, includeTracked, selected)) inspectFile(root, path, bytes, rules, personalLevel, report);
    }
  } catch {
    // Git 不可用或扫描中断时保留已确认缺陷，不暴露命令错误、仓库路径或原文。
  }
  return { root, block, warn, fingerprint: block.length ? fingerprint.digest('hex') : '' };
}
