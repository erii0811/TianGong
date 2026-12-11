/**
 * 天工（TianGong）记忆送达的纯函数层（§6.1 开局补注、子会话精简版，§6.3 情境提醒）
 * - 零 I/O、零第三方依赖：Hook、回放工具与单测共用，保证线上送达与验收回放走同一套规则
 * - token 估算按 §6.1 的校准公式（中文字符与全角标点 1 token、其他字符 0.16 token，另加注入包装），不依赖分词器
 */

import {
  COMMAND_WRITING_ERROR_CATEGORIES,
  DELIVERY_HOST_ID,
  INJECTION_WRAPPER_TOKENS,
  SESSION_START_CONDITION_CHARS,
  SESSION_START_MAX_LINES,
  SESSION_START_TITLE_CHARS,
  SESSION_START_TOKEN_TARGET,
  SUBSESSION_CONDITION_CHARS,
  SUBSESSION_MAX_COMMAND_LESSONS,
  SUBSESSION_MAX_LINES,
  SUBSESSION_TITLE_CHARS,
  SUBSESSION_TOKEN_TARGET
} from './evolution-contract.mjs';

const TYPE_ORDER = Object.freeze({ feedback: 0, user: 1, lesson: 2, project: 3, reference: 4 });

/**
 * Shell 类经验的分类名（如 powershell_quoting、bash_heredoc）：产品迁移据此为旧经验标注宿主，补注据此识别命令写法经验
 */
export const HOST_SHELL_CATEGORY_RE = /(?:^|_)(?:powershell|pwsh|shell|cmd|bash)(?:_|$)/i;
const MIN_RELEVANCE_SCORE = 2;
const DEFAULT_REMINDER_MAX_CHARS = 1200;

export const SESSION_START_HEADER = '【天工记忆索引】本会话可用的记忆（项目与全局）。用到时按编号 memory_get 取全文，发现不对或过时当场 memory_update / memory_forget 修订：';
export const SUBAGENT_HEADER = '【天工记忆·与本任务相关】需要全文时按编号 memory_get 读取，发现不对或过时当场修订：';
export const DISPATCH_BRIEF_MARKER = '【天工记忆·派工补注】';
export const DISPATCH_BRIEF_HEADER = `${DISPATCH_BRIEF_MARKER}与本任务相关的记忆。你不能调用 memory_* 工具：需要全文时用 read_file 读取所附文件；要记下的新经验写进回报，由主会话代记。`;

// =============================================================================
// token 估算与文本工具
// =============================================================================

function isFullTokenCodePoint(cp) {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x20000 && cp <= 0x2ffff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x3000 && cp <= 0x303f) ||
    (cp >= 0xff00 && cp <= 0xffef) ||
    cp === 0x2014 || cp === 0x2026 ||
    cp === 0x2018 || cp === 0x2019 || cp === 0x201c || cp === 0x201d
  );
}

/**
 * 按 §6.1 公式估算一段注入文本的 token：中文字符与全角标点（含破折号、省略号、中文引号）按 1，其他字符按 0.16，另加注入包装
 */
export function estimateInjectionTokens(text, { wrapper = INJECTION_WRAPPER_TOKENS } = {}) {
  let full = 0;
  let other = 0;
  for (const ch of String(text ?? '')) {
    if (isFullTokenCodePoint(ch.codePointAt(0))) full += 1;
    else other += 1;
  }
  return Math.ceil(full + other * 0.16 + Number(wrapper || 0));
}

