/**
 * 记忆与提炼的凭据落点。样本均为合成值，检查任意连续八字残片，避免先截断后脱敏。
 */
import './helpers/isolate-tiangong-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runEvolutionCli } from '../src/cli/evolution-cli.mjs';
import { encodeClaudeProjectPath, parseClaudeMemoryFile } from '../src/core/claude-source.mjs';
import { applyInboxProposalDecision, triggerSemanticEvolveSession, validateProposalInput } from '../src/core/evolution-engine.mjs';
import {
  createInboxProposal, getEvolutionDbPath, insertFrictionSignals, insertMemoryEventInTx, listInboxProposals,
  listProjectMemories, openEvolutionDb, readWorkspaceMeta, rebuildAllMemoryIndexes, recordWorkspaceMeta, redactEvolutionSecrets,
  updateMemoryContent, upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { buildEvolveRoundPrompt } from '../src/core/evolve-workspace.mjs';
import { readExternalImportState, setExternalSourceEnabled, syncExternalSource } from '../src/core/external-sources.mjs';
import {
  getMemories, materializeMemoryFile, reconcileMemoryFiles, redactMemoryFileSecrets, scanMemoryFileSecrets
} from '../src/core/memory-service.mjs';
import { buildCorrectionProposal, buildIntentProposal } from '../src/core/memory-intent.mjs';
import { REPO_REL } from '../src/core/repo-tiangong.mjs';
import {
  getGlobalMemoryDir, readTiangongConfig, resolveTiangongHomeForData, updateTiangongConfig
} from '../src/core/tiangong-home.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

const token = 'ghp_' + 'Q7w3E9r1T5y2U8i4O6p0A1s3D5f7G9h2J4k6';
const password = 'Pz8!kLm2Qa';
const clip = (n) => 'x'.repeat(n - 15) + ' ' + token;
const tick = String.fromCharCode(96);
const quoted = tick + password + tick;
function clean(value, where) {
  const text = (typeof value === 'string' ? value : JSON.stringify(value)).toLowerCase();
  for (const secret of [token, password]) {
    for (let i = 0; i <= secret.length - 8; i++) {
      assert.equal(text.includes(secret.slice(i, i + 8).toLowerCase()), false, where);
    }
  }
}
function write(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}
function cleanFiles(root) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    clean(entry.name, '目录或文件名');
    if (entry.isDirectory()) cleanFiles(path);
    if (entry.isFile()) clean(readFileSync(path, 'latin1'), '文件内容或库字节');
  }
}
function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'tg-secmem-'));
  t.after(() => rmSync(base, { force: true, recursive: true }));
  const dataDir = join(base, 'data');
  const workspaceRoot = join(base, 'repo');
  const claudeConfigDir = join(base, 'claude');
  const home = resolveTiangongHomeForData(dataDir);
  mkdirSync(workspaceRoot);
  mkdirSync(dataDir);
  const cli = async (...args) => {
    let output = '';
    const code = await runEvolutionCli([...args, '--json'], { dataDir, stdout: (v) => { output += v; } });
    clean(output, args[0]);
    return { code, json: JSON.parse(output) };
  };
  return { dataDir, workspaceRoot, home, workspaceRoots: [workspaceRoot], adapterOpts: { claudeConfigDir }, cli };
}

for (const [field, targetKind, draftPayload] of [
  ['pkg', 'memory_global', { guidance: '普通', codeAnchors: [{ pkg: clip(128) }] }],
  ['routeKind', 'memory_global', { guidance: '普通', routeKind: clip(40) }],
  ['settingPath', 'tiangong_calibration', { reason: '检查', settingPath: clip(160) }]
]) {
  test('SA-01 提案标识截断前拒收 ' + field, async (t) => {
    const { dataDir, workspaceRoot, cli } = fixture(t);
    const proposal = { targetKind, title: field, draftPayload, rationale: '合成' };
    const file = join(workspaceRoot, 'test.json');
    write(file, JSON.stringify([proposal]));
    const result = await cli('import-proposals', '--workspace', workspaceRoot, '--file', file);
    assert.equal(result.code, 1);
    assert.equal(result.json.rejected.length, 1);
    assert.equal(listInboxProposals({ dataDir }).length, 0);
    cleanFiles(dataDir);
  });
}

