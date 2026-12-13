/**
 * 开发服务的配置检查和展示副本。实际启动仍只用校验过的原配置及本次 env。
 */
import {
  findCredentials, redactCredentials, redactCredentialsDeep,
  REDACTED_MARK_PREFIX, REDACTION_ERROR_LABEL, REDACTION_ERROR_TEXT
} from '../../core/privacy-redact.mjs';
import { sanitizeTerminalText } from '../../core/cli-contract.mjs';

// argv 自带参数边界，SQL 中的分号、单个参数中的引号和空格都不是命令分隔符。
// 识别用的拼接串按 UTF-16 等长替换这些分隔符，便于把命中区间投回原参数。它既不写盘也不执行。
function commandMatches(config) {
  let text = String(config.runtimeExecutable || '').split(/[\\/]/).pop();
  const parts = [];
  for (const arg of config.runtimeArgs) {
    const value = String(arg);
    const start = text.length + 1;
    text += ' ' + value.replace(/[\s;|&"'\x60]/g, '+');
    parts.push({ start, end: text.length, value });
  }
  const spans = findCredentials(text);
  const matches = [];
  let index = 0;
  for (const span of spans) {
    while (index < parts.length && parts[index].end <= span.start) index++;
    const part = parts[index];
    if (!part || span.start < part.start || span.end > part.end || span.id === 'redaction_error') {
      return { failed: true, matches: [] };
    }
    const start = span.start - part.start;
    const end = span.end - part.start;
    matches.push({ start, end, index, label: span.label, literal: part.value.slice(start, end) });
  }
  return { matches };
}

function checkArguments(item, preserveArguments, result, labels) {
  const { matches, failed } = commandMatches(item);
  if (failed || (preserveArguments && matches.some((m) => typeof item.runtimeArgs[m.index] !== 'string'))) {
    item.runtimeArgs = [REDACTION_ERROR_TEXT];
    result.count++;
    result.failed = true;
    labels.add(REDACTION_ERROR_LABEL);
    return;
  }
  result.count += matches.length;
  for (const m of matches) labels.add(m.label);
  if (!matches.length) return;
  if (!preserveArguments) {
    item.runtimeArgs = ['[已脱敏:启动参数]'];
    return;
  }
  // 清洗备份副本时只替换命中区间，反向写入保证多个命中的下标仍指向原值。
  for (const { start, end, index, label } of matches.reverse()) {
    const arg = item.runtimeArgs[index];
    item.runtimeArgs[index] = arg.slice(0, start) + '[已脱敏:' + label + ']' + arg.slice(end);
  }
}

/**
 * 与 redactCredentialsDeep 相同的返回契约。只修改副本，覆盖嵌套的启动参数和终端控制码。
 * preserveArguments 供存量备份检查，无法安全映射回原参数时返回 failed，调用方必须保留原件。
 */
export function inspectServerPayload(value, { preserveArguments = false } = {}) {
  const result = redactCredentialsDeep(value);
  const labels = new Set(result.labels);
  try {
    const pending = [result];
    while (pending.length) {
      const item = pending.pop();
      if (Array.isArray(item.runtimeArgs) && item.runtimeArgs.length) {
        checkArguments(item, preserveArguments, result, labels);
      }
      for (const [key, field] of Object.entries(item)) {
        if (field && typeof field === 'object') pending.push(field);
        if (typeof field !== 'string') continue;
        const visible = sanitizeTerminalText(field.replaceAll('\r', ''), { singleLine: false });
        if (visible === field) continue;
        // 原文识别可能只覆盖控制码前的半个令牌。不能定位控制码两侧的完整区间时，展示整段隐藏。
        const checked = redactCredentials(visible);
        if (!checked.count && !visible.includes(REDACTED_MARK_PREFIX)) continue;
        result.count++;
        if (preserveArguments || checked.failed) result.failed = true;
        labels.add(checked.labels[0] || '凭据');
        item[key] = '[已脱敏:凭据]';
      }
    }
    result.labels = [...labels];
    return result;
  } catch {
    return { value: REDACTION_ERROR_TEXT, count: 1, labels: [REDACTION_ERROR_LABEL], failed: true };
  }
}

export function assertSafeServerInput(value, message) {
  const res = inspectServerPayload(value);
  if (!res.failed && !res.count && !JSON.stringify(res.value)?.includes(REDACTED_MARK_PREFIX)) return;
  const error = new Error(message || '开发服务器配置含疑似凭据、脱敏占位或无法完整检查，未写入。请先手动移除明文，启动时可通过 env 临时传入。');
  error.code = 'SENSITIVE_SERVER_CONFIG';
  throw error;
}

// 子进程可能单独打印口令值，丢失原先能识别它的键名或命令名。仅在本次流的生命周期内
// 保留命中的字面量，不写入日志、配置或实例快照。
export function createServerLogFilter(config, env) {
  const literals = new Set();
  const checked = redactCredentialsDeep(env);
  const { matches, failed } = commandMatches(config);
  if (checked.failed || failed) return () => REDACTION_ERROR_TEXT;
  for (const [key, value] of Object.entries(env)) {
    if (value && value !== checked.value[key]) {
      for (const part of value.split(/[\r\n]/)) if (part) literals.add(part);
      for (const span of findCredentials(value)) literals.add(value.slice(span.start, span.end));
    }
  }
  for (const match of matches) literals.add(match.literal);
  for (const part of [...literals]) {
    const clean = sanitizeTerminalText(part, { singleLine: false });
    if (clean) literals.add(clean);
  }
  literals.delete('');
  return (line) => {
    // 同一原文上合并区间。先替换内层令牌会丢掉整值匹配，反过来也可能截断别的凭据。
    const spans = [];
    for (const literal of literals) {
      for (let pos = line.indexOf(literal); pos !== -1; pos = line.indexOf(literal, pos + 1)) {
        if (spans.length >= 4096) return REDACTION_ERROR_TEXT;
        spans.push({ start: pos, end: pos + literal.length });
      }
    }
    if (!spans.length) return line;
    for (const span of findCredentials(line)) spans.push(span);
    spans.sort((a, b) => a.start - b.start);
    let cursor = 0;
    let out = '';
    for (let i = 0; i < spans.length; i++) {
      const { start, label } = spans[i];
      let end = spans[i].end;
      while (i + 1 < spans.length && spans[i + 1].start < end) {
        end = Math.max(end, spans[++i].end);
      }
      out += line.slice(cursor, start) + REDACTED_MARK_PREFIX + ':' + (label || '启动凭据') + ']';
      cursor = end;
    }
    return out + line.slice(cursor);
  };
}
