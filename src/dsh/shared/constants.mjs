/**
 * 天工 DSH（@erii0811/tiangong-dsh）共享常量、默认配置与轻量 Schema 工具（M1 Wave 0 冻结契约）
 * - Host 与 Client 共用，零第三方依赖
 */

export const PACKAGE_NAME = '@erii0811/tiangong-dsh';
export const PLUGIN_ID = 'tiangong';
export const HOST_PLUGIN_NAME = 'tiangong-dsh-host';
export const CLIENT_PLUGIN_NAME = 'tiangong-dsh-client';
export const LOCALE_NAMESPACE = 'tiangong';
export const PLUGIN_VERSION = '0.3.0';
export const UPSTREAM_MODULES_COUNT = 14;

/** Host <-> Client RPC 载体路由前缀（对应 /api/tiangong-dsh/<channel>） */
export const RPC_PREFIX = 'tiangong-dsh';
export const RPC_CHANNELS = Object.freeze({
  probe: '/probe',
  memory: '/memory',
  settings: '/settings',
  usage: '/usage',
  devServers: '/dev-servers',
  guards: '/guards',
  engineering: '/engineering',
});

/** M1 RPC 方法契约常量 */
export const MEMORY_RPC_METHODS = Object.freeze({
  list: 'memory.list',
  get: 'memory.get',
  save: 'memory.save',
  update: 'memory.update',
  forget: 'memory.forget',
  search: 'memory.search',
  pin: 'memory.pin',
  setDisabled: 'memory.setDisabled',
  stats: 'memory.stats',
});

export const SETTINGS_RPC_METHODS = Object.freeze({
  get: 'settings.get',
  update: 'settings.update',
  reset: 'settings.reset',
});

/** M4 开发服务器 RPC 方法契约常量 */
export const DEV_SERVER_RPC_METHODS = Object.freeze({
  list: 'devServers.list',
  configure: 'devServers.configure',
  start: 'devServers.start',
  stop: 'devServers.stop',
  logs: 'devServers.logs',
});

/** M5 守卫审计与静默 RPC 方法契约常量 */
export const GUARD_RPC_METHODS = Object.freeze({
  auditList: 'guards.auditList',
  auditClear: 'guards.auditClear',
  silenceStatus: 'guards.silenceStatus',
  silenceSet: 'guards.silenceSet',
});

/** M4 开发服务器工具名称（注册至 DSH ctx.tools） */
export const DEV_SERVER_TOOL_NAMES = Object.freeze([
  'dev_server_list',
  'dev_server_configure',
  'dev_server_start',
  'dev_server_stop',
  'dev_server_logs',
]);

/** M4 开发服务器配置文件相对路径（仅写 DSH 隔离路径，只读继承 .tiangong/launch.json） */
export const DEV_SERVER_CONFIG_REL_PATH = '.tiangong-dsh/launch.json';
export const LEGACY_DEV_SERVER_CONFIG_REL_PATH = '.tiangong/launch.json';

/** DSH Client 槽位与面板标识 */
export const SLOTS = Object.freeze({
  sidebarPanelId: 'tiangong',
  sidebarTrailingId: 'tiangong',
  sidebarOrder: 20,
  mainPanelKey: 'tiangong',
  settingsSectionId: 'tiangong',
  settingsOrder: 25,
  pluginDetailActionId: 'tiangong-open',
  rightTabId: '@erii0811/tiangong-dsh:context',
  rightTabKind: 'tiangong-context',
  turnTailId: 'tiangong-turn-tail',
  composerMemoryId: 'tiangong-composer-memory',
  sessionMemorySectionId: 'tiangong-session-memory',
  sessionMemoryOrder: 120,
});

/** DSH Host 投影与存储域标识 */
export const STORAGE_DOMAIN_NAME = 'tiangong_dsh';
export const STORAGE_DOMAIN_VERSION = 1;
export const STORAGE_TABLES = Object.freeze({
  memoryMeta: 'memory_meta',
  usageSummary: 'usage_summary',
});

export const USAGE_PROJECTION_KEY = 'tiangongUsage';
export const USAGE_PROJECTION_VERSION = 3;
export const MEMORY_PROMPT_SECTION_NAME = 'tiangong:memory-index';
export const MEMORY_PROMPT_SECTION_ORDER = 1200;
export const PROTOCOL_PROMPT_SECTION_NAME = 'tiangong:protocol';
export const PROTOCOL_PROMPT_SECTION_ORDER = 1150;
export const REMINDER_MESSAGE_SOURCE_KIND = 'plugin:tiangong-dsh';

/** M5 守卫独立存储域、限制与枚举契约常量 */
export const GUARD_STORAGE_DOMAIN_NAME = 'tiangong_dsh_guards';
export const GUARD_STORAGE_DOMAIN_VERSION = 1;
export const GUARD_STORAGE_TABLES = Object.freeze({
  auditEntries: 'audit_entries',
});

export const GUARD_LIMITS = Object.freeze({
  maxAuditEntries: 200,
  defaultSilenceMs: 3600_000,
  maxSilenceMs: 86_400_000,
  maxTargetChars: 160,
  maxReasonChars: 400,
  defaultMaxGitAskPerTurn: 1,
  minMaxGitAskPerTurn: 0,
  maxMaxGitAskPerTurn: 3,
  defaultMinReviewFiles: 3,
  minReviewFiles: 1,
  maxReviewFiles: 20,
  defaultMinReviewLines: 60,
  minReviewLines: 10,
  maxReviewLines: 2000,
});

