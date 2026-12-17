/** W2a 复查回归。合成字面量只作文本输入。 */
import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { CREDENTIAL_RULES, findCredentials, redactCredentialText, redactCredentialsDeep, redactIndexSecrets } from '../src/core/privacy-redact.mjs';
import { validateMemorySaveInput } from '../src/core/memory-routing.mjs';

function padded(length) {
  const pieces = Array.from({ length: Math.ceil(length / 32) }, (_, i) => createHash('sha256').update('unit-' + i).digest());
  return Buffer.concat(pieces).subarray(0, length).toString('base64');
}

function check(prefix, value, suffix = '') {
  const text = prefix + value + suffix;
  const expected = prefix + '[已脱敏:口令]' + suffix;
  assert.deepEqual(findCredentials(text).map(({ start, end }) => [start, end]), [[prefix.length, prefix.length + value.length]]);
  assert.equal(redactCredentialText(text), expected);
  assert.equal(redactCredentialsDeep({ quote: text }).value.quote, expected);
  assert.equal(redactIndexSecrets(text), prefix + '[secret]' + suffix);
  assert.equal(validateMemorySaveInput({ type: 'reference', title: '验证', body: text }).code, 'SECRET_DETECTED');
  assert.deepEqual(findCredentials(expected), []);
}

for (const n of [32, 190, 404, 512, 901]) {
  const value = padded(n);
  test(`中文口令或令牌末尾的 Base64 填充保留在替换范围内，长度 ${value.length}`, () => {
    for (const prefix of ['密码：', '密钥为 ', '令牌：', '账号/密码：svc/']) check(prefix, value, '，下一项');
  });
  test(`Windows 口令参数按完整值识别，长度 ${value.length}`, () => {
    for (const prefix of ['tool /p:', 'tool /pwd:', 'tool /pass:']) check(prefix, value, ' /next');
    check('tool /pwd:"', value, '" /next');
  });
}

test('带填充的纯字母串与以斜杠起头的 Base64 也可以是口令', () => {
  for (const prefix of ['密码：', 'app /pwd:']) {
    check(prefix, 'AKw'.repeat(14) + 'A=');
    check(prefix, '/' + padded(32).slice(1));
  }
});

for (const length of [31, 32, 404]) {
  test(`相同 ${length} 字节的标准和 URL 安全 Base64 均连同填充一起遮蔽`, () => {
    const bytes = Buffer.from(padded(length), 'base64');
    bytes.set([0x73, 0xf8, 0xfe]); // 同时覆盖 +、/ 和对应的 -、_
    const standard = bytes.toString('base64');
    const safe = standard.replaceAll('+', '-').replaceAll('/', '_');
    assert.ok(safe.includes('-') && safe.includes('_') && safe.endsWith('='));
    assert.equal(safe.replace(/=+$/, ''), bytes.toString('base64url'));
    for (const value of [standard, safe]) {
      for (const prefix of ['密码：', '令牌为 ', '账号/密码：svc/', 'app /pwd:', 'app /p:']) {
        check(prefix, value, ' 下一项');
      }
    }
    for (const text of [
      'msbuild /p:Build_Mode=Release /t:Build', 'app /p:Artifact_Id=' + safe,
      'https://cdn.invalid/items/' + safe, '密码：https://host.invalid/path?q=' + safe
    ]) assert.deepEqual(findCredentials(text), []);
  });
}

for (const op of ['&&', '||']) {
  test(`明确 Shell 赋值后跟 ${op} 和下一条命令，保留操作符和命令`, () => {
    for (const prefix of ['export DB_PASS=', 'DB_PASS=', 'API_TOKEN=', '未验证。 export db_pass=', '执行 `DB_PASS=', '$env:DB_PASS=']) {
      check(prefix, padded(404), ' ' + op + ' npm test');
      check(prefix, 'Sm9aK2vV', op + 'npm test');
    }
  });
}

for (const separator of [';', '|', '&&']) {
  test(`截断的短参数引号内有 ${separator}，包括尾段在内遮至行尾`, () => {
    for (const first of ['Jk7jNb54', padded(190), 'Kp7jNb54'.repeat(150)]) {
      const value = first + separator + padded(404);
      for (const prefix of ['sqlcmd -P "', "mysql -p'", 'sqlcmd -P \\"', 'curl -u svc:"', 'curl -u "svc:', 'net user svc "']) {
        check(prefix, value, '\r\n下一行');
      }
      check('sqlcmd -P "', value, '" -d shop; echo keep');
    }
  });
}

test('属性、普通表达式、引用、查询和计数保持原文', () => {
  for (const text of [
    'msbuild /p:Configuration=Release /t:Build', 'msbuild /p:ProjectName=', '工具 /p:Name=Value',
    'const auditPass = violations === 0 && !hasStall;', 'var pass = !notRecovered && hasRec;',
    'const DB_PASS=enabledFlag && valid', 'DB_PASS=$env:PASS && npm test', '令牌：300000',
    'const DB_PASS=enabledFlag || valid', 'const auditPass=violations||hasRec', 'DB_PASS=$env:PASS || npm test',
    'sqlcmd -Q "select 1; select -P alias42"', 'sqlcmd -Q "select 1"; echo -P alias42'
  ]) assert.deepEqual(findCredentials(text), []);
});

test('连接串长反斜杠后还有普通字符，沿用逐规则 50k 输入 100ms 预算', () => {
  const rule = CREDENTIAL_RULES.find(r => r.id === 'connection_string_password');
  const input = 'Server=db;Password="' + '\\'.repeat(50000) + '7";Database=x';
  let best = Infinity;
  for (let i = 0; i < 3; i += 1) {
    const before = performance.now();
    rule.find(input);
    best = Math.min(best, performance.now() - before);
  }
  assert.ok(best < 100, `单项最短耗时 ${best.toFixed(1)}ms`);
});
