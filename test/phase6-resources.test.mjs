import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createEngineeringService as createNativeService } from '../src/dsh/engineering/service.mjs';
// 用固定范围独立回归取证与协作。公开入口的 Git 候选另由 autonomy-gates 测试。
const createEngineeringService = (ctx, options) => createNativeService(ctx, options, (_, input) => input);
import { digest } from '../src/dsh/engineering/ledger.mjs';

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'tg-resources-'));
  const root = join(base, 'work');
  mkdirSync(root);
  let scans = 0;
  const a = { id:'one', session:{ id:'one', header:{ cwd:root } } };
  const ctx = {
    agents: { list: () => [a, { id:'other', session:{ id:'other', header:{ cwd:base } } },
      { id:'child', session:{ id:'child', header:{ origin:'subagent', cwd:root } } }] },
    tools: { getAll(agent) {
      scans++;
      assert.equal(agent,a);
      return ['image_generate','generate_3d','untrusted','codegraph_query'].map(name => ({name}));
    }, execute() { assert.fail('查看状态时不应执行工具'); } },
    llm: { listProviders: () => [{id:'untrusted'}], listModels() { assert.fail('不得发现远程模型'); } },
  };
  const service = createEngineeringService(ctx, { defaultWorkspaceRoot: root, store: { backend:'memory' } });
  t.after(async () => { await service.dispose(); rmSync(base,{recursive:true,force:true}); });
  return {ctx,root,base,service,count:()=>scans};
}

test('X01 X02 X03 只检查同工作区原生可见工具，未展开无扫描，无凭据与远程调用', async t => {
  const {ctx,service,base,count} = fixture(t);
  await service.overview({});
  assert.equal(count(),0);
  await assert.rejects(service.resources({workspaceRoot:join(base,'other')}));
  const r = await service.resources({});
  assert.deepEqual(r.capabilities,{image:['image_generate'],model3d:['generate_3d'],graph:['codegraph_query']});
  assert.equal(r.providers,1);
  assert.equal(r.scopes,1);
  assert.equal(r.local,undefined);
  assert.ok(r.memory.rss > 0 && r.memory.heapUsed > 0);
  assert.equal(JSON.stringify(r).includes('untrusted'),false);
  assert.equal(count(),1);
  ctx.tools.getAll = () => [];
  assert.deepEqual((await service.resources({})).capabilities.image,[]);
  await service.dispose();
  await assert.rejects(service.resources({}));
});

test('显式根采样隔离同项目其他会话，跨项目、子会话和失效选择不得回退', async t => {
  const {ctx,root,service} = fixture(t);
  const before = ctx.agents.list();
  ctx.agents.list = () => [...before,{id:'ui',session:{id:'ui',header:{cwd:root}}}];
  ctx.tools.getAll = agent => [{name:agent.id==='one'?'generate_3d':'image_generate'}];
  const query = name => service.resources({ lead:digest(name).slice(0,16) });
  assert.equal((await service.resources({})).scopes,2);
  const one = await query('one');
  assert.equal(one.scopes,1);
  assert.equal(one.availableScopes,2);
  assert.deepEqual(one.capabilities,{image:[],model3d:['generate_3d'],graph:[]});
  for (const name of ['other','child','unknown']) await assert.rejects(query(name),{code:'tiangong/conflict'});
});

test('X11 本地引用图按需读取，处理循环、失效、凭据和不完整引用', async t => {
  const {service,root} = fixture(t);
  const file = (name,s) => writeFileSync(join(root,name),s);
  file('a.js', "import './b.js';");
  file('b.js', "export * from './a.js';");
  const task={id:'read',title:'依赖',acceptance:'不运行',files:['a.js'],command:'node --test',dependsOn:[]};
  await service.prepare({title:'项目',revision:0,tasks:[task]});
  const inspect=async ()=>(await service.resources({graph:true})).local;
  assert.deepEqual(await inspect(),{nodes:2,edges:[['a.js','b.js'],['b.js','a.js']],limited:false});
  file('b.js',"import '../hidden.js';");
  assert.equal((await inspect()).limited,true);
  file('a.js',"import './.env';");
  const bad=await inspect();
  assert.equal(bad.limited,true);
  assert.equal(JSON.stringify(bad).includes('.env'),false);
  file('a.js','export default 42;');
  assert.deepEqual(await inspect(),{nodes:1,edges:[],limited:false});
});
