import type { CatRideDragonStatusResponse } from './insights-types';
import { appendRunRoles, createRunPoll, formatDurationMs, hasActiveRuns, RUN_STATUS_META,
  type CatRideDragonControllerOptions } from './cat-ride-dragon-settings';

// Keep the refresh button and the focusable scroll region mounted. Only the
// read-only body changes, independently of the settings page and its filters.
export function createDragonStatusCard({ shadowRoot, callHost }: Pick<CatRideDragonControllerOptions, 'shadowRoot' | 'callHost'>) {
  const get = (key: string) => shadowRoot.getElementById('crd-status-' + key)!;
  const card = get('card');
  const button = shadowRoot.getElementById('btn-crd-status-refresh')!;
  const notice = get('notice');
  const badge = get('badge');
  const region = get('region');
  const body = get('body');
  let sequence = 0;
  let timer: number | null = null;
  let disposed = false;
  const poll = createRunPoll(shadowRoot, 'crd-status-body', () => { void refresh(false, true); });

  function stopLoading() {
    if (timer !== null) window.clearTimeout(timer);
    timer = null;
    card.removeAttribute('aria-busy');
  }

  function invalidate() {
    sequence++;
    stopLoading();
    poll.stop();
    notice.textContent = '';
  }

  function hideRecords() {
    if (shadowRoot.activeElement === region) button.focus({ preventScroll: true });
    region.hidden = true;
  }

  function render({ summary, runs }: CatRideDragonStatusResponse) {
    const { switches, complete, pending } = summary;
    const enabled = switches?.globalEnabled && switches.moduleEnabled;
    const on = (flag: boolean) => flag ? '开' : '关';
    badge.hidden = !switches;
    badge.textContent = enabled ? '已生效' : '未生效';
    badge.className = enabled ? 'action-tag act-updated' : 'action-tag';
    get('switches').textContent = switches
      ? '全局 ' + on(switches.globalEnabled) + ' · 模块 ' + on(switches.moduleEnabled) +
        ' · 未审结守卫 ' + on(switches.stopGuardEnabled) + (!enabled && switches.stopGuardEnabled ? '（未生效）' : '')
      : '暂时无法确认开关状态';
    for (const key of ['running', 'pending', 'total'] as const) {
      const count = summary[key];
      get(key).textContent = count === null ? '未知' : (complete ? '' : '至少 ') + count + ' 条';
    }
    get('pending').classList.toggle('is-warn', !!pending);
    get('counts').hidden = false;

    const messages = [];
    if (!complete) messages.push('数据不完整，部分记录无法核实。');
    if (pending) messages.push('仍有未审结记录，请在对应工作区核对。');
    if (summary.openIssues) messages.push((complete ? '' : '至少 ') + summary.openIssues + ' 项意见待处理。');
    if (!runs.length && complete) messages.push('暂无猫猫骑龙运行记录。');
    const message = messages.join(' ');
    if (notice.textContent !== message) notice.textContent = message;
    const scroll = region.scrollTop;
    body.textContent = '';
    for (const run of runs.slice(0, 20)) {
      const tr = document.createElement('tr');
      const name = document.createElement('th');
      name.scope = 'row';
      name.textContent = run.workspaceName;
      const status = document.createElement('td');
      const meta = RUN_STATUS_META[run.status];
      const tag = document.createElement('span');
      tag.className = 'action-tag ' + (run.archived ? '' : meta?.tagClass || '');
      tag.textContent = (meta?.label || '未知状态') + (run.archived ? ' · 已归档' : '');
      status.appendChild(tag);
      appendRunRoles(status, run);
      tr.append(name, status);
      for (const value of [run.round + '/' + run.maxRounds, run.changedFilesCount, formatDurationMs(run.durationMs)]) {
        const td = document.createElement('td');
        td.className = 'num-cell';
        td.textContent = String(value);
        tr.appendChild(td);
      }
      body.appendChild(tr);
    }
    if (runs.length) region.hidden = false;
    else hideRecords();
    region.scrollTop = scroll;
  }

  async function refresh(force = false, silent = false) {
    if (disposed) return;
    if (!silent) invalidate();
    const request = sequence;
    if (!silent) timer = window.setTimeout(() => {
      if (request !== sequence) return;
      card.setAttribute('aria-busy', 'true');
      notice.textContent = '正在读取本机运行记录…';
    }, 160);
    try {
      const res: CatRideDragonStatusResponse = await callHost('panel.catRideDragonRuns',
        { summaryOnly: true, limit: 20, refresh: force }, 8000);
      if (request !== sequence) return;
      if (!res?.ok || res.summary?.scope !== 'all-local-workspaces' || !Array.isArray(res.runs)) {
        throw new Error('invalid_summary');
      }
      render(res);
      if (res.summary.running || res.summary.pending || hasActiveRuns(res.runs)) poll.schedule();
    } catch {
      if (request !== sequence) return;
      get('counts').hidden = badge.hidden = true;
      hideRecords();
      get('switches').textContent = '';
      body.textContent = '';
      notice.textContent = '无法读取运行记录，请点击「刷新记录」重试。';
    } finally {
      if (request === sequence) stopLoading();
    }
  }

  const retry = () => { void refresh(true); };
  button.addEventListener('click', retry);
  return {
    refresh, invalidate,
    dispose() {
      disposed = true;
      invalidate();
      button.removeEventListener('click', retry);
    },
  };
}
