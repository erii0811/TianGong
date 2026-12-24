/**
 * 龙骑士（Dragon Rider）热更新专项工程验收执行器（TG-ACCEPTANCE-V1）
 * - 零第三方运行时依赖（仅 Node.js 内置模块）
 * - 执行 R1..R5 真实隔离验证，落盘严格符合蓝图白名单的 UTF-8 无 BOM JSON 报告
 * - stdout 输出脱敏摘要与断言明细，末尾独占一行输出 `TG-ACCEPTANCE-V1 <sha256>`
 */

import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { atomicWriteFileSync } from '../src/core/atomic-fs.mjs';
import {
  PACKAGE_ID,
  PLUGIN_REPOSITORY,
  requirePlainPath
} from '../src/core/plugin-meta.mjs';
import {
  DEPLOY_FILES,
  LEGACY_STATIC_RULE_PATH,
  LEGACY_STATIC_RULE_SHA256,
  MAX_BUNDLE_RAW_BYTES,
  applyBundleToPluginDir,
  buildReleaseBundle,
  decodeReleaseBundle,
  isBlockedUpstreamRepo,
  sha256Hex,
  validateReleaseBundle
} from '../src/core/release-package.mjs';
import { DEFAULT_AUTO_UPDATE, DEFAULT_SETTINGS, sanitizeSettings } from '../src/core/settings.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');
const ISOLATE_HELPER = join(REPO_ROOT, 'test', 'helpers', 'isolate-tiangong-home.mjs');
const VALID_REQS = new Set(['R1', 'R2', 'R3', 'R4', 'R5']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const RESERVED_WIN_NAME_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

function parseCliArgs(argv) {
  let req = '';
  let report = '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--req') {
      if (i + 1 >= argv.length) throw new Error('参数 --req 缺少取值');
      req = argv[++i];
    } else if (arg.startsWith('--req=')) {
      req = arg.slice('--req='.length);
    } else if (arg === '--report') {
      if (i + 1 >= argv.length) throw new Error('参数 --report 缺少取值');
      report = argv[++i];
    } else if (arg.startsWith('--report=')) {
      report = arg.slice('--report='.length);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return { req: String(req || '').trim(), report: String(report || '').trim() };
}

function validateReportPath(rawReport) {
  if (!rawReport || rawReport.length > 240 || CONTROL_CHAR_RE.test(rawReport)) {
    throw new Error('--report 必须为合法的非空相对 JSON 路径');
  }
  if (
    isAbsolute(rawReport) ||
    /^[A-Za-z]:/.test(rawReport) ||
    rawReport.startsWith('/') ||
    rawReport.startsWith('\\')
  ) {
    throw new Error('--report 禁止使用绝对路径');
  }
  if (rawReport.includes('..')) {
    throw new Error('--report 禁止包含路径穿越段 ..');
  }
  const normalized = rawReport.replace(/\\/g, '/');
  if (!normalized.toLowerCase().endsWith('.json')) {
    throw new Error('--report 必须以 .json 结尾');
  }
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || /[ .]$/.test(seg) || /[<>:"|?*]/.test(seg) || RESERVED_WIN_NAME_RE.test(seg)) {
      throw new Error(`--report 路径段不合法：${seg || '<empty>'}`);
    }
  }
  const absPath = resolve(REPO_ROOT, ...segments);
  const relFromRoot = relative(REPO_ROOT, absPath);
  if (!relFromRoot || relFromRoot === '.' || relFromRoot.startsWith('..') || isAbsolute(relFromRoot)) {
    throw new Error('--report 目标越界');
  }
  requirePlainPath(absPath, { directory: false, optional: true });
  return { absPath, relPath: segments.join('/') };
}

