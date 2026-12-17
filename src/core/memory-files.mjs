/**
 * 天工（TianGong）记忆文件格式与目录维护（内容层）
 * - 每条记忆一个 Markdown 文件：YAML 头（id、name、description、type、scope、hosts、created、updated、source）+ 正文
 *   正文依次为记忆内容、「为什么」与「适用条件」两节
 * - 全局记忆放 <天工目录>/memory/global/，项目记忆放 <天工目录>/memory/projects/<名称>-<哈希8位>/，各目录维护 MEMORY.md 索引
 * - 零第三方依赖；所有写入 UTF-8 无 BOM、原子落盘；只在天工记忆目录内写删
 */

import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { atomicWriteFileSync, withFileLockSync } from './atomic-fs.mjs';
import { redactCredentials } from './privacy-redact.mjs';
import {
  getGlobalMemoryDir,
  getTiangongMemoryDir,
  isManagedHomePath,
  resolveProjectMemoryDir,
  resolveTiangongHome,
  unsafeMemoryPath
} from './tiangong-home.mjs';

export const MEMORY_INDEX_FILENAME = 'MEMORY.md';
export const WHY_HEADING = '**为什么：**';
export const HOW_HEADING = '**适用条件：**';
const MAX_MEMORY_FILE_BYTES = 256 * 1024;
// 按原始字节算哈希时最多读这么多（天工写出的记忆文件远小于此；更大的文件算不出哈希，按「对不上」处理：不删）
const MAX_HASH_FILE_BYTES = 4 * 1024 * 1024;
const MAX_SLUG_CHARS = 40;
const INDEX_LINE_TITLE_CHARS = 40;
const INDEX_LINE_HOW_CHARS = 60;
const MEMORY_TEXT_FIELDS = Object.freeze(['title', 'description', 'body', 'guidance', 'why', 'howToApply']);
const WHY_HEADING_RE = /^\s*\*\*(?:为什么|Why)\s*[:：]\s*\*\*\s*/i;
const HOW_HEADING_RE = /^\s*\*\*(?:适用条件|How to apply)\s*[:：]\s*\*\*\s*/i;
const FRONTMATTER_KEYS = ['id', 'name', 'description', 'type', 'scope', 'stack', 'hosts', 'created', 'updated', 'source'];

function toIsoDate(ms) {
  const n = Number(ms);
  const d = Number.isFinite(n) && n > 0 ? new Date(n) : new Date();
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function needsQuoting(value) {
  return value === '' ||
    /^[\s\-?:,[\]{}#&*!|>'"%@`]/.test(value) ||
    /[:#]\s|\s$|[\r\n\t]|^(?:true|false|null|yes|no|~)$/i.test(value) ||
    /^[\d.+-]+$/.test(value);
}

function yamlScalar(value) {
  const str = String(value ?? '');
  return needsQuoting(str) ? JSON.stringify(str) : str;
}

function parseYamlScalar(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    try {
      return JSON.parse(text);
    } catch {
      return text.slice(1, -1);
    }
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  return text;
}

function parseYamlFlowList(raw) {
  const text = String(raw ?? '').trim();
  if (!text.startsWith('[') || !text.endsWith(']')) return null;
  const inner = text.slice(1, -1).trim();
  if (!inner) return [];
  const out = [];
  let buf = '';
  let quote = '';
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote) {
      buf += ch;
      if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
        buf += inner[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === ',') {
      out.push(parseYamlScalar(buf));
      buf = '';
      continue;
    }
    buf += ch;
  }
  if (buf.trim()) out.push(parseYamlScalar(buf));
  return out.map((v) => String(v)).filter(Boolean);
}

/**
 * 计算记忆文件内容哈希（sha256 前 16 位）
 */
export function computeMemoryContentHash(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 16);
}

/**
 * 记忆文件原始字节的哈希（与 computeMemoryContentHash 同一算法：UTF-8 无 BOM 的文件两者相同；带 BOM、不是合法 UTF-8 的
 * 文件按原始字节算，与天工写过的版本必然对不上）。不是普通文件、读失败或超过 4MB 时返回空串（算不出）
 */
export function hashMemoryFileBytes(filePath) {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size > MAX_HASH_FILE_BYTES) return '';
    return createHash('sha256').update(readFileSync(filePath)).digest('hex').slice(0, 16);
  } catch {
    return '';
  }
}

