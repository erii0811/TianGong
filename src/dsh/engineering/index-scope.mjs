import { execFileSync } from 'node:child_process';
import { unsupportedGitEnvironment } from '../guards/repo-hygiene.mjs';
import { digest, reject } from './ledger.mjs';

const candidateHead = root => {
  try { return git(root,['rev-parse','--verify','HEAD']).toString('ascii').trim(); }
  catch { return null; }
};
function git(root,args) {
  if (unsupportedGitEnvironment()) reject('conflict');
  return execFileSync('git',['--no-optional-locks','-c','core.fsmonitor=false','-c','core.hooksPath=','-C',root,...args],
    {windowsHide:true,timeout:2000,maxBuffer:4*1024*1024,stdio:['ignore','pipe','ignore'],env:{...process.env,GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0'}});
}

// Narrow path for automatic review credit: plain index, regular files and exact bytes only.
// No clean/smudge filter, rename interpretation or path guessing.
export function staged(root) {
  const head = candidateHead(root);
  if (!head || git(root,['rev-parse','--show-prefix']).toString().trim()) reject('conflict');
  const raw = new TextDecoder('utf-8',{fatal:true}).decode(git(root,['diff','--cached',head,'--raw','-z','--no-abbrev',
    '--no-renames','--no-textconv','--no-ext-diff','--'])).split('\0');
  if (raw.pop()!=='' || !raw.length || raw.length>128 || raw.length%2) reject('conflict');
  const items=[];
  for (let i=0;i<raw.length;i+=2) {
    const m=/^:(000000|100644|100755) (100644|100755) [a-f0-9]{40,64} ([a-f0-9]{40,64}) [AM]$/.exec(raw[i]);
    if (!m || (m[1]!=='000000' && m[1]!==m[2]) || m[2]==='100755') reject('conflict');
    items.push([raw[i+1],digest(git(root,['cat-file','blob',m[3]]))]);
  }
  return {head,items};
}


export const indexVersion = index => digest(JSON.stringify(index));

// Transient classifier input only. No pathspec, external diff driver, source text
// or repository-supplied command reaches the model.
export function stagedSignals(root,head,count) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) reject('conflict');
  const bytes=git(root,['diff','--cached',head,'--no-color','--no-renames','--no-textconv',
    '--no-ext-diff','--no-relative','--unified=0','--']);
  const rows=new TextDecoder('utf8',{fatal:true}).decode(bytes).split('\n');
  const hunks=rows.filter(line=>line.startsWith('@@ ')).length;
  if (!hunks || rows.filter(line=>line.startsWith('diff --git ')).length!==count ||
    rows.some(line=>line.startsWith('Binary files ') || line.startsWith('GIT binary patch'))) reject('conflict');
  return {hunks,lines:rows.filter(line=>/^[-+]/.test(line)).map(line=>line.slice(1)).join('\n')};
}

// 范围来自暂存的真实文件，客户端没有传入任务图或自选验收状态的入口。
export function indexScope(root, payload) {
  if (payload.confirmed !== true || Object.keys(payload).some(k =>
    !['workspaceRoot','workspaceId','revision','confirmed','command','liveRequired'].includes(k))) reject('invalid-argument');
  const index = staged(root);
  const version = indexVersion(index);
  return { title:'Git', tasks:[{ id:'git-' + version.slice(0,24), title:'Git ' + version.slice(0,10),
    liveRequired:payload.liveRequired===true, files:index.items.map(([name])=>name), command:payload.command, dependsOn:[],
    acceptance:'核对暂存改动、原生测试和独立证据' }], index };
}
