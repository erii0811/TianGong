import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { claudeProjectKeyOfMemoryPath, encodeClaudeProjectPath, matchClaudeProjectKey } from '../src/core/claude-source.mjs';
import { applyInboxProposalDecision } from '../src/core/evolution-engine.mjs';
import {
  acquireExclusiveLock, getMemoryIndexPath, listInboxProposals, listProjectMemories, readMemoryIndex,
  rebuildMemoryIndex, recordWorkspaceMeta, releaseExclusiveLock, searchMemories, upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { readEvents } from '../src/core/events.mjs';
import {
  getExternalImportStatePath, readExternalImportState, setExternalSourceEnabled, syncExternalSource
} from '../src/core/external-sources.mjs';
import { createFallbackMemoryProposals, extractTranscriptFrictionSignals } from '../src/core/friction-collector.mjs';
import { getStateKey } from '../src/core/state.mjs';
import { resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { spyFsPaths } from './helpers/fs-spy.mjs';

const title = '合成外部发布规则';
const doc = '---\nname: ' + title + '\nmetadata:\n  type: project\n---\n\n发布前完成验证。\n';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-r3-import-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const ws = join(root, 'demo');
  const cfg = join(root, 'source');
  const home = resolveTiangongHomeForData(dataDir);
  const dir = join(cfg, 'projects', encodeClaudeProjectPath(ws), 'memory');
  const appDataDir = join(root, 'app');
  const agConfigRoot = join(root, 'config');
  for (const p of [dataDir, ws, dir, appDataDir, agConfigRoot]) mkdirSync(p, { recursive: true });
  writeFileSync(join(dataDir, 'settings.json'), '{"modules":{"devServers":{"autoEnableCdp":false}}}');
  const opts = { dataDir, workspaceRoots: [ws], adapterOpts: { claudeConfigDir: cfg } };
  const hash = workspaceHash(ws);
  const state = getExternalImportStatePath('claude', opts);
  const file = join(dir, 'zz-last.md');
  const sync = () => syncExternalSource('claude', opts);
  const rows = () => listProjectMemories({ dataDir });
  const hook = (id, event = 'PreInvocation', extra = {}) => dispatchHookEvent(event, {
    conversationId: id, rootConversationId: id, workspacePaths: [ws], invocationNum: 0,
    initialNumSteps: 1, lastUserInput: '开始', ...extra
  }, { dataDir, appDataDir, agConfigRoot, perfNow: () => 0 });
  const delivered = (id) => JSON.stringify(hook(id)).includes(title);
  const index = getMemoryIndexPath(hash, dataDir);
  writeFileSync(file, doc);
  assert.equal(setExternalSourceEnabled('claude', true, opts).ok, true);
  assert.equal(sync().counts.imported, 1);
  assert.equal(delivered('before'), true);
  return { dataDir, cfg, dir, file, home, hash, state, opts, sync, rows, hook, delivered, index };
}

for (const [kind, damage] of [
  ['缺失', unlinkSync],
  ['损坏', (p) => writeFileSync(p, '{')],
  ['超限', (p) => writeFileSync(p, Buffer.alloc(4 * 1024 * 1024 + 1))],
  ['标记失真', (p) => writeFileSync(p, '{"version":2,"hasImported":false}')]
]) {
  test('W1R3-13 导入缓存' + kind + '时关闭仍暂停库、检索与钩子，维护不再读源', (t) => {
    const f = fixture(t);
    damage(f.state);
    const spy = spyFsPaths([f.cfg]);
    try {
      assert.equal(setExternalSourceEnabled('claude', false, f.opts).ok, true);
      assert.equal(f.delivered('after'), false);
      assert.equal(f.rows()[0].externalState, 'paused');
      assert.equal(readMemoryIndex(f.hash, f.opts).entries.length, 0);
      assert.equal(searchMemories({ dataDir: f.dataDir, workspaceHash: f.hash, query: title }).items.length, 0);
      assert.equal(f.sync().reason, 'disabled');
      assert.equal(f.delivered('maintained'), false);
    } finally {
      spy.restore();
    }
    assert.equal(spy.calls.length, 0);
  });
}

test('W1R3-13 卸载时丢失导入缓存也停止送达', (t) => {
  const f = fixture(t);
  unlinkSync(f.state);
  renameSync(f.cfg, f.cfg + '-moved');
  assert.equal(f.sync().reason, 'missing');
  assert.equal(f.rows()[0].externalState, 'paused');
  assert.equal(f.delivered('removed'), false);
});

test('W1R3-13 独占锁期间开关已关，旧索引立即失效，释放后按库重试', (t) => {
  const f = fixture(t);
  unlinkSync(f.state);
  const lock = acquireExclusiveLock(f.opts);
  assert.equal(lock.acquired, true);
  try {
    const result = setExternalSourceEnabled('claude', false, f.opts);
    assert.equal(f.delivered('locked'), false);
    assert.equal(result.enabled, false);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'exclusive_lock');
    assert.equal(f.rows()[0].externalState, 'active');
  } finally {
    releaseExclusiveLock(lock);
  }
  assert.equal(f.sync().reason, 'disabled');
  assert.equal(f.rows()[0].externalState, 'paused');
  assert.equal(readMemoryIndex(f.hash, f.opts).entries.length, 0);
});

