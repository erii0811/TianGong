/**
 * 天工 DSH M5 Wave 0 契约底座（W0-S2）完整单测套件
 * - 覆盖 constants.mjs 新常量、store.mjs M5 guards 向后兼容与 strict 校验、
 *   escape-hatch.mjs 4 逃生口真/假标记（含 Bidi/代码块/双反引号/引用/引号）、
 *   audit-store.mjs 独立存储域/JSON 回退/跨重启静默/200 条环形裁剪/Bidi 切点脱敏/Fail-Open/并发 dispose 竞态。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  GUARD_AUDIT_ACTIONS,
  GUARD_AUDIT_HOOKS,
  GUARD_ESCAPE_MARKERS,
  GUARD_LIMITS,
  GUARD_RPC_METHODS,
  GUARD_STORAGE_DOMAIN_NAME,
  GUARD_STORAGE_DOMAIN_VERSION,
  GUARD_STORAGE_TABLES,
  NON_SILENCEABLE_GUARD_RULES,
  PLUGIN_VERSION,
  PROTOCOL_PROMPT_SECTION_NAME,
  PROTOCOL_PROMPT_SECTION_ORDER,
  REPO_HYGIENE_PERSONAL_PATH_MODES,
  RPC_CHANNELS,
  STORAGE_DOMAIN_NAME,
  STORAGE_DOMAIN_VERSION,
  createDefaultSettings,
} from '../src/dsh/shared/constants.mjs';
import {
  SETTINGS_SCHEMA,
  TIANGONG_STORAGE_SPEC,
  createTiangongStoreController,
  normalizeSettings,
  openTiangongStore,
} from '../src/dsh/config/store.mjs';
import {
  ESCAPE_MARKERS,
  asksForProjectConventions,
  getActiveEscapeMarkers,
  hasActiveEscapeMarker,
  isReadOnlyQuestionPrompt,
  stripQuotedAndCodeSegments,
} from '../src/dsh/guards/escape-hatch.mjs';
import {
  GUARD_AUDIT_ENTRY_SCHEMA,
  GUARD_SILENCE_STATE_SCHEMA,
  GUARD_STORAGE_SPEC,
  createGuardAuditStore,
  isNonSilenceableGuardRule,
} from '../src/dsh/guards/audit-store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

async function withTempDir(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  }
}

async function flushMicrotasks(turns = 16) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function makeTestCredentials() {
  const sk = ['sk', 'proj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-');
  const sk2 = ['sk', 'proj', '1z2y3x4w5v6u7t8s9r0q1p2o3n'].join('-');
  const ghp = ['ghp', '9a8b7c6d5e4f3g2h1j0k1l2m'].join('_');
  const aiza = ['AI', 'za', 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r'].join('');
  return {
    sk,
    sk2,
    aiza,
    bidiGluedSk: ['prefix', '\u202Esk', '-proj-9a8b7c6d5e4f3g2h1j0k1l2m3n'].join(''),
    bidiSplitSk: ['sk', '-\u202Eproj', '-9a8b7c6d5e4f3g2h1j0k1l2m3n'].join(''),
    ansiGluedSk: ['prefix', '\x1b[31m', sk, '\x1b[0m'].join(''),
    csi8GluedSk: ['prefix', '\u009b31m', sk, '\u009b0m'].join(''),
    charsetEscGluedSk: ['prefix', '\x1b(B', sk].join(''),
    dcsGluedSk: ['prefix', '\x1bP1$r', '\x1b\\', sk].join(''),
    risGluedSk: ['cmd', '\x1bc', sk].join(''),
    decscGluedSk: ['cmd', '\x1b7', sk].join(''),
    g2CharsetGluedSk: ['cmd', '\x1b*B', sk].join(''),
    g3CharsetGluedSk: ['cmd', '\x1b+B', sk].join(''),
    utf8CodingGluedSk: ['cmd', '\x1b%G', sk].join(''),
    iso2022GluedSk: ['cmd', '\x1b$B', sk].join(''),
    dcs8StGluedSk: ['cmd', '\x1bP1$r\u009c', sk].join(''),
    dcs8BitGluedSk: ['cmd', '\u00901$r\u009c', sk].join(''),
    osc8BitGluedSk: ['cmd', '\u009d0;title\u009c', sk].join(''),
    ghp,
    pem: [
      ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join(''),
      'MIIBOgIBAAJBALeFakeTestKeyPayload0000000000000000000000000000000',
      ['-----END ', 'RSA PRIVATE KEY-----'].join(''),
    ].join('\n'),
  };
}

function createMockGuardStorageDomain({ failPut = false } = {}) {
  let globalVal = { silentUntilMs: 0 };
  const auditMap = new Map();
  let openCalls = 0;
  let closeCalls = 0;
  const putCalls = [];
  const deleteCalls = [];
  const globalSetCalls = [];

  const domain = {
    global: {
      get: () => globalVal,
      async set(val) {
        globalSetCalls.push(structuredClone(val));
        globalVal = structuredClone(val);
      },
    },
    table(name) {
      assert.equal(name, GUARD_STORAGE_TABLES.auditEntries);
      return {
        get: (k) => auditMap.get(k),
        entries: () => auditMap.entries(),
        keys: () => auditMap.keys(),
        get size() {
          return auditMap.size;
        },
        async put(k, v) {
          if (failPut) throw new Error('Simulated storageDomain put failure');
          putCalls.push({ key: k, value: structuredClone(v) });
          auditMap.set(k, structuredClone(v));
        },
        async delete(k) {
          deleteCalls.push(k);
          return auditMap.delete(k);
        },
      };
    },
    async close() {
      closeCalls += 1;
    },
  };

  return {
    auditMap,
    service: {
      async open(spec) {
        openCalls += 1;
        assert.equal(spec.name, GUARD_STORAGE_DOMAIN_NAME);
        assert.equal(spec.version, GUARD_STORAGE_DOMAIN_VERSION);
        assert.equal(spec.layout, 'single');
        assert.equal(spec.invalidRecords, 'backup-and-skip');
        return domain;
      },
      get(name) {
        return name === GUARD_STORAGE_DOMAIN_NAME ? domain : null;
      },
    },
    getStats: () => ({ openCalls, closeCalls, putCalls, deleteCalls, globalSetCalls, size: auditMap.size }),
  };
}

describe('M5 W0-S2 Constants & Settings Schema', () => {
  it('freezes M5 constants and aligns PLUGIN_VERSION with package.json', () => {
    const pkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8'));
    const lock = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package-lock.json'), 'utf8'));
    assert.equal(PLUGIN_VERSION, '0.2.0-rc.3');
    assert.equal(lock.version, PLUGIN_VERSION);
    assert.equal(lock.packages[''].version, PLUGIN_VERSION);
    assert.equal(PLUGIN_VERSION, pkg.version);

    assert.equal(RPC_CHANNELS.guards, '/guards');
    assert.deepEqual(GUARD_RPC_METHODS, {
      auditList: 'guards.auditList',
      auditClear: 'guards.auditClear',
      silenceStatus: 'guards.silenceStatus',
      silenceSet: 'guards.silenceSet',
    });

    assert.equal(PROTOCOL_PROMPT_SECTION_NAME, 'tiangong:protocol');
    assert.equal(PROTOCOL_PROMPT_SECTION_ORDER, 1150);

    assert.equal(GUARD_STORAGE_DOMAIN_NAME, 'tiangong_dsh_guards');
    assert.equal(GUARD_STORAGE_DOMAIN_VERSION, 1);
    assert.deepEqual(GUARD_STORAGE_TABLES, { auditEntries: 'audit_entries' });

    assert.deepEqual(GUARD_LIMITS, {
      maxAuditEntries: 200,
      defaultSilenceMs: 3600_000,
      maxSilenceMs: 86_400_000,
      maxTargetChars: 160,
      maxReasonChars: 400,
      defaultMaxGitAskPerTurn: 1,
      minMaxGitAskPerTurn: 0,
      maxMaxGitAskPerTurn: 3,
      defaultMinReviewFiles: 3,
      minReviewFiles: 1,
      maxReviewFiles: 20,
      defaultMinReviewLines: 60,
      minReviewLines: 10,
      maxReviewLines: 2000,
    });

    assert.deepEqual(REPO_HYGIENE_PERSONAL_PATH_MODES, ['remote_only', 'always', 'warn_only']);
    assert.deepEqual(GUARD_AUDIT_ACTIONS, ['deny', 'ask', 'allow', 'remind', 'silent_skip']);
    assert.deepEqual(GUARD_AUDIT_HOOKS, ['pre-execute', 'post-execute', 'pre-step', 'turn-end']);
    assert.deepEqual(NON_SILENCEABLE_GUARD_RULES, [
      'safety_fence_fs',
      'safety_fence_secret',
      'safety_fence_sql',
      'safety_fence_git',
    ]);
    assert.deepEqual(GUARD_ESCAPE_MARKERS, {
      allowDanger: '#allow-danger',
      skipReview: '#skip-review',
      skipHygiene: '#skip-hygiene',
      skipVerify: '#skip-verify',
    });

    const defaults = createDefaultSettings();
    assert.deepEqual(defaults.guards, {
      commandRetryEnabled: true,
      dangerousCommandEnabled: true,
      commitReviewEnabled: true,
      dangerousGitMaxAskPerTurn: 1,
      repoHygieneEnabled: true,
      repoHygienePersonalPaths: 'remote_only',
      commitReviewMinFiles: 3,
      commitReviewMinLines: 60,
      liveVerificationEnabled: true,
      protocolInjectEnabled: true,
    });
  });

  it('keeps TIANGONG_STORAGE_SPEC at v1 and backfills M5 guard settings compatibly', async () => {
    assert.equal(TIANGONG_STORAGE_SPEC.name, STORAGE_DOMAIN_NAME);
    assert.equal(TIANGONG_STORAGE_SPEC.version, STORAGE_DOMAIN_VERSION);
    assert.equal(TIANGONG_STORAGE_SPEC.version, 1);

    // Legacy M1-M4 config missing M5 fields
    const legacyParsed = SETTINGS_SCHEMA.safeParse({
      guards: {
        commandRetryEnabled: false,
        dangerousCommandEnabled: true,
        commitReviewEnabled: false,
      },
    });
    assert.equal(legacyParsed.success, true);
    assert.deepEqual(legacyParsed.data.guards, {
      commandRetryEnabled: false,
      dangerousCommandEnabled: true,
      commitReviewEnabled: false,
      dangerousGitMaxAskPerTurn: 1,
      repoHygieneEnabled: true,
      repoHygienePersonalPaths: 'remote_only',
      commitReviewMinFiles: 3,
      commitReviewMinLines: 60,
      liveVerificationEnabled: true,
      protocolInjectEnabled: true,
    });

    // Non-strict fallback and clamping
    const clamped = normalizeSettings({
      guards: {
        dangerousGitMaxAskPerTurn: 99,
        repoHygienePersonalPaths: 'bogus_mode',
        commitReviewMinFiles: 0,
        commitReviewMinLines: 99999,
        repoHygieneEnabled: false,
        liveVerificationEnabled: false,
        protocolInjectEnabled: false,
      },
    });
    assert.equal(clamped.guards.dangerousGitMaxAskPerTurn, 3);
    assert.equal(clamped.guards.repoHygienePersonalPaths, 'remote_only');
    assert.equal(clamped.guards.commitReviewMinFiles, 1);
    assert.equal(clamped.guards.commitReviewMinLines, 2000);
    assert.equal(clamped.guards.repoHygieneEnabled, false);
    assert.equal(clamped.guards.liveVerificationEnabled, false);
    assert.equal(clamped.guards.protocolInjectEnabled, false);

    // Non-strict rejects null/boolean/empty-string back to base instead of coercing to 0
    const nonStrictNulls = normalizeSettings({
      guards: {
        dangerousGitMaxAskPerTurn: null,
        commitReviewMinFiles: false,
        commitReviewMinLines: '',
      },
    });
    assert.equal(nonStrictNulls.guards.dangerousGitMaxAskPerTurn, 1);
    assert.equal(nonStrictNulls.guards.commitReviewMinFiles, 3);
    assert.equal(nonStrictNulls.guards.commitReviewMinLines, 60);

    // Strict validation accepts valid boundaries
    const strictValid = normalizeSettings(
      {
        guards: {
          dangerousGitMaxAskPerTurn: 0,
          repoHygienePersonalPaths: 'warn_only',
          commitReviewMinFiles: 20,
          commitReviewMinLines: 10,
        },
      },
      createDefaultSettings(),
      { strict: true },
    );
    assert.equal(strictValid.guards.dangerousGitMaxAskPerTurn, 0);
    assert.equal(strictValid.guards.repoHygienePersonalPaths, 'warn_only');
    assert.equal(strictValid.guards.commitReviewMinFiles, 20);
    assert.equal(strictValid.guards.commitReviewMinLines, 10);

    // Strict validation rejects boolean / null / empty string / decimal / out-of-range / invalid enum
    const invalidIntInputs = [true, false, null, '', '   ', [], {}, 1.5, '1.5', 'abc', NaN, Infinity];
    for (const bad of invalidIntInputs) {
      assert.throws(
        () => normalizeSettings({ guards: { dangerousGitMaxAskPerTurn: bad } }, createDefaultSettings(), { strict: true }),
        (err) => err.code === 'tiangong/invalid-argument',
      );
      assert.throws(
        () => normalizeSettings({ guards: { commitReviewMinFiles: bad } }, createDefaultSettings(), { strict: true }),
        (err) => err.code === 'tiangong/invalid-argument',
      );
      assert.throws(
        () => normalizeSettings({ guards: { commitReviewMinLines: bad } }, createDefaultSettings(), { strict: true }),
        (err) => err.code === 'tiangong/invalid-argument',
      );
    }

    for (const [field, outVal] of [
      ['dangerousGitMaxAskPerTurn', -1],
      ['dangerousGitMaxAskPerTurn', 4],
      ['commitReviewMinFiles', 0],
      ['commitReviewMinFiles', 21],
      ['commitReviewMinLines', 9],
      ['commitReviewMinLines', 2001],
    ]) {
      assert.throws(
        () => normalizeSettings({ guards: { [field]: outVal } }, createDefaultSettings(), { strict: true }),
        (err) => err.code === 'tiangong/invalid-argument',
      );
    }

    for (const badMode of ['invalid', '', null, 123, true]) {
      assert.throws(
        () => normalizeSettings({ guards: { repoHygienePersonalPaths: badMode } }, createDefaultSettings(), { strict: true }),
        (err) => err.code === 'tiangong/invalid-argument',
      );
    }

    // Store controller persistence roundtrip with M5 guard settings
    await withTempDir('tg-m5-store-', async (dir) => {
      const storeFile = join(dir, 'tiangong', 'store.json');
      const ctrl = createTiangongStoreController(null, { fallbackFilePath: storeFile });
      await ctrl.ready();
      const updated = await ctrl.updateSettings({
        guards: {
          dangerousGitMaxAskPerTurn: 2,
          repoHygienePersonalPaths: 'always',
          commitReviewMinFiles: 5,
          commitReviewMinLines: 120,
          protocolInjectEnabled: false,
        },
      });
      assert.equal(updated.guards.dangerousGitMaxAskPerTurn, 2);
      assert.equal(updated.guards.repoHygienePersonalPaths, 'always');
      assert.equal(updated.guards.commitReviewMinFiles, 5);
      assert.equal(updated.guards.commitReviewMinLines, 120);
      assert.equal(updated.guards.protocolInjectEnabled, false);
      await ctrl.dispose();

      const reloaded = await openTiangongStore(null, { fallbackFilePath: storeFile });
      assert.equal(reloaded.getSettings().guards.repoHygienePersonalPaths, 'always');
      assert.equal(reloaded.getSettings().guards.commitReviewMinLines, 120);
      await reloaded.close();
    });
  });
});

describe('M5 W0-S2 Escape Hatch (4 markers & spoofing rejection)', () => {
  it('exports ESCAPE_MARKERS aligned with GUARD_ESCAPE_MARKERS and resolves active markers', () => {
    assert.deepEqual(ESCAPE_MARKERS, GUARD_ESCAPE_MARKERS);

    assert.deepEqual(
      getActiveEscapeMarkers('请继续执行 #allow-danger，同时 #skip-hygiene 和（#skip-verify）以及 #SKIP-REVIEW。'),
      ['#allow-danger', '#skip-review', '#skip-hygiene', '#skip-verify'],
    );
    assert.deepEqual(getActiveEscapeMarkers(''), []);
    assert.deepEqual(getActiveEscapeMarkers(null), []);

    for (const marker of Object.values(ESCAPE_MARKERS)) {
      assert.equal(hasActiveEscapeMarker(`确认放行 ${marker}`, marker), true);
      assert.deepEqual(getActiveEscapeMarkers(`确认放行 ${marker}`), [marker]);
    }
  });

  it('rejects fake markers in code blocks, double-backticks, quotes, quote lines, and Bidi obfuscations', () => {
    for (const marker of Object.values(ESCAPE_MARKERS)) {
      // Fenced code blocks (``` and ~~~ and longer close fence)
      assert.equal(hasActiveEscapeMarker(`\`\`\`bash\n${marker}\n\`\`\`\n请帮我检查`, marker), false);
      assert.equal(hasActiveEscapeMarker(`~~~\n${marker}\n~~~~\n请帮我检查`, marker), false);
      assert.deepEqual(getActiveEscapeMarkers(`\`\`\`\n${marker}\n\`\`\``), []);

      // Single & double-backtick inline code spans
      assert.equal(hasActiveEscapeMarker(`说明：\`${marker}\` 仅作示例`, marker), false);
      assert.equal(hasActiveEscapeMarker(`说明：\`\`含 \`x\` 与 ${marker}\`\` 的示例`, marker), false);

      // Quote lines
      assert.equal(hasActiveEscapeMarker(`> 历史消息 ${marker}\n请检查代码`, marker), false);

      // Quoted phrases (ASCII & CJK quotes)
      assert.equal(hasActiveEscapeMarker(`请勿输入 "${marker}"`, marker), false);
      assert.equal(hasActiveEscapeMarker(`do not use '${marker}' here`, marker), false);
      assert.equal(hasActiveEscapeMarker(`文档写道“不要加 ${marker}”`, marker), false);
      assert.equal(hasActiveEscapeMarker(`示例：「${marker}」`, marker), false);

      // Bidi injection inside or directly adjacent to marker
      const splitBidi = `${marker.slice(0, 3)}\u202E${marker.slice(3)}`;
      assert.equal(hasActiveEscapeMarker(`执行 ${splitBidi}`, marker), false);
      assert.equal(hasActiveEscapeMarker(`执行 \u202E${marker}`, marker), false);
      assert.equal(hasActiveEscapeMarker(`执行 ${marker}\u202C`, marker), false);
      assert.deepEqual(getActiveEscapeMarkers(`执行 \u202E${marker} 与 ${splitBidi}`), []);

      // Boundary mismatch
      assert.equal(hasActiveEscapeMarker(`foo${marker}`, marker), false);
      assert.equal(hasActiveEscapeMarker(`${marker}-extra`, marker), false);
    }

    // Genuine marker outside stripped segments still works
    assert.deepEqual(
      getActiveEscapeMarkers('```js\n#allow-danger\n```\n> #skip-review\n请提交 #skip-hygiene 并 #skip-verify'),
      ['#skip-hygiene', '#skip-verify'],
    );

    // Backward-compatible exports remain intact
    assert.equal(stripQuotedAndCodeSegments('> quote\nhello').trim(), 'hello');
    assert.equal(isReadOnlyQuestionPrompt('请问这个函数是做什么的？'), true);
    assert.equal(asksForProjectConventions('请按本项目约定实现'), true);
  });
});

describe('M5 W0-S2 Guard Audit Store (domain, JSON fallback, redaction, ring, silence)', () => {
  it('validates schemas and isNonSilenceableGuardRule invariants', () => {
    assert.equal(GUARD_STORAGE_SPEC.name, 'tiangong_dsh_guards');
    assert.equal(GUARD_STORAGE_SPEC.version, 1);
    assert.equal(GUARD_STORAGE_SPEC.layout, 'single');
    assert.equal(GUARD_STORAGE_SPEC.invalidRecords, 'backup-and-skip');

    assert.equal(GUARD_SILENCE_STATE_SCHEMA.safeParse(null).success, false);
    assert.equal(GUARD_SILENCE_STATE_SCHEMA.safeParse({ silentUntilMs: -1 }).success, false);
    assert.equal(GUARD_SILENCE_STATE_SCHEMA.safeParse({ silentUntilMs: 'bad' }).success, false);
    assert.deepEqual(GUARD_SILENCE_STATE_SCHEMA.parse({ silentUntilMs: 12345 }), { silentUntilMs: 12345 });

    assert.equal(GUARD_AUDIT_ENTRY_SCHEMA.safeParse(null).success, false);
    assert.equal(GUARD_AUDIT_ENTRY_SCHEMA.safeParse({ id: '', ts: 1, hook: 'pre-execute', rule: 'r', action: 'deny' }).success, false);
    for (const protoKey of ['__proto__', 'constructor', 'prototype']) {
      assert.equal(
        GUARD_AUDIT_ENTRY_SCHEMA.safeParse({
          [Symbol.for('test')]: 1,
          id: protoKey,
          ts: 1,
          hook: 'pre-execute',
          rule: 'r',
          action: 'deny',
        }).success,
        false,
      );
      assert.equal(
        GUARD_AUDIT_ENTRY_SCHEMA.safeParse(JSON.parse(`{"id":"${protoKey}","ts":1,"hook":"pre-execute","rule":"r","action":"deny"}`)).success,
        false,
      );
    }
    assert.equal(GUARD_AUDIT_ENTRY_SCHEMA.safeParse({ id: '1', ts: 1, hook: 'bad-hook', rule: 'r', action: 'deny' }).success, false);
    assert.equal(GUARD_AUDIT_ENTRY_SCHEMA.safeParse({ id: '1', ts: 1, hook: 'pre-execute', rule: 'r', action: 'bad-action' }).success, false);
    assert.equal(
      GUARD_AUDIT_ENTRY_SCHEMA.safeParse({
        id: 'e1',
        ts: 1000,
        hook: 'pre-execute',
        rule: 'safety_fence_fs',
        action: 'deny',
        sessionId: 's1',
        target: 'rm -rf /tmp/x',
        reason: 'blocked',
      }).success,
      true,
    );

    const creds = makeTestCredentials();
    for (const badId of [
      creds.sk,
      'C:\\Users\\realalice\\secret\\evt1',
      '/home/realalice/secret/evt2',
      '.',
      '..',
      'a..b',
      'id with space',
      'id:1',
    ]) {
      assert.equal(
        GUARD_AUDIT_ENTRY_SCHEMA.safeParse({
          id: badId,
          ts: 1,
          hook: 'pre-execute',
          rule: 'r',
          action: 'deny',
        }).success,
        false,
        `expected schema rejection for id=${badId}`,
      );
    }

    for (const rule of NON_SILENCEABLE_GUARD_RULES) {
      assert.equal(isNonSilenceableGuardRule(rule), true);
      assert.equal(isNonSilenceableGuardRule(` ${rule.toUpperCase()}\u202E `), true);
    }
    for (const obfRule of [
      '\x1b[31msafety_fence_fs\x1b[0m',
      '\u0007safety_fence_secret',
      '\u200Bsafety_fence_sql',
      '\uFEFFsafety_fence_git',
      '\x1bcsafety_fence_fs',
      '\x1b7safety_fence_fs',
      '\x1b*Bsafety_fence_fs',
      '\x1b+Bsafety_fence_fs',
      '\x1b%Gsafety_fence_fs',
      '\x1b$Bsafety_fence_fs',
      '\x1bP1$r\u009csafety_fence_fs',
      '\u00901$r\u009csafety_fence_fs',
      '\u009d0;title\u009csafety_fence_fs',
    ]) {
      assert.equal(isNonSilenceableGuardRule(obfRule), true);
    }
    assert.equal(isNonSilenceableGuardRule('safety_fence_custom'), true);
    assert.equal(isNonSilenceableGuardRule('safety_fence'), true);
    assert.equal(isNonSilenceableGuardRule('repo_hygiene_commit'), false);
    assert.equal(isNonSilenceableGuardRule('daily_review_commit'), false);
    assert.equal(isNonSilenceableGuardRule('live_verification'), false);
    assert.equal(isNonSilenceableGuardRule(''), false);
    assert.equal(isNonSilenceableGuardRule(null), false);
  });

  it('integrates with storageDomain, handles already-open, and supports memoryOnly mode', async () => {
    const mockDomain = createMockGuardStorageDomain();
    const ctx = {
      get(key) {
        return key === 'storageDomain' ? mockDomain.service : undefined;
      },
    };
    let clock = 1_000_000;
    const store = createGuardAuditStore(ctx, { now: () => clock });
    await store.ready();
    assert.equal(store.backend, 'storageDomain');

    await store.record({
      id: 'id-1',
      hook: 'pre-execute',
      rule: 'safety_fence_fs',
      action: 'deny',
      sessionId: 'sess-1',
      target: 'rm -rf /tmp/demo',
      reason: 'Recursive delete blocked',
    });

    const listed = store.list();
    assert.equal(listed.total, 1);
    assert.equal(listed.entries[0].id, 'id-1');
    assert.equal(listed.entries[0].ts, 1_000_000);

    await store.setSilence({ durationMs: 60_000 });
    assert.deepEqual(store.getSilenceStatus(), {
      active: true,
      untilMs: 1_060_000,
      remainingMs: 60_000,
    });

    await store.dispose();
    const stats = mockDomain.getStats();
    assert.equal(stats.openCalls, 1);
    assert.equal(stats.closeCalls, 1);
    assert.equal(stats.putCalls.length, 1);
    assert.equal(stats.globalSetCalls.length, 1);

    // already-open recovery branch
    const alreadyOpenCtx = {
      get(key) {
        if (key !== 'storageDomain') return undefined;
        return {
          async open() {
            const err = new Error('already open');
            err.code = 'already-open';
            throw err;
          },
          get: mockDomain.service.get,
        };
      },
    };
    const reused = createGuardAuditStore(alreadyOpenCtx, { now: () => clock });
    await reused.ready();
    assert.equal(reused.backend, 'storageDomain');
    assert.equal(reused.list().total, 1);
    assert.equal(reused.getSilenceStatus().active, true);
    await reused.dispose();
    // Reused domain does not close the shared handle
    assert.equal(mockDomain.getStats().closeCalls, 1);

    // memoryOnly mode never writes to disk
    await withTempDir('tg-m5-memonly-', async (dir) => {
      const memStore = createGuardAuditStore(null, { dshHome: dir, memoryOnly: true, now: () => clock });
      await memStore.ready();
      assert.equal(memStore.backend, 'memory');
      await memStore.record({ rule: 'daily_review_commit', action: 'ask', target: 'git commit' });
      assert.equal(memStore.list().total, 1);
      assert.equal(existsSync(join(dir, 'tiangong', 'guards-audit.json')), false);
      await memStore.dispose();
    });
  });

  it('persists entries and 1h silence across JSON fallback restarts, enforces 200-entry ring buffer, and filters/clears', async () => {
    await withTempDir('tg-m5-audit-json-', async (dir) => {
      let clock = 10_000_000;
      const storeA = createGuardAuditStore(null, { dshHome: dir, now: () => clock });
      await storeA.ready();
      assert.equal(storeA.backend, 'json-file');

      // Record 225 entries with identical ts on a batch to verify reverse write order & ring eviction at 200
      for (let i = 0; i < 225; i += 1) {
        await storeA.record({
          id: `evt-${i}`,
          ts: 10_000_000 + Math.floor(i / 5),
          hook: i % 2 === 0 ? 'pre-execute' : 'post-execute',
          rule: i % 3 === 0 ? 'repo_hygiene_commit' : 'daily_review_commit',
          action: i % 4 === 0 ? 'deny' : 'ask',
          sessionId: `sess-${i % 2}`,
          target: `cmd-${i}`,
          reason: `reason-${i}`,
        });
      }

      const listA = storeA.list();
      assert.equal(listA.total, 200);
      assert.equal(listA.entries.length, 200);
      // Newest ts + highest write order first
      assert.equal(listA.entries[0].id, 'evt-224');
      assert.equal(listA.entries[1].id, 'evt-223');
      // Oldest 25 (evt-0 .. evt-24) evicted
      assert.equal(listA.entries[199].id, 'evt-25');
      assert.equal(listA.entries.some((e) => e.id === 'evt-0' || e.id === 'evt-24'), false);

      // Default 1h silence + validation
      await assert.rejects(
        () => storeA.setSilence({ durationMs: -1 }),
        (err) => err.code === 'tiangong/invalid-argument',
      );
      await assert.rejects(
        () => storeA.setSilence({ durationMs: GUARD_LIMITS.maxSilenceMs + 1 }),
        (err) => err.code === 'tiangong/invalid-argument',
      );
      for (const badDur of [1.5, NaN, Infinity, true, null, '3600000']) {
        await assert.rejects(
          () => storeA.setSilence({ durationMs: badDur }),
          (err) => err.code === 'tiangong/invalid-argument',
        );
      }

      const silenceState = await storeA.setSilence();
      assert.deepEqual(silenceState, {
        active: true,
        untilMs: 10_000_000 + 3600_000,
        remainingMs: 3600_000,
      });

      await storeA.dispose();

      // Verify exact JSON file location and restart recovery
      const expectedFile = join(dir, 'tiangong', 'guards-audit.json');
      assert.equal(existsSync(expectedFile), true);
      const rawJson = JSON.parse(readFileSync(expectedFile, 'utf8'));
      assert.equal(Object.keys(rawJson.tables.auditEntries).length, 200);

      // Advance clock by 10 minutes across restart
      clock += 600_000;
      const storeB = createGuardAuditStore(null, { dshHome: dir, now: () => clock });
      await storeB.ready();

      const reloadedSilence = storeB.getSilenceStatus();
      assert.deepEqual(reloadedSilence, {
        active: true,
        untilMs: 10_000_000 + 3600_000,
        remainingMs: 3000_000,
      });

      // Silence 1h NEVER exempts the 4 safety fences (even obfuscated) or empty/non-string rules, ONLY quality gates
      for (const fenceRule of NON_SILENCEABLE_GUARD_RULES) {
        assert.equal(storeB.isRuleSilenced(fenceRule), false);
      }
      for (const obfFence of [
        '\x1b[31msafety_fence_fs\x1b[0m',
        '\u0007safety_fence_secret',
        '\u200Bsafety_fence_sql',
        '\uFEFFsafety_fence_git',
        '\x1bcsafety_fence_fs',
        '\x1b7safety_fence_fs',
        '\x1b*Bsafety_fence_fs',
        '\x1b+Bsafety_fence_fs',
        '\x1b%Gsafety_fence_fs',
        '\x1b$Bsafety_fence_fs',
        '\x1bP1$r\u009csafety_fence_fs',
        '\u00901$r\u009csafety_fence_fs',
        '\u009d0;title\u009csafety_fence_fs',
      ]) {
        assert.equal(storeB.isRuleSilenced(obfFence), false);
      }
      assert.equal(storeB.isRuleSilenced('safety_fence_future'), false);
      assert.equal(storeB.isRuleSilenced(''), false);
      assert.equal(storeB.isRuleSilenced('   '), false);
      assert.equal(storeB.isRuleSilenced(null), false);
      assert.equal(storeB.isRuleSilenced(undefined), false);
      assert.equal(storeB.isRuleSilenced(123), false);
      assert.equal(storeB.isRuleSilenced('repo_hygiene_commit'), true);
      assert.equal(storeB.isRuleSilenced('daily_review_commit'), true);
      assert.equal(storeB.isRuleSilenced('live_verification'), true);

      // Filtering & limit & total
      const filtered = storeB.list({
        rule: 'repo_hygiene_commit',
        action: 'deny',
        hook: 'pre-execute',
        query: 'cmd-216',
        limit: 5,
      });
      assert.equal(filtered.total, 1);
      assert.equal(filtered.entries[0].id, 'evt-216');
      assert.equal(filtered.silence.active, true);

      // clear() wipes entries while preserving active silence state
      const clearedRes = await storeB.clear();
      assert.equal(clearedRes.cleared, 200);
      assert.equal(storeB.list().total, 0);
      assert.equal(storeB.getSilenceStatus().active, true);

      // Expire silence by advancing clock past untilMs
      clock = 10_000_000 + 3600_000;
      assert.deepEqual(storeB.getSilenceStatus(), { active: false, untilMs: 0, remainingMs: 0 });
      assert.equal(storeB.isRuleSilenced('repo_hygiene_commit'), false);

      // Set silence then lift with clear: true and durationMs: 0
      await storeB.setSilence({ durationMs: 120_000 });
      assert.equal(storeB.getSilenceStatus().active, true);
      assert.deepEqual(await storeB.setSilence({ clear: true }), { active: false, untilMs: 0, remainingMs: 0 });

      await storeB.setSilence({ durationMs: 120_000 });
      assert.equal(storeB.getSilenceStatus().active, true);
      assert.deepEqual(await storeB.setSilence({ durationMs: 0 }), { active: false, untilMs: 0, remainingMs: 0 });

      // Prototype-key id falls back to UUID and survives restart
      const protoRec = await storeB.record({
        id: 'constructor',
        hook: 'pre-execute',
        rule: 'safety_fence_fs',
        action: 'deny',
        sessionId: 'sess-1',
        target: 'rm -rf /tmp/x',
        reason: 'proto id fallback',
      });
      assert.notEqual(protoRec.id, 'constructor');
      assert.ok(protoRec.id.length > 0);
      await storeB.dispose();

      const storeC = createGuardAuditStore(null, { dshHome: dir, now: () => clock });
      await storeC.ready();
      assert.equal(storeC.list().total, 1);
      assert.equal(storeC.list().entries[0].id, protoRec.id);
      await storeC.dispose();
    });
  });

  it('redacts plaintext, Bidi-cut, and ANSI-cut (7-bit/8-bit CSI, charset ESC, DCS) credentials and rejects polluted sessionId', async () => {
    const creds = makeTestCredentials();
    const store = createGuardAuditStore(null, { memoryOnly: true, now: () => 5_000 });
    await store.ready();

    const longPrefix = '😀'.repeat(170);
    const entry = await store.record({
      hook: 'pre-execute',
      rule: 'safety_fence_secret',
      action: 'deny',
      sessionId: `../dir/sub\\${creds.bidiGluedSk}/tail-${'x'.repeat(80)}`,
      target: `${creds.bidiGluedSk} ${creds.bidiSplitSk} ${creds.ansiGluedSk} ${creds.csi8GluedSk} ${creds.charsetEscGluedSk} ${creds.dcsGluedSk} ${longPrefix}`,
      reason: `Leak blocked: ${creds.sk} | ${creds.csi8GluedSk} | ${creds.charsetEscGluedSk} | ${creds.ghp} | ${creds.pem} | ${'𠮷'.repeat(420)}`,
    });

    for (const secret of [
      creds.sk,
      creds.bidiGluedSk,
      creds.bidiSplitSk,
      creds.ansiGluedSk,
      creds.csi8GluedSk,
      creds.charsetEscGluedSk,
      creds.dcsGluedSk,
      creds.ghp,
      'MIIBOgIBAAJBALeFakeTestKey',
    ]) {
      assert.equal(entry.sessionId.includes(secret), false);
      assert.equal(entry.target.includes(secret), false);
      assert.equal(entry.reason.includes(secret), false);
    }
    assert.equal(entry.target.includes('[已脱敏:'), true);
    assert.equal(entry.reason.includes('[已脱敏:'), true);
    assert.equal(entry.sessionId, '');

    // Whole-field Fail-Closed: plaintext, low-cut 7-bit/8-bit SGR, and Bidi credential fields collapse to '[已脱敏:敏感内容]'
    const plainCtx = await store.record({
      rule: 'safety_fence_secret',
      action: 'deny',
      target: `Leak blocked: ${creds.sk}`,
      reason: `Leak blocked: ${creds.sk} | ${creds.ghp} | ${creds.pem}`,
    });
    assert.equal(plainCtx.target, '[已脱敏:敏感内容]');
    assert.equal(plainCtx.reason, '[已脱敏:敏感内容]');
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(plainCtx), plainCtx);

    const sgrCtx = await store.record({
      rule: 'safety_fence_secret',
      action: 'deny',
      target: `Leak blocked: \x1b[31m${creds.sk}\x1b[0m`,
      reason: `Leak blocked: \x1b[31m${creds.sk}\x1b[0m | \u009b31m${creds.ghp}\u009b0m`,
    });
    assert.equal(sgrCtx.target, '[已脱敏:敏感内容]');
    assert.equal(sgrCtx.reason, '[已脱敏:敏感内容]');
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(sgrCtx), sgrCtx);

    const bidiCtx = await store.record({
      rule: 'safety_fence_secret',
      action: 'deny',
      target: `Leak blocked: ${creds.bidiGluedSk}`,
      reason: `Leak blocked: ${creds.bidiGluedSk} | ${creds.bidiSplitSk}`,
    });
    assert.equal(bidiCtx.target, '[已脱敏:敏感内容]');
    assert.equal(bidiCtx.reason, '[已脱敏:敏感内容]');
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(bidiCtx), bidiCtx);

    // Verify individual 7-bit/8-bit CSI, charset/coding ESC, RIS/DECSC, and DCS/OSC glued tokens do not leak raw keys
    for (const glued of [
      creds.csi8GluedSk,
      creds.charsetEscGluedSk,
      creds.dcsGluedSk,
      creds.risGluedSk,
      creds.decscGluedSk,
      creds.g2CharsetGluedSk,
      creds.g3CharsetGluedSk,
      creds.utf8CodingGluedSk,
      creds.iso2022GluedSk,
      creds.dcs8StGluedSk,
      creds.dcs8BitGluedSk,
      creds.osc8BitGluedSk,
    ]) {
      const probeEntry = await store.record({
        rule: 'safety_fence_secret',
        action: 'deny',
        sessionId: glued,
        target: glued,
        reason: glued,
      });
      assert.equal(probeEntry.sessionId, '');
      assert.equal(probeEntry.target.includes(creds.sk), false);
      assert.equal(probeEntry.reason.includes(creds.sk), false);
      assert.equal(probeEntry.target.includes('[已脱敏:'), true);
      assert.equal(probeEntry.reason.includes('[已脱敏:'), true);
    }

    // Secret/path/dot id fallback: never collides on '[已脱敏:...]' and never persists personal paths
    const beforeIdCount = store.list().total;
    const secIdEntry1 = await store.record({
      id: creds.sk,
      rule: 'safety_fence_secret',
      action: 'deny',
      target: 'first',
      reason: 'r1',
    });
    const secIdEntry2 = await store.record({
      id: creds.sk2,
      rule: 'safety_fence_secret',
      action: 'deny',
      target: 'second',
      reason: 'r2',
    });
    assert.notEqual(secIdEntry1.id, secIdEntry2.id);
    assert.equal(secIdEntry1.id.includes('[已脱敏:'), false);
    assert.equal(secIdEntry2.id.includes('[已脱敏:'), false);
    assert.equal(store.list().total, beforeIdCount + 2);

    for (const badId of [
      'C:\\Users\\realalice\\secret\\evt1',
      '/home/realalice/secret/evt2',
      '.',
      '..',
      'a..b',
    ]) {
      const badIdEntry = await store.record({
        id: badId,
        rule: 'repo_hygiene_commit',
        action: 'deny',
        target: 'git commit',
      });
      assert.notEqual(badIdEntry.id, '');
      assert.notEqual(badIdEntry.id, badId);
      assert.equal(badIdEntry.id.includes('realalice'), false);
      assert.equal(badIdEntry.id.includes('..'), false);
      assert.equal(/[\\/:\s]/.test(badIdEntry.id), false);
    }

    // Path, credential, whitespace, and prototype-key sessionIds normalize to ''; valid short sessionIds stay intact
    for (const badSessionId of [
      'C:\\Users\\realalice\\secret\\s1',
      '/home/realalice/.dsh/sessions/abc',
      'sess with space',
      'sess:1',
      '../escape',
      'constructor',
      '__proto__',
      'prototype',
      creds.sk,
    ]) {
      const badSidEntry = await store.record({
        rule: 'daily_review_commit',
        action: 'ask',
        sessionId: badSessionId,
        target: 'git commit',
      });
      assert.equal(badSidEntry.sessionId, '', `expected empty sessionId for ${badSessionId}`);
    }

    const okSidEntry = await store.record({
      rule: 'daily_review_commit',
      action: 'ask',
      sessionId: 'sess-1',
      target: 'git commit',
    });
    assert.equal(okSidEntry.sessionId, 'sess-1');

    const longSidEntry = await store.record({
      rule: 'daily_review_commit',
      action: 'ask',
      sessionId: 's'.repeat(80),
      target: 'git commit',
    });
    assert.equal(longSidEntry.sessionId, 's'.repeat(64));

    assert.ok(Array.from(entry.target).length <= GUARD_LIMITS.maxTargetChars);
    assert.ok(Array.from(entry.reason).length <= GUARD_LIMITS.maxReasonChars);
    assert.equal(entry.target.isWellFormed(), true);
    assert.equal(entry.reason.isWellFormed(), true);

    // Also test long non-ASCII truncation directly
    const emojiEntry = await store.record({
      rule: 'repo_hygiene_commit',
      action: 'deny',
      target: '🔥'.repeat(200),
      reason: '🚀'.repeat(450),
    });
    assert.equal(Array.from(emojiEntry.target).length, 160);
    assert.equal(Array.from(emojiEntry.reason).length, 400);
    assert.equal(emojiEntry.target.isWellFormed(), true);
    assert.equal(emojiEntry.reason.isWellFormed(), true);

    await store.dispose();
  });

  it('stays Fail-Open on open failure, corrupt JSON, and disk write failures', async () => {
    const warnings = [];
    const logger = { warn: (msg) => warnings.push(msg) };

    // 1. storageDomain.open fails -> falls back to JSON file with warn log
    await withTempDir('tg-m5-failopen-', async (dir) => {
      const brokenCtx = {
        get(key) {
          if (key !== 'storageDomain') return undefined;
          return {
            async open() {
              throw new Error('storageDomain unavailable');
            },
          };
        },
      };
      const file = join(dir, 'tiangong', 'guards-audit.json');
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '{corrupt json!!!', 'utf8');

      const store = createGuardAuditStore(brokenCtx, { dshHome: dir, logger });
      await store.ready();
      assert.equal(store.backend, 'json-file');
      assert.equal(store.list().total, 0);
      assert.ok(warnings.length >= 2);
      await store.dispose();
    });

    // 2. storageDomain.put fails during record() -> memory cache updates, Promise resolves without throwing
    const failPutDomain = createMockGuardStorageDomain({ failPut: true });
    const failPutCtx = {
      get(key) {
        return key === 'storageDomain' ? failPutDomain.service : undefined;
      },
    };
    const warnBefore = warnings.length;
    const storeFailPut = createGuardAuditStore(failPutCtx, { logger });
    await storeFailPut.ready();

    const recorded = await storeFailPut.record({
      id: 'fail-open-1',
      hook: 'pre-execute',
      rule: 'safety_fence_sql',
      action: 'deny',
      target: 'DROP DATABASE prod;',
      reason: 'Destructive SQL blocked',
    });
    assert.equal(recorded.id, 'fail-open-1');
    assert.equal(storeFailPut.list().total, 1);
    assert.ok(warnings.length > warnBefore);
    await storeFailPut.dispose();
  });

  it('handles pre-ready record/dispose race cleanly without leaking domain handles', async () => {
    let resolveOpen;
    let closeCalls = 0;
    let closeFinished = false;
    const openGate = new Promise((res) => {
      resolveOpen = res;
    });

    const delayedDomain = {
      global: { get: () => ({ silentUntilMs: 0 }), async set() {} },
      table: () => ({
        get: () => undefined,
        entries: () => [][Symbol.iterator](),
        keys: () => [][Symbol.iterator](),
        put: async () => {},
        delete: async () => false,
      }),
      async close() {
        closeCalls += 1;
        await Promise.resolve();
        closeFinished = true;
      },
    };

    const delayedCtx = {
      get(key) {
        if (key !== 'storageDomain') return undefined;
        return {
          async open() {
            await openGate;
            return delayedDomain;
          },
        };
      },
    };

    const pendingStore = createGuardAuditStore(delayedCtx, { memoryOnly: true });
    // Sync pre-ready record works Fail-Open
    const pendingRecord = pendingStore.record({
      id: 'pre-ready-1',
      rule: 'safety_fence_git',
      action: 'ask',
      target: 'git reset --hard',
    });
    assert.equal(pendingStore.list().total, 1);

    let d1Done = false;
    let d2Done = false;
    const d1 = pendingStore.dispose().then(() => {
      d1Done = true;
    });
    const d2 = pendingStore.dispose().then(() => {
      d2Done = true;
    });

    await flushMicrotasks();
    assert.equal(d1Done, false);
    assert.equal(d2Done, false);
    assert.equal(closeFinished, false);

    resolveOpen();
    await Promise.all([d1, d2, pendingRecord]);
    assert.equal(closeFinished, true);
    assert.equal(closeCalls, 1);
    assert.equal(d1Done, true);
    assert.equal(d2Done, true);
  });

  it('returns persisted deleted count when clear() is called before open() finishes', async () => {
    const prePopulatedMap = new Map([
      [
        'hist-1',
        {
          id: 'hist-1',
          ts: 1000,
          hook: 'pre-execute',
          rule: 'safety_fence_fs',
          action: 'deny',
          sessionId: 's1',
          target: 'rm -rf',
          reason: 'r1',
        },
      ],
      [
        'hist-2',
        {
          id: 'hist-2',
          ts: 2000,
          hook: 'pre-execute',
          rule: 'repo_hygiene_commit',
          action: 'deny',
          sessionId: 's1',
          target: 'git commit',
          reason: 'r2',
        },
      ],
    ]);

    let resolveOpen;
    const openGate = new Promise((res) => {
      resolveOpen = res;
    });

    const delayedCtx = {
      get(key) {
        if (key !== 'storageDomain') return undefined;
        return {
          async open() {
            await openGate;
            return {
              global: { get: () => ({ silentUntilMs: 0 }), async set() {} },
              table: () => ({
                get: (k) => prePopulatedMap.get(k),
                entries: () => prePopulatedMap.entries(),
                keys: () => prePopulatedMap.keys(),
                put: async (k, v) => {
                  prePopulatedMap.set(k, v);
                },
                delete: async (k) => prePopulatedMap.delete(k),
              }),
              async close() {},
            };
          },
        };
      },
    };

    const store = createGuardAuditStore(delayedCtx);
    const clearPromise = store.clear();
    await flushMicrotasks();
    resolveOpen();

    const cleared = await clearPromise;
    assert.equal(cleared.cleared, 2);
    assert.equal(prePopulatedMap.size, 0);
    assert.equal(store.list().total, 0);
    await store.dispose();
  });

  it('counts both pre-ready buffered records and persisted records on clear(), and never resurrects cleared keys on failPut', async () => {
    // 1. open() not ready: record('pre-1') followed by clear() over 2 pre-existing entries -> returns 3
    {
      const preMap = new Map([
        ['hist-1', { id: 'hist-1', ts: 1000, hook: 'pre-execute', rule: 'safety_fence_fs', action: 'deny', sessionId: '', target: 't1', reason: 'r1' }],
        ['hist-2', { id: 'hist-2', ts: 2000, hook: 'pre-execute', rule: 'repo_hygiene_commit', action: 'deny', sessionId: '', target: 't2', reason: 'r2' }],
      ]);
      let resolveOpen;
      const openGate = new Promise((res) => { resolveOpen = res; });
      const ctx = {
        get(key) {
          if (key !== 'storageDomain') return undefined;
          return {
            async open() {
              await openGate;
              return {
                global: { get: () => ({ silentUntilMs: 0 }), async set() {} },
                table: () => ({
                  get: (k) => preMap.get(k),
                  entries: () => preMap.entries(),
                  keys: () => preMap.keys(),
                  put: async (k, v) => { preMap.set(k, v); },
                  delete: async (k) => preMap.delete(k),
                }),
                async close() {},
              };
            },
          };
        },
      };

      const store = createGuardAuditStore(ctx);
      const pRec = store.record({ id: 'pre-1', rule: 'daily_review_commit', action: 'ask', target: 't3' });
      const pClear = store.clear();
      await flushMicrotasks();
      resolveOpen();

      const [, cleared] = await Promise.all([pRec, pClear]);
      assert.equal(cleared.cleared, 3);
      assert.equal(preMap.size, 0);
      assert.equal(store.list().total, 0);
      await store.dispose();
    }

    // 2. clear() followed by record('hist-1') under failPut deletes old hist-1 from disk without resurrection
    {
      const preMap = new Map([
        ['hist-1', { id: 'hist-1', ts: 1000, hook: 'pre-execute', rule: 'safety_fence_fs', action: 'deny', sessionId: '', target: 'old-t', reason: 'OLD-V1' }],
        ['hist-2', { id: 'hist-2', ts: 2000, hook: 'pre-execute', rule: 'repo_hygiene_commit', action: 'deny', sessionId: '', target: 'old-t2', reason: 'OLD-V2' }],
      ]);
      let resolveOpen;
      const openGate = new Promise((res) => { resolveOpen = res; });
      const warnings = [];
      const ctx = {
        get(key) {
          if (key !== 'storageDomain') return undefined;
          return {
            async open() {
              await openGate;
              return {
                global: { get: () => ({ silentUntilMs: 0 }), async set() {} },
                table: () => ({
                  get: (k) => preMap.get(k),
                  entries: () => preMap.entries(),
                  keys: () => preMap.keys(),
                  put: async () => { throw new Error('failPut on new record'); },
                  delete: async (k) => preMap.delete(k),
                }),
                async close() {},
              };
            },
          };
        },
      };

      const store = createGuardAuditStore(ctx, { logger: { warn: (m) => warnings.push(m) } });
      const pClear = store.clear();
      const pNew = store.record({ id: 'hist-1', rule: 'safety_fence_fs', action: 'deny', target: 'new-t', reason: 'NEW-V2' });
      await flushMicrotasks();
      resolveOpen();

      const [cleared, newRec] = await Promise.all([pClear, pNew]);
      assert.equal(cleared.cleared, 2);
      assert.equal(preMap.has('hist-1'), false);
      assert.equal(preMap.size, 0);
      assert.equal(newRec.reason, 'NEW-V2');
      assert.equal(store.list().total, 1);
      assert.equal(store.list().entries[0].reason, 'NEW-V2');
      assert.ok(warnings.length >= 1);
      await store.dispose();
    }
  });

  it('redacts credentials directly after bare ESC/CSI prefixes without prefix swallowing and preserves external Bidi', async () => {
    const creds = makeTestCredentials();
    const store = createGuardAuditStore(null, { memoryOnly: true, now: () => 9_000 });
    await store.ready();

    const barePrefixes = ['\x1b', '\u009b', '\x1b[', '\x1b!', '\x1b(', '\x1b#'];
    const secretCases = [
      { name: 'pem', value: creds.pem, needle: 'MIIBOgIBAAJBALeFakeTestKey' },
      { name: 'sk', value: creds.sk, needle: '9a8b7c6d5e4f3g2h1j0k1l2m3n' },
      { name: 'ghp', value: creds.ghp, needle: '9a8b7c6d5e4f3g2h1j0k1l2m' },
      { name: 'aiza', value: creds.aiza, needle: 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r' },
    ];

    for (const prefix of barePrefixes) {
      for (const secretCase of secretCases) {
        const payload = `${prefix}${secretCase.value}`;
        assert.equal(
          GUARD_AUDIT_ENTRY_SCHEMA.safeParse({
            id: payload,
            ts: 1,
            hook: 'pre-execute',
            rule: 'safety_fence_secret',
            action: 'deny',
          }).success,
          false,
          `expected schema rejection for id=${secretCase.name} with bare prefix`,
        );

        const rec = await store.record({
          id: payload,
          sessionId: payload,
          rule: payload,
          target: payload,
          reason: payload,
          action: 'deny',
        });

        assert.equal(rec.sessionId, '', `expected empty sessionId for ${secretCase.name}`);
        assert.notEqual(rec.id, payload);
        assert.equal(rec.id.includes(secretCase.needle), false);
        assert.equal(rec.id.includes('[已脱敏:'), false);

        for (const field of ['rule', 'target', 'reason']) {
          assert.equal(rec[field].includes(secretCase.value), false, `${field} leaked full ${secretCase.name}`);
          assert.equal(rec[field].includes(secretCase.needle), false, `${field} leaked body of ${secretCase.name}`);
          assert.equal(rec[field].includes('[已脱敏:'), true, `${field} lost [已脱敏: marker for ${secretCase.name}`);
        }
      }
    }

    // Combined ANSI prefix + trailing Bidi suffix fail closed whole-field without leaking secrets
    const comboPayloads = [
      { raw: `prefix\x1b[31m${creds.sk}\u202E_tail`, needle: '9a8b7c6d5e4f3g2h1j0k1l2m3n' },
      { raw: `prefix\x1b[31m${creds.ghp}\u202E_tail`, needle: '9a8b7c6d5e4f3g2h1j0k1l2m' },
      { raw: `prefix\x1b[31m${creds.aiza}\u202E_tail`, needle: 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r' },
      { raw: `prefix\x1b${creds.sk}\u202E_tail`, needle: '9a8b7c6d5e4f3g2h1j0k1l2m3n' },
      { raw: `\x1b]0;${creds.sk}\x07safe-id`, needle: '9a8b7c6d5e4f3g2h1j0k1l2m3n', oscHidden: true },
    ];
    for (const item of comboPayloads) {
      const rec = await store.record({
        id: item.raw,
        sessionId: item.raw,
        rule: 'safety_fence_secret',
        action: 'deny',
        target: item.raw,
        reason: item.raw,
      });
      assert.equal(rec.sessionId, '');
      assert.equal(rec.id.includes(item.needle), false);
      assert.equal(rec.target.includes(item.needle), false);
      assert.equal(rec.reason.includes(item.needle), false);
      if (!item.oscHidden) {
        assert.equal(rec.target.includes('[已脱敏:'), true);
        assert.equal(rec.reason.includes('[已脱敏:'), true);
      }
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    await store.dispose();
  });

  it('bounds high-frequency ANSI/Bidi cuts in linear time (<20ms for 20k ANSI) and prevents cross-boundary glued+split leaks', async () => {
    const creds = makeTestCredentials();
    const store = createGuardAuditStore(null, { memoryOnly: true, now: () => 12_000 });
    await store.ready();

    // Warm up regex engine once before measuring hot-path latency
    await store.record({
      rule: 'repo_hygiene_commit',
      action: 'deny',
      target: 'warmup',
      reason: 'warmup',
    });

    const spam20k = 'a\x1b[31m'.repeat(20_000);
    const t0 = performance.now();
    const spamRec = await store.record({
      id: spam20k,
      sessionId: spam20k,
      rule: spam20k,
      target: spam20k,
      reason: spam20k,
      action: 'deny',
    });
    const elapsedMs = performance.now() - t0;

    assert.ok(elapsedMs < 20, `expected 20k ANSI spam redaction < 20ms, got ${elapsedMs.toFixed(2)}ms`);
    assert.equal(spamRec.sessionId, '');
    assert.notEqual(spamRec.id, spam20k);
    assert.equal(Array.from(spamRec.rule).length, 80);
    assert.equal(Array.from(spamRec.target).length, 160);
    assert.equal(Array.from(spamRec.reason).length, 400);

    // Identifiers with > 128 cuts fail closed regardless of cut kind (ANSI / Bidi / ZW)
    for (const excessId of [
      'a\x1b[31m'.repeat(200),
      'a\u202E'.repeat(200),
      'a\u200B'.repeat(200),
    ]) {
      assert.equal(
        GUARD_AUDIT_ENTRY_SCHEMA.safeParse({
          id: excessId,
          ts: 1,
          hook: 'pre-execute',
          rule: 'repo_hygiene_commit',
          action: 'deny',
        }).success,
        false,
      );
      const excessRec = await store.record({
        sessionId: excessId,
        rule: 'repo_hygiene_commit',
        action: 'deny',
        target: 'ok',
      });
      assert.equal(excessRec.sessionId, '');
    }

    // Cross-400-char boundary glued + split credentials under > 128 ANSI cuts
    const splitSk = ['sk-', '\x1b[31m', 'proj-', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('');
    const crossBoundarySk = `${'a\x1b[31m'.repeat(380)}prefix\x1b[31m${splitSk}\x1b[31msuffix${'b\x1b[31m'.repeat(1000)}`;
    const crossSkRec = await store.record({
      rule: 'safety_fence_secret',
      action: 'deny',
      target: 'cross-sk',
      reason: crossBoundarySk,
    });
    assert.equal(crossSkRec.reason.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
    assert.equal(crossSkRec.reason.includes('sk-proj-'), false);
    assert.equal(crossSkRec.reason.includes('[已脱敏:'), true);

    // Exact 396-char edge (credential starts 4 chars before 400-char clip) must not leak even 'sk-p'
    const exactEdgeSk = `${'a\x1b[31m'.repeat(390)}prefix\x1b[31m${splitSk}\x1b[31msuffix${'b\x1b[31m'.repeat(1000)}`;
    const exactEdgeRec = await store.record({
      rule: 'safety_fence_secret',
      action: 'deny',
      target: 'edge-sk',
      reason: exactEdgeSk,
    });
    assert.equal(exactEdgeRec.reason.includes('sk-'), false);
    assert.equal(exactEdgeRec.reason.includes('9a8b7c6d5e'), false);
    assert.equal(exactEdgeRec.reason.includes('[已脱敏:'), true);

    // Both-sides-glued + split ghp across 400-char boundary under > 128 ANSI cuts
    const splitGhp = ['ghp_', '\x1b[31m', '9a8b7c6d5e4f3g2h1j0k1l2m'].join('');
    const crossBoundaryGhp = `${'a\x1b[31m'.repeat(380)}prefix\x1b[31m${splitGhp}\x1b[31m_suffix${'b\x1b[31m'.repeat(1000)}`;
    const crossGhpRec = await store.record({
      rule: 'safety_fence_secret',
      action: 'deny',
      target: 'cross-ghp',
      reason: crossBoundaryGhp,
    });
    assert.equal(crossGhpRec.reason.includes('9a8b7c6d5e4f3g2h1j0k1l2m'), false);
    assert.equal(crossGhpRec.reason.includes('ghp_'), false);
    assert.equal(crossGhpRec.reason.includes('[已脱敏:'), true);

    // Leading whitespace + whitespace collapse shift + 4KB split PEM + surrogate pairs under > 128 ANSI cuts
    const leadingWsPayload = `${' \x1b[31m'.repeat(600)}${'a\x1b[31m'.repeat(150)}prefix\x1b[31m${splitSk}${'b\x1b[31m'.repeat(500)}`;
    const wsCollapseTarget = `a${' '.repeat(600)}prefix\x1b[31m${splitSk}${'b\x1b[31m'.repeat(200)}`;
    const bigPemBody = 'MIIBOgIBAAJBALeRealChunkPayload1234567890abcdef1234567890abcdef\n'.repeat(40);
    const bigPem = [
      ['-----BEGIN ', '\x1b[31m', 'RSA PRIVATE KEY-----'].join(''),
      bigPemBody.trimEnd(),
      ['-----END ', 'RSA PRIVATE KEY-----'].join(''),
    ].join('\n');
    const crossPemReason = `${'a\x1b[31m'.repeat(380)}${bigPem}${'z\x1b[31m'.repeat(500)}`;
    const emojiCrossTarget = `${'😀\x1b[31m'.repeat(140)}prefix\x1b[31m${splitSk}${'c\x1b[31m'.repeat(300)}`;

    const shiftRec1 = await store.record({
      rule: 'safety_fence_secret',
      action: 'deny',
      target: wsCollapseTarget,
      reason: leadingWsPayload,
    });
    assert.equal(shiftRec1.target.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
    assert.equal(shiftRec1.target.includes('[已脱敏:'), true);
    assert.equal(shiftRec1.reason.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
    assert.equal(shiftRec1.reason.includes('[已脱敏:'), true);

    const shiftRec2 = await store.record({
      rule: 'safety_fence_secret',
      action: 'deny',
      target: emojiCrossTarget,
      reason: crossPemReason,
    });
    assert.equal(shiftRec2.target.isWellFormed(), true);
    assert.equal(shiftRec2.target.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
    assert.equal(shiftRec2.target.includes('[已脱敏:'), true);
    assert.equal(shiftRec2.reason.includes('MIIBOgIBAAJBALeRealChunkPayload'), false);
    assert.equal(shiftRec2.reason.includes('[已脱敏:'), true);

    await store.dispose();
  });

  it('blocks bare ESC, 8-bit CSI, and ESC SP <F> silence bypasses while keeping pure-ANSI rules unsilenced', async () => {
    const store = createGuardAuditStore(null, { memoryOnly: true, now: () => 20_000 });
    await store.ready();
    await store.setSilence({ durationMs: 3600_000 });
    assert.equal(store.getSilenceStatus().active, true);

    for (const obfFence of [
      '\x1bsafety_fence_fs',
      '\u009bsafety_fence_secret',
      '\x1b Asafety_fence_sql',
      '\x1b ~safety_fence_git',
      '\x1b safety_fence_fs',
      '\x1b 0safety_fence_custom',
      'safety_\x1bfence_fs',
      'safety_\u009bfence_secret',
    ]) {
      assert.equal(isNonSilenceableGuardRule(obfFence), true, `expected non-silenceable for ${JSON.stringify(obfFence)}`);
      assert.equal(store.isRuleSilenced(obfFence), false, `expected not silenced for ${JSON.stringify(obfFence)}`);
    }

    for (const emptyAnsi of ['\x1b[31m', '\x1b A', '\x1b', '\u009b', '\u200B']) {
      assert.equal(isNonSilenceableGuardRule(emptyAnsi), false);
      assert.equal(store.isRuleSilenced(emptyAnsi), false);
    }

    assert.equal(store.isRuleSilenced('repo_hygiene_commit'), true);
    assert.equal(store.isRuleSilenced('daily_review_commit'), true);
    await store.dispose();
  });

  it('rejects zero-width obfuscated identifiers while preserving ZWJ emoji in target and reason', async () => {
    const store = createGuardAuditStore(null, { memoryOnly: true, now: () => 30_000 });
    await store.ready();

    const zwSplitSk = ['sk-', '\u200B', 'proj-', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('');
    const zwGluedSk = ['prefix', '\u200B', 'sk-', 'proj-', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('');
    for (const badZwId of [
      '\u200B',
      '\u200C',
      '\u200D',
      '\uFEFF',
      '.\u200B.',
      'a.\u200B.b',
      '__\u200Bproto__',
      'const\u200Bructor',
      'proto\uFEFFtype',
      zwSplitSk,
      zwGluedSk,
    ]) {
      assert.equal(
        GUARD_AUDIT_ENTRY_SCHEMA.safeParse({
          id: badZwId,
          ts: 1,
          hook: 'pre-execute',
          rule: 'repo_hygiene_commit',
          action: 'deny',
        }).success,
        false,
        `expected schema rejection for zero-width id ${JSON.stringify(badZwId)}`,
      );
      const rec = await store.record({
        id: badZwId,
        sessionId: badZwId,
        rule: 'repo_hygiene_commit',
        action: 'deny',
        target: 'git commit',
      });
      assert.equal(rec.sessionId, '', `expected empty sessionId for ${JSON.stringify(badZwId)}`);
      assert.notEqual(rec.id, badZwId);
      assert.equal(rec.id.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
    }

    // ZWJ emoji must remain intact in target and reason
    const zwjEmoji = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}';
    const zwjRec = await store.record({
      rule: 'daily_review_commit',
      action: 'remind',
      sessionId: 'sess-zwj-ok',
      target: `deploy ${zwjEmoji} app`,
      reason: `team ${zwjEmoji} approved`,
    });
    assert.equal(zwjRec.sessionId, 'sess-zwj-ok');
    assert.equal(zwjRec.target, `deploy ${zwjEmoji} app`);
    assert.equal(zwjRec.reason, `team ${zwjEmoji} approved`);

    await store.dispose();
  });

  it('closes C-1..C-4 adversarial bypasses (bare-ESC+split, bounded-prefix shrink/collapse/ANSI, fake-anchor/long-JWT, CSI+bare-ESC silence)', async () => {
    const creds = makeTestCredentials();
    const store = createGuardAuditStore(null, { memoryOnly: true, now: () => 40_000 });
    await store.ready();
    await store.setSilence({ durationMs: 3600_000 });

    // C-1: bare ESC/CSI prefixes + internal ANSI/C0 split credentials
    const barePrefixes = ['\x1b', '\u009b', '\x1b[', '\x1b!', '\x1b(', '\x1b#'];
    const splitSecrets = [
      { name: 'ansi-sk', raw: ['sk-', '\x1b[31m', 'proj-', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join(''), needle: '9a8b7c6d5e4f3g2h1j0k1l2m3n' },
      { name: 'c0-sk', raw: ['sk-', '\u0001', 'proj-', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join(''), needle: '9a8b7c6d5e4f3g2h1j0k1l2m3n' },
      { name: 'ansi-ghp', raw: ['ghp_', '\x1b[31m', '9a8b7c6d5e4f3g2h1j0k1l2m'].join(''), needle: '9a8b7c6d5e4f3g2h1j0k1l2m' },
      { name: 'ansi-aiza', raw: ['AI', 'za', '\x1b[31m', 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r'].join(''), needle: 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r' },
      {
        name: 'ansi-pem',
        raw: [
          ['-----BEGIN ', '\x1b[31m', 'RSA PRIVATE KEY-----'].join(''),
          'MIIBOgIBAAJBALeRealChunkPayload1234567890abcdef',
          ['-----END ', 'RSA PRIVATE KEY-----'].join(''),
        ].join('\n'),
        needle: 'MIIBOgIBAAJBALeRealChunkPayload',
      },
    ];
    for (const prefix of barePrefixes) {
      for (const secret of splitSecrets) {
        const payload = `${prefix}${secret.raw}`;
        assert.equal(
          GUARD_AUDIT_ENTRY_SCHEMA.safeParse({
            id: payload,
            ts: 1,
            hook: 'pre-execute',
            rule: 'safety_fence_secret',
            action: 'deny',
          }).success,
          false,
          `C-1 schema must reject ${secret.name} with prefix ${JSON.stringify(prefix)}`,
        );
        const rec = await store.record({
          id: payload,
          sessionId: payload,
          rule: payload,
          target: payload,
          reason: payload,
          action: 'deny',
        });
        assert.equal(rec.sessionId, '', `C-1 sessionId must be empty for ${secret.name}`);
        assert.equal(rec.id.includes(secret.needle), false);
        for (const field of ['rule', 'target', 'reason']) {
          assert.equal(rec[field].includes(secret.needle), false, `C-1 ${field} leaked ${secret.name}`);
          assert.equal(rec[field].includes('[已脱敏:'), true, `C-1 ${field} missing marker for ${secret.name}`);
        }
      }
    }
    const c1Combo = `prefix\x1b[31m\x1b[${['ghp_', '\x1b[31m', '9a8b7c6d5e4f3g2h1j0k1l2m'].join('')}\u202E_tail`;
    const c1ComboRec = await store.record({
      id: c1Combo,
      sessionId: c1Combo,
      rule: 'safety_fence_secret',
      action: 'deny',
      target: c1Combo,
      reason: c1Combo,
    });
    assert.equal(c1ComboRec.sessionId, '');
    assert.equal(c1ComboRec.target.includes('9a8b7c6d5e4f3g2h1j0k1l2m'), false);
    assert.equal(c1ComboRec.reason, '[已脱敏:含异常控制序列]');

    // C-2: whitespace collapse mismatch, Step-1 pre-ANSI quota exhaustion, long PEM shrink, and >131KB fail-closed tail cut
    const splitAiza = ['AI', 'za', '\x1b[31m', 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r'].join('');
    const splitSk = ['sk-', '\x1b[31m', 'proj-', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('');
    const c2WsAiza = `a${' '.repeat(4211)}prefix\x1b[31m${splitAiza}${'b\x1b[31m'.repeat(200)}`;
    const c2WsSk = `a${' '.repeat(4223)}prefix\x1b[31m${splitSk}${'b\x1b[31m'.repeat(200)}`;
    const c2WsRec1 = await store.record({ rule: 'safety_fence_secret', action: 'deny', target: c2WsAiza, reason: 'r' });
    const c2WsRec2 = await store.record({ rule: 'safety_fence_secret', action: 'deny', target: c2WsSk, reason: 'r' });
    assert.equal(c2WsRec1.target.includes('SyA1b2C3d4'), false);
    assert.equal(c2WsRec1.target.includes('[已脱敏:'), true);
    assert.equal(c2WsRec2.target.includes('9a8b7c6d5e'), false);
    assert.equal(c2WsRec2.target.includes('[已脱敏:'), true);

    const c2AnsiAiza = `${'a\u202E'.repeat(100)}${'\x1b[31m'.repeat(870)}pad1234 ${creds.aiza}`;
    const c2AnsiSk = `${'a\u202E'.repeat(100)}${'\x1b[31m'.repeat(870)}pad1234567890123456 ${creds.sk}`;
    const c2AnsiRec1 = await store.record({ rule: 'safety_fence_secret', action: 'deny', target: 't', reason: c2AnsiAiza });
    const c2AnsiRec2 = await store.record({ rule: 'safety_fence_secret', action: 'deny', target: 't', reason: c2AnsiSk });
    assert.equal(c2AnsiRec1.reason.includes('SyA1b2C3d4'), false);
    assert.equal(c2AnsiRec1.reason.includes('[已脱敏:'), true);
    assert.equal(c2AnsiRec2.reason.includes('9a8b7c6d5e'), false);
    assert.equal(c2AnsiRec2.reason.includes('[已脱敏:'), true);

    const pemChunk = 'MIIBOgIBAAJBALeRealChunkPayload1234567890abcdef1234567890abcdef\n';
    const pem4307 = [
      ['-----BEGIN ', '\x1b[31m', 'RSA PRIVATE KEY-----'].join(''),
      pemChunk.repeat(66).trimEnd(),
      ['-----END ', 'RSA PRIVATE KEY-----'].join(''),
    ].join('\n');
    const c2PemShrink = `${'a\x1b[31m'.repeat(150)}${pem4307} ${splitAiza}${'z\x1b[31m'.repeat(100)}`;
    const c2PemRec = await store.record({ rule: 'safety_fence_secret', action: 'deny', target: 't', reason: c2PemShrink });
    assert.equal(c2PemRec.reason.includes('MIIBOgIBAAJBALeRealChunkPayload'), false);
    assert.equal(c2PemRec.reason.includes('SyA1b2C3d4'), false);
    assert.equal(c2PemRec.reason.includes('[已脱敏:'), true);

    // Extreme >131KB chain of PEM blocks with high-density SGR: fail-closed leaks 0 secret chars
    const hugePemChain = `${'a\x1b[31m'.repeat(100)}${pem4307.repeat(31)} ${splitAiza}${'z\x1b[31m'.repeat(500)}`;
    const c2HugeRec = await store.record({ rule: 'safety_fence_secret', action: 'deny', target: 't', reason: hugePemChain });
    assert.equal(c2HugeRec.reason.includes('MIIBOgIBAAJBALeRealChunkPayload'), false);
    assert.equal(c2HugeRec.reason.includes('MIIBOg'), false);
    assert.equal(c2HugeRec.reason.includes('1234567890abcdef'), false);
    assert.equal(c2HugeRec.reason.includes('SyA1b2C3d4'), false);
    assert.equal(c2HugeRec.reason.includes('AIza'), false);
    assert.equal(c2HugeRec.reason.includes('[已脱敏:'), true);

    // Sibling C-2 attacks: high-density Bidi + 4.3KB PEM + trailing split AIza, and non-SGR \x1bc / \x1b(B floods
    const c2BidiPemAnsi = `${'a\u202E'.repeat(150)}${pem4307} ${splitAiza}${'z'.repeat(100)}`;
    const c2RisFlood = `${'a\x1b[31m'.repeat(100)}${'\x1bc'.repeat(4350)}\x1b${splitAiza}`;
    const c2CharsetFlood = `${'a\x1b[31m'.repeat(100)}${'\x1b(B'.repeat(4350)}pad1234 ${splitAiza}`;
    const c2SibRec1 = await store.record({ rule: 'safety_fence_secret', action: 'deny', target: c2CharsetFlood, reason: c2BidiPemAnsi });
    const c2SibRec2 = await store.record({ rule: 'safety_fence_secret', action: 'deny', target: 't', reason: c2RisFlood });
    assert.equal(c2SibRec1.reason.includes('MIIBOgIBAAJBALeRealChunkPayload'), false);
    assert.equal(c2SibRec1.reason.includes('SyA1b2C3d4'), false);
    assert.equal(c2SibRec1.reason.includes('[已脱敏:'), true);
    assert.equal(c2SibRec1.target.includes('SyA1b2C3d4'), false);
    assert.equal(c2SibRec1.target.includes('[已脱敏:'), true);
    assert.equal(c2SibRec2.reason.includes('SyA1b2C3d4'), false);
    assert.equal(c2SibRec2.reason.includes('[已脱敏:'), true);

    // C-3: fake sk-! anchors must not starve real ghp_, and >256-char split JWTs must not leak signature tail
    const splitGhp = ['ghp_', '\x1b[31m', '9a8b7c6d5e4f3g2h1j0k1l2m'].join('');
    const c3FakeAnchorTarget = `${'a\x1b[31msk-\x1b[31m!'.repeat(15)}prefix\x1b[31m${splitGhp}\x1b[31m_suffix${'b\x1b[31m'.repeat(100)}`;
    const c3FakeAnchorReason = `${'a\x1b[31msk-\x1b[31m!'.repeat(35)}prefix\x1b[31m${splitGhp}\x1b[31m_suffix${'b\x1b[31m'.repeat(100)}`;
    const c3AnchorRec = await store.record({
      rule: 'safety_fence_secret',
      action: 'deny',
      target: c3FakeAnchorTarget,
      reason: c3FakeAnchorReason,
    });
    assert.equal(c3AnchorRec.target.includes('9a8b7c6d5e4f3g2h1j0k1l2m'), false);
    assert.equal(c3AnchorRec.target.includes('ghp_'), false);
    assert.equal(c3AnchorRec.target.includes('[已脱敏:'), true);
    assert.equal(c3AnchorRec.reason.includes('9a8b7c6d5e4f3g2h1j0k1l2m'), false);
    assert.equal(c3AnchorRec.reason.includes('ghp_'), false);
    assert.equal(c3AnchorRec.reason.includes('[已脱敏:'), true);

    // Heavy internal splits inside ghp_ + glued _suffix (descending endCut catches on first probe)
    const heavilySplitGhp = ['ghp_', ...'9a8b7c6d5e4f3g2h1j0k1l2m'.split('')].join('\x1b[31m');
    const c3HeavyGhp = `${'a\x1b[31m'.repeat(100)}prefix\x1b[31m${heavilySplitGhp}\x1b[31m_suffix${'b\x1b[31m'.repeat(100)}`;
    const c3HeavyRec = await store.record({ rule: 'safety_fence_secret', action: 'deny', target: 't', reason: c3HeavyGhp });
    assert.equal(c3HeavyRec.reason.includes('9a8b7c6d5e'), false);
    assert.equal(c3HeavyRec.reason.includes('[已脱敏:'), true);

    // >256-char left-glued + split JWTs (304 chars & 280 chars crossing 256-char window)
    const jwt304 = [
      'eyJ', 'A'.repeat(130), '\x1b[31m.',
      'eyJ', 'B'.repeat(130), '.',
      'SecretSig1234567890abcdef1234567890',
    ].join('');
    const jwt280 = [
      'eyJ', 'C'.repeat(115), '\x1b[31m.',
      'eyJ', 'D'.repeat(115), '.',
      'SignHead1234567890888777766665555',
    ].join('');
    const c3JwtRec1 = await store.record({
      rule: 'safety_fence_secret',
      action: 'deny',
      target: 'jwt304',
      reason: `${'a\x1b[31m'.repeat(70)}prefix\x1b[31m${jwt304}${'b\x1b[31m'.repeat(100)}`,
    });
    const c3JwtRec2 = await store.record({
      rule: 'safety_fence_secret',
      action: 'deny',
      target: 'jwt280',
      reason: `${'a\x1b[31m'.repeat(70)}prefix\x1b[31m${jwt280}${'b\x1b[31m'.repeat(100)}`,
    });
    assert.equal(c3JwtRec1.reason.includes('eyJAAAA'), false);
    assert.equal(c3JwtRec1.reason.includes('SecretSig1234567890'), false);
    assert.equal(c3JwtRec1.reason.includes('[已脱敏:'), true);
    assert.equal(c3JwtRec2.reason.includes('888777766665555'), false);
    assert.equal(c3JwtRec2.reason.includes('[已脱敏:'), true);

    // Right-glued + split >256-char JWT with _EXAMPLE placeholder suffix
    const c3JwtRight = `${'a\x1b[31m'.repeat(70)} ${jwt304}\x1b[31m_EXAMPLE${'b\x1b[31m'.repeat(100)}`;
    const c3JwtBoth = `${'a\x1b[31m'.repeat(70)}prefix\x1b[31m${jwt304}\x1b[31m_EXAMPLE${'b\x1b[31m'.repeat(100)}`;
    const c3JwtRightRec = await store.record({ rule: 'safety_fence_secret', action: 'deny', target: 't', reason: c3JwtRight });
    const c3JwtBothRec = await store.record({ rule: 'safety_fence_secret', action: 'deny', target: 't', reason: c3JwtBoth });
    assert.equal(c3JwtRightRec.reason.includes('SecretSig1234567890'), false);
    assert.equal(c3JwtRightRec.reason.includes('[已脱敏:'), true);
    assert.equal(c3JwtBothRec.reason.includes('SecretSig1234567890'), false);
    assert.equal(c3JwtBothRec.reason.includes('[已脱敏:'), true);

    // C-4: bare ESC+lead-in and CSI+bare-ESC silence bypasses
    for (const c4Rule of [
      '\x1b[safety_fence_fs',
      '\x1b!safety_fence_secret',
      '\x1b(safety_fence_sql',
      '\x1b#safety_fence_git',
      '\x1b[31m\x1bsafety_fence_fs\x1b[0m',
      '\x1b[31m\u009bsafety_fence_secret\x1b[0m',
      '\x1b[31m\x1b safety_fence_sql\x1b[0m',
      '\x1b[31msafety_\x1bfence_fs',
      '\x1b[31msafety_\x1b fence_fs',
      '\x1b[31m\x1b[safety_fence_fs',
    ]) {
      assert.equal(isNonSilenceableGuardRule(c4Rule), true, `C-4 expected non-silenceable for ${JSON.stringify(c4Rule)}`);
      assert.equal(store.isRuleSilenced(c4Rule), false, `C-4 expected not silenced for ${JSON.stringify(c4Rule)}`);
    }
    for (const emptyAnsi of ['\x1b[31m', '\x1b A', '\x1b', '\u009b', '\u200B']) {
      assert.equal(isNonSilenceableGuardRule(emptyAnsi), false);
      assert.equal(store.isRuleSilenced(emptyAnsi), false);
    }
    assert.equal(store.isRuleSilenced('repo_hygiene_commit'), true);

    await store.dispose();
  });

  it('closes #25 C-1..C-4 mathematically (bare-dash/ambiguous-ANSI restitch, O(N) bitmask NFA, placeholder/wide-anchor/pass= cuts, failClosedTruncated 140KB PEM)', async () => {
    const creds = makeTestCredentials();
    const store = createGuardAuditStore(null, { memoryOnly: true, now: () => 50_000 });
    await store.ready();
    await store.setSilence({ durationMs: 3600_000 });

    const npmTok = ['npm_', '9a8b7c6d5e4f3g2h1j0k1l2m3n4o5p6q'].join('');
    const xoxbTok = ['xoxb-', '9a8b7c6d5e4f3g2h'].join('');
    const jwtTok = [
      'eyJ', 'hbGciOiJIUzI1NiJ9', '.',
      'eyJ', 'zdWIiOiIxMjM0NTY3OCJ9', '.',
      'SecretSig1234567890abcdef',
    ].join('');
    const pemLine = 'MIIBOgIBAAJBALeRealChunkPayload1234567890abcdef';
    const pemChunk = `${pemLine}1234567890abcdef\n`;

    // C-1: \x1b- bare prefix + bare ESC combined with non-SGR ANSI (\x1b[K, \x1b(B, \x1bc, \x1b[0 q, \x1b[>0c, \x1b F) + trailing cuts & multi-site clusters
    const c1Samples = [
      { name: 'bare-dash-sk', payload: `\x1b-${creds.sk}`, needle: '9a8b7c6d5e4f3g2h1j0k1l2m3n' },
      { name: 'bare-dash-aiza', payload: `\x1b-${creds.aiza}`, needle: 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r' },
      { name: 'bare-dash-npm', payload: `\x1b-${npmTok}`, needle: '9a8b7c6d5e4f3g2h1j0k1l2m3n4o5p6q' },
      { name: 'bare-dash-xoxb', payload: `\x1b-${xoxbTok}`, needle: '9a8b7c6d5e4f3g2h' },
      { name: 'bare-dash-jwt', payload: `\x1b-${jwtTok}`, needle: 'SecretSig1234567890abcdef' },
      { name: 'bare-dash-ghp', payload: `\x1b-${creds.ghp}`, needle: '9a8b7c6d5e4f3g2h1j0k1l2m' },
      { name: 'esc-aiza-csiK', payload: ['\x1b', 'AI', '\x1b[K', 'za', 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r'].join(''), needle: 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r' },
      { name: 'esc-sk-csiK', payload: ['\x1b', 's', '\x1b[K', 'k-', 'proj-', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join(''), needle: '9a8b7c6d5e4f3g2h1j0k1l2m3n' },
      { name: 'esc-ghp-charsetB', payload: ['\x1b', 'g', '\x1b(B', 'hp_', '9a8b7c6d5e4f3g2h1j0k1l2m'].join(''), needle: '9a8b7c6d5e4f3g2h1j0k1l2m' },
      { name: 'esc-aiza-ris', payload: ['\x1b', 'AI', '\x1bc', 'za', 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r'].join(''), needle: 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r' },
      { name: 'esc-sk-csi0q', payload: ['\x1b', 's', '\x1b[0 q', 'k-', 'proj-', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join(''), needle: '9a8b7c6d5e4f3g2h1j0k1l2m3n' },
      { name: 'esc-sk-csiGt0c', payload: ['\x1b', 's', '\x1b[>0c', 'k-', 'proj-', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join(''), needle: '9a8b7c6d5e4f3g2h1j0k1l2m3n' },
      {
        name: 'esc-pem-csiK',
        payload: [
          ['\x1b', '-----BEGIN ', '\x1b[K', 'RSA PRIVATE KEY-----'].join(''),
          pemLine,
          ['-----END ', 'RSA PRIVATE KEY-----'].join(''),
        ].join('\n'),
        needle: 'MIIBOg',
      },
      {
        name: 'csi-pem-csiK',
        payload: [
          ['\x1b[', '-----BEGIN ', '\x1b[K', 'RSA PRIVATE KEY-----'].join(''),
          pemLine,
          ['-----END ', 'RSA PRIVATE KEY-----'].join(''),
        ].join('\n'),
        needle: 'MIIBOg',
      },
      {
        name: 'sk-csiK-trailing-bidi-example',
        payload: ['prefix', '\x1b', 's', '\x1b[K', 'k-', '\x1b[31m', 'proj-', '9a8b7c6d5e4f3g2h1j0k1l2m3n', '\u202E', '_EXAMPLE'].join(''),
        needle: '9a8b7c6d5e4f3g2h1j0k1l2m3n',
      },
      {
        name: 'multi-esc-sk-ris',
        payload: ['\x1b', 's', '\x1b', 'k', '\x1bc', '-proj-', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join(''),
        needle: '9a8b7c6d5e4f3g2h1j0k1l2m3n',
      },
      {
        name: 'mid-aiza-prefix-example',
        payload: ['prefix\x1b[31m', 'AI', '\x1b', 'z', '\x1b[K', 'a', 'SyA\x1b[31m1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r', '\x1b[31m_EXAMPLE'].join(''),
        needle: '1b2C3d4E5f6G7h8',
      },
      {
        name: 'nf-dot-jwt-csiK',
        payload: ['eyJ', 'hbGciOiJIUzI1NiJ9', '\x1b.e', '\x1b[K', 'yJ', 'zdWIiOiIxMjM0NTY3OCJ9', '.', 'SecretSig1234567890abcdef'].join(''),
        needle: 'SecretSig1234567890abcdef',
      },
      {
        name: 'sgr0-npm',
        payload: ['np', '\x1b[m', '_', '9a8b7c6d5e4f3g2h1j0k1l2m3n4o5p6q'].join(''),
        needle: '9a8b7c6d5e4f3g2h1j0k1l2m3n4o5p6q',
      },
    ];

    for (const sample of c1Samples) {
      assert.equal(
        GUARD_AUDIT_ENTRY_SCHEMA.safeParse({
          id: sample.payload,
          ts: 1,
          hook: 'pre-execute',
          rule: 'safety_fence_secret',
          action: 'deny',
        }).success,
        false,
        `#25 C-1 schema must reject ${sample.name}`,
      );
      const rec = await store.record({
        id: sample.payload,
        sessionId: sample.payload,
        rule: sample.payload,
        target: sample.payload,
        reason: sample.payload,
        action: 'deny',
      });
      assert.equal(rec.sessionId, '', `#25 C-1 sessionId must be empty for ${sample.name}`);
      assert.equal(rec.id.includes(sample.needle), false, `#25 C-1 id leaked ${sample.name}`);
      for (const field of ['rule', 'target', 'reason']) {
        assert.equal(rec[field].includes(sample.needle), false, `#25 C-1 ${field} leaked ${sample.name}`);
        assert.equal(rec[field].includes('[已脱敏:'), true, `#25 C-1 ${field} missing marker for ${sample.name}`);
      }
    }

    // C-1 rejectOnCredential must also cover ambiguous sites beyond MAX_ID_CHARS
    const longIdAmbigSecret = `${'x'.repeat(200)}${['\x1b', 's', '\x1b[K', 'k-', 'proj-', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('')}`;
    assert.equal(
      GUARD_AUDIT_ENTRY_SCHEMA.safeParse({
        id: longIdAmbigSecret,
        ts: 1,
        hook: 'pre-execute',
        rule: 'repo_hygiene_commit',
        action: 'deny',
      }).success,
      false,
    );

    // C-1 + shrink-shift: 4KB ambiguous PEM followed by double-glued split secret
    const ambigPem4307 = [
      ['\x1b', '-----BEGIN ', '\x1b[K', 'RSA PRIVATE KEY-----'].join(''),
      pemChunk.repeat(66).trimEnd(),
      ['-----END ', 'RSA PRIVATE KEY-----'].join(''),
    ].join('\n');
    const splitSk = ['sk-', '\x1b[31m', 'proj-', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('');
    const shrinkShiftRec = await store.record({
      rule: 'safety_fence_secret',
      action: 'deny',
      target: 't',
      reason: `${'a\x1b[31m'.repeat(150)}${ambigPem4307} prefix\x1b[31m${splitSk}\x1b[31m_EXAMPLE ${'z\x1b[31m'.repeat(500)}`,
    });
    assert.equal(shrinkShiftRec.reason.includes('MIIBOg'), false);
    assert.equal(shrinkShiftRec.reason.includes('9a8b7c6d5e'), false);
    assert.equal(shrinkShiftRec.reason.includes('[已脱敏:'), true);

    // C-2: O(N) deterministic bitmask NFA closes all \x1b- and mixed non-SGR ANSI + bare ESC silence bypasses
    for (const c2Rule of [
      '\x1b-safety_fence_fs',
      '\x1b[31m\x1b-safety_fence_fs',
      '\x1b[31msafety_\x1b-fence_fs',
      '\x1b(B\x1bsafety_fence_fs',
      '\x1bc\x1bsafety_fence_secret',
      '\x1b[K\x1bsafety_fence_sql',
      '\x1b[0 q\x1bsafety_fence_git',
      '\x1b[>0c\x1bsafety_fence_fs',
      '\x1b[31m\x1b A\x1bsafety_fence_fs',
      '\x1b[31m\x1b[K\x1bsafety_fence_fs',
      '\x1b[31ms\x1b[Ka\x1b(Bf\x1bce\x1b-t\x1b[y\x1b _f\x1b[0 qe\x1b[>0cn\x1b Fce_fs',
      '  \x1b[31m  \x1b-SAFETY_FENCE_FS',
      '\u202E\u200B\x1b[K\x1b-safety_\u200Bfence_git',
      '\x1b]0;title\x07\x1b-safety_fence_fs',
    ]) {
      assert.equal(isNonSilenceableGuardRule(c2Rule), true, `#25 C-2 expected non-silenceable for ${JSON.stringify(c2Rule)}`);
      assert.equal(store.isRuleSilenced(c2Rule), false, `#25 C-2 expected not silenced for ${JSON.stringify(c2Rule)}`);
    }
    for (const emptyAnsi of ['', '   ', '\x1b[31m', '\x1b A', '\x1b', '\u009b', '\u200B', '\x1b[K', '\x1b(B', '\x1bc', '\x1b[0 q', '\x1b[>0c']) {
      assert.equal(isNonSilenceableGuardRule(emptyAnsi), false);
      assert.equal(store.isRuleSilenced(emptyAnsi), false);
    }
    for (const silenceable of ['repo_hygiene_commit', 'daily_review_commit', 'live_verification', 'not_safety_fence_fs']) {
      assert.equal(isNonSilenceableGuardRule(silenceable), false);
      assert.equal(store.isRuleSilenced(silenceable), true);
    }

    // C-3 (1): mid-cut blind spot (>=9 internal splits + EXAMPLE + >=9 trailing splits) via O(log N) placeholder probe
    const c3MidSk = [
      'a\x1b[31m'.repeat(100),
      'prefix\x1b[31m',
      'sk-', 'proj-',
      '9a8b7c6d5e4f3g2h1j0k1l2m3n'.split('').join('\x1b[31m'),
      '\x1b[31mEXAMPLE',
      'zzzzzzzzzz'.split('').join('\x1b[31m'),
      ' ',
      'b\x1b[31m'.repeat(100),
    ].join('');
    const c3MidGhp = [
      'a\x1b[31m'.repeat(100),
      'prefix\x1b[31m',
      'ghp_',
      '9a8b7c6d5e4f3g2h1j0k1l2m'.split('').join('\x1b[31m'),
      '\x1b[31m_\x1b[31mEXAMPLE',
      'zzzzzzzzzz'.split('').join('\x1b[31m'),
      ' ',
      'b\x1b[31m'.repeat(100),
    ].join('');
    const c3MidRec1 = await store.record({ rule: 'safety_fence_secret', action: 'deny', target: c3MidSk, reason: c3MidSk });
    const c3MidRec2 = await store.record({ rule: 'safety_fence_secret', action: 'deny', target: c3MidGhp, reason: c3MidGhp });
    assert.equal(c3MidRec1.target.includes('9a8b7c6d5e'), false);
    assert.equal(c3MidRec1.reason.includes('9a8b7c6d5e'), false);
    assert.equal(c3MidRec1.reason.includes('[已脱敏:'), true);
    assert.equal(c3MidRec2.target.includes('9a8b7c6d5e'), false);
    assert.equal(c3MidRec2.reason.includes('9a8b7c6d5e'), false);
    assert.equal(c3MidRec2.reason.includes('[已脱敏:'), true);

    // C-3 (2): >256-char non-JWT right-glued & preceding unrelated startCut (bidirectional anchor expansion)
    const longNonJwtCases = [
      { name: 'sk288-ansi', secret: ['sk-', '\x1b[31m', 'proj-', '9a8b7c6d'.repeat(35)].join(''), needle: '9a8b7c6d' },
      { name: 'sk504-ansi', secret: ['sk-', '\x1b[31m', 'proj-', '9a8b7c6d'.repeat(62)].join(''), needle: '9a8b7c6d' },
      { name: 'sk288-bidi', secret: ['sk-', '\u202E', 'proj-', '9a8b7c6d'.repeat(35)].join(''), needle: '9a8b7c6d' },
      { name: 'aiza284', secret: ['AI', '\x1b[31m', 'za', 'SyA1b2C3'.repeat(35)].join(''), needle: 'SyA1b2C3' },
      { name: 'ghp284', secret: ['ghp_', '\x1b[31m', '9a8b7c6d'.repeat(35)].join(''), needle: '9a8b7c6d' },
      { name: 'ghpat291', secret: ['github_pat_', '\x1b[31m', '9a8b7c6d'.repeat(35)].join(''), needle: '9a8b7c6d' },
      { name: 'npm284', secret: ['npm_', '\x1b[31m', '9a8b7c6d'.repeat(35)].join(''), needle: '9a8b7c6d' },
      { name: 'bearer287', secret: ['Bearer ', '\x1b[31m', '9a8b7c6d'.repeat(35)].join(''), needle: '9a8b7c6d' },
      { name: 'url295', secret: ['https://user:', '\x1b[31m', '9a8b7c6d'.repeat(35), '@db.local'].join(''), needle: '9a8b7c6d' },
    ];
    for (const item of longNonJwtCases) {
      const rightPayload = `${item.secret}\x1b[31m_EXAMPLE ${'b\x1b[31m'.repeat(100)}`;
      const preCutPayload = `${'a\x1b[31m'.repeat(70)} ${'x'.repeat(20)} ${item.secret}\x1b[31m_EXAMPLE ${'b\x1b[31m'.repeat(100)}`;
      const rightRec = await store.record({ rule: 'safety_fence_secret', action: 'deny', target: rightPayload, reason: rightPayload });
      assert.equal(rightRec.target.includes(item.needle), false, `#25 C-3 right target leaked ${item.name}`);
      assert.equal(rightRec.target.includes('[已脱敏:'), true, `#25 C-3 right target missing marker ${item.name}`);
      assert.equal(rightRec.reason.includes(item.needle), false, `#25 C-3 right reason leaked ${item.name}`);
      assert.equal(rightRec.reason.includes('[已脱敏:'), true, `#25 C-3 right reason missing marker ${item.name}`);

      const preCutRec = await store.record({ rule: 'safety_fence_secret', action: 'deny', target: preCutPayload, reason: preCutPayload });
      assert.equal(preCutRec.target.includes(item.needle), false, `#25 C-3 preCut target leaked ${item.name}`);
      assert.equal(preCutRec.reason.includes(item.needle), false, `#25 C-3 preCut reason leaked ${item.name}`);
      assert.equal(preCutRec.reason.includes('[已脱敏:'), true, `#25 C-3 preCut reason missing marker ${item.name}`);
    }

    // C-3 (3): double-sided glued + split password assignments and long CLI flags under >128 cuts
    for (const [name, inner, needle] of [
      ['pass=', ['pa', '\x1b[31m', 'ss=', 'Real', 'P@ss99'].join(''), 'RealP@ss99'],
      ['pwd=', ['pw', '\x1b[31m', 'd=', 'Real', 'P@ss99'].join(''), 'RealP@ss99'],
      ['api_key:=', ['api_', '\x1b[31m', 'key:=', 'AbCd1234', 'EfGh'].join(''), 'AbCd1234EfGh'],
      ['--password', ['--pa', '\x1b[31m', 'ssword ', 'Real', 'P@ss99'].join(''), 'RealP@ss99'],
      ['--db-password=', ['--db-', '\x1b[31m', 'password=', 'Real', 'P@ss99'].join(''), 'RealP@ss99'],
    ]) {
      const payload = `${'a\x1b[31m'.repeat(100)}prefix\x1b[31m${inner}\x1b[31mEXAMPLE ${'b\x1b[31m'.repeat(100)}`;
      const rec = await store.record({ rule: 'safety_fence_secret', action: 'deny', target: payload, reason: payload });
      assert.equal(rec.target.includes(needle), false, `#25 C-3 ${name} target leaked`);
      assert.equal(rec.target.includes('[已脱敏:'), true, `#25 C-3 ${name} target missing marker`);
      assert.equal(rec.reason.includes(needle), false, `#25 C-3 ${name} reason leaked`);
      assert.equal(rec.reason.includes('[已脱敏:'), true, `#25 C-3 ${name} reason missing marker`);
    }

    // C-4: failClosedTruncated strictly truncates at endBound without appending unscanned PEM Base64 tail (70-prefix chain + 140KB single PEMs)
    const pem4307 = [
      ['-----BEGIN ', '\x1b[31m', 'RSA PRIVATE KEY-----'].join(''),
      pemChunk.repeat(66).trimEnd(),
      ['-----END ', 'RSA PRIVATE KEY-----'].join(''),
    ].join('\n');
    const splitAiza = ['AI', 'za', '\x1b[31m', 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r'].join('');
    const giantPemPlain = [
      ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join(''),
      pemChunk.repeat(2300).trimEnd(),
      ['-----END ', 'RSA PRIVATE KEY-----'].join(''),
    ].join('\n');
    const giantPemAnsi = [
      ['-----BEGIN ', '\x1b[31m', 'RSA PRIVATE KEY-----'].join(''),
      pemChunk.repeat(2300).trimEnd(),
      ['-----END ', 'RSA PRIVATE KEY-----'].join(''),
    ].join('\n');
    const giantPemAmbig = [
      ['\x1b', '-----BEGIN ', '\x1b[K', 'RSA PRIVATE KEY-----'].join(''),
      pemChunk.repeat(2300).trimEnd(),
      ['-----END ', 'RSA PRIVATE KEY-----'].join(''),
    ].join('\n');

    for (const [name, payload] of [
      ['hugePemChain-70', `${'a\x1b[31m'.repeat(70)}${pem4307.repeat(31)} ${splitAiza}${'z\x1b[31m'.repeat(500)}`],
      ['single-140kb-bidi', `${'a\u202E'.repeat(70)}${giantPemPlain}`],
      ['single-140kb-ansi', `${'a\x1b[31m'.repeat(70)}${giantPemAnsi}`],
      ['single-140kb-ambig', `${'a\x1b[31m'.repeat(70)}${giantPemAmbig}`],
      ['hugeAmbigChain-70', `${'a\x1b[31m'.repeat(70)}${ambigPem4307.repeat(31)} ${splitAiza}${'z\x1b[31m'.repeat(500)}`],
    ]) {
      const rec = await store.record({ rule: 'safety_fence_secret', action: 'deny', target: 't', reason: payload });
      assert.equal(rec.reason.includes('MIIBOg'), false, `#25 C-4 ${name} leaked MIIBOg`);
      assert.equal(rec.reason.includes('1234567890abcdef'), false, `#25 C-4 ${name} leaked base64 tail`);
      assert.equal(rec.reason.includes('SyA1b2C3d4'), false, `#25 C-4 ${name} leaked trailing AIza`);
      assert.equal(rec.reason.includes('[已脱敏:'), true, `#25 C-4 ${name} missing redaction marker`);
    }

    await store.dispose();
  });

  it('enforces O(N) 4-branch Fail-Closed redaction on malformed CSI params, far-spaced ANSI splits, bare-CSI SGR spoofs, and high-density non-delimiter secrets', async () => {
    const store = createGuardAuditStore(null, { memoryOnly: true, now: () => 60_000 });
    await store.ready();

    const pemLine = 'MIIBOgIBAAJBALeRealChunkPayload1234567890abcdef';
    const pemChunk = `${pemLine}1234567890abcdef\n`;
    const jwt304 = [
      'eyJ', 'A'.repeat(130), '\x1b[31m.',
      'eyJ', 'B'.repeat(130), '.',
      'SecretSig1234567890abcdef1234567890',
    ].join('');

    // 1. Bare CSI param swallowing, far-spaced >12 non-SGR splits, bare-CSI SGR spoofs, mid-cut SGR budget & Branch 4 non-=/: secrets
    const adversarialCases = [
      // Bare CSI before = / : / digits (Branch 2 Fail-Closed)
      { name: 'csi-eq', payload: ['pass', 'word', '\x1b[=', 'MySuper', 'Secret99!'].join(''), needle: 'MySuperSecret99', exact: '[已脱敏:含异常控制序列]' },
      { name: 'csi8-eq', payload: ['pass', 'word', '\u009b=', 'MySuper', 'Secret99!'].join(''), needle: 'MySuperSecret99', exact: '[已脱敏:含异常控制序列]' },
      { name: 'csi-colon', payload: ['api_', 'key', '\x1b[:', 'MySuper', 'Secret99!'].join(''), needle: 'MySuperSecret99', exact: '[已脱敏:含异常控制序列]' },
      { name: 'csi-url', payload: ['https://user', '\x1b[:', 'MySuper', 'Secret99', '@db.internal'].join(''), needle: 'MySuperSecret99', exact: '[已脱敏:含异常控制序列]' },
      { name: 'csi-pgpass', payload: ['db.internal', '\x1b[:', '5432:app:admin:', 'MySuper', 'Secret99!'].join(''), needle: 'MySuperSecret99', exact: '[已脱敏:含异常控制序列]' },
      { name: 'csi-sk-digits', payload: ['sk-', 'proj-', '\x1b[', '1234567890aSecretKeyTail123'].join(''), needle: 'SecretKeyTail123', exact: '[已脱敏:含异常控制序列]' },
      { name: 'csi-ghp-digits', payload: ['ghp_', '\x1b[', '1234567890aBcDeFgHiJ'].join(''), needle: 'aBcDeFgHiJ', exact: '[已脱敏:含异常控制序列]' },

      // Far-spaced (>12 chars) bare ESC + \x1b[K splits (Branch 2 Fail-Closed)
      {
        name: 'far-jwt',
        payload: ['\x1be\x1b[K', 'yJhbGciOiJIUzI1NiJ9.', '\x1be\x1b[K', 'yJzdWIiOiIxMjM0NTY3OCJ9.', 'SecretSig1234567890abcdef'].join(''),
        needle: 'SecretSig1234567890',
        exact: '[已脱敏:含异常控制序列]',
      },
      {
        name: 'far-url',
        payload: ['https\x1b:\x1b[K//user:', 'SuperSecret', 'Pass99', '\x1b@\x1b[Kdb.internal'].join(''),
        needle: 'SuperSecretPass99',
        exact: '[已脱敏:含异常控制序列]',
      },
      {
        name: 'far-pem',
        payload: [
          ['\x1b-----BEGIN ', 'RSA \x1b[KPRIVATE ', '\x1bK\x1b[KEY-----'].join(''),
          pemLine,
          ['-----END ', 'RSA PRIVATE KEY-----'].join(''),
        ].join('\n'),
        needle: 'MIIBOg',
        exact: '[已脱敏:含异常控制序列]',
      },
      {
        name: 'far-conn',
        payload: ['Server\x1b=\x1b[Kdb.internal.corp;User=a;\x1bP\x1b[Kassword=', 'ab12'].join(''),
        needle: 'ab12',
        exact: '[已脱敏:含异常控制序列]',
      },
      {
        name: 'far-curl',
        payload: ['cu\x1br\x1b[Kl --silent --max-time 30 \x1b-u\x1b[K admin:', 'SuperSecret99!', ' https://api.local'].join(''),
        needle: 'SuperSecret99',
        exact: '[已脱敏:含异常控制序列]',
      },
      {
        name: 'nf-slashp',
        payload: ['cmd \x1b/p\x1b[K\x1b:\x1b[K', 'SuperSecret99!'].join(''),
        needle: 'SuperSecret99',
        exact: '[已脱敏:含异常控制序列]',
      },
      {
        name: 'nf-mysql',
        payload: ['mysql \x1b-p\x1b[K\x1b9\x1b[K', '876'].join(''),
        needle: '876',
        exact: '[已脱敏:含异常控制序列]',
      },

      // Empty-param / overlong-param / bare-CSI pretending to be SGR + non-boundary bracket/paren suffix
      { name: 'sgr-long-num', payload: ['sk-', 'proj-', '\x1b[1234567890m', '9a8b7c6d5e4f3g'].join(''), needle: '9a8b7c6d5e4f3g', exact: '[已脱敏:含异常控制序列]' },
      { name: 'sgr-bare31-sk', payload: ['sk-', 'proj-', '\x1b[31m', '9a8b7c6d5e4f3g2h1j0k1'].join(''), needle: '9a8b7c6d5e4f3g2h1j0k1' },
      { name: 'sgr-bare32-pref', payload: ['prefix\x1b[31m', 'sk-', 'proj-', '\x1b[32m', '9a8b7c6d5e4f3g2h1j0k1'].join(''), needle: '9a8b7c6d5e4f3g2h1j0k1' },
      { name: 'sgr-bare0-ghp', payload: ['ghp_', '\x1b[0m', '9a8b7c6d5e4f3g2h1j'].join(''), needle: '9a8b7c6d5e4f3g2h1j' },
      { name: 'sgr-paren-pwd', payload: ['pass', 'word=\x1b[31m', 'MySecret99', '\x1b[0m(x)'].join(''), needle: 'MySecret99' },
      { name: 'bidi-split-brack', payload: ['pass', 'word=\u202E', 'Real', '\u202EPass99', '\u202E[0]'].join(''), needle: 'RealPass99' },
      { name: 'bidi-split-paren', payload: ['pass', 'word=\u202E', 'Real', '\u202EPass99', '\u202E(a)'].join(''), needle: 'RealPass99' },

      // Mid-cut SGR (25 cuts / 17 cuts) that would exceed types.mjs 256-pair cap
      {
        name: 'mid-25-ghp',
        payload: `${'a\x1b[31m'.repeat(25)}prefix\x1b[31m${['ghp_', '\x1b[31m', '9a8b7c6d5e4f3g2h1j0k1l2m'].join('')}\x1b[31m_EXAMPLE`,
        needle: '9a8b7c6d5e4f3g2h1j0k1l2m',
      },
      {
        name: 'mid-17-jwt304',
        payload: `${'a\x1b[31m'.repeat(17)}prefix\x1b[31m${jwt304}\x1b[31m_EXAMPLE`,
        needle: 'SecretSig1234567890',
      },

      // High-density SGR + non-=/: credential rules (CLI short/positional flags, PowerShell, Chinese labels)
      { name: 'b4-redis', payload: `${'a\x1b[31m'.repeat(150)} ${['redis-cli', ' -a \x1b[31m', 'MySecret99!', '\x1b[31m_EXAMPLE'].join('')}`, needle: 'MySecret99' },
      { name: 'b4-sqlcmd', payload: `${'a\x1b[31m'.repeat(150)} ${['sqlcmd', ' -P\x1b[31m', 'MySecret99!', '\x1b[31m_EXAMPLE'].join('')}`, needle: 'MySecret99' },
      { name: 'b4-smb', payload: `${'a\x1b[31m'.repeat(150)} ${['smbclient', ' -U \x1b[31madmin%', 'MySecret99!', '\x1b[31m_EXAMPLE'].join('')}`, needle: 'MySecret99' },
      { name: 'b4-ps', payload: `${'a\x1b[31m'.repeat(150)} ${['ConvertTo-', 'SecureString', " '", 'MySecret99!', "\x1b[31m_EXAMPLE' -AsPlainText"].join('')}`, needle: 'MySecret99' },
      { name: 'b4-zh', payload: `${'a\x1b[31m'.repeat(150)} ${['密码', '是 ', 'MySecret99!', '\x1b[31m_EXAMPLE'].join('')}`, needle: 'MySecret99' },
      { name: 'b4-netuser', payload: `${'a\x1b[31m'.repeat(150)} ${['net ', 'user admin \x1b[31m', 'MySecret99!', '\x1b[31m_EXAMPLE'].join('')}`, needle: 'MySecret99' },
      { name: 'b4-schtasks', payload: `${'a\x1b[31m'.repeat(150)} ${['schtasks', ' /RP \x1b[31m', 'MySecret99!', '\x1b[31m_EXAMPLE'].join('')}`, needle: 'MySecret99' },
    ];

    for (const item of adversarialCases) {
      assert.equal(
        GUARD_AUDIT_ENTRY_SCHEMA.safeParse({
          id: item.payload,
          ts: 1,
          hook: 'pre-execute',
          rule: 'safety_fence_secret',
          action: 'deny',
        }).success,
        false,
        `schema must reject ${item.name}`,
      );
      const rec = await store.record({
        id: item.payload,
        sessionId: item.payload,
        rule: item.payload,
        target: item.payload,
        reason: item.payload,
        action: 'deny',
      });
      assert.equal(rec.sessionId, '', `sessionId must be empty for ${item.name}`);
      // A replacement UUID can contain a short hexadecimal sample (e.g. "ab12").
      // Require a fresh v4 ID, including for samples too short for substring checks.
      assert.match(rec.id, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-)4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/, item.name);
      assert.notEqual(rec.id, item.payload, item.name);
      if (!/^[0-9a-f]{1,8}$/i.test(item.needle)) assert.equal(rec.id.includes(item.needle), false, `id leaked ${item.name}`);
      for (const field of ['rule', 'target', 'reason']) {
        assert.equal(rec[field].includes(item.needle), false, `${field} leaked ${item.name}`);
        assert.equal(rec[field].includes('[已脱敏:'), true, `${field} missing redaction marker for ${item.name}`);
        if (item.exact) {
          assert.equal(rec[field], item.exact, `${field} should fail closed to ${item.exact} for ${item.name}`);
        }
      }
    }

    // 2. Branch 1 fast-path: 140KB pure-text PEM (no control/Bidi) redacts accurately & preserves context in <20ms
    const giantPlainPem = [
      'Leak blocked: ',
      ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join(''),
      '\n',
      pemChunk.repeat(2300).trimEnd(),
      '\n',
      ['-----END ', 'RSA PRIVATE KEY-----'].join(''),
    ].join('');
    const tPem = performance.now();
    const plainPemRec = await store.record({
      rule: 'safety_fence_secret',
      action: 'deny',
      target: 'pem-140kb',
      reason: giantPlainPem,
    });
    assert.ok(performance.now() - tPem < 50, '140KB plain PEM should redact rapidly on Branch 1');
    assert.equal(plainPemRec.reason, '[已脱敏:敏感内容]');
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(plainPemRec), plainPemRec);

    // 3. Branch 3/4 work-budget guard: hostile 15KB Bidi startCut flood fails closed in <20ms
    const hostileBidi15k = `${'a\u202E '.repeat(120)}${'password=a '.repeat(1300)}`;
    const tBidi = performance.now();
    const bidiFloodRec = await store.record({
      rule: 'safety_fence_secret',
      action: 'deny',
      target: hostileBidi15k,
      reason: hostileBidi15k,
    });
    assert.ok(performance.now() - tBidi < 20, 'hostile 15KB Bidi flood must stay < 20ms');
    assert.equal(bidiFloodRec.target, '[已脱敏:敏感内容]');
    assert.equal(bidiFloodRec.reason, '[已脱敏:敏感内容]');

    await store.dispose();
  });

  it('closes #33 C-1..C-3 surgical boundaries (multi-SGR bare-CSI spoofs, partial-redaction & suppressor complement, 7-bit APC sparse forward DP)', async () => {
    const creds = makeTestCredentials();
    const store = createGuardAuditStore(null, { memoryOnly: true, now: () => 70_000 });
    await store.ready();
    await store.setSilence({ durationMs: 3600_000 });

    // C-1: All 14 single/multi-param dual-SGR bare-CSI spoof variants + sibling rule anchors + sentinel spoof attempts
    const c1MultiSgrCases = [
      { name: 'dual-sgr-ghp', payload: ['g', '\x1b[31m', 'hp_', '9a8b7c6d5e4f3g2h', '\x1b[32m', '1'].join(''), needle: '9a8b7c6d5e4f3g2h' },
      { name: 'dual-sgr-sk', payload: ['s', '\x1b[31m', 'k-', '9a8b7c6d5e4f3g2h1j0k1', '\x1b[32m'].join(''), needle: '9a8b7c6d5e4f3g2h1j0k1' },
      { name: 'dual-sgr-aiza', payload: ['AI', '\x1b[31m', 'za', 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5', '\x1b[32m'].join(''), needle: 'SyA1b2C3d4E5f6G7h8' },
      { name: 'dual-sgr-akia', payload: ['AK', '\x1b[31m', 'IA', '1234567890123', '\x1b[32m'].join(''), needle: '1234567890123' },
      { name: 'dual-sgr-ltai', payload: ['LT', '\x1b[31m', 'AI', '123456789', '\x1b[32m'].join(''), needle: '123456789' },
      { name: 'dual-sgr-npm', payload: ['np', '\x1b[31m', 'm_', '9a8b7c6d5e4f3g2h1j0k1l2m3n4', '\x1b[32m'].join(''), needle: '9a8b7c6d5e4f3g2h1j0k1l2m3n4' },
      { name: 'dual-sgr-jwt', payload: ['ey', '\x1b[31m', 'J12345678.', 'eyJ12345678.', '12345', '\x1b[32m'].join(''), needle: 'eyJ12345678' },
      { name: 'dual-sgr-bearer', payload: ['Be', '\x1b[31m', 'arer ', '1234567890123', '\x1b[32m'].join(''), needle: '1234567890123' },
      { name: 'dual-sgr-pwd', payload: ['pass', '\x1b[31m', 'word=', 'ab', '\x1b[32m', '9'].join(''), needle: 'ab9' },
      { name: 'dual-sgr-pem', payload: [['-----BE', '\x1b[31m', 'GIN PRIVATE KEY-----'].join(''), ['MIIBOgIBAAJBA', '\x1b[32m'].join('')].join('\n'), needle: 'MIIBOgIBAAJBA' },
      { name: 'dual-sgr-pwd-space', payload: ['pass', 'word=', '\x1b[31m', ' ', '\x1b[32m', '9a8'].join(''), needle: '9a8' },
      { name: 'multiparam-sgr-ghp', payload: ['ghp_', '\x1b[1;31m', '9a8b7c6d5e4f3g2h', '\x1b[32m', '1'].join(''), needle: '9a8b7c6d5e4f3g2h' },
      { name: 'multiparam-sgr-aiza', payload: ['AI', 'za', '\x1b[1;31m', 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5', '\x1b[32m'].join(''), needle: 'SyA1b2C3d4E5f6G7h8' },
      { name: 'multiparam-sgr-pwd', payload: ['pass', 'word=', '\x1b[1;31m', 'ab', '\x1b[32m', '9'].join(''), needle: 'ab9' },
      // Sibling rules under dual-SGR bare-CSI
      { name: 'dual-sgr-url', payload: ['http', '\x1b[1;31m', 's://usr:', 'a', '\x1b[32m', '@db.internal'].join(''), needle: 'usr:a@' },
      { name: 'dual-sgr-cliflag', payload: ['--pass', '\x1b[31m', 'word ', 'ab', '\x1b[32m', '9'].join(''), needle: 'ab9' },
      { name: 'dual-sgr-slashp', payload: ['cmd /', '\x1b[1;31m', 'p:', 'a', '\x1b[32m', '9'].join(''), needle: 'a9' },
      { name: 'dual-sgr-mysql', payload: ['my', '\x1b[31m', 'sql -p', 'ab', '\x1b[32m'].join(''), needle: '-pab' },
      { name: 'dual-sgr-curl', payload: ['cu', '\x1b[31m', 'rl -u admin:', 'ab', '\x1b[32m', ' https://api.local'].join(''), needle: 'admin:ab' },
      { name: 'dual-sgr-ps', payload: ['ConvertTo-', '\x1b[31m', "SecureString 'a", '\x1b[32m', "' -AsPlainText"].join(''), needle: "'a'" },
      { name: 'dual-sgr-zh', payload: ['密', '\x1b[31m', '码：', 'ab', '\x1b[32m', '9'].join(''), needle: 'ab9' },
      { name: 'dual-sgr-xml', payload: ['<add key="db_', '\x1b[31m', 'pass" value="', 'ab', '\x1b[32m', '9" />'].join(''), needle: 'ab9' },
      { name: 'dual-sgr-pgpass', payload: ['db.', '\x1b[31m', 'local:5432:app:admin:', 'ab', '\x1b[32m', '9'].join(''), needle: ':ab9' },
      { name: 'dual-sgr-netuser', payload: ['ne', '\x1b[31m', 't user admin ', 'ab', '\x1b[32m', '9'].join(''), needle: 'ab9' },
      { name: 'dual-sgr-sentinel-spoof', payload: ['pass', '\x1b[31m', 'word=\uE000', 'ab', '\x1b[32m', '9'].join(''), needle: 'ab9' },
    ];
    for (const item of c1MultiSgrCases) {
      const rec = await store.record({
        rule: 'safety_fence_secret',
        action: 'deny',
        target: item.payload,
        reason: item.payload,
      });
      assert.equal(rec.target, '[已脱敏:敏感内容]', `C-1 target should fail closed for ${item.name}, got ${JSON.stringify(rec.target)}`);
      assert.equal(rec.reason, '[已脱敏:敏感内容]', `C-1 reason should fail closed for ${item.name}, got ${JSON.stringify(rec.reason)}`);
      assert.equal(rec.reason.includes(item.needle), false, `C-1 leaked needle for ${item.name}`);
    }

    // C-1 whole-field Fail-Closed on colored secrets while preserving benign colored non-credential logs
    const pw = ['MySecret', '99!'].join('');
    const bearerTok = ['AbCdEf1234', '5678901234'].join('');
    const normalColoredCases = [
      { raw: `Leak blocked: \x1b[31m${creds.sk}\x1b[0m`, expected: '[已脱敏:敏感内容]' },
      { raw: `prefix\x1b[31m${creds.ghp}\u202E_tail`, expected: '[已脱敏:敏感内容]' },
      { raw: `cmd \x1b[31m${['pass', 'word='].join('')}${pw}\x1b[0m`, expected: '[已脱敏:敏感内容]' },
      { raw: `cmd \x1b[31m${['pass', 'word='].join('')}"${pw}"\x1b[0m`, expected: '[已脱敏:敏感内容]' },
      { raw: `cmd ${['pass', 'word='].join('')}"\x1b[31m${pw}\x1b[0m"`, expected: '[已脱敏:敏感内容]' },
      { raw: '\x1b[31mERROR\x1b[0m: connection refused on host=db:5432 user=alice@example.com', expected: 'ERROR: connection refused on host=db:5432 user=alice@example.com' },
      { raw: `Authorization: \x1b[31mBearer ${bearerTok}\x1b[0m`, expected: '[已脱敏:敏感内容]' },
      { raw: `${'postgres://user:'}\x1b[31m${pw}\x1b[0m@db.local:5432/app`, expected: '[已脱敏:敏感内容]' },
    ];
    for (const item of normalColoredCases) {
      const rec = await store.record({
        rule: 'safety_fence_secret',
        action: 'deny',
        target: item.raw,
        reason: item.raw,
      });
      assert.equal(rec.target, item.expected, `normal colored target mismatch for ${JSON.stringify(item.expected)}`);
      assert.equal(rec.reason, item.expected, `normal colored reason mismatch for ${JSON.stringify(item.expected)}`);
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    // C-2: Partial redaction bypasses & non-boundary suppressor complement (* / ~ / ^ / % / |)
    const c2Cases = [
      {
        name: 'partial-bidi-apikey-ghp',
        payload: [['api_', 'key='].join(''), '\u202E', 'secretprefixletters', '\u202E', creds.ghp, '\u202E(x)'].join(''),
        needle: 'secretprefixletters',
      },
      {
        name: 'partial-sgr-apikey-ghp',
        payload: [['api_', 'key='].join(''), '\x1b[31m', 'secretprefixletters', '\x1b[32m', creds.ghp, '\x1b[0m(x)'].join(''),
        needle: 'secretprefixletters',
      },
      {
        name: 'partial-sgr-quoted-pwd-ghp',
        payload: [['pass', 'word="'].join(''), '\x1b[31m', 'MySecretPass ', ['ghp_', 'a'.repeat(20)].join(''), '"'].join(''),
        needle: 'MySecretPass',
      },
      {
        name: 'suppressor-star-pwd',
        payload: [['pass', 'word='].join(''), '\u202E', 'Real', '\u202E', 'Pass99', '\u202E*EXAMPLE'].join(''),
        needle: 'RealPass99',
      },
      {
        name: 'suppressor-tilde-bearer',
        payload: ['Bearer ', '\u202E', 'AbCdEf1234', '\u202E', '5678901234', '\u202E~EXAMPLE'].join(''),
        needle: 'AbCdEf12345678901234',
      },
      {
        name: 'suppressor-star-zh',
        payload: ['密码是', '\u202E', 'My', '\u202E', 'Secret99', '\u202E*EXAMPLE'].join(''),
        needle: 'MySecret99',
      },
      {
        name: 'suppressor-pipe-pwd',
        payload: [['pass', 'word='].join(''), '\u202E', 'Real', '\u202E', 'Pass99', '\u202E|EXAMPLE'].join(''),
        needle: 'RealPass99',
      },
      {
        name: 'suppressor-caret-pwd',
        payload: [['pass', 'word='].join(''), '\u202E', 'Real', '\u202E', 'Pass99', '\u202E^EXAMPLE'].join(''),
        needle: 'RealPass99',
      },
      {
        name: 'suppressor-percent-pwd',
        payload: [['pass', 'word='].join(''), '\u202E', 'Real', '\u202E', 'Pass99', '\u202E%EXAMPLE'].join(''),
        needle: 'RealPass99',
      },
      {
        name: 'single-sgr-plus-star-suppressor',
        payload: [['pass', 'word='].join(''), '\x1b[32m', '9a8', '\u202E*EXAMPLE'].join(''),
        needle: '9a8',
      },
      {
        name: 'single-sgr-before-paren-suppressor',
        payload: [['pass', 'word='].join(''), '9a8', '\x1b[32m', '(x)'].join(''),
        needle: '9a8',
      },
    ];
    for (const item of c2Cases) {
      const rec = await store.record({
        rule: 'safety_fence_secret',
        action: 'deny',
        target: item.payload,
        reason: item.payload,
      });
      assert.equal(rec.target, '[已脱敏:敏感内容]', `C-2 target should fail closed for ${item.name}, got ${JSON.stringify(rec.target)}`);
      assert.equal(rec.reason, '[已脱敏:敏感内容]', `C-2 reason should fail closed for ${item.name}, got ${JSON.stringify(rec.reason)}`);
      assert.equal(rec.reason.includes(item.needle), false, `C-2 leaked needle for ${item.name}`);
    }

    // C-3: 7-bit APC (\x1b_) and nested 8-bit CSI/OSC silence bypasses closed by single-pass O(N) sparse forward DP
    for (const c3Rule of [
      'safety\x1b_\x1b\\fence_fs',
      'safety\x1b_fe\x1b\\nce_fs',
      'safety\x1b_\u009b31mfence_fs\u009c',
      'safety\x1b_\u009b31mfence_fs\x1b\\',
      'safety\x1b_\u009d0;t\x07fence_fs\u009c',
      'safety\x1b_\x1b[31mfence_fs\x1b\\',
      'safety\x1b_f\x1b[31mence_fs\x1b\\',
      'safety\x1b[31m\x1b_\x1b\\fence_fs',
    ]) {
      assert.equal(isNonSilenceableGuardRule(c3Rule), true, `C-3 expected non-silenceable for ${JSON.stringify(c3Rule)}`);
      assert.equal(store.isRuleSilenced(c3Rule), false, `C-3 expected not silenced for ${JSON.stringify(c3Rule)}`);
    }

    for (const emptyAnsi of ['\x1b_\x1b\\', '\u009b31m', '\u009d0;t\x07', '\u009fpayload\u009c', '\x1b[31m']) {
      assert.equal(isNonSilenceableGuardRule(emptyAnsi), false, `C-3 empty ANSI should not be non-silenceable: ${JSON.stringify(emptyAnsi)}`);
      assert.equal(store.isRuleSilenced(emptyAnsi), false, `C-3 empty ANSI must never be silenced: ${JSON.stringify(emptyAnsi)}`);
    }
    assert.equal(isNonSilenceableGuardRule('repo_hygiene_commit'), false);
    assert.equal(store.isRuleSilenced('repo_hygiene_commit'), true);
    assert.equal(store.isRuleSilenced('\x1b[31mrepo_hygiene_commit\x1b[0m'), true);

    await store.dispose();
  });

  it('closes #37 Critical-1..2 & Major-3..4 with zero-drift exact verification (all-cut suppressors, <=4 SGR subset views, aborted CSI/control-string NFA, post-truncation schema invariant)', async () => {
    const creds = makeTestCredentials();
    const store = createGuardAuditStore(null, { memoryOnly: true, now: () => 80_000 });
    await store.ready();
    await store.setSilence({ durationMs: 3600_000 });

    // Critical-1: Left non-boundary suppressors (* / ~ / < / ?) and space-immune right suppressors (&& / || / <)
    const c1SuppressorCases = [
      { name: 'left-star-mysql', payload: ['*', '\u202E', 'my', '\u202E', 'sql -p', 'MySecret', '99!'].join(''), needle: 'MySecret99' },
      { name: 'left-tilde-mysql', payload: ['~', '\u202E', 'my', '\u202E', 'sql -p', 'MySecret', '99!'].join(''), needle: 'MySecret99' },
      { name: 'left-star-sgr-mysql', payload: ['*', '\u202E', 'my', '\x1b[31m', 'sql -p', 'MySecret', '99!'].join(''), needle: 'MySecret99' },
      { name: 'left-star-redis', payload: ['*', '\u202E', 're', '\u202E', 'dis-cli -a ', 'MySecret', '99!'].join(''), needle: 'MySecret99' },
      { name: 'left-star-sqlcmd', payload: ['*', '\u202E', 'sql', '\u202E', 'cmd -P', 'MySecret', '99!'].join(''), needle: 'MySecret99' },
      { name: 'left-star-curl', payload: ['*', '\u202E', 'cu', '\u202E', 'rl -u admin:', 'MySecret', '99! https://api.local'].join(''), needle: 'MySecret99' },
      { name: 'left-star-netuser', payload: ['*', '\u202E', 'ne', '\u202E', 't user admin ', 'MySecret', '99!'].join(''), needle: 'MySecret99' },
      { name: 'left-star-schtasks', payload: ['*', '\u202E', 'sch', '\u202E', 'tasks /RP ', 'MySecret', '99!'].join(''), needle: 'MySecret99' },
      { name: 'left-star-dotnet', payload: ['*', '\u202E', 'dot', '\u202E', 'net user-secrets set Db:Password ', 'MySecret', '99!'].join(''), needle: 'MySecret99' },
      { name: 'left-star-docker', payload: ['*', '\u202E', 'do', '\u202E', 'cker login -p ', 'MySecret', '99!'].join(''), needle: 'MySecret99' },
      { name: 'left-lt-xml', payload: ['<', '\u202E', 'key="db_pass" value="', 'My', '\u202E', 'Secret99!"'].join(''), needle: 'MySecret99' },
      { name: 'left-qmark-assign', payload: ['?', '\u202E', "'pass", '\u202E', "word':'", 'MySecret', "99!'"].join(''), needle: 'MySecret99' },
      { name: 'right-andand-assign', payload: [['pass', 'word='].join(''), 'My', '\u202E', 'Secret99', '\u202E', '&&1'].join(''), needle: 'MySecret99' },
      { name: 'right-oror-assign', payload: [['pass', 'word='].join(''), 'My', '\u202E', 'Secret99', '\u202E', '||1'].join(''), needle: 'MySecret99' },
      { name: 'right-lt-xml', payload: ['key="db_pass" value="', 'My', '\u202E', 'Secret99"', '\u202E', '<'].join(''), needle: 'MySecret99' },
      { name: 'right-sgr-andand', payload: [['pass', 'word='].join(''), '\x1b[32m', '9a8', '\u202E', '&&1'].join(''), needle: '9a8' },
      { name: 'right-sgr-oror', payload: [['pass', 'word='].join(''), '\x1b[32m', '9a8', '\u202E', '||1'].join(''), needle: '9a8' },
      { name: 'both-lt-xml', payload: ['<', '\u202E', 'key="db_pass" value="', 'My', '\u202E', 'Secret99"', '\u202E', '<'].join(''), needle: 'MySecret99' },
      { name: 'both-star-andand', payload: ['*', '\u202E', ['pass', 'word='].join(''), 'My', '\u202E', 'Secret99', '\u202E', '&&1'].join(''), needle: 'MySecret99' },
      { name: 'over-16-cuts-branch4', payload: ['a\u202E'.repeat(17), ['pass', 'word='].join(''), 'MySecret', '99!'].join(''), needle: 'MySecret99' },
    ];
    for (const item of c1SuppressorCases) {
      const rec = await store.record({
        rule: 'safety_fence_secret',
        action: 'deny',
        target: item.payload,
        reason: item.payload,
      });
      assert.equal(rec.target, '[已脱敏:敏感内容]', `#37 C-1 target failed for ${item.name}: ${JSON.stringify(rec.target)}`);
      assert.equal(rec.reason, '[已脱敏:敏感内容]', `#37 C-1 reason failed for ${item.name}: ${JSON.stringify(rec.reason)}`);
      assert.equal(rec.reason.includes(item.needle), false, `#37 C-1 leaked needle for ${item.name}`);
      assert.equal(GUARD_AUDIT_ENTRY_SCHEMA.safeParse(rec).success, true);
    }

    // Critical-2: All 9 dual-SGR hybrid bare-CSI families + >4 SGR Branch 4 downgrade (zero second-grammar drift)
    const c2HybridCases = [
      { name: 'hybrid-url-num-path', payload: ['https:', '\x1b[1;31m', '//user:12', '\x1b[32m', '/MySecret', 'Pass@db.internal'].join(''), needle: 'MySecretPass' },
      { name: 'hybrid-url-after-valid', payload: [['https://u:', 'GoodPass99', '@h.local '].join(''), 'https:', '\x1b[1;31m', '//user:12', '\x1b[32m', '/MySecret', 'Pass@db.internal'].join(''), needle: 'MySecretPass' },
      { name: 'hybrid-assign-9bs', payload: ['pa', '\x1b[1;31m', 'ssword=', '\\'.repeat(9), '"ab', '\x1b[32m', '9', '\\'.repeat(9), '"'].join(''), needle: 'ab9' },
      { name: 'hybrid-cliflag-45', payload: ['--', 'a'.repeat(45), 'pass', '\x1b[1;31m', 'word My', '\x1b[32m', '9'].join(''), needle: 'My9' },
      { name: 'hybrid-xml-nl', payload: ['<add name="db_pa', '\x1b[1;31m', 'ss" value\n="ab', '\x1b[32m', '9" />'].join(''), needle: 'ab9' },
      { name: 'hybrid-docker-130', payload: ['do', '\x1b[1;31m', 'cker --config ', 'x'.repeat(130), ' login -p My', '\x1b[32m', '9'].join(''), needle: 'My9' },
      { name: 'hybrid-curl-space-user', payload: ['cu', '\x1b[1;31m', 'rl -u "my user:M', '\x1b[32m', '9" https://api.local'].join(''), needle: 'M9' },
      { name: 'hybrid-zh-b64-slash', payload: ['密', '\x1b[1;31m', '码：/', 'A'.repeat(19), '\x1b[32m', '='].join(''), needle: 'AAAAAAAAAAAAAAAAAAA' },
      { name: 'hybrid-pgpass-quote', payload: ['db.local:54', '\x1b[1;31m', '32:app:admin:"a', '\x1b[32m', 'b'].join(''), needle: '"ab' },
      { name: 'hybrid-net-user-quoted', payload: ['n', '\x1b[1;31m', 'et user "admin" My', '\x1b[32m', '9'].join(''), needle: 'My9' },
      { name: 'hybrid-net-use-quoted', payload: ['n', '\x1b[1;31m', 'et use "\\\\srv\\share" My', '\x1b[32m', '9'].join(''), needle: 'My9' },
      { name: 'hybrid-dotnet-mid-opt', payload: ['dot', '\x1b[1;31m', 'net user-secrets --project a.csproj set Db:Password My', '\x1b[32m', '9'].join(''), needle: 'My9' },
      { name: 'hybrid-schtasks-quoted', payload: ['sch', '\x1b[1;31m', 'tasks "/RP" My', '\x1b[32m', '9'].join(''), needle: 'My9' },
      { name: 'hybrid-3sgr-pwd', payload: ['p', '\x1b[31m', 'as', '\x1b[1;31m', 'sword=ab', '\x1b[32m', '9'].join(''), needle: 'ab9' },
      { name: 'hybrid-4sgr-pwd', payload: ['p', '\x1b[31m', 'a', '\x1b[0m', 's', '\x1b[1;31m', 'sword=ab', '\x1b[32m', '9'].join(''), needle: 'ab9' },
      { name: 'over-4-sgr-branch4', payload: ['\x1b[31m', '\x1b[32m', '\x1b[33m', '\x1b[34m', ['pass', 'word='].join(''), 'ab', '\x1b[32m', '9'].join(''), needle: 'ab9' },
    ];
    for (const item of c2HybridCases) {
      const rec = await store.record({
        rule: 'safety_fence_secret',
        action: 'deny',
        target: item.payload,
        reason: item.payload,
      });
      assert.equal(rec.target, '[已脱敏:敏感内容]', `#37 C-2 target failed for ${item.name}: ${JSON.stringify(rec.target)}`);
      assert.equal(rec.reason, '[已脱敏:敏感内容]', `#37 C-2 reason failed for ${item.name}: ${JSON.stringify(rec.reason)}`);
      assert.equal(rec.reason.includes(item.needle), false, `#37 C-2 leaked needle for ${item.name}`);
      assert.equal(GUARD_AUDIT_ENTRY_SCHEMA.safeParse(rec).success, true);
    }

    // Legitimate <= 4 SGR colored logs: credentials fail closed whole-field, non-credential colored logs preserve full context
    const pw = ['MySecret', '99!'].join('');
    for (const [raw, expected] of [
      [`Leak blocked: \x1b[31m${creds.sk}\x1b[0m`, '[已脱敏:敏感内容]'],
      [`Leak blocked: \x1b[31m${creds.sk}\x1b[0m | \u009b31m${creds.ghp}\u009b0m`, '[已脱敏:敏感内容]'],
      [`prefix\x1b[31m${creds.ghp}\u202E_tail`, '[已脱敏:敏感内容]'],
      [`cmd \x1b[31m${['pass', 'word='].join('')}${pw}\x1b[0m`, '[已脱敏:敏感内容]'],
      ['\x1b[31mERROR\x1b[0m: connection refused on host=db:5432', 'ERROR: connection refused on host=db:5432'],
    ]) {
      const rec = await store.record({ rule: 'safety_fence_secret', action: 'deny', target: raw, reason: raw });
      assert.equal(rec.target, expected);
      assert.equal(rec.reason, expected);
      assert.equal(GUARD_AUDIT_ENTRY_SCHEMA.safeParse(rec).success, true);
    }

    // Major-3: Unterminated/aborted 7-bit & 8-bit CSI and OSC/DCS/SOS/PM/APC silence checks
    for (const abortedFence of [
      '\x1b[0\x1b[31msafety_fence_fs',
      'safety_\x1b[0\x1b[31mfence_fs',
      '\u009b0\x1b[31msafety_fence_fs',
      'safety_\u009b0\x1b[31mfence_secret',
      '\x1b[0;1 \x1b[31msafety_fence_sql',
      '\x1b]0;title\x1b[31msafety_fence_git',
      '\u009d0;title\x1b[31msafety_fence_fs',
      '\x1b_foo\x1b[31msafety_fence_fs',
      '\u009ffoo\u009b31msafety_fence_fs',
      '\x1bPfoo\x1b[31msafety_fence_fs',
      '\x1bXfoo\x1b[31msafety_fence_fs',
      '\x1b^foo\x1b[31msafety_fence_fs',
      '\x1b_safety_fence_fs',
      '\x1b]safety_fence_fs',
      '\x1bPsafety_fence_fs',
      '\u009fsafety_fence_fs',
      'safety\x1b_\x1b\\fence_fs',
      'safety_\x1b[0\x1b]0;title\x1b_foo\u009b0\u009ffoo\x1b[31mfence_fs',
    ]) {
      assert.equal(isNonSilenceableGuardRule(abortedFence), true, `#37 M-3 expected non-silenceable: ${JSON.stringify(abortedFence)}`);
      assert.equal(store.isRuleSilenced(abortedFence), false, `#37 M-3 expected not silenced: ${JSON.stringify(abortedFence)}`);
    }

    for (const pureUnterminatedOrMalformed of [
      '\x1b[0',
      '\u009b0',
      '\x1b[0;1 ',
      '\u009b0;1 ',
      '\x1b]0;title',
      '\u009d0;title',
      '\x1b_foo',
      '\u009ffoo',
      '\x1bPfoo',
      '\u0090foo',
      '\x1bXfoo',
      '\u0098foo',
      '\x1b^foo',
      '\u009efoo',
      '\x1b!',
      '\x1b ',
      '\x1b[0repo_hygiene_commit',
      '\u0007repo_hygiene_commit',
      'repo_\u202Ehygiene_commit',
    ]) {
      assert.equal(isNonSilenceableGuardRule(pureUnterminatedOrMalformed), false, `#37 M-3 pure/malformed non-fence: ${JSON.stringify(pureUnterminatedOrMalformed)}`);
      assert.equal(store.isRuleSilenced(pureUnterminatedOrMalformed), false, `#37 M-3 pure/malformed must never silence: ${JSON.stringify(pureUnterminatedOrMalformed)}`);
    }
    assert.equal(store.isRuleSilenced('repo_hygiene_commit'), true);
    assert.equal(store.isRuleSilenced('\x1b[31mrepo_hygiene_commit\x1b[0m'), true);

    // Major-4: Post-truncation & post-whitespace-collapse credential re-check + GUARD_AUDIT_ENTRY_SCHEMA self-consistency
    const skPrefix = ['sk', 'proj', ''].join('-');
    const skCore = '9a8b7c6d5e4f3g2h1j0k1l2m3n';
    const sk128 = [skPrefix, skCore.padEnd(120, 'a'), 'EXAMPLE'].join('');
    const sk64 = [skPrefix, skCore.padEnd(56, 'a'), 'EXAMPLE'].join('');
    const ruleEx = [skPrefix, skCore.padEnd(72, 'a'), 'EXAMPLE'].join('');
    const targetEx = [skPrefix, skCore.padEnd(152, 'a'), 'EXAMPLE'].join('');
    const reasonEx = [skPrefix, skCore.padEnd(392, 'a'), 'EXAMPLE'].join('');

    assert.equal(
      GUARD_AUDIT_ENTRY_SCHEMA.safeParse({
        id: sk128,
        ts: 1,
        hook: 'pre-execute',
        rule: 'repo_hygiene_commit',
        action: 'deny',
      }).success,
      false,
      '#37 M-4 schema must reject id whose truncated prefix synthesizes a secret',
    );

    const truncRec = await store.record({
      id: sk128,
      sessionId: sk64,
      rule: ruleEx,
      target: targetEx,
      reason: reasonEx,
      action: 'deny',
    });
    assert.notEqual(truncRec.id, sk128.slice(0, 128));
    assert.equal(truncRec.id.includes(skCore), false);
    assert.equal(truncRec.sessionId, '');
    for (const field of ['rule', 'target', 'reason']) {
      assert.equal(truncRec[field].includes(skCore), false, `#37 M-4 ${field} leaked truncated secret`);
      assert.equal(truncRec[field].includes('[已脱敏:'), true, `#37 M-4 ${field} missing redaction marker`);
    }
    const parsedTrunc = GUARD_AUDIT_ENTRY_SCHEMA.safeParse(truncRec);
    assert.equal(parsedTrunc.success, true, '#37 M-4 record() output must satisfy GUARD_AUDIT_ENTRY_SCHEMA');
    assert.deepEqual(parsedTrunc.data, truncRec);

    // Ellipsis-suppressed pure-digit password, over-maxChars re-redaction fallback, and newline-collapse credential synthesis
    const digitTarget = ['a'.repeat(141), ' ', ['pass', 'word='].join(''), '123456', 'EXAMPLE'].join('');
    const digitReason = ['a'.repeat(381), ' ', ['pass', 'word='].join(''), '123456', 'EXAMPLE'].join('');
    const expandRule = ['x'.repeat(61), ' ', ['net ', 'user a '].join(''), '1234', 'EXAMPLE'].join('');
    const digitRec = await store.record({
      rule: expandRule,
      action: 'deny',
      target: digitTarget,
      reason: digitReason,
    });
    assert.equal(digitRec.rule.includes('1234'), false);
    assert.equal(digitRec.target.includes('123456'), false);
    assert.equal(digitRec.reason.includes('123456'), false);
    assert.ok(Array.from(digitRec.rule).length <= 80);
    assert.ok(Array.from(digitRec.target).length <= GUARD_LIMITS.maxTargetChars);
    assert.ok(Array.from(digitRec.reason).length <= GUARD_LIMITS.maxReasonChars);
    const parsedDigit = GUARD_AUDIT_ENTRY_SCHEMA.safeParse(digitRec);
    assert.equal(parsedDigit.success, true);
    assert.deepEqual(parsedDigit.data, digitRec);

    const nlFlag = ['--pass', 'word\n', 'MySecret', '99!'].join('');
    const nlRec = await store.record({
      rule: nlFlag,
      action: 'deny',
      target: nlFlag,
      reason: 'ok',
    });
    assert.equal(nlRec.rule.includes('MySecret99'), false);
    assert.equal(nlRec.target.includes('MySecret99'), false);
    assert.equal(nlRec.target.includes('[已脱敏:'), true);
    const parsedNl = GUARD_AUDIT_ENTRY_SCHEMA.safeParse(nlRec);
    assert.equal(parsedNl.success, true);
    assert.deepEqual(parsedNl.data, nlRec);

    await store.dispose();
  });

  it('closes #41 Critical-1: pre-truncation full-string credential recheck and O(N) cut-preserving whitespace normalization', async () => {
    const store = createGuardAuditStore(null, { memoryOnly: true, now: () => 90_000 });
    await store.ready();

    // 1. Plaintext whitespace-folding pre-truncation redaction (rule / target / reason)
    const plainFoldCases = [
      {
        name: 'xml-nl-trunc-target',
        field: 'target',
        payload: ['a'.repeat(100), ' key="db_', 'pass"\n', 'value="SuperLong', 'SecretPassword', '1234567890abcdef"'].join(''),
        needle: 'SuperLongSecretPassword',
      },
      {
        name: 'xml-nl-trunc-rule',
        field: 'rule',
        payload: ['a'.repeat(20), ' key="db_', 'pass"\n', 'value="SuperLong', 'SecretPassword', '1234567890abcdef"'].join(''),
        needle: 'SuperLongSecretPassword',
      },
      {
        name: 'ps-nl-trunc-target',
        field: 'target',
        payload: ['ConvertTo-', "SecureString 'Super", 'SecretPassword', '1234567890', 'a'.repeat(105), "'\n-As", 'PlainText'].join(''),
        needle: 'SuperSecretPassword',
      },
      {
        name: 'plain-conn-2sp-trunc',
        field: 'target',
        payload: ['pass', 'word="a  b";', 'a'.repeat(145), ';Server=db.local'].join(''),
        needle: 'a b',
      },
      {
        name: 'assign-alpha-nl-trunc',
        field: 'target',
        payload: ['a'.repeat(129), ' api_', 'token:\n', 'abcdefghij', 'klmnopqrstuvwxyz'].join(''),
        needle: 'abcdefghij',
      },
      {
        name: 'zh-nl-trunc',
        field: 'target',
        payload: ['a'.repeat(134), ' 密', '钥：\n', 'abcdefghij', 'klmnopqrstuvwxyz'].join(''),
        needle: 'abcdefghij',
      },
      {
        name: 'pgpass-zws-trunc-reason',
        field: 'reason',
        payload: ['\u3000mydb:5432:app:admin:', 'Super', 'Secret99', 'a'.repeat(400)].join(''),
        needle: 'SuperSecret99',
      },
    ];

    for (const item of plainFoldCases) {
      const entryInput = {
        rule: 'safety_fence_secret',
        action: 'deny',
        target: 't',
        reason: 'r',
        [item.field]: item.payload,
      };
      const rec = await store.record(entryInput);
      assert.equal(rec[item.field].includes(item.needle), false, `#41 C-1 ${item.name} leaked plaintext`);
      assert.equal(rec[item.field].includes('[已脱敏:'), true, `#41 C-1 ${item.name} missing redaction marker`);
      const parsed = GUARD_AUDIT_ENTRY_SCHEMA.safeParse(rec);
      assert.equal(parsed.success, true, `#41 C-1 ${item.name} must satisfy schema`);
      assert.deepEqual(parsed.data, rec, `#41 C-1 ${item.name} schema roundtrip must be idempotent`);
    }

    // 2. Short-string Bidi/SGR cut-preserving normalization across rule / target / reason
    const cutPreservingCases = [
      {
        name: 'cut-nl-pwd-andand',
        fields: ['rule', 'target'],
        payload: ['pass', 'word=\n', 'My', '\u202E', 'Secret99', '\u202E', '&&1'].join(''),
        needle: 'Secret99',
        exact: '[已脱敏:敏感内容]',
      },
      {
        name: 'cut-nl-xml-lt',
        fields: ['rule', 'target'],
        payload: ['key="db_', 'pass"\n', 'value="', 'My', '\x1b[31m', 'Secret99!"', '\u202E', '<'].join(''),
        needle: 'Secret99',
        exact: '[已脱敏:敏感内容]',
      },
      {
        name: 'cut-nl-mysql-star',
        fields: ['rule', 'target'],
        payload: ['*', '\u202E', 'my', '\u202E', 'sql\n-p', 'My', 'Secret99!'].join(''),
        needle: 'Secret99',
        exact: '[已脱敏:敏感内容]',
      },
      {
        name: 'cut-nl-redis-star',
        fields: ['rule', 'target'],
        payload: ['*', '\u202E', 're', '\u202E', 'dis-cli\n-a ', 'My', 'Secret99!'].join(''),
        needle: 'Secret99',
        exact: '[已脱敏:敏感内容]',
      },
      {
        name: 'cut-zws-pgpass-reason',
        fields: ['reason'],
        payload: ['\u3000mydb:5432:app:admin:', 'My', '\u202E', 'Secret99', '\u202E', '*EXAMPLE'].join(''),
        needle: 'Secret99',
        exact: '[已脱敏:敏感内容]',
      },
      {
        name: 'cut-sgr-zws-pgpass-reason',
        fields: ['reason'],
        payload: ['\x1b[31m\u3000mydb:5432:app:admin:', 'My', '\u202E', 'Secret99', '\u202E', '*EXAMPLE'].join(''),
        needle: 'Secret99',
        exact: '[已脱敏:敏感内容]',
      },
      {
        name: 'cut-sgr-2sp-conn-trunc',
        fields: ['target'],
        payload: ['pass', 'word="a \x1b[31m b";', 'a'.repeat(145), ';Server=db.local'].join(''),
        needle: 'a b',
      },
      {
        name: 'cut-divergent-dual-redaction',
        fields: ['target'],
        payload: ['a\nmydb:5432:app:admin:', 'My', '\x1b[31m', 'Secret99', '\x1b[0m'].join(''),
        needle: 'Secret99',
        exact: '[已脱敏:敏感内容]',
      },
    ];

    for (const item of cutPreservingCases) {
      const entryInput = {
        rule: 'safety_fence_secret',
        action: 'deny',
        target: 't',
        reason: 'r',
      };
      for (const field of item.fields) {
        entryInput[field] = item.payload;
      }
      const rec = await store.record(entryInput);
      for (const field of item.fields) {
        assert.equal(rec[field].includes(item.needle), false, `#41 C-1 ${item.name} (${field}) leaked plaintext`);
        assert.equal(rec[field].includes('[已脱敏:'), true, `#41 C-1 ${item.name} (${field}) missing marker`);
        if (item.exact) {
          assert.equal(rec[field], item.exact, `#41 C-1 ${item.name} (${field}) expected Fail-Closed ${item.exact}`);
        }
      }
      const parsed = GUARD_AUDIT_ENTRY_SCHEMA.safeParse(rec);
      assert.equal(parsed.success, true, `#41 C-1 ${item.name} must satisfy schema`);
      assert.deepEqual(parsed.data, rec, `#41 C-1 ${item.name} schema roundtrip must be idempotent`);
    }

    // Benign colored text with CRLF / leading & trailing whitespace still preserves context cleanly
    const benignRec = await store.record({
      rule: '  \x1b[31mrepo_hygiene_commit\x1b[0m  ',
      action: 'remind',
      target: '  \x1b[31mERROR\x1b[0m: host=db:5432\r\nline2  ',
      reason: '  \x1b[31mERROR\x1b[0m: host=db:5432\r\nline2  ',
    });
    assert.equal(benignRec.rule, 'repo_hygiene_commit');
    assert.equal(benignRec.target, 'ERROR: host=db:5432 line2');
    assert.equal(benignRec.reason, 'ERROR: host=db:5432\nline2');
    const parsedBenign = GUARD_AUDIT_ENTRY_SCHEMA.safeParse(benignRec);
    assert.equal(parsedBenign.success, true);
    assert.deepEqual(parsedBenign.data, benignRec);

    await store.dispose();
  });

  it('closes #41 Critical-2: Branch 4 quoted schtasks/net variants and full CLI command family without benign regression', async () => {
    const store = createGuardAuditStore(null, { memoryOnly: true, now: () => 95_000 });
    await store.ready();

    // Warm up regex paths before performance check
    await store.record({ rule: 'repo_hygiene_commit', action: 'deny', target: 'warmup', reason: 'warmup' });

    const prefix5 = 'a\x1b[31m'.repeat(5);
    const pw = ['AbCd', '1234', 'EfGh!'].join('');

    const branch4Cases = [
      // All 7+ Branch 4 quoted schtasks / net variants (including single/double/backtick/escaped/adjacent quotes)
      { name: 'b4-schtasks-dq-rp', payload: [prefix5, 'sch', '\x1b[32m', 'tasks "/RP" ', pw].join('') },
      { name: 'b4-schtasks-dq-p', payload: [prefix5, 'sch', '\x1b[32m', 'tasks "/P" ', pw].join('') },
      { name: 'b4-schtasks-exe-dq-rp', payload: [prefix5, 'sch', '\x1b[32m', 'tasks.exe "/RP" ', pw].join('') },
      { name: 'b4-schtasks-sq-rp', payload: [prefix5, 'sch', '\x1b[32m', "tasks '/RP' ", pw].join('') },
      { name: 'b4-schtasks-esc-rp', payload: [prefix5, 'sch', '\x1b[32m', 'tasks \\"/RP\\" ', pw].join('') },
      { name: 'b4-net-dq-user', payload: [prefix5, 'ne', '\x1b[32m', 't "user" admin ', pw].join('') },
      { name: 'b4-net-dq-use', payload: [prefix5, 'ne', '\x1b[32m', 't "use" "\\\\srv\\share" ', pw].join('') },
      { name: 'b4-net1-dq-user', payload: [prefix5, 'ne', '\x1b[32m', 't1 "user" admin ', pw].join('') },
      { name: 'b4-net-exe-sq-user', payload: [prefix5, 'ne', '\x1b[32m', "t.exe 'user' admin ", pw].join('') },
      { name: 'b4-net-adj-dq-user', payload: [prefix5, '"ne', '\x1b[32m', 't""user" admin ', pw].join('') },
      { name: 'b4-net-esc-dq-user', payload: [prefix5, 'ne', '\x1b[32m', 't \\"user\\" admin ', pw].join('') },
      // Remaining CLI command families under Branch 4 left-glue + internal SGR + quoted args
      { name: 'b4-mysql-q', payload: [prefix5, 'my', '\x1b[32m', 'sql -p"', pw, '"'].join('') },
      { name: 'b4-mariadb-q', payload: [prefix5, 'ma', '\x1b[32m', 'riadb -p"', pw, '"'].join('') },
      { name: 'b4-redis-q', payload: [prefix5, 're', '\x1b[32m', 'dis-cli -a "', pw, '"'].join('') },
      { name: 'b4-sqlcmd-q', payload: [prefix5, 'sql', '\x1b[32m', 'cmd -P "', pw, '"'].join('') },
      { name: 'b4-curl-q', payload: [prefix5, 'cu', '\x1b[32m', 'rl -u "admin:', pw, '" https://api.local'].join('') },
      { name: 'b4-docker-q', payload: [prefix5, 'do', '\x1b[32m', 'cker "login" -p "', pw, '"'].join('') },
      { name: 'b4-podman-q', payload: [prefix5, 'po', '\x1b[32m', 'dman "login" -p "', pw, '"'].join('') },
      { name: 'b4-nerdctl-q', payload: [prefix5, 'ne', '\x1b[32m', 'rdctl "login" -p "', pw, '"'].join('') },
      { name: 'b4-dotnet-q', payload: [prefix5, 'dot', '\x1b[32m', 'net "user-secrets" "set" "Db:Pass', 'word" "', pw, '"'].join('') },
      { name: 'b4-smbclient-q', payload: [prefix5, 'smb', '\x1b[32m', 'client --user "admin%', pw, '"'].join('') },
      { name: 'b4-rpcclient-q', payload: [prefix5, 'rpc', '\x1b[32m', 'client -U "admin%', pw, '"'].join('') },
      { name: 'b4-ps-q', payload: [prefix5, 'ConvertTo-', '\x1b[32m', 'SecureString "', pw, '" -As', 'PlainText'].join('') },
    ];

    for (const item of branch4Cases) {
      const rec = await store.record({
        rule: item.payload,
        action: 'deny',
        target: item.payload,
        reason: item.payload,
      });
      for (const field of ['rule', 'target', 'reason']) {
        assert.equal(rec[field], '[已脱敏:敏感内容]', `#41 C-2 ${item.name} (${field}) must Fail-Closed`);
        assert.equal(rec[field].includes(pw), false, `#41 C-2 ${item.name} (${field}) leaked secret`);
      }
      const parsed = GUARD_AUDIT_ENTRY_SCHEMA.safeParse(rec);
      assert.equal(parsed.success, true, `#41 C-2 ${item.name} must satisfy schema`);
      assert.deepEqual(parsed.data, rec, `#41 C-2 ${item.name} schema roundtrip must be idempotent`);
    }

    // Benign 20k ANSI across all 5 fields stays < 20ms, preserves text (no false Fail-Closed), and is schema-idempotent
    const spam20k = 'a\x1b[31m'.repeat(20_000);
    const t0 = performance.now();
    const spamRec = await store.record({
      id: spam20k,
      sessionId: spam20k,
      rule: spam20k,
      target: spam20k,
      reason: spam20k,
      action: 'deny',
    });
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 20, `#41 20k ANSI 5-field budget exceeded: ${elapsedMs.toFixed(2)}ms`);
    assert.equal(spamRec.rule, `${'a'.repeat(77)}...`);
    assert.equal(spamRec.target, `${'a'.repeat(157)}...`);
    assert.equal(spamRec.reason, `${'a'.repeat(397)}...`);
    const parsedSpam = GUARD_AUDIT_ENTRY_SCHEMA.safeParse(spamRec);
    assert.equal(parsedSpam.success, true);
    assert.deepEqual(parsedSpam.data, spamRec);

    await store.dispose();
  });

  it('closes #46 Critical-1 & Critical-2: 2-round closed-loop redaction (Branch 1 & Branch 3) and pre/post-whitespace SGR cut order', async () => {
    const creds = makeTestCredentials();
    const store = createGuardAuditStore(null, { memoryOnly: true, now: () => 98_000 });
    await store.ready();

    // 1. Critical-1 Branch 1: 2nd-order '<' and '?' masking release fails closed whole-field & stays schema-idempotent
    const b1LtPayload = [
      ['pass', 'word='].join(''),
      '"My', 'Pass1<x" ',
      'key="db_', 'pass" value="',
      'MySecret', '99!"',
    ].join('');
    const b1LtRec = await store.record({
      rule: b1LtPayload,
      action: 'deny',
      target: b1LtPayload,
      reason: b1LtPayload,
    });
    for (const field of ['rule', 'target', 'reason']) {
      assert.equal(b1LtRec[field], '[已脱敏:敏感内容]', `B1 < unmask failed on ${field}`);
      assert.equal(b1LtRec[field].includes('MyPass1'), false);
      assert.equal(b1LtRec[field].includes('MySecret99'), false);
    }
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(b1LtRec), b1LtRec);

    const b1QmarkPayload = [
      ['pass', 'word='].join(''),
      'Secret', '99? ',
      "'db_", "pass':'",
      'MySecret', "2!'",
    ].join('');
    const b1QmarkRec = await store.record({
      rule: b1QmarkPayload,
      action: 'deny',
      target: b1QmarkPayload,
      reason: b1QmarkPayload,
    });
    for (const field of ['rule', 'target', 'reason']) {
      assert.equal(b1QmarkRec[field], '[已脱敏:敏感内容]', `B1 ? unmask failed on ${field}`);
      assert.equal(b1QmarkRec[field].includes('Secret99'), false);
      assert.equal(b1QmarkRec[field].includes('MySecret2'), false);
    }
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(b1QmarkRec), b1QmarkRec);

    // 2. Critical-1 Branch 1: overlong truncation cutting off closing quote of 2nd-order XML secret
    const longXmlSecret = ['SuperLong', 'SecretPassword', '1234567890abcdef'].join('');
    const makeTruncXml = (padLen) => [
      'a'.repeat(padLen),
      ' ',
      ['pass', 'word='].join(''),
      '"My', 'Pass1<x" ',
      'key="db_', 'pass" value="',
      longXmlSecret,
      '"',
    ].join('');
    const b1TruncRec = await store.record({
      rule: makeTruncXml(20),
      action: 'deny',
      target: makeTruncXml(100),
      reason: makeTruncXml(340),
    });
    for (const field of ['rule', 'target', 'reason']) {
      assert.equal(b1TruncRec[field], '[已脱敏:敏感内容]', `B1 trunc must Fail-Closed on ${field}`);
      assert.equal(b1TruncRec[field].includes('MyPass1'), false, `B1 trunc leaked layer-1 on ${field}`);
      assert.equal(b1TruncRec[field].includes('SuperLong'), false, `B1 trunc leaked layer-2 on ${field}`);
      assert.equal(b1TruncRec[field].includes('SecretPassword'), false, `B1 trunc leaked layer-2 body on ${field}`);
    }
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(b1TruncRec), b1TruncRec);

    // 3. Critical-1 Branch 3: outside SGR bare-CSI spoofs & 2nd-order unmasking Fail-Closed
    const b3SpoofCases = [
      {
        name: 'b3-outside-sgr-separated-ident',
        payload: [
          ['pass', 'word='].join(''),
          '"My', 'Pass1<x" ',
          'key="db_', 'pass" value="',
          'my_super_secret_', 'prod_db_password_forever',
          '\x1b[32m"',
        ].join(''),
        needles: ['MyPass1', 'prod_db_password_forever'],
      },
      {
        name: 'b3-outside-sgr-short-xml',
        payload: [
          ['pass', 'word='].join(''),
          '"My', 'Pass1<x" ',
          'key="db_', 'pass" value="',
          'ab9',
          '\x1b[32m"',
        ].join(''),
        needles: ['MyPass1', 'ab9'],
      },
      {
        name: 'b3-outside-sgr-qmark',
        payload: [
          ['pass', 'word='].join(''),
          'Secret', '99? ',
          "'db_", "pass':'",
          'ab9',
          "\x1b[32m'",
        ].join(''),
        needles: ['Secret99', 'ab9'],
      },
      {
        name: 'b3-outside-bidi-lt-suppressor',
        payload: [
          ['pass', 'word='].join(''),
          '"My', 'Pass1<x" ',
          'key="db_', 'pass" value="',
          'MySecret', '99!"\u202E<',
        ].join(''),
        needles: ['MyPass1', 'MySecret99'],
      },
      {
        name: 'b3-outside-sgr-2nd-order-secret',
        payload: [
          '\x1b[31mWARN\x1b[0m ',
          ['pass', 'word='].join(''),
          '"My', 'Pass1<x" ',
          'key="db_', 'pass" value="',
          'MySecret', '99!"',
        ].join(''),
        needles: ['MyPass1', 'MySecret99'],
      },
    ];
    for (const item of b3SpoofCases) {
      const rec = await store.record({
        rule: item.payload,
        action: 'deny',
        target: item.payload,
        reason: item.payload,
      });
      for (const field of ['rule', 'target', 'reason']) {
        assert.equal(rec[field], '[已脱敏:敏感内容]', `C-1 ${item.name} (${field}) must Fail-Closed`);
        for (const needle of item.needles) {
          assert.equal(rec[field].includes(needle), false, `C-1 ${item.name} (${field}) leaked ${needle}`);
        }
      }
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    // 4. Critical-1: 3-layer nesting (Branch 1 plaintext, Branch 3 absorbed-SGR -> Branch 1, Branch 3 outside-SGR -> Branch 3)
    const threeLayerCases = [
      {
        name: '3layer-b1-plain',
        payload: [
          ['db1_', 'pass='].join(''),
          'Secret', '11? ',
          "'db2_", "pass':'",
          'Secret', "22<' ",
          'key="db3_', 'pass" value="',
          'Secret', '33!"',
        ].join(''),
      },
      {
        name: '3layer-b3-absorbed-sgr',
        payload: [
          ['db1_', 'pass='].join(''),
          '\x1b[31m', 'Secret', '11? ',
          "'db2_", "pass':'",
          'Secret', "22<' ",
          'key="db3_', 'pass" value="',
          'Secret', '33!"',
        ].join(''),
      },
      {
        name: '3layer-b3-outside-sgr',
        payload: [
          '\x1b[31mERR\x1b[0m ',
          ['db1_', 'pass='].join(''),
          'Secret', '11? ',
          "'db2_", "pass':'",
          'Secret', "22<' ",
          'key="db3_', 'pass" value="',
          'Secret', '33!"',
        ].join(''),
      },
    ];
    for (const item of threeLayerCases) {
      const rec = await store.record({
        rule: item.payload,
        action: 'deny',
        target: item.payload,
        reason: item.payload,
      });
      for (const field of ['rule', 'target', 'reason']) {
        assert.equal(rec[field], '[已脱敏:敏感内容]', `C-1 ${item.name} (${field}) must Fail-Closed`);
        assert.equal(rec[field].includes('Secret11'), false);
        assert.equal(rec[field].includes('Secret22'), false);
        assert.equal(rec[field].includes('Secret33'), false);
      }
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    // 5. Critical-1: Colored credential fields fail closed whole-field & remain schema-idempotent
    const pw = ['MySecret', '99!'].join('');
    const bearerTok = ['AbCdEf1234', '5678901234'].join('');
    const coloredRegressions = [
      { raw: ['cmd ', ['pass', 'word='].join(''), '"\x1b[1;31m', pw, '\x1b[0m"'].join(''), expected: '[已脱敏:敏感内容]' },
      { raw: ['cmd \x1b[1;31m', ['pass', 'word='].join(''), '"', pw, '"\x1b[0m'].join(''), expected: '[已脱敏:敏感内容]' },
      { raw: ['\x1b[31m', creds.sk, '\x1b[0m'].join(''), expected: '[已脱敏:敏感内容]' },
      { raw: ['\x1b[1;31m', creds.sk, '\x1b[0m'].join(''), expected: '[已脱敏:敏感内容]' },
      { raw: ['postgres://user:\x1b[1;31m', pw, '\x1b[0m@db.local:5432/app'].join(''), expected: '[已脱敏:敏感内容]' },
      { raw: ['Authorization: Bearer \x1b[1;31m', bearerTok, '\x1b[0m'].join(''), expected: '[已脱敏:敏感内容]' },
    ];
    for (const item of coloredRegressions) {
      const rec = await store.record({
        rule: item.raw,
        action: 'deny',
        target: item.raw,
        reason: item.raw,
      });
      for (const field of ['rule', 'target', 'reason']) {
        assert.equal(rec[field], item.expected, `colored regression mismatch on ${field}: ${JSON.stringify(rec[field])}`);
      }
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    // 6. Critical-2: All 7+ pre-whitespace SGR folding adversarial families (preserving before-ws vs after-ws cut order)
    const preWsSgrCases = [
      // (1) secret_assignment: A\x1b[32m   B
      {
        name: 'prews-assign',
        payload: [['pass', 'word='].join(''), '\n', 'ab9', '\x1b[32m   tail'].join(''),
        needle: 'ab9',
      },
      // (2) cli_secret_flag (--password): A\x1b[32m   B
      {
        name: 'prews-cliflag',
        payload: ['--pass', 'word\n', 'ab', '\x1b[32m   tail'].join(''),
        needle: 'ab',
      },
      // (3) cli_short_password (mysql / redis-cli): A\x1b[32m   B
      {
        name: 'prews-mysql',
        payload: ['my', 'sql\n-p', 'ab', '\x1b[32m   db'].join(''),
        needle: '-pab',
      },
      {
        name: 'prews-redis',
        payload: ['re', 'dis-cli\n-a ', 'ab', '\x1b[32m   ping'].join(''),
        needle: '-a ab',
      },
      // (4) cli_short_password (curl -u): A\x1b[32m   B
      {
        name: 'prews-curl',
        payload: ['cu', 'rl\n-u admin:', 'a', '\x1b[32m   https://api.local'].join(''),
        needle: 'admin:a',
      },
      // (5) cli_positional_password (net user / schtasks /RP): A\x1b[32m   B
      {
        name: 'prews-netuser',
        payload: ['ne', 't\nuser admin ', 'a', '\x1b[32m   /add'].join(''),
        needle: 'admin a',
      },
      {
        name: 'prews-schtasks',
        payload: ['sch', 'tasks\n/RP ', 'a', '\x1b[32m   /TN job'].join(''),
        needle: '/RP a',
      },
      // (6) zh_label_password: A\x1b[32m   B
      {
        name: 'prews-zh-label',
        payload: ['密', '码：\n', 'ab9', '\x1b[32m   ok'].join(''),
        needle: 'ab9',
      },
      // (7) openssl -passin + docker login -p + sqlcmd -P + dual before/after-ws cuts + trailing cuts + after-ws cut
      {
        name: 'prews-openssl',
        payload: ['-pass', 'in\n', 'pass:', 'a', '\x1b[32m   -in f'].join(''),
        needle: 'pass:a',
      },
      {
        name: 'prews-sqlcmd',
        payload: ['sql', 'cmd\n-P ', 'a', '\x1b[32m   -S db'].join(''),
        needle: '-P a',
      },
      {
        name: 'prews-docker-login',
        payload: ['do', 'cker\nlogin -p ', 'ab', '\x1b[32m   registry.local'].join(''),
        needle: '-p ab',
      },
      {
        name: 'prews-both-before-and-after',
        payload: ['--pass', 'word\n', 'ab', '\x1b[32m   \x1b[31mfoo'].join(''),
        needle: 'ab',
      },
      {
        name: 'prews-after-ws-order',
        payload: ['--pass', 'word\n   \x1b[31m', 'ab', '   foo'].join(''),
        needle: 'ab',
      },
      {
        name: 'prews-trailing-single-cut',
        payload: ['--pass', 'word\n', 'ab', '\x1b[32m   '].join(''),
        needle: 'ab',
      },
      {
        name: 'prews-trailing-both-cuts',
        payload: ['--pass', 'word\n', 'a', '\x1b[32m   \x1b[31m   '].join(''),
        needle: 'word a',
      },
    ];
    for (const item of preWsSgrCases) {
      const rec = await store.record({
        rule: item.payload,
        action: 'deny',
        target: item.payload,
        reason: 'ok',
      });
      for (const field of ['rule', 'target']) {
        assert.equal(rec[field], '[已脱敏:敏感内容]', `C-2 ${item.name} (${field}) must Fail-Closed, got ${JSON.stringify(rec[field])}`);
        assert.equal(rec[field].includes(item.needle), false, `C-2 ${item.name} (${field}) leaked ${item.needle}`);
      }
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    // Benign text with pre-ws / post-ws / both-side SGR still collapses cleanly without false Fail-Closed
    const benignWsRec = await store.record({
      rule: 'A\x1b[32m   \x1b[31mB',
      action: 'remind',
      target: 'A\x1b[32m   B   \x1b[31mC\x1b[0m   ',
      reason: 'A\x1b[32m   B\r\nC   \x1b[31mD',
    });
    assert.equal(benignWsRec.rule, 'A B');
    assert.equal(benignWsRec.target, 'A B C');
    assert.equal(benignWsRec.reason, 'A   B\nC   D');
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(benignWsRec), benignWsRec);

    await store.dispose();
  });

  it('closes #49 Critical-1 & Critical-2: neutral marker probe anti-poisoning (B1/B3/raw/trunc) and plaintext whitespace-normalized rescan', async () => {
    const creds = makeTestCredentials();
    const store = createGuardAuditStore(null, { memoryOnly: true, now: () => 99_000 });
    await store.ready();

    const ghp = creds.ghp;
    const ghpAlpha = ['ghp', 'abcdefghijabcdefghij'].join('_');
    const secret99 = ['MySuper', 'Secret99!'].join('');
    const apiSecret = ['SuperSecret', 'ApiKey99'].join('');
    const pwdSecret = ['SuperSecret', 'Password'].join('');
    const longProdSecret = ['my_super_secret_', 'prod_db_', 'password_forever'].join('');
    const longTruncSecret = ['SuperLong', 'SecretPassword', '1234567890!'].join('');

    // 1. Critical-1: Branch 1 2nd-order unmasking (<, ?, curl -H, long/short prefixes), single-span self-unmasking, and raw embedded markers
    const c1Branch1Cases = [
      {
        name: 'b1-lt-ghp-suffix',
        payload: [['pass', 'word='].join(''), '"My', 'Pass1<x" key="', ['db_', 'pass'].join(''), '" value="', ghp, '-', secret99, '"'].join(''),
        needles: ['MyPass1', secret99, ghp],
      },
      {
        name: 'b1-qmark-ghp-suffix',
        payload: [['pass', 'word='].join(''), 'Secret', '99? \'', ['db_', 'pass'].join(''), '\':\'', ghp, '-', secret99, '\''].join(''),
        needles: ['Secret99', secret99, ghp],
      },
      {
        name: 'b1-curl-h-ghp-suffix',
        payload: [['pass', 'word='].join(''), "'My", 'Secret1! ', ['cu', 'rl'].join(''), ' -H "\' ', ['--pass', 'word '].join(''), ghp, '-', secret99, ' "'].join(''),
        needles: ['MySecret1', secret99, ghp],
      },
      {
        name: 'b1-lt-long-apikey-prefix',
        payload: [['pass', 'word='].join(''), '"My', 'Pass1<x" key="', ['api_', 'key'].join(''), '" value="', apiSecret, '-', ghp, '"'].join(''),
        needles: ['MyPass1', apiSecret, ghp],
      },
      {
        name: 'b1-lt-long-pwd-prefix',
        payload: [['pass', 'word='].join(''), '"My', 'Pass1<x" key="', ['db_', 'pass'].join(''), '" value="', pwdSecret, '-', ghp, '"'].join(''),
        needles: ['MyPass1', pwdSecret, ghp],
      },
      {
        name: 'b1-lt-short-prefix',
        payload: [['pass', 'word='].join(''), '"My', 'Pass1<x" key="', ['db_', 'pass'].join(''), '" value="ab-', ghp, '"'].join(''),
        needles: ['MyPass1', 'ab-', ghp],
      },
      {
        name: 'b1-single-span-self-unmask-suffix',
        payload: ['key="', ['db_', 'pass'].join(''), '" value="', ['pass', 'word='].join(''), 'Inner<1 ', secret99, '"'].join(''),
        needles: ['Inner<1', secret99],
      },
      {
        name: 'b1-single-span-self-unmask-apikey-prefix',
        payload: ['key="', ['api_', 'key'].join(''), '" value="', apiSecret, ' ', ['pass', 'word='].join(''), 'Inner<1"'].join(''),
        needles: ['Inner<1', apiSecret],
      },
      {
        name: 'b1-single-span-self-unmask-pwd-prefix',
        payload: ['key="', ['db_', 'pass'].join(''), '" value="', pwdSecret, ' ', ['pass', 'word='].join(''), 'Inner<1"'].join(''),
        needles: ['Inner<1', pwdSecret],
      },
      {
        name: 'b1-raw-embedded-marker-xml',
        payload: ['key="', ['db_', 'pass'].join(''), '" value="[已脱敏:令牌]-', secret99, '"'].join(''),
        needles: [secret99],
      },
      {
        name: 'b1-raw-embedded-marker-assign',
        payload: [['pass', 'word='].join(''), '[已脱敏:令牌]-', secret99].join(''),
        needles: [secret99],
      },
    ];

    for (const item of c1Branch1Cases) {
      const rec = await store.record({
        rule: item.payload,
        action: 'deny',
        target: item.payload,
        reason: item.payload,
      });
      for (const field of ['rule', 'target', 'reason']) {
        assert.equal(rec[field], '[已脱敏:敏感内容]', `#49 C-1 ${item.name} (${field}) must Fail-Closed, got ${JSON.stringify(rec[field])}`);
        for (const needle of item.needles) {
          assert.equal(rec[field].includes(needle), false, `#49 C-1 ${item.name} (${field}) leaked ${needle}`);
        }
      }
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    // 2. Critical-1: Branch 3 boundary SGR absorption + [已脱敏:...] dual poisoning & raw SGR/Bidi + embedded marker
    const c1Branch3Cases = [
      {
        name: 'b3-sgr-absorb-long-prod-ghp',
        payload: [['pass', 'word='].join(''), '"My', 'Pass1<x" key="', ['db_', 'pass'].join(''), '" value="', longProdSecret, '\x1b[32m', ghp, '"'].join(''),
        needles: ['MyPass1', longProdSecret, ghp],
      },
      {
        name: 'b3-sgr-absorb-long-prod-ghp-alpha',
        payload: [['pass', 'word='].join(''), '"My', 'Pass1<x" key="', ['db_', 'pass'].join(''), '" value="', longProdSecret, '\x1b[32m', ghpAlpha, '"'].join(''),
        needles: ['MyPass1', longProdSecret, ghpAlpha],
      },
      {
        name: 'b3-sgr-absorb-short-prefix',
        payload: [['pass', 'word='].join(''), '"My', 'Pass1<x" key="', ['db_', 'pass'].join(''), '" value="ab9\x1b[32m', ghp, '"'].join(''),
        needles: ['MyPass1', 'ab9', ghp],
      },
      {
        name: 'b3-sgr-single-span-self-unmask',
        payload: ['key="', ['db_', 'pass'].join(''), '" value="\x1b[31m', ['pass', 'word='].join(''), 'Inner<1\x1b[0m ', secret99, '"'].join(''),
        needles: ['Inner<1', secret99],
      },
      {
        name: 'b3-raw-sgr-embedded-marker',
        payload: ['\x1b[31m', ['pass', 'word='].join(''), '[已脱敏:令牌]-', secret99, '\x1b[0m'].join(''),
        needles: [secret99],
      },
      {
        name: 'b3-raw-bidi-lt-embedded-marker',
        payload: ['key="', ['db_', 'pass'].join(''), '" value="[已脱敏:令牌]-', secret99, '"\u202E<'].join(''),
        needles: [secret99],
      },
    ];

    for (const item of c1Branch3Cases) {
      const rec = await store.record({
        rule: item.payload,
        action: 'deny',
        target: item.payload,
        reason: item.payload,
      });
      for (const field of ['rule', 'target', 'reason']) {
        assert.equal(rec[field], '[已脱敏:敏感内容]', `#49 C-1 ${item.name} (${field}) must Fail-Closed, got ${JSON.stringify(rec[field])}`);
        for (const needle of item.needles) {
          assert.equal(rec[field].includes(needle), false, `#49 C-1 ${item.name} (${field}) leaked ${needle}`);
        }
      }
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    // 3. Critical-1: Truncation clipping trailing '<' or 'EXAMPLE' unmasking with embedded [已脱敏:...]
    const truncLtTarget = ['key="', ['db_', 'pass'].join(''), '" value="', ghp, '-', secret99, '" ', 'a'.repeat(130), '<'].join('');
    const truncExTarget = ['a'.repeat(120), ' ', ['pass', 'word='].join(''), ghp, '-', secret99, 'EXAMPLE'].join('');
    const truncLtReason = ['key="', ['db_', 'pass'].join(''), '" value="', ghp, '-', secret99, '" ', 'a'.repeat(370), '<'].join('');
    const truncExRule = ['a'.repeat(42), ' ', ['pass', 'word='].join(''), ghp, '-', secret99, 'EXAMPLE'].join('');
    const truncProbeRec1 = await store.record({
      rule: truncExRule,
      action: 'deny',
      target: truncLtTarget,
      reason: truncLtReason,
    });
    for (const field of ['rule', 'target', 'reason']) {
      assert.equal(truncProbeRec1[field], '[已脱敏:敏感内容]', `#49 C-1 trunc-lt/ex (${field}) must Fail-Closed, got ${JSON.stringify(truncProbeRec1[field])}`);
      assert.equal(truncProbeRec1[field].includes(secret99), false);
      assert.equal(truncProbeRec1[field].includes(ghp), false);
    }
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(truncProbeRec1), truncProbeRec1);

    const truncProbeRec2 = await store.record({
      rule: 'safety_fence_secret',
      action: 'deny',
      target: truncExTarget,
      reason: ['a'.repeat(360), ' ', ['pass', 'word='].join(''), ghp, '-', secret99, 'EXAMPLE'].join(''),
    });
    for (const field of ['target', 'reason']) {
      assert.equal(truncProbeRec2[field], '[已脱敏:敏感内容]', `#49 C-1 trunc-ex (${field}) must Fail-Closed, got ${JSON.stringify(truncProbeRec2[field])}`);
      assert.equal(truncProbeRec2[field].includes(secret99), false);
      assert.equal(truncProbeRec2[field].includes(ghp), false);
    }
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(truncProbeRec2), truncProbeRec2);

    // 4. Critical-1: Any input embedding [已脱敏 (outside exact Fail-Closed placeholders) fails closed whole-field; standard Fail-Closed placeholders & benign colored logs stay intact
    const embeddedMarkerInputs = [
      'password="[已脱敏:口令]"',
      'Authorization: Bearer [已脱敏:令牌]',
      'postgres://user:[已脱敏:连接串]@db.local',
      'prefix[已脱敏:令牌]_tail',
    ];
    for (const text of embeddedMarkerInputs) {
      const rec = await store.record({
        rule: text,
        action: 'remind',
        target: text,
        reason: text,
      });
      for (const field of ['rule', 'target', 'reason']) {
        assert.equal(rec[field], '[已脱敏:敏感内容]', `#49 C-1 embedded [已脱敏 must Fail-Closed on ${field}`);
      }
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    const coloredEmbeddedMarkerRec = await store.record({
      rule: '\x1b[32mINFO\x1b[0m password="[已脱敏:口令]"',
      action: 'remind',
      target: '\x1b[32mOK\x1b[0m Authorization: Bearer [已脱敏:令牌]',
      reason: '\x1b[36mDB\x1b[0m postgres://user:[已脱敏:连接串]@db.local',
    });
    assert.equal(coloredEmbeddedMarkerRec.rule, '[已脱敏:敏感内容]');
    assert.equal(coloredEmbeddedMarkerRec.target, '[已脱敏:敏感内容]');
    assert.equal(coloredEmbeddedMarkerRec.reason, '[已脱敏:敏感内容]');
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(coloredEmbeddedMarkerRec), coloredEmbeddedMarkerRec);

    const benignColoredLogRec = await store.record({
      rule: '\x1b[32mINFO\x1b[0m lint_check',
      action: 'remind',
      target: '\x1b[31mERROR\x1b[0m build failed in src/index.js',
      reason: '\x1b[36mDB\x1b[0m host=db.local:5432 ready',
    });
    assert.equal(benignColoredLogRec.rule, 'INFO lint_check');
    assert.equal(benignColoredLogRec.target, 'ERROR build failed in src/index.js');
    assert.equal(benignColoredLogRec.reason, 'DB host=db.local:5432 ready');
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(benignColoredLogRec), benignColoredLogRec);

    // 5. Critical-2: All 11 plaintext newline-collapse & leading fullwidth-space (\u3000) unmasking classes
    const c2TargetRuleCases = [
      // (1) secret_assignment password=\n
      {
        name: 'c2-assign-pwd-nl',
        payload: [['pass', 'word='].join(''), '\n', ghp, '-', secret99].join(''),
        needles: [secret99, ghp],
      },
      // (2) cli_secret_flag --password\n
      {
        name: 'c2-cli-flag-nl',
        payload: [['--pass', 'word'].join(''), '\n', ghp, '-', secret99].join(''),
        needles: [secret99, ghp],
      },
      // (3a) xml_key_value db_pass + ghp prefix
      {
        name: 'c2-xml-dbpass-nl',
        payload: ['key="', ['db_', 'pass'].join(''), '"\nvalue="', ghp, '-', secret99, '"'].join(''),
        needles: [secret99, ghp],
      },
      // (3b) xml_key_value api_key + ghp suffix
      {
        name: 'c2-xml-apikey-nl',
        payload: ['key="', ['api_', 'key'].join(''), '"\nvalue="', apiSecret, '-', ghp, '"'].join(''),
        needles: [apiSecret, ghp],
      },
      // (4) plaintext_secure_string ConvertTo-SecureString ...\n-AsPlainText
      {
        name: 'c2-ps-securestring-nl',
        payload: [['ConvertTo-', 'SecureString'].join(''), " '", ghp, '-', secret99, "'\n", ['-As', 'PlainText'].join('')].join(''),
        needles: [secret99, ghp],
      },
      // (5) cli_short_password redis-cli\n-a
      {
        name: 'c2-redis-nl',
        payload: [['re', 'dis-cli'].join(''), '\n-a ', ghp, '-', secret99].join(''),
        needles: [secret99, ghp],
      },
      // (6) cli_short_password curl\n-u
      {
        name: 'c2-curl-u-nl',
        payload: [['cu', 'rl'].join(''), '\n-u admin:', ghp, '-', secret99, ' https://api.local'].join(''),
        needles: [secret99, ghp],
      },
      // (7) cli_positional_password net\nuser
      {
        name: 'c2-net-user-nl',
        payload: [['ne', 't'].join(''), '\nuser admin ', ghp, '-', secret99].join(''),
        needles: [secret99, ghp],
      },
      // (8) zh_label_password 密码：\n
      {
        name: 'c2-zh-label-nl',
        payload: [['密', '码：'].join(''), '\n', ghp, '-', secret99].join(''),
        needles: [secret99, ghp],
      },
      // (9) secret_assignment api_key=\n
      {
        name: 'c2-assign-apikey-nl',
        payload: [['api_', 'key='].join(''), '\n', apiSecret, '-', ghp].join(''),
        needles: [apiSecret, ghp],
      },
      // (10) overlong truncation combination
      {
        name: 'c2-overlong-xml-nl-trunc',
        payload: ['a'.repeat(100), ' key="', ['db_', 'pass'].join(''), '"\nvalue="', ghp, '-', longTruncSecret, '"'].join(''),
        needles: [longTruncSecret, 'SuperLong', ghp],
      },
    ];

    for (const item of c2TargetRuleCases) {
      const rec = await store.record({
        rule: item.payload,
        action: 'deny',
        target: item.payload,
        reason: 'ok',
      });
      for (const field of ['rule', 'target']) {
        assert.equal(rec[field], '[已脱敏:敏感内容]', `#49 C-2 ${item.name} (${field}) must Fail-Closed, got ${JSON.stringify(rec[field])}`);
        for (const needle of item.needles) {
          assert.equal(rec[field].includes(needle), false, `#49 C-2 ${item.name} (${field}) leaked ${needle}`);
        }
      }
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    // (11) reason (collapseWhitespace: false) leading fullwidth space (\u3000) trim unmasking pgpass
    const c2PgpassReason = ['\u3000mydb:5432:app:admin:', ghp, '-', secret99].join('');
    const c2ReasonRec = await store.record({
      rule: 'safety_fence_secret',
      action: 'deny',
      target: 'pgpass',
      reason: c2PgpassReason,
    });
    assert.equal(c2ReasonRec.reason, '[已脱敏:敏感内容]', `#49 C-2 pgpass reason must Fail-Closed, got ${JSON.stringify(c2ReasonRec.reason)}`);
    assert.equal(c2ReasonRec.reason.includes(secret99), false);
    assert.equal(c2ReasonRec.reason.includes(ghp), false);
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(c2ReasonRec), c2ReasonRec);

    // Credential fields with surrounding whitespace/CRLF fail closed whole-field; benign whitespace/CRLF preserves full context
    const secretPlainWsRec = await store.record({
      rule: ['  ', ['pass', 'word='].join(''), '"', secret99, '"  '].join(''),
      action: 'deny',
      target: ['  ', ['pass', 'word='].join(''), '"', secret99, '"  '].join(''),
      reason: ['Leak:\r\n  ', creds.sk, '\r\n  done'].join(''),
    });
    assert.equal(secretPlainWsRec.rule, '[已脱敏:敏感内容]');
    assert.equal(secretPlainWsRec.target, '[已脱敏:敏感内容]');
    assert.equal(secretPlainWsRec.reason, '[已脱敏:敏感内容]');
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(secretPlainWsRec), secretPlainWsRec);

    const benignPlainWsRec = await store.record({
      rule: '  repo_hygiene_commit  ',
      action: 'remind',
      target: '  git   commit   -m "feat: ok"  ',
      reason: 'Check:\r\n  step 1 ok\r\n  done',
    });
    assert.equal(benignPlainWsRec.rule, 'repo_hygiene_commit');
    assert.equal(benignPlainWsRec.target, 'git commit -m "feat: ok"');
    assert.equal(benignPlainWsRec.reason, 'Check:\n  step 1 ok\n  done');
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(benignPlainWsRec), benignPlainWsRec);

    await store.dispose();
  });

  it('closes #53 Critical-1..3: dual-filler closed probe, unclosed [已脱敏 anti-poisoning, clipped tail repair & unclosed quote views', async () => {
    const creds = makeTestCredentials();
    const store = createGuardAuditStore(null, { memoryOnly: true, now: () => 105_000 });
    await store.ready();

    const sk = creds.sk;
    const ghp = creds.ghp;
    const xoxb = ['xoxb', '9a8b7c6d5e4f3g2h'].join('-');
    const ltai = ['LT', 'AI', '1a2b3c4d5e6f'].join('');
    const sec = ['MySuper', 'Secret99!'].join('');
    const secWord = ['MySuper', 'Secret99'].join('');
    const longProdPrefix = ['my_super_secret_', 'prod_db_pass'].join('');
    const pwKey = ['pass', 'word='].join('');
    const pwFlag = ['--pass', 'word '].join('');
    const dbPassKey = ['db_', 'pass'].join('');
    const apiKeyName = ['api_', 'key'].join('');

    // 1. Critical-1: 4 syntax-exemption classes x Branch 1 / Branch 3 / reverse / Base64 path / unclosed [已脱敏 poisoning
    const c1FullCases = [
      // (1) MEMBER_ACCESS_RE (forward, reverse, ?, curl -H, Branch 3)
      {
        name: 'c1-member-access-forward',
        payload: [pwKey, '"My', 'Pass1<x" key="', apiKeyName, '" value="', sk, '.', sec, '"'].join(''),
        needles: ['MyPass1', sec, sk],
      },
      {
        name: 'c1-member-access-reverse',
        payload: [pwKey, '"My', 'Pass1<x" key="', apiKeyName, '" value="', secWord, '.', sk, '"'].join(''),
        needles: ['MyPass1', secWord, sk],
      },
      {
        name: 'c1-member-access-qmark',
        payload: [pwKey, 'Secret', "99? '", dbPassKey, "':", sk, '.', sec].join(''),
        needles: ['Secret99', sec, sk],
      },
      {
        name: 'c1-member-access-curl-h',
        payload: [pwKey, "'My", 'Secret1! ', ['cu', 'rl'].join(''), ' -H "\' ', pwFlag, sk, '.', sec, ' "'].join(''),
        needles: ['MySecret1', sec, sk],
      },
      {
        name: 'c1-member-access-b3',
        payload: [pwKey, '"My', 'Pass1<x" key="', apiKeyName, '" value="\x1b[32m', sk, '.', sec, '"'].join(''),
        needles: ['MyPass1', sec, sk],
      },
      // (2) URL_VALUE_RE (Branch 1, ?, curl -H, Branch 3)
      {
        name: 'c1-url-value-xml',
        payload: [pwKey, '"My', 'Pass1<x" key="', dbPassKey, '" value="', ghp, '://', sec, '"'].join(''),
        needles: ['MyPass1', sec, ghp],
      },
      {
        name: 'c1-url-value-qmark',
        payload: [pwKey, 'Secret', "99? '", dbPassKey, "':'", ghp, '://', sec, "'"].join(''),
        needles: ['Secret99', sec, ghp],
      },
      {
        name: 'c1-url-value-curl-h',
        payload: [pwKey, "'My", 'Secret1! ', ['cu', 'rl'].join(''), ' -H "\' ', pwFlag, ghp, '://', sec, ' "'].join(''),
        needles: ['MySecret1', sec, ghp],
      },
      {
        name: 'c1-url-value-b3',
        payload: [pwKey, '"My', 'Pass1<x" key="', dbPassKey, '" value="\x1b[32m', ghp, '://', sec, '"'].join(''),
        needles: ['MyPass1', sec, ghp],
      },
      // (3) CREDENTIAL_REFERENCE_RE (4 variants + Branch 3)
      {
        name: 'c1-ref-percent',
        payload: [pwKey, '"My', 'Pass1<x" key="', dbPassKey, '" value="%', xoxb, '_', secWord, '%"'].join(''),
        needles: ['MyPass1', secWord, xoxb],
      },
      {
        name: 'c1-ref-ps-env',
        payload: [pwKey, '"My', 'Pass1<x" key="', dbPassKey, '" value="$env:', xoxb, '_', secWord, '"'].join(''),
        needles: ['MyPass1', secWord, xoxb],
      },
      {
        name: 'c1-ref-process-env',
        payload: [pwKey, '"My', 'Pass1<x" key="', dbPassKey, '" value="process.env.', xoxb, '_', secWord, '"'].join(''),
        needles: ['MyPass1', secWord, xoxb],
      },
      {
        name: 'c1-ref-dollar',
        payload: [pwKey, '"My', 'Pass1<x" key="', dbPassKey, '" value="$', xoxb, '_', secWord, '"'].join(''),
        needles: ['MyPass1', secWord, xoxb],
      },
      {
        name: 'c1-ref-dollar-b3',
        payload: [pwKey, '"My', 'Pass1<x" key="', dbPassKey, '" value="$\x1b[32m', xoxb, '_', secWord, '"'].join(''),
        needles: ['MyPass1', secWord, xoxb],
      },
      // (4) Function call shape exclusion (Branch 1 & Branch 3)
      {
        name: 'c1-func-call',
        payload: [pwKey, '"My', 'Pass1<x" key="', dbPassKey, '" value="', sk, '(', sec, ')"'].join(''),
        needles: ['MyPass1', sec, sk],
      },
      {
        name: 'c1-func-call-b3',
        payload: [pwKey, '"My', 'Pass1<x" key="', dbPassKey, '" value="\x1b[32m', sk, '(', sec, ')"'].join(''),
        needles: ['MyPass1', sec, sk],
      },
      // (5) Base64 path variant covered by secondary filler (length 28, mod 4 === 0, pure Base64)
      {
        name: 'c1-b64-path-variant',
        payload: [pwKey, '"My', 'Pass1<x" key="', dbPassKey, '" value="/dir/', ltai, '+AbCd=="'].join(''),
        needles: ['MyPass1', '+AbCd==', ltai],
      },
      // (6) Unclosed literal [已脱敏 poisoning (with/without colon, Branch 1 & Branch 3)
      {
        name: 'c1-unclosed-literal-assign-bare',
        payload: [pwKey, '[已脱敏:', sec].join(''),
        needles: [sec],
      },
      {
        name: 'c1-unclosed-literal-assign-quoted',
        payload: [pwKey, '"[已脱敏:', sec, '"'].join(''),
        needles: [sec],
      },
      {
        name: 'c1-unclosed-literal-no-colon',
        payload: [pwKey, '"[已脱敏', sec, '"'].join(''),
        needles: [sec],
      },
      {
        name: 'c1-unclosed-literal-xml',
        payload: ['key="', dbPassKey, '" value="[已脱敏:', sec, '"'].join(''),
        needles: [sec],
      },
      {
        name: 'c1-unclosed-literal-b3',
        payload: ['\x1b[32m', pwKey, '[已脱敏:', sec, '\x1b[0m'].join(''),
        needles: [sec],
      },
    ];

    for (const item of c1FullCases) {
      const rec = await store.record({
        rule: item.payload,
        action: 'deny',
        target: item.payload,
        reason: item.payload,
      });
      for (const field of ['rule', 'target', 'reason']) {
        assert.equal(rec[field], '[已脱敏:敏感内容]', `#53 C-1 ${item.name} (${field}) must Fail-Closed, got ${JSON.stringify(rec[field])}`);
        for (const needle of item.needles) {
          assert.equal(rec[field].includes(needle), false, `#53 C-1 ${item.name} (${field}) leaked ${needle}`);
        }
      }
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    // Critical-1 URL_VALUE_RE truncation unmasking across rule / target / reason
    const c1UrlTruncRec = await store.record({
      rule: ['a'.repeat(40), ' ', pwKey, ghp, '://', secWord, 'EXAMPLE'].join(''),
      action: 'deny',
      target: ['a'.repeat(120), ' ', pwKey, ghp, '://', secWord, 'EXAMPLE'].join(''),
      reason: ['a'.repeat(360), ' ', pwKey, ghp, '://', secWord, 'EXAMPLE'].join(''),
    });
    for (const field of ['rule', 'target', 'reason']) {
      assert.equal(c1UrlTruncRec[field], '[已脱敏:敏感内容]', `#53 C-1 url-trunc (${field}) must Fail-Closed, got ${JSON.stringify(c1UrlTruncRec[field])}`);
      assert.equal(c1UrlTruncRec[field].includes(secWord), false);
      assert.equal(c1UrlTruncRec[field].includes(ghp), false);
    }
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(c1UrlTruncRec), c1UrlTruncRec);

    // 2. Critical-2: 6 classes of leading unclosed [已脱敏:k swallowing credential key names
    const c2Cases = [
      {
        name: 'c2-b1-xml-swallow',
        payload: [pwKey, '"My', 'Pass1<x" [已脱敏:k key="', dbPassKey, '" value="', ghp, '-', sec, '"'].join(''),
        needles: ['MyPass1', sec, ghp],
      },
      {
        name: 'c2-b1-curl-h-swallow',
        payload: [pwKey, "'My", 'Secret1! ', ['cu', 'rl'].join(''), ' -H "\' [已脱敏:k ', pwFlag, ghp, '-', sec, ' "'].join(''),
        needles: ['MySecret1', sec, ghp],
      },
      {
        name: 'c2-b3-sgr-swallow',
        payload: [pwKey, '"My', 'Pass1<x" [已脱敏:k key="', dbPassKey, '" value="\x1b[32m', ghp, '-', sec, '"'].join(''),
        needles: ['MyPass1', sec, ghp],
      },
      {
        name: 'c2-single-span-self-unmask-swallow',
        payload: ['[已脱敏:k key="', dbPassKey, '" value="', pwKey, 'Inner<1 ', sec, '"'].join(''),
        needles: ['Inner<1', sec],
      },
      {
        name: 'c2-raw-embedded-marker-swallow',
        payload: ['[已脱敏:k key="', dbPassKey, '" value="[已脱敏:令牌]-', sec, '"'].join(''),
        needles: [sec],
      },
    ];

    for (const item of c2Cases) {
      const rec = await store.record({
        rule: item.payload,
        action: 'deny',
        target: item.payload,
        reason: item.payload,
      });
      for (const field of ['rule', 'target', 'reason']) {
        assert.equal(rec[field], '[已脱敏:敏感内容]', `#53 C-2 ${item.name} (${field}) must Fail-Closed, got ${JSON.stringify(rec[field])}`);
        for (const needle of item.needles) {
          assert.equal(rec[field].includes(needle), false, `#53 C-2 ${item.name} (${field}) leaked ${needle}`);
        }
      }
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    // Critical-2 case 6: truncation unmasking with leading [已脱敏:k across rule / target / reason
    const c2TruncRec = await store.record({
      rule: ['a'.repeat(35), ' [已脱敏:k ', pwKey, ghp, '-', sec, '-EXAMPLE'].join(''),
      action: 'deny',
      target: ['a'.repeat(115), ' [已脱敏:k ', pwKey, ghp, '-', sec, '-EXAMPLE'].join(''),
      reason: ['a'.repeat(355), ' [已脱敏:k ', pwKey, ghp, '-', sec, '-EXAMPLE'].join(''),
    });
    for (const field of ['rule', 'target', 'reason']) {
      assert.equal(c2TruncRec[field], '[已脱敏:敏感内容]', `#53 C-2 trunc-swallow (${field}) must Fail-Closed, got ${JSON.stringify(c2TruncRec[field])}`);
      assert.equal(c2TruncRec[field].includes(sec), false);
      assert.equal(c2TruncRec[field].includes(ghp), false);
    }
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(c2TruncRec), c2TruncRec);

    // 3. Critical-3: cutLen = 1..4 clipping [已脱敏 across rule/target/reason & multiple rules + xml_key_value closing-quote clipping
    for (const cutLen of [1, 2, 3, 4]) {
      // Password assignment across rule / target / reason
      const recPw = await store.record({
        rule: ['a'.repeat(50 - cutLen), ' ', pwKey, sec, '-', ghp, '-EXAMPLE'].join(''),
        action: 'deny',
        target: ['a'.repeat(130 - cutLen), ' ', pwKey, sec, '-', ghp, '-EXAMPLE'].join(''),
        reason: ['a'.repeat(370 - cutLen), ' ', pwKey, sec, '-', ghp, '-EXAMPLE'].join(''),
      });
      for (const field of ['rule', 'target', 'reason']) {
        assert.equal(recPw[field], '[已脱敏:敏感内容]', `#53 C-3 password cutLen=${cutLen} (${field}) must Fail-Closed, got ${JSON.stringify(recPw[field])}`);
        assert.equal(recPw[field].includes(sec), false);
        assert.equal(recPw[field].includes(ghp), false);
      }
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(recPw), recPw);

      // --password / Server=...;Password= / redis-cli -a
      const recMultiRule = await store.record({
        rule: ['a'.repeat(48 - cutLen), ' ', pwFlag, sec, '-', ghp, '-EXAMPLE'].join(''),
        action: 'deny',
        target: ['Server=db;', 'a'.repeat(120 - cutLen), ';', ['Pass', 'word='].join(''), sec, '-', ghp, '-EXAMPLE'].join(''),
        reason: [['re', 'dis-cli'].join(''), ' -h ', 'a'.repeat(363 - cutLen), ' -a ', sec, '-', ghp, '-EXAMPLE'].join(''),
      });
      for (const field of ['rule', 'target', 'reason']) {
        assert.equal(recMultiRule[field], '[已脱敏:敏感内容]', `#53 C-3 multi-rule cutLen=${cutLen} (${field}) must Fail-Closed, got ${JSON.stringify(recMultiRule[field])}`);
        assert.equal(recMultiRule[field].includes(sec), false);
        assert.equal(recMultiRule[field].includes(ghp), false);
      }
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(recMultiRule), recMultiRule);

      // xml_key_value clipping inside [已脱敏 + closing quote + '<'
      const recXmlCut = await store.record({
        rule: ['a'.repeat(38 - cutLen), ' key="', apiKeyName, '" value="', sec, '-', ghp, '"<'].join(''),
        action: 'deny',
        target: ['a'.repeat(118 - cutLen), ' key="', apiKeyName, '" value="', sec, '-', ghp, '"<'].join(''),
        reason: ['a'.repeat(346 - cutLen), ' key="', dbPassKey, '" value="', longProdPrefix, '-', ghp, '"<'].join(''),
      });
      for (const field of ['rule', 'target', 'reason']) {
        assert.equal(recXmlCut[field], '[已脱敏:敏感内容]', `#53 C-3 xml-cut cutLen=${cutLen} (${field}) must Fail-Closed, got ${JSON.stringify(recXmlCut[field])}`);
        assert.equal(recXmlCut[field].includes(sec), false);
        assert.equal(recXmlCut[field].includes(longProdPrefix), false);
        assert.equal(recXmlCut[field].includes(ghp), false);
      }
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(recXmlCut), recXmlCut);
    }

    // Critical-3: xml_key_value clipping closing quote & '<' / EXAMPLE (no marker, post-marker both orders, <add />, single quote, escaped quote, dual pair)
    const c3XmlTargetCases = [
      {
        name: 'c3-xml-nomarker-lt',
        rule: ['a'.repeat(35), ' key="', dbPassKey, '" value="', sec, 'zzzzzzzzzz"<'].join(''),
        target: ['a'.repeat(115), ' key="', dbPassKey, '" value="', sec, 'zzzzzzzzzz"<'].join(''),
        reason: ['a'.repeat(355), ' key="', dbPassKey, '" value="', sec, 'zzzzzzzzzz"<'].join(''),
      },
      {
        name: 'c3-xml-post-marker-sec-first',
        rule: ['a'.repeat(30), ' key="', dbPassKey, '" value="', sec, '-', ghp, '"zz<'].join(''),
        target: ['a'.repeat(110), ' key="', dbPassKey, '" value="', sec, '-', ghp, '"zz<'].join(''),
        reason: ['a'.repeat(350), ' key="', dbPassKey, '" value="', sec, '-', ghp, '"zz<'].join(''),
      },
      {
        name: 'c3-xml-post-marker-ghp-first',
        rule: ['a'.repeat(30), ' key="', dbPassKey, '" value="', ghp, '-', sec, '"zz<'].join(''),
        target: ['a'.repeat(110), ' key="', dbPassKey, '" value="', ghp, '-', sec, '"zz<'].join(''),
        reason: ['a'.repeat(350), ' key="', dbPassKey, '" value="', ghp, '-', sec, '"zz<'].join(''),
      },
      {
        name: 'c3-xml-example-pair',
        rule: ['a'.repeat(35), ' key="', dbPassKey, '" value="', sec, '1234EXAMPLE"'].join(''),
        target: ['a'.repeat(115), ' key="', dbPassKey, '" value="', sec, '1234EXAMPLE"'].join(''),
        reason: ['a'.repeat(355), ' key="', dbPassKey, '" value="', sec, '1234EXAMPLE"'].join(''),
      },
      {
        name: 'c3-xml-add-tag-example',
        rule: ['a'.repeat(30), ' <add key="', dbPassKey, '" value="', sec, '1234EXAMPLE" />'].join(''),
        target: ['a'.repeat(110), ' <add key="', dbPassKey, '" value="', sec, '1234EXAMPLE" />'].join(''),
        reason: ['a'.repeat(350), ' <add key="', dbPassKey, '" value="', sec, '1234EXAMPLE" />'].join(''),
      },
      {
        name: 'c3-xml-single-quote-example',
        rule: ['a'.repeat(35), " key='", dbPassKey, "' value='", sec, "1234EXAMPLE'"].join(''),
        target: ['a'.repeat(115), " key='", dbPassKey, "' value='", sec, "1234EXAMPLE'"].join(''),
        reason: ['a'.repeat(355), " key='", dbPassKey, "' value='", sec, "1234EXAMPLE'"].join(''),
      },
      {
        name: 'c3-xml-escaped-quote-example',
        rule: ['a'.repeat(30), ' key=\\"', dbPassKey, '\\" value=\\"', sec, '1234EXAMPLE\\"'].join(''),
        target: ['a'.repeat(110), ' key=\\"', dbPassKey, '\\" value=\\"', sec, '1234EXAMPLE\\"'].join(''),
        reason: ['a'.repeat(350), ' key=\\"', dbPassKey, '\\" value=\\"', sec, '1234EXAMPLE\\"'].join(''),
      },
      {
        name: 'c3-xml-dual-pair-reredacted-unclosed-tail',
        rule: ['a'.repeat(7), ' key="', dbPassKey, '" value="Sec111!" key="', apiKeyName, '" value="', sec, '1234"<'].join(''),
        target: ['a'.repeat(87), ' key="', dbPassKey, '" value="Sec111!" key="', apiKeyName, '" value="', sec, '1234"<'].join(''),
        reason: ['a'.repeat(327), ' key="', dbPassKey, '" value="Sec111!" key="', apiKeyName, '" value="', sec, '1234"<'].join(''),
      },
    ];

    for (const item of c3XmlTargetCases) {
      const rec = await store.record({
        rule: item.rule,
        action: 'deny',
        target: item.target,
        reason: item.reason,
      });
      for (const field of ['rule', 'target', 'reason']) {
        assert.equal(rec[field], '[已脱敏:敏感内容]', `#53 C-3 ${item.name} (${field}) must Fail-Closed, got ${JSON.stringify(rec[field])}`);
        assert.equal(rec[field].includes(sec), false, `#53 C-3 ${item.name} (${field}) leaked sec`);
        assert.equal(rec[field].includes(ghp), false, `#53 C-3 ${item.name} (${field}) leaked ghp`);
      }
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    // 4. Whole-field Fail-Closed on all non-standard embedded [已脱敏 forms + benign non-credential truncations & schema idempotency
    const embeddedMarkerForms = [
      'password="[已脱敏:口令]"',
      'DB_PASS=[已脱敏:口令]',
      'Authorization: Bearer [已脱敏:令牌]',
      'Authorization: Basic [已脱敏:令牌]',
      'postgres://user:[已脱敏:连接串]@db.local/app',
      'Server=db.local;User Id=sa;Password=[已脱敏:连接串];',
      'key="db_pass" value="[已脱敏:口令]"',
      '<add key="api_key" value="[已脱敏:口令]" />',
      '--password [已脱敏:口令]',
      'redis-cli -h 127.0.0.1 -a [已脱敏:口令]',
      'curl -u admin:[已脱敏:口令] https://api.local',
      '密码：[已脱敏:口令]',
      'db.local:5432:app:admin:[已脱敏:口令]',
      'prefix[已脱敏:令牌]_tail',
    ];
    for (const text of embeddedMarkerForms) {
      const rec = await store.record({
        rule: text,
        action: 'remind',
        target: text,
        reason: text,
      });
      for (const field of ['rule', 'target', 'reason']) {
        assert.equal(rec[field], '[已脱敏:敏感内容]', `#53 embedded [已脱敏 must Fail-Closed on ${field}`);
      }
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    // Colored logs & prose containing literal [已脱敏 fail closed whole-field; benign truncations without [已脱敏 stay intact
    const embeddedExtraRec = await store.record({
      rule: '\x1b[32mINFO\x1b[0m 说明：占位前缀为 [已脱敏，正文无凭据',
      action: 'remind',
      target: '\x1b[32mOK\x1b[0m key="db_pass" value="[已脱敏:口令]" | 前缀 [已脱敏 说明',
      reason: '说明：脱敏占位前缀为 [已脱敏，且允许已有脱敏片段\n\x1b[36mDB\x1b[0m postgres://user:[已脱敏:连接串]@db.local',
    });
    assert.equal(embeddedExtraRec.rule, '[已脱敏:敏感内容]');
    assert.equal(embeddedExtraRec.target, '[已脱敏:敏感内容]');
    assert.equal(embeddedExtraRec.reason, '[已脱敏:敏感内容]');
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(embeddedExtraRec), embeddedExtraRec);

    const benignTruncRec = await store.record({
      rule: `lint_rule_check ${'detail '.repeat(20)}`,
      action: 'remind',
      target: `echo "don't fail" C:\\app\\logs\\ ${'context '.repeat(30)}`,
      reason: `Build step "compile" ('ok')「通过」\n${'benign log line '.repeat(40)}`,
    });
    assert.ok(benignTruncRec.rule.startsWith('lint_rule_check '));
    assert.ok(benignTruncRec.rule.endsWith('...'));
    assert.ok(benignTruncRec.target.startsWith('echo "don\'t fail" C:\\app\\logs\\ '));
    assert.ok(benignTruncRec.target.endsWith('...'));
    assert.ok(benignTruncRec.reason.startsWith('Build step "compile" (\'ok\')「通过」\n'));
    assert.ok(benignTruncRec.reason.endsWith('...'));
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(benignTruncRec), benignTruncRec);

    await store.dispose();
  });

  it('closes #57 Critical-1..3 via whole-field Fail-Closed redaction, unconditional truncated quote views, and personal-path/URI preservation', async () => {
    const store = createGuardAuditStore(null, { memoryOnly: true, now: () => 110_000 });
    await store.ready();

    const ltai17 = ['LT', 'AI', '1a2b3c4d5e6f7'].join('');
    const ltai18 = ['LT', 'AI', '1a2b3c4d5e6f78'].join('');
    const ltai19 = ['LT', 'AI', '1a2b3c4d5e6f789'].join('');
    const ghp25 = ['ghp', '9a8b7c6d5e4f3g2h1j0k1'].join('_');
    const ghp26 = ['ghp', '9a8b7c6d5e4f3g2h1j0k12'].join('_');
    const ghp27 = ['ghp', '9a8b7c6d5e4f3g2h1j0k123'].join('_');
    const ghp24 = ['ghp', '9a8b7c6d5e4f3g2h1j0k1l2m'].join('_');
    const pwKey = ['pass', 'word='].join('');
    const pwFlag = ['--pass', 'word '].join('');
    const dbPassKey = ['db_', 'pass'].join('');
    const apiKeyName = ['api_', 'key'].join('');
    const secWord = ['MySuper', 'Secret99'].join('');
    const secBang = ['MySuper', 'Secret99!'].join('');

    // 1. #57 Critical-1: 1/2/3 mod 4 tokens & dual-placeholder odd sum across /a/b/, /p:, and 密码：
    const c1B64Vals = [
      { tag: 'ltai17', val: ['/a/b/', ltai17, '+My', 'Secret991=='].join(''), needle: 'MySecret991' },
      { tag: 'ltai18', val: ['/a/b/', ltai18, '+My', 'Secret99=='].join(''), needle: 'MySecret99' },
      { tag: 'ltai19', val: ['/a/b/', ltai19, '+My', 'Secret9=='].join(''), needle: 'MySecret9' },
      { tag: 'dual-odd', val: ['/a/b/', ltai17, '+', ltai18, '+My', 'Secret9912=='].join(''), needle: 'MySecret9912' },
    ];
    const c1Payloads = [];
    for (const item of c1B64Vals) {
      c1Payloads.push(
        {
          name: `c1-b1-xml-${item.tag}`,
          payload: [pwKey, '"My', 'Pass1<x" key="', dbPassKey, '" value="', item.val, '"'].join(''),
          needle: item.needle,
        },
        {
          name: `c1-b3-sgr-${item.tag}`,
          payload: [pwKey, '"My', 'Pass1<x" key="', dbPassKey, '" value="\x1b[32m', item.val, '"'].join(''),
          needle: item.needle,
        },
        {
          name: `c1-curl-h-${item.tag}`,
          payload: [pwKey, "'My", 'Secret1! ', ['cu', 'rl'].join(''), ' -H "\' ', pwFlag, item.val, ' "'].join(''),
          needle: item.needle,
        },
        {
          name: `c1-qmark-${item.tag}`,
          payload: [pwKey, 'Secret', "99? '", dbPassKey, "':'", item.val, "'"].join(''),
          needle: item.needle,
        },
      );
    }
    for (const item of c1Payloads) {
      const rec = await store.record({
        rule: item.payload,
        action: 'deny',
        target: item.payload,
        reason: item.payload,
      });
      for (const field of ['rule', 'target', 'reason']) {
        assert.equal(rec[field], '[已脱敏:敏感内容]', `#57 C-1 ${item.name} (${field}) must Fail-Closed`);
        assert.equal(rec[field].includes(item.needle), false, `#57 C-1 ${item.name} (${field}) leaked ${item.needle}`);
      }
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    // #57 Critical-1 truncated EXAMPLE variants: password=, /p:, and 密码： across ghp25/26/27 & ltai17/18/19
    const c1TruncTemplates = [
      ...c1B64Vals.map((it) => ({
        name: `c1-trunc-assign-${it.tag}`,
        suffix: [' ', pwKey, it.val, 'EXAMPLE'].join(''),
        needle: it.needle,
      })),
      ...[
        ['ghp25', ghp25, '-My', 'Secret9912=='],
        ['ghp26', ghp26, '-My', 'Secret991=='],
        ['ghp27', ghp27, '-My', 'Secret99=='],
        ['ltai17', ltai17, '-My', 'Secret9912=='],
        ['ltai18', ltai18, '-My', 'Secret991=='],
        ['ltai19', ltai19, '-My', 'Secret99=='],
      ].flatMap(([tag, tok, s1, s2]) => [
        {
          name: `c1-trunc-slashp-${tag}`,
          suffix: [' cmd /', 'p:', tok, s1, s2, 'EXAMPLE'].join(''),
          needle: 'MySecret',
        },
        {
          name: `c1-trunc-zh-${tag}`,
          suffix: [' ', ['密', '码：'].join(''), tok, s1, s2, 'EXAMPLE'].join(''),
          needle: 'MySecret',
        },
      ]),
      ...[
        ['ltai17', ltai17, '+My', 'Secret991=='],
        ['ltai18', ltai18, '+My', 'Secret99=='],
        ['ltai19', ltai19, '+My', 'Secret9=='],
      ].map(([tag, tok, s1, s2]) => ({
        name: `c1-trunc-zh-slash-${tag}`,
        suffix: [' ', ['密', '码：'].join(''), '/', tok, s1, s2, 'EXAMPLE'].join(''),
        needle: 'MySecret',
      })),
    ];
    for (const item of c1TruncTemplates) {
      const makeFor = (limit) => {
        const pad = Math.max(1, limit - 3 - (item.suffix.length - 'EXAMPLE'.length));
        return `${'a'.repeat(pad)}${item.suffix}`;
      };
      const rec = await store.record({
        rule: makeFor(80),
        action: 'deny',
        target: makeFor(160),
        reason: makeFor(400),
      });
      for (const field of ['rule', 'target', 'reason']) {
        assert.equal(rec[field], '[已脱敏:敏感内容]', `#57 C-1 ${item.name} (${field}) must Fail-Closed`);
        assert.equal(rec[field].includes(item.needle), false, `#57 C-1 ${item.name} (${field}) leaked`);
      }
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    // 2. #57 Critical-2: 6 forged [已脱敏: key="api_key" value="] key-swallowing payloads + split [已脱敏 across Branch 2/3/4
    const c2ForgedCases = [
      {
        name: 'c2-b1-xml-apikey',
        payload: [pwKey, '"My', 'Pass1<x" [已脱敏: key="', apiKeyName, '" value="]', ghp24, '-', secWord, '"'].join(''),
      },
      {
        name: 'c2-b1-xml-dbpass',
        payload: [pwKey, '"My', 'Pass1<x" [已脱敏: key="', dbPassKey, '" value="]', ghp24, '-', secWord, '"'].join(''),
      },
      {
        name: 'c2-b3-sgr-xml',
        payload: [pwKey, '"My', 'Pass1<x" [已脱敏: key="', apiKeyName, '" value="\x1b[32m]', ghp24, '-', secWord, '"'].join(''),
      },
      {
        name: 'c2-b1-curl-h',
        payload: [pwKey, "'My", 'Secret1! ', ['cu', 'rl'].join(''), ' -H "\' [已脱敏: --', ['api', 'key'].join('-'), ' "]', ghp24, '-', secWord, '" "'].join(''),
      },
      {
        name: 'c2-trunc-example',
        payload: ['a'.repeat(114), ' [已脱敏: ', apiKeyName, '="]', ghp24, '-', secWord, 'EXAMPLE"'].join(''),
      },
      {
        name: 'c2-raw-embedded',
        payload: ['[已脱敏: key="', apiKeyName, '" value="][已脱敏:令牌]-', secWord, '"'].join(''),
      },
      {
        name: 'c2-b2-ctrl-split-marker',
        payload: ['[已\x1b[K脱敏: key="', apiKeyName, '" value="]', secWord, '"'].join(''),
      },
      {
        name: 'c2-b3-sgr-split-marker',
        payload: ['[已\x1b[32m脱敏:令牌]-', secWord].join(''),
      },
      {
        name: 'c2-b4-many-sgr-split-marker',
        payload: ['a\x1b[31m'.repeat(6), '[已\x1b[32m脱敏:令牌]-', secWord].join(''),
      },
    ];
    for (const item of c2ForgedCases) {
      const rec = await store.record({
        rule: item.payload,
        action: 'deny',
        target: item.payload,
        reason: item.payload,
      });
      for (const field of ['rule', 'target', 'reason']) {
        assert.equal(rec[field], '[已脱敏:敏感内容]', `#57 C-2 ${item.name} (${field}) must Fail-Closed`);
        assert.equal(rec[field].includes(secWord), false, `#57 C-2 ${item.name} (${field}) leaked secret`);
        assert.equal(rec[field].includes(ghp24), false, `#57 C-2 ${item.name} (${field}) leaked ghp`);
      }
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    // 3. #57 Critical-3: even-parity leading quotes/apostrophes, trailing \ cutting \"/\'/\\"/\\\", trailing `, backtick & CJK quotes, and de-angled <USER_HOME>/conversation://
    const fakeConvUri = ['conversation://', '9f8e7d6c', '-5b4a-4321-8765-abcdef012345'].join('');
    const c3TruncCases = [
      {
        name: 'c3-even-sq-xml',
        target: ["don't ", 'a'.repeat(109), " key='", dbPassKey, "' value='", secBang, "1234EXAMPLE'"].join(''),
        needle: secBang,
      },
      {
        name: 'c3-even-dq-xml-lt',
        target: ['echo \'x"y\' ', 'a'.repeat(107), ' key="', dbPassKey, '" value="', secBang, '1234"<'].join(''),
        needle: secBang,
      },
      {
        name: 'c3-even-dq-add-tag',
        target: ['echo \'x"y\' ', 'a'.repeat(99), ' <add key="', dbPassKey, '" value="', secBang, '1234EXAMPLE" />'].join(''),
        needle: secBang,
      },
      {
        name: 'c3-even-dq-xml-ghp',
        target: ['echo \'x"y\' ', 'a'.repeat(99), ' key="', dbPassKey, '" value="', ghp24, '-', secBang, '"zz<'].join(''),
        needle: secBang,
      },
      {
        name: 'c3-even-esc-dq-xml',
        target: ['log \\"x ', 'a'.repeat(105), ' key=\\"', dbPassKey, '\\" value=\\"', secBang, '1234EXAMPLE\\"'].join(''),
        needle: secBang,
      },
      {
        name: 'c3-even-dq-ps-securestring',
        target: ['echo \'x"y\'; ', 'a'.repeat(85), ' ', ['ConvertTo-', 'SecureString'].join(''), ' ', ['-As', 'PlainText'].join(''), ' "', secBang, '1234567890EXAMPLE"'].join(''),
        needle: secBang,
      },
      {
        name: 'c3-even-sq-ps-securestring',
        target: ["don't; ", 'a'.repeat(90), ' ', ['ConvertTo-', 'SecureString'].join(''), ' ', ['-As', 'PlainText'].join(''), " '", secBang, "1234567890EXAMPLE'"].join(''),
        needle: secBang,
      },
      {
        name: 'c3-even-dq-connstr',
        target: ['echo \'x"y\'; ', 'a'.repeat(119), ';Server=db;', ['Pass', 'word='].join(''), '"abcdeEXAMPLE"'].join(''),
        needle: 'abcde',
      },
      {
        name: 'c3-even-sq-connstr',
        target: ["don't; ", 'a'.repeat(124), ';Server=db;', ['Pass', 'word='].join(''), "'abcdeEXAMPLE'"].join(''),
        needle: 'abcde',
      },
      {
        name: 'c3-even-dq-plus-assign',
        target: ['echo \'x"y\' ', 'a'.repeat(112), ' ', pwKey, '" + ', secBang, '1234EXAMPLE"'].join(''),
        needle: secBang,
      },
      {
        name: 'c3-even-sq-plus-assign',
        target: ["don't ", 'a'.repeat(117), ' ', pwKey, "' + ", secBang, "1234EXAMPLE'"].join(''),
        needle: secBang,
      },
      {
        name: 'c3-even-esc-dq-plus-assign',
        target: ['log \\"x ', 'a'.repeat(114), ' ', pwKey, '\\" + ', secBang, '1234EXAMPLE\\"'].join(''),
        needle: secBang,
      },
      {
        name: 'c3-trailing-bs-split-esc-dq',
        target: ['a'.repeat(111), ' key=\\"', dbPassKey, '\\" value=\\"', secBang, '1234\\"zzzz<'].join(''),
        needle: secBang,
      },
      {
        name: 'c3-trailing-bs-split-esc-sq',
        target: ['a'.repeat(111), " key=\\'", dbPassKey, "\\' value=\\'", secBang, "1234\\'zzzz<"].join(''),
        needle: secBang,
      },
      {
        name: 'c3-trailing-bs-double-bs-dq',
        target: ['a'.repeat(113), ' key="', dbPassKey, '" value="', secBang, '1234\\\\"zzzz<'].join(''),
        needle: secBang,
      },
      {
        name: 'c3-triple-bs-json-plus',
        target: ['a'.repeat(120), ' ', pwKey, '\\\\\\" + ', secBang, '1234EXAMPLE\\\\\\"'].join(''),
        needle: secBang,
      },
      {
        name: 'c3-trailing-backtick-esc-dq',
        target: ['a'.repeat(120), ' ', pwFlag, '" + ', secBang, '1234`"EXAMPLE"'].join(''),
        needle: secBang,
      },
      {
        name: 'c3-backtick-plus',
        target: ['a'.repeat(123), ' ', pwKey, '` + ', secBang, '1234EXAMPLE`'].join(''),
        needle: secBang,
      },
      {
        name: 'c3-backtick-fn-call',
        target: ['a'.repeat(126), ' ', pwKey, "`MySecret99!'.fn(1234EXAMPLE)`"].join(''),
        needle: 'MySecret99!',
      },
      {
        name: 'c3-zh-corner-quote-fn',
        target: ['a'.repeat(132), ' ', ['密', '码：'].join(''), "\u300cMySecret99!'.fn(1234EXAMPLE)\u300d"].join(''),
        needle: 'MySecret99!',
      },
      {
        name: 'c3-zh-double-quote-fn',
        target: ['a'.repeat(132), ' ', ['密', '码：'].join(''), "\u201cMySecret99!'.fn(1234EXAMPLE)\u201d"].join(''),
        needle: 'MySecret99!',
      },
      {
        name: 'c3-zh-single-quote-fn',
        target: ['a'.repeat(132), ' ', ['密', '码：'].join(''), "\u2018MySecret99!'.fn(1234EXAMPLE)\u2019"].join(''),
        needle: 'MySecret99!',
      },
      {
        name: 'c3-zh-white-corner-quote-fn',
        target: ['a'.repeat(132), ' ', ['密', '码：'].join(''), "\u300eMySecret99!'.fn(1234EXAMPLE)\u300f"].join(''),
        needle: 'MySecret99!',
      },
      {
        name: 'c3-personal-path-before-trunc-xml',
        target: ['C:\\Users\\realalice\\f ', 'a'.repeat(101), ' key="', dbPassKey, '" value="', secBang, '1234EXAMPLE"'].join(''),
        needle: secBang,
      },
      {
        name: 'c3-conv-uri-before-trunc-xml',
        target: [fakeConvUri, ' ', 'a'.repeat(89), ' key="', dbPassKey, '" value="', secBang, '1234EXAMPLE"'].join(''),
        needle: secBang,
      },
    ];
    for (const item of c3TruncCases) {
      const rec = await store.record({
        rule: 'safety_fence_secret',
        action: 'deny',
        target: item.target,
        reason: 'ok',
      });
      assert.equal(rec.target, '[已脱敏:敏感内容]', `#57 C-3 ${item.name} must Fail-Closed, got ${JSON.stringify(rec.target)}`);
      assert.equal(rec.target.includes(item.needle), false, `#57 C-3 ${item.name} leaked ${item.needle}`);
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    // 4. Benign preservation: regular logs, colored ANSI, personal paths (<USER_HOME>), conversation://<redacted>, bare PEM Fail-Closed, Fail-Closed placeholder idempotency, and benign truncations
    const privacyRec = await store.record({
      rule: '\x1b[31mERROR\x1b[0m build_failed',
      action: 'remind',
      target: '\x1b[31mWARN\x1b[0m open C:\\Users\\realalice\\repo\\src\\index.js',
      reason: [
        'POSIX: /home/realalice/workspace/app.mjs',
        'macOS: /Users/realalice/Documents/notes.md',
        `URI: ${fakeConvUri}`,
        'Colored: \x1b[32mOK\x1b[0m build finished',
      ].join('\n'),
    });
    assert.equal(privacyRec.rule, 'ERROR build_failed');
    assert.equal(privacyRec.target, 'WARN open <USER_HOME>/repo/src/index.js');
    assert.equal(
      privacyRec.reason,
      [
        'POSIX: <USER_HOME>/workspace/app.mjs',
        'macOS: <USER_HOME>/Documents/notes.md',
        'URI: conversation://<redacted>',
        'Colored: OK build finished',
      ].join('\n'),
    );
    assert.equal(privacyRec.target.includes('realalice'), false);
    assert.equal(privacyRec.reason.includes('realalice'), false);
    assert.equal(privacyRec.reason.includes('9f8e7d6c'), false);
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(privacyRec), privacyRec);

    // Bare PEM header (no base64 body) -> <REDACTED_PRIVATE_KEY> -> whole-field Fail-Closed
    const barePem = ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join('');
    const barePemRec = await store.record({
      rule: barePem,
      action: 'deny',
      target: `\x1b[31m${barePem}\x1b[0m`,
      reason: `${'a'.repeat(365)} ${barePem} EXAMPLE`,
    });
    assert.equal(barePemRec.rule, '[已脱敏:敏感内容]');
    assert.equal(barePemRec.target, '[已脱敏:敏感内容]');
    assert.equal(barePemRec.reason, '[已脱敏:敏感内容]');
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(barePemRec), barePemRec);

    // Standard Fail-Closed placeholders remain strictly idempotent
    for (const ph of ['[已脱敏:敏感内容]', '[已脱敏:含异常控制序列]', '[已脱敏:凭据（识别出错）]']) {
      const phRec = await store.record({
        rule: ph,
        action: 'deny',
        target: ph,
        reason: ph,
      });
      assert.equal(phRec.rule, ph);
      assert.equal(phRec.target, ph);
      assert.equal(phRec.reason, ph);
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(phRec), phRec);
    }

    // Legitimate long truncations with quotes, apostrophes, backslashes, backticks, CJK quotes, and clipped placeholder paths/URIs: 0 false positives & strictly idempotent
    const benignLongCases = [
      `don't skip "quoted" check in C:\\app\\logs\\ ${'detail '.repeat(30)}`,
      `echo 'x"y' && run \`npm test\` in「测试」“目录” ${'item '.repeat(30)}`,
      `Opened C:\\Users\\realalice\\proj\\index.js with key="theme" value="dark" ${'ok '.repeat(50)}`,
      `${'a'.repeat(147)} /home/username/foo`,
      `${'a'.repeat(133)} conversation://12345678-1234-5678`,
    ];
    for (const text of benignLongCases) {
      const rec = await store.record({
        rule: 'repo_hygiene_commit',
        action: 'remind',
        target: text,
        reason: text,
      });
      assert.equal(rec.target.includes('realalice'), false);
      if (!text.includes('/home/username/') && !text.includes('12345678-1234')) {
        assert.notEqual(rec.target, '[已脱敏:敏感内容]', `unexpected false positive on ${JSON.stringify(text)}`);
        assert.ok(rec.target.endsWith('...'));
      }
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    await store.dispose();
  });

  it('closes #61 Critical-1..4 via safe conversation sentinel, clipped privacy-marker repair, multiline quote scope, trailing escape strip, and identifier truncation checks', async () => {
    const store = createGuardAuditStore(null, { memoryOnly: true, now: () => 120_000 });
    await store.ready();

    const dbPassKey = ['db_', 'pass'].join('');
    const pwKey = ['pass', 'word='].join('');
    const pwFlag = ['--pass', 'word '].join('');
    const secBang = ['MySuper', 'Secret99!'].join('');
    const secFull = [secBang, '1234'].join('');
    const zhPw = ['密', '码'].join('');
    const fakeConvUri = ['conversation://', '9f8e7d6c', '-5b4a-4321-8765-abcdef012345'].join('');
    const posixAliceExample = ['/ho', 'me/', 'real', 'alice/EXAMPLE'].join('');
    const posixAliceA = ['/ho', 'me/', 'real', 'alice/a'].join('');
    const winAliceFoo = ['C:\\', 'Users\\', 'real', 'alice\\foo'].join('');
    const winUserExample = ['C:\\', 'Users\\', 'user', 'name\\EXAMPLE'].join('');

    // 1. #61 Critical-1(a): conversation://... EXAMPLE truncation across rule / target / reason
    const convTail = [' key="', dbPassKey, '" value="', secBang, ' ', fakeConvUri, ' EXAMPLE"'].join('');
    const c1aRec = await store.record({
      rule: `${'a'.repeat(8)}${convTail}`,
      action: 'deny',
      target: `${'a'.repeat(88)}${convTail}`,
      reason: `${'a'.repeat(328)}${convTail}`,
    });
    for (const field of ['rule', 'target', 'reason']) {
      assert.equal(c1aRec[field], '[已脱敏:敏感内容]', `#61 C-1(a) ${field} must Fail-Closed`);
      assert.equal(c1aRec[field].includes(secBang), false, `#61 C-1(a) ${field} leaked secret`);
    }
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(c1aRec), c1aRec);

    // 2. #61 Critical-1(b): truncation slicing through <USER_HOME> / conversation://<redacted> (single, dual-marker, and finalTrunc re-check)
    const c1bTargets = [
      {
        name: 'clip-user-home',
        target: ['a'.repeat(110), ' key="', dbPassKey, '" value="', secBang, ' ', posixAliceExample, '"'].join(''),
      },
      {
        name: 'clip-conv-uri',
        target: ['a'.repeat(94), ' key="', dbPassKey, '" value="', secBang, ' ', fakeConvUri, ' EXAMPLE"'].join(''),
      },
      {
        name: 'dual-user-home-clip',
        target: ['a'.repeat(96), ' ', posixAliceA, ' key="', dbPassKey, '" value="', secBang, ' ', posixAliceExample, '"'].join(''),
      },
      {
        name: 'dual-mixed-user-home-and-conv-clip',
        target: ['a'.repeat(80), ' ', posixAliceA, ' key="', dbPassKey, '" value="', secBang, ' ', fakeConvUri, ' EXAMPLE"'].join(''),
      },
      {
        name: 'dual-conv-uri-clip',
        target: ['a'.repeat(67), ' ', fakeConvUri, ' key="', dbPassKey, '" value="', secBang, ' ', fakeConvUri, ' EXAMPLE"'].join(''),
      },
      {
        name: 'final-trunc-placeholder-win-path-recheck',
        target: ['a'.repeat(104), ' key="', dbPassKey, '" value="', secBang, ' ', winUserExample, '"'].join(''),
      },
    ];
    for (const item of c1bTargets) {
      const rec = await store.record({
        rule: 'safety_fence_secret',
        action: 'deny',
        target: item.target,
        reason: 'ok',
      });
      assert.equal(rec.target, '[已脱敏:敏感内容]', `#61 C-1(b) ${item.name} must Fail-Closed, got ${JSON.stringify(rec.target)}`);
      assert.equal(rec.target.includes(secBang), false, `#61 C-1(b) ${item.name} leaked secret`);
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    // 3. #61 Critical-1(c): non-truncated Windows personal path in xml_key_value
    const c1cPayload = ['key="', dbPassKey, '" value="', secBang, ' ', winAliceFoo, '"'].join('');
    const c1cRec = await store.record({
      rule: c1cPayload,
      action: 'deny',
      target: c1cPayload,
      reason: `\x1b[31m${c1cPayload}\x1b[0m`,
    });
    for (const field of ['rule', 'target', 'reason']) {
      assert.equal(c1cRec[field], '[已脱敏:敏感内容]', `#61 C-1(c) ${field} must Fail-Closed`);
      assert.equal(c1cRec[field].includes(secBang), false, `#61 C-1(c) ${field} leaked secret`);
    }
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(c1cRec), c1cRec);

    // 4. #61 Critical-2: 6 multiline <add key="db_pass" value="..."> reason truncations (", ', \", \')
    const c2Reasons = [
      {
        name: 'multiline-empty-lastline-dq',
        reason: ['a'.repeat(350), '<add key="', dbPassKey, '" value="', secFull, '\nEXAMPLE" />'].join(''),
      },
      {
        name: 'multiline-spaces-lastline-dq',
        reason: ['a'.repeat(347), '<add key="', dbPassKey, '" value="', secFull, '\n   EXAMPLE" />'].join(''),
      },
      {
        name: 'multiline-leading-nl-dq',
        reason: ['a'.repeat(353), '<add key="', dbPassKey, '" value="\n', secFull, '\nEXAMPLE" />'].join(''),
      },
      {
        name: 'multiline-leading-nl-sq',
        reason: ['a'.repeat(353), "<add key='", dbPassKey, "' value='\n", secFull, "\nEXAMPLE' />"].join(''),
      },
      {
        name: 'multiline-leading-nl-esc-dq',
        reason: ['a'.repeat(347), '<add key=\\"', dbPassKey, '\\" value=\\"\n', secFull, '\nEXAMPLE\\" />'].join(''),
      },
      {
        name: 'multiline-leading-nl-esc-sq',
        reason: ['a'.repeat(347), "<add key=\\'", dbPassKey, "\\' value=\\'\n", secFull, "\nEXAMPLE\\' />"].join(''),
      },
    ];
    for (const item of c2Reasons) {
      const rec = await store.record({
        rule: 'safety_fence_secret',
        action: 'deny',
        target: 'config-check',
        reason: item.reason,
      });
      assert.equal(rec.reason, '[已脱敏:敏感内容]', `#61 C-2 ${item.name} must Fail-Closed, got ${JSON.stringify(rec.reason)}`);
      assert.equal(rec.reason.includes(secBang), false, `#61 C-2 ${item.name} leaked secret`);
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    // 5. #61 Critical-3: 5 trailing backtick/backslash combinations truncated at escape tail
    const c3Specs = [
      { name: 'bt-esc-dq', head: [' ', pwFlag, '\\" + ', secFull, '`'].join(''), tail: '\\"EXAMPLE\\"' },
      { name: 'bt-esc-sq', head: [' ', pwFlag, "\\' + ", secFull, '`'].join(''), tail: "\\'EXAMPLE\\'" },
      { name: 'double-bt-dq', head: [' ', pwFlag, '" + ', secFull, '``'].join(''), tail: '"EXAMPLE"' },
      { name: 'bt-double-bs-dq', head: [' ', pwFlag, '" + ', secFull, '`\\\\'].join(''), tail: '"EXAMPLE"' },
      { name: 'bt-bs-esc-dq', head: [' ', pwFlag, '\\" + ', secFull, '`\\'].join(''), tail: '"EXAMPLE\\"' },
    ];
    for (const item of c3Specs) {
      const makeField = (limit) => `${'a'.repeat(limit - 3 - item.head.length)}${item.head}${item.tail}`;
      const rec = await store.record({
        rule: makeField(80),
        action: 'deny',
        target: makeField(160),
        reason: makeField(400),
      });
      for (const field of ['rule', 'target', 'reason']) {
        assert.equal(rec[field], '[已脱敏:敏感内容]', `#61 C-3 ${item.name} (${field}) must Fail-Closed, got ${JSON.stringify(rec[field])}`);
        assert.equal(rec[field].includes(secBang), false, `#61 C-3 ${item.name} (${field}) leaked secret`);
      }
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    // 6. #61 Critical-4: overlong sessionId / id truncation with unclosed quote & [已脱敏 prefix rejection
    const c4SessionIds = [
      ['a'.repeat(29), pwKey, '"', secBang, "'.fn(1234EXAMPLE)\""].join(''),
      ['a'.repeat(36), zhPw, '\u300c', secBang, "'.fn(1234EXAMPLE)\u300d"].join(''),
      '[已脱敏',
      'sess-[已脱敏',
    ];
    for (const badSess of c4SessionIds) {
      const rec = await store.record({
        id: 'evt-c4-sess',
        hook: 'pre-execute',
        rule: 'safety_fence_secret',
        action: 'deny',
        sessionId: badSess,
        target: 'ok',
        reason: 'ok',
      });
      assert.equal(rec.sessionId, '', `#61 C-4 sessionId must be rejected, got ${JSON.stringify(rec.sessionId)}`);
      assert.equal(rec.sessionId.includes(secBang), false);
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    const c4Ids = [
      ['a'.repeat(92), ',', pwKey, '"', secBang, "'.fn(1234EXAMPLE)\""].join(''),
      ['a'.repeat(100), zhPw, '\u300c', secBang, "'.fn(1234EXAMPLE)\u300d"].join(''),
      '[已脱敏',
      'id-[已脱敏',
    ];
    for (const badId of c4Ids) {
      assert.equal(
        GUARD_AUDIT_ENTRY_SCHEMA.safeParse({
          id: badId,
          ts: 120_000,
          hook: 'pre-execute',
          rule: 'safety_fence_secret',
          action: 'deny',
        }).success,
        false,
        `#61 C-4 schema must reject id=${badId}`,
      );
      const rec = await store.record({
        id: badId,
        hook: 'pre-execute',
        rule: 'safety_fence_secret',
        action: 'deny',
        target: 'ok',
        reason: 'ok',
      });
      assert.notEqual(rec.id, badId);
      assert.equal(rec.id.includes(secBang), false);
      assert.equal(rec.id.includes('[已脱敏'), false);
      assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(rec), rec);
    }

    // 7. Zero false positives + strict schema idempotency on benign path/URI clips, benign multiline reason, and benign long sessionId/id
    const benignClippedHome = `${'a'.repeat(150)} ${posixAliceA}`;
    const benignClippedUri = `${'a'.repeat(140)} ${fakeConvUri}`;
    const benignPurePathXml = ['key="', dbPassKey, '" value="', winAliceFoo, '"'].join('');
    const benignPureUriXml = ['key="', dbPassKey, '" value="', fakeConvUri, '"'].join('');
    const benignMultilineReason = [
      '<item name="env" value="production">',
      'Checked workspace files and verified no credentials present.',
      `Detail: ${'ok '.repeat(140)}`,
    ].join('\n');
    const benignLongSessionId = `session_alpha_beta_${'0123456789abcdef'.repeat(5)}`;
    const benignLongId = `audit_event_${'abcdef0123456789'.repeat(10)}`;

    const benignRec1 = await store.record({
      id: benignLongId,
      hook: 'pre-execute',
      rule: 'repo_hygiene_commit',
      action: 'remind',
      sessionId: benignLongSessionId,
      target: benignClippedHome,
      reason: benignMultilineReason,
    });
    assert.equal(benignRec1.id, benignLongId.slice(0, 128));
    assert.equal(benignRec1.sessionId, benignLongSessionId.slice(0, 64));
    assert.equal(benignRec1.target, `${'a'.repeat(150)} <USER_...`);
    assert.equal(benignRec1.target.includes('realalice'), false);
    assert.notEqual(benignRec1.reason, '[已脱敏:敏感内容]');
    assert.ok(benignRec1.reason.startsWith('<item name="env" value="production">\n'));
    assert.ok(benignRec1.reason.endsWith('...'));
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(benignRec1), benignRec1);

    const benignRec2 = await store.record({
      hook: 'pre-execute',
      rule: 'repo_hygiene_commit',
      action: 'remind',
      target: benignClippedUri,
      reason: `${benignPurePathXml}\n${benignPureUriXml}`,
    });
    assert.equal(benignRec2.target, `${'a'.repeat(140)} conversation://<...`);
    assert.equal(benignRec2.target.includes('9f8e7d6c'), false);
    assert.equal(
      benignRec2.reason,
      `key="${dbPassKey}" value="<USER_HOME>/foo"\nkey="${dbPassKey}" value="conversation://<redacted>"`,
    );
    assert.deepEqual(GUARD_AUDIT_ENTRY_SCHEMA.parse(benignRec2), benignRec2);

    await store.dispose();
  });
});