/**
 * 记忆 scope（库内取值）到文件头 scope 的映射
 */
function fileScopeOf(scope) {
  if (scope === 'global') return 'global';
  if (scope === 'stack') return 'stack';
  if (scope === 'project_shared') return 'repo';
  return 'project';
}

/**
 * 序列化记忆文件（UTF-8 文本，LF 换行，结尾换行）
 */
export function serializeMemoryFile(mem = {}) {
  const lines = ['---'];
  if (Number.isInteger(Number(mem.id)) && Number(mem.id) > 0) lines.push(`id: ${Math.trunc(Number(mem.id))}`);
  lines.push(`name: ${yamlScalar(String(mem.title ?? '').trim())}`);
  if (String(mem.description ?? '').trim()) lines.push(`description: ${yamlScalar(String(mem.description).trim())}`);
  lines.push(`type: ${yamlScalar(redactCredentials(String(mem.memoryType ?? 'lesson')).text)}`);
  lines.push(`scope: ${fileScopeOf(String(mem.scope ?? 'project_private'))}`);
  if (mem.scope === 'stack' && String(mem.stackTag ?? '').trim()) lines.push(`stack: ${yamlScalar(redactCredentials(String(mem.stackTag)).text.trim())}`);
  const hosts = Array.isArray(mem.hosts) ? mem.hosts.map((h) => String(h).trim()).filter((h) => h && !unsafeMemoryPath(h)) : [];
  if (hosts.length > 0) lines.push(`hosts: [${hosts.map((h) => JSON.stringify(h)).join(', ')}]`);
  lines.push(`created: ${toIsoDate(mem.createdMs)}`);
  lines.push(`updated: ${toIsoDate(mem.updatedMs ?? mem.createdMs)}`);
  lines.push(`source: ${yamlScalar(redactCredentials(String(mem.source ?? 'tiangong')).text)}`);
  lines.push('---', '');
  const body = String(mem.body ?? mem.guidance ?? '').replace(/\r\n?/g, '\n').trim();
  if (body) lines.push(body, '');
  const why = String(mem.why ?? '').replace(/\r\n?/g, '\n').trim();
  if (why) lines.push(`${WHY_HEADING}${why}`, '');
  const how = String(mem.howToApply ?? '').replace(/\r\n?/g, '\n').trim();
  if (how) lines.push(`${HOW_HEADING}${how}`, '');
  return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}

function splitMemoryFile(text) {
  let raw = String(text ?? '');
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
  if (raw.includes('\r')) raw = raw.replace(/\r\n?/g, '\n');
  const end = raw.startsWith('---\n') ? raw.indexOf('\n---', 4) : -1;
  if (end < 0) return { header: '', rest: raw };
  const newline = raw.indexOf('\n', end + 4);
  return { header: raw.slice(4, end), rest: newline < 0 ? '' : raw.slice(newline + 1) };
}

/**
 * 解析记忆文件（容忍手工编辑：缺失 YAML 头时整段视为正文；开头的 BOM 去掉后再解析）
 */
export function parseMemoryFile(text) {
  const { header, rest } = splitMemoryFile(text);
  const out = {
    id: null,
    title: '',
    description: '',
    memoryType: '',
    fileScope: '',
    stackTag: '',
    hosts: [],
    created: '',
    updated: '',
    source: '',
    body: '',
    why: '',
    howToApply: ''
  };
  if (header) {
    for (const line of header.split('\n')) {
      const m = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
      if (!m) continue;
      const key = m[1].toLowerCase();
      const value = m[2];
      if (key === 'hosts') {
        const list = parseYamlFlowList(value);
        out.hosts = list || String(parseYamlScalar(value)).split(/[,，]/).map((s) => s.trim()).filter(Boolean);
      } else if (key === 'id') {
        const n = Number(parseYamlScalar(value));
        // 手工新增可以省略编号。显式编号损坏或重复时保留正文供查看，但不能用于认领改名文件。
        if (out.id !== null || !Number.isSafeInteger(n) || n <= 0) out.invalidId = true;
        out.id = Number.isInteger(n) && n > 0 ? n : null;
      } else if (key === 'name' || key === 'title') {
        out.title = String(parseYamlScalar(value)).trim();
      } else if (key === 'description') {
        out.description = String(parseYamlScalar(value)).trim();
      } else if (key === 'type') {
        out.memoryType = String(parseYamlScalar(value)).trim().toLowerCase();
      } else if (key === 'scope') {
        out.fileScope = String(parseYamlScalar(value)).trim().toLowerCase();
      } else if (key === 'stack') {
        out.stackTag = String(parseYamlScalar(value)).trim();
      } else if (key === 'created' || key === 'updated' || key === 'source') {
        out[key] = String(parseYamlScalar(value)).trim();
      }
    }
  }
  Object.assign(out, parseMemoryBody(rest));
  if (!out.title) {
    const heading = /^#{1,6}\s+(.+)$/m.exec(out.body);
    out.title = heading ? heading[1].trim() : '';
  }
  return out;
}

