import './helpers/isolate-tiangong-home.mjs';

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  RECEIPT_TIMEOUT_MS,
  SNAPSHOT_SCHEMA_VERSION,
  recordDecision,
  recordToolCompletion,
  verifyPending,
} from '../src/core/swarm-receipts.mjs';
import {
  SWARM_UNVERIFIABLE_REASONS,
  readEventWindow,
  swarmFields,
} from '../src/core/events.mjs';
import { readGateway } from '../src/core/gateway-models.mjs';
import { loadSettings } from '../src/core/settings.mjs';
import { getStateKey, markStateKey } from '../src/core/state.mjs';
import { dailyReviewReceipts, dailyReviewReports, dailyReviewTasks } from '../src/core/dragon-review.mjs';
import { approvedPlan, checkReservation, dragonAuthors, hasBinding } from '../src/core/dragon-proof.mjs';
import { reviewFixture } from './helpers/dragon-review-fixture.mjs';

const hash16 = (v) => createHash('sha256').update(String(v)).digest('hex').slice(0, 16);

function encodeForkRawSummary(forkParentId) {
  const payload = Buffer.from(String(forkParentId), 'utf8');
  return Buffer.concat([Buffer.from([0xc2, 0x01, payload.length]), payload]);
}

function createReceiptSandbox(t, prefix = 'dr-gw-receipts-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const home = join(root, 'home');
  const dataDir = join(root, 'plugin_data', 'dragon-rider');
  const appDataDir = join(root, 'antigravity');
  const adminSettingsPath = join(root, 'admin', 'admin_settings.json');
  const modernPath = join(home, '.gemini', 'config', 'config.json');
  const dbPath = join(appDataDir, 'conversation_summaries.db');

  mkdirSync(home, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });

  const db = new DatabaseSync(dbPath);
  db.exec(
    'CREATE TABLE conversation_summaries (' +
    'conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, project_id TEXT, ' +
    'agent_name TEXT, source TEXT, status TEXT, trajectory_type INTEGER DEFAULT 0, ' +
    'raw_summary BLOB, workspace_uris TEXT DEFAULT "", killed INTEGER DEFAULT 0)'
  );

  t.after(() => {
    try { db.close(); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const registerRow = ({
    id,
    parent = '',
    projectId = 'proj-1',
    agentName = '',
    source = '',
    status = 'CASCADE_RUN_STATUS_IDLE',
    trajectoryType = 0,
    forkParent = '',
    workspaceUris = '',
    killed = 0,
  }) => {
    const rawSummary = forkParent ? encodeForkRawSummary(forkParent) : null;
    db.prepare(
      'INSERT OR REPLACE INTO conversation_summaries ' +
      '(conversation_id, parent_conversation_id, project_id, agent_name, source, status, trajectory_type, raw_summary, workspace_uris, killed) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ).run(id, parent, projectId, agentName, source, status, trajectoryType, rawSummary, workspaceUris, killed);
  };

  const writeTranscript = (convId, entries) => {
    const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'transcript_full.jsonl'),
      entries.map((e) => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : ''),
      'utf8'
    );
  };

  const writeDescriptor = (parentId, childId, subagentDescriptor, overrideConversationId = childId) => {
    const dir = join(appDataDir, 'brain', parentId, '.system_generated', 'subagents');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${childId}.json`),
      JSON.stringify({ conversationId: overrideConversationId, subagentDescriptor }),
      'utf8'
    );
  };

  const writeGatewayConfig = (doc) => {
    mkdirSync(join(modernPath, '..'), { recursive: true });
    writeFileSync(modernPath, typeof doc === 'string' ? doc : JSON.stringify(doc, null, 2), 'utf8');
  };

  const gatewayOpts = (extra = {}) => ({
    home,
    env: {},
    platform: 'linux',
    hostVersion: '2.35.0',
    adminSettingsPath,
    modernPath,
    ...extra,
  });

  const makeCtx = (now, extra = {}) => ({
    dataDir,
    appDataDir,
    now,
    settings: loadSettings({ dataDir, gatewayOptions: gatewayOpts() }),
    ...extra,
  });

  const eventsOf = (type) => readEventWindow({ dataDir }).events.filter((e) => !type || e.event === type);
  const receipts = () => eventsOf('SwarmReceipt');
  const routes = () => eventsOf('SwarmRoute');
  const pendingState = (parentId, now) => getStateKey(`${hash16(parentId)}::swarmPending`, { dataDir, now });

  return {
    root,
    home,
    dataDir,
    appDataDir,
    modernPath,
    registerRow,
    writeTranscript,
    writeDescriptor,
    writeGatewayConfig,
    gatewayOpts,
    makeCtx,
    eventsOf,
    receipts,
    routes,
    pendingState,
  };
}

const plannerDone = (model, atMs, extra = {}) => ({
  type: 'PLANNER_RESPONSE',
  status: 'DONE',
  model,
  created_at: new Date(atMs).toISOString(),
  ...extra,
});

describe('Matrix #08: immutable dispatch snapshot across rebind (A -> B), gateway off, and process restart', () => {
  test('freezes expectedModel at dispatch; rebind A->B or disabling gateway yields verified/mismatch/pending->expired unverifiable without backfilling B', (t) => {
    const sb = createReceiptSandbox(t);
    const parentId = 'parent-conv-08';
    const t0 = 1_760_000_000_000;

    sb.registerRow({ id: parentId, projectId: 'proj-08' });
    sb.registerRow({ id: 'child-a', parent: parentId, projectId: 'proj-08', agentName: 'worker-a' });
    sb.registerRow({ id: 'child-b', parent: parentId, projectId: 'proj-08', agentName: 'worker-b' });
    sb.registerRow({ id: 'child-c', parent: parentId, projectId: 'proj-08', agentName: 'worker-c' });

    // 1. Gateway configured with flash = ['cloud/fast:max'] (model A)
    sb.writeGatewayConfig({
      gateway: { enabled: true },
      models: {
        tiers: {
          pro: ['Cloud/Core:High'],
          flash: ['cloud/fast:max'],
          flashLite: ['cloud/fast:none'],
        },
      },
    });
    const gwV1 = readGateway(sb.gatewayOpts());
    assert.equal(gwV1.tiers.flash, 'cloud/fast:max');
    const ctxV1 = sb.makeCtx(t0);

    const makeGatewayRoute = (role = 'l2Worker') => ({
      result: { decision: 'allow', overwrite: { model: 'flash' } },
      mode: 'gateway',
      callerModel: 'Cloud/Core:High',
      roleSelection: 'cloud/fast:max',
      tier: 'inherit',
      finalTier: 'flash',
      expectedModel: 'cloud/fast:max',
      gatewayConfigVersion: gwV1.configVersion,
      role,
      rule: 'autofill_swarm_model',
    });

    for (const [callId, workerName] of [
      ['call-a', 'worker-a'],
      ['call-b', 'worker-b'],
      ['call-c', 'worker-c'],
    ]) {
      const rec = recordDecision(
        {
          conversationId: parentId,
          toolCall: {
            id: callId,
            name: 'swarm',
            args: { action: 'add', name: workerName, model: 'inherit', brief: 'SECRET_BRIEF_08' },
          },
        },
        makeGatewayRoute(),
        ctxV1,
        { finalResult: { decision: 'allow', overwrite: { model: 'flash' } }, gateway: gwV1 }
      );
      assert.equal(rec.recorded, true);
      assert.equal(rec.snapshot.schemaVersion, SNAPSHOT_SCHEMA_VERSION);
      assert.equal(rec.snapshot.mode, 'gateway');
      assert.equal(rec.snapshot.finalTier, 'flash');
      assert.equal(rec.snapshot.expectedModel, 'cloud/fast:max');
      assert.equal(rec.snapshot.gatewayConfigVersion, gwV1.configVersion);
    }

    // 2. Rebind flash from A ('cloud/fast:max') -> B ('cloud/fast:high') BEFORE completion/verification!
    sb.writeGatewayConfig({
      gateway: { enabled: true },
      models: {
        tiers: {
          pro: ['Cloud/Core:High'],
          flash: ['cloud/fast:high'],
          flashLite: ['cloud/fast:none'],
        },
      },
    });
    const gwV2 = readGateway(sb.gatewayOpts());
    assert.equal(gwV2.tiers.flash, 'cloud/fast:high');
    assert.notEqual(gwV2.configVersion, gwV1.configVersion);

    // Member A runs A ('cloud/fast:max'), Member B runs B ('cloud/fast:high'), Member C has no log yet
    sb.writeTranscript('child-a', [plannerDone('cloud/fast:max', t0 + 1000)]);
    sb.writeTranscript('child-b', [plannerDone('cloud/fast:high', t0 + 1000)]);

    // Simulate fresh process ctx reading V2 settings
    const ctxV2 = sb.makeCtx(t0 + 2000);
    recordToolCompletion(
      {
        conversationId: parentId,
        toolCall: { id: 'call-a', name: 'swarm' },
        result: JSON.stringify({ status: 'added', name: 'worker-a', conversation_id: 'child-a' }),
      },
      ctxV2
    );

    // Now turn gateway COMPLETELY OFF before verifying B and C (simulating restart + gateway disabled)
    sb.writeGatewayConfig({ gateway: { enabled: false } });
    const ctxNativeOff = sb.makeCtx(t0 + 3000);
    assert.equal(ctxNativeOff.settings.modules.quotaGuard.modelRouting.gateway, undefined);

    recordToolCompletion(
      {
        conversationId: parentId,
        toolCall: { id: 'call-b', name: 'swarm' },
        result: JSON.stringify({ status: 'added', name: 'worker-b', conversation_id: 'child-b' }),
      },
      ctxNativeOff
    );
    recordToolCompletion(
      {
        conversationId: parentId,
        toolCall: { id: 'call-c', name: 'swarm' },
        result: JSON.stringify({ status: 'added', name: 'worker-c', conversation_id: 'child-c' }),
      },
      ctxNativeOff
    );

    // Verify receipts before timeout: A=verified, B=mismatch (never backfilled with B!), C=pending
    const beforeTimeout = sb.receipts();
    assert.equal(beforeTimeout.length, 2);

    assert.equal(beforeTimeout[0].action, 'verified');
    assert.equal(beforeTimeout[0].receiptStatus, 'verified');
    assert.equal(beforeTimeout[0].mode, 'gateway');
    assert.equal(beforeTimeout[0].finalTier, 'flash');
    assert.equal(beforeTimeout[0].expectedModel, 'cloud/fast:max');
    assert.equal(beforeTimeout[0].observedModel, 'cloud/fast:max');
    assert.equal(beforeTimeout[0].gatewayConfigVersion, gwV1.configVersion);

    assert.equal(beforeTimeout[1].action, 'mismatch');
    assert.equal(beforeTimeout[1].receiptStatus, 'mismatch');
    assert.equal(beforeTimeout[1].mode, 'gateway');
    assert.equal(beforeTimeout[1].finalTier, 'flash');
    assert.equal(beforeTimeout[1].expectedModel, 'cloud/fast:max');
    assert.equal(beforeTimeout[1].observedModel, 'cloud/fast:high');
    assert.equal(beforeTimeout[1].gatewayConfigVersion, gwV1.configVersion);

    // Member C must still be pending in state
    const stateBeforeTimeout = sb.pendingState(parentId, t0 + 3000);
    assert.equal(stateBeforeTimeout.items.length, 1);
    assert.equal(stateBeforeTimeout.items[0].expectedModel, 'cloud/fast:max');

    // Advance past timeout -> Member C settles as unverifiable (receipt_expired) & clears pending
    const expiredOut = verifyPending(parentId, sb.makeCtx(t0 + RECEIPT_TIMEOUT_MS + 1));
    assert.equal(expiredOut.length, 1);
    assert.equal(expiredOut[0].receiptStatus, 'unverifiable');
    assert.equal(expiredOut[0].unverifiableReason, 'receipt_expired');

    const afterTimeout = sb.receipts();
    assert.equal(afterTimeout.length, 3);
    assert.equal(afterTimeout[2].action, 'unverifiable');
    assert.equal(afterTimeout[2].receiptStatus, 'unverifiable');
    assert.equal(afterTimeout[2].unverifiableReason, 'receipt_expired');
    assert.equal(afterTimeout[2].expectedModel, 'cloud/fast:max');
    assert.equal(sb.pendingState(parentId, t0 + RECEIPT_TIMEOUT_MS + 1).items.length, 0);

    // Repeat verifyPending after timeout -> dedup prevents duplicate unverifiable receipt
    assert.deepEqual(verifyPending(parentId, sb.makeCtx(t0 + RECEIPT_TIMEOUT_MS + 60_000)), []);
    assert.equal(sb.receipts().length, 3);
  });

  test('enforces exact case and effort equality (bare ID !== :none) and respects final merged/redacted hook result', (t) => {
    const sb = createReceiptSandbox(t);
    const parentId = 'parent-case';
    const t0 = 1_760_000_100_000;

    sb.registerRow({ id: parentId, projectId: 'proj-case' });
    sb.writeGatewayConfig({
      gateway: { enabled: true },
      models: {
        tiers: {
          pro: ['Cloud/Core:High'],
          flash: ['cloud/fast'],
          flashLite: ['cloud/fast:none'],
        },
      },
    });
    const gw = readGateway(sb.gatewayOpts());
    const ctx = sb.makeCtx(t0);

    // 1. deny / ask / force_ask NEVER enqueue a pending snapshot or receipt; deny SwarmRoute has empty finalTier/routedModel
    for (const badDecision of ['deny', 'ask', 'force_ask']) {
      const res = recordDecision(
        {
          conversationId: parentId,
          toolCall: { id: `call-${badDecision}`, name: 'swarm', args: { action: 'add', name: 'w', model: 'pro' } },
        },
        { result: { decision: badDecision }, mode: 'gateway', tier: 'pro', finalTier: '', expectedModel: '', role: 'l1Core', rule: 'test' },
        ctx,
        { finalResult: { decision: badDecision }, gateway: gw }
      );
      assert.equal(res.recorded, false);
      assert.equal(res.snapshot.finalTier, '');
      const routeEv = sb.routes().at(-1);
      assert.equal(routeEv.action, badDecision);
      assert.equal(routeEv.finalTier, undefined);
      assert.equal(routeEv.routedModel, '');
    }
    assert.equal(sb.pendingState(parentId, t0), null);

    // 2. Bare 'cloud/fast' vs explicit 'cloud/fast:none' -> mismatch; exact match -> verified; case mismatch -> mismatch
    const cases = [
      { id: 'c1', child: 'ch-1', tier: 'flash', expected: 'cloud/fast', observed: 'cloud/fast:none', want: 'mismatch' },
      { id: 'c2', child: 'ch-2', tier: 'flash', expected: 'cloud/fast', observed: 'cloud/fast', want: 'verified' },
      { id: 'c3', child: 'ch-3', tier: 'flash_lite', expected: 'cloud/fast:none', observed: 'cloud/fast:none', want: 'verified' },
      { id: 'c4', child: 'ch-4', tier: 'pro', expected: 'Cloud/Core:High', observed: 'cloud/core:high', want: 'mismatch' },
      { id: 'c5', child: 'ch-5', tier: 'pro', expected: 'Cloud/Core:High', observed: 'Cloud/Core:High', want: 'verified' },
    ];
    for (const tc of cases) {
      sb.registerRow({ id: tc.child, parent: parentId, projectId: 'proj-case', agentName: `w-${tc.id}` });
      sb.writeTranscript(tc.child, [plannerDone(tc.observed, t0 + 1000)]);
      recordDecision(
        {
          conversationId: parentId,
          toolCall: { id: tc.id, name: 'swarm', args: { action: 'add', name: `w-${tc.id}`, model: tc.tier } },
        },
        {
          result: { decision: 'allow' },
          mode: 'gateway',
          tier: tc.tier,
          finalTier: tc.tier,
          expectedModel: tc.expected,
          gatewayConfigVersion: gw.configVersion,
          role: 'l2Worker',
          rule: 'explicit',
        },
        ctx,
        { finalResult: { decision: 'allow' }, gateway: gw }
      );
      recordToolCompletion(
        {
          conversationId: parentId,
          toolCall: { id: tc.id, name: 'swarm' },
          result: JSON.stringify({ status: 'added', name: `w-${tc.id}`, conversation_id: tc.child }),
        },
        sb.makeCtx(t0 + 2000)
      );
    }
    assert.deepEqual(
      sb.receipts().map((e) => [e.expectedModel, e.observedModel, e.receiptStatus]),
      cases.map((tc) => [tc.expected, tc.observed, tc.want])
    );

    // 3. Final merged hook overwrite changes flash -> pro, and redacted dropped overwrite falls back to inherit
    sb.registerRow({ id: 'ch-merge', parent: parentId, projectId: 'proj-case', agentName: 'w-merge' });
    sb.writeTranscript('ch-merge', [plannerDone('Cloud/Core:High', t0 + 1000)]);
    const mergedRec = recordDecision(
      {
        conversationId: parentId,
        toolCall: { id: 'c-merge', name: 'swarm', args: { action: 'add', name: 'w-merge', model: 'inherit' } },
      },
      {
        result: { decision: 'allow', overwrite: { model: 'flash' } },
        mode: 'gateway',
        finalTier: 'flash',
        expectedModel: 'cloud/fast',
        gatewayConfigVersion: gw.configVersion,
        role: 'l1Core',
        rule: 'autofill',
      },
      ctx,
      { finalResult: { decision: 'allow', overwrite: { model: 'pro' } }, gateway: gw }
    );
    assert.equal(mergedRec.snapshot.finalTier, 'pro');
    assert.equal(mergedRec.snapshot.expectedModel, 'Cloud/Core:High');
    recordToolCompletion(
      {
        conversationId: parentId,
        toolCall: { id: 'c-merge', name: 'swarm' },
        result: JSON.stringify({ status: 'added', name: 'w-merge', conversation_id: 'ch-merge' }),
      },
      sb.makeCtx(t0 + 2000)
    );
    assert.equal(sb.receipts().at(-1).receiptStatus, 'verified');
    assert.equal(sb.receipts().at(-1).finalTier, 'pro');

    // Redaction dropped overwrite -> finalResult has no overwrite, so original args 'inherit' (or '') was dispatched
    // Even if route originally carried tier_unbound/tier_ambiguous for 'flash', fallback to inherit MUST record inherit_unknown_caller!
    sb.registerRow({ id: 'ch-redact', parent: parentId, projectId: 'proj-case', agentName: 'w-redact' });
    sb.writeTranscript('ch-redact', [plannerDone('cloud/fast', t0 + 1000)]);
    const redactedRec = recordDecision(
      {
        conversationId: parentId,
        toolCall: { id: 'c-redact', name: 'swarm', args: { action: 'add', name: 'w-redact', model: 'inherit' } },
      },
      {
        result: { decision: 'allow', overwrite: { model: 'flash' } },
        mode: 'gateway',
        finalTier: 'flash',
        expectedModel: '',
        unverifiableReason: 'tier_ambiguous',
        gatewayConfigVersion: gw.configVersion,
        role: 'l2Worker',
        rule: 'autofill',
      },
      ctx,
      { finalResult: { decision: 'allow' }, gateway: gw }
    );
    assert.equal(redactedRec.snapshot.finalTier, 'inherit');
    assert.equal(redactedRec.snapshot.expectedModel, '');
    assert.equal(redactedRec.snapshot.unverifiableReason, 'inherit_unknown_caller');
    recordToolCompletion(
      {
        conversationId: parentId,
        toolCall: { id: 'c-redact', name: 'swarm' },
        result: JSON.stringify({ status: 'added', name: 'w-redact', conversation_id: 'ch-redact' }),
      },
      sb.makeCtx(t0 + 2000)
    );
    assert.equal(sb.receipts().at(-1).receiptStatus, 'unverifiable');
    assert.equal(sb.receipts().at(-1).unverifiableReason, 'inherit_unknown_caller');

    // Redaction dropped overwrite with args.model === '' -> normalizes to 'inherit' (inherit_unknown_caller, NOT tier_invalid)
    const redactedEmptyRec = recordDecision(
      {
        conversationId: parentId,
        toolCall: { id: 'c-redact-empty', name: 'swarm', args: { action: 'add', name: 'w-empty', model: '' } },
      },
      {
        result: { decision: 'allow', overwrite: { model: 'flash' } },
        mode: 'gateway',
        finalTier: 'flash',
        expectedModel: 'cloud/fast',
        unverifiableReason: 'tier_unbound',
        gatewayConfigVersion: gw.configVersion,
        role: 'l2Worker',
        rule: 'autofill',
      },
      ctx,
      { finalResult: { decision: 'allow' }, gateway: gw }
    );
    assert.equal(redactedEmptyRec.snapshot.finalTier, 'inherit');
    assert.equal(redactedEmptyRec.snapshot.expectedModel, '');
    assert.equal(redactedEmptyRec.snapshot.unverifiableReason, 'inherit_unknown_caller');

    // Cross-tier merge: route(inherit, inherit_unknown_caller) overwritten to unbound tier vs invalid multi-element tier vs illegal tier
    sb.writeGatewayConfig({
      gateway: { enabled: true },
      models: {
        tiers: {
          pro: ['cloud/a:high', 'cloud/b:high'], // multiple_elements -> tier_invalid
          flash: [],                             // empty -> tier_unbound
        },
      },
    });
    const gwMixed = readGateway(sb.gatewayOpts());

    const mergeToInvalidTier = recordDecision(
      {
        conversationId: parentId,
        toolCall: { id: 'c-x-invalid', name: 'swarm', args: { action: 'add', name: 'w-xi', model: 'inherit' } },
      },
      {
        result: { decision: 'allow' },
        mode: 'gateway',
        finalTier: 'inherit',
        expectedModel: '',
        unverifiableReason: 'inherit_unknown_caller',
        gatewayConfigVersion: gwMixed.configVersion,
        role: 'l1Core',
        rule: 'explicit',
      },
      sb.makeCtx(t0),
      { finalResult: { decision: 'allow', overwrite: { model: 'pro' } }, gateway: gwMixed }
    );
    assert.equal(mergeToInvalidTier.snapshot.finalTier, 'pro');
    assert.equal(mergeToInvalidTier.snapshot.expectedModel, '');
    assert.equal(mergeToInvalidTier.snapshot.unverifiableReason, 'tier_invalid');

    const mergeToUnboundTier = recordDecision(
      {
        conversationId: parentId,
        toolCall: { id: 'c-x-unbound', name: 'swarm', args: { action: 'add', name: 'w-xu', model: 'inherit' } },
      },
      {
        result: { decision: 'allow' },
        mode: 'gateway',
        finalTier: 'inherit',
        expectedModel: '',
        unverifiableReason: 'inherit_unknown_caller',
        gatewayConfigVersion: gwMixed.configVersion,
        role: 'l2Worker',
        rule: 'explicit',
      },
      sb.makeCtx(t0),
      { finalResult: { decision: 'allow', overwrite: { model: 'flash' } }, gateway: gwMixed }
    );
    assert.equal(mergeToUnboundTier.snapshot.finalTier, 'flash');
    assert.equal(mergeToUnboundTier.snapshot.expectedModel, '');
    assert.equal(mergeToUnboundTier.snapshot.unverifiableReason, 'tier_unbound');

    // Cross-tier overwrite to illegal tier value or conflicting Model/model -> tier_invalid (never carries old tier_unbound)
    for (const [cid, badOverwrite] of [
      ['c-x-badval', { model: 'ultra' }],
      ['c-x-conflict', { Model: 'pro', model: 'flash' }],
      ['c-x-emptystr', { model: '' }],
    ]) {
      const badRec = recordDecision(
        {
          conversationId: parentId,
          toolCall: { id: cid, name: 'swarm', args: { action: 'add', name: 'w-bad', model: 'flash' } },
        },
        {
          result: { decision: 'allow' },
          mode: 'gateway',
          finalTier: 'flash',
          expectedModel: '',
          unverifiableReason: 'tier_unbound',
          gatewayConfigVersion: gwMixed.configVersion,
          role: 'l2Worker',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow', overwrite: badOverwrite }, gateway: gwMixed }
      );
      assert.equal(badRec.snapshot.finalTier, '', cid);
      assert.equal(badRec.snapshot.expectedModel, '', cid);
      assert.equal(badRec.snapshot.unverifiableReason, 'tier_invalid', cid);
    }

    // Missing route.finalTier + illegal overwrite MUST always record tier_invalid (never inherit route.unverifiableReason)
    for (const [cid, badOverwrite] of [
      ['c-emptyrt-badval', { model: 'ultra' }],
      ['c-emptyrt-emptystr', { model: '' }],
      ['c-emptyrt-conflict', { Model: 'pro', model: 'flash' }],
    ]) {
      const emptyRtBad = recordDecision(
        {
          conversationId: parentId,
          toolCall: { id: cid, name: 'swarm', args: { action: 'add', name: 'w-ert', model: 'flash' } },
        },
        {
          result: { decision: 'allow' },
          mode: 'gateway',
          finalTier: '',
          expectedModel: '',
          unverifiableReason: 'inherit_unknown_caller',
          role: 'l2Worker',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow', overwrite: badOverwrite }, gateway: gwMixed }
      );
      assert.equal(emptyRtBad.snapshot.finalTier, '', cid);
      assert.equal(emptyRtBad.snapshot.expectedModel, '', cid);
      assert.equal(emptyRtBad.snapshot.unverifiableReason, 'tier_invalid', cid);
    }

    // Missing route.finalTier + fromOverwrite OR dropped route.result.overwrite without confirmed trustedGw MUST NOT carry stale route.expectedModel
    const noRouteTierOverwrite = recordDecision(
      {
        conversationId: parentId,
        toolCall: { id: 'c-noroutetier', name: 'swarm', args: { action: 'add', name: 'w-nrt', model: 'flash' } },
      },
      {
        result: { decision: 'allow' },
        mode: 'gateway',
        expectedModel: 'cloud/stale-flash:high',
        role: 'l2Worker',
        rule: 'explicit',
      },
      { dataDir: sb.dataDir, appDataDir: sb.appDataDir, now: t0 },
      { finalResult: { decision: 'allow', overwrite: { model: 'pro' } }, gateway: null }
    );
    assert.equal(noRouteTierOverwrite.snapshot.finalTier, 'pro');
    assert.equal(noRouteTierOverwrite.snapshot.expectedModel, '');
    assert.equal(noRouteTierOverwrite.snapshot.unverifiableReason, 'tier_unbound');

    const droppedOverwriteNoRouteTier = recordDecision(
      {
        conversationId: parentId,
        toolCall: { id: 'c-drop-nrt', name: 'swarm', args: { action: 'add', name: 'w-dnrt', model: 'pro' } },
      },
      {
        result: { decision: 'allow', overwrite: { model: 'flash' } },
        mode: 'gateway',
        expectedModel: 'cloud/stale-flash:high',
        role: 'l2Worker',
        rule: 'explicit',
      },
      { dataDir: sb.dataDir, appDataDir: sb.appDataDir, now: t0 },
      { finalResult: { decision: 'allow' }, gateway: null }
    );
    assert.equal(droppedOverwriteNoRouteTier.snapshot.finalTier, 'pro');
    assert.equal(droppedOverwriteNoRouteTier.snapshot.expectedModel, '');
    assert.equal(droppedOverwriteNoRouteTier.snapshot.unverifiableReason, 'tier_unbound');
  });
});

describe('Matrix #09: anti-spoofing, same-named old member, failure clearing, dedup & independent switch window', () => {
  test('blocks same-named old member, other call receipts, parent proxy, creation failures, and duplicate completions', (t) => {
    const sb = createReceiptSandbox(t);
    const parentId = 'parent-09';
    const t0 = 1_760_000_200_000;

    sb.registerRow({ id: parentId, projectId: 'proj-09' });
    sb.registerRow({ id: 'old-worker', parent: parentId, projectId: 'proj-09', agentName: 'worker-dup' });
    sb.registerRow({ id: 'new-worker', parent: parentId, projectId: 'proj-09', agentName: 'worker-dup' });
    // Parent AND old-worker already ran the target model!
    sb.writeTranscript(parentId, [plannerDone('cloud/fast:max', t0)]);
    sb.writeTranscript('old-worker', [plannerDone('cloud/fast:max', t0 - 5000), plannerDone('cloud/fast:max', t0 + 1000)]);

    sb.writeGatewayConfig({
      gateway: { enabled: true },
      models: { tiers: { flash: ['cloud/fast:max'] } },
    });
    const gw = readGateway(sb.gatewayOpts());
    const route = {
      result: { decision: 'allow' },
      mode: 'gateway',
      tier: 'flash',
      finalTier: 'flash',
      expectedModel: 'cloud/fast:max',
      gatewayConfigVersion: gw.configVersion,
      role: 'l2Worker',
      rule: 'explicit',
    };

    // 1. Creation failures & unconfirmed results immediately clear pending with ZERO receipts
    const failurePayloads = [
      { result: { ok: false, status: 'added', name: 'worker-dup', conversation_id: 'old-worker' } },
      { result: { success: false, status: 'added', conversation_id: 'old-worker' } },
      { result: { isError: true, status: 'added', conversation_id: 'old-worker' } },
      { result: { error: 'spawn failed' } },
      { result: { status: 'FAILED', conversation_id: 'old-worker' } },
      { result: 'Error: quota exceeded' },
      { result: { status: 'added', name: 'worker-dup' } }, // missing conversation_id (tool success alone != proof)
      { result: { status: 'added', name: 'worker-dup', conversation_id: parentId } }, // parent proxy spoof!
      { result: { status: 'added', name: 'wrong-name', conversation_id: 'new-worker' } }, // mismatched name
      { result: { status: 'pending', members: [{ conversation_id: 'old-worker' }, { conversation_id: 'new-worker' }] } }, // unconfirmed multi-member
      { result: { members: [{ conversation_id: 'old-worker' }, { conversation_id: 'new-worker' }] } }, // multi-member without success flag
      { isError: true, result: { status: 'added', name: 'worker-dup', conversation_id: 'new-worker' } },
    ];
    for (let i = 0; i < failurePayloads.length; i += 1) {
      const callId = `fail-${i}`;
      recordDecision(
        { conversationId: parentId, toolCall: { id: callId, name: 'swarm', args: { action: 'add', name: 'worker-dup', model: 'flash' } } },
        route,
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, gateway: gw }
      );
      const out = recordToolCompletion(
        { conversationId: parentId, toolCall: { id: callId, name: 'swarm' }, ...failurePayloads[i] },
        sb.makeCtx(t0 + 500)
      );
      assert.ok(out.status === 'cleared_failed' || out.status === 'cleared_unconfirmed', `case ${i}: ${out.status}`);
      assert.equal(sb.receipts().length, 0);
      assert.equal(sb.pendingState(parentId, t0 + 500).items.length, 0);
    }

    // 2. Older CLI omits result -> other-call transcript receipt MUST NOT satisfy our call, and old-worker MUST NOT spoof new-worker
    const callGood = { id: 'call-good', name: 'swarm', args: { action: 'add', name: 'worker-dup', model: 'flash' } };
    recordDecision({ conversationId: parentId, toolCall: callGood }, route, sb.makeCtx(t0), { finalResult: { decision: 'allow' }, gateway: gw });
    recordToolCompletion({ conversationId: parentId, toolCall: { id: 'call-good', name: 'swarm' } }, sb.makeCtx(t0 + 500));

    const header = `Created At: ${new Date(t0 + 500).toISOString()}\nCompleted At: ${new Date(t0 + 500).toISOString()}\n`;
    const otherReceipt = {
      type: 'GENERIC',
      status: 'DONE',
      content: header + JSON.stringify({ status: 'added', name: 'worker-dup', conversation_id: 'old-worker' }),
    };
    sb.writeTranscript(parentId, [
      { type: 'PLANNER_RESPONSE', status: 'DONE', model: 'cloud/fast:max', created_at: new Date(t0).toISOString(), tool_calls: [{ ...callGood, id: 'other-call-id' }] },
      otherReceipt,
    ]);
    verifyPending(parentId, sb.makeCtx(t0 + 1000));
    assert.equal(sb.receipts().length, 0);

    // Matching call points to new-worker (which has no log yet) -> still pending, never borrows old-worker's log!
    const newReceipt = {
      type: 'GENERIC',
      status: 'DONE',
      content: header + JSON.stringify({ status: 'added', name: 'worker-dup', conversation_id: 'new-worker' }),
    };
    sb.writeTranscript(parentId, [
      { type: 'PLANNER_RESPONSE', status: 'DONE', model: 'cloud/fast:max', created_at: new Date(t0).toISOString(), tool_calls: [callGood] },
      newReceipt,
    ]);
    verifyPending(parentId, sb.makeCtx(t0 + 1500));
    assert.equal(sb.receipts().length, 0);

    // Now new-worker logs Turn 1 (mismatch) AND later Turn 2 (target) -> first response decides mismatch!
    sb.writeTranscript('new-worker', [
      plannerDone('cloud/fast:high', t0 + 2000),
      plannerDone('cloud/fast:max', t0 + 3000),
    ]);
    verifyPending(parentId, sb.makeCtx(t0 + 3500));
    assert.equal(sb.receipts().length, 1);
    assert.equal(sb.receipts()[0].receiptStatus, 'mismatch');
    assert.equal(sb.receipts()[0].observedModel, 'cloud/fast:high');

    // 3. Duplicate PostToolUse, duplicate verifyPending, and duplicate PreToolUse replay NEVER double-count
    for (let i = 0; i < 3; i += 1) {
      const dupComp = recordToolCompletion(
        {
          conversationId: parentId,
          toolCall: { id: 'call-good', name: 'swarm' },
          result: JSON.stringify({ status: 'added', name: 'worker-dup', conversation_id: 'new-worker' }),
        },
        sb.makeCtx(t0 + 4000 + i)
      );
      assert.equal(dupComp.status, 'duplicate');
      verifyPending(parentId, sb.makeCtx(t0 + 4000 + i));
    }
    const replayDecision = recordDecision(
      { conversationId: parentId, toolCall: callGood },
      route,
      sb.makeCtx(t0 + 5000),
      { finalResult: { decision: 'allow' }, gateway: gw }
    );
    assert.equal(replayDecision.recorded, false);
    assert.equal(sb.receipts().length, 1);
  });

  test('isolates switch verification window after confirmation for both target-member and self-switch (never eats pre-switch logs)', (t) => {
    const sb = createReceiptSandbox(t);
    const parentId = 'parent-sw';
    const memberId = 'member-sw';
    const t0 = 1_760_000_300_000;

    sb.registerRow({ id: parentId, projectId: 'proj-sw' });
    sb.registerRow({ id: memberId, parent: parentId, projectId: 'proj-sw', agentName: 'worker-sw' });

    sb.writeGatewayConfig({
      gateway: { enabled: true },
      models: { tiers: { pro: ['cloud/pro:high'], flash: ['cloud/fast:max'] } },
    });
    const gw = readGateway(sb.gatewayOpts());
    const switchRoute = {
      result: { decision: 'allow' },
      mode: 'gateway',
      tier: 'flash',
      finalTier: 'flash',
      expectedModel: 'cloud/fast:max',
      gatewayConfigVersion: gw.configVersion,
      role: 'l2Worker',
      rule: 'explicit',
    };

    // Pre-switch log BEFORE dispatch AND in-flight log BETWEEN dispatch (t0) and confirmation (t0 + 2000)
    sb.writeTranscript(memberId, [
      plannerDone('cloud/fast:max', t0 - 1000),
      plannerDone('cloud/fast:max', t0 + 500),
    ]);

    recordDecision(
      {
        conversationId: parentId,
        toolCall: { id: 'sw-member', name: 'swarm', args: { action: 'model', name: 'worker-sw', model: 'flash' } },
      },
      switchRoute,
      sb.makeCtx(t0),
      { finalResult: { decision: 'allow' }, gateway: gw }
    );

    // Switch confirmed at t0 + 2000
    recordToolCompletion(
      {
        conversationId: parentId,
        toolCall: { id: 'sw-member', name: 'swarm' },
        result: JSON.stringify({ status: 'switched', name: 'worker-sw' }),
      },
      sb.makeCtx(t0 + 2000)
    );
    // Duplicate completion arriving later MUST NOT shift confirmedAt or produce duplicate receipt
    const dupPending = recordToolCompletion(
      {
        conversationId: parentId,
        toolCall: { id: 'sw-member', name: 'swarm' },
        result: JSON.stringify({ status: 'switched', name: 'worker-sw' }),
      },
      sb.makeCtx(t0 + 5000)
    );
    assert.equal(dupPending.status, 'duplicate');
    assert.equal(sb.receipts().length, 0, 'pre-switch and in-flight logs must NEVER satisfy switch');

    // Member executes first post-switch turn at t0 + 3000 (after confirmedAt=2000, before dup=5000!)
    sb.writeTranscript(memberId, [
      plannerDone('cloud/fast:max', t0 - 1000),
      plannerDone('cloud/fast:max', t0 + 500),
      plannerDone('cloud/fast:high', t0 + 3000),
    ]);
    verifyPending(parentId, sb.makeCtx(t0 + 6000));
    assert.equal(sb.receipts().length, 1);
    assert.equal(sb.receipts()[0].receiptStatus, 'mismatch');
    assert.equal(sb.receipts()[0].observedModel, 'cloud/fast:high');

    // Self-switch: skips pre-switch turn AND the PLANNER_RESPONSE that called swarm(action="model") even at same timestamp
    const selfCall = { id: 'sw-self', name: 'swarm', args: { action: 'model', model: 'pro' } };
    const selfSwitchAt = t0 + 10_000;
    sb.writeTranscript(parentId, [
      plannerDone('cloud/pro:high', selfSwitchAt - 5000),
      plannerDone('cloud/pro:high', selfSwitchAt, { tool_calls: [selfCall] }),
      { type: 'GENERIC', status: 'DONE', tool_call_id: 'sw-self', content: JSON.stringify({ status: 'switched' }) },
    ]);
    recordDecision(
      { conversationId: parentId, toolCall: selfCall },
      {
        result: { decision: 'allow' },
        mode: 'gateway',
        tier: 'pro',
        finalTier: 'pro',
        expectedModel: 'cloud/pro:high',
        gatewayConfigVersion: gw.configVersion,
        role: '',
        rule: 'explicit',
      },
      sb.makeCtx(selfSwitchAt),
      { finalResult: { decision: 'allow' }, gateway: gw }
    );
    recordToolCompletion(
      {
        conversationId: parentId,
        toolCall: { id: 'sw-self', name: 'swarm' },
        result: JSON.stringify({ status: 'switched' }),
      },
      sb.makeCtx(selfSwitchAt)
    );
    // Must STILL be pending (skipped both pre-switch log and the switch-issuing PLANNER_RESPONSE!)
    assert.equal(sb.receipts().length, 1);

    // Append genuine post-switch PLANNER_RESPONSE
    sb.writeTranscript(parentId, [
      plannerDone('cloud/pro:high', selfSwitchAt - 5000),
      plannerDone('cloud/pro:high', selfSwitchAt, { tool_calls: [selfCall] }),
      { type: 'GENERIC', status: 'DONE', tool_call_id: 'sw-self', content: JSON.stringify({ status: 'switched' }) },
      plannerDone('cloud/pro:high', selfSwitchAt + 1000),
    ]);
    verifyPending(parentId, sb.makeCtx(selfSwitchAt + 2000));
    assert.equal(sb.receipts().length, 2);
    assert.equal(sb.receipts()[1].receiptStatus, 'verified');
    assert.equal(sb.receipts()[1].observedModel, 'cloud/pro:high');

    // Self-switch when transcript has NO tool_calls (skipIdx < 0) and has an entry at time === confirmedAt:
    // MUST require time > confirmedAt so the pre/same-timestamp response is never eaten!
    const selfNoToolsAt = t0 + 20_000;
    sb.writeTranscript(parentId, [
      plannerDone('cloud/pro:high', selfNoToolsAt), // same timestamp, no tool_calls metadata -> skipIdx = -1
    ]);
    recordDecision(
      { conversationId: parentId, toolCall: { id: 'sw-self-notools', name: 'swarm', args: { action: 'model', model: 'pro' } } },
      {
        result: { decision: 'allow' },
        mode: 'gateway',
        tier: 'pro',
        finalTier: 'pro',
        expectedModel: 'cloud/pro:high',
        gatewayConfigVersion: gw.configVersion,
        role: '',
        rule: 'explicit',
      },
      sb.makeCtx(selfNoToolsAt),
      { finalResult: { decision: 'allow' }, gateway: gw }
    );
    recordToolCompletion(
      {
        conversationId: parentId,
        toolCall: { id: 'sw-self-notools', name: 'swarm' },
        result: JSON.stringify({ status: 'switched' }),
      },
      sb.makeCtx(selfNoToolsAt)
    );
    assert.equal(sb.receipts().length, 2, 'must stay pending when skipIdx < 0 and only time === confirmedAt exists');

    // Append genuine strictly-later turn -> now verifies!
    sb.writeTranscript(parentId, [
      plannerDone('cloud/pro:high', selfNoToolsAt),
      plannerDone('cloud/pro:high', selfNoToolsAt + 1),
    ]);
    verifyPending(parentId, sb.makeCtx(selfNoToolsAt + 500));
    assert.equal(sb.receipts().length, 3);
    assert.equal(sb.receipts()[2].receiptStatus, 'verified');

    // Target-member switch returning wrong body.name -> rejected (cleared_unconfirmed in PostToolUse & dropped in transcript fallback, 0 receipts)
    recordDecision(
      { conversationId: parentId, toolCall: { id: 'sw-wrong-name-post', name: 'swarm', args: { action: 'model', name: 'worker-sw', model: 'flash' } } },
      switchRoute,
      sb.makeCtx(t0 + 30_000),
      { finalResult: { decision: 'allow' }, gateway: gw }
    );
    const wrongNamePost = recordToolCompletion(
      {
        conversationId: parentId,
        toolCall: { id: 'sw-wrong-name-post', name: 'swarm' },
        result: JSON.stringify({ status: 'switched', name: 'other-worker' }),
      },
      sb.makeCtx(t0 + 31_000)
    );
    assert.equal(wrongNamePost.status, 'cleared_unconfirmed');
    assert.equal(sb.receipts().length, 3);

    const wrongNameCall = { id: 'sw-wrong-name-tx', name: 'swarm', args: { action: 'model', name: 'worker-sw', model: 'flash' } };
    recordDecision(
      { conversationId: parentId, toolCall: wrongNameCall },
      switchRoute,
      sb.makeCtx(t0 + 32_000),
      { finalResult: { decision: 'allow' }, gateway: gw }
    );
    recordToolCompletion({ conversationId: parentId, toolCall: wrongNameCall }, sb.makeCtx(t0 + 32_500));
    const swTxHeader = `Created At: ${new Date(t0 + 32_500).toISOString()}\nCompleted At: ${new Date(t0 + 32_500).toISOString()}\n`;
    sb.writeTranscript(parentId, [
      { type: 'PLANNER_RESPONSE', status: 'DONE', model: 'cloud/pro:high', created_at: new Date(t0 + 32_000).toISOString(), tool_calls: [wrongNameCall] },
      { type: 'GENERIC', status: 'DONE', tool_call_id: 'sw-wrong-name-tx', content: swTxHeader + JSON.stringify({ status: 'switched', name: 'other-worker' }) },
    ]);
    assert.deepEqual(verifyPending(parentId, sb.makeCtx(t0 + 33_000)), []);
    assert.equal(sb.receipts().length, 3);
    assert.equal(sb.pendingState(parentId, t0 + 33_000).items.length, 0);
  });

  test('enforces parent-child, projectId, non-fork, descriptor match, and all unverifiable reasons cleanly', (t) => {
    const sb = createReceiptSandbox(t);
    const parentId = 'parent-verify';
    const t0 = 1_760_000_400_000;

    sb.registerRow({ id: parentId, projectId: 'proj-v' });
    sb.writeGatewayConfig({
      gateway: { enabled: true },
      models: { tiers: { pro: ['cloud/pro:high'] } },
    });
    const gw = readGateway(sb.gatewayOpts());
    const proRoute = {
      result: { decision: 'allow' },
      mode: 'gateway',
      tier: 'pro',
      finalTier: 'pro',
      expectedModel: 'cloud/pro:high',
      gatewayConfigVersion: gw.configVersion,
      role: 'subagent',
      rule: 'explicit',
    };

    // (a) invoke_subagent with Antigravity banner + matching descriptor -> verified
    sb.registerRow({ id: 'sub-ok', parent: parentId, projectId: 'proj-v', agentName: 'research' });
    sb.writeDescriptor('parent-verify', 'sub-ok', { typeName: 'research', role: 'DocReader' });
    sb.writeTranscript('sub-ok', [plannerDone('cloud/pro:high', t0 + 1000)]);
    recordDecision(
      {
        conversationId: parentId,
        toolCall: { id: 'sub-1', name: 'invoke_subagent', args: { TypeName: 'research', Role: 'DocReader', Model: 'pro', Prompt: 'PRIVATE_SUBAGENT_PROMPT' } },
      },
      proRoute,
      sb.makeCtx(t0),
      { finalResult: { decision: 'allow' }, gateway: gw }
    );
    recordToolCompletion(
      {
        conversationId: parentId,
        toolCall: { id: 'sub-1', name: 'invoke_subagent' },
        result: 'Created the following subagent:\n{"conversationId":"sub-ok"}\nThe subagent will send you a message when it is done.',
      },
      sb.makeCtx(t0 + 1500)
    );
    assert.equal(sb.receipts().at(-1).receiptStatus, 'verified');

    // (b) invoke_subagent with mismatched descriptor role -> unverifiable (member_unmatched)
    sb.registerRow({ id: 'sub-bad-role', parent: parentId, projectId: 'proj-v', agentName: 'research' });
    sb.writeDescriptor(parentId, 'sub-bad-role', { typeName: 'research', role: 'DifferentRole' });
    sb.writeTranscript('sub-bad-role', [plannerDone('cloud/pro:high', t0 + 1000)]);
    recordDecision(
      {
        conversationId: parentId,
        toolCall: { id: 'sub-2', name: 'invoke_subagent', args: { TypeName: 'research', Role: 'ExpectedRole', Model: 'pro' } },
      },
      proRoute,
      sb.makeCtx(t0),
      { finalResult: { decision: 'allow' }, gateway: gw }
    );
    recordToolCompletion(
      {
        conversationId: parentId,
        toolCall: { id: 'sub-2', name: 'invoke_subagent' },
        result: JSON.stringify({ conversationId: 'sub-bad-role' }),
      },
      sb.makeCtx(t0 + 1500)
    );
    assert.equal(sb.receipts().at(-1).receiptStatus, 'unverifiable');
    assert.equal(sb.receipts().at(-1).unverifiableReason, 'member_unmatched');

    // (c) forked child (raw_summary protobuf field 24), wrong projectId, or mismatched swarm descriptor -> unverifiable (member_unmatched)
    sb.registerRow({ id: 'child-fork', parent: parentId, projectId: 'proj-v', agentName: 'w-fork', forkParent: parentId });
    sb.registerRow({ id: 'child-other-proj', parent: parentId, projectId: 'other-proj', agentName: 'w-proj' });
    sb.registerRow({ id: 'child-bad-desc', parent: parentId, projectId: 'proj-v', agentName: 'w-desc' });
    sb.writeDescriptor(parentId, 'child-bad-desc', { typeName: 'worker', role: 'Swarm Worker (someone-else)' });
    sb.writeTranscript('child-fork', [plannerDone('cloud/pro:high', t0 + 1000)]);
    sb.writeTranscript('child-other-proj', [plannerDone('cloud/pro:high', t0 + 1000)]);
    sb.writeTranscript('child-bad-desc', [plannerDone('cloud/pro:high', t0 + 1000)]);
    for (const [cid, name, child] of [
      ['c-fork', 'w-fork', 'child-fork'],
      ['c-proj', 'w-proj', 'child-other-proj'],
      ['c-desc', 'w-desc', 'child-bad-desc'],
    ]) {
      recordDecision(
        { conversationId: parentId, toolCall: { id: cid, name: 'swarm', args: { action: 'add', name, model: 'pro' } } },
        proRoute,
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, gateway: gw }
      );
      recordToolCompletion(
        { conversationId: parentId, toolCall: { id: cid, name: 'swarm' }, result: JSON.stringify({ status: 'added', name, conversation_id: child }) },
        sb.makeCtx(t0 + 1500)
      );
      assert.equal(sb.receipts().at(-1).receiptStatus, 'unverifiable', cid);
      assert.equal(sb.receipts().at(-1).unverifiableReason, 'member_unmatched', cid);
    }

    // Valid swarm descriptor -> verified
    sb.registerRow({ id: 'child-good-desc', parent: parentId, projectId: 'proj-v', agentName: 'w-good' });
    sb.writeDescriptor(parentId, 'child-good-desc', { typeName: 'worker', role: 'Swarm Worker (w-good)' });
    sb.writeTranscript('child-good-desc', [plannerDone('cloud/pro:high', t0 + 1000)]);
    recordDecision(
      { conversationId: parentId, toolCall: { id: 'c-good-desc', name: 'swarm', args: { action: 'add', name: 'w-good', model: 'pro' } } },
      proRoute,
      sb.makeCtx(t0),
      { finalResult: { decision: 'allow' }, gateway: gw }
    );
    recordToolCompletion(
      { conversationId: parentId, toolCall: { id: 'c-good-desc', name: 'swarm' }, result: JSON.stringify({ status: 'added', name: 'w-good', conversation_id: 'child-good-desc' }) },
      sb.makeCtx(t0 + 1500)
    );
    assert.equal(sb.receipts().at(-1).receiptStatus, 'verified');

    // (c2) Native mode observing a gateway ID -> observed_model_invalid (strict mode separation)
    sb.registerRow({ id: 'child-native-bad', parent: parentId, projectId: 'proj-v', agentName: 'w-nat' });
    sb.writeTranscript('child-native-bad', [plannerDone('cloud/pro:high', t0 + 1000)]);
    recordDecision(
      { conversationId: parentId, toolCall: { id: 'c-nat-bad', name: 'swarm', args: { action: 'add', name: 'w-nat', model: 'gemini-4-neon-xhigh' } } },
      { result: { decision: 'allow' }, mode: 'native', model: 'gemini-4-neon-xhigh', role: 'l1Core', rule: 'explicit' },
      sb.makeCtx(t0),
      { finalResult: { decision: 'allow' }, mode: 'native' }
    );
    recordToolCompletion(
      { conversationId: parentId, toolCall: { id: 'c-nat-bad', name: 'swarm' }, result: JSON.stringify({ status: 'added', name: 'w-nat', conversation_id: 'child-native-bad' }) },
      sb.makeCtx(t0 + 1500)
    );
    assert.equal(sb.receipts().at(-1).mode, 'native');
    assert.equal(sb.receipts().at(-1).receiptStatus, 'unverifiable');
    assert.equal(sb.receipts().at(-1).unverifiableReason, 'observed_model_invalid');

    // (d) observed_model_invalid (gateway mode observes non-gateway native ID or URL)
    sb.registerRow({ id: 'child-bad-obs', parent: parentId, projectId: 'proj-v', agentName: 'w-obs' });
    sb.writeTranscript('child-bad-obs', [plannerDone('gemini-4-neon-xhigh', t0 + 1000)]);
    recordDecision(
      { conversationId: parentId, toolCall: { id: 'c-obs', name: 'swarm', args: { action: 'add', name: 'w-obs', model: 'pro' } } },
      proRoute,
      sb.makeCtx(t0),
      { finalResult: { decision: 'allow' }, gateway: gw }
    );
    recordToolCompletion(
      { conversationId: parentId, toolCall: { id: 'c-obs', name: 'swarm' }, result: JSON.stringify({ status: 'added', name: 'w-obs', conversation_id: 'child-bad-obs' }) },
      sb.makeCtx(t0 + 1500)
    );
    assert.equal(sb.receipts().at(-1).receiptStatus, 'unverifiable');
    assert.equal(sb.receipts().at(-1).unverifiableReason, 'observed_model_invalid');

    // (e) explicit unbound tier (flash unbound at dispatch) -> unverifiable (tier_unbound), never backfilled if later bound
    sb.registerRow({ id: 'child-unbound', parent: parentId, projectId: 'proj-v', agentName: 'w-unb' });
    sb.writeTranscript('child-unbound', [plannerDone('cloud/later:high', t0 + 1000)]);
    recordDecision(
      { conversationId: parentId, toolCall: { id: 'c-unb', name: 'swarm', args: { action: 'add', name: 'w-unb', model: 'flash' } } },
      { result: { decision: 'allow' }, mode: 'gateway', tier: 'flash', finalTier: 'flash', expectedModel: '', gatewayConfigVersion: gw.configVersion, role: 'l2Worker', rule: 'explicit' },
      sb.makeCtx(t0),
      { finalResult: { decision: 'allow' }, gateway: gw }
    );
    // Later bind flash -> must NOT backfill c-unb!
    sb.writeGatewayConfig({ gateway: { enabled: true }, models: { tiers: { pro: ['cloud/pro:high'], flash: ['cloud/later:high'] } } });
    recordToolCompletion(
      { conversationId: parentId, toolCall: { id: 'c-unb', name: 'swarm' }, result: JSON.stringify({ status: 'added', name: 'w-unb', conversation_id: 'child-unbound' }) },
      sb.makeCtx(t0 + 1500)
    );
    assert.equal(sb.receipts().at(-1).receiptStatus, 'unverifiable');
    assert.equal(sb.receipts().at(-1).unverifiableReason, 'tier_unbound');

    // (f) member ambiguity on target switch (two live children with same name, switch result omits conversation_id)
    sb.registerRow({ id: 'dup-1', parent: parentId, projectId: 'proj-v', agentName: 'same-worker' });
    sb.registerRow({ id: 'dup-2', parent: parentId, projectId: 'proj-v', agentName: 'same-worker' });
    recordDecision(
      { conversationId: parentId, toolCall: { id: 'c-amb-sw', name: 'swarm', args: { action: 'model', name: 'same-worker', model: 'pro' } } },
      proRoute,
      sb.makeCtx(t0),
      { finalResult: { decision: 'allow' }, gateway: gw }
    );
    recordToolCompletion(
      { conversationId: parentId, toolCall: { id: 'c-amb-sw', name: 'swarm' }, result: JSON.stringify({ status: 'switched', name: 'same-worker' }) },
      sb.makeCtx(t0 + 1500)
    );
    assert.equal(sb.receipts().at(-1).receiptStatus, 'unverifiable');
    assert.equal(sb.receipts().at(-1).unverifiableReason, 'receipt_ambiguous');

    // (g) batch creation (tasks array) -> confirmed yields receipt_ambiguous; older CLI omitting result MUST wait for transcript confirmation!
    const receiptCountBeforeBatch = sb.receipts().length;
    const oldCliBatchFailCall = { id: 'c-batch-tx-fail', name: 'swarm', args: { action: 'add', name: 'sharded', tasks: ['a', 'b'], model: 'pro' } };
    recordDecision(
      { conversationId: parentId, toolCall: oldCliBatchFailCall },
      proRoute,
      sb.makeCtx(t0),
      { finalResult: { decision: 'allow' }, gateway: gw }
    );
    // Older CLI omits result -> stays pending (0 receipts) until transcript confirms or fails
    recordToolCompletion({ conversationId: parentId, toolCall: oldCliBatchFailCall }, sb.makeCtx(t0 + 500));
    assert.equal(sb.receipts().length, receiptCountBeforeBatch);

    // Transcript proves batch call FAILED -> dropped with 0 receipts!
    const failBatchHeader = `Created At: ${new Date(t0 + 500).toISOString()}\nCompleted At: ${new Date(t0 + 500).toISOString()}\n`;
    sb.writeTranscript(parentId, [
      { type: 'PLANNER_RESPONSE', status: 'DONE', model: 'cloud/pro:high', created_at: new Date(t0).toISOString(), tool_calls: [oldCliBatchFailCall] },
      { type: 'GENERIC', status: 'DONE', tool_call_id: 'c-batch-tx-fail', content: failBatchHeader + JSON.stringify({ status: 'FAILED', error: 'spawn error' }) },
    ]);
    assert.deepEqual(verifyPending(parentId, sb.makeCtx(t0 + 800)), []);
    assert.equal(sb.receipts().length, receiptCountBeforeBatch);
    assert.equal(sb.pendingState(parentId, t0 + 800).items.length, 0);

    // Older CLI omits result + transcript confirms { status: 'added', count: 2 } -> settles unverifiable (receipt_ambiguous)
    const oldCliBatchOkCall = { id: 'c-batch-tx-ok', name: 'swarm', args: { action: 'add', name: 'sharded', tasks: ['a', 'b'], model: 'pro' } };
    recordDecision(
      { conversationId: parentId, toolCall: oldCliBatchOkCall },
      proRoute,
      sb.makeCtx(t0),
      { finalResult: { decision: 'allow' }, gateway: gw }
    );
    recordToolCompletion({ conversationId: parentId, toolCall: oldCliBatchOkCall }, sb.makeCtx(t0 + 500));
    sb.writeTranscript(parentId, [
      { type: 'PLANNER_RESPONSE', status: 'DONE', model: 'cloud/pro:high', created_at: new Date(t0).toISOString(), tool_calls: [oldCliBatchOkCall] },
      { type: 'GENERIC', status: 'DONE', tool_call_id: 'c-batch-tx-ok', content: failBatchHeader + JSON.stringify({ status: 'added', count: 2 }) },
    ]);
    const txBatchOut = verifyPending(parentId, sb.makeCtx(t0 + 900));
    assert.equal(txBatchOut.length, 1);
    assert.equal(txBatchOut[0].receiptStatus, 'unverifiable');
    assert.equal(txBatchOut[0].unverifiableReason, 'receipt_ambiguous');

    // Modern CLI confirmed batch creation -> unverifiable (receipt_ambiguous)
    recordDecision(
      { conversationId: parentId, toolCall: { id: 'c-batch', name: 'swarm', args: { action: 'add', name: 'sharded', tasks: ['a', 'b'], model: 'pro' } } },
      proRoute,
      sb.makeCtx(t0),
      { finalResult: { decision: 'allow' }, gateway: gw }
    );
    recordToolCompletion(
      { conversationId: parentId, toolCall: { id: 'c-batch', name: 'swarm' }, result: JSON.stringify({ status: 'added', count: 2 }) },
      sb.makeCtx(t0 + 1500)
    );
    assert.equal(sb.receipts().at(-1).receiptStatus, 'unverifiable');
    assert.equal(sb.receipts().at(-1).unverifiableReason, 'receipt_ambiguous');

    // (h) legacy state record on disk missing v2 snapshot AND corrupted v2 gateway snapshot missing finalTier -> unverifiable (config_unconfirmed)
    markStateKey(`${hash16(parentId)}::swarmPending`, {
      items: [
        {
          trace: 'deadbeef01234567',
          at: t0,
          role: 'monitor',
          rule: 'enforce_monitor_model',
          requested: 'gemini-4-neon-high',
          model: 'gemini-4-hydrogen-low',
          name: hash16('legacy-worker'),
          switching: false,
          tool: 'swarm',
          self: false,
          completed: true,
          confirmed: true,
          child: hash16('sub-ok'),
        },
        {
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          trace: 'feedface76543210',
          dispatchedAt: t0,
          mode: 'gateway',
          finalTier: '',
          expectedModel: 'cloud/pro:high',
          tool: 'swarm',
          action: 'add',
          completed: true,
          confirmed: true,
          child: hash16('sub-ok'),
        },
      ],
    }, { dataDir: sb.dataDir, now: t0 + 1500 });
    const legacyOut = verifyPending(parentId, sb.makeCtx(t0 + 2000));
    assert.equal(legacyOut.length, 2);
    assert.deepEqual(
      legacyOut.map((r) => [r.receiptStatus, r.unverifiableReason]),
      [['unverifiable', 'config_unconfirmed'], ['unverifiable', 'config_unconfirmed']]
    );
    assert.equal(sb.pendingState(parentId, t0 + 2000).items.length, 0);

    // (i) gateway sourceStatus === 'unconfirmed' -> unverifiable (config_unconfirmed)
    sb.registerRow({ id: 'child-unconf', parent: parentId, projectId: 'proj-v', agentName: 'w-unconf' });
    sb.writeTranscript('child-unconf', [plannerDone('cloud/pro:high', t0 + 1000)]);
    const unconfirmedGw = { sourceStatus: 'unconfirmed', providerStatus: 'unconfirmed', enabled: false, configVersion: '' };
    recordDecision(
      { conversationId: parentId, toolCall: { id: 'c-unconf', name: 'swarm', args: { action: 'add', name: 'w-unconf', model: 'pro' } } },
      { result: { decision: 'allow' }, mode: 'gateway', tier: 'pro', finalTier: 'pro', expectedModel: '', role: 'l2Worker', rule: 'explicit' },
      sb.makeCtx(t0),
      { finalResult: { decision: 'allow' }, gateway: unconfirmedGw }
    );
    recordToolCompletion(
      { conversationId: parentId, toolCall: { id: 'c-unconf', name: 'swarm' }, result: JSON.stringify({ status: 'added', name: 'w-unconf', conversation_id: 'child-unconf' }) },
      sb.makeCtx(t0 + 1500)
    );
    assert.equal(sb.receipts().at(-1).receiptStatus, 'unverifiable');
    assert.equal(sb.receipts().at(-1).unverifiableReason, 'config_unconfirmed');

    // (j) swarm(add, fork/Fork: "coordinator") -> rejected as forked even without raw_summary -> unverifiable (member_unmatched)
    sb.registerRow({ id: 'child-fork-arg', parent: parentId, projectId: 'proj-v', agentName: 'w-fork-arg' });
    sb.writeTranscript('child-fork-arg', [plannerDone('cloud/pro:high', t0 + 1000)]);
    for (const [cid, forkObj] of [
      ['c-fork-arg', { fork: 'coordinator' }],
      ['c-Fork-arg', { Fork: 'coordinator' }],
    ]) {
      recordDecision(
        { conversationId: parentId, toolCall: { id: cid, name: 'swarm', args: { action: 'add', name: 'w-fork-arg', ...forkObj, model: 'pro' } } },
        proRoute,
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, gateway: gw }
      );
      recordToolCompletion(
        { conversationId: parentId, toolCall: { id: cid, name: 'swarm' }, result: JSON.stringify({ status: 'added', name: 'w-fork-arg', conversation_id: 'child-fork-arg' }) },
        sb.makeCtx(t0 + 1500)
      );
      assert.equal(sb.receipts().at(-1).receiptStatus, 'unverifiable', cid);
      assert.equal(sb.receipts().at(-1).unverifiableReason, 'member_unmatched', cid);
    }

    // (k) multi-tool batch in parent transcript (older CLI omitting result) matches by exact tool_call_id
    sb.registerRow({ id: 'child-multi-1', parent: parentId, projectId: 'proj-v', agentName: 'w-m1' });
    sb.registerRow({ id: 'child-multi-2', parent: parentId, projectId: 'proj-v', agentName: 'w-m2' });
    sb.writeTranscript('child-multi-1', [plannerDone('cloud/pro:high', t0 + 1000)]);
    sb.writeTranscript('child-multi-2', [plannerDone('cloud/other:low', t0 + 1000)]);
    recordDecision(
      { conversationId: parentId, toolCall: { id: 'multi-c1', name: 'swarm', args: { action: 'add', name: 'w-m1', model: 'pro' } } },
      proRoute,
      sb.makeCtx(t0),
      { finalResult: { decision: 'allow' }, gateway: gw }
    );
    recordDecision(
      { conversationId: parentId, toolCall: { id: 'multi-c2', name: 'swarm', args: { action: 'add', name: 'w-m2', model: 'pro' } } },
      proRoute,
      sb.makeCtx(t0),
      { finalResult: { decision: 'allow' }, gateway: gw }
    );
    recordToolCompletion({ conversationId: parentId, toolCall: { id: 'multi-c1', name: 'swarm' } }, sb.makeCtx(t0 + 500));
    recordToolCompletion({ conversationId: parentId, toolCall: { id: 'multi-c2', name: 'swarm' } }, sb.makeCtx(t0 + 500));
    const batchHeader = `Created At: ${new Date(t0 + 500).toISOString()}\nCompleted At: ${new Date(t0 + 500).toISOString()}\n`;
    sb.writeTranscript(parentId, [
      {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'cloud/pro:high',
        created_at: new Date(t0).toISOString(),
        tool_calls: [
          { id: 'multi-c1', name: 'swarm', args: { action: 'add', name: 'w-m1', model: 'pro' } },
          { id: 'multi-c2', name: 'swarm', args: { action: 'add', name: 'w-m2', model: 'pro' } },
        ],
      },
      { type: 'GENERIC', status: 'DONE', tool_call_id: 'multi-c2', content: batchHeader + JSON.stringify({ status: 'added', name: 'w-m2', conversation_id: 'child-multi-2' }) },
      { type: 'GENERIC', status: 'DONE', tool_call_id: 'multi-c1', content: batchHeader + JSON.stringify({ status: 'added', name: 'w-m1', conversation_id: 'child-multi-1' }) },
    ]);
    const multiOut = verifyPending(parentId, sb.makeCtx(t0 + 2500));
    assert.equal(multiOut.length, 2);
    assert.deepEqual(
      multiOut.map((r) => [r.observedModel, r.receiptStatus]),
      [['cloud/pro:high', 'verified'], ['cloud/other:low', 'mismatch']]
    );

    // (l) MAX_SETTLED_ENTRIES = 128 pruning boundary: keeps newest 128 settled traces and drops oldest
    const seededSettled = {};
    for (let i = 0; i < 130; i += 1) {
      seededSettled[hash16(`settled-seed-${i}`)] = { at: t0 + i, status: 'verified' };
    }
    markStateKey(`${hash16(parentId)}::swarmPending`, {
      items: [],
      settled: seededSettled,
    }, { dataDir: sb.dataDir, now: t0 + 3000 });
    recordDecision(
      { conversationId: parentId, toolCall: { id: 'c-prune-128', name: 'swarm', args: { action: 'add', name: 'w-m1', model: 'pro' } } },
      proRoute,
      sb.makeCtx(t0 + 3000),
      { finalResult: { decision: 'allow' }, gateway: gw }
    );
    const afterPruneState = sb.pendingState(parentId, t0 + 3000);
    const settledKeys = Object.keys(afterPruneState.settled);
    assert.equal(settledKeys.length, 128);
    assert.equal(Object.hasOwn(afterPruneState.settled, hash16('settled-seed-0')), false);
    assert.equal(Object.hasOwn(afterPruneState.settled, hash16('settled-seed-1')), false);
    assert.equal(Object.hasOwn(afterPruneState.settled, hash16('settled-seed-2')), true);
    assert.equal(Object.hasOwn(afterPruneState.settled, hash16('settled-seed-129')), true);

    // Every emitted unverifiableReason must be in events.mjs SWARM_UNVERIFIABLE_REASONS
    for (const ev of sb.receipts()) {
      if (ev.receiptStatus === 'unverifiable') {
        assert.ok(SWARM_UNVERIFIABLE_REASONS.includes(ev.unverifiableReason), ev.unverifiableReason);
      }
    }
  });
});

describe('Matrix #11: disk event & swarmFields auditability, zero sensitive leakage, and M3 review / external executor isolation', () => {
  test('persists tiers and full IDs via events.mjs allowlist with zero prompt, credential, raw conversation ID, or config leakage', (t) => {
    const sb = createReceiptSandbox(t);
    const parentId = 'conv-secret-parent-99';
    const childId = 'conv-secret-child-88';
    const secretApiKey = ['sk', 'proj', '99998888777766665555444433332222'].join('-');
    const secretPrompt = 'TOP_SECRET_REQUEST_BODY_DO_NOT_LOG';
    const t0 = 1_760_000_500_000;

    sb.registerRow({ id: parentId, projectId: 'proj-11' });
    sb.registerRow({ id: childId, parent: parentId, projectId: 'proj-11', agentName: 'secret-worker-name' });
    sb.writeTranscript(childId, [plannerDone('Cloud/Fast:Max', t0 + 1000)]);
    sb.writeGatewayConfig({
      gateway: { enabled: true, apiKey: secretApiKey, url: 'http://127.0.0.1:9999/v1' },
      models: { tiers: { pro: ['Cloud/Core:High'], flash: ['Cloud/Fast:Max'] } },
    });
    const gw = readGateway(sb.gatewayOpts());

    recordDecision(
      {
        conversationId: parentId,
        toolCall: {
          id: 'raw-call-id-12345',
          name: 'swarm',
          args: {
            action: 'add',
            name: 'secret-worker-name',
            model: 'inherit',
            brief: `${secretPrompt} Bearer ${secretApiKey}`,
          },
        },
      },
      {
        result: { decision: 'allow', overwrite: { model: 'flash' } },
        mode: 'gateway',
        callerModel: 'Cloud/Core:High',
        roleSelection: 'Cloud/Fast:Max',
        tier: 'inherit',
        finalTier: 'flash',
        expectedModel: 'Cloud/Fast:Max',
        gatewayConfigVersion: gw.configVersion,
        role: 'l2Worker',
        rule: 'autofill_swarm_model',
      },
      sb.makeCtx(t0),
      { finalResult: { decision: 'allow', overwrite: { model: 'flash' } }, gateway: gw }
    );

    recordToolCompletion(
      {
        conversationId: parentId,
        toolCall: { id: 'raw-call-id-12345', name: 'swarm' },
        result: JSON.stringify({ status: 'added', name: 'secret-worker-name', conversation_id: childId }),
      },
      sb.makeCtx(t0 + 2000)
    );

    const routeEv = sb.routes().at(-1);
    const receiptEv = sb.receipts().at(-1);
    assert.equal(routeEv.mode, 'gateway');
    assert.equal(routeEv.tier, 'inherit');
    assert.equal(routeEv.finalTier, 'flash');
    assert.equal(routeEv.callerModel, 'Cloud/Core:High');
    assert.equal(routeEv.roleSelection, 'Cloud/Fast:Max');
    assert.equal(routeEv.expectedModel, 'Cloud/Fast:Max');
    assert.equal(routeEv.gatewayConfigVersion, gw.configVersion);

    assert.equal(receiptEv.mode, 'gateway');
    assert.equal(receiptEv.tier, 'inherit');
    assert.equal(receiptEv.finalTier, 'flash');
    assert.equal(receiptEv.callerModel, 'Cloud/Core:High');
    assert.equal(receiptEv.roleSelection, 'Cloud/Fast:Max');
    assert.equal(receiptEv.expectedModel, 'Cloud/Fast:Max');
    assert.equal(receiptEv.observedModel, 'Cloud/Fast:Max');
    assert.equal(receiptEv.receiptStatus, 'verified');
    assert.equal(receiptEv.gatewayConfigVersion, gw.configVersion);

    // swarmFields projection matches stored record fields cleanly
    const projected = swarmFields(receiptEv);
    assert.equal(projected.mode, 'gateway');
    assert.equal(projected.finalTier, 'flash');
    assert.equal(projected.expectedModel, 'Cloud/Fast:Max');
    assert.equal(projected.observedModel, 'Cloud/Fast:Max');
    assert.equal(projected.receiptStatus, 'verified');

    // Scan ALL persisted files under dataDir (events.jsonl + state/*.json) for zero leakage
    const eventsRaw = readFileSync(join(sb.dataDir, 'events.jsonl'), 'utf8');
    const stateDir = join(sb.dataDir, 'state');
    const stateContents = readdirSync(stateDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => readFileSync(join(stateDir, f), 'utf8'))
      .join('\n');
    const allDisk = `${eventsRaw}\n${stateContents}`;

    for (const forbidden of [
      secretPrompt,
      secretApiKey,
      parentId,
      childId,
      'raw-call-id-12345',
      'secret-worker-name',
      'http://127.0.0.1:9999',
      'apiKey',
    ]) {
      assert.equal(allDisk.includes(forbidden), false, `must not persist: ${forbidden}`);
    }
  });

  test('blocks all 6 embedded-credential model strings across recordDecision and verifyPending with zero disk residue', (t) => {
    const sb = createReceiptSandbox(t);
    const parentId = 'parent-cred-models';
    const t0 = 1_760_000_550_000;
    const credentialModels = [
      'cloud/SK-ANT-api03-1234567890abcdefghijklmnop',
      'cloud/model+SK-ANT-api03-1234567890abcdefghijklmnop',
      'cloud/model-sk-ant-secret1234567890abcdef',
      'cloud/model-xoxb-1234567890abcdef',
      'gemini-sk-ant-secret1234567890abcdef',
      'gemini-xoxb-1234567890abcdef',
    ];

    sb.registerRow({ id: parentId, projectId: 'proj-cred' });
    sb.writeGatewayConfig({
      gateway: { enabled: true },
      models: { tiers: { pro: ['Cloud/Core:High'] } },
    });
    const gw = readGateway(sb.gatewayOpts());

    for (let i = 0; i < credentialModels.length; i += 1) {
      const cred = credentialModels[i];

      // 1. Gateway recordDecision with credential string in callerModel / roleSelection / args.model / expectedModel
      const gwArgRec = recordDecision(
        {
          conversationId: parentId,
          toolCall: { id: `gw-arg-${i}`, name: 'swarm', args: { action: 'add', name: `w-gw-arg-${i}`, model: cred } },
        },
        {
          result: { decision: 'allow' },
          mode: 'gateway',
          callerModel: cred,
          roleSelection: cred,
          expectedModel: cred,
          gatewayConfigVersion: gw.configVersion,
          role: 'l2Worker',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, gateway: gw, callerModel: cred }
      );
      assert.equal(gwArgRec.snapshot.callerModel, '', cred);
      assert.equal(gwArgRec.snapshot.roleSelection, '', cred);
      assert.equal(gwArgRec.snapshot.tier, '', cred);
      assert.equal(gwArgRec.snapshot.finalTier, '', cred);
      assert.equal(gwArgRec.snapshot.expectedModel, '', cred);
      assert.equal(gwArgRec.snapshot.unverifiableReason, 'tier_invalid', cred);
      const gwArgRoute = sb.routes().at(-1);
      assert.equal(gwArgRoute.callerModel, undefined, cred);
      assert.equal(gwArgRoute.roleSelection, undefined, cred);
      assert.equal(gwArgRoute.expectedModel, undefined, cred);
      assert.equal(gwArgRoute.requestedModel, '', cred);
      assert.equal(gwArgRoute.routedModel, '', cred);

      // 2. Native recordDecision with credential string in payload callerModel / args.model / route.model / overwrite.model
      const natArgRec = recordDecision(
        {
          conversationId: parentId,
          callerModel: cred,
          model: cred,
          toolCall: { id: `nat-arg-${i}`, name: 'swarm', args: { action: 'add', name: `w-nat-arg-${i}`, model: cred } },
        },
        {
          result: { decision: 'allow' },
          mode: 'native',
          model: cred,
          expectedModel: cred,
          roleSelection: cred,
          role: 'l2Worker',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, mode: 'native' }
      );
      assert.equal(natArgRec.recorded, false, cred);
      assert.equal(natArgRec.snapshot.callerModel, '', cred);
      assert.equal(natArgRec.snapshot.roleSelection, '', cred);
      assert.equal(natArgRec.snapshot.requested, '', cred);
      assert.equal(natArgRec.snapshot.expectedModel, '', cred);
      const natArgRoute = sb.routes().at(-1);
      assert.equal(natArgRoute.callerModel, undefined, cred);
      assert.equal(natArgRoute.roleSelection, undefined, cred);
      assert.equal(natArgRoute.expectedModel, undefined, cred);
      assert.equal(natArgRoute.requestedModel, '', cred);
      assert.equal(natArgRoute.routedModel, '', cred);

      const natOverwriteRec = recordDecision(
        {
          conversationId: parentId,
          toolCall: { id: `nat-ow-${i}`, name: 'swarm', args: { action: 'add', name: `w-nat-ow-${i}` } },
        },
        {
          result: { decision: 'allow', overwrite: { model: cred } },
          mode: 'native',
          role: 'l2Worker',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow', overwrite: { model: cred } }, mode: 'native' }
      );
      assert.equal(natOverwriteRec.recorded, false, cred);
      assert.equal(natOverwriteRec.snapshot.expectedModel, '', cred);

      // 3. Gateway verifyPending: member transcript_full.jsonl reports credential string -> observed_model_invalid
      const gwChild = `child-gw-cred-${i}`;
      const gwWorker = `w-gw-cred-${i}`;
      sb.registerRow({ id: gwChild, parent: parentId, projectId: 'proj-cred', agentName: gwWorker });
      const gwObsRec = recordDecision(
        {
          conversationId: parentId,
          toolCall: { id: `gw-obs-${i}`, name: 'swarm', args: { action: 'add', name: gwWorker, model: 'pro' } },
        },
        {
          result: { decision: 'allow' },
          mode: 'gateway',
          callerModel: cred,
          roleSelection: cred,
          tier: 'pro',
          finalTier: 'pro',
          expectedModel: 'Cloud/Core:High',
          gatewayConfigVersion: gw.configVersion,
          role: 'l1Core',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, gateway: gw, callerModel: cred }
      );
      assert.equal(gwObsRec.recorded, true, cred);
      assert.equal(gwObsRec.snapshot.callerModel, '', cred);
      assert.equal(gwObsRec.snapshot.roleSelection, '', cred);

      const gwComp = recordToolCompletion(
        {
          conversationId: parentId,
          toolCall: { id: `gw-obs-${i}`, name: 'swarm' },
          result: JSON.stringify({ status: 'added', name: gwWorker, conversation_id: gwChild }),
        },
        sb.makeCtx(t0 + 500)
      );
      assert.equal(gwComp.status, 'confirmed', cred);
      assert.equal(gwComp.results.length, 0, cred);

      sb.writeTranscript(gwChild, [plannerDone(cred, t0 + 1000)]);
      const gwOut = verifyPending(parentId, sb.makeCtx(t0 + 2000));
      assert.equal(gwOut.length, 1, cred);
      assert.equal(gwOut[0].mode, 'gateway', cred);
      assert.equal(gwOut[0].receiptStatus, 'unverifiable', cred);
      assert.equal(gwOut[0].unverifiableReason, 'observed_model_invalid', cred);
      assert.equal(gwOut[0].observedModel, '', cred);
      const gwReceipt = sb.receipts().at(-1);
      assert.equal(gwReceipt.receiptStatus, 'unverifiable', cred);
      assert.equal(gwReceipt.unverifiableReason, 'observed_model_invalid', cred);
      assert.equal(gwReceipt.observedModel, undefined, cred);
      assert.equal(gwReceipt.callerModel, undefined, cred);

      // 4. Native verifyPending: member transcript_full.jsonl reports credential string -> observed_model_invalid
      const natChild = `child-nat-cred-${i}`;
      const natWorker = `w-nat-cred-${i}`;
      sb.registerRow({ id: natChild, parent: parentId, projectId: 'proj-cred', agentName: natWorker });
      const natObsRec = recordDecision(
        {
          conversationId: parentId,
          callerModel: cred,
          toolCall: { id: `nat-obs-${i}`, name: 'swarm', args: { action: 'add', name: natWorker, model: 'gemini-4-neon-xhigh' } },
        },
        {
          result: { decision: 'allow' },
          mode: 'native',
          callerModel: cred,
          roleSelection: cred,
          model: 'gemini-4-neon-xhigh',
          role: 'l1Core',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, mode: 'native', callerModel: cred }
      );
      assert.equal(natObsRec.recorded, true, cred);
      assert.equal(natObsRec.snapshot.callerModel, '', cred);
      assert.equal(natObsRec.snapshot.roleSelection, '', cred);

      const natComp = recordToolCompletion(
        {
          conversationId: parentId,
          toolCall: { id: `nat-obs-${i}`, name: 'swarm' },
          result: JSON.stringify({ status: 'added', name: natWorker, conversation_id: natChild }),
        },
        sb.makeCtx(t0 + 500)
      );
      assert.equal(natComp.status, 'confirmed', cred);
      assert.equal(natComp.results.length, 0, cred);

      sb.writeTranscript(natChild, [plannerDone(cred, t0 + 1000)]);
      const natOut = verifyPending(parentId, sb.makeCtx(t0 + 2000));
      assert.equal(natOut.length, 1, cred);
      assert.equal(natOut[0].mode, 'native', cred);
      assert.equal(natOut[0].receiptStatus, 'unverifiable', cred);
      assert.equal(natOut[0].unverifiableReason, 'observed_model_invalid', cred);
      assert.equal(natOut[0].observedModel, '', cred);
      const natReceipt = sb.receipts().at(-1);
      assert.equal(natReceipt.receiptStatus, 'unverifiable', cred);
      assert.equal(natReceipt.unverifiableReason, 'observed_model_invalid', cred);
      assert.equal(natReceipt.observedModel, undefined, cred);
      assert.equal(natReceipt.actualModel, '', cred);
      assert.equal(natReceipt.callerModel, undefined, cred);
    }

    // Scan ALL persisted events.jsonl and state/*.json files for zero plaintext residue
    const eventsRaw = readFileSync(join(sb.dataDir, 'events.jsonl'), 'utf8');
    const stateDir = join(sb.dataDir, 'state');
    const stateFiles = readdirSync(stateDir).filter((f) => f.endsWith('.json'));
    assert.ok(eventsRaw.length > 0);
    assert.ok(stateFiles.length > 0);
    const stateContents = stateFiles
      .map((f) => readFileSync(join(stateDir, f), 'utf8'))
      .join('\n');
    const allDisk = `${eventsRaw}\n${stateContents}`;
    const allDiskLower = allDisk.toLowerCase();

    for (const forbidden of [
      ...credentialModels,
      'sk-ant-api03-1234567890abcdefghijklmnop',
      'sk-ant-secret1234567890abcdef',
      'xoxb-1234567890abcdef',
    ]) {
      assert.equal(allDisk.includes(forbidden), false, `must not persist raw: ${forbidden}`);
      assert.equal(allDiskLower.includes(forbidden.toLowerCase()), false, `must not persist case-insensitively: ${forbidden}`);
    }
  });

  test('blocks pre-normalization underscore, whitespace, and case-sensitive cloud credentials across gateway/native recordDecision and verifyPending with zero residue', (t) => {
    const sb = createReceiptSandbox(t);
    const parentId = 'parent-prenorm-creds';
    const t0 = 1_760_000_560_000;
    const preNormCreds = [
      // Underscore token class (normalize turns _ into -)
      {
        raw: 'gemini_ghp_1234567890abcdef123456',
        variant: 'gemini-ghp-1234567890abcdef123456',
        body: '1234567890abcdef123456',
      },
      {
        raw: 'gemini_github_pat_1234567890abcdefghij',
        variant: 'gemini-github-pat-1234567890abcdefghij',
        body: '1234567890abcdefghij',
      },
      {
        raw: 'gemini_npm_1234567890abcdef',
        variant: 'gemini-npm-1234567890abcdef',
        body: '1234567890abcdef',
      },
      // Whitespace token class (normalize turns spaces into -)
      {
        raw: 'gemini Bearer supersecret1234567890',
        variant: 'gemini-bearer-supersecret1234567890',
        body: 'supersecret1234567890',
      },
      {
        raw: 'gemini Basic dXNlcjpwYXNzMTIzNDU2',
        variant: 'gemini-basic-dxnlcjpwyxnzmtizndu2',
        body: 'dXNlcjpwYXNzMTIzNDU2',
      },
      // Case-sensitive cloud key class (normalize lowercases LTAI/AKID; AKID requires 32 alphanumeric chars)
      {
        raw: `gemini-${['LTAI', '1234567890abcdef'].join('')}`,
        variant: `gemini-${['ltai', '1234567890abcdef'].join('')}`,
        body: ['LTAI', '1234567890abcdef'].join(''),
      },
      {
        raw: `gemini-${['AKID', '1234567890abcdef1234567890abcdef'].join('')}`,
        variant: `gemini-${['akid', '1234567890abcdef1234567890abcdef'].join('')}`,
        body: ['AKID', '1234567890abcdef1234567890abcdef'].join(''),
      },
    ];

    sb.registerRow({ id: parentId, projectId: 'proj-prenorm' });
    sb.writeGatewayConfig({
      gateway: { enabled: true },
      models: { tiers: { pro: ['Cloud/Core:High'] } },
    });
    const gw = readGateway(sb.gatewayOpts());

    for (let i = 0; i < preNormCreds.length; i += 1) {
      const { raw: cred } = preNormCreds[i];

      // 1. Gateway recordDecision: callerModel / roleSelection / args.model / expectedModel
      const gwArgRec = recordDecision(
        {
          conversationId: parentId,
          toolCall: { id: `pn-gw-arg-${i}`, name: 'swarm', args: { action: 'add', name: `w-pn-gw-${i}`, model: cred } },
        },
        {
          result: { decision: 'allow' },
          mode: 'gateway',
          callerModel: cred,
          roleSelection: cred,
          expectedModel: cred,
          gatewayConfigVersion: gw.configVersion,
          role: 'l2Worker',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, gateway: gw, callerModel: cred }
      );
      assert.equal(gwArgRec.snapshot.callerModel, '', cred);
      assert.equal(gwArgRec.snapshot.roleSelection, '', cred);
      assert.equal(gwArgRec.snapshot.tier, '', cred);
      assert.equal(gwArgRec.snapshot.finalTier, '', cred);
      assert.equal(gwArgRec.snapshot.expectedModel, '', cred);
      assert.equal(gwArgRec.snapshot.unverifiableReason, 'tier_invalid', cred);
      const gwArgRoute = sb.routes().at(-1);
      assert.equal(gwArgRoute.callerModel, undefined, cred);
      assert.equal(gwArgRoute.roleSelection, undefined, cred);
      assert.equal(gwArgRoute.expectedModel, undefined, cred);
      assert.equal(gwArgRoute.requestedModel, '', cred);
      assert.equal(gwArgRoute.routedModel, '', cred);

      // 2. Native recordDecision: args.model / payload callerModel / route.roleSelection / route.model
      const natArgRec = recordDecision(
        {
          conversationId: parentId,
          callerModel: cred,
          model: cred,
          toolCall: { id: `pn-nat-arg-${i}`, name: 'swarm', args: { action: 'add', name: `w-pn-nat-${i}`, model: cred } },
        },
        {
          result: { decision: 'allow' },
          mode: 'native',
          callerModel: cred,
          roleSelection: cred,
          model: cred,
          expectedModel: cred,
          role: 'l2Worker',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, mode: 'native', callerModel: cred }
      );
      assert.equal(natArgRec.recorded, false, cred);
      assert.equal(natArgRec.snapshot.callerModel, '', cred);
      assert.equal(natArgRec.snapshot.roleSelection, '', cred);
      assert.equal(natArgRec.snapshot.requested, '', cred);
      assert.equal(natArgRec.snapshot.expectedModel, '', cred);
      const natArgRoute = sb.routes().at(-1);
      assert.equal(natArgRoute.callerModel, undefined, cred);
      assert.equal(natArgRoute.roleSelection, undefined, cred);
      assert.equal(natArgRoute.expectedModel, undefined, cred);
      assert.equal(natArgRoute.requestedModel, '', cred);
      assert.equal(natArgRoute.routedModel, '', cred);

      // 3. Native recordDecision with overwrite.model (catches underscore tokens that bypass redactCredentialsDeep)
      const natOwRec = recordDecision(
        {
          conversationId: parentId,
          toolCall: { id: `pn-nat-ow-${i}`, name: 'swarm', args: { action: 'add', name: `w-pn-ow-${i}` } },
        },
        {
          result: { decision: 'allow', overwrite: { model: cred } },
          mode: 'native',
          role: 'l2Worker',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow', overwrite: { model: cred } }, mode: 'native' }
      );
      assert.equal(natOwRec.recorded, false, cred);
      assert.equal(natOwRec.snapshot.expectedModel, '', cred);
      const natOwRoute = sb.routes().at(-1);
      assert.equal(natOwRoute.expectedModel, undefined, cred);
      assert.equal(natOwRoute.routedModel, '', cred);

      // 4. Native verifyPending: transcript_full.jsonl reports credential string -> unverifiable + observed_model_invalid
      const natChild = `child-pn-nat-${i}`;
      const natWorker = `w-pn-obs-${i}`;
      sb.registerRow({ id: natChild, parent: parentId, projectId: 'proj-prenorm', agentName: natWorker });
      const natObsRec = recordDecision(
        {
          conversationId: parentId,
          callerModel: cred,
          toolCall: { id: `pn-nat-obs-${i}`, name: 'swarm', args: { action: 'add', name: natWorker, model: 'gemini-4-neon-xhigh' } },
        },
        {
          result: { decision: 'allow' },
          mode: 'native',
          callerModel: cred,
          roleSelection: cred,
          model: 'gemini-4-neon-xhigh',
          role: 'l1Core',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, mode: 'native', callerModel: cred }
      );
      assert.equal(natObsRec.recorded, true, cred);
      assert.equal(natObsRec.snapshot.callerModel, '', cred);
      assert.equal(natObsRec.snapshot.roleSelection, '', cred);

      const natComp = recordToolCompletion(
        {
          conversationId: parentId,
          toolCall: { id: `pn-nat-obs-${i}`, name: 'swarm' },
          result: JSON.stringify({ status: 'added', name: natWorker, conversation_id: natChild }),
        },
        sb.makeCtx(t0 + 500)
      );
      assert.equal(natComp.status, 'confirmed', cred);
      assert.equal(natComp.results.length, 0, cred);

      sb.writeTranscript(natChild, [plannerDone(cred, t0 + 1000)]);
      const natOut = verifyPending(parentId, sb.makeCtx(t0 + 2000));
      assert.equal(natOut.length, 1, cred);
      assert.equal(natOut[0].mode, 'native', cred);
      assert.equal(natOut[0].receiptStatus, 'unverifiable', cred);
      assert.equal(natOut[0].unverifiableReason, 'observed_model_invalid', cred);
      assert.equal(natOut[0].observedModel, '', cred);
      const natReceipt = sb.receipts().at(-1);
      assert.equal(natReceipt.receiptStatus, 'unverifiable', cred);
      assert.equal(natReceipt.unverifiableReason, 'observed_model_invalid', cred);
      assert.equal(natReceipt.observedModel, undefined, cred);
      assert.equal(natReceipt.actualModel, '', cred);
      assert.equal(natReceipt.callerModel, undefined, cred);
      assert.equal(natReceipt.roleSelection, undefined, cred);
    }

    // Control: legitimate underscore/display-name native models still normalize cleanly
    sb.registerRow({ id: 'child-pn-ok', parent: parentId, projectId: 'proj-prenorm', agentName: 'w-pn-ok' });
    const okRec = recordDecision(
      {
        conversationId: parentId,
        callerModel: 'Gemini Neon (Extra High)',
        toolCall: { id: 'pn-nat-ok', name: 'swarm', args: { action: 'add', name: 'w-pn-ok', model: 'gemini_4_neon_high' } },
      },
      {
        result: { decision: 'allow' },
        mode: 'native',
        role: 'l1Core',
        rule: 'explicit',
      },
      sb.makeCtx(t0),
      { finalResult: { decision: 'allow' }, mode: 'native' }
    );
    assert.equal(okRec.recorded, true);
    assert.equal(okRec.snapshot.callerModel, 'gemini-4-neon-xhigh');
    assert.equal(okRec.snapshot.expectedModel, 'gemini-4-neon-high');
    sb.writeTranscript('child-pn-ok', [plannerDone('Gemini Neon (High)', t0 + 1000)]);
    recordToolCompletion(
      {
        conversationId: parentId,
        toolCall: { id: 'pn-nat-ok', name: 'swarm' },
        result: JSON.stringify({ status: 'added', name: 'w-pn-ok', conversation_id: 'child-pn-ok' }),
      },
      sb.makeCtx(t0 + 2000)
    );
    assert.equal(sb.receipts().at(-1).receiptStatus, 'verified');
    assert.equal(sb.receipts().at(-1).observedModel, 'gemini-4-neon-high');

    // Scan ALL persisted events.jsonl and state/*.json files for zero raw/normalized credential residue
    const eventsRaw = readFileSync(join(sb.dataDir, 'events.jsonl'), 'utf8');
    const stateDir = join(sb.dataDir, 'state');
    const stateFiles = readdirSync(stateDir).filter((f) => f.endsWith('.json'));
    assert.ok(eventsRaw.length > 0);
    assert.ok(stateFiles.length > 0);
    const stateContents = stateFiles
      .map((f) => readFileSync(join(stateDir, f), 'utf8'))
      .join('\n');
    const allDisk = `${eventsRaw}\n${stateContents}`;
    const allDiskLower = allDisk.toLowerCase();

    for (const item of preNormCreds) {
      for (const forbidden of [item.raw, item.variant, item.body]) {
        assert.equal(allDisk.includes(forbidden), false, `must not persist raw: ${forbidden}`);
        assert.equal(allDiskLower.includes(forbidden.toLowerCase()), false, `must not persist normalized/case-folded: ${forbidden}`);
      }
    }
  });

  test('sanitizes callerModel, roleSelection, and expectedModel in logReceiptEvent and verifyPending return values for invalid disk snapshots', (t) => {
    const sb = createReceiptSandbox(t);
    const parentId = 'parent-tampered-disk';
    const t0 = 1_760_000_570_000;
    sb.registerRow({ id: parentId, projectId: 'proj-tampered' });

    const poisonedExpectedGw = 'cloud/SK-ANT-api03-1234567890abcdefghijklmnop';
    const poisonedExpectedNat = 'gemini_ghp_1234567890abcdef123456';
    const poisonedCaller = 'gemini Bearer supersecret1234567890';
    const poisonedRoleSel = 'gemini-LTAI1234567890abcdef';

    markStateKey(`${hash16(parentId)}::swarmPending`, {
      items: [
        {
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          trace: '1111222233334444',
          dispatchedAt: t0,
          mode: 'gateway',
          finalTier: 'pro',
          expectedModel: poisonedExpectedGw,
          callerModel: poisonedCaller,
          roleSelection: poisonedRoleSel,
          tool: 'swarm',
          action: 'add',
          completed: true,
          confirmed: true,
        },
        {
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          trace: '5555666677778888',
          dispatchedAt: t0,
          mode: 'native',
          finalTier: 'pro',
          expectedModel: poisonedExpectedNat,
          callerModel: poisonedExpectedNat,
          roleSelection: poisonedExpectedGw,
          tool: 'swarm',
          action: 'add',
          completed: true,
          confirmed: true,
        },
      ],
    }, { dataDir: sb.dataDir, now: t0 + 1000 });

    const out = verifyPending(parentId, sb.makeCtx(t0 + 2000));
    assert.equal(out.length, 2);
    for (const item of out) {
      assert.equal(item.receiptStatus, 'unverifiable');
      assert.equal(item.unverifiableReason, 'config_unconfirmed');
      assert.equal(item.expectedModel, '');
      assert.equal(item.observedModel, '');
    }
    assert.equal(out[0].mode, 'gateway');
    assert.equal(out[1].mode, 'native');
    assert.equal(out[1].finalTier, '');

    const emittedReceipts = sb.receipts();
    assert.equal(emittedReceipts.length, 2);
    for (const ev of emittedReceipts) {
      assert.equal(ev.receiptStatus, 'unverifiable');
      assert.equal(ev.unverifiableReason, 'config_unconfirmed');
      assert.equal(ev.expectedModel, undefined);
      assert.equal(ev.callerModel, undefined);
      assert.equal(ev.roleSelection, undefined);
      assert.equal(ev.observedModel, undefined);
    }

    const eventsRaw = readFileSync(join(sb.dataDir, 'events.jsonl'), 'utf8');
    const stateDir = join(sb.dataDir, 'state');
    const stateContents = readdirSync(stateDir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => readFileSync(join(stateDir, f), 'utf8'))
      .join('\n');
    const allDiskLower = `${eventsRaw}\n${stateContents}`.toLowerCase();
    for (const forbidden of [
      poisonedExpectedGw,
      poisonedExpectedNat,
      'gemini-ghp-1234567890abcdef123456',
      poisonedCaller,
      'supersecret1234567890',
      poisonedRoleSel,
      'ltai1234567890abcdef',
    ]) {
      assert.equal(allDiskLower.includes(forbidden.toLowerCase()), false, `must not persist: ${forbidden}`);
    }
  });

  test('blocks underscore/hyphen+whitespace boundary-combo credentials across recordDecision and verifyPending while preserving legitimate display names', (t) => {
    const sb = createReceiptSandbox(t);
    const parentId = 'parent-boundary-combo-creds';
    const t0 = 1_760_000_575_000;
    const comboCreds = [
      {
        raw: 'gemini_Bearer supersecret1234567890',
        variant: 'gemini-bearer-supersecret1234567890',
        body: 'supersecret1234567890',
      },
      {
        raw: 'gemini_Basic dXNlcjpwYXNzMTIzNDU2',
        variant: 'gemini-basic-dxnlcjpwyxnzmtizndu2',
        body: 'dXNlcjpwYXNzMTIzNDU2',
      },
      {
        raw: 'gemini-4-neon_Bearer supersecret1234567890',
        variant: 'gemini-4-neon_bearer-supersecret1234567890',
        body: 'supersecret1234567890',
      },
      {
        raw: 'Gemini 4_Bearer supersecret1234567890',
        variant: 'gemini-4_bearer-supersecret1234567890',
        body: 'supersecret1234567890',
      },
      {
        raw: 'gemini_--password supersecret123',
        variant: 'gemini---password-supersecret123',
        body: 'supersecret123',
      },
      {
        raw: 'gemini---password supersecret123',
        variant: 'gemini---password-supersecret123',
        body: 'supersecret123',
      },
      {
        raw: 'gemini--password supersecret123',
        variant: 'gemini--password-supersecret123',
        body: 'supersecret123',
      },
      {
        raw: 'gemini_redis-cli -a MySecret99',
        variant: 'gemini-redis-cli--a-mysecret99',
        body: 'MySecret99',
      },
      {
        raw: 'gemini-mysql -pMySecret99',
        variant: 'gemini-mysql--pmysecret99',
        body: 'MySecret99',
      },
    ];

    sb.registerRow({ id: parentId, projectId: 'proj-combo' });
    sb.writeGatewayConfig({
      gateway: { enabled: true },
      models: { tiers: { pro: ['Cloud/Core:High'] } },
    });
    const gw = readGateway(sb.gatewayOpts());

    for (let i = 0; i < comboCreds.length; i += 1) {
      const { raw: cred } = comboCreds[i];

      // 1. Gateway recordDecision: callerModel / roleSelection / args.model / expectedModel
      const gwArgRec = recordDecision(
        {
          conversationId: parentId,
          toolCall: { id: `cb-gw-arg-${i}`, name: 'swarm', args: { action: 'add', name: `w-cb-gw-${i}`, model: cred } },
        },
        {
          result: { decision: 'allow' },
          mode: 'gateway',
          callerModel: cred,
          roleSelection: cred,
          expectedModel: cred,
          gatewayConfigVersion: gw.configVersion,
          role: 'l2Worker',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, gateway: gw, callerModel: cred }
      );
      assert.equal(gwArgRec.snapshot.callerModel, '', cred);
      assert.equal(gwArgRec.snapshot.roleSelection, '', cred);
      assert.equal(gwArgRec.snapshot.tier, '', cred);
      assert.equal(gwArgRec.snapshot.finalTier, '', cred);
      assert.equal(gwArgRec.snapshot.expectedModel, '', cred);
      assert.equal(gwArgRec.snapshot.unverifiableReason, 'tier_invalid', cred);
      const gwArgRoute = sb.routes().at(-1);
      assert.equal(gwArgRoute.callerModel, undefined, cred);
      assert.equal(gwArgRoute.roleSelection, undefined, cred);
      assert.equal(gwArgRoute.expectedModel, undefined, cred);
      assert.equal(gwArgRoute.requestedModel, '', cred);
      assert.equal(gwArgRoute.routedModel, '', cred);

      // 2. Native recordDecision: args.model / callerModel / roleSelection / route.model
      const natArgRec = recordDecision(
        {
          conversationId: parentId,
          callerModel: cred,
          model: cred,
          toolCall: { id: `cb-nat-arg-${i}`, name: 'swarm', args: { action: 'add', name: `w-cb-nat-${i}`, model: cred } },
        },
        {
          result: { decision: 'allow' },
          mode: 'native',
          callerModel: cred,
          roleSelection: cred,
          model: cred,
          expectedModel: cred,
          role: 'l2Worker',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, mode: 'native', callerModel: cred }
      );
      assert.equal(natArgRec.recorded, false, cred);
      assert.equal(natArgRec.snapshot.callerModel, '', cred);
      assert.equal(natArgRec.snapshot.roleSelection, '', cred);
      assert.equal(natArgRec.snapshot.requested, '', cred);
      assert.equal(natArgRec.snapshot.expectedModel, '', cred);
      const natArgRoute = sb.routes().at(-1);
      assert.equal(natArgRoute.callerModel, undefined, cred);
      assert.equal(natArgRoute.roleSelection, undefined, cred);
      assert.equal(natArgRoute.expectedModel, undefined, cred);
      assert.equal(natArgRoute.requestedModel, '', cred);
      assert.equal(natArgRoute.routedModel, '', cred);

      // 3. Native recordDecision with overwrite.model (catches boundary-combo creds bypassing redactCredentialsDeep)
      const natOwRec = recordDecision(
        {
          conversationId: parentId,
          toolCall: { id: `cb-nat-ow-${i}`, name: 'swarm', args: { action: 'add', name: `w-cb-ow-${i}` } },
        },
        {
          result: { decision: 'allow', overwrite: { model: cred } },
          mode: 'native',
          role: 'l2Worker',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow', overwrite: { model: cred } }, mode: 'native' }
      );
      assert.equal(natOwRec.recorded, false, cred);
      assert.equal(natOwRec.snapshot.expectedModel, '', cred);
      const natOwRoute = sb.routes().at(-1);
      assert.equal(natOwRoute.expectedModel, undefined, cred);
      assert.equal(natOwRoute.routedModel, '', cred);

      // 4. Gateway verifyPending: transcript_full.jsonl reports boundary-combo cred -> observed_model_invalid
      const gwChild = `child-cb-gw-${i}`;
      const gwWorker = `w-cb-gw-obs-${i}`;
      sb.registerRow({ id: gwChild, parent: parentId, projectId: 'proj-combo', agentName: gwWorker });
      const gwObsRec = recordDecision(
        {
          conversationId: parentId,
          toolCall: { id: `cb-gw-obs-${i}`, name: 'swarm', args: { action: 'add', name: gwWorker, model: 'pro' } },
        },
        {
          result: { decision: 'allow' },
          mode: 'gateway',
          callerModel: cred,
          roleSelection: cred,
          tier: 'pro',
          finalTier: 'pro',
          expectedModel: 'Cloud/Core:High',
          gatewayConfigVersion: gw.configVersion,
          role: 'l1Core',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, gateway: gw, callerModel: cred }
      );
      assert.equal(gwObsRec.recorded, true, cred);
      assert.equal(gwObsRec.snapshot.callerModel, '', cred);
      assert.equal(gwObsRec.snapshot.roleSelection, '', cred);

      const gwComp = recordToolCompletion(
        {
          conversationId: parentId,
          toolCall: { id: `cb-gw-obs-${i}`, name: 'swarm' },
          result: JSON.stringify({ status: 'added', name: gwWorker, conversation_id: gwChild }),
        },
        sb.makeCtx(t0 + 500)
      );
      assert.equal(gwComp.status, 'confirmed', cred);
      assert.equal(gwComp.results.length, 0, cred);

      sb.writeTranscript(gwChild, [plannerDone(cred, t0 + 1000)]);
      const gwOut = verifyPending(parentId, sb.makeCtx(t0 + 2000));
      assert.equal(gwOut.length, 1, cred);
      assert.equal(gwOut[0].mode, 'gateway', cred);
      assert.equal(gwOut[0].receiptStatus, 'unverifiable', cred);
      assert.equal(gwOut[0].unverifiableReason, 'observed_model_invalid', cred);
      assert.equal(gwOut[0].observedModel, '', cred);
      const gwReceipt = sb.receipts().at(-1);
      assert.equal(gwReceipt.receiptStatus, 'unverifiable', cred);
      assert.equal(gwReceipt.unverifiableReason, 'observed_model_invalid', cred);
      assert.equal(gwReceipt.observedModel, undefined, cred);
      assert.equal(gwReceipt.callerModel, undefined, cred);
      assert.equal(gwReceipt.roleSelection, undefined, cred);

      // 5. Native verifyPending: transcript_full.jsonl reports boundary-combo cred -> observed_model_invalid
      const natChild = `child-cb-nat-${i}`;
      const natWorker = `w-cb-nat-obs-${i}`;
      sb.registerRow({ id: natChild, parent: parentId, projectId: 'proj-combo', agentName: natWorker });
      const natObsRec = recordDecision(
        {
          conversationId: parentId,
          callerModel: cred,
          toolCall: { id: `cb-nat-obs-${i}`, name: 'swarm', args: { action: 'add', name: natWorker, model: 'gemini-4-neon-xhigh' } },
        },
        {
          result: { decision: 'allow' },
          mode: 'native',
          callerModel: cred,
          roleSelection: cred,
          model: 'gemini-4-neon-xhigh',
          role: 'l1Core',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, mode: 'native', callerModel: cred }
      );
      assert.equal(natObsRec.recorded, true, cred);
      assert.equal(natObsRec.snapshot.callerModel, '', cred);
      assert.equal(natObsRec.snapshot.roleSelection, '', cred);

      const natComp = recordToolCompletion(
        {
          conversationId: parentId,
          toolCall: { id: `cb-nat-obs-${i}`, name: 'swarm' },
          result: JSON.stringify({ status: 'added', name: natWorker, conversation_id: natChild }),
        },
        sb.makeCtx(t0 + 500)
      );
      assert.equal(natComp.status, 'confirmed', cred);
      assert.equal(natComp.results.length, 0, cred);

      sb.writeTranscript(natChild, [plannerDone(cred, t0 + 1000)]);
      const natOut = verifyPending(parentId, sb.makeCtx(t0 + 2000));
      assert.equal(natOut.length, 1, cred);
      assert.equal(natOut[0].mode, 'native', cred);
      assert.equal(natOut[0].receiptStatus, 'unverifiable', cred);
      assert.equal(natOut[0].unverifiableReason, 'observed_model_invalid', cred);
      assert.equal(natOut[0].observedModel, '', cred);
      const natReceipt = sb.receipts().at(-1);
      assert.equal(natReceipt.receiptStatus, 'unverifiable', cred);
      assert.equal(natReceipt.unverifiableReason, 'observed_model_invalid', cred);
      assert.equal(natReceipt.observedModel, undefined, cred);
      assert.equal(natReceipt.actualModel, '', cred);
      assert.equal(natReceipt.callerModel, undefined, cred);
      assert.equal(natReceipt.roleSelection, undefined, cred);
    }

    // Controls: legitimate display names (including [planner] suffix) and underscore native models still verify cleanly
    const legitimateControls = [
      {
        callId: 'cb-ctrl-1',
        child: 'child-cb-ctrl-1',
        worker: 'w-cb-ctrl-1',
        caller: 'Gemini Neon (Extra High)',
        wantCaller: 'gemini-4-neon-xhigh',
        argModel: 'gemini_4_neon_high',
        observedRaw: 'Gemini 4 Neon (High) [planner]',
        wantModel: 'gemini-4-neon-high',
      },
      {
        callId: 'cb-ctrl-2',
        child: 'child-cb-ctrl-2',
        worker: 'w-cb-ctrl-2',
        caller: 'Gemini 4 Neon (High) [planner]',
        wantCaller: 'gemini-4-neon-high',
        argModel: 'Gemini Neon (Extra High)',
        observedRaw: 'Gemini Neon (Extra High)',
        wantModel: 'gemini-4-neon-xhigh',
      },
    ];
    for (const ctrl of legitimateControls) {
      sb.registerRow({ id: ctrl.child, parent: parentId, projectId: 'proj-combo', agentName: ctrl.worker });
      const okRec = recordDecision(
        {
          conversationId: parentId,
          callerModel: ctrl.caller,
          toolCall: { id: ctrl.callId, name: 'swarm', args: { action: 'add', name: ctrl.worker, model: ctrl.argModel } },
        },
        {
          result: { decision: 'allow' },
          mode: 'native',
          role: 'l1Core',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, mode: 'native' }
      );
      assert.equal(okRec.recorded, true, ctrl.callId);
      assert.equal(okRec.snapshot.callerModel, ctrl.wantCaller, ctrl.callId);
      assert.equal(okRec.snapshot.expectedModel, ctrl.wantModel, ctrl.callId);
      sb.writeTranscript(ctrl.child, [plannerDone(ctrl.observedRaw, t0 + 1000)]);
      recordToolCompletion(
        {
          conversationId: parentId,
          toolCall: { id: ctrl.callId, name: 'swarm' },
          result: JSON.stringify({ status: 'added', name: ctrl.worker, conversation_id: ctrl.child }),
        },
        sb.makeCtx(t0 + 2000)
      );
      const ctrlReceipt = sb.receipts().at(-1);
      assert.equal(ctrlReceipt.receiptStatus, 'verified', ctrl.callId);
      assert.equal(ctrlReceipt.observedModel, ctrl.wantModel, ctrl.callId);
      assert.equal(ctrlReceipt.callerModel, ctrl.wantCaller, ctrl.callId);
    }

    // Scan ALL persisted events.jsonl and state/*.json files for zero raw/normalized/body residue
    const eventsRaw = readFileSync(join(sb.dataDir, 'events.jsonl'), 'utf8');
    const stateDir = join(sb.dataDir, 'state');
    const stateFiles = readdirSync(stateDir).filter((f) => f.endsWith('.json'));
    assert.ok(eventsRaw.length > 0);
    assert.ok(stateFiles.length > 0);
    const stateContents = stateFiles
      .map((f) => readFileSync(join(stateDir, f), 'utf8'))
      .join('\n');
    const allDisk = `${eventsRaw}\n${stateContents}`;
    const allDiskLower = allDisk.toLowerCase();

    for (const item of comboCreds) {
      for (const forbidden of [item.raw, item.variant, item.body]) {
        assert.equal(allDisk.includes(forbidden), false, `must not persist raw: ${forbidden}`);
        assert.equal(allDiskLower.includes(forbidden.toLowerCase()), false, `must not persist normalized/case-folded: ${forbidden}`);
      }
    }
  });

  test('blocks non-destructive boundary-suffix credential bypasses (hyphen commands, payload separators, dot boundaries, single-dash flags, _-AsPlainText) across recordDecision and verifyPending while preserving Gemini 3.1 Pro (High)', (t) => {
    const sb = createReceiptSandbox(t);
    const parentId = 'parent-suffix-scan-creds';
    const t0 = 1_760_000_578_000;
    const suffixCreds = [
      {
        raw: 'gemini-redis-cli -a MySecret99',
        variant: 'gemini-redis-cli--a-mysecret99',
        body: 'MySecret99',
      },
      {
        raw: 'gemini-4-dotnet user-secrets set ApiKey MySecret99',
        variant: 'gemini-4-dotnet-user-secrets-set-apikey-mysecret99',
        body: 'MySecret99',
      },
      {
        raw: 'gemini_Bearer tok_1234567890abcdef',
        variant: 'gemini-bearer-tok-1234567890abcdef',
        body: 'tok_1234567890abcdef',
      },
      {
        raw: 'gemini-4-neon_Bearer tok_1234567890abcdef',
        variant: 'gemini-4-neon_bearer-tok_1234567890abcdef',
        body: '1234567890abcdef',
      },
      {
        raw: 'gemini_--password ab_MySecret99',
        variant: 'gemini---password-ab-mysecret99',
        body: 'ab_MySecret99',
      },
      {
        raw: 'gemini---password ab--Secret99',
        variant: 'gemini---password-ab--secret99',
        body: 'ab--Secret99',
      },
      {
        raw: 'gemini-mysql -pab-Secret99',
        variant: 'gemini-mysql--pab-secret99',
        body: 'pab-Secret99',
      },
      {
        raw: 'gemini-4.mysql -pMySecret99',
        variant: 'gemini-4.mysql--pmysecret99',
        body: 'MySecret99',
      },
      {
        raw: 'gemini-4.redis-cli -a MySecret99',
        variant: 'gemini-4.redis-cli--a-mysecret99',
        body: 'MySecret99',
      },
      {
        raw: 'gemini-4.net user admin MySecret99',
        variant: 'gemini-4.net-user-admin-mysecret99',
        body: 'MySecret99',
      },
      {
        raw: 'gemini-Password supersecret123',
        variant: 'gemini-password-supersecret123',
        body: 'supersecret123',
      },
      {
        raw: 'gemini ConvertTo-SecureString MySecret99 _-AsPlainText',
        variant: 'gemini-convertto-securestring-mysecret99-_-asplaintext',
        body: 'MySecret99',
      },
      {
        raw: 'gemini ConvertTo-SecureString -String MySecret99 _-AsPlainText',
        variant: 'gemini-convertto-securestring--string-mysecret99-_-asplaintext',
        body: 'MySecret99',
      },
      {
        raw: 'gemini ConvertTo-SecureString -String MySecret99 --AsPlainText',
        variant: 'gemini-convertto-securestring--string-mysecret99---asplaintext',
        body: 'MySecret99',
      },
      {
        raw: 'gemini ConvertTo-SecureString -String MySecret99 -AsPlainText_',
        variant: 'gemini-convertto-securestring--string-mysecret99--asplaintext_',
        body: 'MySecret99',
      },
      {
        raw: 'gemini ConvertTo-SecureString --String MySecret99 -AsPlainText',
        variant: 'gemini-convertto-securestring---string-mysecret99--asplaintext',
        body: 'MySecret99',
      },
      {
        raw: 'gemini-redis-cli _-a MySecret99',
        variant: 'gemini-redis-cli-_-a-mysecret99',
        body: 'MySecret99',
      },
      {
        raw: 'gemini-4.redis-cli _-a MySecret99',
        variant: 'gemini-4.redis-cli-_-a-mysecret99',
        body: 'MySecret99',
      },
      {
        raw: 'gemini_mysql _-pMySecret99',
        variant: 'gemini-mysql---pmysecret99',
        body: 'MySecret99',
      },
      {
        raw: 'gemini-4.mysql _-pMySecret99',
        variant: 'gemini-4.mysql-_-pmysecret99',
        body: 'MySecret99',
      },
      {
        raw: 'gemini-sqlcmd _-P MySecret99',
        variant: 'gemini-sqlcmd-_-p-mysecret99',
        body: 'MySecret99',
      },
      {
        raw: 'gemini-docker login _-p MySecret99',
        variant: 'gemini-docker-login-_-p-mysecret99',
        body: 'MySecret99',
      },
    ];

    sb.registerRow({ id: parentId, projectId: 'proj-suffix' });
    sb.writeGatewayConfig({
      gateway: { enabled: true },
      models: { tiers: { pro: ['Cloud/Core:High'] } },
    });
    const gw = readGateway(sb.gatewayOpts());

    for (let i = 0; i < suffixCreds.length; i += 1) {
      const { raw: cred } = suffixCreds[i];

      // 1. Gateway recordDecision
      const gwArgRec = recordDecision(
        {
          conversationId: parentId,
          toolCall: { id: `sf-gw-arg-${i}`, name: 'swarm', args: { action: 'add', name: `w-sf-gw-${i}`, model: cred } },
        },
        {
          result: { decision: 'allow' },
          mode: 'gateway',
          callerModel: cred,
          roleSelection: cred,
          expectedModel: cred,
          gatewayConfigVersion: gw.configVersion,
          role: 'l2Worker',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, gateway: gw, callerModel: cred }
      );
      assert.equal(gwArgRec.snapshot.callerModel, '', cred);
      assert.equal(gwArgRec.snapshot.roleSelection, '', cred);
      assert.equal(gwArgRec.snapshot.tier, '', cred);
      assert.equal(gwArgRec.snapshot.finalTier, '', cred);
      assert.equal(gwArgRec.snapshot.expectedModel, '', cred);
      assert.equal(gwArgRec.snapshot.unverifiableReason, 'tier_invalid', cred);
      const gwArgRoute = sb.routes().at(-1);
      assert.equal(gwArgRoute.callerModel, undefined, cred);
      assert.equal(gwArgRoute.roleSelection, undefined, cred);
      assert.equal(gwArgRoute.expectedModel, undefined, cred);
      assert.equal(gwArgRoute.requestedModel, '', cred);
      assert.equal(gwArgRoute.routedModel, '', cred);

      // 2. Native recordDecision
      const natArgRec = recordDecision(
        {
          conversationId: parentId,
          callerModel: cred,
          model: cred,
          toolCall: { id: `sf-nat-arg-${i}`, name: 'swarm', args: { action: 'add', name: `w-sf-nat-${i}`, model: cred } },
        },
        {
          result: { decision: 'allow' },
          mode: 'native',
          callerModel: cred,
          roleSelection: cred,
          model: cred,
          expectedModel: cred,
          role: 'l2Worker',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, mode: 'native', callerModel: cred }
      );
      assert.equal(natArgRec.recorded, false, cred);
      assert.equal(natArgRec.snapshot.callerModel, '', cred);
      assert.equal(natArgRec.snapshot.roleSelection, '', cred);
      assert.equal(natArgRec.snapshot.requested, '', cred);
      assert.equal(natArgRec.snapshot.expectedModel, '', cred);
      const natArgRoute = sb.routes().at(-1);
      assert.equal(natArgRoute.callerModel, undefined, cred);
      assert.equal(natArgRoute.roleSelection, undefined, cred);
      assert.equal(natArgRoute.expectedModel, undefined, cred);
      assert.equal(natArgRoute.requestedModel, '', cred);
      assert.equal(natArgRoute.routedModel, '', cred);

      // 3. Native recordDecision with overwrite.model
      const natOwRec = recordDecision(
        {
          conversationId: parentId,
          toolCall: { id: `sf-nat-ow-${i}`, name: 'swarm', args: { action: 'add', name: `w-sf-ow-${i}` } },
        },
        {
          result: { decision: 'allow', overwrite: { model: cred } },
          mode: 'native',
          role: 'l2Worker',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow', overwrite: { model: cred } }, mode: 'native' }
      );
      assert.equal(natOwRec.recorded, false, cred);
      assert.equal(natOwRec.snapshot.expectedModel, '', cred);
      const natOwRoute = sb.routes().at(-1);
      assert.equal(natOwRoute.expectedModel, undefined, cred);
      assert.equal(natOwRoute.routedModel, '', cred);

      // 4. Gateway verifyPending
      const gwChild = `child-sf-gw-${i}`;
      const gwWorker = `w-sf-gw-obs-${i}`;
      sb.registerRow({ id: gwChild, parent: parentId, projectId: 'proj-suffix', agentName: gwWorker });
      const gwObsRec = recordDecision(
        {
          conversationId: parentId,
          toolCall: { id: `sf-gw-obs-${i}`, name: 'swarm', args: { action: 'add', name: gwWorker, model: 'pro' } },
        },
        {
          result: { decision: 'allow' },
          mode: 'gateway',
          callerModel: cred,
          roleSelection: cred,
          tier: 'pro',
          finalTier: 'pro',
          expectedModel: 'Cloud/Core:High',
          gatewayConfigVersion: gw.configVersion,
          role: 'l1Core',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, gateway: gw, callerModel: cred }
      );
      assert.equal(gwObsRec.recorded, true, cred);
      assert.equal(gwObsRec.snapshot.callerModel, '', cred);
      assert.equal(gwObsRec.snapshot.roleSelection, '', cred);

      const gwComp = recordToolCompletion(
        {
          conversationId: parentId,
          toolCall: { id: `sf-gw-obs-${i}`, name: 'swarm' },
          result: JSON.stringify({ status: 'added', name: gwWorker, conversation_id: gwChild }),
        },
        sb.makeCtx(t0 + 500)
      );
      assert.equal(gwComp.status, 'confirmed', cred);
      assert.equal(gwComp.results.length, 0, cred);

      sb.writeTranscript(gwChild, [plannerDone(cred, t0 + 1000)]);
      const gwOut = verifyPending(parentId, sb.makeCtx(t0 + 2000));
      assert.equal(gwOut.length, 1, cred);
      assert.equal(gwOut[0].mode, 'gateway', cred);
      assert.equal(gwOut[0].receiptStatus, 'unverifiable', cred);
      assert.equal(gwOut[0].unverifiableReason, 'observed_model_invalid', cred);
      assert.equal(gwOut[0].observedModel, '', cred);
      const gwReceipt = sb.receipts().at(-1);
      assert.equal(gwReceipt.receiptStatus, 'unverifiable', cred);
      assert.equal(gwReceipt.unverifiableReason, 'observed_model_invalid', cred);
      assert.equal(gwReceipt.observedModel, undefined, cred);
      assert.equal(gwReceipt.callerModel, undefined, cred);
      assert.equal(gwReceipt.roleSelection, undefined, cred);

      // 5. Native verifyPending
      const natChild = `child-sf-nat-${i}`;
      const natWorker = `w-sf-nat-obs-${i}`;
      sb.registerRow({ id: natChild, parent: parentId, projectId: 'proj-suffix', agentName: natWorker });
      const natObsRec = recordDecision(
        {
          conversationId: parentId,
          callerModel: cred,
          toolCall: { id: `sf-nat-obs-${i}`, name: 'swarm', args: { action: 'add', name: natWorker, model: 'gemini-4-neon-xhigh' } },
        },
        {
          result: { decision: 'allow' },
          mode: 'native',
          callerModel: cred,
          roleSelection: cred,
          model: 'gemini-4-neon-xhigh',
          role: 'l1Core',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, mode: 'native', callerModel: cred }
      );
      assert.equal(natObsRec.recorded, true, cred);
      assert.equal(natObsRec.snapshot.callerModel, '', cred);
      assert.equal(natObsRec.snapshot.roleSelection, '', cred);

      const natComp = recordToolCompletion(
        {
          conversationId: parentId,
          toolCall: { id: `sf-nat-obs-${i}`, name: 'swarm' },
          result: JSON.stringify({ status: 'added', name: natWorker, conversation_id: natChild }),
        },
        sb.makeCtx(t0 + 500)
      );
      assert.equal(natComp.status, 'confirmed', cred);
      assert.equal(natComp.results.length, 0, cred);

      sb.writeTranscript(natChild, [plannerDone(cred, t0 + 1000)]);
      const natOut = verifyPending(parentId, sb.makeCtx(t0 + 2000));
      assert.equal(natOut.length, 1, cred);
      assert.equal(natOut[0].mode, 'native', cred);
      assert.equal(natOut[0].receiptStatus, 'unverifiable', cred);
      assert.equal(natOut[0].unverifiableReason, 'observed_model_invalid', cred);
      assert.equal(natOut[0].observedModel, '', cred);
      const natReceipt = sb.receipts().at(-1);
      assert.equal(natReceipt.receiptStatus, 'unverifiable', cred);
      assert.equal(natReceipt.unverifiableReason, 'observed_model_invalid', cred);
      assert.equal(natReceipt.observedModel, undefined, cred);
      assert.equal(natReceipt.actualModel, '', cred);
      assert.equal(natReceipt.callerModel, undefined, cred);
      assert.equal(natReceipt.roleSelection, undefined, cred);
    }

    // Controls: legitimate display names (including dotted Gemini 3.1 Pro (High), [execution], and catalog-backed labels) still normalize and verify cleanly
    const customCatalog = [
      { id: 'gemini-3-flash-lite', label: 'Gemini 3 Flash-Lite (High)', efforts: ['low', 'high'] },
      { id: 'claude-opus', label: 'Claude Opus', efforts: ['high'] },
      { id: 'gemini-4-neon', label: 'gemini-redis-cli _-a MySecret99', efforts: ['high'] },
    ];
    const controls = [
      {
        callId: 'sf-ctrl-31pro',
        child: 'child-sf-ctrl-31pro',
        worker: 'w-sf-ctrl-31pro',
        caller: 'Gemini 3.1 Pro (High)',
        wantCaller: 'gemini-3.1-pro-high',
        argModel: 'Gemini 3.1 Pro (High)',
        observedRaw: 'Gemini 3.1 Pro (High)',
        wantModel: 'gemini-3.1-pro-high',
      },
      {
        callId: 'sf-ctrl-neon',
        child: 'child-sf-ctrl-neon',
        worker: 'w-sf-ctrl-neon',
        caller: 'Gemini Neon (Extra High)',
        wantCaller: 'gemini-4-neon-xhigh',
        argModel: 'gemini_4_neon_high',
        observedRaw: 'Gemini 4 Neon (High) [planner]',
        wantModel: 'gemini-4-neon-high',
      },
      {
        callId: 'sf-ctrl-flash',
        child: 'child-sf-ctrl-flash',
        worker: 'w-sf-ctrl-flash',
        caller: 'Gemini 3 Flash (Low) [execution]',
        wantCaller: 'gemini-3-flash-low',
        argModel: 'Gemini 3 Flash (Low) [execution]',
        observedRaw: 'Gemini 3 Flash (Low) [execution]',
        wantModel: 'gemini-3-flash-low',
      },
      {
        callId: 'sf-ctrl-catalog-label',
        child: 'child-sf-ctrl-catalog-label',
        worker: 'w-sf-ctrl-catalog-label',
        caller: 'Gemini 3 Flash-Lite (Low) [execution]',
        wantCaller: 'gemini-3-flash-lite-low',
        argModel: 'Gemini 3 Flash-Lite (Low) [execution]',
        observedRaw: 'Gemini 3 Flash-Lite (Low) [execution]',
        wantModel: 'gemini-3-flash-lite-low',
        catalog: customCatalog,
      },
    ];
    for (const ctrl of controls) {
      sb.registerRow({ id: ctrl.child, parent: parentId, projectId: 'proj-suffix', agentName: ctrl.worker });
      const okRec = recordDecision(
        {
          conversationId: parentId,
          callerModel: ctrl.caller,
          toolCall: { id: ctrl.callId, name: 'swarm', args: { action: 'add', name: ctrl.worker, model: ctrl.argModel } },
        },
        {
          result: { decision: 'allow' },
          mode: 'native',
          role: 'l1Core',
          rule: 'explicit',
        },
        sb.makeCtx(t0, ctrl.catalog ? { catalog: ctrl.catalog } : {}),
        { finalResult: { decision: 'allow' }, mode: 'native' }
      );
      assert.equal(okRec.recorded, true, ctrl.callId);
      assert.equal(okRec.snapshot.callerModel, ctrl.wantCaller, ctrl.callId);
      assert.equal(okRec.snapshot.expectedModel, ctrl.wantModel, ctrl.callId);
      sb.writeTranscript(ctrl.child, [plannerDone(ctrl.observedRaw, t0 + 1000)]);
      recordToolCompletion(
        {
          conversationId: parentId,
          toolCall: { id: ctrl.callId, name: 'swarm' },
          result: JSON.stringify({ status: 'added', name: ctrl.worker, conversation_id: ctrl.child }),
        },
        sb.makeCtx(t0 + 2000, ctrl.catalog ? { catalog: ctrl.catalog } : {})
      );
      const ctrlReceipt = sb.receipts().at(-1);
      assert.equal(ctrlReceipt.receiptStatus, 'verified', ctrl.callId);
      assert.equal(ctrlReceipt.observedModel, ctrl.wantModel, ctrl.callId);
      assert.equal(ctrlReceipt.callerModel, ctrl.wantCaller, ctrl.callId);
    }

    // Non-Gemini or credential-bearing catalog entries MUST NOT bypass the positive allowlist
    for (const [cid, badCatalogInput] of [
      ['sf-bad-cat-non-gemini', 'Claude Opus (High)'],
      ['sf-bad-cat-cred', 'gemini-redis-cli _-a MySecret99'],
    ]) {
      const badCatRec = recordDecision(
        {
          conversationId: parentId,
          callerModel: badCatalogInput,
          toolCall: { id: cid, name: 'swarm', args: { action: 'add', name: `w-${cid}`, model: badCatalogInput } },
        },
        { result: { decision: 'allow' }, mode: 'native', role: 'l1Core', rule: 'explicit' },
        sb.makeCtx(t0, { catalog: customCatalog }),
        { finalResult: { decision: 'allow' }, mode: 'native' }
      );
      assert.equal(badCatRec.recorded, false, cid);
      assert.equal(badCatRec.snapshot.callerModel, '', cid);
      assert.equal(badCatRec.snapshot.expectedModel, '', cid);
    }

    // Zero raw/normalized/body residue across events.jsonl and state/*.json
    const eventsRaw = readFileSync(join(sb.dataDir, 'events.jsonl'), 'utf8');
    const stateDir = join(sb.dataDir, 'state');
    const stateFiles = readdirSync(stateDir).filter((f) => f.endsWith('.json'));
    assert.ok(eventsRaw.length > 0);
    assert.ok(stateFiles.length > 0);
    const stateContents = stateFiles
      .map((f) => readFileSync(join(stateDir, f), 'utf8'))
      .join('\n');
    const allDisk = `${eventsRaw}\n${stateContents}`;
    const allDiskLower = allDisk.toLowerCase();

    for (const item of suffixCreds) {
      for (const forbidden of [item.raw, item.variant, item.body]) {
        assert.equal(allDisk.includes(forbidden), false, `must not persist raw: ${forbidden}`);
        assert.equal(allDiskLower.includes(forbidden.toLowerCase()), false, `must not persist normalized/case-folded: ${forbidden}`);
      }
    }
    for (const extraToken of ['MySecret99', 'Secret99', 'supersecret123', 'tok_1234567890abcdef', 'AsPlainText', 'redis-cli', 'user-secrets', 'sqlcmd', 'docker-login']) {
      assert.equal(allDiskLower.includes(extraToken.toLowerCase()), false, `must not persist token fragment: ${extraToken}`);
    }
  });

  test('normalizes native IDs with stage or effort suffixes without catalog while blocking credential-bearing stage strings with zero residue', (t) => {
    const sb = createReceiptSandbox(t);
    const parentId = 'parent-native-id-stage';
    const t0 = 1_760_000_579_000;
    sb.registerRow({ id: parentId, projectId: 'proj-id-stage' });

    const allowedCases = [
      {
        id: 'id-stage-tiered-exec',
        child: 'child-id-stage-1',
        worker: 'w-id-stage-1',
        raw: 'gemini-4-neon-tiered-xhigh [execution]',
        want: 'gemini-4-neon-xhigh',
      },
      {
        id: 'id-stage-planner',
        child: 'child-id-stage-2',
        worker: 'w-id-stage-2',
        raw: 'gemini-4-neon-xhigh [planner]',
        want: 'gemini-4-neon-xhigh',
      },
      {
        id: 'id-stage-upper-underscore',
        child: 'child-id-stage-3',
        worker: 'w-id-stage-3',
        raw: 'GEMINI_4_NEON_XHIGH [execution]',
        want: 'gemini-4-neon-xhigh',
      },
      {
        id: 'id-effort-paren',
        child: 'child-id-stage-4',
        worker: 'w-id-stage-4',
        raw: 'gemini-4-neon (High)',
        want: 'gemini-4-neon-high',
      },
    ];

    // 1. Valid native IDs with stage/effort suffixes normalize and verify cleanly with NO catalog
    for (const tc of allowedCases) {
      sb.registerRow({ id: tc.child, parent: parentId, projectId: 'proj-id-stage', agentName: tc.worker });
      const ctxNoCatalog = sb.makeCtx(t0);
      assert.equal(ctxNoCatalog.catalog, undefined, tc.id);

      const rec = recordDecision(
        {
          conversationId: parentId,
          callerModel: tc.raw,
          toolCall: { id: tc.id, name: 'swarm', args: { action: 'add', name: tc.worker, model: tc.raw } },
        },
        {
          result: { decision: 'allow' },
          mode: 'native',
          callerModel: tc.raw,
          roleSelection: tc.raw,
          role: 'l1Core',
          rule: 'explicit',
        },
        ctxNoCatalog,
        { finalResult: { decision: 'allow' }, mode: 'native' }
      );
      assert.equal(rec.recorded, true, tc.id);
      assert.equal(rec.snapshot.callerModel, tc.want, tc.id);
      assert.equal(rec.snapshot.roleSelection, tc.want, tc.id);
      assert.equal(rec.snapshot.requested, tc.want, tc.id);
      assert.equal(rec.snapshot.expectedModel, tc.want, tc.id);
      const routeEv = sb.routes().at(-1);
      assert.equal(routeEv.callerModel, tc.want, tc.id);
      assert.equal(routeEv.roleSelection, tc.want, tc.id);
      assert.equal(routeEv.requestedModel, tc.want, tc.id);
      assert.equal(routeEv.routedModel, tc.want, tc.id);

      const comp = recordToolCompletion(
        {
          conversationId: parentId,
          toolCall: { id: tc.id, name: 'swarm' },
          result: JSON.stringify({ status: 'added', name: tc.worker, conversation_id: tc.child }),
        },
        sb.makeCtx(t0 + 500)
      );
      assert.equal(comp.status, 'confirmed', tc.id);
      assert.equal(comp.results.length, 0, tc.id);

      sb.writeTranscript(tc.child, [plannerDone(tc.raw, t0 + 1000)]);
      const out = verifyPending(parentId, sb.makeCtx(t0 + 2000));
      assert.equal(out.length, 1, tc.id);
      assert.equal(out[0].mode, 'native', tc.id);
      assert.equal(out[0].receiptStatus, 'verified', tc.id);
      assert.equal(out[0].expectedModel, tc.want, tc.id);
      assert.equal(out[0].observedModel, tc.want, tc.id);

      const receiptEv = sb.receipts().at(-1);
      assert.equal(receiptEv.receiptStatus, 'verified', tc.id);
      assert.equal(receiptEv.expectedModel, tc.want, tc.id);
      assert.equal(receiptEv.observedModel, tc.want, tc.id);
      assert.equal(receiptEv.actualModel, tc.want, tc.id);
      assert.equal(receiptEv.callerModel, tc.want, tc.id);
      assert.equal(receiptEv.roleSelection, tc.want, tc.id);
    }

    // 2. Credential-bearing native IDs with [execution] suffix are blocked across recordDecision & verifyPending with zero residue
    const blockedCreds = [
      {
        id: 'id-stage-cred-sk',
        raw: 'gemini-sk-ant-secret1234567890abcdef [execution]',
        fragments: [
          'gemini-sk-ant-secret1234567890abcdef',
          'sk-ant-secret1234567890abcdef',
          'secret1234567890abcdef',
        ],
      },
      {
        id: 'id-stage-cred-bearer',
        raw: 'gemini-4-neon_Bearer tok_1234567890abcdef [execution]',
        fragments: [
          'gemini-4-neon_Bearer tok_1234567890abcdef',
          'gemini-4-neon_bearer-tok_1234567890abcdef',
          'tok_1234567890abcdef',
          '1234567890abcdef',
        ],
      },
    ];

    for (const tc of blockedCreds) {
      const argRec = recordDecision(
        {
          conversationId: parentId,
          callerModel: tc.raw,
          model: tc.raw,
          toolCall: { id: `${tc.id}-arg`, name: 'swarm', args: { action: 'add', name: `w-${tc.id}-arg`, model: tc.raw } },
        },
        {
          result: { decision: 'allow' },
          mode: 'native',
          callerModel: tc.raw,
          roleSelection: tc.raw,
          model: tc.raw,
          expectedModel: tc.raw,
          role: 'l1Core',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, mode: 'native', callerModel: tc.raw }
      );
      assert.equal(argRec.recorded, false, tc.id);
      assert.equal(argRec.snapshot.callerModel, '', tc.id);
      assert.equal(argRec.snapshot.roleSelection, '', tc.id);
      assert.equal(argRec.snapshot.requested, '', tc.id);
      assert.equal(argRec.snapshot.expectedModel, '', tc.id);
      const argRoute = sb.routes().at(-1);
      assert.equal(argRoute.callerModel, undefined, tc.id);
      assert.equal(argRoute.roleSelection, undefined, tc.id);
      assert.equal(argRoute.expectedModel, undefined, tc.id);
      assert.equal(argRoute.requestedModel, '', tc.id);
      assert.equal(argRoute.routedModel, '', tc.id);

      const owRec = recordDecision(
        {
          conversationId: parentId,
          toolCall: { id: `${tc.id}-ow`, name: 'swarm', args: { action: 'add', name: `w-${tc.id}-ow` } },
        },
        {
          result: { decision: 'allow', overwrite: { model: tc.raw } },
          mode: 'native',
          role: 'l1Core',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow', overwrite: { model: tc.raw } }, mode: 'native' }
      );
      assert.equal(owRec.recorded, false, tc.id);
      assert.equal(owRec.snapshot.expectedModel, '', tc.id);

      const obsChild = `child-${tc.id}-obs`;
      const obsWorker = `w-${tc.id}-obs`;
      sb.registerRow({ id: obsChild, parent: parentId, projectId: 'proj-id-stage', agentName: obsWorker });
      const obsRec = recordDecision(
        {
          conversationId: parentId,
          callerModel: tc.raw,
          toolCall: { id: `${tc.id}-obs`, name: 'swarm', args: { action: 'add', name: obsWorker, model: 'gemini-4-neon-xhigh' } },
        },
        {
          result: { decision: 'allow' },
          mode: 'native',
          callerModel: tc.raw,
          roleSelection: tc.raw,
          model: 'gemini-4-neon-xhigh',
          role: 'l1Core',
          rule: 'explicit',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, mode: 'native', callerModel: tc.raw }
      );
      assert.equal(obsRec.recorded, true, tc.id);
      assert.equal(obsRec.snapshot.callerModel, '', tc.id);
      assert.equal(obsRec.snapshot.roleSelection, '', tc.id);

      const obsComp = recordToolCompletion(
        {
          conversationId: parentId,
          toolCall: { id: `${tc.id}-obs`, name: 'swarm' },
          result: JSON.stringify({ status: 'added', name: obsWorker, conversation_id: obsChild }),
        },
        sb.makeCtx(t0 + 500)
      );
      assert.equal(obsComp.status, 'confirmed', tc.id);
      assert.equal(obsComp.results.length, 0, tc.id);

      sb.writeTranscript(obsChild, [plannerDone(tc.raw, t0 + 1000)]);
      const obsOut = verifyPending(parentId, sb.makeCtx(t0 + 2000));
      assert.equal(obsOut.length, 1, tc.id);
      assert.equal(obsOut[0].mode, 'native', tc.id);
      assert.equal(obsOut[0].receiptStatus, 'unverifiable', tc.id);
      assert.equal(obsOut[0].unverifiableReason, 'observed_model_invalid', tc.id);
      assert.equal(obsOut[0].observedModel, '', tc.id);
      const obsReceipt = sb.receipts().at(-1);
      assert.equal(obsReceipt.receiptStatus, 'unverifiable', tc.id);
      assert.equal(obsReceipt.unverifiableReason, 'observed_model_invalid', tc.id);
      assert.equal(obsReceipt.observedModel, undefined, tc.id);
      assert.equal(obsReceipt.actualModel, '', tc.id);
      assert.equal(obsReceipt.callerModel, undefined, tc.id);
      assert.equal(obsReceipt.roleSelection, undefined, tc.id);
    }

    const eventsRaw = readFileSync(join(sb.dataDir, 'events.jsonl'), 'utf8');
    const stateDir = join(sb.dataDir, 'state');
    const stateFiles = readdirSync(stateDir).filter((f) => f.endsWith('.json'));
    assert.ok(eventsRaw.length > 0);
    assert.ok(stateFiles.length > 0);
    const stateContents = stateFiles
      .map((f) => readFileSync(join(stateDir, f), 'utf8'))
      .join('\n');
    const allDiskLower = `${eventsRaw}\n${stateContents}`.toLowerCase();

    for (const tc of blockedCreds) {
      for (const forbidden of [tc.raw, ...tc.fragments]) {
        assert.equal(allDiskLower.includes(forbidden.toLowerCase()), false, `must not persist: ${forbidden}`);
      }
    }
  });

  test('sanitizes credential-bearing rule and boundary-combo fields in recordDecision and tampered disk snapshots with zero residue', (t) => {
    const sb = createReceiptSandbox(t);
    const routeParentId = 'parent-rule-route';
    const tamperedParentId = 'parent-rule-tampered';
    const t0 = 1_760_000_580_000;
    const poisonedRuleGhp = 'rule_ghp_1234567890abcdef123456';
    const poisonedRuleSk = 'rule-sk-ant-secret1234567890abcdef';
    const poisonedRuleBearer = 'rule_Bearer supersecret1234567890';
    const poisonedRulePwd = 'rule_--password supersecret123';
    const poisonedRuleMysql = 'rule-mysql -pMySecret99';
    const poisonedRuleLongGhp = `${'r'.repeat(77)}_ghp_1234567890abcdef123456`;
    const poisonedRuleLongBearerRaw = `${'r'.repeat(75)} Bearer supersecret1234567890`;
    const poisonedRuleLongBearerRedacted = `${'r'.repeat(75)} Bearer [已脱敏:令牌]`;
    const poisonedRuleBidi = 'rule\u202e_bidi_inject';
    const poisonedRuleCtrl = 'rule\nctrl_inject';
    const poisonedRuleColonPwd = '1_password:MySecret99';
    const poisonedRuleColonDashPwd = '1-password:MySecret99';
    const poisonedRuleColonDotPwd = '1.password:MySecret99';
    const poisonedRuleColonStorepass = 'rule_-storepass:MySecret99';
    const poisonedRuleColonDashFlag = 'rule_--password:12345';
    const poisonedRuleColonPgpass = 'rule:db.host:5432:mydb:myuser:MySecret99';
    const poisonedGwColonCreds = [
      'provider/1_password:MySecret99',
      'provider/1-password:MySecret99',
      'provider/1.password:MySecret99',
      'provider/1+password:MySecret99',
      'provider/1+token:MySecret99',
      'provider/rule_-storepass:MySecret99',
      'provider/a_--password:MySecret99',
    ];
    const poisonedComboCaller = 'gemini_Bearer supersecret1234567890';
    const poisonedComboRoleSel = 'gemini_--password supersecret123';

    sb.registerRow({ id: routeParentId, projectId: 'proj-rule' });
    sb.registerRow({ id: tamperedParentId, projectId: 'proj-rule' });
    sb.registerRow({ id: 'child-tampered-rule', parent: tamperedParentId, projectId: 'proj-rule', agentName: 'w-tampered-rule' });
    sb.writeTranscript('child-tampered-rule', [plannerDone('Gemini 4 Neon (High) [planner]', t0 + 1000)]);
    sb.writeGatewayConfig({
      gateway: { enabled: true },
      models: {
        tiers: {
          pro: ['openai/gpt-5.4:xhigh'],
          flash: ['cloud/fast:max'],
          flashLite: ['anthropic/claude-opus-4:none'],
        },
      },
    });
    const gwRule = readGateway(sb.gatewayOpts());

    // 1. recordDecision with credential-bearing, colon-bearing, whitespace, overlong (>64), or control/Bidi route.rule strips rule before state & events persistence
    const badRules = [
      ['rule-rec-ghp', poisonedRuleGhp],
      ['rule-rec-sk', poisonedRuleSk],
      ['rule-rec-bearer', poisonedRuleBearer],
      ['rule-rec-pwd', poisonedRulePwd],
      ['rule-rec-mysql', poisonedRuleMysql],
      ['rule-rec-long-ghp', poisonedRuleLongGhp],
      ['rule-rec-long-bearer-raw', poisonedRuleLongBearerRaw],
      ['rule-rec-long-bearer-redacted', poisonedRuleLongBearerRedacted],
      ['rule-rec-bidi', poisonedRuleBidi],
      ['rule-rec-ctrl', poisonedRuleCtrl],
      ['rule-rec-colon-pwd', poisonedRuleColonPwd],
      ['rule-rec-colon-dash-pwd', poisonedRuleColonDashPwd],
      ['rule-rec-colon-dot-pwd', poisonedRuleColonDotPwd],
      ['rule-rec-colon-storepass', poisonedRuleColonStorepass],
      ['rule-rec-colon-dash-flag', poisonedRuleColonDashFlag],
      ['rule-rec-colon-pgpass', poisonedRuleColonPgpass],
    ];
    for (const [cid, badRule] of badRules) {
      const beforeRoutes = sb.routes().length;
      const rec = recordDecision(
        {
          conversationId: routeParentId,
          toolCall: { id: cid, name: 'swarm', args: { action: 'add', name: `w-${cid}`, model: 'gemini-4-neon-high' } },
        },
        {
          result: { decision: 'allow' },
          mode: 'native',
          model: 'gemini-4-neon-high',
          role: 'l2Worker',
          rule: badRule,
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, mode: 'native' }
      );
      assert.equal(rec.recorded, true, cid);
      assert.equal(rec.snapshot.rule, '', cid);
      assert.equal(sb.routes().length, beforeRoutes + 1, cid);
      assert.equal(sb.routes().at(-1).rule, 'explicit', cid);
    }

    // Legitimate ASCII routing rule names (including ._- without colons) pass safeRule intact
    for (const [cid, goodRule] of [
      ['rule-ok-autofill', 'autofill_swarm_model'],
      ['rule-ok-versioned', 'gateway_tier_v1.0'],
    ]) {
      const beforeRoutes = sb.routes().length;
      const okRec = recordDecision(
        {
          conversationId: routeParentId,
          toolCall: { id: cid, name: 'swarm', args: { action: 'add', name: `w-${cid}`, model: 'gemini-4-neon-high' } },
        },
        {
          result: { decision: 'allow' },
          mode: 'native',
          model: 'gemini-4-neon-high',
          role: 'l2Worker',
          rule: goodRule,
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, mode: 'native' }
      );
      assert.equal(okRec.recorded, true, cid);
      assert.equal(okRec.snapshot.rule, goodRule, cid);
      assert.equal(sb.routes().length, beforeRoutes + 1, cid);
      assert.equal(sb.routes().at(-1).rule, goodRule, cid);
    }

    // 1b. Gateway colon credentials (e.g. provider/1_password:MySecret99) are rejected across safeStrictModel, expectedModel, and observedModel
    for (let i = 0; i < poisonedGwColonCreds.length; i += 1) {
      const gwCred = poisonedGwColonCreds[i];
      const beforeRoutes = sb.routes().length;
      const gwCredRec = recordDecision(
        {
          conversationId: routeParentId,
          callerModel: gwCred,
          toolCall: { id: `gw-colon-cred-${i}`, name: 'swarm', args: { action: 'add', name: `w-gwc-${i}`, model: 'flash' } },
        },
        {
          result: { decision: 'allow' },
          mode: 'gateway',
          callerModel: gwCred,
          roleSelection: gwCred,
          tier: 'flash',
          finalTier: 'flash',
          expectedModel: gwCred,
          gatewayConfigVersion: gwRule.configVersion,
          role: 'l2Worker',
          rule: poisonedRuleColonPwd,
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, gateway: gwRule, callerModel: gwCred }
      );
      assert.equal(gwCredRec.recorded, true, gwCred);
      assert.equal(gwCredRec.snapshot.callerModel, '', gwCred);
      assert.equal(gwCredRec.snapshot.roleSelection, '', gwCred);
      assert.equal(gwCredRec.snapshot.expectedModel, 'cloud/fast:max', gwCred);
      assert.equal(gwCredRec.snapshot.rule, '', gwCred);
      assert.equal(sb.routes().length, beforeRoutes + 1, gwCred);
      const gwCredRoute = sb.routes().at(-1);
      assert.equal(gwCredRoute.callerModel, undefined, gwCred);
      assert.equal(gwCredRoute.roleSelection, undefined, gwCred);
      assert.equal(gwCredRoute.expectedModel, 'cloud/fast:max', gwCred);
      assert.equal(gwCredRoute.rule, 'explicit', gwCred);

      const gwCredChild = `child-gwc-obs-${i}`;
      sb.registerRow({ id: gwCredChild, parent: routeParentId, projectId: 'proj-rule', agentName: `w-gwc-${i}` });
      recordToolCompletion(
        {
          conversationId: routeParentId,
          toolCall: { id: `gw-colon-cred-${i}`, name: 'swarm' },
          result: JSON.stringify({ status: 'added', name: `w-gwc-${i}`, conversation_id: gwCredChild }),
        },
        sb.makeCtx(t0 + 500)
      );
      sb.writeTranscript(gwCredChild, [plannerDone(gwCred, t0 + 1000)]);
      const gwCredOut = verifyPending(routeParentId, sb.makeCtx(t0 + 2000));
      assert.equal(gwCredOut.length, 1, gwCred);
      assert.equal(gwCredOut[0].receiptStatus, 'unverifiable', gwCred);
      assert.equal(gwCredOut[0].unverifiableReason, 'observed_model_invalid', gwCred);
      assert.equal(gwCredOut[0].observedModel, '', gwCred);
      const gwCredReceipt = sb.receipts().at(-1);
      assert.equal(gwCredReceipt.observedModel, undefined, gwCred);
      assert.equal(gwCredReceipt.callerModel, undefined, gwCred);
      assert.equal(gwCredReceipt.roleSelection, undefined, gwCred);
      assert.equal(gwCredReceipt.rule, 'explicit', gwCred);
    }

    // 1c. Legitimate gateway IDs with colons/hyphens/dots/plus signs suffer ZERO false positives
    const legitimateGwControls = [
      { id: 'gw-ok-flash', child: 'child-gw-ok-1', worker: 'w-gw-ok-1', tier: 'flash', model: 'cloud/fast:max', caller: 'openai/gpt-5.4:xhigh', roleSel: 'cloud/model+v2:high' },
      { id: 'gw-ok-pro', child: 'child-gw-ok-2', worker: 'w-gw-ok-2', tier: 'pro', model: 'openai/gpt-5.4:xhigh', caller: 'cloud/fast:max', roleSel: 'anthropic/claude-opus-4:none' },
      { id: 'gw-ok-lite', child: 'child-gw-ok-3', worker: 'w-gw-ok-3', tier: 'flash_lite', model: 'anthropic/claude-opus-4:none', caller: 'cloud/model+v2:high', roleSel: 'cloud/fast:max' },
    ];
    for (const ctrl of legitimateGwControls) {
      sb.registerRow({ id: ctrl.child, parent: routeParentId, projectId: 'proj-rule', agentName: ctrl.worker });
      const okGwRec = recordDecision(
        {
          conversationId: routeParentId,
          callerModel: ctrl.caller,
          toolCall: { id: ctrl.id, name: 'swarm', args: { action: 'add', name: ctrl.worker, model: ctrl.tier } },
        },
        {
          result: { decision: 'allow' },
          mode: 'gateway',
          callerModel: ctrl.caller,
          roleSelection: ctrl.roleSel,
          tier: ctrl.tier,
          finalTier: ctrl.tier,
          expectedModel: ctrl.model,
          gatewayConfigVersion: gwRule.configVersion,
          role: 'l1Core',
          rule: 'gateway_tier_v1.0',
        },
        sb.makeCtx(t0),
        { finalResult: { decision: 'allow' }, gateway: gwRule, callerModel: ctrl.caller }
      );
      assert.equal(okGwRec.recorded, true, ctrl.id);
      assert.equal(okGwRec.snapshot.callerModel, ctrl.caller, ctrl.id);
      assert.equal(okGwRec.snapshot.roleSelection, ctrl.roleSel, ctrl.id);
      assert.equal(okGwRec.snapshot.expectedModel, ctrl.model, ctrl.id);
      assert.equal(okGwRec.snapshot.rule, 'gateway_tier_v1.0', ctrl.id);

      sb.writeTranscript(ctrl.child, [plannerDone(ctrl.model, t0 + 1000)]);
      recordToolCompletion(
        {
          conversationId: routeParentId,
          toolCall: { id: ctrl.id, name: 'swarm' },
          result: JSON.stringify({ status: 'added', name: ctrl.worker, conversation_id: ctrl.child }),
        },
        sb.makeCtx(t0 + 2000)
      );
      const okGwReceipt = sb.receipts().at(-1);
      assert.equal(okGwReceipt.receiptStatus, 'verified', ctrl.id);
      assert.equal(okGwReceipt.expectedModel, ctrl.model, ctrl.id);
      assert.equal(okGwReceipt.observedModel, ctrl.model, ctrl.id);
      assert.equal(okGwReceipt.callerModel, ctrl.caller, ctrl.id);
      assert.equal(okGwReceipt.roleSelection, ctrl.roleSel, ctrl.id);
      assert.equal(okGwReceipt.rule, 'gateway_tier_v1.0', ctrl.id);
    }

    // 2. Tampered disk snapshots (both valid verified path and invalid config_unconfirmed path) sanitize rule & boundary-combo fields
    markStateKey(`${hash16(tamperedParentId)}::swarmPending`, {
      items: [
        {
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          trace: 'aaaa1111bbbb2222',
          dispatchedAt: t0,
          mode: 'native',
          expectedModel: 'gemini-4-neon-high',
          callerModel: poisonedComboCaller,
          roleSelection: poisonedComboRoleSel,
          rule: poisonedRuleGhp,
          tool: 'swarm',
          action: 'add',
          name: hash16('w-tampered-rule'),
          child: hash16('child-tampered-rule'),
          completed: true,
          confirmed: true,
        },
        {
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          trace: 'cccc3333dddd4444',
          dispatchedAt: t0,
          mode: 'gateway',
          finalTier: 'pro',
          expectedModel: poisonedComboCaller,
          callerModel: poisonedComboRoleSel,
          roleSelection: poisonedComboCaller,
          rule: poisonedRuleSk,
          tool: 'swarm',
          action: 'add',
          completed: true,
          confirmed: true,
        },
        {
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          trace: 'eeee5555ffff6666',
          dispatchedAt: t0,
          mode: 'native',
          expectedModel: 'gemini-4-neon-high',
          rule: poisonedRuleBearer,
          tool: 'swarm',
          action: 'add',
          name: hash16('w-tampered-rule'),
          child: hash16('child-tampered-rule'),
          completed: true,
          confirmed: true,
        },
        {
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          trace: '1212343456567878',
          dispatchedAt: t0,
          mode: 'native',
          expectedModel: 'gemini-4-neon-high',
          rule: poisonedRulePwd,
          tool: 'swarm',
          action: 'add',
          name: hash16('w-tampered-rule'),
          child: hash16('child-tampered-rule'),
          completed: true,
          confirmed: true,
        },
        {
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          trace: '2323454567678989',
          dispatchedAt: t0,
          mode: 'native',
          expectedModel: 'gemini-4-neon-high',
          rule: poisonedRuleMysql,
          tool: 'swarm',
          action: 'add',
          name: hash16('w-tampered-rule'),
          child: hash16('child-tampered-rule'),
          completed: true,
          confirmed: true,
        },
        {
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          trace: '3434565678789a9a',
          dispatchedAt: t0,
          mode: 'native',
          expectedModel: 'gemini-4-neon-high',
          rule: poisonedRuleLongGhp,
          tool: 'swarm',
          action: 'add',
          name: hash16('w-tampered-rule'),
          child: hash16('child-tampered-rule'),
          completed: true,
          confirmed: true,
        },
        {
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          trace: '454567678989abab',
          dispatchedAt: t0,
          mode: 'native',
          expectedModel: 'gemini-4-neon-high',
          rule: poisonedRuleLongBearerRaw,
          tool: 'swarm',
          action: 'add',
          name: hash16('w-tampered-rule'),
          child: hash16('child-tampered-rule'),
          completed: true,
          confirmed: true,
        },
        {
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          trace: '565678789a9abcbc',
          dispatchedAt: t0,
          mode: 'native',
          expectedModel: 'gemini-4-neon-high',
          rule: poisonedRuleLongBearerRedacted,
          tool: 'swarm',
          action: 'add',
          name: hash16('w-tampered-rule'),
          child: hash16('child-tampered-rule'),
          completed: true,
          confirmed: true,
        },
        {
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          trace: '67678989ababcdc0',
          dispatchedAt: t0,
          mode: 'native',
          expectedModel: 'gemini-4-neon-high',
          rule: poisonedRuleBidi,
          tool: 'swarm',
          action: 'add',
          name: hash16('w-tampered-rule'),
          child: hash16('child-tampered-rule'),
          completed: true,
          confirmed: true,
        },
        {
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          trace: '78789a9abcbcdede',
          dispatchedAt: t0,
          mode: 'native',
          expectedModel: 'gemini-4-neon-high',
          rule: poisonedRuleCtrl,
          tool: 'swarm',
          action: 'add',
          name: hash16('w-tampered-rule'),
          child: hash16('child-tampered-rule'),
          completed: true,
          confirmed: true,
        },
        {
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          trace: '8989ababcdcd0101',
          dispatchedAt: t0,
          mode: 'native',
          expectedModel: 'gemini-4-neon-high',
          rule: poisonedRuleColonPwd,
          tool: 'swarm',
          action: 'add',
          name: hash16('w-tampered-rule'),
          child: hash16('child-tampered-rule'),
          completed: true,
          confirmed: true,
        },
        {
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          trace: '9a9abcbcdede0202',
          dispatchedAt: t0,
          mode: 'native',
          expectedModel: 'gemini-4-neon-high',
          rule: poisonedRuleColonStorepass,
          tool: 'swarm',
          action: 'add',
          name: hash16('w-tampered-rule'),
          child: hash16('child-tampered-rule'),
          completed: true,
          confirmed: true,
        },
        {
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          trace: 'ababcdcdefef0303',
          dispatchedAt: t0,
          mode: 'native',
          expectedModel: 'gemini-4-neon-high',
          rule: poisonedRuleColonPgpass,
          tool: 'swarm',
          action: 'add',
          name: hash16('w-tampered-rule'),
          child: hash16('child-tampered-rule'),
          completed: true,
          confirmed: true,
        },
        {
          schemaVersion: SNAPSHOT_SCHEMA_VERSION,
          trace: 'bcbcdedefafa0404',
          dispatchedAt: t0,
          mode: 'gateway',
          finalTier: 'pro',
          expectedModel: 'provider/1_password:MySecret99',
          callerModel: 'provider/1_password:MySecret99',
          roleSelection: 'provider/rule_-storepass:MySecret99',
          rule: poisonedRuleColonPwd,
          tool: 'swarm',
          action: 'add',
          completed: true,
          confirmed: true,
        },
      ],
    }, { dataDir: sb.dataDir, now: t0 + 1000 });

    const beforeTamperedReceipts = sb.receipts().length;
    const out = verifyPending(tamperedParentId, sb.makeCtx(t0 + 2000));
    assert.equal(out.length, 14);
    assert.equal(out[0].receiptStatus, 'verified');
    assert.equal(out[0].observedModel, 'gemini-4-neon-high');
    assert.equal(out[1].receiptStatus, 'unverifiable');
    assert.equal(out[1].unverifiableReason, 'config_unconfirmed');
    assert.equal(out[1].expectedModel, '');
    for (let idx = 2; idx < 13; idx += 1) {
      assert.equal(out[idx].receiptStatus, 'verified', `tampered rule idx=${idx}`);
      assert.equal(out[idx].observedModel, 'gemini-4-neon-high', `tampered rule idx=${idx}`);
    }
    assert.equal(out[13].receiptStatus, 'unverifiable');
    assert.equal(out[13].unverifiableReason, 'config_unconfirmed');
    assert.equal(out[13].expectedModel, '');

    const tamperedReceipts = sb.receipts().slice(beforeTamperedReceipts);
    assert.equal(tamperedReceipts.length, 14);
    for (const ev of tamperedReceipts) {
      assert.equal(ev.rule, 'explicit');
      assert.equal(ev.callerModel, undefined);
      assert.equal(ev.roleSelection, undefined);
    }

    const eventsRaw = readFileSync(join(sb.dataDir, 'events.jsonl'), 'utf8');
    const stateDir = join(sb.dataDir, 'state');
    const stateFiles = readdirSync(stateDir).filter((f) => f.endsWith('.json'));
    assert.ok(eventsRaw.length > 0);
    assert.ok(stateFiles.length > 0);
    const stateContents = stateFiles
      .map((f) => readFileSync(join(stateDir, f), 'utf8'))
      .join('\n');
    const allDiskLower = `${eventsRaw}\n${stateContents}`.toLowerCase();

    for (const forbidden of [
      poisonedRuleGhp,
      '1234567890abcdef123456',
      poisonedRuleSk,
      'sk-ant-secret1234567890abcdef',
      poisonedRuleBearer,
      poisonedRulePwd,
      poisonedRuleMysql,
      'pmysecret99',
      'mysecret99',
      poisonedRuleLongGhp,
      poisonedRuleLongBearerRaw,
      poisonedRuleLongBearerRedacted,
      'r'.repeat(65),
      '[已脱敏:令牌]',
      'bidi_inject',
      'ctrl_inject',
      poisonedRuleColonPwd,
      poisonedRuleColonDashPwd,
      poisonedRuleColonDotPwd,
      poisonedRuleColonStorepass,
      poisonedRuleColonDashFlag,
      poisonedRuleColonPgpass,
      'storepass',
      'db.host:5432',
      'password:12345',
      ...poisonedGwColonCreds,
      poisonedComboCaller,
      'gemini-bearer-supersecret1234567890',
      'supersecret1234567890',
      poisonedComboRoleSel,
      'gemini---password-supersecret123',
      'supersecret123',
    ]) {
      assert.equal(allDiskLower.includes(forbidden.toLowerCase()), false, `must not persist: ${forbidden}`);
    }
  });

  test('proves gateway verified SwarmReceipt NEVER grants M3 Gemini review eligibility (dragon-review.mjs) nor external executor rights (dragon-proof.mjs)', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'dr-gw-m3-iso-'));
    t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

    const f = reviewFixture({
      workspaceRoot: join(root, 'repo'),
      appDataDir: join(root, 'host'),
      dataDir: join(root, 'data'),
    });
    const { conversationId, workspace, appDataDir, dataDir, file, now } = f;

    // 1. Trigger a real dual M3 daily review
    const report = await f.review({ reviewer: 'dual' });
    assert.equal(report.status, 'pending');

    // Set up host DB & parent transcript with the review CLI receipt
    const dbFile = join(appDataDir, 'conversation_summaries.db');
    const dirOf = (id) => join(appDataDir, 'brain', id, '.system_generated');
    const descriptorsDir = join(dirOf(conversationId), 'subagents');
    mkdirSync(descriptorsDir, { recursive: true });
    mkdirSync(join(dirOf(conversationId), 'logs'), { recursive: true });

    const register = (id) => {
      const db = new DatabaseSync(dbFile);
      try {
        db.exec(
          'CREATE TABLE IF NOT EXISTS conversation_summaries (' +
          'conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, project_id TEXT, ' +
          'agent_name TEXT, status TEXT, workspace_uris TEXT)'
        );
        db.prepare(
          "INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, 'm3-proj', '', 'CASCADE_RUN_STATUS_IDLE', ?)"
        ).run(id, id === conversationId ? '' : conversationId, pathToFileURL(workspace).href);
      } finally {
        db.close();
      }
      mkdirSync(join(dirOf(id), 'logs'), { recursive: true });
    };
    register(conversationId);

    for (const entry of f.entries(report, 'dual')) {
      appendFileSync(join(dirOf(conversationId), 'logs', 'transcript_full.jsonl'), JSON.stringify(entry) + '\n');
    }

    // 2. Spawn TWO gateway M3 Review subagents (one using 'google/gemini-3-pro:high', one using 'cloud/fast:max')
    //    Both complete all reads, send valid M3 approve messages, AND earn SwarmReceipt = verified!
    const gwModels = [
      { subId: 'gw-m3-gemini-like', callId: 'call-m3-1', modelId: 'google/gemini-3-pro:high' },
      { subId: 'gw-m3-generic', callId: 'call-m3-2', modelId: 'cloud/fast:max' },
    ];
    let stepTime = now + 100;
    const appendEntry = (id, entry) => {
      stepTime += 10;
      appendFileSync(
        join(dirOf(id), 'logs', 'transcript_full.jsonl'),
        JSON.stringify({ ...entry, created_at: new Date(stepTime).toISOString() }) + '\n'
      );
      return stepTime;
    };

    for (const item of gwModels) {
      register(item.subId);
      writeFileSync(
        join(descriptorsDir, `${item.subId}.json`),
        JSON.stringify({ conversationId: item.subId, subagentDescriptor: { role: 'M3 Review', typeName: 'research' } })
      );

      const dispatchAt = stepTime + 5;
      recordDecision(
        {
          conversationId,
          toolCall: {
            id: item.callId,
            name: 'invoke_subagent',
            args: { Role: 'M3 Review', TypeName: 'research', Model: 'pro', Prompt: report.geminiPrompt },
          },
        },
        {
          result: { decision: 'allow' },
          mode: 'gateway',
          tier: 'pro',
          finalTier: 'pro',
          expectedModel: item.modelId,
          gatewayConfigVersion: '1122334455667788',
          role: 'codeReviewer',
          rule: 'explicit',
        },
        { dataDir, appDataDir, now: dispatchAt },
        { finalResult: { decision: 'allow' } }
      );

      appendEntry(conversationId, {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'google/gemini-3-pro:high',
        tool_calls: [{ id: item.callId, name: 'invoke_subagent', args: { Role: 'M3 Review', TypeName: 'research', Model: 'pro', Prompt: report.geminiPrompt } }],
      });
      appendEntry(conversationId, {
        type: 'GENERIC',
        status: 'DONE',
        content: JSON.stringify({ conversationId: item.subId }),
      });

      // Gateway subagent performs complete read_file + sends valid M3 approve verdict
      appendEntry(item.subId, {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: item.modelId,
        tool_calls: [{ name: 'read_file', args: { Path: file } }],
      });
      appendEntry(item.subId, {
        type: 'GENERIC',
        status: 'DONE',
        content: 'Showing lines 1-1 of 1\n1: export const value = 2;',
      });
      appendEntry(item.subId, {
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: item.modelId,
        tool_calls: [{ name: 'send_message', args: { Recipient: conversationId, Message: `M3 ${report.candidateDigest} approve\n已核验当前版本全部变更及其边界条件。` } }],
      });
      appendEntry(item.subId, {
        type: 'GENERIC',
        status: 'DONE',
        content: 'Sent.',
      });

      recordToolCompletion(
        {
          conversationId,
          toolCall: { id: item.callId, name: 'invoke_subagent' },
          result: JSON.stringify({ conversationId: item.subId }),
        },
        { dataDir, appDataDir, now: stepTime + 50 }
      );
    }

    // Confirm BOTH gateway SwarmReceipts are genuinely verified on disk
    const gwReceipts = readEventWindow({ dataDir }).events.filter((e) => e.event === 'SwarmReceipt');
    assert.equal(gwReceipts.length, 2);
    assert.deepEqual(gwReceipts.map((r) => r.receiptStatus), ['verified', 'verified']);
    assert.deepEqual(gwReceipts.map((r) => r.observedModel), ['google/gemini-3-pro:high', 'cloud/fast:max']);

    // 3. M3 Gemini review eligibility MUST STILL BE REJECTED by dragon-review.mjs!
    const [task] = dailyReviewTasks(f);
    const reports = dailyReviewReports({ ...f, ...task, receipts: dailyReviewReceipts(f) });
    assert.deepEqual(reports.map((r) => r.provider), ['gpt']);
    const statusCheck = await f.review({ statusOnly: true });
    assert.deepEqual(statusCheck.reviewStatus, { gemini: 'pending', gpt: 'passed' });
    assert.notEqual(statusCheck.overallStatus, 'approved');

    // 4. External executor (catdragon) rights MUST REMAIN COMPLETELY ISOLATED in dragon-proof.mjs!
    const fakeAttemptId = 'att-gateway-spoof-1';
    const slice = {
      id: 'S-ext',
      title: 'External slice',
      owner: 'codex-1',
      executor: 'catdragon',
      writeScopes: [file],
      inputs: [],
      resources: [],
      verifyCmd: 'node --version',
    };
    const attempt = {
      attemptId: fakeAttemptId,
      phaseId: 'P1',
      sliceId: slice.id,
      plannedOwner: slice.owner,
      executor: 'catdragon',
      mode: 'implement',
      status: 'handed_back',
      approvalHash: 'a'.repeat(64),
      rootConversationId: conversationId,
      generation: 1,
      requestedAt: now,
      writeScopes: slice.writeScopes,
      inputs: slice.inputs,
      resources: slice.resources,
      deliveryRef: 'b'.repeat(64),
      runId: 'run-spoof',
      model: 'google/gemini-3-pro:high',
    };
    const bp = {
      id: 'bp-iso',
      workspaceRoot: workspace,
      createdAt: now - 1000,
      approvalHash: attempt.approvalHash,
      activeConversationId: conversationId,
      goal: 'Isolate external executor',
      runtime: { generation: 1, previousRoots: [], attempts: [attempt] },
      phases: [{ id: 'P1', title: 'Phase 1', stages: { build: { waves: [{ slices: [slice] }] }, review: { invariants: [] } } }],
    };

    assert.equal(hasBinding(dataDir, fakeAttemptId), false);
    assert.throws(() => approvedPlan(bp, dataDir));
    assert.throws(() => checkReservation(bp, slice, attempt, dataDir));
    assert.throws(() => dragonAuthors(bp, bp.phases[0], [slice], { dataDir, match: () => true }));
  });

  test('preserves 3-arg native recordDecision/recordToolCompletion/verifyPending compatibility and double-envelope CLI receipts', (t) => {
    const sb = createReceiptSandbox(t);
    const parentId = 'parent-native-compat';
    const t0 = Math.floor(1_760_000_600_000 / 1000) * 1000;

    sb.registerRow({ id: parentId, projectId: 'proj-nat' });
    sb.registerRow({ id: 'nat-member', parent: parentId, projectId: 'proj-nat', agentName: 'monitor' });
    sb.writeTranscript('nat-member', [plannerDone('gemini-4-hydrogen-low', t0)]);

    const call = {
      id: 'nat-call-1',
      name: 'swarm',
      args: { action: 'add', name: 'monitor', model: 'gemini-4-neon-high', brief: 'NATIVE_PRIVATE_BRIEF' },
    };
    const nativeRoute = {
      result: { decision: 'allow', overwrite: { model: 'gemini-4-hydrogen-low' } },
      role: 'monitor',
      rule: 'enforce_monitor_model',
      model: 'gemini-4-hydrogen-low',
    };

    const rec = recordDecision({ conversationId: parentId, toolCall: call }, nativeRoute, sb.makeCtx(t0 + 250));
    assert.equal(rec.recorded, true);
    assert.equal(rec.mode, 'native');

    // Older CLI omits result from PostToolUse; double-header hook-rewrite envelope in parent transcript confirms creation
    recordToolCompletion({ conversationId: parentId, toolCall: call }, sb.makeCtx(t0 + 300));
    const header = `Created At: ${new Date(t0).toISOString()}\nCompleted At: ${new Date(t0).toISOString()}\n`;
    const body = { status: 'added', name: 'monitor', model: 'gemini-4-hydrogen-low', conversation_id: 'nat-member' };
    sb.writeTranscript(parentId, [
      { type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon-high', created_at: new Date(t0).toISOString(), tool_calls: [call] },
      {
        type: 'GENERIC',
        status: 'DONE',
        content: `${header}A pre-tool hook changed the arguments of this tool call before it ran. Changed: model.\n\n${header}${JSON.stringify(body)}`,
      },
    ]);

    const out = verifyPending(parentId, sb.makeCtx(t0 + 500));
    assert.equal(out.length, 1);
    assert.equal(out[0].receiptStatus, 'verified');
    const ev = sb.receipts().at(-1);
    assert.equal(ev.action, 'verified');
    assert.equal(ev.mode, 'native');
    assert.deepEqual([ev.requestedModel, ev.routedModel, ev.actualModel], ['gemini-4-neon-high', 'gemini-4-hydrogen-low', 'gemini-4-hydrogen-low']);
    assert.equal(readFileSync(join(sb.dataDir, 'events.jsonl'), 'utf8').includes('NATIVE_PRIVATE_BRIEF'), false);
  });
});
