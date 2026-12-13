/** W1 第六轮前回归，使用合成记忆、临时状态与可控的单调时钟。 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { EMPTY_LOCK_GRACE_MS, withFileLockSync } from '../src/core/atomic-fs.mjs';
import { EVOLUTION_SCHEMA_VERSION } from '../src/core/evolution-contract.mjs';
import { formatIndexLine, isLikelyMutatingCommand, renderReminderBlock } from '../src/core/memory-delivery-format.mjs';
import { readMemoryFile, readMemoryFileForModel } from '../src/core/memory-files.mjs';
import { findCredentials } from '../src/core/privacy-redact.mjs';
import { resolveEffectiveSettings } from '../src/core/project-policy.mjs';
import { loadSettings } from '../src/core/settings.mjs';
import { getStateKey, getStatePath } from '../src/core/state.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import {
  applyMemoryDeliveryPreToolUse, clearMemoryIndexHookCache,
  evaluateMemoryDeliveryPreInvocation, getMemoryIndexPathForHook
} from '../src/modules/quota-guard/memory-delivery.mjs';

function fixture(t, body = '先检查脚本中的括号。') {
  const root = mkdtempSync(join(tmpdir(), 'tg-hook-r6-'));
  t.after(() => {
    clearMemoryIndexHookCache();
    rmSync(root, { recursive: true, force: true });
  });
  const dataDir = join(root, 'data');
  const ws = join(root, 'workspace');
  const appDataDir = join(root, 'app');
  for (const dir of [dataDir, ws, appDataDir]) mkdirSync(dir);
  const ctx = { dataDir, appDataDir, agConfigRoot: join(root, 'config'), now: Date.now(), settings: loadSettings({ dataDir }) };
  const hash = workspaceHash(ws);
  const index = getMemoryIndexPathForHook(hash, ctx);
  mkdirSync(dirname(index), { recursive: true });
  const filePath = join(root, 'lesson.md');
  writeFileSync(filePath, body);
  const entries = [
    { id: 1, tier: 'T2', memoryType: 'lesson', title: '语法检查', filePath, commands: ['npm run check'], errorCategories: ['pwsh_parser_error'] },
    { id: 2, tier: 'T2', memoryType: 'project', title: '构建提醒', commands: ['npm run build'] }
  ];
  writeFileSync(index, JSON.stringify({ schemaVersion: EVOLUTION_SCHEMA_VERSION, workspaceHash: hash, entries }));
  const transcriptPath = join(root, 'transcript.jsonl');
  writeFileSync(transcriptPath, [
    { type: 'USER_INPUT', content: '查一下代码' },
    { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'pwsh -c "Get-Item ("' } }] },
    { type: 'GENERIC', content: "Command exited with code 1.\n\nCommand output:\nParserError: Missing closing ')' in expression." }
  ].map(e => JSON.stringify(e)).join('\n') + '\n');
  const payload = { conversationId: 'case', rootConversationId: 'case', workspacePaths: [ws], invocationNum: 1, transcriptPath };
  const tool = (name, args) => applyMemoryDeliveryPreToolUse({ ...payload, toolCall: { name, args } }, ctx, { decision: 'allow' });
  return { ctx, payload, tool, ws, filePath, state: getStatePath(dataDir, 'case') };
}

function sample(n) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const data = encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode({ sub: 'demo', roles: Array.from({ length: n }, (_, i) => 'sample-role-' + i) });
  const token = data + '.' + createHash('sha256').update(data).digest('base64url');
  const body = '开始核对 ' + token + ' 核对结束';
  assert.equal(findCredentials(body).length, 1);
  return { body, prefix: token.slice(0, 12) };
}

test('W1R5-04 长令牌在记忆正文、适用条件、触发器与旧索引中先完整脱敏', t => {
  const { body, prefix } = sample(540);
  const f = fixture(t, body);
  const deny = f.tool('run_command', { CommandLine: 'npm run check' });
  assert.equal(deny.decision, 'deny');
  const entry = { id: 1, title: body, howToApply: body };
  const texts = [
    deny.reason,
    formatIndexLine(entry, { titleChars: 40, conditionChars: 40 }),
    renderReminderBlock(entry, { why: body, body }, { trigger: { kind: 'keyword', value: body } })
  ];
  for (const text of texts) {
    assert.equal(text.includes(prefix), false);
    assert.equal(text.includes('已脱敏'), true);
  }
  assert.equal(deny.reason.includes('核对结束'), true);
});

test('W1R5-04 子代理任务原文先脱敏，状态文件内长短令牌均无片段，普通任务仍按码点截断', t => {
  const f = fixture(t);
  for (const n of [40, 540]) {
    const { body, prefix } = sample(n);
    f.tool('invoke_subagent', { Prompt: body });
    const stored = readFileSync(f.state, 'utf8');
    assert.equal(stored.includes(prefix), false);
    const task = getStateKey('case::subagentBriefs', f.ctx).items.at(-1).taskText;
    assert.equal(task.includes('已脱敏') && task.includes('核对结束'), true);
  }
  f.tool('invoke_subagent', { Prompt: '𠀀'.repeat(4100) });
  assert.equal(getStateKey('case::subagentBriefs', f.ctx).items.at(-1).taskText, '𠀀'.repeat(4000));
});

test('W1R5-06 报错分类首发只解析一次工作区真实路径，跳过无路径触发器的重复工作', t => {
  const f = fixture(t);
  const realpath = realpathSync.native;
  let calls = 0;
  t.mock.method(realpathSync, 'native', function (path, ...args) {
    if (path === f.ws) calls++;
    return realpath(path, ...args);
  });
  const r = evaluateMemoryDeliveryPreInvocation(f.payload, f.ctx, { nowPerf: () => calls * 3 });
  assert.equal(calls, 1);
  assert.match(JSON.stringify(r), /#1 \[lesson\]/);
  assert.deepEqual(getStateKey('case::memoryDelivery', f.ctx).reminded, ['1']);
});

test('W1R5-06 同次策略已核定的工作区不重复解析，载荷首目录不同时重新核对', t => {
  const f = fixture(t);
  const settings = resolveEffectiveSettings(f.ctx.settings, f.ws, { dataDir: f.ctx.dataDir });
  const ctx = { ...f.ctx, settings, _policyResolved: true, workspaceRoot: f.ws };
  const other = join(f.ws, 'other');
  mkdirSync(other);
  const realpath = realpathSync.native;
  let calls = 0;
  t.mock.method(realpathSync, 'native', function (path, ...args) {
    if (path === f.ws || path === other) calls++;
    return realpath(path, ...args);
  });
  const run = p => evaluateMemoryDeliveryPreInvocation(p, ctx, { nowPerf: () => 0 });
  assert.deepEqual(run({ ...f.payload, workspaceRoot: f.ws, workspacePaths: [other] }), {});
  assert.equal(calls, 1);
  assert.match(JSON.stringify(run(f.payload)), /#1 \[lesson\]/);
  assert.equal(calls, 1);
});

test('W1R5-04 旧读取接口传入短预览长度仍检查全文，情境提醒不泄露长片段', t => {
  const { body, prefix } = sample(540);
  const f = fixture(t, body);
  const preview = readMemoryFileForModel(f.filePath, { keepChars: 300 });
  assert.equal(preview.body.includes(prefix), false);
  const r = evaluateMemoryDeliveryPreInvocation(f.payload, f.ctx, { nowPerf: () => 0 });
  const message = r.injectSteps[0].systemMessage.systemMessage;
  assert.equal(message.includes(prefix), false);
  assert.equal(message.includes('已脱敏') && message.includes('核对结束'), true);
});

test('W1R5-06 正文读取与完整解析一致，含文件头、手改正文、混合换行及坏编码', t => {
  const f = fixture(t);
  for (const text of [
    '\uFEFF---\r\nname: 记录\r\nhosts: ["native"]\r\n---\r\n正文\r\n**为什么：**依据\n**适用条件：**执行时',
    '# 手改正文\n**Why:**理由\n**How to apply:**方法',
    '---\n头部未闭合\n**为什么：**\n原因'
  ]) {
    writeFileSync(f.filePath, text);
    const { body, why, howToApply } = readMemoryFile(f.filePath);
    assert.deepEqual(readMemoryFile(f.filePath, { bodyOnly: true }), { body, why, howToApply });
  }
  for (const bad of [Buffer.from([0, 65]), Buffer.from([0xc3, 0x28])]) {
    writeFileSync(f.filePath, bad);
    assert.equal(readMemoryFile(f.filePath, { bodyOnly: true }).encodingBlocked, true);
  }
});

test('W1R5-06 限时锁在目录缺失时可用，保留互斥、过期、身份与异常释放', t => {
  const f = fixture(t);
  const lock = f.state + '.lock';
  const take = fn => withFileLockSync(lock, fn, { timeoutMs: 0 });
  assert.throws(() => take(() => {
    const owner = JSON.parse(readFileSync(lock));
    assert.equal(owner.pid, process.pid);
    assert.ok(owner.nonce && owner.at);
    assert.throws(() => take(() => assert.fail('有活动锁不能进入')), /获取文件锁超时/);
    throw new Error('测试异常');
  }), /测试异常/);
  assert.equal(existsSync(lock), false);
  writeFileSync(lock, '');
  assert.throws(() => take(() => 1), /获取文件锁超时/);
  const old = new Date(Date.now() - EMPTY_LOCK_GRACE_MS - 1000);
  utimesSync(lock, old, old);
  const replacement = JSON.stringify({ pid: process.pid, nonce: 'other', at: Date.now() });
  take(() => writeFileSync(lock, replacement));
  assert.equal(readFileSync(lock, 'utf8'), replacement);
});

test('W1R5-06 首次提醒准备后其他调用新建了状态文件，锁内复核不覆盖也不送出', t => {
  const f = fixture(t);
  const other = JSON.stringify({ keys: { 'case::other': { ts: f.ctx.now } } });
  assert.equal(existsSync(f.state), false);
  const result = evaluateMemoryDeliveryPreInvocation(f.payload, {
    ...f.ctx,
    prepareSystemMessage(text) {
      mkdirSync(dirname(f.state), { recursive: true });
      writeFileSync(f.state, other);
      return { systemMessage: { systemMessage: text } };
    }
  }, { nowPerf: () => 0 });
  assert.deepEqual(result, {});
  assert.equal(readFileSync(f.state, 'utf8'), other);
  assert.equal(existsSync(f.state + '.lock'), false);
});

for (const phase of ['identity', 'workspace', 'settings']) {
  test('W1R5-15 入口起算，超时不写状态或丢弃待送内容，阶段 ' + phase, t => {
    const f = fixture(t);
    f.tool('run_command', { CommandLine: 'npm run build' });
    const before = readFileSync(f.state);
    let elapsed = 0;
    const payload = { ...f.payload };
    if (phase === 'identity') delete payload.rootConversationId;
    if (phase === 'workspace') Object.defineProperty(payload, 'workspacePaths', { get() { elapsed = 8.001; return [f.ws]; } });
    const ctx = { ...f.ctx };
    if (phase === 'settings') Object.defineProperty(ctx, 'settings', { get() { elapsed = 8.001; return f.ctx.settings; } });
    const r = evaluateMemoryDeliveryPreInvocation(payload, ctx, {
      getHierarchy() { elapsed = 8.001; return { self: { isChild: false } }; },
      nowPerf: () => elapsed
    });
    assert.deepEqual(r, {});
    assert.deepEqual(readFileSync(f.state), before);
    assert.equal(existsSync(f.state + '.lock'), false);
    const retry = evaluateMemoryDeliveryPreInvocation(f.payload, f.ctx, { nowPerf: () => 0 });
    assert.equal(retry.injectSteps.length, 2);
    assert.deepEqual(getStateKey('case::memoryDelivery', f.ctx).reminded, ['2', '1']);
  });
}

test('W1R5-25 包装 Shell 的分组命令保留 Git 文件重定向、引号与空设备的差别', () => {
  const writes = [
    'cmd /d /c "(git -C demo log -1 --format=%h->proof.txt)"',
    'cmd /c "(git log -1 --format=>proof.txt)"',
    'cmd /c "((git diff --stat -->proof.txt))"',
    'cmd /c "( git.exe diff --stat -->proof.txt )"',
    'bash -c "(git log --format=%h->proof.txt)"'
  ];
  const reads = [
    'cmd /c "(git log --format=%h->NUL)"',
    'cmd /c "(git log --output=NUL)"',
    'cmd /d /s /c "(git log --format="%h->%s")"',
    'cmd /c (git log --format="%h->%s")',
    'cmd /c (git diff -- "path->name")',
    'bash -c \'(git log --format="%h->%s")\''
  ];
  assert.deepEqual(writes.filter(c => !isLikelyMutatingCommand(c)), []);
  assert.deepEqual(reads.filter(isLikelyMutatingCommand), []);
});

test('W1R5-26 Git 查询选项能消费形似输出选项的取值，仍检查后续实际输出', () => {
  const reads = [
    'git -C demo log -1 --grep --output=report.txt',
    'git log --grep "--output=some file" --author --output=other',
    'git log --grep --out-file',
    'git log --committer --output=someone',
    'git log --since --output=date',
    'git log -G --output=expression',
    'git diff -S --output=match',
    'git log --grep --output=match -- --output=path'
  ];
  const writes = [
    'git log --grep=match --output=report.txt',
    'git log --pretty --output=report.txt',
    'git log --grep --output=match --output=report.txt',
    'git log --grep --output=match >report.txt',
    'git log --grep --pretty=short --output=report.txt',
    'git log --grep --output=match -- --output=path >report.txt'
  ];
  assert.deepEqual(reads.filter(isLikelyMutatingCommand), []);
  assert.deepEqual(writes.filter(c => !isLikelyMutatingCommand(c)), []);
});
