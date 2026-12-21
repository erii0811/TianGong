// A small, closed grammar shared by the host and CLI. No prompt text, paths,
// commands or authorizations are copied out of a user's instruction.
const side = /猫猫|gemini|龙娘|codex|gpt/gi;
const provider = name => /猫猫|gemini/i.test(name) ? 'gemini' : 'gpt';
const other = p => p === 'gemini' ? 'gpt' : 'gemini';
const review = /^(?:都|要|各自|完整|分别|独立|重新|来|再|负责|做|进行|只|主|最终|的)*(?:审[核查阅]|复[核审查]|验收|review|把关|审一遍|审$)/i;
const work = /^(?:先|负责|来|继续|接着|主|进行|做|去|重新|直接|开始|再)*(?:攻坚|修复|实现|实施|开发|修理|修|处理|编写|写代码|编码|写$|重构|修改|改代码|接手|执行|返工|返修|解决|改$|做$)/;
const count = /([一二两三四五六七八九十\d]+)轮/;
const unresolved = /没(?:有)?(?:能)?(?:修好|解决|通过|搞定|完成)|未(?:能)?(?:解决|通过|完成|修复)|不通过|失败|不过|无果|不行|搞不定|解决不了|修不好|仍有问题|还(?:有问题|不行)|未过/;
const change = /换人|换成|改由|换(?:给|到|由|让)?|交(?:给|由)|接替|接手|切到|切换|转给/;
const ambiguous = () => ({ ok: false, reason: 'ambiguous_role_instruction' });

export function validHandoffRule(rule, executor, available) {
  return rule && typeof rule === 'object' && !Array.isArray(rule)
    && Object.keys(rule).sort().join(',') === 'after,from,sameIssue,to'
    && ['gpt','gemini'].includes(rule.from) && rule.from === executor && rule.to === other(executor)
    && Number.isInteger(rule.after) && rule.after > 0 && rule.after < available
    && typeof rule.sameIssue === 'boolean';
}

export function parseRoleInstruction(raw, currentExecutor) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 2048) return ambiguous();
  if (/^\s*>/m.test(raw)) return ambiguous();
  const s = raw.normalize('NFKC').trim().replace(/\s+/g,'');
  if (/一次性|只(?:许|能|做|允许|授权)?一(?:次|轮)|确认|批准|同意|权限|授权|外发|从未|总结|回顾|演示|描述|修复过|审核过|否则|经我|等我|先问|不能|不得|无权|仅限/.test(s)) return ambiguous();
  if (/(?:没|不|未|别)(?:有)?(?:让|派|换|请|交|发|用|同意|允许|授权|审核|复核|攻坚|执行|实施|写|做|修(?:复|改)?(?:[,。!]|$))|昨天|刚才|上次|之前|过去|曾经|已经|已由|示范|复述|原话|能不能|能否|为何|要不要|求教|看法|(?:修复|修改|实现|提交|写|负责|完成)(?:了)?的(?:代码|补丁|变更|成果|内容|功能|文件)|(?:审查|复核|审核)(?:猫猫|龙娘)(?:修|写|做|改)/.test(s)) return ambiguous();
  if (/[?"“”‘’「」『』<>\x60]|(?:^|\n)>|是否|可否|能否|怎么|如何|为什么|说明一下|解释|举例|示例|比如|讨论|假设|分析一下|测试一下|翻译|不要|别让|先别|禁止|不用|不需要|取消|暂不|不让|别换|不换|不再|吗|呢|或者|还是让|不许|只讨论|试问|不交给|不派给|别派|别交|别用|不希望|还不想|不想|并非|不是|不应|无需|考虑|可以让|建议|计划让|claude|deepseek/i.test(s)) return ambiguous();
  const dual = /双(?:方|重)?(?:独立|重新|再|都|分别)*(?:审|复核|复审|复查)|(?:两边|两方|两人|两个|双方|(?:猫猫和龙娘|龙娘和猫猫))(?:都|要|完整|再|重新|各自|独立|分别|一起)*(?:审|复核|复审|复查)/.test(s);
  const threshold = s.match(count);
  const conditional = Boolean(threshold && unresolved.test(s));
  if ((threshold || /如果|若|假如|要是/.test(s)) && !conditional && !/下一轮(?:如需返修|如果需要返修)?/.test(s)) return ambiguous();
  if (conditional && (s.match(new RegExp(count,'g')).length !== 1 || !change.test(s))) return ambiguous();
  const executors = new Set(), reviewers = new Set(), destinations = new Set();
  const start = threshold ? s.indexOf(threshold[0]) : -1;
  const switchIndex = conditional ? s.slice(start).search(change) + start : -1;
  if (conditional && switchIndex < start) return ambiguous();
  const matches = [...s.matchAll(side)];
  for (const [i, match] of matches.entries()) {
    const p = provider(match[0]);
    const prefix = s.slice(0, match.index).split(/[,.。;!、]/).at(-1);
    const tail = s.slice(match.index + match[0].length, matches[i+1]?.index).split(/[,.。;!、]/)[0];
    const reviewing = review.test(tail) && !work.test(tail.split(/审|复核|复查/)[0]);
    if (reviewing || /(?:审核|复核|审查)(?:交给|给|由)$/.test(prefix)) reviewers.add(p);
    else if (conditional && match.index > start && (match.index > switchIndex || /接手|接替/.test(tail))) {
      destinations.add(p);
    }
    else if (work.test(tail) || /交给$|改由$|换成$|切到$|派给$|攻坚由$|换$/.test(prefix)
      || (conditional && match.index <= start && start - match.index < 12)) executors.add(p);
    else if (!(dual && /[和与、]/.test(tail))) return ambiguous();
  }
  if (executors.size > 1 || destinations.size > 1 || (!dual && reviewers.size > 1)) return ambiguous();
  let executor = [...executors][0];
  const reviewer = dual ? 'dual' : [...reviewers][0];
  const plan = {};
  if (conditional) {
    const to = [...destinations][0];
    if (!to && !/换人|换另一方|换对方/.test(s.slice(start))) return ambiguous();
    executor ||= currentExecutor || (to && other(to));
    const n = threshold[1];
    const after = ({ 一:1, 二:2, 两:2, 三:3, 四:4 })[n] ?? Number(n);
    const rule = { from: executor, to: to || other(executor), after,
      sameIssue: /同一|相同|同个|同样|同根|原问题/.test(s) };
    if (!validHandoffRule(rule, executor, 5) || (currentExecutor && executor !== currentExecutor)) return ambiguous();
    plan.handoffRule = rule;
  }
  if (executor && !(conditional && currentExecutor)) plan.executor = executor;
  if (reviewer) plan.reviewer = reviewer;
  if ((executor && /只读|仅审|只审|只做审核/.test(s)) || (reviewer && /下(?:一)?轮[^,。;]*(?:审|复核)/.test(s))) return ambiguous();
  if (!Object.keys(plan).length) return ambiguous();
  return { ok: true, plan, nextRound: !conditional && /下(?:一)?轮|接手|换成|改由/.test(s) };
}

export function resolveReviewRole({ reviewer = '', instruction } = {}) {
  const role = typeof reviewer === 'string' ? reviewer : '';
  if (instruction === undefined) {
    return ['', 'gpt', 'gemini', 'dual'].includes(role) ? { ok: true, reviewer: role } : { ok: false, reviewer: '' };
  }
  const { plan } = parseRoleInstruction(instruction);
  if (!plan?.reviewer || plan.executor || plan.handoffRule || (role && role !== plan.reviewer)) {
    return { ok: false, reviewer: '' };
  }
  return { ok: true, reviewer: plan.reviewer };
}