test('SA-01 修订来源先脱敏再截断，普通标识保持原值', (t) => {
  fixture(t);
  const patch = { triggers: [{ kind: 'keyword', value: 'normal', evidence: { from: clip(40) } }] };
  const result = validateProposalInput({
    title: '样例', rationale: 'r', targetKind: 'memory_update', draftPayload: { memoryId: 1, action: 'update', reason: '更正', patch }
  });
  assert.equal(result.ok, true);
  clean(result, 'evidence.from');
  const draftPayload = { guidance: '普通', codeAnchors: [{ pkg: '@scope/lib' }], routeKind: 'normal' };
  const ok = validateProposalInput({ title: '正常', rationale: 'r', targetKind: 'memory_global', draftPayload });
  assert.equal(ok.value.draftPayload.routeKind, 'normal');
  assert.deepEqual(ok.value.draftPayload.codeAnchors, draftPayload.codeAnchors);
});

test('SA-02 CLI 提案拒绝、旧库 list、非法参数与含凭据路径的 scan 不回显', async (t) => {
  const { dataDir, workspaceRoot, cli } = fixture(t);
  const file = join(workspaceRoot, 'test.json');
  write(file, JSON.stringify([{ targetKind: token }]));
  assert.equal((await cli('import-proposals', '--workspace', workspaceRoot, '--file', file)).code, 1);
  const proposal = createInboxProposal({
    title: '标题', targetKind: 'memory_global', workspaceHash: workspaceHash(workspaceRoot), rationale: '样例', draftPayload: {}
  }, { dataDir });
  const db = openEvolutionDb({ dataDir });
  db.prepare('UPDATE evolution_inbox SET title=? WHERE id=?').run(token, proposal.id);
  db.close();
  assert.equal((await cli('list', '--workspace', workspaceRoot)).json.count, 1);
  assert.notEqual((await cli(token)).code, 0);
  const root = join(workspaceRoot, token);
  mkdirSync(root);
  assert.notEqual((await cli('scan', '--workspace', root)).code, 0);
});

test('SA-02 含凭据路径不组装提炼命令、不启动会话', async (t) => {
  const ctx = fixture(t);
  const workspaceRoot = join(ctx.workspaceRoot, token);
  mkdirSync(workspaceRoot);
  const prompt = buildEvolveRoundPrompt({ workspaceRoot, runDir: 'run', cliPath: 'tool' });
  clean(prompt, 'prompt');
  assert.doesNotMatch(prompt, /import-proposals/);
  const result = await triggerSemanticEvolveSession({ ...ctx, workspaceRoot, settings: {}, env: {} });
  assert.equal(result.code, 'SECRET_DETECTED');
  clean(result, '启动结果');
});

test('SA-03 反引号取词保留密码上下文、普通关键词和路径', (t) => {
  fixture(t);
  for (const text of ['密码：', '口令是 ', 'env DB_PASSWORD=', 'sqlcmd -P ']) {
    const line = text + quoted;
    const parsed = parseClaudeMemoryFile('---\nname: ' + line + '\ndescription: ' + line + '\n---\n' + line + '\n' +
      tick + 'normal' + tick + ' ' + tick + 'src/file.mjs' + tick);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.memory.keywords, ['normal']);
    assert.deepEqual(parsed.memory.pathGlobs, ['src/file.mjs']);
    clean(parsed, '反引号');
  }
});

