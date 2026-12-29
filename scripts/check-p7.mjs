/** Recompute the local P7 result. This is an evidence checker, never an approval. */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {checkReport} from './fault-contract.mjs';
import {checkTests,evidenceRows,fingerprint} from './check-acceptance.mjs';

export function checkVolumes(probe) {
  assert.ok(Array.isArray(probe.volumes));
  const [a,b]=probe.volumes;
  assert.equal(probe.volumes.length,2);
  for(const d of [a,b]) {
    assert.ok(Number.isSafeInteger(d.disk) && d.disk>=0 && Number.isSafeInteger(d.partition) && d.partition>0);
    assert.ok(typeof d.fs==='string' && d.fs.trim().length>0);
    assert.ok(typeof d.bus==='string' && d.bus.trim().length>0);
    assert.equal(d.readOnly,false);
    assert.equal(d.offline,false);
  }
  assert.ok(a.disk!==b.disk || a.partition!==b.partition);
  const physical=a.disk!==b.disk && [a,b].every(d=>/^(NVMe|SATA|SAS|USB|SD|ATA)$/i.test(d.bus));
  assert.equal(probe.physical,physical);
  const rows=new Map(probe.rows.map(row=>[row.id,row]));
  assert.equal(probe.rows.length,18);
  assert.equal(rows.size,18);
  for (const side of ['AB','BA']) {
    const control=rows.get(side+'.both.control');
    assert.deepEqual(control,{id:side+'.both.control',stage:'both',mode:'control',outcome:'restored-once',nativeError:'EXDEV',clean:true});
    for(const stage of ['backup','board']) for(const mode of ['before','after','lost','race']) {
      const id=[side,stage,mode].join('.');
      const outcome=mode==='race'?'manual-preserved':stage==='board' && mode!=='before'?'stale-rejected':'retry-once';
      assert.deepEqual(rows.get(id),{id,stage,mode,outcome,clean:true});
    }
  }
  return physical;
}

export function checkActivation(probe) {
  assert.deepEqual(probe.rows.map(r=>r.mode),['control','before','after','lost','race']);
  for(const r of probe.rows) {
    const control=r.mode==='control', race=r.mode==='race';
    assert.equal(r.killed,['before','after'].includes(r.mode));
    assert.equal(r.clean,true);
    assert.deepEqual([r.created,r.started,r.assigned],[1,Number(r.mode!=='before'),Number(control)]);
    assert.equal(r.end,control?'returned':race?'failed':r.mode==='lost'?'uncertain':null);
    assert.equal(r.unknown,race);
    assert.equal(r.spent,2048);
    assert.equal(r.phase,race?'pending':'running');
    assert.ok(r.spent===r.reserve && r.snapshot.committed===r.spent);
    assert.equal(r.snapshot.available,28800-r.spent);
    assert.equal(r.snapshot.frozen,!control);
    assert.equal(r.snapshot.phase,control?'running':race?'pending':'reconciling');
    if (!control && !race) {
      assert.equal(r.snapshot.disposition,'uncertain');
      assert.equal(r.snapshot.lookup,'native-task-and-child');
    }
  }
}

const hostVectors=JSON.parse(readFileSync(new URL('../docs/reliability/evidence/native-faults-round-7.json',import.meta.url),'utf8')).rows;
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
assert.equal(hash(JSON.stringify(hostVectors)),'5c4e7b8cad432ea1ceaf7fd8f5283dabfaa65f57c9f597ecfd0b4a938ebab72b');
export function checkNative(probe) {
  assert.equal(probe.hostBuild,hash(readFileSync(new URL('../lib/index.js',import.meta.url))));
  assert.equal(probe.ok,true);
  assert.equal(probe.stable,true);
  assert.equal(probe.level,'desktop-bundled-host');
  assert.equal(probe.gui,false);
  assert.equal(probe.approval,'scripted');
  assert.equal(probe.provider,'offline');
  assert.equal(probe.runtime.dsh,'0.3.0-rc.1');
  assert.match(probe.runtime.node,/^v\d+\.\d+\.\d+$/);
  assert.equal(probe.rows.length,hostVectors.length);
  assert.deepEqual(probe.summary,{controls:1,interruptions:4,recovered:2,uncertain:2});
  for(const [i,row] of probe.rows.entries()) {
    const {elapsedMs,transport,approval,...facts}=row;
    const {elapsedMs:oldTime,transport:oldTransport,approval:oldApproval,...expected}=hostVectors[i];
    assert.ok(Number.isSafeInteger(elapsedMs) && elapsedMs>0);
    if(oldTransport) assert.ok(['UND_ERR_SOCKET','ECONNRESET'].includes(transport));
    else assert.equal(transport,undefined);
    if(oldApproval) {
      assert.ok(Number.isSafeInteger(approval?.asked) && approval.asked>=0);
      assert.ok(Number.isSafeInteger(approval.decided) && approval.decided>approval.asked);
    } else assert.equal(approval,undefined);
    assert.deepEqual(facts,expected);
    if(facts.kind==='recover') assert.deepEqual(facts.outcome,probe.rows[0].outcome);
  }
}

