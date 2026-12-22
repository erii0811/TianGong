import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { DEFAULT_ROUTING } from '../src/core/swarm-routing.mjs';
import { auditRun, handoffRun, resumeRun, rollbackRun, setRunRoles } from '../packages/cat-ride-dragon/src/index.mjs';
import { digest } from '../packages/cat-ride-dragon/src/worktree.mjs';
import { fixture, success, verdict } from './helpers/m2-worktree.mjs';

const locked = DEFAULT_ROUTING.roles.monitor;
const marker = '【龙骑士看门狗自检】';
const brief = 'PRIVATE_BRIEF 只读观察本任务进展。';

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'dr-monitor-'));
  const ctx = { dataDir: join(root, 'data'), configDir: join(root, 'config'), appDataDir: root };
  const workspaceRoot = join(root, 'ws');
  for (const dir of [workspaceRoot, ctx.configDir, ctx.dataDir]) mkdirSync(dir);
  const db = new DatabaseSync(join(root, 'conversation_summaries.db'));
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, parent_conversation_id TEXT, project_id TEXT, ' +
    'workspace_uris TEXT, agent_name TEXT, source TEXT, killed INTEGER, trajectory_type INTEGER)');
  const rootRow = id => db.prepare("INSERT INTO conversation_summaries VALUES (?, '', 'project', ?, '', '', 0, 0)")
    .run(id, workspaceRoot);
  rootRow('root');
  db.exec("INSERT INTO conversation_summaries VALUES ('child', 'root', 'project', '', '', '', 0, 0)");
  const hook = (event, patch = {}, options = {}) => dispatchHookEvent(event, {
    conversationId: 'root', workspaceRoot, lastUserInput: '/swarm', ...patch,
  }, { ...ctx, ...options });
  const add = (args = {}, patch = {}, options = {}) => hook('PreToolUse', {
    toolCall: { id: 'private-call', name: 'swarm', args: {
      action: 'add', name: 'monitor', model: 'gemini-4-neon-high', brief, ...args,
    } }, ...patch,
  }, options);
  return { ctx, db, rootRow, hook, add };
}

test('确认根会话后向协调者和 Monitor 成对提示退出，保留原任务、模型和强度，重试不重复追加', t => {
  const { hook, add } = setup(t);
  const table = hook('PreInvocation').injectSteps[0].systemMessage.systemMessage;
  assert.deepEqual(hook('PreInvocation'), {});
  for (const args of [{ name: 'swarm-monitor_2' }, { action: 'Create', name: '看门狗' }]) {
    const result = add({ ...args, effort: 'high' });
    assert.equal(result.decision, 'allow');
    assert.equal(result.overwrite.model, locked);
    assert.equal(result.overwrite.effort, 'low');
    const guide = result.overwrite.brief;
    assert.ok(guide.startsWith(brief + '\n' + marker));
    for (const tag of ['[paused]', '[done]', '[cancelled]', '[handoff]']) {
      assert.ok(guide.includes(tag) && table.includes(tag));
    }
    assert.match(guide, /本根会话.*原协调者.*本次委派/);
    assert.match(guide, /停止 \[stall\].*仅取消自己.*定时器/);
    assert.match(guide, /暂停后只等原协调者明确恢复.*交接后退出/);
    assert.doesNotMatch(guide, /tiangong|天工|private-call|dr-monitor-/i);
    assert.deepEqual(add({ ...args, ...result.overwrite }), { decision: 'allow' });
  }
  assert.deepEqual(Object.keys(add({ model: locked }).overwrite), ['brief']);
  assert.deepEqual(add({ name: 'narrator' }).overwrite, { model: locked });
  assert.deepEqual(add({ name: 'monitoring' }), { decision: 'allow' });
  assert.equal(add({ action: 'model' }).decision, 'deny');
  const settings = { enabled: true, modules: { quotaGuard: { modelRouting: { enforceMonitorModel: false } } } };
  assert.equal(add({ model: '' }, {}, { settings }).decision, 'deny');
  assert.deepEqual(Object.keys(add({}, {}, { settings }).overwrite), ['brief']);
});

test('缺失或冲突的根、项目、工作区和自动化归属不附带自检，不干扰路由', t => {
  const { ctx, db, rootRow, hook, add } = setup(t);
  for (const patch of [
    { conversationId: '' }, { conversationId: '../root' }, { conversationId: 'unknown' }, { conversationId: 'child' },
    { agentName: 'worker' }, { rootConversationId: 'other' }, { projectId: 'other' }, { source: 'automation' },
    { workspaceRoot: ctx.dataDir }, { isForked: true }, { killed: true }, { cwd: ctx.dataDir },
    { workspaceRoot: undefined, cwd: ctx.dataDir }, { workspaceRoot: undefined },
  ]) assert.deepEqual(add({}, patch).overwrite, { model: locked });
  assert.ok(add({}, { workspaceRoot: undefined, cwd: join(ctx.appDataDir, 'ws', 'src') }).overwrite.brief);
  for (const update of ["workspace_uris=''", "source='cron'", "agent_name='monitor'", "project_id=''", 'killed=1', 'trajectory_type=22']) {
    rootRow('invalid');
    db.exec('UPDATE conversation_summaries SET ' + update + " WHERE conversation_id='invalid'");
    assert.deepEqual(add({}, { conversationId: 'invalid' }).overwrite, { model: locked }, update);
    db.exec("DELETE FROM conversation_summaries WHERE conversation_id='invalid'");
  }
  const invoke = () => hook('PreInvocation', { conversationId: 'late' });
  assert.doesNotMatch(JSON.stringify(invoke()), /\[handoff\]/);
  rootRow('late');
  assert.match(JSON.stringify(invoke()), /\[handoff\]/);
  assert.deepEqual(invoke(), {});
});

