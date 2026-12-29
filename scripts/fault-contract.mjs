// The original observer vectors are deterministic. Keep the pre-P7 oracle independent
// of the current run. New entry points have their own probes and separate counts.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fingerprint } from './check-acceptance.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const expected=JSON.parse(readFileSync(new URL('../docs/reliability/evidence/faults-round-7.json',import.meta.url),'utf8')).rows;
export const contract='d60735ba9e765954b334053c6b3ccdccc235a5889b12185ea9537f5f912d677e';
assert.equal(sha(JSON.stringify(expected)),contract,'original observer expectations changed');
const byId=new Map(expected.map(row=>[row.caseId,row]));
assert.equal(byId.size,60);

export function checkCell(row) {
  const reference=byId.get(row.caseId);
  assert.ok(reference && row.caseId===row.boundary+'.'+row.variant,'unexpected cell');
  assert.deepEqual(row,reference,'observer facts or disposition changed for '+reference.caseId);
}

export function checkReport(report) {
  assert.equal(report.version,1);
  assert.equal(report.level,'process-and-disk-with-service-fixtures');
  assert.equal(report.contract,contract);
  assert.equal(report.realModelRequests,0);
  assert.equal(report.ok,true);
  assert.equal(report.stable,true);
  assert.equal(report.signature,fingerprint(),'candidate drift');
  assert.deepEqual(report.rows.map(r=>r.caseId),[...byId.keys()]);
  for (const row of report.rows) checkCell(row);
  const names=[...new Set(expected.map(r=>r.observer))];
  assert.deepEqual(Object.keys(report.observers).sort(),names.sort());
  for (const name of names) {
    const observer=report.observers[name];
    assert.equal(observer.status,0);
    assert.ok(!observer.invalid);
    assert.equal(observer.input,sha(readFileSync(new URL('./faults/'+name+'.mjs',import.meta.url))));
    const raw=report.rows.filter(r=>r.observer===name).map(({caseId,observer,...r})=>r);
    assert.equal(observer.output,sha(JSON.stringify(raw)+'\n'));
  }
  assert.deepEqual(report.summary,{controls:12,injections:48,recover:19,uncertain:14,reject:15});
}
