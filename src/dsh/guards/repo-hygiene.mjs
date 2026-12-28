/** 只读提交前扫描。暂存区直接读 Git 对象，不用工作树覆盖待提交版本。 */
import { execFileSync } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  BIDI_CONTROL_RE, WIN_USER_PATH_RE, POSIX_USER_PATH_RE, SECRET_PLACEHOLDER_RE,
  findCredentials, isPlaceholderUsername,
} from '../../upstream/privacy-redact.mjs';
import { matchGlob } from '../../upstream/path-glob.mjs';
import { findCredentialsWithBidiCuts, redactTextForOutput } from '../memory/types.mjs';
import { sourceFile } from './session-input.mjs';

const MAX_BYTES = 1024 * 1024;
const MAX_BATCH = 8 * MAX_BYTES;
const RULE_FILE = /(?:^|\/)(?:(?:AGENTS|CLAUDE|GEMINI)\.md|rules\/[^/]+\.md)$/i;
const TEST_FILE = /(?:^|\/)(?:tests?|spec|__tests__|__fixtures__|fixtures?)(?:\/|$)|\.(?:spec|test)\./i;

// 宿主可能通过 GIT_CONFIG_COUNT 注入 HTTP 或凭据助手。仅检查键名，绝不读出配置值。
export function unsupportedGitEnvironment(env = process.env) {
  if (Object.keys(env).some(k => /^GIT_(?:DIR|COMMON_DIR|INDEX_FILE|WORK_TREE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG_PARAMETERS|NAMESPACE|PREFIX|GLOB_PATHSPECS|NOGLOB_PATHSPECS|LITERAL_PATHSPECS|ICASE_PATHSPECS)$/i.test(k))) return true;
  const count = Number(env.GIT_CONFIG_COUNT ?? 0);
  if (!Number.isSafeInteger(count) || count < 0 || count > 256) return true;
  for (let i = 0; i < count; i++) {
    if (!/^(?:http|credential)\./i.test(env['GIT_CONFIG_KEY_' + i])) return true;
  }
  return false;
}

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

// 只读 Git 元数据。避免 status/diff-files 触发工作树过滤器。交接材料只返回数量。
export function handoffInventory(root,files,read) {
  try {
    const dir=lstatSync(join(root,'.git'),{throwIfNoEntry:false});
    if (!dir) return {kind:'absent'};
    if (!dir.isDirectory() || unsupportedGitEnvironment()) return {kind:'unknown'};
    const list=args=>{
      const bytes=git(root,args);
      if (!isUtf8(bytes)) throw Error();
      const result=bytes.toString('utf8').split('\0');
      if (result.pop()!=='' || result.length>100000) throw Error();
      return result;
    };
    const index=()=>list(['ls-files','-z','--stage','--']);
    const original=index();
    const entries=new Map(), conflicts=new Set();
    for (const row of original) {
      const m=/^(\d+) ([a-f0-9]{40,64}) ([0-3])\t([\s\S]+)$/.exec(row);
      if (!m) throw Error();
      if (m[3]!=='0') conflicts.add(m[4]);
      else entries.set(m[4],{mode:m[1],oid:m[2]});
    }
    const staged=list(['diff','--cached','--no-ext-diff','--no-textconv','--no-renames','--name-only','-z','--']).length;
    const untracked=list(['ls-files','--others','--exclude-standard','-z','--']).length;
    let changed=0, budget=16*1024*1024;
    for (const file of files) {
      const entry=entries.get(file);
      const bytes=read(root,file,Math.min(4*1024*1024,budget));
      if (!bytes || !entry || !/^100(?:644|755)$/.test(entry.mode)) { changed++; continue; }
      budget-=bytes.length;
      const actual=createHash(entry.oid.length===40?'sha1':'sha256').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
      if (actual!==entry.oid) changed++;
    }
    if (index().join('\0')!==original.join('\0')) throw Error();
    return {kind:'scoped',staged,untracked,conflicts:conflicts.size,changed,checked:files.size};
  } catch { return {kind:'unknown'}; }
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

// --raw 和 --numstat 同一次取样。先读每个文件的对象、类型和路径，再读行数。
// NUL 分隔，不按空格、制表符或换行拆文件名。非法编码、冲突和特殊模式交给人工处理。
function changedFiles(cwd, base, paths = []) {
  const bytes = git(cwd, ['diff', '--raw', '--numstat', '-z', '--no-abbrev', '--no-relative',
    '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', base, '--', ...paths]);
  if (!isUtf8(bytes)) throw new Error('Invalid Git path encoding');
  const entries = bytes.toString().split('\0');
  const files = [];
  let i = 0;
  while (entries[i]?.startsWith(':')) {
    const [before, mode, oldOid, oid, status] = entries[i++].split(' ');
    const path = entries[i++];
    if (!path || !/^[AMDT]$/.test(status) || !/^:(?:100[0-7]{3}|000000)$/.test(before)
      || !/^(?:100[0-7]{3}|000000)$/.test(mode) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) {
      throw new Error('Unsupported Git entry');
    }
    files.push({ path, before, mode, oldOid, oid, deleted: status === 'D' });
  }
  for (const file of files) {
    const stat = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entries[i++]);
    if (!stat || stat[3] !== file.path) throw new Error('Missing Git stats');
    file.lines = stat[1] === '-' ? 0 : Number(stat[1]) + Number(stat[2]);
  }
  if (entries.length !== i + 1 || entries[i] !== '') throw new Error('Incomplete Git stats');
  return files;
}

