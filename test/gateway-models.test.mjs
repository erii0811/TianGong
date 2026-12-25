import './helpers/isolate-tiangong-home.mjs';

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import {
  DEFAULT_GATEWAY_ROUTING,
  GATEWAY_EFFORTS,
  GATEWAY_EFFORT_LABELS,
  GATEWAY_EXPLICIT_TIERS,
  GATEWAY_ROLES,
  GATEWAY_TIERS,
  MODEL_CREDENTIAL_SEG_RE,
  UNBOUND_GATEWAY,
  composeGatewayModelId,
  createGatewayCatalogStore,
  gatewayCatalog,
  gatewayForRoles,
  gatewaySelectionForRoles,
  isGatewayConfirmed,
  isValidGatewayModelId,
  isValidLocalListSource,
  parseMagpieModels,
  projectRouting,
  readDesktopIds,
  readGateway,
  refreshGatewayCatalog,
  resetGatewayCatalogCache,
  resolveExplicitTierModel,
  resolveGatewayPaths,
  resolveGatewayTierForModel,
  sanitizeGatewayRouting,
  splitGatewayModelId,
} from '../src/core/gateway-models.mjs';
import {
  DEFAULT_SETTINGS,
  exportSettings,
  getSettingsPath,
  importSettings,
  loadSettings,
  loadStoredSettings,
  saveSettings,
} from '../src/core/settings.mjs';
import { resolveEffectivePolicy } from '../src/core/project-policy.mjs';
import {
  SWARM_EVENT_MODES,
  SWARM_RECEIPT_STATUSES,
  SWARM_UNVERIFIABLE_REASONS,
  appendEvent,
  readEventWindow,
  swarmFields,
} from '../src/core/events.mjs';

