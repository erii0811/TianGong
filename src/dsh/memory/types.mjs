/**
 * 天工 DSH 记忆领域模型、入参校验、凭据检测与 RPC 契约（M1 Wave 0 冻结契约）
 * - 定义双根目录（<workspace>/.tiangong-dsh/memory 与 ~/.dsh/tiangong/memory）及只读 ~/.tiangong 外部源的统一记录结构
 * - 强制复用 src/upstream/privacy-redact.mjs 执行写入密钥拒绝与读出全量脱敏
 */

import {
  MEMORY_LIMITS,
  MEMORY_SCOPES,
  MEMORY_SOURCE_KINDS,
  MEMORY_TYPES,
} from '../shared/constants.mjs';
import {
  BIDI_CONTROL_RE,
  REDACTED_MARK_PREFIX,
  REDACTION_ERROR_ID,
  REDACTION_ERROR_LABEL,
  REDACTION_ERROR_TEXT,
  findContextualTriggerCredentials,
  findCredentials,
  findTriggerCredentials,
  redactTriggerValuesInContext,
} from '../../upstream/privacy-redact.mjs';

export const MEMORY_ERROR_CODES = Object.freeze({
  SECRET_DETECTED: 'tiangong/secret-detected',
  DUPLICATE: 'tiangong/memory-duplicate',
  NOT_FOUND: 'tiangong/memory-not-found',
  READ_ONLY: 'tiangong/memory-readonly',
  PATH_VIOLATION: 'tiangong/path-violation',
  VALIDATION: 'tiangong/invalid-argument',
  WORKSPACE_REQUIRED: 'tiangong/workspace-required',
  CONFLICT: 'tiangong/conflict',
  DISABLED: 'tiangong/memory-disabled',
  CANCELLED: 'tiangong/cancelled',
  UNKNOWN_METHOD: 'tiangong/unknown-method',
});

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const LOOKBEHIND_BOUNDARY_CHAR_RE = /[A-Za-z0-9_.+$\-:/\\@#]/;
const TRIGGER_ARRAY_KEYS = ['errorCategories', 'error_categories', 'paths', 'keywords'];

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 清理 Bidi 隐蔽控制字符与空字节。
 */
export function stripControlAndBidi(text) {
  return String(text ?? '')
    .replace(BIDI_CONTROL_RE, '')
    .replace(/\u0000/g, '');
}

/**
 * 剥离 Bidi 隐蔽控制字符与空字节，并记录切点偏移与坐标映射，防止 Bidi 拆分/粘连组合绕过。
 */
export function analyzeControlAndBidi(text) {
  const raw = String(text ?? '');
  if (!raw) {
    return {
      raw: '',
      stripped: '',
      hasControlOrBidi: false,
      cuts: [],
      startCuts: [],
      endCuts: [],
      rawToStripped: null,
    };
  }

  const re = new RegExp(`(?:${BIDI_CONTROL_RE.source}|\\u0000)+`, 'g');
  let stripped = '';
  let lastIndex = 0;
  const cuts = [];
  const startCuts = [];
  const endCuts = [];
  let rawToStripped = null;
  let m;

  while ((m = re.exec(raw)) !== null) {
    if (!rawToStripped) {
      rawToStripped = new Int32Array(raw.length + 1);
    }
    for (let i = lastIndex; i < m.index; i += 1) {
      rawToStripped[i] = stripped.length + (i - lastIndex);
    }
    if (m.index > lastIndex) {
      stripped += raw.slice(lastIndex, m.index);
    }
    const pos = stripped.length;
    const matchEnd = m.index + m[0].length;
    for (let i = m.index; i <= matchEnd; i += 1) {
      rawToStripped[i] = pos;
    }
    const prevChar = pos > 0 ? stripped[pos - 1] : '';
    const nextChar = matchEnd < raw.length ? raw[matchEnd] : '';
    cuts.push(pos);
    if (prevChar && LOOKBEHIND_BOUNDARY_CHAR_RE.test(prevChar)) {
      startCuts.push(pos);
    }
    if (nextChar && LOOKBEHIND_BOUNDARY_CHAR_RE.test(nextChar)) {
      endCuts.push(pos);
    }
    lastIndex = matchEnd;
  }

  if (!rawToStripped) {
    return {
      raw,
      stripped: raw,
      hasControlOrBidi: false,
      cuts: [],
      startCuts: [],
      endCuts: [],
      rawToStripped: null,
    };
  }

  for (let i = lastIndex; i <= raw.length; i += 1) {
    rawToStripped[i] = stripped.length + (i - lastIndex);
  }
  if (lastIndex < raw.length) {
    stripped += raw.slice(lastIndex);
  }

  return {
    raw,
    stripped,
    hasControlOrBidi: true,
    cuts,
    startCuts,
    endCuts,
    rawToStripped,
  };
}

function mergeCredentialSpans(spans) {
  const valid = spans.filter((s) => s && Number.isInteger(s.start) && Number.isInteger(s.end) && s.end > s.start);
  if (valid.length === 0) return [];
  valid.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const span of valid) {
    const last = merged[merged.length - 1];
    if (last && span.start < last.end) {
      if (span.end > last.end) {
        last.end = span.end;
      }
      if (span.id === REDACTION_ERROR_ID) {
        last.id = REDACTION_ERROR_ID;
        last.label = REDACTION_ERROR_LABEL;
      }
      continue;
    }
    merged.push({ ...span });
  }
  return merged;
}