test('W1R3-13 索引写入失败须如实报告，恢复可写后下轮维护补建', (t) => {
  const f = fixture(t);
  const spy = spyFsPaths([f.index], {
    throwFor: (fn) => fn === 'renameSync' ? Object.assign(new Error('只读'), { code: 'EROFS' }) : null
  });
  let off;
  try {
    off = setExternalSourceEnabled('claude', false, f.opts);
  } finally {
    spy.restore();
  }
  assert.equal(f.rows()[0].externalState, 'paused');
  assert.equal(readMemoryIndex(f.hash, f.opts).entries.length, 1);
  assert.equal(off.ok, false);
  assert.equal(f.delivered('old-index'), false);
  assert.equal(f.sync().ok, true);
  assert.equal(readMemoryIndex(f.hash, f.opts).entries.length, 0);
});

test('W1R3-13 缓存命中仍核验开关，配置损坏保持送达且钩子不备份，关闭只过滤外部', (t) => {
  const f = fixture(t);
  const config = join(f.home, 'config.json');
  const index = JSON.parse(readFileSync(f.index));
  index.entries.push({ id: 789, title: '合成本地提醒', sourceType: 'native', scope: 'project_private', tier: 'T1' });
  writeFileSync(f.index, JSON.stringify(index));
  writeFileSync(config, '{');
  assert.equal(f.delivered('broken-config'), true);
  assert.equal(existsSync(join(f.home, 'state', 'config-backup.json')), false);
  writeFileSync(config, '\ufeff{"imports":{"claude":{"enabled":false}}}');
  const after = JSON.stringify(f.hook('disabled-config'));
  assert.match(after, /合成本地提醒/);
  assert.equal(after.includes(title), false);
  writeFileSync(config, '{"imports":{"claude":{"enabled":true}}}');
  assert.equal(f.delivered('on-again'), true);
});

