import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  collectFrictionSignalsOnce, extractTranscriptFrictionSignals, sanitizeSessionState
} from '../src/core/friction-collector.mjs';
import { listInboxProposals, openEvolutionDb, recordWorkspaceMeta } from '../src/core/evolution-store.mjs';
import { locateIntentWrites } from '../src/core/memory-intent.mjs';
import { updateTiangongConfig, resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { locateFailureIndex, replayMemoryIntents, transcriptPaths } from '../scripts/lib/memory-replay.mjs';

const cid = 'aaaaaaaa-1234-4000-8000-000000000001';
const parent = 'aaaaaaaa-1234-4000-8000-000000000002';
const project = 'project-sample';
const at = Date.now() - 1200000;
const user = (content) => ({ type: 'USER_INPUT', content, ts: at });
const request = user('记一下本项目交付前需要检查依赖');
const end = user('继续');
const planner = (...tool_calls) => ({ type: 'PLANNER_RESPONSE', ts: at + 1, tool_calls });
const reply = (content, tool_call_id) => ({ type: 'GENERIC', ts: at + 2, content, tool_call_id });
const read = { name: 'read_file' };
const save = { name: 'memory_save', args: { type: 'project', title: '交付流程', body: '先检查依赖', why: '规范', howToApply: '交付时' } };
const ok = '记忆已保存：项目记忆 #3（当场生效）';
const failed = '记忆未保存：拒绝写入';
const messages = [user('开始'), user('甲模块没跑测试'), user('乙模块没跑测试'), request, user('记一下本项目的构建流程'), end];

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-trace-'));
  const dataDir = join(root, 'data');
  const appDataDir = join(root, 'app');
  const ws = join(root, 'repo');
  const other = join(root, 'other');
  const file = transcriptPaths(appDataDir, cid).plain;
  for (const dir of [ws, other, dataDir, appDataDir, dirname(file)]) mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, project_id TEXT, parent_conversation_id TEXT, workspace_uris TEXT)');
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const start = Date.now();
  return {
    ws, other,
    register() { recordWorkspaceMeta(workspaceHash(ws), { dataDir, workspaceRoot: ws }); },
    evolve() { updateTiangongConfig({ evolve: { projectId: 'evolve-12345' } }, resolveTiangongHomeForData(dataDir)); },
    summary(id, path = '', pid = project, from = '') {
      db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?)').run(
        id, pid, from, path ? JSON.stringify([pathToFileURL(path).href]) : ''
      );
    },
    append(...rows) {
      appendFileSync(file, rows.map((e) => typeof e === 'string' ? e : JSON.stringify(e)).join('\n') + '\n');
    },
    appendPartial() { appendFileSync(file, '{"type":"GENERIC","content":"'); },
    scan(seconds = 0) {
      const result = collectFrictionSignalsOnce({ dataDir, appDataDir, now: start + seconds * 1000, skipIfLocked: false });
      assert.equal(typeof result.heldSignals, 'number');
      return result;
    },
    replay() {
      const sample = { intents: [{ conversationId: cid, text: request.content, at: new Date(at).toISOString() }] };
      const dir = mkdtempSync(join(root, 'replay-'));
      return replayMemoryIntents({ sample, appDataDir, dataDir: dir, now: start }).results[0];
    },
    query(cb) {
      const conn = openEvolutionDb({ dataDir });
      try { return cb(conn); } finally { conn.close(); }
    },
    inbox() { return listInboxProposals({ dataDir }); },
    signals() { return this.query((conn) => conn.prepare('SELECT workspace_hash, payload_json FROM friction_signals ORDER BY id').all()); },
    expectProject() {
      const hash = workspaceHash(ws);
      assert.deepEqual(this.signals().map((s) => s.workspace_hash), Array(4).fill(hash));
      const rows = this.inbox();
      assert.deepEqual(rows.map((p) => [p.targetKind, p.workspaceHash]), Array(3).fill(['memory_private', hash]));
      assert.deepEqual(rows.find((p) => p.evidence.quotes).evidence.quotes, messages.slice(1, 3).map((m) => m.content));
      assert.equal(this.replay().destination, 'inbox:memory_private');
    }
  };
}

