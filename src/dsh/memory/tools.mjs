/**
 * 天工 DSH 模型记忆工具注册层（M1）
 * - 通过 ctx.tools.register 注册 5 个记忆工具：memory_save / memory_update / memory_forget / memory_get / memory_search
 * - 严格遵守 DSH 0.3.0-rc.1 assertToolDefinition 契约：纯对象、受限 JSON Schema 子集、presentCall 卡牌对象、
 *   错误时 throw 经 createMemoryError 脱敏的 Error、输出文本经 redactCredentialText 脱敏
 */

import { sessionWorkspaceById } from '../host/workspaces.mjs';
import { remoteWorkspace } from '../shared/workspace.mjs';
import {
  MEMORY_LIMITS,
  MEMORY_SCOPES,
  MEMORY_TYPES,
} from '../shared/constants.mjs';
import { getMemorySettings } from './store-access.mjs';
import {
  MEMORY_ERROR_CODES,
  assertNoSecretsInMemoryInput,
  createMemoryError,
  parsePositiveInt,
  redactMemoryRecord,
  redactObjectForOutput,
  redactTextForOutput,
  stripControlAndBidi,
} from './types.mjs';

const TRIGGERS_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    errorCategories: {
      type: 'array',
      items: { type: 'string' },
      description: 'Error categories (e.g. module_not_found, pwsh_parser_error) that trigger a reminder.',
    },
    paths: {
      type: 'array',
      items: { type: 'string' },
      description: 'Workspace-relative POSIX path globs (e.g. src/**/*.mjs) that trigger a reminder.',
    },
    keywords: {
      type: 'array',
      items: { type: 'string' },
      description: 'Case-insensitive keywords in user prompts that trigger a reminder.',
    },
  },
});

const COMPACT_MEMORY_ITEM_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['id', 'key', 'scope', 'source', 'readOnly', 'memoryType', 'title'],
  properties: {
    id: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    key: { type: 'string' },
    scope: { type: 'string', enum: [...MEMORY_SCOPES] },
    source: { type: 'string' },
    readOnly: { type: 'boolean' },
    memoryType: { type: 'string', enum: [...MEMORY_TYPES] },
    title: { type: 'string' },
    description: { type: 'string' },
    howToApply: { type: 'string' },
    pinned: { type: 'boolean' },
    disabled: { type: 'boolean' },
    triggers: TRIGGERS_SCHEMA,
    updatedAt: { type: 'string' },
  },
});

const FULL_MEMORY_ITEM_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['id', 'key', 'scope', 'source', 'readOnly', 'memoryType', 'title', 'body', 'why', 'howToApply', 'triggers'],
  properties: {
    id: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    key: { type: 'string' },
    scope: { type: 'string', enum: [...MEMORY_SCOPES] },
    source: { type: 'string' },
    readOnly: { type: 'boolean' },
    memoryType: { type: 'string', enum: [...MEMORY_TYPES] },
    title: { type: 'string' },
    description: { type: 'string' },
    body: { type: 'string' },
    why: { type: 'string' },
    howToApply: { type: 'string' },
    triggers: TRIGGERS_SCHEMA,
    pinned: { type: 'boolean' },
    disabled: { type: 'boolean' },
    contentHash: { type: 'string' },
    updatedAt: { type: 'string' },
  },
});

const SEARCH_MEMORY_ITEM_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['id', 'key', 'scope', 'source', 'readOnly', 'memoryType', 'title', 'snippet', 'score'],
  properties: {
    id: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    key: { type: 'string' },
    scope: { type: 'string', enum: [...MEMORY_SCOPES] },
    source: { type: 'string' },
    readOnly: { type: 'boolean' },
    memoryType: { type: 'string', enum: [...MEMORY_TYPES] },
    title: { type: 'string' },
    snippet: { type: 'string' },
    score: { type: 'number' },
  },
});

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getService(ctx, key) {
  if (!ctx || typeof ctx !== 'object') return undefined;
  if (typeof ctx.get === 'function') {
    try {
      return ctx.get(key);
    } catch {
      return undefined;
    }
  }
  return ctx[key];
}

