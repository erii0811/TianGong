/**
 * 开发服务器日志环形缓冲区与本机预览 URL 提取工具
 * - 零第三方依赖，复用核心凭据规则
 * - 支持 ANSI 转义清洗、\r\n / \n 拆行、\r 进度条覆盖、超长截断与环形淘汰
 */

import { sanitizeTerminalText } from '../../core/cli-contract.mjs';
import { redactCredentialText, REDACTED_MARK_PREFIX } from '../../core/privacy-redact.mjs';

const MAX_LINE_LENGTH = 4096;
const MAX_PENDING_LENGTH = 256 * 1024;
const TRUNCATE_SUFFIX = '…[truncated]';
const DEFAULT_MAX_LINES = 1000;

const ANSI_OSC_REGEX = /\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g;
const ANSI_CSI_REGEX = /[\u001B\u009B][[\]()#;?]*(?:(?:\d{1,4}(?:;\d{0,4})*)?[0-9A-PR-TZcf-nq-uy=><~])/g;
const ANSI_SINGLE_REGEX = /\u001B(?:[@-Z\\-_]|[()#][A-Za-z0-9])/g;

const LOCAL_URL_REGEX = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):(\d{2,5})(\/[^\s'"<>]*)?/gi;

/**
 * 清洗文本中的 ANSI 控制与配色转义序列
 */
function replaceAnsi(text, separator) {
  const raw = String(text ?? '');
  if (!raw.includes('\u001B') && !raw.includes('\u009B')) {
    return raw;
  }
  return raw
    .replace(ANSI_OSC_REGEX, separator)
    .replace(ANSI_CSI_REGEX, separator)
    .replace(ANSI_SINGLE_REGEX, separator);
}

export function stripAnsi(text) {
  return replaceAnsi(text, '');
}

/**
 * 从日志行中提取本机预览 URL，并将 0.0.0.0 / [::] 归一化为 localhost
 */
export function extractLocalUrl(line) {
  const clean = stripAnsi(line);
  if (!clean) return null;
  LOCAL_URL_REGEX.lastIndex = 0;
  for (const match of clean.matchAll(LOCAL_URL_REGEX)) {
    // 脱敏占位与不完整 URL 都不能变成可打开的预览链接。
    if (match[0].includes(REDACTED_MARK_PREFIX) || match[0].includes(TRUNCATE_SUFFIX)) continue;
    const port = Number.parseInt(match[1], 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    let url = match[0];
    if (match[2]) {
      // 剥离路径末尾误带入的常见成对标点（不影响根路径 /）
      const trimmed = url.replace(/[.,;!?\])]+$/, '');
      if (trimmed.length >= url.indexOf(':') + 2) {
        url = trimmed;
      }
    }
    url = url.replace(/^(https?:\/\/)(?:0\.0\.0\.0|\[::\])(?=:)/i, '$1localhost');
    return { url, port };
  }
  return null;
}

function truncateLine(text) {
  if (text.length <= MAX_LINE_LENGTH) return text;
  return `${text.slice(0, MAX_LINE_LENGTH)}${TRUNCATE_SUFFIX}`;
}

function resolveCarriageReturn(segment) {
  if (!segment.includes('\r')) return segment;
  const parts = segment.split('\r');
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i].length > 0) return parts[i];
  }
  return '';
}

// 控制符既可能分隔令牌和后缀，也可能插在令牌内部。原行、去配色和终端文本的边界
// 不一定相同。若转换前已有命中，隐藏整行，避免把不同坐标的匹配区间用到另一份文本上。
function containsSecret(text, filter) {
  return redactCredentialText(text) !== text || Boolean(filter && filter(text) !== text);
}

/**
 * 创建开发服务器单实例日志环形缓冲区
 * 注：sinceSeq 为起始游标（返回 seq >= sinceSeq 的条目），与 stats()/getLogs() 返回的 nextSeq 严格衔接
 */
