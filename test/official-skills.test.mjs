import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cpSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeSettings } from '../src/dsh/config/store.mjs';
import { installOfficialSkills, officialCatalog, officialRoot, readOfficial } from '../src/dsh/skills/official.mjs';
import { jobInventory } from '../src/dsh/shared/job-inventory.mjs';

const [skill] = officialCatalog;
const options = { cwd:process.cwd() };

function fixture(t) {
  const controller = new AbortController();
  let listener, state = normalizeSettings({}), provider, ready = Promise.resolve();
  const counts = { invalidated:0, removed:0, off:0 };
  const skills = { registerProvider(create) {
    provider = create({signal:controller.signal,invalidate(){counts.invalidated++;}});
    return () => { controller.abort(); counts.removed++; };
  } };
  const store = {
    getSettingsSnapshot:()=>state, ready:()=>ready,
    onSettingsChange(callback){ listener = callback; return () => { listener = undefined; counts.off++; }; },
  };
  const close = installOfficialSkills({skills},store);
  t.after(close);
  return { provider, close, counts, controller, wait:p=>{ready=p;}, change:patch=>{
    state = normalizeSettings(patch,state,{strict:true});
    listener?.(state);
  } };
}

test('官方目录只有轻量摘要，正文只在原生 get 按需提供，不获得工具权限', async t=>{
  const {provider} = fixture(t);
  const entries = await provider.list(options);
  assert.deepEqual(entries.map(row=>row.name),['tg-test-craft','tg-kb-init','tg-kb-sync','tg-kb-audit',
    'tg-evolve','tg-skill-craft','tg-repo-watch','tg-review','tg-ui-craft','tg-pause','tg-resume','tg-handoff']);
  for (const row of entries.slice(2)) assert.match((await provider.get(row,options)).content,/project_knowledge/);
  assert.ok((await provider.get(entries[1],options)).content.includes('project_knowledge'));
  const [candidate] = entries;
  assert.equal(candidate.name,'tg-test-craft');
  assert.equal(candidate.provider,'tiangong-official');
  assert.equal(candidate.content,undefined);
  assert.ok(!JSON.stringify(entries).includes('余额只变化一次'));
  const definition = await provider.get(candidate,options);
  assert.deepEqual(definition.invocation,{userInvocable:true,modelInvocable:true});
  assert.equal(definition.metadata.sha256,skill.sha256);
  assert.equal(definition.metadata.version,'1.1.0');
  assert.deepEqual(definition.metadata.tools,[]);
  assert.ok(definition.content.includes('余额只变化一次') && !definition.content.includes('---'));
  assert.equal(definition.path,undefined);
  assert.equal(definition.resourceBase,undefined);
  assert.ok(Buffer.byteLength(definition.content)<skill.maxBytes);
  assert.deepEqual(await provider.get(candidate,options),definition);
});

test('伪造定位符、同名替换、远程主机和取消请求不返回官方正文', async t=>{
  const {provider} = fixture(t);
  const [entry] = await provider.list(options);
  for (const op of [{}, {cwd:'relative'}, {cwd:'//server/share'}, {...options,host:'remote'}, {...options,signal:AbortSignal.abort()}]) {
    assert.deepEqual(await provider.list(op),[]);
    assert.equal(await provider.get(entry,op),undefined);
  }
  for (const fake of [null,structuredClone(entry),{...entry,name:'other'},{...entry,provider:'runtime'}])
    assert.equal(await provider.get(fake,options),undefined);
});

test('禁用使旧目录失效，恢复后仍不能重放，重复卸载只清理一次',async t=>{
  const {provider,counts,change,close,wait} = fixture(t);
  const [entry] = await provider.list(options);
  change({memory:{enabled:false}});
  assert.equal(counts.invalidated,0);
  change({officialSkills:{testCraft:false}});
  assert.equal(await provider.get(entry,options),undefined);
  assert.deepEqual((await provider.list(options)).map(row=>row.name),['tg-kb-init','tg-kb-sync','tg-kb-audit',
    'tg-evolve','tg-skill-craft','tg-repo-watch','tg-review','tg-ui-craft','tg-pause','tg-resume','tg-handoff']);
  change({officialSkills:{testCraft:true}});
  assert.equal(await provider.get(entry,options),undefined);
  const [fresh] = await provider.list(options);
  assert.ok(await provider.get(fresh,options));
  const gate = Promise.withResolvers();
  wait(gate.promise);
  const pending = provider.list(options);
  close(); close(); gate.resolve();
  assert.deepEqual(await pending,[]);
  assert.equal(await provider.get(fresh,options),undefined);
  assert.deepEqual(counts,{invalidated:2,removed:1,off:1});
});

test('官方技能配置独立，旧设置可读，拒绝任意脚本路径和权限扩展',()=>{
  const before = normalizeSettings({memory:{enabled:false}});
  assert.equal(before.officialSkills.testCraft,true);
  const off = normalizeSettings({officialSkills:{testCraft:false}},before);
  assert.equal(normalizeSettings({ui:{}},off).officialSkills.testCraft,false);
  for (const officialSkills of [{testCraft:'yes'},{tools:['pwsh']},{path:'external'},null]) {
    assert.throws(()=>normalizeSettings({officialSkills},before,{strict:true}),{code:'tiangong/invalid-argument'});
    assert.equal(normalizeSettings({officialSkills}).officialSkills.testCraft,false);
  }
});

test('修改正文、超限文件和目录重定向不能通过校验', t=>{
  const temp = realpathSync(mkdtempSync(join(tmpdir(),'tg-catalog-')));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const root = join(temp,'skills');
  cpSync(officialRoot,root,{recursive:true});
  assert.ok(readOfficial(skill,root));
  const alias = join(temp,'linked');
  symlinkSync(root,alias,'junction');
  assert.equal(readOfficial(skill,alias),undefined);
  assert.equal(readOfficial({...skill,id:'../../other'},root),undefined);
  for (const data of ['伪造技能正文','x'.repeat(skill.maxBytes+1)]) {
    writeFileSync(join(root,skill.id,'SKILL.md'),data);
    assert.equal(readOfficial(skill,root),undefined);
  }
});

test('作业快照按会话归属去重，拒绝不一致状态及未知状态，不携带命令行',()=>{
  const common = {id:'shared',status:'running',label:'private'};
  const owned = {...common,id:'one',owner:'lead',status:'stopping'};
  const jobs = {list:()=>[common,owned,{...common,id:'other',owner:'else'}]};
  const lead = {id:'one',status:'stopping'};
  assert.deepEqual(jobInventory(jobs,['lead']),{unknown:false,live:[lead]});
  // A host-wide replacement must also wait for any other owner reported outside the Agent snapshot.
  assert.deepEqual(jobInventory(jobs,['lead','child'],true),
    {unknown:false,live:[{id:'shared',status:'running'},lead,{id:'other',status:'running'}]});
  for (const rows of [[null],[{...owned,owner:null}],[owned,{...owned,status:'completed'}],
    [{...owned,status:'new'}], Array(65537)]) assert.ok(jobInventory({list:()=>rows},['lead']).unknown);
  assert.ok(jobInventory(jobs,['']).unknown);
  assert.ok(jobInventory(undefined,[]).unknown);
  for (const [hostWide, delay, unknown] of [[true,201,true],[false,201,false],[false,2001,true]]) {
    let clock = 0;
    assert.equal(jobInventory({list:()=>{ clock += delay; return []; }},['lead'],hostWide,()=>clock).unknown,unknown);
  }
});
