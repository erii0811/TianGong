/**
 * 第四轮组合复查。真实临时摘要库、采集状态、待判库、收件箱和回放，不替换导入。
 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { collectFrictionSignalsOnce, getFrictionCollectorStatePath } from '../src/core/friction-collector.mjs';
import { listInboxProposals, openEvolutionDb } from '../src/core/evolution-store.mjs';
import { resolveTiangongHomeForData, updateTiangongConfig } from '../src/core/tiangong-home.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { replayMemoryIntents, transcriptPaths } from '../scripts/lib/memory-replay.mjs';

const cid = 'aaaaaaaa-1111-4000-8000-000000000001';
const parent = 'aaaaaaaa-1111-4000-8000-000000000002';
const project = 'ordinary-1234';
const intents = ['记一下本项目的构建要求', '记一下本项目的交付流程'];
const feedback = ['模块甲没跑测试', '模块乙没跑测试'];

function fixture(t, { evolve = true, sender = false, full = false, messages = intents } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tg-flow2-'));
  const dataDir = join(root, 'data');
  const appDataDir = join(root, 'app');
  const replayDir = join(root, 'replay');
  const home = resolveTiangongHomeForData(dataDir);
  const ws = join(root, 'repo');
  const paths = transcriptPaths(appDataDir, cid);
  const file = full ? paths.full : paths.plain;
  for (const dir of [dataDir, home, appDataDir, replayDir, ws, dirname(file)]) mkdirSync(dir, { recursive: true });
  Object.assign(process.env, {
    HOME: root, USERPROFILE: root, APPDATA: join(root, 'roam'), LOCALAPPDATA: join(root, 'local'),
    TIANGONG_HOME: home, PLUGIN_DATA: dataDir, CLAUDE_CONFIG_DIR: join(root, 'absent-claude')
  });
  if (evolve) updateTiangongConfig({ evolve: { projectId: 'evolve-12345' } }, home);
  const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, project_id TEXT, parent_conversation_id TEXT, workspace_uris TEXT)');
  const t0 = Date.now();
  const ts = t0 - 20 * 60000;
  const user = (content) => JSON.stringify({ type: 'USER_INPUT', content, ts }) + '\n';
  const header = sender ? JSON.stringify({ type: 'SYSTEM_MESSAGE', content: 'sender=' + parent, ts }) + '\n' : '';
  writeFileSync(file, header + messages.map(user).join(''));
  return {
    ws, replayDir, paths, hash: workspaceHash(ws),
    append(text) { appendFileSync(file, user(text)); },
    summary(id, path = '', pid = '', projectId = project) {
      db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?)').run(
        id, projectId, pid, path ? JSON.stringify([pathToFileURL(path).href]) : ''
      );
    },
    scan(minutes) {
      const result = collectFrictionSignalsOnce({ dataDir, appDataDir, now: t0 + minutes * 60000, skipIfLocked: false });
      assert.equal(typeof result.heldSignals, 'number');
      return result;
    },
    state() { return JSON.parse(readFileSync(getFrictionCollectorStatePath(dataDir), 'utf8')).sessions[cid]; },
    inbox(dir = dataDir) { return listInboxProposals({ dataDir: dir, status: 'pending' }); },
    replay() {
      const sample = { intents: intents.map((text) => ({ conversationId: cid, text, at: new Date(ts).toISOString() })) };
      return replayMemoryIntents({ sample, appDataDir, dataDir: replayDir, now: t0 });
    },
    signals() {
      const conn = openEvolutionDb({ dataDir });
      try {
        return conn.prepare("SELECT uid, fingerprint, payload_json FROM friction_signals WHERE signal_type='user_feedback' ORDER BY id").all();
      } finally { conn.close(); }
    },
    expectPrivate(dir = dataDir) {
      const rows = this.inbox(dir);
      assert.deepEqual(rows.map((p) => p.evidence.quote).sort(), [...intents].sort());
      assert.deepEqual(rows.map((p) => [p.targetKind, p.workspaceHash]), intents.map(() => ['memory_private', this.hash]));
    }
  };
}

for (const evolve of [true, false]) {
  test('组合① 项目编号首轮已知，五分钟后补工作区，提炼配置开关 ' + evolve, (t) => {
    const f = fixture(t, { evolve });
    f.summary(cid);
    f.scan(0);
    assert.deepEqual(f.inbox(), []);
    assert.equal(f.state().evolvePending.reason, 'workspace_gap');
    f.summary(cid, f.ws);
    assert.equal(f.scan(5).inserted, 2);
    f.expectPrivate();
    assert.equal(f.scan(10).inserted, 0);
  });
}

test('组合① 未配置提炼时也能在工作区长期缺失时持续暂存，真正无项目仍可全局补记', (t) => {
  const global = fixture(t, { evolve: false });
  global.summary(cid, '', '', '');
  global.scan(0);
  assert.deepEqual(global.inbox().map((p) => p.targetKind), ['memory_global', 'memory_global']);
  assert.deepEqual(global.replay().results.map((r) => r.destination), ['inbox:memory_global', 'inbox:memory_global']);
  const f = fixture(t, { evolve: false });
  f.summary(cid);
  f.scan(0);
  f.scan(5);
  assert.equal(f.scan(1500).heldSignals, 2);
  assert.deepEqual(f.inbox(), []);
  f.summary(cid, f.ws);
  f.scan(1510);
  f.expectPrivate();
});

test('组合① 已知项目在无项目会话的旧判定之后补到也要等待工作区', (t) => {
  const f = fixture(t, { evolve: false, messages: ['继续'] });
  f.scan(0);
  f.summary(cid);
  for (const text of intents) f.append(text);
  f.scan(5);
  assert.deepEqual(f.inbox(), []);
  f.summary(cid, f.ws);
  f.scan(10);
  f.expectPrivate();
});

test('组合② 子会话有项目编号，首条 sender 指向同项目时无需等待 parent 字段', (t) => {
  const f = fixture(t, { sender: true });
  f.scan(0);
  f.summary(cid);
  f.summary(parent, f.ws);
  assert.equal(f.scan(5).inserted, 2);
  f.expectPrivate();
  assert.equal(f.scan(140).heldSignals, 0);
});

test('组合② sender 不得借用异项目目录，等待同项目的父摘要补齐', (t) => {
  const f = fixture(t, { sender: true });
  f.summary(cid);
  f.summary(parent, join(f.ws, 'elsewhere'), '', 'another-project');
  f.scan(0);
  assert.deepEqual(f.inbox(), []);
  f.summary(parent, f.ws);
  f.scan(5);
  f.expectPrivate();
});

for (const mode of ['active', 'delay', 'split']) {
  test('组合③ 同刻同类纠正分开入库，按类别合并提案保留两条证据 ' + mode, (t) => {
    const f = fixture(t, { messages: ['开始', feedback[0], ...(mode === 'split' ? [] : [feedback[1], ...intents])] });
    if (mode !== 'active') {
      f.scan(0);
      f.summary(cid);
      f.scan(1);
      f.scan(5);
    }
    if (mode === 'split') {
      f.append(feedback[1]);
      for (const text of intents) f.append(text);
      f.scan(6);
    }
    f.summary(cid, '', parent);
    f.summary(parent, f.ws);
    f.scan(10);
    f.scan(15);
    const corrections = f.inbox().filter((p) => p.evidence.quotes);
    assert.deepEqual(corrections.map((p) => p.evidence.quotes), [feedback]);
    const rows = f.signals();
    assert.equal(new Set(rows.map((r) => r.uid)).size, 2);
    assert.equal(new Set(rows.map((r) => r.fingerprint)).size, 1);
    assert.deepEqual(rows.map((r) => JSON.parse(r.payload_json).quote), feedback);
    assert.equal(f.inbox().length, 3);
  });
}

for (const [label, sender, full] of [['父摘要', false, false], ['首条 sender', true, false], ['完整日志 sender', true, true]]) {
  test('组合④ 回放与采集共用工作区 ' + label, (t) => {
    const f = fixture(t, { sender, full });
    f.summary(cid, '', sender ? '' : parent);
    f.summary(parent, f.ws);
    const result = f.replay();
    assert.equal(result.allPassed, true);
    assert.deepEqual(result.results.map((r) => r.destination), intents.map(() => 'inbox:memory_private'));
    f.expectPrivate(f.replayDir);
  });
}

test('组合④ 工作区不明的项目回放标待核验，不用全局提案判通过', (t) => {
  const f = fixture(t);
  f.summary(cid);
  const result = f.replay();
  assert.equal(result.allPassed, false);
  assert.deepEqual(result.results.map((r) => Boolean(r.review)), [true, true]);
  assert.deepEqual(f.inbox(f.replayDir), []);
});

test('组合④ 回放重用旧待审提案时核实其真实去向', (t) => {
  const f = fixture(t, { evolve: false });
  f.summary(cid, '', '', '');
  assert.equal(f.replay().allPassed, true);
  f.summary(cid, f.ws);
  const next = f.replay();
  assert.equal(next.allPassed, false);
  assert.deepEqual(next.results.map((r) => Boolean(r.review)), [true, true]);
});

test('组合④ 普通日志为空，完整日志中的 sender 仍指向工作区', (t) => {
  const f = fixture(t, { full: true, sender: true });
  writeFileSync(f.paths.plain, '');
  f.summary(cid);
  f.summary(parent, f.ws);
  assert.equal(f.replay().allPassed, true);
  f.expectPrivate(f.replayDir);
});

test('组合④ 日志目录已被联接替换时不从外部读取用户意图', (t) => {
  const f = fixture(t);
  f.summary(cid, f.ws);
  const logs = dirname(f.paths.plain);
  const outside = join(f.ws, 'outside');
  renameSync(logs, outside);
  symlinkSync(outside, logs, 'junction');
  assert.equal(f.replay().allPassed, false);
  assert.deepEqual(f.inbox(f.replayDir), []);
});