function parseMemoryBody(rest) {
  if (!rest.includes('**')) return { body: rest.trim(), why: '', howToApply: '' };
  const bodyLines = [];
  const whyLines = [];
  const howLines = [];
  let section = 'body';
  for (const line of rest.split('\n')) {
    // 自写文件的标题固定，直接取出正文。手工变体（英文、空白、半角冒号等）仍按原格式解析。
    const standardWhy = line.startsWith(WHY_HEADING);
    const standardHow = line.startsWith(HOW_HEADING);
    const custom = !standardWhy && !standardHow && line.includes('**');
    if (standardWhy || (custom && WHY_HEADING_RE.test(line))) {
      section = 'why';
      const tail = standardWhy ? line.slice(WHY_HEADING.length).trimStart() : line.replace(WHY_HEADING_RE, '');
      if (tail.trim()) whyLines.push(tail);
      continue;
    }
    if (standardHow || (custom && HOW_HEADING_RE.test(line))) {
      section = 'how';
      const tail = standardHow ? line.slice(HOW_HEADING.length).trimStart() : line.replace(HOW_HEADING_RE, '');
      if (tail.trim()) howLines.push(tail);
      continue;
    }
    if (section === 'why') whyLines.push(line);
    else if (section === 'how') howLines.push(line);
    else bodyLines.push(line);
  }
  return { body: bodyLines.join('\n').trim(), why: whyLines.join('\n').trim(), howToApply: howLines.join('\n').trim() };
}

/**
 * 由标题生成文件名片段（保留中英文与数字，其余替换为短横线，限长）
 */
export function slugifyMemoryTitle(title) {
  const cleaned = redactCredentials(String(title ?? '')).text
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
  const chars = Array.from(cleaned).slice(0, MAX_SLUG_CHARS).join('').replace(/-+$/g, '');
  return chars || 'memory';
}

/**
 * 记忆文件所在目录：全局与技术栈记忆在 memory/global，项目私有记忆在项目目录（仓库共享经验不落天工目录）
 */
export function resolveMemoryFileDir({ scope, workspaceHash = '', workspaceRoot = '', name = '', tiangongHome, create = false } = {}) {
  if (scope === 'global' || scope === 'stack') {
    const dir = getGlobalMemoryDir({ tiangongHome });
    if (!isManagedHomePath(resolveTiangongHome({ tiangongHome }), dir, { directory: true })) return '';
    if (create) mkdirSync(dir, { recursive: true });
    return dir;
  }
  if (scope === 'project_private') {
    return resolveProjectMemoryDir(workspaceHash, { workspaceRoot, name, create, tiangongHome });
  }
  return '';
}

/**
 * 判断路径是否位于天工记忆目录内（写删前的越界保护）
 */
export function isInsideMemoryDir(filePath, tiangongHome) {
  try {
    if (unsafeMemoryPath(filePath)) return false;
    const root = resolve(getTiangongMemoryDir({ tiangongHome }));
    const target = resolve(String(filePath || ''));
    const rel = relative(root, target);
    return Boolean(rel) && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep) &&
      isManagedHomePath(dirname(root), target);
  } catch {
    return false;
  }
}

/**
 * 送给模型或写盘前，记忆的文本字段（标题、摘要、正文、为什么、适用条件）统一脱敏后的副本。
 * memory_get、情境提醒、命令提醒、行为条件与记忆文件写盘共用这一处理，兜住旧库原文与手工写进文件的凭据。
 * 截断由调用方在脱敏后执行，避免把长凭据截成无法识别的片段。
 * fields 给定时只处理这些字段（其余字段原样保留，调用方不会送出）
 */
