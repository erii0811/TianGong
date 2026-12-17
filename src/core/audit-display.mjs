/** 审查输出在截短摘要前检查原文和去掉终端控制符后的显示值，不参与实际文件访问或规则匹配。 */
import { sanitizeTerminalText } from './cli-contract.mjs';
import { redactCredentialText } from './privacy-redact.mjs';

export function auditDisplayText(input, options = {}) {
  const safe = redactCredentialText(String(input ?? ''));
  const visible = sanitizeTerminalText(safe, { singleLine: options.singleLine !== false });
  const text = visible === safe ? safe : redactCredentialText(visible);
  return options.maxChars ? sanitizeTerminalText(text, options) : text;
}

export function displayFinding(finding) {
  const item = { ...finding };
  for (const field of ['file', 'message', 'hint', 'snippet']) {
    if (typeof item[field] === 'string') item[field] = redactCredentialText(item[field]);
  }
  return item;
}