test('SA-03 Claude 描述与正文拆开的命令参数不作为触发器', (t) => {
  fixture(t);
  const parsed = parseClaudeMemoryFile('---\nname: 普通\ndescription: sqlcmd -P\n---\n' + quoted + '\n说明');
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.memory.keywords, []);
  clean(parsed, '字段组合');
});

test('SA-03/04 Claude 跳过敏感文件名，同步正常来源不复制口令，旧解析缓存重新取词', (t) => {
  const ctx = fixture(t);
  const folder = join(ctx.adapterOpts.claudeConfigDir, 'projects', encodeClaudeProjectPath(ctx.workspaceRoot), 'memory');
  write(join(folder, token + '.md'), '保留来源');
  write(join(folder, 'normal.md'), '密码：' + quoted + '\n' + tick + 'normal' + tick);
  assert.equal(setExternalSourceEnabled('claude', true, ctx).ok, true);
  const sync = syncExternalSource('claude', ctx);
  assert.equal(sync.counts.imported, 1);
  assert.equal(sync.counts.skipped, 1);
  const rows = listProjectMemories({ dataDir: ctx.dataDir, sourceType: 'external' });
  assert.deepEqual(rows[0].keywords, ['normal']);
  clean(getMemories({ ids: [rows[0].id] }, ctx), 'memory_get');
  cleanFiles(ctx.dataDir);
  assert.equal(readFileSync(join(folder, token + '.md'), 'utf8'), '保留来源');
  const state = readExternalImportState('claude', ctx);
  state.version = 1;
  write(join(ctx.home, 'state', 'imports', 'claude.json'), JSON.stringify(state));
  const db = openEvolutionDb(ctx);
  db.prepare("UPDATE memory_triggers SET value=? WHERE memory_id=? AND kind='keyword'").run(password, rows[0].id);
  db.close();
  assert.equal(syncExternalSource('claude', ctx).counts.read, 1);
  assert.deepEqual(listProjectMemories({ dataDir: ctx.dataDir, ids: [rows[0].id] })[0].keywords, ['normal']);
  assert.equal(syncExternalSource('claude', ctx).counts.read, 0);
});

test('SA-03 清理旧 Claude 取词和修订，不动新缓存、手工触发器及记忆正文', (t) => {
  const ctx = fixture(t);
  const folder = join(ctx.adapterOpts.claudeConfigDir, 'projects', encodeClaudeProjectPath(ctx.workspaceRoot), 'memory');
  write(join(folder, 'legacy.md'), '旧正文 ' + tick + 'legacy' + tick);
  write(join(folder, 'safe.md'), '新正文 ' + tick + 'current' + tick);
  assert.equal(setExternalSourceEnabled('claude', true, ctx).ok, true);
  assert.equal(syncExternalSource('claude', ctx).counts.imported, 2);
  const legacy = listProjectMemories({ dataDir: ctx.dataDir, sourceType: 'external' }).find((m) => m.title === 'legacy');
  assert.equal(setExternalSourceEnabled('claude', false, ctx).ok, true);
  const db = openEvolutionDb(ctx);
  try {
    const ev = { importer: 'claude', fileName: 'legacy.md' };
    db.prepare('UPDATE project_memories SET source_evidence_json=? WHERE id=?').run(JSON.stringify(ev), legacy.id);
    db.prepare('UPDATE memory_triggers SET value=? WHERE memory_id=?').run(password, legacy.id);
    db.prepare("INSERT INTO memory_triggers (memory_id, kind, value, evidence_json, created_ms) VALUES (?, 'keyword','manual','{}',1)").run(legacy.id);
    const revision = db.prepare('SELECT id, after_json FROM memory_revisions WHERE memory_id=?').get(legacy.id);
    const snap = JSON.parse(revision.after_json);
    snap.sourceEvidence = ev;
    snap.triggers[0].value = password;
    snap.triggers.push({ kind: 'keyword', value: 'manual', evidence: {} });
    db.prepare('UPDATE memory_revisions SET after_json=? WHERE id=?').run(JSON.stringify(snap), revision.id);
    db.prepare('UPDATE memories_fts SET extra=? WHERE rowid=?').run(password, legacy.id);
  } finally {
    db.close();
  }
  const res = redactEvolutionSecrets(ctx);
  assert.equal(res.ok, true);
  assert.equal(res.droppedTriggers, 1);
  const checked = openEvolutionDb(ctx);
  try {
    const snap = JSON.parse(checked.prepare('SELECT after_json FROM memory_revisions WHERE memory_id=?').get(legacy.id).after_json);
    assert.deepEqual(snap.triggers.map((t) => t.value), ['manual']);
    assert.match(snap.body, /旧正文/);
    assert.deepEqual(checked.prepare('SELECT value FROM memory_triggers ORDER BY value').all().map((t) => t.value), ['current', 'manual']);
    clean(checked.prepare('SELECT extra FROM memories_fts').all(), '旧 FTS');
  } finally {
    checked.close();
  }
  assert.equal(redactEvolutionSecrets(ctx).droppedTriggers, 0);
  cleanFiles(ctx.dataDir);
});

