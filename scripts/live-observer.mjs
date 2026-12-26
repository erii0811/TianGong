// Offline integration fixture. Only the outer process holds an ephemeral key.
// This intentionally exercises an isolated Host, without claiming Desktop GUI or human coverage.
import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { issueLive } from './issue-live.mjs';
import { digest, workspaceLedger } from '../src/dsh/engineering/ledger.mjs';
import { workspaceIdentity } from '../src/dsh/engineering/claims.mjs';
import { installedBuild } from '../src/dsh/engineering/live-proof.mjs';
import { snapshot } from '../src/dsh/engineering/blueprint.mjs';

export function fixtureObserver({home,workspace,root,taskId,desktop,run}) {
  const {publicKey,privateKey} = generateKeyPairSync('ed25519');
  const entries=JSON.parse(readFileSync(join(home,'storages','workspace.json'),'utf8')).tables.workspaces;
  const matches=Object.keys(entries).filter(id=>entries[id].path===workspace);
  assert.equal(matches.length,1);
  const suite=()=>digest(JSON.stringify(['desktop-faults.mjs','probe-faults.mjs','live-observer.mjs','issue-live.mjs','release-attestation.mjs']
    .map(name=>digest(readFileSync(join(root,'scripts',name))))));
  const config={workspace:workspaceIdentity(workspace,matches[0]),task:digest(taskId),
    scope:'host',principal:digest('offline-observer-'+run),suite:suite(),version:'0.3.0-rc.1',
    publicKey:publicKey.export({type:'spki',format:'der'}).toString('base64')};
  const build=()=>installedBuild(join(root,'lib'));
  const environment=()=>digest(readFileSync(join(desktop,'resources','app.asar')));
  const artifact=()=>digest(JSON.stringify([digest(readFileSync(join(root,'package.json'))),build()]));
  Object.assign(config,{environment:environment(),artifact:artifact()});
  const sample=()=>{
    const data=workspaceLedger(home,workspace).read();
    const [task]=data.tasks;
    assert.equal(data.tasks.length,1);
    assert.equal(task.id,taskId);
    assert.equal(task.liveRequired,true);
    assert.deepEqual(task.files,['fixture.js']);
    assert.equal(task.command,'node --test --test-isolation=none fixture.test.mjs');
    assert.equal(readFileSync(join(workspace,'fixture.js'),'utf8').replaceAll('\r\n','\n'),'export const sample = 1;\n');
    return {workspace:workspaceIdentity(workspace,matches[0]),task:digest(task.id),
      candidate:snapshot(workspace,data.tasks).proofs.get(taskId),...build(),suite:suite(),environment:environment(),artifact:artifact()};
  };
  const row=value=>({passed:true,evidence:digest(JSON.stringify(value))});
  async function issue(request,signature) {
    const expected={...config,...sample()};
    const envelope=await issueLive(request,expected,async nonce=>{
      // Native Host crashes in fresh profiles, with independent filesystem readback.
      const {stdout}=await promisify(execFile)(process.execPath,[join(root,'scripts','desktop-faults.mjs'),desktop],
        {cwd:root,encoding:'utf8',windowsHide:true,timeout:240000});
      const fault=JSON.parse(stdout);
      assert.ok(fault.ok && fault.stable && fault.signature===signature && fault.hostBuild===expected.host);
      assert.deepEqual(fault.rows.map(r=>r.boundary),['control','B08','B08-flush','B09','B04']);
      assert.ok(fault.rows.every(r=>r.status==='PASS' && r.cleaned));
      assert.ok(fault.rows[0].outcome.closed && fault.rows[0].childReads===1);
      assert.deepEqual(fault.rows[3].outcome,fault.rows[0].outcome);
      assert.ok(fault.rows.slice(1).every(r=>r.interrupted));
      console.log(JSON.stringify({nativeFaults:fault}));
      return {...sample(),nonce,version:fault.runtime.dsh,run:digest(nonce+randomUUID()),checks:{
        entry:row(fault.rows[0]),restart:row(fault.rows[3]),failure:row([fault.rows[1],fault.rows[2],fault.rows[4]]),
        cleanup:row(fault.rows.map(r=>[r.boundary,r.cleaned]))}};
    },bytes=>sign(null,bytes,privateKey));
    mkdirSync(join(home,'tiangong','live'),{recursive:true});
    const path=join(home,'tiangong','live',request.nonce+'.json');
    writeFileSync(path,JSON.stringify(envelope),{flag:'wx'});
    return {issuer:request.issuer,scope:request.scope,run:envelope.statement.run,
      checks:envelope.statement.checks,receipt:digest(JSON.stringify(envelope)),key:'ephemeral'};
  }
  return {config,issue};
}
