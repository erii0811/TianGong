/**
 * 天工（TianGong）外部来源接口与 Claude 导入器单元测试（方案 §2.7 表中每种情况）
 * 全部使用临时插件数据目录、临时天工目录与临时 Claude 配置目录，夹具为合成数据
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spyFsPaths } from './helpers/fs-spy.mjs';
import {
  CLAUDE_CONFIG_DIR_ENV,
  encodeClaudeProjectPath,
  matchClaudeProjectKey,
  parseClaudeMemoryFile,
  probeClaudeConfigDir,
  resolveClaudeConfigDir
} from '../src/core/claude-source.mjs';
import {
  EXTERNAL_UNREACHABLE_STOP_MS,
  detectExternalSource,
  dismissExternalSourceHint,
  getExternalImportStatePath,
  getExternalSourceStatus,
  linkExternalProject,
  setExternalSourceEnabled,
  shouldDetectExternalSource,
  syncExternalSource
} from '../src/core/external-sources.mjs';
import {
  listMemoryEvents,
  listMemoryRevisions,
  listProjectMemories,
  readMemoryIndex,
  recordWorkspaceMeta,
  scanEvolutionSecrets,
  searchMemories
} from '../src/core/evolution-store.mjs';
import {
  convertExternalMemory,
  getMemories,
  markMemoryDuplicate,
  rollbackMemoryRevision,
  updateMemory
} from '../src/core/memory-service.mjs';
import { addProjectClaudeMdReference, listProjectClaudeMdHints } from '../src/core/project-rule-hints.mjs';
import { runEvolutionCli } from '../src/cli/evolution-cli.mjs';
import { createCdpBridge } from '../src/sidecar/cdp-bridge.mjs';
import { createServerSupervisor } from '../src/modules/dev-servers/supervisor.mjs';
import { execFileSync } from 'node:child_process';
import { readEvents } from '../src/core/events.mjs';
import { normalizeWorkspaceRoot, workspaceHash } from '../src/core/workspace-key.mjs';

const tempDirs = [];
const DAY = 24 * 3600 * 1000;

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function memoryMd({ name, type = 'feedback', description = '', body, why = '', how = '' }) {
  const lines = ['---', `name: ${name}`];
  if (description) lines.push(`description: ${description}`);
  lines.push('metadata:', `  type: ${type}`, '---', '', body);
  if (why) lines.push('', `**Why:** ${why}`);
  if (how) lines.push('', `**How to apply:** ${how}`);
  return `${lines.join('\n')}\n`;
}

/**
 * 合成环境：插件数据目录、工作区、Claude 配置目录（projects/<编码名>/memory/*.md）
 */
function setupEnv(prefix = 'tg-ext-') {
  const base = makeTempDir(prefix);
  const dataDir = join(base, 'plugin-data');
  mkdirSync(dataDir, { recursive: true });
  const ws = join(base, 'workspaces', 'demo-app');
  mkdirSync(ws, { recursive: true });
  const wsNorm = normalizeWorkspaceRoot(ws, { collapseWorktree: true, requireExists: true });
  const claudeDir = join(base, 'claude-config');
  const projectKey = encodeClaudeProjectPath(ws);
  const memDir = join(claudeDir, 'projects', projectKey, 'memory');
  return { base, dataDir, ws, wsNorm, wsHash: workspaceHash(wsNorm), claudeDir, projectKey, memDir };
}

function writeMemories(memDir, files) {
  mkdirSync(memDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(memDir, name), content);
}

function externalRows(dataDir) {
  return listProjectMemories({ dataDir }).filter((m) => m.sourceType === 'external');
}

// =============================================================================
// 1. 适配器：配置目录、编码匹配、解析
// =============================================================================

test('Claude 适配器：CLAUDE_CONFIG_DIR 优先于 ~/.claude，显式目录优先于环境变量', () => {
  assert.equal(resolveClaudeConfigDir({ env: { [CLAUDE_CONFIG_DIR_ENV]: join(tmpdir(), 'cfg-a') } }), join(tmpdir(), 'cfg-a'));
  assert.equal(resolveClaudeConfigDir({ claudeConfigDir: join(tmpdir(), 'cfg-b'), env: { [CLAUDE_CONFIG_DIR_ENV]: join(tmpdir(), 'cfg-a') } }), join(tmpdir(), 'cfg-b'));
  assert.ok(resolveClaudeConfigDir({ env: {} }).replace(/\\/g, '/').endsWith('/.claude'));
  // 测试进程的 CLAUDE_CONFIG_DIR 由隔离预载指向不存在的临时路径
  assert.equal(probeClaudeConfigDir().exists, false);
});

test('Claude 适配器：编码目录名反向匹配（非 ASCII 换成 -，大小写与分隔符无关，有歧义不猜）', () => {
  const winRoot = 'd:/work/demo/AGV示例项目';
  assert.equal(encodeClaudeProjectPath('D:\\work\\demo\\AGV示例项目'), 'D--work-demo-AGV----');
  const linked = matchClaudeProjectKey('D--work-demo-AGV----', [winRoot, 'd:/other']);
  assert.equal(linked.status, 'linked');
  assert.equal(linked.workspaceRoot, winRoot);
  assert.equal(matchClaudeProjectKey('D--nothing-here', [winRoot]).status, 'unlinked');
  const ambiguous = matchClaudeProjectKey('d--a-b', ['d:/a-b', 'd:/a/b']);
  assert.equal(ambiguous.status, 'ambiguous');
  assert.equal(ambiguous.candidates.length, 2);
});

