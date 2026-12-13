/**
 * 天工（TianGong）外部来源适配：Claude
 * - 配置目录：环境变量 CLAUDE_CONFIG_DIR，未设置时为 ~/.claude（显式传入 claudeConfigDir 时以其为准，供隔离测试）
 * - 没有目录时只做一次文件状态检查：不创建、不读取、不写日志
 * - 项目记忆：<配置目录>/projects/<编码目录名>/memory/*.md（MEMORY.md 是索引，不导入）；编码目录名是工作区路径把
 *   非 ASCII 字母数字字符逐个换成 -，导入时用天工已知的工作区按同样规则编码后比对，对不上或有歧义的不猜
 * - 只读：天工从不往 Claude 目录写任何内容；零第三方运行时依赖、全链路 Fail-Open
 */

import { createHash } from 'node:crypto';
import { closeSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { ERROR_SIGNAL_RE, computeErrorFingerprint } from './error-fingerprint.mjs';
import {
  MAX_MEMORY_BODY_CHARS,
  MAX_MEMORY_DESCRIPTION_CHARS,
  MAX_MEMORY_ERROR_SIGNATURES,
  MAX_MEMORY_GLOBS,
  MAX_MEMORY_HOW_CHARS,
  MAX_MEMORY_TITLE_CHARS,
  MAX_MEMORY_WHY_CHARS,
  MEMORY_TYPES
} from './evolution-contract.mjs';
import { parseMemoryFile } from './memory-files.mjs';
import { findTriggerCredentials, redactCredentialText, redactTriggerValuesInContext } from './privacy-redact.mjs';

export const CLAUDE_SOURCE_ID = 'claude';
export const CLAUDE_CONFIG_DIR_ENV = 'CLAUDE_CONFIG_DIR';
export const CLAUDE_MEMORY_INDEX_FILENAME = 'MEMORY.md';
export const MAX_CLAUDE_MEMORY_FILE_BYTES = 256 * 1024;
export const MAX_CLAUDE_KEYWORDS = 8;

const MAX_PROJECT_DIRS = 2000;
const MAX_MEMORY_FILES_PER_PROJECT = 1000;

const COMMON_FILE_EXT_RE =
  /\.(?:mjs|cjs|js|jsx|ts|tsx|json|jsonc|jsonl|md|mdx|txt|yml|yaml|toml|ini|cfg|conf|xml|html|htm|css|scss|less|cs|csproj|sln|vb|fs|py|pyi|go|rs|java|kt|c|cc|cpp|h|hpp|sh|bash|zsh|ps1|psm1|bat|cmd|sql|db|sqlite|vue|svelte|astro|proto|graphql|gql|lock|env|log|csv|tsv|png|jpg|jpeg|svg|pdf|docx|xlsx|pptx)$/i;

/**
 * 跳过原因（写进导入状态，设置页「已跳过」清单展示）
 */
export const CLAUDE_SKIP_REASONS = Object.freeze({
  too_large: '超出大小上限',
  encoding: '编码不对（不是 UTF-8 文本）',
  format: '格式错误（没有可用的正文）',
  read_error: '读取失败',
  not_file: '不是普通文件'
});

function isWindowsLikePath(p) {
  // 回放里的路径与当前进程可能来自不同平台。
  return /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(String(p || ''));
}

function safeTruncateChars(text, maxChars) {
  const raw = String(text || '');
  if (!Number.isFinite(maxChars) || maxChars <= 0) return '';
  if (raw.length <= maxChars) return raw;
  let end = maxChars;
  const prev = raw.charCodeAt(end - 1);
  const curr = raw.charCodeAt(end);
  if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) end -= 1;
  return raw.slice(0, end).trimEnd();
}

// =============================================================================
// 1. 配置目录与存在性检查
// =============================================================================

/**
 * 解析 Claude 配置目录：显式 claudeConfigDir > 环境变量 CLAUDE_CONFIG_DIR > ~/.claude
 */
