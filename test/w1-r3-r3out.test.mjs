import './helpers/isolate-tiangong-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { insertFrictionSignals } from '../src/core/evolution-store.mjs';
import { deriveSignalCluster, collectClusterEvidence } from '../src/core/evolution-scan.mjs';
import { getEvolveRulesPath, writeEvolveRules } from '../src/core/evolve-workspace.mjs';
import { createLogBuffer } from '../src/modules/dev-servers/log-buffer.mjs';
import { createServerLogFilter } from '../src/modules/dev-servers/credentials.mjs';
import { findCredentials, redactCredentialsDeep } from '../src/core/privacy-redact.mjs';

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-evidence-boundaries-'));
  const paths = Object.fromEntries(['dataDir', 'appDataDir', 'workspaceRoot', 'tiangongHome', 'outside'].map(k => [k, join(root, k)]));
  for (const path of Object.values(paths)) mkdirSync(path);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return paths;
}

function checkFragments(value, raw) {
  const json = JSON.stringify(value);
  for (let i = 0; i + 8 <= raw.length; i++) {
    assert.equal(json.includes(raw.slice(i, i + 8)), false, '发现不该保留的文本片段');
  }
}

test('W1R3-07 提炼取证先检查工具参数的键值语境，正常值仍能查看', t => {
  const { dataDir, appDataDir, workspaceRoot } = setup(t);
  const now = Date.now();
  const ts = now - 5000;
  const conversationId = 'case-parameter';
  const signal = {
    uid: 'case-1', conversationId, ts, signalType: 'cmd_fail', workspaceHash: workspaceHash(workspaceRoot),
    fingerprint: 'sample', target: 'node --version', payload: { program: 'node', errorSummary: 'fatal error' }
  };
  assert.equal(insertFrictionSignals([signal], { dataDir }).inserted, 1);
  const dir = join(appDataDir, 'brain', conversationId, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  const phrase = 'Vr8!' + 'NuSm7q2Ks1Kz';
  const args = { DB_PASSWORD: phrase };
  assert.equal(findCredentials(phrase).length, 0);
  assert.equal(redactCredentialsDeep(args).count, 1);
  const calls = [{ name: 'demo', args }, { name: 'list', args: { Path: 'example-file' } }];
  const entries = [
    { type: 'PLANNER_RESPONSE', ts: ts - 1000, tool_calls: calls },
    { type: 'GENERIC', ts, content: 'fatal error' },
    { type: 'PLANNER_RESPONSE', ts: ts + 1000, tool_calls: calls }
  ];
  writeFileSync(join(dir, 'transcript.jsonl'), entries.map(v => JSON.stringify(v)).join('\n'));
  const result = collectClusterEvidence({ dataDir, appDataDir, workspaceRoot, clusterKey: deriveSignalCluster(signal, signal.payload).key, now });
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].transcriptFound, true);
  for (const part of ['before', 'after']) {
    assert.match(result.items[0][part][0], /list example-file/);
    checkFragments(result.items[0][part], phrase);
  }
});

test('W1R3-08 旧库聚类键与工具名先检查原始值，保留正常聚类语义', () => {
  const marker = 'LTAI' + '5zXTSL7VLNZhsN6Kd42m4uv2x';
  const row = { signal_type: 'cmd_fail', fingerprint: 'smoke', target: 'node --version' };
  assert.equal(findCredentials(marker).length, 1);
  const normal = deriveSignalCluster(row, { program: 'NODE', errorSummary: 'fatal error' });
  assert.equal(normal.tool, 'node');
  for (const desc of [
    deriveSignalCluster(row, { program: marker, errorSummary: 'fatal error' }),
    deriveSignalCluster({ ...row, signal_type: 'repeat_file_edit', fingerprint: '' }, { filePath: '/tmp/' + marker }),
    deriveSignalCluster({ ...row, fingerprint: marker }, { program: 'node', errorSummary: 'fatal error' }),
    deriveSignalCluster({ ...row, signal_type: 'gate_intercept' }, { rule: marker })
  ]) {
    assert.ok(desc.key);
    checkFragments(desc, marker);
    checkFragments(desc, marker.toLowerCase());
  }
});

test('W1R3-09 启动口令中嵌套可识别令牌时仍清理整值，保留同行普通内容', () => {
  const composite = 'Example-Z7h3:' + 'ghp_' + 'k2L4'.repeat(9);
  const filter = createServerLogFilter({ runtimeExecutable: 'node', runtimeArgs: [] }, { DB_PASSWORD: composite });
  const log = createLogBuffer();
  for (const stream of ['stdout', 'stderr']) {
    assert.deepEqual(log.push(stream, 'start ' + composite.slice(0, 16), filter), []);
    const entries = log.push(stream, composite.slice(16) + ' end\n', filter);
    assert.equal(entries.length, 1);
    assert.match(entries[0].text, /^start .* end$/);
    checkFragments(entries, composite);
  }
  checkFragments(log.query(), composite);
  checkFragments(log.stats(), composite);
});

for (const segment of ['.agents', 'rules', 'hardlink', 'filelink']) {
  test('W1R3-10 提炼规则不通过链接读写或拆开用户文件 ' + segment, t => {
    const { tiangongHome, outside } = setup(t);
    const opts = { tiangongHome };
    const path = getEvolveRulesPath(opts);
    const userFile = join(outside, 'tiangong-evolve.md');
    let link = path;
    if (segment === '.agents' || segment === 'rules') {
      link = segment === 'rules' ? dirname(path) : dirname(dirname(path));
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    } else {
      mkdirSync(dirname(path), { recursive: true });
    }
    writeFileSync(userFile, '用户维护的规则');
    if (segment === 'hardlink') linkSync(userFile, link);
    if (segment === 'filelink') symlinkSync(userFile, link, 'file');
    const identity = lstatSync(link, { bigint: true });
    const result = writeEvolveRules(opts);
    assert.equal(result.ok, false);
    assert.equal(result.changed, false);
    assert.equal(lstatSync(link, { bigint: true }).ino, identity.ino);
    assert.deepEqual(readdirSync(outside), ['tiangong-evolve.md']);
    assert.equal(readFileSync(userFile, 'utf8'), '用户维护的规则');
  });
}

test('提炼规则同名用户文件未经接管不能原地覆盖', t => {
  const { tiangongHome } = setup(t);
  const opts = { tiangongHome };
  const file = getEvolveRulesPath(opts);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '用户维护的规则');
  assert.equal(writeEvolveRules(opts).ok, false);
  assert.equal(readFileSync(file, 'utf8'), '用户维护的规则');
});