test('Claude 适配器：解析 frontmatter（含 metadata.type）、为什么与适用条件、触发器；坏文件给出原因', () => {
  const parsed = parseClaudeMemoryFile(Buffer.from(memoryMd({
    name: '构建前先改完',
    type: 'feedback',
    description: '一轮改动改完再构建',
    body: '修改界面与文档后统一执行 `npm run build`，涉及 `src/ui/app.ts` 时同步更新截图。',
    why: '重复构建浪费时间',
    how: '一轮改动涉及多个文件时'
  })), { filePath: 'x/feedback_build.md' });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.memory.title, '构建前先改完');
  assert.equal(parsed.memory.memoryType, 'feedback');
  assert.equal(parsed.memory.why, '重复构建浪费时间');
  assert.equal(parsed.memory.howToApply, '一轮改动涉及多个文件时');
  assert.ok(parsed.memory.keywords.includes('npm run build'));
  assert.ok(parsed.memory.pathGlobs.includes('src/ui/app.ts'));
  assert.match(parsed.hash, /^[0-9a-f]{64}$/);

  assert.equal(parseClaudeMemoryFile(Buffer.from([0xc3, 0x28, 0x41])).reason, 'encoding');
  assert.equal(parseClaudeMemoryFile(Buffer.from([0xff, 0xfe, 0x41, 0x00])).reason, 'encoding');
  assert.equal(parseClaudeMemoryFile(Buffer.from('---\nname: 空\n---\n\n')).reason, 'format');
  assert.equal(parseClaudeMemoryFile(Buffer.alloc(300 * 1024, 0x41)).reason, 'too_large');
  // UTF-8 BOM 容忍；没有类型时按 reference
  const bom = parseClaudeMemoryFile(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# 服务器地址\n\n测试环境在内网。\n')]));
  assert.equal(bom.ok, true);
  assert.equal(bom.memory.title, '服务器地址');
  assert.equal(bom.memory.memoryType, 'reference');
});

// =============================================================================
// 2. 没有目录 / 有目录无项目记忆 / 未开启导入
// =============================================================================

test('没有 Claude 配置目录：只做存在性检查，不创建、不读取、不写日志与状态', () => {
  const env = setupEnv('tg-ext-none-');
  const spy = spyFsPaths([env.claudeDir]);
  try {
    const detection = detectExternalSource('claude', { dataDir: env.dataDir, adapterOpts: { claudeConfigDir: env.claudeDir } });
    assert.equal(detection.exists, false);
    assert.ok(detection.probeMs < 5, `单次存在性检查 ${detection.probeMs}ms 应不超过 5ms`);
    const sync = syncExternalSource('claude', { dataDir: env.dataDir, adapterOpts: { claudeConfigDir: env.claudeDir } });
    assert.equal(sync.reason, 'disabled');
    const status = getExternalSourceStatus('claude', { dataDir: env.dataDir, adapterOpts: { claudeConfigDir: env.claudeDir } });
    assert.equal(status.available, false);
    assert.equal(status.hint.show, false);
  } finally {
    spy.restore();
  }
  assert.ok(spy.calls.every((c) => c.fn === 'statSync'), `只允许存在性检查：${JSON.stringify(spy.calls)}`);
  assert.ok(spy.calls.length <= 3);
  assert.equal(existsSync(env.claudeDir), false, '不得创建 Claude 目录');
  assert.equal(existsSync(getExternalImportStatePath('claude', { dataDir: env.dataDir })), false, '没有目录时不写导入状态');
  assert.equal(readEvents({ dataDir: env.dataDir }).filter((e) => e.event === 'ExternalImport').length, 0, '不写日志');
});

test('有 Claude 目录但没有项目记忆：检测只列目录名，不显示提示', () => {
  const env = setupEnv('tg-ext-empty-');
  mkdirSync(join(env.claudeDir, 'projects', env.projectKey), { recursive: true });
  writeFileSync(join(env.claudeDir, 'projects', env.projectKey, 'session.jsonl'), '{"cwd":"x"}\n');
  const spy = spyFsPaths([env.claudeDir]);
  let status;
  try {
    detectExternalSource('claude', { dataDir: env.dataDir, adapterOpts: { claudeConfigDir: env.claudeDir } });
    status = getExternalSourceStatus('claude', { dataDir: env.dataDir, adapterOpts: { claudeConfigDir: env.claudeDir } });
  } finally {
    spy.restore();
  }
  assert.equal(status.available, true);
  assert.equal(status.hasProjectMemories, false);
  assert.equal(status.hint.show, false);
  assert.equal(spy.calls.some((c) => /readFile|openSync|open$/.test(c.fn)), false, '检测不得读文件内容');
});

test('有项目记忆、未开启导入：不读记忆内容；记忆台一次性提示，关闭后不再出现', () => {
  const env = setupEnv('tg-ext-hint-');
  writeMemories(env.memDir, {
    'feedback_a.md': memoryMd({ name: '先回答再动手', body: '用户提问时先回答。', why: '用户要求', how: '用户最后一条是提问时' }),
    'MEMORY.md': '# 索引\n- [先回答再动手](feedback_a.md)\n'
  });
  const spy = spyFsPaths([env.claudeDir]);
  let status;
  try {
    detectExternalSource('claude', { dataDir: env.dataDir, adapterOpts: { claudeConfigDir: env.claudeDir } });
    syncExternalSource('claude', { dataDir: env.dataDir, adapterOpts: { claudeConfigDir: env.claudeDir }, workspaceRoots: [env.ws] });
    status = getExternalSourceStatus('claude', { dataDir: env.dataDir, adapterOpts: { claudeConfigDir: env.claudeDir } });
  } finally {
    spy.restore();
  }
  assert.equal(spy.calls.some((c) => /readFile|openSync|^open$/.test(c.fn)), false, '未开启时不得读取记忆内容');
  assert.equal(status.enabled, false);
  assert.equal(status.hint.show, true);
  assert.equal(status.hint.projects, 1);
  assert.equal(externalRows(env.dataDir).length, 0);

  dismissExternalSourceHint('claude', { dataDir: env.dataDir });
  assert.equal(getExternalSourceStatus('claude', { dataDir: env.dataDir, adapterOpts: { claudeConfigDir: env.claudeDir } }).hint.show, false);
});

