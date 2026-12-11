/**
 * 天工（TianGong）面板「演进与记忆」新增 RPC（§9）：外部导入、项目 CLAUDE.md 接入提示、外部记忆转为天工记忆
 * - 由 cdp-bridge 的 dispatchRpc 在未命中内置方法时转发；参数校验失败抛 INVALID_PARAMS，业务失败抛带 code 的错误
 * - 只做参数校验与编排，领域逻辑在 src/core 下的模块里
 */

import {
  EXTERNAL_SOURCE_IDS,
  dismissExternalSourceHint,
  getExternalSourceStatus,
  linkExternalProject,
  listExternalSourceStatuses,
  setExternalSourceEnabled,
  syncExternalSource
} from '../core/external-sources.mjs';
import { convertExternalMemory, markMemoryDuplicate } from '../core/memory-service.mjs';
import { addProjectClaudeMdReference, listProjectClaudeMdHints } from '../core/project-rule-hints.mjs';

export const MEMORY_CONSOLE_RPC_METHODS = Object.freeze([
  'external.getStatus',
  'external.setEnabled',
  'external.linkProject',
  'external.dismissHint',
  'external.syncNow',
  'external.listProjectRuleHints',
  'external.addProjectRuleReference',
  'evolution.convertExternalMemory',
  'evolution.markExternalDuplicate'
]);

const METHOD_SET = new Set(MEMORY_CONSOLE_RPC_METHODS);

/**
 * 创建 RPC 处理器：ctx 由 cdp-bridge 注入
 * { dataDir, appDataDir, claudeConfigDir, getServiceWorkers, collectKnownWorkspaces, rebuildIndexesForScope,
 *   broadcastEvolutionUpdated, createInvalidParamsError, createCodedError }
 */
