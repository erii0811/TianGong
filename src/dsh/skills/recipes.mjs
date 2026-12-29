import { classify } from '../context/relevance.mjs';
import { randomUUID } from 'node:crypto';
import { parseLosslessJson } from '../../upstream/checked-json.mjs';
import { testCommand } from '../engineering/evidence.mjs';
import { assetLedger, conflict, digest, invalid } from '../memory/asset-ledger.mjs';
import { replay, verifyTransfer } from './replay.mjs';
import { prepare } from './versions.mjs';

// 来源只决定流程类别和证据摘要。用户输入、命令参数、模型输出均不能变成指令。
const recipes = new Map([
  ['node-file',['Node.js 文件','Node.js file','只报告单文件覆盖，排除空文件兜底和跳过项，核对具名用例数。']],
  ['node',['Node.js','Node.js','排除文件级兜底，核对具名用例和唯一的总数、通过数、失败数。']],
  ['npm',['npm','npm','核实测试脚本实际选择的套件、具名用例、跳过项及失败数。']],
  ['python',['pytest','pytest','区分已通过、跳过、未选中与预期失败，核对收集范围和耗时。']],
  ['rust',['Cargo','Cargo','区分各目标、忽略项、文档测试和实际通过数。']],
  ['go',['Go','Go','逐包区分实际运行、缓存命中与没有测试文件。']],
]);
const hash = ref => typeof ref==='string' && /^[a-f0-9]{64}$/.test(ref);
const ttl=30*86400000;
export const nameFor=family=>'check-'+family;
export function familyOf(command) {
  if (!command || testCommand(command)!==command) return '';
  if (command==='npm test') return 'npm';
  if (command.endsWith('pytest')) return 'python';
  if (command==='cargo test') return 'rust';
  if (command==='go test ./...') return 'go';
  return command==='node --test'?'node':'node-file';
}

function template(family,level) {
  if (!recipes.has(family) || ![1,2].includes(level)) throw invalid();
  const [label,,detail]=recipes.get(family);
  return {name:nameFor(family),source:'tiangong-dsh/test-review',revision:family+'-v'+level,
    license:'GPL-3.0-only',description:label+' 测试结果复核',tools:[],scope:'project',
    body:'仅复核已有 '+label+' 测试结果。检查工作区、范围、退出状态和输出截断。'+detail+
      (level===2?' 分列已验证与未覆盖内容，注明重复尝试。':'')+'不代替验收，不授权任何操作。'};
}

export function choose(item,query) {
  if (!item?.recipe || typeof query!=='string' || query.length>96 || /[\r\n]/.test(query)) return '';
  const {family,level}=item.recipe;
  const [label,english]=recipes.get(family);
  if (!classify(query).text) return '';
  const q=query.trim().toLowerCase().replace(/[。.]$/,'');
  const subject=label.toLowerCase();
  const request=/^(?:请|帮我|请帮我)?(?:复查|复核|核对|检查|核验)(?:一下)? *(.*?) *的? *测试(?:结果|报告|汇总)$/.exec(q);
  if (request && (request[1]===subject || family==='node-file' && /^node\.js *单文件$/.test(request[1]))) return item.body;
  const cn=q.replace(/^请[ ]*/,'').replace(/^(?:核验|检查)[ ]*/,'').replace(/[ ]*测试结果$/,'');
  if (/^(?:请[ ]*)?(?:核验|检查)/.test(q) && q.endsWith('测试结果') && cn===label.toLowerCase()
    || level===2 && ['review ','check '].some(prefix=>q===prefix+english.toLowerCase()+' test results')) return item.body;
  return '';
}

export function candidate(state,recipe) {
  const entry=prepare(state,template(recipe.family,recipe.level));
  const select=q=>choose({...entry,recipe},q);
  const evaluation=replay(recipe.family,select);
  if (entry.conflicts.length || !evaluation.passed || !verifyTransfer(recipe.family,select).passed) throw conflict();
  const {id,...body}=entry;
  const record={...body,recipe,evaluation};
  return {...record,id:digest(record)};
}

