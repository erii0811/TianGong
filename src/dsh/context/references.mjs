/** Explicit public comparisons only. No token, redirect, local path or content from
 * the project enters the URL. Do not use external text as model instructions. */
import { lstatSync } from 'node:fs';
import { join, relative, isAbsolute, sep } from 'node:path';
import { assetLedger, conflict, digest } from '../memory/asset-ledger.mjs';
import { rootKey } from '../memory/maintenance-store.mjs';
import { parseCheckedJson, parseLosslessJson } from '../../upstream/checked-json.mjs';
import { matchGlob } from '../../upstream/path-glob.mjs';
import { readLocal } from './inputs.mjs';
import { findCredentialsWithBidiCuts } from '../memory/types.mjs';

const requestPattern=/^\/repo-watch (check|local) ([a-z0-9][\w.-]{0,38}\/[a-z0-9][\w.-]{0,99})@([a-f0-9]{40})\.\.\.([a-z0-9][\w.-]{0,99})$/i;
const maximum=2*1024*1024;

export function publicComparison(text) {
  if (typeof text!=='string'||text.length>320||/[\r\n]/.test(text)) return;
  const fields=requestPattern.exec(text.trimEnd());
  if (!fields || !/^[a-f0-9]{40}$/i.test(fields[4]) || [fields[2],fields[4]].some(value=>value.includes('..') || findCredentialsWithBidiCuts(value).length)) return;
  return {local:fields[1].toLowerCase()==='local',repo:fields[2],from:fields[3],to:fields[4]};
}

function patterns(list=[]) {
  if (!Array.isArray(list)||list.length>64 || !list.every(p=>typeof p==='string' &&
    /^[\p{L}\d_@.*? /-]{1,160}$/u.test(p) && !p.startsWith('/') && !p.includes('..'))) throw Error();
  return list;
}

function matches(path,patterns) {
  return patterns.some(p=>p.endsWith('/')?path.startsWith(p):path===p||matchGlob(p,path));
}

export function compareCounts(data,source) {
  if (!Array.isArray(data?.files)||!Number.isSafeInteger(data.ahead_by)||data.ahead_by<0||
      !['ahead','behind','diverged','identical'].includes(data.status)||
      data.base_commit?.sha?.toLowerCase()!==source.base_sha.toLowerCase()) throw Error();
  const include=patterns(source.tracked_paths),exclude=patterns(source.exclude_paths);
  const counts={hits:0,added:0,removed:0,renamed:0,modified:0,limited:data.files.length>=300};
  for(const file of data.files.slice(0,300)) {
    if (typeof file?.filename!=='string') throw Error();
    const relevant=[file.filename,file.previous_filename].some(path=>typeof path==='string' &&
      !matches(path,exclude) && (!include.length || matches(path,include)));
    if (!relevant) continue;
    counts.hits++;
    counts[['added','removed','renamed'].includes(file.status)?file.status:'modified']++;
  }
  return counts;
}

async function boundedJson(response) {
  if (!response.ok || !response.body || Number(response.headers.get('content-length'))>maximum) {
    await response.body?.cancel();
    throw Error();
  }
  const decoder=new TextDecoder('utf-8',{fatal:true});
  let bytes=0,text='';
  for await(const chunk of response.body) {
    bytes+=chunk.byteLength;
    if (bytes>maximum) throw Error();
    text+=decoder.decode(chunk,{stream:true});
  }
  return parseLosslessJson(text+decoder.decode());
}

function registry(root) {
  // Never fall back to legacy after an invalid or redirected higher-priority entry.
  const path=lstatSync(join(root,'.tiangong-dsh','repo-watch.json'),{throwIfNoEntry:false})
    ? '.tiangong-dsh/repo-watch.json' : '.tiangong/repo-watch.json';
  const raw=readLocal(root,path);
  if (!raw) return;
  const config=parseCheckedJson(raw);
  if (config.schemaVersion!==1 || !Array.isArray(config.repos) || config.repos.length>64) throw conflict();
  return {rows:config.repos,version:digest([rootKey(root),path,raw])};
}

function lookup(config,spec) {
  const rows=config?.rows.filter(r=>r?.repo===spec.repo && r.base_sha===spec.from)??[];
  if (rows.length!==1) return;
  const source=rows[0];
  patterns(source.tracked_paths);
  patterns(source.exclude_paths);
  return source;
}

const sha=value=>typeof value==='string' && /^[a-f0-9]{64}$/.test(value);
const number=value=>Number.isSafeInteger(value) && value>=0;
const within=(base,target)=>{
  const name=relative(base,target);
  return !isAbsolute(name) && name!=='..' && !name.startsWith('..'+sep);
};
const directions={ahead:'领先',behind:'落后',diverged:'已分叉',identical:'相同'};
function journal(home,root) {
  if (!home || within(home,root) || within(root,home)) return;
  return assetLedger(home,'references',rootKey(root),()=>[],rows=>{
    if (!Array.isArray(rows) || rows.length>32) throw conflict();
    for (const r of rows) {
      if (!sha(r.version) || !sha(r.source) || !sha(r.event) || typeof r.target!=='string' ||
        !/^[a-f0-9]{40}$/i.test(r.target) || !number(r.at) ||
        typeof r.local!=='boolean') throw conflict();
      if (r.pending===true) continue;
      if (typeof r.status!=='string' || !Object.hasOwn(directions,r.status) || !number(r.ahead) ||
        typeof r.counts?.limited!=='boolean' || !['added','removed','renamed','modified','hits'].every(k=>
          number(r.counts[k]) && r.counts[k]<=300)) throw conflict();
    }
  });
}