function collectSpansAcrossCuts(analysis, { trigger = false } = {}) {
  const scanFn = trigger ? findTriggerCredentials : findCredentials;
  const { raw, stripped, hasControlOrBidi, startCuts, endCuts, rawToStripped } = analysis;

  if (!raw) return { spans: [], rawOnlyHits: [], failed: false };

  const rawHits = scanFn(raw);
  if (!hasControlOrBidi) {
    const failed = rawHits.some((h) => h?.id === REDACTION_ERROR_ID);
    return { spans: mergeCredentialSpans(rawHits), rawOnlyHits: [], failed };
  }

  const collected = [];
  const rawOnlyHits = [];
  let failed = false;

  const pushHits = (hits, offset = 0) => {
    for (const hit of hits) {
      if (!hit) continue;
      if (hit.id === REDACTION_ERROR_ID) failed = true;
      if (hit.end > hit.start) {
        collected.push({
          id: hit.id,
          label: hit.label,
          start: hit.start + offset,
          end: hit.end + offset,
        });
      }
    }
  };

  for (const hit of rawHits) {
    if (!hit) continue;
    if (hit.id === REDACTION_ERROR_ID) failed = true;
    const mappedStart = rawToStripped[Math.max(0, Math.min(raw.length, hit.start))];
    const mappedEnd = rawToStripped[Math.max(0, Math.min(raw.length, hit.end))];
    if (mappedEnd > mappedStart) {
      collected.push({
        id: hit.id,
        label: hit.label,
        start: mappedStart,
        end: mappedEnd,
      });
    } else if (hit.end > hit.start) {
      rawOnlyHits.push(hit);
    }
  }

  if (stripped) {
    pushHits(scanFn(stripped), 0);
    for (const s of startCuts) {
      if (s > 0 && s < stripped.length) {
        pushHits(scanFn(stripped.slice(s)), s);
      }
    }
    for (const e of endCuts) {
      if (e > 0 && e < stripped.length) {
        pushHits(scanFn(stripped.slice(0, e)), 0);
      }
    }
    if (startCuts.length > 0 && endCuts.length > 0) {
      let pairChecks = 0;
      const maxPairChecks = 256;
      for (const s of startCuts) {
        if (s <= 0 || s >= stripped.length) continue;
        for (const e of endCuts) {
          if (e <= s || e >= stripped.length) continue;
          if (startCuts.length * endCuts.length > maxPairChecks && e - s > 256) continue;
          pushHits(scanFn(stripped.slice(s, e)), s);
          pairChecks += 1;
          if (pairChecks >= maxPairChecks) break;
        }
        if (pairChecks >= maxPairChecks) break;
      }
    }
  }

  return {
    spans: mergeCredentialSpans(collected),
    rawOnlyHits,
    failed,
  };
}

/**
 * 结合 Bidi 边界切点扫描文本中的疑似明文凭据（统一防拆分与粘连组合绕过）。
 */
export function findCredentialsWithBidiCuts(text, { trigger = false } = {}) {
  const analysis = analyzeControlAndBidi(text);
  const { spans, rawOnlyHits, failed } = collectSpansAcrossCuts(analysis, { trigger });
  if (failed && spans.length === 0) {
    return [{ id: REDACTION_ERROR_ID, label: REDACTION_ERROR_LABEL, start: 0, end: analysis.stripped.length }];
  }
  return rawOnlyHits.length > 0 ? [...spans, ...rawOnlyHits] : spans;
}

