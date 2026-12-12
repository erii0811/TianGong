/**
 * 天工（TianGong）脱敏出错时的安全结果（W1 修复第 2 轮追加项）：注入一条会抛错的识别规则，核对三类调用方都不把原文送出或当作干净
 * - 识别函数：findCredentials 按整段含凭据返回、redactCredentials 整段换成占位、深度脱敏与触发器合并识别同样处理；通用隐私脱敏
 *   （诊断导出、本地检索索引）出错时整段换成占位
 * - 送达：情境提醒与 memory_get 读到的记忆正文整段换成占位，钩子照常返回、不阻断
 * - 入库：线索队列与库、提案、内部写入的记忆不含原文；memory_save 拒收
 * - 扫描清洗：识别出错的内容计入扫描（不报 0），清洗不改写原文、报失败；去掉故障后清洗成功、扫描为 0
 * - 全部凭据样本为合成值（不对应任何真实账号），使用独立临时目录
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { EVOLUTION_SCHEMA_VERSION } from '../src/core/evolution-contract.mjs';
import {
  createInboxProposal,
  getEvolutionDbPath,
  listProjectMemories,
  mergePendingSignalsFile,
  openEvolutionDb,
  upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { appendPendingSignal, getPendingSignalsPath } from '../src/core/friction-log.mjs';
import { serializeMemoryFile } from '../src/core/memory-files.mjs';
import { getMemories, saveMemory } from '../src/core/memory-service.mjs';
import {
  CREDENTIAL_RULES,
  REDACTION_ERROR_ID,
  REDACTION_ERROR_LABEL,
  REDACTION_ERROR_TEXT,
  SECRET_PATTERNS,
  SENSITIVE_REDACTION_ERROR_TEXT,
  detectCredentialLabel,
  findContextualTriggerCredentials,
  findCredentials,
  redactCredentialText,
  redactCredentials,
  redactCredentialsDeep,
  redactIndexSecrets,
  redactSensitiveObject,
  redactSensitiveText
} from '../src/core/privacy-redact.mjs';
import { redactAllSecrets, scanAllSecrets } from '../src/core/secret-maintenance.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { getMemoryIndexPathForHook } from '../src/modules/quota-guard/memory-delivery.mjs';

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// 合成凭据样本（仅测试用）与触发注入故障的标记
const PW = 'Pz8!kLm2Qa';
const GH = 'ghp_' + 'Q7w3E9r1T5y2U8i4O6p0A1s3D5f7G9h2J4k6';
const FAULT = 'TGFAULT7Q';

/**
 * 注入故障：指定规则遇到带标记的文本时抛错（模拟规则在某类输入上出错），返回恢复函数
 */
function injectRuleFault(ruleId = 'secret_assignment') {
  const rule = CREDENTIAL_RULES.find((r) => r.id === ruleId);
  assert.ok(rule, `规则 ${ruleId} 存在`);
  const original = rule.find;
  rule.find = function faultyFind(text) {
    if (String(text).includes(FAULT)) throw new Error('注入的规则错误');
    return original.call(this, text);
  };
  return () => {
    rule.find = original;
  };
}

function withFault(fn, ruleId) {
  const restore = injectRuleFault(ruleId);
  try {
    return fn();
  } finally {
    restore();
  }
}

