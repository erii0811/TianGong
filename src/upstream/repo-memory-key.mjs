import { createHash } from 'node:crypto';
import { MAX_MEMORY_TITLE_CHARS } from './evolution-contract.mjs';
import { redactCredentialText } from './privacy-redact.mjs';

/** 仓库同步、共享提案和审批时判重使用同一标题。已有手工条目只作比较，不重写。 */
export function sharedMemoryTitle(value) {
  const text = redactCredentialText(String(value || '')).replace(/\s+/g, ' ').trim();
  if (text.length <= MAX_MEMORY_TITLE_CHARS) return text;
  return text.slice(0, MAX_MEMORY_TITLE_CHARS).replace(/[\ud800-\udbff]$/, '').trimEnd();
}

/** 只比较目标条目，文件中的其他条目可以独立手改。所有字段都受保护，包括本版尚未认识的扩展字段。 */
export function sharedEntryHash(entry) {
  return createHash('sha256').update(JSON.stringify(entry)).digest('hex');
}

export function sharedEditVersion(m) {
  if (m.scope !== 'project_shared' || !/^[0-9a-f]{64}$/.test(m.contentHash)) return '';
  return sharedEntryHash([m.id, m.workspaceHash, m.title, m.guidance ?? m.body,
    m.why, m.howToApply, m.description, m.memoryType, m.hosts, m.contentHash || '']);
}