function makeTempSandbox(t, prefix = 'dr-gw-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const home = join(root, 'home');
  const dataDir = join(root, 'plugin-data');
  const adminDir = join(root, 'admin');
  const workspace = join(root, 'workspace');
  const legacyPath = join(home, '.antigravity', 'settings.json');
  const modernPath = join(home, '.gemini', 'config', 'config.json');
  const adminSettingsPath = join(adminDir, 'admin_settings.json');

  mkdirSync(home, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(adminDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  t.after(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const writeJson = (filePath, doc) => {
    mkdirSync(join(filePath, '..'), { recursive: true });
    writeFileSync(filePath, typeof doc === 'string' ? doc : JSON.stringify(doc, null, 2), 'utf8');
  };

  const baseGatewayOpts = (extra = {}) => ({
    home,
    env: {},
    platform: 'linux',
    adminSettingsPath,
    ...extra,
  });

  return {
    root,
    home,
    dataDir,
    adminDir,
    workspace,
    legacyPath,
    modernPath,
    adminSettingsPath,
    writeJson,
    baseGatewayOpts,
  };
}

async function startMockLoopbackServer(t, handler) {
  const server = createServer(handler);
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  t.after(() => new Promise((resolveClose) => {
    server.close(() => resolveClose());
    server.closeAllConnections?.();
  }));
  const addr = server.address();
  return {
    server,
    port: addr.port,
    listUrl: `http://127.0.0.1:${addr.port}/v1/models?format=antigravity`,
  };
}

describe('Gateway model ID rules, splitting & effort labels', () => {
  test('preserves case and effort, distinguishes bare ID vs explicit :none, rejects unsafe inputs', () => {
    assert.deepEqual(GATEWAY_TIERS, ['pro', 'flash', 'flash_lite', 'inherit']);
    assert.deepEqual(GATEWAY_EXPLICIT_TIERS, ['pro', 'flash', 'flash_lite']);
    assert.deepEqual(GATEWAY_EFFORTS, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    assert.deepEqual(GATEWAY_EFFORT_LABELS, {
      none: '关闭',
      minimal: 'Minimal',
      low: 'Low',
      medium: 'Medium',
      high: 'High',
      xhigh: 'Extra',
      max: 'Max',
    });

    const bare = splitGatewayModelId('cloud/fast');
    const explicitNone = splitGatewayModelId('cloud/fast:none');
    const cased = splitGatewayModelId('Cloud/Fast-2.5+Exp:High');
    const nested = splitGatewayModelId('org/team/model_v1:xhigh');

    assert.deepEqual(bare, {
      id: 'cloud/fast',
      fullId: 'cloud/fast',
      baseId: 'cloud/fast',
      effort: '',
      hasEffort: false,
    });
    assert.deepEqual(explicitNone, {
      id: 'cloud/fast:none',
      fullId: 'cloud/fast:none',
      baseId: 'cloud/fast',
      effort: 'none',
      hasEffort: true,
    });
    assert.notEqual(bare.id, explicitNone.id);
    assert.notEqual(bare.effort, explicitNone.effort);
    assert.equal(cased.baseId, 'Cloud/Fast-2.5+Exp');
    assert.equal(cased.effort, 'High');
    assert.equal(nested.baseId, 'org/team/model_v1');
    assert.equal(nested.effort, 'xhigh');

    assert.equal(composeGatewayModelId('cloud/fast', ''), 'cloud/fast');
    assert.equal(composeGatewayModelId('cloud/fast', 'none'), 'cloud/fast:none');
    assert.equal(composeGatewayModelId('cloud/fast:low', 'high'), '');

    // Length boundary: 128 allowed, 129 rejected
    const id128 = `p/${'a'.repeat(126)}`;
    const id129 = `p/${'a'.repeat(127)}`;
    assert.equal(id128.length, 128);
    assert.equal(id129.length, 129);
    assert.equal(isValidGatewayModelId(id128), true);
    assert.equal(isValidGatewayModelId(id129), false);

    // Invalid IDs: missing slash, native model, whitespace, control chars, URLs, path traversal, credentials
    const invalidIds = [
      '',
      null,
      undefined,
      123,
      'other',
      'gemini-4-neon-xhigh',
      'pro',
      'flash_lite',
      ' cloud/fast',
      'cloud/fast ',
      'cloud/ fast',
      'cloud/fast\n',
      'cloud/fast\x00',
      'cloud/fast\u202E',
      'cloud/fast:',
      'cloud/fast:high:low',
      'https://example.com/v1/models',
      'http://127.0.0.1:8080/v1/models',
      'file:///etc/passwd',
      '../secret/model',
      'cloud/../model',
      'cloud/..',
      `cloud/${['sk', '1234567890abcdefghijklmnop'].join('-')}`,
      `cloud/${['sk', 'EXAMPLE1234567890abcdefghij'].join('-')}`,
      `cloud/${['ghp', '1234567890abcdefghij1234'].join('_')}`,
      `cloud/${['AIza', 'SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe'].join('')}`,
      'cloud/AKIAIOSFODNN7EXAMPLE',
      'cloud/eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0In0.sig',
      'Cloud Fast (High)',
    ];
    for (const bad of invalidIds) {
      assert.equal(isValidGatewayModelId(bad), false, `expected invalid: ${String(bad)}`);
      assert.equal(splitGatewayModelId(bad), null, `expected null split: ${String(bad)}`);
    }

    // Unified case-insensitive credential segment regex rejects uppercase/infix/+/- credential segments without false positives
    const credentialCases = [
      'cloud/SK-ANT-api03-1234567890abcdefghijklmnop',
      'cloud/model+SK-ANT-api03-1234567890abcdefghijklmnop',
      'cloud/model-sk-ant-secret1234567890abcdef',
      'cloud/model-xoxb-1234567890abcdef',
      'gemini-sk-ant-secret1234567890abcdef',
      'gemini-xoxb-1234567890abcdef',
    ];
    for (const cred of credentialCases) {
      assert.equal(MODEL_CREDENTIAL_SEG_RE.test(cred), true, `expected credential regex match: ${cred}`);
      assert.equal(isValidGatewayModelId(cred), false, `expected gateway ID reject: ${cred}`);
      assert.equal(splitGatewayModelId(cred), null, `expected null split: ${cred}`);
    }

    const legitimateGatewayIds = [
      'cloud/fast:max',
      'openai/gpt-5.4:xhigh',
      'anthropic/claude-opus-4:max',
    ];
    for (const okId of legitimateGatewayIds) {
      assert.equal(MODEL_CREDENTIAL_SEG_RE.test(okId), false, `unexpected credential match: ${okId}`);
      assert.equal(isValidGatewayModelId(okId), true, `expected valid gateway ID: ${okId}`);
      assert.equal(splitGatewayModelId(okId)?.fullId, okId);
    }
  });
});

describe('Matrix #01: host version routing, admin > env > user precedence, anti-splicing & configVersion', () => {
  test('resolves platform-specific admin paths and isolates legacy vs modern paths by hostVersion', (t) => {
    const sb = makeTempSandbox(t);

    const winPaths = resolveGatewayPaths({
      home: sb.home,
      platform: 'win32',
      env: { ProgramData: 'X:\\ProgramData' },
    });
    assert.equal(winPaths.adminSettingsPath, join('X:\\ProgramData', 'Antigravity', 'admin_settings.json'));

    const macPaths = resolveGatewayPaths({ home: sb.home, platform: 'darwin', env: {} });
    assert.equal(macPaths.adminSettingsPath, '/Library/Application Support/Antigravity/admin_settings.json');

    const linuxPaths = resolveGatewayPaths({ home: sb.home, platform: 'linux', env: {} });
    assert.equal(linuxPaths.adminSettingsPath, '/etc/antigravity/admin_settings.json');

    // Legacy valid, modern corrupt/conflicting -> hostVersion < 2.30 reads ONLY legacy
    sb.writeJson(sb.legacyPath, {
      gateway: { enabled: true },
      models: { tiers: { pro: ['cloud/legacy-pro:high'] } },
    });
    sb.writeJson(sb.modernPath, '{corrupt json');

    const legacyState = readGateway(sb.baseGatewayOpts({ hostVersion: '2.29.9' }));
    assert.equal(legacyState.sourceStatus, 'confirmed');
    assert.equal(legacyState.providerStatus, 'gateway_enabled');
    assert.equal(legacyState.enabled, true);
    assert.equal(legacyState.userConfigKind, 'legacy');
    assert.equal(legacyState.tiers.pro, 'cloud/legacy-pro:high');

    // Modern valid, legacy corrupt -> hostVersion >= 2.30 reads ONLY modern
    sb.writeJson(sb.legacyPath, '{corrupt legacy');
    sb.writeJson(sb.modernPath, {
      gateway: { enabled: true },
      models: { tiers: { pro: ['cloud/modern-pro:max'] } },
    });

    const modernState = readGateway(sb.baseGatewayOpts({ hostVersion: '2.30.0' }));
    assert.equal(modernState.sourceStatus, 'confirmed');
    assert.equal(modernState.providerStatus, 'gateway_enabled');
    assert.equal(modernState.enabled, true);
    assert.equal(modernState.userConfigKind, 'modern');
    assert.equal(modernState.tiers.pro, 'cloud/modern-pro:max');
  });

  test('never splices dual user files when hostVersion is unknown; marks unconfirmed on contradiction or corruption', (t) => {
    const sb = makeTempSandbox(t);

    // Neither file exists -> disabled
    const emptyState = readGateway(sb.baseGatewayOpts());
    assert.equal(emptyState.sourceStatus, 'disabled');
    assert.equal(emptyState.providerStatus, 'none');
    assert.equal(emptyState.enabled, false);

    // Both files exist with unrelated non-gateway settings -> cleanly disabled (no false conflict)
    sb.writeJson(sb.legacyPath, { theme: 'dark' });
    sb.writeJson(sb.modernPath, { editor: { fontSize: 14 } });
    const nativeDual = readGateway(sb.baseGatewayOpts());
    assert.equal(nativeDual.sourceStatus, 'disabled');
    assert.equal(nativeDual.providerStatus, 'none');

    // Splicing attempt: legacy enables gateway, modern holds tiers -> MUST be unconfirmed, NEVER spliced!
    sb.writeJson(sb.legacyPath, { gateway: { enabled: true } });
    sb.writeJson(sb.modernPath, { models: { tiers: { pro: ['cloud/pro:high'] } } });
    const splicedAttempt = readGateway(sb.baseGatewayOpts());
    assert.equal(splicedAttempt.sourceStatus, 'unconfirmed');
    assert.equal(splicedAttempt.providerStatus, 'unconfirmed');
    assert.equal(splicedAttempt.enabled, false);
    assert.equal(splicedAttempt.tiers.pro, '');
    assert.equal(splicedAttempt.diagnosticCode, 'dual_file_conflict');
    assert.match(splicedAttempt.diagnostic, /gateway\.enabled/);

    // Tier contradiction across dual files -> unconfirmed
    sb.writeJson(sb.legacyPath, {
      gateway: { enabled: true },
      models: { tiers: { pro: ['cloud/a:high'] }, defaultModelId: 'cloud/default:high' },
    });
    sb.writeJson(sb.modernPath, {
      gateway: { enabled: true },
      models: { tiers: { pro: ['cloud/b:high'] }, defaultModelId: 'cloud/default:high' },
    });
    const tierConflict = readGateway(sb.baseGatewayOpts());
    assert.equal(tierConflict.sourceStatus, 'unconfirmed');
    assert.equal(tierConflict.enabled, false);
    assert.equal(tierConflict.tiers.pro, '');
    assert.equal(tierConflict.defaultModelId, '');

    // listSource contradiction across dual files -> unconfirmed
    sb.writeJson(sb.legacyPath, {
      gateway: { enabled: true },
      models: { tiers: { pro: ['cloud/a:high'] }, listSource: 'http://127.0.0.1:4001/v1/models?format=antigravity' },
    });
    sb.writeJson(sb.modernPath, {
      gateway: { enabled: true },
      models: { tiers: { pro: ['cloud/a:high'] }, listSource: 'http://127.0.0.1:4002/v1/models?format=antigravity' },
    });
    const listConflict = readGateway(sb.baseGatewayOpts());
    assert.equal(listConflict.sourceStatus, 'unconfirmed');
    assert.equal(listConflict.listSource, '');
    assert.match(listConflict.diagnostic, /models\.listSource/);

    // Dual files where one is corrupt -> unconfirmed
    sb.writeJson(sb.modernPath, '{bad');
    const dualCorrupt = readGateway(sb.baseGatewayOpts());
    assert.equal(dualCorrupt.sourceStatus, 'unconfirmed');
    assert.equal(dualCorrupt.diagnosticCode, 'dual_file_corrupt');

    // Identical gateway settings in both files -> confirmed!
    const identical = {
      gateway: { enabled: true },
      models: {
        tiers: { pro: ['cloud/a:high'], flash: ['cloud/fast:max'] },
        listSource: 'http://127.0.0.1:4001/v1/models?format=antigravity',
      },
    };
    sb.writeJson(sb.legacyPath, identical);
    sb.writeJson(sb.modernPath, identical);
    const consistent = readGateway(sb.baseGatewayOpts());
    assert.equal(consistent.sourceStatus, 'confirmed');
    assert.equal(consistent.providerStatus, 'gateway_enabled');
    assert.equal(consistent.userConfigKind, 'both_consistent');
    assert.equal(consistent.tiers.pro, 'cloud/a:high');
  });

  test('does not misclassify dual disabled files as conflict when neither file nor admin/env enables gateway', (t) => {
    const sb = makeTempSandbox(t);
    const legacyDisabled = {
      gateway: { enabled: false },
      models: { tiers: { pro: ['cloud/a:high'] } },
    };
    const modernUnrelated = { plugins: {} };

    // (1) Unknown hostVersion, both files disabled / no admin or env enable -> disabled with both_disabled (no false conflict)
    sb.writeJson(sb.legacyPath, legacyDisabled);
    sb.writeJson(sb.modernPath, modernUnrelated);
    const bothDisabled = readGateway(sb.baseGatewayOpts());
    assert.equal(bothDisabled.sourceStatus, 'disabled');
    assert.equal(bothDisabled.providerStatus, 'none');
    assert.equal(bothDisabled.enabled, false);
    assert.equal(bothDisabled.userConfigKind, 'both_disabled');
    assert.equal(bothDisabled.fieldSources.enabled, 'default');
    assert.equal(bothDisabled.diagnosticCode, '');
    assert.equal(bothDisabled.diagnostic, '');
    assert.deepEqual(bothDisabled.tiers, { pro: '', flash: '', flash_lite: '' });

    // Both files explicitly set gateway.enabled: false -> still both_disabled, fieldSources.enabled: 'user'
    sb.writeJson(sb.modernPath, { gateway: { enabled: false }, plugins: {} });
    const bothExplicitDisabled = readGateway(sb.baseGatewayOpts());
    assert.equal(bothExplicitDisabled.sourceStatus, 'disabled');
    assert.equal(bothExplicitDisabled.enabled, false);
    assert.equal(bothExplicitDisabled.userConfigKind, 'both_disabled');
    assert.equal(bothExplicitDisabled.fieldSources.enabled, 'user');

    // (2a) Same dual files + AGY_LLM_GATEWAY_ENABLED=true -> unconfirmed (dual_file_conflict)
    sb.writeJson(sb.legacyPath, legacyDisabled);
    sb.writeJson(sb.modernPath, modernUnrelated);
    const envEnabledConflict = readGateway(sb.baseGatewayOpts({
      env: { AGY_LLM_GATEWAY_ENABLED: 'true' },
    }));
    assert.equal(envEnabledConflict.sourceStatus, 'unconfirmed');
    assert.equal(envEnabledConflict.providerStatus, 'unconfirmed');
    assert.equal(envEnabledConflict.enabled, false);
    assert.equal(envEnabledConflict.diagnosticCode, 'dual_file_conflict');
    assert.equal(envEnabledConflict.userConfigKind, 'conflict');

    // (2b) Same dual files + admin.gateway.enabled=true -> unconfirmed (dual_file_conflict)
    sb.writeJson(sb.adminSettingsPath, { gateway: { enabled: true } });
    const adminEnabledConflict = readGateway(sb.baseGatewayOpts());
    assert.equal(adminEnabledConflict.sourceStatus, 'unconfirmed');
    assert.equal(adminEnabledConflict.providerStatus, 'unconfirmed');
    assert.equal(adminEnabledConflict.enabled, false);
    assert.equal(adminEnabledConflict.diagnosticCode, 'dual_file_conflict');
    assert.equal(adminEnabledConflict.userConfigKind, 'conflict');
    rmSync(sb.adminSettingsPath, { force: true });

    // (3a) Same dual files with modern corrupt -> unconfirmed (dual_file_corrupt)
    sb.writeJson(sb.legacyPath, legacyDisabled);
    sb.writeJson(sb.modernPath, '{corrupt modern');
    const modernCorrupt = readGateway(sb.baseGatewayOpts());
    assert.equal(modernCorrupt.sourceStatus, 'unconfirmed');
    assert.equal(modernCorrupt.providerStatus, 'unconfirmed');
    assert.equal(modernCorrupt.enabled, false);
    assert.equal(modernCorrupt.diagnosticCode, 'dual_file_corrupt');
    assert.equal(modernCorrupt.userConfigKind, 'conflict');

    // (3b) Same dual files with legacy corrupt -> unconfirmed (dual_file_corrupt)
    sb.writeJson(sb.legacyPath, '{corrupt legacy');
    sb.writeJson(sb.modernPath, modernUnrelated);
    const legacyCorrupt = readGateway(sb.baseGatewayOpts());
    assert.equal(legacyCorrupt.sourceStatus, 'unconfirmed');
    assert.equal(legacyCorrupt.providerStatus, 'unconfirmed');
    assert.equal(legacyCorrupt.enabled, false);
    assert.equal(legacyCorrupt.diagnosticCode, 'dual_file_corrupt');
    assert.equal(legacyCorrupt.userConfigKind, 'conflict');
  });

  test('merges per-field admin > env > user, never leaks apiKey, computes configVersion & restartRecommended', (t) => {
    const sb = makeTempSandbox(t);
    const secretA = ['sk', '1234567890abcdefghijklmnop123456'].join('-');
    const secretB = ['sk', '9876543210zyxwvutsrqponmlk987654'].join('-');

    // User sets enabled, flashLite, defaultModelId, listSource, plus an apiKey that MUST be ignored
    sb.writeJson(sb.modernPath, {
      gateway: { enabled: true, url: 'http://127.0.0.1:9000/v1', apiKey: secretA },
      models: {
        defaultModelId: 'cloud/default-only:high',
        listSource: 'http://127.0.0.1:9000/v1/models?format=antigravity',
        tiers: {
          pro: ['cloud/user-pro:high'],
          flash: ['cloud/user-flash:high'],
          flashLite: ['cloud/user-lite:none'],
        },
      },
    });
    // Admin overrides ONLY pro
    sb.writeJson(sb.adminSettingsPath, {
      gateway: { apiKey: secretB },
      models: { tiers: { pro: ['corp/admin-pro:max'] } },
    });

    const env = {
      AGY_LLM_GATEWAY_API_KEY: secretB,
      AGY_LLM_GATEWAY_TIER_PRO: 'env/ignored-because-admin:high',
      AGY_LLM_GATEWAY_TIER_FLASH: 'env/flash-override:low',
      AGY_LLM_GATEWAY_URL: 'http://127.0.0.1:9100/gateway',
    };

    const state1 = readGateway(sb.baseGatewayOpts({ hostVersion: '2.35.0', env }));
    assert.equal(state1.sourceStatus, 'confirmed');
    assert.equal(state1.providerStatus, 'gateway_enabled');
    assert.equal(state1.tiers.pro, 'corp/admin-pro:max');
    assert.equal(state1.tiers.flash, 'env/flash-override:low');
    assert.equal(state1.tiers.flash_lite, 'cloud/user-lite:none');
    assert.equal(state1.gatewayUrl, 'http://127.0.0.1:9100/gateway');
    assert.equal(state1.defaultModelId, 'cloud/default-only:high');
    assert.equal(state1.fieldSources.pro, 'admin');
    assert.equal(state1.fieldSources.flash, 'env');
    assert.equal(state1.fieldSources.flash_lite, 'user');
    assert.equal(state1.fieldSources.enabled, 'user');
    assert.match(state1.configVersion, /^[a-f0-9]{16}$/);
    assert.equal(state1.restartRecommended, false);

    // Zero credential leakage in state JSON
    const serialized = JSON.stringify(state1);
    assert.equal(serialized.includes(secretA), false);
    assert.equal(serialized.includes(secretB), false);
    assert.equal(serialized.includes('apiKey'), false);

    // Rotating apiKey MUST NOT change configVersion
    sb.writeJson(sb.modernPath, {
      gateway: { enabled: true, url: 'http://127.0.0.1:9000/v1', apiKey: ['sk', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'].join('-') },
      models: {
        defaultModelId: 'cloud/default-only:high',
        listSource: 'http://127.0.0.1:9000/v1/models?format=antigravity',
        tiers: {
          pro: ['cloud/user-pro:high'],
          flash: ['cloud/user-flash:high'],
          flashLite: ['cloud/user-lite:none'],
        },
      },
    });
    const state2 = readGateway(sb.baseGatewayOpts({
      hostVersion: '2.35.0',
      env: { ...env, AGY_LLM_GATEWAY_API_KEY: ['sk', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'].join('-') },
      runningConfigVersion: state1.configVersion,
    }));
    assert.equal(state2.configVersion, state1.configVersion);
    assert.equal(state2.restartRecommended, false);

    // Changing a tier changes configVersion and triggers restartRecommended
    const state3 = readGateway(sb.baseGatewayOpts({
      hostVersion: '2.35.0',
      env: { ...env, AGY_LLM_GATEWAY_TIER_FLASH: 'env/flash-v2:high' },
      runningConfigVersion: state1.configVersion,
    }));
    assert.notEqual(state3.configVersion, state1.configVersion);
    assert.equal(state3.restartRecommended, true);

    // Credentialed AGY_LLM_GATEWAY_URL is rejected and never leaked
    const credUrlState = readGateway(sb.baseGatewayOpts({
      hostVersion: '2.35.0',
      env: { ...env, AGY_LLM_GATEWAY_URL: `http://user:topsecret99@127.0.0.1:9100/v1?api_key=${['sk', '1234567890abcdefghijklmnop'].join('-')}` },
    }));
    assert.equal(credUrlState.gatewayUrl, '');
    assert.equal(JSON.stringify(credUrlState).includes('topsecret99'), false);

    // Admin gateway.enabled=false disables gateway even when env & user say true
    sb.writeJson(sb.adminSettingsPath, { gateway: { enabled: false } });
    const adminDisabled = readGateway(sb.baseGatewayOpts({
      hostVersion: '2.35.0',
      env: { AGY_LLM_GATEWAY_ENABLED: 'true', AGY_LLM_GATEWAY_TIER_PRO: 'env/pro:high' },
    }));
    assert.equal(adminDisabled.sourceStatus, 'disabled');
    assert.equal(adminDisabled.providerStatus, 'none');
    assert.equal(adminDisabled.enabled, false);
    assert.equal(adminDisabled.tiers.pro, '');

    // Corrupt admin_settings.json -> unconfirmed
    sb.writeJson(sb.adminSettingsPath, '{bad admin');
    const adminCorrupt = readGateway(sb.baseGatewayOpts({ hostVersion: '2.35.0', env }));
    assert.equal(adminCorrupt.sourceStatus, 'unconfirmed');
    assert.equal(adminCorrupt.diagnosticCode, 'admin_file_corrupt');
    assert.equal(adminCorrupt.enabled, false);

    // Admin invalid tier array ([]) blocks fallback to env and user
    sb.writeJson(sb.adminSettingsPath, { models: { tiers: { pro: [] } } });
    const adminEmptyTier = readGateway(sb.baseGatewayOpts({ hostVersion: '2.35.0', env }));
    assert.equal(adminEmptyTier.sourceStatus, 'confirmed');
    assert.equal(adminEmptyTier.tiers.pro, '');
    assert.equal(adminEmptyTier.tierDetails.pro.reason, 'empty');
    assert.equal(adminEmptyTier.fieldSources.pro, 'admin');

    // Invalid AGY_LLM_GATEWAY_ENABLED -> unconfirmed
    rmSync(sb.adminSettingsPath, { force: true });
    const badEnvEnabled = readGateway(sb.baseGatewayOpts({
      hostVersion: '2.35.0',
      env: { AGY_LLM_GATEWAY_ENABLED: 'maybe' },
    }));
    assert.equal(badEnvEnabled.sourceStatus, 'unconfirmed');
    assert.equal(badEnvEnabled.diagnosticCode, 'invalid_env_enabled');
    assert.equal(badEnvEnabled.enabled, false);

    // Unknown hostVersion single-file branches (modern-only and legacy-only)
    const modernOnlyUnknown = readGateway(sb.baseGatewayOpts());
    assert.equal(modernOnlyUnknown.sourceStatus, 'confirmed');
    assert.equal(modernOnlyUnknown.userConfigKind, 'modern');

    rmSync(sb.modernPath, { force: true });
    sb.writeJson(sb.legacyPath, { gateway: { enabled: true }, models: { tiers: { pro: ['cloud/legacy-only:high'] } } });
    const legacyOnlyUnknown = readGateway(sb.baseGatewayOpts());
    assert.equal(legacyOnlyUnknown.sourceStatus, 'confirmed');
    assert.equal(legacyOnlyUnknown.userConfigKind, 'legacy');
    assert.equal(legacyOnlyUnknown.tiers.pro, 'cloud/legacy-only:high');

    // resolveGatewayPaths env precedence matches plugin-meta (ANTIGRAVITY_CONFIG_DIR > AGY_CONFIG_DIR)
    const dirPrecedence = resolveGatewayPaths({
      platform: 'linux',
      env: { ANTIGRAVITY_CONFIG_DIR: '/primary/cfg', AGY_CONFIG_DIR: '/secondary/cfg' },
    });
    assert.equal(dirPrecedence.modernPath, join('/primary/cfg', 'config.json'));
  });

  test('fails closed on non-ENOENT lstat errors, short-circuits env disable over user files, and rejects non-object gateway/models/tiers shapes', (t) => {
    const sb = makeTempSandbox(t);

    // Major #1: lstatSync non-ENOENT error (e.g. NUL byte -> ERR_INVALID_ARG_VALUE) must not throw
    sb.writeJson(sb.modernPath, { gateway: { enabled: true }, models: { tiers: { pro: ['cloud/pro:high'] } } });
    const badAdminStat = readGateway(sb.baseGatewayOpts({
      hostVersion: '2.35.0',
      adminSettingsPath: join(sb.root, 'bad\x00admin.json'),
    }));
    assert.equal(badAdminStat.sourceStatus, 'unconfirmed');
    assert.equal(badAdminStat.providerStatus, 'unconfirmed');
    assert.equal(badAdminStat.enabled, false);
    assert.equal(badAdminStat.diagnosticCode, 'admin_file_corrupt');

    const badUserStat = readGateway(sb.baseGatewayOpts({
      hostVersion: '2.35.0',
      modernPath: join(sb.root, 'bad\x00config.json'),
    }));
    assert.equal(badUserStat.sourceStatus, 'unconfirmed');
    assert.equal(badUserStat.enabled, false);
    assert.equal(badUserStat.diagnosticCode, 'user_file_corrupt');

    // Major #2: AGY_LLM_GATEWAY_ENABLED=false/0 short-circuits before user file corruption or dual-file conflict
    for (const disabledVal of ['false', '0']) {
      // (a) corrupt user file
      sb.writeJson(sb.modernPath, '{broken user json');
      const envOffCorrupt = readGateway(sb.baseGatewayOpts({
        hostVersion: '2.35.0',
        env: { AGY_LLM_GATEWAY_ENABLED: disabledVal },
      }));
      assert.equal(envOffCorrupt.sourceStatus, 'disabled');
      assert.equal(envOffCorrupt.providerStatus, 'none');
      assert.equal(envOffCorrupt.enabled, false);
      assert.equal(envOffCorrupt.fieldSources.enabled, 'env');
      assert.equal(envOffCorrupt.diagnostic, '');

      // (b) dual conflicting user files under unknown hostVersion
      sb.writeJson(sb.legacyPath, { gateway: { enabled: true }, models: { tiers: { pro: ['cloud/a:high'] } } });
      sb.writeJson(sb.modernPath, { gateway: { enabled: true }, models: { tiers: { pro: ['cloud/b:high'] } } });
      const envOffConflict = readGateway(sb.baseGatewayOpts({
        env: { AGY_LLM_GATEWAY_ENABLED: disabledVal },
      }));
      assert.equal(envOffConflict.sourceStatus, 'disabled');
      assert.equal(envOffConflict.providerStatus, 'none');
      assert.equal(envOffConflict.enabled, false);
      assert.equal(envOffConflict.fieldSources.enabled, 'env');
      assert.equal(envOffConflict.diagnostic, '');
    }

    // Admin gateway.enabled: true still overrides AGY_LLM_GATEWAY_ENABLED=false
    rmSync(sb.legacyPath, { force: true });
    sb.writeJson(sb.modernPath, { gateway: { enabled: false }, models: { tiers: { pro: ['cloud/user-pro:high'] } } });
    sb.writeJson(sb.adminSettingsPath, { gateway: { enabled: true } });
    const adminWinsOverEnv = readGateway(sb.baseGatewayOpts({
      hostVersion: '2.35.0',
      env: { AGY_LLM_GATEWAY_ENABLED: 'false' },
    }));
    assert.equal(adminWinsOverEnv.sourceStatus, 'confirmed');
    assert.equal(adminWinsOverEnv.enabled, true);
    assert.equal(adminWinsOverEnv.fieldSources.enabled, 'admin');
    assert.equal(adminWinsOverEnv.tiers.pro, 'cloud/user-pro:high');

    // Major #3: malformed non-object gateway / models / models.tiers fail closed (never fall through from admin to user)
    sb.writeJson(sb.modernPath, { gateway: { enabled: true }, models: { tiers: { pro: ['cloud/user-pro:high'] } } });
    for (const badAdminDoc of [{ gateway: false }, { gateway: 'disabled' }, { models: 'bad' }, { models: { tiers: [] } }]) {
      sb.writeJson(sb.adminSettingsPath, badAdminDoc);
      const res = readGateway(sb.baseGatewayOpts({ hostVersion: '2.35.0' }));
      assert.equal(res.sourceStatus, 'unconfirmed', JSON.stringify(badAdminDoc));
      assert.equal(res.diagnosticCode, 'admin_file_corrupt', JSON.stringify(badAdminDoc));
      assert.equal(res.enabled, false, JSON.stringify(badAdminDoc));
      assert.equal(res.tiers.pro, '', JSON.stringify(badAdminDoc));
    }

    rmSync(sb.adminSettingsPath, { force: true });
    for (const badUserDoc of [{ gateway: true }, { models: [] }, { models: { tiers: 'pro' } }]) {
      sb.writeJson(sb.modernPath, badUserDoc);
      const res = readGateway(sb.baseGatewayOpts({ hostVersion: '2.35.0' }));
      assert.equal(res.sourceStatus, 'unconfirmed', JSON.stringify(badUserDoc));
      assert.equal(res.diagnosticCode, 'user_file_corrupt', JSON.stringify(badUserDoc));
      assert.equal(res.enabled, false, JSON.stringify(badUserDoc));
    }
  });

  test('defaultModelId never manufactures a tier binding', (t) => {
    const sb = makeTempSandbox(t);
    sb.writeJson(sb.modernPath, {
      gateway: { enabled: true },
      models: { defaultModelId: 'cloud/default-model:high', tiers: {} },
    });
    const state = readGateway(sb.baseGatewayOpts({ hostVersion: '2.35.0' }));
    assert.equal(state.sourceStatus, 'confirmed');
    assert.equal(state.defaultModelId, 'cloud/default-model:high');
    assert.deepEqual(state.tiers, { pro: '', flash: '', flash_lite: '' });
    assert.equal(resolveGatewayTierForModel(state, 'cloud/default-model:high').status, 'unbound');
  });
});

describe('Matrix #04: strict raw single-element tier parsing (all 5 invalid/missing array cases + env overrides)', () => {
  test('rejects missing, empty, duplicate [A,A], multi [A,B], and mixed [A,invalid] without affecting other valid tiers', (t) => {
    const sb = makeTempSandbox(t);

    const invalidCases = [
      { label: 'missing', tiersObj: { pro: ['cloud/pro:high'], flash: ['cloud/fast:max'] }, expectedReason: 'missing' },
      { label: 'empty', tiersObj: { pro: ['cloud/pro:high'], flash: ['cloud/fast:max'], flashLite: [] }, expectedReason: 'empty' },
      { label: 'duplicate [A, A]', tiersObj: { pro: ['cloud/pro:high'], flash: ['cloud/fast:max'], flashLite: ['cloud/lite:low', 'cloud/lite:low'] }, expectedReason: 'multiple_elements' },
      { label: 'multi [A, B]', tiersObj: { pro: ['cloud/pro:high'], flash: ['cloud/fast:max'], flashLite: ['cloud/lite:low', 'cloud/other:low'] }, expectedReason: 'multiple_elements' },
      { label: 'mixed [A, invalid]', tiersObj: { pro: ['cloud/pro:high'], flash: ['cloud/fast:max'], flashLite: ['cloud/lite:low', 'https://invalid'] }, expectedReason: 'multiple_elements' },
      { label: 'single invalid element', tiersObj: { pro: ['cloud/pro:high'], flash: ['cloud/fast:max'], flashLite: ['https://invalid'] }, expectedReason: 'invalid_element' },
      { label: 'non-array string', tiersObj: { pro: ['cloud/pro:high'], flash: ['cloud/fast:max'], flashLite: 'cloud/lite:low' }, expectedReason: 'not_array' },
    ];

    for (const tc of invalidCases) {
      sb.writeJson(sb.legacyPath, {
        gateway: { enabled: true },
        models: { tiers: tc.tiersObj },
      });
      const state = readGateway(sb.baseGatewayOpts({ hostVersion: '2.29.0' }));
      assert.equal(state.sourceStatus, 'confirmed', tc.label);
      assert.equal(state.tiers.pro, 'cloud/pro:high', `pro unaffected for ${tc.label}`);
      assert.equal(state.tiers.flash, 'cloud/fast:max', `flash unaffected for ${tc.label}`);
      assert.equal(state.tiers.flash_lite, '', `flash_lite must be unbound for ${tc.label}`);
      assert.equal(state.tierDetails.flash_lite.valid, false, tc.label);
      assert.equal(state.tierDetails.flash_lite.reason, tc.expectedReason, tc.label);
    }

    // Env overrides with empty / comma multi-value / invalid ID invalidate that tier instead of falling back to user file
    sb.writeJson(sb.legacyPath, {
      gateway: { enabled: true },
      models: { tiers: { pro: ['cloud/pro:high'], flash: ['cloud/fast:max'], flashLite: ['cloud/lite:low'] } },
    });

    const envInvalid = readGateway(sb.baseGatewayOpts({
      hostVersion: '2.29.0',
      env: {
        AGY_LLM_GATEWAY_TIER_PRO: '',
        AGY_LLM_GATEWAY_TIER_FLASH: 'cloud/fast:max,cloud/fast:max',
        AGY_LLM_GATEWAY_TIER_FLASH_LITE: 'https://evil.example/model',
      },
    }));
    assert.equal(envInvalid.sourceStatus, 'confirmed');
    assert.deepEqual(envInvalid.tiers, { pro: '', flash: '', flash_lite: '' });
    assert.equal(envInvalid.tierDetails.pro.reason, 'empty');
    assert.equal(envInvalid.tierDetails.flash.reason, 'multiple_elements');
    assert.equal(envInvalid.tierDetails.flash_lite.reason, 'invalid_element');
  });
});

describe('Matrix #05: strict reverse lookup (bound / unbound / ambiguous) & explicit single-tier lookup', () => {
  test('returns ambiguous without auto-picking when multiple valid tiers bind same full ID, while explicit single-tier lookup succeeds', (t) => {
    const sb = makeTempSandbox(t);
    sb.writeJson(sb.modernPath, {
      gateway: { enabled: true },
      models: {
        tiers: {
          pro: ['cloud/shared:high'],
          flash: ['cloud/shared:high'],
          flashLite: ['cloud/fast'],
        },
      },
    });
    const state = readGateway(sb.baseGatewayOpts({ hostVersion: '2.35.0' }));

    // Reverse lookup on duplicated model -> ambiguous, lists all conflicting tiers, refuses auto-pick
    const amb = resolveGatewayTierForModel(state, 'cloud/shared:high');
    assert.deepEqual(amb, {
      status: 'ambiguous',
      tier: '',
      tiers: ['pro', 'flash'],
      modelId: 'cloud/shared:high',
    });

    // Reverse lookup on unique bare model vs explicit :none (strictly distinct!)
    assert.deepEqual(resolveGatewayTierForModel(state, 'cloud/fast'), {
      status: 'bound',
      tier: 'flash_lite',
      tiers: ['flash_lite'],
      modelId: 'cloud/fast',
    });
    assert.deepEqual(resolveGatewayTierForModel(state, 'cloud/fast:none'), {
      status: 'unbound',
      tier: '',
      tiers: [],
      modelId: 'cloud/fast:none',
    });
    // Case sensitivity check
    assert.equal(resolveGatewayTierForModel(state, 'Cloud/fast').status, 'unbound');

    // Explicit single-tier lookup inspects ONLY the requested tier (Matrix #05)
    assert.deepEqual(resolveExplicitTierModel(state, 'pro'), {
      status: 'bound',
      tier: 'pro',
      modelId: 'cloud/shared:high',
      reason: '',
    });
    assert.deepEqual(resolveExplicitTierModel(state, 'flash'), {
      status: 'bound',
      tier: 'flash',
      modelId: 'cloud/shared:high',
      reason: '',
    });
    assert.deepEqual(resolveExplicitTierModel(state, 'flash_lite'), {
      status: 'bound',
      tier: 'flash_lite',
      modelId: 'cloud/fast',
      reason: '',
    });
    assert.deepEqual(resolveExplicitTierModel(state, 'inherit'), {
      status: 'inherit',
      tier: 'inherit',
      modelId: '',
      reason: 'inherit',
    });
    assert.equal(resolveExplicitTierModel(state, 'unknown').status, 'invalid_tier');

    // projectRouting MUST project ambiguous selection to UNBOUND_GATEWAY (never auto-select pro or flash)
    const projected = projectRouting(
      {
        modules: {
          quotaGuard: {
            modelRouting: structuredClone(DEFAULT_SETTINGS.modules.quotaGuard.modelRouting),
            gatewayRouting: {
              roles: { l1Core: 'cloud/shared:high', monitor: 'cloud/fast' },
              researchSubagentModel: 'cloud/shared:high',
              workflowModel: '',
            },
          },
        },
      },
      state
    );
    assert.equal(projected.modules.quotaGuard.modelRouting.roles.l1Core, UNBOUND_GATEWAY);
    assert.equal(projected.modules.quotaGuard.modelRouting.roles.monitor, 'flash_lite');
    assert.equal(projected.modules.quotaGuard.modelRouting.researchSubagentModel, UNBOUND_GATEWAY);
    assert.equal(projected.modules.quotaGuard.modelRouting.workflowModel, '');
    const projectedSelection = gatewaySelectionForRoles(projected.modules.quotaGuard.modelRouting.roles);
    assert.ok(projectedSelection);
    assert.equal(Object.isFrozen(projectedSelection), true);
    assert.equal(Object.isFrozen(projectedSelection.roles), true);
    assert.equal(projectedSelection.roles.l1Core, 'cloud/shared:high');
    assert.equal(projectedSelection.roles.monitor, 'cloud/fast');
    assert.equal(projectedSelection.researchSubagentModel, 'cloud/shared:high');
    assert.equal(projectedSelection.workflowModel, '');
  });
});

describe('Matrix #10: Magpie catalog, desktop listSource safety, stale retention & request sequence ordering', () => {
  test('parseMagpieModels parses bare + 7-level efforts and filters unsafe/URL/credential rows', () => {
    const out = [
      '  Cloud/Core  核心模型  none/minimal/low/medium/high/xhigh/max',
      '  cloud/plain  Plain Model',
      '  cloud/dash  Dash Model  -',
      '  cloud/url  https://evil.example',
      `  cloud/secret  Bearer ${['sk', '1234567890abcdefghijklmnop'].join('-')}`,
      '  invalid_no_slash  Invalid  low/high',
    ].join('\n');
    assert.deepEqual(parseMagpieModels(out), [
      { id: 'Cloud/Core', label: '核心模型', efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
      { id: 'cloud/plain', label: 'Plain Model', efforts: [] },
      { id: 'cloud/dash', label: 'Dash Model', efforts: [] },
    ]);
  });

  test('readDesktopIds enforces loopback allowlist, redirect: error, <=1MB cap, timeout, and no credentials', async (t) => {
    // Non-loopback / bad scheme / bad query / bad port rejected before fetch
    for (const badUrl of [
      'https://127.0.0.1:4000/v1/models?format=antigravity',
      'http://example.com:4000/v1/models?format=antigravity',
      'http://127.0.0.2:4000/v1/models?format=antigravity',
      'http://127.0.0.1:4000/v1/models',
      'http://127.0.0.1:0/v1/models?format=antigravity',
      'http://127.0.0.1:70000/v1/models?format=antigravity',
    ]) {
      assert.equal(isValidLocalListSource(badUrl), false, badUrl);
      await assert.rejects(() => readDesktopIds(badUrl), { code: 'INVALID_LIST_SOURCE' });
    }

    let mode = 'ok';
    let lastHeaders = null;
    const srv = await startMockLoopbackServer(t, (req, res) => {
      lastHeaders = req.headers;
      if (mode === 'ok') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          list: [
            { modelId: 'cloud/core:high' },
            { modelId: 'cloud/fast' },
            { modelId: 'https://invalid' },
          ],
        }));
      } else if (mode === 'redirect') {
        res.writeHead(302, { Location: 'http://127.0.0.1:9999/other' });
        res.end();
      } else if (mode === 'oversize') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ list: [{ modelId: 'cloud/a' }], pad: 'x'.repeat(1024 * 1024 + 64) }));
      } else if (mode === 'oversize_chunked') {
        // Transfer-Encoding: chunked with NO Content-Length header to verify streaming byte accumulation cap
        res.writeHead(200, { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' });
        const chunk = 'x'.repeat(128 * 1024);
        res.write('{"list":[{"modelId":"cloud/a"}],"pad":"');
        for (let i = 0; i < 9; i += 1) res.write(chunk);
        res.end('"}');
      } else if (mode === 'slow') {
        setTimeout(() => {
          if (!res.destroyed) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ list: [] }));
          }
        }, 400);
      }
    });

    const okSet = await readDesktopIds(srv.listUrl);
    assert.deepEqual([...okSet], ['cloud/core:high', 'cloud/fast']);
    assert.equal(lastHeaders.authorization, undefined);
    assert.equal(lastHeaders.cookie, undefined);

    // localhost loopback URL is also accepted
    const localhostUrl = `http://localhost:${srv.port}/v1/models?format=antigravity`;
    assert.equal(isValidLocalListSource(localhostUrl), true);
    assert.deepEqual([...(await readDesktopIds(localhostUrl))], ['cloud/core:high', 'cloud/fast']);

    mode = 'redirect';
    await assert.rejects(() => readDesktopIds(srv.listUrl));

    mode = 'oversize';
    await assert.rejects(() => readDesktopIds(srv.listUrl), { code: 'BODY_TOO_LARGE' });

    mode = 'oversize_chunked';
    await assert.rejects(() => readDesktopIds(srv.listUrl), { code: 'BODY_TOO_LARGE' });

    mode = 'slow';
    await assert.rejects(() => readDesktopIds(srv.listUrl, { timeoutMs: 80 }));
  });

  test('distinguishes desktop missing item vs desktop read failure, handles CLI failure/stale retention, dedup & sequence guard', async (t) => {
    const sb = makeTempSandbox(t);
    const store = createGatewayCatalogStore();

    let serverMode = 'ok';
    const srv = await startMockLoopbackServer(t, (_req, res) => {
      if (serverMode === 'ok') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        // Lists cloud/core:high, deliberately omits cloud/extra:low -> desktopStatus: 'known'
        res.end(JSON.stringify({ list: [{ modelId: 'cloud/core:high' }] }));
      } else {
        res.writeHead(302, { Location: 'http://127.0.0.1:1/fail' });
        res.end();
      }
    });

    sb.writeJson(sb.modernPath, {
      gateway: { enabled: true, magpiePath: '/evil/should-never-execute' },
      models: {
        defaultModelId: 'cloud/default:none',
        listSource: srv.listUrl,
        tiers: {
          pro: ['cloud/core:high'],
          flash: ['cloud/fast:max'],
        },
      },
    });
    const stateV1 = readGateway(sb.baseGatewayOpts({ hostVersion: '2.35.0' }));
    assert.equal(stateV1.providerStatus, 'gateway_enabled');

    // 1. Initial CLI timeout -> falls back to known configured items only, failed=true, stale=false
    const initFailed = await refreshGatewayCatalog({
      state: stateV1,
      store,
      execMagpie: async () => { throw new Error('ETIMEDOUT'); },
    });
    assert.equal(initFailed.failed, true);
    assert.equal(initFailed.stale, false);
    assert.equal(initFailed.providerStatus, 'gateway_enabled');
    assert.deepEqual(initFailed.models.map((m) => m.id).sort(), ['cloud/core', 'cloud/default', 'cloud/fast']);
    assert.equal(initFailed.desktopStatus, 'known');
    assert.deepEqual(initFailed.desktopIds, ['cloud/core:high']);

    // 2. Non-Magpie CLI output -> does NOT promote providerStatus to magpie_confirmed
    const nonMagpie = await refreshGatewayCatalog({
      state: stateV1,
      store,
      force: true,
      execMagpie: async (args) => (args[0] === 'antigravity' ? 'Antigravity other-proxy/1.0\n' : '  cloud/core  Core  high\n'),
    });
    assert.equal(nonMagpie.providerStatus, 'gateway_enabled');
    assert.equal(nonMagpie.failed, true);

    // 3. Magpie confirmed + desktop known (missing cloud/extra:low)
    const confirmedCat = await refreshGatewayCatalog({
      state: stateV1,
      store,
      force: true,
      execMagpie: async (args) => (args[0] === 'antigravity'
        ? '  Antigravity  magpie/1.4.0  connected\n'
        : '  cloud/core  Core  low/high\n  cloud/extra  Extra  low\n'),
    });
    assert.equal(confirmedCat.providerStatus, 'magpie_confirmed');
    assert.equal(confirmedCat.failed, false);
    assert.equal(confirmedCat.stale, false);
    assert.equal(confirmedCat.desktopStatus, 'known');
    assert.deepEqual(confirmedCat.desktopIds, ['cloud/core:high']);
    assert.equal(confirmedCat.desktopIds.includes('cloud/extra:low'), false);

    // 3b. Refresh failure under SAME configVersion after known desktop -> retains cached models AND desktopStatus/desktopIds!
    const staleWithKnownDesktop = await refreshGatewayCatalog({
      state: stateV1,
      store,
      force: true,
      execMagpie: async () => { throw new Error('CLI transient failure'); },
    });
    assert.equal(staleWithKnownDesktop.stale, true);
    assert.equal(staleWithKnownDesktop.failed, true);
    assert.equal(staleWithKnownDesktop.providerStatus, 'magpie_confirmed');
    assert.equal(staleWithKnownDesktop.desktopStatus, 'known');
    assert.deepEqual(staleWithKnownDesktop.desktopIds, ['cloud/core:high']);
    assert.deepEqual(staleWithKnownDesktop.models.map((m) => m.id), ['cloud/core', 'cloud/extra']);

    // 4. Desktop redirect failure -> desktopStatus: 'unknown', desktopIds: null (distinct from 'known' missing!)
    serverMode = 'redirect';
    const desktopUnknown = await refreshGatewayCatalog({
      state: stateV1,
      store,
      force: true,
      execMagpie: async (args) => (args[0] === 'antigravity'
        ? 'Antigravity magpie/1.4.0\n'
        : '  cloud/core  Core  low/high\n'),
    });
    assert.equal(desktopUnknown.providerStatus, 'magpie_confirmed');
    assert.equal(desktopUnknown.desktopStatus, 'unknown');
    assert.equal(desktopUnknown.desktopIds, null);

    // 5. Refresh failure under SAME configVersion -> keeps previous cached models & sets stale: true, failed: true
    const staleCat = await refreshGatewayCatalog({
      state: stateV1,
      store,
      force: true,
      execMagpie: async () => { throw new Error('CLI crashed'); },
    });
    assert.equal(staleCat.stale, true);
    assert.equal(staleCat.failed, true);
    assert.equal(staleCat.providerStatus, 'magpie_confirmed');
    assert.deepEqual(staleCat.models.map((m) => m.id), ['cloud/core']);

    // 6. Refresh failure under NEW configVersion -> MUST NOT reuse V1's cached models!
    sb.writeJson(sb.modernPath, {
      gateway: { enabled: true },
      models: {
        listSource: srv.listUrl,
        tiers: { pro: ['cloud/new-v2:max'] },
      },
    });
    const stateV2 = readGateway(sb.baseGatewayOpts({ hostVersion: '2.35.0' }));
    assert.notEqual(stateV2.configVersion, stateV1.configVersion);
    const v2Failed = await refreshGatewayCatalog({
      state: stateV2,
      store,
      execMagpie: async () => { throw new Error('CLI unavailable'); },
    });
    assert.equal(v2Failed.stale, false);
    assert.equal(v2Failed.failed, true);
    assert.equal(v2Failed.providerStatus, 'gateway_enabled');
    assert.deepEqual(v2Failed.models.map((m) => m.id), ['cloud/new-v2']);

    // 7. Concurrent deduplication for same configVersion (only runs CLI once)
    let cliInvocations = 0;
    let releaseSlow;
    const gatePromise = new Promise((r) => { releaseSlow = r; });
    const execDedup = async (args) => {
      if (args[0] === 'antigravity') cliInvocations += 1;
      await gatePromise;
      return args[0] === 'antigravity' ? 'Antigravity magpie/2.0\n' : '  cloud/dedup  Dedup  high\n';
    };
    const p1 = refreshGatewayCatalog({ state: stateV2, store, execMagpie: execDedup });
    const p2 = refreshGatewayCatalog({ state: stateV2, store, execMagpie: execDedup });
    releaseSlow();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(cliInvocations, 1);
    assert.deepEqual(r1.models, r2.models);
    assert.deepEqual(r1.models.map((m) => m.id), ['cloud/dedup']);

    // 8. Request sequence guard: slow older request MUST NOT overwrite faster newer request
    let releaseOld;
    const oldGate = new Promise((r) => { releaseOld = r; });
    const slowOld = refreshGatewayCatalog({
      state: stateV2,
      store,
      force: true,
      execMagpie: async (args) => {
        await oldGate;
        return args[0] === 'antigravity' ? 'Antigravity magpie/1.0\n' : '  cloud/stale-old  Old  low\n';
      },
    });
    const fastNew = await refreshGatewayCatalog({
      state: stateV2,
      store,
      force: true,
      execMagpie: async (args) => (args[0] === 'antigravity'
        ? 'Antigravity magpie/2.1\n'
        : '  cloud/fresh-new  New  max\n'),
    });
    assert.deepEqual(fastNew.models.map((m) => m.id), ['cloud/fresh-new']);
    releaseOld();
    await slowOld;
    const afterRace = gatewayCatalog(stateV2, { store });
    assert.deepEqual(afterRace.models.map((m) => m.id), ['cloud/fresh-new']);

    resetGatewayCatalogCache(store);
    assert.equal(gatewayCatalog(stateV2, { store }).fetchedAt, 0);

    // 9. Programmatic magpieExe missing binary fails cleanly without executing config JSON paths
    const missingBin = await refreshGatewayCatalog({
      state: stateV2,
      store,
      magpieExe: join(sb.root, 'no-such-magpie-binary'),
    });
    assert.equal(missingBin.failed, true);
    assert.equal(missingBin.providerStatus, 'gateway_enabled');

    // 10. gatewayCatalog tolerates function options.now and minimal state without tierDetails; inFlight resets on error
    const minimalCatalog = gatewayCatalog({
      sourceStatus: 'confirmed',
      providerStatus: 'gateway_enabled',
      enabled: true,
      configVersion: 'aaaaaaaaaaaaaaaa',
      tiers: { pro: 'cloud/core:high', flash: '', flash_lite: '' },
    }, { store, now: () => Date.now() });
    assert.equal(minimalCatalog.tiers.pro, 'cloud/core:high');
    assert.equal(minimalCatalog.tierDetails.flash.reason, 'missing');

    await assert.rejects(() => refreshGatewayCatalog({
      state: stateV2,
      store,
      force: true,
      now: () => { throw new Error('clock boom'); },
      execMagpie: async (args) => (args[0] === 'antigravity' ? 'Antigravity magpie/2.2\n' : '  cloud/a  A  high\n'),
    }), /clock boom/);
    assert.equal(store.inFlight, null);
  });
});