test('后来才装 Claude：低频检测发现后按「有项目记忆、未开启导入」给一次性提示', () => {
  const env = setupEnv('tg-ext-later-');
  const first = detectExternalSource('claude', { dataDir: env.dataDir, adapterOpts: { claudeConfigDir: env.claudeDir } });
  assert.equal(first.exists, false);
  writeMemories(env.memDir, { 'user_a.md': memoryMd({ name: '用户偏好', type: 'user', body: '全程中文。' }) });
  const later = detectExternalSource('claude', { dataDir: env.dataDir, adapterOpts: { claudeConfigDir: env.claudeDir }, now: Date.now() + DAY });
  assert.equal(later.exists, true);
  assert.equal(later.projects, 1);
  const status = getExternalSourceStatus('claude', { dataDir: env.dataDir, adapterOpts: { claudeConfigDir: env.claudeDir } });
  assert.equal(status.hint.show, true);
});

test('开启过导入但一条都没导入就关闭：视为明确不要，不再低频检测、状态查询不列目录，一次性提示也不再出现', async () => {
  const env = setupEnv('tg-ext-optout-');
  // 开启时 Claude 里还没有项目记忆（只有会话目录）
  mkdirSync(join(env.claudeDir, 'projects', env.projectKey), { recursive: true });
  const opts = { dataDir: env.dataDir, adapterOpts: { claudeConfigDir: env.claudeDir }, workspaceRoots: [env.ws] };
  setExternalSourceEnabled('claude', true, opts);
  const first = syncExternalSource('claude', opts);
  assert.equal(first.counts.imported, 0);
  setExternalSourceEnabled('claude', false, opts);
  // 关闭之后 Claude 里才出现项目记忆
  writeMemories(env.memDir, { 'feedback_late.md': memoryMd({ name: '后来才写的记忆', body: '正文。' }) });

  assert.equal(shouldDetectExternalSource('claude', opts), false, '开启过又关闭：不再做低频检测');
  const spy = spyFsPaths([env.claudeDir]);
  let status;
  let cli = '';
  try {
    // 按 Sidecar 维护轮的口径：需要低频检测时才检测
    if (shouldDetectExternalSource('claude', opts)) detectExternalSource('claude', { ...opts, now: Date.now() + 2 * DAY });
    status = getExternalSourceStatus('claude', { ...opts, now: Date.now() + 2 * DAY });
    syncExternalSource('claude', opts);
    const code = await runEvolutionCli(['import-status', '--data-dir', env.dataDir, '--claude-config-dir', env.claudeDir, '--json'], { stdout: (t) => { cli += t; } });
    assert.equal(code, 0);
  } finally {
    spy.restore();
  }
  assert.equal(status.enabled, false);
  assert.equal(status.hint.show, false, '一次性提示不再出现');
  assert.equal(JSON.parse(cli).source.hint.show, false);
  assert.deepEqual([...new Set(spy.calls.map((c) => c.fn))], ['statSync'], `关闭后只允许状态查询的存在性检查：${JSON.stringify(spy.calls)}`);

  // 从未开启过的来源照常低频检测（对照）
  const fresh = setupEnv('tg-ext-optout-ctl-');
  writeMemories(fresh.memDir, { 'a.md': memoryMd({ name: '对照', body: '正文。' }) });
  assert.equal(shouldDetectExternalSource('claude', { dataDir: fresh.dataDir }), true);
  // 重新开启后照常同步
  setExternalSourceEnabled('claude', true, opts);
  assert.equal(syncExternalSource('claude', opts).counts.imported, 1);
});

// =============================================================================
// 3. 开启导入：查看、送达、增量、限额、坏文件
// =============================================================================