/**
 * 严格解析正整数 ID：仅接受安全正整数或纯正整数数字字符串，拒绝布尔值、数组与浮点隐式强转。
 */
export function parsePositiveInt(raw) {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) return null;
    const num = Number(trimmed);
    return Number.isSafeInteger(num) && num > 0 ? num : null;
  }
  return null;
}

/**
 * 对输出文本执行 Bidi 切点感知的凭据脱敏与隐蔽控制字符清理，防止 Bidi 拆分/粘连绕过。
 */
export function redactTextForOutput(text, { trigger = false } = {}) {
  const analysis = analyzeControlAndBidi(text);
  if (!analysis.stripped) return '';
  const { spans, failed } = collectSpansAcrossCuts(analysis, { trigger });
  if (failed) {
    return REDACTION_ERROR_TEXT;
  }
  if (spans.length === 0) {
    return analysis.stripped;
  }
  let out = '';
  let cursor = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    out += analysis.stripped.slice(cursor, span.start) + `${REDACTED_MARK_PREFIX}:${span.label || '凭据'}]`;
    cursor = span.end;
  }
  out += analysis.stripped.slice(cursor);
  return out;
}

/**
 * 结合所属记忆标题/正文语境与 Bidi 切点感知规则，对触发器取值列表执行全量脱敏。
 */
export function redactTriggerValueListInContext(values, context = {}) {
  if (!Array.isArray(values) || values.length === 0) return [];
  const safeTitle = redactTextForOutput(String(context?.title ?? ''));
  const safeBody = redactTextForOutput(String(context?.body ?? ''));
  const titleAnalysis = analyzeControlAndBidi(context?.rawTitle ?? safeTitle);
  const bodyAnalysis = analyzeControlAndBidi(context?.rawBody ?? safeBody);

  const contexts = [{ title: safeTitle, body: safeBody }];
  if (titleAnalysis.hasControlOrBidi) {
    for (const s of titleAnalysis.startCuts.slice(0, 16)) {
      if (s > 0 && s < titleAnalysis.stripped.length) {
        contexts.push({ title: redactTextForOutput(titleAnalysis.stripped.slice(s)), body: safeBody });
      }
    }
  }
  if (bodyAnalysis.hasControlOrBidi) {
    for (const s of bodyAnalysis.startCuts.slice(0, 16)) {
      if (s > 0 && s < bodyAnalysis.stripped.length) {
        contexts.push({ title: safeTitle, body: redactTextForOutput(bodyAnalysis.stripped.slice(s)) });
      }
    }
  }

  let current = values.map((v) => redactTextForOutput(String(v ?? ''), { trigger: true }));
  for (const ctxObj of contexts) {
    current = redactTriggerValuesInContext(ctxObj, current);
    current = current.map((v) => redactTriggerValuesInContext(ctxObj, [v])[0]);
  }
  return current;
}

function redactTriggersRecord(node, context, depth, limit, ancestors, walk) {
  if (!isPlainRecord(node)) {
    return walk(node, depth, ancestors, context);
  }
  if (ancestors.has(node)) {
    return '[Circular]';
  }
  if (depth >= limit) {
    return '[Truncated]';
  }
  ancestors.add(node);
  try {
    const out = {};
    const combinedEntries = [];
    for (const [k, v] of Object.entries(node)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      const safeKey = redactTextForOutput(k);
      if (FORBIDDEN_KEYS.has(safeKey)) continue;
      if (TRIGGER_ARRAY_KEYS.includes(k) && Array.isArray(v)) {
        const listOut = new Array(v.length);
        for (let i = 0; i < v.length; i += 1) {
          if (typeof v[i] === 'string') {
            combinedEntries.push({ target: listOut, index: i, value: v[i] });
          } else {
            listOut[i] = walk(v[i], depth + 1, ancestors, context);
          }
        }
        out[safeKey] = listOut;
      } else {
        out[safeKey] = walk(v, depth + 1, ancestors, context);
      }
    }
    if (combinedEntries.length > 0) {
      const redactedAll = redactTriggerValueListInContext(
        combinedEntries.map((entry) => entry.value),
        context,
      );
      combinedEntries.forEach((entry, idx) => {
        entry.target[entry.index] = redactedAll[idx];
      });
    }
    return out;
  } finally {
    ancestors.delete(node);
  }
}