function extractPathString(val) {
  if (typeof val === 'string') {
    return stripControlAndBidi(val).trim();
  }
  if (val && typeof val === 'object') {
    for (const key of ['workspaceRoot', 'cwd', 'path', 'root', 'dir', 'directory']) {
      if (typeof val[key] === 'string' && val[key].trim()) {
        return stripControlAndBidi(val[key]).trim();
      }
    }
  }
  return '';
}

function resolveWorkspaceFromExec(ctx, exec, fallbackCtx) {
  const wdService = getService(ctx, 'workingDirectory') ?? getService(fallbackCtx, 'workingDirectory');
  const session = exec?.agent?.session ?? exec?.session;
  if (!session || typeof session === 'string') {
    const root = sessionWorkspaceById(ctx, session || exec?.sessionId || exec?.agent?.sessionId, fallbackCtx);
    if (root) return root;
  } else if (typeof wdService?.get === 'function') {
    try {
      const direct = extractPathString(wdService.get(session));
      if (direct) return direct;
    } catch {
      // ignore and fall back
    }
  }
  return (
    extractPathString(exec?.cwd)
    || extractPathString(exec?.workspaceRoot)
    || extractPathString(exec?.agent?.cwd)
    || extractPathString(session?.header?.cwd)
    || ''
  );
}

function readDefaultWorkspaceRoot(defaultWorkspaceRoot) {
  let rawDefault = '';
  try {
    rawDefault = typeof defaultWorkspaceRoot === 'function'
      ? defaultWorkspaceRoot()
      : defaultWorkspaceRoot;
  } catch {
    rawDefault = '';
  }
  return typeof rawDefault === 'string' ? stripControlAndBidi(rawDefault).trim() : '';
}

function resolveEffectiveWorkspace(ctx, args, exec, defaultWorkspaceRoot, onWorkspaceResolved, fallbackCtx) {
  const fromArgs = typeof args?.workspaceRoot === 'string' ? stripControlAndBidi(args.workspaceRoot).trim() : '';
  if (remoteWorkspace(getService(ctx, 'workingDirectory') ?? getService(fallbackCtx, 'workingDirectory'), exec)) {
    throw createMemoryError(MEMORY_ERROR_CODES.PATH_VIOLATION, '远程工作区不能操作本地文件。');
  }
  const fromExec = resolveWorkspaceFromExec(ctx, exec, fallbackCtx);
  if (fromExec && typeof onWorkspaceResolved === 'function') {
    try {
      onWorkspaceResolved(fromExec);
    } catch {
      // ignore observer error
    }
  }
  if (args?.workspaceRoot !== undefined && !fromArgs) {
    throw createMemoryError(MEMORY_ERROR_CODES.WORKSPACE_REQUIRED, '工作区路径不能为空。');
  }
  if (fromArgs) return fromArgs;
  if (fromExec) return fromExec;
  return readDefaultWorkspaceRoot(defaultWorkspaceRoot);
}

async function assertMemoryEnabled(store) {
  if (typeof store?.ready === 'function') {
    await store.ready();
  }
  if (store?.readOnly || getMemorySettings(store).enabled === false) {
    throw createMemoryError(MEMORY_ERROR_CODES.DISABLED, 'TianGong memory is disabled in settings.');
  }
}

function assertPositiveIntIfDefined(raw, fieldName) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const num = parsePositiveInt(raw);
  if (num === null) {
    throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, `${fieldName} must be a positive integer.`);
  }
  return num;
}

