import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const api = () => import('../src/core/command-guard.mjs');

test('T3 仅学习命令结构，不接受任意代码、正则、通配符或空集合', async () => {
  const { normalizeGuardPatterns, matchGuardPatterns, learnGuardPatterns } = await api();
  const command = String.raw`node -e "console.log(\"sample\")"`;
  const patterns = learnGuardPatterns(command);
  assert.deepEqual(patterns, ['node -e :escaped_quote']);
  assert.deepEqual(normalizeGuardPatterns(patterns.concat(patterns)), patterns);
  assert.deepEqual(matchGuardPatterns(patterns, command), patterns);
  for (const value of [[command], ['.*'], ['* -e :escaped_quote'], ['node *'], ['node -e :escaped_quote', 'unknown'],
    ['node -e :escaped_quote\n'], ['constructor'], [], [null], {}, 'node', null]) {
    assert.equal(normalizeGuardPatterns(value), null);
    assert.deepEqual(matchGuardPatterns(value, command), []);
  }
});

test('T3 不从命令示例、注释、普通文件参数或另一个语句借用转义特征', async () => {
  const { learnGuardPatterns } = await api();
  for (const input of [
    'node script.mjs --arg "x"', 'python -c "print(1)"', 'rg pattern .',
    String.raw`Write-Output 'node -e "console.log(\"text\")"'`,
    String.raw`rg pattern ; Write-Host "\"not a pattern\""`,
    'Write-Host @\'\nnode -e "console.log(\\"text\\")"\n\'@',
    '# python -c "print(\\"text\\")"\nnode script.js', 'node -e "ok" ; echo "bad\\"quote"',
    'echo node -e "console.log(\\"text\\")"', 'node -e "ok" # rg "\\"example\\""',
    'python -c "ok"\n# node -e "console.log(\\"example\\")"'
  ]) assert.deepEqual(learnGuardPatterns(input), [], input);
});
