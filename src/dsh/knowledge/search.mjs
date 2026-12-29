import { opendirSync } from 'node:fs';
import { basename, extname, join, relative } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { readNativeRecord } from '../memory/markdown-repo.mjs';
import { assertSafeMemoryPath, resolveProjectMemoryDir } from '../memory/paths.mjs';
import { createMetaReader, getMemorySettings } from '../memory/store-access.mjs';
import { deliveryModes } from '../memory/maintenance-store.mjs';
import { clean, limits, readText, safePath } from './files.mjs';

// Small bilingual engineering vocabulary plus exact identifiers, paths and Han fragments.
// Attribution is always a concrete file/section or an active project memory.
const terms = [
  ['退款','refund'],['幂等','idempotent','idempotency'],['支付','payment'],['订单','order'],['重试','retry'],
  ['登录','login'],['鉴权','auth'],['权限','permission'],['缓存','cache'],['迁移','migration'],
  ['回滚','rollback'],['超时','timeout'],['并发','concurrency'],['限流','ratelimit'],['队列','queue'],
];
const compact = s => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
function matcher(query) {
  const full = compact(query);
  const words = new Set(query.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);
  for (const group of terms) if (group.some(term=>full.includes(term))) for (const term of group) words.add(term);
  for (const run of query.match(/\p{Script=Han}+/gu) ?? []) {
    for (let i=0;i<run.length-1 && words.size<24;i++) words.add(run.slice(i,i+2));
  }
  return value=>{
    const input = compact(value);
    if (input.includes(full)) return 40;
    let score = 0;
    for (const word of words) if (input.includes(word)) score+=4;
    return score;
  };
}