test('识别函数出错不返回原文：findCredentials 按整段含凭据、redactCredentials 整段占位、深度脱敏与触发器合并识别同样处理；没有故障的文本照常脱敏', () => {
  withFault(() => {
    const text = `${FAULT} sqlcmd -S . -U sa -P "${PW}"`;
    const found = findCredentials(text);
    assert.deepEqual(found, [{ id: REDACTION_ERROR_ID, label: REDACTION_ERROR_LABEL, start: 0, end: text.length }]);
    assert.equal(detectCredentialLabel(text), REDACTION_ERROR_LABEL);
    const red = redactCredentials(text);
    assert.equal(red.text, REDACTION_ERROR_TEXT);
    assert.equal(red.failed, true);
    assert.equal(red.count, 1);
    assert.equal(redactCredentialText(text), REDACTION_ERROR_TEXT);

    const deep = redactCredentialsDeep({ cmd: text, note: '普通说明', nested: [{ msg: `${FAULT} token ${GH}` }] });
    assert.equal(deep.failed, true);
    assert.equal(deep.value.cmd, REDACTION_ERROR_TEXT);
    assert.equal(deep.value.note, '普通说明', '没出错的字段照常保留');
    assert.equal(JSON.stringify(deep.value).includes(PW) || JSON.stringify(deep.value).includes(GH), false);

    const spans = findContextualTriggerCredentials({ title: `sqlcmd ${FAULT}`, body: '连接测试库' }, [`-P ${PW}`, 'npm test', '']);
    assert.equal(spans[0][0].label, REDACTION_ERROR_LABEL);
    assert.equal(spans[1][0].failed, true, '合并识别出错时每条非空触发器都按含凭据处理');
    assert.deepEqual(spans[2], []);

    // 没有触发故障的文本不受影响
    assert.equal(redactCredentials(`sqlcmd -S . -U sa -P "${PW}"`).text, 'sqlcmd -S . -U sa -P "[已脱敏:口令]"');
    assert.equal(redactCredentials(`sqlcmd -S . -U sa -P "${PW}"`).failed, undefined);
  });

  // 通用隐私脱敏（诊断导出、本地检索索引）：注入一条读取时抛错的模式
  const bad = { label: '注入故障' };
  Object.defineProperty(bad, 're', { get() { throw new Error('注入的模式错误'); } });
  SECRET_PATTERNS.push(bad);
  try {
    assert.equal(redactSensitiveText(`token ${GH}`), SENSITIVE_REDACTION_ERROR_TEXT);
    assert.deepEqual(redactSensitiveObject({ a: `token ${GH}` }), { a: SENSITIVE_REDACTION_ERROR_TEXT }, '对象里逐个字符串整段换成占位');
    assert.equal(redactIndexSecrets(`token ${GH}`), '[secret]');
  } finally {
    SECRET_PATTERNS.pop();
  }
  assert.equal(redactSensitiveText('plain').includes('REDACTED'), false, '移除故障后恢复正常');
});

function createHookFixture() {
  const root = makeTempDir('tg-failsafe-hook-');
  const workspaceRoot = join(root, 'workspace');
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'agy');
  const configRoot = join(root, 'config');
  const memDir = join(root, 'manual-memory');
  for (const d of [workspaceRoot, dataDir, appDataDir, configRoot, memDir]) mkdirSync(d, { recursive: true });
  const wsHash = workspaceHash(workspaceRoot);
  return {
    workspaceRoot,
    wsHash,
    dataDir,
    memDir,
    configRoot,
    appDataDir,
    writeIndex(entries) {
      const indexPath = getMemoryIndexPathForHook(wsHash, { dataDir });
      mkdirSync(dirname(indexPath), { recursive: true });
      writeFileSync(indexPath, JSON.stringify({ schemaVersion: EVOLUTION_SCHEMA_VERSION, generatedMs: Date.now(), workspaceHash: wsHash, entries }), 'utf8');
    }
  };
}

function indexEntry(id, overrides = {}) {
  return {
    id,
    scope: 'project_private',
    stackTag: '',
    memoryType: 'lesson',
    category: '',
    tier: 'T2',
    pinned: false,
    title: `记忆 ${id}`,
    description: '',
    guidance: `第 ${id} 条记忆的要点。`,
    bodyFull: '',
    howToApply: '',
    hosts: [],
    filePath: '',
    sourceRef: '',
    sourceType: 'native',
    pathGlobs: [],
    errorHashes: [],
    errorCategories: [],
    commands: [],
    behaviors: [],
    keywords: [],
    lastHitMs: 0,
    updatedMs: 1000 + id,
    ...overrides
  };
}

