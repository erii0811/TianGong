/**
 * 天工（TianGong）技能库（方案 §2.2、§2.4、§13 第 5 项）
 * - 唯一真相：<天工目录>/skills/<名称>/：SKILL.md 写通用流程，hosts/<宿主>.md 写该宿主的差异（覆盖层），
 *   其余文件（脚本、参考资料）随技能一起生成；宿主编号与记忆的 hosts 一致（antigravity、claude）
 * - 生成：按 config.json 的 hosts.<宿主>.enabled 生成到各宿主的用户级技能目录（AG：<AG 配置目录>/skills；
 *   Claude：<Claude 配置目录>/skills，默认关闭，没有 Claude 配置目录时不可开启、不创建目录）
 * - 生成清单 <天工目录>/state/skills.json：记录各宿主目录里哪些技能由天工生成及每个文件的哈希；同名但不在清单里的
 *   宿主技能是用户自管的，不覆盖；清单里的技能被手动改过（文件哈希对不上）同样不覆盖，两者都在技能库视图里提示冲突
 * - 收归：把宿主里已有的技能导入技能库，多个宿主版本可合并为「主版本作通用流程 + 其余宿主只记差异」，合并后逐个宿主
 *   重新渲染核对与原文等价才落盘；收归后这些宿主副本改为由天工生成
 * - 缓存（§11）：技能名称或描述变化（含新增、删除）会改变宿主的技能列表，自动生成只在没有热缓存时写入，写入前一刻
 *   重新判定；只改正文与附带文件的随时写入；面板与命令行的「立即生成」不判定
 * - 写入的文本一律 UTF-8 无 BOM；零第三方运行时依赖，全链路 Fail-Open
 *
 * 覆盖层格式（hosts/<宿主>.md）：
 * - 可选 YAML 头：除 name 外的键覆盖通用流程的同名键（如该宿主专用的 description），没有的键追加
 * - 第一个「## 」小节之前的正文非空时，整段替换通用流程的开头部分
 * - 「## 标题」与通用流程同名的小节整节替换；正文只有一行 <!-- 天工：本宿主省略这一节 --> 时删除该小节
 * - 通用流程里没有的小节按顺序追加在末尾；首行写 <!-- 天工：插在「某小节标题」之后 --> 或 <!-- 天工：插在开头 --> 时插到指定位置
 * - 首个非空行为 <!-- 天工：整篇替换 --> 时，其后的全文（可含 YAML 头）就是该宿主的完整 SKILL.md
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync, sleepSyncMs, withFileLockSync } from './atomic-fs.mjs';
import { readInboxFileIntents } from './inbox-file-intent.mjs';
import { parseCheckedJson, requireCredentialFree } from './checked-json.mjs';
import { decodeTextFile, decodeUtf8Text } from './text-file-encoding.mjs';
import { probeClaudeConfigDir, resolveClaudeConfigDir } from './claude-source.mjs';
import { evaluateHostCacheState } from './host-cache-state.mjs';
import { resolveHostConfigRoot } from './prefix-fingerprint.mjs';
import {
  assertManagedFile,
  getTiangongBackupsDir,
  readManagedRecord,
  readTiangongConfig,
  resolveTiangongHomeForData,
  unsafeMemoryPath,
  unsafeToBackupBytes,
  updateTiangongConfig
} from './tiangong-home.mjs';

export const SKILL_FILENAME = 'SKILL.md';
export const SKILL_HOSTS_DIRNAME = 'hosts';
export const SKILL_HOST_IDS = Object.freeze(['antigravity', 'claude']);
export const SKILL_HOST_LABELS = Object.freeze({ antigravity: 'Antigravity', claude: 'Claude' });
export const MAX_SKILL_FILE_BYTES = 512 * 1024;
export const MAX_SKILL_EXTRA_FILES = 200;
export const MAX_SKILL_TOTAL_BYTES = 8 * 1024 * 1024;

export const OVERLAY_FULL_REPLACE = '<!-- 天工：整篇替换 -->';
export const OVERLAY_OMIT_SECTION = '<!-- 天工：本宿主省略这一节 -->';
export const OVERLAY_INSERT_AT_START = '<!-- 天工：插在开头 -->';
const OVERLAY_ANCHOR_RE = /^<!--\s*天工：插在「(.+)」之后\s*-->$/;
const START_ANCHOR = '\u0000start';
const MANIFEST_VERSION = 1;
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

function nowOf(now) {
  const n = Number(now);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : Date.now();
}

function homeOf(opts = {}) {
  return opts.tiangongHome ? resolve(opts.tiangongHome) : resolveTiangongHomeForData(opts.dataDir);
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

function pathKey(p) {
  const r = resolve(String(p || '')).replace(/\\/g, '/');
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

/**
 * 技能名即目录名：1–64 字，不含路径分隔符与 Windows 非法字符，不以点开头，不以点或空格结尾
 */