test('W1R3-13 关闭时丢弃先前在队列中的外部命令提醒，保留本地提醒', (t) => {
  const f = fixture(t);
  // 关闭来源会从库重建索引。只手填索引的条目届时已不存在，不能证明真实本地记忆仍可投递。
  const local = upsertProjectMemory({
    workspaceHash: f.hash, scope: 'project_private', sourceType: 'native',
    memoryType: 'project', title: '本地验证', guidance: '核对本地构建结果', tier: 'T2',
    triggers: [{ kind: 'command', value: 'npm run release' }]
  }, f.opts);
  assert.ok(local.id > 0);
  rebuildMemoryIndex(f.hash, f.opts);
  const index = JSON.parse(readFileSync(f.index));
  Object.assign(index.entries.find(e => e.sourceType === 'external'), { tier: 'T2', commands: ['npm run release'] });
  writeFileSync(f.index, JSON.stringify(index));
  const id = 'pending';
  assert.equal(f.hook(id, 'PreToolUse', {
    toolCall: { name: 'run_command', args: { CommandLine: 'npm run release' } }
  }).decision, 'allow');
  const queued = () => getStateKey(id + '::memoryDelivery', f.opts).pending;
  assert.equal(queued().length, 2);
  assert.equal(setExternalSourceEnabled('claude', false, f.opts).ok, true);
  assert.deepEqual(readMemoryIndex(f.hash, f.opts).entries.map(e => e.id), [local.id]);
  const out = JSON.stringify(f.hook(id, 'PreInvocation', { invocationNum: 2 }));
  assert.match(out, /本地验证/);
  assert.match(out, /核对本地构建结果/);
  assert.equal(out.includes(title), false);
  assert.deepEqual(queued(), []);
});

test('W1R3-14 文件超千分页期间保留尾部送达与缓存，尾页修改、真删除可见', (t) => {
  const f = fixture(t);
  for (let i = 0; i < 1000; i++) writeFileSync(join(f.dir, 'a-' + i + '.md'), '');
  const first = f.sync().counts;
  assert.equal(first.files, 1000);
  assert.equal(first.read, 200);
  assert.equal(first.deleted, 0);
  assert.equal(f.rows()[0].externalState, 'active');
  assert.equal(f.delivered('tail'), true);
  assert.equal(readEvents(f.opts).some((e) => e.rule === 'claude_source_deleted'), false);
  assert.equal(Object.values(readExternalImportState('claude', f.opts).files).find((e) => e.path === f.file).status, 'imported');
  writeFileSync(f.file, doc + '增加验收。\n');
  assert.equal(f.sync().counts.updated, 1);
  unlinkSync(f.file);
  assert.equal(f.sync().counts.deleted, 1);
  assert.equal(f.delivered('removed-tail'), false);
});

test('W1R3-14 项目超两千时翻页，保留未访问项目与状态，下一页同步修改', (t) => {
  const f = fixture(t);
  for (let i = 0; i < 2000; i++) mkdirSync(join(f.cfg, 'projects', '!000-' + i, 'memory'), { recursive: true });
  assert.equal(f.sync().counts.deleted, 0);
  assert.equal(f.delivered('last-project'), true);
  writeFileSync(f.file, doc + '新增检查点。\n');
  assert.equal(f.sync().counts.updated, 1);
  assert.equal(f.rows()[0].externalState, 'active');
  assert.equal(f.sync().counts.deleted, 0);
});

test('W1R3-14 独占锁跳过删除时不发假日志、不推进状态', (t) => {
  const f = fixture(t);
  unlinkSync(f.file);
  const lock = acquireExclusiveLock(f.opts);
  assert.equal(lock.acquired, true);
  try {
    assert.equal(f.sync().reason, 'exclusive_lock');
    assert.equal(readEvents(f.opts).some((e) => e.rule === 'claude_source_deleted'), false);
    assert.equal(f.rows()[0].externalState, 'active');
  } finally {
    releaseExclusiveLock(lock);
  }
  assert.equal(f.sync().counts.deleted, 1);
  assert.equal(readEvents(f.opts).filter((e) => e.rule === 'claude_source_deleted').length, 1);
});

test('W1R3-14 枚举跳过指向源目录外的 memory 目录联接', (t) => {
  const f = fixture(t);
  const outside = join(f.home, 'outside');
  const project = join(f.cfg, 'projects', 'other');
  mkdirSync(outside);
  mkdirSync(project);
  writeFileSync(join(outside, 'outside.md'), '# 越界合成记忆\n\n不应导入。\n');
  symlinkSync(outside, join(project, 'memory'), 'junction');
  const spy = spyFsPaths([outside]);
  try {
    assert.equal(f.sync().counts.imported, 0);
  } finally {
    spy.restore();
  }
  assert.equal(f.rows().length, 1);
  assert.equal(spy.calls.length, 0);
});