function toCompactMemoryItem(raw) {
  const item = redactMemoryRecord(raw || {});
  return {
    id: Number.isInteger(item.id) && item.id > 0 ? item.id : null,
    key: String(item.key || ''),
    scope: item.scope === 'global' ? 'global' : 'project',
    source: String(item.source || item.scope || 'project'),
    readOnly: Boolean(item.readOnly),
    memoryType: MEMORY_TYPES.includes(item.memoryType) ? item.memoryType : 'lesson',
    title: redactTextForOutput(String(item.title || '')),
    description: redactTextForOutput(String(item.description || '')),
    howToApply: redactTextForOutput(String(item.howToApply || '')),
    pinned: Boolean(item.pinned),
    disabled: Boolean(item.disabled),
    triggers: {
      errorCategories: Array.isArray(item.triggers?.errorCategories) ? [...item.triggers.errorCategories] : [],
      paths: Array.isArray(item.triggers?.paths) ? [...item.triggers.paths] : [],
      keywords: Array.isArray(item.triggers?.keywords) ? [...item.triggers.keywords] : [],
    },
    updatedAt: String(item.updatedAt || ''),
  };
}

function toFullMemoryItem(raw) {
  const item = redactMemoryRecord(raw || {});
  return {
    id: Number.isInteger(item.id) && item.id > 0 ? item.id : null,
    key: String(item.key || ''),
    scope: item.scope === 'global' ? 'global' : 'project',
    source: String(item.source || item.scope || 'project'),
    readOnly: Boolean(item.readOnly),
    memoryType: MEMORY_TYPES.includes(item.memoryType) ? item.memoryType : 'lesson',
    title: redactTextForOutput(String(item.title || '')),
    description: redactTextForOutput(String(item.description || '')),
    body: redactTextForOutput(String(item.body || '')),
    why: redactTextForOutput(String(item.why || '')),
    howToApply: redactTextForOutput(String(item.howToApply || '')),
    triggers: {
      errorCategories: Array.isArray(item.triggers?.errorCategories) ? [...item.triggers.errorCategories] : [],
      paths: Array.isArray(item.triggers?.paths) ? [...item.triggers.paths] : [],
      keywords: Array.isArray(item.triggers?.keywords) ? [...item.triggers.keywords] : [],
    },
    pinned: Boolean(item.pinned),
    disabled: Boolean(item.disabled),
    contentHash: String(item.contentHash || ''),
    updatedAt: String(item.updatedAt || ''),
  };
}

function toSearchMemoryItem(raw) {
  const item = redactMemoryRecord(raw || {});
  return {
    id: Number.isInteger(item.id) && item.id > 0 ? item.id : null,
    key: String(item.key || ''),
    scope: item.scope === 'global' ? 'global' : 'project',
    source: String(item.source || item.scope || 'project'),
    readOnly: Boolean(item.readOnly),
    memoryType: MEMORY_TYPES.includes(item.memoryType) ? item.memoryType : 'lesson',
    title: redactTextForOutput(String(item.title || '')),
    snippet: redactTextForOutput(String(raw?.snippet || '')),
    score: Number.isFinite(Number(raw?.score)) ? Number(raw.score) : 0,
  };
}

function clipRedacted(text, maxChars) {
  const safe = redactTextForOutput(text).replace(/\s+/g, ' ').trim();
  return Array.from(safe).slice(0, maxChars).join('');
}

function makePresentCall(title, args) {
  return {
    card: 'generic',
    title: redactTextForOutput(title),
    kind: 'other',
    rawInput: redactObjectForOutput(args),
  };
}

function makeTextOutput(text) {
  return [{ type: 'text', text: redactTextForOutput(text) }];
}

function requireMemoryService(memoryService) {
  if (!memoryService || typeof memoryService !== 'object') {
    throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'Memory service is unavailable.');
  }
  return memoryService;
}

function formatFullMemoryBlock(item) {
  const lines = [
    `#${item.id ?? '?'} [${item.memoryType}] ${item.title} (${item.scope}/${item.source}${item.readOnly ? ', read-only' : ''}, key=${item.key})`,
  ];
  if (item.description) lines.push(`Summary: ${item.description}`);
  if (item.body) lines.push(`Body:\n${item.body}`);
  if (item.why) lines.push(`Why: ${item.why}`);
  if (item.howToApply) lines.push(`How to apply: ${item.howToApply}`);
  const trigParts = [];
  if (item.triggers?.errorCategories?.length) trigParts.push(`errorCategories=[${item.triggers.errorCategories.join(', ')}]`);
  if (item.triggers?.paths?.length) trigParts.push(`paths=[${item.triggers.paths.join(', ')}]`);
  if (item.triggers?.keywords?.length) trigParts.push(`keywords=[${item.triggers.keywords.join(', ')}]`);
  if (trigParts.length > 0) lines.push(`Triggers: ${trigParts.join('; ')}`);
  return lines.join('\n');
}

