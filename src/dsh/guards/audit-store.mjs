/**
 * 天工 DSH M5 守卫审计日志与临时静默（1h）独立存储域引擎
 * - 独立挂载于 `tiangong_dsh_guards`（version 1，layout `single`），不升级现有 `tiangong_dsh` 存储域版本号。
 * - 无宿主时原子 JSON 回退至 `<dshHome>/tiangong/guards-audit.json`（或纯内存模式）。
 * - 严格遵守脱敏顺序红线：写入前统一经 O(N) 4 分支整字段 Fail-Closed `redactAuditText` 脱敏（保留常规/彩色日志、个人路径 `<USER_HOME>` 与 `conversation://<redacted>` 上下文，凡任一视图命中凭据或含 `[已脱敏`/`<REDACTED_PRIVATE_KEY>` 直接整字段清零），`id`/`sessionId` 经 `sanitizeSafeIdentifier` 零容忍拒收控制符/Bidi/零宽字符与凭据，再做 codepoint 安全截断与无奇偶计数闭引号复核。
 * - `record(entry)` 同步写入 200 条有界环形缓存并异步串行持久化，全链路 Fail-Open 不阻断守卫钩子。
 */

import { randomUUID } from 'node:crypto';
import { openStoreDomain } from '../config/domain.mjs';
import {
  GUARD_AUDIT_ACTIONS,
  GUARD_AUDIT_HOOKS,
  GUARD_LIMITS,
  GUARD_STORAGE_DOMAIN_NAME,
  GUARD_STORAGE_DOMAIN_VERSION,
  GUARD_STORAGE_TABLES,
  NON_SILENCEABLE_GUARD_RULES,
  createSchema,
} from '../shared/constants.mjs';
import { resolveDshHome } from '../config/store.mjs';
import {
  analyzeControlAndBidi,
  redactTextForOutput,
  stripControlAndBidi,
} from '../memory/types.mjs';
import {
  BIDI_CONTROL_RE,
  REDACTED_MARK_PREFIX,
  REDACTION_ERROR_ID,
  REDACTION_ERROR_TEXT,
  SENSITIVE_REDACTION_ERROR_TEXT,
  findCredentials,
  redactSensitiveText,
} from '../../upstream/privacy-redact.mjs';
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_SESSION_ID_CHARS = 64;
const MAX_RULE_CHARS = 80;
const MAX_ID_CHARS = 128;
const MAX_EXACT_INTERNAL_CUTS = 16;
const MAX_EXACT_PAIR_PRODUCTS = 256;
const MAX_EXACT_SGR_COUNT = 4;
const MAX_EXACT_CTRL_TEXT_CHARS = 16384;
const MAX_EXACT_WORK_UNITS = 65536;

const REDACTED_CTRL_PLACEHOLDER = '[已脱敏:含异常控制序列]';
const REDACTED_SENSITIVE_PLACEHOLDER = '[已脱敏:敏感内容]';
const REDACTED_PRIVATE_KEY_TAG = '<REDACTED_PRIVATE_KEY>';
// redactSensitiveText 在无 Bidi 文本上仅可能命中的前置线索（避免无路径/无 URI 的超长多行日志逐行编译正则）
const PRIVACY_SENSITIVE_TEXT_HINT_RE = /-----BEGIN|gh[pousr]_|github_pat_|AIza|sk-|conversation:\/\/|Users|\/home\//i;

// 仅匹配标准数字参数 SGR 颜色/样式序列（拒绝空参数 \x1b[m、超长数字串或非 SGR 序列吞噬凭据）
const SGR_ONLY_RE = /(?:\x1b\[|\u009b)\d{1,3}(?:;\d{1,3})*m/g;
const SGR_STICKY_RE = new RegExp(SGR_ONLY_RE.source, 'y');
// 非空白控制符检测（允许正常 \t \n \r 多行文本）
const NON_WHITESPACE_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;
const NON_WHITESPACE_CTRL_GLOBAL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
const BIDI_TEST_RE = new RegExp(BIDI_CONTROL_RE.source);
// id / sessionId 严禁任何 C0/C1 控制符、Bidi 或零宽字符
const UNSAFE_IDENTIFIER_CHAR_RE = /[\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/;
// 分支 4 高密度/超长纯 SGR 文本的宽松无边界敏感线索正则（覆盖 privacy-redact 全部凭据规则及带引号命令/子命令变体）
const HIGH_DENSITY_SGR_SENSITIVE_HINT_RE = /(?:-----|private[ \t]+key|gh[pousr]_|github_pat_|xox[baprs]-|eyj|npm_|pypi-|aiza|sk-|akia|asia|akid|ltai|bearer|basic|:\/\/|:\d{1,5}:|pass|pwd|secret|token|key|credential|auth|cookie|asplaintext|securestring|[密口秘令]|[=:@：＝]|-[pPuUa][^-]|\/r?p[\s:="'`\\]|schtasks|sqlcmd|mysql|mariadb|redis-cli|valkey-cli|keydb-cli|sshpass|psexec|paexec|smbclient|rpcclient|\b(?:bcp|osql|mongo|docker|podman|nerdctl|buildah|skopeo|oras|curl|dotnet|net1?)\b|net1?(?:\.exe)?(?:\\*["'`]\s*["'`\\]*|\s+["'`\\]*)(?:user|use))/i;

// 供不可静默规则 BigInt 位掩码稀疏前向 DP 与规则名归一化共用的 ECMA-48/VT100 转义正则（含未终结/中止 CSI 与控制串）
const ANSI_ESCAPE_RE = /(?:\x1b(?:\[[0-?]*[ -/]*[@-~]?|\][^\x07\x1b\u0090\u0098\u009b-\u009f]*(?:\x07|\x1b\\|\u009c)?|[PX^_][^\x1b\u0090\u0098\u009b-\u009f]*(?:\x1b\\|\u009c)?| [0-~]?|[!-/]+[0-~]?|[0-~])|\u009b[0-?]*[ -/]*[@-~]?|\u009d[^\x07\x1b\u0090\u0098\u009b-\u009f]*(?:\x07|\x1b\\|\u009c)?|[\u0090\u0098\u009e\u009f][^\x1b\u0090\u0098\u009b-\u009f]*(?:\x1b\\|\u009c)?)/g;
const RULE_NFA_TOKEN_RE = new RegExp(ANSI_ESCAPE_RE.source, 'y');
const ZERO_WIDTH_CTRL_RE = /[\u200B-\u200D\uFEFF]/g;
const ZERO_WIDTH_TEST_RE = /[\u200B-\u200D\uFEFF]/;
const WHITESPACE_CHAR_RE = /\s/;

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeNowMs(nowFn) {
  try {
    const val = nowFn();
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(val));
    }
  } catch {
    // ignore clock failure
  }
  return Date.now();
}

