/**
 * 第 2 轮横向复查：结构化凭据清洗必须保留业务数据，短参数使用触发器语境。
 * 全部测试在临时目录操作，凭据与路径均为合成样本。
 */
import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  getMemoryIndexPath, listProjectMemories, openEvolutionDb, rebuildAllMemoryIndexes,
  redactEvolutionSecrets, scanEvolutionSecrets, upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { validateMemoryPatch, validateMemorySaveInput } from '../src/core/memory-routing.mjs';
import { getMemories } from '../src/core/memory-service.mjs';
import { redactCredentialsDeep, REDACTION_ERROR_TEXT } from '../src/core/privacy-redact.mjs';
import { redactCell, redactTextFile, scanTextFile } from '../src/core/secret-scan.mjs';

const PW = 'Pz8!kLm2Qa';
const DIGITS = '5566778899';
const TOKEN = 'ghp_' + 'Q7w3E9r1T5y2U8i4O6p0A1s3D5f7G9h2J4k6';

function tempData(t) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-secret-rules-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('SA-20 深层凭据计入文件与单元格，清洗保留所有自有键、正常内容和 UTF-8 BOM', (t) => {
  let payload = {
    ['__proto__']: { field: '正常业务属性', raw: TOKEN },
    prototype: { constructor: [null, true, 12, '保留文本'] },
    constructor: '业务构造器',
    ordinary: { keep: 1, raw: TOKEN }
  };
  for (let i = 0; i < 32; i += 1) payload = { nested: [payload, i] };
  const file = join(tempData(t), 'proposals.json');
  writeFileSync(file, JSON.stringify(payload));
  assert.equal(scanTextFile(file).count, 2, '无浅层凭据时仍需识别');
  const before = JSON.stringify({ outer: TOKEN, payload });
  writeFileSync(file, '\uFEFF' + before);
  const result = redactTextFile(file);
  assert.equal(result.changed, true);
  assert.equal(result.count, 3);
  const after = readFileSync(file, 'utf8');
  assert.equal(after[0], '\uFEFF');
  const expected = JSON.parse(before.replaceAll(TOKEN, '[已脱敏:令牌]'));
  assert.deepEqual(JSON.parse(after.slice(1)), expected);
  assert.deepEqual(JSON.parse(redactCell(before).text), expected);
  assert.equal(scanTextFile(file).count, 0);
  assert.equal(redactTextFile(file).changed, false);
  assert.equal(readFileSync(file, 'utf8'), after);
});

test('SA-20 脱敏键与既有键同名时不覆盖任一业务值，__proto__ 是数据属性', () => {
  const raw = {
    [TOKEN]: 1, '[已脱敏:令牌]': 2, '[已脱敏:令牌]#2': 3,
    ['__proto__']: { keep: '内容', apiToken: PW }, constructor: 4, prototype: 5
  };
  const result = redactCredentialsDeep(raw);
  assert.equal(result.count, 2);
  assert.equal(Object.getPrototypeOf(result.value), Object.prototype);
  assert.equal(result.value.keep, undefined);
  assert.deepEqual(result.value, {
    '[已脱敏:令牌]#3': 1, '[已脱敏:令牌]': 2, '[已脱敏:令牌]#2': 3,
    ['__proto__']: { keep: '内容', apiToken: '[已脱敏:口令]' }, constructor: 4, prototype: 5
  });
  assert.equal(raw.__proto__.apiToken, PW, '不改写调用方对象');
});

test('SA-20 结构化口令中的反斜杠、换行、引号和长取值均整体脱敏，引用和计数保持原值', () => {
  const input = {
    DB_PASSWORD: PW + '\\test', API_TOKEN: PW + '\r\n' + PW, client_secret: PW + '"abc',
    passphrase: PW + "'123", dbPass: PW + '$'.repeat(300), password: 'Q1'.repeat(400),
    plain: { maxToken: 200000, apiToken: '${MY_TOKEN}', password: '[已脱敏:口令]', GOOGLE_APPLICATION_CREDENTIALS: 'C:\\keys\\sa.json' }
  };
  const result = redactCredentialsDeep(input);
  assert.equal(result.count, 6);
  assert.deepEqual(result.value.plain, input.plain);
  for (const key of ['DB_PASSWORD', 'API_TOKEN', 'client_secret', 'passphrase', 'dbPass', 'password']) {
    assert.equal(result.value[key], '[已脱敏:口令]', key);
  }
  assert.equal(redactCredentialsDeep(result.value).count, 0);
});

test('SA-20 极深数组不用调用栈，重复引用逐处处理，循环标记失败并保留安全字段', () => {
  const shared = { keep: '业务值', password: PW };
  let raw = [shared, shared];
  for (let i = 0; i < 12000; i += 1) raw = [raw];
  const result = redactCredentialsDeep(raw);
  assert.equal(result.count, 2);
  let cursor = result.value;
  for (let i = 0; i < 12000; i += 1) cursor = cursor[0];
  assert.deepEqual(cursor, Array(2).fill({ keep: '业务值', password: '[已脱敏:口令]' }));
  shared.self = shared;
  const cycle = redactCredentialsDeep(shared);
  assert.equal(cycle.failed, true);
  assert.deepEqual(cycle.value, { keep: '业务值', password: '[已脱敏:口令]', self: REDACTION_ERROR_TEXT });
});