export function redactMemoryTextFields(mem = {}, { fields = MEMORY_TEXT_FIELDS } = {}) {
  const out = { ...mem };
  for (const key of fields) {
    if (typeof out[key] !== 'string' || !out[key]) continue;
    out[key] = redactCredentials(out[key]).text;
  }
  return out;
}

/**
 * 读取记忆文件并对文本字段统一脱敏（送给模型前使用；读不到返回 null）
 */
export function readMemoryFileForModel(filePath, opts = {}) {
  const file = readMemoryFile(filePath);
  return file && !file.encodingBlocked ? redactMemoryTextFields(file, opts) : null;
}

function assertCurrentVersion(target, tiangongHome, expected) {
  if (!isInsideMemoryDir(target, tiangongHome)) {
    throw Object.assign(new Error('记忆路径含自管链接或不可用，已保留原件'), { code: 'FILE_LINKED' });
  }
  const st = lstatSync(target, { throwIfNoEntry: false });
  if (!st && !expected) return;
  if (!st || !expected || hashMemoryFileBytes(target) !== expected) {
    throw Object.assign(new Error('记忆文件在核对后发生了变化，请稍后重试'), { code: 'CONFLICT' });
  }
}

/**
 * 写入（或改写）一条记忆文件：改写只允许核对过原始字节的路径，新建时避开已有文件和在用路径。
 * 在数据库事务中传入 defer：行、修订、事件都写完后才替换文件，提交失败时只恢复未被再次修改的版本。
 * 返回 { ok, filePath, contentHash, dir }
 */
export function writeMemoryFile(mem, {
  tiangongHome, workspaceRoot = '', workspaceName = '', original = null, isReserved, defer
} = {}) {
  try {
    const scope = String(mem?.scope || '');
    let target = String(mem?.filePath || '').trim();
    if (target && !isInsideMemoryDir(target, tiangongHome)) return { ok: false, reason: 'FILE_LINKED' };
    let dir = target ? dirname(target) : '';
    if (!target) {
      dir = resolveMemoryFileDir({
        scope,
        workspaceHash: mem?.workspaceHash,
        workspaceRoot,
        name: workspaceName,
        tiangongHome,
        create: true
      });
      if (!dir) return { ok: false, reason: 'no_memory_dir' };
      const idPart = Number.isInteger(Number(mem?.id)) && Number(mem.id) > 0 ? `${Math.trunc(Number(mem.id))}-` : '';
      const stem = `${idPart}${slugifyMemoryTitle(mem?.title)}`;
      target = join(dir, `${stem}.md`);
      for (let i = 1; lstatSync(target, { throwIfNoEntry: false }) || isReserved?.(target); i += 1) {
        if (i > 1000) return { ok: false, reason: 'CONFLICT' };
        target = join(dir, `${stem}-restored${i === 1 ? '' : '-' + i}.md`);
      }
    }
    if (unsafeMemoryPath(target)) return { ok: false, reason: 'SECRET_DETECTED' };
    mkdirSync(dir, { recursive: true });
    // 写文件前统一脱敏（入库已脱敏；这里兜住旧库原文、手工或外部来源带进来的凭据）
    const text = serializeMemoryFile(redactMemoryTextFields(mem));
    const contentHash = computeMemoryContentHash(text);
    const beforeReplace = () => assertCurrentVersion(target, tiangongHome, original?.contentHash);
    const write = () => {
      beforeReplace();
      atomicWriteFileSync(target, text, { beforeReplace });
    };
    if (defer) {
      defer(write, () => {
        const check = () => assertCurrentVersion(target, tiangongHome, contentHash);
        check();
        if (original) atomicWriteFileSync(target, original.bytes, { beforeReplace: check });
        else unlinkSync(target);
      });
    } else write();
    return { ok: true, filePath: target, contentHash, dir };
  } catch (err) {
    return { ok: false, reason: 'write_failed', error: String(err?.message || err) };
  }
}

/**
 * 读取并解析记忆文件（为空或超过 256KB、读失败返回 null）。带 UTF-8 BOM 的文件照常解析（手工以带 BOM 保存的修改也能被对账
 * 同步，不会被静默跳过、之后被天工改写这条记忆时覆盖掉），hadBom 为 true；内容哈希按原始字节算（与 hashMemoryFileBytes 一致，
 * UTF-8 无 BOM 的文件与此前相同），带 BOM 的文件与天工写过的版本对不上。
 * Hook 只需正文三段，bodyOnly 仍检查文件和编码，略过哈希与 YAML 字段解析。输出前由渲染器脱敏。
 */
