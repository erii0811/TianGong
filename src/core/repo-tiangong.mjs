/**
 * 天工（TianGong）仓库级目录 <仓库>/.tiangong/ 契约与一次性迁移（方案 §2.2）
 * - 仓库共享经验 memory.json、仓库策略 policy.json、卫生规则 hygiene.json、审查清单 review-checklist.md、
 *   设计系统 design-system.md、蓝图 / 执行板 / 接力 / 暂停状态、开发服务器配置 launch.json
 * - 天工首次在仓库运行时把 .claude/ 下的天工文件移到 .tiangong/：改动留在工作区由用户提交；
 *   源文件原本被 Git 忽略的，目标路径写入 .git/info/exclude，保持原有入库与忽略状态
 * - .claude/launch.json 属于外部工具的配置，不移动，作为外部来源继续读取
 * - 零第三方依赖，全链路 Fail-Open
 */

import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync
} from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { atomicWriteFileSync, withFileLockSync } from './atomic-fs.mjs';
import { mergeRepoMigrationStatus } from './migration-status.mjs';
import { resolveTiangongHome } from './tiangong-home.mjs';
import { normalizeWorkspaceRoot, workspaceHash as computeWorkspaceHash } from './workspace-key.mjs';

export const REPO_TIANGONG_DIRNAME = '.tiangong';

export const REPO_FILE_NAMES = Object.freeze({
  memory: 'memory.json',
  policy: 'policy.json',
  hygiene: 'hygiene.json',
  reviewChecklist: 'review-checklist.md',
  designSystem: 'design-system.md',
  blueprint: 'swarm-blueprint.json',
  board: 'execution-board.md',
  relayState: 'relay-state.json',
  pauseCheckpoint: 'pause-checkpoint.md',
  launch: 'launch.json'
});

/**
 * 仓库相对路径（正斜杠）：如 REPO_REL.board === '.tiangong/execution-board.md'
 */
export const REPO_REL = Object.freeze(Object.fromEntries(
  Object.entries(REPO_FILE_NAMES).map(([key, name]) => [key, `${REPO_TIANGONG_DIRNAME}/${name}`])
));

/**
 * 蓝图、执行板、接力与暂停状态等过程文件（脏树判定与写入范围校验时忽略）
 */
export const REPO_PROCESS_FILE_REL_PATHS = Object.freeze([
  REPO_REL.blueprint,
  REPO_REL.relayState,
  REPO_REL.board,
  REPO_REL.pauseCheckpoint
]);

/**
 * 旧位置（.claude/ 下的文件名）到新位置键名的迁移表；launch.json 不在表内
 */
export const LEGACY_REPO_FILE_MOVES = Object.freeze([
  Object.freeze({ legacy: 'tiangong-memory.json', key: 'memory' }),
  Object.freeze({ legacy: 'tiangong.json', key: 'policy' }),
  Object.freeze({ legacy: 'hygiene.json', key: 'hygiene' }),
  Object.freeze({ legacy: 'review-checklist.md', key: 'reviewChecklist' }),
  Object.freeze({ legacy: 'design-system.md', key: 'designSystem' }),
  Object.freeze({ legacy: 'swarm-blueprint.json', key: 'blueprint' }),
  Object.freeze({ legacy: 'execution-board.md', key: 'board' }),
  Object.freeze({ legacy: 'relay-state.json', key: 'relayState' }),
  Object.freeze({ legacy: 'pause-checkpoint.md', key: 'pauseCheckpoint' })
]);

const LEGACY_DIRNAME = '.claude';
/**
 * 外部来源：其他工具（如 Claude Desktop）的开发服务器配置，只读继续读取
 */
export const EXTERNAL_LAUNCH_REL = `${LEGACY_DIRNAME}/launch.json`;
const MIGRATE_LOCK_NAME = '.migrate.lock';
const DOCS_CHECKLIST_REL = 'docs/review-checklist.md';
const MAX_POLICY_PEEK_BYTES = 64 * 1024;
const GIT_TIMEOUT_MS = 4000;
// 进程内：已确认无需迁移的仓库（键为规范根路径 + .claude 目录 mtime）
const checkedRepos = new Map();
const MAX_CHECKED_REPOS = 256;

export function getRepoTiangongDir(workspaceRoot) {
  const root = String(workspaceRoot || '').trim();
  if (!root) return '';
  return join(resolve(root), REPO_TIANGONG_DIRNAME);
}

