import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import {
  mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { readEvents } from '../src/core/events.mjs';
import {
  acquireExclusiveLock, applyExternalImportOps, getMemoryIndexPath, insertMemoryRowInTx, listExternalMemoryRows,
  listProjectMemories, rebuildMemoryIndex, releaseExclusiveLock, withEvolutionWriteTransaction
} from '../src/core/evolution-store.mjs';
import {
  getExternalImportStatePath, getExternalSourceStatus, linkExternalProject, setExternalSourceEnabled, syncExternalSource
} from '../src/core/external-sources.mjs';
import { getMemories } from '../src/core/memory-service.mjs';
import { listHostCacheEntries } from '../src/core/secret-maintenance.mjs';
import { getStateKey, getStatePath } from '../src/core/state.mjs';
import { resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { spyFsPaths } from './helpers/fs-spy.mjs';

const title = '合成部署约定';
const other = '合成检查清单';
const day = 86400000;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-r6-ext-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const ws = join(root, 'demo');
  const cfg = join(root, 'source');
  const projects = join(cfg, 'projects');
  const dir = join(projects, 'example', 'memory');
  const appDataDir = join(root, 'app');
  const agConfigRoot = join(root, 'config');
  for (const p of [dataDir, ws, dir, appDataDir, agConfigRoot]) mkdirSync(p, { recursive: true });
  writeFileSync(join(dataDir, 'settings.json'), '{"modules":{"devServers":{"autoEnableCdp":false}}}');
  const opts = { dataDir, workspaceRoots: [ws], adapterOpts: { claudeConfigDir: cfg } };
  const hash = workspaceHash(ws);
  const index = getMemoryIndexPath(hash, dataDir);
  const state = getExternalImportStatePath('claude', opts);
  const file = join(dir, 'one.md');
  const start = Date.now();
  const sync = (n = 0) => syncExternalSource('claude', { ...opts, now: start + n * day });
  const rows = () => listProjectMemories({ dataDir, sourceType: 'external' }).sort((a, b) => a.id - b.id);
  const hook = (id, event = 'PreInvocation', extra = {}, workspace = ws) => dispatchHookEvent(event, {
    conversationId: id, rootConversationId: id, workspacePaths: [workspace], invocationNum: 0,
    initialNumSteps: 1, lastUserInput: '开始', ...extra
  }, { dataDir, appDataDir, agConfigRoot, perfNow: () => 0 });
  const delivered = (id, workspace) => JSON.stringify(hook(id, undefined, {}, workspace));
  const errors = () => readEvents({ dataDir }).filter(e => e.rule === 'claude_read_failed');
  writeFileSync(file, '# ' + title + '\n\n变更前先验证。\n');
  assert.equal(linkExternalProject('claude', 'example', ws, opts).ok, true);
  assert.equal(setExternalSourceEnabled('claude', true, opts).ok, true);
  assert.equal(sync().counts.imported, 1);
  assert.ok(delivered('before').includes(title));
  return { root, ws, cfg, projects, dir, file, start, state, hash, index, opts, sync, rows, hook, delivered, errors };
}

function holdIndex(f) {
  return spyFsPaths([f.index], {
    throwFor: fn => fn === 'renameSync' ? Object.assign(new Error('只读'), { code: 'EROFS' }) : null
  });
}

for (const mode of ['单行', '旧版重复行']) {
  test('W1R5-08 来源删除后索引写入连续失败，' + mode + '立即失效，同工作区其他记忆保留', t => {
    const f = fixture(t);
    writeFileSync(join(f.dir, 'two.md'), '# ' + other + '\n\n保留来源。\n');
    assert.equal(f.sync().counts.imported, 1);
    const [first] = f.rows();
    if (mode === '旧版重复行') {
      const res = withEvolutionWriteTransaction(db => insertMemoryRowInTx(db, {
        ...first, title: title + '旧副本', contentHash: 'old'
      }), f.opts);
      assert.equal(res.skipped, false);
      rebuildMemoryIndex(f.hash, f.opts);
      assert.ok(f.delivered('duplicate').includes('旧副本'));
    }
    const ids = f.rows().filter(r => r.title.startsWith(title)).map(r => r.id);
    const oldIndex = readFileSync(f.index);
    unlinkSync(f.file);
    const lock = holdIndex(f);
    try {
      for (const n of [1, 2]) {
        assert.equal(f.sync(n).reason, 'index_pending');
        assert.deepEqual(readFileSync(f.index), oldIndex);
        assert.deepEqual(getMemories({ ids }, f.opts).missing, ids);
        const text = f.delivered('pending-' + n);
        assert.ok(text.includes(other));
        assert.ok(!text.includes(title));
      }
    } finally {
      lock.restore();
    }
    assert.equal(f.sync(3).ok, true);
    assert.ok(!f.delivered('repaired').includes(title));
    writeFileSync(f.file, '# ' + title + '\n\n恢复后复核。\n');
    assert.equal(f.sync(4).ok, true);
    assert.ok(f.delivered('restored').includes(title));
  });
}

test('W1R5-08 已排队的外部提醒在来源删除且旧索引被占用时也停止，保留本地提醒', t => {
  const f = fixture(t);
  const old = JSON.parse(readFileSync(f.index));
  Object.assign(old.entries[0], { tier: 'T2', commands: ['npm run release'] });
  old.entries.push({
    id: 777, title: other, sourceType: 'native', tier: 'T2', scope: 'project_private',
    memoryType: 'project', guidance: '本地检查流程。', commands: ['npm run release']
  });
  writeFileSync(f.index, JSON.stringify(old));
  const id = 'queued';
  f.hook(id, 'PreToolUse', { toolCall: { name: 'run_command', args: { CommandLine: 'npm run release' } } });
  const pending = () => getStateKey(id + '::memoryDelivery', f.opts).pending;
  assert.equal(pending().length, 2);
  assert.equal(pending().filter(p => p.external && p.text.includes(title)).length, 1);
  unlinkSync(f.file);
  const lock = holdIndex(f);
  try {
    assert.equal(f.sync(1).reason, 'index_pending');
    const text = JSON.stringify(f.hook(id, 'PreInvocation', { invocationNum: 2 }));
    assert.ok(text.includes(other));
    assert.ok(!text.includes(title));
    assert.ok(!text.includes('#' + old.entries[0].id + ' ['));
    assert.equal(pending().length, 0);
  } finally {
    lock.restore();
  }
});

test('W1R5-08 外部排队核对来源版本，原条目可送，旧格式和同号恢复都不能误投旧正文', t => {
  const f = fixture(t);
  const index = JSON.parse(readFileSync(f.index));
  const entry = index.entries[0];
  Object.assign(entry, { tier: 'T2', commands: ['npm run release'] });
  writeFileSync(f.index, JSON.stringify(index));
  const deliver = id => JSON.stringify(f.hook(id, 'PreInvocation', { invocationNum: 2 }));
  for (const id of ['same', 'legacy', 'replacement']) {
    f.hook(id, 'PreToolUse', { toolCall: { name: 'run_command', args: { CommandLine: 'npm run release' } } });
    assert.equal(getStateKey(id + '::memoryDelivery', f.opts).pending.length, 1);
  }
  assert.ok(deliver('same').includes(title));
  const key = 'legacy::memoryDelivery';
  const file = getStatePath(f.opts.dataDir, key);
  const legacy = JSON.parse(readFileSync(file));
  delete legacy.keys[key].pending[0].externalVersion;
  writeFileSync(file, JSON.stringify(legacy));
  const unverified = deliver('legacy');
  unlinkSync(f.file);
  assert.equal(f.sync(1).ok, true);
  writeFileSync(f.file, '# ' + other + '\n\n恢复后的新正文。\n');
  assert.equal(f.sync(2).ok, true);
  assert.equal(f.rows()[0].id, entry.id);
  assert.ok(f.delivered('current').includes(other));
  assert.deepEqual([unverified.includes(title), deliver('replacement').includes(title)], [false, false]);
});

test('W1R5-08 纯本地索引不读外部送达许可', t => {
  const f = fixture(t);
  const index = JSON.parse(readFileSync(f.index));
  index.entries = [{ id: 999, sourceType: 'native', title: other, tier: 'T1', scope: 'project_private' }];
  writeFileSync(f.index, JSON.stringify(index));
  const path = join(dirname(f.index), 'external-delivery.json');
  const io = spyFsPaths([path, path + '.paused']);
  try {
    assert.ok(f.delivered('native').includes(other));
  } finally {
    io.restore();
  }
  assert.equal(io.calls.length, 0);
});

test('W1R5-08 重新关联时旧工作区索引被占用，旧处立即停送，释放后自动补建', t => {
  const f = fixture(t);
  const next = join(f.root, 'next');
  mkdirSync(next);
  assert.equal(linkExternalProject('claude', 'example', next, f.opts).ok, true);
  const lock = holdIndex(f);
  try {
    assert.equal(f.sync(1).reason, 'index_pending');
    assert.ok(!f.delivered('moved').includes(title));
    assert.ok(f.delivered('new-workspace', next).includes(title));
    assert.equal(f.sync(2).reason, 'index_pending');
  } finally {
    lock.restore();
  }
  assert.equal(f.sync(3).ok, true);
  assert.deepEqual(JSON.parse(readFileSync(f.index)).entries, []);
});

test('W1R5-08 关闭后索引写入失败，配置随后损坏也不能恢复已暂停的来源', t => {
  const f = fixture(t);
  const lock = holdIndex(f);
  try {
    assert.equal(setExternalSourceEnabled('claude', false, f.opts).reason, 'index_pending');
    writeFileSync(join(resolveTiangongHomeForData(f.opts), 'config.json'), '{');
    assert.equal(f.sync(1).reason, 'config_unreadable');
    assert.ok(!f.delivered('broken-config').includes(title));
  } finally {
    lock.restore();
  }
});

test('W1R5-08 许可缺失或损坏时不复用旧许可，正常维护从库重建', t => {
  const f = fixture(t);
  const path = join(dirname(f.index), 'external-delivery.json');
  rmSync(path, { force: true });
  assert.ok(!f.delivered('missing').includes(title));
  assert.equal(f.sync(1).ok, true);
  assert.ok(f.delivered('repaired').includes(title));
  writeFileSync(path, '[1,"bad"]');
  assert.ok(!f.delivered('broken').includes(title));
  assert.equal(f.sync(2).ok, true);
  assert.ok(f.delivered('repaired-again').includes(title));
});

test('W1R5-08 许可也被占用时独立停送，持有旧快照的写者不可恢复已撤销编号', t => {
  const f = fixture(t);
  const path = join(dirname(f.index), 'external-delivery.json');
  const opts = { ...f.opts, importer: 'claude' };
  const prior = listExternalMemoryRows(opts);
  unlinkSync(f.file);
  const lock = spyFsPaths([f.index, path], {
    throwFor: fn => fn === 'renameSync' ? Object.assign(new Error('占用'), { code: 'EROFS' }) : null
  });
  try {
    assert.equal(f.sync(1).reason, 'index_pending');
    assert.equal(f.rows()[0].externalState, 'deleted');
    assert.ok(!f.delivered('double-locked').includes(title));
    const scans = listHostCacheEntries(f.opts.dataDir).filter(e => e.file === path || e.file === path + '.paused');
    assert.equal(scans.length, 2);
    assert.ok(scans.every(e => e.readOnly));
  } finally {
    lock.restore();
  }
  const stale = applyExternalImportOps([{ op: 'state', state: 'active', ids: [f.rows()[0].id] }], {
    ...opts, expectedRevision: prior.revision
  });
  assert.equal(stale.reason, 'source_changed');
  assert.equal(f.sync(2).ok, true);
  assert.equal(f.rows()[0].externalState, 'deleted');
  assert.deepEqual(JSON.parse(readFileSync(f.index)).entries, []);
});

test('W1R5-09 目录错误交替只记录各一次，独占锁期间未提交的错误不冒充已保存', t => {
  const f = fixture(t);
  let code = 'EBUSY';
  const io = spyFsPaths([f.dir], {
    throwFor: (fn, p) => fn === 'readdirSync' && resolve(p) === resolve(f.dir)
      ? Object.assign(new Error('读取失败'), { code }) : null
  });
  try {
    const lock = acquireExclusiveLock(f.opts);
    assert.equal(lock.acquired, true);
    try {
      assert.equal(f.sync().ok, false);
      assert.equal(f.errors().length, 0);
    } finally {
      releaseExclusiveLock(lock);
    }
    f.sync(1);
    code = 'EACCES';
    f.sync(2);
    code = 'EBUSY';
    f.sync(8);
    assert.equal(f.errors().length, 2);
    assert.equal(f.rows()[0].externalState, 'unreachable');
  } finally {
    io.restore();
  }
});

for (const scope of ['根目录', '项目目录']) {
  test('W1R5-09 ' + scope + '首败及错误去重不依赖明细缓存，第七天到期，索引占用也停送，恢复重计', t => {
    const f = fixture(t);
    renameSync(f.state, f.state + '.saved');
    mkdirSync(f.state);
    const target = scope === '根目录' ? f.projects : f.dir;
    const busy = () => spyFsPaths([target], {
      throwFor: (fn, p) => fn === 'readdirSync' && resolve(p) === resolve(target)
        ? Object.assign(new Error('占用'), { code: 'EBUSY' }) : null
    });
    const io = busy();
    try {
      for (const n of [1, 4, 7]) {
        assert.equal(f.sync(n).ok, false);
        assert.ok(f.delivered('before-limit-' + n).includes(title));
      }
      const lock = holdIndex(f);
      try {
        for (const n of [8, 12]) {
          assert.equal(f.sync(n).ok, false);
          assert.equal(f.rows()[0].externalState, 'unreachable');
          assert.ok(!f.delivered('expired-' + n).includes(title));
        }
      } finally {
        lock.restore();
      }
      assert.equal(f.errors().length, 1);
      const status = getExternalSourceStatus('claude', f.opts);
      assert.equal(status.readFailure[0].since, f.start + day);
      assert.equal(status.readFailure[0].stopped, true);
      f.sync(13);
      assert.deepEqual(JSON.parse(readFileSync(f.index)).entries, []);
    } finally {
      io.restore();
    }
    rmdirSync(f.state);
    assert.equal(f.sync(14).ok, true);
    assert.equal(getExternalSourceStatus('claude', f.opts).readFailure, null);
    assert.ok(f.delivered('online').includes(title));
    const again = busy();
    try {
      f.sync(15);
      assert.equal(f.errors().length, 2);
      assert.ok(f.delivered('new-failure').includes(title));
    } finally {
      again.restore();
    }
  });
}