test('开启导入：只读导入、带 Claude 来源、进送达索引与检索；源文件改动下一轮更新并记修订', () => {
  const env = setupEnv('tg-ext-on-');
  writeMemories(env.memDir, {
    'feedback_build.md': memoryMd({ name: '构建前先改完', body: '一轮改动改完再执行 `npm run build`。', why: '避免重复构建', how: '一轮改动涉及多个文件时' }),
    'project_db.md': memoryMd({ name: '数据存储暂不迁移', type: 'project', body: '等新服务器到位再迁移（2026-12-09）。' }),
    'MEMORY.md': '# 索引\n'
  });
  const opts = { dataDir: env.dataDir, adapterOpts: { claudeConfigDir: env.claudeDir }, workspaceRoots: [env.ws] };
  setExternalSourceEnabled('claude', true, opts);
  const before = readFileSync(join(env.memDir, 'feedback_build.md'));
  const r1 = syncExternalSource('claude', opts);
  assert.equal(r1.ok, true);
  assert.equal(r1.counts.imported, 2);
  assert.deepEqual(readFileSync(join(env.memDir, 'feedback_build.md')), before, '源文件不被改写');

  const rows = externalRows(env.dataDir);
  assert.equal(rows.length, 2);
  const build = rows.find((m) => m.title === '构建前先改完');
  assert.equal(build.workspaceHash, env.wsHash);
  assert.equal(build.externalState, 'active');
  assert.equal(build.sourceEvidence.importer, 'claude');
  assert.equal(build.why, '避免重复构建');
  assert.ok(build.keywords.includes('npm run build'));

  const idx = readMemoryIndex(env.wsHash, { dataDir: env.dataDir });
  const entry = idx.entries.find((e) => e.id === build.id);
  assert.ok(entry, '已关联工作区的外部记忆进送达索引');
  assert.equal(entry.sourceType, 'external');
  assert.ok(entry.sourceRef.endsWith('feedback_build.md'));
  assert.equal(searchMemories({ dataDir: env.dataDir, query: '构建前', workspaceHash: env.wsHash }).items.length, 1);
  const got = getMemories({ ids: [build.id] }, { dataDir: env.dataDir });
  assert.equal(got.items[0].sourceType, 'external');
  assert.equal(updateMemory({ id: build.id, reason: '修改', body: 'x' }, { dataDir: env.dataDir }).code, 'READ_ONLY');

  // 未变：不读正文
  const spy = spyFsPaths([env.memDir]);
  let r2;
  try {
    r2 = syncExternalSource('claude', opts);
  } finally {
    spy.restore();
  }
  assert.equal(r2.counts.read, 0);
  assert.equal(spy.calls.some((c) => c.fn === 'readFileSync'), false, '修改时间与大小未变时不读正文');

  // 只改修改时间：读正文但内容哈希未变，不写修订
  const future = new Date(Date.now() + 120_000);
  utimesSync(join(env.memDir, 'feedback_build.md'), future, future);
  const r3 = syncExternalSource('claude', opts);
  assert.equal(r3.counts.read, 1);
  assert.equal(r3.counts.updated, 0);

  // 源文件被修改：下一轮按新内容更新，修订历史与时间线可查
  writeFileSync(join(env.memDir, 'feedback_build.md'), memoryMd({ name: '构建前先改完', body: '改完后执行 `npm test` 与 `npm run build`。', why: '避免重复构建', how: '一轮改动涉及多个文件时' }));
  const r4 = syncExternalSource('claude', opts);
  assert.equal(r4.counts.updated, 1);
  const updated = listProjectMemories({ dataDir: env.dataDir, ids: [build.id] })[0];
  assert.ok(updated.guidance.includes('npm test'));
  const revisions = listMemoryRevisions(build.id, { dataDir: env.dataDir });
  assert.equal(revisions[0].action, 'update');
  assert.equal(revisions[0].actor, 'import');
  assert.equal(rollbackMemoryRevision(revisions[0].id, { dataDir: env.dataDir }).code, 'READ_ONLY', '导入修订不能撤销');
  assert.ok(listMemoryEvents(build.id, { dataDir: env.dataDir }).some((e) => e.eventType === 'updated'));
  const status = getExternalSourceStatus('claude', opts);
  assert.equal(status.counts.imported, 2);
  assert.ok(status.lastSyncAt > 0);
});

test('导入入库前脱敏：Claude 记忆正文反引号里的令牌不进正文、不抽成触发器，修订历史与存量扫描都为 0', () => {
  const env = setupEnv('tg-ext-secret-');
  const token = ['ghp_', 'Q7w3E9r1T5y2U8i4O6p0A1s3D5f7G9h2J4k6'].join('');
  writeMemories(env.memDir, {
    'reference_repo.md': memoryMd({ name: '内网仓库访问', type: 'reference', body: `用 \`${token}\` 访问内网仓库，构建用 \`npm run build\`。` })
  });
  const opts = { dataDir: env.dataDir, adapterOpts: { claudeConfigDir: env.claudeDir }, workspaceRoots: [env.ws] };
  setExternalSourceEnabled('claude', true, opts);
  assert.equal(syncExternalSource('claude', opts).counts.imported, 1);
  const row = externalRows(env.dataDir)[0];
  assert.equal(row.guidance.includes(token), false, '正文脱敏');
  assert.equal(JSON.stringify(row.triggers).includes('ghp_'), false, '令牌不作为触发器');
  assert.ok(row.keywords.includes('npm run build'), '其余反引号片段照常抽取');
  assert.equal(JSON.stringify(listMemoryRevisions(row.id, { dataDir: env.dataDir })).includes('ghp_'), false, '修订历史不含原文');
  assert.equal(scanEvolutionSecrets({ dataDir: env.dataDir }).total, 0);
});