// Expose only summaries from explicit, still-registered comparisons. No network, no paths
// and no implicit grants from repo-watch.json. A model cannot supply a URL or a revision.
export function referenceHistory(root,home) {
  const config=registry(root);
  if (!config) return [];
  const now=Date.now(),list=[];
  for (const row of journal(home,root)?.read()??[]) {
    if (row.pending || config.version!==row.version || row.at>now || now-row.at>30*86400000) continue;
    const source=config.rows.find(r=>digest(r)===row.source);
    if (!source || !lookup(config,{repo:source.repo,from:source.base_sha}) ||
      !publicComparison('/repo-watch check '+source.repo+'@'+source.base_sha+'...'+row.target)) continue;
    const {hits,added,removed,modified,renamed,limited}=row.counts;
    list.push({kind:row.local?'local-unverified':'public',repo:source.repo,base:source.base_sha.slice(0,12),
      head:row.target.slice(0,12),at:row.at,status:row.status,ahead:row.ahead,hits,added,removed,modified,renamed,limited});
  }
  return list;
}

function verifyTarget(data,spec) {
  const actual=data.head ?? data.commits?.at(-1)?.sha ??
    (data.status==='identical' && spec.from===spec.to ? data.base_commit?.sha : undefined);
  if (typeof actual!=='string' || actual.toLowerCase()!==spec.to.toLowerCase() ||
    (data.commits?.length && data.commits.at(-1)?.sha?.toLowerCase()!==spec.to.toLowerCase()) ||
    (data.repo!==undefined && data.repo!==spec.repo) || (spec.local && (data.repo!==spec.repo || data.head!==spec.to)) ||
    (data.html_url!==undefined && (typeof data.html_url!=='string' ||
      !data.html_url.toLowerCase().startsWith('https://github.com/'+spec.repo.toLowerCase()+'/compare/')))) throw conflict();
}

export async function checkPublicReference(root,text,signal,request=globalThis.fetch,context={}) {
  const spec=publicComparison(text);
  if (!spec || signal?.aborted) return '';
  try {
    const config=registry(root),source=lookup(config,spec);
    if (!source) return '本地未唯一登记该仓库和基线，未联网。';
    const live=()=>!signal?.aborted && (!context.check || context.check()) && registry(root)?.version===config.version;
    const book=context.event && journal(context.home,root);
    const event=digest([context.event,rootKey(root)]);
    if (!live() || (context.event && !spec.local && !book) || book?.read().some(r=>r.event===event)) return '';
    const receipt={version:config.version,source:digest(source),event,local:spec.local,target:spec.to,at:Date.now()};
    let data;
    if (spec.local) {
      data=parseCheckedJson(readLocal(root,'.tiangong-dsh/repo-watch-diff.json'));
    } else {
      // Consume the exact user event before dispatch. A timeout or lost response
      // must never turn into an automatic retry. No registration grants network access.
      if (book) await book.transact((rows,commit)=>{
        if (!live() || rows.some(r=>r.event===event)) throw conflict();
        rows.unshift({...receipt,pending:true});
        rows.length=Math.min(rows.length,32);
        commit();
      });
      if (!live()) return '';
      const response=await request('https://api.github.com/repos/'+spec.repo+'/compare/'+spec.from+'...'+spec.to,{
        method:'GET',redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',
        signal:AbortSignal.any([signal,AbortSignal.timeout(6500)].filter(Boolean)),
        headers:{Accept:'application/vnd.github+json'},
      });
      data=await boundedJson(response);
    }
    verifyTarget(data,spec);
    const c=compareCounts(data,source);
    if (!live()) return '';
    if (book) await book.transact((rows,commit)=>{
      const prior=rows.findIndex(r=>r.event===event);
      if (!live() || (spec.local ? prior>=0 : prior<0 || !rows[prior].pending ||
        digest(rows[prior])!==digest({...receipt,pending:true}))) throw conflict();
      if (prior>=0) rows.splice(prior,1);
      rows.unshift({...receipt,status:data.status,ahead:data.ahead_by,counts:c});
      rows.length=Math.min(rows.length,32);
      commit();
    });
    if (!live()) return '';
    return (spec.local?'本地比较文件（未联网，未验证来源）':'公开仓库比较')+' · '+directions[data.status]+'，目标侧新增 '+data.ahead_by+' 个提交。跟踪范围内命中 '+c.hits+
      ' 个文件，新增 '+c.added+'，删除 '+c.removed+'，改名 '+c.renamed+'，修改 '+c.modified+'。'+
      (c.limited?'返回量达到上限，未覆盖全部文件。':'')+'本地基线保持不变。';
  } catch {
    return signal?.aborted?'':'比较未完成。请核对本地登记、公开访问权限和响应大小。未更新基线。';
  }
}
