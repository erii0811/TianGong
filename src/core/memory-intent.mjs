/**
 * 天工（TianGong）显式记忆意图与纠正识别（兜底补记 §5.2 的识别层）
 * - 纯函数、零 I/O：采集器、回放工具与单测共用
 * - 记忆意图：「记一下」「记下来」「记住」「帮我记」「免得下次」「避免以后再犯」「下次…注意/别/不要」「以后都…」
 * - 纠正：按 §5.3 的纠正类别粗分（召回优先；精调与误报控制在 W2 按标注样本完成）
 */

import { createHash } from 'node:crypto';
import { claudeSourceAdapter } from './claude-source.mjs';
import { findCredentials, redactCredentialsDeep, redactCredentialText } from './privacy-redact.mjs';

/**
 * 只看清洗后不超过该长度的用户消息：更长的消息多为任务说明，其中的同类词通常是任务要求
 */
export const MAX_INTENT_MESSAGE_CHARS = 300;
const MAX_CORRECTION_PROBE_CHARS = 400;
const MAX_QUOTE_CHARS = 300;

export const MEMORY_INTENT_RE = /记一下|记下来|记住|帮我记|免得下次|避免以后再犯|下次.{0,6}(?:注意|别|不要)|以后都/;

/**
 * 纠正类别（§5.3）：漏给结论、未答先做、验证存疑、反复没改对、理解偏差、界面退化、要求改回、写死不够动态、降级未披露
 */
export const CORRECTION_CATEGORIES = Object.freeze([
  Object.freeze({ id: 'missing_conclusion', label: '漏给结论', re: /(?:忘了|忘记|没有|没)(?:输出|给我看|告诉我)?(?:结论|结果)|结果告诉我|没有输出|没给我看/ }),
  Object.freeze({ id: 'acted_before_answer', label: '未答先做', re: /先别动|先回答|你先等一下|先等一下|先暂停/ }),
  Object.freeze({ id: 'verification_doubt', label: '验证存疑', re: /如何验证|怎么验证|蒙混|没有?实际测试|没看到你跑|没跑/ }),
  Object.freeze({ id: 'still_wrong', label: '反复没改对', re: /(?:还是|又|依然|仍然)(?:有问题|不对|不太对|不清晰|没|不行|出现)/ }),
  Object.freeze({ id: 'misunderstood', label: '理解偏差', re: /不对|不是这个|我说的不是|我的意思是|理解错|搞错|是错了|不是的/ }),
  Object.freeze({ id: 'ui_regression', label: '界面退化', re: /遮挡|挡住|丑|排版|布局都有问题|错位/ }),
  Object.freeze({ id: 'revert_requested', label: '要求改回', re: /改回去|撤回|恢复原样/ }),
  Object.freeze({ id: 'hardcoded', label: '写死不够动态', re: /写死|固定不变|不是固定/ }),
  Object.freeze({ id: 'degrade_undisclosed', label: '降级未披露', re: /(?:没说|没有说明|没告诉我|为什么不说).{0,8}(?:降级|简化|没测|没验证|没跑)/ })
]);

/**
 * 清洗 transcript 里的 USER_INPUT 正文：去掉宿主附加的元数据块与标签，合并空白
 */
