/**
 * Windows DSH 隔离验证。只允许位于同一临时实验目录的独立插件副本和新建 profile。
 * 启动链接只在子进程管道中解析，登录凭据不落到测试报告。
 */
import assert from 'node:assert/strict';
import { fingerprint } from './check-acceptance.mjs';
import { fixtureObserver } from './live-observer.mjs';
import { indexScope } from '../src/dsh/engineering/index-scope.mjs';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, lstatSync, realpathSync, existsSync, mkdirSync, copyFileSync, writeFileSync, readFileSync, watch, renameSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';

const [profile, desktop] = process.argv.slice(2);
assert.match(profile, /^tgstage[234567][a-z0-9]*$/);
const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const lab = dirname(root);
const isolated = realpathSync(join(lab, 'validation'));
const home = realpathSync(join(isolated, '.dsh'));
const workspace = realpathSync(join(isolated, 'workspace'));
assert.equal(root, join(lab, 'plugin'));
assert.equal(dirname(isolated), lab);
assert.equal(home, join(isolated, '.dsh'));
assert.equal(workspace, join(isolated, 'workspace'));
assert.ok(!existsSync(join(root, '.git')));
assert.equal(realpathSync(join(home, 'profiles', profile, 'node_modules', '@erii0811', 'tiangong-dsh')), root);
assert.equal(resolve(process.env.DSH_HOME), home);
assert.equal(resolve(process.env.USERPROFILE), isolated);
assert.equal(resolve(process.env.HOME), isolated);
const exercise = process.argv.includes('--exercise');
const maintenanceTest = process.argv.includes('--maintenance');
const trials=process.argv.includes('--skill-trials');
const relevanceTest=process.argv.includes('--relevance');
if (relevanceTest) assert.ok(trials);
const learning = process.argv.includes('--learning');
if (maintenanceTest || trials) assert.ok(learning);
if (learning) assert.ok(profile === 'tgstage4' && exercise);
const evolution = process.argv.includes('--evolution');
const resolveGaps = process.argv.includes('--resolve-gaps');
if (resolveGaps) assert.ok(evolution);
if (evolution) {
  assert.ok(exercise && profile === 'tgstage7');
  // Only write synthetic input inside the existing isolated validation tree.
  for (const [base, rel, body] of [
    ...(resolveGaps ? [
      [workspace,'docs/sample/SKILL.md','---\nname: sample\ndescription: example\n---\n[ref](missing-reference.md)'],
      [workspace,'.tiangong-dsh/repo-watch.json',JSON.stringify({schemaVersion:1,repos:[
        {repo:'example/fixture',base_sha:'a'.repeat(40),tracked_paths:['src/']},
      ]})],
      [workspace,'.tiangong-dsh/repo-watch-diff.json',JSON.stringify({repo:'example/fixture',head:'b'.repeat(40),
        base_commit:{sha:'a'.repeat(40)},status:'ahead',ahead_by:1,files:[{filename:'src/sample.js',status:'added'}]})],
    ] : []),
    [workspace,'.tiangong-dsh/task-board.md','- [x] 已验证\n- [ ] 检查任务恢复\n'],
    [workspace,'docs/DESIGN.md','fixture design'],
    [workspace,'docs/test-tiers.json',JSON.stringify({tiers:{t3:{entryPoints:['npm run smoke:live','npm run build']}}})],
    [home,'tiangong/personal/fixture.md','# Guide\n<!-- tg: keywords=ZQK -->\n## 规则示例\n示例规则正文\n## 环境档案\n禁止送达的正文'],
  ]) {
    const path = join(base,rel);
    for (const dir of rel.split('/').slice(0,-1).reduce((all,name)=>[...all,join(all.at(-1),name)],[base])) {
      if (!existsSync(dir)) mkdirSync(dir);
      assert.equal(realpathSync(dir),dir);
    }
    if (!existsSync(path)) writeFileSync(path,body,{flag:'wx'});
    assert.equal(realpathSync(path),path);
    assert.equal(lstatSync(path).nlink,1);
    assert.equal(readFileSync(path,'utf8'),body);
  }
}
const withTeam = /^tgstage[567]$/.test(profile) && exercise;
const pauseProbe = withTeam && /^tgstage[67]$/.test(profile);
const compare = withTeam && profile === 'tgstage7';
const positive=process.argv.includes('--proof-positive');
if (positive) assert.ok(compare);
const verdict=positive?'TG_REVIEW_PASS':'TG_OFFLINE_OK';
const run = randomUUID();
// 只在专用夹具中暂存固定样例。已有仓库必须带本实验标识，不改动现有索引。
const fixtureCommand = 'node --test --test-isolation=none fixture.test.mjs';
let fixtureScope;
if (/^tgstage[4567]/.test(profile)) {
  const source = join(workspace,'fixture.js');
  const marker = join(workspace,'.git','tg-isolated');
  const runGit = (...args) => execFileSync('git',['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',
    '-c','core.autocrlf=false','-c','commit.gpgsign=false',...args],{cwd:workspace,windowsHide:true,stdio:'pipe',
    env:{...Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k))),GIT_CONFIG_GLOBAL:'/dev/null',
      GIT_CONFIG_NOSYSTEM:'1',GIT_AUTHOR_NAME:'Fixture',GIT_COMMITTER_NAME:'Fixture',
      GIT_AUTHOR_EMAIL:'fixture@example.invalid',GIT_COMMITTER_EMAIL:'fixture@example.invalid'}});
  if (!existsSync(source)) writeFileSync(source,'export const sample = 1;\n',{flag:'wx'});
  assert.equal(realpathSync(source),source);
  assert.equal(lstatSync(source).nlink,1);
  assert.equal(readFileSync(source,'utf8').replaceAll('\r\n','\n'),'export const sample = 1;\n');
  if (!existsSync(join(workspace,'.git'))) {
    runGit('init','--quiet');
    writeFileSync(marker,'P2',{flag:'wx'});
    runGit('commit','--allow-empty','-qm','isolated');
    runGit('add','--','fixture.js');
  }
  assert.equal(realpathSync(marker),marker);
  assert.equal(readFileSync(marker,'utf8'),'P2');
  fixtureScope=indexScope(workspace,{confirmed:true,command:fixtureCommand}).tasks[0];
  assert.deepEqual(fixtureScope.files,['fixture.js']);
}
const observer=process.argv.includes('--live-proof') && fixtureObserver({home,workspace,root,desktop,run,taskId:fixtureScope.id});
if (observer) assert.ok(positive);
const resume = process.argv.find(arg => arg.startsWith('--resume='))?.slice(9);
if (resume) assert.match(resume, /^[a-f0-9-]{36}$/);
// Evidence and its native Team owner must be restored together. Never create
// a replacement owner when the old session cannot be resumed.
const reconnect = process.argv.find(arg => arg.startsWith('--resume-root='))?.slice(14);
assert.ok(!resume || !reconnect);
const priorRoot = resume ? JSON.parse(readFileSync(join(isolated, resume + '.checkpoint'),'utf8')).rootRun ?? resume : reconnect;
if (priorRoot) assert.match(priorRoot,/^[a-f0-9-]{36}$/);
const rootRun = priorRoot || run;
if (priorRoot) assert.ok(existsSync(join(isolated,priorRoot+'.checkpoint')));
if (exercise) {
  assert.match(profile, /^tgstage[4567]$/);
  const source = join(workspace, 'fixture.js');
  assert.equal(realpathSync(source), source);
  assert.ok(lstatSync(source).isFile() && lstatSync(source).nlink === 1);
  assert.equal(readFileSync(source,'utf8').replaceAll('\r\n','\n'), 'export const sample = 1;\n');
  const fixture = join(workspace, 'fixture.test.mjs');
  const program = "import {test} from 'node:test';import assert from 'node:assert/strict';import {sample} from './fixture.js';test('fixture',()=>assert.equal(sample,1));\n";
  if (!existsSync(fixture)) writeFileSync(fixture, program, { flag: 'wx' });
  assert.equal(realpathSync(fixture), fixture);
  assert.ok(lstatSync(fixture).isFile() && lstatSync(fixture).nlink === 1);
  assert.equal(readFileSync(fixture, 'utf8'), program);
  if (learning) {
    // 仅在全新的隔离夹具目录运行。首次准备标记并失败，第二次在相同工作区通过。
    const program = "import {test} from 'node:test';import {existsSync,writeFileSync} from 'node:fs';" +
      "test('recovery',()=>{const p=new URL('./recovery.ready',import.meta.url);" +
      "if(!existsSync(p)){writeFileSync(p,'ok',{flag:'wx'});throw Error('first run')}});\n";
    writeFileSync(join(workspace,'recovery.test.mjs'),program,{flag:'wx'});
  }
  const dir = join(isolated, run);
  mkdirSync(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'tg-validation', type: 'module', version: '0.0.0' }));
  copyFileSync(join(root, 'scripts', 'validate-cordis.mjs'), join(dir, 'index.mjs'));
  const plugin = join(dir, 'index.mjs').replaceAll('\\', '/');
  const patch = '- insert:\n    - id: tg-validation\n      name: ' + JSON.stringify(plugin) + '\n';
  const policy=observer?'- id: tiangong-dsh\n  config:\n    defaultWorkspaceRoot: '+JSON.stringify(workspace)
    +'\n    liveAuthority: '+JSON.stringify(observer.config)+'\n':'';
  writeFileSync(join(isolated, run + '.yml'), patch+policy, { flag: 'wx' });
}
const cli = join(desktop, 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js');
const host = spawn(join(desktop, 'DeepSeek Harness.exe'), [
  '--expose-internals', cli, '--profile', profile,
  ...(exercise ? ['--patch', join(isolated, run + '.yml')] : []),
  ...(process.argv.includes('--index') ? ['--patch', join(isolated, 'index.yml')] : []), '--host', '127.0.0.1', '--port', '0', '--no-open',
], {
  cwd: workspace, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, TG_VALIDATE_RELEVANCE:relevanceTest?'1':'0', TG_VALIDATE_TRIALS:trials?'1':'0', TG_VALIDATE_MAINTENANCE:maintenanceTest?'1':'0', TG_VALIDATION_LEARNING:learning?'1':'0', TG_VERIFY_GAPS:resolveGaps?'1':'0', TG_VERIFY_CONTEXT:evolution?'1':'0', TG_VALIDATION_ROOT: rootRun, TG_VALIDATION_PROOF:positive?'1':'0', ...(exercise ? { TG_VALIDATION_RUN: run, TG_VALIDATION_TEAM: withTeam ? '1' : '0', TG_VALIDATION_PAUSE: pauseProbe ? '1' : '0', TG_VALIDATION_COMPARE: compare ? '1' : '0' } : {}), ELECTRON_RUN_AS_NODE: '1' },
});
const exit = once(host, 'exit');
let log = '';
let origin, cookie;
const calls = [];
const signature = fingerprint();
let linkedReview = false;
async function call(channel, method, payload = {}, deny=false) {
  const endpoint = 'tiangong-dsh/' + channel;
  const rpcId = randomUUID();
  const response = await fetch(origin + '/api/' + endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', origin, cookie },
    body: JSON.stringify({ type: 'client-request', method: endpoint, rpcId, payload: { method, payload } }),
    signal: AbortSignal.timeout(15000), redirect: 'error',
  });
  assert.equal(response.status, 200, method + ' HTTP ' + response.status);
  const data = await response.json();
  assert.equal(data.rpcId, rpcId);
  if (deny) {
    assert.equal(data.result.ok,false);
    assert.equal(data.result.error?.code,'tiangong/conflict');
    return;
  }
  if (!data.result.ok) console.error({method,code:String(data.result.error?.code).match(/^tiangong\/[a-z-]+$/)?.[0]??'unknown'});
  assert.equal(data.result.ok, true, method);
  calls.push(method);
  return data.result.value;
}

