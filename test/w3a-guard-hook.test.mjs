import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { guardCalibration } from '../src/core/guard-calibration.mjs';
import { guardCommandHash, narrowCommandGuard } from '../src/core/command-guard.mjs';
import {
  hasGuardPermit, normalizeApprovedGuard, publishGuardPermit, revokeGuardPermit
} from '../src/core/command-guard-permit.mjs';
import { getPendingSignalsPath } from '../src/core/friction-log.mjs';
import { getStatePath } from '../src/core/state.mjs';
import { saveSettings } from '../src/core/settings.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { enableSilentMode } from '../src/modules/quota-guard/helpers.mjs';
import {
  getMemoryIndexPathForHook, readMemoryIndexForHook
} from '../src/modules/quota-guard/memory-delivery.mjs';

const now = Date.parse('2026-12-12T10:00:00Z');
const command = 'node -e "console.log(\\"demo\\")"';
const other = 'python -c "print(\\"abc\\")"';
const heredoc = "python - << 'EOT'\nprint(1)\nEOT";
const changed = "python - << 'EOT'\nprint(2)\nEOT";
const warnPatterns = ['node -e :escaped_quote', 'python -c :escaped_quote'];
const denyPatterns = ['python :heredoc'];

function policy(id, mode, patterns, workspaceHash = '') {
  const proof = guardCalibration(patterns);
  return {
    id, scope: workspaceHash ? 'project_private' : 'global', memoryType: 'lesson', tier: 'T3',
    sourceType: 'native', hosts: ['antigravity'], title: 'PowerShell 写法', guidance: '改用临时脚本',
    guard: { guardId: id.toString(16).padStart(32, '0'), mode, patterns, workspaceHash,
      version: proof.version, digest: proof.digest }
  };
}

const tag = result => result.reason?.match(/#allow-guard-[0-9a-f]{16}/)?.[0];

function fixture(t) {
  const root = mkdtempSync(join(process.env.TIANGONG_HOME, 'command-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = name => mkdirSync(join(root, name), { recursive: true });
  const options = { now, dataDir: folder('data'), appDataDir: folder('ag') };
  const workspaceRoot = folder('repo');
  const ws = workspaceHash(workspaceRoot);
  const payload = (line, opts = {}) => ({
    conversationId: 'main', rootConversationId: 'main', toolCall: { name: 'run_command', args: { CommandLine: line } },
    ...opts
  });
  const event = (line, opts, ctx) => dispatchHookEvent('PreToolUse', payload(line, opts), { ...options, ...ctx });
  function write(entries, key = '_global') {
    const path = getMemoryIndexPathForHook(key, options);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, workspaceHash: key, entries }));
  }
  function publish(entries, key) {
    for (const entry of entries) if (entry.guard) assert.ok(publishGuardPermit(entry.id, entry.guard, options));
    write(entries, key);
  }
  const signals = () => {
    const file = getPendingSignalsPath(options.dataDir);
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8').trim().split('\n').map(s => JSON.parse(s));
  };
  return { root, options, ws, workspaceRoot, payload, event, write, publish, signals };
}

test('warn 首次按本会话本守卫计，主子会话隔离；重发、改写和同守卫其他模式均有区分', t => {
  const f = fixture(t);
  f.publish([policy(1, 'warn', warnPatterns)]);
  assert.equal(f.event(command).decision, 'deny');
  assert.equal(f.event(command).decision, 'allow');
  assert.equal(f.event(command).decision, 'allow');
  assert.equal(f.event(other).decision, 'allow');
  assert.equal(f.event('node script.mjs').decision, 'allow');
  assert.equal(f.event(command, { conversationId: 'sub' }).decision, 'deny');
  const rows = f.signals();
  assert.deepEqual(rows.map(r => r.payload.guardAction), ['guard_block', 'guard_pass', '', '', 'guard_block']);
  assert.equal(rows[1].payload.passKind, 'retry');
  assert.deepEqual(rows[3].payload.patterns, ['python -c :escaped_quote']);
  assert.equal(rows[4].payload.isSubsession, true);
  assert.equal(rows[4].payload.parentConversationId, 'main');
  assert.equal(rows[0].payload.isSubsession, false);
  assert.equal(new Set(rows.map(r => r.uid)).size, rows.length);
});

