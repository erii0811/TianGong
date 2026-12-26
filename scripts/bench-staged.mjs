// Only pass a reviewed, local reference build. No remote, hooks, commit or filters.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync,writeFileSync,readFileSync,rmSync,realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { pathToFileURL,fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { fingerprint } from './check-acceptance.mjs';
import { inspectRepoHygiene,unsupportedGitEnvironment } from '../src/dsh/guards/repo-hygiene.mjs';

assert.ok(!unsupportedGitEnvironment());
const root=realpathSync(fileURLToPath(new URL('..',import.meta.url)));
const previous=realpathSync(resolve(process.argv[2]));
assert.notEqual(root,previous);
const entry=join(previous,'src/dsh/guards/repo-hygiene.mjs');
const {inspectRepoHygiene:prior}=await import(pathToFileURL(entry));
const hash=path=>createHash('sha256').update(readFileSync(path)).digest('hex');
const signature=fingerprint();
const results=[];
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)));
Object.assign(env,{GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0'});
const metrics=rows=>{
  const times=rows.map(x=>x.ms).sort((a,b)=>a-b);
  const p=n=>+times[Math.ceil(n*times.length/100)-1].toFixed(2);
  return {samples:rows.length,p50:p(50),p95:p(95),p99:p(99),
    nodeCpuUs:rows.reduce((sum,x)=>sum+x.cpu,0),peakRss:Math.max(...rows.map(x=>x.rss))};
};
for(const size of [0,1,100,1000]){
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'tg-index-')));
  const git=(...args)=>execFileSync('git',args,{cwd:dir,env,windowsHide:true,stdio:'pipe'});
  try {
    git('init','--quiet');
    git('config','core.hooksPath','/dev/null');
    git('config','core.autocrlf','false');
    for(let i=0;i<size;i++)writeFileSync(join(dir,'sample'+i+'.js'),'export const n='+i+';\n');
    if (size) git('add','--all');
    else git('read-tree','--empty');
    const index=join(dir,'.git','index'),before=hash(index);
    const sample=fn=>{
      const cpu=process.cpuUsage(),start=performance.now();
      const scan=fn(dir);
      const ms=performance.now()-start,delta=process.cpuUsage(cpu);
      if(fn===inspectRepoHygiene){
        assert.ok(scan.complete && scan.fingerprint);
        assert.equal(scan.files,size);
      }
      assert.equal(scan.block.length+scan.warn.length,0);
      return {ms,cpu:delta.user+delta.system,rss:process.memoryUsage.rss()};
    };
    const cold={current:sample(inspectRepoHygiene),previous:sample(prior)};
    const current=[],old=[];
    for(let batch=0;batch<3;batch++) for(let pair=0;pair<8;pair++){
      if((batch+pair)%2)old.push(sample(prior));
      current.push(sample(inspectRepoHygiene));
      if(!((batch+pair)%2))old.push(sample(prior));
    }
    assert.equal(hash(index),before);
    results.push({size,cold,current:metrics(current),previous:metrics(old),indexUnchanged:true});
  } finally {rmSync(dir,{recursive:true,force:true,maxRetries:3});}
}
assert.equal(signature,fingerprint());
const single=results[1].current;
const withinBudget=single.p95<=350 && single.p99<=500;
console.log(JSON.stringify({signature,prior:hash(entry),results,withinBudget}));
if(!withinBudget)process.exitCode=2;