for (const single of [false, true]) {
  for (const success of [false, true]) {
    test('W1R5-10 跨页追加' + (single ? '大行' : '多行') + '，第二项保存' + (success ? '成功' : '失败'), (t) => {
      const f = setup(t);
      f.summary(cid, f.ws);
      const calls = Array.from({ length: 33 }, (_, i) => i === 1 ? { ...save, args: { ...save.args, workspaceRoot: f.ws } } : read);
      const ts = Date.now();
      f.append({ ...request, ts }, { ...planner(...calls), ts });
      f.scan();
      const rows = calls.map((_, i) => {
        const size = single ? (i === 0 ? 530000 : 0) : 16600;
        const text = i === 1 ? (success ? ok : failed) : (i === 2 ? (success ? failed : ok) : '') + 'x'.repeat(size);
        return { ...reply(text), ts: ts + 1 };
      });
      f.append(...rows, { ...end, ts: ts + 2 });
      f.scan(800);
      f.scan(1600);
      assert.deepEqual(f.signals().map((s) => JSON.parse(s.payload_json).saved), [success]);
      assert.equal(f.inbox().length, success ? 0 : 1);
    });
  }
}

test('W1R5-10 残损行后放弃顺序匹配，有明确编号的回执仍可核对，回放与采集一致', (t) => {
  const f = setup(t);
  f.summary(cid, f.ws);
  f.append(request, planner(save, read), '{invalid', reply(ok), end);
  f.scan();
  const row = f.replay();
  assert.deepEqual([f.inbox().length, row.saved, row.pass], [1, false, false]);
  const keyed = setup(t);
  keyed.summary(cid, keyed.ws);
  keyed.append(request, planner(read, { ...save, id: 's' }), '{invalid', reply(ok, 's'), end);
  keyed.scan();
  assert.deepEqual([keyed.inbox().length, keyed.replay().saved], [0, true]);
});

test('W1R5-10 追加超过单轮预算时跨窗追赶，末页回执到齐之前不按空闲时间收口', (t) => {
  const f = setup(t);
  f.summary(cid, f.ws);
  const ts = Date.now();
  const reads = Array(6).fill(read);
  f.append({ ...request, ts }, { ...planner(...reads, save), ts });
  f.scan();
  f.append(...reads.map(() => ({ ...reply('跨页'.repeat(75000)), ts })), { ...reply(ok), ts }, { ...end, ts });
  f.scan(800);
  assert.equal(f.signals().length, 0);
  f.scan(90000);
  assert.deepEqual(f.signals().map((s) => JSON.parse(s.payload_json).saved), [true]);
  assert.equal(f.inbox().length, 0);
});

test('W1R5-10 超长单行跨轮跳至行尾，放弃无编号配对，下一批重新建立顺序', (t) => {
  const f = setup(t);
  f.summary(cid, f.ws);
  const ts = Date.now();
  f.append({ ...request, ts }, { ...planner(read, save, read), ts });
  f.scan();
  f.append(...[reply('x'.repeat(2200000)), reply(failed), reply(ok), request, planner(save), reply(ok), end]
    .map((row) => ({ ...row, ts })));
  f.scan(10);
  f.scan(20);
  assert.deepEqual(f.signals().map((s) => JSON.parse(s.payload_json).saved), [false, true]);
  assert.equal(f.inbox().length, 1);
});

