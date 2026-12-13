/**
 * 采集器项目归属和 ReadProjects 复用边界。摘要、正式线索、待判与提案均用独立临时库。
 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { collectFrictionSignalsOnce, getFrictionCollectorStatePath } from '../src/core/friction-collector.mjs';
import { interpretReadProjects } from '../src/core/evolve-workspace.mjs';
import { listInboxProposals, openEvolutionDb } from '../src/core/evolution-store.mjs';
import { resolveTiangongHomeForData, updateTiangongConfig } from '../src/core/tiangong-home.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

const id = (n) => 'aaaaaaaa-1111-4000-8000-' + String(n).padStart(12, '0');
const project = 'cccccccc-1111-4000-8000-000000000001';
const other = 'cccccccc-1111-4000-8000-000000000002';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-flow-'));
  const dataDir = join(root, 'data');
  const appDataDir = join(root, 'ag');
  const home = resolveTiangongHomeForData(dataDir);
  const ws = join(root, 'workspace');
  for (const dir of [dataDir, appDataDir, home, ws]) mkdirSync(dir, { recursive: true });
  Object.assign(process.env, {
    HOME: root, USERPROFILE: root, APPDATA: join(root, 'roam'), LOCALAPPDATA: join(root, 'local'),
    TIANGONG_HOME: home, PLUGIN_DATA: dataDir, CLAUDE_CONFIG_DIR: join(root, 'absent-claude')
  });
  assert.equal(updateTiangongConfig({ evolve: { projectId: project } }, home).ok, true);
  const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, project_id TEXT, parent_conversation_id TEXT, workspace_uris TEXT)');
  const start = Date.now();
  const statePath = getFrictionCollectorStatePath(dataDir);
  return {
    ws, statePath, config: join(home, 'config.json'),
    linkLogs(n) {
      const logs = join(appDataDir, 'brain', id(n), '.system_generated', 'logs');
      const outside = join(root, 'outside');
      renameSync(logs, outside);
      symlinkSync(outside, logs, 'junction');
    },
    summary(n, pid, parent = 0, workspace = '') {
      db.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?)')
        .run(id(n), pid, parent ? id(parent) : '', workspace ? JSON.stringify([pathToFileURL(workspace).href]) : '');
    },
    write(n = 1, { sender = 0, cwd = '', mtime = start, failures = 1 } = {}) {
      const dir = join(appDataDir, 'brain', id(n), '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      const path = join(dir, 'transcript.jsonl');
      const lines = [
        { type: 'USER_INPUT', content: '记一下本项目交付前要确认构建' },
        ...Array.from({ length: failures }, (_, i) => [
          { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'run_command', args: { CommandLine: 'node check' + i + '.js', Cwd: cwd } }] },
          { type: 'GENERIC', content: 'Command exited with code 1.\nParserError: Unexpected token' }
        ]).flat(),
        { type: 'USER_INPUT', content: '继续' }
      ];
      if (sender) lines.unshift({ type: 'SYSTEM_MESSAGE', content: '[Message] sender=' + id(sender) });
      writeFileSync(path, lines.map((entry, i) => JSON.stringify({ ...entry, ts: start + i })).join('\n') + '\n');
      utimesSync(path, new Date(mtime), new Date(mtime));
    },
    collect(seconds, maxSessions) {
      const result = collectFrictionSignalsOnce({ dataDir, appDataDir, now: start + seconds * 1000, maxSessions, skipIfLocked: false });
      assert.equal(result.skipped, false);
      assert.equal(result.reason, undefined);
      assert.equal(typeof result.heldSignals, 'number');
      return result;
    },
    hold(count = 2) {
      for (let i = 0; i < 6; i++) this.collect(5 + i * 300);
      assert.equal(this.collect(1805).heldSignals, count);
      this.expectNoSignals();
    },
    session(n = 1) {
      return JSON.parse(readFileSync(statePath, 'utf8')).sessions[id(n)];
    },
    signals() {
      const conn = openEvolutionDb({ dataDir });
      try {
        return conn.prepare('SELECT signal_type, workspace_hash FROM friction_signals ORDER BY signal_type').all()
          .map((row) => [row.signal_type, row.workspace_hash]);
      } finally {
        conn.close();
      }
    },
    proposals: () => listInboxProposals({ dataDir }),
    expectNoSignals() {
      assert.deepEqual(this.signals(), []);
      assert.deepEqual(this.proposals(), []);
    },
    expectProject() {
      const hash = workspaceHash(ws);
      assert.deepEqual(this.signals(), [['cmd_fail', hash], ['memory_intent', hash]]);
      const proposals = this.proposals();
      assert.deepEqual(proposals.map((p) => [p.targetKind, p.workspaceHash, p.evidence.route]),
        [['memory_private', hash, 'project_decision']]);
    }
  };
}

test('W1R4-33 四跳父链直接看到提炼项目，首轮即排除', (t) => {
  const f = fixture(t);
  f.write();
  for (let i = 1; i <= 4; i++) f.summary(i, '', i + 1);
  f.summary(5, project);
  f.collect(5);
  assert.equal(f.session().evolveExcluded, true);
  f.expectNoSignals();
});

for (const [label, length, end, sender] of [
  ['四跳缺摘要', 4, 0, 0], ['长链达上限', 40, 0, 0], ['父链闭环', 3, 1, 0],
  ['自指有工作区', 1, 1, 0], ['首条消息和摘要成环', 0, 1, 2]
]) {
  test('W1R4-33 ' + label + '不缓存为普通会话，本会话补上提炼编号后排除', (t) => {
    const f = fixture(t);
    f.write(1, { sender });
    for (let i = 1; i <= length; i++) f.summary(i, '', i + 1);
    if (end) f.summary(sender || length, '', end, f.ws);
    f.collect(5);
    assert.equal(f.session().evolveChecked, false);
    assert.equal(f.session().offset, 0);
    f.expectNoSignals();
    f.summary(1, project, 2);
    f.collect(900);
    assert.equal(f.session().evolveExcluded, true);
    f.expectNoSignals();
  });
}

test('W1R4-33 旧版 v2 否定缓存不得覆盖本轮明确的提炼项目', (t) => {
  const f = fixture(t);
  f.write();
  writeFileSync(f.statePath, JSON.stringify({ version: 2, sessions: { [id(1)]: { evolveChecked: true, evolveExcluded: false } } }));
  f.summary(1, project);
  f.collect(5);
  assert.equal(f.session().evolveExcluded, true);
  f.expectNoSignals();
});

for (const [label, parent, sender] of [['直接摘要', 0, 0], ['四跳父摘要', 4, 0], ['首条 sender', 0, 2]]) {
  test('W1R4-34 ' + label + '在窗口外补齐，正式线索和提案共用项目归属', (t) => {
    const f = fixture(t);
    f.write(1, { sender });
    f.hold();
    for (let i = 1; i <= parent; i++) f.summary(i, '', i + 1);
    f.summary(sender || parent + 1, other, 0, f.ws);
    assert.equal(f.collect(90000).heldSignals, 0);
    assert.equal(f.collect(90500).inserted, 0);
    f.expectProject();
  });
}

test('W1R4-34 原命令目录只作推断，归属确认后按摘要工作区转正', (t) => {
  const f = fixture(t);
  f.write(1, { cwd: join(f.ws, 'subdir') });
  f.hold();
  f.summary(1, other, 0, f.ws);
  f.collect(90000);
  f.expectProject();
});

test('W1R4-34 项目先于工作区到达，暂不发全局提案，工作区补齐后仅提案一次', (t) => {
  const f = fixture(t);
  f.write();
  f.hold();
  f.summary(1, other);
  const first = f.collect(90000);
  assert.ok(first.heldSignals > 0);
  assert.equal(first.fallbackProposals.created, 0);
  f.summary(1, other, 0, f.ws);
  assert.equal(f.collect(90500).heldSignals, 0);
  f.collect(91000);
  f.expectProject();
});

for (const [label, sender, parent] of [['未超时', 0, 0], ['通过 sender 找到项目', 2, 0], ['异项目父级', 0, 2]]) {
  test('W1R4-34 ' + label + '跨窗后分两次补齐项目与工作区，不提升全局或误挂其他项目', (t) => {
    const f = fixture(t);
    f.write(1, { sender });
    f.collect(5);
    if (parent) f.summary(parent, 'different', 0, join(f.ws, 'elsewhere'));
    f.summary(sender || 1, other, parent);
    f.collect(90000);
    f.expectNoSignals();
    f.summary(sender || 1, other, parent, f.ws);
    f.collect(90500);
    f.expectProject();
  });
}

test('W1R4-34 暂存后 sender 上游仅补齐项目，工作区再到时仍能转正', (t) => {
  const f = fixture(t);
  f.write(1, { sender: 2 });
  f.hold();
  f.summary(2, other);
  assert.equal(f.collect(90000).heldSignals, 2);
  f.summary(2, other, 0, f.ws);
  assert.equal(f.collect(90500).heldSignals, 0);
  f.expectProject();
});

test('W1R4-34 按 sender 补齐的工作区跨待判批次仍可解析', (t) => {
  const f = fixture(t);
  f.write(1, { sender: 2, failures: 500 });
  f.hold(501);
  f.summary(2, other, 0, f.ws);
  assert.equal(f.collect(90000).heldSignals, 1);
  assert.equal(f.collect(90500).heldSignals, 0);
  const rows = f.signals();
  assert.equal(rows.length, 501);
  assert.deepEqual([...new Set(rows.map((row) => row[1]))], [workspaceHash(f.ws)]);
  assert.deepEqual(f.proposals().map((p) => [p.targetKind, p.workspaceHash]), [['memory_private', workspaceHash(f.ws)]]);
});

for (const broken of [false, true]) {
  test('W1R4-35 ' + (broken ? '配置修好' : '摘要补齐') + '后跨窗补采未读会话，仅采一次', (t) => {
    const f = fixture(t);
    f.write();
    const cfg = readFileSync(f.config);
    if (broken) {
      f.summary(1, other, 0, f.ws);
      writeFileSync(f.config, '{broken');
    }
    f.collect(5);
    f.collect(305);
    assert.equal(f.session().offset, 0);
    f.expectNoSignals();
    writeFileSync(f.config, cfg);
    f.summary(1, other, 0, f.ws);
    assert.equal(f.collect(90000).scannedSessions, 1);
    assert.equal(f.collect(90500).scannedSessions, 0);
    f.expectProject();
  });
}

test('W1R4-35 未决复查有独立批次，长期未判不会饿死后项，也不占活跃名额', (t) => {
  const f = fixture(t);
  f.write(1);
  f.write(2);
  f.collect(5);
  f.write(3, { mtime: Date.now() + 89000000 });
  f.summary(2, other, 0, f.ws);
  f.summary(3, project);
  f.collect(90000, 1);
  assert.equal(f.session(3).evolveExcluded, true);
  assert.equal(f.session(1).evolvePending.checks, 2);
  assert.equal(f.session(2).evolvePending.checks, 1);
  f.collect(90500, 1);
  f.expectProject();
});

test('W1R4-35 停机超过七天，待复查的第二批不能被普通会话缓存过期清掉', (t) => {
  const f = fixture(t);
  f.write(1);
  f.write(2);
  f.collect(5);
  f.summary(1, project);
  f.summary(2, other, 0, f.ws);
  f.collect(700000, 1);
  f.collect(700500, 1);
  f.expectProject();
});

test('W1R4-35 复查时日志目录已换成联接，不沿联接读入外部记录', (t) => {
  const f = fixture(t);
  f.write();
  f.collect(5);
  f.linkLogs(1);
  f.summary(1, other, 0, f.ws);
  f.collect(305);
  f.collect(90000);
  f.expectNoSignals();
  assert.equal(f.session().offset, 0);
});

test('W1R4-35 暂时不可用的日志不能持续占用唯一的复查名额', (t) => {
  const f = fixture(t);
  f.write(1);
  f.write(2);
  f.collect(5);
  f.linkLogs(1);
  f.summary(2, other, 0, f.ws);
  f.collect(90000, 1);
  f.collect(90500, 1);
  f.expectProject();
});

test('W1R4-36 已命中项目仍以同号失败为准，异号部分失败不影响复用', () => {
  const read = (extra) => interpretReadProjects({ ok: true, json: { projects: [{ id: project }], ...extra } }, project).state;
  assert.deepEqual([
    read({ failedIds: [project] }), read({ errorMessages: { [project]: '读取失败' } }),
    read({ errorMessages: [{ key: project, value: '读取失败' }] }), read({ failedIds: project }),
    read({ failedIds: [other], errorMessages: { [other]: '读取失败' } })
  ], ['failed', 'failed', 'failed', 'failed', 'found']);
});

test('W1R4-36 命中项目但失败字段缺编号时不能按异号复用', () => {
  const read = (extra) => interpretReadProjects({ ok: true, json: { projects: [{ id: project }], ...extra } }, project).state;
  assert.deepEqual([
    read({ failedIds: [''] }), read({ errorMessages: [{ value: '失败' }] }),
    read({ errorMessages: ['失败'] }), read({ errorMessages: '失败' })
  ], ['failed', 'failed', 'failed', 'failed']);
});
