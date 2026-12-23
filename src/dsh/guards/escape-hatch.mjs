/**
 * 天工 DSH 放行标记与用户意图语义解析（对齐上游 v0.27–v0.28）
 * - 严格剥离围栏代码块（``` / ~~~，O(N) 行状态机，支持空围栏与 >= 开围栏长度的闭围栏）、
 *   行内代码（O(N) 精确反引号配对扫描，支持双/多反引号内嵌单反引号）、引用行（> ...）与引号短语，
 *   防止示例/文档/代码片段中的 `#allow-danger`、`#skip-review` 等字面量被误当作本轮真实授权（v0.28.0 硬规则）。
 * - 提供只读提问判定（`isReadOnlyQuestionPrompt`）与项目约定冷索引查找意图判定（`asksForProjectConventions`）。
 */

import { GUARD_ESCAPE_MARKERS } from '../shared/constants.mjs';

export const ESCAPE_MARKERS = GUARD_ESCAPE_MARKERS;

const QUOTED_LINE_RE = /(^|\r?\n)[ \t]*>[^\r\n]*/g;
const QUOTED_MARKER_RE = /"[^"\r\n]{0,160}#[a-z0-9_-]+[^"\r\n]{0,160}"|'[^'\r\n]{0,160}#[a-z0-9_-]+[^'\r\n]{0,160}'|“[^”\r\n]{0,160}#[a-z0-9_-]+[^”\r\n]{0,160}”|‘[^’\r\n]{0,160}#[a-z0-9_-]+[^’\r\n]{0,160}’|「[^」\r\n]{0,160}#[a-z0-9_-]+[^」\r\n]{0,160}」/gi;