export function isValidSkillName(name) {
  const n = String(name ?? '');
  if (!n || Array.from(n).length > 64 || n !== n.trim() || unsafeMemoryPath(n)) return false;
  if (n.startsWith('.') || /[. ]$/.test(n)) return false;
  return !/[\\/:*?"<>|\u0000-\u001f]/.test(n);
}

/** 入库与中断恢复必须从同一份原提案得到同一目录名。 */
export function draftSkillName(name) {
  return String(name || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
}

/**
 * 生成清单里的文件相对路径：正斜杠分隔的普通相对路径，没有空段、. 与 ..，不是绝对路径、盘符或反斜杠路径
 */
export function isSafeSkillRelPath(rel) {
  const s = String(rel ?? '');
  if (!s || s.length > 1024 || s.includes('\\') || s.includes('\u0000') || s.startsWith('/') || /^[A-Za-z]:/.test(s)) return false;
  return s.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/**
 * target 是否在 base 目录之内（不含 base 本身）
 */
function isInsideDir(base, target) {
  return pathKey(target).startsWith(`${pathKey(base)}/`);
}

export function getSkillLibraryDir(opts) {
  return join(homeOf(opts), 'skills');
}

export function getSkillManifestPath(opts) {
  return join(homeOf(opts), 'state', 'skills.json');
}

// =============================================================================
// 1. SKILL.md 解析、覆盖层渲染与合并
// =============================================================================

function normalizeText(text) {
  return String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

function splitLines(text) {
  const raw = normalizeText(text);
  const lines = raw.split('\n');
  if (raw.endsWith('\n')) lines.pop();
  return lines;
}

function parseFrontmatterBlocks(lines) {
  const blocks = [];
  let cur = null;
  for (const line of lines) {
    const m = /^([A-Za-z_][\w-]*)\s*:/.exec(line);
    if (m) {
      cur = { key: m[1], lines: [line] };
      blocks.push(cur);
      continue;
    }
    if (cur) cur.lines.push(line);
    else blocks.push({ key: '', lines: [line] });
  }
  return blocks;
}

function unquoteScalar(raw) {
  const t = String(raw || '').trim();
  if (t.length >= 2 && ((t[0] === '"' && t.endsWith('"')) || (t[0] === "'" && t.endsWith("'")))) return t.slice(1, -1).trim();
  return t;
}

/**
 * 读取 YAML 头某个键的标量值（支持 | 与 > 块标量）
 */
export function frontmatterValue(blocks, key) {
  const b = (Array.isArray(blocks) ? blocks : []).find((x) => x.key === key);
  if (!b) return '';
  const first = b.lines[0].slice(b.lines[0].indexOf(':') + 1).trim();
  if (/^[|>][-+]?$/.test(first)) {
    const body = b.lines.slice(1).map((l) => l.trim());
    return first[0] === '>' ? body.filter(Boolean).join(' ') : body.join('\n').trim();
  }
  return unquoteScalar(first);
}

/**
 * 解析 SKILL.md：{ frontmatter: 块数组 | null, preamble: 行数组, sections: [{ heading, headingLine, lines }] }
 * 小节按二级标题（## ）切分，围栏代码块里的 ## 不算
 */
export function parseSkillDocument(text) {
  const lines = splitLines(text);
  let frontmatter = null;
  let bodyStart = 0;
  if (lines[0] === '---') {
    for (let i = 1; i < lines.length; i += 1) {
      if (lines[i] === '---' || lines[i] === '...') {
        frontmatter = parseFrontmatterBlocks(lines.slice(1, i));
        bodyStart = i + 1;
        break;
      }
    }
  }
  const preamble = [];
  const sections = [];
  let cur = null;
  let fence = '';
  for (const line of lines.slice(bodyStart)) {
    const fm = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fm) {
      if (!fence) fence = fm[1][0];
      else if (fm[1][0] === fence) fence = '';
    }
    const hm = !fence && !fm ? /^##(?!#)\s*(.*)$/.exec(line) : null;
    if (hm) {
      cur = { heading: hm[1].replace(/\s+#+\s*$/, '').trim(), headingLine: line, lines: [] };
      sections.push(cur);
      continue;
    }
    (cur ? cur.lines : preamble).push(line);
  }
  return { frontmatter, preamble, sections };
}

function serializeSkillDocument({ frontmatter, preamble, sections }) {
  const out = [];
  if (frontmatter) out.push('---', ...frontmatter.flatMap((b) => b.lines), '---');
  out.push(...preamble);
  for (const s of sections) out.push(s.headingLine, ...s.lines);
  return `${out.join('\n')}\n`;
}

function headingKey(heading) {
  return String(heading || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function hasContent(lines) {
  return (Array.isArray(lines) ? lines : []).some((l) => String(l).trim());
}

function canonicalLines(lines) {
  return (Array.isArray(lines) ? lines : []).map((l) => String(l).replace(/\s+$/, '')).join('\n');
}

/**
 * 规范化比较用文本：去 BOM、统一换行、去行尾空白、文末只留一个换行
 */
export function canonicalSkillText(text) {
  return `${normalizeText(text).split('\n').map((l) => l.replace(/\s+$/, '')).join('\n').replace(/\n+$/, '')}\n`;
}

function firstContentIndex(lines) {
  return lines.findIndex((l) => String(l).trim());
}

function parseOverlay(text) {
  const raw = normalizeText(text);
  const lines = splitLines(raw);
  const idx = firstContentIndex(lines);
  if (idx >= 0 && lines[idx].trim() === OVERLAY_FULL_REPLACE) {
    return { mode: 'replace', content: `${lines.slice(idx + 1).join('\n').replace(/^\n+/, '')}\n` };
  }
  const doc = parseSkillDocument(raw);
  const sections = doc.sections.map((s) => {
    const lines2 = [...s.lines];
    const ci = firstContentIndex(lines2);
    let anchor = '';
    let omit = false;
    if (ci >= 0) {
      const first = lines2[ci].trim();
      const am = OVERLAY_ANCHOR_RE.exec(first);
      if (first === OVERLAY_INSERT_AT_START) {
        anchor = START_ANCHOR;
        lines2.splice(ci, 1);
      } else if (am) {
        anchor = headingKey(am[1]);
        lines2.splice(ci, 1);
      }
    }
    const content = lines2.filter((l) => l.trim());
    if (content.length === 1 && content[0].trim() === OVERLAY_OMIT_SECTION) omit = true;
    return { heading: s.heading, headingLine: s.headingLine, lines: lines2, anchor, omit };
  });
  return { mode: 'sections', frontmatter: doc.frontmatter, preamble: doc.preamble, sections };
}

/**
 * 按覆盖层渲染某个宿主的 SKILL.md（没有覆盖层时返回通用流程原文，只去掉 BOM）
 */
export function renderSkillForHost(baseText, overlayText = null) {
  const baseNorm = String(baseText ?? '').replace(/^\uFEFF/, '');
  if (overlayText === null || overlayText === undefined || !String(overlayText).trim()) return baseNorm;
  const ov = parseOverlay(overlayText);
  if (ov.mode === 'replace') return ov.content;
  const base = parseSkillDocument(baseNorm);
  let frontmatter = base.frontmatter ? base.frontmatter.map((b) => ({ key: b.key, lines: [...b.lines] })) : null;
  if (Array.isArray(ov.frontmatter) && ov.frontmatter.length > 0) {
    frontmatter = frontmatter || [];
    for (const ob of ov.frontmatter) {
      if (!ob.key || ob.key === 'name') continue;
      const i = frontmatter.findIndex((b) => b.key === ob.key);
      if (i >= 0) frontmatter[i] = { key: ob.key, lines: [...ob.lines] };
      else frontmatter.push({ key: ob.key, lines: [...ob.lines] });
    }
  }
  const preamble = hasContent(ov.preamble) ? ov.preamble : base.preamble;
  const byHeading = new Map();
  for (const s of ov.sections) {
    const k = headingKey(s.heading);
    if (!byHeading.has(k)) byHeading.set(k, s);
  }
  const used = new Set();
  const out = [];
  for (const s of base.sections) {
    const o = byHeading.get(headingKey(s.heading));
    if (o && !used.has(o)) {
      used.add(o);
      if (!o.omit) out.push({ heading: o.heading, headingLine: o.headingLine, lines: o.lines, anchorOf: '' });
    } else {
      out.push({ ...s, anchorOf: '' });
    }
  }
  for (const o of ov.sections) {
    if (used.has(o) || o.omit) continue;
    const sec = { heading: o.heading, headingLine: o.headingLine, lines: o.lines, anchorOf: o.anchor };
    if (o.anchor === START_ANCHOR) {
      let i = 0;
      while (i < out.length && out[i].anchorOf === START_ANCHOR) i += 1;
      out.splice(i, 0, sec);
    } else if (o.anchor) {
      let at = -1;
      for (let i = out.length - 1; i >= 0; i -= 1) {
        if (headingKey(out[i].heading) === o.anchor) {
          at = i;
          break;
        }
      }
      if (at < 0) {
        out.push(sec);
      } else {
        let i = at + 1;
        while (i < out.length && out[i].anchorOf === o.anchor) i += 1;
        out.splice(i, 0, sec);
      }
    } else {
      out.push(sec);
    }
  }
  return serializeSkillDocument({ frontmatter, preamble, sections: out });
}

/**
 * 由「通用流程」与某个宿主的完整版本计算覆盖层：能用小节差异表达且渲染后与原文等价时用差异（sections），
 * 否则退回整篇替换（replace）。返回 { mode, overlayText }
 */
export function buildOverlayFromVersion(baseText, hostText) {
  const replace = () => ({ mode: 'replace', overlayText: `${OVERLAY_FULL_REPLACE}\n${normalizeText(hostText).replace(/\n*$/, '\n')}` });
  if (canonicalSkillText(baseText) === canonicalSkillText(hostText)) return { mode: 'same', overlayText: '' };
  const base = parseSkillDocument(baseText);
  const host = parseSkillDocument(hostText);
  if (!base.frontmatter !== !host.frontmatter) return replace();
  const fmOut = [];
  if (host.frontmatter) {
    const baseKeys = new Map(base.frontmatter.filter((b) => b.key).map((b) => [b.key, b]));
    const hostKeys = new Set(host.frontmatter.filter((b) => b.key).map((b) => b.key));
    for (const k of baseKeys.keys()) {
      if (!hostKeys.has(k)) return replace();
    }
    if (host.frontmatter.some((b) => !b.key) || base.frontmatter.some((b) => !b.key)) return replace();
    for (const hb of host.frontmatter) {
      const bb = baseKeys.get(hb.key);
      if (hb.key === 'name') {
        if (!bb || canonicalLines(bb.lines) !== canonicalLines(hb.lines)) return replace();
        continue;
      }
      if (!bb || canonicalLines(bb.lines) !== canonicalLines(hb.lines)) fmOut.push(...hb.lines);
    }
  }
  const preambleDiffers = canonicalLines(base.preamble) !== canonicalLines(host.preamble);
  if (preambleDiffers && !hasContent(host.preamble)) return replace();
  const dupCheck = (secs) => new Set(secs.map((s) => headingKey(s.heading))).size !== secs.length;
  if (dupCheck(base.sections) || dupCheck(host.sections)) return replace();
  const hostByKey = new Map(host.sections.map((s) => [headingKey(s.heading), s]));
  const baseKeys = new Set(base.sections.map((s) => headingKey(s.heading)));
  const secOut = [];
  for (const s of base.sections) {
    const h = hostByKey.get(headingKey(s.heading));
    if (!h) {
      secOut.push(s.headingLine, OVERLAY_OMIT_SECTION, '');
    } else if (canonicalLines(h.lines) !== canonicalLines(s.lines) || h.headingLine !== s.headingLine) {
      secOut.push(h.headingLine, ...h.lines);
    }
  }
  let prev = '';
  for (const h of host.sections) {
    if (!baseKeys.has(headingKey(h.heading))) {
      secOut.push(h.headingLine, prev ? `<!-- 天工：插在「${prev}」之后 -->` : OVERLAY_INSERT_AT_START, ...h.lines);
    }
    prev = h.heading;
  }
  const parts = [];
  if (fmOut.length > 0) parts.push('---', ...fmOut, '---');
  if (preambleDiffers) parts.push(...host.preamble);
  parts.push(...secOut);
  const overlayText = `${parts.join('\n')}\n`;
  if (canonicalSkillText(renderSkillForHost(baseText, overlayText)) === canonicalSkillText(hostText)) {
    return { mode: 'sections', overlayText };
  }
  return replace();
}

/**
 * 技能列表缓存键：名称与描述（宿主技能列表进系统提示的部分）
 */
export function skillListingKey(skillText) {
  const doc = parseSkillDocument(skillText);
  return sha256(`${frontmatterValue(doc.frontmatter, 'name')}\u0000${frontmatterValue(doc.frontmatter, 'description')}`);
}

// =============================================================================
// 2. 文件读写辅助
// =============================================================================

function readTextFileBounded(filePath, maxBytes = MAX_SKILL_FILE_BYTES) {
  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.nlink !== 1 || lst.size > maxBytes) return null;
    const buf = readFileSync(filePath);
    const text = decodeUtf8Text(buf);
    return text === null || unsafeMemoryPath(text) ? null : text;
  } catch {
    return null;
  }
}

/**
 * 递归列出技能目录里的附带文件（相对路径，正斜杠）：跳过根目录的 SKILL.md 与 hosts/、符号链接；超出数量或体积返回 error
 */
function listExtraFiles(dir, { excludeHosts = true } = {}) {
  const files = [];
  let total = 0;
  const walk = (cur, relBase) => {
    let ents;
    try {
      ents = readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      if (!relBase && (ent.name === SKILL_FILENAME || (excludeHosts && ent.name === SKILL_HOSTS_DIRNAME))) continue;
      if (ent.isSymbolicLink()) continue;
      const full = join(cur, ent.name);
      if (ent.isDirectory()) {
        walk(full, rel);
      } else if (ent.isFile()) {
        let size = 0;
        try {
          size = statSync(full).size;
        } catch {
          continue;
        }
        total += size;
        files.push(rel);
      }
      if (files.length > MAX_SKILL_EXTRA_FILES || total > MAX_SKILL_TOTAL_BYTES) throw new Error('技能附带文件超过数量或体积上限');
    }
  };
  walk(dir, '');
  return files.sort();
}

function readDirHashes(dir) {
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
  } catch {
    return null;
  }
  const out = {};
  const skill = join(dir, SKILL_FILENAME);
  try {
    const st = lstatSync(skill);
    // SKILL.md 被换成链接：记成对不上的哈希（按手动改过处理），不跟随链接去读
    if (st.isSymbolicLink()) out[SKILL_FILENAME] = 'symlink';
    else if (st.isFile()) out[SKILL_FILENAME] = sha256(readFileSync(skill));
  } catch {
    // 没有 SKILL.md
  }
  try {
    for (const rel of listExtraFiles(dir, { excludeHosts: false })) {
      out[rel] = sha256(readFileSync(join(dir, ...rel.split('/'))));
    }
  } catch {
    return out;
  }
  return out;
}

/**
 * 宿主技能目录下一层的技能目录是什么形态（只做 lstat 与 realpath，不跟随链接读内容）：
 * - missing：不存在
 * - dir：普通目录，且真实路径恰在宿主技能根目录（真实路径）的下一层
 * - link / not_dir / outside / unreadable：符号链接或目录联接、不是目录、真实路径越出宿主技能根目录下一层、读不到——
 *   一律按用户自管处理：不写、不删、不读哈希（W1 验收第 2 轮修复补齐，此前读哈希与删除都跟随链接，会删到链接目标里）
 */
function hostSkillDirKind(root, dir) {
  let st;
  try {
    if (lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) return 'link';
    st = lstatSync(dir);
  } catch (err) {
    return err?.code === 'ENOENT' || err?.code === 'ENOTDIR' ? 'missing' : 'unreadable';
  }
  if (st.isSymbolicLink()) return 'link';
  if (!st.isDirectory()) return 'not_dir';
  try {
    if (pathKey(dirname(realpathSync(dir))) !== pathKey(realpathSync(root))) return 'outside';
  } catch {
    return 'unreadable';
  }
  return 'dir';
}

const HOST_SKILL_DIR_KIND_TEXT = Object.freeze({
  link: '是指向其他位置的链接（符号链接或目录联接）',
  not_dir: '不是目录',
  outside: '实际位置不在宿主技能目录下一层',
  unreadable: '读不到'
});

function userManagedDirConflict(hctx, name, kind) {
  return {
    name,
    kind: 'linked',
    reason: kind,
    message: `${hctx.label} 里的「${name}」${HOST_SKILL_DIR_KIND_TEXT[kind] || HOST_SKILL_DIR_KIND_TEXT.unreadable}，按用户自管处理：天工不写入、不删除、也不读取其中的文件；需要天工生成时请先把它换成普通目录或移走`
  };
}

function sameHashes(a, b) {
  const ka = Object.keys(a || {}).sort();
  const kb = Object.keys(b || {}).sort();
  if (ka.length !== kb.length) return false;
  return ka.every((k, i) => k === kb[i] && a[k] === b[k]);
}

// 库根、备份目录的每一层都由天工管理。不存在的路径可以创建，联接、普通文件和不可读路径不能接管。
function safeDirectory(root, child) {
  const kind = hostSkillDirKind(root, child);
  return kind === 'dir' || kind === 'missing';
}

// 只检查原字节，不改写脚本、参数或附件。二进制附件仍按常用编码查找明文。
function checkSkillBytes(rel, bytes) {
  if (!isSafeSkillRelPath(rel) || unsafeMemoryPath(rel)) throw new Error('技能文件路径不安全，已保留原件');
  const utf8 = decodeUtf8Text(bytes);
  if (/^(?:SKILL\.md|hosts\/(?:antigravity|claude)\.md)$/i.test(rel) && (utf8 === null || bytes.length > MAX_SKILL_FILE_BYTES)) {
    throw new Error('技能正文或覆盖层不是 UTF-8 文本或超出大小上限');
  }
  const text = utf8 ?? decodeTextFile(bytes).text;
  if (utf8 === null && unsafeToBackupBytes(bytes)) throw new Error('附件含疑似凭据或检查失败');
  if (text == null) {
    if (/\.(?:md|jsonl?|ini|conf|ya?ml|toml|txt)$/i.test(rel)) throw new Error('无法检查技能附件编码');
    return;
  }
  if (text.includes('[已脱敏:')) throw new Error('不能把脱敏占位值写入技能');
  if (/\.json$/i.test(rel)) parseCheckedJson(text);
  else if (/\.jsonl$/i.test(rel)) {
    for (const line of text.split(/\r?\n/)) if (line.trim()) parseCheckedJson(line);
  } else requireCredentialFree(text);
}

// 不能用跳过链接、忽略读失败的展示清单决定是否可整目录替换。只允许将检查过的字节写入备份和收归副本。
function checkedFiles(dir, contents, directories, modes) {
  const files = Object.create(null);
  if (unsafeMemoryPath(dir)) throw new Error('技能目录含疑似凭据');
  let bytes = 0;
  let entries = 0;
  const walk = (cur, prefix) => {
    if (hostSkillDirKind(dirname(cur), cur) !== 'dir') throw new Error('技能目录包含链接或无法读取，已保留原件');
    for (const name of readdirSync(cur)) {
      const rel = prefix + name;
      if (!isSafeSkillRelPath(rel) || unsafeMemoryPath(rel)) throw new Error('技能文件名不安全，已保留原件');
      const path = join(cur, name);
      const entry = lstatSync(path);
      if (++entries > MAX_SKILL_EXTRA_FILES * 3 || (bytes += entry.size) > MAX_SKILL_TOTAL_BYTES + MAX_SKILL_FILE_BYTES * 3) {
        throw new Error('技能目录超过安全校验上限，请手工处理');
      }
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        directories?.push(rel);
        walk(path, rel + '/');
      } else if (entry.isFile() && entry.nlink === 1) {
        const buf = readFileSync(path);
        if (buf.length !== entry.size) throw new Error('技能文件在检查期间发生变化');
        checkSkillBytes(rel, buf);
        files[rel] = sha256(buf);
        contents?.set(rel, buf);
        modes?.set(rel, entry.mode & 0o777);
      } else throw new Error('技能包含链接或非常规文件，请手工合并');
    }
  };
  walk(dir, '');
  return files;
}

function backupDir(srcDir, home, label, nowMs, expected) {
  const contents = new Map();
  const directories = [];
  const modes = new Map();
  const files = checkedFiles(srcDir, contents, directories, modes);
  if (expected && !sameHashes(expected, files)) throw new Error('技能文件已变化，请重新检查');
  const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, '-');
  const root = getTiangongBackupsDir(home);
  if (!safeDirectory(home, root)) throw new Error('备份根目录不是普通目录');
  mkdirSync(root, { recursive: true });
  // 同毫秒的收归、覆盖不能共用并改写上一次备份。
  const dest = join(mkdtempSync(join(root, stamp + '-')), ...label.split('/'));
  mkdirSync(dest, { recursive: true });
  for (const rel of directories) mkdirSync(join(dest, rel), { recursive: true });
  for (const [rel, buf] of contents) {
    const path = join(dest, rel);
    assertManagedFile(home, path);
    writeFileSync(path, buf, { flag: 'wx', mode: modes.get(rel) });
  }
  if (!sameHashes(files, checkedFiles(dest))) throw new Error('备份校验失败，已保留原件');
  return dest;
}

// =============================================================================
// 3. 生成清单与宿主配置
// =============================================================================

function emptyManifest() {
  return { version: MANIFEST_VERSION, hosts: {}, library: {}, pending: {}, lastSync: null };
}

/**
 * 只采信合规的生成记录：技能名不合法、没有文件表或文件相对路径越界的条目整条丢弃（清单被篡改或损坏时，
 * 删除与覆盖都不会越出宿主技能目录；丢弃后该目录按用户自管处理，不删不覆盖）。返回 { hosts, dropped }
 */
function sanitizeManifestHosts(rawHosts) {
  const hosts = {};
  let dropped = 0;
  for (const [hostId, rec] of Object.entries(isPlainObject(rawHosts) ? rawHosts : {})) {
    if (!isPlainObject(rec)) continue;
    const skills = {};
    for (const [name, srec] of Object.entries(isPlainObject(rec.skills) ? rec.skills : {})) {
      if (!isValidSkillName(name) || !isPlainObject(srec) || !isPlainObject(srec.files) || !Object.keys(srec.files).every(isSafeSkillRelPath)) {
        dropped += 1;
        continue;
      }
      skills[name] = srec;
    }
    hosts[hostId] = { ...rec, skills };
  }
  return { hosts, dropped };
}

function manifestRecord(opts) {
  return readManagedRecord(homeOf(opts), getSkillManifestPath(opts), { maxBytes: MAX_MANIFEST_BYTES });
}

function readSkillManifestReport(record) {
  const parsed = record.value;
  if (!parsed) return { manifest: emptyManifest(), dropped: 0 };
  const { hosts, dropped } = sanitizeManifestHosts(parsed.hosts);
  return {
    manifest: {
      ...emptyManifest(),
      ...parsed,
      hosts,
      library: isPlainObject(parsed.library) ? parsed.library : {},
      pending: isPlainObject(parsed.pending) ? parsed.pending : {}
    },
    dropped
  };
}

export function readSkillManifest(opts = {}) {
  try {
    return readSkillManifestReport(manifestRecord(opts)).manifest;
  } catch {
    return emptyManifest();
  }
}

function withManifestLock(opts, fn) {
  const lock = getSkillManifestPath(opts) + '.lock';
  assertManagedFile(homeOf(opts), lock);
  return withFileLockSync(lock, () => {
    if (readInboxFileIntents(opts).some(row => JSON.parse(row.value).kind === 'skill_draft')) {
      throw new Error('上次技能审批尚未恢复，暂不更改技能清单或生成副本');
    }
    const record = manifestRecord(opts);
    const { manifest, dropped } = readSkillManifestReport(record);
    return fn({ manifest, dropped, check: record.check, save: () => record.write({ ...manifest, version: MANIFEST_VERSION }) });
  }, { timeoutMs: 5000, staleMs: 60 * 1000 });
}

/**
 * 各宿主的技能生成开关：config.json 的 hosts.<宿主>.enabled（AG 默认开，Claude 默认关）。
 * 返回 { ok: true, hosts: { 宿主: { enabled } } }；config.json 读不出时返回 { ok: false, code, message, backupPath }——
 * 开关状态未知，调用方不得按默认值生成或删除任何宿主里的副本
 */
export function readSkillHostConfig(opts = {}) {
  const read = readTiangongConfig(homeOf(opts));
  if (!read.ok) return { ok: false, code: read.code, message: read.message, backupPath: read.backupPath || '' };
  const hosts = {};
  for (const id of SKILL_HOST_IDS) {
    hosts[id] = { enabled: read.config?.hosts?.[id]?.enabled === true };
  }
  return { ok: true, hosts };
}

function configUnreadableFailure(hostCfg) {
  return fail(hostCfg.code || 'CONFIG_UNREADABLE', `${hostCfg.message || '天工配置文件 config.json 读不出'}；技能生成开关状态未知，本次不改动任何宿主`, { backupPath: hostCfg.backupPath || '' });
}

export function resolveSkillHostRoot(hostId, { appDataDir, configRoot, claudeConfigDir } = {}) {
  if (hostId === 'antigravity') return join(resolveHostConfigRoot({ appDataDir, configRoot }), 'skills');
  if (hostId === 'claude') return join(resolveClaudeConfigDir({ claudeConfigDir }), 'skills');
  return '';
}

/**
 * 宿主是否可用：Claude 需要已有 Claude 配置目录（不存在时置灰、不创建）；AG 总是可用
 */
export function probeSkillHost(hostId, { claudeConfigDir } = {}) {
  if (hostId === 'claude') {
    const p = probeClaudeConfigDir({ claudeConfigDir });
    return { available: p.exists, reason: p.exists ? '' : 'no_config_dir' };
  }
  return { available: SKILL_HOST_IDS.includes(hostId), reason: '' };
}

/**
 * 开关某宿主的技能生成；开启 Claude 前要求 Claude 配置目录已存在
 */
export function setSkillHostEnabled(hostId, enabled, opts = {}) {
  if (!SKILL_HOST_IDS.includes(hostId)) return fail('INVALID_HOST', `未知的宿主：${hostId}`);
  if (enabled === true) {
    const probe = probeSkillHost(hostId, opts);
    if (!probe.available) return fail('HOST_UNAVAILABLE', `未检测到 ${SKILL_HOST_LABELS[hostId]} 配置目录，不能开启技能生成`);
  }
  const written = updateTiangongConfig({ hosts: { [hostId]: { enabled: enabled === true } } }, homeOf(opts));
  if (!written.ok) return fail(written.code || 'CONFIG_WRITE_FAILED', written.message || '写入天工配置文件失败', { backupPath: written.backupPath || '' });
  return { ok: true, host: hostId, enabled: enabled === true };
}

// =============================================================================
// 4. 技能库读取
// =============================================================================

/**
 * 列出技能库里的技能：[{ name, dir, baseText, overlays: { 宿主: 文本 }, files: [相对路径], description, error }]
 */
export function listLibrarySkills(opts = {}, { strict = false, snapshots } = {}) {
  const root = getSkillLibraryDir(opts);
  let ents = [];
  try {
    if (!safeDirectory(dirname(root), root)) throw new Error('技能库根目录是链接或不可读，已暂停生成');
    ents = readdirSync(root, { withFileTypes: true });
  } catch (err) {
    if (strict && err?.code !== 'ENOENT') throw err;
    return [];
  }
  const out = [];
  for (const ent of ents) {
    if (!isValidSkillName(ent.name)) continue;
    const dir = join(root, ent.name);
    const item = { name: ent.name, dir, baseText: '', overlays: {}, files: [], description: '', error: '' };
    if (hostSkillDirKind(root, dir) !== 'dir' || !safeDirectory(dir, join(dir, SKILL_HOSTS_DIRNAME))) {
      item.error = '技能目录或覆盖层不是普通目录，已保留现有副本，请手工合并';
      out.push(item);
      continue;
    }
    try {
      const hashes = checkedFiles(dir);
      snapshots?.set(ent.name, hashes);
    } catch {
      item.error = '包含疑似凭据、链接或无法安全检查的文件，已保留原件';
      out.push(item);
      continue;
    }
    const baseText = readTextFileBounded(join(dir, SKILL_FILENAME));
    if (baseText === null) {
      item.error = 'SKILL.md 缺失、超出大小或不是 UTF-8 文本';
      out.push(item);
      continue;
    }
    item.baseText = baseText;
    item.description = frontmatterValue(parseSkillDocument(baseText).frontmatter, 'description');
    for (const hostId of SKILL_HOST_IDS) {
      const ovPath = join(dir, SKILL_HOSTS_DIRNAME, `${hostId}.md`);
      if (!existsSync(ovPath)) continue;
      const ov = readTextFileBounded(ovPath);
      if (ov === null) {
        item.error = `覆盖层 hosts/${hostId}.md 超出大小或不是 UTF-8 文本`;
        continue;
      }
      item.overlays[hostId] = ov;
    }
    try {
      item.files = listExtraFiles(dir);
    } catch (err) {
      item.error = String(err?.message || err);
    }
    out.push(item);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * 渲染某个技能在某宿主的全部文件：Map<相对路径, Buffer>
 */
export function renderSkillFiles(skill, hostId) {
  const files = new Map();
  const text = renderSkillForHost(skill.baseText, skill.overlays?.[hostId] ?? null);
  files.set(SKILL_FILENAME, Buffer.from(text.replace(/^\uFEFF/, ''), 'utf8'));
  for (const rel of skill.files || []) {
    const path = skillFileTarget(skill.dir, rel);
    if (!path) throw new Error('技能附件路径不安全');
    assertManagedFile(dirname(skill.dir), path);
    files.set(rel, readFileSync(path));
  }
  for (const [rel, buf] of files) checkSkillBytes(rel, buf);
  return files;
}

function hashFiles(files) {
  const out = {};
  for (const [rel, buf] of files) out[rel] = sha256(buf);
  return out;
}

// =============================================================================
// 5. 规划与生成
// =============================================================================

function hostContext(hostId, opts, hostCfg) {
  const probe = probeSkillHost(hostId, opts);
  return {
    hostId,
    label: SKILL_HOST_LABELS[hostId],
    enabled: hostCfg[hostId]?.enabled === true,
    available: probe.available,
    probed: true,
    reason: probe.reason,
    root: resolveSkillHostRoot(hostId, opts)
  };
}

/**
 * 外部工具宿主（Claude）：未开启且从未生成过时不碰它的目录——连存在性检查都不做（§2.7「装了也不打扰」）；
 * 收归前要看它有哪些技能时，由调用方显式扫描（scanHosts）
 */
const QUIET_SKILL_HOSTS = new Set(['claude']);

function hasGeneratedRecords(manifest, hostId) {
  const prior = manifest?.hosts?.[hostId];
  return isPlainObject(prior?.skills) && Object.keys(prior.skills).length > 0;
}

function shouldLeaveHostUntouched(hostId, hostCfg, manifest, scanHosts = []) {
  return QUIET_SKILL_HOSTS.has(hostId)
    && hostCfg[hostId]?.enabled !== true
    && !hasGeneratedRecords(manifest, hostId)
    && !scanHosts.includes(hostId);
}

/**
 * 不探测的宿主上下文：只算路径（纯字符串运算，不访问文件系统），可用性未知；
 * reason 为 not_probed（未开启且从未生成过）或 config_unreadable（config.json 读不出，开关状态未知）
 */
function untouchedHostContext(hostId, opts, reason = 'not_probed') {
  return {
    hostId,
    label: SKILL_HOST_LABELS[hostId],
    enabled: false,
    available: false,
    probed: false,
    reason,
    root: resolveSkillHostRoot(hostId, opts)
  };
}

/**
 * 规划某个宿主的生成操作（不写盘）：返回 { ops, conflicts, upToDate, released }
 * ops：create / update / remove，sensitive 表示改变宿主技能列表（缓存敏感）
 */
function planHost(hctx, library, hostManifest, { names = null, force = [] } = {}) {
  const ops = [];
  const conflicts = [];
  const upToDate = [];
  const released = [];
  const forceSet = new Set(force);
  const desired = hctx.enabled && hctx.available ? library.filter((s) => !s.error && (!names || names.includes(s.name))) : [];
  if (hctx.enabled && hctx.available) {
    for (const item of library) {
      if (item.error && (!names || names.includes(item.name))) conflicts.push({ name: item.name, kind: 'render_failed', message: item.error });
    }
  }
  const desiredNames = new Set(desired.map((s) => s.name));
  for (const skill of desired) {
    const dir = join(hctx.root, skill.name);
    // 宿主里的技能目录是链接、不是目录或越出宿主技能目录下一层：按用户自管处理，强制覆盖也不动它
    const dirKind = hostSkillDirKind(hctx.root, dir);
    if (dirKind !== 'dir' && dirKind !== 'missing') {
      conflicts.push(userManagedDirConflict(hctx, skill.name, dirKind));
      continue;
    }
    let files;
    try {
      files = renderSkillFiles(skill, hctx.hostId);
    } catch (err) {
      conflicts.push({ name: skill.name, kind: 'render_failed', message: String(err?.message || err) });
      continue;
    }
    const hashes = hashFiles(files);
    const listingKey = skillListingKey(files.get(SKILL_FILENAME).toString('utf8'));
    const rec = hostManifest.skills[skill.name] || null;
    const onDisk = dirKind === 'dir' ? readDirHashes(dir) : null;
    if (!rec) {
      if (onDisk) {
        if (forceSet.has(skill.name)) {
          ops.push({ kind: 'overwrite', name: skill.name, dir, files, hashes, listingKey, sensitive: true, prevFiles: onDisk });
        } else {
          conflicts.push({ name: skill.name, kind: 'user_managed', message: `${hctx.label} 已有用户自管的同名技能，天工不覆盖` });
        }
        continue;
      }
      ops.push({ kind: 'create', name: skill.name, dir, files, hashes, listingKey, sensitive: true, prevFiles: null });
      continue;
    }
    if (onDisk && !sameHashes(onDisk, rec.files)) {
      if (forceSet.has(skill.name)) {
        ops.push({ kind: 'overwrite', name: skill.name, dir, files, hashes, listingKey, sensitive: rec.listingKey !== listingKey, prevFiles: onDisk });
      } else {
        conflicts.push({ name: skill.name, kind: 'modified', message: `${hctx.label} 里的生成副本被手动改过，天工不覆盖` });
      }
      continue;
    }
    if (!onDisk) {
      ops.push({ kind: 'create', name: skill.name, dir, files, hashes, listingKey, sensitive: true, prevFiles: null });
      continue;
    }
    if (sameHashes(hashes, rec.files)) {
      upToDate.push(skill.name);
      continue;
    }
    ops.push({ kind: 'update', name: skill.name, dir, files, hashes, listingKey, sensitive: rec.listingKey !== listingKey, prevFiles: rec.files });
  }
  if (!names) {
    for (const [name, rec] of Object.entries(hostManifest.skills)) {
      if (desiredNames.has(name) || library.some((s) => s.name === name && s.error)) continue;
      const dir = join(hctx.root, name);
      const dirKind = hostSkillDirKind(hctx.root, dir);
      if (dirKind === 'missing') {
        released.push({ name, reason: 'missing' });
        continue;
      }
      if (dirKind !== 'dir') {
        // 生成副本被换成链接（或不是目录、越出宿主技能目录）：不删除、不读哈希，交还给用户自管
        released.push({ name, reason: 'linked' });
        continue;
      }
      const onDisk = readDirHashes(dir);
      if (!onDisk) {
        released.push({ name, reason: 'missing' });
        continue;
      }
      if (!sameHashes(onDisk, rec.files)) {
        // 生成副本被手动改过：不删除，交还给用户自管
        released.push({ name, reason: 'modified' });
        continue;
      }
      if (!hctx.available) continue;
      ops.push({ kind: 'remove', name, dir, files: null, hashes: null, listingKey: '', sensitive: true, prevFiles: rec.files });
    }
  }
  return { ops, conflicts, upToDate, released };
}

/**
 * 技能目录里某个相对路径对应的文件；相对路径不合规、解析后越出技能目录，或途经的子目录被换成链接（不是普通目录）时
 * 返回空串（不读不写不删，不跟随链接写到或删到链接目标里）
 */
function skillFileTarget(dir, rel) {
  if (!isSafeSkillRelPath(rel)) return '';
  const target = join(dir, ...String(rel).split('/'));
  if (!isInsideDir(dir, target)) return '';
  for (let cur = dirname(target); isInsideDir(dir, cur); cur = dirname(cur)) {
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return '';
    } catch (err) {
      if (err?.code !== 'ENOENT') return '';
    }
  }
  return target;
}

function isSymlinkPath(p) {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

// 目录短暂被占用时只在同一目录内有限重试，每次重新核对原件和目标。
function renameSkillDir(from, to, expected) {
  const root = dirname(from);
  if (pathKey(root) !== pathKey(dirname(to))) throw new Error('技能目录跨层移动，已放弃操作');
  const original = lstatSync(from, { bigint: true });
  for (let attempt = 0; ; attempt++) {
    if (attempt) {
      const current = lstatSync(from, { bigint: true });
      if (original.dev !== current.dev || original.ino !== current.ino || !sameHashes(checkedFiles(from), expected)) {
        throw new Error('等待期间技能目录已变化，已放弃操作');
      }
    }
    if (hostSkillDirKind(root, from) !== 'dir' || hostSkillDirKind(root, to) !== 'missing') {
      throw new Error('技能目录已变化或被占用，未覆盖');
    }
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      if (attempt >= 3 || !['EPERM', 'EBUSY', 'EACCES'].includes(err?.code)) throw err;
      sleepSyncMs(15 * 2 ** attempt);
    }
  }
}

// 写入中途也可能失败。只清理本轮的文件子集，保留被其他进程改过的临时目录。
function discardSkillStage(dir, expected) {
  const dirs = [];
  const files = checkedFiles(dir, null, dirs);
  if (Object.keys(files).some(k => files[k] !== expected[k]) ||
      dirs.some(d => !Object.keys(expected).some(k => k.startsWith(d + '/')))) {
    throw new Error('临时技能目录已变化，已保留');
  }
  rmSync(dir, { recursive: true, force: true });
}

function applyOp(op, hctx, home, nowMs, backups, changes) {
  // 只动宿主技能目录下一层的技能目录（清单读入时已去掉越界条目，这里再兜一层）
  if (!isValidSkillName(op.name) || !isInsideDir(hctx.root, op.dir) || pathKey(dirname(op.dir)) !== pathKey(hctx.root)) {
    throw new Error(`技能目录越出宿主技能目录，已跳过：${op.name}`);
  }
  // 规划之后技能目录被换成链接（或不是目录、越出宿主技能目录下一层）：写入与删除前再核对一次，按用户自管跳过
  const dirKind = hostSkillDirKind(hctx.root, op.dir);
  if (dirKind !== 'dir' && dirKind !== 'missing') {
    throw new Error(userManagedDirConflict(hctx, op.name, dirKind).message);
  }
  const removing = op.kind === 'remove';
  if (removing && dirKind === 'missing') return;
  const creating = op.kind === 'create';
  if (dirKind !== (creating ? 'missing' : 'dir')) throw new Error('宿主技能目录已变化，请刷新后重试');
  if (op.kind === 'overwrite') {
    const path = backupDir(op.dir, home, `skills/${hctx.hostId}/${op.name}`, nowMs);
    backups.push({ name: op.name, path });
  }
  // 整套技能写完并复核后再交换。旧目录保留到生成清单落盘，批次失败时用来恢复。
  mkdirSync(hctx.root, { recursive: true });
  const stage = removing ? '' : mkdtempSync(join(hctx.root, '.tg-new-'));
  const saved = join(hctx.root, '.tg-old-' + randomBytes(12).toString('hex'));
  let moved = false;
  let installed = false;
  try {
    for (const [rel, buf] of op.files || []) {
      const target = skillFileTarget(stage, rel);
      if (!target) throw new Error(`技能文件路径越出技能目录：${rel}`);
      atomicWriteFileSync(target, buf);
    }
    if (stage && !sameHashes(checkedFiles(stage), op.hashes)) throw new Error('待生成的技能未通过校验');
    if (!creating) {
      if (!sameHashes(checkedFiles(op.dir), op.prevFiles)) throw new Error('生成期间用户改过宿主技能，已放弃覆盖');
      renameSkillDir(op.dir, saved, op.prevFiles);
      moved = true;
    }
    if (hostSkillDirKind(hctx.root, op.dir) !== 'missing') throw new Error('技能目录已被占用，未覆盖');
    if (stage) renameSkillDir(stage, op.dir, op.hashes);
    installed = true;
    changes.push({ op, saved: moved ? saved : '', stage });
  } finally {
    if (!installed) {
      try { if (stage) discardSkillStage(stage, op.hashes); } catch { /* 清理失败不影响恢复原件 */ }
      if (moved) {
        try {
          if (hostSkillDirKind(hctx.root, op.dir) !== 'missing') throw new Error('目录已被占用');
          renameSkillDir(saved, op.dir, op.prevFiles);
        } catch {
          throw new Error(`恢复宿主技能失败，原件保留在 ${saved}，请手工恢复`);
        }
      }
    }
  }
}

// 只回收内容仍与本轮核对结果一致的目录。遇到并发手改或目录占用，保留现场并提示恢复位置。
function finishSkillChanges(changes, committed) {
  const retained = [];
  for (const { op, saved, stage } of changes.reverse()) {
    try {
      if (committed) {
        if (saved) {
          if (!sameHashes(checkedFiles(saved), op.prevFiles)) throw new Error('原件已变化');
          rmSync(saved, { recursive: true, force: true });
        }
        continue;
      }
      if (stage) {
        if (!sameHashes(checkedFiles(op.dir), op.hashes)) throw new Error('副本已变化');
        renameSkillDir(op.dir, stage, op.hashes);
      }
      if (saved) {
        if (hostSkillDirKind(dirname(op.dir), op.dir) !== 'missing') throw new Error('目录已被占用');
        renameSkillDir(saved, op.dir, op.prevFiles);
      }
      if (stage) discardSkillStage(stage, op.hashes);
    } catch {
      retained.push({ name: op.name, original: saved, generated: stage, target: op.dir });
    }
  }
  return retained;
}

function withSkillChanges(ctx, result, applyBatch) {
  return withManifestLock(ctx, (record) => {
    const changes = [];
    try {
      applyBatch(changes, record);
    } catch (err) {
      result.recovery = finishSkillChanges(changes, false);
      result.written = result.removed = 0;
      for (const host of Object.values(result.hosts)) {
        host.written = [];
        host.removed = [];
      }
      throw err;
    }
    result.recovery = finishSkillChanges(changes, true);
  });
}

function hostManifestFor(manifest, hctx) {
  const rec = manifest.hosts[hctx.hostId];
  if (rec && isPlainObject(rec.skills) && pathKey(rec.root) === pathKey(hctx.root)) return rec;
  return { root: hctx.root, skills: {} };
}

/**
 * 生成技能库到已启用的宿主：
 * - mode 'auto'：只改正文与附带文件的随时写；改变技能列表的（新增、删除、名称或描述变化）只在没有热缓存时写，否则记为待生成
 * - mode 'now'：全部立即写（面板与命令行手动触发；运行中的会话下一轮会重建一次缓存）
 * - force：技能名列表，覆盖冲突（先把宿主里的原目录备份到 <天工目录>/backups/<时间>/skills/<宿主>/<名称>/）
 * - config.json 读不出：宿主开关状态未知，不生成、不删除、不改生成清单，返回 { ok: false, skipped: true, reason: 'config_unreadable' }
 * 返回 { ok, mode, hosts: { 宿主: { enabled, available, written, removed, deferred, conflicts, upToDate } }, cache }
 */
export function syncSkillLibrary(opts = {}) {
  const mode = opts.mode === 'now' ? 'now' : 'auto';
  const nowMs = nowOf(opts.now);
  const home = homeOf(opts);
  const ctx = { ...opts, tiangongHome: home };
  const result = { ok: true, mode, hosts: {}, cache: null, written: 0, removed: 0, deferred: 0, conflicts: 0, manifestDropped: 0 };
  if (mode === 'auto' && !existsSync(getSkillLibraryDir(ctx)) && !existsSync(getSkillManifestPath(ctx))) {
    // 没有技能库也从未生成过：不写任何文件
    return result;
  }
  let cache = null;
  const cacheState = () => {
    if (!cache) {
      cache = typeof opts.cacheStateFn === 'function'
        ? opts.cacheStateFn()
        : evaluateHostCacheState({ appDataDir: opts.appDataDir, settings: opts.settings, now: nowMs });
    }
    return cache;
  };
  try {
    withSkillChanges(ctx, result, (changes, { manifest, dropped, save, check }) => {
      // 与审批共用清单锁。等待锁时写者可能已经回滚，严禁沿用锁外读取的正文或附件。
      const snapshots = new Map();
      let library;
      try {
        library = listLibrarySkills(ctx, { strict: true, snapshots });
      } catch (err) {
        Object.assign(result, { ok: false, skipped: true, reason: 'library_unreadable', error: String(err?.message || err) });
        return;
      }
      if (mode === 'auto' && !library.length && !existsSync(getSkillManifestPath(ctx))) return;
      const hostRead = readSkillHostConfig(ctx);
      if (!hostRead.ok) {
        Object.assign(result, { ok: false, skipped: true, reason: 'config_unreadable', code: hostRead.code, error: hostRead.message, backupPath: hostRead.backupPath });
        return;
      }
      const hostCfg = hostRead.hosts;
      const checkSource = name => {
        const dir = join(getSkillLibraryDir(ctx), name);
        assertManagedFile(home, join(dir, SKILL_FILENAME));
        const current = existsSync(dir) ? checkedFiles(dir) : null;
        const source = snapshots.get(name);
        if (source ? !current || !sameHashes(source, current) : current) {
          throw new Error('生成期间技能库内容已变化，请重新检查');
        }
      };
      // 不合规的生成记录（技能名或文件路径越界）读入时已丢弃，本轮写回清单时一并去掉
      result.manifestDropped = dropped;
      const before = JSON.stringify({ hosts: manifest.hosts, pending: manifest.pending });
      const hostsFilter = Array.isArray(opts.hosts) && opts.hosts.length > 0 ? opts.hosts : null;
      for (const hostId of SKILL_HOST_IDS) {
        if (hostsFilter && !hostsFilter.includes(hostId)) continue;
        if (hostCfg[hostId]?.enabled !== true && !hasGeneratedRecords(manifest, hostId)) {
          // 未开启且从未生成过：不碰该宿主的目录（Claude 未开启时连存在性检查都不做）
          result.hosts[hostId] = { enabled: false, available: null, root: '', written: [], removed: [], deferred: [], conflicts: [], upToDate: [], released: [], backups: [] };
          continue;
        }
        const hctx = hostContext(hostId, ctx, hostCfg);
        const hm = hostManifestFor(manifest, hctx);
        const plan = planHost(hctx, library, hm, { names: Array.isArray(opts.names) ? opts.names : null, force: Array.isArray(opts.force) ? opts.force : [] });
        const hr = {
          enabled: hctx.enabled,
          available: hctx.available,
          root: hctx.root,
          written: [],
          removed: [],
          deferred: [],
          conflicts: plan.conflicts,
          upToDate: plan.upToDate,
          released: plan.released,
          backups: []
        };
        for (const r of plan.released) delete hm.skills[r.name];
        for (const op of plan.ops) {
          if (op.sensitive && mode !== 'now') {
            const c = cacheState();
            if (!c.cold) {
              hr.deferred.push({ name: op.name, kind: op.kind, reason: c.reason });
              continue;
            }
          }
          try {
            check();
            checkSource(op.name);
            applyOp(op, hctx, home, nowMs, hr.backups, changes);
            if (op.kind === 'remove') {
              delete hm.skills[op.name];
              hr.removed.push(op.name);
            } else {
              hm.skills[op.name] = { files: op.hashes, listingKey: op.listingKey, generatedAt: nowMs };
              hr.written.push({ name: op.name, kind: op.kind, sensitive: op.sensitive });
            }
          } catch (err) {
            hr.conflicts.push({ name: op.name, kind: 'write_failed', message: String(err?.message || err) });
          }
        }
        manifest.hosts[hostId] = hm;
        if (hr.deferred.length > 0) {
          manifest.pending[hostId] = { since: Number(manifest.pending[hostId]?.since || nowMs), names: hr.deferred.map((d) => d.name), reason: hr.deferred[0].reason };
        } else {
          delete manifest.pending[hostId];
        }
        result.written += hr.written.length;
        result.removed += hr.removed.length;
        result.deferred += hr.deferred.length;
        result.conflicts += hr.conflicts.length;
        result.hosts[hostId] = hr;
      }
      const changed = dropped > 0 || JSON.stringify({ hosts: manifest.hosts, pending: manifest.pending }) !== before;
      // 首次审批回滚后可能只剩空目录。保留错误提示，无可用技能时不凭空创建生成清单。
      const needManifest = existsSync(getSkillManifestPath(ctx)) || library.some(item => !item.error);
      if ((changed && needManifest) || mode === 'now') {
        for (const { op } of changes) checkSource(op.name);
        manifest.lastSync = { at: nowMs, mode, written: result.written, removed: result.removed, deferred: result.deferred, conflicts: result.conflicts };
        save();
      }
    });
  } catch (err) {
    return { ...result, ok: false, error: String(err?.message || err) };
  }
  result.cache = cache;
  return result;
}

// =============================================================================
// 6. 收归、草案入库与状态
// =============================================================================

function readHostSkillVersion(hostId, name, opts) {
  const root = resolveSkillHostRoot(hostId, opts);
  const dir = join(root, name);
  // 宿主里的技能目录是链接、不是目录或越出宿主技能目录下一层：按用户自管处理，不读取、不收归
  const dirKind = hostSkillDirKind(root, dir);
  if (dirKind === 'missing') return null;
  if (dirKind !== 'dir') return { error: `${HOST_SKILL_DIR_KIND_TEXT[dirKind] || HOST_SKILL_DIR_KIND_TEXT.unreadable}，按用户自管处理，天工不读取也不收归；需要收归时先把它换成普通目录`, code: 'LINKED_SKILL_DIR' };
  try {
    const extra = new Map();
    const hashes = checkedFiles(dir, extra);
    const base = extra.get(SKILL_FILENAME);
    if (!base) return null;
    extra.delete(SKILL_FILENAME);
    if (extra.size > MAX_SKILL_EXTRA_FILES || [...extra.values()].reduce((sum, buf) => sum + buf.length, 0) > MAX_SKILL_TOTAL_BYTES) {
      return { error: '附带文件超过数量或体积上限', code: 'TOO_LARGE' };
    }
    if ([...extra.keys()].some((rel) => /^hosts\//i.test(rel))) {
      return { error: '附带文件占用覆盖层目录，请手工合并', code: 'FILES_DIFFER' };
    }
    return { hostId, dir, text: decodeUtf8Text(base), extra, hashes };
  } catch {
    return { error: '包含疑似凭据、链接或无法安全检查的文件，已保留原件', code: 'UNSAFE_SKILL' };
  }
}

/**
 * 收归：把宿主里已有的技能导入技能库。hosts 为来源宿主（可多个，合并为主版本 + 其余宿主差异）；primaryHost 为主版本
 * 合并后逐个来源宿主重新渲染、核对与原文等价才落盘；附带文件要求各来源一致。收归后这些宿主副本改为由天工生成
 */
export function adoptHostSkill(input = {}, opts = {}) {
  const name = String(input.name ?? '');
  if (!isValidSkillName(name)) return fail('INVALID_NAME', '技能名不合法或含疑似凭据');
  const sourceHosts = [...new Set((Array.isArray(input.hosts) ? input.hosts : []).filter((h) => SKILL_HOST_IDS.includes(h)))];
  if (sourceHosts.length === 0) return fail('INVALID_HOST', '至少选择一个来源宿主');
  const primaryHost = sourceHosts.includes(input.primaryHost) ? input.primaryHost : sourceHosts[0];
  const nowMs = nowOf(opts.now);
  const home = homeOf(opts);
  const ctx = { ...opts, tiangongHome: home };
  // 收归最后要开启来源宿主的技能生成：配置读不出时先放弃，避免写进技能库后开关写不进、副本被当作「已关闭」删除
  const hostReadBefore = readSkillHostConfig(ctx);
  if (!hostReadBefore.ok) return configUnreadableFailure(hostReadBefore);
  const libDir = join(getSkillLibraryDir(ctx), name);
  if (!safeDirectory(home, dirname(libDir)) || !safeDirectory(dirname(libDir), libDir)) {
    return fail('LINKED_SKILL_DIR', '技能库根或同名目录是链接或不可读，已放弃收归');
  }
  if (existsSync(libDir)) return fail('SKILL_EXISTS', `技能库里已有「${name}」`);
  const versions = {};
  for (const h of sourceHosts) {
    if (!probeSkillHost(h, ctx).available) return fail('HOST_UNAVAILABLE', `未检测到 ${SKILL_HOST_LABELS[h]} 配置目录`);
    const v = readHostSkillVersion(h, name, ctx);
    if (!v) return fail('NOT_FOUND', `${SKILL_HOST_LABELS[h]} 里没有技能「${name}」或 SKILL.md 不是 UTF-8 文本`);
    if (v.error) return fail(v.code || 'TOO_LARGE', `${SKILL_HOST_LABELS[h]} 里的「${name}」${v.error}`);
    versions[h] = v;
  }
  const primary = versions[primaryHost];
  const differ = [];
  for (const h of sourceHosts) {
    if (h === primaryHost) continue;
    const keys = new Set([...primary.extra.keys(), ...versions[h].extra.keys()]);
    for (const k of keys) {
      const a = primary.extra.get(k);
      const b = versions[h].extra.get(k);
      if (!a || !b || !a.equals(b)) differ.push(`${SKILL_HOST_LABELS[h]}:${k}`);
    }
  }
  if (differ.length > 0) {
    return fail('FILES_DIFFER', `各宿主版本的附带文件不一致，请先手工统一：${differ.slice(0, 10).join('、')}`, { files: differ });
  }
  const overlays = {};
  const modes = { [primaryHost]: 'base' };
  for (const h of sourceHosts) {
    if (h === primaryHost) continue;
    const built = buildOverlayFromVersion(primary.text, versions[h].text);
    modes[h] = built.mode;
    if (built.mode !== 'same') overlays[h] = built.overlayText;
  }
  for (const h of sourceHosts) {
    const rendered = renderSkillForHost(primary.text, overlays[h] ?? null);
    if (canonicalSkillText(rendered) !== canonicalSkillText(versions[h].text)) {
      return fail('MERGE_MISMATCH', `合并后 ${SKILL_HOST_LABELS[h]} 版本与原文不等价，已放弃收归`);
    }
  }
  const backups = [];
  try {
    manifestRecord(ctx);
    for (const [h, text] of Object.entries(overlays)) checkSkillBytes('hosts/' + h + '.md', Buffer.from(text));
    for (const h of sourceHosts) {
      backups.push({ host: h, path: backupDir(versions[h].dir, home, `skills/${h}/${name}`, nowMs, versions[h].hashes) });
    }
  } catch (err) {
    return fail('BACKUP_FAILED', `备份宿主原副本失败，已放弃收归：${String(err?.message || err)}`);
  }
  let tmpDir;
  const expected = hashFiles(primary.extra);
  expected[SKILL_FILENAME] = sha256(primary.text);
  for (const [h, text] of Object.entries(overlays)) expected[`${SKILL_HOSTS_DIRNAME}/${h}.md`] = sha256(text);
  try {
    assertManagedFile(home, join(libDir, SKILL_FILENAME));
    mkdirSync(dirname(libDir), { recursive: true });
    tmpDir = mkdtempSync(join(dirname(libDir), '.adopt-'));
    atomicWriteFileSync(join(tmpDir, SKILL_FILENAME), primary.text);
    for (const [rel, buf] of primary.extra) atomicWriteFileSync(join(tmpDir, ...rel.split('/')), buf);
    for (const [h, text] of Object.entries(overlays)) atomicWriteFileSync(join(tmpDir, SKILL_HOSTS_DIRNAME, `${h}.md`), text);
    assertManagedFile(home, join(libDir, SKILL_FILENAME));
    if (existsSync(libDir)) throw new Error('技能目录已被占用');
    if (!sameHashes(checkedFiles(tmpDir), expected)) throw new Error('收归的技能未通过校验');
    renameSkillDir(tmpDir, libDir, expected);
  } catch (err) {
    try { if (tmpDir) discardSkillStage(tmpDir, expected); } catch { /* 保留无法清理的临时目录 */ }
    return fail('WRITE_FAILED', `写入技能库失败：${String(err?.message || err)}`);
  }
  try {
    withManifestLock(ctx, ({ manifest, save }) => {
      const hostRead = readSkillHostConfig(ctx);
      const hostCfg = hostRead.ok ? hostRead.hosts : hostReadBefore.hosts;
      for (const h of sourceHosts) {
        const hctx = hostContext(h, ctx, hostCfg);
        const hm = hostManifestFor(manifest, hctx);
        const onDisk = checkedFiles(versions[h].dir);
        if (!sameHashes(onDisk, versions[h].hashes)) throw new Error('宿主技能已变化，仍由用户自行管理');
        hm.skills[name] = { files: onDisk, listingKey: skillListingKey(versions[h].text), generatedAt: nowMs, adoptedAt: nowMs };
        manifest.hosts[h] = hm;
      }
      manifest.library[name] = { origin: 'adopt', adoptedFrom: sourceHosts, primaryHost, createdAt: nowMs };
      save();
    });
  } catch (err) {
    return fail('MANIFEST_FAILED', `技能已进技能库，但写生成清单失败：${String(err?.message || err)}`);
  }
  // 收归后宿主副本由天工生成：来源宿主的技能生成随之开启（否则未开启的宿主会被当作「已关闭」而删除生成副本）
  const enabledHosts = [];
  const hostReadNow = readSkillHostConfig(ctx);
  const hostCfgNow = hostReadNow.ok ? hostReadNow.hosts : {};
  for (const h of sourceHosts) {
    if (hostCfgNow[h]?.enabled === true) continue;
    const written = updateTiangongConfig({ hosts: { [h]: { enabled: true } } }, home);
    if (!written.ok) {
      // 开关写不进：配置读不出期间技能生成整体跳过，不会删除这些副本；修正 config.json 后在技能库视图开启该宿主
      return fail(written.code || 'CONFIG_WRITE_FAILED', `技能已进技能库，但开启 ${SKILL_HOST_LABELS[h]} 技能生成失败：${written.message || ''}；修正 config.json 后请在技能库视图开启该宿主`, { name, dir: libDir, enabledHosts, backups });
    }
    enabledHosts.push(h);
  }
  return { ok: true, name, dir: libDir, primaryHost, modes, overlays: Object.keys(overlays), backups, enabledHosts };
}

/**
 * 预览某个技能在某宿主的生成结果，并与宿主里现有的副本比对（规范化后相同即 equal）
 */
export function previewSkillForHost(input = {}, opts = {}) {
  const name = String(input.name ?? '');
  const hostId = String(input.host ?? '');
  if (!isValidSkillName(name)) return fail('INVALID_NAME', '技能名不合法或含疑似凭据');
  if (!SKILL_HOST_IDS.includes(hostId)) return fail('INVALID_HOST', `未知的宿主：${hostId}`);
  const ctx = { ...opts, tiangongHome: homeOf(opts) };
  const skill = listLibrarySkills(ctx).find((s) => s.name === name);
  if (!skill) return fail('NOT_FOUND', `技能库里没有「${name}」`);
  if (skill.error) return fail('INVALID_SKILL', skill.error);
  const rendered = renderSkillForHost(skill.baseText, skill.overlays[hostId] ?? null);
  if (unsafeMemoryPath(rendered)) return fail('UNSAFE_SKILL', '渲染结果包含疑似凭据');
  const available = probeSkillHost(hostId, ctx).available;
  const hostRoot = resolveSkillHostRoot(hostId, ctx);
  const dirKind = available ? hostSkillDirKind(hostRoot, join(hostRoot, name)) : 'missing';
  // 宿主里的技能目录是链接等用户自管形态时不跟随读取
  const hostText = dirKind === 'dir' ? readTextFileBounded(join(hostRoot, name, SKILL_FILENAME)) : null;
  return {
    ok: true,
    name,
    host: hostId,
    available,
    overlay: skill.overlays[hostId] !== undefined,
    files: skill.files,
    rendered,
    hostText,
    ...(dirKind !== 'dir' && dirKind !== 'missing' ? { userManaged: dirKind } : {}),
    equal: hostText !== null && canonicalSkillText(hostText) === canonicalSkillText(rendered)
  };
}

function ensureSkillFrontmatter(content, name, description) {
  const text = normalizeText(content);
  const doc = parseSkillDocument(text);
  if (!doc.frontmatter) {
    const desc = String(description || name).replace(/\s+/g, ' ').trim();
    return `---\nname: ${name}\ndescription: ${JSON.stringify(desc)}\n---\n\n${text.replace(/^\n+/, '')}`.replace(/\n*$/, '\n');
  }
  const blocks = doc.frontmatter.filter((b) => b.key !== 'name');
  blocks.unshift({ key: 'name', lines: [`name: ${name}`] });
  return serializeSkillDocument({ frontmatter: blocks, preamble: doc.preamble, sections: doc.sections });
}

function draftManifestBytes(manifest, input, nowMs) {
  const { name } = input;
  const prev = isPlainObject(manifest.library[name]) ? manifest.library[name] : {};
  manifest.library[name] = {
    ...prev, origin: input.origin || 'draft', proposalId: input.proposalId,
    ...(input.workspaceHash ? { workspaceHash: input.workspaceHash } : {}),
    createdAt: Number(prev.createdAt || nowMs), updatedAt: nowMs
  };
  const bytes = Buffer.from(JSON.stringify({ ...manifest, version: MANIFEST_VERSION }, null, 2) + '\n');
  if (bytes.length > MAX_MANIFEST_BYTES) return null;
  parseCheckedJson(bytes.toString('utf8'));
  return bytes;
}

/** 仅由已持有清单锁的恢复流程调用，返回待比对的清单，不执行写入。 */
export function rebuildDraftManifest(opts, input, nowMs) {
  const { manifest } = readSkillManifestReport(manifestRecord(opts));
  return draftManifestBytes(manifest, input, nowMs);
}

/**
 * 技能草案批准后进技能库（§7.6）：写 <技能库>/<名称>/SKILL.md（缺 YAML 头时补 name 与 description，name 与目录名一致）；
 * 同名技能已存在时先把原 SKILL.md 备份到 <天工目录>/backups/<时间>/skills/library/<名称>/，再替换通用流程（覆盖层与附带文件保留）
 */
export function installSkillFromDraft(input = {}, opts = {}) {
  const name = String(input.name ?? '').trim();
  if (!isValidSkillName(name)) return fail('INVALID_NAME', '技能名不合法或含疑似凭据');
  const content = String(input.content ?? '');
  if (!content.trim()) return fail('EMPTY_CONTENT', '技能内容为空');
  if (Buffer.byteLength(content, 'utf8') > MAX_SKILL_FILE_BYTES) return fail('TOO_LARGE', '技能内容超出大小上限');
  const nowMs = nowOf(opts.now);
  const home = homeOf(opts);
  const ctx = { ...opts, tiangongHome: home };
  const dir = join(getSkillLibraryDir(ctx), name);
  const filePath = join(dir, SKILL_FILENAME);
  const text = ensureSkillFrontmatter(content, name, input.description);
  let replaced = false;
  let backup = '';
  try {
    requireCredentialFree(input);
    checkSkillBytes(SKILL_FILENAME, Buffer.from(text));
    manifestRecord(ctx);
    if (!safeDirectory(home, dirname(dir)) || !safeDirectory(dirname(dir), dir)
      || isSymlinkPath(filePath) || (existsSync(filePath) && lstatSync(filePath).nlink !== 1)) {
      return fail('LINKED_SKILL_DIR', '技能库或同名技能包含链接或不可读，已保留草案，请手工合并');
    }
    const original = existsSync(dir) ? checkedFiles(dir) : {};
    // 收件箱批准时，库内正文、生成清单及 SQLite 审批必须共同成功。
    // 锁外不改动清单，生成和手动收归不会看到一半的新版本。
    if (typeof opts.approve === 'function') {
      return withManifestLock(ctx, ({ manifest, check }) => {
        const current = existsSync(dir) ? checkedFiles(dir) : {};
        if (!sameHashes(current, original) || (opts.createOnly && Object.keys(current).length)) {
          return fail('CONFLICT', '已有同名技能或内容发生变化，请核对原件后手工合并');
        }
        assertManagedFile(home, filePath);
        const before = existsSync(filePath) ? readFileSync(filePath) : null;
        if ((before ? sha256(before) : undefined) !== original[SKILL_FILENAME]) {
          return fail('CONFLICT', '技能原件已变化');
        }
        const unchanged = before && canonicalSkillText(decodeUtf8Text(before)) === canonicalSkillText(text);
        if (before && !unchanged) {
          backup = backupDir(dir, home, `skills/library/${name}`, nowMs, original);
          replaced = true;
        }
        const index = getSkillManifestPath(ctx);
        const bytes = draftManifestBytes(manifest, { ...input, name }, nowMs);
        if (!bytes) return fail('TOO_LARGE', '技能清单过大，未批准');
        assertManagedFile(home, index);
        const priorIndex = existsSync(index) ? readFileSync(index) : null;
        check();
        const result = opts.approve(write => {
          write(home, filePath, before, unchanged ? before : text);
          write(home, index, priorIndex, bytes);
        });
        if (!result.ok) return result;
        return { ok: true, name, dir, filePath, replaced, ...(backup ? { backup } : {}) };
      });
    }
    if (existsSync(filePath)) {
      const prev = readTextFileBounded(filePath);
      if (prev !== null && canonicalSkillText(prev) === canonicalSkillText(text)) {
        return { ok: true, name, dir, filePath, replaced: false, unchanged: true };
      }
      backup = backupDir(dir, home, `skills/library/${name}`, nowMs, original);
      replaced = true;
    }
    assertManagedFile(home, filePath);
    atomicWriteFileSync(filePath, text, { beforeReplace() {
      assertManagedFile(home, filePath);
      const current = existsSync(filePath) ? sha256(readFileSync(filePath)) : undefined;
      if (current !== original[SKILL_FILENAME]) throw new Error('技能文件已变化，请重新检查');
    } });
  } catch (err) {
    return fail('WRITE_FAILED', `写入技能库失败：${String(err?.message || err)}`);
  }
  try {
    withManifestLock(ctx, ({ manifest, save }) => {
      const prev = isPlainObject(manifest.library[name]) ? manifest.library[name] : {};
      manifest.library[name] = {
        ...prev,
        origin: input.origin || 'draft',
        ...(input.proposalId ? { proposalId: Number(input.proposalId) } : {}),
        ...(input.workspaceHash ? { workspaceHash: String(input.workspaceHash) } : {}),
        createdAt: Number(prev.createdAt || nowMs),
        updatedAt: nowMs
      };
      save();
    });
  } catch {
    // 元信息写失败不影响技能入库
  }
  return { ok: true, name, dir, filePath, replaced, ...(backup ? { backup } : {}) };
}

/**
 * 把插件数据目录 evolution-drafts/ 下旧版批准的技能草案迁进技能库（文件名为「<工作区哈希或 global>-<名称>.md」）；
 * 迁移成功的草案目录整体移到 <天工目录>/backups/<时间>/plugin-data/evolution-drafts/。返回 { migrated, skipped, failed, items, backup }
 */
export function migrateLegacySkillDrafts({ dataDir, draftsDir, now, ...opts } = {}) {
  const nowMs = nowOf(now);
  const home = homeOf({ ...opts, dataDir });
  const ctx = { ...opts, dataDir, tiangongHome: home };
  const src = draftsDir;
  const out = { migrated: 0, skipped: 0, failed: 0, items: [], backup: '' };
  let names = [];
  let originals;
  try {
    if (!src) return out;
    if (!safeDirectory(dirname(src), src)) {
      out.failed++;
      out.items.push({ file: '', action: 'failed', error: '旧草案目录是链接或不可读，已跳过' });
      return out;
    }
    if (!existsSync(src)) return out;
    originals = checkedFiles(src);
    names = Object.keys(originals).filter((name) => !name.includes('/') && /\.md$/i.test(name)).sort();
  } catch {
    out.failed++;
    out.items.push({ file: '', action: 'failed', error: '旧草案目录含疑似凭据、链接或无法检查，已保留原件' });
    return out;
  }
  for (const file of names) {
    // 旧版文件名：<工作区哈希 16 位或 global>-<名称>.md
    const m = /^(global|[0-9a-f]{16})-(.+)\.md$/i.exec(file);
    const name = (m ? m[2] : file.replace(/\.md$/i, '')).trim();
    const wsSeg = m && m[1].toLowerCase() !== 'global' ? m[1].toLowerCase() : '';
    const content = readTextFileBounded(join(src, file));
    if (content === null || !isValidSkillName(name)) {
      out.failed += 1;
      out.items.push({ file, name, action: 'failed', error: content === null ? '不是 UTF-8 文本或超出大小' : '技能名不合法' });
      continue;
    }
    const res = installSkillFromDraft({ name, content, origin: 'migrated_draft', workspaceHash: wsSeg }, { ...ctx, now: nowMs });
    if (!res.ok) {
      out.failed += 1;
      out.items.push({ file, name, action: 'failed', error: res.message });
    } else if (res.unchanged) {
      out.skipped += 1;
      out.items.push({ file, name, action: 'already_in_library' });
    } else {
      out.migrated += 1;
      out.items.push({ file, name, action: res.replaced ? 'replaced_library_skill' : 'installed' });
    }
  }
  if (out.failed === 0) {
    try {
      out.backup = backupDir(src, home, 'plugin-data/evolution-drafts', nowMs, originals);
      if (!sameHashes(originals, checkedFiles(src))) throw new Error('旧草案在迁移期间发生变化，请重新检查');
      rmSync(src, { recursive: true, force: true });
    } catch (err) {
      out.failed += 1;
      out.items.push({ file: '', action: 'failed', error: `移出旧草案目录失败：${String(err?.message || err)}` });
    }
  }
  return out;
}

/**
 * 技能库视图状态：技能（覆盖层、附带文件、来源）、各宿主生成状态与冲突、可收归的宿主技能、待生成与上次生成。
 * 外部工具宿主（Claude）未开启且从未生成过时不探测、不列候选（probed 为 false）；scanHosts 列出的宿主显式扫描
 * （收归前查看该宿主已有哪些技能）
 */
export function getSkillLibraryStatus(opts = {}) {
  const home = homeOf(opts);
  const ctx = { ...opts, tiangongHome: home };
  const scanHosts = Array.isArray(opts.scanHosts) ? opts.scanHosts.filter((h) => SKILL_HOST_IDS.includes(h)) : [];
  const library = listLibrarySkills(ctx);
  // config.json 读不出：开关状态未知，各宿主都不探测、不规划（不列待删除项），状态里带 configError 供界面提示
  const hostRead = readSkillHostConfig(ctx);
  const configError = hostRead.ok ? null : { code: hostRead.code, message: hostRead.message, backupPath: hostRead.backupPath || '' };
  const hostCfg = hostRead.ok ? hostRead.hosts : {};
  const manifest = readSkillManifest(ctx);
  const hosts = [];
  const states = {};
  for (const hostId of SKILL_HOST_IDS) {
    const untouched = Boolean(configError) || shouldLeaveHostUntouched(hostId, hostCfg, manifest, scanHosts);
    const hctx = untouched
      ? untouchedHostContext(hostId, ctx, configError ? 'config_unreadable' : 'not_probed')
      : hostContext(hostId, ctx, hostCfg);
    hosts.push({ id: hostId, label: hctx.label, enabled: hctx.enabled, available: hctx.available, probed: hctx.probed, reason: hctx.reason, root: hctx.root });
    const plan = untouched
      ? { ops: [], conflicts: [], upToDate: [], released: [] }
      : planHost(hctx, library, hostManifestFor(manifest, hctx));
    const st = {};
    for (const n of plan.upToDate) st[n] = { state: 'generated' };
    for (const op of plan.ops) {
      if (op.kind !== 'remove') st[op.name] = { state: op.kind === 'update' ? 'outdated' : 'not_generated', cacheSensitive: op.sensitive };
    }
    for (const c of plan.conflicts) st[c.name] = { state: `conflict_${c.kind}`, message: c.message };
    states[hostId] = { plan, st };
  }
  const skills = library.map((s) => {
    const hostStates = {};
    for (const hostId of SKILL_HOST_IDS) {
      const h = hosts.find((x) => x.id === hostId);
      if (configError) hostStates[hostId] = { state: 'unknown' };
      else if (!h.probed) hostStates[hostId] = { state: 'disabled' };
      else if (!h.available) hostStates[hostId] = { state: 'unavailable' };
      else if (!h.enabled) hostStates[hostId] = { state: 'disabled' };
      else hostStates[hostId] = states[hostId].st[s.name] || { state: 'not_generated', cacheSensitive: true };
    }
    return {
      name: s.name,
      description: s.description,
      overlays: Object.keys(s.overlays),
      files: s.files.length,
      origin: manifest.library[s.name] || null,
      error: s.error,
      hostStates
    };
  });
  const libNames = new Set(library.map((s) => s.name));
  const adoptable = new Map();
  for (const h of hosts) {
    if (!h.probed || !h.available) continue;
    const managed = new Set(Object.keys(hostManifestFor(manifest, { hostId: h.id, root: h.root }).skills));
    let ents = [];
    try {
      ents = readdirSync(h.root, { withFileTypes: true });
    } catch {
      ents = [];
    }
    for (const ent of ents) {
      if (!ent.isDirectory() || !isValidSkillName(ent.name) || libNames.has(ent.name) || managed.has(ent.name)) continue;
      const text = readTextFileBounded(join(h.root, ent.name, SKILL_FILENAME));
      if (text === null) continue;
      const item = adoptable.get(ent.name) || { name: ent.name, hosts: [], description: '' };
      item.hosts.push(h.id);
      if (!item.description) item.description = frontmatterValue(parseSkillDocument(text).frontmatter, 'description');
      adoptable.set(ent.name, item);
    }
  }
  const removals = [];
  for (const hostId of SKILL_HOST_IDS) {
    for (const op of states[hostId].plan.ops) {
      if (op.kind === 'remove') removals.push({ host: hostId, name: op.name });
    }
  }
  return {
    libraryDir: getSkillLibraryDir(ctx),
    hosts,
    skills,
    adoptable: [...adoptable.values()].sort((a, b) => a.name.localeCompare(b.name)),
    pendingRemovals: removals,
    pending: manifest.pending,
    lastSync: manifest.lastSync,
    configError
  };
}
