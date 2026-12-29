// Run inside the same disposable build as verify:open, with the same five arguments.
// Operate only on fresh copies of receipts. Do not import production credentials.
import assert from 'node:assert/strict';
import {readFileSync as read,writeFileSync,copyFileSync,mkdtempSync,realpathSync,rmSync,existsSync} from 'node:fs';
import {join,dirname,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {preflight} from '../../scripts/check-release.mjs';
const [archive,pin,copy,rebuilt,reports,level='standard']=process.argv.slice(2);
const root=resolve(import.meta.dirname,'../..');
assert.ok(!existsSync(join(root,'.git')) && realpathSync(tmpdir())===join(dirname(root),'tmp'));
const input=['open',archive,pin,copy,rebuilt,reports,level];
const base=await preflight(input);
const full=base.level==='full';
const lifecycle=full?'soak.jsonl':'smoke.jsonl';
const out=mkdtempSync(join(tmpdir(),'open-negative-'));
const args=[...input.slice(0,5),out,level];
const passed=[];
try{
  for(const name of Object.keys(base.inputs))copyFileSync(join(reports,name),join(out,name));
  const refuse=async(name,request)=>{
    await assert.rejects(preflight(request));
    passed.push(name);
  };
  await refuse('enterprise-as-open',['enterprise',...args.slice(1)]);
  await refuse('wrong-pin',['open',archive,'0'.repeat(64),...args.slice(3)]);
  await refuse('same-build-root',['open',archive,pin,root,rebuilt,out]);
  await refuse('same-archive',['open',archive,pin,copy,archive,out]);
  if(full){
    const cold=join(out,'cold.jsonl');
    // A stable package must fail even when the caller requests the short profile.
    writeFileSync(cold,'');
    await refuse('missing-stress',[...args.slice(0,-1),base.version.includes('-rc.')?'full':'standard']);
    copyFileSync(join(reports,'cold.jsonl'),cold);
  }else await refuse('missing-stress',[...args.slice(0,-1),'full']);
  for(const [name,file,change] of [
    ['old-build','behaviors.json',r=>r.signature='a'.repeat(64)],
    ['unrestored','behaviors.json',r=>r.cases[10].restored=false],
    ['missing-cell','faults.json',r=>r.rows.pop()],
    ['false-physical','volumes.json',r=>r.physical=!r.physical],
    ['lost-record','upgrade.json',r=>r.episodes[3].records=1],
    ['still-mounted','upgrade.json',r=>r.episodes[6].slots=10],
    ['host-swap','deployment.json',r=>r.host='0'.repeat(64)],
    ['approval-by-count','check.log',s=>s.replace(/✔ (.+?) \([\d.]+ms\)/,'✔ substituted case (1ms)')],
    ['missing-skill',lifecycle,r=>r[1].observations[2].official.pop()],
    ['assisted',lifecycle,r=>r.at(-1).timeline[2].gpus[0].assisted=true],
    ['late-exit',lifecycle,r=>r.at(-1).timeline[1].gpus[0].endMs=r.at(-1).timeline[1].exitMs+5001],
    ...(full?[
      ['short-cold','cold.jsonl',r=>r.splice(1,1)],
      ['assisted-cold','cold.jsonl',r=>r.at(-1).timeline.at(-1).gpus[0].assisted=true],
    ]:[]),
  ]){
    const f=join(out,file),raw=read(f,'utf8');
    let altered;
    if(file.endsWith('.log'))altered=change(raw);
    else if(file.endsWith('.jsonl')){
      const r=raw.trim().split(/\r?\n/).map(JSON.parse);
      change(r);
      altered=r.map(x=>JSON.stringify(x)).join('\n');
    }else{
      const r=JSON.parse(raw);change(r);altered=JSON.stringify(r);
    }
    assert.notEqual(altered,raw);
    writeFileSync(f,altered);
    await refuse(name,args);
    writeFileSync(f,raw);
  }
  assert.deepEqual(await preflight(args),base);
}finally{
  assert.equal(realpathSync(out),out);
  assert.equal(dirname(out),tmpdir());
  rmSync(out,{recursive:true,maxRetries:3});
}
console.log(JSON.stringify({artifact:pin,build:base.build,refused:passed,restored:true,release:false}));