/**
 * 深度克隆并递归脱敏输出对象/数组（跳过原型污染键，防循环引用与超深嵌套，支持 triggers 上下文脱敏）。
 */
export function redactObjectForOutput(value, maxDepth = 8) {
  const limit = Number.isInteger(maxDepth) && maxDepth >= 0 ? maxDepth : 8;

  const walk = (node, depth, ancestors, parentContext = { title: '', body: '', rawTitle: '', rawBody: '' }) => {
    if (typeof node === 'string') {
      return redactTextForOutput(node);
    }
    if (node === null || node === undefined || typeof node !== 'object') {
      return node;
    }
    if (ancestors.has(node)) {
      return '[Circular]';
    }
    if (depth >= limit) {
      return '[Truncated]';
    }
    if (node instanceof Date) {
      return new Date(node.getTime());
    }
    if (node instanceof RegExp) {
      return new RegExp(node.source, node.flags);
    }

    ancestors.add(node);
    try {
      if (node instanceof Error) {
        const errOut = {
          name: redactTextForOutput(node.name || 'Error'),
          message: redactTextForOutput(node.message || ''),
        };
        if (typeof node.stack === 'string') {
          errOut.stack = redactTextForOutput(node.stack);
        }
        return errOut;
      }
      if (Array.isArray(node)) {
        return node.map((item) => walk(item, depth + 1, ancestors, parentContext));
      }
      if (node instanceof Set) {
        return [...node].map((item) => walk(item, depth + 1, ancestors, parentContext));
      }
      if (node instanceof Map) {
        const mapOut = {};
        for (const [k, v] of node.entries()) {
          const rawKey = String(k ?? '');
          if (FORBIDDEN_KEYS.has(rawKey)) continue;
          const safeKey = redactTextForOutput(rawKey);
          if (FORBIDDEN_KEYS.has(safeKey)) continue;
          mapOut[safeKey] = walk(v, depth + 1, ancestors, parentContext);
        }
        return mapOut;
      }

      const rawTitle = typeof node.title === 'string' ? node.title : parentContext.rawTitle || '';
      const rawBody = typeof node.body === 'string'
        ? node.body
        : (typeof node.guidance === 'string' ? node.guidance : parentContext.rawBody || '');
      const curContext = {
        title: typeof node.title === 'string' ? redactTextForOutput(node.title) : parentContext.title || '',
        body: typeof node.body === 'string'
          ? redactTextForOutput(node.body)
          : (typeof node.guidance === 'string' ? redactTextForOutput(node.guidance) : parentContext.body || ''),
        rawTitle,
        rawBody,
      };

      const isRootTriggersLike = depth === 0
        && !Object.hasOwn(node, 'triggers')
        && TRIGGER_ARRAY_KEYS.some((tk) => Array.isArray(node[tk]));
      if (isRootTriggersLike) {
        ancestors.delete(node);
        return redactTriggersRecord(node, curContext, depth, limit, ancestors, walk);
      }

      const out = {};
      for (const [k, v] of Object.entries(node)) {
        if (FORBIDDEN_KEYS.has(k)) continue;
        const safeKey = redactTextForOutput(k);
        if (FORBIDDEN_KEYS.has(safeKey)) continue;
        if ((k === 'triggers' || safeKey === 'triggers') && isPlainRecord(v)) {
          out[safeKey] = redactTriggersRecord(v, curContext, depth + 1, limit, ancestors, walk);
          continue;
        }
        out[safeKey] = walk(v, depth + 1, ancestors, curContext);
      }
      return out;
    } finally {
      ancestors.delete(node);
    }
  };

  return walk(value, 0, new Set(), { title: '', body: '', rawTitle: '', rawBody: '' });
}

/**
 * 构造统一结构化错误（错误文案与 details 强制经过凭据脱敏与 Bidi 清理，防止拒绝写入时回显密钥）。
 */
export function createMemoryError(code, message, details = {}) {
  const safeMsg = redactTextForOutput(String(message || 'Memory operation failed.'));
  const err = new Error(safeMsg);
  err.code = typeof code === 'string' && code ? code : MEMORY_ERROR_CODES.VALIDATION;
  err.details = isPlainRecord(details) ? redactObjectForOutput(details) : {};
  return err;
}