test('deny 不受普通跳过标签与静默影响，单次授权绑定会话、命令、目录、工作区和批准批次', t => {
  const f = fixture(t);
  f.publish([policy(2, 'deny', denyPatterns)]);
  enableSilentMode({ dataDir: f.options.dataDir, now, durationMs: 3600_000 });
  const first = f.event(heredoc, { lastUserInput: '#skip-memory #allow-danger' });
  assert.equal(first.decision, 'deny');
  const token = tag(first);
  assert.ok(token);
  const auth = { lastUserInput: token };
  assert.equal(f.event(heredoc).decision, 'deny');
  for (const lastUserInput of ['引用 ' + token, '\x60' + token + '\x60', token + 'x', '']) {
    assert.equal(f.event(heredoc, { lastUserInput }).decision, 'deny');
  }
  assert.equal(f.event(changed, auth).decision, 'deny');
  assert.equal(f.event(heredoc, { ...auth, workspaceRoot: f.workspaceRoot }).decision, 'deny');
  assert.equal(f.event(heredoc, { ...auth, conversationId: 'sub' }).decision, 'deny');
  const withCwd = { name: 'run_command', args: { CommandLine: heredoc, Cwd: f.workspaceRoot } };
  assert.equal(f.event('', { ...auth, toolCall: withCwd }).decision, 'deny');
  assert.deepEqual(f.event(heredoc, auth), { decision: 'allow' });
  const after = f.event(heredoc, auth);
  assert.equal(after.decision, 'deny');
  assert.notEqual(tag(after), token);
  assert.equal(f.event(heredoc, { lastUserInput: tag(after) }, { now: now + 600_001 }).decision, 'deny');
  assert.equal(f.signals().filter(r => r.payload.passKind === 'once').length, 1);

  const newGuard = policy(2, 'deny', denyPatterns);
  newGuard.guard.guardId = 'b'.repeat(32);
  f.publish([newGuard]);
  assert.equal(f.event(heredoc, { lastUserInput: tag(after) }).decision, 'deny');
});

