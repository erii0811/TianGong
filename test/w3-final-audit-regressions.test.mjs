import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { createSessionInputTracker } from '../src/dsh/guards/session-input.mjs';
import { evaluatePreExecuteGuard } from '../src/dsh/guards/safety-guard.mjs';
import { installCommandRetryHints } from '../src/dsh/guards/command-retry.mjs';
import { listRootMemories } from '../src/dsh/memory/markdown-repo.mjs';
import { readLegacyMemories } from '../src/dsh/memory/legacy-source.mjs';
import { installMemoryReminders } from '../src/dsh/memory/reminders.mjs';
import { createProbeHandler } from '../src/dsh/rpc/probe-rpc.mjs';
import { registerTiangongRpc } from '../src/dsh/rpc/carrier.mjs';
import { createUsageAggregator } from '../src/dsh/usage/aggregator.mjs';
import { createBalanceService } from '../src/dsh/usage/balance.mjs';
import { createDevServerSupervisor } from '../src/dsh/dev-servers/supervisor.mjs';
import { DEV_SERVER_ERROR_CODES, createDevServerError } from '../src/dsh/dev-servers/config.mjs';
import { installDefaultMemoryRuntime } from '../src/dsh/host/index.mjs';
import { TIANGONG_STYLES_CSS } from '../src/dsh/client/styles.js';
import { PACKAGE_NAME, createDefaultSettings } from '../src/dsh/shared/constants.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

function makeFakeGhpToken() {
  return ['ghp', '_', '9a8b7c6d5e4f3g2h1j0k1l2m3n4o5p6q7r8s'].join('');
}