test('SA-04/05 新写入与修订的元数据不进入库字节、记忆文件、索引和 memory_get', (t) => {
  const ctx = fixture(t);
  const extras = { stackTag: token, category: token, hosts: [token, 'ag'], codeAnchors: [{ pkg: token }, { pkg: 'lib' }] };
  const { id } = upsertProjectMemory({ scope: 'global', title: '正常', guidance: '普通记录', ...extras }, ctx);
  assert.ok(id > 0);
  assert.equal(materializeMemoryFile(id, {}, ctx).ok, true);
  assert.equal(updateMemoryContent(id, { ...extras, body: '已修改' }, ctx).ok, true);
  rebuildAllMemoryIndexes(ctx);
  const [m] = listProjectMemories({ dataDir: ctx.dataDir, ids: [id] });
  assert.ok(m.hosts.includes('ag'));
  assert.deepEqual(m.codeAnchors, [{ pkg: 'lib' }]);
  clean(getMemories({ ids: [id] }, ctx), 'memory_get');
  cleanFiles(ctx.dataDir);
});

test('SA-04 旧库字段、手工文件名与外部来源路径不进入输出，不将占位路径用于读写', (t) => {
  const ctx = fixture(t);
  const { id } = upsertProjectMemory({ scope: 'global', title: '保留', guidance: '旧记录' }, ctx);
  assert.equal(materializeMemoryFile(id, {}, ctx).ok, true);
  const [m] = listProjectMemories({ dataDir: ctx.dataDir, ids: [id] });
  const renamed = join(dirname(m.filePath), token + '.md');
  renameSync(m.filePath, renamed);
  const oldBytes = readFileSync(renamed);
  reconcileMemoryFiles(ctx);
  assert.deepEqual(readFileSync(renamed), oldBytes);
  assert.equal(listProjectMemories({ dataDir: ctx.dataDir, ids: [id] }).length, 1);
  clean(readFileSync(getEvolutionDbPath(ctx.dataDir), 'latin1'), '拒绝挂接敏感文件名');
  const db = openEvolutionDb(ctx);
  db.prepare('UPDATE project_memories SET file_path=?, hosts_json=?, category=? WHERE id=?')
    .run(renamed, JSON.stringify([token]), token, id);
  db.close();
  rebuildAllMemoryIndexes(ctx);
  const result = getMemories({ ids: [id] }, ctx);
  assert.equal(result.items[0].filePath, '');
  clean(result, '旧库 memory_get');
  cleanFiles(join(ctx.dataDir, 'projects'));
  assert.equal(updateMemoryContent(id, { filePath: renamed }, ctx).ok, false);
  assert.equal(upsertProjectMemory({ title: '拒收', sourceType: 'external', externalRef: renamed }, ctx).id, null);
});

