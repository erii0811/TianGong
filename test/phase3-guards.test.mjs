import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionInputTracker } from '../src/dsh/guards/session-input.mjs';
import { buildCommandRetryNotice, installCommandRetryHints } from '../src/dsh/guards/command-retry.mjs';
import {
  classifyDangerousToolCall, evaluatePreExecuteGuard, installSafetyGuards, isGitCommitToolCall,
} from '../src/dsh/guards/safety-guard.mjs';

const execFor = (session, command) => ({
  name: 'pwsh', callId: 'tool-1', rootCallId: 'tool-1', token: Symbol(),
  agent: { id: 'agent-1', session },
  arguments: Object.freeze({ command, description: '检查工作区', workdir: '/sample' }),
  signal: new AbortController().signal,
});
const allow = () => ({ kind: 'allow' });
const failed = (text) => ({ isError: true, error: { message: text }, content: [{ type: 'text', text }] });
const syntaxCommand = 'git status && $x = (git branch)';
const syntaxError = failed("ParserError: Unexpected token '=' in expression or statement.");
const secret = ['sk', 'proj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-');

function mount(t, store = { getSettingsSnapshot: () => ({ guards: {} }) }) {
  const hooks = new Map();
  const warnings = [];
  const ctx = {
    logger: { warn(message) { warnings.push(message); } },
    on(name, fn) {
      hooks.set(name, fn);
      return () => hooks.delete(name);
    },
  };
  const tracker = createSessionInputTracker(ctx, { maxEntries: 2, logger: ctx.logger });
  const options = { store, sessionInputTracker: tracker };
  const offPre = installSafetyGuards(ctx, options);
  const offPost = installCommandRetryHints(ctx, options);
  t.after(() => {
    offPost();
    offPre();
    tracker.dispose();
    assert.deepEqual(warnings, []);
    assert.equal(hooks.size, 0);
  });
  return { event: hooks.get('session/event'), pre: hooks.get('tools/pre-execute'), post: hooks.get('tools/post-execute'), tracker };
}

test('优先读取快照，等待下游期间切换配置后按新设置求值，快照故障时兼容旧 getter', async (t) => {
  let snapshot = Object.freeze({ guards: Object.freeze({}) });
  let reads = 0;
  let clones = 0;
  const store = {
    getSettingsSnapshot() {
      reads++;
      if (!snapshot) throw new Error('unavailable');
      return snapshot;
    },
    getSettings() {
      clones++;
      return { guards: { dangerousCommandEnabled: false, commandRetryEnabled: false } };
    },
  };
  const { pre, post } = mount(t, store);
  const session = { id: 'one' };
  const danger = execFor(session, 'git reset --hard HEAD');
  const syntax = execFor(session, syntaxCommand);
  const downstream = { kind: 'accept', additionalContexts: [] };
  assert.equal((await pre(danger, allow)).kind, 'ask');
  assert.equal(await post(syntax, syntaxError, async () => {
    snapshot = { guards: { commandRetryEnabled: false } };
    return downstream;
  }), downstream);
  assert.equal(reads, 3);
  assert.equal((await pre(danger, async () => {
    snapshot = { guards: { dangerousCommandEnabled: false } };
    return allow();
  })).kind, 'allow');
  assert.equal((await post(syntax, syntaxError, () => downstream)).additionalContexts.length, 1);
  assert.equal(clones, 0);
  snapshot = null;
  assert.equal((await pre(danger, allow)).kind, 'allow');
  assert.equal(await post(syntax, syntaxError, () => downstream), downstream);
  assert.equal(clones, 2);
});

test('混合命令仅共享单次解析，保留规则优先级，文本标记不再具备放行权', () => {
  const command = 'git reset --hard HEAD; cat .env; git commit -m "review"; rm -rf ./out';
  const exec = execFor({ id: 'mixed' }, command);
  const activity = { files: 3, changedLines: 8, reviewed: false };
  assert.equal(classifyDangerousToolCall(exec).category, 'recursive_delete');
  assert.equal(isGitCommitToolCall(exec), true);
  assert.equal(evaluatePreExecuteGuard(exec, { activity, userInput: '#skip-review' }).category, 'recursive_delete');
  assert.equal(evaluatePreExecuteGuard(exec, { activity, userInput: '#allow-danger' }).category, 'recursive_delete');
  assert.equal(evaluatePreExecuteGuard(exec, { activity, userInput: '#allow-danger #skip-review' }).kind, 'deny');
  exec.arguments = { command: 'git commit --dry-run' };
  assert.equal(evaluatePreExecuteGuard(exec).kind, 'allow');
  exec.arguments = JSON.stringify({ command: 'git commit -m "review"', sql: 'DROP TABLE example' });
  assert.equal(evaluatePreExecuteGuard(exec).category, 'destructive_sql');
  assert.equal(evaluatePreExecuteGuard(exec, { activity, userInput: '#allow-danger' }).category, 'destructive_sql');
});

