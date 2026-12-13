/**
 * 天工（TianGong）项目 CLAUDE.md 接入提示（§2.7 补充约定）
 * - 项目 CLAUDE.md 是规则不是记忆，天工不导入；检测到项目根目录有 CLAUDE.md、而宿主（AG）常驻规则没有引用它时，
 *   只在面板「迁移与导入」视图提示，可一键在 <仓库>/.agents/AGENTS.md 末尾加一行引用
 * - 写入仓库前由面板确认；.agents/AGENTS.md 未被 Git 跟踪时加入 .git/info/exclude，不出现在待提交列表
 * - 只追加一行，不改已有字节；沿用原编码与行尾，新文件用 UTF-8 无 BOM
 * - 零第三方运行时依赖，全链路 Fail-Open
 */

import { lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, isAbsolute } from 'node:path';
import { atomicWriteFileSync, withFileLockSync } from './atomic-fs.mjs';
import { appendGitInfoExclude, isGitTracked } from './repo-tiangong.mjs';
import { findResidentRuleReferences, readRuleFile, resolveRuleFileTarget } from './resident-rule-link.mjs';
import { collectResidentCorpus, residentPathKey } from './resident-rules.mjs';
import { describeEncoding, encodeAppendedLine } from './text-file-encoding.mjs';
import { normalizeWorkspaceRoot, realpathWithNearestAncestor } from './workspace-key.mjs';

export const PROJECT_CLAUDE_MD = 'CLAUDE.md';
export const AGENTS_RULE_REL = '.agents/AGENTS.md';
export const CLAUDE_MD_REFERENCE_LINE = '@[项目规则](../CLAUDE.md)';

const MAX_RULE_FILE_BYTES = 512 * 1024;

function safeNorm(root) {
  try {
    return normalizeWorkspaceRoot(root, { collapseWorktree: true, requireExists: true });
  } catch {
    return '';
  }
}

// 面板只确认了本仓库的规则。共享文件必须仍是仓库内的 Markdown，不能指向引用源、Git 内部文件或天工数据。
function projectRuleTarget(root, opts) {
  const file = join(root, AGENTS_RULE_REL);
  try {
    if (lstatSync(dirname(file), { throwIfNoEntry: false })?.isSymbolicLink()) return null;
    const target = resolveRuleFileTarget(file, opts);
    if (target.blocked) return null;
    const actual = realpathWithNearestAncestor(target.path);
    const rel = relative(realpathSync(root), actual);
    if (!rel || isAbsolute(rel) || /^(?:\.\.|\.git|\.tiangong)(?:[\\/]|$)/i.test(rel) || !/\.md$/i.test(rel)) return null;
    if (residentPathKey(actual) === residentPathKey(realpathSync(join(root, PROJECT_CLAUDE_MD)))) return null;
    const st = lstatSync(actual, { throwIfNoEntry: false });
    if (st && (st.nlink > 1 || st.isSymbolicLink())) return null;
    return actual;
  } catch {
    return null;
  }
}

function hasProjectReference(text, agentsRulePath, root) {
  return findResidentRuleReferences(text, { rulesFilePath: agentsRulePath, globalPath: join(root, PROJECT_CLAUDE_MD) }).referenced;
}

/**
 * 检查一个工作区：{ workspaceRoot, hasClaudeMd, referenced, agentsRulePath }
 */
export function inspectProjectClaudeMd(workspaceRoot, opts = {}) {
  const root = safeNorm(workspaceRoot);
  if (!root) return null;
  const claudeMd = join(root, PROJECT_CLAUDE_MD);
  let hasClaudeMd = false;
  try {
    hasClaudeMd = statSync(claudeMd, { throwIfNoEntry: false })?.isFile() === true;
  } catch {
    hasClaudeMd = false;
  }
  if (!hasClaudeMd) return { workspaceRoot: root, hasClaudeMd: false, referenced: false, agentsRulePath: join(root, '.agents', 'AGENTS.md') };
  const agentsRulePath = join(root, AGENTS_RULE_REL);
  const target = projectRuleTarget(root, opts);
  // 常驻语料可能没有读到链接或 UTF-16 规则，补查实际文件，避免重复追加。
  const corpus = collectResidentCorpus({ ...opts, workspaceRoots: [root] });
  return {
    workspaceRoot: root,
    hasClaudeMd: true,
    referenced: corpus.paths.has(residentPathKey(claudeMd)) ||
      Boolean(target && hasProjectReference(readRuleFile(target, MAX_RULE_FILE_BYTES).text, agentsRulePath, root)),
    agentsRulePath
  };
}