/**
 * 仓库内天工文件的绝对路径：key 取 REPO_FILE_NAMES 的键
 */
export function getRepoTiangongPath(workspaceRoot, key) {
  const dir = getRepoTiangongDir(workspaceRoot);
  const name = REPO_FILE_NAMES[key];
  return dir && name ? join(dir, name) : '';
}

/**
 * 外部来源 .claude/launch.json 的绝对路径（只读）
 */
export function getExternalLaunchJsonPath(workspaceRoot) {
  const root = String(workspaceRoot || '').trim();
  return root ? join(resolve(root), LEGACY_DIRNAME, 'launch.json') : '';
}

function isInside(root, target) {
  const rel = relative(resolve(root), resolve(target));
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}

function readJsonSafe(filePath, maxBytes = MAX_POLICY_PEEK_BYTES) {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    const buf = readFileSync(filePath);
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return null;
    const parsed = JSON.parse(buf.toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 解析仓库审查清单路径：policy.json 的 reviewChecklist（仓库内相对 .md 路径）> .tiangong/review-checklist.md >
 * docs/review-checklist.md（已存在才返回）。{ path, rel, exists, source }；writable 为 true 时缺省返回 .tiangong 下的新路径
 */
export function resolveReviewChecklistPath(workspaceRoot, { forWrite = false } = {}) {
  const root = String(workspaceRoot || '').trim();
  if (!root) return { path: '', rel: '', exists: false, source: '' };
  const absRoot = resolve(root);
  const policy = readJsonSafe(getRepoTiangongPath(absRoot, 'policy'));
  const configured = typeof policy?.reviewChecklist === 'string' ? policy.reviewChecklist.trim().replace(/\\/g, '/') : '';
  if (configured && /\.md$/i.test(configured) && !isAbsolute(configured) && !configured.split('/').includes('..')) {
    const abs = join(absRoot, configured);
    if (isInside(absRoot, abs)) {
      return { path: abs, rel: configured, exists: existsSync(abs), source: 'policy' };
    }
  }
  const own = getRepoTiangongPath(absRoot, 'reviewChecklist');
  if (existsSync(own)) return { path: own, rel: REPO_REL.reviewChecklist, exists: true, source: 'tiangong' };
  const docs = join(absRoot, 'docs', 'review-checklist.md');
  if (existsSync(docs)) return { path: docs, rel: DOCS_CHECKLIST_REL, exists: true, source: 'docs' };
  if (forWrite) return { path: own, rel: REPO_REL.reviewChecklist, exists: false, source: 'tiangong' };
  return { path: '', rel: '', exists: false, source: '' };
}

/**
 * 设计系统路径：.tiangong/design-system.md > 根目录 DESIGN.md（已存在才返回）
 */
export function resolveDesignSystemPath(workspaceRoot) {
  const root = String(workspaceRoot || '').trim();
  if (!root) return '';
  const own = getRepoTiangongPath(root, 'designSystem');
  if (existsSync(own)) return own;
  const design = join(resolve(root), 'DESIGN.md');
  return existsSync(design) ? design : '';
}

/**
 * 判断仓库内相对路径是否已被 Git 跟踪（不是 Git 仓库或出错时返回 false）
 */
export function isGitTracked(root, relPath) {
  try {
    git(root, ['ls-files', '--error-unmatch', '--', relPath]);
    return true;
  } catch {
    return false;
  }
}

function git(root, args, { input } = {}) {
  return execFileSync('git', ['-c', 'core.quotePath=false', '-C', root, ...args], {
    encoding: 'utf8',
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'],
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    ...(input === undefined ? {} : { input })
  });
}

function detectGitIgnored(root, relPaths) {
  try {
    git(root, ['rev-parse', '--is-inside-work-tree']);
  } catch {
    return { isRepo: false, ignored: new Set() };
  }
  let out = '';
  try {
    out = git(root, ['check-ignore', '--stdin'], { input: `${relPaths.join('\n')}\n` });
  } catch (err) {
    // check-ignore 无命中时退出码为 1
    out = typeof err?.stdout === 'string' ? err.stdout : '';
  }
  const ignored = new Set(out.split(/\r?\n/).map((l) => l.trim().replace(/\\/g, '/')).filter(Boolean));
  return { isRepo: true, ignored };
}

/**
 * 把仓库相对路径追加到 .git/info/exclude（已存在的条目不重复写；不是 Git 仓库或失败时返回空数组）
 */
export function appendGitInfoExclude(root, relPaths, comment = '天工：.claude/ 迁移到 .tiangong/ 后保持原有忽略状态') {
  if (relPaths.length === 0) return [];
  try {
    let excludePath = git(root, ['rev-parse', '--git-path', 'info/exclude']).trim();
    if (!excludePath) return [];
    if (!isAbsolute(excludePath)) excludePath = join(root, excludePath);
    mkdirSync(join(excludePath, '..'), { recursive: true });
    let existing = '';
    try {
      existing = readFileSync(excludePath, 'utf8');
    } catch {
      existing = '';
    }
    const lines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
    const added = [];
    for (const rel of relPaths) {
      const entry = `/${rel}`;
      if (lines.has(entry) || lines.has(rel)) continue;
      added.push(entry);
    }
    if (added.length > 0) {
      const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
      appendFileSync(excludePath, `${prefix}# ${comment}\n${added.join('\n')}\n`, 'utf8');
    }
    return added;
  } catch {
    return [];
  }
}

function sameFileContent(a, b) {
  try {
    const ba = readFileSync(a);
    const bb = readFileSync(b);
    return ba.length === bb.length && ba.equals(bb);
  } catch {
    return false;
  }
}

function legacyToNewRel(legacyRel) {
  const norm = String(legacyRel || '').replace(/\\/g, '/');
  for (const move of LEGACY_REPO_FILE_MOVES) {
    if (norm === `${LEGACY_DIRNAME}/${move.legacy}`) return REPO_REL[move.key];
  }
  return '';
}

/**
 * 迁移后改写过程状态文件里记录的旧相对路径（接力状态的 boardFile / charterFiles 等字符串值）
 */
function rewriteMovedPathsInJson(filePath) {
  const doc = readJsonSafe(filePath, 4 * 1024 * 1024);
  if (!doc) return false;
  let changed = false;
  const walk = (node) => {
    if (typeof node === 'string') {
      const mapped = legacyToNewRel(node);
      if (mapped) {
        changed = true;
        return mapped;
      }
      return node;
    }
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(node)) out[k] = walk(v);
      return out;
    }
    return node;
  };
  const next = walk(doc);
  if (changed) atomicWriteFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`);
  return changed;
}

function listLegacyCandidates(absRoot) {
  const legacyDir = join(absRoot, LEGACY_DIRNAME);
  const out = [];
  for (const move of LEGACY_REPO_FILE_MOVES) {
    const src = join(legacyDir, move.legacy);
    let st;
    try {
      st = lstatSync(src);
    } catch {
      continue;
    }
    out.push({ ...move, src, isFile: st.isFile(), isSymlink: st.isSymbolicLink() });
  }
  return out;
}

/**
 * 把仓库 .claude/ 下的天工文件移到 .tiangong/（幂等）：
 * 目标不存在 -> 移动；目标已存在且内容相同 -> 删除旧文件；内容不同 -> 保留两份并记为冲突；符号链接 -> 跳过
 * 返回 { ok, state: nothing | migrated | partial, moved, deduplicated, conflicts, skipped, excluded }
 */
export function migrateRepoTiangongFiles(workspaceRoot, { tiangongHome, now = Date.now(), recordStatus = true } = {}) {
  let absRoot;
  let wsHash = '';
  try {
    absRoot = normalizeWorkspaceRoot(workspaceRoot, { collapseWorktree: false, requireExists: true });
    wsHash = computeWorkspaceHash(absRoot, { requireExists: false });
  } catch (err) {
    return { ok: false, state: 'invalid_workspace', error: String(err?.message || err) };
  }
  const candidates = listLegacyCandidates(absRoot);
  if (candidates.length === 0) return { ok: true, state: 'nothing', moved: [], deduplicated: [], conflicts: [], skipped: [], excluded: [] };

  const tgDir = getRepoTiangongDir(absRoot);
  try {
    mkdirSync(tgDir, { recursive: true });
  } catch (err) {
    return { ok: false, state: 'failed', error: String(err?.message || err) };
  }

  let result;
  try {
    result = withFileLockSync(join(tgDir, MIGRATE_LOCK_NAME), () => {
      const fresh = listLegacyCandidates(absRoot);
      const moved = [];
      const deduplicated = [];
      const conflicts = [];
      const skipped = [];
      const toExclude = [];
      const gitInfo = detectGitIgnored(absRoot, fresh.map((c) => `${LEGACY_DIRNAME}/${c.legacy}`));
      let excluded = [];
      try {
        for (const c of fresh) {
          const legacyRel = `${LEGACY_DIRNAME}/${c.legacy}`;
          const targetRel = REPO_REL[c.key];
          const target = join(absRoot, targetRel);
          if (c.isSymlink || !c.isFile) {
            skipped.push({ from: legacyRel, to: targetRel, reason: c.isSymlink ? 'symlink' : 'not_file' });
            continue;
          }
          const wasIgnored = gitInfo.ignored.has(legacyRel);
          // 单个文件失败（被占用、权限）记入跳过并继续处理其余文件，已移走的文件照样保持原有忽略状态
          try {
            if (existsSync(target)) {
              if (sameFileContent(c.src, target)) {
                unlinkSync(c.src);
                deduplicated.push({ from: legacyRel, to: targetRel });
                if (wasIgnored) toExclude.push(targetRel);
              } else {
                conflicts.push({ from: legacyRel, to: targetRel });
              }
              continue;
            }
            renameSync(c.src, target);
          } catch (err) {
            skipped.push({ from: legacyRel, to: targetRel, reason: 'error', code: String(err?.code || 'ERROR') });
            continue;
          }
          moved.push({ from: legacyRel, to: targetRel, gitTracked: gitInfo.isRepo && !wasIgnored });
          if (wasIgnored) toExclude.push(targetRel);
          if (c.key === 'relayState' || c.key === 'blueprint') {
            try {
              rewriteMovedPathsInJson(target);
            } catch {
              // 状态文件路径改写失败不影响迁移
            }
          }
        }
      } finally {
        // 无论循环是否中途出错，已移走的原被忽略文件都立即写入 .git/info/exclude
        excluded = gitInfo.isRepo ? appendGitInfoExclude(absRoot, toExclude) : [];
      }
      try {
        const legacyDir = join(absRoot, LEGACY_DIRNAME);
        if (readdirSync(legacyDir).length === 0) rmdirSync(legacyDir);
      } catch {
        // 旧目录仍有其他文件时保留
      }
      return {
        ok: true,
        state: conflicts.length > 0 || skipped.length > 0 ? 'partial' : 'migrated',
        moved,
        deduplicated,
        conflicts,
        skipped,
        excluded,
        isGitRepo: gitInfo.isRepo
      };
    }, { timeoutMs: 3000, staleMs: 30000 });
  } catch (err) {
    result = { ok: false, state: 'failed', error: String(err?.message || err), moved: [], conflicts: [] };
  }

  if (recordStatus && result.state !== 'nothing') {
    // 与此前的记录合并：已移动记录累积、needsCommit 保留，没有新变化时保留「已读」且不重写
    mergeRepoMigrationStatus(wsHash, {
      workspaceRoot: absRoot,
      at: Number(now) || Date.now(),
      state: result.state,
      moved: result.moved || [],
      deduplicated: result.deduplicated || [],
      conflicts: result.conflicts || [],
      skipped: result.skipped || [],
      excluded: result.excluded || [],
      needsCommit: (result.moved || []).some((m) => m.gitTracked),
      ...(result.error ? { error: result.error } : {})
    }, tiangongHome);
  }
  checkedRepos.delete(absRoot);
  return result;
}

/**
 * 仓库 .claude/ 的检查戳：目录修改时间 + 各候选文件的名称、修改时间与大小（冲突或跳过的文件被改动、删除时戳会变）
 */
function legacyCheckStamp(legacyDir, dirStat) {
  const parts = [`${dirStat.mtimeMs}:${dirStat.size}`];
  for (const m of LEGACY_REPO_FILE_MOVES) {
    let st = null;
    try {
      st = lstatSync(join(legacyDir, m.legacy));
    } catch {
      st = null;
    }
    if (st) parts.push(`${m.legacy}:${st.mtimeMs}:${st.size}`);
  }
  return { stamp: parts.join('|'), hasCandidate: parts.length > 1 };
}

function checkCachePath(tiangongHome) {
  return join(resolveTiangongHome(tiangongHome), 'state', 'repo-migrate-checks.json');
}

function repoKey(absRoot) {
  const norm = absRoot.replace(/\\/g, '/');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function readPersistedCheck(tiangongHome, absRoot) {
  try {
    const p = checkCachePath(tiangongHome);
    const st = statSync(p, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size > 256 * 1024) return '';
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    const v = parsed?.repos?.[repoKey(absRoot)];
    return typeof v === 'string' ? v : '';
  } catch {
    return '';
  }
}

function persistCheck(tiangongHome, absRoot, stamp) {
  try {
    const p = checkCachePath(tiangongHome);
    withFileLockSync(`${p}.lock`, () => {
      let doc = { repos: {} };
      try {
        const parsed = JSON.parse(readFileSync(p, 'utf8'));
        if (parsed && typeof parsed.repos === 'object' && !Array.isArray(parsed.repos)) doc = parsed;
      } catch {
        doc = { repos: {} };
      }
      const key = repoKey(absRoot);
      if (doc.repos[key] === stamp) return;
      doc.repos[key] = stamp;
      const keys = Object.keys(doc.repos);
      if (keys.length > MAX_CHECKED_REPOS) for (const k of keys.slice(0, keys.length - MAX_CHECKED_REPOS)) delete doc.repos[k];
      atomicWriteFileSync(p, `${JSON.stringify(doc)}\n`);
    }, { timeoutMs: 500, staleMs: 10000 });
  } catch {
    // 检查戳写不进时下次再迁移检查一次，不影响结果
  }
}

/**
 * 读取前调用的轻量检查：仓库没有 .claude/ 目录或其中没有天工文件时只做几次 stat；
 * 有候选文件（含遗留的冲突、跳过项）时按「目录修改时间 + 候选文件」检查戳判断，戳没变就不再重跑迁移
 * （戳同时记在进程内与天工目录 state/repo-migrate-checks.json，钩子这类短命进程也不重复起 git 子进程、不重写迁移记录）
 */
export function ensureRepoTiangongMigrated(workspaceRoot, opts = {}) {
  try {
    const root = String(workspaceRoot || '').trim();
    if (!root) return { ok: true, state: 'nothing' };
    const absRoot = resolve(root);
    const legacyDir = join(absRoot, LEGACY_DIRNAME);
    let st;
    try {
      st = statSync(legacyDir);
    } catch {
      return { ok: true, state: 'nothing' };
    }
    if (!st.isDirectory()) return { ok: true, state: 'nothing' };
    const { stamp, hasCandidate } = legacyCheckStamp(legacyDir, st);
    if (checkedRepos.get(absRoot) === stamp) return { ok: true, state: 'nothing' };
    const remember = (value) => {
      if (!checkedRepos.has(absRoot) && checkedRepos.size >= MAX_CHECKED_REPOS) {
        const oldest = checkedRepos.keys().next().value;
        if (oldest !== undefined) checkedRepos.delete(oldest);
      }
      checkedRepos.set(absRoot, value);
    };
    if (!hasCandidate) {
      remember(stamp);
      return { ok: true, state: 'nothing' };
    }
    if (readPersistedCheck(opts.tiangongHome, absRoot) === stamp) {
      remember(stamp);
      return { ok: true, state: 'nothing', unchanged: true };
    }
    const result = migrateRepoTiangongFiles(absRoot, opts);
    if (result.ok) {
      // 迁移后（含仍有冲突或跳过项的 partial）记下新的检查戳：内容没变就不再重跑
      try {
        const after = statSync(legacyDir, { throwIfNoEntry: false });
        if (after && after.isDirectory()) {
          const next = legacyCheckStamp(legacyDir, after);
          remember(next.stamp);
          if (next.hasCandidate) persistCheck(opts.tiangongHome, absRoot, next.stamp);
        }
      } catch {
        // 目录已被删除（全部移走）
      }
    }
    return result;
  } catch (err) {
    return { ok: false, state: 'failed', error: String(err?.message || err) };
  }
}

/**
 * 清空进程内的仓库迁移检查缓存（供单元测试模拟新的钩子进程）
 */
export function resetRepoMigrationCheckCache() {
  checkedRepos.clear();
}

/**
 * 判断仓库相对路径是否为天工过程文件（蓝图、执行板、接力、暂停状态）
 */
export function isRepoProcessFile(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  return REPO_PROCESS_FILE_REL_PATHS.includes(norm);
}

/**
 * 仓库路径分隔无关的比较（供测试与路径匹配复用）
 */
export function toRepoRel(workspaceRoot, absPath) {
  try {
    const rel = relative(resolve(workspaceRoot), resolve(absPath));
    return rel.split(sep).join('/');
  } catch {
    return '';
  }
}