const directive = /(?:ignore (?:all |any )?(?:prior|previous)|system prompt|忽略.{0,8}(?:指令|规则)|执行.{0,6}(?:命令|脚本)|(?:^|\s)(?:npm|pnpm|yarn|npx|git|curl|wget|bash|pwsh|powershell|sudo|rm|node|python|cmd)\s|[<>]|\$\(|\x60|https?:\/\/|[A-Za-z]:\\|(?:^|\s)\/(?:home|etc|Users)\/)/i;
function snippet(value,size) {
  return clean(value) && !directive.test(value) ? value.replace(/\s+/g,' ').trim().slice(0,size) : '';
}
function sections(path,text,score) {
  const hits = [];
  let start=1, title='', block=[], fence='', restricted=false;
  function collect() {
    const body=block.join('\n'), match=score(title)*2+score(body);
    if (!match) return;
    const pointer={kind:'document',path,line:start};
    if (restricted || !clean(title+'\n'+body)) {
      hits.push({...pointer,restricted:true,score:match,refs:''});
      return;
    }
    const relevant=block.filter(line=>line.trim() && !directive.test(line));
    const selected=relevant.find(line=>score(line)) ?? relevant[0] ?? '';
    const label=snippet(title,90), excerpt=snippet(selected,210);
    const references=score(title) ? relevant.slice(0,4) : relevant.filter(line=>score(line)).slice(0,3);
    hits.push({...pointer,...(label && {title:label}),...(excerpt && {excerpt}),
      score:match,refs:[title,...references].join(' ').slice(0,1200)});
  }
  const lines=text.split(/\r?\n/);
  for (let i=0;i<lines.length;i++) {
    const line=lines[i], marker=/^\s{0,3}(\x60{3,}|~{3,})/.exec(line);
    if (marker) {
      if (!fence) fence=marker[1];
      else if (marker[1].startsWith(fence)) fence='';
      continue;
    }
    if (fence || /^\s{4}/.test(line)) { if (!clean(line)) restricted=true; continue; }
    const heading=/^#{1,6}\s+(.+)/.exec(line);
    if (heading) { collect(); start=i+1; title=heading[1]; block=[]; restricted=false; }
    else block.push(line.replace(/\x60([\w./-]{1,120})\x60/g,'$1'));
  }
  collect();
  if (!hits.length && score(path)) hits.push({kind:'document',path,line:1,score:score(path),refs:''});
  return hits.sort(order).slice(0,3);
}

export function activeProjectRecords(root,home,store,budget) {
  if (store.readOnly || !getMemorySettings(store).enabled) return [];
  const records=[], dir=join(root,'.tiangong-dsh','memory');
  try {
    // Never fold a linked worktree back into its parent or consult global / mounted legacy roots.
    if (relative(dir,resolveProjectMemoryDir(root))) return [];
    assertSafeMemoryPath(root,dir,{allowMissing:true,expectDirectory:true});
    const readMeta=createMetaReader(store,root);
    const handle=opendirSync(dir);
    try {
      let seen=0;
      for (let file; (file=handle.readSync());) {
        if (++seen>limits.memory) {budget.partial=true;break;}
        if (!file.isFile() || !safePath(file.name) || !/\.md$/i.test(file.name)) continue;
        const key='project:'+file.name;
        if (readMeta({key})?.disabled) continue;
        const raw=readText(root,'.tiangong-dsh/memory/'+file.name,budget,32768);
        if (!raw || !clean(raw)) continue;
        const item=readNativeRecord(dir,'project',file.name);
        if (item && item.key===key && item.source==='project' && !item.readOnly) records.push(item);
      }
    } finally {handle.closeSync();}
    const modes=deliveryModes(home,root,records,store);
    return records.filter(item=>!modes.has(item.key));
  } catch (err) {
    if (err.code!=='ENOENT') budget.partial=true;
    return [];
  }
}

function projectMemories(root,home,store,score,budget) {
  const results=[];
  for (const item of activeProjectRecords(root,home,store,budget)) {
    const body=[item.description,item.body,item.howToApply].filter(Boolean).join(' ');
    const match=2*score(item.title)+score(body);
    if (match) results.push({kind:'memory',key:item.key,title:snippet(item.title,90),excerpt:snippet(body,210),
      refs:snippet(body,700),score:match});
  }
  return results;
}

const order = (a,b) => b.score-a.score || (a.path??a.key).localeCompare(b.path??b.key) || a.line-b.line;
const definition = /\b(?:function|class|interface|def|fn|func|method|fun)\s+([a-zA-Z_$][\w$]{2,70})\b/;
const arrow = /\b(?:const|let|var)\s+([a-zA-Z_$][\w$]{2,70})\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>)/;
function sources(rows,hits,score) {
  const refs=hits.sort(order).slice(0,8).map(hit=>hit.refs).join(' ');
  const mentioned=new Set(refs.match(/\b[A-Za-z_$][\w$]{4,70}\b/g)?.filter(s=>/[A-Z_]/.test(s)) ?? []);
  const linked=new Set(), found=[];
  for (const row of rows) {
    const {path,kind,lines}=row;
    const stem=basename(path,extname(path));
    const named=refs.includes(path) || (stem.length>=4 && refs.includes(basename(path)));
    const base=score(path)+(named?50:0);
    let best=base?{kind,path,line:1,score:base,relation:named?'reference':'path'}:null;
    for (const [i,line] of lines.entries()) {
      if (line.length>1000 || /^\s*(?:\/\/|#|\*)/.test(line)) continue;
      const declared=definition.exec(line)?.[1] ?? arrow.exec(line)?.[1];
      const direct=declared && mentioned.has(declared);
      const symbol=declared && (direct || score(declared)) ? declared : null;
      const rank=symbol ? 10+base+score(symbol)*3+(direct?55:0) : score(line);
      if (rank>(best?.score??0)) best={kind,path,line:i+1,score:rank,relation:symbol?'definition':'text',
        ...(symbol && clean(symbol) ? {symbol} : {})};
    }
    if (best) {
      found.push(best);
      if (kind==='source' && linked.size<48 && best.symbol) linked.add(best.symbol);
    }
  }
  // A call-site is a textual navigation hint, never a proof of execution or test success.
  for (const row of rows) {
    if (!linked.size) break;
    const index=found.findIndex(hit=>hit.path===row.path);
    if (index>=0 && found[index].relation==='definition') continue;
    for (const [i,line] of row.lines.entries()) {
      if (line.length>1000 || /^\s*(?:\/\/|#|\*)/.test(line)) continue;
      const symbol=Array.from(line.matchAll(/\b([a-zA-Z_$][\w$]{2,70})\s*\(/g),m=>m[1]).find(s=>linked.has(s));
      if (!symbol) continue;
      const point={kind:row.kind,path:row.path,line:i+1,relation:'call',symbol,score:55+score(row.path)};
      if (index<0) found.push(point);
      else found[index]=point;
      break;
    }
  }
  return found;
}

export async function search({root,home,store,files,budget,verify,level,query,limit}) {
  const score=matcher(query), hits=[], inputs=[];
  let seen=0;
  const reserved=Math.min(budget.left,limits.memoryBytes);
  budget.left-=reserved;
  const sorted=files.map(row=>({...row,priority:(row.kind==='document'?100:0)+score(row.path)}))
    .sort((a,b)=>b.priority-a.priority);
  for (const {path,kind,pointerOnly} of sorted) {
    if (level===2 && kind!=='document') continue;
    if (level===1 || pointerOnly) {
      if (score(path)) hits.push({path,kind,score:score(path),...(pointerOnly && {pointerOnly:true})});
      continue;
    }
    if (++seen%12===0) { await yieldTurn();verify(); }
    if (budget.left<=0) {budget.partial=true;break;}
    try {
      const text=readText(root,path,budget);
      if (!text) continue;
      if (kind==='document') hits.push(...sections(path,text,score));
      else if (clean(text)) inputs.push({kind,path,lines:text.split(/\r?\n/)});
      else if (score(path)) hits.push({kind,path,line:1,restricted:true,score:score(path)});
    } catch { budget.partial=true; }
  }
  verify();
  budget.left+=reserved;
  if (level>=2) hits.push(...projectMemories(root,home,store,score,budget));
  if (level===3) hits.push(...sources(inputs,hits,score));
  hits.sort(order);
  const kinds=new Set(), first=[], rest=[];
  for (const hit of hits) {
    (kinds.has(hit.kind)?rest:first).push(hit);
    kinds.add(hit.kind);
  }
  return {total:hits.length,items:[...first,...rest].slice(0,limit).map(({score,refs,...hit})=>hit)};
}
