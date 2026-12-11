/**
 * 天工（TianGong）显式记忆意图与纠正识别（兜底补记 §5.2 的识别层）
 * - 纯函数、零 I/O：采集器、回放工具与单测共用
 * - 记忆意图：「记一下」「记下来」「记住」「帮我记」「免得下次」「避免以后再犯」「下次…注意/别/不要」「以后都…」
 * - 纠正：按 §5.3 的纠正类别粗分（召回优先；精调与误报控制在 W2 按标注样本完成）
 */

import { redactCredentialText } from './privacy-redact.mjs';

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
  return /(?:^|[_.-])memory_(?:save|update)$/i.test(String(name || '').trim());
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
 * 生成兜底补记提案（显式记忆意图）：项目内默认提项目记忆，否则提全局记忆；附脱敏原话、上一条回复摘要与本轮写入的文件
 */
export function buildIntentProposal({ conversationId = '', workspaceHash = '', ts = 0, quote = '', contextSummary = '', writes = [] }) {
  const body = stripIntentWords(quote);
  const writeList = (Array.isArray(writes) ? writes : []).slice(0, 8);
  const subject = Array.from(body).length >= 6 ? body : (contextSummary || body || quote);
  const lines = [subject];
  if (writeList.length > 0) {
    lines.push(`本轮模型把相关内容写进了：${writeList.join('、')}（大段资料留在文档，记忆里保留指向文档的指针）`);
  }
  const titleSeed = Array.from(subject.replace(/\s+/g, ' ').trim()).slice(0, 40).join('');
  const memoryType = /以后|下次|避免|别再|不要再|注意/.test(quote) ? 'feedback' : 'project';
  return {
    targetKind: workspaceHash ? 'memory_private' : 'memory_global',
    workspaceHash,
    title: `待补记：${titleSeed || '用户要求记下的内容'}`,
    rationale: '用户明确要求记下，但本轮没有调用 memory_save；请核对内容后批准或修改',
    evidence: {
      source: 'memory_intent_fallback',
      conversationId,
      at: ts,
      quote,
      ...(contextSummary ? { contextSummary } : {}),
      writes: writeList
    },
    draftPayload: {
      title: titleSeed || '用户要求记下的内容',
      guidance: lines.join('\n'),
      category: memoryType,
      memoryType,
      why: `用户原话：${quote}`,
      howToApply: workspaceHash ? '在本项目里做相关工作时' : '跨项目做相关工作时'
    },
    dedupeKey: `memory_intent:${conversationId}:${ts}`
  };
}

/**
 * 生成兜底补记提案（纠正）：同一工作区同一纠正类别合并为一条待审提案，证据累加
 */
export function buildCorrectionProposal({ conversationId = '', workspaceHash = '', ts = 0, category = '', quote = '', contextSummary = '' }) {
  const label = correctionLabel(category);
  return {
    targetKind: workspaceHash ? 'memory_private' : 'memory_global',
    workspaceHash,
    title: `用户纠正：${label}`,
    rationale: `用户在会话中纠正了做法（${label}），本轮没有调用 memory_save；请把它写成一条做法反馈后批准`,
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
  };
}