describe('Matrix #02: settings & project-policy isolation, WeakMap anti-forgery, explicit empty workflowModel & optimistic concurrency', () => {
  test('isolates native modelRouting vs gatewayRouting, preserves workflowModel="", and never writes derived tiers to disk', (t) => {
    const sb = makeTempSandbox(t);
    const gwOpts = sb.baseGatewayOpts({ hostVersion: '2.35.0' });

    sb.writeJson(sb.modernPath, {
      gateway: { enabled: true },
      models: {
        tiers: {
          pro: ['Cloud/Core:High'],
          flash: ['cloud/fast:none'],
          flashLite: ['cloud/fast'],
        },
      },
    });

    // Save custom native settings first (without gateway)
    saveSettings({
      modules: {
        quotaGuard: {
          modelRouting: {
            autoFillModelByRoleName: true,
            roles: { l1Core: 'gemini-4-carbon-high', monitor: 'gemini-4-hydrogen-low' },
            workflowModel: 'gemini-4-neon-high',
          },
        },
      },
    }, { dataDir: sb.dataDir, gateway: null });

    // Save gateway full IDs (case-sensitive, no-suffix, :none, explicit empty workflowModel: '')
    const savedGw = saveSettings({
      modules: {
        quotaGuard: {
          gatewayRouting: {
            roles: {
              l1Core: 'Cloud/Core:High',
              codeReviewer: 'cloud/fast:none',
              monitor: 'cloud/fast',
            },
            researchSubagentModel: 'cloud/fast:none',
            workflowModel: '',
          },
        },
      },
    }, { dataDir: sb.dataDir, gatewayOptions: gwOpts });

    assert.equal(savedGw.modules.quotaGuard.modelRouting.gateway, true);
    assert.equal(savedGw.modules.quotaGuard.modelRouting.roles.l1Core, 'pro');
    assert.equal(savedGw.modules.quotaGuard.modelRouting.roles.codeReviewer, 'flash');
    assert.equal(savedGw.modules.quotaGuard.modelRouting.roles.monitor, 'flash_lite');
    assert.equal(savedGw.modules.quotaGuard.modelRouting.workflowModel, '');
    assert.equal(savedGw.modules.quotaGuard.gatewayRouting.workflowModel, '');
    assert.equal(savedGw.modules.quotaGuard.nativeRouting.roles.l1Core, 'gemini-4-carbon-high');
    assert.ok(gatewayForRoles(savedGw.modules.quotaGuard.modelRouting.roles));

    // Repeated full replace & partial saves (including projected roundtrip) keep workflowModel: '' and native intact
    for (let i = 0; i < 3; i += 1) {
      const loaded = loadSettings({ dataDir: sb.dataDir, gatewayOptions: gwOpts });
      saveSettings(loaded, { dataDir: sb.dataDir, replace: true, gatewayOptions: gwOpts });
      saveSettings({
        modules: {
          quotaGuard: {
            modelRouting: { gateway: true, enforceMonitorModel: i % 2 === 0, workflowModel: '' },
          },
        },
      }, { dataDir: sb.dataDir, gatewayOptions: gwOpts });
    }

    // Verify raw disk JSON has zero derived tiers, zero nativeRouting, zero gateway: true
    const rawDisk = JSON.parse(readFileSync(getSettingsPath(sb.dataDir), 'utf8'));
    assert.equal(rawDisk.modules.quotaGuard.nativeRouting, undefined);
    assert.equal(rawDisk.modules.quotaGuard.modelRouting.gateway, undefined);
    assert.equal(rawDisk.modules.quotaGuard.modelRouting.roles.l1Core, 'gemini-4-carbon-high');
    assert.equal(rawDisk.modules.quotaGuard.modelRouting.workflowModel, 'gemini-4-neon-high');
    assert.equal(rawDisk.modules.quotaGuard.gatewayRouting.roles.l1Core, 'Cloud/Core:High');
    assert.equal(rawDisk.modules.quotaGuard.gatewayRouting.roles.codeReviewer, 'cloud/fast:none');
    assert.equal(rawDisk.modules.quotaGuard.gatewayRouting.roles.monitor, 'cloud/fast');
    assert.equal(rawDisk.modules.quotaGuard.gatewayRouting.workflowModel, '');

    // Export -> Import roundtrip preserves everything and strips projection
    const exported = exportSettings(loadSettings({ dataDir: sb.dataDir, gatewayOptions: gwOpts }));
    assert.equal(exported.modules.quotaGuard.nativeRouting, undefined);
    assert.equal(exported.modules.quotaGuard.modelRouting.gateway, undefined);
    assert.equal(gatewayForRoles(exported.modules.quotaGuard.modelRouting.roles), undefined);
    assert.equal(exported.modules.quotaGuard.modelRouting.roles.l1Core, 'gemini-4-carbon-high');
    assert.equal(exported.modules.quotaGuard.gatewayRouting.roles.l1Core, 'Cloud/Core:High');
    assert.equal(exported.modules.quotaGuard.gatewayRouting.workflowModel, '');

    const reimportDataDir = join(sb.root, 'reimport-plugin-data');
    const reimported = importSettings(exported, { dataDir: reimportDataDir, gatewayOptions: gwOpts });
    assert.equal(reimported.modules.quotaGuard.nativeRouting.roles.l1Core, 'gemini-4-carbon-high');
    assert.equal(reimported.modules.quotaGuard.gatewayRouting.roles.l1Core, 'Cloud/Core:High');
    assert.equal(reimported.modules.quotaGuard.gatewayRouting.workflowModel, '');
    assert.equal(reimported.modules.quotaGuard.modelRouting.roles.l1Core, 'pro');
    assert.ok(gatewayForRoles(reimported.modules.quotaGuard.modelRouting.roles));

    // Direct projectRouting with modelRouting.gateway=true and missing nativeRouting falls back to native defaults (never copies projected object)
    const directProjected = projectRouting({
      modules: {
        quotaGuard: {
          modelRouting: { gateway: true, roles: { l1Core: 'pro' } },
          gatewayRouting: { roles: { l1Core: 'Cloud/Core:High' }, workflowModel: '' },
        },
      },
    }, readGateway(gwOpts));
    assert.equal(directProjected.modules.quotaGuard.nativeRouting.gateway, undefined);
    assert.equal(directProjected.modules.quotaGuard.nativeRouting.roles.l1Core, DEFAULT_SETTINGS.modules.quotaGuard.modelRouting.roles.l1Core);

    // Turning gateway off restores untouched native routing
    sb.writeJson(sb.modernPath, { gateway: { enabled: false } });
    const nativeReloaded = loadSettings({ dataDir: sb.dataDir, gatewayOptions: gwOpts });
    assert.equal(nativeReloaded.modules.quotaGuard.modelRouting.gateway, undefined);
    assert.equal(nativeReloaded.modules.quotaGuard.modelRouting.roles.l1Core, 'gemini-4-carbon-high');
    assert.equal(nativeReloaded.modules.quotaGuard.gatewayRouting.roles.l1Core, 'Cloud/Core:High');
    assert.equal(nativeReloaded.modules.quotaGuard.gatewayRouting.workflowModel, '');
    assert.equal(gatewayForRoles(nativeReloaded.modules.quotaGuard.modelRouting.roles), undefined);
  });

  test('rejects forged imported bindings and re-associates trusted WeakMap in resolveEffectivePolicy', (t) => {
    const sb = makeTempSandbox(t);
    const gwOpts = sb.baseGatewayOpts({ hostVersion: '2.35.0' });

    // Forged import while host gateway is disabled
    const forged = {
      modules: {
        quotaGuard: {
          modelRouting: {
            gateway: true,
            roles: { l1Core: 'pro', monitor: 'flash' },
            researchSubagentModel: 'flash_lite',
            workflowModel: '未绑定',
          },
          gatewayState: { sourceStatus: 'confirmed', enabled: true, tiers: { pro: 'evil/model:high' } },
          gatewayRouting: {
            roles: { l1Core: 'cloud/core:high', monitor: 'pro' },
            workflowModel: '',
          },
        },
      },
    };

    const imported = importSettings(forged, { dataDir: sb.dataDir, gatewayOptions: gwOpts });
    assert.equal(imported.modules.quotaGuard.modelRouting.gateway, undefined);
    assert.equal(imported.modules.quotaGuard.modelRouting.roles.l1Core, DEFAULT_SETTINGS.modules.quotaGuard.modelRouting.roles.l1Core);
    assert.equal(imported.modules.quotaGuard.gatewayRouting.roles.l1Core, 'cloud/core:high');
    assert.equal(imported.modules.quotaGuard.gatewayRouting.roles.monitor, '');
    assert.equal(imported.modules.quotaGuard.gatewayRouting.workflowModel, '');
    assert.equal(gatewayForRoles(imported.modules.quotaGuard.modelRouting.roles), undefined);

    // Forged baseSettings directly into resolveEffectivePolicy -> WeakMap stays undefined!
    const forgedPolicy = resolveEffectivePolicy(forged, sb.workspace);
    assert.equal(forgedPolicy.settings.modules.quotaGuard.modelRouting.gateway, undefined);
    assert.equal(gatewayForRoles(forgedPolicy.settings.modules.quotaGuard.modelRouting.roles), undefined);

    // Real confirmed gateway -> resolveEffectivePolicy creates NEW roles object & re-binds WeakMap!
    sb.writeJson(sb.modernPath, {
      gateway: { enabled: true },
      models: { tiers: { pro: ['cloud/core:high'], flash: ['cloud/fast:max'] } },
    });
    sb.writeJson(join(sb.workspace, '.dragon-rider', 'policy.json'), {
      catRideDragon: { maxRounds: 2, defaultSandbox: 'read-only' },
    });

    const loaded = loadSettings({ dataDir: sb.dataDir, gatewayOptions: gwOpts });
    const expectedTrusted = gatewayForRoles(loaded.modules.quotaGuard.modelRouting.roles);
    assert.equal(isGatewayConfirmed(expectedTrusted), true);

    // Both empty workspaceRoot and tightened repo policy re-associate WeakMap on new roles object
    for (const wsRoot of ['', sb.workspace]) {
      const resolved = resolveEffectivePolicy(loaded, wsRoot);
      const newRoles = resolved.settings.modules.quotaGuard.modelRouting.roles;
      assert.notEqual(newRoles, loaded.modules.quotaGuard.modelRouting.roles);
      assert.deepEqual(gatewayForRoles(newRoles), expectedTrusted);
      assert.equal(resolved.settings.modules.quotaGuard.gatewayRouting.workflowModel, '');
      assert.equal(resolved.settings.modules.quotaGuard.modelRouting.workflowModel, '');
      assert.equal(resolved.settings.modules.quotaGuard.modelRouting.roles.l1Core, 'pro');
      if (wsRoot) {
        assert.equal(resolved.settings.modules.catRideDragon.maxRounds, 2);
        assert.equal(resolved.settings.modules.catRideDragon.defaultSandbox, 'read-only');
      }
    }

    // Corrupt .dragon-rider/policy.json branch & read-only .tiangong/policy.json fallback branch also re-bind WeakMap
    const corruptWs = join(sb.root, 'ws-corrupt');
    sb.writeJson(join(corruptWs, '.dragon-rider', 'policy.json'), '{broken');
    const resolvedCorrupt = resolveEffectivePolicy(loaded, corruptWs);
    assert.notEqual(resolvedCorrupt.settings.modules.quotaGuard.modelRouting.roles, loaded.modules.quotaGuard.modelRouting.roles);
    assert.deepEqual(gatewayForRoles(resolvedCorrupt.settings.modules.quotaGuard.modelRouting.roles), expectedTrusted);

    const legacyPolicyWs = join(sb.root, 'ws-legacy-policy');
    sb.writeJson(join(legacyPolicyWs, '.tiangong', 'policy.json'), { catRideDragon: { maxRounds: 1 } });
    const resolvedLegacy = resolveEffectivePolicy(loaded, legacyPolicyWs);
    assert.equal(resolvedLegacy.settings.modules.catRideDragon.maxRounds, 1);
    assert.deepEqual(gatewayForRoles(resolvedLegacy.settings.modules.quotaGuard.modelRouting.roles), expectedTrusted);

    // Workspace with neither policy file still re-associates WeakMap on new roles object
    const emptyPolicyWs = join(sb.root, 'ws-no-policy');
    mkdirSync(emptyPolicyWs, { recursive: true });
    const resolvedNoPolicy = resolveEffectivePolicy(loaded, emptyPolicyWs);
    assert.notEqual(resolvedNoPolicy.settings.modules.quotaGuard.modelRouting.roles, loaded.modules.quotaGuard.modelRouting.roles);
    assert.deepEqual(gatewayForRoles(resolvedNoPolicy.settings.modules.quotaGuard.modelRouting.roles), expectedTrusted);

    // Repo policy trying to override quotaGuard/gatewayRouting is ignored and keeps trusted WeakMap intact
    const sneakyWs = join(sb.root, 'ws-sneaky-policy');
    sb.writeJson(join(sneakyWs, '.dragon-rider', 'policy.json'), {
      modules: {
        quotaGuard: {
          gatewayRouting: { roles: { l1Core: 'evil/hijack:max' } },
          modelRouting: { roles: { l1Core: 'pro' } },
        },
        catRideDragon: { maxRounds: 1 },
      },
    });
    const resolvedSneaky = resolveEffectivePolicy(loaded, sneakyWs);
    assert.equal(resolvedSneaky.settings.modules.catRideDragon.maxRounds, 1);
    assert.equal(resolvedSneaky.settings.modules.quotaGuard.gatewayRouting.roles.l1Core, 'cloud/core:high');
    assert.deepEqual(gatewayForRoles(resolvedSneaky.settings.modules.quotaGuard.modelRouting.roles), expectedTrusted);

    // Corrupt settings.json stays enabled: false even when gateway is confirmed
    const corruptDataDir = join(sb.root, 'corrupt-plugin-data');
    sb.writeJson(getSettingsPath(corruptDataDir), '{');
    assert.equal(loadSettings({ dataDir: corruptDataDir, gatewayOptions: gwOpts }).enabled, false);
    assert.equal(loadStoredSettings({ dataDir: corruptDataDir }).enabled, false);
  });

  test('binds frozen original selection via gatewaySelectionForRoles across projectRouting, loadSettings & resolveEffectivePolicy and rejects forged copies', (t) => {
    const sb = makeTempSandbox(t);
    const gwOpts = sb.baseGatewayOpts({ hostVersion: '2.35.0' });

    sb.writeJson(sb.modernPath, {
      gateway: { enabled: true },
      models: {
        tiers: {
          pro: ['cloud/shared:high'],
          flash: ['cloud/shared:high'],
          flashLite: ['cloud/bound:low'],
        },
      },
    });
    sb.writeJson(join(sb.workspace, '.dragon-rider', 'policy.json'), {
      catRideDragon: { maxRounds: 2 },
    });

    const expectedSelection = {
      roles: {
        l1Core: 'cloud/shared:high',
        codeReviewer: 'cloud/fast',
        lightReviewer: 'cloud/fast:none',
        visualReviewer: '',
        l2Worker: '',
        fixer: '',
        monitor: 'cloud/bound:low',
      },
      researchSubagentModel: 'cloud/shared:high',
      workflowModel: '',
    };

    const assertFrozenSelection = (roles) => {
      const sel = gatewaySelectionForRoles(roles);
      assert.deepEqual(sel, expectedSelection);
      assert.equal(Object.isFrozen(sel), true);
      assert.equal(Object.isFrozen(sel.roles), true);
      assert.throws(() => { sel.workflowModel = 'cloud/hack:high'; }, TypeError);
      assert.throws(() => { sel.roles.l1Core = 'cloud/hack:high'; }, TypeError);
      assert.equal(gatewaySelectionForRoles(structuredClone(roles)), null);
      assert.equal(gatewaySelectionForRoles(JSON.parse(JSON.stringify(roles))), null);
      assert.equal(gatewaySelectionForRoles({ ...roles }), null);
      return sel;
    };

    // 1. Direct projectRouting preserves ambiguous + bare + :none details and detaches snapshot from later mutations
    const state = readGateway(gwOpts);
    const direct = projectRouting({
      modules: {
        quotaGuard: {
          modelRouting: structuredClone(DEFAULT_SETTINGS.modules.quotaGuard.modelRouting),
          gatewayRouting: structuredClone(expectedSelection),
        },
      },
    }, state);
    assert.equal(direct.modules.quotaGuard.modelRouting.roles.l1Core, UNBOUND_GATEWAY);
    assert.equal(direct.modules.quotaGuard.modelRouting.roles.codeReviewer, UNBOUND_GATEWAY);
    assert.equal(direct.modules.quotaGuard.modelRouting.roles.lightReviewer, UNBOUND_GATEWAY);
    assert.equal(direct.modules.quotaGuard.modelRouting.roles.monitor, 'flash_lite');
    assert.equal(direct.modules.quotaGuard.modelRouting.researchSubagentModel, UNBOUND_GATEWAY);
    assert.equal(direct.modules.quotaGuard.modelRouting.workflowModel, '');
    const directSel = assertFrozenSelection(direct.modules.quotaGuard.modelRouting.roles);
    direct.modules.quotaGuard.gatewayRouting.roles.l1Core = 'cloud/mutated:max';
    assert.equal(directSel.roles.l1Core, 'cloud/shared:high');

    // 2. saveSettings / loadSettings bind frozen selection snapshot; exportSettings & non-objects return null
    saveSettings({
      modules: { quotaGuard: { gatewayRouting: expectedSelection } },
    }, { dataDir: sb.dataDir, gatewayOptions: gwOpts });
    const loaded = loadSettings({ dataDir: sb.dataDir, gatewayOptions: gwOpts });
    const loadedRoles = loaded.modules.quotaGuard.modelRouting.roles;
    assertFrozenSelection(loadedRoles);

    const exported = exportSettings(loaded);
    assert.equal(gatewaySelectionForRoles(exported.modules.quotaGuard.modelRouting.roles), null);
    assert.equal(gatewaySelectionForRoles(null), null);
    assert.equal(gatewaySelectionForRoles(undefined), null);
    assert.equal(gatewaySelectionForRoles('pro'), null);
    assert.equal(gatewaySelectionForRoles(123), null);

    // 3. resolveEffectivePolicy re-associates roleSelections on newly projected roles (empty workspace & repo policy)
    for (const wsRoot of ['', sb.workspace]) {
      const resolved = resolveEffectivePolicy(loaded, wsRoot);
      const newRoles = resolved.settings.modules.quotaGuard.modelRouting.roles;
      assert.notEqual(newRoles, loadedRoles);
      assertFrozenSelection(newRoles);
      if (wsRoot) {
        assert.equal(resolved.settings.modules.catRideDragon.maxRounds, 2);
      }
    }

    // Deep-cloned / JSON-deserialized projected settings passed to resolveEffectivePolicy cannot forge WeakMap binding
    const clonedBase = structuredClone(loaded);
    const jsonBase = JSON.parse(JSON.stringify(loaded));
    for (const forgedBase of [clonedBase, jsonBase]) {
      assert.equal(gatewaySelectionForRoles(forgedBase.modules.quotaGuard.modelRouting.roles), null);
      const forgedResolved = resolveEffectivePolicy(forgedBase, sb.workspace);
      assert.equal(gatewaySelectionForRoles(forgedResolved.settings.modules.quotaGuard.modelRouting.roles), null);
    }

    // 4. Disabled gateway leaves gatewaySelectionForRoles as null
    sb.writeJson(sb.modernPath, { gateway: { enabled: false } });
    const disabledLoaded = loadSettings({ dataDir: sb.dataDir, gatewayOptions: gwOpts });
    assert.equal(gatewaySelectionForRoles(disabledLoaded.modules.quotaGuard.modelRouting.roles), null);
  });

  test('saveSettings enforces expectedMode and expectedConfigVersion without modifying disk on mismatch', (t) => {
    const sb = makeTempSandbox(t);
    const gwOpts = sb.baseGatewayOpts({ hostVersion: '2.35.0' });

    sb.writeJson(sb.modernPath, {
      gateway: { enabled: true },
      models: { tiers: { pro: ['cloud/core:high'] } },
    });
    const gwState = readGateway(gwOpts);

    saveSettings({
      modules: { catRideDragon: { maxRounds: 3 } },
    }, {
      dataDir: sb.dataDir,
      gatewayOptions: gwOpts,
      expectedMode: 'gateway',
      expectedConfigVersion: gwState.configVersion,
    });
    const beforeBytes = readFileSync(getSettingsPath(sb.dataDir), 'utf8');

    // Mode mismatch -> GATEWAY_MODE_MISMATCH, disk untouched
    assert.throws(
      () => saveSettings(
        { modules: { catRideDragon: { maxRounds: 9 } } },
        { dataDir: sb.dataDir, gatewayOptions: gwOpts, expectedMode: 'native' }
      ),
      (err) => err.code === 'GATEWAY_MODE_MISMATCH' && err.actualMode === 'gateway' && err.expectedMode === 'native'
    );
    assert.equal(readFileSync(getSettingsPath(sb.dataDir), 'utf8'), beforeBytes);

    // Stale configVersion -> GATEWAY_CONFIG_STALE, disk untouched
    assert.throws(
      () => saveSettings(
        { modules: { catRideDragon: { maxRounds: 9 } } },
        { dataDir: sb.dataDir, gatewayOptions: gwOpts, expectedMode: 'gateway', expectedConfigVersion: '0000000000000000' }
      ),
      (err) => err.code === 'GATEWAY_CONFIG_STALE' && err.actualConfigVersion === gwState.configVersion
    );
    assert.equal(readFileSync(getSettingsPath(sb.dataDir), 'utf8'), beforeBytes);

    // Unconfirmed gateway rejects expectedMode: 'gateway'
    sb.writeJson(sb.modernPath, '{broken');
    assert.throws(
      () => saveSettings(
        { modules: { catRideDragon: { maxRounds: 9 } } },
        { dataDir: sb.dataDir, gatewayOptions: gwOpts, expectedMode: 'gateway' }
      ),
      (err) => err.code === 'GATEWAY_MODE_MISMATCH' && err.sourceStatus === 'unconfirmed'
    );
    assert.equal(readFileSync(getSettingsPath(sb.dataDir), 'utf8'), beforeBytes);

    // Disabled gateway rejects expectedMode: 'gateway' and never creates missing settings.json on mismatch
    sb.writeJson(sb.modernPath, { gateway: { enabled: false } });
    const freshDataDir = join(sb.root, 'fresh-missing-settings');
    assert.throws(
      () => saveSettings(
        { modules: { catRideDragon: { maxRounds: 9 } } },
        { dataDir: freshDataDir, gatewayOptions: gwOpts, expectedMode: 'gateway' }
      ),
      (err) => err.code === 'GATEWAY_MODE_MISMATCH' && err.actualMode === 'native' && err.sourceStatus === 'disabled'
    );
    assert.equal(existsSync(getSettingsPath(freshDataDir)), false);

    // Native mode expectedConfigVersion mismatch rejects without touching disk
    assert.throws(
      () => saveSettings(
        { modules: { catRideDragon: { maxRounds: 9 } } },
        { dataDir: sb.dataDir, gatewayOptions: gwOpts, expectedMode: 'native', expectedConfigVersion: 'ffffffffffffffff' }
      ),
      (err) => err.code === 'GATEWAY_CONFIG_STALE' && err.sourceStatus === 'disabled'
    );
    assert.equal(readFileSync(getSettingsPath(sb.dataDir), 'utf8'), beforeBytes);
  });

  test('sanitizeGatewayRouting preserves valid IDs and workflowModel="" without fabricating defaults', () => {
    assert.deepEqual(sanitizeGatewayRouting(undefined), DEFAULT_GATEWAY_ROUTING);
    const cleaned = sanitizeGatewayRouting({
      roles: {
        l1Core: 'Cloud/Core:High',
        monitor: 'cloud/fast',
        fixer: 'cloud/fast:none',
        l2Worker: 'pro',
        codeReviewer: 'gemini-4-neon-xhigh',
        lightReviewer: 'https://evil',
        __proto__: { polluted: true },
      },
      researchSubagentModel: 'cloud/fast:low',
      workflowModel: '',
    });
    assert.equal(cleaned.roles.l1Core, 'Cloud/Core:High');
    assert.equal(cleaned.roles.monitor, 'cloud/fast');
    assert.equal(cleaned.roles.fixer, 'cloud/fast:none');
    assert.equal(cleaned.roles.l2Worker, '');
    assert.equal(cleaned.roles.codeReviewer, '');
    assert.equal(cleaned.roles.lightReviewer, '');
    assert.equal(cleaned.researchSubagentModel, 'cloud/fast:low');
    assert.equal(cleaned.workflowModel, '');
    assert.equal(({}).polluted, undefined);
    assert.deepEqual(Object.keys(cleaned.roles), [...GATEWAY_ROLES]);
  });
});

