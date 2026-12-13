import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { getMemoryIndexPathForHook } from '../src/modules/quota-guard/memory-delivery.mjs';

test('PreToolUse 在无工作区会话读取冻结的 T3 索引和许可，首次拦截后同会话放行', t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-t3-entry-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const options = { dataDir, appDataDir: join(dataDir, 'ag') };
  const index = getMemoryIndexPathForHook('_global', options);
  const file = join(dataDir, 'command-guards', '5.json');
  for (const path of [index, file]) mkdirSync(dirname(path), { recursive: true });
  const hash = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const patterns = ['node -e :escaped_quote'];
  const guard = { guardId: '1'.repeat(32), workspaceHash: '', version: 1, digest: hash([1, patterns]), patterns, mode: 'warn', excluded: [] };
  const entry = { id: 5, sourceType: 'native', scope: 'global', tier: 'T3', memoryType: 'lesson',
    hosts: ['antigravity'], guidance: '改用临时脚本', guard };
  writeFileSync(index, JSON.stringify({ schemaVersion: 1, workspaceHash: '_global', entries: [entry] }));
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, approval: hash([5, guard]) }, null, 2) + '\n');
  const payload = { conversationId: 'unit-guard', rootConversationId: 'unit-guard',
    toolCall: { name: 'run_command', args: { CommandLine: 'node -e "console.log(\\"demo\\")"' } } };
  const first = dispatchHookEvent('PreToolUse', payload, options);
  assert.equal(first.decision, 'deny');
  assert.match(first.reason, /改用临时脚本/);
  assert.deepEqual(dispatchHookEvent('PreToolUse', payload, options), { decision: 'allow' });
});