export function cleanUserInputText(content) {
  const raw = typeof content === 'string' ? content : '';
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .replace(/<\/?USER_REQUEST>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 识别显式记忆意图（返回命中的触发词，未命中返回空串）
 */
export function detectMemoryIntent(text) {
  const clean = String(text || '').trim();
  if (!clean || Array.from(clean).length > MAX_INTENT_MESSAGE_CHARS) return '';
  const m = MEMORY_INTENT_RE.exec(clean);
  return m ? m[0] : '';
}

/**
 * 识别纠正类别（只看会话中的追问；返回命中的类别编号数组）
 */
export function detectCorrections(text, { isFollowUp = true } = {}) {
  if (!isFollowUp) return [];
  const probe = Array.from(String(text || '').trim()).slice(0, MAX_CORRECTION_PROBE_CHARS).join('');
  if (!probe) return [];
  return CORRECTION_CATEGORIES.filter((c) => c.re.test(probe)).map((c) => c.id);
}

export function correctionLabel(id) {
  return CORRECTION_CATEGORIES.find((c) => c.id === id)?.label || String(id || '');
}

/**
 * 脱敏原话并限长
 */
export function quoteForEvidence(text, maxChars = MAX_QUOTE_CHARS) {
  const chars = Array.from(redactCredentialText(String(text || '')).replace(/\s+/g, ' ').trim());
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : chars.join('');
}

/**
 * 判断工具调用是否为天工即时记忆写入（memory_save / memory_update；含急加载工具名与 call_mcp_tool 内层工具名）
 */
export function isMemoryWriteToolName(name) {
  return /^(?:(?:mcp[_.-]{1,2})?tiangong(?:[_.-]{1,2}tiangong)?[_.-]{1,2})?memory_(?:save|update)$/i.test(String(name || '').trim());
}

/** 包装调用须明确来自天工，不能凭另一家服务的同名工具认定已记下。 */
export function isTiangongServer(name) {
  return /^tiangong(?:[_.-]{1,2}tiangong)?$/i.test(String(name || '').trim());
}

/** 只去除开头的宿主时间行，绝不搜索正文里的成功字样。 */
export function memoryWriteReceipt(tool, content) {
  const text = String(content || '').trimStart().replace(/^(?:(?:Created At|Completed At):[^\r\n]*\r?\n[ \t\r\n]*)+/i, '');
  const update = /memory_update$/i.test(tool);
  if (/^记忆未(?:保存|修订)/.test(text)) return { status: 'failed' };
  if (!(update ? /^记忆已修订(?:[：:\s]|$)/ : /^记忆已保存(?:为待批提案|[：:\s]|$)/).test(text)) return { status: 'unknown' };
  const receipt = { status: 'ok' };
  const body = text.slice(5).replace(/^[：:\s]+/, '');
  // 旧版存在无编号回执。显式给出编号时必须完整有效，不能取小数或混合文本的数字前缀。
  const marker = body.indexOf('#');
  if (marker >= 0) {
    const id = Number(/^(\d+)(?=[（(，,\s]|$)/.exec(body.slice(marker + 1))?.[1]);
    if (!Number.isSafeInteger(id) || id <= 0) return { status: 'unknown' };
  }
  const direct = /^项目记忆\s*#(\d+)(?:\s+已修订)?(?:[（(\s]|$)/.exec(body);
  if (direct) return { ...receipt, id: Number(direct[1]), scope: 'project_private', governance: 'immediate' };
  const scopes = { 全局记忆: 'global', 技术栈记忆: 'stack', 仓库共享经验: 'project_shared' };
  if (update) {
    const m = /^(全局记忆|技术栈记忆|仓库共享经验)的修订已提交为提案\s*#(\d+)(?:[，,\s]|$)/.exec(body);
    if (m) return { ...receipt, proposalId: Number(m[2]), scope: scopes[m[1]], governance: 'inbox' };
  } else {
    const m = /^为待批提案\s*#(\d+)(?:（(全局记忆|仓库共享经验)[，,])?/.exec(body);
    if (m) return { ...receipt, proposalId: Number(m[1]), scope: scopes[m[2]], governance: 'inbox' };
    if (body.startsWith('已进收件箱')) return { ...receipt, governance: 'inbox' };
  }
  return receipt;
}

/**
 * 由记忆意图原话推断要记的内容主体：去掉触发词与语气词后过短时返回空串（由上文摘要补足）
 */
export function stripIntentWords(text) {
  return String(text || '')
    .replace(/@\[[^\]]*\]/g, ' ')
    .replace(MEMORY_INTENT_RE, ' ')
    .replace(/^[\s，,。.!！?？、:：；;]*(?:你|请|帮我|帮忙|对了|好的|嗯|那)?[\s，,]*/, '')
    .replace(/[\s，,。.!！?？、:：；;吧呀啊哈]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 智能体自己的临时与草稿位置（会话目录、系统临时目录）：不算「本轮把内容写到了哪里」
 */
function isScratchWritePath(p) {
  const s = String(p || '').replace(/\\/g, '/').toLowerCase();
  return s.includes('/.gemini/antigravity/brain/') || s.includes('/.system_generated/') || s.includes('/appdata/local/temp/') || s.startsWith('/tmp/');
}

function canonicalPathKey(p) {
  const s = String(p || '').trim().replace(/\\/g, '/');
  const key = /^(?:[a-z]:\/|\/\/[^/]+\/[^/]+)/i.test(s) ? s.toLowerCase() : s;
  return /^[a-z]:\/+$/i.test(key) ? key.slice(0, 3) : key.replace(/\/+$/, '');
}

function isAbsolutePathText(p) {
  return /^(?:[A-Za-z]:[\\/]|[\\/])/.test(String(p || '').trim());
}

function isUnderKey(key, rootKey) {
  return Boolean(rootKey) && (key === rootKey || key.startsWith(rootKey.endsWith('/') ? rootKey : `${rootKey}/`));
}

/**
 * 外部来源的项目记忆目录（现有 Claude）：复用适配器认出编码目录名、再用它的编码目录名匹配对到工作区
 */
const EXTERNAL_MEMORY_ADAPTERS = Object.freeze([claudeSourceAdapter]);

function matchExternalProjectMemoryDir(writePath, roots) {
  if (roots.length === 0) return '';
  for (const adapter of EXTERNAL_MEMORY_ADAPTERS) {
    const projectKey = adapter.projectKeyOfMemoryPath(writePath);
    if (!projectKey) continue;
    const match = adapter.matchProject(projectKey, roots);
    if (match.status === 'linked') return match.workspaceRoot;
  }
  return '';
}

/**
 * 已知工作区（采集器传入天工登记的工作区）规范成 [{ root, key, hash }]；只给路径的条目 hash 为空
 */
function normalizeKnownWorkspaces(knownWorkspaces) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(knownWorkspaces) ? knownWorkspaces : []) {
    const root = String((typeof raw === 'string' ? raw : raw?.workspaceRoot) || '').trim();
    if (!root || !isAbsolutePathText(root)) continue;
    const key = canonicalPathKey(root);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ root, key, hash: typeof raw === 'string' ? '' : String(raw?.workspaceHash || '').trim() });
  }
  return out;
}