test('送达调用方：识别出错时情境提醒与 memory_get 把记忆正文整段换成占位，钩子照常返回、不阻断', () => {
  const env = createHookFixture();
  const entry = indexEntry(61, { title: '发版同步版本号', keywords: ['发版', '版本号'] });
  entry.filePath = join(env.memDir, '61-manual.md');
  writeFileSync(entry.filePath, serializeMemoryFile({
    id: 61,
    title: '发版同步版本号',
    memoryType: 'lesson',
    scope: 'project_private',
    body: `发版前登录：${FAULT} sqlcmd -S . -U sa -P "${PW}"`,
    why: '版本号要一致',
    howToApply: '发版时',
    createdMs: Date.parse('2026-12-10T00:00:00Z'),
    updatedMs: Date.parse('2026-12-10T00:00:00Z')
  }), 'utf8');
  env.writeIndex([entry]);
  const now = Date.parse('2026-12-13T02:00:00Z');
  const opts = { dataDir: env.dataDir, appDataDir: env.appDataDir, now, perfNow: () => 1000, agConfigRoot: env.configRoot };

  const res = withFault(() => dispatchHookEvent('PreInvocation', {
    conversationId: 'conv-fault', rootConversationId: 'conv-fault', workspacePaths: [env.workspaceRoot],
    invocationNum: 0, initialNumSteps: 30, lastUserInput: '准备发版，记得同步版本号'
  }, opts));
  const injected = (res?.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
  assert.match(injected, /#61 /, '钩子照常返回并送达提醒');
  assert.ok(injected.includes(REDACTION_ERROR_TEXT), '出错的正文换成占位说明');
  assert.equal(injected.includes(PW), false, '不送出口令原文');

  // memory_get：记忆文件被手工写进凭据
  const dataDir = makeTempDir('tg-failsafe-get-');
  const ws = join(makeTempDir('tg-failsafe-get-ws-'), 'Repo');
  mkdirSync(ws, { recursive: true });
  const saved = saveMemory({ type: 'lesson', title: '构建前清缓存', body: '先删 dist 再构建', workspaceRoot: ws }, { dataDir, actor: 'model' });
  assert.equal(saved.ok, true);
  writeFileSync(saved.filePath, readFileSync(saved.filePath, 'utf8').replace('先删 dist 再构建', `先删 dist 再构建，${FAULT} 发布令牌 ${GH}`), 'utf8');
  const got = withFault(() => getMemories({ ids: [saved.id] }, { dataDir }));
  assert.equal(got.ok, true);
  assert.equal(JSON.stringify(got).includes(GH), false, 'memory_get 不返回原文');
  assert.ok(JSON.stringify(got).includes(REDACTION_ERROR_TEXT));
});

test('入库调用方：识别出错时线索队列与库、提案、内部写入的记忆都不含原文，memory_save 拒收，写入照常完成', () => {
  const dataDir = makeTempDir('tg-failsafe-ingest-');
  const ws = join(makeTempDir('tg-failsafe-ingest-ws-'), 'Repo');
  mkdirSync(ws, { recursive: true });
  const cmd = `${FAULT} sqlcmd -S . -U sa -P "${PW}"`;
  withFault(() => {
    appendPendingSignal({ signalType: 'cmd_fail', conversationId: 'conv-f', target: cmd, payload: { command: cmd, output: `failed: ${cmd}` }, ts: Date.now() }, { dataDir });
    assert.equal(readFileSync(getPendingSignalsPath(dataDir), 'utf8').includes(PW), false, '待归并队列');
    mergePendingSignalsFile({ dataDir, skipIfLocked: false });
    const prop = createInboxProposal({
      targetKind: 'memory_global',
      workspaceHash: '',
      title: `登录失败 ${FAULT}`,
      rationale: cmd,
      evidence: { quote: cmd },
      draftPayload: { title: '查库先确认实例名', guidance: cmd }
    }, { dataDir, skipIfLocked: false });
    assert.ok(prop.id > 0, '提案照常写入');
    const up = upsertProjectMemory({ scope: 'global', title: '查库先确认实例名', guidance: `密码是 ${PW} ${FAULT}`, keywords: [`${FAULT} 关键词`, 'sqlcmd'] }, { dataDir });
    assert.ok(up.id > 0, '内部写入照常完成');
    const mem = listProjectMemories({ dataDir, ids: [up.id] })[0];
    assert.deepEqual(mem.keywords, ['sqlcmd'], '识别出错的触发器不入库');
    const rejected = saveMemory({ type: 'lesson', title: '查库', body: cmd, workspaceRoot: ws }, { dataDir, actor: 'model' });
    assert.equal(rejected.code, 'SECRET_DETECTED', 'memory_save 拒收');
  });
  const db = new DatabaseSync(getEvolutionDbPath(dataDir), { readOnly: true });
  try {
    const dump = [
      ...db.prepare('SELECT target, payload_json FROM friction_signals').all().map((r) => `${r.target}\n${r.payload_json}`),
      ...db.prepare('SELECT title, rationale, evidence_json, draft_payload_json FROM evolution_inbox').all().map((r) => Object.values(r).join('\n')),
      ...db.prepare('SELECT title, guidance FROM project_memories').all().map((r) => Object.values(r).join('\n'))
    ].join('\n');
    assert.equal(dump.includes(PW), false, '库里不得有原文');
    assert.ok(dump.includes(REDACTION_ERROR_TEXT), '出错的字段以占位入库');
  } finally {
    db.close();
  }
});

test('扫描清洗调用方：识别出错的内容计入扫描、清洗不改写原文并报失败；去掉故障后清洗成功、扫描为 0', () => {
  const base = makeTempDir('tg-failsafe-scan-');
  const dataDir = join(base, 'plugin-data');
  const ws = join(base, 'Repo');
  mkdirSync(ws, { recursive: true });
  const saved = saveMemory({ type: 'lesson', title: '构建前清缓存', body: '先删 dist 再构建', workspaceRoot: ws }, { dataDir, actor: 'model' });
  assert.equal(saved.ok, true);
  const faultyCell = `${FAULT} redis-cli -h 10.0.0.5 -a 5566778899 ping`;
  const db = openEvolutionDb({ dataDir });
  db.prepare("INSERT INTO friction_signals (uid, ts, signal_type, target, payload_json) VALUES ('fault-1', 1, 'cmd_fail', ?, '{}')").run(faultyCell);
  db.prepare("INSERT INTO friction_signals (uid, ts, signal_type, target, payload_json) VALUES ('plain-1', 2, 'cmd_fail', ?, '{}')").run(`docker login -u bob -p ${PW} x`);
  db.close();
  const memText = readFileSync(saved.filePath, 'utf8').replace('先删 dist 再构建', `先删 dist 再构建，${FAULT} 密码是 ${PW}`);
  writeFileSync(saved.filePath, memText, 'utf8');
  const stateFile = join(dataDir, 'friction-collector-state.json');
  const stateText = JSON.stringify({ sessions: { c1: { recentFailedCmds: [{ command: `${FAULT} curl -u bob:${PW} x`, errorSummary: 'x' }] } } });
  writeFileSync(stateFile, stateText, 'utf8');

  withFault(() => {
    const scan = scanAllSecrets({ dataDir });
    assert.ok(scan.database.total >= 2, `库扫描不报 0：${JSON.stringify(scan.database.byTable)}`);
    assert.ok(scan.database.findings.some((f) => f.labels.includes(REDACTION_ERROR_LABEL)), '识别出错的单元格以出错类别计入');
    assert.ok(scan.memoryFiles.total >= 1, '记忆文件计入');
    assert.ok(scan.hostCaches.total >= 1, '宿主缓存计入');
    const cleaned = redactAllSecrets({ dataDir, now: Date.now() });
    assert.equal(cleaned.ok, false, '有识别出错的内容时清洗报失败');
    assert.ok(cleaned.database.failed.some((f) => f.table === 'friction_signals'), JSON.stringify(cleaned.database.failed));
    assert.ok(cleaned.memoryFiles.failed >= 1);
    assert.ok(cleaned.hostCaches.failed >= 1);
  });
  // 清洗不改写识别出错的内容（不把用户数据整段换成占位）；其余单元格照常清洗
  const check = new DatabaseSync(getEvolutionDbPath(dataDir), { readOnly: true });
  try {
    assert.equal(check.prepare("SELECT target FROM friction_signals WHERE uid = 'fault-1'").get().target, faultyCell);
    assert.equal(check.prepare("SELECT target FROM friction_signals WHERE uid = 'plain-1'").get().target, 'docker login -u bob -p [已脱敏:口令] x');
  } finally {
    check.close();
  }
  assert.equal(readFileSync(saved.filePath, 'utf8'), memText, '记忆文件不被整篇改写');
  assert.equal(readFileSync(stateFile, 'utf8'), stateText, '宿主缓存不被整篇改写');

  // 去掉故障后：清洗成功、扫描为 0，内容其余部分保留
  const again = redactAllSecrets({ dataDir, now: Date.now() + 1000 });
  assert.equal(again.ok, true, JSON.stringify({ db: again.database.failed, files: again.memoryFiles, caches: again.hostCaches }));
  assert.equal(scanAllSecrets({ dataDir }).total, 0);
  const after = new DatabaseSync(getEvolutionDbPath(dataDir), { readOnly: true });
  try {
    assert.equal(after.prepare("SELECT target FROM friction_signals WHERE uid = 'fault-1'").get().target, `${FAULT} redis-cli -h 10.0.0.5 -a [已脱敏:口令] ping`);
  } finally {
    after.close();
  }
  assert.ok(existsSync(saved.filePath));
  assert.equal(readFileSync(saved.filePath, 'utf8').includes(PW), false);
  assert.ok(readFileSync(saved.filePath, 'utf8').includes('先删 dist 再构建'), '清洗只替换凭据本体');
});
