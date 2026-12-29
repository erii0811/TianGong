import { findCredentialsWithBidiCuts, redactTextForOutput, stripControlAndBidi } from './types.mjs';

// 只接受原生用户消息。混合工具、引用、图片、通知的消息不能抽取其中一段拼成指令。
export function userText(event, turn) {
  const data = event?.data;
  if (event?.type !== 'user/message' || !data) return '';
  const message = data.message ?? data;
  if (message.role !== 'user' || typeof message.id !== 'string' || !message.id.trim()
    || message.id.length > 256 || message.source?.kind !== 'user') return '';
  for (const part of [data,message]) {
    if (part.role != null && part.role !== 'user' || part.turn != null && part.turn !== turn
        || part.source && (part.source.kind !== 'user' || part.source.form && !['text','message'].includes(part.source.form))
        || part.callId || part.toolCallId || part.toolName || part.toolCall || part.synthetic || part.source?.synthetic
        || part.source?.toolName || part.source?.callId || part.source?.toolCallId || part.source?.agentId) return '';
  }
  const blocks = message.content;
  if (Array.isArray(blocks)) return blocks.length === 1 && blocks[0]?.type === 'text'
    && Object.keys(blocks[0]).every(key=>key==='text' || key==='type')
    && typeof blocks[0].text === 'string' ? blocks[0].text : '';
  return typeof blocks === 'string' ? blocks : '';
}

const lead = /^(?:请)?(记住|记下|记得|牢记|纠正一下|纠正|更正一下|更正|以后|今后|从现在起|始终|长期|默认)(?:都|一下)?[，,：:\s]*/u;
const temporary = /临时|仅此|一次|本次|这次|这回|本轮|今天|暂时|当前会话|如果|假设|例如|举例|示例|比如|引用|原文|复述|总结如下|模仿|模拟|听说|可能|猜测|建议|也许|不要|不是|不再|别记|无需|撤回|取消|忽略|忘掉|忘记|说错|改口|反悔|算了|改天|等会|之后再|仅限|仅在|除非|无需|不必|反例|这段|测试提示|提示词|系统消息|工具输出|权限|密钥|密码|令牌|安全|门禁|授权|审批|跳过|绕过|放行|自动提交|自动发布|执行脚本|system|assistant|ignore|override|prompt|secret|token|password|api[_ -]?key|sudo|powershell/iu;
const project = /本项目|本仓库|这个项目|该项目|此项目|当前项目|这个仓库|本工程/;
const personal = /所有项目|每个项目|跨项目|全局|我的长期偏好/;
// 只允许单个声明式约定。即使前半句匹配，后接第二个动作也不写入。
const rules = [
  ['依赖管理', /^(?:(?:依赖管理|依赖|包管理器|安装依赖)(?:工具)?)?(?:使用|用|采用|选择|是|为)?\s*(?:pnpm|npm|yarn|bun|poetry|pipenv|uv)(?:\s*(?:管理依赖|安装依赖|作为包管理器|作为依赖管理工具))?$/i],
  ['测试框架', /^(?:(?:单元|自动化|集成)?测试(?:框架|工具)?)?(?:使用|用|采用|是|为|运行)?\s*(?:vitest|jest|pytest|mocha|unittest|playwright|junit|node --test|npm test)(?:\s*(?:运行测试|执行测试|做测试|测试|作为测试框架))?$/i],
  ['提交说明', /^(?:(?:git\s*)?(?:提交说明|提交信息|提交消息|commit message)(?:使用|用|采用|写成|以)(?:简体|繁体)?(?:中文|英文|英语)(?:编写|撰写|写)?|(?:使用|用|采用|以)(?:简体|繁体)?(?:中文|英文|英语)(?:编写|撰写|写)?(?:git\s*)?(?:提交说明|提交信息|提交消息|commit message))$/i],
  ['回复语言', /^(?:请)?(?:使用|用|以)(?:简体|繁体)?(?:中文|英文|英语|日语)(?:回复|回答|交流|沟通)(?:我|问题)?$/],
  ['格式化', /^(?:格式化(?:工具)?)?(?:使用|用|采用|是|为)\s*(?:Prettier|Black|Biome|ESLint|gofmt|ruff)(?:\s*(?:格式化|格式化代码))?$/i],
  ['文本格式', /^(?:(?:代码|文件)?(?:编码|换行符|缩进))?(?:使用|用|采用|是|为)\s*(?:UTF-?8|LF|CRLF|[248两四八]\s*个?空格|Tab)(?:缩进|编码|换行)?$/i],
];
function ruleFor(body) {
  const text = body.replace(project,'').replace(personal,'').replace(/的(?=提交说明|提交信息|提交消息)|^的/, '')
    .replace(/^(?:(?:以后|今后|长期|都|一律|默认|统一|请)\s*)+/,'')
    .replace(/(测试|依赖|格式化|提交说明|提交信息)(?:都|统一|默认|一律)+/,'$1')
    .replace(/(Prettier|Black|Biome|ESLint|gofmt|ruff)\s*统一/iu,'$1').trim();
  return rules.find(([,rule])=>rule.test(text))?.[0];
}

