/** Explicit public comparisons only. No token, redirect, local path or content from
 * the project enters the URL. Do not use external text as model instructions. */
import { parseCheckedJson } from '../../upstream/checked-json.mjs';
import { matchGlob } from '../../upstream/path-glob.mjs';
import { readLocal } from './inputs.mjs';
import { findCredentialsWithBidiCuts } from '../memory/types.mjs';

const requestPattern=/^\/repo-watch (check|local) ([a-z0-9][\w.-]{0,38}\/[a-z0-9][\w.-]{0,99})@([a-f0-9]{40})\.\.\.([a-z0-9][\w.-]{0,99})$/i;
const maximum=2*1024*1024;

export function publicComparison(text) {
  if (typeof text!=='string'||text.length>320||/[\r\n]/.test(text)) return;
  const fields=requestPattern.exec(text.trimEnd());
  if (!fields || [fields[2],fields[4]].some(value=>value.includes('..') || findCredentialsWithBidiCuts(value).length)) return;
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
  return JSON.parse(text+decoder.decode());
}

export async function checkPublicReference(root,text,signal,request=globalThis.fetch) {
  const spec=publicComparison(text);
  if (!spec || signal?.aborted) return '';
  try {
    const local=readLocal(root,'.tiangong-dsh/repo-watch.json')??readLocal(root,'.tiangong/repo-watch.json');
    const config=parseCheckedJson(local);
    const rows=config.schemaVersion===1 && Array.isArray(config.repos)? config.repos.filter(item=>
      item?.repo===spec.repo && item?.base_sha===spec.from) : [];
    if(rows.length!==1) return '本地未唯一登记该仓库和基线，未联网。';
    const source=rows[0];
    patterns(source.tracked_paths);
    patterns(source.exclude_paths);
    let data;
    if (spec.local) {
      data=parseCheckedJson(readLocal(root,'.tiangong-dsh/repo-watch-diff.json'));
      if (data.repo!==spec.repo || data.head!==spec.to || !/^[a-f0-9]{40}$/i.test(data.head)) throw Error();
    } else {
      const response=await request('https://api.github.com/repos/'+spec.repo+'/compare/'+spec.from+'...'+spec.to,{
        method:'GET',redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',
        signal:AbortSignal.any([signal,AbortSignal.timeout(6500)].filter(Boolean)),
        headers:{Accept:'application/vnd.github+json'},
      });
      data=await boundedJson(response);
    }
    const c=compareCounts(data,source);
    const direction={ahead:'领先',behind:'落后',diverged:'已分叉',identical:'相同'}[data.status];
    return (spec.local?'本地比较文件（未联网，未验证来源）':'公开仓库比较')+' · '+direction+'，目标侧新增 '+data.ahead_by+' 个提交。跟踪范围内命中 '+c.hits+
      ' 个文件，新增 '+c.added+'，删除 '+c.removed+'，改名 '+c.renamed+'，修改 '+c.modified+'。'+
      (c.limited?'返回量达到上限，未覆盖全部文件。':'')+'本地基线保持不变。';
  } catch {
    return signal?.aborted?'':'比较未完成。请核对本地登记、公开访问权限和响应大小。未更新基线。';
  }
}
