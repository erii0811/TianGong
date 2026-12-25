/**
 * 龙骑士（Dragon Rider）Magpie 网关专项工程验收执行器（TG-ACCEPTANCE-V1）
 * - 零第三方运行时依赖（仅 Node.js 内置模块），UTF-8 无 BOM
 * - 真实执行 R1..R6 隔离验证命令与断言，严禁编造通过，严检 0 fail / 0 cancelled / 0 skipped
 * - 落盘严格符合蓝图白名单的 UTF-8 无 BOM JSON 报告，末尾独占一行输出 `TG-ACCEPTANCE-V1 <sha256>`
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { atomicWriteFileSync } from '../src/core/atomic-fs.mjs';
import { requirePlainPath } from '../src/core/plugin-meta.mjs';
import { sha256Hex } from '../src/core/release-package.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');
const ISOLATE_HELPER = join(REPO_ROOT, 'test', 'helpers', 'isolate-tiangong-home.mjs');
const VALID_REQS = new Set(['R1', 'R2', 'R3', 'R4', 'R5', 'R6']);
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
    .replace(/\b(?:sk-(?:proj-|ant-|svcacct-)?[A-Za-z0-9_-]{12,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, '<redacted>')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi, 'Bearer <redacted>')
    .replace(/TG-ACCEPTANCE-V1/g, 'TG_ACCEPTANCE_V1');
  return clean.slice(0, 240);
}

function stripAnsi(text) {
  return String(text || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
}

export function parseNodeTestSummary(output) {
  const clean = stripAnsi(output);
  const readMetricSeries = (name) => {
    const re = new RegExp(`(?:^|\\r?\\n)\\s*(?:ℹ|#)\\s+${name}\\s+(\\d+)\\s*(?=\\r?\\n|$)`, 'g');
    const values = [];
    let match;
    while ((match = re.exec(clean)) !== null) {
      values.push(Number.parseInt(match[1], 10));
    }
    return values;
  };
  const metricNames = ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'];
  const series = Object.fromEntries(metricNames.map((name) => [name, readMetricSeries(name)]));
  const batchCount = series.tests.length;
  const lengthsMatch = batchCount >= 1 && metricNames.every((name) => series[name].length === batchCount);

  if (!lengthsMatch) {
    return emptyStats();
  }

  let tests = 0;
  let pass = 0;
  let fail = 0;
  let cancelled = 0;
  let skipped = 0;
  let todo = 0;
  let allBatchesPassed = true;

  for (let i = 0; i < batchCount; i += 1) {
    const batch = {
      tests: series.tests[i],
      pass: series.pass[i],
      fail: series.fail[i],
      cancelled: series.cancelled[i],
      skipped: series.skipped[i],
      todo: series.todo[i],
    };
    const batchPassed =
      batch.tests > 0 &&
      batch.pass === batch.tests &&
      batch.fail === 0 &&
      batch.cancelled === 0 &&
      batch.skipped === 0 &&
      batch.todo === 0;
    if (!batchPassed) {
      allBatchesPassed = false;
    }
    tests += batch.tests;
    pass += batch.pass;
    fail += batch.fail;
    cancelled += batch.cancelled;
    skipped += batch.skipped;
    todo += batch.todo;
  }

  return {
    parsed: true,
    batchCount,
    allBatchesPassed,
    tests,
    pass,
    fail,
    cancelled,
    skipped,
    todo,
  };
}

export function isTestStatsPassed(stats) {
  return Boolean(
    stats &&
    stats.parsed &&
    stats.batchCount >= 1 &&
    stats.allBatchesPassed &&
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
  return `${label}: exit=${result.exitCode} parsed=${s.parsed} batches=${s.batchCount} tests=${s.tests} pass=${s.pass} fail=${s.fail} cancelled=${s.cancelled} skipped=${s.skipped} todo=${s.todo}`;
}

function emptyStats() {
  return {
    parsed: false,
    batchCount: 0,
    allBatchesPassed: false,
    tests: 0,
    pass: 0,
    fail: 0,
    cancelled: 0,
    skipped: 0,
    todo: 0,
  };
}

function runNodeTestFiles(relFiles, { isolate = true } = {}) {
  const missingFiles = relFiles.filter((rel) => !existsSync(join(REPO_ROOT, ...rel.split('/'))));
  if (missingFiles.length > 0) {
    return { passed: false, exitCode: 1, missingFiles, stats: emptyStats(), stdout: '' };
  }
  const absFiles = relFiles.map((rel) => join(REPO_ROOT, ...rel.split('/')));
  const args = [
    ...(isolate ? ['--import', pathToFileURL(ISOLATE_HELPER).href] : []),
    '--test',
    ...absFiles,
  ];
  const res = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
  });
  const stdout = res.stdout || '';
  const stats = parseNodeTestSummary(stdout);
  const exitCode = res.status ?? 1;
  const passed = !res.error && exitCode === 0 && isTestStatsPassed(stats);
  return { passed, exitCode, missingFiles: [], stats, stdout };
}

function runNodeTestPattern(relFile, pattern) {
  const absFile = join(REPO_ROOT, ...relFile.split('/'));
  if (!existsSync(absFile)) {
    return { passed: false, exitCode: 1, missingFiles: [relFile], stats: emptyStats(), stdout: '' };
  }
  const res = spawnSync(
    process.execPath,
    [
      '--import',
      pathToFileURL(ISOLATE_HELPER).href,
      '--test',
      `--test-name-pattern=${pattern}`,
      absFile,
    ],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    }
  );
  const stdout = res.stdout || '';
  const stats = parseNodeTestSummary(stdout);
  const exitCode = res.status ?? 1;
  const passed = !res.error && exitCode === 0 && isTestStatsPassed(stats);
  return { passed, exitCode, missingFiles: [], stats, stdout };
}

function runNodeScript(relScript, extraArgs = [], { parseTests = false } = {}) {
  const absScript = join(REPO_ROOT, ...relScript.split('/'));
  if (!existsSync(absScript)) {
    return { passed: false, exitCode: 1, missingFiles: [relScript], stats: emptyStats(), stdout: '' };
  }
  const res = spawnSync(process.execPath, [absScript, ...extraArgs], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
  });
  const stdout = res.stdout || '';
  const exitCode = res.status ?? 1;
  const stats = parseTests ? parseNodeTestSummary(stdout) : emptyStats();
  const passed = parseTests
    ? !res.error && exitCode === 0 && isTestStatsPassed(stats)
    : !res.error && exitCode === 0;
  return { passed, exitCode, missingFiles: [], stats, stdout };
}

function scanUiSafetyAndTokens() {
  const uiFiles = [
    'src/ui/index.html',
    'src/ui/styles.css',
    'src/ui/app.ts',
    'src/ui/swarm-routing.ts',
    'src/ui/release-notes-modal.ts',
    'src/sidecar/sidebar-panel.js',
  ];
  const violations = [];
  for (const rel of uiFiles) {
    const abs = join(REPO_ROOT, ...rel.split('/'));
    if (!existsSync(abs)) {
      violations.push(`${rel}:missing`);
      continue;
    }
    const buf = readFileSync(abs);
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
      violations.push(`${rel}:utf8-bom`);
    }
    const raw = buf.toString('utf8');
    if (/\p{Extended_Pictographic}/u.test(raw)) {
      violations.push(`${rel}:emoji`);
    }
    const stripped = raw
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    if (/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(stripped)) {
      violations.push(`${rel}:html-sink`);
    }
    if (rel.endsWith('.ts') && /\.style\.[a-zA-Z]+\s*=\s*['"]#[0-9a-fA-F]{3,8}['"]/.test(stripped)) {
      violations.push(`${rel}:inline-hex-style`);
    }
  }

  const cssPath = join(REPO_ROOT, 'src', 'ui', 'styles.css');
  if (existsSync(cssPath)) {
    const css = readFileSync(cssPath, 'utf8');
    const requiredTokens = [
      '--dr-bg',
      '--dr-surface',
      '--dr-border',
      '--dr-ink',
      '--dr-muted',
      '--dr-accent',
      '--dr-ok',
      '--dr-warn',
      '--dr-danger',
    ];
    for (const token of requiredTokens) {
      if (!css.includes(`${token}:`)) {
        violations.push(`styles.css:missing-token(${token})`);
      }
    }
    if (!/@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)/.test(css)) {
      violations.push('styles.css:missing-dark-theme-tokens');
    }
    if (!css.includes('var(--dr-')) {
      violations.push('styles.css:tokens-not-used');
    }
  }

  return {
    passed: violations.length === 0,
    detail: violations.length === 0
      ? `ui safety & tokens clean (${uiFiles.length} files, 0 innerHTML, 0 emoji, 0 BOM, light+dark --dr-* tokens)`
      : `violations: ${violations.join(', ')}`,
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
    const full = runNodeTestFiles(['test/gateway-models.test.mjs']);
    const pLegacyModern = runNodeTestPattern(
      'test/gateway-models.test.mjs',
      'resolves platform-specific admin paths and isolates legacy vs modern paths by hostVersion'
    );
    const pPrecedence = runNodeTestPattern(
      'test/gateway-models.test.mjs',
      'merges per-field admin > env > user|fails closed on non-ENOENT|defaultModelId never manufactures'
    );
    const pConflict = runNodeTestPattern(
      'test/gateway-models.test.mjs',
      'never splices dual user files when hostVersion is unknown'
    );
    const fullDetail = formatTestStats('gateway-models', full);
    return buildCaseResult('M01-host-source-precedence', [
      {
        id: 'legacy_and_modern_config_paths',
        passed: full.passed && pLegacyModern.passed,
        detail: `${formatTestStats('paths', pLegacyModern)}; ${fullDetail}`,
      },
      {
        id: 'admin_env_user_precedence',
        passed: full.passed && pPrecedence.passed,
        detail: `${formatTestStats('precedence', pPrecedence)}; ${fullDetail}`,
      },
      {
        id: 'conflict_no_splice_and_unconfirmed_diag',
        passed: full.passed && pConflict.passed,
        detail: `${formatTestStats('conflict', pConflict)}; ${fullDetail}`,
      },
    ]);
  }

  if (req === 'R2') {
    const full = runNodeTestFiles(['test/gateway-models.test.mjs']);
    const pRoundtrip = runNodeTestPattern(
      'test/gateway-models.test.mjs',
      'isolates native modelRouting vs gatewayRouting|sanitizeGatewayRouting preserves valid IDs|saveSettings enforces expectedMode'
    );
    const pStrictTiers = runNodeTestPattern(
      'test/gateway-models.test.mjs',
      'Matrix #04:|Matrix #05:'
    );
    const pLoopbackWeakMap = runNodeTestPattern(
      'test/gateway-models.test.mjs',
      'readDesktopIds enforces loopback allowlist|rejects forged imported bindings|binds frozen original selection via gatewaySelectionForRoles'
    );
    const fullDetail = formatTestStats('gateway-models', full);
    return buildCaseResult('M02-catalog-and-settings-isolation', [
      {
        id: 'native_gateway_roundtrip_and_empty_workflow',
        passed: full.passed && pRoundtrip.passed,
        detail: `${formatTestStats('roundtrip', pRoundtrip)}; ${fullDetail}`,
      },
      {
        id: 'strict_raw_single_element_and_ambiguous_tiers',
        passed: full.passed && pStrictTiers.passed,
        detail: `${formatTestStats('tiers', pStrictTiers)}; ${fullDetail}`,
      },
      {
        id: 'loopback_listsource_and_weakmap_trust',
        passed: full.passed && pLoopbackWeakMap.passed,
        detail: `${formatTestStats('trust', pLoopbackWeakMap)}; ${fullDetail}`,
      },
    ]);
  }

  if (req === 'R3') {
    const full = runNodeTestFiles(['test/swarm-routing.test.mjs', 'test/swarm-hooks.test.mjs']);
    const pForcedRouting = runNodeTestPattern(
      'test/swarm-routing.test.mjs',
      '矩阵 #06|角色提示表 formatRoleTable'
    );
    const pForcedHooks = runNodeTestPattern(
      'test/swarm-hooks.test.mjs',
      '网关模式 PreInvocation 角色表去重|网关模式 PreToolUse 改写与显式 deny'
    );
    const pUnboundRouting = runNodeTestPattern(
      'test/swarm-routing.test.mjs',
      '矩阵 #04|矩阵 #05 与 #07|sourceStatus === unconfirmed'
    );
    const pFailOpenHooks = runNodeTestPattern(
      'test/swarm-hooks.test.mjs',
      '意外异常 Fail-Open 不计作路由成功'
    );
    const pRejectRouting = runNodeTestPattern(
      'test/swarm-routing.test.mjs',
      '矩阵 #03|关掉网关与伪造普通 JSON'
    );
    const pMergeZeroNetHooks = runNodeTestPattern(
      'test/swarm-hooks.test.mjs',
      '多模块 Hook 合并、出站脱敏与单次固定快照|Hook 全程零 CLI 与零网络调用'
    );
    const fullDetail = formatTestStats('routing+hooks', full);
    return buildCaseResult('M03-07-dispatch-routing-strict', [
      {
        id: 'forced_rewrite_and_role_table_consistency',
        passed: full.passed && pForcedRouting.passed && pForcedHooks.passed,
        detail: `${formatTestStats('routing', pForcedRouting)}; ${formatTestStats('hooks', pForcedHooks)}; ${fullDetail}`,
      },
      {
        id: 'unbound_ambiguous_deny_and_inherit_boundary',
        passed: full.passed && pUnboundRouting.passed && pFailOpenHooks.passed,
        detail: `${formatTestStats('unbound', pUnboundRouting)}; ${formatTestStats('failopen', pFailOpenHooks)}; ${fullDetail}`,
      },
      {
        id: 'reject_provider_id_case_conflict_effort_and_batch',
        passed: full.passed && pRejectRouting.passed && pMergeZeroNetHooks.passed,
        detail: `${formatTestStats('strict', pRejectRouting)}; ${formatTestStats('hooks', pMergeZeroNetHooks)}; ${fullDetail}`,
      },
    ]);
  }

  if (req === 'R4') {
    const fullReceipts = runNodeTestFiles(['test/gateway-receipts.test.mjs', 'test/review-evidence.test.mjs']);
    const pM08 = runNodeTestPattern('test/gateway-receipts.test.mjs', 'Matrix #08:');
    const pHookRebind = runNodeTestPattern(
      'test/swarm-hooks.test.mjs',
      '网关派工改绑 A->B 与关网关后经 PostToolUse/Stop 精确产出'
    );
    const pM09 = runNodeTestPattern('test/gateway-receipts.test.mjs', 'Matrix #09:');
    const pM11 = runNodeTestPattern('test/gateway-receipts.test.mjs', 'Matrix #11:');
    const pEventsAllowlist = runNodeTestPattern('test/gateway-models.test.mjs', 'Events allowlist');
    const fullDetail = formatTestStats('receipts+review', fullReceipts);
    return buildCaseResult('M08-09-11-receipts-and-m3-isolation', [
      {
        id: 'fixed_expected_snapshot_immutable',
        passed: fullReceipts.passed && pM08.passed && pHookRebind.passed,
        detail: `${formatTestStats('M08', pM08)}; ${formatTestStats('hook-rebind', pHookRebind)}; ${fullDetail}`,
      },
      {
        id: 'anti_cross_talk_dedup_and_switch_window',
        passed: fullReceipts.passed && pM09.passed,
        detail: `${formatTestStats('M09', pM09)}; ${fullDetail}`,
      },
      {
        id: 'whitelist_sanitized_and_m3_gemini_isolated',
        passed: fullReceipts.passed && pM11.passed && pEventsAllowlist.passed,
        detail: `${formatTestStats('M11', pM11)}; ${formatTestStats('events', pEventsAllowlist)}; ${fullDetail}`,
      },
    ]);
  }

  if (req === 'R5') {
    const pCatalogM10 = runNodeTestPattern('test/gateway-models.test.mjs', 'Matrix #10:');
    const pPanelDesktop = runNodeTestPattern(
      'test/cat-ride-dragon-panel.test.mjs',
      'S4 gateway_getState_and_redaction|S4 gateway_refreshModelCatalog_and_nonblocking'
    );
    const pPanelConcurrency = runNodeTestPattern(
      'test/cat-ride-dragon-panel.test.mjs',
      'S4 gateway_saveSettings_validation_optimistic_lock_and_roundtrip|S4 gateway_importSettings_forged_binding_ignored_and_reset|S4 sidecar_passive_prewarm_gating_nonblocking_and_restartRecommended'
    );
    const uiTests = runNodeTestFiles(['test/swarm-ui.test.mjs']);
    const uiStatic = scanUiSafetyAndTokens();
    return buildCaseResult('M10-panel-rpc-race-and-ui', [
      {
        id: 'desktop_listed_vs_unknown_and_stale_refresh',
        passed: pCatalogM10.passed && pPanelDesktop.passed && uiTests.passed,
        detail: `${formatTestStats('M10', pCatalogM10)}; ${formatTestStats('panel', pPanelDesktop)}; ${formatTestStats('ui', uiTests)}`,
      },
      {
        id: 'request_seq_mode_guard_and_draft_preserved',
        passed: pPanelConcurrency.passed && uiTests.passed,
        detail: `${formatTestStats('panel-lock', pPanelConcurrency)}; ${formatTestStats('ui', uiTests)}`,
      },
      {
        id: 'no_innerhtml_no_emoji_design_tokens',
        passed: uiStatic.passed && uiTests.passed,
        detail: `${uiStatic.detail}; ${formatTestStats('ui', uiTests)}`,
      },
    ]);
  }

  if (req === 'R6') {
    const compareRes = runNodeScript('scripts/compare-routing.mjs');
    const compareOk = compareRes.passed && compareRes.stdout.includes('TianGong v1.11.1');
    const upstreamTests = runNodeTestFiles(
      ['references/TianGong-v1.11.1/test/gateway-models.test.mjs'],
      { isolate: false }
    );
    const buildRes = runNodeScript('scripts/build.mjs');
    const verifyRes = buildRes.passed
      ? runNodeScript('scripts/verify-distribution.mjs', ['--no-release'])
      : { passed: false, exitCode: 1, missingFiles: [], stats: emptyStats(), stdout: '' };
    const fullTestRes = runNodeScript('scripts/test.mjs', [], { parseTests: true });
    return buildCaseResult('M12-upstream-calibration-and-full-suite', [
      {
        id: 'compare_routing_v1111_native_and_gateway',
        passed: compareOk,
        detail: `compare-routing exit=${compareRes.exitCode} ${sanitizeDetail(compareRes.stdout)}`,
      },
      {
        id: 'upstream_gateway_models_test_pass',
        passed: upstreamTests.passed,
        detail: formatTestStats('TianGong-v1.11.1/gateway-models', upstreamTests),
      },
      {
        id: 'build_dist_and_full_test_zero_skipped',
        passed: buildRes.passed && verifyRes.passed && fullTestRes.passed,
        detail: `build=${buildRes.exitCode} verify=${verifyRes.exitCode}; ${formatTestStats('full-suite', fullTestRes)}`,
      },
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
      throw new Error(`--req 必须为 R1/R2/R3/R4/R5/R6 之一，当前为：${req || '<empty>'}`);
    }
    reportTarget = validateReportPath(parsed.report);
  } catch (err) {
    process.stderr.write(`[magpie-acceptance] 参数错误：${sanitizeDetail(err?.message || err)}\n`);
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

  process.stdout.write(`[magpie-acceptance] req=${req} case=${result.caseObj.id} status=${result.caseObj.status} report=${reportTarget.relPath}\n`);
  for (const item of result.details) {
    process.stdout.write(`  - ${item.id}: ${item.status} (${item.detail})\n`);
  }
  process.stdout.write(`TG-ACCEPTANCE-V1 ${digest}\n`);

  if (!result.passed) {
    process.exit(1);
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  const selfPath = resolve(fileURLToPath(import.meta.url));
  const entryPath = resolve(process.argv[1]);
  return process.platform === 'win32'
    ? selfPath.toLowerCase() === entryPath.toLowerCase()
    : selfPath === entryPath;
})();

if (isDirectRun) {
  main();
}