test('同一命令同时命中多条守卫仅需一次授权，普通提醒在同一轮送达且不重复拦截', t => {
  const f = fixture(t);
  const reminder = { id: 7, scope: 'global', title: '常规提示', tier: 'T2', commands: ['python -'] };
  f.publish([policy(1, 'warn', denyPatterns), policy(2, 'deny', denyPatterns), reminder]);
  const first = f.event(heredoc);
  assert.match(first.reason, /常规提示/);
  assert.match(first.reason, /#1 \[lesson\]/);
  assert.match(first.reason, /#2 \[lesson\]/);
  const auth = { lastUserInput: tag(first) };
  assert.equal(f.event(heredoc, auth).decision, 'allow');
  assert.equal(f.event(heredoc, auth).decision, 'deny');
  const passed = f.signals().filter(s => s.payload.guardAction === 'guard_pass');
  assert.deepEqual(passed.map(s => s.payload.ids[0]), [1, 2]);
  assert.equal(f.signals().filter(s => s.target === 'context_reminder').length, 1);
});

test('禁用、工具类型、原有安全门禁与凭据净化优先于守卫', t => {
  const f = fixture(t);
  const secret = 'Synthe' + 'ticOnly012345';
  const entry = policy(1, 'warn', warnPatterns);
  entry.guidance = '改成脚本，password=' + secret;
  f.publish([entry]);
  const put = enabled => saveSettings({ modules: { quotaGuard: { evolution: { memoryRecallEnabled: enabled } } } }, f.options);
  put(false);
  assert.equal(f.event(command).decision, 'allow');
  put(true);
  assert.equal(f.event('', { toolCall: { name: 'run_checks', args: { commands: [command] } } }).decision, 'allow');
  const base = f.event('Remove-Item -Recurse -Force .git ; ' + command);
  assert.equal(base.decision, 'deny');
  assert.doesNotMatch(base.reason, /命令守卫/);
  assert.deepEqual(f.signals(), []);
  const result = f.event('', { toolCall: { id: secret, name: 'run_command', args: {
    CommandLine: command + ' --password ' + secret, Cwd: 'demo-workspace'
  } } });
  assert.equal(result.decision, 'deny');
  const state = readFileSync(getStatePath(f.options.dataDir, 'main'), 'utf8');
  const log = f.signals();
  assert.equal(log[0].payload.callHash, createHash('sha256').update(secret).digest('hex'));
  const stored = JSON.stringify([result, state, log]);
  for (const value of [secret, 'console.log', 'demo-workspace']) assert.equal(stored.includes(value), false);
});

test('许可、校准版本和作用域都绑定到记忆；拒绝旧索引、伪造校准与跨项目挪用', t => {
  const f = fixture(t);
  const entry = policy(3, 'warn', warnPatterns, f.ws);
  const project = { workspaceRoot: f.workspaceRoot };
  f.write([entry], f.ws);
  assert.equal(f.event(command, project).decision, 'allow');
  assert.ok(publishGuardPermit(entry.id, entry.guard, f.options));
  f.write([entry]);
  assert.equal(f.event(command).decision, 'allow');
  const global = { ...entry, scope: 'global' };
  f.write([global]);
  assert.equal(f.event(command).decision, 'allow');
  const loaded = readMemoryIndexForHook(f.ws, f.options);
  loaded.entries[0].guard.mode = 'deny';
  assert.equal(readMemoryIndexForHook(f.ws, f.options).entries[0].guard.mode, 'warn');
  for (const change of [{ version: 0 }, { digest: '0'.repeat(64) }, { mode: 'deny' }, { denyRisk: 0 },
    { patterns: ['.*'] }, { patterns: ['node -e :escaped_quote'] }, { approved: true }]) {
    const changed = { ...entry.guard, ...change };
    assert.equal(normalizeApprovedGuard(changed), null);
    assert.equal(publishGuardPermit(entry.id, changed, f.options), false);
  }
  assert.equal(hasGuardPermit(4, entry.guard, f.options), false);
  assert.equal(hasGuardPermit(3, { ...entry.guard, workspaceHash: '' }, f.options), false);
  for (const change of [{ tier: 'T2', commands: [] }, { guard: null }, { sourceType: 'external' }, { hosts: ['other'] }]) {
    f.write([{ ...entry, ...change }], f.ws);
    assert.equal(f.event(command, project).decision, 'allow');
  }
  f.write([entry], f.ws);
  assert.equal(f.event(command, project).decision, 'deny');
  assert.ok(revokeGuardPermit(entry.id, f.options));
  assert.equal(f.event(command, { ...project, conversationId: 'uncached' }).decision, 'allow');
});

test('自动收窄只排除已证实误拦的同一工作区、目录和命令，恢复原许可后可撤销', t => {
  const f = fixture(t);
  const entry = policy(2, 'deny', denyPatterns);
  const detail = { guardId: entry.guard.guardId, commandHash: guardCommandHash(heredoc, '', ''), patterns: denyPatterns,
    mode: 'deny', passKind: 'once', receiptHash: 'b'.repeat(64), blockEventId: 3, passEventId: 5, exitCode: 0 };
  const event = { eventType: 'guard_false_block', detail };
  assert.equal(narrowCommandGuard(entry.guard, { eventType: 'guard_pass', detail }), null);
  for (const change of [{ exitCode: 1 }, { receiptHash: '' }, { passEventId: 0 }, { blockEventId: 8 }, { passKind: 'retry' }]) {
    assert.equal(narrowCommandGuard(entry.guard, { ...event, detail: { ...detail, ...change } }), null);
  }
  assert.equal(narrowCommandGuard(entry.guard, { ...event, detail: { ...detail, guardId: 'b'.repeat(32) } }), null);
  const next = narrowCommandGuard(entry.guard, event);
  assert.equal(narrowCommandGuard(next, event), null);
  f.publish([{ ...entry, guard: next }]);
  assert.equal(f.event(heredoc).decision, 'allow');
  assert.equal(f.event(changed).decision, 'deny');
  assert.equal(f.event(heredoc, { workspaceRoot: f.workspaceRoot }).decision, 'deny');
  f.publish([entry]);
  assert.equal(f.event(heredoc).decision, 'deny');
});

test('同一全局守卫已重新批准时，旧全局索引不能遮住项目索引中有许可的新版本', t => {
  const f = fixture(t);
  const entry = policy(3, 'deny', denyPatterns);
  f.write([{ ...entry, guard: { ...entry.guard, guardId: 'c'.repeat(32) } }]);
  f.publish([entry], f.ws);
  const project = { workspaceRoot: f.workspaceRoot };
  assert.equal(f.event(heredoc, project).decision, 'deny');
  f.write([entry]);
  assert.equal(f.event(heredoc, project).decision, 'deny');
  assert.equal(f.signals().length, 2);
});

test('worker 只由父派工按现有精简版送达，T3 不依赖另有普通命令触发器', t => {
  const f = fixture(t);
  const entry = { ...policy(6, 'warn', warnPatterns), title: '执行环境', hosts: [] };
  f.publish([entry]);
  const dispatch = () => f.event('', {
    workspaceRoot: f.workspaceRoot, lastUserInput: '开工 #skip-plan',
    toolCall: { name: 'swarm', args: { action: 'add', name: 'helper', model: 'gemini-4-hydrogen-high', brief: '核对依赖' } }
  });
  const first = dispatch();
  assert.equal(first.decision, 'allow');
  assert.match(first.overwrite?.brief || '', /#6 \[lesson\] 执行环境/);
  assert.deepEqual(f.signals().map(r => r.target), ['dispatch_brief']);
  assert.equal(f.signals()[0].payload.parentConversationId, 'main');
  assert.equal(f.signals()[0].payload.workerName, 'helper');
  assert.equal(revokeGuardPermit(6, f.options), true);
  assert.equal(dispatch().overwrite?.brief, undefined);
});

test('状态不可写、超时与许可被链接占用时放行，保留原文件', t => {
  const f = fixture(t);
  const entry = policy(1, 'warn', warnPatterns);
  f.publish([entry]);
  let time = 0;
  assert.equal(f.event(command, {}, { perfNow: () => time += 200 }).decision, 'allow');
  const lock = getStatePath(f.options.dataDir, 'locked') + '.lock';
  mkdirSync(lock, { recursive: true });
  assert.equal(f.event(command, { conversationId: 'locked' }).decision, 'allow');
  assert.deepEqual(f.signals(), []);
  const file = join(f.options.dataDir, 'command-guards', '1.json');
  const before = readFileSync(file);
  linkSync(file, join(f.root, 'other.json'));
  assert.equal(f.event(command).decision, 'allow');
  assert.equal(revokeGuardPermit(1, f.options), false);
  assert.deepEqual(readFileSync(file), before);
  const outside = mkdirSync(join(f.root, 'outside'), { recursive: true });
  const blank = mkdirSync(join(f.root, 'blank'), { recursive: true });
  symlinkSync(outside, join(blank, 'command-guards'), 'junction');
  assert.equal(publishGuardPermit(1, entry.guard, { dataDir: blank }), false);
  assert.equal(existsSync(join(outside, '1.json')), false);
});

test('同一授权在两个执行线程同时重发时只消费一次', async t => {
  const f = fixture(t);
  f.publish([policy(2, 'deny', denyPatterns)]);
  const lastUserInput = tag(f.event(heredoc));
  const data = { entry: new URL('../src/hooks/dispatch.mjs', import.meta.url).href,
    payload: f.payload(heredoc, { lastUserInput }), options: f.options };
  const run = () => new Promise((resolve, reject) => {
    const worker = new Worker([
      "const {workerData: d, parentPort} = require('node:worker_threads');",
      "import(d.entry).then(m => parentPort.postMessage(m.dispatchHookEvent('PreToolUse', d.payload, d.options)));"
    ].join('\n'), { eval: true, workerData: data });
    worker.once('error', reject);
    worker.once('message', resolve);
  });
  const results = await Promise.all([run(), run()]);
  assert.deepEqual(results.map(row => row.decision).sort(), ['allow', 'deny']);
  assert.equal(f.signals().filter(row => row.payload.passKind === 'once').length, 1);
});
