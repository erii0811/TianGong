// Custodian-side library. Run only from an independently reviewed installation.
// The observer and the signing capability belong to the operator, never to the job.
// There is intentionally no CLI accepting "passed" JSON or a path to a private key.
import { createHash, createPublicKey, verify } from 'node:crypto';
import assert from 'node:assert/strict';
import { checkExit } from './release-attestation.mjs';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const hex = /^[a-f0-9]{64}$/;
const required = ['workspace','task','candidate','principal','suite','host','client','environment','artifact'];
const hostChecks = ['entry','restart','failure','cleanup'];

export async function issueLive(input, policy, observe, signBytes) {
  const request = structuredClone(input);
  const expected = structuredClone(policy);
  const {publicKey, environment, version, scope} = expected;
  const key = createPublicKey({key:Buffer.from(publicKey,'base64'),format:'der',type:'spki'});
  assert.equal(key.asymmetricKeyType, 'ed25519');
  const der = key.export({format:'der',type:'spki'});
  assert.equal(der.toString('base64'), publicKey);
  assert.equal(digest(der), request.issuer);
  assert.equal(request.profile, 'tiangong.dsh.live.v2');
  assert.ok(['host','desktop'].includes(scope));
  assert.equal(request.scope, scope);
  assert.match(version, /^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i);
  assert.equal(request.version, version);
  for (const name of required) {
    assert.match(expected[name], hex);
    assert.equal(request[name], expected[name]);
  }
  for (const name of ['subject','nonce','sources']) assert.match(request[name],hex);
  assert.ok(Number.isSafeInteger(request.generation) && request.generation>0);
  assert.equal(request.gpuMode, scope==='desktop'?expected.gpuMode:null);
  assert.equal(Object.keys(request).length, 20);
  const start = Date.now();
  assert.ok(Number.isSafeInteger(request.issuedAt) && Number.isSafeInteger(request.expiresAt)
    && request.issuedAt<=start && start<request.expiresAt && request.expiresAt-request.issuedAt<=3600000);
  const names = scope==='desktop' ? [...hostChecks,'renderer','slots','theme','keyboard','accessibility','responsive'] : hostChecks;
  // Only a nonce goes to a fixed, trusted suite. Never execute a command supplied by a requester.
  const result = await observe(request.nonce);
  for (const name of ['workspace','task','candidate','host','client','suite','environment','artifact','version'])
    assert.equal(result[name],expected[name]);
  assert.equal(result.nonce,request.nonce);
  assert.match(result.run,hex);
  const checks = names.map(name=>{
    const row = result.checks[name];
    assert.equal(row?.passed,true);
    assert.match(row.evidence,hex);
    return [name,'pass',row.evidence];
  });
  assert.equal(new Set(checks.map(x=>x[2])).size,names.length);
  let exit=null;
  if(scope==='desktop'){
    const evidence=result.exit;
    const {verdict:v,launcher,exitCode}=evidence;
    assert.equal(digest(JSON.stringify(evidence)),checks[3][2]);
    checkExit(evidence,{subject:{build:expected.build},wrapperSHA256:expected.wrapperSHA256,gpuMode:expected.gpuMode});
    assert.equal(launcher.cycles,20);
    const gpu=v.observedGpu;
    exit={raw:checks[3][2],cycles:launcher.cycles,primaries:v.observedPrimaries,gpu,assists:v.gpuAssists,
      late:v.late,native:v.nativeGpu,primaryOnly:v.primaryOnly,clean:v.unattendedClean,code:exitCode,gpuMode:v.gpuMode};
  }
  const end = Date.now();
  assert.ok(start<=end && end<request.expiresAt);
  const statement = {profile:request.profile,request:digest(JSON.stringify(request)),
    environment,run:result.run,start,end,checks,exit};
  const bytes = Buffer.from(JSON.stringify(statement));
  const signature = Buffer.from(await signBytes(Buffer.from(bytes)));
  assert.ok(verify(null,bytes,key,signature));
  assert.ok(Date.now()<request.expiresAt);
  return {statement,signature:signature.toString('base64')};
}
