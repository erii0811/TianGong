import { MAX_MEMORY_TITLE_CHARS } from './evolution-contract.mjs';
import { redactCredentialText } from './privacy-redact.mjs';

/** 仓库同步、共享提案和审批时判重使用同一标题。已有手工条目只作比较，不重写。 */
export function sharedMemoryTitle(value) {
  const text = redactCredentialText(String(value || '')).replace(/\s+/g, ' ').trim();
  if (text.length <= MAX_MEMORY_TITLE_CHARS) return text;
  return text.slice(0, MAX_MEMORY_TITLE_CHARS).replace(/[\ud800-\udbff]$/, '').trimEnd();
}