async function withTempDir(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('Final L1 Audit Cross-Wave Regression Suite', () => {
  it('[C1] sessionInputTracker ignores non-user notice messages so reminders cannot erase or forge safety guard bypasses', () => {
    const handlers = new Map();
    const ctx = {
      on(event, fn) {
        handlers.set(event, fn);
        return () => handlers.delete(event);
      },
    };
    const tracker = createSessionInputTracker(ctx);
    const emit = handlers.get('session/event');
    assert.equal(typeof emit, 'function');

    const session = { id: 'sess-c1' };
    // (a) Real user sends #allow-danger; subsequent plugin notice must NOT erase it
    emit(session, {
      type: 'user/message',
      data: {
        turn: 1,
        source: { kind: 'user' },
        content: 'clean dist #allow-danger',
      },
    });
    emit(session, {
      type: 'user/message',
      data: {
        turn: 1,
        source: { kind: 'plugin:tiangong-dsh', form: 'notice' },
        content: '【天工余额提醒】余额低于阈值',
      },
    });
    assert.equal(tracker.getLatestUserInput(session), 'clean dist #allow-danger');
    const allowed = evaluatePreExecuteGuard(
      { session, sessionId: 'sess-c1', name: 'bash', arguments: { command: 'rm -rf dist' } },
      { settings: createDefaultSettings(), sessionInputTracker: tracker },
    );
    assert.equal(allowed.kind, 'allow');

    // (b) Real user does NOT authorize bypass; plugin notice mentioning #allow-danger must NOT grant bypass
    emit(session, {
      type: 'user/message',
      data: {
        turn: 2,
        source: { kind: 'user' },
        content: 'check build output',
      },
    });
    emit(session, {
      type: 'user/message',
      data: {
        turn: 2,
        source: { kind: 'plugin:tiangong-dsh', form: 'notice' },
        content: '提示：如需单轮放行请附 #allow-danger 或 #skip-review',
      },
    });
    assert.equal(tracker.getLatestUserInput(session), 'check build output');
    const blocked = evaluatePreExecuteGuard(
      { session, sessionId: 'sess-c1', name: 'bash', arguments: { command: 'rm -rf dist' } },
      { settings: createDefaultSettings(), sessionInputTracker: tracker },
    );
    assert.equal(blocked.kind, 'deny');
    tracker.dispose();
  });

  it('[C2] markdown-repo and legacy-source preserve Bidi cut points before redacting disk memory fields', async () => {
    await withTempDir('tg-final-c2-', async (dir) => {
      const token = makeFakeGhpToken();
      const poisonedMd = [
        '---',
        'id: 7',
        'type: lesson',
        `title: prefix\u202E${token}`,
        `description: desc\u202E${token}`,
        `why: why\u202E${token}`,
        `howToApply: apply\u202E${token}`,
        `source: src\u202E${token}`,
        '---',
        '',
        `body\u202E${token}`,
        '',
      ].join('\n');

      // Native markdown-repo read path
      const nativeRoot = join(dir, 'native-mem');
      mkdirSync(nativeRoot, { recursive: true });
      writeFileSync(join(nativeRoot, '007-poison.md'), poisonedMd, 'utf8');
      const nativeItems = listRootMemories(nativeRoot, 'project');
      assert.equal(nativeItems.length, 1);
      for (const field of ['title', 'description', 'body', 'why', 'howToApply', 'origin']) {
        assert.equal(nativeItems[0][field].includes(token), false, `Native ${field} must not leak Bidi-glued token`);
      }

      // Read-only legacy-source read path
      const legacyHome = join(dir, 'legacy-home');
      const legacyGlobal = join(legacyHome, 'memory', 'global');
      mkdirSync(legacyGlobal, { recursive: true });
      writeFileSync(join(legacyGlobal, '007-poison.md'), poisonedMd, 'utf8');
      const legacyItems = readLegacyMemories({ legacyPath: legacyHome, workspaceRoot: dir });
      assert.equal(legacyItems.length, 1);
      for (const field of ['title', 'description', 'body', 'why', 'howToApply', 'origin']) {
        assert.equal(legacyItems[0][field].includes(token), false, `Legacy ${field} must not leak Bidi-glued token`);
      }
    });
  });

  it('[M1] & [m3] probe-rpc, usage aggregator, and carrier redact Bidi-glued credentials in echoes, queries, and error messages', async () => {
    const token = makeFakeGhpToken();
    const probeHandler = createProbeHandler({});

    const pingRes = await probeHandler('probe.ping', { echo: `prefix\u202E${token}` });
    assert.equal(pingRes.ok, true);
    assert.equal(pingRes.value.echo.includes(token), false, 'probe.ping must redact Bidi-glued credential');

    const unknownRes = await probeHandler(`bad\u202E${token}`, {});
    assert.equal(unknownRes.ok, false);
    assert.equal(unknownRes.error.message.includes(token), false, 'probe unknown method error message must redact credential');
    assert.equal(unknownRes.error.details.method.includes(token), false, 'probe unknown method details must redact credential');

    // Carrier catch error redaction
    let registeredRoute = null;
    const mockCtx = {
      connection: {
        fetch: {
          register(route) {
            registeredRoute = route;
            return () => { registeredRoute = null; };
          },
        },
      },
    };
    const stopCarrier = registerTiangongRpc(mockCtx, '/test-c-err', async () => {
      throw new Error(`boom prefix\u202E${token}`);
    });
    const res = await registeredRoute.fetch(new Request('http://127.0.0.1:9999/api/tiangong-dsh/test-c-err', {
      method: 'POST',
      headers: { host: '127.0.0.1:9999', 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: 'r-1',
        method: 'tiangong-dsh/test-c-err',
        payload: { method: `op\u202E${token}`, payload: {} },
      }),
    }));
    const body = await res.json();
    assert.equal(body.result.ok, false);
    assert.equal(body.result.error.message.includes(token), false, 'carrier catch error message must redact Bidi-glued credential');
    stopCarrier();

    // Usage aggregator overview query/model redaction
    await withTempDir('tg-final-m1-', async (dir) => {
      const aggregator = createUsageAggregator({
        store: {
          getSettings: () => createDefaultSettings(),
          getUsageSummary: async () => null,
          putUsageSummary: async () => {},
        },
        dshHome: dir,
      });
      const overview = await aggregator.getOverview({
        range: '7d',
        query: `q\u202E${token}`,
        model: `m\u202E${token}`,
      });
      assert.equal(overview.query.includes(token), false, 'usage.overview echoed query must redact Bidi-glued credential');
      assert.equal(overview.model.includes(token), false, 'usage.overview echoed model must redact Bidi-glued credential');
      aggregator.dispose();
    });
  });

  it('[M2] installDefaultMemoryRuntime sets disposed=true on mid-init throw so delayed ctx.inject callbacks never register leaked tools', () => {
    const delayedCallbacks = [];
    const registeredTools = new Set();
    const registeredRoutes = new Set();

    const failingCtx = {
      connection: {
        fetch: {
          register(route) {
            if (route.path === '/api/tiangong-dsh/usage') {
              throw new Error('simulated mid-init usage route failure');
            }
            registeredRoutes.add(route.path);
            return () => registeredRoutes.delete(route.path);
          },
        },
      },
      inject(deps, cb) {
        delayedCallbacks.push({ deps, cb });
        return () => {};
      },
      on() {
        return () => {};
      },
    };

    assert.throws(
      () => installDefaultMemoryRuntime(failingCtx, { memoryOnly: true }),
      /simulated mid-init usage route failure/,
    );
    assert.equal(registeredRoutes.size, 0, 'Sync rollback must unregister all previously mounted routes');

    // Fire delayed inject callbacks AFTER mid-init failure — must be no-op because disposed === true
    const lateToolsCtx = {
      tools: {
        register(def) {
          registeredTools.add(def.name);
          return () => registeredTools.delete(def.name);
        },
      },
      get: (k) => (k === 'tools' ? lateToolsCtx.tools : undefined),
    };
    for (const item of delayedCallbacks) {
      if (item.deps.includes('tools')) {
        item.cb(lateToolsCtx);
      }
    }
    assert.equal(registeredTools.size, 0, 'Delayed inject callback after mid-init failure must not register tools');
  });

  it('[M3] reminders hooks fail-open and still invoke downstream next() even when sessionInputTracker throws', async () => {
    const hooks = new Map();
    const ctx = {
      on(name, fn) {
        hooks.set(name, fn);
        return () => hooks.delete(name);
      },
    };
    const throwingTracker = {
      recordWriteToolInTurn() { throw new Error('tracker boom'); },
      getCurrentTurn() { throw new Error('tracker boom'); },
      getLatestUserInput() { throw new Error('tracker boom'); },
      recordUserInput() { throw new Error('tracker boom'); },
    };
    const stop = installMemoryReminders(ctx, {
      store: { getSettings: () => createDefaultSettings() },
      memoryService: { listActiveForDelivery: async () => [] },
      sessionInputTracker: throwingTracker,
    });

    let postNextCalled = false;
    const postRes = await hooks.get('tools/post-execute')(
      { sessionId: 's-m3', name: 'edit_file', arguments: { path: 'a.js' } },
      { content: 'ok' },
      async () => {
        postNextCalled = true;
        return { content: 'downstream-ok', additionalContexts: [{ role: 'user', content: 'from-downstream' }] };
      },
    );
    assert.equal(postNextCalled, true, 'tools/post-execute must still invoke downstream next() on tracker failure');
    assert.equal(postRes.content, 'downstream-ok');
    assert.equal(postRes.additionalContexts.length, 1);

    const preDecision = {
      kind: 'continue',
      messages: [{ role: 'user', source: { kind: 'user' }, content: 'hello' }],
    };
    const preRes = await hooks.get('agent/pre-step')(
      { sessionId: 's-m3' },
      async () => preDecision,
    );
    assert.equal(preRes, preDecision, 'agent/pre-step must fail-open and return original decision on tracker failure');
    stop();
  });

  it('[Review M-1] supervisor.start cleans up spawned child and exits starting state on non-abort probe errors', async () => {
    await withTempDir('tg-rev-m1-', async (dir) => {
      const ws = join(dir, 'ws');
      mkdirSync(ws, { recursive: true });
      const pidFile = join(ws, 'probe-err.pid');
      const scriptFile = join(ws, 'hold.mjs');
      writeFileSync(
        scriptFile,
        `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');\nsetInterval(() => {}, 10000);\n`,
        'utf8',
      );
      const supervisor = createDevServerSupervisor({
        async waitForServerReady() {
          // Wait briefly so child writes its PID before probe throws DNS SSRF error
          await new Promise((r) => setTimeout(r, 150));
          throw createDevServerError(DEV_SERVER_ERROR_CODES.INVALID_URL, 'Resolved host is not loopback');
        },
      });
      try {
        await supervisor.configure(ws, {
          server: { id: 'ssrf-probe', command: process.execPath, args: [scriptFile], port: 39123 },
        });
        await assert.rejects(
          () => supervisor.start(ws, 'ssrf-probe', { env: { TEMP_KEY: 'v1' }, timeoutMs: 3000 }),
          (err) => err?.code === DEV_SERVER_ERROR_CODES.INVALID_URL,
        );
        const childPid = Number(readFileSync(pidFile, 'utf8').trim());
        assert.ok(Number.isInteger(childPid) && childPid > 0);
        await new Promise((r) => setTimeout(r, 120));
        let alive = true;
        try { process.kill(childPid, 0); } catch { alive = false; }
        assert.equal(alive, false, 'Child process must be terminated on non-abort probe failure');
        const list = await supervisor.list(ws);
        const entry = list.servers.find((s) => s.id === 'ssrf-probe');
        assert.equal(entry.status, 'error');
        assert.equal(entry.pid, null);
      } finally {
        await supervisor.dispose();
      }
    });
  });

  it('[Review m-1] command-retry clears repeatTracker on same-turn success so a different command failing once does not false-trigger', async () => {
    const hooks = new Map();
    const ctx = {
      on(event, fn) {
        hooks.set(event, fn);
        return () => hooks.delete(event);
      },
    };
    const tracker = createSessionInputTracker(ctx);
    const stopRetry = installCommandRetryHints(ctx, {
      store: { getSettings: () => createDefaultSettings() },
      sessionInputTracker: tracker,
    });
    const session = { id: 'sess-retry-m1' };
    hooks.get('session/event')(session, { type: 'turn/start', data: { turn: 1 } });
    const postExec = hooks.get('tools/post-execute');

    const r1 = await postExec(
      { session, sessionId: 'sess-retry-m1', name: 'bash', arguments: { command: 'node a.mjs' } },
      { isError: true, content: 'Error: ENOENT: no such file or directory, open a.mjs' },
      async () => ({ isError: true }),
    );
    assert.equal(r1.additionalContexts, undefined, '1st failure should not trigger repeated notice');

    // Same-turn success must reset repeatTracker
    await postExec(
      { session, sessionId: 'sess-retry-m1', name: 'bash', arguments: { command: 'node ok.mjs' } },
      { isError: false, content: 'OK' },
      async () => ({ isError: false }),
    );

    // Same-turn 1st failure of different command must NOT trigger repeated notice
    const r3 = await postExec(
      { session, sessionId: 'sess-retry-m1', name: 'bash', arguments: { command: 'node b.mjs' } },
      { isError: true, content: 'Error: ENOENT: no such file or directory, open b.mjs' },
      async () => ({ isError: true }),
    );
    assert.equal(r3.additionalContexts, undefined, 'First failure after same-turn success must not trigger repeated notice');

    // Second consecutive failure of node b.mjs SHOULD trigger repeated notice
    const r4 = await postExec(
      { session, sessionId: 'sess-retry-m1', name: 'bash', arguments: { command: 'node b.mjs' } },
      { isError: true, content: 'Error: ENOENT: no such file or directory, open b.mjs' },
      async () => ({ isError: true }),
    );
    assert.equal(Array.isArray(r4.additionalContexts) && r4.additionalContexts.length === 1, true);

    stopRetry();
    tracker.dispose();
  });

  it('[Review m-2] non-text user/message clears latestInput so #allow-danger cannot leak across turns', () => {
    const handlers = new Map();
    const ctx = {
      on(event, fn) {
        handlers.set(event, fn);
        return () => handlers.delete(event);
      },
    };
    const tracker = createSessionInputTracker(ctx);
    const emit = handlers.get('session/event');
    const session = { id: 'sess-img-turn' };

    emit(session, {
      type: 'user/message',
      data: { turn: 1, source: { kind: 'user' }, content: 'clean dist #allow-danger' },
    });
    assert.equal(tracker.getFirstUserInput(session), 'clean dist #allow-danger');
    assert.equal(
      evaluatePreExecuteGuard(
        { session, sessionId: 'sess-img-turn', name: 'bash', arguments: { command: 'rm -rf dist' } },
        { settings: createDefaultSettings(), sessionInputTracker: tracker },
      ).kind,
      'allow',
    );

    // Turn 2: image-only real user message (empty text) must clear latestInput but keep firstInput
    emit(session, {
      type: 'user/message',
      data: { turn: 2, source: { kind: 'user' }, content: [{ type: 'image', url: 'data:image/png;base64,AAA' }] },
    });
    assert.equal(tracker.getLatestUserInput(session), '');
    assert.equal(tracker.getFirstUserInput(session), 'clean dist #allow-danger');
    assert.equal(
      evaluatePreExecuteGuard(
        { session, sessionId: 'sess-img-turn', name: 'bash', arguments: { command: 'rm -rf dist' } },
        { settings: createDefaultSettings(), sessionInputTracker: tracker },
      ).kind,
      'deny',
      'Image-only turn must not inherit previous turn #allow-danger bypass',
    );

    // Turn 3 -> Turn 4: whitespace-only text + image block must also clear latestInput
    emit(session, {
      type: 'user/message',
      data: { turn: 3, source: { kind: 'user' }, content: 'commit now #skip-review' },
    });
    emit(session, {
      type: 'user/message',
      data: { turn: 4, source: { kind: 'user' }, content: [{ type: 'text', text: '  \n\t ' }, { type: 'image', url: 'data:image/png;base64,BBB' }] },
    });
    assert.equal(tracker.getLatestUserInput(session), '');
    assert.equal(tracker.getCurrentTurn(session), 4);
    assert.equal(
      evaluatePreExecuteGuard(
        { session, sessionId: 'sess-img-turn', name: 'bash', arguments: { command: 'git commit -m "test"' } },
        { settings: createDefaultSettings(), sessionInputTracker: tracker, activity: { files: 3, changedLines: 8 } },
      ).kind,
      'ask',
      'Whitespace-only turn must clear previous turn #skip-review bypass',
    );
    tracker.dispose();
  });

  it('[Review m-3] createBalanceService deduplicates concurrent calls and blocks stale fetches from overwriting newer cache or post-clearCache state', async () => {
    let callCount = 0;
    const resolvers = [];
    const ctx = {
      get(key) {
        if (key !== 'deepseekAccount') return undefined;
        return {
          getBalance() {
            callCount += 1;
            return new Promise((resolveFn) => {
              resolvers.push(resolveFn);
            });
          },
        };
      },
    };
    const svc = createBalanceService(ctx, { store: { getSettings: () => createDefaultSettings() }, ttlMs: 60_000 });

    // 1. Concurrent non-forced calls deduplicate into a single upstream call
    const p1 = svc.getBalance({ nowMs: 1000 });
    const p2 = svc.getBalance({ nowMs: 1000 });
    assert.equal(callCount, 1, 'Concurrent non-forced balance calls must share one in-flight request');

    // 2. Concurrent forceRefresh arrives later (nowMs: 2000) and resolves first with newer balance 50
    const pForce = svc.getBalance({ forceRefresh: true, nowMs: 2000 });
    assert.equal(callCount, 2);
    resolvers[1]({ balance_infos: [{ currency: 'CNY', total_balance: '50.00' }] });
    const resForce = await pForce;
    assert.equal(resForce.wallets[0].totalBalance, 50);

    // Earlier slower request resolves later with stale balance 10 — must NOT overwrite cache
    resolvers[0]({ balance_infos: [{ currency: 'CNY', total_balance: '10.00' }] });
    await Promise.all([p1, p2]);

    const cached = await svc.getBalance({ nowMs: 2500 });
    assert.equal(cached.wallets[0].totalBalance, 50, 'Slower older response must not overwrite newer cache');
    assert.equal(cached.fetchedAt, 2000);

    // 3. clearCache() during an in-flight fetch must prevent stale write-back
    svc.clearCache();
    const pStaleAfterClear = svc.getBalance({ nowMs: 3000 });
    assert.equal(callCount, 3);
    svc.clearCache();
    resolvers[2]({ balance_infos: [{ currency: 'CNY', total_balance: '5.00' }] });
    await pStaleAfterClear;

    const pFresh = svc.getBalance({ nowMs: 3100 });
    assert.equal(callCount, 4, 'Cache must remain empty after clearCache() during in-flight fetch');
    resolvers[3]({ balance_infos: [{ currency: 'CNY', total_balance: '88.00' }] });
    const fresh = await pFresh;
    assert.equal(fresh.wallets[0].totalBalance, 88);

    // 4. forceRefresh failing (signed_out) must bump epoch so earlier in-flight slow request cannot repopulate cache
    svc.clearCache();
    const pSlowBeforeLogout = svc.getBalance({ nowMs: 4000 });
    const pLogoutForce = svc.getBalance({ forceRefresh: true, nowMs: 4100 });
    assert.equal(callCount, 6);
    resolvers[5](null); // signed_out
    const logoutRes = await pLogoutForce;
    assert.equal(logoutRes.available, false);
    assert.equal(logoutRes.reason, 'signed_out');
    resolvers[4]({ balance_infos: [{ currency: 'CNY', total_balance: '99.00' }] });
    await pSlowBeforeLogout;

    const pAfterLogout = svc.getBalance({ nowMs: 4200 });
    assert.equal(callCount, 7, 'Slow pre-logout fetch must not repopulate cache after forceRefresh signed_out');
    resolvers[6](null);
    const afterLogoutRes = await pAfterLogout;
    assert.equal(afterLogoutRes.available, false);
  });

  it('[Review M-2, m-5, m-6, m-7] ComposerMemoryButton yields Escape to host modals, ignores internal scroll, and styles include overscroll-behavior & focus-visible', async () => {
    // [m-6] & [m-7] CSS assertions
    assert.match(TIANGONG_STYLES_CSS, /\.tg-dsh-composerBody\s*\{[^}]*overscroll-behavior:\s*contain;/);
    assert.match(TIANGONG_STYLES_CSS, /\.tg-dsh-devLogsOutput\s*\{[^}]*overscroll-behavior:\s*contain;/);
    assert.match(TIANGONG_STYLES_CSS, /\.tg-dsh-sessionMemoryTitleBtn\s*\{[^}]*font:\s*inherit;/);
    assert.match(TIANGONG_STYLES_CSS, /\.tg-dsh-sessionMemoryTitleBtn:focus-visible\s*\{[^}]*outline:/);

    // [M-2] & [m-5] Behavioral assertions on built lib/client.js ComposerMemoryButton
    const code = readFileSync(resolve(REPO_ROOT, 'lib/client.js'), 'utf8');
    const winListeners = new Map();
    let externalModals = [];
    const doc = {
      head: { appendChild() {}, removeChild() {} },
      body: { appendChild() {} },
      activeElement: null,
      createElement() { return { id: '', textContent: '', setAttribute() {}, hasAttribute: () => false, remove() {} }; },
      getElementById: () => null,
      querySelectorAll: (sel) => (sel.includes('aria-modal') ? externalModals : []),
      addEventListener() {},
      removeEventListener() {},
    };
    const registered = [];
    const sandbox = {
      window: {
        __ModuleLoader__: { load(spec) { registered.push(spec); } },
        addEventListener(type, fn) {
          const set = winListeners.get(type) ?? new Set();
          set.add(fn);
          winListeners.set(type, set);
        },
        removeEventListener(type, fn) { winListeners.get(type)?.delete(fn); },
        innerWidth: 1280,
        innerHeight: 800,
      },
      document: doc,
      AbortController,
      performance,
      setTimeout,
      clearTimeout,
      console,
    };
    sandbox.globalThis = sandbox;
    new vm.Script(code, { filename: 'lib/client.js' }).runInContext(vm.createContext(sandbox));

    // Minimal React harness for ComposerMemoryButton
    const hooks = [];
    let hookIdx = 0;
    let tree = null;
    let renderFn = null;
    const pendingEffects = [];
    const React = {
      Fragment: Symbol.for('react.fragment'),
      Component: class Component {},
      createElement(type, props, ...children) {
        return { $$typeof: Symbol.for('react.element'), type, props: { ...(props || {}), children } };
      },
      useState(init) {
        const i = hookIdx++;
        if (!hooks[i]) hooks[i] = { val: typeof init === 'function' ? init() : init };
        return [hooks[i].val, (next) => {
          const v = typeof next === 'function' ? next(hooks[i].val) : next;
          if (!Object.is(v, hooks[i].val)) { hooks[i].val = v; rerender(); }
        }];
      },
      useRef(init) {
        const i = hookIdx++;
        if (!hooks[i]) hooks[i] = { ref: { current: init } };
        return hooks[i].ref;
      },
      useEffect(fn, deps) {
        const i = hookIdx++;
        const prev = hooks[i];
        const changed = !prev || !deps || !prev.deps || deps.some((d, idx) => !Object.is(d, prev.deps[idx]));
        if (changed) {
          hooks[i] = { deps: deps ? [...deps] : undefined, cleanup: prev?.cleanup };
          pendingEffects.push(() => {
            hooks[i].cleanup?.();
            hooks[i].cleanup = fn();
          });
        }
      },
      useSyncExternalStore(_sub, getSnap) { return getSnap(); },
    };
    const renderElem = (node) => {
      if (!node || typeof node !== 'object') return node;
      if (Array.isArray(node)) return node.map(renderElem);
      if (typeof node.type === 'function') return renderElem(node.type(node.props));
      if (node.props?.children) return { ...node, props: { ...node.props, children: renderElem(node.props.children) } };
      return node;
    };
    const rerender = () => {
      hookIdx = 0;
      pendingEffects.length = 0;
      tree = renderElem(renderFn());
      while (pendingEffects.length > 0) pendingEffects.shift()();
    };
    const findNode = (node, pred) => {
      if (!node || typeof node !== 'object') return null;
      if (Array.isArray(node)) {
        for (const c of node) { const hit = findNode(c, pred); if (hit) return hit; }
        return null;
      }
      if (pred(node)) return node;
      return findNode(node.props?.children, pred);
    };

    const exportsObj = registered[0].factory((id) => {
      if (id === 'react') return React;
      throw new Error(`Unexpected require: ${id}`);
    });
    const registeredSlots = new Map();
    const cleanups = [];
    const slots = {
      inject: (_n, f) => f(),
      register(meta, comp) {
        registeredSlots.set(meta.name, { meta, comp });
        return () => registeredSlots.delete(meta.name);
      },
    };
    const locale = { register: () => () => {}, bind: () => (k) => k, getLocale: () => ({ active: 'zh', revision: 1 }) };
    const connection = { rpc: { call: async () => ({ ok: true, value: { items: [], stats: {} } }) } };
    const ctx = {
      slots, locale, connection,
      get: (k) => ({ slots, locale, connection }[k]),
      inject: (_d, cb) => cb({ slots, locale, connection, get: (k) => ({ slots, locale, connection }[k]) }),
      on: () => () => {},
      effect(fn) { const c = fn(); if (typeof c === 'function') cleanups.push(c); return c; },
    };
    exportsObj.apply(ctx);

    const composerComp = registeredSlots.get('conversation.input.right').comp;
    renderFn = () => React.createElement(composerComp, {});
    rerender();

    let rectReads = 0;
    let focusCalls = 0;
    const btnNode = findNode(tree, (n) => n.type === 'button' && n.props?.className?.includes('tg-dsh-composerBtn'));
    btnNode.props.ref.current = {
      isConnected: true,
      focus() { focusCalls += 1; },
      contains: () => false,
      getBoundingClientRect() {
        rectReads += 1;
        return { top: 600, bottom: 632, left: 400, right: 480, width: 80, height: 32 };
      },
    };

    // Open overlay
    btnNode.props.onClick();
    await new Promise((r) => setTimeout(r, 15));
    const overlayNode = findNode(tree, (n) => n.props?.className?.includes('tg-dsh-composerOverlay'));
    assert.ok(overlayNode);
    const innerBodyNode = { id: 'inner-scroll-body' };
    overlayNode.props.ref.current = {
      contains: (target) => target === innerBodyNode,
    };

    // [m-5] Scroll inside overlay body must NOT trigger getBoundingClientRect()
    const readsBeforeInnerScroll = rectReads;
    for (const fn of winListeners.get('scroll') || []) {
      fn({ type: 'scroll', target: innerBodyNode });
    }
    assert.equal(rectReads, readsBeforeInnerScroll, 'Internal overlay scroll must not trigger reposition reflow');

    // [M-2] When a host aria-modal="true" dialog is open, Escape must yield to the host modal
    externalModals = [{ id: 'host-settings-modal' }];
    let prevented = false;
    let stopped = false;
    for (const fn of winListeners.get('keydown') || []) {
      fn({
        key: 'Escape',
        defaultPrevented: false,
        target: { closest: (sel) => (sel.includes('aria-modal') ? externalModals[0] : null) },
        preventDefault() { prevented = true; },
        stopPropagation() { stopped = true; },
      });
    }
    assert.equal(prevented, false, 'Must not preventDefault Escape when external modal is open');
    assert.equal(stopped, false, 'Must not stopPropagation Escape when external modal is open');
    assert.equal(focusCalls, 0, 'Must not steal focus when yielding Escape to external modal');
    assert.ok(findNode(tree, (n) => n.props?.className?.includes('tg-dsh-composerOverlay')), 'Overlay must stay untouched when yielding Escape');

    // Once external modal closes, Escape closes overlay and restores focus
    externalModals = [];
    for (const fn of winListeners.get('keydown') || []) {
      fn({ key: 'Escape', defaultPrevented: false, preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } });
    }
    assert.equal(prevented, true);
    assert.equal(stopped, true);
    assert.equal(focusCalls, 1);
    assert.equal(findNode(tree, (n) => n.props?.className?.includes('tg-dsh-composerOverlay')), null);

    while (cleanups.length > 0) cleanups.pop()();
  });
});
