/** 第四轮脱敏边界。仅使用合成数据，命令字符串均不执行。 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mergePendingSignalsFile, openEvolutionDb } from '../src/core/evolution-store.mjs';
import { appendPendingSignal, getPendingSignalsPath } from '../src/core/friction-log.mjs';
import { validateMemoryPatch, validateMemorySaveInput } from '../src/core/memory-routing.mjs';
import { findCredentials, redactCredentials, redactCredentialsDeep, redactIndexSecrets } from '../src/core/privacy-redact.mjs';

const A = 'A8xG92HkLw5';
const B = 'q7BxN2zT9y';
const C = 'Bp8Ua4vZq1s';
const MASK = '[已脱敏:口令]';

function checkSecret(text, secret) {
  const start = text.indexOf(secret);
  assert.notEqual(start, -1);
  assert.deepEqual(findCredentials(text).map((s) => [s.start, s.end]), [[start, start + secret.length]], text);
  const expected = text.replace(secret, MASK);
  assert.equal(redactCredentials(text).text, expected, text);
  assert.equal(redactCredentialsDeep({ text }).value.text, expected, text);
  assert.equal(redactIndexSecrets(text), text.replace(secret, '[secret]'), text);
  assert.deepEqual(findCredentials(expected), [], text);
  assert.equal(validateMemorySaveInput({ type: 'reference', title: '合成', body: text }).code, 'SECRET_DETECTED', text);
  assert.equal(validateMemoryPatch({ reason: '复核', body: text }).code, 'SECRET_DETECTED', text);
}

function checkNormal(text) {
  assert.deepEqual(findCredentials(text), [], text);
  assert.equal(redactCredentials(text).text, text, text);
  assert.equal(redactCredentialsDeep({ text }).value.text, text, text);
  assert.equal(redactIndexSecrets(text), text, text);
  assert.equal(validateMemorySaveInput({ type: 'reference', title: '合成', body: text }).ok, true, text);
  assert.equal(validateMemoryPatch({ reason: '复核', body: text }).ok, true, text);
}

function checkStored(payload, expected) {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-redact-r4-'));
  try {
    appendPendingSignal({ signalType: 'cmd_fail', conversationId: 'check', target: 'check', payload, ts: Date.now() }, { dataDir });
    const queue = readFileSync(getPendingSignalsPath(dataDir), 'utf8');
    assert.deepEqual(JSON.parse(queue).payload, expected);
    assert.equal(mergePendingSignalsFile({ dataDir, skipIfLocked: false }).inserted, 1);
    const db = openEvolutionDb({ dataDir, readOnly: true });
    try {
      const cell = db.prepare('SELECT payload_json FROM friction_signals WHERE conversation_id=?').get('check');
      assert.deepEqual(JSON.parse(cell.payload_json), expected);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

test('W1R4-25 明确口令字段中的中英混合值在队列及入库前整体替换', () => {
  const value = 'Z6bY02m!Kx流云07';
  const env = { DB_PASSWORD: value };
  checkStored({ env }, { env: { DB_PASSWORD: MASK } });
  for (const v of [value, value.replace('流云', 'KK'), '夏日' + A, A + '秋风', 'A1xx 流云456', value.replace('流云', '验证')]) {
    assert.deepEqual(redactCredentialsDeep({ DB_PASSWORD: v }).value, { DB_PASSWORD: MASK });
    checkSecret(JSON.stringify({ DB_PASSWORD: v }), v);
  }
  for (const text of [
    '请输入密码', '请设置至少12位的密码', '密码长度不少于 10 位', '第2版Password说明', '需包含大写A和小写a以及数字123',
    '请使用 Hunter2024 密码', '配置在 C:/说明/key.txt', '{{ 口令 }}', '<替换密码123>'
  ]) {
    assert.deepEqual(redactCredentialsDeep({ DB_PASSWORD: text }).value, { DB_PASSWORD: text });
    checkNormal(JSON.stringify({ DB_PASSWORD: text }));
  }
});

const prefixes = [
  ['$ ', ''], ['bash -c "', '"'], ['[INFO] ', ''], ["sh -c '", "'"], ['命令：', ''],
  ['user@host:~$ ', ''], ['Run ', ''], ['2026-12-13 12:35:02 INFO ', ''], ['cmd: ', ''], ['sudo -u ops ', ''], ['', '']
];

test('W1R4-26 日志、提示符及 shell 包装的 sudo 区分开关和取值', () => {
  checkSecret('请执行sudo --non-interactive mysql -uroot -p' + A, A);
  for (const [before, after] of prefixes) {
    for (const sw of ['--non-interactive', '-n', '-nu root', '--user=ops -n']) {
      checkSecret(before + 'sudo ' + sw + ' mysql -uroot -p' + A + after, A);
    }
    checkNormal(before + 'sudo --user mongo ssh server -p 2222' + after);
    checkNormal(before + 'docker run --name mongo -p 27017 mongo' + after);
  }
});

test('W1R4-27 SSH 组合短选项、中文路径及嵌套命令保留主机位置', () => {
  checkNormal('试试ssh mongo -p 2222');
  for (const [before, after] of prefixes) {
    for (const cmd of [
      'ssh mongo -p 2222', 'ssh server -p 2222', 'docker run -h mongo -p 27017 mongo',
      'ssh -4i test.pem mongo -p 2222', 'ssh -4o ConnectTimeout=25 mongo -p 2222',
      'ssh -4 -i test.pem mongo -p 2222', 'ssh -i "密钥 文件" mongo -p 2222', 'ssh -i 密钥.pem mongo -p 2222',
      'ssh -o "ProxyCommand=ssh -W %h:%p jump" mongo -p 2222', 'ssh -i "密钥; a && b" mongo -p 2222'
    ]) checkNormal(before + cmd + after);
    checkSecret(before + 'ssh mongo mysql -p' + A + after, A);
    checkSecret(before + 'ssh -4i test.pem server mysql -p' + A + after, A);
  }
  checkNormal('docker run -dh mongo -p 27017 image');
  checkNormal('docker run --label "a=1;b=2" -h mongo -p 27017 image');
  checkNormal('ssh -4itest.pem mongo -p 2222');
  checkSecret('ssh -v -o "ProxyCommand=ssh -W %h:%p jump" mongo mysql -p' + A, A);
});

function literalForms(value) {
  for (const text of [
    'sqlcmd -U sa -P "' + value + '"', 'DB_PASS="' + value + '"', '密码是 "' + value + '"',
    '<add value="' + value + '" key="DbPassword"/>', 'db.example.invalid:5432:shop:svc:' + value,
    'db:5432:shop:svc:' + value
  ]) checkSecret(text, value);
  assert.equal(redactCredentialsDeep({ DB_PASS: value }).value.DB_PASS, MASK);
}

test('W1R4-28 字面口令保留分段填充与空白，比较表达式仍放行', () => {
  for (const middle of ['== ', '==', '==\t', '==  ']) {
    literalForms(A + middle + B);
    literalForms(A + middle + B + '==');
  }
  literalForms(A + ' $' + B);
  for (const v of [
    'x === 42 && enabled', 'option1 == option2', 'userId == user123', 'getPassword(1, 2)',
    'process.env.DB_PASS || fallback', '$env:DB_PASS || fallback1', '$env:APP1 ?? value'
  ]) {
    checkNormal('DB_PASS="' + v + '"');
  }
});

test('W1R4-29 .pgpass 独占行末字段带点分片段时队列和库不留尾段', () => {
  const prefix = 'db.example.invalid:5432:shop:svc:';
  for (const value of [A + ' ' + B + '.Abc', A + ' ' + B + '.com', A + '.' + B + ' ' + A, A + ' ' + B + '.']) {
    checkStored({ command: prefix + value }, { command: prefix + MASK });
    for (const host of ['db.example.invalid', 'db', 'localhost', '*']) {
      const text = host + ':5432:shop:svc:' + value;
      checkSecret(text, value);
      checkSecret('配置：' + text + '\r\n下一行', value);
    }
  }
  checkSecret('说明 ' + prefix + A + ' 下一段', A);
  checkNormal('说明 db:5432:shop:svc:' + A + ' 下一段');
  checkNormal('db:5432:shop:svc:process.env.DB_PASS');
});

test('W1R4-30 查询与请求头中的长选项文字放行，外部参数仍拒收', () => {
  for (const flag of ['--password', '--profile']) {
    for (const v of ['demo2026', 'alias42']) {
      const query = 'sqlcmd -Q "select 1 as [' + flag + ' ' + v + ']"';
      const header = 'curl -H "X-Debug: ' + flag + ' ' + v + ' here"';
      checkNormal(query);
      checkNormal(header + ' https://svc.invalid');
      checkSecret(query + ' -P ' + C, C);
      checkSecret(header + ' --password ' + C + ' https://svc.invalid', C);
      checkSecret('curl --password ' + C + header.slice(4), C);
      checkSecret('db --password ' + C + ' && ' + query, C);
    }
  }
  for (const text of [
    'mysql -e "select 1 as [--password test2026]"', 'curl --header "X-Test: --password test2026 here"',
    'sqlcmd -Q \\"select 1 as [--password test2026]\\"', "curl -H 'X-Debug: --password=alias42 here'",
    'sqlcmd -Q "select 1; select 2 as [--password alias42]"'
  ]) checkNormal(text);
  checkSecret('bash -c "db --password ' + C + '"', C);
  checkSecret('sqlcmd -Q "select 1" --password ' + C, C);
  checkSecret('curl -H "X-Debug: broken\nother --password ' + C, C);
  checkSecret('curl -H "X: 1" --header "X: --password alias42 here" --password ' + C, C);
});

test('W1R4-31 赋值只在同层匹配引号闭合，其他引号与反斜杠属于字面值', () => {
  for (const v of [C + "'xyz", C + '\\xyz', C + 'xyz', C + '\\"abc', C + '\\\\', A + ' ' + B + "'a", A + ' ' + B + '\\z']) {
    checkSecret('DB_PASS="' + v + '"', v);
    checkSecret('config DB_PASS="' + v + '" keep=1', v);
  }
  checkSecret("DB_PASS='" + C + '"xyz' + "'", C + '"xyz');
  for (const v of [C + '"xyz', C + '\\xyz', C + "'xyz"]) {
    let json = JSON.stringify({ DB_PASS: v, keep: true });
    let secret = JSON.stringify(v).slice(1, -1);
    for (let i = 0; i < 4; i += 1) {
      checkSecret(json, secret);
      json = JSON.stringify(json);
      secret = JSON.stringify(secret).slice(1, -1);
    }
  }
  checkNormal('DB_PASS="broken\nsecond line"');
  checkNormal('DB_PASS="C:\\keys\\auth.json"');
  checkNormal('DB_PASS="$env:DB_PASS"');
});

test('W1R4-32 已定界口令允许 ! 和 - 开头，仍排除开关、取反及变量', () => {
  for (const prefix of ['!', '-', '']) {
    const v = prefix + C;
    for (const text of [
      "sqlcmd -P '" + v + "'", "DB_PASS='" + v + "'", '密码是 “' + v + '”',
      'db.example.invalid:5432:shop:svc:' + v, '<add key="DbPassword" value="' + v + '"/>'
    ]) checkSecret(text, v);
    literalForms(prefix + A + ' ' + B);
  }
  for (const text of [
    'DB_PASS=!enabled', 'DB_PASS=-12345678', 'db --password --skip-check', 'DB_PASS="!isValid2"',
    'sqlcmd -P "--no-password"', '密码是 “-Password”', 'password="!process.env.DB_PASS"', 'DB_PASS="!$enabled"',
    'DB_PASS="!hasAccess12"', 'DB_PASS="!$env:Pass12"', 'DB_PASS="!process.env.Pass12"'
  ]) checkNormal(text);
});
