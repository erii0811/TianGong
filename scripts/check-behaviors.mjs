/** Exercise exactly one source change per case in a disposable copy. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { fingerprint } from './check-acceptance.mjs';

const { values } = parseArgs({ options: Object.fromEntries(['group','id','baseline','report'].map(k=>[k,{type:'string'}])) });
const root = fileURLToPath(new URL('..',import.meta.url));
const groups = readdirSync(join(root,'scripts/behaviors')).filter(n=>n.endsWith('.mjs') &&
  (!values.group || n === values.group+'.mjs')).sort();
const cases = [];
for (const name of groups) cases.push(...(await import('./behaviors/'+name)).default);
const selected = cases.filter(c=>!values.id || c.id === values.id);
assert.ok(selected.length && new Set(cases.map(c=>c.id)).size === cases.length, 'Empty selection or duplicate ID');
const sum = data=>createHash('sha256').update(data).digest('hex');
const result = { node: process.version, signature:fingerprint(), started:new Date().toISOString(), cases:[] };
const scratch = join(root,'.tmp');
mkdirSync(scratch,{recursive:true});
if (values.baseline) assert.ok(existsSync(resolve(values.baseline,'src/dsh/host/index.mjs')),'invalid baseline');
const lab = mkdtempSync(join(scratch,'behaviors-'));
function copy(out,source) {
  for (const name of ['src','scripts','test','assets','locale','package.json','cordis.patch.yml','docs','lib','README.md','icon.svg','LICENSE']) {
    const input = join(name==='src'? source : root,name);
    if (existsSync(input)) cpSync(input,join(out,name),{recursive:true,filter:path=> {
      assert.ok(!lstatSync(path).isSymbolicLink(),'unexpected link in fixtures');
      return !path.endsWith('.local.md');
    }});
  }
}
function execute(dir, row, mutated=false) {
  const pattern = new RegExp(row.match);
  const proc = spawnSync(process.execPath,['--test','--test-reporter=./scripts/behavior-reporter.mjs',
    '--test-name-pattern='+row.match,row.test],{cwd:dir,encoding:'utf8',timeout:60000,
    env:{...process.env,HOME:lab,USERPROFILE:lab,DSH_HOME:join(lab,'.dsh'),NO_COLOR:'1'}});
  if (proc.error || proc.signal) throw new Error(proc.error?.code==='ETIMEDOUT'?'timeout':'test process stopped');
  const events = proc.stdout.trim().split(/\r?\n/).filter(Boolean).map(s=>JSON.parse(s));
  const matches=events.filter(e=>pattern.test(e.name));
  if (matches.length!==1) throw new Error('Expected one leaf, got '+matches.length+' for '+row.match);
  const e=matches[0];
  if (mutated) {
    assert.equal(proc.status,1,'mutation survived');
    assert.ok(!e.ok && e.code==='ERR_ASSERTION' && e.message.includes(row.reason),
      'wrong failure: '+e.code+' '+e.message.slice(0,240));
    assert.equal(events.filter(item=>!item.ok).length,1,'unrelated failure');
  } else if (!e.ok || proc.status!==0) {
    const err = new Error('normal failed: '+e.message.slice(0,200));
    err.baseline=e.code==='ERR_ASSERTION' ? (e.message.includes(row.reason)?'expected-assertion':'other-assertion') : 'execution-error';
    throw err;
  }
  return e.name;
}
try {
  const work = join(lab,'candidate'), before=join(lab,'baseline');
  copy(work,root);
  if(values.baseline) copy(before,resolve(values.baseline));
  for(const row of selected) {
    const {id,file,test,from,to,match,reason,title,upstream}=row;
    const rec={id,title,file,test,match,upstream,contract:sum(JSON.stringify(row)),baseline:null,normal:false,detected:false,restored:false};
    result.cases.push(rec);
    try {
      assert.match(file,/^src\/dsh\/[\w./-]+\.m?js$/);
      assert.match(test,/^test\/[\w./-]+\.mjs$/);
      assert.ok(!file.includes('..') && !test.includes('..') && reason && from && from!==to && title && upstream);
      const path=join(work,file), saved=readFileSync(path);
      const original=saved.toString('utf8').replaceAll('\r\n','\n');
      rec.source=sum(saved);
      rec.sample=sum(readFileSync(join(work,test)));
      assert.equal(original.split(from).length,2,'source change must match exactly once: '+id);
      if (values.baseline) {
        const prev=join(before,file);
        if (!existsSync(prev)) rec.baseline='missing-module';
        else {
          rec.previousSource=sum(readFileSync(prev));
          try { execute(before,row); rec.baseline='pass'; }
          catch(error) { rec.baseline=error.baseline ?? (error.message==='timeout'?'timeout':'not-proven'); }
        }
      }
      rec.name=execute(work,row);
      rec.normal=true;
      try {
        const changed=original.replace(from,()=>to);
        rec.mutant=sum(changed);
        writeFileSync(path,changed);
        assert.equal(execute(work,row,true),rec.name);
        rec.detected=true;
      } finally {
        writeFileSync(path,saved);
        assert.equal(sum(readFileSync(path)),rec.source);
        assert.equal(execute(work,row),rec.name);
        rec.restored=true;
      }
      console.log(id,'PASS',title);
    } catch(error) {
      process.exitCode=1;
      console.error(id,error.message.slice(0,370));
    }
  }
} finally {
  rmSync(lab,{recursive:true,force:true});
}
result.passed=result.cases.filter(r=>r.normal&&r.detected&&r.restored).length;
result.completed=new Date().toISOString();
assert.equal(result.signature,fingerprint(),'candidate changed during behavior checks');
if (values.report) writeFileSync(values.report,JSON.stringify(result,null,2)+'\n');
console.log('verified',result.passed,'/',selected.length);