function sliceCodepoints(text, maxChars) {
  if (!text || maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  let count = 0;
  let idx = 0;
  while (idx < text.length && count < maxChars) {
    const cp = text.codePointAt(idx);
    idx += cp > 0xffff ? 2 : 1;
    count += 1;
  }
  return text.slice(0, idx);
}

function truncateCodepoints(text, maxChars) {
  if (!text || maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  const bodyLimit = maxChars > 3 ? maxChars - 3 : maxChars;
  let count = 0;
  let idx = 0;
  let cutIdx = 0;
  while (idx < text.length && count <= maxChars) {
    if (count === bodyLimit) cutIdx = idx;
    const cp = text.codePointAt(idx);
    idx += cp > 0xffff ? 2 : 1;
    count += 1;
  }
  if (count <= maxChars) return text;
  return maxChars <= 3 ? text.slice(0, cutIdx) : `${text.slice(0, cutIdx)}...`;
}

function isBidiCode(code) {
  return (
    code === 0x061c
    || code === 0x200e
    || code === 0x200f
    || (code >= 0x202a && code <= 0x202e)
    || (code >= 0x2066 && code <= 0x2069)
  );
}

function isBidiOrNulCode(code) {
  return code === 0x0000 || isBidiCode(code);
}

function checkCredentialHits(hits) {
  if (!hits || hits.length === 0) return 'ok';
  for (const hit of hits) {
    if (hit?.id === REDACTION_ERROR_ID) return 'error';
  }
  return 'fail-closed';
}

function finalizeCleanAuditText(text) {
  if (!text) return '';
  if (text.includes(REDACTED_MARK_PREFIX) || text.includes(REDACTED_PRIVATE_KEY_TAG)) {
    return REDACTED_SENSITIVE_PLACEHOLDER;
  }
  if (!PRIVACY_SENSITIVE_TEXT_HINT_RE.test(text)) {
    return text;
  }
  const out = redactSensitiveText(text);
  if (out === REDACTION_ERROR_TEXT || out === SENSITIVE_REDACTION_ERROR_TEXT) {
    return REDACTION_ERROR_TEXT;
  }
  if (out.includes(REDACTED_MARK_PREFIX) || out.includes(REDACTED_PRIVATE_KEY_TAG)) {
    return REDACTED_SENSITIVE_PLACEHOLDER;
  }
  if (out !== text) {
    const postStatus = checkCredentialHits(findCredentials(out));
    if (postStatus === 'error') return REDACTION_ERROR_TEXT;
    if (postStatus === 'fail-closed') return REDACTED_SENSITIVE_PLACEHOLDER;
    if (out.includes('<USER_HOME>') || out.includes('conversation://<redacted>')) {
      const deAngledStatus = checkCredentialHits(findCredentials(deAnglePrivacyMarkers(out)));
      if (deAngledStatus === 'error') return REDACTION_ERROR_TEXT;
      if (deAngledStatus === 'fail-closed') return REDACTED_SENSITIVE_PLACEHOLDER;
    }
  }
  return out;
}

function getInternalCuts(analysis) {
  const len = analysis.stripped.length;
  if (len <= 1 || analysis.cuts.length === 0) return [];
  const seen = new Set();
  const out = [];
  for (const p of analysis.cuts) {
    if (p > 0 && p < len && !seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}

function estimateViewSliceWork(cutCount, strippedLen) {
  const sliceCount = 2 + (cutCount * (cutCount + 3)) / 2;
  return sliceCount * strippedLen;
}

function isViewWithinExactBudget(cutCount, strippedLen) {
  return (
    cutCount <= MAX_EXACT_INTERNAL_CUTS
    && cutCount * cutCount <= MAX_EXACT_PAIR_PRODUCTS
    && cutCount * 2 * strippedLen <= MAX_EXACT_WORK_UNITS
    && estimateViewSliceWork(cutCount, strippedLen) <= MAX_EXACT_WORK_UNITS * 8
  );
}

function verifyZeroCredentialsAcrossCuts(analysis) {
  const stripped = analysis.stripped;
  if (!stripped) return 'ok';
  if (stripped.includes(REDACTED_MARK_PREFIX) || stripped.includes(REDACTED_PRIVATE_KEY_TAG)) {
    return 'fail-closed';
  }

  // 1. raw 视图（保留原始 Bidi/切点字符）
  let status = checkCredentialHits(findCredentials(analysis.raw));
  if (status !== 'ok') return status;

  // 2. stripped 全串
  status = checkCredentialHits(findCredentials(stripped));
  if (status !== 'ok') return status;

  // 3. spaced 视图（将全部 Bidi/切点替换为空格）
  const spaced = analysis.raw.replace(BIDI_CONTROL_RE, ' ');
  if (spaced.includes(REDACTED_MARK_PREFIX) || spaced.includes(REDACTED_PRIVATE_KEY_TAG)) {
    return 'fail-closed';
  }
  status = checkCredentialHits(findCredentials(spaced));
  if (status !== 'ok') return status;

  // 4. 全内部切点后缀、前缀与成对真切片（覆盖全部左右非边界抑制符如 * / ~ / < / ? / && / ||）
  const allCuts = getInternalCuts(analysis);
  for (let i = 0; i < allCuts.length; i += 1) {
    const c = allCuts[i];
    status = checkCredentialHits(findCredentials(stripped.slice(c)));
    if (status !== 'ok') return status;
    status = checkCredentialHits(findCredentials(stripped.slice(0, c)));
    if (status !== 'ok') return status;
  }
  for (let i = 0; i < allCuts.length; i += 1) {
    const s = allCuts[i];
    for (let j = i + 1; j < allCuts.length; j += 1) {
      const e = allCuts[j];
      if (e <= s) continue;
      status = checkCredentialHits(findCredentials(stripped.slice(s, e)));
      if (status !== 'ok') return status;
    }
  }

  return 'ok';
}

function collectSgrTokens(str) {
  const tokens = [];
  SGR_ONLY_RE.lastIndex = 0;
  let m;
  while ((m = SGR_ONLY_RE.exec(str)) !== null) {
    tokens.push({
      start: m.index,
      end: m.index + m[0].length,
      body: m[0].slice(m[0].charCodeAt(0) === 0x1b ? 2 : 1),
    });
    if (tokens.length > MAX_EXACT_SGR_COUNT) {
      break;
    }
  }
  return tokens;
}

function buildHybridSgrView(str, sgrTokens, mask) {
  const parts = [];
  let lastIdx = 0;

  for (let k = 0; k < sgrTokens.length; k += 1) {
    const tok = sgrTokens[k];
    if (tok.start > lastIdx) {
      parts.push(str.slice(lastIdx, tok.start));
    }
    if ((mask & (1 << k)) !== 0) {
      parts.push(`\u200E${tok.body}\u200E`);
    } else {
      parts.push('\u200E');
    }
    lastIdx = tok.end;
  }

  if (lastIdx < str.length) {
    parts.push(str.slice(lastIdx));
  }

  return parts.join('');
}

function redactAuditText(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  if (isFailClosedPlaceholder(raw)) return raw;
  if (raw.includes(REDACTED_MARK_PREFIX) || raw.includes(REDACTED_PRIVATE_KEY_TAG)) {
    return REDACTED_SENSITIVE_PLACEHOLDER;
  }

  const hasNonWsCtrl = NON_WHITESPACE_CTRL_RE.test(raw);
  const hasBidi = BIDI_TEST_RE.test(raw);

  // 分支 1：无非空白控制符/SGR/Bidi 的纯文本 → 命中任一凭据整字段 Fail-Closed；0 命中仅保留个人路径/URI 脱敏
  if (!hasNonWsCtrl && !hasBidi) {
    const status = checkCredentialHits(findCredentials(raw));
    if (status === 'error') return REDACTION_ERROR_TEXT;
    if (status === 'fail-closed') return REDACTED_SENSITIVE_PLACEHOLDER;
    return finalizeCleanAuditText(raw);
  }

  // 分支 2：将标准数字参数 SGR 映射为 \u200E；若仍残留任何非空白控制符（裸 ESC/CSI、\x1b[m、非 SGR ANSI、DCS/OSC、C0/C1）→ 立即 Fail-Closed
  const sgrMapped = hasNonWsCtrl ? raw.replace(SGR_ONLY_RE, '\u200E') : raw;
  if (hasNonWsCtrl && NON_WHITESPACE_CTRL_RE.test(sgrMapped)) {
    const ctrlStripped = stripControlAndBidi(
      raw.replace(ANSI_ESCAPE_RE, '').replace(NON_WHITESPACE_CTRL_GLOBAL_RE, ''),
    );
    if (ctrlStripped.includes(REDACTED_MARK_PREFIX) || ctrlStripped.includes(REDACTED_PRIVATE_KEY_TAG)) {
      return REDACTED_SENSITIVE_PLACEHOLDER;
    }
    return REDACTED_CTRL_PLACEHOLDER;
  }

  // 分支 3：仅含标准 SGR（<= 4 个）和/或 Bidi，且长度 <= 16384、全内部切点与 SGR 全子集在精确预算内 → 全部视图 0 命中保留正文，任一视图命中整字段 Fail-Closed
  if (sgrMapped.length <= MAX_EXACT_CTRL_TEXT_CHARS) {
    const sgrTokens = hasNonWsCtrl ? collectSgrTokens(raw) : [];
    if (sgrTokens.length <= MAX_EXACT_SGR_COUNT) {
      const sgrAnalysis = analyzeControlAndBidi(sgrMapped);
      if (!sgrAnalysis.stripped) return '';
      if (
        sgrAnalysis.stripped.includes(REDACTED_MARK_PREFIX)
        || sgrAnalysis.stripped.includes(REDACTED_PRIVATE_KEY_TAG)
      ) {
        return REDACTED_SENSITIVE_PLACEHOLDER;
      }
      const baseCuts = getInternalCuts(sgrAnalysis);
      const baseLen = sgrAnalysis.stripped.length;
      const subsetCount = sgrTokens.length > 0 ? (1 << sgrTokens.length) : 1;
      const maxHybridCuts = Math.min(MAX_EXACT_INTERNAL_CUTS, baseCuts.length + sgrTokens.length);
      const withinExactBudget = isViewWithinExactBudget(baseCuts.length, baseLen)
        && (sgrTokens.length === 0 || (
          subsetCount * Math.max(1, baseCuts.length + 1) * baseLen <= MAX_EXACT_WORK_UNITS * 2
          && subsetCount * estimateViewSliceWork(maxHybridCuts, baseLen) <= MAX_EXACT_WORK_UNITS * 8
        ));

      if (withinExactBudget) {
        const baseStatus = verifyZeroCredentialsAcrossCuts(sgrAnalysis);
        if (baseStatus === 'error') return REDACTION_ERROR_TEXT;
        if (baseStatus === 'fail-closed') return REDACTED_SENSITIVE_PLACEHOLDER;

        // 1..4 个 SGR 全非空子集（最多 15 个 mask）真 findCredentials 零命中校验
        let hybridOverBudget = false;
        for (let mask = 1; mask < subsetCount; mask += 1) {
          const hybridText = buildHybridSgrView(raw, sgrTokens, mask);
          const hybridAnalysis = analyzeControlAndBidi(hybridText);
          const hybridCuts = getInternalCuts(hybridAnalysis);
          if (!isViewWithinExactBudget(hybridCuts.length, hybridAnalysis.stripped.length)) {
            hybridOverBudget = true;
            break;
          }
          const hybridStatus = verifyZeroCredentialsAcrossCuts(hybridAnalysis);
          if (hybridStatus === 'error') return REDACTION_ERROR_TEXT;
          if (hybridStatus === 'fail-closed') return REDACTED_SENSITIVE_PLACEHOLDER;
        }

        if (!hybridOverBudget) {
          return finalizeCleanAuditText(sgrAnalysis.stripped);
        }
      }
    }
  }

  // 分支 4：超长（> 16384）、SGR > 4 或高密度切点 → 含任意 Bidi 直接 Fail-Closed；纯标准 SGR 双视图 O(N) 复核
  if (hasBidi) {
    return REDACTED_SENSITIVE_PLACEHOLDER;
  }

  const vNoSgr = sgrMapped.replace(/\u200E/g, '');
  if (!vNoSgr) return '';
  const vSpSgr = sgrMapped.replace(/\u200E/g, ' ');
  if (
    vNoSgr.includes(REDACTED_MARK_PREFIX)
    || vSpSgr.includes(REDACTED_MARK_PREFIX)
    || vNoSgr.includes(REDACTED_PRIVATE_KEY_TAG)
    || vSpSgr.includes(REDACTED_PRIVATE_KEY_TAG)
    || HIGH_DENSITY_SGR_SENSITIVE_HINT_RE.test(vNoSgr)
    || HIGH_DENSITY_SGR_SENSITIVE_HINT_RE.test(vSpSgr)
  ) {
    return REDACTED_SENSITIVE_PLACEHOLDER;
  }
  const noSgrStatus = checkCredentialHits(findCredentials(vNoSgr));
  if (noSgrStatus === 'error') return REDACTION_ERROR_TEXT;
  if (noSgrStatus === 'fail-closed') return REDACTED_SENSITIVE_PLACEHOLDER;
  const spSgrStatus = checkCredentialHits(findCredentials(vSpSgr));
  if (spSgrStatus === 'error') return REDACTION_ERROR_TEXT;
  if (spSgrStatus === 'fail-closed') return REDACTED_SENSITIVE_PLACEHOLDER;
  return finalizeCleanAuditText(vNoSgr);
}

function sanitizeSafeIdentifier(raw, maxChars) {
  if (typeof raw !== 'string' || !raw || UNSAFE_IDENTIFIER_CHAR_RE.test(raw)) {
    return '';
  }
  const redacted = redactTextForOutput(raw);
  if (
    !redacted
    || redacted.includes(REDACTED_MARK_PREFIX)
    || redacted.includes(REDACTED_PRIVATE_KEY_TAG)
    || redacted === REDACTION_ERROR_TEXT
    || redacted === SENSITIVE_REDACTION_ERROR_TEXT
  ) {
    return '';
  }
  const clean = redacted.trim();
  if (
    !clean
    || clean === '.'
    || clean === '..'
    || clean.includes('..')
    || FORBIDDEN_KEYS.has(clean)
    || /[\\/:\s]/.test(clean)
  ) {
    return '';
  }
  const sliced = sliceCodepoints(clean, maxChars);
  if (sliced !== clean) {
    if (
      !sliced
      || sliced === '.'
      || sliced === '..'
      || sliced.includes('..')
      || FORBIDDEN_KEYS.has(sliced)
    ) {
      return '';
    }
    const checkViews = buildTruncatedCheckViews(sliced, sliced, clean);
    for (const view of checkViews) {
      if (checkCredentialHits(findCredentials(view)) !== 'ok') {
        return '';
      }
    }
    const reRedacted = redactTextForOutput(sliced);
    if (
      !reRedacted
      || reRedacted.includes(REDACTED_MARK_PREFIX)
      || reRedacted.includes(REDACTED_PRIVATE_KEY_TAG)
      || reRedacted === REDACTION_ERROR_TEXT
      || reRedacted === SENSITIVE_REDACTION_ERROR_TEXT
    ) {
      return '';
    }
  }
  return sliced;
}

function boundedPlaceholder(placeholder, maxChars) {
  return Array.from(placeholder).length <= maxChars
    ? placeholder
    : sliceCodepoints(placeholder, maxChars);
}

function isFailClosedPlaceholder(text) {
  return (
    text === REDACTED_CTRL_PLACEHOLDER
    || text === REDACTED_SENSITIVE_PLACEHOLDER
    || text === REDACTION_ERROR_TEXT
  );
}

function normalizeWhitespaceText(text, collapseWhitespace) {
  if (!text) return '';
  return collapseWhitespace
    ? text.replace(/\s+/g, ' ').trim()
    : text.replace(/\r\n?/g, '\n').trim();
}

function normalizeRawPreservingCuts(raw, collapseWhitespace) {
  if (!raw) return '';
  const out = [];
  let seenVisible = false;
  let pendingHasWs = false;
  const pendingCutsBeforeWs = [];
  const pendingCutsAfterWs = [];
  const pendingTail = [];
  let pendingCrWithoutWs = false;

  let i = 0;
  const len = raw.length;
  while (i < len) {
    const code = raw.charCodeAt(i);

    if (code === 0x1b || code === 0x9b) {
      SGR_STICKY_RE.lastIndex = i;
      const m = SGR_STICKY_RE.exec(raw);
      if (m) {
        const tok = m[0];
        if (!seenVisible) {
          out.push(tok);
        } else if (collapseWhitespace) {
          if (pendingHasWs) {
            pendingCutsAfterWs.push(tok);
          } else {
            pendingCutsBeforeWs.push(tok);
          }
        } else {
          pendingTail.push(tok);
          pendingCutsBeforeWs.push(tok);
        }
        i += tok.length;
        continue;
      }
    }

    if (isBidiCode(code)) {
      const tok = raw[i];
      if (!seenVisible) {
        out.push(tok);
      } else if (collapseWhitespace) {
        if (pendingHasWs) {
          pendingCutsAfterWs.push(tok);
        } else {
          pendingCutsBeforeWs.push(tok);
        }
      } else {
        pendingTail.push(tok);
        pendingCutsBeforeWs.push(tok);
      }
      i += 1;
      continue;
    }

    const ch = raw[i];
    if (WHITESPACE_CHAR_RE.test(ch)) {
      if (seenVisible) {
        if (collapseWhitespace) {
          pendingHasWs = true;
        } else if (ch === '\r') {
          if (i + 1 < len && raw.charCodeAt(i + 1) === 0x0a) {
            pendingTail.push('\n');
            pendingCrWithoutWs = false;
            i += 2;
            continue;
          }
          pendingTail.push('\n');
          pendingCrWithoutWs = true;
        } else if (ch === '\n' && pendingCrWithoutWs) {
          pendingCrWithoutWs = false;
        } else {
          pendingTail.push(ch);
          pendingCrWithoutWs = false;
        }
      }
      i += 1;
      continue;
    }

    const runStart = i;
    i += 1;
    while (i < len) {
      const c = raw.charCodeAt(i);
      if (c === 0x1b || c === 0x9b || isBidiCode(c) || WHITESPACE_CHAR_RE.test(raw[i])) {
        break;
      }
      i += 1;
    }

    if (!seenVisible) {
      seenVisible = true;
    } else if (collapseWhitespace) {
      for (let k = 0; k < pendingCutsBeforeWs.length; k += 1) {
        out.push(pendingCutsBeforeWs[k]);
      }
      pendingCutsBeforeWs.length = 0;
      if (pendingHasWs) {
        out.push(' ');
        pendingHasWs = false;
      }
      for (let k = 0; k < pendingCutsAfterWs.length; k += 1) {
        out.push(pendingCutsAfterWs[k]);
      }
      pendingCutsAfterWs.length = 0;
    } else {
      for (let k = 0; k < pendingTail.length; k += 1) {
        out.push(pendingTail[k]);
      }
      pendingTail.length = 0;
      pendingCutsBeforeWs.length = 0;
      pendingCrWithoutWs = false;
    }
    out.push(raw.slice(runStart, i));
  }

  for (let k = 0; k < pendingCutsBeforeWs.length; k += 1) {
    out.push(pendingCutsBeforeWs[k]);
  }
  for (let k = 0; k < pendingCutsAfterWs.length; k += 1) {
    out.push(pendingCutsAfterWs[k]);
  }
  return out.join('');
}

const ZH_TRUNC_QUOTE_PAIRS = Object.freeze([
  ['\u201c', '\u201d'],
  ['\u2018', '\u2019'],
  ['\u300c', '\u300d'],
  ['\u300e', '\u300f'],
]);
const ESCAPED_QUOTE_DEPTH_RE = /(\\+)(["'])/g;

const PRIVACY_MARKER_REPLACEMENTS = Object.freeze([
  ['<USER_HOME>', 'C:/Users/user'],
  ['conversation://<redacted>', 'conversation://redacted-id'],
]);

function deAnglePrivacyMarkers(text) {
  return text
    .replace(/<USER_HOME>/g, 'C:/Users/user')
    .replace(/conversation:\/\/<redacted>/g, 'conversation://redacted-id');
}

function repairClippedPrivacyMarker(body, source) {
  if (!source || !body || body.length >= source.length || !source.startsWith(body)) {
    return body;
  }
  const cutIdx = body.length;
  for (const [marker, replacement] of PRIVACY_MARKER_REPLACEMENTS) {
    const maxK = Math.min(marker.length - 1, cutIdx);
    for (let k = 1; k <= maxK; k += 1) {
      if (source.startsWith(marker, cutIdx - k)) {
        return `${body.slice(0, cutIdx - k)}${replacement}`;
      }
    }
  }
  return body;
}

function buildTruncatedCheckViews(truncated, body, source = '') {
  const seen = new Set();
  const views = [];
  const add = (v) => {
    if (v && !seen.has(v)) {
      seen.add(v);
      views.push(v);
    }
  };

  add(truncated);

  const addQuoteViews = (targetBody) => {
    if (!targetBody) return;
    add(targetBody);

    const lastLine = targetBody.slice(targetBody.lastIndexOf('\n') + 1);
    const quoteScope = targetBody.includes('\n') ? targetBody : lastLine;
    const endsWithBackslash = targetBody.endsWith('\\');
    const endsWithBacktick = targetBody.endsWith('`');
    const trimmedEscBody = (endsWithBackslash || endsWithBacktick)
      ? targetBody.replace(/[\\`]+$/, '')
      : targetBody;

    if (quoteScope.includes('"')) {
      add(`${targetBody}"`);
      if (endsWithBackslash || endsWithBacktick) {
        add(`${targetBody.slice(0, -1)}"`);
        add(`${trimmedEscBody}"`);
      }
    }
    if (quoteScope.includes("'")) {
      add(`${targetBody}'`);
      if (endsWithBackslash || endsWithBacktick) {
        add(`${targetBody.slice(0, -1)}'`);
        add(`${trimmedEscBody}'`);
      }
    }
    if (quoteScope.includes('\\"')) {
      if (!endsWithBackslash) {
        add(`${targetBody}\\"`);
      }
      if (endsWithBackslash || endsWithBacktick) {
        add(`${trimmedEscBody}\\"`);
      }
    }
    if (quoteScope.includes("\\'")) {
      if (!endsWithBackslash) {
        add(`${targetBody}\\'`);
      }
      if (endsWithBackslash || endsWithBacktick) {
        add(`${trimmedEscBody}\\'`);
      }
    }
    if (quoteScope.includes('\\')) {
      ESCAPED_QUOTE_DEPTH_RE.lastIndex = 0;
      let m;
      while ((m = ESCAPED_QUOTE_DEPTH_RE.exec(quoteScope)) !== null) {
        add(`${trimmedEscBody}${m[1]}${m[2]}`);
      }
    }
    if (quoteScope.includes('`')) {
      add(`${targetBody}\``);
    }
    for (const [openQ, closeQ] of ZH_TRUNC_QUOTE_PAIRS) {
      if (quoteScope.includes(openQ)) {
        add(`${targetBody}${closeQ}`);
      }
    }
  };

  if (body) {
    addQuoteViews(body);
    const repairedBody = repairClippedPrivacyMarker(body, source);
    if (repairedBody !== body) {
      addQuoteViews(repairedBody);
    }
  }

  if (
    truncated.includes('<USER_HOME>')
    || truncated.includes('conversation://<redacted>')
    || (body && (body.includes('<USER_HOME>') || body.includes('conversation://<redacted>')))
  ) {
    const baseLen = views.length;
    for (let i = 0; i < baseLen; i += 1) {
      add(deAnglePrivacyMarkers(views[i]));
    }
  }

  return views;
}

function truncateAndVerifyText(source, redactedOrigin, maxChars) {
  if (!source) return '';

  if (source !== redactedOrigin) {
    if (source.includes(REDACTED_MARK_PREFIX) || source.includes(REDACTED_PRIVATE_KEY_TAG)) {
      return boundedPlaceholder(REDACTED_SENSITIVE_PLACEHOLDER, maxChars);
    }
    const preStatus = checkCredentialHits(findCredentials(source));
    if (preStatus === 'error') {
      return boundedPlaceholder(REDACTION_ERROR_TEXT, maxChars);
    }
    if (preStatus === 'fail-closed') {
      return boundedPlaceholder(REDACTED_SENSITIVE_PLACEHOLDER, maxChars);
    }
    if (source.includes('<USER_HOME>') || source.includes('conversation://<redacted>')) {
      const deAngledStatus = checkCredentialHits(findCredentials(deAnglePrivacyMarkers(source)));
      if (deAngledStatus === 'error') {
        return boundedPlaceholder(REDACTION_ERROR_TEXT, maxChars);
      }
      if (deAngledStatus === 'fail-closed') {
        return boundedPlaceholder(REDACTED_SENSITIVE_PLACEHOLDER, maxChars);
      }
    }
  }

  const truncated = truncateCodepoints(source, maxChars);
  if (truncated === source) {
    return truncated;
  }

  const body = truncated.endsWith('...') ? truncated.slice(0, -3) : truncated;
  const checkViews = buildTruncatedCheckViews(truncated, body, source);
  for (const view of checkViews) {
    const viewStatus = checkCredentialHits(findCredentials(view));
    if (viewStatus === 'error') {
      return boundedPlaceholder(REDACTION_ERROR_TEXT, maxChars);
    }
    if (viewStatus === 'fail-closed') {
      return boundedPlaceholder(REDACTED_SENSITIVE_PLACEHOLDER, maxChars);
    }
  }

  const finalTrunc = finalizeCleanAuditText(truncated);
  if (isFailClosedPlaceholder(finalTrunc)) {
    return boundedPlaceholder(finalTrunc, maxChars);
  }
  if (finalTrunc !== truncated) {
    if (Array.from(finalTrunc).length > maxChars) {
      return boundedPlaceholder(REDACTED_SENSITIVE_PLACEHOLDER, maxChars);
    }
    const finalBody = finalTrunc.endsWith('...') ? finalTrunc.slice(0, -3) : finalTrunc;
    const finalViews = buildTruncatedCheckViews(finalTrunc, finalBody, source);
    for (const view of finalViews) {
      const viewStatus = checkCredentialHits(findCredentials(view));
      if (viewStatus === 'error') {
        return boundedPlaceholder(REDACTION_ERROR_TEXT, maxChars);
      }
      if (viewStatus === 'fail-closed') {
        return boundedPlaceholder(REDACTED_SENSITIVE_PLACEHOLDER, maxChars);
      }
    }
    return finalTrunc;
  }
  return truncated;
}

function sanitizeAuditTextField(raw, { collapseWhitespace, maxChars, fallback = '' }) {
  if (typeof raw !== 'string' || !raw) return fallback;
  const redactedRaw = redactAuditText(raw);
  if (isFailClosedPlaceholder(redactedRaw)) {
    return boundedPlaceholder(redactedRaw, maxChars);
  }

  const normalized = normalizeWhitespaceText(redactedRaw, collapseWhitespace);
  if (normalized === redactedRaw) {
    if (!normalized) return fallback;
    return truncateAndVerifyText(normalized, redactedRaw, maxChars) || fallback;
  }

  const hasCtrlOrBidi = NON_WHITESPACE_CTRL_RE.test(raw) || BIDI_TEST_RE.test(raw);
  const normalizedRaw = hasCtrlOrBidi
    ? normalizeRawPreservingCuts(raw, collapseWhitespace)
    : normalizeWhitespaceText(raw, collapseWhitespace);
  const redactedNorm = redactAuditText(normalizedRaw);
  if (isFailClosedPlaceholder(redactedNorm)) {
    return boundedPlaceholder(redactedNorm, maxChars);
  }
  if (normalizeWhitespaceText(redactedNorm, collapseWhitespace) !== normalized) {
    return boundedPlaceholder(REDACTED_SENSITIVE_PLACEHOLDER, maxChars);
  }

  if (!normalized) return fallback;
  return truncateAndVerifyText(normalized, redactedRaw, maxChars) || fallback;
}

function sanitizeId(rawId) {
  return sanitizeSafeIdentifier(rawId, MAX_ID_CHARS);
}

function sanitizeRule(rawRule, { fallback = '' } = {}) {
  return sanitizeAuditTextField(rawRule, {
    collapseWhitespace: true,
    maxChars: MAX_RULE_CHARS,
    fallback,
  });
}

function sanitizeSessionId(rawSessionId) {
  return sanitizeSafeIdentifier(rawSessionId, MAX_SESSION_ID_CHARS);
}

function sanitizeTarget(rawTarget) {
  return sanitizeAuditTextField(rawTarget, {
    collapseWhitespace: true,
    maxChars: GUARD_LIMITS.maxTargetChars,
    fallback: '',
  });
}

function sanitizeReason(rawReason) {
  return sanitizeAuditTextField(rawReason, {
    collapseWhitespace: false,
    maxChars: GUARD_LIMITS.maxReasonChars,
    fallback: '',
  });
}

function normalizeAuditEntry(raw, { nowMs = Date.now(), strict = false } = {}) {
  if (!isPlainRecord(raw)) return null;

  const cleanId = sanitizeId(raw.id);
  if (strict && !cleanId) return null;
  const id = cleanId || randomUUID();

  const hasValidTs = typeof raw.ts === 'number' && Number.isFinite(raw.ts) && raw.ts >= 0;
  if (strict && !hasValidTs) return null;
  const ts = hasValidTs ? Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(raw.ts)) : nowMs;

  const rawHook = typeof raw.hook === 'string' ? raw.hook.trim() : '';
  const hasValidHook = GUARD_AUDIT_HOOKS.includes(rawHook);
  if (strict && !hasValidHook) return null;
  const hook = hasValidHook ? rawHook : 'pre-execute';

  const rawAction = typeof raw.action === 'string' ? raw.action.trim() : '';
  const hasValidAction = GUARD_AUDIT_ACTIONS.includes(rawAction);
  if (strict && !hasValidAction) return null;
  const action = hasValidAction ? rawAction : 'remind';

  const rule = sanitizeRule(raw.rule, { fallback: strict ? '' : 'unknown_rule' });
  if (strict && !rule) return null;

  const sessionId = sanitizeSessionId(typeof raw.sessionId === 'string' ? raw.sessionId : '');
  const target = sanitizeTarget(typeof raw.target === 'string' ? raw.target : '');
  const reason = sanitizeReason(typeof raw.reason === 'string' ? raw.reason : '');

  return {
    id,
    ts,
    hook,
    rule,
    action,
    sessionId,
    target,
    reason,
  };
}

function createDefaultSilenceState() {
  return { silentUntilMs: 0 };
}

/**
 * DSH `storageDomain` 守卫审计条目 Schema（鸭子类型，兼容 invalidRecords: 'backup-and-skip'）。
 */
export const GUARD_AUDIT_ENTRY_SCHEMA = createSchema((input) => {
  const normalized = normalizeAuditEntry(input, { strict: true });
  if (!normalized) {
    return {
      ok: false,
      error: 'auditEntry must be a plain object with valid id, ts, hook, rule, and action',
    };
  }
  return { ok: true, value: normalized };
}, 'tiangong guardAuditEntry');

/**
 * DSH `storageDomain` 守卫临时静默状态 Schema（严格拒绝 null，满足 defineDomain 哨兵不变量）。
 */
export const GUARD_SILENCE_STATE_SCHEMA = createSchema((input) => {
  if (!isPlainRecord(input)) {
    return { ok: false, error: 'guardSilenceState must be a non-null plain object' };
  }
  if (input.silentUntilMs === undefined) {
    return { ok: true, value: createDefaultSilenceState() };
  }
  if (
    typeof input.silentUntilMs !== 'number'
    || !Number.isFinite(input.silentUntilMs)
    || input.silentUntilMs < 0
  ) {
    return { ok: false, error: 'silentUntilMs must be a non-negative finite number' };
  }
  return {
    ok: true,
    value: {
      silentUntilMs: Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(input.silentUntilMs)),
    },
  };
}, 'tiangong guardSilenceState');

/**
 * DSH `ctx.storageDomain.open(GUARD_STORAGE_SPEC)` 冻结规范（独立于 `tiangong_dsh` 记忆/设置存储域）。
 */
export const GUARD_STORAGE_SPEC = Object.freeze({
  name: GUARD_STORAGE_DOMAIN_NAME,
  version: GUARD_STORAGE_DOMAIN_VERSION,
  layout: 'single',
  invalidRecords: 'backup-and-skip',
  tables: Object.freeze({
    [GUARD_STORAGE_TABLES.auditEntries]: Object.freeze({
      valueSchema: GUARD_AUDIT_ENTRY_SCHEMA,
    }),
  }),
  global: Object.freeze({
    schema: GUARD_SILENCE_STATE_SCHEMA,
    initial: createDefaultSilenceState(),
  }),
});

function normalizeGuardRuleKey(rule) {
  if (typeof rule !== 'string') return '';
  return stripControlAndBidi(
    rule
      .replace(ANSI_ESCAPE_RE, '')
      .replace(NON_WHITESPACE_CTRL_GLOBAL_RE, '')
      .replace(ZERO_WIDTH_CTRL_RE, ''),
  )
    .trim()
    .toLowerCase();
}

function buildRuleNfaTarget(pattern, exact) {
  const lower = String(pattern).toLowerCase();
  const charMask = new Map();
  for (let i = 0; i < lower.length; i += 1) {
    const ch = lower[i];
    const prev = charMask.get(ch) ?? 0n;
    charMask.set(ch, prev | (1n << BigInt(i)));
  }
  return Object.freeze({
    pattern: lower,
    exact,
    acceptBit: 1n << BigInt(lower.length),
    charMask,
  });
}

const NON_SILENCEABLE_NFA_TARGETS = Object.freeze((() => {
  const targets = [buildRuleNfaTarget('safety_fence', false)];
  const seen = new Set(['safety_fence']);
  for (const rawRule of NON_SILENCEABLE_GUARD_RULES) {
    const lower = String(rawRule || '').trim().toLowerCase();
    if (!lower || seen.has(lower) || lower.startsWith('safety_fence')) continue;
    seen.add(lower);
    targets.push(buildRuleNfaTarget(lower, true));
  }
  return targets;
})());

function isIgnoredRuleCode(code) {
  return (
    isBidiOrNulCode(code)
    || (code >= 0x200b && code <= 0x200d)
    || code === 0xfeff
    || (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d)
    || (code >= 0x7f && code <= 0x9f)
  );
}

function stepRuleNfaChar(state, ch, target) {
  if (state === 0n) return 0n;
  if (WHITESPACE_CHAR_RE.test(ch)) {
    let next = state & 1n;
    if (target.exact) {
      next |= (state & target.acceptBit);
    }
    return next;
  }
  const mask = target.charMask.get(ch) ?? 0n;
  return (state & mask) << 1n;
}

function hasFinalByteRuleBranch(token) {
  if (token.length < 3) return false;
  const c0 = token.charCodeAt(0);
  const lastCode = token.charCodeAt(token.length - 1);
  if (c0 === 0x9b) return lastCode >= 0x40 && lastCode <= 0x7e;
  if (c0 !== 0x1b) return false;
  const c1 = token.charCodeAt(1);
  if (c1 === 0x5b) return lastCode >= 0x40 && lastCode <= 0x7e;
  if (c1 === 0x20 || (c1 >= 0x21 && c1 <= 0x2f)) return lastCode >= 0x30 && lastCode <= 0x7e;
  return false;
}

function is7BitControlStringToken(token) {
  if (token.length < 2 || token.charCodeAt(0) !== 0x1b) return false;
  const c1 = token.charCodeAt(1);
  return c1 === 0x5d || c1 === 0x50 || c1 === 0x58 || c1 === 0x5e || c1 === 0x5f;
}

/**
 * 判断守卫规则是否属于不可静默的安全围栏红线（单趟 O(N) 稀疏前向 DP 位掩码 NFA，彻底抵御任意完整/未终结/中止 ANSI、APC/OSC 嵌套、裸 ESC、Bidi 与零宽混淆组合）。
 * @param {string} rule
 * @returns {boolean}
 */
export function isNonSilenceableGuardRule(rule) {
  if (typeof rule !== 'string' || !rule) return false;
  const targetCount = NON_SILENCEABLE_NFA_TARGETS.length;
  const dp = new Map();
  dp.set(0, NON_SILENCEABLE_NFA_TARGETS.map(() => 1n));

  const mergeInto = (pos, t, bits) => {
    if (bits === 0n) return;
    let bucket = dp.get(pos);
    if (!bucket) {
      bucket = new Array(targetCount).fill(0n);
      dp.set(pos, bucket);
    }
    bucket[t] |= bits;
  };

  for (let i = 0; i < rule.length; i += 1) {
    if (dp.size === 0) return false;
    const states = dp.get(i);
    if (!states) continue;
    dp.delete(i);

    const code = rule.charCodeAt(i);
    if (
      code === 0x1b
      || code === 0x9b
      || code === 0x9d
      || code === 0x90
      || code === 0x98
      || code === 0x9e
      || code === 0x9f
    ) {
      RULE_NFA_TOKEN_RE.lastIndex = i;
      const m = RULE_NFA_TOKEN_RE.exec(rule);
      if (m) {
        const tok = m[0];
        const nextPos = i + tok.length;
        const finalChar = hasFinalByteRuleBranch(tok) ? tok[tok.length - 1].toLowerCase() : '';
        const hasFeBranch = tok.length > 2 && is7BitControlStringToken(tok);
        for (let t = 0; t < targetCount; t += 1) {
          const st = states[t];
          if (st === 0n) continue;
          const target = NON_SILENCEABLE_NFA_TARGETS[t];
          // ① 整段按 ANSI（含未终结/中止 CSI 与控制串）跳过
          let jumpBits = st;
          // ② 若存在终结字节歧义分支，额外推进 1 步 finalChar
          if (finalChar) {
            const finalNext = stepRuleNfaChar(st, finalChar, target);
            if (!target.exact && (finalNext & target.acceptBit) !== 0n) {
              return true;
            }
            jumpBits |= finalNext;
          }
          mergeInto(nextPos, t, jumpBits);
          // ③ 7-bit 控制串（OSC/DCS/SOS/PM/APC）额外推进 2 字节 Fe 跳过分支（保 \x1b_safety_fence_fs 返 true）
          if (hasFeBranch) {
            mergeInto(i + 2, t, st);
          }
          // ④ 仅首字节按裸控制符忽略，由主循环在 i + 1 继续处理内嵌转义与正文字节（保 safety\x1b_\x1b\\fence_fs 返 true）
          mergeInto(i + 1, t, st);
        }
        continue;
      }
    }

    if (isIgnoredRuleCode(code)) {
      for (let t = 0; t < targetCount; t += 1) {
        const st = states[t];
        if (st !== 0n) {
          mergeInto(i + 1, t, st);
        }
      }
      continue;
    }

    const ch = rule[i].toLowerCase();
    for (let t = 0; t < targetCount; t += 1) {
      const st = states[t];
      if (st === 0n) continue;
      const target = NON_SILENCEABLE_NFA_TARGETS[t];
      const next = stepRuleNfaChar(st, ch, target);
      if (next === 0n) continue;
      if (!target.exact && (next & target.acceptBit) !== 0n) {
        return true;
      }
      mergeInto(i + 1, t, next);
    }
  }

  const endStates = dp.get(rule.length);
  if (!endStates) return false;
  for (let t = 0; t < targetCount; t += 1) {
    const target = NON_SILENCEABLE_NFA_TARGETS[t];
    if ((endStates[t] & target.acceptBit) !== 0n) {
      return true;
    }
  }
  return false;
}

function compareEntriesAsc(a, b) {
  if (a.entry.ts !== b.entry.ts) return a.entry.ts - b.entry.ts;
  return a.seq - b.seq;
}

async function deleteAuditKeysSafe(auditTable, keys) {
  if (!keys || keys.length === 0) return;
  if (typeof auditTable.deleteMany === 'function') {
    await auditTable.deleteMany(keys);
    return;
  }
  for (const key of keys) {
    await auditTable.delete(key);
  }
}

async function closeDomainSafely(opened, logger) {
  if (!opened || !opened.ownDomain || typeof opened.domain?.close !== 'function') return;
  try {
    await opened.domain.close();
  } catch (err) {
    logger?.warn?.(`[tiangong-guards-audit] domain close failed: ${err?.message ?? err}`);
  }
}

/**
 * 创建同步可挂载的守卫审计与临时静默 Store 控制器。
 * @param {object} ctx - DSH Host Cordis Context（可为空或无 storageDomain，自动回退 JSON/内存）
 * @param {{ dshHome?: string, fallbackFilePath?: string, memoryOnly?: boolean, forceJsonFallback?: boolean, logger?: object, now?: () => number }} [options]
 */
export function createGuardAuditStore(ctx, options = {}) {
  const safeOpts = isPlainRecord(options) ? options : {};
  const logger = safeOpts.logger ?? (typeof ctx?.logger === 'function' ? ctx.logger('tiangong-guards-audit') : ctx?.logger);
  const nowFn = typeof safeOpts.now === 'function' ? safeOpts.now : () => Date.now();
  const maxEntries = GUARD_LIMITS.maxAuditEntries;

  const memoryEntries = [];
  const memoryIds = new Set();
  const persistedOrder = new Map();
  let nextSeq = 0;
  let silentUntilMs = 0;

  let activeDomain = null;
  let activeBackend = 'initializing';
  let disposed = false;
  let disposePromise = null;
  let writeChain = Promise.resolve();

  const readyPromise = openStoreDomain(ctx, GUARD_STORAGE_SPEC, {
    ...safeOpts, logger, dshHome: resolveDshHome(safeOpts),
  }, 'guards-audit.json')
    .then(async (opened) => {
      if (disposed) {
        await closeDomainSafely(opened, logger);
        return null;
      }

      try {
        const rawGlobal = opened.domain.global.get();
        silentUntilMs = GUARD_SILENCE_STATE_SCHEMA.parse(rawGlobal).silentUntilMs;
        const auditTable = opened.domain.table(GUARD_STORAGE_TABLES.auditEntries);
        // 预就绪写入的序号为正数，历史同毫秒条目始终排在它们前面。
        let seq = -Number.MAX_SAFE_INTEGER;
        for (const [key, raw] of auditTable.entries()) {
          if (FORBIDDEN_KEYS.has(key) || memoryIds.has(key)) continue;
          const parsed = GUARD_AUDIT_ENTRY_SCHEMA.safeParse({ id: key, ...raw });
          if (parsed.success && parsed.data.id === key) {
            memoryEntries.push({ entry: parsed.data, seq: ++seq, persisted: true });
            memoryIds.add(key);
            persistedOrder.set(key, seq);
          }
        }
        memoryEntries.sort(compareEntriesAsc);
        trimMemory();
        if (!opened.domain.readOnly) await trimPersisted(auditTable);
      } catch {
        logger?.warn?.('[tiangong-guards-audit] failed to load or trim initial audit state.');
      }

      activeBackend = opened.backend;
      activeDomain = opened;
      return opened;
    })
    .catch((err) => {
      logger?.warn?.(`[tiangong-guards-audit] initialization failed: ${err?.message ?? err}`);
      return null;
    });

  function trimMemory() {
    if (memoryEntries.length > maxEntries) {
      const dropped = memoryEntries.splice(0, memoryEntries.length - maxEntries);
      for (const { entry } of dropped) memoryIds.delete(entry.id);
    }
  }

  // 内存环包含未落盘的临时项，不能用它来决定删哪些持久记录。
  async function trimPersisted(table) {
    if (table.size <= maxEntries) return;
    const rows = [...table.entries()];
    if (rows.length <= maxEntries) return;
    rows.sort((a, b) => a[1].ts - b[1].ts || (persistedOrder.get(a[0]) ?? 0) - (persistedOrder.get(b[0]) ?? 0));
    const removed = rows.slice(0, rows.length - maxEntries).map(([key]) => key);
    await deleteAuditKeysSafe(table, removed);
    for (const id of removed) persistedOrder.delete(id);
  }

  const enqueuePersist = (task) => {
    const next = writeChain.then(async () => {
      const opened = activeDomain ?? (await readyPromise);
      if (!opened || opened.domain.readOnly) {
        const code = opened ? 'tiangong/store-read-only' : 'tiangong/store-unavailable';
        throw Object.assign(new Error('Guard audit store is not writable.'), { code });
      }
      return task(opened.domain);
    });
    writeChain = next.then(() => {}, () => {});
    return next;
  };

  const getSilenceStatus = () => {
    if (disposed) {
      return { active: false, untilMs: 0, remainingMs: 0 };
    }
    const currentNow = safeNowMs(nowFn);
    if (!Number.isFinite(silentUntilMs) || silentUntilMs <= 0 || currentNow >= silentUntilMs) {
      return { active: false, untilMs: 0, remainingMs: 0 };
    }
    return {
      active: true,
      untilMs: silentUntilMs,
      remainingMs: silentUntilMs - currentNow,
    };
  };

  const isRuleSilenced = (rule) => {
    if (disposed || typeof rule !== 'string') return false;
    if (
      NON_WHITESPACE_CTRL_RE.test(rule.replace(SGR_ONLY_RE, ''))
      || BIDI_TEST_RE.test(rule)
      || ZERO_WIDTH_TEST_RE.test(rule)
    ) {
      return false;
    }
    const normalized = normalizeGuardRuleKey(rule);
    if (!normalized || isNonSilenceableGuardRule(rule)) return false;
    return getSilenceStatus().active;
  };

  return {
    get backend() {
      return activeBackend;
    },
    get readOnly() {
      return activeDomain?.domain.readOnly ?? !activeDomain;
    },

    async ready() {
      if (disposed) {
        const err = new Error('Guard audit store is disposed.');
        err.code = 'tiangong/store-closed';
        throw err;
      }
      const opened = await readyPromise;
      if (!opened || disposed) {
        const err = new Error('Guard audit store is unavailable.');
        err.code = 'tiangong/store-unavailable';
        throw err;
      }
      return this;
    },

    record(entry) {
      const normalized = normalizeAuditEntry(entry, {
        nowMs: safeNowMs(nowFn),
        strict: false,
      });
      if (!normalized) return Promise.resolve(null);
      if (disposed) return Promise.resolve({ ...normalized, persisted: false });

      if (memoryIds.has(normalized.id)) {
        const existingIdx = memoryEntries.findIndex((item) => item.entry.id === normalized.id);
        if (existingIdx >= 0) memoryEntries.splice(existingIdx, 1);
      }

      const seq = ++nextSeq;
      const item = { entry: normalized, seq, persisted: false };
      if (memoryEntries.length === 0 || normalized.ts >= memoryEntries[memoryEntries.length - 1].entry.ts) {
        memoryEntries.push(item);
      } else {
        memoryEntries.push(item);
        memoryEntries.sort(compareEntriesAsc);
      }
      memoryIds.add(normalized.id);

      trimMemory();
      const resultClone = structuredClone(normalized);
      return enqueuePersist(async (domain) => {
        const auditTable = domain.table(GUARD_STORAGE_TABLES.auditEntries);
        await auditTable.put(normalized.id, normalized);
        persistedOrder.set(normalized.id, seq);
        item.persisted = activeBackend !== 'memory';
        await trimPersisted(auditTable);
        return resultClone;
      }).catch(() => {
        // 记录故障不影响工具安全决策。明确标注未落盘项，不把它们混入后续持久写入。
        logger?.warn?.('[tiangong-guards-audit] failed to persist or trim audit entries.');
        return { ...resultClone, persisted: item.persisted };
      });
    },

    list(filter = {}) {
      if (disposed) {
        return {
          entries: [],
          total: 0,
          silence: { active: false, untilMs: 0, remainingMs: 0 },
        };
      }
      const opts = isPlainRecord(filter) ? filter : {};
      const ruleFilter = typeof opts.rule === 'string' && opts.rule.trim() ? opts.rule.trim() : '';
      const actionFilter = typeof opts.action === 'string' && opts.action.trim() ? opts.action.trim() : '';
      const hookFilter = typeof opts.hook === 'string' && opts.hook.trim() ? opts.hook.trim() : '';
      const queryFilter = typeof opts.query === 'string'
        ? stripControlAndBidi(opts.query).trim().toLowerCase()
        : '';

      let effectiveLimit = maxEntries;
      if (
        opts.limit !== undefined
        && opts.limit !== null
        && (typeof opts.limit === 'number' || (typeof opts.limit === 'string' && opts.limit.trim() !== ''))
      ) {
        const parsedLimit = Number(opts.limit);
        if (Number.isFinite(parsedLimit) && parsedLimit >= 0) {
          effectiveLimit = Math.min(maxEntries, Math.trunc(parsedLimit));
        }
      }

      const matched = [];
      for (let i = memoryEntries.length - 1; i >= 0; i -= 1) {
        const entry = memoryEntries[i].entry;
        if (ruleFilter && entry.rule !== ruleFilter) continue;
        if (actionFilter && entry.action !== actionFilter) continue;
        if (hookFilter && entry.hook !== hookFilter) continue;
        if (queryFilter) {
          const haystack = `${entry.rule}\n${entry.action}\n${entry.hook}\n${entry.sessionId}\n${entry.target}\n${entry.reason}`.toLowerCase();
          if (!haystack.includes(queryFilter)) continue;
        }
        matched.push(memoryEntries[i]);
      }

      return {
        entries: matched.slice(0, effectiveLimit).map(({ entry, persisted }) => ({ ...entry, persisted })),
        total: matched.length,
        silence: getSilenceStatus(),
      };
    },

    async clear() {
      if (disposed) {
        const err = new Error('Guard audit store is disposed.');
        err.code = 'tiangong/store-closed';
        throw err;
      }
      const throughSeq = nextSeq;
      return enqueuePersist(async (domain) => {
        const auditTable = domain.table(GUARD_STORAGE_TABLES.auditEntries);
        const keys = [...auditTable.keys()];
        await deleteAuditKeysSafe(auditTable, keys);
        for (const key of keys) persistedOrder.delete(key);
        const clearedIds = new Set(keys);
        // 只删除此次请求之前的缓存，保留清空排队期间收到的新记录（含同 ID 重写）。
        for (let i = memoryEntries.length - 1; i >= 0; i--) {
          const { entry, seq } = memoryEntries[i];
          if (seq > throughSeq) continue;
          clearedIds.add(entry.id);
          memoryEntries.splice(i, 1);
          memoryIds.delete(entry.id);
        }
        return { cleared: clearedIds.size };
      });
    },

    getSilenceStatus,

    async setSilence(optionsArg = {}) {
      if (disposed) {
        const err = new Error('Guard audit store is disposed.');
        err.code = 'tiangong/store-closed';
        throw err;
      }
      if (optionsArg !== undefined && !isPlainRecord(optionsArg)) {
        const err = new Error('setSilence options must be a plain object.');
        err.code = 'tiangong/invalid-argument';
        throw err;
      }
      const opts = optionsArg ?? {};

      let nextUntilMs = 0;
      if (opts.clear === true) {
        nextUntilMs = 0;
      } else {
        const durationMs = opts.durationMs === undefined ? GUARD_LIMITS.defaultSilenceMs : opts.durationMs;
        if (
          !Number.isSafeInteger(durationMs)
          || durationMs < 0
          || durationMs > GUARD_LIMITS.maxSilenceMs
        ) {
          const err = new Error(
            `durationMs must be a finite non-negative integer <= ${GUARD_LIMITS.maxSilenceMs}.`,
          );
          err.code = 'tiangong/invalid-argument';
          throw err;
        }
        if (durationMs === 0) {
          nextUntilMs = 0;
        } else {
          nextUntilMs = Math.min(Number.MAX_SAFE_INTEGER, safeNowMs(nowFn) + durationMs);
        }
      }

      return enqueuePersist(async (domain) => {
        await domain.global.set({ silentUntilMs: nextUntilMs });
        silentUntilMs = nextUntilMs;
        return getSilenceStatus();
      });
    },

    isRuleSilenced,

    dispose() {
      if (disposePromise) return disposePromise;
      disposed = true;
      disposePromise = (async () => {
        const opened = activeDomain ?? (await readyPromise);
        activeDomain = null;
        if (opened) {
          await writeChain;
          await closeDomainSafely(opened, logger);
        }
        memoryEntries.length = 0;
        memoryIds.clear();
        persistedOrder.clear();
        silentUntilMs = 0;
      })();
      return disposePromise;
    },
  };
}