/**
 * 本轮写入落点明细（会话目录与系统临时目录不算写入）：
 * - inside：有一处在本工作区——相对路径、工作区目录下、与本工作区关联的外部项目记忆目录（如 Claude 的
 *   <配置目录>/projects/<编码目录名>/memory/，按 Claude 适配器的编码目录名匹配），或与本工作区哈希相同的已知工作区目录下
 *   （worktree 会话写进主仓库）
 * - other_workspace：没有一处在本工作区、至少一处在另一个已知工作区（其目录下，或与它关联的外部项目记忆目录；取最深的一个）
 * - outside：全在工作区之外；unknown：没有写入或不知道工作区根目录
 * 返回 { at, otherWorkspaces: [{ workspaceRoot, workspaceHash }], outsideCount }
 */
export function locateIntentWrites(writes, workspaceRoot = '', { workspaceHash = '', knownWorkspaces = [] } = {}) {
  const list = (Array.isArray(writes) ? writes : []).map((w) => String(w || '').trim()).filter((w) => w && !isScratchWritePath(w));
  const root = canonicalPathKey(workspaceRoot);
  const empty = { at: 'unknown', otherWorkspaces: [], outsideCount: 0 };
  if (list.length === 0 || !root) return empty;
  const sessionHash = String(workspaceHash || '').trim();
  const known = normalizeKnownWorkspaces(knownWorkspaces).filter((k) => k.key !== root);
  const sameWorkspace = known.filter((k) => sessionHash && k.hash === sessionHash);
  const others = known.filter((k) => !(sessionHash && k.hash === sessionHash));
  const otherHits = new Map();
  let outsideCount = 0;
  for (const w of list) {
    if (!isAbsolutePathText(w)) return { ...empty, at: 'inside' };
    const key = canonicalPathKey(w);
    if (isUnderKey(key, root) || sameWorkspace.some((k) => isUnderKey(key, k.key))) return { ...empty, at: 'inside' };
    // 本工作区的几个根目录（会话记录的路径、同一哈希的已知工作区）逐个比对，彼此之间不算歧义
    if ([workspaceRoot, ...sameWorkspace.map((k) => k.root)].some((r) => matchExternalProjectMemoryDir(w, [r]))) return { ...empty, at: 'inside' };
    const linkedOther = matchExternalProjectMemoryDir(w, others.map((k) => k.root));
    const other = linkedOther
      ? others.find((k) => k.key === canonicalPathKey(linkedOther))
      : others.filter((k) => isUnderKey(key, k.key)).sort((a, b) => b.key.length - a.key.length)[0];
    if (other) otherHits.set(other.key, { workspaceRoot: other.root, workspaceHash: other.hash });
    else outsideCount += 1;
  }
  if (otherHits.size > 0) return { at: 'other_workspace', otherWorkspaces: Array.from(otherHits.values()), outsideCount };
  return { ...empty, at: 'outside', outsideCount };
}

