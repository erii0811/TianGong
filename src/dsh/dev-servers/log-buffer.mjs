/**
 * 天工 DSH P4 开发服务器有界日志环形缓冲与本地 URL 提取器
 * - 零第三方依赖
 * - 严格流式切行：跨 chunk 的单行先拼接再整体经 redactTextForOutput 脱敏（保留 Bidi 切点感知）
 * - 支持 maxLines 与 maxBytes 双重上界淘汰、流式 flush 与查询过滤
 */

import { StringDecoder } from 'node:string_decoder';
import {
  findCredentialsWithBidiCuts,
  redactTextForOutput,
  stripControlAndBidi,
} from '../memory/types.mjs';
import { isLoopbackHost, isValidPort } from './ports.mjs';

const DEFAULT_MAX_LINES = 500;
const DEFAULT_MAX_BYTES = 262144; // 256 KiB
const MAX_PENDING_LINE_CHARS = 16384;

// 匹配 ANSI CSI / OSC / 字符集控制序列，替换为 Bidi 切点字符（\u200E）以保留 redactTextForOutput 的粘连/拆分识别边界
const ANSI_ESCAPE_RE = /(?:\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\([A-Za-z0-9]|[@-Z\\-_])|\u009b[0-9;?]*[ -/]*[@-~])/g;
const ANSI_CUT_MARKER = '\u200E';
const LOCAL_URL_CANDIDATE_RE = /https?:\/\/(?:\[[0-9a-f:.]+\]|localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0\.0\.0\.0)(?::\d{1,5})?(?:[^\s"'`<>)\]]*)?/gi;

function replaceAnsiWithCutMarker(text) {
  return String(text ?? '').replace(ANSI_ESCAPE_RE, ANSI_CUT_MARKER);
}

function normalizeCandidateUrl(rawCandidate) {
  let candidate = String(rawCandidate || '').replace(/[.,;:!?)\]]+$/, '');
  if (!candidate || candidate.includes('[已脱敏')) return null;
  if (findCredentialsWithBidiCuts(candidate).length > 0) return null;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;

  const hostLower = parsed.hostname.toLowerCase();
  if (hostLower === '0.0.0.0') {
    parsed.hostname = '127.0.0.1';
  } else if (hostLower === '[::]' || hostLower === '::') {
    parsed.hostname = '[::1]';
  }

  if (!isLoopbackHost(parsed.hostname)) return null;
  if (parsed.port && !isValidPort(Number(parsed.port))) return null;
  return parsed.toString();
}

/**
 * 从开发服务器输出文本中提取首个安全的本地 loopback URL（保留 ANSI/Bidi 切点先脱敏再提取，拒绝带凭据或外部主机 URL）。
 */
export function extractLocalUrl(text) {
  if (typeof text !== 'string' || !text) return null;
  const safeText = redactTextForOutput(replaceAnsiWithCutMarker(text));
  if (!safeText) return null;
  LOCAL_URL_CANDIDATE_RE.lastIndex = 0;
  let match;
  while ((match = LOCAL_URL_CANDIDATE_RE.exec(safeText)) !== null) {
    const normalized = normalizeCandidateUrl(match[0]);
    if (normalized) return normalized;
  }
  return null;
}

function clampTextToMaxBytes(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffix = '…[truncated]';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  if (maxBytes <= suffixBytes) {
    return Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8');
  }
  const budget = maxBytes - suffixBytes;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (used + chBytes > budget) break;
    out += ch;
    used += chBytes;
  }
  return out + suffix;
}

function normalizeStreamName(stream) {
  const s = typeof stream === 'string' ? stream.trim().toLowerCase() : '';
  if (s === 'stderr' || s === 'stdout' || s === 'system') return s;
  return s || 'stdout';
}

/**
 * 创建有界环形日志缓冲区。
 */