function candidates(root, cwd, head, { includeTracked, paths, include }) {
  if (!includeTracked && !paths.length) return { staged: changedFiles(root, '--cached'), working: [] };

  // 只读解析 -a、--only 和 --include。首次提交没有 HEAD，用只计算不写入的空树作基线。
  // diff 读取工作树前排除可能调用本地程序的转换器。直接检查索引无需调用转换器。
  const keys = git(root, ['config', '--name-only', '--list', '-z']).toString().split('\0');
  if (keys.some(key => /^filter\..+\.(clean|process)$/i.test(key))) throw new Error('Unsafe filter');
  const base = head || git(root, ['hash-object', '-t', 'tree', '--stdin'], '').toString().trim();
  const working = changedFiles(cwd, base, paths);
  const staged = [];
  if (include) {
    const selected = new Set(git(cwd, ['ls-files', '--cached', '--full-name', '-z',
      ...(head ? ['--with-tree=' + head] : []), '--', ...paths]).toString().split('\0'));
    for (const file of changedFiles(root, '--cached')) if (!selected.has(file.path)) staged.push(file);
  }
  if (working.length) {
    const input = working.map(file => file.path).join('\0') + '\0';
    const attrs = git(root, ['check-attr', '-z', '--stdin', 'filter', 'working-tree-encoding'], input).toString().split('\0');
    if (attrs.length !== 6 * working.length + 1) throw new Error('Incomplete Git attributes');
    for (let i = 2; i < attrs.length; i += 3) {
      if (!['unspecified', 'unset'].includes(attrs[i])) throw new Error('Unknown working tree conversion');
    }
  }
  return { staged, working };
}

function* stagedContents(root, files) {
  const wanted = files.filter(item => !item.deleted);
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
      if (end < 0 || buffer.toString('ascii', offset, end) !== item.oid + ' blob ' + item.bytes
        || buffer[end + 1 + item.bytes] !== 10) throw new Error('Incomplete blob');
      offset = end + 1;
      yield [item.path, buffer.subarray(offset, offset + item.bytes)];
      offset += item.bytes + 1;
    }
  }
  for (let i = 0; i < wanted.length; i++) {
    const bytes = lengths[i];
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_BYTES) throw new Error('Unknown blob size');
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
  const text = bytes.toString('utf8');
  const add = (level, label) => report(level, path, label);
  if (findCredentials(text).some(({ start, end }) => !SECRET_PLACEHOLDER_RE.test(text.slice(start, end)))) {
    add('block', '疑似明文凭据');
  }
  if (bytes.includes(0)) return;
  if (text.search(BIDI_CONTROL_RE) !== -1) add('block', 'Unicode Bidi 控制字符');
  if (/\.json$/i.test(path) && text.startsWith('\uFEFF')) add('block', 'JSON UTF-8 BOM');
  if (rules.ignore?.some((pattern) => matchGlob(pattern, path))) return;
  if (!TEST_FILE.test(path) && hasPersonalPath(text)) add(personalLevel(), '个人绝对路径');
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

