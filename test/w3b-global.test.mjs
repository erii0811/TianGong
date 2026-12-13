import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanGlobalEvolution, scanWorkspaceEvolution } from '../src/core/evolution-scan.mjs';
import { insertFrictionSignals, openEvolutionDb } from '../src/core/evolution-store.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

test('全局扫描独立审阅项目内外的偏好与工具链，不重复已归因和已做全局判断的证据', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-global-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.now();
  const opts = { dataDir: join(dir, 'data'), appDataDir: join(dir, 'ag'), now, evidenceLimit: 2 };
  const ws = workspaceHash(dir);
  const other = 'c'.repeat(16);
  const sensitive = 'Sample' + 'Only' + '4829';
  const cases = [
    [ws, 'user_feedback', 'missing_conclusion'], [other, 'user_feedback', 'missing_conclusion'],
    ['', 'user_feedback', 'missing_conclusion'], [ws, 'cmd_fail', 'pwsh_parser_error'],
    [other, 'cmd_fail', 'unknown_cli_option'], [ws, 'cmd_fail', 'build_error'],
    [ws, 'memory_intent', '记一下'], ['', 'cmd_fail', 'test_failure'],
    [other, 'user_feedback', 'already_attributed'], [ws, 'repeat_file_edit', 'edit'],
    [other, 'user_feedback', 'expired'], [ws, 'user_feedback', 'future']
  ];
  insertFrictionSignals(cases.map(([workspaceHash, signalType, category], i) => ({
    workspaceHash, signalType, uid: 'global-' + i, conversationId: 'c-' + i, fingerprint: 'fp-' + i,
    ts: now - (i === 10 ? 8 * 86400000 : i === 11 ? -1 : 100 - i),
    payload: { category, command: 'node --unknown', quote: 'mysql -p' + sensitive }
  })), opts);
  const db = openEvolutionDb(opts);
  try {
    db.exec("UPDATE friction_signals SET processed=1 WHERE uid='global-1'; UPDATE friction_signals SET processed=2 WHERE uid='global-8'");
    const report = scanGlobalEvolution(opts);
    assert.equal(report.totals.pendingSignals, 6);
    assert.equal(report.workspaceCount, 2);
    assert.equal(report.noWorkspace, 1);
    assert.equal(report.review, null);
    assert.ok(!JSON.stringify(report).includes(sensitive));
    const cluster = report.clusters.find(c => c.type === 'user_feedback');
    assert.equal(cluster.signalIds.length, 3);
    assert.equal(cluster.noWorkspace, 1);
    assert.equal(report.evidenceByCluster[cluster.key].items.length, 2);
    const local = scanWorkspaceEvolution({ ...opts, workspaceRoot: dir });
    assert.equal(local.clusters.find(c => c.key === cluster.key).signalIds.length, 1);
    const run = db.prepare("INSERT INTO evolve_runs(started_ms,status,kind) VALUES (?, 'completed','global')").run(now);
    db.prepare("INSERT INTO evolve_decisions(run_id,topic_key,verdict,evidence_json,created_ms) VALUES (?,?, 'discarded',?,?)")
      .run(run.lastInsertRowid, cluster.key, JSON.stringify({ topic: { signalIds: cluster.signalIds } }), now);
    const next = scanGlobalEvolution(opts);
    assert.equal(next.totals.windowSignals, 3);
    assert.ok(!next.clusters.some(c => c.key === cluster.key));
    assert.equal(db.prepare("SELECT processed FROM friction_signals WHERE uid='global-0'").get().processed, 0);
  } finally { db.close(); }
});
