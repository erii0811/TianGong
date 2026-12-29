// Run the four independently authored observers in separate processes. No
// inference from test counts or a plugin's own success response is accepted.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fingerprint } from './check-acceptance.mjs';

import { checkCell, checkReport, contract } from './fault-contract.mjs';

const groups={proofcases:[1,2,3,4],teamcases:[5,6,7,10],relaycases:[8,9],assetcases:[11,12]};
const prefix=n=>'B'+String(n).padStart(2,'0');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const signature=fingerprint();
const report={version:1,contract,signature,environment:{node:process.version,os:process.platform,arch:process.arch},
  started:new Date().toISOString(),realModelRequests:0,level:'process-and-disk-with-service-fixtures',observers:{},rows:[]};

function inspect(row) {
  const {variant:v,boundary:b,facts:f}=row;
  assert.equal(row.status,'PASS');
  assert.ok(['recover','reject','uncertain'].includes(row.kind));
  assert.ok(row.detail && f && Object.keys(f).length);
  for (const [name,x] of Object.entries(f)) {
    if (/cleaned$|Pass$/i.test(name)) assert.equal(x,true);
    if (/residue|failures/i.test(name)) assert.equal(x,0);
  }
  if (b<='B04') {
    assert.equal(f.reviews,1);
    if (v===1 || v===2) assert.ok(f.killed && f.barrier);
    if (b==='B04') {
      assert.equal(f.commits,[1,0,0,1,1][v]);
      assert.equal(f.actions,f.commits);
      if (v===2 || v===3) assert.ok(f.spent && f.uncertain);
    }
    if (b==='B02' || b==='B03') assert.equal(f.accepted,b==='B03');
  }
  const targets={B05:['reserve'],B06:['create','assign'],B07:['seal'],B10:['stop','inventory','seal']}[b];
  for (const target of targets??[]) {
    assert.ok(f[target+'Pass'] && f[target+'Cleaned']);
    if (v===1 || v===2) assert.ok(f[target+'Killed']);
  }
  if (b==='B08'||b==='B09') {
    assert.equal(f.creates,b==='B08' && v===1 ? 0 : 1);
    assert.equal(f.killed,v===1||v===2);
    assert.equal(f.oldAttempts,v===4?2:1);
    assert.equal(f.baselineWrites,1);
    assert.equal(f.forbiddenWrites,0);
  }
  if (b==='B11'||b==='B12') {
    assert.equal(f.checked,b==='B12'?3:[4,8,8,4,4][v]);
    assert.equal(f.residue,0);
    if (v===1 || v===2) assert.equal(f.kills,f.checked);
  }
}
for(const [name,ids] of Object.entries(groups)) {
  const file=fileURLToPath(new URL('./faults/'+name+'.mjs',import.meta.url));
  const before=Date.now();
  const group=report.observers[name]={input:sha(readFileSync(file))};
  const result=spawnSync(process.execPath,[file],{encoding:'utf8',windowsHide:true,timeout:150000,maxBuffer:1024*1024});
  Object.assign(group,{elapsedMs:Date.now()-before,status:result.status,output:sha(result.stdout??'')});
  let rows=[];
  try { rows=JSON.parse(result.stdout); } catch { group.invalid=true; }
  if(!Array.isArray(rows) || rows.length!==ids.length*5){group.invalid=true;rows=[];}
  for(const n of ids) for(const variant of [0,1,2,3,4]) {
    const boundary=prefix(n);
    const matches=rows.filter(x=>x?.boundary===boundary&&x.variant===variant);
    const row=matches.length===1 ? matches[0] : {boundary,variant,status:'NOT-RUN'};
    if(row.status==='PASS') {
      try {
        inspect(row);
        checkCell({...row,caseId:boundary+'.'+variant,observer:name});
      }
      catch (e) { row.status='FAIL';row.check=Number(e.stack?.match(/verify-faults\.mjs:(\d+)/)?.[1]); }
    }
    if(variant && row.status==='PASS' && !report.rows.some(x=>x.boundary===boundary && !x.variant && x.status==='PASS')) row.status='BLOCKED';
    report.rows.push({...row,caseId:boundary+'.'+variant,observer:name});
  }
}
report.rows.sort((a,b)=>a.caseId.localeCompare(b.caseId));
const passed=v=>report.rows.filter(r=>!!r.variant===v && r.status==='PASS');
report.summary={controls:passed(false).length,injections:passed(true).length};
for(const kind of ['recover','uncertain','reject']) report.summary[kind]=passed(true).filter(r=>r.kind===kind).length;
report.stable=fingerprint()===signature;
report.ok=report.stable && report.summary.controls===12 && report.summary.injections===48 &&
  Object.values(report.observers).every(x=>x.status===0 && !x.invalid);
if (report.ok) {
  try { checkReport(report); }
  catch { report.ok=false;report.contractMismatch=true; }
}
console.log(JSON.stringify(report,null,2));
if(!report.ok)process.exitCode=1;
