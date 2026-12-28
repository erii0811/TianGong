/** Reconcile two fresh, independently executed runs. No inference of upstream parity. */
import { strict as assert } from 'node:assert';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evidenceRows } from './check-acceptance.mjs';

const root=fileURLToPath(new URL('..',import.meta.url));
const sum=data=>createHash('sha256').update(data).digest('hex');
const inputs=process.argv.slice(2);
assert.equal(inputs.length,2,'pass two independent check-behaviors --report outputs');
const runs=inputs.map(file=>JSON.parse(readFileSync(file,'utf8')));
assert.notEqual(runs[0].started,runs[1].started,'repeated run');
const registry=[];
for(const name of readdirSync(join(root,'scripts/behaviors')).sort()) {
  if (name.endsWith('.mjs')) registry.push(...(await import('./behaviors/'+name)).default);
}
const ids=registry.map(r=>r.id);
assert.ok(ids.length && new Set(ids).size===ids.length);
const report={ history:[], added:[], samples:[], runs:runs.map(r=>[r.started,r.completed]), unproven:[] };
for (const run of runs) {
  assert.ok(Date.parse(run.completed)>=Date.parse(run.started));
  assert.deepEqual(run.cases.map(r=>r.id),ids);
  assert.equal(run.passed,ids.length);
}
const entries=new Map(evidenceRows());
for (const [i,contract] of registry.entries()) {
  const {id,file,test,title,from,to,match,upstream}=contract;
  const original=readFileSync(join(root,file));
  const normalized=original.toString('utf8').replaceAll('\r\n','\n');
  assert.equal(normalized.split(from).length,2,id);
  const [a,b]=runs.map(r=>r.cases[i]);
  for (const record of [a,b]) {
    assert.equal(record.contract,sum(JSON.stringify(contract)),id);
    assert.equal(record.source,sum(original),id);
    assert.equal(record.sample,sum(readFileSync(join(root,test))),id);
    assert.equal(record.mutant,sum(normalized.replace(from,()=>to)),id);
    assert.ok(record.normal===true && record.detected===true && record.restored===true,id);
    assert.ok(new RegExp(match).test(record.name),id);
  }
  assert.deepEqual(a,b,id+' input or verdict drift');
  const group=id.split('.')[0];
  assert.ok(entries.has(group)||/^C\d{2}$|^[EGHM][5-9]\d$/.test(group),'unregistered historical id '+id);
  report.samples.push({id,group,title,upstream,file,test,name:a.name,baseline:a.baseline,contract:a.contract});
}
for (const [id,[category,scenario]] of entries) {
  const probes=report.samples.filter(r=>r.group===id).map(r=>r.id);
  report.history.push({id,category,scenario,probes});
  if(!probes.length) report.unproven.push(id);
}
report.added=[...new Set(report.samples.map(r=>r.group).filter(id=>!entries.has(id)))];
report.counts={
  historicalGroups:entries.size,missingHistoricalProbes:report.unproven.length,
  addedGroups:report.added.length, probes:ids.length,
  leafTests:new Set(report.samples.map(r=>r.test+'/'+r.name)).size,
  baseline: Object.fromEntries([...new Set(report.samples.map(r=>r.baseline))].map(key=>[key,report.samples.filter(r=>r.baseline===key).length])),
};
assert.deepEqual(report.unproven,[],'review untested historical rows');
console.log(JSON.stringify(report,null,2));
