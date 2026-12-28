/** Explicit requests only. Treat project configuration as data, never executable input. */
import { parseCheckedJson } from '../../upstream/checked-json.mjs';
import { matchGlob } from '../../upstream/path-glob.mjs';
import { posix, join } from 'node:path';
import { assertManagedFile } from '../../upstream/tiangong-home.mjs';
import { clean, discover, projectEntries, readLocal, tierConfig } from './inputs.mjs';

export function repoWatch(root) {
  const text=readLocal(root,'.tiangong-dsh/repo-watch.json') ?? readLocal(root,'.tiangong/repo-watch.json');
  if (!text) return '未发现已登记的参考仓库。';
  try {
    const config=parseCheckedJson(text);
    if (config.schemaVersion!==1 || !Array.isArray(config.repos)) throw new Error();
    const rows=[];
    for (const item of config.repos.slice(0,16)) {
      if (typeof item?.repo!=='string' || !/^[\w.-]+\/[\w.-]+$/.test(item.repo) ||
          typeof item.base_sha!=='string' || !/^[a-f0-9]{40}$/i.test(item.base_sha)) continue;
      const paths=Array.isArray(item.tracked_paths)?item.tracked_paths.filter(p=>typeof p==='string' &&
        /^[\w./-]{1,80}$/.test(p) && !p.includes('..') && !p.startsWith('/')).slice(0,5):[];
      rows.push(item.repo+' @ '+item.base_sha+' · '+paths.join(', '));
    }
    return '本地登记的比较基线（未联网）\n'+rows.join('\n').slice(0,800);
  } catch { return '参考仓库配置无效，未加载。'; }
}

function linkWarnings(root,path,source) {
  let count=0, checks=0, fence='';
  for (const line of source.split(/\r?\n/)) {
    const mark=/^\s*(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (mark) {
      if (!fence) fence=mark[1];
      else if (mark[1].startsWith(fence) && !mark[2].trim()) fence='';
      continue;
    }
    if (fence) continue;
    for (const m of line.replace(/\x60[^\x60]*\x60/g,'').matchAll(/\]\(([^\s)]{1,250})\)/g)) {
      const ref=m[1].split(/[?#]/)[0];
      if (!ref || /^(?:[a-z]+:|\/)/i.test(ref)) continue;
      if (++checks>24) return count;
      try {
        const rel=posix.join(posix.dirname(path),decodeURIComponent(ref));
        if (rel.startsWith('../') || /[:\\\0]/.test(rel) ||
            !assertManagedFile(root,join(root,rel))?.isFile()) count++;
      } catch { count++; }
    }
  }
  return count;
}

export function skillAudit(root) {
  const files=discover(root,'',path=>/(^|\/)SKILL\.md$/i.test(path),6,48);
  const paths=new Map(),bodies=new Map(),descriptions=new Map(),issues=[];
  let skipped=0;
  for(const path of files) {
    const text=readLocal(root,path);
    if (!text) { skipped++; continue; }
    const header=/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
    if (!header) { issues.push(path+' · 缺少元数据'); continue; }
    const name=/^name:[ \t]*([\w-]+)[ \t]*$/m.exec(header[1])?.[1];
    if (!name) issues.push(path+' · 请核对技能名');
    else if (paths.has(name)) issues.push(path+' · 同名 '+paths.get(name));
    else paths.set(name,path);
    const description=/^description:[ \t]*(.+)$/m.exec(header[1])?.[1]?.trim();
    if (!description || description.length>600) issues.push(path+' · 请核对触发说明');
    else {
      const key=description.toLowerCase().replace(/\s+/g,' ');
      if (descriptions.has(key)) issues.push(path+' · 触发说明重复 '+descriptions.get(key));
      else descriptions.set(key,path);
    }
    const broken=linkWarnings(root,path,text.slice(header[0].length));
    if (broken) issues.push(path+' · 本地文件链接不可用 '+broken+' 处');
    const body=text.slice(header[0].length).trim().replace(/\s+/g,' ');
    if (!body || text.split('\n').length>400) issues.push(path+' · 请核对正文长度');
    if (body && bodies.has(body)) issues.push(path+' · 正文重复 '+bodies.get(body));
    else bodies.set(body,path);
  }
  return '技能只读体检 · 发现 '+files.length+' 份，未读取 '+skipped+' 份，提示 '+issues.length+' 条。\n'+issues.slice(0,10).join('\n').slice(0,900);
}

export function testPlan(root,query) {
  try {
    const tiers=tierConfig(root);
    const files=query.split(/\s+/).filter(s=>/^[\w.-][\w./-]{0,180}$/.test(s) && !s.includes('..')).slice(0,24);
    const items=[];
    const add=(tier,item,scoped=false)=>{
      if (scoped && !item?.paths?.slice?.(0,32)?.some(pattern=>typeof pattern==='string' &&
        pattern.length<=100 && files.some(file=>matchGlob(pattern,file)))) return;
      if (typeof item?.command!=='string' || !item.command.trim()) return;
      const ms=item.budgetMs;
      items.push(tier+' · '+clean(item.command).slice(0,140)+(Number.isSafeInteger(ms)&&ms>0?' ('+ms+' ms)':''));
    };
    for(const key of ['t0','t1']) {
      const tier=tiers[key];
      add(key,tier);
      if (Array.isArray(tier?.domains)) for(const domain of tier.domains.slice(0,24)) add(key,domain,true);
    }
    for(const entry of Object.values(tiers.t2??{}).slice(0,24)) add('t2',entry,true);
    for(const command of projectEntries(root)) add('t3',{command});
    return items.length?'项目候选命令，执行前核对范围和权限。\n'+items.join('\n').slice(0,1000):'未发现匹配的分层测试。';
  } catch { return '测试分层配置无效，未加载。'; }
}