function oneLine(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * 按字符（码点）截断，超出时保留 maxChars 个字符并加省略号
 */
export function truncateChars(text, maxChars) {
  const chars = Array.from(oneLine(text));
  if (!Number.isFinite(maxChars) || chars.length <= maxChars) return chars.join('');
  return `${chars.slice(0, Math.max(0, maxChars)).join('').trimEnd()}…`;
}

function lowerList(list) {
  return (Array.isArray(list) ? list : []).map((v) => String(v ?? '').trim().toLowerCase()).filter(Boolean);
}

// =============================================================================
// 送达范围：宿主过滤、排序与适用条件
// =============================================================================

/**
 * 记忆是否送达给当前宿主：hosts 为空时对所有宿主送达，非空时只送达给列出的宿主
 */
export function hostAllows(entry, host = DELIVERY_HOST_ID) {
  const hosts = lowerList(entry?.hosts);
  return hosts.length === 0 || hosts.includes(String(host || '').toLowerCase());
}

/**
 * 开局索引排序：置顶在前；再按类型 feedback -> user -> lesson -> project -> reference；同类型内最近用到、更新时间、编号倒序
 */
export function compareForSessionStart(a, b) {
  if (Boolean(a?.pinned) !== Boolean(b?.pinned)) return a?.pinned ? -1 : 1;
  const ta = TYPE_ORDER[a?.memoryType] ?? 9;
  const tb = TYPE_ORDER[b?.memoryType] ?? 9;
  if (ta !== tb) return ta - tb;
  const la = Number(a?.lastHitMs || 0);
  const lb = Number(b?.lastHitMs || 0);
  if (la !== lb) return lb - la;
  const ua = Number(a?.updatedMs || 0);
  const ub = Number(b?.updatedMs || 0);
  if (ua !== ub) return ub - ua;
  return Number(b?.id || 0) - Number(a?.id || 0);
}

/**
 * 索引行的「适用条件」：howToApply > description > 正文首句
 */
export function applicabilityOf(entry) {
  const how = oneLine(entry?.howToApply);
  if (how) return how;
  const desc = oneLine(entry?.description);
  if (desc) return desc;
  const body = oneLine(entry?.guidance || entry?.bodyFull || '');
  if (!body) return '';
  const m = /^(.{4,}?)[。！？!?；;]/u.exec(body);
  return m ? m[1] : body;
}

/**
 * 格式化一行索引：#编号 [类型] 标题 — 适用条件（可选附记忆文件路径）
 */
export function formatIndexLine(entry, { titleChars = Infinity, conditionChars = Infinity, filePath = '' } = {}) {
  const title = truncateChars(entry?.title || '', titleChars);
  const cond = truncateChars(applicabilityOf(entry), conditionChars);
  const head = `#${entry?.id} [${entry?.memoryType || 'lesson'}] ${title}`;
  const line = cond ? `${head} — ${cond}` : head;
  return filePath ? `${line}（文件：${String(filePath).replace(/\\/g, '/')}）` : line;
}

/**
 * 开局补注（§6.1，主会话）：全量在 30 条与估算 1800 token 以内时整份注入且不截断；否则单行按 20 / 40 字截断，
 * 最多 30 条且估算不超过 1800 token，未列出的条数写在末行。返回 null 表示没有可注入的记忆
 */
export function renderSessionStartIndex(entries, {
  header = SESSION_START_HEADER,
  maxLines = SESSION_START_MAX_LINES,
  tokenTarget = SESSION_START_TOKEN_TARGET,
  titleChars = SESSION_START_TITLE_CHARS,
  conditionChars = SESSION_START_CONDITION_CHARS
} = {}) {
  const sorted = (Array.isArray(entries) ? entries : []).filter(Boolean).slice().sort(compareForSessionStart);
  if (sorted.length === 0) return null;

  if (sorted.length <= maxLines) {
    const fullText = [header, ...sorted.map((e) => formatIndexLine(e))].join('\n');
    const fullTokens = estimateInjectionTokens(fullText);
    if (fullTokens <= tokenTarget) {
      return { text: fullText, ids: sorted.map((e) => e.id), listed: sorted.length, omitted: 0, tokens: fullTokens, mode: 'full' };
    }
  }

  const lines = [];
  const ids = [];
  const footerFor = (omitted) => (omitted > 0 ? `（另有 ${omitted} 条未列出，可用 memory_search 检索）` : '');
  for (const entry of sorted) {
    if (lines.length >= maxLines) break;
    const line = formatIndexLine(entry, { titleChars, conditionChars });
    const omittedAfter = sorted.length - (lines.length + 1);
    const candidate = [header, ...lines, line, footerFor(omittedAfter)].filter(Boolean).join('\n');
    if (estimateInjectionTokens(candidate) > tokenTarget) break;
    lines.push(line);
    ids.push(entry.id);
  }
  if (lines.length === 0) return null;
  const omitted = sorted.length - lines.length;
  const text = [header, ...lines, footerFor(omitted)].filter(Boolean).join('\n');
  return { text, ids, listed: lines.length, omitted, tokens: estimateInjectionTokens(text), mode: 'compact' };
}

// =============================================================================
// 子会话精简版：相关性与宿主命令写法经验
// =============================================================================

const ASCII_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'into', 'are', 'not', 'all', 'you', 'your', 'use', 'via',
  'src', 'test', 'tests', 'file', 'files', 'json', 'md', 'mjs', 'js', 'ts', 'tsx', 'vue', 'css', 'html', 'txt', 'log',
  'http', 'https', 'www', 'com', 'tmp', 'temp', 'users', 'appdata', 'local', 'true', 'false', 'null'
]);
const CJK_STOP_BIGRAMS = new Set([
  '我们', '你们', '这个', '那个', '一个', '需要', '进行', '然后', '如果', '可以', '使用', '以及', '已经', '没有', '不要', '时候',
  '文件', '代码', '任务', '实现', '完成', '工作', '问题', '目前', '当前', '所有', '相关', '内容', '情况', '要求', '注意', '这里',
  '其中', '之后', '之前', '以下', '如下', '直接', '必须', '是否', '什么', '怎么', '为了', '因为', '所以', '但是', '并且', '或者'
]);