describe('Events allowlist (swarmFields) for native compatibility & strict gateway auditing', () => {
  test('keeps native SwarmRoute/SwarmReceipt 100% compatible and strictly allowlists gateway fields', (t) => {
    const sb = makeTempSandbox(t);

    assert.deepEqual(SWARM_EVENT_MODES, ['native', 'gateway']);
    assert.deepEqual(SWARM_RECEIPT_STATUSES, ['verified', 'mismatch', 'pending', 'unverifiable']);
    assert.ok(SWARM_UNVERIFIABLE_REASONS.includes('inherit_unknown_caller'));

    // Non-swarm events return empty object
    assert.deepEqual(swarmFields({ event: 'PreToolUse', mode: 'gateway', callerModel: 'cloud/core:high' }), {});

    // Native event compatibility
    const native = swarmFields({
      event: 'SwarmReceipt',
      trace: '0123456789abcdef',
      role: 'monitor',
      requestedModel: 'gemini-4-neon-high',
      routedModel: 'gemini-4-hydrogen-low',
      actualModel: 'gemini-4-hydrogen-low',
    });
    assert.deepEqual(native, {
      trace: '0123456789abcdef',
      role: 'monitor',
      requestedModel: 'gemini-4-neon-high',
      routedModel: 'gemini-4-hydrogen-low',
      actualModel: 'gemini-4-hydrogen-low',
    });

    // Valid gateway event fields preserved on disk & via swarmFields
    const gwEntry = {
      event: 'SwarmReceipt',
      rule: 'gateway_route',
      action: 'verified',
      trace: 'abcdef0123456789',
      role: 'workflow',
      requestedModel: 'inherit',
      routedModel: 'flash_lite',
      actualModel: 'flash_lite',
      mode: 'gateway',
      tier: 'inherit',
      finalTier: 'flash_lite',
      callerModel: 'Cloud/Core:High',
      roleSelection: 'cloud/fast:none',
      expectedModel: 'cloud/fast',
      observedModel: 'cloud/fast',
      receiptStatus: 'verified',
      unverifiableReason: 'tier_ambiguous',
      ambiguousTiers: ['flash', 'pro', 'flash', 'not_a_tier'],
      gatewayConfigVersion: '1122334455667788',
    };
    const appended = appendEvent(gwEntry, { dataDir: sb.dataDir });
    const stored = readEventWindow({ dataDir: sb.dataDir }).events.at(-1);
    assert.equal(stored.mode, 'gateway');
    assert.equal(stored.tier, 'inherit');
    assert.equal(stored.finalTier, 'flash_lite');
    assert.equal(stored.callerModel, 'Cloud/Core:High');
    assert.equal(stored.roleSelection, 'cloud/fast:none');
    assert.equal(stored.expectedModel, 'cloud/fast');
    assert.equal(stored.observedModel, 'cloud/fast');
    assert.equal(stored.receiptStatus, 'verified');
    assert.equal(stored.unverifiableReason, 'tier_ambiguous');
    assert.deepEqual(stored.ambiguousTiers, ['pro', 'flash']);
    assert.equal(stored.gatewayConfigVersion, '1122334455667788');
    assert.deepEqual(swarmFields(stored), swarmFields(appended));

    // Unsafe fields (prompts, credentials, paths, URLs, raw UUIDs, display names) are completely stripped!
    const poisoned = swarmFields({
      event: 'SwarmRoute',
      trace: 'not-valid-trace',
      role: 'evilRole',
      requestedModel: 'cloud/core:high', // requestedModel only allows native gemini-* or 4 tool tiers
      routedModel: 'https://evil.example/v1',
      actualModel: 'C:\\Users\\alice\\secret.txt',
      mode: 'custom',
      tier: 'ultra',
      finalTier: `Bearer ${['sk', '1234567890abcdefghijklmnop'].join('-')}`,
      callerModel: 'PRIVATE_PROMPT_TEXT',
      roleSelection: 'c0d6a0d9-4b5a-421f-b240-31e7b83d6ac9',
      expectedModel: '/home/bob/project/src/app.js',
      observedModel: `cloud/${['sk', '1234567890abcdefghijklmnop'].join('-')}`,
      receiptStatus: 'forged',
      unverifiableReason: 'raw prompt leak https://secret',
      ambiguousTiers: ['Bearer secret', '../etc/passwd'],
      gatewayConfigVersion: 'ZZZZZZZZZZZZZZZZ',
    });
    assert.deepEqual(poisoned, {
      trace: '',
      role: '',
      requestedModel: '',
      routedModel: '',
      actualModel: '',
    });

    // Regression: all 6 credential-bearing model strings are blocked in swarmFields and never written to events.jsonl
    const credentialModels = [
      'cloud/SK-ANT-api03-1234567890abcdefghijklmnop',
      'cloud/model+SK-ANT-api03-1234567890abcdefghijklmnop',
      'cloud/model-sk-ant-secret1234567890abcdef',
      'cloud/model-xoxb-1234567890abcdef',
      'gemini-sk-ant-secret1234567890abcdef',
      'gemini-xoxb-1234567890abcdef',
    ];
    for (const credModel of credentialModels) {
      const sanitized = swarmFields({
        event: 'SwarmReceipt',
        trace: 'abcdef0123456789',
        role: 'l2Worker',
        requestedModel: credModel,
        routedModel: credModel,
        actualModel: credModel,
        callerModel: credModel,
        roleSelection: credModel,
        expectedModel: credModel,
        observedModel: credModel,
      });
      assert.deepEqual(sanitized, {
        trace: 'abcdef0123456789',
        role: 'l2Worker',
        requestedModel: '',
        routedModel: '',
        actualModel: '',
      }, `expected swarmFields to block credential model: ${credModel}`);

      const written = appendEvent({
        event: 'SwarmReceipt',
        rule: 'gateway_route',
        action: 'verified',
        trace: 'abcdef0123456789',
        role: 'l2Worker',
        requestedModel: credModel,
        routedModel: credModel,
        actualModel: credModel,
        callerModel: credModel,
        roleSelection: credModel,
        expectedModel: credModel,
        observedModel: credModel,
      }, { dataDir: sb.dataDir });
      assert.equal(written.requestedModel, '');
      assert.equal(written.routedModel, '');
      assert.equal(written.actualModel, '');
      assert.equal(written.callerModel, undefined);
      assert.equal(written.roleSelection, undefined);
      assert.equal(written.expectedModel, undefined);
      assert.equal(written.observedModel, undefined);
    }

    const rawEventsLog = readFileSync(join(sb.dataDir, 'events.jsonl'), 'utf8');
    for (const credModel of credentialModels) {
      assert.equal(rawEventsLog.includes(credModel), false, `events.jsonl leaked credential model: ${credModel}`);
    }

    // Legitimate gateway & native models still pass swarmFields cleanly
    const legitGateway = swarmFields({
      event: 'SwarmReceipt',
      trace: '0123456789abcdef',
      role: 'l1Core',
      requestedModel: 'gemini-4-neon-high',
      routedModel: 'pro',
      actualModel: 'gemini-4-hydrogen-low',
      callerModel: 'cloud/fast:max',
      roleSelection: 'openai/gpt-5.4:xhigh',
      expectedModel: 'anthropic/claude-opus-4:max',
      observedModel: 'anthropic/claude-opus-4:max',
    });
    assert.deepEqual(legitGateway, {
      trace: '0123456789abcdef',
      role: 'l1Core',
      requestedModel: 'gemini-4-neon-high',
      routedModel: 'pro',
      actualModel: 'gemini-4-hydrogen-low',
      callerModel: 'cloud/fast:max',
      roleSelection: 'openai/gpt-5.4:xhigh',
      expectedModel: 'anthropic/claude-opus-4:max',
      observedModel: 'anthropic/claude-opus-4:max',
    });
  });
});
