/**
 * 天工 DSH（@erii0811/tiangong-dsh）共享常量、默认配置与轻量 Schema 工具（Wave 0 冻结契约）
 * - Host 与 Client 共用，零第三方依赖
 */

export const PACKAGE_NAME = '@erii0811/tiangong-dsh';
export const PLUGIN_ID = 'tiangong';
export const HOST_PLUGIN_NAME = 'tiangong-dsh-host';
export const CLIENT_PLUGIN_NAME = 'tiangong-dsh-client';
export const LOCALE_NAMESPACE = 'tiangong';
export const PLUGIN_VERSION = '0.1.0-alpha.0';

/** Host <-> Client RPC 载体路由前缀（对应 /api/tiangong-dsh/<channel>） */
export const RPC_PREFIX = 'tiangong-dsh';
export const RPC_CHANNELS = Object.freeze({
  probe: '/probe',
  memory: '/memory',
  settings: '/settings',
  usage: '/usage',
});

/** DSH Client 槽位与面板标识 */
export const SLOTS = Object.freeze({
  sidebarPanelId: 'tiangong',
  sidebarOrder: 20,
  mainPanelKey: 'tiangong',
  settingsSectionId: 'tiangong',
  settingsOrder: 25,
  pluginDetailActionId: 'tiangong-open',
  rightTabId: '@erii0811/tiangong-dsh:context',
  rightTabKind: 'tiangong-context',
  turnTailId: 'tiangong-turn-tail',
});

/** DSH Host 投影与存储域标识 */
export const STORAGE_DOMAIN_NAME = 'tiangong_dsh';
export const STORAGE_DOMAIN_VERSION = 1;
export const USAGE_PROJECTION_KEY = 'tiangongUsage';
export const USAGE_PROJECTION_VERSION = 1;
export const MEMORY_PROMPT_SECTION_NAME = 'tiangong:memory-index';
export const MEMORY_PROMPT_SECTION_ORDER = 1200;
export const REMINDER_MESSAGE_SOURCE_KIND = 'plugin:tiangong-dsh';

/** 记忆目录约定（项目级与全局级双根） */
export const PROJECT_MEMORY_REL_DIR = '.tiangong-dsh/memory';
export const GLOBAL_MEMORY_REL_DIR = 'tiangong/memory';

export const MEMORY_TYPES = Object.freeze(['user', 'feedback', 'project', 'reference', 'lesson']);
export const MEMORY_SCOPES = Object.freeze(['project', 'global']);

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
    memory: {
      enabled: true,
      injectIndex: true,
      maxIndexTokens: 2000,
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