/**
 * 本轮写入落点：inside / other_workspace / outside / unknown（明细见 locateIntentWrites；不传已知工作区时没有 other_workspace）
 */
export function classifyIntentWrites(writes, workspaceRoot = '', opts = {}) {
  return locateIntentWrites(writes, workspaceRoot, opts).at;
}

/**
 * 全局记忆的类型（§2.5）：本机环境事实（机器、路径、端口、服务、凭据位置之类）为 reference，其余做法与偏好为 feedback
 */
const MACHINE_FACT_RE = /本机|这台机器|电脑|环境|路径|目录|端口|服务器|服务|代理|安装|版本|盘符|配置文件|地址|账号|驱动/;
/** 做法与偏好的语气（与修复前判 feedback 的口径一致） */
const PRACTICE_RE = /以后|下次|避免|别再|不要再|注意/;

/**
 * 生成兜底补记提案（显式记忆意图），按 §2.5 的内容路由：
 * - 本轮模型把相关内容全写到了工作区之外（如个人环境笔记、宿主用户级规则），说明是跨项目或本机的内容，出全局提案：
 *   本机环境事实为 reference，做法与偏好为 feedback；来源工作区仍记在提案上，审批时可改回项目记忆
 * - 写进与本工作区关联的外部项目记忆目录（如 Claude 项目记忆）算写在工作区内
 * - 写进另一个已知工作区（knownWorkspaces：[{ workspaceRoot, workspaceHash }]，采集器传入天工登记的工作区）时去向待定：
 *   那个目录可能是另一个项目，也可能是被当作工作区打开过的个人或配置目录，不自动改投；仍按全局提出（类型同上），
 *   证据标注 routePending 与候选工作区；全部写入都落在同一个候选工作区时提案挂在它上面（审批时改为项目记忆即归入它）
 * - 有一处写在工作区内、没有写入或不知道工作区根目录时：项目内提项目记忆（大段资料留文档、记忆留指针），否则提全局记忆
 * 附脱敏原话、上一条回复摘要与本轮写入的文件
 */