/**
 * 列出需要提示的工作区（有 CLAUDE.md 且宿主规则没有引用它）
 */
export function listProjectClaudeMdHints(workspaceRoots = [], opts = {}) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(workspaceRoots) ? workspaceRoots : []) {
    const info = inspectProjectClaudeMd(raw, opts);
    if (!info || seen.has(info.workspaceRoot.toLowerCase())) continue;
    seen.add(info.workspaceRoot.toLowerCase());
    if (info.hasClaudeMd && !info.referenced) out.push(info);
  }
  return out;
}

/**
 * 在 <仓库>/.agents/AGENTS.md 末尾追加 CLAUDE.md 引用（调用方已经过用户确认）。
 * 返回 { ok, path, created, excluded, alreadyReferenced }；该文件未被 Git 跟踪而 .git/info/exclude 写不进时另带
 * excludeFailed: true 与 excludeMessage（文件当前没有被忽略，会出现在待提交列表里，由面板提示手工处理）
 */
export function addProjectClaudeMdReference(workspaceRoot, opts = {}) {
  const info = inspectProjectClaudeMd(workspaceRoot, opts);
  if (!info) return { ok: false, code: 'INVALID_WORKSPACE', message: '工作区路径不存在或无法访问' };
  if (!info.hasClaudeMd) return { ok: false, code: 'NO_CLAUDE_MD', message: '该工作区根目录没有 CLAUDE.md' };
  if (info.referenced) return { ok: true, path: info.agentsRulePath, created: false, excluded: [], alreadyReferenced: true };
  const target = info.agentsRulePath;
  const actual = projectRuleTarget(info.workspaceRoot, opts);
  const blocked = { ok: false, code: 'RULES_LINK_UNSUPPORTED', message: `无法安全写入项目规则。请检查链接并手工在 .agents/AGENTS.md 加入 ${CLAUDE_MD_REFERENCE_LINE}` };
  if (!actual) return blocked;
  let created = false;
  try {
    const result = withFileLockSync(`${actual}.lock`, () => {
      if (projectRuleTarget(info.workspaceRoot, opts) !== actual) return blocked;
      const file = readRuleFile(actual, MAX_RULE_FILE_BYTES);
      if (file.text === null && !file.decoded) return { ok: false, code: 'UNSUPPORTED_FILE', message: '.agents/AGENTS.md 无法读取、不是普通文件或超过 512KB' };
      if (hasProjectReference(file.text, target, info.workspaceRoot)) {
        return { ok: true, path: target, created: false, excluded: [], alreadyReferenced: true };
      }
      const { appended } = encodeAppendedLine(file.decoded, CLAUDE_MD_REFERENCE_LINE);
      if (file.text === null || !appended) {
        return { ok: false, code: 'RULES_ENCODING_UNSUPPORTED', message: `.agents/AGENTS.md 使用${describeEncoding(file.decoded)}，无法安全追加引用。请另存为 UTF-8 或手工加入 ${CLAUDE_MD_REFERENCE_LINE}` };
      }
      created = !file.exists;
      atomicWriteFileSync(actual, created ? appended : Buffer.concat([file.buf, appended]));
      return null;
    });
    if (result) return result;
  } catch (err) {
    return { ok: false, code: 'WRITE_FAILED', message: `写入 .agents/AGENTS.md 失败：${String(err?.message || err)}` };
  }
  let excluded = [];
  if (!isGitTracked(info.workspaceRoot, AGENTS_RULE_REL)) {
    const ex = appendGitInfoExclude(info.workspaceRoot, [AGENTS_RULE_REL], '天工：本机为 AG 接入项目 CLAUDE.md 的规则引用');
    if (!ex.ok) {
      return {
        ok: true,
        path: target,
        created,
        excluded: [],
        alreadyReferenced: false,
        excludeFailed: true,
        excludeMessage: `引用已加入，但 .git/info/exclude ${ex.code === 'EXCLUDE_NOT_UTF8' ? '不是 UTF-8' : '写不进'}（${ex.code || 'ERROR'}）：${AGENTS_RULE_REL} 当前没有被 Git 忽略，会出现在待提交列表里，请手工把 /${AGENTS_RULE_REL} 加入 .git/info/exclude`
      };
    }
    excluded = ex.added;
  }
  return { ok: true, path: target, created, excluded, alreadyReferenced: false };
}