test('缺失、混合、天工已处理和敏感 brief 均保留原模型改写，日志和状态不存放原文', t => {
  const { ctx, add } = setup(t);
  for (const args of [
    { brief: '  ' }, { brief: null }, { n: 2 }, { tasks: [{ name: 'worker' }] },
    { brief: '【天工看门狗暂停守卫】' + brief }, { brief: brief + ' Bearer TESTSECRET1234567890abcdef' },
    { brief: '{"apiToken":"TESTSECRET1234567890abcdef"}' },
    { brief: brief + ' /home/private-operator/project' },
  ]) {
    const result = add({ effort: 'high', ...args });
    assert.deepEqual(result.overwrite, { model: locked, effort: 'low' });
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_BRIEF|TESTSECRET|private-operator/);
  }
  assert.ok(add().overwrite.brief);
  for (const file of readdirSync(ctx.dataDir, { recursive: true }).filter(name => /\.jsonl?$/.test(name))) {
    assert.doesNotMatch(readFileSync(join(ctx.dataDir, file), 'utf8'), /PRIVATE_BRIEF|TESTSECRET|private-operator|private-call/);
  }
});

test('天工接管、开关不确定及龙骑士关闭均不注入或改写，恢复后仍只处理当前根', t => {
  const { ctx, hook, add } = setup(t);
  const plugin = join(ctx.configDir, 'plugins', 'tiangong');
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, 'plugin.json'), '{"name":"tiangong"}');
  const config = join(ctx.configDir, 'config.json');
  for (const raw of ['{}', '{', '{"plugins":{"tiangong":false,"dragon-rider":false}}']) {
    writeFileSync(config, raw);
    assert.deepEqual(add(), { decision: 'allow' });
    assert.deepEqual(hook('PreInvocation'), {});
    assert.equal(readFileSync(config, 'utf8'), raw);
  }
  writeFileSync(config, '{"plugins":{"tiangong":false}}');
  assert.ok(add().overwrite.brief.includes(marker));
  assert.deepEqual(add({}, { conversationId: 'child' }).overwrite, { model: locked });
});

test('M3 角色交接沿用原任务总轮次，末轮改审、再改派与续跑均不得开启新轮', async t => {
  const f = fixture(t, { gate: 'M3-budget' });
  const ok = result => { assert.equal(result.ok, true, JSON.stringify(result)); return result; };
  const change = (from, to) => ['diff --git a/src/code.txt b/src/code.txt', '--- a/src/code.txt',
    '+++ b/src/code.txt', '@@ -1 +1 @@', '-' + from, '+' + to, ''].join('\n');
  const owner = { ...f.run, workspace: f.workspace, conversationId: f.contract.conversationId };
  const roles = patch => setRunRoles({ ...owner, ...patch }, f.deps);
  const revise = async () => {
    const { candidateDigest, round } = ok(await auditRun(f.run, f.deps));
    return resumeRun({ ...f.run, verdict: { ...verdict, runId: f.run.runId, round, candidateDigest } }, f.deps);
  };
  Object.assign(f.policy, { roleSwitchEnabled: true, defaultModel: 'gpt-test' });
  f.deps.resolveGeminiModel = () => 'gemini-test';
  f.deps.readGeminiProposal = ({ memberId, grant }) => ({
    threadId: memberId, patch: change('base', 'one'), proof: digest([memberId, grant.challenge]),
  });
  f.deps.adapter = { exec: async opts => {
    f.calls.push(opts.workspace);
    writeFileSync(opts.outputLastMessagePath, change('one', 'two'));
    return success();
  } };
  ok(await f.dispatch({ executor: 'gemini', maxRounds: 2, verifyCommands: ['node --version'] }));
  ok(await handoffRun({ ...owner, round: 1, memberId: 'gemini-1' }, f.deps));
  ok(await roles({ round: 1, executor: 'gpt' }));
  ok(await revise());
  ok(await roles({ round: 2, version: 1, reviewer: 'dual' }));
  assert.equal((await roles({ round: 2, version: 2, executor: 'gemini' })).reason, 'max_rounds_reached');
  const handoffRule = { from: 'gpt', to: 'gemini', after: 1, sameIssue: false };
  assert.equal((await roles({ round: 2, version: 2, handoffRule })).reason, 'invalid_handoff_rule');
  assert.equal((await revise()).reason, 'max_rounds_reached');
  const state = f.status();
  assert.deepEqual([state.currentRound, state.maxRounds], [2, 2]);
  assert.deepEqual(state.rounds.map(r => r.executor), ['gemini', 'gpt']);
  assert.equal(f.calls.length, 1);
  ok(await rollbackRun(f.run, f.deps));
  f.clean();
});