export function readMemoryFile(filePath, { includeBytes = false, bodyOnly = false } = {}) {
  try {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_MEMORY_FILE_BYTES) return null;
    const buf = readFileSync(filePath);
    if (buf.length === 0 || buf.length > MAX_MEMORY_FILE_BYTES) return null;
    const hadBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
    const info = bodyOnly ? {} : {
      contentHash: createHash('sha256').update(buf).digest('hex').slice(0, 16),
      filePath, ...(hadBom ? { hadBom: true } : {}), ...(includeBytes ? { bytes: buf } : {})
    };
    // 不允许零字节（无 BOM 的 UTF-16 也可能是合法的 UTF-8 字节序列）。
    if (buf.includes(0) || !isUtf8(buf)) return { ...info, encodingBlocked: true };
    const text = buf.toString('utf8', hadBom ? 3 : 0);
    return bodyOnly ? parseMemoryBody(splitMemoryFile(text).rest) : { ...parseMemoryFile(text), ...info };
  } catch {
    return null;
  }
}

/**
 * 删除记忆文件（仅限天工记忆目录内；不存在视为成功）
 */
export function deleteMemoryFile(filePath, { tiangongHome, expectedHash } = {}) {
  const target = String(filePath || '').trim();
  if (!target) return { ok: true, deleted: false };
  if (!isInsideMemoryDir(target, tiangongHome)) return { ok: false, reason: 'outside_memory_dir' };
  if (basename(target).toUpperCase() === MEMORY_INDEX_FILENAME.toUpperCase()) return { ok: false, reason: 'index_file' };
  try {
    if (!existsSync(target)) return { ok: true, deleted: false };
    if (expectedHash !== undefined && (!expectedHash || hashMemoryFileBytes(target) !== expectedHash)) {
      return { ok: false, reason: 'modified' };
    }
    unlinkSync(target);
    return { ok: true, deleted: true };
  } catch (err) {
    return { ok: false, reason: 'delete_failed', error: String(err?.message || err) };
  }
}

function truncateChars(text, max) {
  const chars = Array.from(String(text ?? '').replace(/\s+/g, ' ').trim());
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

/**
 * 生成目录索引 MEMORY.md：一行一条「- [#编号 [类型] 标题](文件) — 适用条件」
 */
export function renderMemoryIndex(entries, { heading = '记忆索引' } = {}) {
  const lines = [
    `# ${heading}`,
    '',
    '<!-- 由天工自动生成：编辑记忆请改对应文件或用 memory_update，不要手工改本索引 -->',
    ''
  ];
  const list = (Array.isArray(entries) ? entries : []).filter((e) => e && e.filePath && !unsafeMemoryPath(e.filePath));
  if (list.length === 0) {
    lines.push('（暂无记忆）');
  }
  for (const e of list) {
    const rel = basename(String(e.filePath));
    const title = truncateChars(redactCredentials(String(e.title ?? '')).text, INDEX_LINE_TITLE_CHARS);
    const how = truncateChars(redactCredentials(String(e.howToApply || e.description || '')).text, INDEX_LINE_HOW_CHARS);
    const typeTag = redactCredentials(String(e.memoryType || 'lesson')).text;
    lines.push(`- [#${e.id} [${typeTag}] ${title}](${rel.replace(/ /g, '%20')})${how ? ` — ${how}` : ''}`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * 原子改写目录索引（目录级文件锁保护并发写）
 */
export function writeMemoryIndexFile(dir, entries, { heading, tiangongHome } = {}) {
  try {
    if (!dir) return { ok: false, reason: 'no_dir' };
    const target = join(dir, MEMORY_INDEX_FILENAME);
    if (!isInsideMemoryDir(target, tiangongHome)) return { ok: false, reason: 'outside_memory_dir' };
    mkdirSync(dir, { recursive: true });
    const text = renderMemoryIndex(entries, { heading: heading && redactCredentials(heading).text });
    withFileLockSync(`${target}.lock`, () => {
      atomicWriteFileSync(target, text, { beforeReplace: () => {
        if (!isInsideMemoryDir(target, tiangongHome)) throw new Error('索引路径已变更');
      } });
    }, { timeoutMs: 3000, staleMs: 30000 });
    return { ok: true, filePath: target };
  } catch (err) {
    return { ok: false, reason: 'write_failed', error: String(err?.message || err) };
  }
}