export function createMemoryConsoleRpc(ctx) {
  const {
    dataDir,
    appDataDir,
    claudeConfigDir,
    getServiceWorkers,
    collectKnownWorkspaces,
    broadcastEvolutionUpdated,
    createInvalidParamsError,
    createCodedError
  } = ctx;
  const adapterOpts = claudeConfigDir ? { claudeConfigDir } : {};

  function requireSourceId(params) {
    const id = typeof params?.sourceId === 'string' && params.sourceId.trim() ? params.sourceId.trim() : 'claude';
    if (!EXTERNAL_SOURCE_IDS.includes(id)) throw createInvalidParamsError(`未知的外部来源：${id}`);
    return id;
  }

  function knownRoots() {
    try {
      return (collectKnownWorkspaces() || []).map((w) => w.workspaceRoot).filter(Boolean);
    } catch {
      return [];
    }
  }

  async function runSyncNow(sourceId) {
    const workers = getServiceWorkers() || {};
    if (typeof workers.evolutionMaintainer?.runExternalSyncNow === 'function') {
      return workers.evolutionMaintainer.runExternalSyncNow({ sourceId });
    }
    const res = syncExternalSource(sourceId, { dataDir, adapterOpts, workspaceRoots: knownRoots() });
    return { ok: res.ok !== false, sources: { [sourceId]: res } };
  }

  function failIfNotOk(res) {
    if (res && res.ok === false) {
      throw createCodedError(res.message || '操作失败', res.code || 'RPC_ERROR', res.code === 'LOCKED' ? 409 : 400);
    }
    return res;
  }

  async function dispatch(method, params = {}) {
    switch (method) {
      case 'external.getStatus': {
        if (params?.sourceId) {
          return { ok: true, source: getExternalSourceStatus(requireSourceId(params), { dataDir, adapterOpts }) };
        }
        return { ok: true, sources: listExternalSourceStatuses({ dataDir, adapterOpts }) };
      }
      case 'external.setEnabled': {
        const sourceId = requireSourceId(params);
        if (typeof params?.enabled !== 'boolean') throw createInvalidParamsError('参数 enabled 必须为布尔值。');
        if (params.enabled) {
          const status = getExternalSourceStatus(sourceId, { dataDir, adapterOpts, detect: false });
          if (!status.available) {
            throw createCodedError(`未检测到 ${status.label}，不能开启导入。`, 'SOURCE_NOT_FOUND', 409);
          }
        }
        const res = setExternalSourceEnabled(sourceId, params.enabled, { dataDir, adapterOpts });
        const sync = params.enabled ? await runSyncNow(sourceId) : null;
        broadcastEvolutionUpdated({ action: 'externalImport', sourceId, enabled: params.enabled });
        return { ok: true, enabled: res.enabled, sync, source: getExternalSourceStatus(sourceId, { dataDir, adapterOpts }) };
      }
      case 'external.linkProject': {
        const sourceId = requireSourceId(params);
        const projectKey = typeof params?.projectKey === 'string' ? params.projectKey.trim() : '';
        if (!projectKey) throw createInvalidParamsError('缺少来源项目目录名 projectKey。');
        const workspaceRoot = typeof params?.workspaceRoot === 'string' ? params.workspaceRoot.trim() : '';
        failIfNotOk(linkExternalProject(sourceId, projectKey, workspaceRoot, { dataDir }));
        const sync = await runSyncNow(sourceId);
        broadcastEvolutionUpdated({ action: 'externalImport', sourceId, projectKey });
        return { ok: true, sync, source: getExternalSourceStatus(sourceId, { dataDir, adapterOpts }) };
      }
      case 'external.dismissHint': {
        const sourceId = requireSourceId(params);
        dismissExternalSourceHint(sourceId, { dataDir });
        return { ok: true };
      }
      case 'external.syncNow': {
        const sourceId = requireSourceId(params);
        const sync = await runSyncNow(sourceId);
        broadcastEvolutionUpdated({ action: 'externalImport', sourceId });
        return { ok: true, sync, source: getExternalSourceStatus(sourceId, { dataDir, adapterOpts }) };
      }
      case 'external.listProjectRuleHints': {
        return { ok: true, items: listProjectClaudeMdHints(knownRoots(), { appDataDir }) };
      }
      case 'external.addProjectRuleReference': {
        const workspaceRoot = typeof params?.workspaceRoot === 'string' ? params.workspaceRoot.trim() : '';
        if (!workspaceRoot) throw createInvalidParamsError('缺少工作区路径 workspaceRoot。');
        if (params?.confirm !== true) {
          return {
            ok: false,
            requiresConfirmation: true,
            targetPath: '.agents/AGENTS.md',
            line: '@[项目规则](../CLAUDE.md)'
          };
        }
        return failIfNotOk(addProjectClaudeMdReference(workspaceRoot, { appDataDir }));
      }
      case 'evolution.convertExternalMemory': {
        const id = Number(params?.id);
        if (!Number.isInteger(id) || id <= 0) throw createInvalidParamsError('记忆编号 id 必须为正整数。');
        const scope = params?.scope === 'global' ? 'global' : 'project';
        const res = failIfNotOk(convertExternalMemory({
          id,
          scope,
          workspaceRoot: typeof params?.workspaceRoot === 'string' ? params.workspaceRoot.trim() : ''
        }, { dataDir, actor: 'panel' }));
        broadcastEvolutionUpdated({ action: 'convertExternalMemory', memoryId: id });
        return res;
      }
      case 'evolution.markExternalDuplicate': {
        const id = Number(params?.id);
        if (!Number.isInteger(id) || id <= 0) throw createInvalidParamsError('记忆编号 id 必须为正整数。');
        let target = null;
        if (params?.clear !== true) {
          const memoryId = Number(params?.memoryId);
          const filePath = typeof params?.filePath === 'string' ? params.filePath.trim() : '';
          if (!(Number.isInteger(memoryId) && memoryId > 0) && !filePath) {
            throw createInvalidParamsError('需要 memoryId（外部记忆编号）或 filePath（外部文件绝对路径，可带 section）；清除标注传 clear: true。');
          }
          target = {
            ...(Number.isInteger(memoryId) && memoryId > 0 ? { memoryId } : { filePath }),
            ...(typeof params?.section === 'string' && params.section.trim() ? { section: params.section.trim() } : {}),
            ...(typeof params?.note === 'string' && params.note.trim() ? { note: params.note.trim() } : {})
          };
        }
        const res = failIfNotOk(markMemoryDuplicate({ id, target }, { dataDir, actor: 'panel' }));
        broadcastEvolutionUpdated({ action: 'markExternalDuplicate', memoryId: id });
        return res;
      }
      default:
        throw createCodedError(`不支持的桥接方法：${String(method)}`, 'UNKNOWN_METHOD', 400);
    }
  }

  return {
    handles: (method) => METHOD_SET.has(method),
    dispatch
  };
}
