/** 第五轮凭据边界回归。命令只作文本处理，所有取值均为合成数据。 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergePendingSignalsFile, openEvolutionDb } from '../src/core/evolution-store.mjs';
import { appendPendingSignal, getPendingSignalsPath } from '../src/core/friction-log.mjs';
import { validateMemoryPatch, validateMemorySaveInput } from '../src/core/memory-routing.mjs';
import { findCredentials, redactCredentials, redactCredentialsDeep, redactIndexSecrets } from '../src/core/privacy-redact.mjs';

const MASK = '[已脱敏:口令]';
const MIXED = 'kLtQwpXu9';
const SECOND = 'q7BxN2zT9y';

function check(text, value) {
  const start = value ? text.indexOf(value) : 0;
  assert.ok(start >= 0);
  const expected = value ? text.replace(value, MASK) : text;
  const spans = findCredentials(text).map(({ start, end }) => [start, end]);
  assert.deepEqual(spans, value ? [[start, start + value.length]] : [], text);
  assert.equal(redactCredentials(text).text, expected, text);
  assert.equal(redactCredentialsDeep({ text }).value.text, expected, text);
  assert.equal(redactIndexSecrets(text), value ? text.replace(value, '[secret]') : text, text);
  assert.deepEqual(findCredentials(expected), [], text);
  const save = validateMemorySaveInput({ type: 'reference', title: '合成', body: text });
  const patch = validateMemoryPatch({ reason: '核对', body: text });
  for (const result of [save, patch]) {
    if (value) assert.equal(result.code, 'SECRET_DETECTED', text);
    else assert.equal(result.ok, true, text);
  }
}

function checkLiteral(value) {
  for (const text of [
    'DB_PASS="' + value + '"', 'sqlcmd -P "' + value + '"', '密码是 “' + value + '”',
    '<add key="DbPassword" value="' + value + '"/>', 'db:5432:shop:svc:' + value
  ]) check(text, value);
  assert.equal(redactCredentialsDeep({ DB_PASS: value }).value.DB_PASS, MASK);
}

test('W1R5-16 结构化口令按整体混合度判断，汉字和数字不依赖固定位置', () => {
  const ascii = 'Z6bY02m!KxKK07';
  for (const i of [0, 2, 3, 6, 8, 9]) {
    for (const j of [3, 6, 10, 11]) {
      if (j <= i) continue;
      const chars = [...ascii];
      chars[i] = '流';
      chars[j] = '云';
      const v = chars.join('');
      assert.equal(redactCredentialsDeep({ env: { DB_PASSWORD: v } }).value.env.DB_PASSWORD, MASK, v);
      check(JSON.stringify({ DB_PASSWORD: v }), v);
    }
  }
  for (const v of ['请使用 Hunter2024 密码', '第2版Password说明', '需包含大写A和小写a以及数字123', '按文档配置OAuth2', '{{ 口令 }}']) {
    check(JSON.stringify({ DB_PASSWORD: v }));
    assert.equal(redactCredentialsDeep({ DB_PASSWORD: v }).value.DB_PASSWORD, v);
  }
  checkLiteral('流云' + MIXED);
  checkLiteral('流云' + SECOND);
});

test('W1R5-17 先去掉终端提示符，目录名不参与解析 sudo 的选项和实际命令', () => {
  for (const dir of ['git', 'env', 'ssh', 'bin/git', 'docker', 'echo', 'mongo']) {
    for (const prompt of ['user@host:~/' + dir + ' $ ', 'host:~/' + dir + '# ', 'PS C:/work/' + dir + '> ']) {
      check(prompt + 'sudo --non-interactive mysql -uroot -p' + MIXED, MIXED);
      check(prompt + 'ssh mongo -p 2222');
      check(prompt + 'git show mongo -p 2222');
    }
  }
  check('[INFO] git sudo --non-interactive mysql -uroot -p' + MIXED, MIXED);
  check('[BUILD] git sudo -n mysql -p' + SECOND, SECOND);
  check('[INFO] git show mongo -p 2222');
  check('git show mongo -p 2222');
});

test('W1R5-18 转义空白与引号都能组成一个 SSH 参数，主机与远程命令分别处理', () => {
  for (const arg of ['-i my\\ key', '-4i 密钥\\ 文件', '-i"my key"', '-o ProxyCommand=ssh\\ jump', '-i a\\ b\\ c', '-i "my key"']) {
    check('ssh ' + arg + ' mongo -p 2222');
    check('ssh ' + arg + ' server mysql -p' + MIXED, MIXED);
  }
  check('ssh -i a\\\\ mongo -p 2222');
});

test('W1R5-19 明确口令内的分段填充与独立比较运算符分开处理', () => {
  for (const first of [MIXED, '9kLtQwpXu', 'AzbYlmNqw']) {
    for (const delimiter of ['== ', '==\t', '==  ']) checkLiteral(first + delimiter + SECOND);
  }
  for (const v of ['option1 == option2', 'a1== b2', 'x === 42 && enabled', 'userId == user123']) check('DB_PASS="' + v + '"');
});

test('W1R5-20 独占行的 .pgpass 末字段一次遮盖，内部标点和空格不截断', () => {
  for (const host of ['db', 'db.invalid', 'localhost', '*']) {
    for (const tail of ['.Abc[2]', '[2]', '.Abc{2}', '/t.Abc', '\\\\t.Abc', ' [2]', ' | [x]']) {
      const v = MIXED + ' ' + SECOND + tail;
      check('配置：' + host + ':5432:shop:svc:' + v + '\r\n下一行', v);
    }
    for (const ref of ['process.env.DB_PASS', '${DB_PASSWORD}', '{{ env.password }}', 'config.passwords[2]']) {
      check(host + ':5432:shop:svc:' + ref);
    }
  }
  check('说明 db.invalid:5432:shop:svc:' + MIXED + ' 结束', MIXED);
  checkLiteral(MIXED + '.Abc[2]');
  checkLiteral(MIXED + '.Abc');
  for (const v of ['config.passwords[2]', 'process.env.PASS12', 'App2024.Settings', 'D:/dir/Pass12.txt']) {
    check('DB_PASS="' + v + '"');
  }
});

test('W1R5-21 组合短选项中头与查询仍是完整参数，外部口令不豁免', () => {
  for (const cmd of ['curl -sH', 'curl -fsSH', 'curl -vkH', 'curl --header', 'mysql -se']) {
    for (const q of ['"', "'", '\\"']) {
      const inner = cmd + ' ' + q + 'X-Debug: --password alias42 here' + q;
      check(inner);
      check(inner + ' --password ' + MIXED, MIXED);
      check(inner + ' && db --password ' + MIXED, MIXED);
    }
  }
  check('curl -sH"X-Debug: --password alias42 here" https://svc.invalid');
});

test('W1R5-22 PowerShell 单引号与 JSON 的转义规则独立，闭合后保留其他字段', () => {
  for (const suffix of ['\\', '`', '"foo`', '\\`', "''more", '\\\\']) {
    const v = MIXED + suffix;
    check("$env:DB_PASS = '" + v + "'; $keep = 'yes'", v);
    let raw = JSON.stringify({ DB_PASS: v, keep: 'yes' });
    let encoded = JSON.stringify(v).slice(1, -1);
    for (let i = 0; i < 4; i += 1) {
      check(raw, encoded);
      raw = JSON.stringify(raw);
      encoded = JSON.stringify(encoded).slice(1, -1);
    }
  }
  for (const v of [MIXED + '`"tail', MIXED + '\\', MIXED + '``']) {
    check('$env:DB_PASS = "' + v + '"; $keep = "yes"', v);
  }
});

test('W1R5-23 已定界口令允许前置标点与末位数字，变量和命令开关不误收', () => {
  for (const first of ['!', '-']) {
    for (const v of [MIXED, '9kLtQwpXu', 'kltqwp4xu9']) checkLiteral(first + v);
  }
  for (const v of ['!isValid2', '!$env:Pass12', '!process.env.Pass12', '--skip-check', '--timeout=2468', '-Password']) {
    check('DB_PASS="' + v + '"');
  }
});

test('W1R5-16、20 结构化口令和连接记录在真实队列、归并后数据库内均不残留片段', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-privacy-'));
  try {
    const prefix = 'db.invalid:5432:shop:svc:';
    const payload = { env: { DB_PASSWORD: 'Z6流Y02云!KxKK07' }, command: prefix + MIXED + ' ' + SECOND + '.Abc[2]' };
    const expected = { env: { DB_PASSWORD: MASK }, command: prefix + MASK };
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
});