test('每轮限制读取文件数，超出的留到下一轮；超出大小、编码不对、格式错误的文件进「已跳过」并写明原因', () => {
  const env = setupEnv('tg-ext-limit-');
  writeMemories(env.memDir, {
    'a.md': memoryMd({ name: '甲', body: '正文甲' }),
    'b.md': memoryMd({ name: '乙', body: '正文乙' }),
    'c.md': memoryMd({ name: '丙', body: '正文丙' }),
    'bad_encoding.md': Buffer.from([0x23, 0x20, 0xc3, 0x28]),
    'empty.md': '---\nname: 空\n---\n',
    'huge.md': `# 大文件\n\n${'A'.repeat(300 * 1024)}`
  });
  const opts = { dataDir: env.dataDir, adapterOpts: { claudeConfigDir: env.claudeDir }, workspaceRoots: [env.ws], maxFilesPerRound: 2 };
  setExternalSourceEnabled('claude', true, opts);
  const r1 = syncExternalSource('claude', opts);
  assert.equal(r1.counts.read, 2);
  assert.ok(r1.counts.deferred >= 2);
  syncExternalSource('claude', opts);
  syncExternalSource('claude', opts);
  syncExternalSource('claude', opts);
  assert.equal(externalRows(env.dataDir).length, 3);
  const status = getExternalSourceStatus('claude', opts);
  const reasons = Object.fromEntries(status.skipped.map((s) => [s.file.split('/').pop(), s.reason]));
  assert.equal(reasons['huge.md'], 'too_large');
  assert.equal(reasons['bad_encoding.md'], 'encoding');
  assert.equal(reasons['empty.md'], 'format');
  assert.ok(status.skipped.every((s) => s.reasonText));
});

test('对应不到已知工作区：导入但不送达、进「未关联」清单；手动指定工作区后改挂并送达', () => {
  const env = setupEnv('tg-ext-unlinked-');
  const otherKey = 'C--somewhere-else-entirely';
  writeMemories(join(env.claudeDir, 'projects', otherKey, 'memory'), { 'p.md': memoryMd({ name: '孤儿记忆', type: 'project', body: '归属不明。' }) });
  const opts = { dataDir: env.dataDir, adapterOpts: { claudeConfigDir: env.claudeDir }, workspaceRoots: [env.ws] };
  setExternalSourceEnabled('claude', true, opts);
  syncExternalSource('claude', opts);
  const row = externalRows(env.dataDir).find((m) => m.title === '孤儿记忆');
  assert.ok(row);
  assert.equal(row.workspaceHash, '', '不猜测归属');
  assert.equal(searchMemories({ dataDir: env.dataDir, query: '孤儿记忆', workspaceHash: env.wsHash }).items.length, 0);
  const status = getExternalSourceStatus('claude', opts);
  assert.deepEqual(status.unlinked.map((u) => u.projectKey), [otherKey]);

  recordWorkspaceMeta(env.wsHash, { workspaceRoot: env.wsNorm, dataDir: env.dataDir });
  const linked = linkExternalProject('claude', otherKey, env.ws, opts);
  assert.equal(linked.ok, true);
  syncExternalSource('claude', opts);
  const relinked = listProjectMemories({ dataDir: env.dataDir, ids: [row.id] })[0];
  assert.equal(relinked.workspaceHash, env.wsHash);
  assert.ok(readMemoryIndex(env.wsHash, { dataDir: env.dataDir }).entries.some((e) => e.id === row.id));
  assert.equal(getExternalSourceStatus('claude', opts).unlinked.length, 0);
});

// =============================================================================
// 4. 来源删除、读不到、关闭导入、转为天工记忆
// =============================================================================

test('源文件被删除：停止送达、标记「来源已删除」并记日志；文件恢复后重新送达', () => {
  const env = setupEnv('tg-ext-deleted-');
  writeMemories(env.memDir, { 'gone.md': memoryMd({ name: '将被删除', body: '临时约定。' }) });
  const opts = { dataDir: env.dataDir, adapterOpts: { claudeConfigDir: env.claudeDir }, workspaceRoots: [env.ws] };
  setExternalSourceEnabled('claude', true, opts);
  syncExternalSource('claude', opts);
  const row = externalRows(env.dataDir)[0];
  rmSync(join(env.memDir, 'gone.md'));
  const r = syncExternalSource('claude', opts);
  assert.equal(r.counts.deleted, 1);
  const after = listProjectMemories({ dataDir: env.dataDir, ids: [row.id] })[0];
  assert.equal(after.externalState, 'deleted');
  assert.equal(readMemoryIndex(env.wsHash, { dataDir: env.dataDir }).entries.some((e) => e.id === row.id), false);
  assert.ok(listMemoryEvents(row.id, { dataDir: env.dataDir }).some((e) => e.eventType === 'source_deleted'));
  assert.ok(readEvents({ dataDir: env.dataDir }).some((e) => e.event === 'ExternalImport' && e.rule === 'claude_source_deleted'));
  assert.equal(getExternalSourceStatus('claude', opts).deleted.length, 1);

  writeMemories(env.memDir, { 'gone.md': memoryMd({ name: '将被删除', body: '临时约定（恢复）。' }) });
  syncExternalSource('claude', opts);
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [row.id] })[0].externalState, 'active');
});

