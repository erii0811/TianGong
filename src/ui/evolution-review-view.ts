/** 复审的作用域、归档与拆分变更不全在 patch 内。预览与二次确认使用相同的操作说明。 */
import type { EvolutionInboxItem } from './insights-types';
import { createEl, formatDate, MEMORY_TYPE_LABELS } from './evolution-common';

export const REVIEW_LABELS: Record<string, string> = {
  rewrite: '改写', merge: '合并', split: '拆分', supersede: '取代',
  verify: '核实', retire: '退役', expand_scope: '扩大作用域'
};
export const REVIEW_GATE = '复审建议升到硬档位，须先批准改写，再有两个不同会话失守。批准时会重新核实，未达条件将保留待审。';

export function isReport(item: EvolutionInboxItem) {
  return item.evidence?.source === 'evolve_report';
}

export function requiresReview(item: EvolutionInboxItem) {
  return item.targetKind === 'memory_update' && (isReport(item) || Boolean(item.draftPayload?.operation));
}

export function reviewDescription(item: EvolutionInboxItem) {
  const { operation, action, memoryId, mergeIds, parts, patch } = item.draftPayload || {};
  const duplicate = (patch as { duplicateOf?: { memoryId: number } })?.duplicateOf?.memoryId;
  const op = String(operation || (action === 'forget' ? 'retire' : 'rewrite'));
  const label = duplicate ? '标注重复' : REVIEW_LABELS[op] || '修订';
  const scope = item.memoryBefore?.scope === 'global' ? '全局' :
    item.memoryBefore?.scope === 'project_shared' ? '仓库共享' :
    item.memoryBefore?.scope === 'project_private' ? '项目私有' : '原作用域';
  const group = '撤销其中任一条时将整组还原。';
  const effects: Record<string, string> = {
    rewrite: '原地更新，保留修订历史。',
    merge: duplicate ? `仅在天工记忆上标注与外部记忆 #${duplicate} 重复，外部来源保持原样。` :
      `保留本条，归档 ${Array.isArray(mergeIds) ? mergeIds.map(id => '#' + id).join('、') : ''}。${group}`,
    split: `本条保留第一部分，新增 ${Array.isArray(parts) ? parts.length : 0} 条同范围记忆。${group}`,
    supersede: '用新内容取代旧内容，旧版本保留在修订历史里。',
    verify: '核实后更新下次复核日期。',
    retire: '将原记忆归档，停止送达，保留历史。',
    expand_scope: '项目私有 → 全局。所有项目都可使用这条记忆，批准时将核实跨项目的失守或漏送证据。'
  };
  return {
    label,
    target: `${label}记忆 #${memoryId} · ${scope}`,
    effect: effects[op] || '',
    reason: String(item.draftPayload?.reason || item.rationale || ''),
    danger: !duplicate && ['retire', 'merge', 'expand_scope', 'supersede'].includes(op)
  };
}

const DIFF_FIELDS = [
  ['title', '标题'], ['memoryType', '类型'], ['description', '摘要'], ['body', '正文'],
  ['why', '为什么'], ['howToApply', '适用条件'], ['hosts', '宿主'], ['triggers', '触发器'],
  ['reviewDueMs', '复核日期'], ['duplicateOf', '重复标注']
];

function diffValueText(key: string, value: unknown): string {
  if (value === undefined || value === null) return '';
  if (key === 'memoryType') return MEMORY_TYPE_LABELS[String(value)] || String(value);
  if (key === 'reviewDueMs') return formatDate(Number(value));
  if (key === 'duplicateOf') {
    const dup = value as { memoryId?: number; filePath?: string };
    return dup.memoryId ? `外部记忆 #${dup.memoryId}` : dup.filePath || '';
  }
  if (Array.isArray(value)) {
    return value.map(v => (v && typeof v === 'object' && 'kind' in v ? `${v.kind}:${v.value}` : String(v))).join('、');
  }
  return String(value);
}

export function renderMemoryUpdateDiff(item: EvolutionInboxItem): HTMLElement {
  const box = createEl('div', 'evo-diff');
  box.setAttribute('data-proposal-diff', String(item.id));
  const draft = item.draftPayload || {};
  const before = item.memoryBefore;
  const review = requiresReview(item);
  const desc = reviewDescription(item);
  const initial = draft.action === 'forget' ? '删除' : '修订';
  box.appendChild(createEl('p', 'evo-diff-title', (review ? desc.target : `${initial}记忆 #${draft.memoryId}`) +
    (before?.title ? `「${before.title}」` : '')));
  if (review) {
    box.appendChild(createEl('p', 'evo-review-effect', desc.effect));
    if (desc.reason && desc.reason !== item.rationale) box.appendChild(createEl('p', 'hint', desc.reason));
  }
  if (item.status !== 'pending') {
    box.appendChild(createEl('p', 'hint', '以下为当时的提案内容。生效后的修订与撤销请在记忆时间线核对。'));
  } else if (!before) {
    box.appendChild(createEl('p', 'hint', '目标记忆已不存在或无法读取，请刷新后核对。'));
    return box;
  }
  const row = (key: string, label: string, from: string | null, to: string | null) => {
    const line = createEl('div', 'evo-diff-row');
    line.setAttribute('data-diff-field', key);
    const pair = createEl('div', 'evo-diff-pair');
    if (from !== null) pair.appendChild(createEl('del', 'evo-diff-before', from || '（空）'));
    if (to !== null) pair.appendChild(createEl('ins', 'evo-diff-after', to || '（空）'));
    line.append(createEl('span', 'evo-diff-label', label), pair);
    box.appendChild(line);
  };
  if (draft.action === 'forget') {
    if (before && item.status === 'pending') row('body', '正文', before.body || '', null);
    return box;
  }
  if (draft.operation === 'expand_scope') row('scope', '作用域', '项目私有', '全局');
  const patch = draft.patch as Record<string, unknown> || {};
  let changed = 0;
  for (const [key, label] of DIFF_FIELDS) {
    if (patch[key] === undefined) continue;
    let original = (before as Record<string, unknown> | null)?.[key];
    if (key === 'triggers' && Array.isArray(patch.triggerKinds) && Array.isArray(original)) {
      const kinds = patch.triggerKinds;
      original = original.filter(t => kinds.includes(t.kind));
    }
    const from = item.status === 'pending' ? diffValueText(key, original) : null;
    const to = diffValueText(key, patch[key]);
    if (from === to) continue;
    const kept = key === 'triggers' && item.status === 'pending' ? Number(before?.fingerprintCount) || 0 : 0;
    row(key, kept ? label + '（保留 ' + kept + ' 条精确指纹）' : label, from, to);
    changed++;
  }
  if (Array.isArray(draft.parts)) {
    draft.parts.forEach((part, i) => {
      box.appendChild(createEl('p', 'evo-diff-title', `新增部分 ${i + 2}`));
      for (const [key, label] of DIFF_FIELDS) {
        const value = key === 'body' ? part.guidance : part[key];
        if (value !== undefined) row(key, label, null, diffValueText(key, value));
      }
    });
  }
  if (!changed && !review) box.appendChild(createEl('p', 'hint', '与当前内容相同。'));
  return box;
}
