/**
 * 天工（TianGong）主动演进与项目策略共享契约常量
 * 零外部依赖，供 settings、Hook、Sidecar、CLI 与项目策略模块统一引用
 */

/**
 * JSON 文件（memory-index.json、workspace.json 等）的结构版本
 */
export const EVOLUTION_SCHEMA_VERSION = 1;

/**
 * evolution.db 的库结构版本（v2：统一记忆索引、触发器、证据账本、修订历史、提炼报告）
 */
export const EVOLUTION_DB_SCHEMA_VERSION = 2;

export const SIGNAL_TYPES = Object.freeze([
  'cmd_fail',
  'cmd_fail_then_fix',
  'repeat_file_edit',
  'gate_intercept',
  'escape_hatch',
  'inject',
  'inject_outcome',
  'memory_hit',
  'user_correction',
  'memory_intent',
  'user_feedback'
]);

/**
 * 需经 /evolve 语义提炼审阅消化的原始摩擦信号类型（确定性挖掘不会消费）
 */
export const EVOLVE_SIGNAL_TYPES = Object.freeze([
  'cmd_fail',
  'repeat_file_edit',
  'gate_intercept',
  'review_defect'
]);

/**
 * 一键语义提炼会话的标题前缀与首条提示词特征串（采集器据此排除提炼会话自身产生的摩擦）
 */
export const EVOLVE_CONVERSATION_TITLE_PREFIX = '天工语义提炼：';
export const EVOLVE_PROMPT_MARKER = '天工主动演进语义提炼';

export const MEMORY_SCOPES = Object.freeze([
  'project_private',
  'project_shared',
  'stack',
  'global'
]);

/**
 * 记忆来源：native 为天工自己的记忆（文件或仓库共享经验），external 为外部只读导入（如 Claude 项目记忆）
 */
export const MEMORY_SOURCE_TYPES = Object.freeze([
  'native',
  'external'
]);

export const MEMORY_STATUSES = Object.freeze([
  'active',
  'stale',
  'archived'
]);

/**
 * 记忆类型（§4.1）：user / feedback / project / reference，另加天工特有的 lesson
 */
export const MEMORY_TYPES = Object.freeze([
  'user',
  'feedback',
  'project',
  'reference',
  'lesson'
]);

/**
 * 送达强度档位（§4.2）：T0–T2 为软档位（按证据自动调整），T3–T4 为硬档位（只出提案）
 */
export const MEMORY_TIERS = Object.freeze(['T0', 'T1', 'T2', 'T3', 'T4']);
export const DEFAULT_MEMORY_TIER = 'T1';

/**
 * 健康状态（§8.2）：观察中、有效、漏送、误送、守不住、有冲突、过时、闲置、归档
 */
export const MEMORY_HEALTH_STATES = Object.freeze([
  'observing',
  'effective',
  'under_delivered',
  'over_delivered',
  'not_holding',
  'conflicted',
  'outdated',
  'idle',
  'archived'
]);

/**
 * 治理方式（§4.4）：auto 为当场自动记下（项目记忆），approved 为经审批入库
 */
export const MEMORY_GOVERNANCE = Object.freeze(['auto', 'approved']);

/**
 * 触发器类别（§4.3）：报错类别、精确指纹、命令模式、路径、关键词、行为条件
 */
export const MEMORY_TRIGGER_KINDS = Object.freeze([
  'error_category',
  'fingerprint',
  'command',
  'path',
  'keyword',
  'behavior'
]);

/**
 * 证据账本事件（§8.1）与送达渠道（§6.6）
 */
export const MEMORY_EVENT_TYPES = Object.freeze([
  'created',
  'updated',
  'forgotten',
  'restored',
  'delivered',
  'used',
  'held',
  'failed',
  'missed',
  'misdelivered',
  'corrected',
  'guard_block',
  'guard_pass',
  'guard_false_block',
  'anchor_verified',
  'anchor_broken'
]);

export const MEMORY_DELIVERY_CHANNELS = Object.freeze([
  'session_start',
  'dispatch_brief',
  'context_reminder',
  'guard',
  'memory_get',
  'memory_search'
]);

export const INBOX_TARGET_KINDS = Object.freeze([
  'memory_private',
  'memory_shared',
  'memory_stack',
  'memory_global',
  'memory_update',
  'hygiene_rule',
  'checklist_item',
  'skill_draft',
  'tiangong_calibration',
  'stale_cleanup'
]);

