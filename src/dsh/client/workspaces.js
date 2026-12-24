import * as React from 'react';

const h = React.createElement;

// 用 DSH 已按当前连接权限过滤的列表，不根据活跃会话或最近一次写入重建项目列表。
export function createWorkspaceSelection() {
  const listeners = new Set();
  // 注入完成前按未选项目处理，防止启动窗口内先拿到了其他会话的默认路径。
  let state = { items: [], current: undefined, pending: true, select };
  let initialized = false;
  function publish(items, current, pending) {
    state = { items, current, pending, select };
    for (const listener of listeners) listener();
  }
  function select(id) {
    const item = state.items.find(row => row.workspaceId === id);
    if (id && !item) return;
    if (item !== state.current) publish(state.items, item, state.pending);
  }
  function update(snapshot) {
    const pending = snapshot.phase === 'pending';
    const items = snapshot.items.filter(row => row?.workspaceId && row.path);
    // 仅首次就绪且只有一个项目时预选。注销后即使只剩一个项目，也不能自动切换。
    const old = state?.current;
    const current = !initialized && !pending && items.length === 1 ? items[0]
      : items.find(row => row.workspaceId === old?.workspaceId && row.path === old.path);
    if (!pending) initialized = true;
    publish(items, current, pending);
  }
  return {
    bind(source) {
      if (!source?.getSnapshot || !source?.subscribe) {
        // 兼容没有原生工作区服务的旧客户端。
        state = null;
        for (const listener of listeners) listener();
        return;
      }
      const read = () => update(source.getSnapshot());
      read();
      const stop = source.subscribe(read);
      return () => {
        stop();
        publish([], undefined, true);
      };
    },
    getSnapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() { listeners.clear(); },
  };
}

export function workspaceTarget(selection) {
  if (!selection) return {};
  const item = selection.current;
  return item ? { workspaceId: item.workspaceId, workspaceRoot: item.path } : { workspaceId: null };
}

export function projectOptions(items) {
  return items.map(({ workspaceId, path, title }) => h('option', {
    key: workspaceId, value: workspaceId, title: path,
  }, title ? title + ' · ' + path : path));
}

export function WorkspacePicker({ selection, memory, t }) {
  if (!selection) return null;
  const { current, pending, items, select } = selection;
  return h('div', { className: 'tg-dsh-workspacePicker' },
    h('label', { className: 'tg-dsh-fieldLabel', htmlFor: 'tg-dsh-workspace' }, t('workspace.label')),
    h('select', {
      className: 'tg-dsh-select', id: 'tg-dsh-workspace', value: current?.workspaceId || '',
      disabled: pending || !items.length, title: current?.path,
      onChange: event => select(event.target.value),
    }, h('option', { value: '' }, t(pending ? 'work.loading' : 'workspace.choose')), projectOptions(items)),
    !pending && !current && (memory || !items.length)
      ? h('span', { className: 'tg-dsh-fieldHint' }, t(items.length ? 'workspace.globalOnly' : 'workspace.empty'))
      : null);
}

// 会话槽位的目录投影随工作区变化。Host 按 Session 对象复核，远程会话仅查询全局。
export function useSessionWorkspace({ useProjection, sessionId, workspaceRoot, cwd }) {
  const projected = useProjection?.('workingDirectory');
  const host = useProjection?.('workingDirectoryHost');
  const path = projected ?? workspaceRoot ?? cwd;
  if (host) return { workspaceId: null };
  if (sessionId) return { sessionId, ...(path ? { workspaceRoot: path } : {}) };
  return path ? { workspaceRoot: path } : { workspaceId: null };
}
