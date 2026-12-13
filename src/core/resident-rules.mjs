/**
 * 天工（TianGong）「已常驻」判定（§6.1 去重送达）
 * - 读取宿主会常驻进系统提示的规则：AG 用户级规则、已启用插件的 rules/*.md（含天工常驻规则）、工作区规则文件，
 *   并展开其中的 @[标题](路径) 引用（W0 实测 AG 会把引用展开成正文常驻；最多两层、24 个被引用文件）
 * - 判定方法（写入方案 §12「W1b 实施说明」）：
 *   1. 记忆文件或其来源文件本身被规则引用或就是规则文件：整条已常驻；
 *   2. 记忆正文归一化后（去空白、标点与符号，转小写）的前 60 个字符原样出现在规则正文里：整条已常驻；
 *   3. 只有标题与适用条件同时出现（如外部记忆的索引行被内联进规则）：只视为索引已常驻，开局与派工补注不再列出，
 *      情境提醒仍可送达全文
 * - 只读、零第三方依赖、全链路 Fail-Open：读不到规则时按「没有常驻内容」处理，宁可重复送达也不漏送
 */

import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applicabilityOf } from './memory-delivery-format.mjs';
import { listResidentRuleSources } from './prefix-fingerprint.mjs';
import { MAX_HOST_RULE_BYTES, RESIDENT_RULE_TITLE, TIANGONG_RULES_REL, readRuleFile, residentPathKey } from './rule-file.mjs';
import { resolveTiangongHomeForData } from './tiangong-home.mjs';

export { residentPathKey };
const MAX_REFERENCE_DEPTH = 2;
const MAX_REFERENCED_FILES = 24;
const MAX_REFERENCED_FILE_BYTES = 512 * 1024;
// 被引用文件合计最多读 2 MB。天工自己的常驻文件沿用接入端 1 MB 上限，其他引用单份最多 512 KB。
// 超出部分按「没有常驻内容」处理（宁可重复送达也不漏送）
export const MAX_REFERENCED_TOTAL_BYTES = 2 * 1024 * 1024;
const MIN_BODY_SIGNATURE_CHARS = 12;
const BODY_SIGNATURE_CHARS = 60;
const MIN_TITLE_SIGNATURE_CHARS = 6;
const MIN_CONDITION_SIGNATURE_CHARS = 8;
const CONDITION_SIGNATURE_CHARS = 20;

/**
 * 归一化正文用于包含判断：转小写，去掉空白、标点与符号（Markdown 标记与排版差异不影响判定）
 */
export function normalizeResidentText(text) {
  return String(text ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

/**
 * 解析规则里 @[标题](路径) 的目标：支持 ~、file:// 与相对路径（相对引用它的规则文件所在目录）；网址不展开
 */
export function resolveRuleReference(rawTarget, baseDir) {
  let target = String(rawTarget || '').trim().replace(/^<|>$/g, '');
  if (!target) return '';
  if (/^file:\/\//i.test(target)) {
    try {
      target = fileURLToPath(target);
    } catch {
      return '';
    }
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) {
    return '';
  }
  if (/^[\\/]{2}/.test(target)) return '';
  if (target === '~') target = homedir();
  else if (/^~[\\/]/.test(target)) target = join(homedir(), target.slice(2));
  try {
    return isAbsolute(target) ? resolve(target) : resolve(baseDir || '.', target);
  } catch {
    return '';
  }
}

/**
 * 单向扫描每行，路径内的圆括号按层次配对。共用同一条解析路径决定接入、撤销与引用展开。
 * 旧版生成的单边括号路径仅在整行完全指向已知常驻文件时识别，避免误删用户注释或后面的引用。
 */
export function* iterateRuleReferences(lines, baseDir, globalPath) {
  const abs = resolve(globalPath).replace(/\\/g, '/');
  const home = resolve(homedir()).replace(/\\/g, '/');
  const prefix = '@[' + RESIDENT_RULE_TITLE + '](';
  const legacy = prefix + abs + ')';
  const legacyHome = abs.startsWith(home + '/') ? prefix + '~' + abs.slice(home.length) + ')' : '';
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].includes('@[')) continue;
    const line = lines[index].trim();
    if (line === legacy || line === legacyHome) {
      yield { path: globalPath, whole: true, index };
      continue;
    }
    let pos = 0;
    while (pos < line.length) {
      const start = line.indexOf('@[', pos);
      if (start < 0) break;
      const close = line.indexOf(']', start + 2);
      if (close < 0) break;
      pos = close + 1;
      if (line[pos] !== '(') continue;
      const from = ++pos;
      let depth = 1;
      while (pos < line.length && depth > 0) {
        const ch = line[pos++];
        if (ch === '(') depth += 1;
        else if (ch === ')') depth -= 1;
      }
      if (depth !== 0) break;
      const path = resolveRuleReference(line.slice(from, pos - 1), baseDir);
      if (path) yield { path, whole: start === 0 && pos === line.length, index };
    }
  }
}