for (const size of [2, 33, 100]) {
  for (const success of [false, true]) {
    test('W1R5-11 混合编号倒序 ' + size + ' 项，保存' + (success ? '成功' : '失败'), (t) => {
      const f = setup(t);
      f.summary(cid, f.ws);
      const calls = Array.from({ length: size }, (_, i) => i === 0 ? { ...save, id: 's', args: { ...save.args, workspaceRoot: f.ws } } : read);
      const head = [request, planner(...calls), reply(success ? failed : ok)];
      const tail = [reply(success ? ok : failed, 's'), ...calls.slice(2).map(() => reply('普通文件')), end];
      const state = sanitizeSessionState(null, cid);
      extractTranscriptFrictionSignals(head, state, { now: at + 2 });
      const [sig] = extractTranscriptFrictionSignals(tail, sanitizeSessionState(JSON.parse(JSON.stringify(state)), cid));
      f.append(...head, ...tail);
      f.scan();
      const row = f.replay();
      assert.deepEqual([sig.payload.saved, row.saved, row.pass, f.inbox().length], [success, success, true, success ? 0 : 1]);
    });
  }
}

test('W1R5-11 缺编号或重复编号均不能核实保存，读文件不冒领命令输出', () => {
  for (const calls of [[{ ...save, id: 's' }], [{ ...save, id: 's' }, { ...read, id: 's' }]]) {
    const [sig] = extractTranscriptFrictionSignals([request, planner(...calls), reply(ok), end], sanitizeSessionState(null, cid));
    assert.equal(sig.payload.saved, false);
  }
  const failure = 'Command exited with code 1.\nParserError: Unexpected token';
  const cmd = { name: 'run_command', args: { CommandLine: 'node check.js' }, id: 'target' };
  const entries = [request, planner(cmd, read), reply(failure), reply(failure, 'target'), reply(failure)];
  const event = { command: cmd.args.CommandLine, at: new Date(at + 2).toISOString() };
  assert.equal(locateFailureIndex(entries, event), 3);
  const signals = extractTranscriptFrictionSignals(entries, sanitizeSessionState(null, cid));
  assert.deepEqual(signals.filter((s) => s.signalType === 'cmd_fail').map((s) => s.target), [event.command]);
});

for (const scope of ['project', 'global']) {
  test('W1R5-12 未配置提炼，缺摘要时不能投全局，跨窗补齐 ' + scope, (t) => {
    const f = setup(t);
    f.append(...messages);
    f.scan(5);
    f.scan(305);
    assert.deepEqual([f.inbox().length, f.signals().length], [0, 0]);
    const replay = f.replay();
    assert.deepEqual([replay.detected, replay.pass, replay.inbox], [true, false, '']);
    if (scope === 'project') f.summary(cid, f.ws);
    else f.summary(cid, '', '');
    f.scan(90000);
    f.scan(90500);
    if (scope === 'project') f.expectProject();
    else assert.deepEqual(f.inbox().map((p) => p.targetKind), Array(3).fill('memory_global'));
  });
}

test('W1R5-12 无项目摘要已确认，命令目录不能将全局意图误挂到已登记项目', (t) => {
  const f = setup(t);
  f.register();
  f.summary(cid, '', '');
  f.append(request, planner({ name: 'run_command', args: { CommandLine: 'node check.js', Cwd: f.ws } }), end);
  f.scan();
  assert.deepEqual(f.signals().map((s) => s.workspace_hash), ['']);
  assert.deepEqual(f.inbox().map((p) => p.targetKind), ['memory_global']);
  assert.equal(f.replay().destination, 'inbox:memory_global');
});

test('W1R5-10 文件尾半行不推进水位，未等到完整结果时仍按十分钟边界兜底', (t) => {
  const f = setup(t);
  f.summary(cid, f.ws);
  const ts = Date.now();
  f.append({ ...request, ts }, { ...planner(save), ts });
  f.scan(1);
  f.appendPartial();
  f.scan(2);
  assert.equal(f.signals().length, 0);
  f.scan(601);
  assert.equal(f.inbox().length, 1);
});