/**
 * 标题归一键（用于同 scope 写入查重与覆盖定位）。
 */
export function normalizeTitleKey(title) {
  return stripControlAndBidi(title)
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function normalizeMemoryType(raw, { required = true, fallback = 'lesson' } = {}) {
  if (raw === undefined || raw === null || raw === '') {
    if (required) {
      throw createMemoryError(
        MEMORY_ERROR_CODES.VALIDATION,
        `memoryType is required and must be one of: ${MEMORY_TYPES.join(', ')}`,
      );
    }
    return fallback;
  }
  const value = String(raw).trim().toLowerCase();
  if (!MEMORY_TYPES.includes(value)) {
    throw createMemoryError(
      MEMORY_ERROR_CODES.VALIDATION,
      `Invalid memoryType "${value}". Allowed values: ${MEMORY_TYPES.join(', ')}`,
    );
  }
  return value;
}

export function normalizeMemoryScope(raw, { fallback = 'project' } = {}) {
  if (raw === undefined || raw === null || raw === '') {
    return fallback;
  }
  const value = String(raw).trim().toLowerCase();
  if (value === 'project_private' || value === 'project') return 'project';
  if (value === 'global') return 'global';
  if (!MEMORY_SCOPES.includes(value)) {
    throw createMemoryError(
      MEMORY_ERROR_CODES.VALIDATION,
      `Invalid scope "${value}". Allowed values: ${MEMORY_SCOPES.join(', ')}`,
    );
  }
  return value;
}

function normalizeTriggerList(list, { lower = false } = {}) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const clean = stripControlAndBidi(item).replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    const bounded = Array.from(clean).slice(0, MEMORY_LIMITS.maxTriggerValueChars).join('');
    const finalVal = lower ? bounded.toLowerCase() : bounded;
    const dedup = finalVal.toLowerCase();
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    out.push(finalVal);
    if (out.length >= MEMORY_LIMITS.maxTriggerValues) break;
  }
  return out;
}

/**
 * 归一化 M1 的 3 类触发器：`errorCategories`、`paths`、`keywords`。
 */
export function normalizeTriggers(raw) {
  if (!isPlainRecord(raw)) {
    return { errorCategories: [], paths: [], keywords: [] };
  }
  return {
    errorCategories: normalizeTriggerList(raw.errorCategories ?? raw.error_categories, { lower: true }),
    paths: normalizeTriggerList(raw.paths, { lower: false }),
    keywords: normalizeTriggerList(raw.keywords, { lower: false }),
  };
}

export function normalizeHosts(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const h of raw) {
    if (typeof h !== 'string') continue;
    const clean = stripControlAndBidi(h).trim().toLowerCase();
    if (!clean || !/^[a-z0-9._-]{1,40}$/.test(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= MEMORY_LIMITS.maxHosts) break;
  }
  return out;
}

/**
 * 检测记忆输入中的疑似明文密钥/凭据（结合 Bidi 边界切点感知，防拆分与粘连组合绕过）。
 * 返回结果绝不包含明文密钥文本。
 */
