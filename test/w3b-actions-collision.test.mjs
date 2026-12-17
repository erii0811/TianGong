import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { materializeMemoryFile } from '../src/core/memory-service.mjs';
import { listMemoryRevisions, listProjectMemories } from '../src/core/evolution-store.mjs';

for (const mode of ['createOnly', 'evolve_report']) {
  test('只新增时不能覆盖同名现存记忆，普通面板仍可编辑 ' + mode, t => {
    const dataDir = mkdtempSync(join(tmpdir(), 'tg-create-only-'));
    t.after(() => rmSync(dataDir, { recursive: true, force: true }));
    const ctx = { dataDir };
    const first = { title: '测试约定', scope: 'global', guidance: '导入后手动保存的内容' };
    const created = materializeMemoryFile(null, { actor: 'panel', upsert: first }, ctx);
    assert.ok(created.ok);
    const original = readFileSync(created.filePath);
    const upsert = { ...first, guidance: '报告里的另一份内容' };
    if (mode === 'evolve_report') upsert.sourceEvidence = { source: mode };
    const res = materializeMemoryFile(null, { upsert, createOnly: mode === 'createOnly' }, ctx);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'CONFLICT');
    assert.equal(listMemoryRevisions(created.id, ctx).length, 1);
    assert.equal(listProjectMemories(ctx)[0].guidance, first.guidance);
    assert.deepEqual(readFileSync(created.filePath), original);
    const edit = materializeMemoryFile(null, { actor: 'panel', upsert: { ...first, guidance: '新内容' } }, ctx);
    assert.ok(edit.ok && edit.updated);
  });
}