export function buildIntentProposal({ conversationId = '', workspaceHash = '', workspaceRoot = '', ts = 0, turn = 1, quote = '', contextSummary = '', writes = [], knownWorkspaces = [] }) {
  const body = stripIntentWords(quote);
  const writeList = (Array.isArray(writes) ? writes : []).slice(0, 8);
  const subject = Array.from(body).length >= 6 ? body : (contextSummary || body || quote);
  const lines = [subject];
  if (writeList.length > 0) {
    lines.push(`本轮模型把相关内容写进了：${writeList.join('、')}（大段资料留在文档，记忆里保留指向文档的指针）`);
  }
  const titleSeed = Array.from(redactCredentialText(subject).replace(/\s+/g, ' ').trim()).slice(0, 40).join('');
  const located = locateIntentWrites(writes, workspaceRoot, { workspaceHash, knownWorkspaces });
  const writesAt = located.at;
  const routePending = writesAt === 'other_workspace';
  const global = !workspaceHash || writesAt === 'outside' || routePending;
  const candidates = routePending ? located.otherWorkspaces : [];
  // 只有一个候选、且没有别的工作区外写入时，提案挂在那个工作区上
  const onlyCandidateHash = candidates.length === 1 && located.outsideCount === 0 ? candidates[0].workspaceHash : '';
  const practice = PRACTICE_RE.test(quote);
  let route;
  let memoryType;
  if (!global) {
    route = practice ? 'project_feedback' : 'project_decision';
    memoryType = practice ? 'feedback' : 'project';
  } else if (!practice && MACHINE_FACT_RE.test(`${subject}\n${writeList.join('\n')}`)) {
    route = 'machine_fact';
    memoryType = 'reference';
  } else {
    route = 'cross_project_preference';
    memoryType = practice ? 'feedback' : 'user';
  }
  let rationale = '用户明确要求记下，但本轮未确认记忆写入成功；请核对内容后批准或修改';
  if (routePending) {
    rationale = `用户明确要求记下，本轮未确认记忆写入成功；相关内容写进了其他工作区（${candidates.map((c) => c.workspaceRoot).join('、')}），去向待定：可能属于那个项目，也可能是跨项目或本机内容。暂按全局记忆提出，${onlyCandidateHash ? '提案已挂在该工作区上，属于该项目时审批改为项目记忆即可' : '请审批时确认归属'}`;
  } else if (global && workspaceHash) {
    rationale = '用户明确要求记下，本轮未确认记忆写入成功；相关内容写在了工作区之外，按跨项目或本机内容提为全局记忆（需要时可改为项目记忆）';
  }
  // 路由依据真实路径判断，只在输出边界处理证据和去重标识。
  if (findCredentials(conversationId).length) {
    conversationId = createHash('sha256').update(String(conversationId)).digest('hex').slice(0, 24);
  }
  return redactCredentialsDeep({
    targetKind: global ? 'memory_global' : 'memory_private',
    workspaceHash: onlyCandidateHash || workspaceHash,
    title: `待补记：${titleSeed || '用户要求记下的内容'}`,
    rationale,
    evidence: {
      source: 'memory_intent_fallback',
      conversationId,
      at: ts,
      ...(turn > 1 ? { turn } : {}),
      quote,
      route,
      ...(writesAt !== 'unknown' ? { writesAt } : {}),
      ...(routePending
        ? { routePending: true, candidateWorkspaces: candidates, ...(onlyCandidateHash && workspaceHash ? { sourceWorkspaceHash: workspaceHash } : {}) }
        : {}),
      ...(contextSummary ? { contextSummary } : {}),
      writes: writeList
    },
    draftPayload: {
      title: titleSeed || '用户要求记下的内容',
      guidance: lines.join('\n'),
      category: memoryType,
      memoryType,
      why: `用户原话：${quote}`,
      howToApply: global ? '跨项目做相关工作时' : '在本项目里做相关工作时'
    },
    dedupeKey: `memory_intent:${conversationId}:${intentTurnKey(ts, turn)}`
  }).value;
}

/** 时间递增时沿用历史键，同刻或时钟回退时附加序号，完全相同的原话也各占一轮。 */
export function intentTurnKey(ts, turn) {
  return Number.isSafeInteger(turn) && turn > 1 ? `${ts}:${turn}` : ts;
}

/**
 * 生成兜底补记提案（纠正）：同一工作区同一纠正类别合并为一条待审提案，证据累加
 */
export function buildCorrectionProposal({ conversationId = '', workspaceHash = '', ts = 0, category = '', quote = '', contextSummary = '' }) {
  const label = correctionLabel(category);
  return redactCredentialsDeep({
    targetKind: workspaceHash ? 'memory_private' : 'memory_global',
    workspaceHash,
    title: `用户纠正：${label}`,
    rationale: `用户在会话中纠正了做法（${label}），本轮未确认记忆写入成功；请把它写成一条做法反馈后批准`,
    evidence: {
      source: 'correction_fallback',
      category,
      conversationIds: [conversationId].filter(Boolean),
      quotes: [quote].filter(Boolean),
      ...(contextSummary ? { contextSummaries: [contextSummary] } : {}),
      lastAt: ts
    },
    draftPayload: {
      title: `用户纠正：${label}`,
      guidance: `用户原话：${quote}`,
      category: 'feedback',
      memoryType: 'feedback',
      why: `用户纠正（${label}）`,
      howToApply: '待补充：在什么情况下按纠正后的做法执行'
    },
    dedupeKey: `correction:${workspaceHash || 'global'}:${category}`
  }).value;
}
