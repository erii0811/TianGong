/** 参数为自己已审阅的本地版本。禁止传入刚下载或未经审核的上游仓库。 */
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { fingerprint } from './check-acceptance.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const [old, same] = process.argv.slice(2);
assert.ok(old && same && process.argv.length === 4, '请提供已审核的第二、第四阶段源码目录');
assert.equal(new Set([old, same, root].map(dir => realpathSync(dir))).size, 3, '不允许以同一目录作对照');
const run = (name, args = []) => execFileSync(process.execPath, [resolve(root, 'scripts', name + '.mjs'), ...args], {
  cwd:root, windowsHide:true, timeout:120000, encoding:'utf8', maxBuffer:4 * 1024 * 1024,
});
const lines = name => run(name).trim().split(/\r?\n/).map(s => JSON.parse(s));
const source = dir => {
  const hash = createHash('sha256');
  const src = resolve(dir,'src');
  for (const n of readdirSync(src,{recursive:true}).filter(n=>/\.(m?js|json)$/.test(n)).sort()) {
    hash.update(n.replaceAll('\\','/')).update('\0').update(readFileSync(resolve(src,n)));
  }
  return hash.digest('hex');
};
const sign = () => ({ signature:fingerprint(), stage2:source(old), previous:source(same), source:source(root) });
const version = sign();
assert.equal(new Set([version.source,version.stage2,version.previous]).size,3,'三个源码版本必须不同');
const usage = lines('bench-usage');
const disk = lines('bench-disk');
const memory = lines('bench-reminders');
for (const size of [0,10,100,1000,10000]) {
  const group = usage.filter(x => x.size === size && x.native);
  assert.deepEqual(group.map(x=>x.mode),['cold','hot','one','refresh']);
  assert.ok(group.every(x => !x.writes && !x.bytes));
  assert.equal(group[1].checks,0);
  if (size) {
    assert.equal(group[2].checks,1);
    assert.equal(group[2].reads,1);
    assert.equal(group[2].tokens,group[3].tokens);
  }
}
assert.deepEqual(disk.map(x=>x.mode),['cold','hot','one','refresh','settings']);
assert.ok(disk.slice(0,4).every(x=>x.bytes === 0 && x.writes === 0));
assert.equal(disk[2].reads,1);
assert.equal(disk[1].reads,0);
assert.deepEqual(memory.map(x=>x.n), [0,10,100,1000]);
for (const x of memory) assert.ok(x.reads <= (x.n ? x.n + 2 : 0));
const guards = { stage2:[], previous:[] };
for (let i=0;i<3;i++) {
  const both = [['stage2',old],['previous',same]];
  for (const [key, dir] of i%2 ? both.reverse() : both) {
    const data = JSON.parse(run('bench-guards',[resolve(dir),'96','31']));
    assert.equal(data.tools,2304);
    assert.equal(data.classifierChecks.commands,3600);
    assert.equal(data.classifierChecks.diagnostics,560);
    assert.equal(data.rounds,31);
    assert.ok(data.before.length === 31 && data.after.length === 31 && Number.isFinite(data.reductionPercent));
    if (key === 'stage2') {
      assert.equal(data.equivalent,false,'第二阶段须为此前旧策略');
      assert.equal(data.classifierChecks.differences,1851,'旧策略对照差异发生变化，需复核');
    } else {
      assert.equal(data.equivalent,true);
      assert.equal(data.classifierChecks.differences,0);
    }
    guards[key].push(data);
  }
}
const median = rows => rows.map(x=>x.reductionPercent).toSorted((a,b)=>a-b)[1];
assert.deepEqual(sign(),version,'测量期间版本变化');
const trend = {
  stage2MedianPercent:median(guards.stage2), previousMedianPercent:median(guards.previous),
  stage2AllBatchesOver80:guards.stage2.every(x=>x.reductionPercent >= 80),
  stage2Equivalent:guards.stage2.every(x=>x.equivalent && x.classifierChecks.differences === 0),
  previousEquivalent:guards.previous.every(x=>x.equivalent && x.classifierChecks.differences === 0),
  reviewRegression:median(guards.previous) < 0,
};
console.log(JSON.stringify({version, node:process.version, platform:process.platform, usage, disk, memory, guards, trend},null,2));
if (trend.reviewRegression) process.exitCode=2;
