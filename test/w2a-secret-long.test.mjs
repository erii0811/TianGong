/** W2a 采集回归。只用合成文本，不执行命令。 */
import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  findCredentials, redactCredentialText, redactCredentialsDeep, redactIndexSecrets, redactTriggerValuesInContext
} from '../src/core/privacy-redact.mjs';
import { validateMemoryPatch, validateMemorySaveInput } from '../src/core/memory-routing.mjs';

const MASK = '[已脱敏:口令]';
const VALUE = 'Kp7jNb54'.repeat(150);

function check(prefix, value, suffix = '', mask = MASK) {
  const raw = prefix + value + suffix;
  const expected = prefix + mask + suffix;
  assert.deepEqual(findCredentials(raw).map(({ start, end }) => [start, end]), [[prefix.length, prefix.length + value.length]]);
  assert.equal(redactCredentialText(raw), expected);
  assert.equal(redactCredentialsDeep({ quote: raw }).value.quote, expected);
  assert.equal(redactIndexSecrets(raw), prefix + '[secret]' + suffix);
  assert.deepEqual(findCredentials(expected), []);
}

for (const length of [255, 256, 257, 511, 512, 513, 1200]) {
  const value = VALUE.slice(0, length);
  test(`命令行参数按完整边界脱敏，长度 ${length}`, () => {
    check('缺少数据库。 sqlcmd -P ', value, ' -Q "select 1"');
    check('mysql -p', value, ' shop');
    check('curl -u svc:', value, ' https://svc.invalid');
    check('net user svc ', value, ' /add');
    check('tool --password=', value, ' --verbose');
  });
  test(`中文标签与赋值按完整边界脱敏，长度 ${length}`, () => {
    check('缺少数据库。密码：', value, '，下一项');
    check('账号/密码：svc/', value, '\n下一行');
    check('DB_PASS=', value, ';keep=1');
  });
}

test('引号内跨过旧扫描上限的空格和语句分隔符属于同一个参数', () => {
  const value = VALUE.repeat(4) + ' ; | && ' + VALUE;
  for (const q of ['"', "'", '`', '\\"']) check('sqlcmd -P ' + q, value, q + ' -d shop; echo keep');
  check('密码为“', value, '” 下一项');
  check('DB_PASS="', value, '";keep=1');
  check('curl -u svc:"', value, '" https://svc.invalid');
});

test('单行引号未闭合时保护已采到的片段，保留下一行', () => {
  for (const length of [120, 512, 1200]) {
    for (const prefix of ['sqlcmd -P "', 'tool --password \\"', '密码是“', 'DB_PASS="']) {
      check(prefix, VALUE.slice(0, length), '\r\n下一行');
    }
  }
});

test('采集摘要截断前清理完整口令，触发器、记忆新建与修订共用同一结果', () => {
  const prefix = '缺少数据库。\nsqlcmd -P ';
  const raw = prefix + VALUE;
  assert.equal(redactCredentialText(raw).slice(0, 300), prefix + MASK);
  assert.deepEqual(redactTriggerValuesInContext({ body: 'sqlcmd' }, ['-P ' + VALUE, 'npm test']), ['-P ' + MASK, 'npm test']);
  assert.equal(validateMemorySaveInput({ type: 'reference', title: '验证', body: raw }).code, 'SECRET_DETECTED');
  assert.equal(validateMemoryPatch({ reason: '验证', body: raw }).code, 'SECRET_DETECTED');
});

test('带凭据 URL 的口令中还有 @，按完整主机分隔符替换', () => {
  check('redis://svc:', 'Kp7jNb54@' + VALUE.repeat(4), '@db.invalid:6379/1', '[已脱敏:连接串]');
});

test('完整 .pgpass 第五字段超过上限也不能只替换空格前的部分', () => {
  check('db.invalid:5432:shop:svc:', 'Kp7jNb54 ' + VALUE, '\n下一行');
});

test('已定界的口令字面量覆盖 XML、连接串与 PowerShell 长值', () => {
  check('<add key="DbPassword" value="', VALUE, '"/>');
  check('key="DbPassword" value="', VALUE, '"');
  check('Server=db;Password="', VALUE, '";Database=shop', '[已脱敏:连接串]');
  check('ConvertTo-SecureString "', VALUE, '" -AsPlainText');
  check("'", VALUE.repeat(4), "' | ConvertTo-SecureString -AsPlainText");
});

test('长查询、非口令选项、变量引用、文件路径和计数保持原文', () => {
  const query = 'sqlcmd -Q "select ' + VALUE.repeat(4) + ' -P ' + VALUE + ' --password ' + VALUE + '"';
  for (const input of [
    query, 'scp -P 2222 ' + VALUE, 'mkdir -p ' + VALUE, 'mysql --no-password ' + VALUE,
    'sqlcmd -P $env:' + VALUE, 'DB_PASS=./keys/' + VALUE + '.txt', '令牌：' + '7'.repeat(1200),
    'password="' + 'regular prose '.repeat(100) + '"', 'DB_PASS=<placeholder>'
  ]) {
    assert.deepEqual(findCredentials(input), []);
    assert.equal(redactCredentialText(input), input);
  }
  check(query + ' -P ', VALUE);
});

test('赋值标签和选项只是拼接代码时保留原文', () => {
  for (const text of [
    'Write-Output (" password=" + ($items | Get-Item).Length)',
    "'password='.repeat(5000)", "'sqlcmd -P ' + data", "'DB_PASS=\"' + 'a'.repeat(5000)"
  ]) assert.deepEqual(findCredentials(text), []);
});

test('反引号后的 JSON 边界不影响下一条命令，残缺引号不跳过后续选项', () => {
  const command = 'sqlcmd -P `' + VALUE + '`';
  const packet = JSON.stringify({ first: command, second: command, keep: 'ok' });
  assert.equal(redactCredentialText(packet), packet.replaceAll(VALUE, MASK));
  check('sqlcmd -P "unclosed -P ', '32567');
});
