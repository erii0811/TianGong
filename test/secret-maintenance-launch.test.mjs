import './helpers/isolate-tiangong-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { redactAllSecrets, scanAllSecrets } from '../src/core/secret-maintenance.mjs';
import { resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';

test('存量开发服务配置合并程序和参数检查，保留真实命令，备份只清洗命中的参数', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tg-maintain-launch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ctx = { dataDir: join(root, 'data'), workspaceRoot: join(root, 'repo') };
  const pw = 'Synthe' + 'tic73!x';
  const web = { name: 'local', runtimeExecutable: 'node', runtimeArgs: ['app.mjs', '-p', '8080'] };
  const config = { configurations: [web, { name: 'db', runtimeExecutable: 'sqlcmd', runtimeArgs: ['-Q', 'select 1', '-P', pw, '-d', 'demo'] }] };
  const bytes = Buffer.from(JSON.stringify(config));
  const backup = join(resolveTiangongHomeForData(ctx.dataDir), 'backups', 'old', 'launch.json');
  const active = [
    join(ctx.workspaceRoot, '.tiangong', 'launch.json'),
    join(ctx.workspaceRoot, '.claude', 'launch.json'),
    join(ctx.dataDir, 'servers', 'app.json')
  ];
  for (const f of [...active, backup]) {
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, bytes);
  }
  const before = scanAllSecrets(ctx);
  assert.equal(before.total, 4);
  assert.equal(JSON.stringify(before).includes(pw), false);
  const res = redactAllSecrets(ctx);
  assert.equal(res.ok, false);
  assert.equal(JSON.stringify(res).includes(pw), false);
  for (const file of active) assert.deepEqual(readFileSync(file), bytes);
  assert.equal(readFileSync(backup).includes(pw), false);
  assert.deepEqual(JSON.parse(readFileSync(backup, 'utf8')).configurations[0], web);
  const args = JSON.parse(readFileSync(backup, 'utf8')).configurations[1].runtimeArgs;
  assert.deepEqual(args.slice(0, 3), ['-Q', 'select 1', '-P']);
  assert.deepEqual(args.slice(4), ['-d', 'demo']);
  assert.equal(scanAllSecrets(ctx).total, 3);
});

test('旧的自带密钥模式来源记录纳入清洗，保留模式开关与时间', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'tg-maintain-source-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dataDir = join(base, 'data');
  mkdirSync(dataDir);
  const file = join(dataDir, 'byok-state.json');
  const source = 'ghp_' + 'R7q4'.repeat(9);
  const timeline = [{ active: true, sinceMs: 1234, source }];
  writeFileSync(file, JSON.stringify({ active: true, updatedAt: 1234, source, timeline }));
  assert.equal(scanAllSecrets({ dataDir }).total, 2);
  assert.equal(redactAllSecrets({ dataDir }).ok, true);
  const text = readFileSync(file, 'utf8');
  assert.equal(text.includes(source), false);
  const result = JSON.parse(text);
  assert.equal(result.timeline[0].sinceMs, 1234);
  assert.equal(result.active, true);
});
