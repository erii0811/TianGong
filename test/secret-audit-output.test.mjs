import './helpers/isolate-tiangong-home.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { auditWorkspaceHygiene, formatHygieneFindings } from '../src/core/repo-hygiene-audit.mjs';
import { auditFrontendFiles, formatUiAuditFindings } from '../src/core/ui-static-audit.mjs';

const secret = 'ghp_' + 'q4Y2'.repeat(9);
function setup(t) {
  const base = mkdtempSync(join(tmpdir(), 'tg-audit-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}
function assertSafe(report) {
  const text = JSON.stringify(report);
  assert.equal(text.includes(secret.slice(0, 9)), false);
  assert.equal(text.includes(secret.slice(-12)), false);
}

test('仓库卫生规则的消息、匹配摘录与模式在截断前检查，原模式仍可匹配并阻断', (t) => {
  const dir = setup(t);
  const line = 'marker ' + 'x'.repeat(98) + ' ' + secret;
  const file = join(dir, 'doc.md');
  writeFileSync(file, line);
  const customRules = [
    { pattern: 'marker', message: 'x'.repeat(183) + ' ' + secret, severity: 'block' },
    { pattern: 'x'.repeat(44) + ' ' + secret, severity: 'warn' }
  ];
  const report = auditWorkspaceHygiene(['doc.md'], { workspaceRoot: dir, hasRemote: false, projectConfig: { customRules } });
  assert.equal(report.findings.filter((f) => f.code === 'custom_rule').length, 2);
  assert.ok(report.blockCount > 0);
  assertSafe(report.findings.filter((f) => f.code === 'custom_rule'));
  assertSafe(formatHygieneFindings(report));
  assert.equal(readFileSync(file, 'utf8'), line);
});

test('审查文件名只改展示副本，两个格式化入口也保护外部构造的报告', (t) => {
  const dir = setup(t);
  const file = secret + '.html';
  writeFileSync(join(dir, file), '<button>提交</button>');
  const ui = auditFrontendFiles([file], { cwd: dir });
  const repo = auditWorkspaceHygiene([file], { workspaceRoot: dir, hasRemote: false, projectConfig: {} });
  for (const report of [ui, repo]) {
    assert.equal(report.scannedFiles.length, 1);
    assertSafe(report);
  }
  const sample = { findings: [{ severity: 'high', ruleId: 'sample', file, message: secret, snippet: secret }] };
  assertSafe(formatHygieneFindings(sample));
  assertSafe(formatUiAuditFindings(sample));
});

for (const kind of ['hygiene', 'ui']) {
  test(kind + ' 审查 CLI 在参数错误输出中不回显凭据', (t) => {
    const dir = setup(t);
    const main = fileURLToPath(new URL('../src/cli/' + kind + '-audit-cli.mjs', import.meta.url));
    const run = spawnSync(process.execPath, [main, '--max-items', secret], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.error, undefined);
    assert.match(run.stdout + run.stderr, /max-items/);
    assertSafe(run.stdout + run.stderr);
  });
}
