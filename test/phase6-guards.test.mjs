import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyCommandOutcome, installCommandRetryHints } from '../src/dsh/guards/command-retry.mjs';
import { classifyDangerousToolCall, installSafetyGuards } from '../src/dsh/guards/safety-guard.mjs';

function fixture(t) {
  const hooks = new Map();
  const audit = [];
  const ctx = { on(name, handler) { hooks.set(name, handler); return () => hooks.delete(name); } };
  const store = { getSettingsSnapshot: () => ({ guards: {} }) };
  const offPre = installSafetyGuards(ctx, { store, auditStore: { record: item => audit.push(item) } });
  const offPost = installCommandRetryHints(ctx, { store });
  t.after(() => { offPost(); offPre(); assert.equal(hooks.size, 0); });
  const session = { id: 'session' };
  const user = text => hooks.get('session/event')(session, {
    type: 'user/message', data: { source: { kind: 'user' }, content: text },
  });
  const pre = (exec, kind = 'allow') => hooks.get('tools/pre-execute')({ ...exec, session }, () => ({ kind }));
  const post = (exec, result) => hooks.get('tools/post-execute')({ session, ...exec }, result, () => ({ kind: 'accept' }));
  return { user, pre, post, audit };
}

test('按需生成危险操作片段，原始命令、读取路径和 SQL 不得经分类、放行或审计泄露', async t => {
  const { pre, user, audit } = fixture(t);
  const secret = ['sk', '\u202eproj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-');
  for (const exec of [
    { name: 'read', arguments: { file_path: secret + '/.env' } },
    { name: 'pwsh', arguments: { command: 'rm -rf ./out; echo "' + secret + '"' } },
    { name: 'db_query', arguments: { query: 'DROP TABLE demo; -- ' + secret } },
    { name: 'pwsh', arguments: { command: 'git push -f origin; echo "' + secret + '"' } },
  ]) {
    user('请继续 #allow-danger');
    const hit = classifyDangerousToolCall(exec);
    const expected = hit.category === 'dangerous_git' ? 'ask' : 'deny';
    assert.equal((await pre(exec)).kind, expected);
    assert.equal(audit.at(-1).action, expected);
    user('> #allow-danger');
    const decision = await pre(exec);
    assert.deepEqual(Object.keys(hit).sort(), ['category', 'ruleId', 'snippet', 'summary']);
    assert.ok(hit.snippet && decision.reason.includes(hit.snippet));
    assert.equal(decision.kind, 'deny');
    assert.doesNotMatch(JSON.stringify([hit, decision, audit]), /9a8b7c6d|\u202e/);
  }
});

test('同一对象改变命令或 SQL 时仍重新计算，兼容字段、JSON、下游决策与风险优先级不变', async t => {
  const { pre } = fixture(t);
  const exec = { name: 'pwsh', arguments: { command: 'git status' } };
  assert.equal((await pre(exec)).kind, 'allow');
  exec.arguments.command = 'git reset --hard; rm -rf ./out';
  assert.equal((await pre(exec, 'ASK')).kind, 'deny');
  assert.equal(classifyDangerousToolCall(exec).category, 'recursive_delete');
  assert.equal((await pre(exec, ' Cancel ')).kind, ' Cancel ');
  exec.arguments = {};
  exec.name = 'db_query';
  assert.equal((await pre(exec)).kind, 'allow');
  for (const field of ['sql', 'sqlQuery', 'statement', 'sqlStatement', 'query']) {
    exec.arguments = JSON.stringify({ [field]: 'DROP TABLE demo' });
    assert.equal((await pre(exec, 'ask')).kind, 'deny');
    assert.equal((await pre({ ...exec, name: 'memory_search' })).kind, 'allow');
  }
});

const missing = 'Get-Content : Cannot find path ./config.json';
const failure = { isError: true, error: { message: missing } };
const command = { name: 'pwsh', arguments: { command: 'Get-Content ./config.json' } };

test('仅无待清除重复失败的明确零退出可略过输出，取消与正常结束在已有状态下严格区分', async t => {
  const { post } = fixture(t);
  let reads = 0;
  const success = { meta: { exitCode: 0 }, get content() { reads++; return [{ text: 'ok' }]; } };
  assert.deepEqual(await post(command, success), { kind: 'accept' });
  assert.equal(reads, 0);
  assert.deepEqual(await post(command, failure), { kind: 'accept' });
  await post(command, success);
  assert.ok(reads > 0);
  assert.deepEqual(await post(command, failure), { kind: 'accept' });
  await post(command, { exitCode: 0, content: [{ text: 'Cancelled' }] });
  assert.equal((await post(command, failure)).additionalContexts?.length, 1);
});

test('退出码顺序、文本回退、同 ID 替换会话和脚本白名单保持原纠偏语义', async t => {
  const { post } = fixture(t);
  const script = { name: 'pwsh', arguments: { script: 'Get-Content config.json' } };
  assert.deepEqual(await post({ ...script, name: 'unknown' }, failure), { kind: 'accept' });
  assert.deepEqual(await post(script, { ...failure, exitCode: 1, meta: { exitCode: 0 } }), { kind: 'accept' });
  const same = { ...script, session: { id: 'session' } };
  await post(same, { code: 0, text: 'Started background command' });
  const wrapper = { isError: false, text: 'Command exited with code 1. Command output: ' + missing };
  assert.equal((await post(same, wrapper)).additionalContexts?.length, 1);
  const syntax = { isError: true, text: "ParserError: Unexpected token '=' in expression or statement." };
  const git = 'git status && $x = (git branch)';
  for (const exec of [
    { name: 'pwsh', arguments: { command: 'npm test', script: git } },
    { name: 'memory_save', arguments: { command: git } },
    { name: 'unknown', arguments: { script: git } },
  ]) assert.deepEqual(await post(exec, syntax), { kind: 'accept' });
  assert.equal((await post({ name: 'pwsh', command: git }, syntax)).additionalContexts?.length, 1);
});

test('DSH 前台工具的非零退出、取消和后台启动不误判为成功', () => {
  const check = value => classifyCommandOutcome({}, {isError:false, value}, 'output', 'output');
  assert.equal(check({kind:'foreground', exitCode:1}), 'failed');
  assert.equal(check({kind:'foreground', exitCode:0, aborted:true}), 'non_terminal');
  assert.equal(check({kind:'background'}), 'non_terminal');
  assert.equal(check({kind:'foreground', exitCode:0}), 'completed');
});