// 复审索引最多记录 128 个候选的摘要和短相对名。完整指纹、卫生检查和证据门禁不受此上限影响。
function reviewScope(base, candidates) {
  if (candidates.length > 128) return null;
  const hash = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
  const files = candidates.map(({ path, mode, oldOid, oid, workingDigest }) => ({
    id: hash(path),
    version: hash([mode, oldOid, workingDigest ?? oid]),
    label: /^[\p{L}\p{N}_./-]{1,96}$/u.test(path) && !/(?:^|\/)\./.test(path)
      && !findCredentialsWithBidiCuts(path).length && redactTextForOutput(path) === path ? path : '',
  }));
  return { base: hash(base), files };
}

export function inspectRepoHygiene(cwd, {
  personalPaths = 'remote_only', includeTracked = false, paths = [], include = false, hygiene = true, requiresLive,
  collectReviewScope = false,
} = {}) {
  const block = [];
  const warn = [];
  const result = { root: '', block, warn, files: 0, changedLines: 0, complete: false, fingerprint: '' };
  const report = (level, path, label) => {
    const findings = level === 'block' ? block : warn;
    if (findings.length >= 12) return;
    const safe = redactTextForOutput(path).replace(/\s+/g, ' ').slice(0, 100);
    findings.push(label + '（' + safe + '）');
  };
  try {
    if (!cwd || !isAbsolute(cwd) || /^[\\/]{2}/.test(cwd) || !statSync(cwd, { throwIfNoEntry: false })?.isDirectory()
      || unsupportedGitEnvironment()) {
      return result;
    }
    const info = git(cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--revs-only',
      'HEAD', '--symbolic-full-name', 'HEAD']).toString().trimEnd().split(/\r?\n/);
    if (![2, 4].includes(info.length) || !isAbsolute(info[0]) || !isAbsolute(info[1])) return result;
    const root = realpathSync(info[0]);
    const identity = statSync(root, { bigint: true });
    const fingerprint = createHash('sha256');
    const bind = value => fingerprint.update(JSON.stringify(value)).update('\0');
    bind([info, String(identity.dev), String(identity.ino)]);
    result.root = root;
    const { staged, working } = candidates(root, cwd, info[2], { includeTracked, paths, include });
    bind([staged, working]);
    if (requiresLive) {
      result.liveRequired = requiresLive(root,[...staged,...working].map(file=>file.path));
      bind(result.liveRequired);
    }
    for (const file of [...staged, ...working]) {
      if (sourceFile(file.path)) {
        result.files++;
        result.changedLines += file.lines;
      }
    }
    const rules = hygiene ? loadRules(root) : {};
    bind(rules);
    const policy = rules.personalPaths || personalPaths;
    let remote;
    const personalLevel = () => policy === 'always' || (policy === 'remote_only'
      && (remote ??= git(root, ['remote']).toString().trim())) ? 'block' : 'warn';
    if (hygiene) {
      for (const [path, bytes] of stagedContents(root, staged)) inspectFile(root, path, bytes, rules, personalLevel, report);
    }
    for (const file of working) {
      const { path, deleted } = file;
      if (deleted) continue;
      const bytes = readLocal(root, path, MAX_BYTES);
      if (!bytes) return result;
      file.workingDigest = createHash('sha256').update(bytes).digest('hex');
      bind([path, file.workingDigest]);
      if (hygiene) inspectFile(root, path, bytes, rules, personalLevel, report);
    }
    if (collectReviewScope) {
      result.reviewScope = reviewScope([info, String(identity.dev), String(identity.ino), cwd,
        includeTracked, include, paths], [...staged, ...working]);
    }
    result.fingerprint = fingerprint.digest('hex');
    result.complete = true;
  } catch {
    // 未完成的扫描不能当成干净结果。Git 错误输出可能包含敏感内容，不回显。
  }
  return result;
}
