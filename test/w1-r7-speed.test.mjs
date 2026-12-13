/** W1R6-03 首次报错提醒，在固定输入上计数，不用机器负载决定断言结果。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CREDENTIAL_RULES, findCredentials, redactCredentialText, redactCredentialsDeep, REDACTION_ERROR_TEXT
} from '../src/core/privacy-redact.mjs';

test('报错与提醒中没有规则起点的短字段，不执行全局正则扫描', t => {
  const fields = ['语法检查', 'pwsh_parser_error', "ParserError: Missing closing ')' in expression.", '先检查脚本中的括号。'];
  const exec = RegExp.prototype.exec;
  let scans = 0;
  const watch = t.mock.method(RegExp.prototype, 'exec', function (input) {
    if (this.global && fields.includes(input)) scans++;
    return exec.call(this, input);
  });
  const output = fields.map(redactCredentialText);
  watch.mock.restore();
  assert.deepEqual(output, fields);
  assert.equal(scans, 0);
});

test('无横线的斜杠参数、带横线的参数与无参数标记的命令都能独立命中', () => {
  const value = 'Pz8!kLm2Qa';
  const cases = [
    ['cli_short_password', 'mysql -p'], ['cli_short_password', 'sqlcmd -P '],
    ['cli_short_password', 'redis-cli -a '], ['cli_short_password', 'curl --proxy-user test:'],
    ['cli_secret_flag', '/P:'], ['cli_secret_flag', '--pa-ssword '],
    ['cli_secret_flag', '-PassIn pass:'], ['cli_positional_password', 'NET1 user bob '],
    ['zh_label_password', '秘钥＝'], ['secret_assignment', 'DB_PASS＝']
  ];
  for (const [id, prefix] of cases) {
    const input = prefix + value;
    const spans = findCredentials(input, { only: [id] });
    assert.deepEqual(spans.map(s => [s.id, s.start, s.end]), [[id, prefix.length, input.length]], prefix);
    assert.equal(redactCredentialText(input), prefix + '[已脱敏:口令]', prefix);
  }
});

test('即使输入只有一个字，规则异常也按整段含凭据处理', t => {
  const rule = CREDENTIAL_RULES.find(r => r.id === 'cli_short_password');
  t.mock.method(rule, 'find', text => {
    if (text === '错') throw new Error('模拟识别失败');
    return [];
  });
  assert.equal(redactCredentialText('错'), REDACTION_ERROR_TEXT);
  const checked = redactCredentialsDeep({ output: '错' });
  assert.equal(checked.failed, true);
  assert.equal(checked.value.output, REDACTION_ERROR_TEXT);
});

test('短参数扫描中断后，再次匹配同一命令仍从头识别', t => {
  const args = ' -P Pz8!kLm2Qa';
  const input = 'sqlcmd' + args;
  const exec = RegExp.prototype.exec;
  const fault = t.mock.method(RegExp.prototype, 'exec', function (text) {
    const match = exec.call(this, text);
    if (text === args && match?.[0] === '-P ') throw new Error('模拟短参数识别中断');
    return match;
  });
  const first = redactCredentialText(input);
  fault.mock.restore();
  assert.equal(first, REDACTION_ERROR_TEXT);
  assert.equal(redactCredentialText(input), 'sqlcmd -P [已脱敏:口令]');
});