/**
 * 从任务文本或记忆文本里抽取用于相关性比对的词项：ASCII 词（2 字以上）与中文二字组
 */
export function extractRelevanceTerms(text) {
  const terms = new Set();
  const src = String(text ?? '').toLowerCase();
  for (const m of src.matchAll(/[a-z][a-z0-9_+#-]{1,40}/g)) {
    const word = m[0].replace(/[-_+#]+$/, '');
    if (word.length >= 2 && !ASCII_STOPWORDS.has(word)) terms.add(word);
  }
  for (const run of src.match(/[㐀-䶿一-鿿]+/g) || []) {
    const chars = Array.from(run);
    for (let i = 0; i + 1 < chars.length; i += 1) {
      const gram = chars[i] + chars[i + 1];
      if (!CJK_STOP_BIGRAMS.has(gram)) terms.add(gram);
    }
  }
  return terms;
}

/**
 * 任务文本与一条记忆的关键词重叠得分：标题、适用条件、关键词与命令触发器的词项命中各 1 分，关键词或命令原文整段出现在任务文本里各加 2 分
 */
export function scoreTaskRelevance(entry, taskText, taskTerms = null) {
  const text = String(taskText ?? '').toLowerCase();
  if (!text.trim()) return 0;
  const terms = taskTerms || extractRelevanceTerms(text);
  const memoryTerms = extractRelevanceTerms([
    entry?.title,
    applicabilityOf(entry),
    ...(Array.isArray(entry?.keywords) ? entry.keywords : []),
    ...(Array.isArray(entry?.commands) ? entry.commands : [])
  ].join(' '));
  let score = 0;
  for (const t of memoryTerms) {
    if (terms.has(t)) score += 1;
  }
  for (const phrase of [...lowerList(entry?.keywords), ...lowerList(entry?.commands)]) {
    if (Array.from(phrase).length >= 3 && text.includes(phrase)) score += 2;
  }
  return score;
}

/**
 * 是否为当前宿主的命令写法类经验：lesson、显式标注当前宿主，且带命令触发器、命令写法类报错类别或 Shell 类分类
 */
export function isHostCommandLesson(entry, host = DELIVERY_HOST_ID) {
  if (String(entry?.memoryType || '') !== 'lesson') return false;
  if (!lowerList(entry?.hosts).includes(String(host || '').toLowerCase())) return false;
  if (Array.isArray(entry?.commands) && entry.commands.length > 0) return true;
  if (lowerList(entry?.errorCategories).some((c) => COMMAND_WRITING_ERROR_CATEGORIES.includes(c))) return true;
  return HOST_SHELL_CATEGORY_RE.test(String(entry?.category || ''));
}

/**
 * 子代理类型能否执行命令（浏览器与图片生成子代理没有命令工具）
 */
export function subagentCanRunCommands(typeName) {
  const t = String(typeName || '').trim().toLowerCase();
  return !(t === 'browser' || t === 'image-generator' || t === 'image_generator');
}

/**
 * 选出子会话精简版的条目（§6.1）：任务要执行命令时先保留最多 3 条宿主命令写法经验，其余名额给与任务文本相关的记忆
 * （同分时 lesson 与 feedback 优先）；合计不超过 8 条
 */
export function selectSubSessionEntries(entries, {
  taskText = '',
  canRunCommands = true,
  host = DELIVERY_HOST_ID,
  maxLines = SUBSESSION_MAX_LINES,
  maxCommandLessons = SUBSESSION_MAX_COMMAND_LESSONS
} = {}) {
  const pool = (Array.isArray(entries) ? entries : []).filter((e) => e && hostAllows(e, host));
  const terms = extractRelevanceTerms(taskText);
  const scored = pool.map((entry) => ({ entry, score: scoreTaskRelevance(entry, taskText, terms) }));

  const picked = new Map();
  if (canRunCommands) {
    const commandLessons = scored
      .filter((s) => isHostCommandLesson(s.entry, host))
      .sort((a, b) => (b.score - a.score) || compareForSessionStart(a.entry, b.entry))
      .slice(0, Math.max(0, maxCommandLessons));
    for (const s of commandLessons) picked.set(s.entry.id, { ...s, reason: 'host_command' });
  }
  const typeRank = (e) => (e.memoryType === 'lesson' || e.memoryType === 'feedback' ? 0 : 1);
  const relevant = scored
    .filter((s) => s.score >= MIN_RELEVANCE_SCORE && !picked.has(s.entry.id))
    .sort((a, b) => (b.score - a.score) || (typeRank(a.entry) - typeRank(b.entry)) || compareForSessionStart(a.entry, b.entry));
  for (const s of relevant) {
    if (picked.size >= maxLines) break;
    picked.set(s.entry.id, { ...s, reason: 'relevant' });
  }
  return Array.from(picked.values()).slice(0, maxLines);
}

/**
 * 渲染子会话精简版（invoke_subagent 子代理首轮补注或蜂群派工补注）：单行标题 24 字、适用条件 60 字，估算不超过 700 token；
 * 派工补注每条附记忆文件路径（worker 不能调用 MCP）
 */
export function renderSubSessionIndex(selected, {
  forWorker = false,
  header = forWorker ? DISPATCH_BRIEF_HEADER : SUBAGENT_HEADER,
  filePathOf = (entry) => entry?.filePath || entry?.sourceRef || '',
  tokenTarget = SUBSESSION_TOKEN_TARGET,
  titleChars = SUBSESSION_TITLE_CHARS,
  conditionChars = SUBSESSION_CONDITION_CHARS
} = {}) {
  const list = (Array.isArray(selected) ? selected : []).map((s) => s?.entry || s).filter(Boolean);
  if (list.length === 0) return null;
  const lines = [];
  const ids = [];
  for (const entry of list) {
    const line = `- ${formatIndexLine(entry, { titleChars, conditionChars, filePath: forWorker ? filePathOf(entry) : '' })}`;
    const candidate = [header, ...lines, line].join('\n');
    if (estimateInjectionTokens(candidate) > tokenTarget) break;
    lines.push(line);
    ids.push(entry.id);
  }
  if (lines.length === 0) return null;
  const text = [header, ...lines].join('\n');
  return { text, ids, listed: lines.length, tokens: estimateInjectionTokens(text) };
}

// =============================================================================
// 情境提醒
// =============================================================================

const TRIGGER_LABELS = Object.freeze({
  error_category: '命中报错类别',
  fingerprint: '命中报错指纹',
  command: '命中命令',
  path: '命中路径',
  keyword: '命中关键词',
  behavior: '命中行为条件'
});

/**
 * 情境提醒全文（§6.3）：标题行 + 正文 + 为什么 + 适用条件，按 maxChars 截断正文
 */
export function renderReminderBlock(entry, full = {}, { trigger = null, maxChars = DEFAULT_REMINDER_MAX_CHARS } = {}) {
  const triggerText = trigger?.kind
    ? `，${TRIGGER_LABELS[trigger.kind] || '命中'}${trigger.value ? ` ${truncateChars(trigger.value, 60)}` : ''}`
    : '';
  const head = `#${entry?.id} [${entry?.memoryType || 'lesson'}] ${oneLine(entry?.title)}（${entry?.scope === 'project_private' || entry?.scope === 'project_shared' ? '项目' : '全局'}记忆${triggerText}）`;
  const body = String(full.body ?? entry?.bodyFull ?? entry?.guidance ?? '').trim();
  const why = oneLine(full.why ?? '');
  const how = oneLine(full.howToApply ?? entry?.howToApply ?? '');
  const budget = Math.max(120, Number(maxChars) || DEFAULT_REMINDER_MAX_CHARS);
  const bodyChars = Array.from(body);
  const clippedBody = bodyChars.length > budget ? `${bodyChars.slice(0, budget).join('').trimEnd()}…` : body;
  const lines = [head];
  if (clippedBody) lines.push(clippedBody);
  if (why) lines.push(`为什么：${truncateChars(why, 300)}`);
  if (how) lines.push(`适用条件：${truncateChars(how, 300)}`);
  return lines.join('\n');
}

export const REMINDER_HEADER = '【天工记忆提醒】以下记忆与刚才的情况相关，请对照执行（发现不对或过时当场 memory_update / memory_forget 修订）：';

export function buildCommandDenyReason(blocks) {
  return [
    '【天工记忆提醒·执行前】本条命令命中以下记忆，已暂缓执行：',
    ...blocks,
    '请按记忆里的正确写法改写后重新调用；确认无需改写时原样重发即可放行（同一会话同一条记忆只提醒一次）。'
  ].join('\n');
}

export function buildBehaviorDenyReason(blocks) {
  return [
    '【天工记忆提醒·先回答再动手】用户最后一条消息是提问，你还没有回答就要编辑文件或执行改动类命令。相关记忆：',
    ...blocks,
    '请先用文字回答用户的问题，需要动手时在回答之后再调用工具（同一会话只提醒一次）。'
  ].join('\n');
}

// =============================================================================
// 命令模式与行为条件判定
// =============================================================================

function tokenizeCommand(command) {
  return String(command ?? '')
    .replace(/[;&|()<>{}]/g, ' ')
    .split(/\s+/)
    .map((t) => t.replace(/^["'`]+|["'`]+$/g, '').toLowerCase())
    .filter(Boolean);
}

/**
 * 命令模式匹配：按空白切词后要求模式词序连续出现在命令里（大小写不敏感）；模式词为 * 时匹配任意一个词，
 * 以 * 结尾时按前缀匹配。不支持正则，避免回溯爆炸
 */
export function matchCommandPattern(pattern, command) {
  const patTokens = tokenizeCommand(pattern);
  if (patTokens.length === 0) return false;
  const cmdTokens = tokenizeCommand(command);
  if (cmdTokens.length < patTokens.length) return false;
  const tokenMatches = (p, c) => {
    if (p === '*') return true;
    if (p.length > 1 && p.endsWith('*')) return c.startsWith(p.slice(0, -1));
    return p === c;
  };
  for (let i = 0; i + patTokens.length <= cmdTokens.length; i += 1) {
    let ok = true;
    for (let j = 0; j < patTokens.length; j += 1) {
      if (!tokenMatches(patTokens[j], cmdTokens[i + j])) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

const QUESTION_END_RE = /(?:[?？]|[吗呢么嘛](?:[。.!！~～]*)?)\s*$/u;
const ACTION_REQUEST_RE = /(?:帮我|帮忙|麻烦|请你?|给我|能不能|可不可以|可以|能否|要不要)[^？?]{0,24}?(?:改|修|加|删|换|写|实现|做|跑|执行|提交|重构|优化|处理|调整|弄|搞|生成|创建|更新|安装|部署|发布|合并|迁移|整理|补)/u;

/**
 * 用户消息是否为提问（行为条件 answer_before_act）：以问号或疑问语气词结尾，且不是「帮我改一下吗」这类请求
 */
export function isQuestionMessage(text) {
  const clean = String(text ?? '')
    .replace(/<[A-Z_]+>[\s\S]*?<\/[A-Z_]+>/g, ' ')
    .replace(/#[a-z0-9-]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return false;
  if (!QUESTION_END_RE.test(clean)) return false;
  return !ACTION_REQUEST_RE.test(clean);
}

const MUTATING_COMMAND_RES = [
  /\bgit\s+(?:-c\s+\S+\s+|-C\s+\S+\s+)*(?:commit|push|add|reset|checkout|switch|merge|rebase|cherry-pick|stash|tag|rm|mv|restore|clean|apply|am|revert|pull)\b/i,
  /(?:^|[\s;&|(])(?:rm|del|erase|rmdir|rd|mv|move|cp|copy|xcopy|robocopy|mkdir|md|touch|ren|rename)(?=\s|$)/i,
  /\b(?:Remove|Move|Copy|New|Set|Rename|Clear|Add)-(?:Item|ItemProperty|Content|ChildItem|Location)\b/i,
  /\bOut-File\b|\bSet-Content\b|\bAdd-Content\b/i,
  /\b(?:npm|pnpm|yarn|bun)\s+(?:install|i|add|remove|rm|uninstall|update|up|upgrade|publish|version|link|ci)\b/i,
  /\b(?:pip|pip3|uv)\s+(?:install|uninstall)\b|\bdotnet\s+(?:add|new|publish|remove)\b|\bcargo\s+(?:add|install|publish|remove)\b/i,
  /\b(?:sed|perl)\s+(?:-\w*i|-i)\b/i,
  /(?:^|[^2&>])>{1,2}\s*(?!\$?null\b|nul\b|&)[^\s|&]/i
];

/**
 * 命令是否像是改动类操作（改文件、改 Git 状态、装依赖等）；只读排查命令（rg、git log、ls）不算
 */
export function isLikelyMutatingCommand(command) {
  const text = String(command ?? '');
  if (!text.trim()) return false;
  return MUTATING_COMMAND_RES.some((re) => re.test(text));
}