test('目录暂时读不到：继续用上次内容，同一个错误只记一次，连续 7 天读不到才停止送达，恢复后重新送达', () => {
  const env = setupEnv('tg-ext-unreach-');
  writeMemories(env.memDir, { 'keep.md': memoryMd({ name: '网络盘上的记忆', body: '保持送达。' }) });
  const t0 = Date.now();
  const opts = { dataDir: env.dataDir, adapterOpts: { claudeConfigDir: env.claudeDir }, workspaceRoots: [env.ws] };
  setExternalSourceEnabled('claude', true, opts);
  syncExternalSource('claude', { ...opts, now: t0 });
  const row = externalRows(env.dataDir)[0];
  const projectsDir = join(env.claudeDir, 'projects');
  const busy = () => Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
  const spy = spyFsPaths([projectsDir], { throwFor: (fn, p) => (fn === 'readdirSync' && p.replace(/\\/g, '/').toLowerCase() === projectsDir.replace(/\\/g, '/').toLowerCase() ? busy() : null) });
  try {
    const r1 = syncExternalSource('claude', { ...opts, now: t0 + 1000 });
    assert.equal(r1.reason, 'read_failed');
    assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [row.id] })[0].externalState, 'active', '读不到时继续用上次内容');
    syncExternalSource('claude', { ...opts, now: t0 + 3 * DAY });
    assert.equal(readEvents({ dataDir: env.dataDir }).filter((e) => e.rule === 'claude_read_failed').length, 1, '同一个错误只记一次');
    const status = getExternalSourceStatus('claude', { ...opts, now: t0 + 3 * DAY });
    assert.equal(status.readFailure[0].code, 'EBUSY');
    syncExternalSource('claude', { ...opts, now: t0 + 1000 + EXTERNAL_UNREACHABLE_STOP_MS });
    assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [row.id] })[0].externalState, 'unreachable');
    assert.equal(readMemoryIndex(env.wsHash, { dataDir: env.dataDir }).entries.some((e) => e.id === row.id), false);
  } finally {
    spy.restore();
  }
  syncExternalSource('claude', { ...opts, now: t0 + 8 * DAY });
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [row.id] })[0].externalState, 'active');
  assert.equal(getExternalSourceStatus('claude', opts).readFailure, null);
});

test('关闭导入：停止读取、已导入的外部记忆停止送达；卸载 Claude（目录不存在）同样停止送达', () => {
  const env = setupEnv('tg-ext-off-');
  writeMemories(env.memDir, { 'x.md': memoryMd({ name: '会被关闭', body: '正文。' }) });
  const opts = { dataDir: env.dataDir, adapterOpts: { claudeConfigDir: env.claudeDir }, workspaceRoots: [env.ws] };
  setExternalSourceEnabled('claude', true, opts);
  syncExternalSource('claude', opts);
  const row = externalRows(env.dataDir)[0];
  const spy = spyFsPaths([env.claudeDir]);
  try {
    setExternalSourceEnabled('claude', false, opts);
    syncExternalSource('claude', opts);
  } finally {
    spy.restore();
  }
  assert.equal(spy.calls.length, 0, '关闭后不再读取 Claude 目录');
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [row.id] })[0].externalState, 'paused');
  assert.equal(readMemoryIndex(env.wsHash, { dataDir: env.dataDir }).entries.some((e) => e.id === row.id), false);
  assert.equal(searchMemories({ dataDir: env.dataDir, query: '会被关闭', workspaceHash: env.wsHash }).items.length, 0);

  // 重新开启后恢复送达；随后卸载 Claude（目录消失）停止送达
  setExternalSourceEnabled('claude', true, opts);
  syncExternalSource('claude', opts);
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [row.id] })[0].externalState, 'active');
  rmSync(env.claudeDir, { recursive: true, force: true });
  const r = syncExternalSource('claude', opts);
  assert.equal(r.reason, 'missing');
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [row.id] })[0].externalState, 'paused');
});

test('转为天工记忆：复制成天工记忆文件、来源改为天工、之后不再跟随源文件', () => {
  const env = setupEnv('tg-ext-convert-');
  writeMemories(env.memDir, { 'c.md': memoryMd({ name: '要转换的记忆', body: '转换前正文。', why: '原因', how: '条件' }) });
  const opts = { dataDir: env.dataDir, adapterOpts: { claudeConfigDir: env.claudeDir }, workspaceRoots: [env.ws] };
  recordWorkspaceMeta(env.wsHash, { workspaceRoot: env.wsNorm, dataDir: env.dataDir });
  setExternalSourceEnabled('claude', true, opts);
  syncExternalSource('claude', opts);
  const row = externalRows(env.dataDir)[0];
  const res = convertExternalMemory({ id: row.id }, { dataDir: env.dataDir });
  assert.equal(res.ok, true, JSON.stringify(res));
  const native = listProjectMemories({ dataDir: env.dataDir, ids: [row.id] })[0];
  assert.equal(native.sourceType, 'native');
  assert.equal(native.externalRef, '');
  assert.ok(existsSync(native.filePath), '写出天工记忆文件');
  assert.ok(readFileSync(native.filePath, 'utf8').includes('转换前正文'));
  assert.equal(listMemoryRevisions(row.id, { dataDir: env.dataDir })[0].action, 'convert');

  writeFileSync(join(env.memDir, 'c.md'), memoryMd({ name: '要转换的记忆', body: '源文件之后的改动。' }));
  syncExternalSource('claude', opts);
  assert.equal(externalRows(env.dataDir).length, 0, '不再重新导入');
  assert.ok(listProjectMemories({ dataDir: env.dataDir, ids: [row.id] })[0].guidance.includes('转换前正文'), '不跟随源文件');
  assert.equal(getExternalSourceStatus('claude', opts).counts.converted, 1);

  // 未关联工作区的外部记忆：需指定工作区或转为全局
  const orphanKey = 'C--orphan-project';
  writeMemories(join(env.claudeDir, 'projects', orphanKey, 'memory'), { 'o.md': memoryMd({ name: '孤儿', type: 'user', body: '全程中文。' }) });
  syncExternalSource('claude', opts);
  const orphan = externalRows(env.dataDir).find((m) => m.title === '孤儿');
  assert.equal(convertExternalMemory({ id: orphan.id }, { dataDir: env.dataDir }).code, 'MISSING_WORKSPACE');
  const toGlobal = convertExternalMemory({ id: orphan.id, scope: 'global' }, { dataDir: env.dataDir });
  assert.equal(toGlobal.ok, true);
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [orphan.id] })[0].scope, 'global');
});

