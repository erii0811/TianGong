/**
 * 天工（TianGong）审查清单视图（方案 §9「审查清单单独一个视图」）：展示当前工作区的代码审查自检清单
 * - 清单是仓库文件（.tiangong/review-checklist.md、policy.json 指定的路径或已有的 docs/review-checklist.md），不是记忆；
 *   审查技能按清单自检，新条目经收件箱「审改检查项」提案批准后写入
 * - 零受限 DOM 注入 API
 */

import type { InsightsHostCaller } from './insights-types';
import { createEl, errorMessage, renderStateBox } from './evolution-common';

export interface ReviewChecklistDeps {
  callHost: InsightsHostCaller;
  getWorkspaceRoot: () => string;
}

export interface ReviewChecklistController {
  load: () => Promise<void>;
  isLoadedOnce: () => boolean;
  markStale: () => void;
  dispose: () => void;
}

const SOURCE_LABELS: Record<string, string> = {
  policy: '仓库策略 policy.json 指定',
  tiangong: '仓库 .tiangong/review-checklist.md',
  docs: '仓库 docs/review-checklist.md'
};

interface ChecklistPayload {
  workspaceRoot: string;
  exists: boolean;
  path?: string;
  rel?: string;
  source?: string;
  sections: Array<{ heading: string; items: string[] }>;
  itemCount: number;
  truncated?: boolean;
}

export function mountReviewChecklist(panel: HTMLElement, deps: ReviewChecklistDeps): ReviewChecklistController {
  let disposed = false;
  let loadedOnce = false;
  let loading = false;
  let loadError = '';
  let data: ChecklistPayload | null = null;
  let seq = 0;

  function render() {
    if (disposed) return;
    panel.textContent = '';
    if (loading && !loadedOnce) {
      panel.appendChild(renderStateBox('正在读取审查清单…'));
      return;
    }
    if (loadError) {
      panel.appendChild(renderStateBox(`审查清单读取失败：${loadError}`, { error: true, onRetry: () => { void load(); } }));
      return;
    }
    const d = data;
    if (!d || !d.workspaceRoot) {
      panel.appendChild(renderStateBox('还没有观察到工作区。打开一个工作区会话后，这里显示它的审查清单。', { id: 'evo-rc-empty' }));
      return;
    }
    const head = createEl('section', 'card evo-rc-head');
    head.appendChild(createEl('h3', 'evo-form-heading', '代码审查自检清单'));
    head.appendChild(createEl('p', 'hint', '清单是仓库文件，不是记忆；/review 技能按它自检，新条目经收件箱「审改检查项」提案批准后写入。'));
    const meta = createEl('p', 'evo-rc-meta evo-tabular', d.exists
      ? `${d.rel || d.path}（${SOURCE_LABELS[d.source || ''] || d.source || ''}）· ${d.itemCount} 条${d.truncated ? ' · 文件过大，只显示前 256KB' : ''}`
      : `当前工作区还没有审查清单；批准第一条审改检查项后会新建 ${d.rel || '.tiangong/review-checklist.md'}`);
    meta.id = 'evo-rc-meta';
    head.appendChild(meta);
    panel.appendChild(head);
    if (!d.exists) return;
    for (const sec of d.sections) {
      const card = createEl('section', 'card evo-rc-section');
      if (sec.heading) card.appendChild(createEl('h4', 'evo-mc-subtitle', sec.heading));
      const ul = createEl('ul', 'evo-rc-list');
      for (const item of sec.items) ul.appendChild(createEl('li', '', item.replace(/\*\*/g, '')));
      if (sec.items.length === 0) ul.appendChild(createEl('li', 'hint', '（本节暂无条目）'));
      card.appendChild(ul);
      panel.appendChild(card);
    }
  }

  async function load() {
    const mySeq = ++seq;
    loading = true;
    loadError = '';
    render();
    try {
      const root = deps.getWorkspaceRoot();
      const res = await deps.callHost('review.getChecklist', root ? { workspaceRoot: root } : {}) as Partial<ChecklistPayload> | null;
      if (disposed || mySeq !== seq) return;
      data = {
        workspaceRoot: String(res?.workspaceRoot || ''),
        exists: Boolean(res?.exists),
        path: res?.path,
        rel: res?.rel,
        source: res?.source,
        sections: Array.isArray(res?.sections) ? res!.sections! : [],
        itemCount: Number(res?.itemCount || 0),
        truncated: Boolean(res?.truncated)
      };
      loadedOnce = true;
    } catch (err) {
      if (disposed || mySeq !== seq) return;
      loadError = errorMessage(err, '读取审查清单失败');
    } finally {
      if (!disposed && mySeq === seq) {
        loading = false;
        render();
      }
    }
  }

  return {
    load,
    isLoadedOnce: () => loadedOnce,
    markStale: () => {
      loadedOnce = false;
    },
    dispose: () => {
      disposed = true;
      seq += 1;
    }
  };
}
