import { stripQuotedAndCodeSegments } from '../guards/escape-hatch.mjs';
import { explicitIntent } from '../memory/intent.mjs';
import { stripControlAndBidi, findCredentialsWithBidiCuts } from '../memory/types.mjs';
import { rootKey } from '../memory/maintenance-store.mjs';

// 有界、可审计的等价说法。只作检索扩展，不改写用户消息、学习来源、命令、授权或工具参数。
const families=[
  ['依赖管理','安装依赖','装依赖','装一下依赖包','装一下依赖','安装依赖包','包管理器','管理依赖','install dependencies','package manager'],
  ['提交说明','提交信息','提交消息','提交文案','commit message','commit messages'],
  ['测试框架','单元测试','单测','补测试','跑测试','运行测试','执行测试','unit test','unit tests','test runner'],
  ['数据库迁移','数据表迁移','数据库结构迁移','schema migration','database migration'],
  ['格式化','代码排版','代码格式化','format code','code formatting'],
  ['持续集成','ci 流水线','continuous integration'],
  ['回复语言','回答语言','用什么语言回答','用什么语言回复','回复用什么语言','response language'],
  ['文本格式','换行符','缩进方式','文件编码'],
];
const alias=new Map(families.flatMap(words=>words.map(word=>[word,words[0]])));

export function literal(text,term) {
  if (!term || term.length>120) return false;
  let pos=text.indexOf(term);
  while(pos>=0) {
    const edge=c=>/[a-z0-9_]/i.test(c||'');
    if (!(edge(term[0]) && edge(text[pos-1])) && !(edge(term.at(-1)) && edge(text[pos+term.length]))) return true;
    pos=text.indexOf(term,pos+1);
  }
  return false;
}

export function classify(raw) {
  const empty={text:'',topics:new Set(),mode:''};
  if (typeof raw!=='string' || raw.length>8000 || !raw.trim() || !raw.isWellFormed()
      || stripControlAndBidi(raw)!==raw || findCredentialsWithBidiCuts(raw).length) return empty;
  const normalized=raw.normalize('NFKC').trim().toLowerCase();
  const action=normalized.replace(/[。.!！]$/,'');
  if (/^(?:本会话|这个会话|当前会话)(?:请)?(?:别|不要|无需)再?提醒我?$|^\/tiangong quiet$/.test(action))
    return {...empty,mode:'quiet'};
  if (/^(?:恢复本会话提醒|\/tiangong resume)$/.test(action)) return {...empty,mode:'resume'};
  if (/^(?:这条提醒有用|这条提醒没用|这条提醒不相关|查看本会话提醒统计|\/tiangong stats)$/.test(action)) {
    return {...empty,mode:action.startsWith('/') || action==='查看本会话提醒统计'?'stats':action.endsWith('有用')?'useful':'irrelevant'};
  }
  if (/不要|别再|不用|无需|暂不|不需要|不想|忽略|跳过|(?:^|\s)(?:don't|do not|ignore|skip|without)\b/i.test(normalized)
    || explicitIntent(raw)) return {...empty,mode:'skip'};
  const text=stripQuotedAndCodeSegments(normalized)
    .replace(/“[^”]*”|「[^」]*」|『[^』]*』|‘[^’]*’|"[^"]*"|'[^']*'/g,' ')
    .replace(/\s+/g,' ').trim();
  if (!text || /["“”「」『』‘’\x60]/.test(text)) return empty;
  // 引文中的一次性覆盖不生效。明确要求遵循原约定时仍需召回。
  const once=/(?:仅|只)(?:限)?(?:本次|这次|这回|本轮|这一次|此一次)|(?:这一次|这次|这回|本次|本轮|暂时|临时)[,\s]*(?:请)?(?:改用|改为|换用|换成|使用|采用|用)|\b(?:just this once|(?:only |just )for this (?:turn|task)|for this (?:turn|task) only|this time only|only this time)\b/u;
  const specified=/(?:改用|改为|换用|换成|使用|采用|用|选择|写成)\s*(?:[a-z][a-z0-9_.-]*|简体中文|繁体中文|中文|英文|英语|日语|[248两四八]个?空格)|\b(?:use|using|switch to)\s+(?!the\b|our\b|my\b|project\b|default\b|what\b)[a-z][a-z0-9_.-]*/u;
  if (once.test(text) && specified.test(text)) return {...empty,mode:'override'};
  const topics=new Set();
  for (const words of families) if (words.some(term=>literal(text,term))) topics.add(words[0]);
  return {text,topics,mode:''};
}

export function relevance(query,term) {
  if (!query?.text || typeof term!=='string') return 0;
  const word=term.normalize('NFKC').trim().toLowerCase();
  return literal(query.text,word)?2:query.topics.has(alias.get(word))?1:0;
}

// 文件名仅作读盘预筛，实际交付仍核对来源、主题、正文、范围、版本与禁用状态。
export function candidateKey(key,query) {
  if (!query?.text) return false;
  if (key.startsWith('global:')) return query.topics.has('回复语言') && key.includes('-个人偏好-回复语言');
  if (!key.startsWith('project:')) return false;
  return [...query.topics].some(topic=>key.includes('-项目约定-'+topic))
    || key.includes('-测试复核-') && /测试|test|pytest/.test(query.text);
}

export function learnedTrigger(entry,query) {
  if (entry.readOnly || entry.source!==entry.scope || !['global','project'].includes(entry.scope) || !query?.text) return '';
  if (/^用户(?:偏好|纠正) · [a-f0-9]{64}$/.test(entry.description)) {
    const intent=explicitIntent('记住，'+entry.body);
    if (intent?.scope===entry.scope && intent.body===entry.body && query.topics.has(intent.topic)
        && entry.title===(intent.scope==='project'?'项目约定':'个人偏好')+' · '+intent.topic) return intent.topic;
  }
  if (entry.scope==='project' && /^(?:复测|测试)记录 · [a-f0-9]{64}$/.test(entry.description)) {
    const family=/^(Node\.js|Node|npm|pytest|Cargo|Go) 测试复核 · [a-f0-9]{10}$/.exec(entry.title)?.[1];
    if (family && /测试|test/.test(query.text) && literal(query.text,family.toLowerCase())) return family;
  }
  return '';
}

export function identity(root,session) {
  if (session?.header?.origin==='subagent' || session?.header?.delegationDepth
      || session?.header?.parentSessionId || session?.header?.isSeeded) return '';
  try { return JSON.stringify([rootKey(root),session?.id,session?.header?.createdAt]); }
  catch { return ''; }
}
