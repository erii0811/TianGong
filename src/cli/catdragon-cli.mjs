/**
 * TianGong `catdragon` deterministic CLI entrypoint (bundled to `dist/catdragon-cli.mjs`).
 * Host-bound role handoff and read-only review share the existing run ledger.
 * Zero third-party runtime dependencies (Node.js built-ins only).
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXIT_CODES,
  applyPatchRun,
  approveRun,
  auditRun,
  cancelRun,
  dispatchRun,
  escalateRun,
  getRunStatus,
  resumeRun,
  setRunRoles,
  handoffRun,
  reopenRun,
  rollbackRun,
  runDoctor,
  setWorkspaceTrust,
} from '../../packages/cat-ride-dragon/src/index.mjs';
import { parseRoleInstruction, resolveReviewRole } from '../../packages/cat-ride-dragon/src/instruction.mjs';
import { runRoleSummary } from '../../packages/cat-ride-dragon/src/store.mjs';
import { COMPACT_RECEIPT_MAX_BYTES } from '../../packages/cat-ride-dragon/src/constants.mjs';
import {
  createDragonBridgeDeps,
  getPluginDataDir,
  redactDragonText,
} from '../modules/cat-ride-dragon/bridge.mjs';
import { runReviewCli } from './dragon-review-cli.mjs';
import { activation, hookWorkspaces } from '../core/activation.mjs';
import { PLUGIN_REPOSITORY, PLUGIN_VERSION } from '../core/plugin-meta.mjs';
import { loadSettings } from '../core/settings.mjs';
import { redactCredentialsDeep } from '../core/privacy-redact.mjs';
import {
  readInstalledVersion,
  readRecentReleaseNotes,
  readUpdateState,
  reconcileReleaseNotesState,
  runUpdateCheck,
  runUpdateInstall,
} from '../core/updater.mjs';

const FALLBACK_CLI_VERSION = typeof __DRAGON_RIDER_VERSION__ !== 'undefined'
  ? __DRAGON_RIDER_VERSION__
  : PLUGIN_VERSION;

const VALID_UPDATE_ACTIONS = new Set(['status', 'check', 'install', 'notes']);

const VALID_COMMANDS = new Set([
  'mode',
  'doctor',
  'trust',
  'dispatch',
  'resume',
  'handoff',
  'reopen',
  'intent',
  'roles',
  'review',
  'apply',
  'status',
  'audit',
  'approve',
  'escalate',
  'rollback',
  'cancel',
  'update',
]);

const VALUE_FLAGS = new Set([
  'data-dir',
  'conversation-id',
  'attempt',
  'conversation',
  'workspace',
  'contract',
  'verdict',
  'run',
  'round',
  'reason',
  'version',
  'member',
  'instruction',
  'executor',
  'reviewer',
  'repo',
  'plugin-root',
  'limit',
]);

const BOOL_FLAGS = new Set([
  'status',
  'json',
  'fresh',
  'verify',
  'hygiene',
  'cleanup',
  'force',
  'revoke',
  'help',
]);

function createWriters(ioOpts = {}) {
  const writeOut = typeof ioOpts.stdout === 'function'
    ? ioOpts.stdout
    : (ioOpts.stdout && typeof ioOpts.stdout.write === 'function'
        ? (chunk) => ioOpts.stdout.write(chunk)
        : (chunk) => process.stdout.write(chunk));
  const writeErr = typeof ioOpts.stderr === 'function'
    ? ioOpts.stderr
    : (ioOpts.stderr && typeof ioOpts.stderr.write === 'function'
        ? (chunk) => ioOpts.stderr.write(chunk)
        : (chunk) => process.stderr.write(chunk));
  return { writeOut, writeErr };
}

function readStdinUtf8(ioOpts = {}) {
  if (ioOpts.stdinText !== undefined) {
    return Promise.resolve(String(ioOpts.stdinText));
  }
  const stream = ioOpts.stdin || process.stdin;
  return new Promise((resolvePromise) => {
    let raw = '';
    try {
      if (typeof stream.setEncoding === 'function') {
        stream.setEncoding('utf8');
      }
      stream.on('data', (chunk) => {
        raw += String(chunk);
      });
      stream.on('end', () => resolvePromise(raw));
      stream.on('error', () => resolvePromise(''));
    } catch {
      resolvePromise('');
    }
  });
}

function parseCliArgs(argv) {
  const list = Array.isArray(argv) ? argv : [];
  let command = '';
  let subcommand = '';
  const flags = {};
  let startIdx = 0;

  if (list.length > 0 && !String(list[0]).startsWith('-')) {
    command = String(list[0] || '').trim().toLowerCase();
    startIdx = 1;
    if (command === 'update' && list.length > 1 && !String(list[1]).startsWith('-')) {
      subcommand = String(list[1] || '').trim().toLowerCase();
      startIdx = 2;
    }
  }

  for (let i = startIdx; i < list.length; i += 1) {
    const token = String(list[i] ?? '');
    if (!token) continue;

    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }

    if (!token.startsWith('--')) {
      if (command === 'update' && !subcommand && !token.startsWith('-')) {
        subcommand = token.trim().toLowerCase();
        continue;
      }
      return { error: `Unexpected positional argument: ${token}`, command, subcommand, flags };
    }

    const eqIdx = token.indexOf('=');
    const hasInline = eqIdx > 2;
    const key = hasInline ? token.slice(2, eqIdx) : token.slice(2);
    const inlineVal = hasInline ? token.slice(eqIdx + 1) : '';

    if (BOOL_FLAGS.has(key)) {
      if (hasInline) {
        const lower = inlineVal.trim().toLowerCase();
        flags[key] = lower !== 'false' && lower !== '0';
      } else {
        flags[key] = true;
      }
      continue;
    }

    if (VALUE_FLAGS.has(key)) {
      let val = '';
      if (hasInline) {
        val = inlineVal;
      } else {
        const next = list[i + 1];
        if (next === undefined || String(next).startsWith('--') || String(next) === '-h') {
          return { error: `Missing value for --${key}`, command, subcommand, flags };
        }
        val = String(next);
        i += 1;
      }
      flags[key] = val;
      continue;
    }

    return { error: `Unknown flag: --${key}`, command, subcommand, flags };
  }

  return { error: '', command, subcommand, flags };
}

function resolveCliPluginRoot({ flagPluginRoot, ioPluginRoot, cwd, env }) {
  if (typeof flagPluginRoot === 'string' && flagPluginRoot.trim()) {
    return resolve(cwd, flagPluginRoot.trim());
  }
  if (typeof ioPluginRoot === 'string' && ioPluginRoot.trim()) {
    return resolve(cwd, ioPluginRoot.trim());
  }
  const envRoot = String(env?.PLUGIN_ROOT || env?.AGY_PLUGIN_ROOT || '').trim();
  if (envRoot) {
    return resolve(envRoot);
  }
  try {
    const scriptDir = dirname(fileURLToPath(import.meta.url));
    const candidates = [
      resolve(scriptDir, '..'),
      resolve(scriptDir, '..', '..'),
      scriptDir,
    ];
    for (const dir of candidates) {
      if (existsSync(join(dir, 'plugin.json'))) {
        return dir;
      }
    }
    return resolve(scriptDir, '..', '..');
  } catch {
    return '';
  }
}

function parsePositiveIntFlag(raw, name) {
  if (raw === undefined) return { ok: true, value: undefined };
  const s = String(raw).trim();
  if (!/^[1-9]\d*$/.test(s)) {
    return { ok: false, error: `--${name} must be a positive integer.` };
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n)) {
    return { ok: false, error: `--${name} is out of range.` };
  }
  return { ok: true, value: n };
}

async function readJsonArg(spec, label, { cwd, ioOpts }) {
  const clean = String(spec || '').trim();
  if (!clean) {
    return { ok: false, error: `--${label} is required.` };
  }
  let rawText = '';
  if (clean === '-') {
    rawText = await readStdinUtf8(ioOpts);
  } else {
    const absPath = resolve(cwd, clean);
    if (!existsSync(absPath)) {
      return { ok: false, error: `${label} file not found: ${absPath}` };
    }
    try {
      rawText = readFileSync(absPath, 'utf8');
    } catch (err) {
      return { ok: false, error: `Failed to read ${label} file: ${err.message}` };
    }
  }
  const cleanText = rawText.charCodeAt(0) === 0xFEFF ? rawText.slice(1) : rawText;
  if (!cleanText.trim()) {
    return { ok: false, error: `${label} JSON input is empty.` };
  }
  try {
    return { ok: true, value: JSON.parse(cleanText) };
  } catch (err) {
    return { ok: false, error: `Invalid JSON in --${label}: ${err.message}` };
  }
}

function formatUsage() {
  return [
    'Dragon Rider (龙骑士) catdragon CLI (cross-model Codex/Gemini execution & review gate)',
    'Usage: node dist/catdragon-cli.mjs <command> [options]',
    '',
    'Commands:',
    '  intent   --instruction <role request> [--json]',
    '  mode     [--workspace <dir>] [--json]',
    '  doctor   [--executor gpt|gemini] [--reviewer auto|gpt|gemini|dual] [--workspace <dir>] [--data-dir <dir>] [--json]',
    '  trust    --workspace <dir> [--revoke] [--reason <text>] [--data-dir <dir>] [--json]',
    '  dispatch [--instruction <role request>] --contract <file|-> [--attempt <id>] [--conversation-id <id>] [--workspace <dir>] [--data-dir <dir>] [--json]',
    '  roles    [--instruction <role request>] --run <id> --workspace <dir> --round <n> [--version <n>] [--executor gpt|gemini] [--reviewer auto|gpt|gemini|dual] --conversation-id <id> [--json]',
    '  reopen   --run <id> --workspace <dir> --round <n> --conversation-id <id> [--json]',
    '  handoff  --run <id> --workspace <dir> --round <n> --member <id> --conversation-id <id> [--json]',
    '  review   [--instruction <role request>] --workspace <dir> --contract <file|-> --conversation-id <id> [--reviewer gpt|gemini|dual | --status] [--json]',
    '  resume   --run <id> --verdict <file|-> [--fresh] [--data-dir <dir>] [--json]',
    '  apply    --run <id> [--round <n>] [--verdict <file|->] [--verify] [--data-dir <dir>] [--json]',
    '  status   [--workspace <dir>] [--run <id>] [--conversation-id <id>] [--data-dir <dir>] [--json]',
    '  audit    --run <id> [--round <n>] [--hygiene | --cleanup] [--data-dir <dir>] [--json]',
    '  approve  --run <id> --verdict <file|-> [--data-dir <dir>] [--json]',
    '  escalate --run <id> --reason <text> [--data-dir <dir>] [--json]',
    '  rollback --run <id> [--round <n>] [--force] [--data-dir <dir>] [--json]',
    '  cancel   (--run <id> | --workspace <dir>) [--data-dir <dir>] [--json]',
    '  update   [status|check|install|notes] [--repo <owner/repo>] [--plugin-root <dir>] [--limit <n>] [--force] [--data-dir <dir>] [--json]',
    '',
    'Exit codes: 0=ok | 1=error | 2=invalid args/contract | 3=warning | 4=needs human decision',
  ].join('\n');
}

function fitCompactJsonOutput(payload) {
  const clean = redactCredentialsDeep(payload).value;
  let serialized = JSON.stringify(clean);
  if (Buffer.byteLength(serialized, 'utf8') <= COMPACT_RECEIPT_MAX_BYTES) {
    return serialized;
  }

  // Progressively compact receipt payload to stay strictly <= 1.5 KB (1536 bytes).
  const compactObj = {
    ok: Boolean(clean.ok),
    exitCode: clean.exitCode,
    runId: clean.runId || '',
    round: clean.round || 1,
    state: clean.state || '',
    status: clean.status || '',
    ...(clean.reason ? { reason: clean.reason } : {}),
    ...(clean.challenge ? { challenge: clean.challenge, model: clean.model, delegationPrompt: clean.delegationPrompt } : {}),
    ...(clean.reviewWarning ? { reviewWarning: clean.reviewWarning } : {}),
    ...(clean.executor ? { executor: clean.executor, plannedModel: clean.plannedModel, actualModel: clean.actualModel } : {}),
    ...(clean.threadId ? { threadId: clean.threadId } : {}),
    ...(clean.usedFresh !== undefined ? { usedFresh: clean.usedFresh } : {}),
    ...(clean.warnings?.length ? { warnings: clean.warnings } : {}),
    ...(clean.receipt ? { receipt: { ...clean.receipt } } : {}),
  };

  serialized = JSON.stringify(compactObj);
  if (Buffer.byteLength(serialized, 'utf8') <= COMPACT_RECEIPT_MAX_BYTES) {
    return serialized;
  }

  if (compactObj.receipt && typeof compactObj.receipt === 'object') {
    const r = compactObj.receipt;
    const steps = [
      () => { r.changedFiles = (r.changedFiles || []).slice(0, 4); r.commandReceipts = (r.commandReceipts || []).slice(0, 2); },
      () => { r.summary = String(r.summary || '').slice(0, 80); r.unresolved = []; r.scopeViolations = (r.scopeViolations || []).slice(0, 2); },
      () => { r.changedFiles = []; r.commandReceipts = []; r.summary = ''; },
      () => { delete compactObj.receipt; },
    ];
    for (const step of steps) {
      step();
      serialized = JSON.stringify(compactObj);
      if (Buffer.byteLength(serialized, 'utf8') <= COMPACT_RECEIPT_MAX_BYTES) {
        return serialized;
      }
    }
  }

  const minimal = {
    ok: Boolean(clean.ok),
    exitCode: clean.exitCode,
    runId: clean.runId || '',
    round: clean.round || 1,
    state: clean.state || '',
    status: clean.status || '',
    ...(clean.reason ? { reason: String(clean.reason).slice(0, 64) } : {}),
    ...(clean.challenge ? { challenge: clean.challenge, model: clean.model } : {}),
    ...(clean.reviewWarning ? { reviewWarning: clean.reviewWarning } : {}),
    truncated: true,
  };
  return JSON.stringify(minimal);
}

function formatTextOutput(command, result) {
  const safe = redactCredentialsDeep(result).value;
  if (command === 'update') {
    const lines = [
      `[catdragon update ${safe.action || 'status'}] ok=${Boolean(safe.ok)} exit=${safe.exitCode}${safe.status ? ` status=${safe.status}` : ''}`,
    ];
    if (safe.currentVersion) lines.push(`currentVersion: v${safe.currentVersion}`);
    if (safe.latestVersion) lines.push(`latestVersion: v${safe.latestVersion}`);
    if (safe.applied !== undefined) lines.push(`applied: ${Boolean(safe.applied)}`);
    if (safe.canInstall !== undefined) lines.push(`canInstall: ${Boolean(safe.canInstall)}`);
    if (Array.isArray(safe.entries)) {
      lines.push(`entries: ${safe.entries.length}`);
      for (const entry of safe.entries.slice(0, 5)) {
        const firstLine = typeof entry.summary === 'string' && entry.summary.trim()
          ? entry.summary.trim().split('\n')[0]
          : '';
        lines.push(`- v${entry.version}${entry.date ? ` (${entry.date})` : ''}${firstLine ? `: ${firstLine}` : ''}`);
      }
    }
    if (safe.releaseUrl) lines.push(`releaseUrl: ${safe.releaseUrl}`);
    if (safe.error || safe.message) lines.push(`message: ${safe.error || safe.message}`);
    return redactDragonText(lines.join('\n'));
  }
  if (command === 'dispatch' || command === 'resume') {
    const rec = safe.receipt || {};
    const files = Array.isArray(rec.changedFiles) ? rec.changedFiles.slice(0, 6).join(', ') : '';
    const lines = [
      `[${command}] runId=${safe.runId || '-'} round=${safe.round ?? '-'} state=${safe.state || '-'} status=${safe.status || '-'} exit=${safe.exitCode}`,
      ...(safe.reviewWarning ? [safe.reviewWarning] : []),
      ...(safe.challenge ? ['M3-PATCH ' + safe.challenge] : []),
      ...(safe.reason ? [`reason: ${safe.reason}`] : []),
      ...(safe.message ? [`message: ${safe.message}`] : []),
      ...(safe.warnings || []),
      ...(safe.threadId ? [`threadId: ${safe.threadId}`] : []),
      ...(files ? [`changedFiles: ${files}`] : []),
      ...(safe.artifactsDir ? [`artifactsDir: ${safe.artifactsDir}`] : []),
    ];
    let text = redactDragonText(lines.join('\n'));
    while (Buffer.byteLength(text, 'utf8') > COMPACT_RECEIPT_MAX_BYTES) {
      const idx = text.lastIndexOf('\n');
      if (idx <= 0) {
        text = text.slice(0, Math.floor(COMPACT_RECEIPT_MAX_BYTES / 3));
        break;
      }
      text = text.slice(0, idx);
    }
    return text;
  }

  const header = `[catdragon ${command || 'unknown'}] ok=${Boolean(safe.ok)} exit=${safe.exitCode}${safe.state ? ` state=${safe.state}` : ''}${safe.reason ? ` reason=${safe.reason}` : ''}`;
  const details = [];
  if (safe.plan) details.push(JSON.stringify(safe.plan));
  if (safe.reviewWarning) details.push(safe.reviewWarning);
  if (safe.dispatchReason) details.push('dispatch: ' + safe.dispatchReason);
  if (safe.run?.roleVersion || safe.executor) {
    const role = safe.run || safe;
    details.push('executor: ' + role.executor + '  next: ' + (role.nextExecutor || '-') + '  reviewer: ' + role.reviewer
      + '  version: ' + (role.roleRevision ?? role.version));
    if (role.reviewStatus) details.push('reviews: ' + JSON.stringify(role.reviewStatus));
    if (role.reason) details.push(role.reason);
  }
  if (safe.candidateDigest) details.push('candidate: ' + safe.candidateDigest);
  if (safe.status) details.push('status: ' + safe.status);
  if (safe.run?.cleanupStatus) details.push(`cleanup: ${safe.run.cleanupStatus} ${safe.run.cleanupReason || ''}`.trimEnd());
  if (safe.cleanupStatus) details.push(`cleanup: ${safe.cleanupStatus}`);
  if (safe.message) details.push(String(safe.message));
  if (Array.isArray(safe.errors) && safe.errors.length > 0) {
    details.push(`errors: ${safe.errors.slice(0, 4).map((e) => e.message || JSON.stringify(e)).join('; ')}`);
  }
  if (Array.isArray(safe.violations) && safe.violations.length > 0) {
    details.push(`violations: ${safe.violations.slice(0, 4).map((v) => v.message || JSON.stringify(v)).join('; ')}`);
  }
  if (safe.runId) details.push(`runId: ${safe.runId}`);
  if (safe.wsHash) details.push(`wsHash: ${safe.wsHash}`);
  if (safe.trusted !== undefined && safe.trusted !== null) details.push(`trusted: ${safe.trusted}`);
  if (Array.isArray(safe.runs)) details.push(`runs: ${safe.runs.length}`);
  if (Array.isArray(safe.changedFiles) && safe.changedFiles.length > 0) {
    details.push(`changedFiles (${safe.changedFiles.length}): ${safe.changedFiles.slice(0, 8).join(', ')}`);
  }
  if (safe.codex) {
    details.push(`codex: ${safe.codex.ok ? `${safe.codex.version || 'found'}` : 'missing'} | login=${safe.loginStatus || 'unknown'}`);
  }
  return redactDragonText([header, ...details].join('\n'));
}

function emitOutput(command, result, { asJson, writeOut, compactReceipt }) {
  if (asJson) {
    if (compactReceipt) {
      writeOut(`${fitCompactJsonOutput(result)}\n`);
    } else {
      const clean = redactCredentialsDeep(result).value;
      writeOut(`${JSON.stringify(clean, null, 2)}\n`);
    }
    return;
  }
  writeOut(`${formatTextOutput(command, result)}\n`);
}

function failInvalid(command, message, { asJson, writeOut }) {
  const result = {
    ok: false,
    exitCode: EXIT_CODES.INVALID_CONTRACT,
    command,
    reason: 'invalid_args',
    message: redactDragonText(message),
  };
  emitOutput(command, result, { asJson, writeOut, compactReceipt: false });
  return EXIT_CODES.INVALID_CONTRACT;
}

/**
 * Programmatic CLI entrypoint for direct testing and binary execution.
 *
 * @param {string[]} [argv]
 * @param {{
 *   stdout?: ((text: string) => void) | { write: (text: string) => void },
 *   stderr?: ((text: string) => void) | { write: (text: string) => void },
 *   stdinText?: string,
 *   stdin?: NodeJS.ReadableStream,
 *   deps?: Record<string, unknown>,
 *   cwd?: string,
 *   env?: NodeJS.ProcessEnv,
 *   dataDir?: string,
 *   appDataDir?: string,
 *   quotaSamplesPath?: string,
 * }} [ioOpts]
 * @returns {Promise<number>}
 */