export function createLogBuffer(maxLines = DEFAULT_MAX_LINES) {
  let limit = Number.isFinite(Number(maxLines)) && Number(maxLines) >= 1
    ? Math.floor(Number(maxLines))
    : DEFAULT_MAX_LINES;

  const entries = [];
  const streams = new Map();
  let nextSeq = 1;
  let stderrCount = 0;
  let lastErrorLine = '';

  function appendEntry(stream, text) {
    const cleanText = truncateLine(text);
    const entry = {
      seq: nextSeq++,
      ts: Date.now(),
      stream,
      text: cleanText
    };
    entries.push(entry);
    if (entries.length > limit) {
      entries.splice(0, entries.length - limit);
    }
    if (stream === 'stderr') {
      stderrCount += 1;
      if (cleanText.trim().length > 0) {
        lastErrorLine = cleanText;
      }
    }
    return { ...entry };
  }

  // 独立维护 stdout/stderr 的未完行。既不送出半截令牌，也不让无换行输出无限占用内存。
  function push(stream, chunkText, filter) {
    const key = stream === 'stderr' || stream === 'system' ? stream : 'stdout';
    const raw = String(chunkText ?? '');
    if (!raw) return [];
    const state = streams.get(key) || { pending: '', overflow: false, privateKey: false };
    streams.set(key, state);
    const touched = [];
    let start = 0;
    while (start < raw.length) {
      const end = raw.indexOf('\n', start);
      const length = (end === -1 ? raw.length : end) - start;
      if (state.pending.length + length > MAX_PENDING_LENGTH) {
        state.pending = '';
        state.overflow = true;
      } else if (!state.overflow) {
        state.pending += raw.slice(start, start + length);
      }
      if (end === -1) break;
      start = end + 1;
      const original = state.overflow ? '[已脱敏:日志行过长]' : state.pending.replace(/\r$/, '');
      const plain = stripAnsi(original);
      let line = sanitizeTerminalText(resolveCarriageReturn(plain), { singleLine: false });
      state.pending = '';
      state.overflow = false;
      // PEM 的边界可能分属多个数据块或多行。只记录是否处于块内，不缓存密钥正文。
      const joined = plain.includes('\r') ? sanitizeTerminalText(plain.replaceAll('\r', ''), { singleLine: false }) : line;
      if (state.privateKey || /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/i.test(joined)) {
        state.privateKey = !/-----END (?:[A-Z]+ )?PRIVATE KEY-----/i.test(joined);
        line = '[已脱敏:私钥]';
      } else if ((original !== plain && (containsSecret(original, filter) || containsSecret(replaceAnsi(original, ' '), filter))) ||
                 (plain !== line && containsSecret(plain, filter)) ||
                 (joined !== line && containsSecret(joined, filter))) {
        line = '[已脱敏:凭据]';
      } else {
        if (filter) line = filter(line);
        line = redactCredentialText(line);
      }
      touched.push(appendEntry(key, line));
    }
    return touched;
  }

  function flush(stream, filter) {
    const state = streams.get(stream);
    const touched = state?.pending || state?.overflow ? push(stream, '\n', filter) : [];
    streams.delete(stream);
    return touched;
  }

  // 无换行的就绪提示仍可触发探针。只返回布尔值，不向日志或事件发布残行。
  function pendingMatches(stream, pattern) {
    const state = streams.get(stream);
    return Boolean(state?.pending && !state.privateKey && pattern.test(
      truncateLine(resolveCarriageReturn(stripAnsi(state.pending)))
    ));
  }

  function isNumericOption(val) {
    return (
      val !== undefined &&
      val !== null &&
      val !== '' &&
      typeof val !== 'boolean' &&
      typeof val !== 'object' &&
      (typeof val !== 'string' || val.trim() !== '') &&
      Number.isFinite(Number(val))
    );
  }

  function query({ sinceSeq, tail, stream = 'all', grep } = {}) {
    let items = entries;

    if (isNumericOption(sinceSeq)) {
      const minSeq = Number(sinceSeq);
      if (minSeq > 0) {
        items = items.filter((entry) => entry.seq >= minSeq);
      }
    }

    if (stream && stream !== 'all') {
      items = items.filter((entry) => entry.stream === stream);
    }

    if (typeof grep === 'string' && grep.length > 0) {
      const needle = grep.toLowerCase();
      items = items.filter((entry) => entry.text.toLowerCase().includes(needle));
    }

    if (isNumericOption(tail)) {
      const count = Math.floor(Number(tail));
      if (count <= 0) return [];
      items = items.slice(-count);
    }

    return items.map((entry) => ({ ...entry }));
  }

  function setMaxLines(newMax) {
    if (!isNumericOption(newMax)) return limit;
    const parsed = Number(newMax);
    if (!Number.isInteger(parsed) || parsed < 1) return limit;
    limit = parsed;
    if (entries.length > limit) {
      entries.splice(0, entries.length - limit);
    }
    return limit;
  }

  function clear({ resetStreams = false } = {}) {
    entries.length = 0;
    if (resetStreams) streams.clear();
    else {
      // 用户在分块之间清空日志，丢弃这条未完行直至换行，保留 PEM 块的边界状态。
      for (const state of streams.values()) {
        if (state.pending) state.overflow = true;
        state.pending = '';
      }
    }
    stderrCount = 0;
    lastErrorLine = '';
  }

  function stats() {
    return {
      nextSeq,
      totalBuffered: entries.length,
      stderrCount,
      lastErrorLine
    };
  }

  return {
    push,
    flush,
    pendingMatches,
    query,
    clear,
    stats,
    setMaxLines
  };
}