/**
 * 汇总常驻规则正文（含引用展开），返回 { paths: Set<规范路径>, normalized: 归一化正文, fileCount, referencedBytes }
 * 被引用文件合计最多读 MAX_REFERENCED_TOTAL_BYTES（maxReferencedBytes 可覆盖，供单测）
 */
export function collectResidentCorpus(opts = {}) {
  const { maxReferencedBytes = MAX_REFERENCED_TOTAL_BYTES } = opts;
  const paths = new Set();
  const texts = [];
  let referencedBytes = 0;
  try {
    const { files } = listResidentRuleSources(opts);
    const globalPath = join(resolveTiangongHomeForData(opts), TIANGONG_RULES_REL);
    const globalKey = residentPathKey(globalPath);
    const queue = files.map((f) => ({ path: f.path, text: f.text, depth: 0 }));
    const seen = new Set(files.map((f) => residentPathKey(f.path)));
    let attempted = 0;
    while (queue.length > 0) {
      const item = queue.shift();
      const key = residentPathKey(item.path);
      if (!key || paths.has(key)) continue;
      paths.add(key);
      texts.push(item.text);
      if (item.depth >= MAX_REFERENCE_DEPTH || !item.text.includes('@[')) continue;
      const lines = item.text.split(/\r\n?|\n/);
      for (const { path: target } of iterateRuleReferences(lines, dirname(item.path), globalPath)) {
        if (attempted >= MAX_REFERENCED_FILES || referencedBytes >= maxReferencedBytes) break;
        const targetKey = residentPathKey(target);
        if (!targetKey || seen.has(targetKey)) continue;
        seen.add(targetKey);
        attempted += 1;
        const limit = targetKey === globalKey ? MAX_HOST_RULE_BYTES : MAX_REFERENCED_FILE_BYTES;
        const file = readRuleFile(target, Math.min(limit, maxReferencedBytes - referencedBytes));
        referencedBytes += file.buf?.length || 0;
        if (!file.exists || file.text === null) continue;
        queue.push({ path: target, text: file.text, depth: item.depth + 1 });
      }
    }
  } catch {
    // Fail-Open
  }
  return { paths, normalized: normalizeResidentText(texts.join('\n')), fileCount: paths.size, referencedBytes };
}

/**
 * 按常驻规则正文判定哪些记忆已常驻：返回 { resident: Set<编号>, indexResident: Set<编号> }
 */
export function findResidentMemoryIds(entries, corpus) {
  const resident = new Set();
  const indexResident = new Set();
  if (!corpus || (!corpus.normalized && (!corpus.paths || corpus.paths.size === 0))) return { resident, indexResident };
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e) continue;
    const refs = [e.filePath, e.sourceRef].filter(Boolean).map(residentPathKey);
    if (refs.some((r) => corpus.paths.has(r))) {
      resident.add(e.id);
      continue;
    }
    if (!corpus.normalized) continue;
    const body = normalizeResidentText(e.bodyFull || e.guidance || '');
    if (body.length >= MIN_BODY_SIGNATURE_CHARS && corpus.normalized.includes(body.slice(0, BODY_SIGNATURE_CHARS))) {
      resident.add(e.id);
      continue;
    }
    const title = normalizeResidentText(e.title);
    const cond = normalizeResidentText(applicabilityOf(e)).slice(0, CONDITION_SIGNATURE_CHARS);
    if (
      title.length >= MIN_TITLE_SIGNATURE_CHARS &&
      cond.length >= MIN_CONDITION_SIGNATURE_CHARS &&
      corpus.normalized.includes(title) &&
      corpus.normalized.includes(cond)
    ) {
      indexResident.add(e.id);
    }
  }
  return { resident, indexResident };
}
