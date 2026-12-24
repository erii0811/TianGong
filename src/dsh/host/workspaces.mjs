import { lstatSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { safeRealpath } from '../memory/paths.mjs';
import { createMemoryError, findCredentialsWithBidiCuts, MEMORY_ERROR_CODES, stripControlAndBidi } from '../memory/types.mjs';
import { remoteWorkspace } from '../shared/workspace.mjs';

function service(ctx, key) {
  try { return typeof ctx?.get === 'function' ? ctx.get(key) : ctx?.[key]; }
  catch { return undefined; }
}

export function physicalRoot(raw) {
  try {
    if (typeof raw !== 'string' || !isAbsolute(raw) || stripControlAndBidi(raw) !== raw
      || raw.split(/[\\/]/).includes('..') || findCredentialsWithBidiCuts(raw).length) return '';
    if (!lstatSync(raw).isDirectory()) return '';
    const root = safeRealpath(raw);
    if (root.split(/[\\/]/).some(s => /^\.tiangong$/i.test(s)) || findCredentialsWithBidiCuts(root).length) return '';
    return root;
  } catch { return ''; }
}

export function workspaceOf(ctx, session) {
  if (!session?.id) return '';
  const wd = service(ctx, 'workingDirectory');
  if (remoteWorkspace(wd, session)) return '';
  return physicalRoot(wd?.get ? wd.get(session) : session.header?.cwd);
}

function unavailable() {
  throw createMemoryError(MEMORY_ERROR_CODES.WORKSPACE_REQUIRED, '工作区不可用或已变更，请重新选择项目。', { reason: 'unavailable' });
}

// 有些入口只带会话 ID。原生 workingDirectory.get 只接受 Session 对象。
export function sessionWorkspaceById(ctx, sessionId, fallbackCtx) {
  if (!sessionId) return undefined;
  for (const owner of [ctx, fallbackCtx]) {
    if (service(owner, 'sessions')?.get || service(owner, 'agents')?.get) {
      return boundWorkspace(owner, { sessionId }, { allowSession: true });
    }
  }
  return undefined;
}

// undefined 仅表示旧调用未携带身份。显式身份失效时绝不改用活跃会话。
export function boundWorkspace(ctx, payload, { allowGlobal = false, allowSession = false } = {}) {
  const { workspaceId, sessionId, workspaceRoot } = payload;
  if (workspaceId === undefined && sessionId === undefined) return undefined;
  if (allowGlobal && workspaceId === null && sessionId === undefined && !workspaceRoot) return '';
  let root;
  try {
    if (allowSession && workspaceId === undefined && typeof sessionId === 'string' && sessionId) {
      const session = service(ctx, 'sessions')?.get?.(sessionId) ?? service(ctx, 'agents')?.get?.(sessionId)?.session;
      if (session?.id === sessionId) root = workspaceOf(ctx, session);
    } else if (sessionId === undefined && typeof workspaceId === 'string' && workspaceId) {
      const item = service(ctx, 'workspaceRegistry')?.get?.(workspaceId);
      // 注册表实体的私有 host 是持久化服务。远程标记只适用于上面的会话分支。
      if (item?.id === workspaceId) {
        root = physicalRoot(item.path);
        // DSH 注册的是规范路径。目录或祖先后来被换成指向别处的链接时拒绝访问。
        if (root && relative(root, item.path)) root = '';
      }
    }
  } catch { unavailable(); }
  if (!root) unavailable();
  if (workspaceRoot !== undefined && (typeof workspaceRoot !== 'string' || !isAbsolute(workspaceRoot)
    || stripControlAndBidi(workspaceRoot) !== workspaceRoot || workspaceRoot.split(/[\\/]/).includes('..')
    || relative(root, workspaceRoot))) unavailable();
  return root;
}