try {
  const link = await new Promise((accept, reject) => {
    const timeout = setTimeout(() => reject(Error('DSH 启动超时')), 45000);
    const onData = chunk => {
      log = stripVTControlCharacters(log + chunk.toString()).slice(-100000);
      const url = log.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s\x1b]+(?=\s)/)?.[0];
      if (url) {
        clearTimeout(timeout);
        accept(new URL(url));
      }
    };
    host.stdout.on('data', onData);
    host.stderr.on('data', onData);
    host.once('exit', code => { clearTimeout(timeout); reject(Error('DSH 已退出 ' + code)); });
    host.once('error', err => { clearTimeout(timeout); reject(err); });
  });
  origin = link.origin;
  if (process.argv.includes('--ui')) {
    const { verifyUI } = await import('./validate-ui.mjs');
    linkedReview = await verifyUI(link.href, lab, profile, Boolean(resume));
  }
  const login = await fetch(link, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
  cookie = login.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  assert.ok(cookie, '登录响应 ' + login.status);
  const probe = await call('probe', 'probe.status');
  assert.equal(probe.packageName, '@erii0811/tiangong-dsh');
  assert.equal(probe.projectionVersion, 3);
  if (resolveGaps) {
    const method='tiangong-dsh/probe',rpcId=randomUUID();
    const raw=await fetch(origin+'/api/'+method,{method:'POST',headers:{'Content-Type':'application/json',origin,cookie},
      body:JSON.stringify({type:'client-request',method,rpcId,payload:{method:'probe.update',payload:{confirmed:true}}}),
      signal:AbortSignal.timeout(5000),redirect:'error'});
    const reply=await raw.json();
    assert.equal(reply.rpcId,rpcId);
    assert.equal(reply.result.ok,false);
    assert.equal(reply.result.error.code,'tiangong/unknown-method');
    console.log(JSON.stringify({packageCommandDenied:true}));
  }
  const settings = await call('settings', 'settings.get');
  assert.equal(resolve(settings.paths.dshHome), home);
  assert.equal(settings.storageBackend, 'storageDomain');
  const title = '隔离验收 ' + randomUUID();
  const input = { workspaceRoot: workspace };
  // Only the synthetic registry in the isolated validation HOME may be read here.
  const prior=resume && JSON.parse(readFileSync(join(isolated,resume+'.checkpoint'),'utf8'));
  if ((compare || maintenanceTest || trials || prior?.maintenanceTest || prior?.trials || process.argv.includes('--board-ui')) && existsSync(join(home,'storages','workspace.json'))) {
    const registry = JSON.parse(readFileSync(join(home,'storages','workspace.json'),'utf8').replace(/^\uFEFF/, ''));
    const matches = Object.entries(registry.tables.workspaces).filter(([,value])=>!relative(value.path,workspace));
    if (matches.length===1) input.workspaceId=matches[0][0];
  }
  const saved = await call('memory', 'memory.save', {
    ...input, scope: 'project', memoryType: 'lesson', title, body: '只在隔离验收中使用的短文。',
  });
  assert.ok((await call('memory', 'memory.list', input)).items.some(x => x.title === title));
  await call('memory', 'memory.forget', { ...input, key: saved.item.key, id: saved.item.id, reason: '验收' });
  assert.ok(!(await call('memory', 'memory.list', input)).items.some(x => x.title === title));
  if (/^tgstage[4567]/.test(profile)) {
    const audit = await call('guards', 'guards.auditList');
    assert.equal(audit.backend, 'storageDomain');
    assert.equal((await call('guards', 'guards.silenceSet', { durationMs: 3600000 })).active, true);
    assert.equal((await call('guards', 'guards.silenceSet', { clear: true })).active, false);
    const read = method => call('engineering', method, input);
    const review = await read('review.overview');
    assert.equal(relative(review.workspaceRoot, workspace), '');
    const { proposal } = await call('engineering', 'review.propose', { ...input, kind: 'experience',
      title: '流程 ' + randomUUID(), scope: 'project', body: '验收时核对预期输出。', reason: '隔离验收', source: 'fixture' });
    for (const action of ['approve', 'undo']) {
      await call('engineering', 'review.decide', { ...input, action, id: proposal.id, confirmed: true });
      const { items } = await call('memory', 'memory.list', input);
      assert.equal(items.some(x => x.title === proposal.title), action === 'approve');
    }
    let learnedVersions;
    const versions = items => items.map(i=>[i.key,i.contentHash]).sort(([a],[b])=>a.localeCompare(b));
    const plan = await read('engineering.overview');
    if (evolution) {
      assert.deepEqual(plan.hints.board,{path:'.tiangong-dsh/task-board.md',done:1,pending:1,items:['检查任务恢复']});
      assert.deepEqual(plan.hints.entries,['npm run smoke:live']);
      assert.deepEqual(plan.hints.principles,['docs/DESIGN.md']);
    }
    assert.equal(relative(plan.workspaceRoot, workspace), '');
    if (process.argv.includes('--board-ui')) {
      assert.ok(input.workspaceId);
      assert.equal(plan.board.done,1);
      assert.equal(plan.board.pending,0);
      if (!resume) assert.deepEqual(plan.tasks,[]);
    }
    if (resume) {
      const expected = JSON.parse(readFileSync(join(isolated, resume + '.checkpoint'), 'utf8'));
      if (expected.learnedVersions) {
        const items = (await call('memory','memory.list',{...input,source:'native'})).items;
        assert.deepEqual(versions(items),expected.learnedVersions);
        if (expected.trials) {
          const lib=await read('skills.overview');
          const skill=lib.versions.find(v=>v.name==='check-node-file');
          assert.ok(input.workspaceId && skill.current && skill.status==='inactive' && skill.auto.successes===1);
          console.log(JSON.stringify({restoredTrial:true,unmounted:true}));
        }
        if (expected.maintenanceTest) {
          assert.equal(review.maintenance.enabled,false);
          console.log(JSON.stringify({restoredDisabled:true}));
        }
        console.log(JSON.stringify({restoredMemories:items.length}));
      }
      const prior = plan.tasks.find(task => task.id === expected.taskId);
      assert.equal(plan.revision, expected.revision);
      assert.equal(prior?.receiptId, expected.receiptId);
      assert.equal(prior?.status, 'verified');
      console.log(JSON.stringify({ restored: true, from: resume, revision: plan.revision }));
    }
    const taskId = fixtureScope.id;
    const next = await call('engineering', 'engineering.prepare', { ...input, revision: plan.revision,
      command:fixtureCommand, confirmed:true, ...(observer ? {liveRequired:true} : {}) });
    assert.equal(next.tasks[0].id,taskId);
    assert.equal(next.revision, plan.revision + 1);
    assert.equal(next.tasks[0].canVerify, false);
    assert.equal((await read('engineering.overview')).revision, next.revision);
    if (exercise) {
      const watcher = watch(isolated);
      try {
        await new Promise((done, fail) => {
          const timer = setTimeout(() => fail(Error('Cordis 测试工具未返回')), compare || maintenanceTest || trials ? 60000 : 20000);
          watcher.on('change', (event, path) => {
            if (path === run + '.result' && event === 'change') { clearTimeout(timer); done(); }
          });
          writeFileSync(join(isolated, run + '.request'), '', { flag: 'wx' });
        });
      } finally { watcher.close(); }
      const raw = JSON.parse(readFileSync(join(isolated, run + '.result'), 'utf8'));
      if (resolveGaps) {
        console.log(JSON.stringify({gapCheck:raw.gapCheck,phase:raw.phase}));
        assert.deepEqual(raw.gapCheck,{audit:true,recall:true,environmentHidden:true,localComparison:true,skillLinks:true});
        delete raw.gapCheck;
      }
      if (evolution) {
        console.log(JSON.stringify({contextCheck:raw.contextCheck,phase:raw.phase}));
        assert.deepEqual(raw.contextCheck,{search:true,pointer:true,initial:true});
        delete raw.contextCheck;
      }
      console.log(JSON.stringify({ execution: raw }));
      if (learning) {
        console.log(JSON.stringify({idleProbe:raw.idleProbe}));
        let items = (await call('memory','memory.list',{...input,source:'native'})).items;
        const learned = items.filter(i=>i.description?.startsWith('用户纠正 · ') || i.description?.startsWith('用户偏好 · '));
        const tool = items.filter(i=>i.title==='工具已保存');
        const overview = await read('review.overview');
        if (maintenanceTest) {
          const m=overview.maintenance,probe=raw.idleProbe;
          console.log(JSON.stringify({maintenance:{available:m?.available,enabled:m?.enabled,
            idleWait:m?.lastRunMs-probe.quietSince,stats:m?.stats}}));
          assert.ok(input.workspaceId && m.available && m.enabled && m.lastRunMs>=probe.quietSince+14900);
          assert.ok(probe.before && probe.after && probe.cancelled && probe.stillIdle && probe.listed);
          assert.deepEqual([probe.running,probe.idle,probe.queued,probe.invalidIdle,probe.agentCount,probe.created,probe.streams],
            [7,7,7,0,1,0,0]);
          assert.equal(m.adjustments.length,1);
          const [row]=m.adjustments,copy=items.find(i=>i.title==='隔离人工副本');
          assert.ok(row.canUndo && row.current==='merged' && copy && items.length===5);
          const search=async()=> (await call('memory','memory.search',{...input,query:'pnpm'})).items;
          assert.equal((await search()).length,1);
          const ui=process.argv.includes('--maintenance-ui');
          if (ui) {
            const {verifyUI}=await import('./validate-ui.mjs');
            await verifyUI(link.href,lab,profile);
          } else await call('engineering','review.maintain',{...input,action:'disable',version:m.version,confirmed:true});
          const stopped=(await read('review.overview')).maintenance;
          assert.equal(stopped.enabled,false);
          if (!ui) await call('engineering','review.maintain',{...input,action:'undo',version:stopped.version,id:row.id,confirmed:true});
          assert.equal((await search()).length,2);
          const after=(await call('memory','memory.list',{...input,source:'native'})).items;
          assert.deepEqual(versions(after),versions(items));
          console.log(JSON.stringify({maintenanceDisabled:true,merged:1,afterUndo:2,unchanged:after.length}));
          await call('memory','memory.forget',{...input,key:copy.key,id:copy.id,reason:'隔离夹具复原'});
          items=(await call('memory','memory.list',{...input,source:'native'})).items;
        }
        const observed = {auto:learned.length,tool:tool.length,project:items.filter(i=>i.scope==='project').length,
          proposals:overview.proposals.filter(p=>p.status==='approved').length};
        console.log(JSON.stringify({learning:observed}));
        assert.deepEqual(raw.learning,{users:7,native:6,runs:2,saves:1,turns:7});
        const {isolated:scoped,complete,scoped:visible,global,user,model,cleaned}=raw.skillProbe;
        assert.deepEqual([scoped,complete,visible,global,user,model,cleaned],[true,true,true,false,true,false,true]);
        if (trials) {
          if (relevanceTest) {
            console.log(JSON.stringify({relevance:raw.relevance}));
            assert.deepEqual(raw.relevance,{repeated:0,quiet:0,muted:0,resumed:0,preference:1,
              correct:true,duplicate:0,quote:0,feedback:0,stats:true});
          }
          const lib=await read('skills.overview');
          const skill=lib.versions.find(v=>v.name==='check-node-file');
          console.log(JSON.stringify({trial:raw.trial,observed:lib.automation.observed,skill:skill?.auto}));
          assert.equal(lib.automation.observed,2);
          assert.ok(raw.trial.mounted);
          assert.deepEqual(raw.trial.control,{advice:false,success:true});
          assert.deepEqual(raw.trial.assisted,{advice:true,success:true});
          assert.ok(raw.trial.wait>=14500 && !raw.trial.global && !raw.trial.model && !raw.trial.created && !raw.trial.streams);
          assert.equal(skill.auto.successes,1);
          assert.equal(skill.status,'active');
          assert.equal(skill.auto.promotable,true);
          const approval={...input,selectedKey:lib.target,version:lib.automation.version,
            id:skill.id,action:'promote',confirmed:true};
          const manage=(p,deny=false)=>call('engineering','skills.manage',p,deny);
          await manage({...approval,confirmed:false},true);
          if (process.argv.includes('--skill-ui')) {
            const {verifyUI}=await import('./validate-ui.mjs');
            await verifyUI(link.href,lab,profile);
          } else {
            await manage(approval);
            const promoted=await read('skills.overview');
            const [shared]=promoted.automation.shared;
            assert.ok(shared.own && shared.body===skill.body);
            await manage({...approval,action:'revoke',id:shared.id,version:promoted.automation.version});
          }
          await manage(approval,true);
          assert.deepEqual((await read('skills.overview')).automation.shared,[]);
          console.log(JSON.stringify({unconfirmedDenied:true,fixtureGrantRevoked:true,replayDenied:true}));
        }
        const ledgerDir = join(home,'tiangong','learning');
        const files = readdirSync(ledgerDir).filter(f=>/^[a-f0-9]{64}\.json$/.test(f));
        assert.equal(files.length,1);
        const results = JSON.parse(readFileSync(join(ledgerDir,files[0]),'utf8')).state.map(r=>r.result).sort();
        assert.deepEqual(results,['saved','saved','saved','tool']);
        console.log(JSON.stringify({learningResults:results}));
        const recoveries = overview.proposals.filter(p=>p.source.startsWith('复测记录 · ') && p.status==='pending' && p.sourceInvalid===false);
        console.log(JSON.stringify({recoveries:recoveries.length,recurrences:overview.evolution.stats.recurrences}));
        assert.equal(recoveries.length,1);
        assert.equal(overview.evolution.stats.recurrences,0);
        learnedVersions = versions(items);
        assert.ok(learnedVersions.every(([,v])=>/^[a-f0-9]{16}$/.test(v)));
        assert.deepEqual(observed,{auto:3,tool:1,project:4,proposals:3});
        assert.equal(items.length,4);
        for (const text of ['pnpm','vitest','中文','Prettier']) assert.equal(items.filter(i=>i.body.includes(text)).length,1);
        assert.equal(items.some(i=>/yarn|英文总结/.test(i.body)),false);
      }
      assert.ok(raw.protocol);
      assert.equal(raw.decision, 'deny');
      assert.ok(raw.success && raw.foreground && raw.exit === 0 && raw.summary);
      const coordinate = args => call('engineering','engineering.coordinate', { ...input, ...args });
      let dispatch, observedCandidate;
      if (withTeam) {
        assert.deepEqual(raw.team, { enabled: true, spawn: true, model: 'tg-test/offline' });
        if (pauseProbe) {
          // 页面可同时激活另一个根。核对本次试验实际创建的根，禁止合并其他根的工具集。
          const lead = createHash('sha256').update('session-tgcheck-' + rootRun).digest('hex').slice(0,16);
          const sample = await call('engineering', 'engineering.resources', { ...input, graph:true, lead });
          if (!process.argv.includes('--ui')) assert.equal(sample.availableScopes, 1);
          assert.ok(sample.availableScopes >= sample.scopes);
          assert.equal(sample.scopes, 1);
          assert.ok(sample.memory.rss > 0 && sample.memory.heapUsed > 0);
          if (evolution) {
            assert.equal(sample.comparison.commit,'a55a86d6d624c6c08a59580cbed9ca31eb414276');
            assert.deepEqual(sample.comparison.changed,['evolution-contract','tiangong-home','workspace-key']);
          }
          assert.equal(sample.local.limited, false);
          assert.deepEqual(sample.local.edges, [['fixture.test.mjs','fixture.js']]);
          console.log(JSON.stringify({ resources: sample }));
        }
        const initial = await coordinate({});
        assert.equal(initial.hosts.length, 1);
        assert.equal(initial.lead, createHash('sha256').update('session-tgcheck-' + rootRun).digest('hex').slice(0,16));
        console.log(JSON.stringify({rootResumed:!!priorRoot,identityMatched:true}));
        assert.equal(initial.routes.includes(raw.team.model), true);
        const opts = { lead: initial.lead, model: raw.team.model, confirmed: true, revision: next.revision };
        const check = await coordinate({ ...opts, epoch: initial.epoch, action: 'checkpoint', mode: 'adaptive', tokenBudget: 100000 });
        assert.equal(check.selection.items[0].selected, false);
        let batch;
        if (compare && process.argv.includes('--ui')) {
          const { verifyUI } = await import('./validate-ui.mjs');
          assert.ok(await verifyUI(link.href,lab,profile,false,taskId));
          batch = await coordinate({});
          assert.equal(batch.records[0].id,taskId);
        } else batch = await coordinate({ ...opts, epoch: check.epoch, taskId, action: 'dispatch', role: 'review' });
        if (pauseProbe) {
          const until = Date.now() + 12000;
          const marker = join(isolated, run + '.waiting');
          let assigned = false;
          while (!assigned && Date.now() < until) {
            batch = await coordinate({});
            if (existsSync(marker)) {
              const tasks = (await read('engineering.overview')).teams;
              assigned = tasks.some(t => t.id.endsWith('/' + batch.records[0].native) && t.status === 'in_progress');
            }
            if (!assigned) await new Promise(done => setTimeout(done, 80));
          }
          assert.ok(assigned);
          const current = batch.records[0];
          const paused = await coordinate({ ...opts, epoch: batch.epoch, taskId, child: current.child, action: 'pause' });
          assert.equal(paused.records[0].status, 'paused');
          const released = (await read('engineering.overview')).teams.find(t => t.id.endsWith('/' + current.native));
          assert.equal(released?.status, 'pending');
          batch = await coordinate({ ...opts, epoch: paused.epoch, taskId, action: 'resume', role:'review' });
          assert.notEqual(batch.records[0].child, current.child);
          assert.equal(batch.records[0].native, current.native);
          console.log(JSON.stringify({ paused: true, reassigned: true, sameTask: true }));
        }
        const limit = Date.now() + 15000;
        while (batch.records[0]?.status === 'running' && Date.now() < limit) {
          await new Promise(resolve => setTimeout(resolve, 75));
          batch = await coordinate({});
        }
        dispatch = batch.records[0];
        console.log(JSON.stringify({ child: dispatch?.status, native: !!dispatch?.native, tokenSample: dispatch?.tokens, reason: dispatch?.failure }));
        assert.equal(dispatch?.status, 'returned');
        assert.ok(dispatch.native && dispatch.role === 'review');
        assert.equal(dispatch.report,verdict);
        assert.equal(dispatch.tokens, 30);
        if (compare) {
          for (const group of [raw.comparison.single, raw.comparison.team]) {
            assert.ok(group.success && group.elapsedMs >= 0);
            assert.deepEqual(group.tools,['read']);
            assert.equal(group.result,'TG_OFFLINE_OK');
            assert.equal(group.tokens,30);
            assert.equal(group.requests,2);
          }
          assert.equal(dispatch.tools,1);
          assert.equal(dispatch.requests,2);
          assert.match(dispatch.child, /^[a-f0-9-]{36}$/);
          const observation = JSON.parse(readFileSync(join(isolated, run + '.' + dispatch.child + '.read'), 'utf8'));
          assert.deepEqual(observation,{tools:['read'], requests:2, tokens:30, result:verdict, success:true});
          console.log(JSON.stringify({ enhanced:{ observation, elapsedMs:dispatch.at-dispatch.start, tokens:dispatch.tokens,
            tools:dispatch.tools, requests:dispatch.requests, success:observation.success } }));
        }
        assert.equal((await read('engineering.overview')).tasks[0].canVerify, false);
        writeFileSync(join(isolated, run + '.retest'), '', { flag: 'wx' });
        const until = Date.now() + 18000;
        const file = join(isolated, run + '.retested');
        while (!existsSync(file) && Date.now() < until) await new Promise(done => setTimeout(done, 100));
        const retest = JSON.parse(readFileSync(file, 'utf8'));
        assert.equal(retest.passed, true);
        if (compare) console.log(JSON.stringify({ evidenceProbe: retest.facts }));
        if (positive) {
          assert.equal(retest.facts.loggedTest,true);
          if (process.argv.includes('--assurance-ui')) {
            assert.equal(retest.facts.assurance,true);
            assert.match(retest.facts.candidate,/^[a-f0-9]{64}$/);
            observedCandidate=retest.facts.candidate;
          }
        }
        console.log(JSON.stringify({ readFixture: true, postDispatchTest: true }));
      }
      const captured = await read('engineering.overview');
      assert.ok(captured.tasks[0].canVerify);
      let verified = await call('engineering', 'engineering.verify', { ...input,
        revision: captured.revision, taskId, receiptId: captured.tasks[0].receiptId });
      assert.equal(verified.tasks[0].status, 'verified');
      if (withTeam) {
        const prior = await coordinate({});
        await coordinate({ action: 'close', taskId, child: dispatch.child, lead: prior.lead, revision: verified.revision, epoch:prior.epoch, confirmed: true });
        const finished = (await read('engineering.overview')).teams.some(t => t.status === 'completed' && t.id.endsWith('/' + dispatch.native));
        assert.ok(finished);
        console.log(JSON.stringify({ nativeComplete: finished, taskId, epoch: prior.epoch }));
        if (positive) assert.ok(input.workspaceId);
        if (compare && input.workspaceId) {
          const auditInput={...input,taskId,revision:verified.revision};
          let audit=await call('engineering','engineering.audit',auditInput);
          if (observedCandidate) {
            assert.equal(audit.candidate,observedCandidate);
            assert.equal(audit.review.candidate,observedCandidate);
            assert.equal(audit.test.candidate,observedCandidate);
          }
          if (observer) {
            console.log(JSON.stringify({livePending:audit.live?.reason,blocked:!audit.eligible}));
            assert.equal(audit.live?.reason,'pending');
            assert.ok(!audit.eligible && !audit.accepted);
            const receipt=await observer.issue(audit.live.request,signature);
            audit=await call('engineering','engineering.audit',auditInput);
            assert.ok(audit.live?.valid && audit.live.run===receipt.run && receipt.issuer===audit.live.issuer);
            console.log(JSON.stringify({liveVerified:receipt}));
          }
          console.log(JSON.stringify({proof:{review:audit.review.reason,read:audit.review.files?.[0]?.covered,
            test:audit.test.reason,eligible:audit.eligible,release:audit.release}}));
          // The offline fixture reads a file but supplies no review verdict, and direct pwsh has no logged call.
          assert.equal(audit.eligible,positive);
          assert.equal(audit.release,false);
          assert.equal(audit.review.files[0].covered,1);
          if (positive) {
            assert.ok(audit.review.valid && audit.test.valid && !audit.accepted);
            assert.notEqual(audit.review.actor,audit.test.actor);
            const granted=await call('engineering','engineering.audit',{...input,taskId,revision:verified.revision,
              contract:audit.contract,accept:true,confirmed:true});
            assert.ok(granted.accepted && !granted.release);
            verified=await read('engineering.overview');
            assert.equal(verified.tasks[0].delivery.accepted,true);
            if(observer){
              const path=join(home,'tiangong','live',audit.live.request.nonce+'.json');
              renameSync(path,path+'.withdrawn');
              const stale=(await read('engineering.overview')).tasks[0].delivery;
              assert.ok(stale.stale && !stale.accepted && !stale.eligible);
              renameSync(path+'.withdrawn',path);
              assert.ok((await read('engineering.overview')).tasks[0].delivery.accepted);
              console.log(JSON.stringify({revocationChecked:true}));
            }
            console.log(JSON.stringify({accepted:true,release:false,distinctActors:true,passed:granted.test.passed}));
          } else {
            assert.equal(audit.review.reason,'verdict');
            assert.equal(audit.test.reason,'test-call');
          }
          const target={...input,agentId:'session-tgcheck-'+rootRun};
          const skills = await call('engineering','skills.overview',target);
          const {version}=await call('engineering','skills.draft',{...target,name:'fixture-'+run.slice(0,8),
            license:'fixture-only',body:'检查本地夹具，不执行外部动作。'});
          let mounted=false;
          if (skills.nativeAvailable) {
            await call('engineering','skills.decide',{...target,selectedKey:skills.target,action:'publish',confirmed:true,confirmPermissions:true,id:version.id});
            const actual=await call('engineering','skills.overview',target);
            mounted=actual.versions.some(v=>v.id===version.id && v.status==='active');
            assert.ok(mounted);
          }
          const decision=await call('engineering','skills.overview',target);
          await call('engineering','skills.decide',{...target,selectedKey:decision.target,action:mounted?'disable':'reject',confirmed:true,id:version.id});
          const after=await call('engineering','skills.overview',target);
          assert.ok(!after.versions.some(v=>v.id===version.id && v.status==='active'));
          console.log(JSON.stringify({skillProbe:{available:skills.nativeAvailable,mounted,clean:true}}));
          let view=await coordinate({});
          const lifecycle=[];
          const controls=['freeze','restore','finish','reopen'];
          if (positive) controls.unshift('finish','reopen');
          for(const action of controls) {
            view=await coordinate({action,lead:view.lead,revision:view.revision,epoch:view.epoch,
              generation:view.orchestration.generation,confirmed:true});
            lifecycle.push(view.orchestration.phase);
            if (resolveGaps && action==='freeze') {
              const board=view.orchestration.checkpoint?.board;
              assert.ok(board && board.done===1 && board.pending===1 && board.changed===false);
              assert.ok(!JSON.stringify(board).includes('检查任务恢复'));
              const path=join(workspace,'.tiangong-dsh/task-board.md');
              const original=readFileSync(path,'utf8');
              assert.equal(original,'- [x] 已验证\n- [ ] 检查任务恢复\n');
              try {
                writeFileSync(path,original.replace('[ ]','[x]'));
                const modified=await coordinate({});
                assert.equal(modified.orchestration.checkpoint.board.changed,true);
                assert.equal(modified.orchestration.board.pending,0);
                assert.equal(modified.orchestration.phase,'paused');
                console.log(JSON.stringify({boardDrift:true,approvalUnchanged:true}));
              } finally { writeFileSync(path,original); }
            }
            if (action==='finish') {
              const report=view.orchestration.report;
              const current=positive && lifecycle.length===1;
              assert.deepEqual(report.done,current?[taskId]:[]);
              assert.deepEqual(report.unfinished,current?[]:[taskId]);
              assert.deepEqual(report.localOnly,current?[]:[taskId]);
              console.log(JSON.stringify({handoff:{accepted:report.done.length,localOnly:report.localOnly.length,
                unfinished:report.unfinished.length,inventory:report.inventory.kind}}));
            }
            if (positive && action==='reopen') {
              const old=(await read('engineering.overview')).tasks[0].delivery;
              assert.ok(old.stale && !old.eligible && !old.accepted);
              console.log(JSON.stringify({expiredOnReopen:true}));
            }
            console.log(JSON.stringify({projectControl:action,phase:view.orchestration.phase}));
          }
          assert.deepEqual(lifecycle,[...(positive?['closed','ready']:[]),'paused','running','closed','ready']);
        }
      }
      const receiptId = verified.tasks[0].receiptId;
      const lesson = await call('engineering', 'review.propose', { ...input, kind: 'experience', taskId,
        title: '回执校验 ' + run, scope: 'project', body: '核对关联任务。', source: receiptId });
      assert.equal(lesson.proposal.source, taskId + ' · ' + receiptId);
      await call('engineering', 'review.decide', { ...input, action: 'reject', id: lesson.proposal.id, confirmed: true });
      writeFileSync(join(isolated, run + '.checkpoint'), JSON.stringify({ rootRun,taskId, receiptId, revision: verified.revision, learnedVersions, maintenanceTest, trials }), { flag: 'wx' });
      console.log(JSON.stringify({ checkpoint: run, revision: verified.revision }));
    }
    const decisions = await call('guards', 'guards.auditList');
    if (exercise) assert.ok(decisions.entries.some(x => x.rule === 'safety_fence_secret' && x.action === 'deny'));
    const removed = await call('guards', 'guards.auditClear', { confirmed: true });
    assert.equal(removed.cleared, decisions.entries.length);
    assert.equal((await call('guards', 'guards.auditList')).entries.length, 0);
  }
  const cold = await call('usage', 'usage.overview', { range: '7d' });
  if (resolveGaps) {
    const subset=await call('usage','usage.overview',{directoryId:'unassigned',range:'7d'});
    assert.equal(subset.directoryId,'unassigned');
    assert.ok(subset.heatmap.maxSessions>=1010 && subset.summary.totalTokens>=15150);
    const stale=await call('usage','usage.overview',{directoryId:'0'.repeat(64)});
    assert.equal(stale.summary.totalTokens,0);
    console.log(JSON.stringify({directoryTokens:subset.summary.totalTokens,staleTokens:0}));
  }
  const expected = process.argv.find(arg => arg.startsWith('--tokens='))?.slice(9);
  if (expected) {
    const hot = await call('usage', 'usage.overview', { range: '7d' });
    const tokens = withTeam ? hot.models.filter(m => m.model === 'unknown' || /(?:^|\/)fixture$/.test(m.model)).reduce((n,m) => n + m.totalTokens, 0) : hot.summary.totalTokens;
    console.log(JSON.stringify({ cold: cold.meta, hot: hot.meta, tokens, allTokens: hot.summary.totalTokens }));
    if (withTeam) {
      assert.equal(hot.meta.fallbackSessions, 1010);
      assert.ok(hot.summary.totalTokens >= tokens + 30);
      assert.equal(hot.models.reduce((sum,m)=>sum+m.totalTokens,0),hot.summary.totalTokens);
    }
    assert.equal(tokens, Number(expected));
    assert.equal(hot.summary.totalTokens, cold.summary.totalTokens);
    assert.equal(hot.meta.cacheSource, 'sessionProjectionCache');
    assert.equal(hot.meta.cacheMisses, 0);
  }
  const search = await call('usage', 'usage.search', { query: expected ? 'tgbenchsample' : title });
  if (expected && process.argv.includes('--index')) assert.ok(search.items.some(x => x.sessionId.startsWith('session-tgbench-')));
  if (process.argv.includes('--index')) assert.equal(search.searched, true);
  assert.ok(search.searched || search.reason === 'session_query_disabled');
  const status = await call('probe', 'probe.status');
  assert.equal(status.storageBackend, settings.storageBackend);
  if (process.argv.includes('--assurance-ui')) {
    const {verifyAssuranceUI}=await import('./validate-assurance-ui.mjs');
    await verifyAssuranceUI(link,lab,signature);
  }
  assert.equal(fingerprint(), signature, '运行期间副本已变化');
  console.log(JSON.stringify({ profile, signature, linkedReview, calls, status, search: search.reason || 'active' }));
} catch (error) {
  // 只输出初始化错误的分类及状态，避免输出带登录参数的 URL。
  if (observer) console.error({stage:error?.stack?.match(/(?:issue-live|live-observer)\.mjs:\d+/)?.[0],type:error?.name,exit:error?.status,cause:error.cause?.code});
  console.error({ logBytes: log.length, errors: log.split('\n').filter(l => /error|warn|failed/i.test(l)).length });
  console.error('隔离实机验收未通过', error?.stack?.match(/validate-(?:host|ui|assurance-ui)\.mjs:\d+:\d+/)?.[0] ?? 'host');
  process.exitCode = 1;
} finally {
  if (host.exitCode === null && host.signalCode === null) host.kill();
  await exit;
}