export function detectSecretsInMemoryInput(input = {}) {
  const fields = [];
  const trigValues = [];
  let rawTitle = '';
  let rawBody = '';
  let cleanTitle = '';
  let cleanBody = '';

  if (isPlainRecord(input)) {
    for (const fieldName of ['title', 'description', 'body', 'guidance', 'why', 'howToApply', 'reason']) {
      if (typeof input[fieldName] === 'string' && input[fieldName]) {
        const rawText = input[fieldName];
        const cleanText = stripControlAndBidi(rawText);
        fields.push({ field: fieldName, raw: rawText, text: cleanText });
        if (fieldName === 'title') {
          rawTitle = rawText;
          cleanTitle = cleanText;
        } else if (fieldName === 'body' || (fieldName === 'guidance' && !cleanBody)) {
          rawBody = rawText;
          cleanBody = cleanText;
        }
      }
    }
    if (Array.isArray(input.hosts)) {
      for (const hostVal of input.hosts) {
        if (typeof hostVal === 'string' && hostVal) {
          fields.push({ field: 'hosts', raw: hostVal, text: stripControlAndBidi(hostVal) });
        }
      }
    }
    const trig = isPlainRecord(input.triggers) ? input.triggers : null;
    if (trig) {
      for (const key of TRIGGER_ARRAY_KEYS) {
        const list = trig[key];
        if (Array.isArray(list)) {
          for (const val of list) {
            if (typeof val === 'string' && val) {
              const cleanVal = stripControlAndBidi(val);
              if (cleanVal || val) {
                trigValues.push({
                  field: `triggers.${key === 'error_categories' ? 'errorCategories' : key}`,
                  raw: val,
                  text: cleanVal,
                });
              }
            }
          }
        }
      }
    }
  } else if (typeof input === 'string' && input) {
    fields.push({ field: 'text', raw: input, text: stripControlAndBidi(input) });
  }

  const ruleIds = new Set();
  const affectedFields = new Set();
  let count = 0;

  for (const { field, raw } of fields) {
    const hits = findCredentialsWithBidiCuts(raw, { trigger: false });
    if (hits.length > 0) {
      count += hits.length;
      affectedFields.add(field);
      for (const hit of hits) {
        if (hit?.id) ruleIds.add(String(hit.id));
      }
    }
  }

  if (trigValues.length > 0) {
    const titleAnalysis = analyzeControlAndBidi(rawTitle);
    const bodyAnalysis = analyzeControlAndBidi(rawBody);
    const contextPairs = [{ title: cleanTitle, body: cleanBody }];
    const hasRawDiff = rawTitle !== cleanTitle
      || rawBody !== cleanBody
      || trigValues.some((v) => v.raw !== v.text);
    if (rawTitle !== cleanTitle || rawBody !== cleanBody) {
      contextPairs.push({ title: rawTitle, body: rawBody });
    }
    if (titleAnalysis.hasControlOrBidi) {
      for (const s of titleAnalysis.startCuts.slice(0, 16)) {
        if (s > 0 && s < titleAnalysis.stripped.length) {
          contextPairs.push({ title: titleAnalysis.stripped.slice(s), body: cleanBody });
        }
      }
    }
    if (bodyAnalysis.hasControlOrBidi) {
      for (const s of bodyAnalysis.startCuts.slice(0, 16)) {
        if (s > 0 && s < bodyAnalysis.stripped.length) {
          contextPairs.push({ title: cleanTitle, body: bodyAnalysis.stripped.slice(s) });
        }
      }
    }

    const batchResults = contextPairs.map((ctxObj) => ({
      ctxObj,
      clean: findContextualTriggerCredentials(ctxObj, trigValues.map((v) => v.text)),
      raw: hasRawDiff ? findContextualTriggerCredentials(ctxObj, trigValues.map((v) => v.raw)) : null,
    }));

    trigValues.forEach((item, idx) => {
      const singleHits = findCredentialsWithBidiCuts(item.raw, { trigger: true });
      let maxCtxHits = 0;
      for (const batch of batchResults) {
        const cHits = Array.isArray(batch.clean[idx]) ? batch.clean[idx].length : 0;
        const rHits = batch.raw && Array.isArray(batch.raw[idx]) ? batch.raw[idx].length : 0;
        const singleCleanCtx = item.text ? findContextualTriggerCredentials(batch.ctxObj, [item.text])[0]?.length || 0 : 0;
        const singleRawCtx = item.raw !== item.text ? (findContextualTriggerCredentials(batch.ctxObj, [item.raw])[0]?.length || 0) : 0;
        maxCtxHits = Math.max(maxCtxHits, cHits, rHits, singleCleanCtx, singleRawCtx);
      }

      const itemHitCount = Math.max(singleHits.length, maxCtxHits);
      if (itemHitCount > 0) {
        count += itemHitCount;
        affectedFields.add(item.field);
        for (const hit of singleHits) {
          if (hit?.id) ruleIds.add(String(hit.id));
        }
        if (singleHits.length === 0 && maxCtxHits > 0) {
          ruleIds.add('contextual_trigger_credential');
        }
      }
    });
  }

  return {
    hasSecret: count > 0,
    count,
    ruleIds: [...ruleIds],
    fields: [...affectedFields],
  };
}

/**
 * 写入前强制密钥检查：检出凭据立即抛 `tiangong/secret-detected`（报错不含明文）。
 */