test('SA-20 单个属性读取失败时保留其余字段，故障属性与异常详情不泄漏', () => {
  const raw = { id: 1, nested: { get bad() { throw new Error(TOKEN); }, password: PW, keep: '内容' } };
  const result = redactCredentialsDeep(raw);
  assert.equal(result.failed, true);
  assert.deepEqual(result.value, { id: 1, nested: { bad: REDACTION_ERROR_TEXT, password: '[已脱敏:口令]', keep: '内容' } });
});

test('SA-24 触发器修订快照、送达索引和无标题的提案补丁均使用短参数规则', () => {
  const triggers = [{ kind: 'keyword', value: `-a ${DIGITS}` }, { kind: 'command', value: `-P ${PW}` }];
  const raw = [
    { title: '记忆', triggers },
    { title: '记忆', bodyFull: '正文', keywords: [`-P ${PW}`, '-P 5432'] },
    { patch: { triggers } },
    { triggers: { keywords: [`-a ${DIGITS}`] } }
  ];
  const red = redactCredentialsDeep(raw);
  assert.equal(red.count, 6);
  assert.deepEqual(red.value, JSON.parse(JSON.stringify(raw).replaceAll(PW, '[已脱敏:口令]').replaceAll(DIGITS, '[已脱敏:口令]')));
  assert.equal(redactCredentialsDeep(red.value).count, 0);
});

test('SA-24 去重、转小写与错误回显前检查触发器和标识字段', () => {
  const base = { type: 'lesson', title: '验证', body: '正文' };
  const host = TOKEN.toLowerCase().slice(0, 28);
  for (const extra of [{ hosts: [host] }, { triggers: { errorCategories: [`-P ${PW}`] } },
    { triggers: { keywords: [`-A ${DIGITS}`, `-a ${DIGITS}`] } }]) {
    for (const result of [validateMemorySaveInput({ ...base, ...extra }), validateMemoryPatch({ reason: '修订', ...extra })]) {
      assert.equal(result.code, 'SECRET_DETECTED');
      assert.equal([host, PW, DIGITS].some((v) => result.message.includes(v)), false);
    }
  }
  assert.equal(validateMemorySaveInput({ ...base, workspaceRoot: `D:/repo/${TOKEN}` }).code, 'SECRET_DETECTED');
});

test('SA-24 内部写入剔除孤立凭据，旧触发器和修订可扫描清洗，读取、FTS、重建索引无残留', (t) => {
  const dataDir = tempData(t);
  const safe = ['-p 8080', '-P 5432', 'npm test'];
  const unsafe = [`-P ${PW}`, `-a ${DIGITS}`];
  const { id } = upsertProjectMemory({ scope: 'global', title: '记忆', guidance: '正文', keywords: [...unsafe, ...safe] }, { dataDir });
  assert.ok(id > 0);
  assert.deepEqual(listProjectMemories({ dataDir, ids: [id] })[0].keywords, safe);
  const db = openEvolutionDb({ dataDir });
  try {
    for (const value of unsafe) {
      db.prepare("INSERT INTO memory_triggers (memory_id,kind,value,evidence_json,created_ms) VALUES (?,'keyword',?,'{}',1)").run(id, value);
    }
    db.prepare("INSERT INTO memory_revisions (memory_id, ts, action, after_json) VALUES (?,1,'save',?)")
      .run(id, JSON.stringify({ title: '记忆', keywords: [...unsafe, ...safe] }));
  } finally {
    db.close();
  }
  const got = getMemories({ ids: [id] }, { dataDir });
  assert.equal(got.items.length, 1);
  assert.equal(JSON.stringify(got).includes(PW), false);
  assert.equal(JSON.stringify(got).includes(DIGITS), false);
  assert.equal(scanEvolutionSecrets({ dataDir }).total, 4);
  assert.equal(redactEvolutionSecrets({ dataDir, skipIfLocked: false }).ok, true);
  assert.equal(scanEvolutionSecrets({ dataDir }).total, 0);
  assert.deepEqual(listProjectMemories({ dataDir, ids: [id] })[0].keywords, safe);
  rebuildAllMemoryIndexes({ dataDir, now: Date.now() });
  const index = readFileSync(getMemoryIndexPath('_global', dataDir), 'utf8');
  const check = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const revision = check.prepare('SELECT after_json FROM memory_revisions WHERE memory_id=?').get(id).after_json;
    const extra = check.prepare('SELECT extra FROM memories_fts WHERE rowid=?').get(id).extra;
    for (const value of [index, revision, extra]) {
      assert.ok(value.includes('npm test'));
      assert.equal(value.includes(PW) || value.includes(DIGITS), false);
    }
  } finally {
    check.close();
  }
});