test('长命令先按完整原串处理 Bidi 凭据，再按码点截断，不切断代理对', () => {
  const command = 'git reset --hard HEAD; echo "demo\u202e' + secret + ' ' + '🌳'.repeat(300) + '"';
  const exec = execFor({ id: 'redaction' }, command);
  const { snippet } = classifyDangerousToolCall(exec);
  const { reason } = evaluatePreExecuteGuard(exec);
  for (const value of [snippet, reason]) {
    assert.match(value, /\[已脱敏:/);
    assert.equal(value.includes(secret), false);
    assert.doesNotMatch(value, /[\u202e\ufffd]/);
    assert.equal(value.isWellFormed(), true);
  }
  assert.equal(Array.from(snippet).length, 140);
  assert.ok(snippet.endsWith('🌳...'));
});

test('会话消息块、通知与工具 id 不串线，空输入和换轮立即撤销旧状态', async (t) => {
  const { event, pre, tracker } = mount(t);
  const session = { id: 'turns' };
  const exec = execFor(session, 'rm -rf ./out');
  event(session, { type: 'turn/start', data: { turn: '3' } });
  event(session, { type: 'user/message', data: {
    source: { kind: 'user' }, content: [' 检查', { type: 'image' }, '', { type: 'text', text: '#allow-danger ' }],
  } });
  tracker.recordWriteToolInTurn(exec, 'edit');
  event(session, { type: 'user/message', data: { source: { kind: 'other', form: 'notice' }, content: 'ignored' } });
  assert.equal(tracker.getLatestUserInput(exec), '检查\n#allow-danger');
  assert.equal(tracker.getFirstUserInput({ sessionId: ' turns ' }), '检查\n#allow-danger');
  assert.equal(tracker.getLatestUserInput({ id: 'turns', callId: 'turns', arguments: {} }), '');
  assert.equal((await pre(exec, allow)).kind, 'deny');
  assert.equal(tracker.hasWriteToolInTurn(exec), true);
  event(session, { type: 'user/message', data: { turn: 4, content: [{ type: 'image' }] } });
  assert.equal(tracker.hasWriteToolInTurn(exec), false);
  assert.equal(tracker.getCurrentTurn(exec), 4);
  assert.equal((await pre(exec, allow)).kind, 'deny');
  assert.equal(tracker.getFirstUserInput('turns'), '检查\n#allow-danger');
});

test('复用固定纠偏文案仍独立生成冻结通知，保留上下文和终态计数，外部同名建议独立脱敏', async (t) => {
  const { post } = mount(t);
  const prior = Object.freeze({ role: 'user', id: 'prior', content: [] });
  const downstream = Object.freeze({ kind: 'accept', additionalContexts: Object.freeze([prior]) });
  const next = () => downstream;
  const ids = new Set();
  for (const id of ['one', 'two']) {
    const exec = execFor({ id }, 'Get-Content ./missing-' + id);
    const wrapped = failed('Created At: 2026\nCompleted At: 2026\nCommand exited with code 2. Command output:\n'
      + '\u001b[31mGet-Content : Cannot find path ./missing-' + id + '\u001b[0m');
    assert.equal(await post(exec, wrapped, next), downstream);
    assert.equal(await post(exec, { status: 'PENDING' }, next), downstream);
    assert.equal(await post(exec, { isError: true, meta: { exitCode: 0 } }, next), downstream);
    assert.equal(await post(exec, wrapped, next), downstream);
    assert.equal(await post(exec, { canceled: true }, next), downstream);
    const result = await post(exec, wrapped, next);
    assert.equal(result.additionalContexts[0], prior);
    const notice = result.additionalContexts[1];
    for (const part of [notice, notice.content, notice.content[0], notice.source]) assert.ok(Object.isFrozen(part));
    assert.equal(notice.source.form, 'notice');
    assert.match(notice.source.summary, /path/);
    assert.doesNotMatch(JSON.stringify(notice), /missing-/);
    ids.add(notice.id);
    assert.equal(await post(exec, wrapped, next), downstream);
  }
  assert.equal(ids.size, 2);
  const external = buildCommandRetryNotice({ kind: 'repeated', detail: 'path', advice: '外部文本\u202e' + secret });
  assert.match(external.content[0].text, /外部文本\[已脱敏:/);
  assert.equal(JSON.stringify(external).includes(secret), false);
});