const NEGATED_WRITE_CLAUSE_RE = /(?:(?:不要|别|勿|禁止|无需|不用|不需要|不想|不)(?:去|再)?(?:编辑|修改|改动|改写|写入|删改)|\b(?:don't|do not|never|without)\s+(?:edit|modify|write|change|touch)\b)/gi;
const WRITE_INTENT_RE = /(?:帮我改|改一下|改掉|改动|修改|编辑|写入|新增|添加|删除|删掉|移除|实现|重构|修复|补上|补全|加上|改造|更新|重命名|替换|迁移|格式化|\b(?:edit|modify|write|implement|refactor|fix|update|create|delete|patch|rename|migrate)\b)/i;
const ACTION_REQUEST_RE = /(?:帮我|帮忙|麻烦|请(?!问)你?|给我|能不能|可不可以|可以|能否)(?![\s，,]*(?:帮我)?[\s，,]*(?:看下|看看|解释|讲讲|介绍|查一下|说明|分析|了解))[^？?。！!]{0,16}?(?:改一下|改掉|修改|编辑|修一下|修复|加上|加一个|添加|删掉|删除|换成|替换|写一个|编写|写入|实现|提交|重构|优化|调整|生成|创建|更新|迁移|补上|补全)/u;
const EXPLICIT_READ_ONLY_RE = /(?:只读|仅解释|不要(?:编辑|修改|改动)|禁止(?:编辑|修改)|不修改|只想了解|\b(?:read[- ]?only|explain only|don't edit|do not edit)\b)/i;
const REQUEST_ENDING_RE = /(?:好吗|好不好|好么|可以吗|可以么|可不可以|(?<![是对了的没])吧|嘛)[？?。.!！~～\s]*$/u;
const READ_ONLY_QUESTION_RE = /(?:^|[\s，。！？,.!?])(?:为什么|怎么回事|是什么|有哪些|在哪|哪里|是否|能不能|解释一下|讲讲|介绍一下|帮我看下|看看|查一下|\b(?:what is|how does|why does)\b)/i;
const PROJECT_CONVENTIONS_RE = /(?:按(?:照)?|沿用|遵循)(?:本|这个|该|当前)?(?:项目|工程|仓库)(?:平时|既有|现有|之前|已有|一贯)?的?(?:约定|口径|惯例|习惯|规范)/u;

/**
 * O(N) 行状态机剥离 Markdown 围栏代码块（支持 0 行空围栏与 >= 开围栏长度的闭围栏）。
 */
function stripFencedCodeBlocks(rawText) {
  const lines = rawText.split(/\r?\n/);
  const out = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!inFence) {
      const openMatch = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch) {
        const ch = openMatch[1][0];
        const info = openMatch[2] || '';
        // CommonMark: 反引号开围栏的 info string 不能包含反引号
        if (ch !== '`' || !info.includes('`')) {
          inFence = true;
          fenceChar = ch;
          fenceLen = openMatch[1].length;
          out.push(' ');
          continue;
        }
      }
      out.push(line);
    } else {
      const closeMatch = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      out.push(' ');
    }
  }
  return out.join('\n');
}

/**
 * O(N) 精确反引号连续段扫描，支持双/多反引号内嵌单反引号且完全避免回溯。
 */
function stripInlineCodeSpans(text) {
  if (!text.includes('`')) return text;
  const runs = [];
  const buckets = new Map();
  let i = 0;
  const n = text.length;
  while (i < n) {
    if (text.charCodeAt(i) === 96) {
      const start = i;
      while (i < n && text.charCodeAt(i) === 96) i += 1;
      const len = i - start;
      const run = { start, end: i, len };
      runs.push(run);
      let list = buckets.get(len);
      if (!list) {
        list = [];
        buckets.set(len, list);
      }
      list.push(run);
    } else {
      i += 1;
    }
  }
  if (runs.length < 2) return text;

  const bucketCursor = new Map();
  const parts = [];
  let cursor = 0;
  let runIdx = 0;
  while (runIdx < runs.length) {
    const open = runs[runIdx];
    if (open.start < cursor) {
      runIdx += 1;
      continue;
    }
    const list = buckets.get(open.len);
    let idx = bucketCursor.get(open.len) || 0;
    while (idx < list.length && list[idx].start <= open.start) {
      idx += 1;
    }
    bucketCursor.set(open.len, idx);
    if (idx < list.length) {
      const close = list[idx];
      bucketCursor.set(open.len, idx + 1);
      if (open.start > cursor) parts.push(text.slice(cursor, open.start));
      parts.push(' ');
      cursor = close.end;
    }
    runIdx += 1;
  }
  if (cursor < n) parts.push(text.slice(cursor));
  return parts.join('');
}

/**
 * 剥离 Markdown 围栏代码块、引用行、行内代码与引号内放行标记短语，仅保留用户真实发言正文。
 * @param {string} rawText
 * @returns {string}
 */
export function stripQuotedAndCodeSegments(rawText) {
  if (typeof rawText !== 'string' || !rawText) return '';
  let text = stripFencedCodeBlocks(rawText);
  text = text.replace(QUOTED_LINE_RE, '$1 ');
  text = stripInlineCodeSpans(text);
  text = text.replace(QUOTED_MARKER_RE, ' ');
  return text;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const markerRegex = new Map(Object.values(ESCAPE_MARKERS).map(key => [key, buildEscapeMarkerRegex(key)]));

function buildEscapeMarkerRegex(cleanMarker) {
  return new RegExp(
    `(?:^|[\\s，。！？、；：:,.!?(（\\[])${escapeRegExp(cleanMarker)}(?=$|[\\s，。！？、；：:,.!?)）\\]])`,
    'i',
  );
}

/**
 * 判断用户当前真实发言正文（不含代码块、行内代码、引用行与引号示例）是否显式包含指定放行标记。
 * @param {string} userText
 * @param {string} marker 例如 '#allow-danger' 或 '#skip-review'
 * @returns {boolean}
 */
export function hasActiveEscapeMarker(userText, marker) {
  if (typeof userText !== 'string' || !userText.includes('#')) return false;
  const cleanMarker = typeof marker === 'string' ? marker.trim() : '';
  if (!cleanMarker || !cleanMarker.startsWith('#')) return false;
  const activeProse = stripQuotedAndCodeSegments(userText);
  if (!activeProse.trim()) return false;
  return (markerRegex.get(cleanMarker) ?? buildEscapeMarkerRegex(cleanMarker)).test(activeProse);
}

/**
 * 返回用户本轮真实发言正文（剥离代码块、行内代码、引用行与引号示例后）中激活的放行标记列表。
 * @param {string} userText
 * @returns {string[]}
 */
export function getActiveEscapeMarkers(userText) {
  if (typeof userText !== 'string' || !userText.includes('#')) return [];
  const activeProse = stripQuotedAndCodeSegments(userText);
  if (!activeProse.trim()) return [];
  const active = [];
  for (const marker of Object.values(ESCAPE_MARKERS)) {
    if (markerRegex.get(marker).test(activeProse)) {
      active.push(marker);
    }
  }
  return active;
}

/**
 * 判断用户本轮输入是否为只读提问/查阅意图（对齐上游 v0.27.0 路径提醒只读过滤口径）。
 * @param {string} userText
 * @returns {boolean}
 */
export function isReadOnlyQuestionPrompt(userText) {
  if (typeof userText !== 'string' || !userText.trim()) return false;
  const prose = stripQuotedAndCodeSegments(userText).trim();
  if (!prose) return false;
  const proseForWriteCheck = prose.replace(NEGATED_WRITE_CLAUSE_RE, ' ');
  if (WRITE_INTENT_RE.test(proseForWriteCheck) || ACTION_REQUEST_RE.test(proseForWriteCheck)) {
    return false;
  }
  if (EXPLICIT_READ_ONLY_RE.test(prose)) return true;
  if (REQUEST_ENDING_RE.test(prose)) return false;
  if (READ_ONLY_QUESTION_RE.test(prose)) return true;
  if (/[？?]\s*$/.test(prose) && prose.length <= 240) return true;
  return false;
}

/**
 * 判断用户是否显式要求按本项目既有约定执行（对齐上游 v0.27.0 冷索引约定查找边界提示）。
 * @param {string} userText
 * @returns {boolean}
 */
export function asksForProjectConventions(userText) {
  if (typeof userText !== 'string' || !userText.trim()) return false;
  const prose = stripQuotedAndCodeSegments(userText);
  return PROJECT_CONVENTIONS_RE.test(prose);
}
