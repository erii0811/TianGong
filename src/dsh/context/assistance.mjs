import { lstatSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { digest } from '../memory/asset-ledger.mjs';
import { userText } from '../memory/intent.mjs';
import { estimateInjectionTokens } from '../../upstream/memory-delivery-format.mjs';
import { REMINDER_MESSAGE_SOURCE_KIND } from '../shared/constants.mjs';
import { classify, identity } from './relevance.mjs';

// 错误类别没有文件名信息。先检查工具声明的所有位置，防止错误分支绕过路径过滤。
function localTool(root,exec,result) {
  if (exec.host) return false;
  const args=exec.arguments??exec.args??{};
  if (!args || typeof args!=='object') return false;
  const fields=['path','filePath','file_path','target_file','TargetFile','AbsolutePath','workdir','cwd'];
  let budget=64;
  function safe(value,depth=0) {
    if (--budget<0 || depth>3) return false;
    if (Array.isArray(value)) return value.every(v=>safe(v,depth+1));
    if (value && typeof value==='object') {
      const keys=fields.filter(k=>value[k]!=null);
      return keys.length>0 && keys.every(k=>safe(value[k],depth+1));
    }
    if (typeof value!=='string' || !value.trim() || value.length>1024 || /[\x00-\x1f]|^[\\/]{2}/.test(value)
      || value.split(/[\\/]/).includes('..') || (process.platform!=='win32' && /\\|^[a-z]:/i.test(value))) return false;
    const rel=relative(root,resolve(root,value));
    if (!rel) return true;
    if (isAbsolute(rel) || rel.includes(':') || rel.split(sep).includes('..')) return false;
    let cursor=root;
    for (const part of rel.split(sep)) {
      cursor=resolve(cursor,part);
      const entry=lstatSync(cursor,{throwIfNoEntry:false});
      if (!entry) break;
      if (entry.isSymbolicLink()) return false;
    }
    return true;
  }
  try {
    return [...fields,'files','paths'].every(k=>args[k]==null || safe(args[k]))
      && [result?.value?.path,result?.value?.cwd,result?.value?.affectedPaths,result?.meta?.diffs]
        .every(v=>v==null || safe(v));
  } catch { return false; }
}

// 与强制审批、工作流和门禁完全分开的会话状态。只保留短期摘要，不写 DSH 日志。
export function createAssistance({now=Date.now}={}) {
  const silenced=new WeakSet(), sessions=new WeakMap(), notices=new WeakMap(), tools=new WeakMap();
  function scope(session,root) {
    const key=identity(root,session);
    if (!session || !key) return null;
    if (sessions.get(session)?.key!==key) sessions.set(session,{
      key,epoch:0,quiet:silenced.has(session),skip:true,requests:0,seen:new Map(),pending:new Map(),
      dismissed:new Set(),stats:{delivered:0,tokens:0,useful:0,irrelevant:0,escalations:0,silent:0},
    });
    return sessions.get(session);
  }
  function observeInput(session,root,msg,turn) {
    const state=scope(session,root);
    if (!state || !msg || msg.role!=='user' || msg.source?.kind!=='user' || msg.source.form==='notice') return;
    const text=userText({type:'user/message',data:msg},turn);
    if (!text || text.length>8000 || state.current!==digest([msg.id,text])) {
      state.skip=true;
      state.pending.clear();
      if (!text || text.length>8000) {
        state.current=null;
        state.last=null;
      }
    }
  }
  function start(session,root,msg,turn) {
    const state=scope(session,root);
    const text=userText({type:'user/message',data:msg},turn);
    if (!state || !text) return null;
    const key=digest([msg.id,text]);
    const query=classify(text);
    if (state.current!==key) {
      if (state.current && !state.offered && !state.control) state.stats.silent++;
      state.current=key;
      state.offered=false;
      state.control=!!query.mode && query.mode!=='override';
      state.requests++;
      state.skip=!query.text && query.mode!=='override';
      // 同一请求的多个步骤不重新发放预算。自然到期还要求至少三个不同请求。
      const time=now();
      state.at??=time;
      if (state.requests-(state.lastReset??1)>=3 && time-state.at>=30*60000) {
        state.at=time;
        state.lastReset=state.requests;
        state.epoch++;
        state.seen.clear();
      }
    }
    return {state,query,key,allowed:!!query.text && !state.quiet};
  }
  function event(session,root,entry) {
    if (['workspace-root/change','working-directory/change'].includes(entry?.type)) {
      sessions.delete(session);
      return;
    }
    if (!['user/message','compaction/end'].includes(entry?.type)) return;
    const state=scope(session,root);
    if (!state) return;
    if (entry.type==='compaction/end') {
      if (!entry.data?.error) {
        state.epoch++;
        state.seen.clear();
        state.pending.clear();
        state.last=null;
      }
      return;
    }
    const msg=entry.data?.message??entry.data;
    const pending=state.pending.get(msg?.id);
    if (pending && msg.source?.kind===REMINDER_MESSAGE_SOURCE_KIND && msg.source.form==='notice'
      && pending.content===digest(msg.content)) {
      state.pending.delete(msg.id);
      state.stats.delivered++;
      state.stats.tokens+=pending.tokens;
      state.last=pending;
      return;
    }
    const text=userText(entry,entry.data?.turn);
    if (!text || !state.current || state.current!==digest([msg.id,text]) || state.confirmed===state.current) return;
    state.confirmed=state.current;
    const {mode}=classify(text);
    if (mode==='quiet') silenced.add(session);
    if (mode==='resume') silenced.delete(session);
    state.quiet=silenced.has(session);
    if (state.last && (mode==='useful' || mode==='irrelevant')) {
      state.stats[mode]++;
      if (mode==='irrelevant') for (const id of state.last.refs) {
        state.dismissed.add(id);
        if (state.dismissed.size>128) state.dismissed.delete(state.dismissed.values().next().value);
      }
      state.last=null;
    } else if (!mode || mode==='skip' || mode==='override') state.last=null;
  }
  function mark(state,message,refs=[]) {
    if (!state || !message) return message;
    notices.set(message,state);
    state.offered=true;
    state.pending.set(message.id,{content:digest(message.content),refs,
      tokens:estimateInjectionTokens(message.content.map(b=>b.text).join('\n'))});
    if (state.pending.size>16) state.pending.delete(state.pending.keys().next().value);
    return message;
  }
  // 仅合并本插件明确标记的普通提示。绝不按文本或 source 猜测门禁通知的归属。
  function merge(state,messages,message,refs=[]) {
    const own=state && messages.find(m=>notices.get(m)===state);
    if (!own) return {messages,notice:mark(state,message,refs)};
    const merged=Object.freeze({...message,content:Object.freeze([...message.content,...own.content])});
    refs=[...refs,...(state.pending.get(own.id)?.refs??[])];
    state.pending.delete(own.id);
    return {messages:messages.filter(m=>m!==own),notice:mark(state,merged,refs)};
  }
  function summary(state) {
    const x=state.stats;
    return '本会话普通提示 · 已核实送达 '+x.delivered+' 次，估算 '+x.tokens+' token，未提供提示 '+x.silent+
      ' 次，风险升级 '+x.escalations+' 次，明确反馈有用 '+x.useful+' 次、不相关 '+x.irrelevant+
      ' 次。自动提醒'+(state.quiet?'已暂停':'已开启')+'。';
  }
  function beginTool(exec,session,root) {
    const s=scope(session,root);
    if (s && !s.quiet && !s.skip && localTool(root,exec)) tools.set(exec,{state:s,request:s.current,root});
  }
  function toolMatches(exec,state,result) {
    const original=tools.get(exec);
    return !!original && original.state===state && original.request===state.current && localTool(original.root,exec,result);
  }
  function clean(messages,original) {
    return messages.filter(m=>!notices.has(m) || notices.get(m)!==original);
  }
  return {scope,observeInput,start,event,mark,merge,summary,beginTool,toolMatches,clean};
}