for (const source of ['sender', 'parent']) {
  for (const evolve of [true, false]) {
    test('W1R5-13 子项目已知，' + source + ' 编号待定、异号、子目录补齐，提炼配置 ' + evolve, (t) => {
      const f = setup(t);
      if (evolve) f.evolve();
      f.summary(cid, '', project, source === 'parent' ? parent : '');
      if (source === 'sender') f.append({ type: 'SYSTEM_MESSAGE', content: 'sender=' + parent, ts: at });
      f.append(...messages);
      f.scan(5);
      f.scan(305);
      f.summary(parent, f.other, '');
      f.scan(90005);
      assert.deepEqual([f.inbox().length, f.signals().length, f.replay().pass], [0, 0, false]);
      f.summary(parent, f.other, 'foreign');
      f.scan(90305);
      assert.deepEqual(f.inbox(), []);
      f.summary(cid, f.ws);
      f.scan(90605);
      f.scan(180000);
      f.expectProject();
    });
  }
}

test('W1R5-12/13 只修正有完整证据且草案未变的待审，保留人工修改、已决和同刻证据', (t) => {
  const f = setup(t);
  f.summary(cid, '', '');
  f.append(...messages, user('记一下本项目交付前要核对版本'), end);
  f.scan();
  const rows = f.inbox();
  assert.equal(rows.length, 4);
  const revised = rows.find((p) => p.evidence.quote === messages[4].content);
  const closed = rows.find((p) => p.evidence.quote?.includes('核对版本'));
  f.query((db) => db.prepare('UPDATE evolution_inbox SET title = ? WHERE id = ?').run('已复核的标题', revised.id));
  f.query((db) => db.prepare("UPDATE evolution_inbox SET status = 'approved', decided_ms = ? WHERE id = ?").run(at, closed.id));
  const untouched = (inbox) => inbox.filter((p) => p.id === revised.id || p.id === closed.id);
  const original = untouched(f.inbox());
  f.summary(cid, f.ws);
  f.scan(90000);
  f.scan(90500);
  const next = f.inbox();
  assert.deepEqual(next.map((p) => p.id), rows.map((p) => p.id));
  assert.deepEqual(untouched(next), original);
  const corrected = next.filter((p) => p.id !== revised.id && p.id !== closed.id);
  assert.deepEqual(corrected.map((p) => p.workspaceHash), Array(2).fill(workspaceHash(f.ws)));
  assert.deepEqual(corrected.map((p) => p.targetKind), ['memory_private', 'memory_private']);
  assert.deepEqual(corrected.find((p) => p.evidence.quotes).evidence.quotes, messages.slice(1, 3).map((m) => m.content));
});

test('W1R5-13 旧提案命中已证实为异项目的父目录，重核直接摘要和对应线索', (t) => {
  const f = setup(t);
  f.summary(cid, '', project, parent);
  f.summary(parent, f.other);
  f.append(...messages);
  f.scan();
  const before = f.inbox();
  assert.deepEqual(before.map((p) => p.workspaceHash), Array(3).fill(workspaceHash(f.other)));
  f.summary(parent, f.other, 'foreign');
  f.summary(cid, f.ws, project, parent);
  f.scan(90500);
  f.expectProject();
  assert.deepEqual(f.inbox().map((p) => p.id), before.map((p) => p.id));
});

test('W1R5-12 历史线索不全时保留待审和原草案', (t) => {
  const f = setup(t);
  f.summary(cid, '', '');
  f.append(request, end);
  f.scan();
  const before = f.inbox();
  f.query((db) => db.exec('DELETE FROM friction_signals'));
  f.summary(cid, f.ws);
  f.scan(90000);
  assert.deepEqual(f.inbox(), before);
});

test('W1R5-24 盘符根及其他工作区候选忽略盘符大小写，保留根分隔符和 POSIX 大小写', () => {
  for (const root of ['Q:/', 'q:\\']) {
    const writes = ['q:/example/file.md'];
    assert.equal(locateIntentWrites(writes, root).at, 'inside');
    const other = locateIntentWrites(writes, 'R:/', { knownWorkspaces: [{ workspaceRoot: root, workspaceHash: 'sample' }] });
    assert.deepEqual([other.at, other.otherWorkspaces[0]?.workspaceHash], ['other_workspace', 'sample']);
    assert.equal(locateIntentWrites(['R:/example/file.md'], root).at, 'outside');
  }
  assert.equal(locateIntentWrites(['/repo/file.md'], '/Repo').at, 'outside');
});