export async function runCatDragonCli(argv = process.argv.slice(2), ioOpts = {}) {
  const { writeOut } = createWriters(ioOpts);
  const list = Array.isArray(argv) ? argv : [];
  const cwd = ioOpts.cwd ? resolve(ioOpts.cwd) : process.cwd();
  const env = ioOpts.env || process.env;

  const { error, command, subcommand, flags } = parseCliArgs(list);
  const asJson = Boolean(flags.json);

  if (flags.help || command === 'help' || (list.length === 0 && !error)) {
    if (asJson) {
      emitOutput('help', { ok: true, exitCode: EXIT_CODES.OK, usage: formatUsage() }, { asJson: true, writeOut, compactReceipt: false });
    } else {
      writeOut(`${formatUsage()}\n`);
    }
    return EXIT_CODES.OK;
  }

  if (error) {
    return failInvalid(command || 'unknown', error, { asJson, writeOut });
  }
  if (flags.status && (command !== 'review' || flags.reviewer !== undefined || flags.instruction !== undefined)) {
    return failInvalid(command, 'Use review --status without --reviewer or --instruction.', { asJson, writeOut });
  }
  if (flags.cleanup && (command !== 'audit' || flags.hygiene || flags.round !== undefined || flags.force)) {
    return failInvalid(command, 'Use audit --run <id> --cleanup without --force, --hygiene or --round.', { asJson, writeOut });
  }

  if (!VALID_COMMANDS.has(command)) {
    return failInvalid(command || 'unknown', `Unknown command: ${command || '(empty)'}`, { asJson, writeOut });
  }

  const dataDir = getPluginDataDir(
    typeof flags['data-dir'] === 'string' && flags['data-dir'].trim()
      ? resolve(cwd, flags['data-dir'].trim())
      : ioOpts.dataDir,
  );
  const flagConvId = typeof flags['conversation-id'] === 'string'
    ? flags['conversation-id'].trim()
    : (typeof flags.conversation === 'string' ? flags.conversation.trim() : '');
  const envConvId = String(env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  if (envConvId && flags['data-dir'] && resolve(dataDir) !== resolve(getPluginDataDir(ioOpts.dataDir)) &&
      ['dispatch', 'resume', 'handoff', 'reopen', 'roles', 'review', 'apply', 'approve', 'rollback'].includes(command)) {
    return failInvalid(command, 'Host-bound operations must use the host data directory.', { asJson, writeOut });
  }
  const workspace = typeof flags.workspace === 'string' && flags.workspace.trim()
    ? resolve(cwd, flags.workspace.trim())
    : '';

  const roundParsed = parsePositiveIntFlag(flags.round, 'round');
  if (!roundParsed.ok) {
    return failInvalid(command, roundParsed.error, { asJson, writeOut });
  }
  const limitParsed = parsePositiveIntFlag(flags.limit, 'limit');
  if (!limitParsed.ok) {
    return failInvalid(command, limitParsed.error, { asJson, writeOut });
  }

  const buildDeps = (convIdHint = flagConvId || envConvId) => createDragonBridgeDeps({
    closing: ['audit', 'cancel', 'rollback', 'escalate', 'status'].includes(command),
    dataDir,
    appDataDir: ioOpts.appDataDir || env.ANTIGRAVITY_APP_DATA_DIR,
    quotaSamplesPath: ioOpts.quotaSamplesPath,
    conversationId: convIdHint,
    // An explicit flag or contract must never hide the host's blueprint binding.
    hostConversationId: envConvId,
    overrides: {
      env,
      ...(ioOpts.deps || {}),
    },
  });

  try {
    const roots = hookWorkspaces({ conversationId: envConvId, cwd: workspace || cwd }, dataDir);
    const gate = activation({ settings: loadSettings({ dataDir }), roots });
    if (command === 'mode') {
      emitOutput(command, { ok: true, exitCode: 0, ...gate, status: gate.active ? 'active' : 'passive' },
        { asJson, writeOut, compactReceipt: false });
      return EXIT_CODES.OK;
    }
    if (!gate.active && !['audit', 'cancel', 'rollback', 'escalate', 'status', 'intent', 'update'].includes(command)
      && !(command === 'trust' && flags.revoke)) {
      emitOutput(command, { ok: false, exitCode: EXIT_CODES.NEEDS_HUMAN, reason: gate.reason,
        message: '龙骑士待命。暂停新增工作，保留状态、审计、取消、撤销信任、回滚和人工升级。' },
      { asJson, writeOut, compactReceipt: false });
      return EXIT_CODES.NEEDS_HUMAN;
    }
    if (flags.instruction !== undefined && !['intent','dispatch','roles','review'].includes(command)) {
      return failInvalid(command, 'Unsupported --instruction.', { asJson, writeOut });
    }
    if ((flags.repo !== undefined || flags['plugin-root'] !== undefined || flags.limit !== undefined) && command !== 'update') {
      return failInvalid(command, 'Flags --repo, --plugin-root and --limit are only supported by update.', { asJson, writeOut });
    }
    if (command === 'update') {
      const action = subcommand || 'status';
      if (!VALID_UPDATE_ACTIONS.has(action)) {
        return failInvalid(command, `Unknown update action: ${action}. Expected status|check|install|notes.`, { asJson, writeOut });
      }
      const pluginRoot = resolveCliPluginRoot({
        flagPluginRoot: flags['plugin-root'],
        ioPluginRoot: ioOpts.pluginRoot,
        cwd,
        env,
      });
      const currentVersion = ioOpts.currentVersion || readInstalledVersion(pluginRoot, FALLBACK_CLI_VERSION);
      const repoOverride = flags.repo !== undefined ? String(flags.repo).trim() : undefined;
      const settings = loadSettings({ dataDir });

      if (action === 'status') {
        reconcileReleaseNotesState({
          dataDir,
          pluginRoot,
          currentVersion,
          ...(repoOverride !== undefined ? { repository: repoOverride } : {}),
        });
        const updateState = readUpdateState({ dataDir, currentVersion });
        const result = {
          ok: true,
          exitCode: EXIT_CODES.OK,
          command: 'update',
          action: 'status',
          currentVersion: updateState.currentVersion || currentVersion,
          latestVersion: updateState.latestVersion || '',
          status: updateState.status,
          canInstall: Boolean(updateState.canInstall),
          repository: settings.autoUpdate?.repository || PLUGIN_REPOSITORY,
          autoCheckOnStart: settings.autoUpdate?.autoCheckOnStart !== false,
          autoInstallOnIdle: Boolean(settings.autoUpdate?.autoInstallOnIdle),
          checkIntervalHours: settings.autoUpdate?.checkIntervalHours ?? 6,
          updateState,
        };
        emitOutput(command, result, { asJson, writeOut, compactReceipt: false });
        return EXIT_CODES.OK;
      }

      if (action === 'check') {
        const updateState = await runUpdateCheck({
          dataDir,
          pluginRoot,
          settings,
          currentVersion,
          ...(repoOverride !== undefined ? { repository: repoOverride } : {}),
          force: Boolean(flags.force),
          ...(ioOpts.fetchImpl ? { fetchImpl: ioOpts.fetchImpl } : {}),
        });
        let exitCode = EXIT_CODES.OK;
        if (updateState.status === 'fork-source-blocked' || updateState.status === 'invalid-config') {
          exitCode = EXIT_CODES.INVALID_CONTRACT;
        } else if (updateState.status === 'failed' || updateState.status === 'rate-limited') {
          exitCode = EXIT_CODES.ERROR;
        }
        const result = {
          ok: exitCode === EXIT_CODES.OK,
          exitCode,
          command: 'update',
          action: 'check',
          status: updateState.status,
          currentVersion: updateState.currentVersion || currentVersion,
          latestVersion: updateState.latestVersion || '',
          canInstall: Boolean(updateState.canInstall),
          ...(updateState.error ? { error: updateState.error, message: updateState.error } : {}),
          updateState,
        };
        emitOutput(command, result, { asJson, writeOut, compactReceipt: false });
        return exitCode;
      }

      if (action === 'install') {
        const res = await runUpdateInstall({
          dataDir,
          pluginRoot,
          settings,
          currentVersion,
          ...(repoOverride !== undefined ? { repository: repoOverride } : {}),
          triggerSource: 'manual',
          force: Boolean(flags.force),
          stopOtherSidecars: true,
          ...(ioOpts.fetchImpl ? { fetchImpl: ioOpts.fetchImpl } : {}),
          ...(ioOpts.isBusyFn ? { isBusyFn: ioOpts.isBusyFn } : {}),
        });
        let exitCode = EXIT_CODES.OK;
        if (!res.ok) {
          const st = res.updateState?.status;
          if (st === 'fork-source-blocked' || st === 'invalid-config') {
            exitCode = EXIT_CODES.INVALID_CONTRACT;
          } else if (
            res.reason === 'busy'
            || /已有更新任务正在执行中|获取更新锁失败/.test(String(res.error || ''))
          ) {
            exitCode = EXIT_CODES.NEEDS_HUMAN;
          } else {
            exitCode = EXIT_CODES.ERROR;
          }
        }
        const result = {
          ok: Boolean(res.ok),
          exitCode,
          command: 'update',
          action: 'install',
          applied: Boolean(res.applied),
          willSelfRestart: Boolean(res.willSelfRestart),
          status: res.updateState?.status || '',
          currentVersion: res.updateState?.currentVersion || currentVersion,
          latestVersion: res.updateState?.latestVersion || '',
          ...(res.error ? { error: res.error, message: res.error } : {}),
          updateState: res.updateState,
        };
        emitOutput(command, result, { asJson, writeOut, compactReceipt: false });
        return exitCode;
      }

      const notes = readRecentReleaseNotes({
        dataDir,
        pluginRoot,
        currentVersion,
        ...(limitParsed.value !== undefined ? { limit: limitParsed.value } : {}),
        ...(repoOverride !== undefined ? { repository: repoOverride } : {}),
      });
      const result = {
        ok: true,
        exitCode: EXIT_CODES.OK,
        command: 'update',
        action: 'notes',
        currentVersion: notes.currentVersion,
        pendingReleaseNotes: notes.pendingReleaseNotes,
        entries: notes.entries,
        highlightVersions: notes.highlightVersions,
        releaseUrl: notes.releaseUrl,
      };
      emitOutput(command, result, { asJson, writeOut, compactReceipt: false });
      return EXIT_CODES.OK;
    }
    if (command === 'intent') {
      const intent = parseRoleInstruction(flags.instruction, flags.executor);
      const exitCode = intent.ok ? EXIT_CODES.OK : EXIT_CODES.INVALID_CONTRACT;
      emitOutput(command, { ...intent, exitCode }, { asJson, writeOut });
      return exitCode;
    }
    if (command === 'doctor') {
      const report = await runDoctor(
        {
          dataDir,
          workspace: workspace || undefined, executor: flags.executor, reviewer: flags.reviewer,
        },
        buildDeps(),
      );
      const exitCode = Number.isInteger(report?.exitCode) ? report.exitCode : EXIT_CODES.OK;
      const result = { ok: report?.ok !== false && exitCode === EXIT_CODES.OK, exitCode, ...report };
      emitOutput(command, result, { asJson, writeOut, compactReceipt: false });
      return exitCode;
    }

    if (command === 'trust') {
      if (!workspace) {
        return failInvalid(command, '--workspace is required for trust.', { asJson, writeOut });
      }
      const res = setWorkspaceTrust(
        {
          dataDir,
          workspace,
          revoke: Boolean(flags.revoke),
          note: typeof flags.reason === 'string' ? flags.reason : '',
        },
        buildDeps(),
      );
      const exitCode = Number.isInteger(res?.exitCode) ? res.exitCode : EXIT_CODES.ERROR;
      emitOutput(command, res, { asJson, writeOut, compactReceipt: false });
      return exitCode;
    }

    if (['review', 'roles', 'handoff', 'reopen'].includes(command)) {
      const conversationId = flagConvId || envConvId;
      if (!workspace || !conversationId || envConvId && envConvId !== conversationId) {
        return failInvalid(command, 'An owned workspace and matching conversation are required.', { asJson, writeOut });
      }
      const common = { dataDir, workspace, conversationId };
      const deps = buildDeps();
      let res;
      if (command === 'review') {
        if (flags.instruction !== undefined) {
          const resolved = resolveReviewRole({ reviewer: flags.reviewer, instruction: flags.instruction });
          if (!resolved.ok) {
            return failInvalid(command, 'Ambiguous review instruction.', { asJson, writeOut });
          }
          flags.reviewer = resolved.reviewer;
        }
        const input = await readJsonArg(flags.contract, 'contract', { cwd, ioOpts });
        if (!input.ok) return failInvalid(command, input.error, { asJson, writeOut });
        res = await runReviewCli({ ...common, hostConversationId: envConvId, contract: input.value,
          reviewer: flags.reviewer, statusOnly: flags.status, appDataDir: ioOpts.appDataDir || env.ANTIGRAVITY_APP_DATA_DIR }, deps);
      } else {
        const runId = flags.run?.trim();
        if (!runId || !roundParsed.value) return failInvalid(command, '--run and --round required.', { asJson, writeOut });
        const target = { ...common, runId, round: roundParsed.value };
        if (command === 'roles') {
          const version = flags.version === '0' ? { ok: true, value: 0 } : parsePositiveIntFlag(flags.version, 'version');
          if (!version.ok) return failInvalid(command, version.error, { asJson, writeOut });
          res = await setRunRoles({ ...target, instruction: flags.instruction, version: version.value, executor: flags.executor, reviewer: flags.reviewer }, deps);
        } else if (command === 'reopen') {
          res = await reopenRun(target, deps);
        } else {
          res = await handoffRun({ ...target, memberId: flags.member }, deps);
        }
      }
      emitOutput(command, res, { asJson, writeOut, compactReceipt: command === 'handoff' });
      return res.exitCode;
    }

    if (command === 'dispatch') {
      if (flags.contract === undefined) {
        return failInvalid(command, '--contract <file|-> is required for dispatch.', { asJson, writeOut });
      }
      const parsedContract = await readJsonArg(flags.contract, 'contract', { cwd, ioOpts });
      if (!parsedContract.ok) {
        return failInvalid(command, parsedContract.error, { asJson, writeOut });
      }
      const contract = parsedContract.value && typeof parsedContract.value === 'object' && !Array.isArray(parsedContract.value)
        ? { ...parsedContract.value }
        : parsedContract.value;
      if (contract && typeof contract === 'object' && !Array.isArray(contract)) {
        if (['executor','reviewer'].some(k => flags[k] !== undefined && contract[k] !== undefined && flags[k] !== contract[k])) {
          return failInvalid(command, 'Role selection conflicts with contract.', { asJson, writeOut });
        }
        if (flags.executor !== undefined) contract.executor = flags.executor;
        if (flags.reviewer !== undefined) contract.reviewer = flags.reviewer;
        if (!contract.workspace && workspace) {
          contract.workspace = workspace;
        }
      }
      const explicitConvId = flagConvId
        ? flagConvId
        : (!contract?.conversationId && envConvId ? envConvId : undefined);
      const res = await dispatchRun(
        {
          dataDir,
          attemptId: flags.attempt,
          instruction: flags.instruction,
          workspace,
          contract,
          conversationId: explicitConvId,
        },
        buildDeps(explicitConvId ?? contract?.conversationId ?? ''),
      );
      const exitCode = Number.isInteger(res?.exitCode) ? res.exitCode : EXIT_CODES.ERROR;
      emitOutput(command, res, { asJson, writeOut, compactReceipt: true });
      return exitCode;
    }

    if (command === 'resume') {
      const runId = typeof flags.run === 'string' ? flags.run.trim() : '';
      if (!runId) {
        return failInvalid(command, '--run <id> is required for resume.', { asJson, writeOut });
      }
      if (flags.verdict === undefined) {
        return failInvalid(command, '--verdict <file|-> is required for resume.', { asJson, writeOut });
      }
      const parsedVerdict = await readJsonArg(flags.verdict, 'verdict', { cwd, ioOpts });
      if (!parsedVerdict.ok) {
        return failInvalid(command, parsedVerdict.error, { asJson, writeOut });
      }
      let resumeConvId = flagConvId || envConvId;
      if (!resumeConvId) {
        try {
          const st = getRunStatus({ dataDir, runId }, buildDeps(''));
          resumeConvId = String(st?.run?.conversationId || '').trim();
        } catch {
          resumeConvId = '';
        }
      }
      const res = await resumeRun(
        {
          dataDir,
          runId,
          verdict: parsedVerdict.value,
          fresh: Boolean(flags.fresh),
        },
        buildDeps(resumeConvId),
      );
      const exitCode = Number.isInteger(res?.exitCode) ? res.exitCode : EXIT_CODES.ERROR;
      emitOutput(command, res, { asJson, writeOut, compactReceipt: true });
      return exitCode;
    }

    if (command === 'apply') {
      const runId = typeof flags.run === 'string' ? flags.run.trim() : '';
      if (!runId) {
        return failInvalid(command, '--run <id> is required for apply.', { asJson, writeOut });
      }
      const review = flags.verdict === undefined ? null : await readJsonArg(flags.verdict, 'verdict', { cwd, ioOpts });
      if (review && !review.ok) return failInvalid(command, review.error, { asJson, writeOut });
      const res = await applyPatchRun(
        {
          dataDir,
          runId,
          round: roundParsed.value,
          verify: Boolean(flags.verify),
          verdict: review?.value,
          force: Boolean(flags.force),
        },
        buildDeps(),
      );
      const exitCode = Number.isInteger(res?.exitCode) ? res.exitCode : EXIT_CODES.ERROR;
      emitOutput(command, res, { asJson, writeOut, compactReceipt: false });
      return exitCode;
    }

    if (command === 'status') {
      const runId = typeof flags.run === 'string' ? flags.run.trim() : '';
      const res = getRunStatus(
        {
          dataDir,
          runId: runId || undefined,
          workspace: workspace || undefined,
          conversationId: flagConvId || envConvId || undefined,
        },
        buildDeps(),
      );
      if (!runId && res.ok) {
        for (const key of ['runs', 'pending', 'otherPending']) {
          res[key] = res[key].map(r => ({
            runId: r.runId, wsHash: r.wsHash, state: r.state, currentRound: r.currentRound,
            maxRounds: r.maxRounds, workspaceMode: r.workspaceMode, updatedAt: r.updatedAt,
            archived: r.archived, changedFileCount: r.changedFileCount, ...runRoleSummary(r),
            ...(/^[a-z_]{1,64}$/.test(r.reason) ? { reason: r.reason } : {}),
          }));
        }
        if (res.activeLock) res.activeLock = { runId: res.activeLock.runId, startedAt: res.activeLock.startedAt };
      }
      const exitCode = Number.isInteger(res?.exitCode) ? res.exitCode : EXIT_CODES.ERROR;
      emitOutput(command, res, { asJson, writeOut, compactReceipt: false });
      return exitCode;
    }

    if (command === 'audit') {
      const runId = typeof flags.run === 'string' ? flags.run.trim() : '';
      if (!runId) {
        return failInvalid(command, '--run <id> is required for audit.', { asJson, writeOut });
      }
      const res = await auditRun(
        {
          dataDir,
          runId,
          round: roundParsed.value,
          hygiene: Boolean(flags.hygiene),
          cleanup: Boolean(flags.cleanup),
        },
        buildDeps(),
      );
      const exitCode = Number.isInteger(res?.exitCode) ? res.exitCode : EXIT_CODES.ERROR;
      emitOutput(command, res, { asJson, writeOut, compactReceipt: false });
      return exitCode;
    }

    if (command === 'approve') {
      const runId = typeof flags.run === 'string' ? flags.run.trim() : '';
      if (!runId) {
        return failInvalid(command, '--run <id> is required for approve.', { asJson, writeOut });
      }
      if (flags.verdict === undefined) {
        return failInvalid(command, '--verdict <file|-> is required for approve.', { asJson, writeOut });
      }
      const parsedVerdict = await readJsonArg(flags.verdict, 'verdict', { cwd, ioOpts });
      if (!parsedVerdict.ok) {
        return failInvalid(command, parsedVerdict.error, { asJson, writeOut });
      }
      const res = await approveRun(
        {
          dataDir,
          runId,
          verdict: parsedVerdict.value,
        },
        buildDeps(),
      );
      const exitCode = Number.isInteger(res?.exitCode) ? res.exitCode : EXIT_CODES.ERROR;
      emitOutput(command, res, { asJson, writeOut, compactReceipt: false });
      return exitCode;
    }

    if (command === 'escalate') {
      const runId = typeof flags.run === 'string' ? flags.run.trim() : '';
      if (!runId) {
        return failInvalid(command, '--run <id> is required for escalate.', { asJson, writeOut });
      }
      const res = escalateRun(
        {
          dataDir,
          runId,
          reason: typeof flags.reason === 'string' ? flags.reason : '',
        },
        buildDeps(),
      );
      const exitCode = Number.isInteger(res?.exitCode) ? res.exitCode : EXIT_CODES.ERROR;
      emitOutput(command, res, { asJson, writeOut, compactReceipt: false });
      return exitCode;
    }

    if (command === 'rollback') {
      const runId = typeof flags.run === 'string' ? flags.run.trim() : '';
      if (!runId) {
        return failInvalid(command, '--run <id> is required for rollback.', { asJson, writeOut });
      }
      const res = await rollbackRun(
        {
          dataDir,
          runId,
          round: roundParsed.value,
          force: Boolean(flags.force),
        },
        buildDeps(),
      );
      const exitCode = Number.isInteger(res?.exitCode) ? res.exitCode : EXIT_CODES.ERROR;
      emitOutput(command, res, { asJson, writeOut, compactReceipt: false });
      return exitCode;
    }

    if (command === 'cancel') {
      const runId = typeof flags.run === 'string' ? flags.run.trim() : '';
      if (!runId && !workspace) {
        return failInvalid(command, '--run <id> or --workspace <dir> is required for cancel.', { asJson, writeOut });
      }
      const res = await cancelRun(
        {
          dataDir,
          runId: runId || undefined,
          workspace: workspace || undefined,
        },
        buildDeps(),
      );
      const exitCode = Number.isInteger(res?.exitCode) ? res.exitCode : EXIT_CODES.ERROR;
      emitOutput(command, res, { asJson, writeOut, compactReceipt: false });
      return exitCode;
    }

    return failInvalid(command, `Unsupported command: ${command}`, { asJson, writeOut });
  } catch (err) {
    const errRes = {
      ok: false,
      exitCode: EXIT_CODES.ERROR,
      command,
      reason: 'cli_error',
      message: redactDragonText(err?.message || 'Unexpected error'),
    };
    emitOutput(command, errRes, { asJson, writeOut, compactReceipt: false });
    return EXIT_CODES.ERROR;
  }
}

function isDirectCliExecution() {
  if (!process.argv[1]) return false;
  try {
    const selfPath = fileURLToPath(import.meta.url);
    const argPath = resolve(process.argv[1]);
    if (resolve(selfPath).toLowerCase() === argPath.toLowerCase()) return true;
    return realpathSync(selfPath).toLowerCase() === realpathSync(argPath).toLowerCase();
  } catch {
    return false;
  }
}

if (isDirectCliExecution()) {
  runCatDragonCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`${redactDragonText(err?.message || 'catdragon CLI failed')}\n`);
      process.exitCode = EXIT_CODES.ERROR;
    });
}