export function resolveClaudeConfigDir({ claudeConfigDir, env = process.env } = {}) {
  if (typeof claudeConfigDir === 'string' && claudeConfigDir.trim()) return resolve(claudeConfigDir.trim());
  const fromEnv = env?.[CLAUDE_CONFIG_DIR_ENV];
  if (typeof fromEnv === 'string' && fromEnv.trim()) return resolve(fromEnv.trim());
  return join(homedir(), '.claude');
}

export function getClaudeProjectsDir(opts = {}) {
  return join(resolveClaudeConfigDir(opts), 'projects');
}

/**
 * 存在性检查：只做一次文件状态检查（不读取、不创建、不写日志）
 * 返回 { exists, path, code, elapsedMs }；目录不存在时 code 为空，其他错误（权限、占用、网络盘）记 code
 */
export function probeClaudeConfigDir(opts = {}) {
  const started = performance.now();
  const dir = resolveClaudeConfigDir(opts);
  let exists = false;
  let code = '';
  try {
    const st = statSync(dir, { throwIfNoEntry: false });
    exists = Boolean(st && st.isDirectory());
  } catch (err) {
    const c = String(err?.code || 'UNKNOWN');
    if (c !== 'ENOENT' && c !== 'ENOTDIR') code = c;
  }
  return { exists, path: dir, code, elapsedMs: performance.now() - started };
}

// =============================================================================
// 2. 项目记忆目录枚举（只列目录与文件名，不读文件内容）
// =============================================================================

function isMemoryMarkdownName(name) {
  const lower = String(name || '').toLowerCase();
  return lower.endsWith('.md') && lower !== CLAUDE_MEMORY_INDEX_FILENAME.toLowerCase();
}

// 页外仍在目录中的名字只在本轮核对删除时使用，不把未检查的名字写进状态。
function directoryKey(name) {
  return process.platform === 'win32' ? name.toLowerCase() : name;
}

function namePage(names, limit, offset, visit = (name) => name) {
  const start = Number.isSafeInteger(offset) && offset > 0 ? Math.min(offset, names.length) : 0;
  const items = [];
  let end = start;
  while (end < names.length && items.length < limit) {
    const item = visit(names[end++]);
    if (item) items.push(item);
  }
  const deferred = new Set();
  for (let i = 0; i < start; i++) deferred.add(directoryKey(names[i]));
  for (let i = end; i < names.length; i++) deferred.add(directoryKey(names[i]));
  return { items, deferred, nextOffset: end < names.length ? end : 0 };
}

/**
 * 列出带 memory/ 子目录的 Claude 项目，按项目名稳定翻页。
 */
export function listClaudeProjectMemoryDirs(configDir, offset = 0) {
  const projectsDir = join(String(configDir || ''), 'projects');
  let names;
  const links = new Set();
  try {
    const st = lstatSync(projectsDir, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) return { ok: true, projects: [], unsafeDirectory: true };
    if (!st || !st.isDirectory()) return { ok: true, projects: [], code: '' };
    names = [];
    for (const e of readdirSync(projectsDir, { withFileTypes: true })) {
      if (e.isSymbolicLink()) links.add(e.name);
      else if (!e.isDirectory()) continue;
      names.push(e.name);
    }
    names.sort();
  } catch (err) {
    return { ok: false, projects: [], code: String(err?.code || 'UNKNOWN') };
  }
  const { items: projects, deferred, nextOffset } = namePage(names, MAX_PROJECT_DIRS, offset, (projectKey) => {
    const memoryDir = join(projectsDir, projectKey, 'memory');
    try {
      if (links.has(projectKey)) return { projectKey, memoryDir, unsafeDirectory: true };
      const st = lstatSync(memoryDir, { throwIfNoEntry: false });
      if (st?.isSymbolicLink()) return { projectKey, memoryDir, unsafeDirectory: true };
      return st?.isDirectory() ? { projectKey, memoryDir } : null;
    } catch {
      // 单个项目不可访问时跳过，由导入轮记录
      return { projectKey, memoryDir, unreadable: true };
    }
  });
  projects.sort((a, b) => a.projectKey.localeCompare(b.projectKey));
  return { ok: true, projects, code: '', deferred, nextOffset };
}

/**
 * 分页列出某个项目 memory/ 下的记忆文件名（排除 MEMORY.md 索引）。
 */
