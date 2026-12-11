/**
 * 天工（TianGong）面板「演进与记忆」新增 RPC（§9）：外部导入、项目 CLAUDE.md 接入提示、外部记忆转为天工记忆、
 * 技能库（生成、收归、宿主开关）与常驻规则接入
 * - 由 cdp-bridge 的 dispatchRpc 在未命中内置方法时转发；参数校验失败抛 INVALID_PARAMS，业务失败抛带 code 的错误
 * - 只做参数校验与编排，领域逻辑在 src/core 下的模块里
 * - 会改宿主目录的操作（立即生成技能、接入或撤销常驻规则、收归技能）要求 confirm: true，否则返回 requiresConfirmation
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
import {
  cancelPendingResidentRuleChange,
  getResidentRuleStatus,
  requestResidentRuleChange
} from '../core/resident-rule-link.mjs';
import {
  SKILL_HOST_IDS,
  adoptHostSkill,
  getSkillLibraryStatus,
  previewSkillForHost,
  setSkillHostEnabled,
  syncSkillLibrary
} from '../core/skill-library.mjs';

/** 写入宿主技能列表或常驻规则后，运行中的会话下一轮会重建一次提示缓存 */
export const CACHE_REBUILD_NOTE = '运行中的会话下一轮会重建一次提示缓存；默认等到没有运行中的会话且缓存过期后再写入。';

export const MEMORY_CONSOLE_RPC_METHODS = Object.freeze([
  'external.getStatus',
  'external.setEnabled',
  'external.linkProject',
  'external.dismissHint',
  'external.syncNow',
  'external.listProjectRuleHints',
  'external.addProjectRuleReference',
  'evolution.convertExternalMemory',
  'evolution.markExternalDuplicate',
  'skills.getStatus',
  'skills.setHostEnabled',
  'skills.generateNow',
  'skills.adopt',
  'skills.preview',
  'rules.getStatus',
  'rules.connect',
  'rules.disconnect',
  'rules.cancelPending'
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
    getSettings,
    collectKnownWorkspaces,
    broadcastEvolutionUpdated,
    createInvalidParamsError,
    createCodedError
  } = ctx;
  const adapterOpts = claudeConfigDir ? { claudeConfigDir } : {};
  const hostOpts = () => ({
    dataDir,
    appDataDir,
    ...(claudeConfigDir ? { claudeConfigDir } : {}),
    settings: typeof getSettings === 'function' ? getSettings() : null
  });

  function requireHost(raw) {
    const host = typeof raw === 'string' ? raw.trim() : '';
    if (!SKILL_HOST_IDS.includes(host)) throw createInvalidParamsError(`未知的宿主：${host || '空'}`);
    return host;
  }

  function stringList(raw, label) {
    if (raw === undefined || raw === null) return null;
    if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'string')) throw createInvalidParamsError(`${label} 必须为字符串数组。`);
    return raw.map((x) => x.trim()).filter(Boolean);
  }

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
      case 'skills.getStatus': {
        return { ok: true, ...getSkillLibraryStatus(hostOpts()), cacheNote: CACHE_REBUILD_NOTE };
      }
      case 'skills.setHostEnabled': {
        const host = requireHost(params?.host);
        if (typeof params?.enabled !== 'boolean') throw createInvalidParamsError('参数 enabled 必须为布尔值。');
        failIfNotOk(setSkillHostEnabled(host, params.enabled, hostOpts()));
        // 开启后按自动时机生成（没有热缓存时写入）；关闭后同样按自动时机删除天工生成的副本
        const sync = syncSkillLibrary({ ...hostOpts(), mode: 'auto', hosts: [host] });
        broadcastEvolutionUpdated({ action: 'skillsUpdated', host });
        return { ok: true, host, enabled: params.enabled, sync, status: getSkillLibraryStatus(hostOpts()) };
      }
      case 'skills.generateNow': {
        const hosts = stringList(params?.hosts, 'hosts');
        if (hosts) hosts.forEach((h) => requireHost(h));
        const names = stringList(params?.names, 'names');
        const force = stringList(params?.force, 'force') || [];
        if (params?.confirm !== true) {
          return { ok: false, requiresConfirmation: true, note: CACHE_REBUILD_NOTE };
        }
        const sync = syncSkillLibrary({ ...hostOpts(), mode: 'now', ...(hosts ? { hosts } : {}), ...(names ? { names } : {}), force });
        if (!sync.ok) throw createCodedError(sync.error || '生成技能失败', 'SKILL_SYNC_FAILED', 500);
        broadcastEvolutionUpdated({ action: 'skillsUpdated' });
        return { ok: true, sync, status: getSkillLibraryStatus(hostOpts()) };
      }
      case 'skills.adopt': {
        const name = typeof params?.name === 'string' ? params.name.trim() : '';
        if (!name) throw createInvalidParamsError('缺少技能名 name。');
        const hosts = stringList(params?.hosts, 'hosts');
        if (!hosts || hosts.length === 0) throw createInvalidParamsError('至少选择一个来源宿主 hosts。');
        hosts.forEach((h) => requireHost(h));
        if (params?.confirm !== true) {
          return { ok: false, requiresConfirmation: true, note: '收归后这些宿主里的副本改为由天工生成，原副本先备份到天工目录 backups/。' };
        }
        const res = failIfNotOk(adoptHostSkill({ name, hosts, primaryHost: typeof params?.primaryHost === 'string' ? params.primaryHost : '' }, hostOpts()));
        broadcastEvolutionUpdated({ action: 'skillsUpdated', skill: name });
        return { ...res, status: getSkillLibraryStatus(hostOpts()) };
      }
      case 'skills.preview': {
        const name = typeof params?.name === 'string' ? params.name.trim() : '';
        return failIfNotOk(previewSkillForHost({ name, host: requireHost(params?.host) }, hostOpts()));
      }
      case 'rules.getStatus': {
        return { ok: true, ...getResidentRuleStatus(hostOpts()), cacheNote: CACHE_REBUILD_NOTE };
      }
      case 'rules.connect':
      case 'rules.disconnect': {
        const action = method === 'rules.connect' ? 'connect' : 'disconnect';
        const mode = params?.mode === 'now' ? 'now' : 'auto';
        if (params?.confirm !== true) {
          const status = getResidentRuleStatus(hostOpts());
          return {
            ok: false,
            requiresConfirmation: true,
            action,
            targetPath: status.rulesFilePath,
            line: status.referenceLine,
            note: CACHE_REBUILD_NOTE
          };
        }
        const res = requestResidentRuleChange(action, { ...hostOpts(), mode });
        if (res.result && res.result.ok === false) failIfNotOk(res.result);
        broadcastEvolutionUpdated({ action: 'residentRulesUpdated' });
        return { ...res, status: getResidentRuleStatus(hostOpts()) };
      }
      case 'rules.cancelPending': {
        const res = cancelPendingResidentRuleChange(hostOpts());
        return { ...res, status: getResidentRuleStatus(hostOpts()) };
      }
      default:
        throw createCodedError(`不支持的桥接方法：${String(method)}`, 'UNKNOWN_METHOD', 400);
    }
  }

  /**
   * 技能草案批准进技能库后：按自动时机生成到已启用的宿主（有热缓存时记为待生成）
   */
  function afterSkillDraftApproved(skillName) {
    try {
      return syncSkillLibrary({ ...hostOpts(), mode: 'auto', names: [skillName] });
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  }

  return {
    handles: (method) => METHOD_SET.has(method),
    dispatch,
    afterSkillDraftApproved
  };
}