export function assertNoSecretsInMemoryInput(input) {
  const scan = detectSecretsInMemoryInput(input);
  if (scan.hasSecret) {
    throw createMemoryError(
      MEMORY_ERROR_CODES.SECRET_DETECTED,
      `Refused to save memory: detected ${scan.count} suspected credential(s) in ${scan.fields.join(', ') || 'input'}. Remove plaintext secrets before saving.`,
      {
        count: scan.count,
        ruleIds: scan.ruleIds,
        fields: scan.fields,
      },
    );
  }
}

function checkBoundedText(raw, fieldName, maxChars, { required = false } = {}) {
  if (raw === undefined || raw === null) {
    if (required) {
      throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, `${fieldName} is required.`);
    }
    return '';
  }
  if (typeof raw !== 'string') {
    throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, `${fieldName} must be a string.`);
  }
  const clean = stripControlAndBidi(raw).replace(/\r\n?/g, '\n').trim();
  if (required && !clean) {
    throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, `${fieldName} must not be empty.`);
  }
  if (Array.from(clean).length > maxChars) {
    throw createMemoryError(
      MEMORY_ERROR_CODES.VALIDATION,
      `${fieldName} exceeds maximum length of ${maxChars} characters.`,
      { field: fieldName, maxChars },
    );
  }
  return clean;
}

/**
 * 校验并归一化 `memory.save` / `memory_save` 入参。
 */
export function validateSaveInput(raw) {
  if (!isPlainRecord(raw)) {
    throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'Save payload must be an object.');
  }
  assertNoSecretsInMemoryInput(raw);
  const memoryType = normalizeMemoryType(raw.memoryType ?? raw.type, { required: true });
  const scope = normalizeMemoryScope(raw.scope, { fallback: 'project' });
  const title = checkBoundedText(raw.title, 'title', MEMORY_LIMITS.maxTitleChars, { required: true });
  const body = checkBoundedText(raw.body, 'body', MEMORY_LIMITS.maxBodyChars, { required: true });
  const description = checkBoundedText(raw.description, 'description', MEMORY_LIMITS.maxDescriptionChars);
  const why = checkBoundedText(raw.why, 'why', MEMORY_LIMITS.maxWhyChars);
  const howToApply = checkBoundedText(raw.howToApply, 'howToApply', MEMORY_LIMITS.maxHowChars);
  const triggers = normalizeTriggers(raw.triggers);
  const hosts = normalizeHosts(raw.hosts);
  const pinned = Boolean(raw.pinned);
  const overwriteDuplicate = Boolean(raw.overwriteDuplicate);
  const workspaceRoot = typeof raw.workspaceRoot === 'string' ? stripControlAndBidi(raw.workspaceRoot).trim() : '';

  const normalized = {
    scope,
    memoryType,
    title,
    description,
    body,
    why,
    howToApply,
    triggers,
    hosts,
    pinned,
    overwriteDuplicate,
    workspaceRoot,
  };

  assertNoSecretsInMemoryInput(normalized);
  return normalized;
}

/**
 * 校验并归一化 `memory.update` / `memory_update` 入参。
 */