test('外部记忆与同名天工记忆互不覆盖（唯一键含来源文件）', async () => {
  const env = setupEnv('tg-ext-samename-');
  const { saveMemory } = await import('../src/core/memory-service.mjs');
  const saved = saveMemory({ type: 'feedback', title: '同名记忆', body: '天工版本正文。', why: '原因', howToApply: '条件', workspaceRoot: env.ws }, { dataDir: env.dataDir });
  assert.equal(saved.ok, true);
  writeMemories(env.memDir, { 's.md': memoryMd({ name: '同名记忆', body: 'Claude 版本正文。' }) });
  const opts = { dataDir: env.dataDir, adapterOpts: { claudeConfigDir: env.claudeDir }, workspaceRoots: [env.ws] };
  setExternalSourceEnabled('claude', true, opts);
  syncExternalSource('claude', opts);
  const rows = listProjectMemories({ dataDir: env.dataDir, workspaceHash: env.wsHash });
  assert.equal(rows.length, 2);
  assert.ok(rows.find((m) => m.sourceType === 'native').guidance.includes('天工版本'));
  const ext = rows.find((m) => m.sourceType === 'external');
  assert.ok(ext.guidance.includes('Claude 版本'));
  const conv = convertExternalMemory({ id: ext.id }, { dataDir: env.dataDir });
  assert.equal(conv.ok, true);
  assert.equal(conv.title, '同名记忆（Claude）', '转换时同名标题加来源后缀');
});

// =============================================================================
// 5. 外部重复标注、项目 CLAUDE.md 接入提示、CLI 与面板 RPC
// =============================================================================

test('与外部来源重复：标注指向外部记忆或某个文件的某一节，可清除、可撤销；外部记忆本身不标注', async () => {
  const env = setupEnv('tg-ext-dup-');
  const { saveMemory } = await import('../src/core/memory-service.mjs');
  const saved = saveMemory({ type: 'lesson', title: 'Temp 脚本裸导入', body: '临时 .mjs 用绝对 file URL 导入。', workspaceRoot: env.ws }, { dataDir: env.dataDir });
  writeMemories(env.memDir, { 'tmp.md': memoryMd({ name: '临时脚本导入', type: 'reference', body: '临时脚本导入写法。' }) });
  const opts = { dataDir: env.dataDir, adapterOpts: { claudeConfigDir: env.claudeDir }, workspaceRoots: [env.ws] };
  setExternalSourceEnabled('claude', true, opts);
  syncExternalSource('claude', opts);
  const ext = externalRows(env.dataDir)[0];

  const byMemory = markMemoryDuplicate({ id: saved.id, target: { memoryId: ext.id } }, { dataDir: env.dataDir });
  assert.equal(byMemory.ok, true);
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [saved.id] })[0].duplicateOf.memoryId, ext.id);

  const notesFile = join(env.base, 'notes', 'env.md');
  const bySection = markMemoryDuplicate({ id: saved.id, target: { filePath: notesFile, section: '临时 Node 脚本', note: '保留天工条目' } }, { dataDir: env.dataDir });
  assert.equal(bySection.ok, true);
  const dup = listProjectMemories({ dataDir: env.dataDir, ids: [saved.id] })[0].duplicateOf;
  assert.equal(dup.filePath, notesFile);
  assert.equal(dup.section, '临时 Node 脚本');
  assert.ok(readMemoryIndex(env.wsHash, { dataDir: env.dataDir }).entries.some((e) => e.id === saved.id), '标注不影响送达');

  assert.equal(rollbackMemoryRevision(bySection.revisionId, { dataDir: env.dataDir }).ok, true);
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [saved.id] })[0].duplicateOf.memoryId, ext.id, '撤销恢复上一次标注');
  assert.equal(markMemoryDuplicate({ id: saved.id, target: null }, { dataDir: env.dataDir }).ok, true);
  assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [saved.id] })[0].duplicateOf, null);
  assert.equal(markMemoryDuplicate({ id: ext.id, target: { filePath: notesFile } }, { dataDir: env.dataDir }).code, 'READ_ONLY');
  assert.equal(markMemoryDuplicate({ id: saved.id, target: { filePath: 'relative.md' } }, { dataDir: env.dataDir }).code, 'INVALID_PARAMS');
});