export const INBOX_STATUSES = Object.freeze([
  'pending',
  'approved',
  'rejected'
]);

export const PROJECT_PROFILES = Object.freeze([
  'heavy_engineering',
  'light_mode'
]);

/**
 * 仓库共享层（.tiangong/policy.json）允许覆盖的 10 个白名单键
 */
export const REPO_POLICY_ALLOWED_KEYS = Object.freeze([
  'dailyReview.commitGateEnabled',
  'dailyReview.stopGateEnabled',
  'dailyReview.minSubstantiveFiles',
  'dailyReview.minChangedLines',
  'liveVerification.enabled',
  'liveVerification.stopGateEnabled',
  'swarmWorkflow.requireBlueprintGate',
  'uiCraft.autoInjectEnabled',
  'sculta3d.autoInjectEnabled',
  'repoHygiene.reviewAttachEnabled'
]);

/**
 * 仓库共享层仅允许按最小值方向收紧（>= 全局值）的整数键
 */
export const REPO_POLICY_TIGHTEN_MIN_KEYS = Object.freeze([
  'dailyReview.minSubstantiveFiles',
  'dailyReview.minChangedLines'
]);

/**
 * 仓库共享层硬拒绝覆盖的精确键名
 */
export const POLICY_HARD_DENIED_KEYS = Object.freeze([
  'blockThirdPartyPool',
  'quota.blockThirdPartyPool',
  'repoHygiene.commitGateEnabled',
  'repoHygiene.blockPersonalPaths',
  'repoHygiene.maxRuleWarnBytes',
  'repoHygiene.maxRuleBlockBytes'
]);

/**
 * 仓库共享层硬拒绝覆盖的键前缀
 */
export const POLICY_HARD_DENIED_PREFIXES = Object.freeze([
  'cacheProtection.',
  'safetyFence.',
  'evolution.',
  'autoUpdate.'
]);

// 信号、记忆索引、演进提案与策略文件的尺寸及数量上限
export const MAX_SIGNAL_LINE_BYTES = 4096;
export const MAX_PENDING_SIGNALS_READ_BYTES = 4 * 1024 * 1024;
export const MAX_PENDING_SIGNALS_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_MEMORY_INDEX_ENTRIES = 200;
export const MAX_MEMORY_INDEX_BYTES = 98304;
export const MAX_INDEX_GUIDANCE_CHARS = 120;
export const MAX_FULL_GUIDANCE_CHARS = 800;
export const MAX_MEMORY_TITLE_CHARS = 120;
export const MAX_PROPOSAL_RATIONALE_CHARS = 400;
export const MAX_MEMORY_GLOBS = 10;
export const MAX_MEMORY_ERROR_SIGNATURES = 10;
export const MAX_MEMORY_KEYWORDS = 10;
export const MAX_HYGIENE_RULE_PATTERN_CHARS = 256;
export const MAX_HYGIENE_RULE_MESSAGE_CHARS = 200;
export const MAX_HYGIENE_RULE_FILES = 10;
export const MAX_SKILL_DRAFT_BYTES = 65536;
export const MAX_STACK_TAGS = 8;
export const MAX_STACK_TAG_LEN = 32;
export const MAX_REPO_POLICY_BYTES = 65536;
export const MAX_ANCHOR_SNIPPET_CHARS = 80;
export const ANCHOR_MATCH_PREFIX_CHARS = 24;
export const SIGNAL_RETENTION_DAYS = 90;
export const MAX_SIGNALS_PER_WORKSPACE = 50000;

// 即时记忆（MCP memory_*）入参上限
export const MAX_MEMORY_SAVE_TITLE_CHARS = 80;
export const MAX_MEMORY_DESCRIPTION_CHARS = 200;
export const MAX_MEMORY_BODY_CHARS = 4000;
export const MAX_MEMORY_WHY_CHARS = 1000;
export const MAX_MEMORY_HOW_CHARS = 1000;
export const MAX_MEMORY_TRIGGER_VALUES = 10;
export const MAX_MEMORY_TRIGGER_VALUE_CHARS = 160;
export const MAX_MEMORY_HOSTS = 4;
export const MAX_MEMORY_REASON_CHARS = 300;
export const MEMORY_REVIEW_DAYS = 90;
