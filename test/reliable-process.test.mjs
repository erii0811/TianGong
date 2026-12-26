import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { workspaceLedger } from '../src/dsh/engineering/ledger.mjs';
import { initial } from '../src/dsh/engineering/orchestration.mjs';

const moduleUrl = name => new URL('../src/dsh/engineering/' + name + '.mjs',import.meta.url).href;
const childProgram = `
import { workspaceLedger } from '${moduleUrl("ledger")}';
import { dispatchIntent, replay, reserveIntent } from '${moduleUrl("orchestration")}';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
const [home,root,action,worker]=process.argv.slice(1);
const ledger=workspaceLedger(home,root);
const request=dispatchIntent({requestId:'immutable',revision:1,epoch:0,generation:1,action:'dispatch'});
const signal=once(process,'message');
process.send('ready');
await signal;
for (let i=0; i<5; i++) {
  try {
    let replayed=false;
    ledger.update(data=>{
      const s=data.coordination;
      if (s.generation!==1) throw Error('stale');
      if (replay(s,request)) { replayed=true; return false; }
      reserveIntent(s,request,[{id:'a',child:worker}]);
      s.epoch++;
    });
    if (action==='lose') process.exit(77);
    process.exit(replayed?10:0);
  } catch (err) {
    if (err.message==='stale') process.exit(11);
    if (i===4) throw err;
    await delay(15);
  }
}
`;

async function race(home,root,...actions) {
  const runners=actions.map((action,i)=>{
    const subprocess=spawn(process.execPath,['--input-type=module','-e',childProgram,home,root,action,String(i)],
      {windowsHide:true,stdio:['ignore','ignore','inherit','ipc'],timeout:15000});
    const exited=once(subprocess,'exit').then(([code])=>code);
    const ready=Promise.race([once(subprocess,'message').then(([message])=>message),exited]);
    return {subprocess,exited,ready};
  });
  try {
    for (const message of await Promise.all(runners.map(r=>r.ready))) assert.equal(message,'ready');
    for (const r of runners) r.subprocess.send('go');
    return (await Promise.all(runners.map(r=>r.exited))).sort((a,b)=>a-b);
  } finally {
    for (const {subprocess} of runners) if (subprocess.exitCode===null) subprocess.kill();
  }
}
for (const first of ['race','lose']) {
  test('F08/F12 two independent processes reuse one persisted intent · '+first,async t=>{
    const home=mkdtempSync(join(tmpdir(),'tg-intent-'));
    t.after(()=>rmSync(home,{recursive:true,force:true}));
    const root=join(home,'repo');
    mkdirSync(root);
    const ledger=workspaceLedger(home,root);
    ledger.update(data=>{data.coordination=initial();data.revision=1;},{create:true});
    if (first==='race') {
      assert.deepEqual(await race(home,root,'request','request'),[0,10]);
    } else {
      assert.deepEqual(await race(home,root,'lose'),[77]);
      assert.deepEqual(await race(home,root,'retry','retry'),[10,10]);
    }
    const state=ledger.read().coordination;
    assert.equal(state.records.length,1);
    assert.equal(state.epoch,1);
    ledger.update(data=>data.coordination.generation++);
    assert.deepEqual(await race(home,root,'stale'),[11]);
    assert.equal(ledger.read().coordination.records.length,1);
  });
}