/**
 * 构造符合 DSH 0.3.0-rc.1 assertToolDefinition 契约的 5 个记忆工具定义。
 * @param {{ ctx?: object, fallbackCtx?: object, store?: object, memoryService?: object, defaultWorkspaceRoot?: string | (() => string), onWorkspaceResolved?: Function, logger?: object }} [options]
 */
export function createMemoryToolDefinitions({
  ctx,
  fallbackCtx,
  store,
  memoryService,
  defaultWorkspaceRoot = '',
  onWorkspaceResolved,
  logger: _logger,
} = {}) {
  const memorySaveDef = {
    name: 'memory_save',
    host: 'independent',
    description:
      'Save a durable project or global memory (user/feedback/project/reference/lesson). Checks same-scope duplicates and rejects plaintext credentials.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['memoryType', 'title', 'body'],
      properties: {
        scope: {
          type: 'string',
          enum: [...MEMORY_SCOPES],
          default: 'project',
          description: 'Storage scope: "project" (<workspace>/.tiangong-dsh/memory) or "global" (~/.dsh/tiangong/memory).',
        },
        memoryType: {
          type: 'string',
          enum: [...MEMORY_TYPES],
          description: 'Memory classification: user, feedback, project, reference, or lesson.',
        },
        title: {
          type: 'string',
          description: 'Concise memory title (1-80 characters).',
        },
        body: {
          type: 'string',
          description: 'Core guidance or factual body (1-4000 characters).',
        },
        description: {
          type: 'string',
          description: 'Optional one-line summary (up to 200 characters).',
        },
        why: {
          type: 'string',
          description: 'Optional rationale or root cause (up to 1000 characters).',
        },
        howToApply: {
          type: 'string',
          description: 'Optional applicability condition (up to 1000 characters).',
        },
        triggers: TRIGGERS_SCHEMA,
        hosts: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional host identifiers (up to 4).',
        },
        pinned: {
          type: 'boolean',
          default: false,
          description: 'Pin this memory in the session-start index.',
        },
        overwriteDuplicate: {
          type: 'boolean',
          default: false,
          description: 'Set true to update an existing memory in the same scope if the title already exists.',
        },
        workspaceRoot: {
          type: 'string',
          description: 'Optional workspace root override.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['saved', 'duplicate', 'updatedExisting', 'item'],
        properties: {
          saved: { type: 'boolean' },
          duplicate: { type: 'boolean' },
          updatedExisting: { type: 'boolean' },
          item: COMPACT_MEMORY_ITEM_SCHEMA,
        },
      },
      render(_args, value) {
        const item = value?.item || {};
        const suffix = value?.updatedExisting ? ' (updated existing duplicate)' : '';
        return makeTextOutput(
          `Saved memory #${item.id ?? '?'} (${item.key || ''}) [${item.scope || 'project'}/${item.memoryType || 'lesson'}]: ${item.title || ''}${suffix}`,
        );
      },
    },
    presentCall(args) {
      const clipped = typeof args?.title === 'string' ? clipRedacted(args.title, 60) : '';
      const label = clipped ? `Save memory: ${clipped}` : 'Save memory';
      return makePresentCall(label, args);
    },
    async execute(args, exec) {
      await assertMemoryEnabled(store);
      const svc = requireMemoryService(memoryService);
      if (args !== undefined && args !== null && !isPlainRecord(args)) {
        throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'memory_save arguments must be an object.');
      }
      const workspaceRoot = resolveEffectiveWorkspace(
        ctx,
        args,
        exec,
        defaultWorkspaceRoot,
        onWorkspaceResolved,
        fallbackCtx,
      );
      const res = await svc.save({
        ...(isPlainRecord(args) ? args : {}),
        workspaceRoot,
      });
      return {
        saved: true,
        duplicate: Boolean(res?.duplicate),
        updatedExisting: Boolean(res?.updatedExisting),
        item: toCompactMemoryItem(res?.item),
      };
    },
  };

  const memoryUpdateDef = {
    name: 'memory_update',
    host: 'independent',
    description:
      'Update an existing native memory by id or key. Refuses modifying read-only ~/.tiangong memories and rejects plaintext credentials.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: {
          type: 'integer',
          description: 'Numeric memory ID from the session index or search results.',
        },
        key: {
          type: 'string',
          description: 'Unique memory key (e.g. project:1-example.md).',
        },
        memoryType: {
          type: 'string',
          enum: [...MEMORY_TYPES],
          description: 'Updated memory classification.',
        },
        title: {
          type: 'string',
          description: 'Updated title (1-80 characters).',
        },
        body: {
          type: 'string',
          description: 'Updated body (1-4000 characters).',
        },
        description: {
          type: 'string',
          description: 'Updated description (up to 200 characters).',
        },
        why: {
          type: 'string',
          description: 'Updated rationale (up to 1000 characters).',
        },
        howToApply: {
          type: 'string',
          description: 'Updated applicability condition (up to 1000 characters).',
        },
        triggers: TRIGGERS_SCHEMA,
        hosts: {
          type: 'array',
          items: { type: 'string' },
          description: 'Updated host list (up to 4).',
        },
        pinned: {
          type: 'boolean',
          description: 'Pin or unpin this memory.',
        },
        disabled: {
          type: 'boolean',
          description: 'Enable or disable this memory.',
        },
        patch: {
          type: 'object',
          additionalProperties: false,
          description: 'Optional nested patch fields.',
          properties: {
            memoryType: { type: 'string', enum: [...MEMORY_TYPES] },
            title: { type: 'string' },
            body: { type: 'string' },
            description: { type: 'string' },
            why: { type: 'string' },
            howToApply: { type: 'string' },
            triggers: TRIGGERS_SCHEMA,
            hosts: { type: 'array', items: { type: 'string' } },
            pinned: { type: 'boolean' },
            disabled: { type: 'boolean' },
          },
        },
        expectedHash: {
          type: 'string',
          description: 'Optional contentHash for optimistic concurrency verification.',
        },
        workspaceRoot: {
          type: 'string',
          description: 'Optional workspace root override.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['updated', 'item'],
        properties: {
          updated: { type: 'boolean' },
          item: COMPACT_MEMORY_ITEM_SCHEMA,
        },
      },
      render(_args, value) {
        const item = value?.item || {};
        return makeTextOutput(
          `Updated memory #${item.id ?? '?'} (${item.key || ''}) [${item.scope || 'project'}/${item.memoryType || 'lesson'}]: ${item.title || ''}`,
        );
      },
    },
    presentCall(args) {
      const target = args?.key ? String(args.key) : (args?.id !== undefined ? `#${args.id}` : 'memory');
      return makePresentCall(`Update memory ${target}`, args);
    },
    async execute(args, exec) {
      await assertMemoryEnabled(store);
      const svc = requireMemoryService(memoryService);
      if (args !== undefined && args !== null && !isPlainRecord(args)) {
        throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'memory_update arguments must be an object.');
      }
      assertPositiveIntIfDefined(args?.id, 'id');
      const workspaceRoot = resolveEffectiveWorkspace(
        ctx,
        args,
        exec,
        defaultWorkspaceRoot,
        onWorkspaceResolved,
        fallbackCtx,
      );
      const res = await svc.update({
        ...(isPlainRecord(args) ? args : {}),
        workspaceRoot,
      });
      return {
        updated: true,
        item: toCompactMemoryItem(res?.item),
      };
    },
  };

  const memoryForgetDef = {
    name: 'memory_forget',
    host: 'independent',
    description:
      'Delete an existing native memory by id or key. Refuses deleting read-only ~/.tiangong memories.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: {
          type: 'integer',
          description: 'Numeric memory ID to forget.',
        },
        key: {
          type: 'string',
          description: 'Unique memory key to forget.',
        },
        reason: {
          type: 'string',
          description: 'Optional reason for deleting the memory (up to 300 characters).',
        },
        workspaceRoot: {
          type: 'string',
          description: 'Optional workspace root override.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['deleted', 'id', 'key'],
        properties: {
          deleted: { type: 'boolean' },
          id: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
          key: { type: 'string' },
        },
      },
      render(_args, value) {
        return makeTextOutput(`Forgot memory #${value?.id ?? '?'} (${value?.key || ''}).`);
      },
    },
    presentCall(args) {
      const target = args?.key ? String(args.key) : (args?.id !== undefined ? `#${args.id}` : 'memory');
      return makePresentCall(`Forget memory ${target}`, args);
    },
    async execute(args, exec) {
      await assertMemoryEnabled(store);
      const svc = requireMemoryService(memoryService);
      if (args !== undefined && args !== null && !isPlainRecord(args)) {
        throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'memory_forget arguments must be an object.');
      }
      assertPositiveIntIfDefined(args?.id, 'id');
      if (args?.reason !== undefined && args?.reason !== null) {
        if (typeof args.reason !== 'string') {
          throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'reason must be a string.');
        }
        assertNoSecretsInMemoryInput({ reason: args.reason });
      }
      const workspaceRoot = resolveEffectiveWorkspace(
        ctx,
        args,
        exec,
        defaultWorkspaceRoot,
        onWorkspaceResolved,
        fallbackCtx,
      );
      const res = await svc.forget({
        id: args?.id,
        key: args?.key,
        reason: args?.reason || '',
        workspaceRoot,
      });
      return {
        deleted: Boolean(res?.deleted),
        id: Number.isInteger(res?.id) ? res.id : null,
        key: String(res?.key || ''),
      };
    },
  };

  const memoryGetDef = {
    name: 'memory_get',
    host: 'independent',
    description:
      'Fetch full redacted memory details (body, why, howToApply, triggers) by id, key, or batch ids (up to 10).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: {
          type: 'integer',
          description: 'Numeric memory ID.',
        },
        key: {
          type: 'string',
          description: 'Unique memory key.',
        },
        ids: {
          type: 'array',
          items: {
            oneOf: [{ type: 'integer' }, { type: 'string' }],
          },
          description: 'Batch of numeric IDs or string keys (up to 10 items).',
        },
        workspaceRoot: {
          type: 'string',
          description: 'Optional workspace root override.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['found', 'item', 'items'],
        properties: {
          found: { type: 'boolean' },
          item: {
            oneOf: [FULL_MEMORY_ITEM_SCHEMA, { type: 'null' }],
          },
          items: {
            type: 'array',
            items: FULL_MEMORY_ITEM_SCHEMA,
          },
        },
      },
      render(_args, value) {
        const list = Array.isArray(value?.items) ? value.items : [];
        if (list.length === 0) {
          return makeTextOutput('No matching memory found.');
        }
        return makeTextOutput(list.map(formatFullMemoryBlock).join('\n\n---\n\n'));
      },
    },
    presentCall(args) {
      let target = 'memory';
      if (Array.isArray(args?.ids) && args.ids.length > 0) {
        target = `${args.ids.length} memories`;
      } else if (args?.key) {
        target = String(args.key);
      } else if (args?.id !== undefined) {
        target = `#${args.id}`;
      }
      return makePresentCall(`Get memory ${target}`, args);
    },
    async execute(args, exec) {
      await assertMemoryEnabled(store);
      const svc = requireMemoryService(memoryService);
      if (args !== undefined && args !== null && !isPlainRecord(args)) {
        throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'memory_get arguments must be an object.');
      }
      assertPositiveIntIfDefined(args?.id, 'id');
      if (args?.ids !== undefined) {
        if (!Array.isArray(args.ids)) {
          throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'ids must be an array.');
        }
        if (args.ids.length > MEMORY_LIMITS.maxGetIds) {
          throw createMemoryError(
            MEMORY_ERROR_CODES.VALIDATION,
            `ids exceeds maximum of ${MEMORY_LIMITS.maxGetIds} items.`,
            { maxGetIds: MEMORY_LIMITS.maxGetIds },
          );
        }
      }
      const workspaceRoot = resolveEffectiveWorkspace(
        ctx,
        args,
        exec,
        defaultWorkspaceRoot,
        onWorkspaceResolved,
        fallbackCtx,
      );
      const res = await svc.get({
        id: args?.id,
        key: args?.key,
        ids: args?.ids,
        workspaceRoot,
      });
      const raw = Array.isArray(res?.items) ? res.items : [];
      const items = raw.map(toFullMemoryItem);
      const expectedByKey = new Map(raw.filter(i=>!i.readOnly && !i.disabled).map(i=>[i.key,i]));
      if (expectedByKey.size && typeof svc.recordHits==='function') {
        try { await svc.recordHits([...expectedByKey.keys()],{workspaceRoot,expectedByKey,explicit:true}); }
        catch { /* 命中统计不改变读取结果。 */ }
      }
      return {
        found: items.length > 0,
        item: items[0] ?? null,
        items,
      };
    },
  };

  const memorySearchDef = {
    name: 'memory_search',
    host: 'independent',
    description:
      'Search memories by query, scope, or memoryType. Returns compact redacted summaries; call memory_get for full content.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          default: '',
          description: 'Search query string (keywords, ID, or phrase).',
        },
        scope: {
          type: 'string',
          enum: ['all', 'project', 'global'],
          default: 'all',
          description: 'Scope filter: all, project, or global.',
        },
        type: {
          type: 'string',
          enum: ['all', ...MEMORY_TYPES],
          default: 'all',
          description: 'Optional memoryType filter.',
        },
        limit: {
          type: 'integer',
          default: MEMORY_LIMITS.defaultSearchLimit,
          description: 'Maximum results to return (1-50).',
        },
        includeDisabled: {
          type: 'boolean',
          default: false,
          description: 'Whether to include disabled memories.',
        },
        workspaceRoot: {
          type: 'string',
          description: 'Optional workspace root override.',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['items', 'total'],
        properties: {
          items: {
            type: 'array',
            items: SEARCH_MEMORY_ITEM_SCHEMA,
          },
          total: { type: 'integer' },
        },
      },
      render(_args, value) {
        const list = Array.isArray(value?.items) ? value.items : [];
        if (list.length === 0) {
          return makeTextOutput('No matching memories found.');
        }
        const lines = list.map((item) => {
          const ro = item.readOnly ? ', read-only' : '';
          const snippet = item.snippet ? ` — ${item.snippet}` : '';
          return `#${item.id ?? '?'} [${item.memoryType}] ${item.title} (${item.scope}/${item.source}${ro}, score=${item.score})${snippet}`;
        });
        return makeTextOutput(`Found ${value?.total ?? list.length} memory match(es):\n${lines.join('\n')}`);
      },
    },
    presentCall(args) {
      const clipped = typeof args?.query === 'string' ? clipRedacted(args.query, 60) : '';
      const q = clipped ? `: ${clipped}` : '';
      return makePresentCall(`Search memories${q}`, args);
    },
    async execute(args, exec) {
      await assertMemoryEnabled(store);
      const svc = requireMemoryService(memoryService);
      if (args !== undefined && args !== null && !isPlainRecord(args)) {
        throw createMemoryError(MEMORY_ERROR_CODES.VALIDATION, 'memory_search arguments must be an object.');
      }
      if (args?.limit !== undefined) {
        const num = Number(args.limit);
        if (!Number.isInteger(num) || num < 1 || num > MEMORY_LIMITS.maxSearchLimit) {
          throw createMemoryError(
            MEMORY_ERROR_CODES.VALIDATION,
            `limit must be an integer between 1 and ${MEMORY_LIMITS.maxSearchLimit}.`,
            { min: 1, max: MEMORY_LIMITS.maxSearchLimit },
          );
        }
      }
      const workspaceRoot = resolveEffectiveWorkspace(
        ctx,
        args,
        exec,
        defaultWorkspaceRoot,
        onWorkspaceResolved,
        fallbackCtx,
      );
      const res = await svc.search({
        query: typeof args?.query === 'string' ? args.query : '',
        workspaceRoot,
        scope: typeof args?.scope === 'string' ? args.scope : 'all',
        type: typeof args?.type === 'string' && args.type !== 'all' ? args.type : '',
        limit: args?.limit ?? MEMORY_LIMITS.defaultSearchLimit,
        includeDisabled: Boolean(args?.includeDisabled),
      });
      return {
        items: (Array.isArray(res?.items) ? res.items : []).map(toSearchMemoryItem),
        total: Number.isFinite(Number(res?.total)) ? Math.trunc(Number(res.total)) : 0,
      };
    },
  };

  return [
    memorySaveDef,
    memoryUpdateDef,
    memoryForgetDef,
    memoryGetDef,
    memorySearchDef,
  ];
}