test('SA-05 工作区采用摘要目录，旧库标题生成的文件名、MEMORY.md 不含破碎令牌', (t) => {
  const ctx = fixture(t);
  const workspaceRoot = join(ctx.workspaceRoot, token);
  mkdirSync(workspaceRoot);
  const hash = workspaceHash(workspaceRoot);
  assert.equal(recordWorkspaceMeta(hash, { dataDir: ctx.dataDir, workspaceRoot }), true);
  const meta = readWorkspaceMeta(hash, ctx);
  assert.equal(meta.workspaceRoot, '');
  cleanFiles(ctx.dataDir);
  const { id } = upsertProjectMemory({ scope: 'global', title: '原题', guidance: '存量正文' }, ctx);
  const db = openEvolutionDb(ctx);
  db.prepare('UPDATE project_memories SET title=? WHERE id=?').run(clip(40), id);
  db.close();
  assert.equal(materializeMemoryFile(id, {}, ctx).ok, true);
  cleanFiles(getGlobalMemoryDir(ctx.home));
  clean(getMemories({ ids: [id] }, ctx), '旧标题');
});

test('SA-07 线索标识和记忆账本字段使用相同摘要，保持幂等与关联', (t) => {
  const ctx = fixture(t);
  const { id } = upsertProjectMemory({ scope: 'global', title: '普通', guidance: '记录' }, ctx);
  const signal = { uid: token, signalType: 'cmd_fail', conversationId: token, fingerprint: token, workspaceHash: token };
  assert.equal(insertFrictionSignals([signal, signal], ctx).inserted, 1);
  const db = openEvolutionDb(ctx);
  try {
    insertMemoryEventInTx(db, { memoryId: id, eventType: token, conversationId: token, parentConversationId: token,
      channel: token, workspaceHash: token, detail: { mode: clip(40) } });
    const s = db.prepare('SELECT * FROM friction_signals').get();
    const e = db.prepare('SELECT * FROM memory_events').get();
    assert.equal(s.conversation_id, e.conversation_id);
    assert.ok(s.conversation_id);
    clean([s, e], '标识与账本');
  } finally {
    db.close();
  }
});

test('SA-07 兜底补记标题先脱敏，证据中的路径和会话标识不回显', (t) => {
  const ctx = fixture(t);
  const proposal = buildIntentProposal({ conversationId: token, quote: '记一下 ' + clip(36), writes: [join(ctx.workspaceRoot, token)] });
  clean(proposal, '补记提案');
  clean(buildCorrectionProposal({ conversationId: token, quote: '密码：' + password }), '纠正提案');
});

test('SA-04/24 报错签名和触发器在裁剪前过滤，普通端口号保留', (t) => {
  const ctx = fixture(t);
  const { id } = upsertProjectMemory({ title: '检查', scope: 'global', guidance: '普通记录',
    errorSignatures: [clip(160)], keywords: ['-P ' + password, '-a 5566778899', '-p 8080', '-P 443'] }, ctx);
  const [row] = listProjectMemories({ dataDir: ctx.dataDir, ids: [id] });
  assert.deepEqual(row.keywords, ['-p 8080', '-P 443']);
  cleanFiles(ctx.dataDir);
});

for (const [name, targetKind, draftPayload, old] of [
  ['memory', 'memory_shared', { guidance: '新条目' }, JSON.stringify({ version: 1, entries: [{ title: '旧', guidance: token }] })],
  ['hygiene', 'hygiene_rule', { pattern: 'abc', message: '普通', severity: 'warn' }, JSON.stringify({ customRules: [], extra: { password } })],
  ['reviewChecklist', 'checklist_item', { heading: '核对', item: '新增' }, '# 检查\r\n- ' + token + '\r\n']
]) {
  test('SA-11 审批保留含凭据的旧文件和待审状态 ' + name, (t) => {
    const ctx = fixture(t);
    const file = join(ctx.workspaceRoot, REPO_REL[name]);
    write(file, old);
    const hash = workspaceHash(ctx.workspaceRoot);
    const p = createInboxProposal({ workspaceHash: hash, title: '新增提案', rationale: '合成', targetKind, draftPayload }, ctx);
    const res = applyInboxProposalDecision({ ...ctx, proposalId: p.id, decision: 'approved' });
    assert.equal(res.reason, 'secret_detected');
    assert.equal(readFileSync(file, 'utf8'), old);
    assert.equal(listInboxProposals({ dataDir: ctx.dataDir, status: 'pending' }).length, 1);
    assert.equal(listProjectMemories({ dataDir: ctx.dataDir }).length, 0);
  });
}