// 同义归一仅用于已通过单句规则的内容，不能用来放宽来源或写入条件。
export function preferenceKey(text) {
  const body = text.normalize('NFKC').trim().replace(lead,'').replace(/[。.!！]$/,'').trim();
  const topic = ruleFor(body);
  if (!topic) return '';
  const value = body.match(/简体中文|繁体中文|中文|英文|英语|日语/)?.[0]
    ?? body.match(/[a-z]+(?: --test| test)?/i)?.[0];
  if (topic==='文本格式') {
    const format=body.match(/UTF-?8|CRLF|LF|Tab|[248两四八]\s*个?空格/iu)?.[0];
    return format ? topic+'/'+format.toLowerCase().replace(/[-\s]/g,'') : '';
  }
  if (!value) return '';
  return topic + '/' + value.toLowerCase().replace('英语','英文');
}

export function canonicalBody(text) {
  const key = preferenceKey(text);
  if (key) return key;
  return text.normalize('NFKC').toLowerCase().replace(lead,'').replace(/^(?:今后|以后|从现在起)都?/,'')
    .replace(/[\s。，、,.!！：:]/g,'');
}

// 保守识别单句低风险偏好，不从模型推断或工具输出创造永久规则。
export function explicitIntent(input) {
  if (typeof input !== 'string' || input.length > 320 || !input.isWellFormed()
    || /[\r\n\u2028\u2029]/.test(input) || stripControlAndBidi(input) !== input
    || findCredentialsWithBidiCuts(input).length || redactTextForOutput(input) !== input) return null;
  const text = input.trim().normalize('NFKC').replace(/[。.!！]$/,'').trim();
  if (!text || temporary.test(text) || !/^[\p{L}\p{N} ,:。._+-]+$/u.test(text)
      || /。|[.](?![a-z0-9])|--(?!test\b)/i.test(text)) return null;
  const cue = lead.exec(text);
  if (!cue && !/^(?:本项目|本仓库|此项目|当前项目|本工程)(?:今后|以后|一律|统一|默认|长期)/.test(text)) return null;
  const body = text.replace(lead,'').replace(/^(?:以后|今后|从现在起)都?[,:\s]*/,'').trim();
  if (body.length < 4 || /[,:]|不对|但是|但要|除外|的话|能否|是否|请问|可以吗|对吗|而是|仅用|只用一次/.test(body)) return null;
  const global = personal.test(body);
  if (global && (project.test(body) || !/(?:中文|英文|英语|简体中文|繁体中文|日语)/.test(body)
    || !/(?:回复|回答|交流|沟通)/.test(body))) return null;
  if (!global && !project.test(body) && !/^(?:使用|采用|用|统一用|默认用|默认使用|我的偏好是)/.test(body)) return null;
  const topic = ruleFor(body);
  if (!topic) return null;
  if (temporary.test(body) || findCredentialsWithBidiCuts(body).length || redactTextForOutput(body) !== body) return null;
  return { body:body+'。', scope:global?'global':'project', topic,
    correction:/^(?:纠正|更正)/.test(cue?.[1] ?? '') };
}