export function observeStep(state,step,now) {
  const family=familyOf(step.command);
  if (!family || ![step.taskRef,step.runRef,step.sourceEventRef].every(hash)) throw invalid();
  const flow=digest(step.command);
  const rows=state.samples??=[];
  if (rows.some(r=>r.event===step.sourceEventRef)) return false;
  const retry=rows.some(row=>row.flow===flow && row.task===step.taskRef && row.success===false &&
    row.at<=now && now-row.at<=ttl);
  const success=step.outcome==='success' && step.attempts===1 && !step.failed && !retry;
  rows.unshift({family,flow,event:step.sourceEventRef,run:step.runRef,task:step.taskRef,success,at:now});
  rows.length=Math.min(128,rows.length);
  return true;
}

// 同一命令、不同主会话，最近一次失败之前的记录不再参与发现。
export function discoveries(state,now) {
  const groups=new Map(), stopped=new Set();
  for (const row of state.samples??[]) {
    if (!recipes.has(row.family) || ![row.flow,row.event,row.task,row.run].every(hash)
      || !Number.isSafeInteger(row.at) || now<row.at || now-row.at>ttl || stopped.has(row.flow)) continue;
    if (row.success!==true) { stopped.add(row.flow); continue; }
    const group=groups.get(row.flow)??{family:row.family,level:1,flow:row.flow,proof:[]};
    if (group.family!==row.family) continue;
    if (!group.proof.some(p=>p.run===row.run || p.event===row.event || p.task===row.task)) group.proof.push(row);
    groups.set(row.flow,group);
  }
  return [...groups.values()];
}

export const metric=(state,id)=>state.metrics?.find(row=>row.id===id);
export function track(state,id) {
  const rows=state.metrics??=[];
  if (!metric(state,id)) rows.push({id,hits:[],failures:0});
  return metric(state,id);
}

export function permitted(state,item,grants,now) {
  try {
    const {recipe:r}=item;
    const expected=template(r.family,r.level);
    if (state.automatic===false || state.rejected.includes(item.id) || metric(state,item.id)?.failures
        || !item.licensed || item.conflicts.length || item.feedbackProof || item.mode!=='source'
        || item.upstream!==expected.body || item.tools.length || item.permissionsChanged
        || ['name','source','revision','license','description','body'].some(k=>item[k]!==expected[k])) return false;
    const assessment=replay(r.family,q=>choose(item,q));
    if (!assessment.passed || digest(assessment)!==digest(item.evaluation) ||
      !verifyTransfer(r.family,q=>choose(item,q)).passed) return false;
    if (r.grant) return grants.rows.some(g=>g.id===r.grant && g.family===r.family && g.level===r.level);
    return hash(r.flow) && r.proof.length===2 && r.proof.every(p=>p.success===true && p.flow===r.flow
      && p.family===r.family && [p.run,p.event,p.task].every(hash) && Number.isSafeInteger(p.at)
      && p.at<=now && now-p.at<=ttl && state.samples?.some(row=>row.event===p.event && digest(row)===digest(p)))
      && ['run','event','task'].every(k=>r.proof[0][k]!==r.proof[1][k]);
  } catch { return false; }
}

export function catalog(home) {
  return assetLedger(home,'skill-sharing','catalog',()=>({rows:[]}),state=>{
    if (!Array.isArray(state.rows) || state.rows.length>64) throw conflict();
    for (const g of state.rows) {
      if (!hash(g.owner) || !hash(g.version) || !hash(g.id) || !Number.isSafeInteger(g.at)
        || g.manifest!==digest(template(g.family,g.level))) throw conflict();
    }
  });
}

export function grant(owner,item,now) {
  const {family,level}=item.recipe;
  return {id:digest(randomUUID()),owner,version:item.id,manifest:digest(template(family,level)),family,level,at:now};
}
export function shared(g,workspace) {
  const {name,body,license,revision}=template(g.family,g.level);
  return {id:g.id,own:g.owner===workspace,name,body,license,revision};
}

export function portable(item) {
  if (!item.licensed || item.conflicts.length) return '';
  const {name,description,source,license,body,tools}=item;
  return JSON.stringify({format:'tiangong-text-v1',name,description,source,license,body,tools});
}

export function unpack(text) {
  if (typeof text!=='string' || text.length>65536) throw invalid();
  try {
    const data=parseLosslessJson(text);
    if (data.format==='tiangong-text-v1' && Object.keys(data).sort().join(',')==='body,description,format,license,name,source,tools'
      && Array.isArray(data.tools)) return data;
  } catch { /* 只接受无重复键的单一格式 */ }
  throw invalid();
}