export function validateUpdateInput(raw) {
  if (!isPlainRecord(raw)) {
    throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'Update payload must be an object.');
  }
  const id = parsePositiveInt(raw.id);
  const key = typeof raw.key === 'string' && raw.key.trim() ? stripControlAndBidi(raw.key).trim() : '';
  if (!id && !key) {
    throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'Update requires a valid "id" or "key".');
  }

  const hasPatch = isPlainRecord(raw.patch);
  const source = hasPatch ? { ...raw, ...raw.patch } : raw;
  assertNoSecretsInMemoryInput(raw);
  if (hasPatch) {
    assertNoSecretsInMemoryInput(raw.patch);
    assertNoSecretsInMemoryInput(source);
  }
  const patch = {};

  const rawMemoryType = (hasPatch ? (raw.patch.memoryType ?? raw.patch.type) : undefined)
    ?? source.memoryType
    ?? source.type;
  if (rawMemoryType !== undefined) {
    patch.memoryType = normalizeMemoryType(rawMemoryType, { required: true });
  }
  if (source.title !== undefined) {
    patch.title = checkBoundedText(source.title, 'title', MEMORY_LIMITS.maxTitleChars, { required: true });
  }
  if (source.body !== undefined) {
    patch.body = checkBoundedText(source.body, 'body', MEMORY_LIMITS.maxBodyChars, { required: true });
  }
  if (source.description !== undefined) {
    patch.description = checkBoundedText(source.description, 'description', MEMORY_LIMITS.maxDescriptionChars);
  }
  if (source.why !== undefined) {
    patch.why = checkBoundedText(source.why, 'why', MEMORY_LIMITS.maxWhyChars);
  }
  if (source.howToApply !== undefined) {
    patch.howToApply = checkBoundedText(source.howToApply, 'howToApply', MEMORY_LIMITS.maxHowChars);
  }
  if (source.triggers !== undefined) {
    patch.triggers = normalizeTriggers(source.triggers);
  }
  if (source.hosts !== undefined) {
    patch.hosts = normalizeHosts(source.hosts);
  }
  if (source.pinned !== undefined) {
    patch.pinned = Boolean(source.pinned);
  }
  if (source.disabled !== undefined) {
    patch.disabled = Boolean(source.disabled);
  }

  if (Object.keys(patch).length === 0) {
    throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'Update patch contains no modifiable fields.');
  }

  assertNoSecretsInMemoryInput(patch);

  return {
    id,
    key,
    patch,
    expectedHash: typeof raw.expectedHash === 'string' ? raw.expectedHash.trim() : '',
    workspaceRoot: typeof raw.workspaceRoot === 'string' ? stripControlAndBidi(raw.workspaceRoot).trim() : '',
  };
}

/**
 * 统一对记忆记录的所有用户可见文本字段做凭据脱敏（用于读取、搜索、注入、提醒与 RPC 响应）。
 */
export function redactMemoryRecord(record) {
  if (!isPlainRecord(record)) return record;
  const triggers = isPlainRecord(record.triggers) ? record.triggers : { errorCategories: [], paths: [], keywords: [] };
  const scope = record.scope === 'global' ? 'global' : 'project';
  const source = MEMORY_SOURCE_KINDS.includes(record.source) ? record.source : scope;

  const safeTitle = redactTextForOutput(String(record.title ?? ''));
  const safeDescription = redactTextForOutput(String(record.description ?? ''));
  const safeBody = redactTextForOutput(String(record.body ?? ''));
  const safeWhy = redactTextForOutput(String(record.why ?? ''));
  const safeHowToApply = redactTextForOutput(String(record.howToApply ?? ''));
  const safeHosts = Array.isArray(record.hosts)
    ? record.hosts.map((v) => redactTextForOutput(String(v ?? '')))
    : [];

  const rawErrCats = Array.isArray(triggers.errorCategories)
    ? triggers.errorCategories
    : (Array.isArray(triggers.error_categories) ? triggers.error_categories : []);
  const rawPaths = Array.isArray(triggers.paths) ? triggers.paths : [];
  const rawKeywords = Array.isArray(triggers.keywords) ? triggers.keywords : [];
  const combined = [...rawErrCats, ...rawPaths, ...rawKeywords].map((v) => String(v ?? ''));
  const redactedTriggers = combined.length > 0
    ? redactTriggerValueListInContext(combined, {
        title: safeTitle,
        body: safeBody,
        rawTitle: String(record.title ?? ''),
        rawBody: String(record.body ?? ''),
      })
    : [];

  const errLen = rawErrCats.length;
  const pathLen = rawPaths.length;

  return {
    ...record,
    scope,
    source,
    readOnly: Boolean(record.readOnly || source === 'legacy-global' || source === 'legacy-project'),
    title: safeTitle,
    description: safeDescription,
    body: safeBody,
    why: safeWhy,
    howToApply: safeHowToApply,
    hosts: safeHosts,
    ...(record.origin !== undefined ? { origin: redactTextForOutput(String(record.origin ?? '')) } : {}),
    triggers: {
      errorCategories: redactedTriggers.slice(0, errLen),
      paths: redactedTriggers.slice(errLen, errLen + pathLen),
      keywords: redactedTriggers.slice(errLen + pathLen),
    },
  };
}

/**
 * 生成短摘要文本（用于 memory_search 返回列表以节省模型上下文，并确保脱敏后截断）。
 */
export function buildMemorySnippet(record, maxChars = 140) {
  const safe = redactMemoryRecord(record);
  const raw = String(safe.howToApply || safe.description || safe.body || '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(raw);
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('').trimEnd()}…` : raw;
}