test('SA-11/12 配置含凭据时不合并写盘，损坏配置只保留原件', (t) => {
  const { home } = fixture(t);
  const path = join(home, 'config.json');
  for (const buf of [Buffer.from('{' + token), Buffer.from('{' + token, 'utf16le')]) {
    write(path, buf);
    const res = readTiangongConfig(home);
    assert.equal(res.ok, false);
    assert.equal(res.backupPath, '');
    assert.equal(existsSync(join(home, 'backups')), false);
    assert.deepEqual(readFileSync(path), buf);
  }
  const existing = JSON.stringify({ extra: { password } });
  write(path, existing);
  assert.equal(updateTiangongConfig({ dirVersion: 4 }, home).ok, false);
  assert.equal(readFileSync(path, 'utf8'), existing);
});

test('SA-17 超过 1 MiB 的记忆可见，损坏编码不误报完整扫描', (t) => {
  const ctx = fixture(t);
  const dir = getGlobalMemoryDir(ctx.home);
  write(join(dir, 'large.md'), 'a '.repeat(524289) + token);
  const res = scanMemoryFileSecrets(ctx);
  assert.equal(res.total, 1);
  assert.equal(res.ok, true);
  write(join(dir, 'broken.md'), Buffer.from([0xff, 0x66]));
  const partial = scanMemoryFileSecrets(ctx);
  assert.equal(partial.ok, false);
  assert.ok(partial.failed > 0);
});

test('SA-17 损坏数据库的 CLI 扫描退出码为失败', async (t) => {
  const { dataDir, cli } = fixture(t);
  write(getEvolutionDbPath(dataDir), 'invalid sqlite');
  const res = await cli('scan-secrets');
  assert.equal(res.code, 1);
  assert.equal(res.json.ok, false);
  assert.equal(res.json.clean, false);
});

test('SA-17 记忆扫描与清洗的字节预算一致，超限和配置路径保留原件', (t) => {
  const ctx = fixture(t);
  const file = join(getGlobalMemoryDir(ctx.home), 'entry.md');
  const text = '\uFEFF' + token + '\r\n';
  const maxBytes = Buffer.byteLength(text);
  write(file, text);
  const limited = { ...ctx, maxBytes: maxBytes - 1 };
  const under = scanMemoryFileSecrets(limited);
  assert.equal(under.clean, false);
  assert.equal(under.failures[0].reason, 'text_limit');
  assert.equal(redactMemoryFileSecrets(limited).ok, false);
  assert.equal(readFileSync(file, 'utf8'), text);
  assert.equal(scanMemoryFileSecrets({ ...ctx, maxBytes }).total, 1);
  assert.equal(redactMemoryFileSecrets({ ...ctx, maxBytes }).files, 1);
  assert.match(readFileSync(file, 'utf8'), /^\uFEFF\[已脱敏:[^\]]+\]\r\n$/);
  const meta = join(dirname(file), 'workspace.json');
  const original = JSON.stringify({ workspaceRoot: join(ctx.workspaceRoot, token) });
  write(meta, original);
  assert.equal(redactMemoryFileSecrets(ctx).ok, false);
  assert.equal(readFileSync(meta, 'utf8'), original);
});