export function listClaudeMemoryFileNames(memoryDir, offset = 0) {
  try {
    const names = readdirSync(memoryDir, { withFileTypes: true })
      .filter((e) => (e.isFile() || e.isSymbolicLink()) && isMemoryMarkdownName(e.name))
      .map((e) => e.name)
      .sort();
    const { items, deferred, nextOffset } = namePage(names, MAX_MEMORY_FILES_PER_PROJECT, offset);
    return { ok: true, files: items, code: '', deferred, nextOffset };
  } catch (err) {
    return { ok: false, files: [], code: String(err?.code || 'UNKNOWN') };
  }
}

/**
 * 检测用：统计有记忆文件的项目数与记忆文件数（只列文件名，不读内容）
 */
export function countClaudeProjectMemories(configDir) {
  const listed = listClaudeProjectMemoryDirs(configDir);
  if (!listed.ok) return { ok: false, projects: 0, memoryFiles: 0, code: listed.code };
  let projects = 0;
  let memoryFiles = 0;
  for (const p of listed.projects) {
    if (p.unreadable || p.unsafeDirectory) continue;
    const files = listClaudeMemoryFileNames(p.memoryDir);
    if (files.ok && files.files.length > 0) {
      projects += 1;
      memoryFiles += files.files.length;
    }
  }
  return { ok: true, projects, memoryFiles, code: '' };
}

/**
 * 记忆文件的真实路径是否仍在其 memory/ 目录内（防符号链接逃逸）
 */
export function isRealFileInsideDir(dir, filePath) {
  try {
    const lst = lstatSync(filePath);
    if (!lst.isFile() && !lst.isSymbolicLink()) return false;
    const realDir = realpathSync(dir).replace(/\\/g, '/').replace(/\/+$/, '');
    const realFile = realpathSync(filePath).replace(/\\/g, '/');
    if (!statSync(realFile).isFile()) return false;
    const a = isWindowsLikePath(realDir) ? realDir.toLowerCase() : realDir;
    const b = isWindowsLikePath(realFile) ? realFile.toLowerCase() : realFile;
    return b.startsWith(`${a}/`);
  } catch {
    return false;
  }
}

// =============================================================================
// 3. 编码目录名反向匹配
// =============================================================================

/**
 * 按 Claude 的规则编码工作区路径：每个非 ASCII 字母数字字符换成 -
 */
export function encodeClaudeProjectPath(absPath) {
  return String(absPath || '').replace(/[^A-Za-z0-9]/g, '-');
}

/**
 * 路径落在某个 Claude 项目记忆目录（<配置目录>/projects/<编码目录名>/memory/ 及其下）时返回编码目录名，否则返回空串。
 * 纯文本判断、零 I/O：用于判断「本轮把内容写进了哪个项目的外部记忆目录」，再用 matchClaudeProjectKey 对到工作区
 */
export function claudeProjectKeyOfMemoryPath(filePath) {
  const path = String(filePath || '').trim().replace(/\\/g, '/');
  const pattern = isWindowsLikePath(path) ? /\/projects\/([^/]+)\/memory(?:\/|$)/i : /\/projects\/([^/]+)\/memory(?:\/|$)/;
  const m = pattern.exec(path);
  return m ? m[1] : '';
}

function comparableKey(encoded, caseInsensitive) {
  return caseInsensitive ? encoded.toLowerCase() : encoded;
}

/**
 * 用已知工作区反向匹配编码目录名：恰好一个工作区编码后相同为 linked；多个为 ambiguous；没有为 unlinked
 * 返回 { status, workspaceRoot, candidates }
 */