test('W1R3-14 翻页缓存目录被换成联接时不读写联接目标，也不影响关闭', (t) => {
  const f = fixture(t);
  const outside = join(f.home, 'outside');
  renameSync(dirname(f.state), outside);
  symlinkSync(outside, dirname(f.state), 'junction');
  const held = join(outside, 'claude.json');
  const before = readFileSync(held);
  assert.equal(readExternalImportState('claude', f.opts).hasImported, false);
  writeFileSync(f.file, doc + '正文再次调整。\n');
  assert.equal(f.sync().counts.updated, 1);
  assert.deepEqual(readFileSync(held), before);
  assert.equal(setExternalSourceEnabled('claude', false, f.opts).ok, true);
  assert.equal(f.delivered('linked-cache'), false);
});

test('W1R3-30 Windows 盘符及 UNC 忽略目录大小写，POSIX 层级与编码名区分大小写', () => {
  assert.equal(claudeProjectKeyOfMemoryPath('C:/Users/demo/Projects/App/Memory/x.md'), 'App');
  assert.equal(claudeProjectKeyOfMemoryPath('\\\\host\\share\\PROJECTS\\app\\MEMORY\\x.md'), 'app');
  assert.equal(claudeProjectKeyOfMemoryPath('/home/demo/Projects/App/Memory/x.md'), '');
  assert.equal(claudeProjectKeyOfMemoryPath('/home/demo/projects/App/memory/x.md'), 'App');
  assert.equal(matchClaudeProjectKey('-Home-App', ['/home/App']).status, 'unlinked');
  assert.equal(matchClaudeProjectKey('-home-App', ['/home/App']).status, 'linked');
});

for (const other of [false, true]) {
  test('W1R3-30 采集至审批保持大小写混用的' + (other ? '已登记他项目候选' : '本项目私有去向'), (t) => {
    const f = fixture(t);
    const ws = f.opts.workspaceRoots[0];
    const target = other ? join(f.home, 'other') : ws;
    mkdirSync(target, { recursive: true });
    const hash = workspaceHash(target);
    assert.equal(recordWorkspaceMeta(hash, { workspaceRoot: target, dataDir: f.dataDir }), true);
    const path = 'C:/Users/demo/.claude/Projects/' + encodeClaudeProjectPath(target) + '/Memory/release.md';
    const now = Date.now();
    const state = { pendingToolCalls: [], recentFailedCmds: [], editCounts: {}, emittedRepeats: [] };
    const events = [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '记一下，本项目的集成测试先清理缓存' },
      { type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'write_file', args: { TargetFile: path } }] },
      { type: 'GENERIC', content: '完成' },
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '下一步' }
    ].map((e, i) => ({ ...e, created_at: new Date(now - 4000 + i * 1000).toISOString() }));
    const signals = extractTranscriptFrictionSignals(events, state, { conversationId: 'route', workspaceHash: f.hash, now });
    assert.equal(createFallbackMemoryProposals(signals, { dataDir: f.dataDir, resolveWorkspaceRoot: () => ws }).created, 1);
    const [p] = listInboxProposals({ dataDir: f.dataDir, status: 'pending' });
    assert.equal(p.evidence.writesAt, other ? 'other_workspace' : 'inside');
    assert.equal(p.targetKind, other ? 'memory_global' : 'memory_private');
    assert.equal(Boolean(p.evidence.routePending), other);
    assert.equal(p.workspaceHash, hash);
    const approved = applyInboxProposalDecision({
      dataDir: f.dataDir, proposalId: p.id, decision: 'approved', targetKind: other ? 'memory_private' : ''
    });
    assert.equal(approved.ok, true);
    const [saved] = listProjectMemories({ dataDir: f.dataDir, ids: [approved.memoryId] });
    assert.equal(saved.scope, 'project_private');
    assert.equal(saved.workspaceHash, hash);
  });
}