export const REPO_HYGIENE_PERSONAL_PATH_MODES = Object.freeze(['remote_only', 'always', 'warn_only']);
export const GUARD_AUDIT_ACTIONS = Object.freeze(['deny', 'ask', 'allow', 'remind', 'silent_skip']);
export const GUARD_AUDIT_HOOKS = Object.freeze(['pre-execute', 'post-execute', 'pre-step', 'turn-end']);
export const NON_SILENCEABLE_GUARD_RULES = Object.freeze([
  'safety_fence_fs',
  'safety_fence_secret',
  'safety_fence_sql',
  'safety_fence_git',
]);
export const GUARD_ESCAPE_MARKERS = Object.freeze({
  allowDanger: '#allow-danger',
  skipReview: '#skip-review',
  skipHygiene: '#skip-hygiene',
  skipVerify: '#skip-verify',
});

/** 记忆目录约定（项目级与全局级双根） */
export const PROJECT_MEMORY_REL_DIR = '.tiangong-dsh/memory';
export const GLOBAL_MEMORY_REL_DIR = 'tiangong/memory';

export const MEMORY_TYPES = Object.freeze(['user', 'feedback', 'project', 'reference', 'lesson']);
export const MEMORY_SCOPES = Object.freeze(['project', 'global']);
export const MEMORY_SOURCE_KINDS = Object.freeze(['project', 'global', 'legacy-global', 'legacy-project', 'personal']);
export const MEMORY_TRIGGER_KINDS_V1 = Object.freeze(['error_category', 'path', 'keyword']);
export const SIDEBAR_TRAILING_MODES = Object.freeze(['todayTokens', 'memoryCount', 'none']);

/** M1 暴露给模型的 5 个记忆工具名称 */
export const MEMORY_TOOL_NAMES = Object.freeze([
  'memory_save',
  'memory_update',
  'memory_forget',
  'memory_get',
  'memory_search',
]);

/** 记忆读写、注入与查询硬上限 */
export const MEMORY_LIMITS = Object.freeze({
  defaultMaxIndexTokens: 2000,
  minMaxIndexTokens: 200,
  maxMaxIndexTokens: 8000,
  maxTitleChars: 80,
  maxDescriptionChars: 200,
  maxBodyChars: 4000,
  maxWhyChars: 1000,
  maxHowChars: 1000,
  maxTriggerValues: 10,
  maxTriggerValueChars: 160,
  maxHosts: 4,
  maxReasonChars: 300,
  defaultSearchLimit: 10,
  maxSearchLimit: 50,
  maxGetIds: 10,
  maxSessionCacheEntries: 500,
});

/** 默认参考模型价格表（CNY / 1M tokens；仅作用户可编辑预设，默认关闭） */
export const DEFAULT_PRICE_TABLE = Object.freeze({
  'deepseek-chat': Object.freeze({
    inputPer1M: 2.0,
    cacheHitPer1M: 0.2,
    cacheWritePer1M: 2.0,
    outputPer1M: 3.0,
  }),
  'deepseek-reasoner': Object.freeze({
    inputPer1M: 2.0,
    cacheHitPer1M: 0.2,
    cacheWritePer1M: 2.0,
    outputPer1M: 3.0,
  }),
  'deepseek-flash': Object.freeze({
    inputPer1M: 1.0,
    cacheHitPer1M: 0.1,
    cacheWritePer1M: 1.0,
    outputPer1M: 2.0,
  }),
});

/** 插件默认配置 */
export function createDefaultSettings() {
  return {
    officialSkills: { testCraft: true, kbInit: true, kbSync: true, kbAudit: true,
      evolve: true, skillCraft: true, repoWatch: true, review: true, uiCraft: true, pause: true, resume: true, handoff: true },
    memory: {
      enabled: true,
      injectIndex: true,
      maxIndexTokens: MEMORY_LIMITS.defaultMaxIndexTokens,
      remindersEnabled: true,
      mountLegacyTiangong: false,
      legacyTiangongPath: '',
    },
    ui: {
      sidebarTrailing: 'todayTokens', // 'todayTokens' | 'memoryCount' | 'none'
      showTurnTail: true,
    },
    usage: {
      costEnabled: false,
      currency: 'CNY',
      priceTable: structuredClone(DEFAULT_PRICE_TABLE),
      balanceAlertThreshold: 0,
    },
    guards: {
      commandRetryEnabled: true,
      dangerousCommandEnabled: true,
      commitReviewEnabled: true,
      dangerousGitMaxAskPerTurn: GUARD_LIMITS.defaultMaxGitAskPerTurn,
      repoHygieneEnabled: true,
      repoHygienePersonalPaths: 'remote_only',
      commitReviewMinFiles: GUARD_LIMITS.defaultMinReviewFiles,
      commitReviewMinLines: GUARD_LIMITS.defaultMinReviewLines,
      liveVerificationEnabled: true,
      protocolInjectEnabled: true,
    },
  };
}

/**
 * 轻量鸭子类型 Schema 包装器，兼容 DSH storageDomain 与 sessionProjections 的 .parse() / .safeParse() 契约，
 * 避免在插件运行期引入第三方 zod 依赖。
 */
export function createSchema(validator, label = 'value') {
  return Object.freeze({
    parse(input) {
      const result = validator(input);
      if (!result.ok) {
        throw new Error(`Invalid ${label}: ${result.error || 'validation failed'}`);
      }
      return result.value;
    },
    safeParse(input) {
      try {
        const result = validator(input);
        if (!result.ok) {
          return { success: false, error: new Error(`Invalid ${label}: ${result.error || 'validation failed'}`) };
        }
        return { success: true, data: result.value };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err : new Error(String(err)) };
      }
    },
  });
}
