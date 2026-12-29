// Only inspect immutable tree and index entries. Never run status/diff, filters or project commands.
import { execFile } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { unsupportedGitEnvironment } from '../guards/repo-hygiene.mjs';
import { readStable } from '../engineering/ledger.mjs';
import { digest } from '../memory/asset-ledger.mjs';
import { classify, safePath } from './files.mjs';

const run=promisify(execFile);
const oid=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

// The Host itself may have been launched from the untrusted project. On Windows
// a bare executable name could otherwise resolve to a project-local git.exe.
function executable(root) {
  for (const dir of (process.env.PATH??'').split(delimiter)) {
    if (!isAbsolute(dir) || /^[\\/]{2}/.test(dir)) continue;
    try {
      const file=realpathSync.native(join(dir,process.platform==='win32'?'git.exe':'git'));
      const rel=relative(root,file);
      if ((isAbsolute(rel) || rel.startsWith('..'+sep)) && lstatSync(file).isFile()) return file;
    } catch { /* missing path entry */ }
  }
  throw new Error();
}
function validateLink(root) {
  const file=join(root,'.git');
  const target=readStable(root,file,4096).toString('utf8').trim().match(/^gitdir: (.+)$/)?.[1];
  if (!target || /^[\\/]{2}/.test(target)) throw new Error();
  const dir=resolve(root,target);
  if (!/[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.test(dir) || relative(dir,realpathSync.native(dir))) throw new Error();
  const back=readStable(dir,join(dir,'gitdir'),4096).toString('utf8').trim();
  if (relative(file,resolve(dir,back))) throw new Error();
}

export async function revision(root,signal) {
  try {
    const meta=lstatSync(join(root,'.git'),{throwIfNoEntry:false});
    if (!meta) return {kind:'local'};
    if ((!meta.isDirectory() && !meta.isFile()) || unsupportedGitEnvironment()) throw new Error();
    if (meta.isFile()) validateLink(root);
    const program=executable(root);
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)));
    Object.assign(env,{GIT_NO_LAZY_FETCH:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',
      GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0',GIT_NO_REPLACE_OBJECTS:'1'});
    async function git(...args) {
      const {stdout}=await run(program,['--no-pager','-C',root,'-c','core.fsmonitor=false','-c','core.hooksPath=',...args],
        {env,signal,timeout:1300,windowsHide:true,maxBuffer:1024*1024,encoding:'buffer'});
      return new TextDecoder('utf-8',{fatal:true}).decode(stdout);
    }
    let prefix,head,ref;
    try {
      [prefix,head,ref]=(await git('rev-parse','--show-prefix','HEAD','--symbolic-full-name','HEAD')).split(/\r?\n/);
      if (prefix || !oid.test(head) || !ref) throw new Error();
    } catch (err) {
      if (err.code!==128) throw err;
      ref=(await git('symbolic-ref','-q','HEAD')).trim();
      if (!ref.startsWith('refs/heads/')) throw err;
      try { await git('show-ref','--verify','--quiet',ref); throw err; }
      catch (missing) { if (missing.code!==1) throw missing; }
      head='';
    }
    const staged=await git('ls-files','--stage','-z');
    const tree=head?await git('ls-tree','-rz','--full-tree',head):'';
    function entries(raw,index) {
      const map=new Map();
      for (const row of raw.split('\0')) {
        if (!row) continue;
        const tab=row.indexOf('\t'), path=row.slice(tab+1);
        const [mode,type,id]=row.slice(0,tab).split(' ');
        if (tab<0 || !oid.test(index?type:id)) throw new Error();
        if (!classify(path) || !safePath(path)) continue;
        map.set(path,mode+':'+(index ? id==='0'?type:'unmerged' : id));
      }
      return map;
    }
    return {kind:'git',head,branch:digest(ref),index:digest(staged),tree:entries(tree,false),stage:entries(staged,true)};
  } catch { return {kind:'unknown'}; }
}

export function gitState(rev,rows) {
  if (rev.kind!=='git') return {kind:rev.kind};
  const {head,branch,index,tree,stage}=rev;
  const paths=new Map(rows.map(row=>[row.path,row]));
  let modified=0,staged=0,eol=0;
  for (const path of new Set([...tree.keys(),...stage.keys(),...paths.keys()])) {
    const item=paths.get(path);
    if (tree.get(path)!==stage.get(path)) staged++;
    const tracked=tree.get(path)?.split(':')[1];
    if (!item?.blob || !tracked) modified++;
    else if (tracked!==item.blob) {
      if (tracked===item.lfBlob) eol++;
      else modified++;
    }
  }
  return {kind:'git',head,branch,index,modified,staged,eol};
}