function sanitizeDetail(text) {
  let clean = String(text || '').replace(/[\r\n\t]+/g, ' ').trim();
  const home = homedir();
  for (const sensitive of [REPO_ROOT, home, process.env.USERPROFILE, process.env.HOME]) {
    if (sensitive && typeof sensitive === 'string' && sensitive.length > 2) {
      clean = clean.split(sensitive).join('<path>');
      clean = clean.split(sensitive.replace(/\\/g, '/')).join('<path>');
    }
  }
  clean = clean
    .replace(/[A-Za-z]:[\\/][^\s"',;)]+/g, '<path>')
    .replace(/(?:\/Users\/|\/home\/)[^\s"',;)]+/g, '<path>')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{10,}\b/g, '<redacted>')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, '<redacted>')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi, 'Bearer <redacted>')
    .replace(/TG-ACCEPTANCE-V1/g, 'TG_ACCEPTANCE_V1');
  return clean.slice(0, 240);
}

function stripAnsi(text) {
  return String(text || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

function parseNodeTestSummary(output) {
  const clean = stripAnsi(output);
  const readLastMetric = (name) => {
    const re = new RegExp(`(?:^|\\r?\\n)\\s*(?:ℹ|#)\\s+${name}\\s+(\\d+)\\s*(?=\\r?\\n|$)`, 'g');
    let match;
    let value = null;
    while ((match = re.exec(clean)) !== null) {
      value = Number.parseInt(match[1], 10);
    }
    return value;
  };
  const tests = readLastMetric('tests');
  const pass = readLastMetric('pass');
  const fail = readLastMetric('fail');
  const cancelled = readLastMetric('cancelled');
  const skipped = readLastMetric('skipped');
  const todo = readLastMetric('todo');
  const parsed =
    tests !== null &&
    pass !== null &&
    fail !== null &&
    cancelled !== null &&
    skipped !== null &&
    todo !== null;
  return {
    parsed,
    tests: tests ?? 0,
    pass: pass ?? 0,
    fail: fail ?? 0,
    cancelled: cancelled ?? 0,
    skipped: skipped ?? 0,
    todo: todo ?? 0,
  };
}

function isTestStatsPassed(stats) {
  return (
    stats.parsed &&
    stats.tests > 0 &&
    stats.pass === stats.tests &&
    stats.fail === 0 &&
    stats.cancelled === 0 &&
    stats.skipped === 0 &&
    stats.todo === 0
  );
}

function formatTestStats(label, result) {
  if (result.missingFiles?.length) {
    return `${label}: missing ${result.missingFiles.join(', ')}`;
  }
  const s = result.stats;
  return `${label}: exit=${result.exitCode} parsed=${s.parsed} tests=${s.tests} pass=${s.pass} fail=${s.fail} cancelled=${s.cancelled} skipped=${s.skipped} todo=${s.todo}`;
}

function runNodeTestFiles(relFiles) {
  const missingFiles = relFiles.filter((rel) => !existsSync(join(REPO_ROOT, ...rel.split('/'))));
  if (missingFiles.length > 0) {
    return {
      passed: false,
      exitCode: 1,
      missingFiles,
      stats: { parsed: false, tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 },
    };
  }
  const absFiles = relFiles.map((rel) => join(REPO_ROOT, ...rel.split('/')));
  const res = spawnSync(
    process.execPath,
    ['--import', pathToFileURL(ISOLATE_HELPER).href, '--test', ...absFiles],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    }
  );
  const stats = parseNodeTestSummary(res.stdout || '');
  const exitCode = res.status ?? 1;
  const passed = !res.error && exitCode === 0 && isTestStatsPassed(stats);
  return { passed, exitCode, missingFiles: [], stats };
}

function runNodeTestPattern(relFile, pattern) {
  const absFile = join(REPO_ROOT, ...relFile.split('/'));
  if (!existsSync(absFile)) {
    return {
      passed: false,
      exitCode: 1,
      missingFiles: [relFile],
      stats: { parsed: false, tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 },
    };
  }
  const res = spawnSync(
    process.execPath,
    [
      '--import',
      pathToFileURL(ISOLATE_HELPER).href,
      `--test-name-pattern=${pattern}`,
      absFile,
    ],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    }
  );
  const stats = parseNodeTestSummary(res.stdout || '');
  const exitCode = res.status ?? 1;
  const passed = !res.error && exitCode === 0 && isTestStatsPassed(stats);
  return { passed, exitCode, missingFiles: [], stats };
}

function runNodeScript(relScript, extraArgs = [], { parseTests = false } = {}) {
  const absScript = join(REPO_ROOT, ...relScript.split('/'));
  if (!existsSync(absScript)) {
    return {
      passed: false,
      exitCode: 1,
      missingFiles: [relScript],
      stats: { parsed: false, tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 },
    };
  }
  const res = spawnSync(process.execPath, [absScript, ...extraArgs], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
  });
  const exitCode = res.status ?? 1;
  const stats = parseTests
    ? parseNodeTestSummary(res.stdout || '')
    : { parsed: false, tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
  const passed = parseTests
    ? !res.error && exitCode === 0 && isTestStatsPassed(stats)
    : !res.error && exitCode === 0;
  return { passed, exitCode, missingFiles: [], stats };
}

function verifyInstalledPluginV041() {
  const installedRoot =
    (process.env.DRAGON_RIDER_INSTALLED_ROOT || '').trim() ||
    join(homedir(), '.gemini', 'config', 'plugins', PACKAGE_ID);
  const manifestPath = join(installedRoot, 'plugin.json');
  try {
    if (!existsSync(manifestPath)) {
      return { passed: false, detail: 'installed plugin.json not found' };
    }
    const st = lstatSync(manifestPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { passed: false, detail: 'installed plugin.json is not a regular file' };
    }
    const raw = readFileSync(manifestPath);
    if (raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
      return { passed: false, detail: 'installed plugin.json contains UTF-8 BOM' };
    }
    const manifest = JSON.parse(raw.toString('utf8'));
    const ok =
      manifest &&
      typeof manifest === 'object' &&
      !Array.isArray(manifest) &&
      manifest.name === PACKAGE_ID &&
      manifest.version === '0.4.1' &&
      !isBlockedUpstreamRepo(manifest.repository) &&
      !isBlockedUpstreamRepo(manifest.homepage);
    return {
      passed: ok,
      detail: `installed manifest name=${String(manifest?.name || '')} version=${String(manifest?.version || '')}`,
    };
  } catch (err) {
    return { passed: false, detail: `installed manifest check error: ${sanitizeDetail(err?.message || err)}` };
  }
}

function verifySettingsAndBundleContractIsolated() {
  const physicalTmp = (() => {
    try {
      return realpathSync.native(tmpdir());
    } catch {
      return tmpdir();
    }
  })();
  const tempBase = mkdtempSync(join(physicalTmp, 'dr-acc-contract-'));
  try {
    if (
      DEFAULT_AUTO_UPDATE.autoCheckOnStart !== true ||
      DEFAULT_AUTO_UPDATE.autoInstallOnIdle !== false ||
      DEFAULT_AUTO_UPDATE.checkIntervalHours !== 6 ||
      DEFAULT_AUTO_UPDATE.repository !== PLUGIN_REPOSITORY ||
      DEFAULT_SETTINGS.autoUpdate !== DEFAULT_AUTO_UPDATE
    ) {
      return { passed: false, detail: 'DEFAULT_AUTO_UPDATE mismatch' };
    }
    if (
      MAX_BUNDLE_RAW_BYTES !== 16 * 1024 * 1024 ||
      LEGACY_STATIC_RULE_PATH !== 'rules/AGENTS.md' ||
      LEGACY_STATIC_RULE_SHA256 !== '5485ff099a217044cffd3e9a7e937eec257b37c1dc9ac6bb5f8cf126733dfebc'
    ) {
      return { passed: false, detail: 'release-package constants mismatch' };
    }
    const sBlocked = sanitizeSettings({
      autoUpdate: { repository: 'jlxzl/TianGong', autoInstallOnIdle: true, checkIntervalHours: 999 },
    });
    if (
      sBlocked.autoUpdate.repository !== 'jlxzl/TianGong' ||
      sBlocked.autoUpdate.autoInstallOnIdle !== false ||
      sBlocked.autoUpdate.checkIntervalHours !== 168
    ) {
      return { passed: false, detail: 'sanitizeSettings blocked upstream repo guard failed' };
    }
    const sBadCtrl = sanitizeSettings({
      autoUpdate: { repository: 'erii0811/Tian\nGong', checkIntervalHours: 0 },
    });
    if (sBadCtrl.autoUpdate.repository !== PLUGIN_REPOSITORY || sBadCtrl.autoUpdate.checkIntervalHours !== 1) {
      return { passed: false, detail: 'sanitizeSettings control-char/clamp guard failed' };
    }

    const bundle = buildReleaseBundle(REPO_ROOT);
    validateReleaseBundle(bundle, { expectedVersion: bundle.version });
    const gz = gzipSync(Buffer.from(JSON.stringify(bundle), 'utf8'));
    const decoded = decodeReleaseBundle(gz, bundle.version);
    if (!(decoded.decodedFiles instanceof Map) || decoded.decodedFiles.size !== DEPLOY_FILES.length) {
      return { passed: false, detail: 'decodeReleaseBundle decodedFiles mismatch' };
    }

    const targetDir = join(tempBase, 'plugin');
    const order = [];
    const applied = applyBundleToPluginDir(targetDir, decoded, {
      beforeWriteFile: (rel) => order.push(rel),
    });
    if (
      applied.version !== bundle.version ||
      applied.filesWritten !== DEPLOY_FILES.length ||
      applied.retiredLegacyRule !== false ||
      order[order.length - 1] !== 'plugin.json'
    ) {
      return { passed: false, detail: 'applyBundleToPluginDir write order or result mismatch' };
    }
    const tier2 = order.slice(order.length - 3, order.length - 1).sort();
    if (tier2[0] !== 'hooks.json' || tier2[1] !== 'sidecars/dragon-bridge/sidecar.json') {
      return { passed: false, detail: 'applyBundleToPluginDir tier-2 order mismatch' };
    }

    // Verify rollback on mid-write failure
    writeFileSync(join(targetDir, 'README.md'), 'SENTINEL_README', 'utf8');
    let rolledBack = false;
    try {
      applyBundleToPluginDir(targetDir, decoded, {
        beforeWriteFile: (rel) => {
          if (rel === 'plugin.json') throw new Error('inject_rollback');
        },
      });
    } catch (err) {
      rolledBack = err?.rolledBack === true;
    }
    if (!rolledBack || readFileSync(join(targetDir, 'README.md'), 'utf8') !== 'SENTINEL_README') {
      return { passed: false, detail: 'applyBundleToPluginDir rollback verification failed' };
    }

    return { passed: true, detail: `contract verified (version=${bundle.version}, files=${applied.filesWritten})` };
  } catch (err) {
    return { passed: false, detail: `contract check failed: ${sanitizeDetail(err?.message || err)}` };
  } finally {
    try {
      rmSync(tempBase, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

function scanUiSafety() {
  const uiFiles = [
    'src/ui/index.html',
    'src/ui/styles.css',
    'src/ui/app.ts',
    'src/ui/release-notes-modal.ts',
  ];
  const violations = [];
  for (const rel of uiFiles) {
    const abs = join(REPO_ROOT, ...rel.split('/'));
    if (!existsSync(abs)) {
      violations.push(`${rel}:missing`);
      continue;
    }
    const raw = readFileSync(abs, 'utf8');
    if (/\p{Extended_Pictographic}/u.test(raw)) {
      violations.push(`${rel}:emoji`);
    }
    const stripped = raw
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    if (/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(stripped)) {
      violations.push(`${rel}:html-sink`);
    }
  }
  return {
    passed: violations.length === 0,
    detail: violations.length === 0 ? 'ui static safety clean (0 innerHTML, 0 emoji)' : `violations: ${violations.join(', ')}`,
  };
}

function buildCaseResult(id, assertionSpecs) {
  const allPassed = assertionSpecs.length > 0 && assertionSpecs.every((a) => a.passed);
  return {
    caseObj: {
      id,
      status: allPassed ? 'passed' : 'failed',
      assertions: assertionSpecs.map((a) => ({
        id: a.id,
        status: a.passed ? 'passed' : 'failed',
      })),
    },
    details: assertionSpecs.map((a) => ({
      id: a.id,
      status: a.passed ? 'passed' : 'failed',
      detail: sanitizeDetail(a.detail),
    })),
    passed: allPassed,
  };
}

function runRequirement(req) {
  if (req === 'R1') {
    const installed = verifyInstalledPluginV041();
    const tests = runNodeTestFiles([
      'test/dragon-rider-standalone.test.mjs',
      'test/swarm-activation.test.mjs',
    ]);
    const contract = verifySettingsAndBundleContractIsolated();
    return buildCaseResult('R1-installed-v041', [
      { id: 'installed_plugin_is_v041', passed: installed.passed, detail: installed.detail },
      {
        id: 'settings_and_bundle_contract',
        passed: tests.passed && contract.passed,
        detail: `${formatTestStats('standalone+activation', tests)}; ${contract.detail}`,
      },
    ]);
  }

  if (req === 'R2') {
    const tests = runNodeTestFiles(['test/updater.test.mjs']);
    const detail = formatTestStats('test/updater.test.mjs', tests);
    return buildCaseResult('R2-check-and-install', [
      { id: 'github_api_and_redirect_fallback', passed: tests.passed, detail },
      { id: 'upstream_blocked', passed: tests.passed, detail },
      { id: 'sha256_verify', passed: tests.passed, detail },
      { id: 'busy_defer', passed: tests.passed, detail },
      { id: 'atomic_rollback', passed: tests.passed, detail },
      { id: 'lock_before_restart', passed: tests.passed, detail },
    ]);
  }

  if (req === 'R3') {
    const panelTests = runNodeTestFiles(['test/cat-ride-dragon-panel.test.mjs']);
    const activationTests = runNodeTestFiles(['test/swarm-activation.test.mjs']);
    const rpcPatternTests = runNodeTestPattern('test/cat-ride-dragon-panel.test.mjs', 'panel_update_rpcs');
    const pollerPatternTests = runNodeTestPattern('test/cat-ride-dragon-panel.test.mjs', 'passive_poller_gated');
    const cliPatternTests = runNodeTestPattern('test/cat-ride-dragon-panel.test.mjs', 'cli_update_commands');
    const panelDetail = formatTestStats('test/cat-ride-dragon-panel.test.mjs', panelTests);
    const actDetail = formatTestStats('test/swarm-activation.test.mjs', activationTests);
    const rpcDetail = formatTestStats('pattern:panel_update_rpcs', rpcPatternTests);
    const pollerDetail = formatTestStats('pattern:passive_poller_gated', pollerPatternTests);
    const cliDetail = formatTestStats('pattern:cli_update_commands', cliPatternTests);
    return buildCaseResult('R3-rpc-and-cli', [
      {
        id: 'panel_update_rpcs',
        passed: panelTests.passed && rpcPatternTests.passed,
        detail: `${rpcDetail}; ${panelDetail}`,
      },
      {
        id: 'passive_poller_gated',
        passed: panelTests.passed && activationTests.passed && pollerPatternTests.passed,
        detail: `${pollerDetail}; ${panelDetail}; ${actDetail}`,
      },
      {
        id: 'cli_update_commands',
        passed: panelTests.passed && cliPatternTests.passed,
        detail: `${cliDetail}; ${panelDetail}`,
      },
    ]);
  }

  if (req === 'R4') {
    const uiTests = runNodeTestFiles(['test/updater-ui.test.mjs']);
    const uiSafety = scanUiSafety();
    const testDetail = formatTestStats('test/updater-ui.test.mjs', uiTests);
    return buildCaseResult('R4-ui-and-modal', [
      { id: 'update_controls_and_modal', passed: uiTests.passed, detail: testDetail },
      {
        id: 'no_innerhtml_no_emoji',
        passed: uiTests.passed && uiSafety.passed,
        detail: `${testDetail}; ${uiSafety.detail}`,
      },
      { id: 'focus_return', passed: uiTests.passed, detail: testDetail },
    ]);
  }

  if (req === 'R5') {
    const buildRes = runNodeScript('scripts/build.mjs');
    const verifyRes = buildRes.passed
      ? runNodeScript('scripts/verify-distribution.mjs')
      : { passed: false, exitCode: 1, missingFiles: [], stats: {} };
    const fullTestRes = runNodeScript('scripts/test.mjs', [], { parseTests: true });
    const hasIntegrationTest = existsSync(join(REPO_ROOT, 'test', 'updater-integration.test.mjs'));
    const roundtripContract = verifySettingsAndBundleContractIsolated();

    const buildDetail = `build.mjs exit=${buildRes.exitCode}; verify-distribution.mjs exit=${verifyRes.exitCode}`;
    const fullDetail = formatTestStats('scripts/test.mjs', fullTestRes);
    const roundtripOk = buildRes.passed && fullTestRes.passed && hasIntegrationTest && roundtripContract.passed;
    const roundtripDetail = `build=${buildRes.passed ? 'ok' : 'failed'}; updater-integration=${hasIntegrationTest ? 'present' : 'missing'}; ${roundtripContract.detail}; ${fullDetail}`;

    return buildCaseResult('R5-e2e-and-release', [
      { id: 'build_and_verify_distribution', passed: buildRes.passed && verifyRes.passed, detail: buildDetail },
      { id: 'isolated_hot_update_roundtrip', passed: roundtripOk, detail: roundtripDetail },
      { id: 'full_suite_zero_skipped', passed: fullTestRes.passed, detail: fullDetail },
    ]);
  }

  throw new Error(`不支持的验收编号：${req}`);
}

function main() {
  let req;
  let reportTarget;
  try {
    const parsed = parseCliArgs(process.argv.slice(2));
    req = parsed.req;
    if (!VALID_REQS.has(req)) {
      throw new Error(`--req 必须为 R1/R2/R3/R4/R5 之一，当前为：${req || '<empty>'}`);
    }
    reportTarget = validateReportPath(parsed.report);
  } catch (err) {
    process.stderr.write(`[updater-acceptance] 参数错误：${sanitizeDetail(err?.message || err)}\n`);
    process.exit(2);
  }

  const startedAt = Date.now();
  const result = runRequirement(req);
  const completedAt = Math.max(startedAt, Date.now());

  const report = {
    version: 1,
    scope: 'local',
    kind: 'test',
    environment: 'isolated',
    startedAt,
    completedAt,
    cases: [result.caseObj],
  };

  const rawBytes = Buffer.from(`${JSON.stringify(report, null, 2)}\n`, 'utf8');
  const reportDir = dirname(reportTarget.absPath);
  requirePlainPath(reportDir, { directory: true, optional: true });
  mkdirSync(reportDir, { recursive: true });
  requirePlainPath(reportDir, { directory: true });
  requirePlainPath(reportTarget.absPath, { directory: false, optional: true });
  atomicWriteFileSync(reportTarget.absPath, rawBytes, {
    beforeReplace: () => {
      requirePlainPath(reportTarget.absPath, { directory: false, optional: true });
    },
  });

  const digest = sha256Hex(rawBytes);

  process.stdout.write(`[updater-acceptance] req=${req} case=${result.caseObj.id} status=${result.caseObj.status} report=${reportTarget.relPath}\n`);
  for (const item of result.details) {
    process.stdout.write(`  - ${item.id}: ${item.status} (${item.detail})\n`);
  }
  process.stdout.write(`TG-ACCEPTANCE-V1 ${digest}\n`);

  if (!result.passed) {
    process.exit(1);
  }
}

main();