export function matchClaudeProjectKey(projectKey, workspaceRoots = []) {
  const key = String(projectKey || '');
  const seen = new Set();
  const candidates = [];
  for (const raw of Array.isArray(workspaceRoots) ? workspaceRoots : []) {
    const root = String(raw || '').trim();
    if (!root) continue;
    const caseInsensitive = isWindowsLikePath(root);
    const variants = new Set([root, root.replace(/\//g, '\\'), root.replace(/\\/g, '/')]);
    let hit = false;
    for (const v of variants) {
      if (comparableKey(encodeClaudeProjectPath(v), caseInsensitive) === comparableKey(key, caseInsensitive)) {
        hit = true;
        break;
      }
    }
    if (!hit) continue;
    const dedupeKey = caseInsensitive ? root.replace(/\\/g, '/').toLowerCase() : root;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    candidates.push(root);
  }
  if (candidates.length === 1) return { status: 'linked', workspaceRoot: candidates[0], candidates };
  if (candidates.length > 1) return { status: 'ambiguous', workspaceRoot: '', candidates };
  return { status: 'unlinked', workspaceRoot: '', candidates: [] };
}

// =============================================================================
// 4. 记忆文件解析（frontmatter 含 metadata 子块；正文、为什么、适用条件分节）
// =============================================================================

function unquoteYamlScalar(raw) {
  const trimmed = String(raw || '').trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if (first === '"' && last === '"') return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
    if (first === "'" && last === "'") return trimmed.slice(1, -1).replace(/''/g, "'").trim();
  }
  return trimmed;
}

/**
 * 解析 Markdown 顶部 YAML 头（顶层标量、块标量与 metadata 子块里的 name / description / type）
 */
export function parseClaudeFrontmatter(rawMarkdown) {
  const normalized = String(rawMarkdown || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const meta = { name: '', description: '', type: '' };
  if (lines.length < 3 || lines[0].trim() !== '---') return { meta, body: normalized, hasHeader: false };
  let endIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    const t = lines[i].trim();
    if (t === '---' || t === '...') {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) return { meta, body: normalized, hasHeader: false };

  let nested = '';
  let blockKey = '';
  let blockMode = '';
  let blockBuf = [];
  const flushBlock = () => {
    if (!blockKey) return;
    const joined = blockMode === '>'
      ? blockBuf.map((l) => l.trim()).filter(Boolean).join(' ')
      : blockBuf.join('\n').trim();
    if ((blockKey === 'name' || blockKey === 'description' || blockKey === 'type') && !meta[blockKey]) meta[blockKey] = joined;
    blockKey = '';
    blockMode = '';
    blockBuf = [];
  };
  for (const line of lines.slice(1, endIdx)) {
    if (blockKey) {
      if (/^\s+\S/.test(line) || line.trim() === '') {
        blockBuf.push(line.replace(/^\s{2}/, ''));
        continue;
      }
      flushBlock();
    }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = trimmed.slice(0, colonIdx).trim();
    const rawVal = trimmed.slice(colonIdx + 1).trim();
    if (indent === 0) {
      nested = '';
      if (!rawVal) {
        nested = key;
        continue;
      }
      if (rawVal === '|' || rawVal === '>' || rawVal === '|-' || rawVal === '>-') {
        blockKey = key;
        blockMode = rawVal[0];
        blockBuf = [];
        continue;
      }
      if (key === 'name' || key === 'description' || key === 'type') meta[key] = unquoteYamlScalar(rawVal);
    } else if (nested === 'metadata' && (key === 'type' || key === 'name' || key === 'description') && !meta[key]) {
      meta[key] = unquoteYamlScalar(rawVal);
    }
  }
  flushBlock();
  return { meta, body: lines.slice(endIdx + 1).join('\n'), hasHeader: true };
}

function stripFencedCodeBlocks(bodyText) {
  const out = [];
  let inFence = false;
  let fenceChar = '';
  for (const line of String(bodyText || '').split('\n')) {
    const m = /^\s*(```+|~~~+)/.exec(line);
    if (m) {
      const ch = m[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
        continue;
      }
      if (ch === fenceChar) {
        inFence = false;
        fenceChar = '';
        continue;
      }
    }
    if (!inFence) out.push(line);
  }
  return out.join('\n');
}

function looksLikePathOrGlob(snippet) {
  const raw = String(snippet || '').trim();
  if (!raw || raw.length > 120) return false;
  if (/[\r\n\s<>|"'=;()]/.test(raw)) return false;
  if (/^(?:https?|file|conversation):\/\//i.test(raw)) return false;
  if (raw === 'process.env' || raw === 'import.meta.env') return false;
  if ((raw.includes('/') || raw.includes('\\')) && raw.length >= 2) {
    return !/^\/[a-z0-9]{1,3}$/i.test(raw);
  }
  return COMMON_FILE_EXT_RE.test(raw) || raw === '.env';
}

function isValidKeywordSnippet(snippet) {
  const raw = String(snippet || '').trim();
  if (raw.length < 2 || raw.length > 48) return false;
  if (/[\r\n{};]/.test(raw) || raw.includes('=>') || raw.includes('&&') || raw.includes('||')) return false;
  if (/^(?:https?|file|conversation):\/\//i.test(raw)) return false;
  return !looksLikePathOrGlob(raw);
}

/**
 * 从正文反引号片段提取路径 glob 与词频前 N 的关键词（情境提醒触发器）
 */
export function extractBacktickTriggers(text, maxKeywords = MAX_CLAUDE_KEYWORDS, maxGlobs = MAX_MEMORY_GLOBS) {
  // 先在完整语句里识别。脱离「密码：」或命令的反引号取值，单独看可能只是普通词。
  const clean = stripFencedCodeBlocks(redactCredentialText(String(text || '')));
  const pathGlobs = [];
  const globSeen = new Set();
  const kwStats = new Map();
  let order = 0;
  const re = /`([^`\r\n]+)`/g;
  let m;
  while ((m = re.exec(clean)) !== null) {
    const snippet = m[1].trim();
    if (!snippet) continue;
    // 含凭据的片段不作为触发器（正文入库时另行脱敏）
    if (snippet.includes('[已脱敏:') || findTriggerCredentials(snippet).length > 0) continue;
    if (looksLikePathOrGlob(snippet)) {
      const norm = snippet.replace(/\\/g, '/').replace(/^\.\/+/, '');
      const key = norm.toLowerCase();
      if (norm && !globSeen.has(key) && pathGlobs.length < maxGlobs) {
        globSeen.add(key);
        pathGlobs.push(norm);
      }
      continue;
    }
    if (isValidKeywordSnippet(snippet)) {
      const lower = snippet.toLowerCase();
      const existing = kwStats.get(lower);
      if (existing) existing.count += 1;
      else kwStats.set(lower, { count: 1, label: snippet, firstOrder: order++ });
    }
  }
  const keywords = [...kwStats.values()]
    .sort((a, b) => (b.count - a.count) || (a.firstOrder - b.firstOrder))
    .slice(0, maxKeywords)
    .map((item) => item.label);
  return { pathGlobs, keywords };
}

/**
 * 正文里命中报错特征的行计算精确指纹（去重，上限 10）
 */
export function extractErrorFingerprints(text, maxSignatures = MAX_MEMORY_ERROR_SIGNATURES) {
  const sigs = [];
  const seen = new Set();
  for (const rawLine of String(text || '').replace(/\r\n?/g, '\n').split('\n')) {
    let line = rawLine.trim().replace(/^(?:>\s*)+/, '').trim();
    if (line.length >= 2 && line.startsWith('`') && line.endsWith('`') && !line.slice(1, -1).includes('`')) {
      line = line.slice(1, -1).trim();
    }
    if (!line || !ERROR_SIGNAL_RE.test(line)) continue;
    const fp = computeErrorFingerprint(line);
    if (fp && !seen.has(fp)) {
      seen.add(fp);
      sigs.push(fp);
      if (sigs.length >= maxSignatures) break;
    }
  }
  return sigs;
}

function hasUtf16Bom(buf) {
  return buf.length >= 2 && ((buf[0] === 0xfe && buf[1] === 0xff) || (buf[0] === 0xff && buf[1] === 0xfe));
}

/**
 * 解析一个 Claude 记忆文件（Buffer 或字符串）：
 * 成功 { ok: true, memory: { title, description, memoryType, body, why, howToApply, keywords, pathGlobs, errorSignatures }, hash }
 * 失败 { ok: false, reason: too_large | encoding | format }
 */
export function parseClaudeMemoryFile(content, { filePath = '', maxBytes = MAX_CLAUDE_MEMORY_FILE_BYTES } = {}) {
  let text;
  let hashSource;
  if (Buffer.isBuffer(content)) {
    if (content.length > maxBytes) return { ok: false, reason: 'too_large' };
    if (hasUtf16Bom(content)) return { ok: false, reason: 'encoding' };
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(content);
    } catch {
      return { ok: false, reason: 'encoding' };
    }
    hashSource = content;
  } else {
    text = String(content ?? '');
    if (Buffer.byteLength(text, 'utf8') > maxBytes) return { ok: false, reason: 'too_large' };
    hashSource = Buffer.from(text, 'utf8');
  }
  if (text.includes('\u0000')) return { ok: false, reason: 'encoding' };
  const { meta, body: rawBody } = parseClaudeFrontmatter(text);
  // 标题、描述可能给出命令或口令标签，取值在下一字段。合并识别后仍按原字段边界解析。
  const [safeDescription] = redactTriggerValuesInContext({ title: meta.name }, [meta.description]);
  const [body] = redactTriggerValuesInContext({ title: meta.name, body: meta.description }, [rawBody]);
  const sections = parseMemoryFile(body);
  const mainBody = sections.body.trim();
  if (!mainBody && !sections.why && !sections.howToApply) return { ok: false, reason: 'format' };

  const stem = filePath ? basename(filePath, extname(filePath)).trim() : '';
  const heading = /^#{1,6}\s+(.+)$/m.exec(mainBody);
  const rawTitle = String(meta.name || (heading ? heading[1].replace(/\*\*/g, '').trim() : '') || stem || 'unnamed-memory');
  // 各文本字段先脱敏再截断（跨截断边界的凭据不留残片）。
  const safeField = (text, max) => safeTruncateChars(redactCredentialText(String(text || '')), max);
  const title = safeTruncateChars(redactCredentialText(rawTitle).replace(/\s+/g, ' ').trim(), MAX_MEMORY_TITLE_CHARS);
  const type = String(meta.type || '').trim().toLowerCase();
  const memoryType = MEMORY_TYPES.includes(type) && type !== 'lesson' ? type : 'reference';
  const description = safeTruncateChars(safeDescription.replace(/\s+/g, ' ').trim(), MAX_MEMORY_DESCRIPTION_CHARS);
  const artifactSource = description ? `${description}\n${body}` : body;
  const { pathGlobs, keywords } = extractBacktickTriggers(artifactSource);
  return {
    ok: true,
    hash: createHash('sha256').update(hashSource).digest('hex'),
    memory: {
      title,
      description,
      memoryType,
      body: mainBody ? safeField(mainBody, MAX_MEMORY_BODY_CHARS) : description,
      why: safeField(sections.why, MAX_MEMORY_WHY_CHARS),
      howToApply: safeField(sections.howToApply, MAX_MEMORY_HOW_CHARS),
      keywords,
      pathGlobs,
      errorSignatures: extractErrorFingerprints(artifactSource)
    }
  };
}

// =============================================================================
// 5. 会话记录（跨会话检索的 Claude 来源；只在检索设置开启 Claude 历史时调用）
// =============================================================================

const JSONL_HEAD_PROBE_BYTES = 16 * 1024;
const JSONL_HEAD_MAX_BYTES = 64 * 1024;
const JSONL_MAX_HEAD_LINES = 32;
const MAX_DECODE_VISITS = 256;
const MAX_DECODE_DEPTH = 24;
const MAX_DECODE_DIR_ENTRIES = 1000;
const MAX_FALLBACK_SPLIT_PROBES = 64;

/**
 * 列出 <配置目录>/projects 下的主会话 *.jsonl（跳过 subagents/ 子代理目录）
 * 返回 [{ path, conversationId（相对 projects 的路径去扩展名）, projectKey, size, mtimeMs }]
 */
export function listClaudeSessionFiles(configDir) {
  const projectsRoot = join(String(configDir || ''), 'projects');
  const files = [];
  try {
    const st = statSync(projectsRoot, { throwIfNoEntry: false });
    if (!st || !st.isDirectory()) return files;
  } catch {
    return files;
  }
  const walk = (dir) => {
    let ents = [];
    try {
      ents = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      const fullPath = resolve(join(dir, ent.name));
      if (ent.isDirectory()) {
        if (ent.name.toLowerCase() === 'subagents') continue;
        walk(fullPath);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.jsonl')) {
        const rel = fullPath.slice(resolve(projectsRoot).length + 1).replace(/\\/g, '/').replace(/\.jsonl$/i, '');
        if (!rel || /(?:^|\/)subagents(?:\/|$)/i.test(rel)) continue;
        try {
          const fst = statSync(fullPath);
          if (!fst.isFile()) continue;
          files.push({
            path: fullPath,
            conversationId: rel,
            projectKey: rel.split('/')[0] || '',
            size: Math.max(0, Math.floor(fst.size || 0)),
            mtimeMs: Math.floor(fst.mtimeMs || 0)
          });
        } catch {
          // 不可访问文件跳过
        }
      }
    }
  };
  walk(projectsRoot);
  return files;
}

/**
 * 从会话 *.jsonl 头部定长读取前若干行，取首个有效 cwd
 */
export function readClaudeSessionCwd(filePath) {
  let fd = -1;
  try {
    fd = openSync(filePath, 'r');
    let chunkSize = JSONL_HEAD_PROBE_BYTES;
    let buf = Buffer.allocUnsafe(chunkSize);
    let bytesRead = readSync(fd, buf, 0, chunkSize, 0);
    if (bytesRead <= 0) return '';
    const extract = (sliceText, hitBoundary) => {
      const cleaned = sliceText.charCodeAt(0) === 0xfeff ? sliceText.slice(1) : sliceText;
      const lines = cleaned.split(/\r?\n/);
      const maxIdx = hitBoundary && !cleaned.endsWith('\n') ? Math.max(0, lines.length - 1) : lines.length;
      const limit = Math.min(maxIdx, JSONL_MAX_HEAD_LINES);
      for (let i = 0; i < limit; i += 1) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const obj = JSON.parse(line);
          if (obj && typeof obj === 'object' && typeof obj.cwd === 'string' && obj.cwd.trim()) return obj.cwd.trim();
        } catch {
          // 单行损坏跳过
        }
      }
      return '';
    };
    let cwd = extract(buf.toString('utf8', 0, bytesRead), bytesRead === chunkSize);
    if (!cwd && bytesRead === chunkSize) {
      chunkSize = JSONL_HEAD_MAX_BYTES;
      buf = Buffer.allocUnsafe(chunkSize);
      bytesRead = readSync(fd, buf, 0, chunkSize, 0);
      if (bytesRead > 0) cwd = extract(buf.toString('utf8', 0, bytesRead), bytesRead === chunkSize);
    }
    return cwd;
  } catch {
    return '';
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
}

function buildSegmentEncodeVariants(segmentName) {
  const out = [];
  const seen = new Set();
  const push = (val) => {
    if (!val || seen.has(val)) return;
    seen.add(val);
    out.push(val);
  };
  const standard = segmentName.replace(/[^A-Za-z0-9]/g, '-');
  const keepUnicode = segmentName.replace(/[^A-Za-z0-9\u0080-\uFFFF]/g, '-');
  push(standard);
  push(keepUnicode);
  push(standard.replace(/-+/g, '-'));
  push(keepUnicode.replace(/-+/g, '-'));
  return out;
}

/**
 * 按真实目录树受控反推编码目录名（只读目录名，有访问预算，不做指数级回溯），返回存在的候选目录
 */
export function decodeClaudeProjectKeyOnDisk(projectKey, caseInsensitive = process.platform === 'win32') {
  const name = String(projectKey || '');
  if (!name) return [];
  let startDir = '';
  let initialRemaining = '';
  const winMatch = /^([A-Za-z])--(.*)$/.exec(name);
  if (winMatch) {
    startDir = `${winMatch[1].toLowerCase()}:/`;
    initialRemaining = winMatch[2];
  } else if (name.startsWith('-')) {
    startDir = '/';
    initialRemaining = name.slice(1);
  } else {
    return [];
  }
  try {
    if (!statSync(startDir).isDirectory()) return [];
  } catch {
    return [];
  }
  const results = [];
  const seenPaths = new Set();
  const budget = { visits: 0, fallbackProbes: 0 };
  const record = (candPath) => {
    try {
      if (!statSync(candPath).isDirectory()) return;
      const key = candPath.replace(/\\/g, '/').toLowerCase();
      if (seenPaths.has(key)) return;
      seenPaths.add(key);
      results.push(candPath);
    } catch {
      // 不存在跳过
    }
  };
  let dfs = null;
  const fallbackProbe = (currentDir, remaining, depth) => {
    if (depth >= MAX_DECODE_DEPTH || budget.fallbackProbes >= MAX_FALLBACK_SPLIT_PROBES) return;
    budget.fallbackProbes += 1;
    record(join(currentDir, remaining));
    for (let pos = 0; pos < remaining.length; pos += 1) {
      if (remaining[pos] !== '-') continue;
      if (budget.fallbackProbes >= MAX_FALLBACK_SPLIT_PROBES) break;
      const seg = remaining.slice(0, pos);
      const rest = remaining.slice(pos + 1);
      if (!seg || !rest) continue;
      const nextDir = join(currentDir, seg);
      budget.fallbackProbes += 1;
      try {
        if (statSync(nextDir).isDirectory()) dfs(nextDir, rest, depth + 1);
      } catch {
        // 剪枝
      }
    }
  };
  dfs = (currentDir, remaining, depth) => {
    if (remaining === '') {
      record(currentDir);
      return;
    }
    if (depth >= MAX_DECODE_DEPTH || budget.visits >= MAX_DECODE_VISITS) return;
    budget.visits += 1;
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      fallbackProbe(currentDir, remaining, depth);
      return;
    }
    if (entries.length > MAX_DECODE_DIR_ENTRIES) {
      fallbackProbe(currentDir, remaining, depth);
      return;
    }
    const remCmp = caseInsensitive ? remaining.toLowerCase() : remaining;
    for (const entry of entries) {
      if (budget.visits >= MAX_DECODE_VISITS) break;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      for (const enc of buildSegmentEncodeVariants(entry.name)) {
        const encCmp = caseInsensitive ? enc.toLowerCase() : enc;
        if (remCmp === encCmp) {
          record(join(currentDir, entry.name));
          break;
        }
        if (remCmp.startsWith(`${encCmp}-`)) {
          dfs(join(currentDir, entry.name), remaining.slice(enc.length + 1), depth + 1);
          break;
        }
      }
    }
  };
  dfs(startDir, initialRemaining, 0);
  return results;
}

/**
 * 解析会话所属工作区目录：优先 jsonl 头部 cwd，取不到时按编码目录名在磁盘上受控反推；返回原始路径或空串
 */
export function resolveClaudeSessionWorkspace(filePath, projectKey) {
  const cwd = readClaudeSessionCwd(filePath);
  if (cwd) return cwd;
  if (!projectKey) return '';
  const caseInsensitive = /^[A-Za-z]--/.test(projectKey) || process.platform === 'win32';
  return decodeClaudeProjectKeyOnDisk(projectKey, caseInsensitive)[0] || '';
}

/**
 * Claude 适配器（供外部来源接口统一调度）
 */
export const claudeSourceAdapter = Object.freeze({
  id: CLAUDE_SOURCE_ID,
  label: 'Claude',
  maxFileBytes: MAX_CLAUDE_MEMORY_FILE_BYTES,
  resolveRoot: (opts) => resolveClaudeConfigDir(opts),
  probe: (opts) => probeClaudeConfigDir(opts),
  listProjects: listClaudeProjectMemoryDirs,
  listFiles: listClaudeMemoryFileNames,
  countMemories: (root) => countClaudeProjectMemories(root),
  matchProject: (projectKey, roots) => matchClaudeProjectKey(projectKey, roots),
  projectKeyOfMemoryPath: (filePath) => claudeProjectKeyOfMemoryPath(filePath),
  parseFile: (buf, meta) => parseClaudeMemoryFile(buf, meta),
  isFileInside: (dir, filePath) => isRealFileInsideDir(dir, filePath),
  displayPath: (projectKey, fileName) => `claude/projects/${projectKey}/memory/${fileName}`,
  listSessionFiles: (root) => listClaudeSessionFiles(root),
  resolveSessionWorkspace: (filePath, projectKey) => resolveClaudeSessionWorkspace(filePath, projectKey)
});