export function createLogBuffer({ maxLines = DEFAULT_MAX_LINES, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  const lineLimit = Number.isInteger(maxLines) && maxLines > 0
    ? maxLines
    : (Number.isFinite(Number(maxLines)) && Number(maxLines) >= 1 ? Math.trunc(Number(maxLines)) : DEFAULT_MAX_LINES);
  const byteLimit = Number.isInteger(maxBytes) && maxBytes > 0
    ? maxBytes
    : (Number.isFinite(Number(maxBytes)) && Number(maxBytes) >= 1 ? Math.trunc(Number(maxBytes)) : DEFAULT_MAX_BYTES);

  const entries = [];
  const decoders = new Map();
  const pendingByStream = new Map();
  let totalBytes = 0;
  let nextSeq = 1;

  const getDecoder = (streamName) => {
    let dec = decoders.get(streamName);
    if (!dec) {
      dec = new StringDecoder('utf8');
      decoders.set(streamName, dec);
    }
    return dec;
  };

  const evictToFit = () => {
    while (entries.length > lineLimit || (entries.length > 0 && totalBytes > byteLimit)) {
      const removed = entries.shift();
      totalBytes = Math.max(0, totalBytes - (removed?.bytes || 0));
    }
  };

  const formatRedactedLine = (rawLine) => {
    // 将 ANSI 序列替换为 Bidi 切点字符并直接送入 redactTextForOutput，保留切点感知防粘连/拆分绕过
    const cleanRaw = replaceAnsiWithCutMarker(String(rawLine ?? '').replace(/\r$/, ''));
    const redacted = redactTextForOutput(cleanRaw);
    return clampTextToMaxBytes(redacted, byteLimit);
  };

  const appendEntry = (streamName, rawLine) => {
    const safeText = formatRedactedLine(rawLine);
    const bytes = Buffer.byteLength(safeText, 'utf8');
    const entry = {
      seq: nextSeq,
      ts: new Date().toISOString(),
      stream: streamName,
      text: safeText,
      bytes,
    };
    nextSeq += 1;
    entries.push(entry);
    totalBytes += bytes;
    evictToFit();
    return {
      seq: entry.seq,
      ts: entry.ts,
      stream: entry.stream,
      text: entry.text,
    };
  };

  const push = (stream, chunk) => {
    if (chunk === null || chunk === undefined) return [];
    const streamName = normalizeStreamName(stream);
    let text;
    if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) {
      text = getDecoder(streamName).write(Buffer.from(chunk));
    } else {
      text = String(chunk);
    }
    if (!text) return [];

    const combined = (pendingByStream.get(streamName) || '') + text;
    const parts = combined.split(/\r?\n/);
    const trailing = parts.pop() ?? '';
    const added = [];

    for (const part of parts) {
      added.push(appendEntry(streamName, part));
    }

    if (trailing.length > MAX_PENDING_LINE_CHARS) {
      let offset = 0;
      while (offset + MAX_PENDING_LINE_CHARS <= trailing.length) {
        added.push(appendEntry(streamName, trailing.slice(offset, offset + MAX_PENDING_LINE_CHARS)));
        offset += MAX_PENDING_LINE_CHARS;
      }
      pendingByStream.set(streamName, trailing.slice(offset));
    } else if (trailing) {
      pendingByStream.set(streamName, trailing);
    } else {
      pendingByStream.delete(streamName);
    }

    return added;
  };

  const flush = (stream) => {
    const targets = stream !== undefined
      ? [normalizeStreamName(stream)]
      : [...new Set([...pendingByStream.keys(), ...decoders.keys()])];
    const flushed = [];
    for (const streamName of targets) {
      const dec = decoders.get(streamName);
      const tailBytes = dec ? dec.end() : '';
      const remainder = (pendingByStream.get(streamName) || '') + tailBytes;
      pendingByStream.delete(streamName);
      decoders.delete(streamName);
      if (remainder) {
        const parts = remainder.split(/\r?\n/);
        for (const part of parts) {
          if (part.length > 0) {
            flushed.push(appendEntry(streamName, part));
          }
        }
      }
    }
    return flushed;
  };

  const buildSnapshotEntries = () => {
    const snapshot = entries.map((e) => ({
      seq: e.seq,
      ts: e.ts,
      stream: e.stream,
      text: e.text,
      bytes: e.bytes,
    }));
    let tentativeSeq = nextSeq;
    for (const [streamName, pending] of pendingByStream.entries()) {
      if (!pending) continue;
      const safeText = formatRedactedLine(pending);
      snapshot.push({
        seq: tentativeSeq,
        ts: new Date().toISOString(),
        stream: streamName,
        text: safeText,
        bytes: Buffer.byteLength(safeText, 'utf8'),
      });
      tentativeSeq += 1;
    }
    if (snapshot.length > lineLimit) {
      snapshot.splice(0, snapshot.length - lineLimit);
    }
    let snapBytes = 0;
    for (const item of snapshot) snapBytes += item.bytes;
    while (snapshot.length > 1 && snapBytes > byteLimit) {
      const removed = snapshot.shift();
      snapBytes -= removed?.bytes || 0;
    }
    return snapshot;
  };

  const query = ({ tail = 100, query: searchText = '' } = {}) => {
    const allEntries = buildSnapshotEntries();
    const totalLines = allEntries.length;
    let totalSnapshotBytes = 0;
    for (const item of allEntries) {
      totalSnapshotBytes += item.bytes;
    }

    const cleanSearch = stripControlAndBidi(String(searchText ?? '')).trim().toLowerCase();
    const filtered = cleanSearch
      ? allEntries.filter((item) => item.text.toLowerCase().includes(cleanSearch))
      : allEntries;

    let sliceCount;
    if (tail === 0) {
      sliceCount = 0;
    } else if (Number.isFinite(Number(tail)) && Number(tail) > 0) {
      sliceCount = Math.min(lineLimit, Math.trunc(Number(tail)));
    } else {
      sliceCount = Math.min(lineLimit, 100);
    }

    const sliced = sliceCount === 0
      ? []
      : filtered.slice(-sliceCount);

    return {
      totalLines,
      totalBytes: totalSnapshotBytes,
      lines: sliced.map(({ seq, ts, stream, text }) => ({ seq, ts, stream, text })),
    };
  };

  const clear = () => {
    entries.length = 0;
    pendingByStream.clear();
    decoders.clear();
    totalBytes = 0;
  };

  return {
    push,
    flush,
    query,
    clear,
    get size() {
      let pendingCount = 0;
      for (const v of pendingByStream.values()) {
        if (v) pendingCount += 1;
      }
      return Math.min(lineLimit, entries.length + pendingCount);
    },
    get bytes() {
      return totalBytes;
    },
  };
}
