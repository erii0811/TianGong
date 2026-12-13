import './helpers/isolate-tiangong-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getMemoryIndexPath, getWorkspaceMetaPath, readMemoryIndex, rebuildMemoryIndex, recordWorkspaceMeta } from '../src/core/evolution-store.mjs';
import { readMemoryIndexForHook } from '../src/modules/quota-guard/memory-delivery.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-index-path-'));
  const dataDir = join(root, 'data');
  const outside = join(root, 'outside');
  const workspaceRoot = join(root, 'workspace');
  for (const dir of [dataDir, outside, workspaceRoot]) mkdirSync(dir);
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const hash = workspaceHash(workspaceRoot);
  return { dataDir, outside, workspaceRoot, hash, file: getMemoryIndexPath(hash, dataDir) };
}

for (const part of ['projects', 'workspace']) {
  test('送达索引重建不穿过联接写入外部目录 ' + part, (t) => {
    const { dataDir, hash, outside } = fixture(t);
    let dir = join(dataDir, 'projects');
    if (part === 'workspace') {
      mkdirSync(dir);
      dir = join(dir, hash);
    }
    symlinkSync(outside, dir, 'junction');
    rebuildMemoryIndex(hash, { dataDir });
    assert.deepEqual(readdirSync(outside), []);
  });
}

for (const read of [readMemoryIndex, readMemoryIndexForHook]) {
  test(read.name + ' 缓存命中仍须排除硬链接', (t) => {
    const { dataDir, hash, file, outside } = fixture(t);
    rebuildMemoryIndex(hash, { dataDir });
    assert.ok(read(hash, { dataDir }));
    linkSync(file, join(outside, 'copy.json'));
    assert.equal(read(hash, { dataDir }), null);
  });
}

test('不能拆开用户手工链接的索引与工作区元数据', (t) => {
  const { dataDir, hash, file, outside, workspaceRoot } = fixture(t);
  assert.ok(recordWorkspaceMeta(hash, { dataDir, workspaceRoot }));
  const meta = getWorkspaceMetaPath(hash, dataDir, { workspaceRoot });
  assert.ok(existsSync(meta));
  rebuildMemoryIndex(hash, { dataDir });
  linkSync(meta, join(outside, 'meta.json'));
  linkSync(file, join(outside, 'index.json'));
  const before = readFileSync(meta);
  writeFileSync(file, '保留原件');
  const ok = recordWorkspaceMeta(hash, { dataDir, workspaceRoot, name: '修改名称' });
  rebuildMemoryIndex(hash, { dataDir });
  assert.equal(readFileSync(file, 'utf8'), '保留原件');
  assert.equal(ok, false);
  assert.deepEqual(readFileSync(meta), before);
});