function isToolAlreadyRegistered(toolsService, toolName) {
  try {
    if (typeof toolsService.registered === 'function' && toolsService.registered(toolName)) {
      return true;
    }
    if (typeof toolsService.get === 'function' && toolsService.get(toolName)) {
      return true;
    }
    if (typeof toolsService.listTools === 'function') {
      const list = toolsService.listTools();
      if (Array.isArray(list)) {
        return list.some((item) => (typeof item === 'string' ? item === toolName : item?.name === toolName));
      }
      if (list instanceof Set) {
        return list.has(toolName);
      }
      if (list && typeof list[Symbol.iterator] === 'function') {
        for (const item of list) {
          if ((typeof item === 'string' ? item : item?.name) === toolName) return true;
        }
      }
    }
  } catch {
    // 冲突检测异常时放行注册，由 tools.register 自行决定
  }
  return false;
}

/**
 * 向 DSH ctx.tools 注册 5 个记忆工具；若已有同名工具则记录告警并跳过。
 * 返回幂等清理函数，卸载时逆序注销全部已注册工具。
 */
export function installMemoryTools(
  ctx,
  { store, memoryService, defaultWorkspaceRoot = '', onWorkspaceResolved, fallbackCtx, logger, onSaveResult } = {},
) {
  const activeLogger = logger ?? (typeof ctx?.logger === 'function' ? ctx.logger('tiangong-tools') : ctx?.logger);
  const toolsService = getService(ctx, 'tools');

  if (!toolsService || typeof toolsService.register !== 'function') {
    activeLogger?.warn?.('[tiangong-tools] DSH tools service is unavailable; skipping memory tool registration.');
    return () => {};
  }

  const definitions = createMemoryToolDefinitions({
    ctx,
    fallbackCtx,
    store,
    memoryService,
    defaultWorkspaceRoot,
    onWorkspaceResolved,
    logger: activeLogger,
  });

  const disposers = [];

  for (const def of definitions) {
    if (isToolAlreadyRegistered(toolsService, def.name)) {
      activeLogger?.warn?.(`[tiangong-tools] Tool "${def.name}" is already registered; skipping conflict.`);
      continue;
    }

    try {
      const tool = def.name === 'memory_save' && onSaveResult ? {
        ...def,
        async execute(args, exec) {
          try {
            const result = await def.execute(args, exec);
            onSaveResult(exec, 'saved');
            return result;
          } catch (error) {
            onSaveResult(exec, error?.code);
            throw error;
          }
        },
      } : def;
      const cleanup = toolsService.register(tool);
      disposers.push(() => {
        if (typeof cleanup === 'function') {
          cleanup();
        } else if (typeof cleanup?.dispose === 'function') {
          cleanup.dispose();
        } else if (typeof toolsService.unregister === 'function') {
          toolsService.unregister(def.name);
        }
      });
    } catch (err) {
      activeLogger?.warn?.(`[tiangong-tools] Failed to register tool "${def.name}": ${err?.message ?? err}`);
    }
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    while (disposers.length > 0) {
      const fn = disposers.pop();
      try {
        fn();
      } catch {
        // 卸载清理尽力而为，不阻断后续工具注销
      }
    }
  };
}