test('项目 CLAUDE.md：宿主规则未引用时提示；确认后只在 .agents/AGENTS.md 末尾加一行引用并加入 git 本地排除', () => {
  const base = makeTempDir('tg-ext-claudemd-');
  const appDataDir = join(base, 'antigravity');
  mkdirSync(join(base, 'config'), { recursive: true });
  const ws = join(base, 'repo-a');
  mkdirSync(join(ws, '.agents'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: ws });
  writeFileSync(join(ws, 'CLAUDE.md'), '# 项目约定\n\n构建前先跑测试。\n');
  writeFileSync(join(ws, '.agents', 'AGENTS.md'), '# 已有规则\r\n\r\n保持原样。');
  const wsReferenced = join(base, 'repo-b');
  mkdirSync(join(wsReferenced, '.agents'), { recursive: true });
  writeFileSync(join(wsReferenced, 'CLAUDE.md'), '# 规则\n');
  writeFileSync(join(wsReferenced, '.agents', 'AGENTS.md'), '@[项目规则](../CLAUDE.md)\n');
  const wsNone = join(base, 'repo-c');
  mkdirSync(wsNone, { recursive: true });

  const hints = listProjectClaudeMdHints([ws, wsReferenced, wsNone], { appDataDir });
  assert.equal(hints.length, 1);
  assert.equal(hints[0].workspaceRoot, normalizeWorkspaceRoot(ws, { collapseWorktree: true, requireExists: true }));

  const res = addProjectClaudeMdReference(ws, { appDataDir });
  assert.equal(res.ok, true);
  const text = readFileSync(join(ws, '.agents', 'AGENTS.md'), 'utf8');
  assert.equal(text, '# 已有规则\r\n\r\n保持原样。\r\n@[项目规则](../CLAUDE.md)\r\n', '只追加一行，沿用原换行风格，不改已有内容');
  assert.notEqual(readFileSync(join(ws, '.agents', 'AGENTS.md'))[0], 0xef, '无 BOM');
  const exclude = readFileSync(join(ws, '.git', 'info', 'exclude'), 'utf8');
  assert.ok(exclude.includes('/.agents/AGENTS.md'));
  assert.equal(listProjectClaudeMdHints([ws], { appDataDir }).length, 0, '加引用后不再提示');
  assert.equal(addProjectClaudeMdReference(ws, { appDataDir }).alreadyReferenced, true);
  assert.equal(addProjectClaudeMdReference(wsNone, { appDataDir }).code, 'NO_CLAUDE_MD');
});

test('CLI：import-status / import-enable / import-link / convert-external / mark-duplicate', async () => {
  const env = setupEnv('tg-ext-cli-');
  writeMemories(join(env.claudeDir, 'projects', 'C--elsewhere', 'memory'), { 'x.md': memoryMd({ name: 'CLI 外部记忆', type: 'project', body: '正文。' }) });
  const run = async (args) => {
    let out = '';
    const code = await runEvolutionCli([...args, '--data-dir', env.dataDir, '--json'], {
      stdout: (t) => { out += t; },
      now: Date.now(),
      claudeConfigDir: env.claudeDir
    });
    return { code, json: JSON.parse(out) };
  };
  const status0 = await run(['import-status']);
  assert.equal(status0.json.source.enabled, false);
  assert.equal(status0.json.source.available, true);
  const enabled = await run(['import-enable', '--workspace', env.ws]);
  assert.equal(enabled.code, 0);
  assert.equal(enabled.json.source.unlinked.length, 1);
  const linked = await run(['import-link', '--project', 'C--elsewhere', '--workspace', env.ws]);
  assert.equal(linked.code, 0);
  const row = externalRows(env.dataDir)[0];
  assert.equal(row.workspaceHash, env.wsHash);
  const converted = await run(['convert-external', '--id', String(row.id)]);
  assert.equal(converted.code, 0, JSON.stringify(converted.json));
  const marked = await run(['mark-duplicate', '--id', String(row.id), '--file', join(env.base, 'notes.md'), '--section', '小节']);
  assert.equal(marked.code, 0, JSON.stringify(marked.json));
  const disabled = await run(['import-disable']);
  assert.equal(disabled.json.enabled, false);
});

test('面板 RPC：external.* 与 evolution.convertExternalMemory / markExternalDuplicate 经 cdp-bridge 转发', async () => {
  const env = setupEnv('tg-ext-rpc-');
  writeMemories(env.memDir, { 'r.md': memoryMd({ name: 'RPC 外部记忆', body: '正文。' }) });
  recordWorkspaceMeta(env.wsHash, { workspaceRoot: env.wsNorm, dataDir: env.dataDir });
  const supervisor = createServerSupervisor({ dataDir: env.dataDir });
  const bridge = createCdpBridge({
    dataDir: env.dataDir,
    appDataDir: join(env.base, 'antigravity'),
    claudeConfigDir: env.claudeDir,
    supervisor,
    portFile: join(env.base, 'missing-port')
  });
  try {
    const st = await bridge.dispatchRpc('external.getStatus', {});
    assert.equal(st.sources[0].id, 'claude');
    assert.equal(st.sources[0].hint.show, true);
    const on = await bridge.dispatchRpc('external.setEnabled', { sourceId: 'claude', enabled: true });
    assert.equal(on.enabled, true);
    assert.equal(on.source.counts.imported, 1);
    const ext = externalRows(env.dataDir)[0];
    await assert.rejects(
      () => bridge.dispatchRpc('evolution.markExternalDuplicate', { id: ext.id, filePath: join(env.base, 'x.md') }),
      (e) => e.code === 'READ_ONLY',
      '外部记忆本身不做重复标注'
    );
    const conv = await bridge.dispatchRpc('evolution.convertExternalMemory', { id: ext.id });
    assert.equal(conv.ok, true);
    const mark = await bridge.dispatchRpc('evolution.markExternalDuplicate', { id: ext.id, filePath: join(env.base, 'notes.md'), section: '小节' });
    assert.equal(mark.ok, true);
    const hints = await bridge.dispatchRpc('external.listProjectRuleHints', {});
    assert.ok(Array.isArray(hints.items));
    const needConfirm = await bridge.dispatchRpc('external.addProjectRuleReference', { workspaceRoot: env.ws });
    assert.equal(needConfirm.requiresConfirmation, true);
    await assert.rejects(() => bridge.dispatchRpc('external.setEnabled', { sourceId: 'nope', enabled: true }), (e) => e.code === 'INVALID_PARAMS');
    const off = await bridge.dispatchRpc('external.setEnabled', { sourceId: 'claude', enabled: false });
    assert.equal(off.enabled, false);
  } finally {
    await bridge.stop();
    await supervisor.stopAll();
  }
});