if (import.meta.main) {
  const [dir,strict]=process.argv.slice(2);
  assert.ok(dir && (!strict || strict==='--require-physical'));
  const signature=fingerprint(),sha256={};
  const read=name=>{
    const bytes=readFileSync(join(dir,name));
    sha256[name]=createHash('sha256').update(bytes).digest('hex');
    return bytes.toString('utf8').replace(/^\uFEFF/,'');
  };
  const reports={};
  for (const name of ['faults','activation','volumes','native']) {
    const report=reports[name]=JSON.parse(read(name+'.json'));
    assert.equal(report.signature,signature,name+' candidate mismatch');
  }
  const log=read('check.log');
  assert.ok(log.includes('[matrix] '+signature));
  const summary=checkTests(log,evidenceRows());
  const names=[...log.matchAll(/^\s*✔ (P7 .+?) \([\d.]+ms\)$/gm)].map(m=>m[1]);
  const required=[
    "P7 48 个故障及 12 个对照逐个校验分类、来源、清理和每项观测，拒绝缺证与错证",
    "P7 换根后晚到的旧 memory_save 终态不阻断新项目补记，当前轮真实拒绝仍生效",
    "P7 维护计划已生成时用户撤销补记，过期租约与原事件重投均不能恢复原文",
    "P7 维护提交前原路径被替换为新项目，旧租约不能发布，新补记只在新根生效",
    "P7 维护扫描后进程退出，同字节换件不能沿用旧授权，恢复只调整未替换的补记",
    "P7 另一服务实例在采纳回读期间撤回共享，旧批准失效且必须重新采纳",
    "P7 另一服务实例在提醒回读期间撤回共享，旧批准失效且必须重新采纳",
    "P7 另一服务实例在技能概览回读期间撤回共享，旧批准失效且必须重新采纳",
    "P7 另一服务实例在目录刷新回读期间撤回共享，旧批准失效且必须重新采纳",
    "P7 人工同名改稿阻止退化回滚，重启保留改稿，移走后只重验上个稳定版本",
    "P7 回滚挂载中失去旧版工具权限，恢复已发布的用户改稿且不保留旧版注册",
    "P7 B04 真实 Git 候选丢终态后，新申请和旧预览均不得重复取得放行，原生终态核实后可重新申请",
    "P7 原生静默期间，Git 独立审查与高风险实机证明继续拦截，无看板也不能通过",
    "P7 换根前被拒的保存工具终态不能跨回合阻止补记",
    "P7 手动技能失去工具权限时概览及刷新撤销挂载",
    "P7 B04 停止、沙箱失败及矛盾终态均保留未决，不能重领",
    "P7 宿主与跨卷原始证据不得删减、错配或用字符串冒充成功"
  ];
  for (const name of required) assert.equal(names.filter(n=>n===name).length,1,name);
  checkReport(reports.faults);
  checkActivation(reports.activation);
  checkNative(reports.native);
  const physical=checkVolumes(reports.volumes);
  assert.equal(signature,fingerprint());
  console.log(JSON.stringify({signature,summary,tests:names,sha256,physical,
    level:'local-regression',independentApproval:null,releaseAuthorized:false},null,2));
  if(strict && !physical) process.exitCode=2;
}
