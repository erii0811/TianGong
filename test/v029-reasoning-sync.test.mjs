/**
 * 天工 DSH（@erii0811/tiangong-dsh）v0.29.0 通用改进与推理/模型选择全链路同步测试套件
 * 覆盖：
 * 1. 上游 v0.29.0 通用改进：command-retry 后台终态头剥离、定时唤醒/非终态过滤（不误清 repeatTracker）、reminders 错误噪声过滤、git commit 独立复核提示
 * 2. tiangongUsage v3 投影：modelSelection / request/header（含 adapterDefaults.reasoningEffort）/ reasoningEffort / reasoningTokens 五方守恒、retry 替换语义与 Object.is 稳定性
 * 3. aggregator 聚合与 RPC：v1/历史兜底会话自动继承 modelSelection.reasoningEffort、按 reasoningEffort 筛选、分模型推理分布、Bidi 凭据脱敏防护
 * 4. Client UI（真实 lib/client.js）：RightContextTab（当前+待切换模型/推理档/推理 Token）、TurnTailBar、UsageTab（按推理档分布与联动筛选）
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import {
  PACKAGE_NAME,
  RPC_CHANNELS,
  SLOTS,
  USAGE_PROJECTION_VERSION,
  createDefaultSettings,
} from '../src/dsh/shared/constants.mjs';
import {
  TIANGONG_USAGE_STATE_SCHEMA,
  TIANGONG_USAGE_VIEW_SCHEMA,
  UNSPECIFIED_REASONING_EFFORT,
  USAGE_PROJECTION_KEY,
  USAGE_RPC_METHODS,
  USAGE_SUMMARY_SCHEMA_VERSION,
  addBuckets,
  createZeroBuckets,
  formatLocalDayKey,
  sumTotalTokens,
} from '../src/dsh/usage/types.mjs';
import { estimateByModelCost } from '../src/dsh/usage/pricing.mjs';
import { createTiangongUsageProjectionDefinition } from '../src/dsh/usage/projection.mjs';
import { createUsageAggregator } from '../src/dsh/usage/aggregator.mjs';
import { createUsageRpcHandler } from '../src/dsh/rpc/usage-rpc.mjs';
import {
  classifyCommandOutcome,
  detectCommandSyntaxAdvice,
  detectRepeatedCommandAdvice,
  installCommandRetryHints,
} from '../src/dsh/guards/command-retry.mjs';
import { evaluatePreExecuteGuard } from '../src/dsh/guards/safety-guard.mjs';
import { evaluateErrorCategoryTrigger } from '../src/dsh/memory/reminders.mjs';
import { zh as zhDict } from '../src/dsh/client/i18n.js';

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

function sumBucketMap(mapObj) {
  let acc = createZeroBuckets();
  for (const entry of Object.values(mapObj || {})) {
    acc = addBuckets(acc, entry);
  }
  return acc;
}

function sumReasoningMap(mapObj) {
  let total = 0;
  for (const entry of Object.values(mapObj || {})) {
    total += Number(entry?.reasoningTokens || 0);
  }
  return total;
}

function createLightweightReact() {
  let activeHooks = [];
  let cursor = 0;
  let currentRerender = null;
  const pendingEffects = [];

  const React = {
    Fragment: Symbol.for('react.fragment'),
    Component: class Component {
      constructor(props) { this.props = props; }
      render() { return null; }
    },
    createElement(type, props, ...children) {
      const flat = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false && c !== true);
      return { type, props: props || {}, children: flat };
    },
    useState(initial) {
      const idx = cursor++;
      const hooks = activeHooks;
      const rerender = currentRerender;
      if (!(idx in hooks)) {
        hooks[idx] = typeof initial === 'function' ? initial() : initial;
      }
      const setState = (next) => {
        const prev = hooks[idx];
        const resolved = typeof next === 'function' ? next(prev) : next;
        if (!Object.is(prev, resolved)) {
          hooks[idx] = resolved;
          rerender?.();
        }
      };
      return [hooks[idx], setState];
    },
    useRef(initial) {
      const idx = cursor++;
      if (!(idx in activeHooks)) {
        activeHooks[idx] = { current: initial };
      }
      return activeHooks[idx];
    },
    useEffect(fn, deps) {
      const idx = cursor++;
      const prev = activeHooks[idx];
      const changed = !prev || !deps || !prev.deps
        || deps.length !== prev.deps.length
        || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        pendingEffects.push({ idx, fn, deps, prevCleanup: prev?.cleanup, hooks: activeHooks });
      }
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const idx = cursor++;
      const hooks = activeHooks;
      const rerender = currentRerender;
      const snap = getSnapshot();
      if (!hooks[idx]) {
        const unsub = subscribe(() => rerender?.());
        hooks[idx] = { unsub };
      }
      return snap;
    },
  };

  const renderTree = (node, hookStore, keyPath = 'root') => {
    if (node === null || node === undefined || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map((child, i) => renderTree(child, hookStore, `${keyPath}[${i}]`));
    if (node.type === React.Fragment) {
      return renderTree(node.children, hookStore, `${keyPath}/frag`);
    }
    if (typeof node.type === 'function') {
      if (node.type.prototype && typeof node.type.prototype.render === 'function') {
        const inst = new node.type({ ...node.props, children: node.children });
        return renderTree(inst.render(), hookStore, `${keyPath}/cls`);
      }
      const key = `${keyPath}/${node.type.name || 'fn'}:${node.props?.key ?? ''}`;
      if (!hookStore.has(key)) hookStore.set(key, []);
      const prevHooks = activeHooks;
      const prevCursor = cursor;
      activeHooks = hookStore.get(key);
      cursor = 0;
      const rendered = node.type({ ...node.props, children: node.children });
      activeHooks = prevHooks;
      cursor = prevCursor;
      return renderTree(rendered, hookStore, key);
    }
    return {
      ...node,
      children: (node.children || []).map((c, i) => renderTree(c, hookStore, `${keyPath}/${String(node.type)}[${i}]`)),
    };
  };

  const mount = (ComponentFn, initialProps = {}) => {
    const hookStore = new Map();
    let props = initialProps;
    let tree = null;
    const flushEffects = () => {
      while (pendingEffects.length > 0) {
        const eff = pendingEffects.shift();
        eff.prevCleanup?.();
        const cleanup = eff.fn();
        eff.hooks[eff.idx] = { deps: eff.deps, cleanup: typeof cleanup === 'function' ? cleanup : null };
      }
    };
    const rerender = (nextProps) => {
      if (nextProps !== undefined) props = nextProps;
      currentRerender = () => rerender();
      tree = renderTree(React.createElement(ComponentFn, props), hookStore);
      flushEffects();
      return tree;
    };
    rerender();
    return {
      getTree: () => tree,
      rerender,
      unmount() {
        for (const hooks of hookStore.values()) {
          for (const h of hooks) {
            if (typeof h?.cleanup === 'function') h.cleanup();
            if (typeof h?.unsub === 'function') h.unsub();
          }
        }
        hookStore.clear();
      },
    };
  };

  return { React, mount };
}

function collectText(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out;
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) collectText(item, out);
    return out;
  }
  if (typeof node === 'object') {
    if (Array.isArray(node.children)) {
      for (const child of node.children) collectText(child, out);
    }
  }
  return out;
}

function findNodes(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) findNodes(item, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) findNodes(child, predicate, out);
  }
  return out;
}

function loadBuiltClientBundle(React) {
  const code = readFileSync(join(REPO_ROOT, 'lib', 'client.js'), 'utf8');
  const registered = [];
  const styleElements = new Map();
  const mockDocument = {
    head: {
      appendChild(el) {
        if (el.id) styleElements.set(el.id, el);
      },
    },
    getElementById(id) {
      return styleElements.get(id) ?? null;
    },
    createElement(tag) {
      return {
        tagName: String(tag).toUpperCase(),
        id: '',
        textContent: '',
        setAttribute() {},
        remove() {
          if (this.id && styleElements.get(this.id) === this) styleElements.delete(this.id);
        },
      };
    },
  };
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) { registered.push(spec); },
      },
    },
    document: mockDocument,
    console,
    setTimeout,
    clearTimeout,
    AbortController,
  };
  sandbox.globalThis = sandbox;
  new vm.Script(code, { filename: 'lib/client.js' }).runInContext(vm.createContext(sandbox));
  assert.equal(registered.length, 1);
  assert.equal(registered[0].id, PACKAGE_NAME);
  return registered[0].factory((id) => {
    if (id === 'react') return React;
    throw new Error(`Unexpected external require: ${id}`);
  });
}

// ---------------------------------------------------------------------------
// 1. 上游 v0.29.0 通用改进：后台任务终态头、定时唤醒非终态过滤与提交审查文案
// ---------------------------------------------------------------------------
describe('Suite 1: Upstream v0.29.0 General Hardening (command-retry / reminders / safety-guard)', () => {
  it('strips v0.29.0 Task completion header before exit code & diagnostic parsing', () => {
    const bgTaskOutput = [
      'Task id "bg-task-01" finished with result:',
      'Duration: 4s',
      'Command exited with code 1.',
      'Command output:',
      'At line:1 char:24',
      '+ python <<EOF',
      '+        ~',
      "The '<' operator is reserved for future use.",
      '    + CategoryInfo          : ParserError: (:) [], ParentContainsErrorRecordException',
    ].join('\n');

    assert.equal(
      classifyCommandOutcome(
        {},
        { text: bgTaskOutput },
        bgTaskOutput,
        "At line:1 char:24\n+ python <<EOF\nThe '<' operator is reserved for future use.",
      ),
      'failed',
    );
    // [Review Minor-1] 真实失败命令输出以 [monitor]/[cron] 开头且带明确退出码或 isError:true 时，绝不可被 TIMER_WAKEUP_RE 误判为 non_terminal
    assert.equal(
      classifyCommandOutcome(
        {},
        { exitCode: 1, stderr: '[monitor] error: unknown option: --bad-opt' },
        '[monitor] error: unknown option: --bad-opt',
        '[monitor] error: unknown option: --bad-opt',
      ),
      'failed',
    );
    assert.equal(
      classifyCommandOutcome(
        {},
        { isError: true, text: '[cron] Error: ENOENT: no such file or directory' },
        '[cron] Error: ENOENT: no such file or directory',
        '[cron] Error: ENOENT: no such file or directory',
      ),
      'failed',
    );
    assert.equal(
      classifyCommandOutcome(
        {},
        { text: 'Command exited with code 1.\nCommand output:\n[cron] Error: ENOENT' },
        'Command exited with code 1.\nCommand output:\n[cron] Error: ENOENT',
        '[cron] Error: ENOENT',
      ),
      'failed',
    );
    // 无退出码且非错误的定时唤醒回包（含 isError:false）仍归类为 non_terminal，避免误清 repeatTracker
    assert.equal(
      classifyCommandOutcome(
        {},
        { isError: false, text: '[timer] Timer wakeup: status check' },
        '[timer] Timer wakeup: status check',
        '[timer] Timer wakeup: status check',
      ),
      'non_terminal',
    );
    const syntax = detectCommandSyntaxAdvice({
      command: 'python <<EOF\nprint(1)\nEOF',
      output: bgTaskOutput,
    });
    assert.ok(syntax);
    assert.equal(syntax.pattern, 'python :heredoc');

    const bgRepeatedOutput = [
      'Task id "bg-task-02" finished with result:',
      'Duration: 2s',
      'Command exited with code 1.',
      'Command output:',
      'error: unknown option: --bad-flag',
    ].join('\n');
    const repeated = detectRepeatedCommandAdvice({
      command: 'mycli --bad-flag',
      output: bgRepeatedOutput,
    });
    assert.ok(repeated);
    assert.equal(repeated.detail, 'option');
  });

  it('treats background start and timer wakeup as non_terminal without clearing repeatTracker', async () => {
    const listeners = new Map();
    const ctx = {
      on(ev, fn) {
        listeners.set(ev, fn);
        return () => listeners.delete(ev);
      },
    };
    const dispose = installCommandRetryHints(ctx, {
      store: { getSettings: () => createDefaultSettings() },
    });
    const onPost = listeners.get('tools/post-execute');
    assert.equal(typeof onPost, 'function');

    const session = { id: 'sess-v029-retry' };
    const execFail = {
      name: 'run_command',
      session,
      arguments: { CommandLine: 'toolx --bogus-opt' },
    };
    const failRes = {
      exitCode: 1,
      stderr: 'toolx: unknown option: --bogus-opt',
    };

    // 第 1 次失败：仅记录，不触发重复提示
    const first = await onPost(execFail, failRes, () => ({ additionalContexts: [] }));
    assert.equal(first.additionalContexts.length, 0);

    // 中间插一条后台启动与一条定时唤醒通知：必须判为 non_terminal，绝不误清 repeatTracker
    const bgStartOut = 'Command running in background. Background command ID: bg-99';
    const bgRes = await onPost(
      { name: 'run_command', session, arguments: { CommandLine: 'npm run dev' } },
      { status: 'running', text: bgStartOut },
      () => ({ additionalContexts: [] }),
    );
    assert.equal(bgRes.additionalContexts.length, 0);

    const timerOut = '[monitor] Timer fired: checking long-running job';
    const timerRes = await onPost(
      { name: 'run_command', session, arguments: { CommandLine: 'check-timer' } },
      { text: timerOut },
      () => ({ additionalContexts: [] }),
    );
    assert.equal(timerRes.additionalContexts.length, 0);

    // 第 2 次同类选项错误：因为前面只是非终态通知而非成功命令，此处应触发重复纠偏
    const second = await onPost(execFail, failRes, () => ({ additionalContexts: [] }));
    assert.equal(second.additionalContexts.length, 1);
    assert.match(second.additionalContexts[0].content[0].text, /天工命令纠偏/);

    // 真实命令成功后清空计数
    await onPost(
      { name: 'run_command', session, arguments: { CommandLine: 'toolx --help' } },
      { exitCode: 0, stdout: 'usage: toolx' },
      () => ({ additionalContexts: [] }),
    );

    // 换一类 path 失败仅发生 1 次不应触发
    const pathOnce = await onPost(
      { name: 'run_command', session, arguments: { CommandLine: 'node missing.js' } },
      { exitCode: 1, stderr: 'Error: ENOENT: no such file or directory, open missing.js' },
      () => ({ additionalContexts: [] }),
    );
    assert.equal(pathOnce.additionalContexts.length, 0);
    dispose();
  });

  it('reminders error_category ignores timer wakeups and strips Task completion headers', () => {
    const entries = [
      {
        id: 1,
        key: 'project:1-path-not-found.md',
        title: 'ENOENT 检查路径',
        body: '先检查工作区路径',
        scope: 'project',
        memoryType: 'lesson',
        triggers: { errorCategories: ['path_not_found'], paths: [], keywords: [] },
      },
    ];

    // 定时唤醒与后台启动即使正文包含异常词，也不得触发 error_category 提醒
    const timerHits = evaluateErrorCategoryTrigger(entries, {
      result: { text: '[timer] Timer wakeup: ENOENT: no such file or directory' },
    });
    assert.equal(timerHits.length, 0);

    const bgStartHits = evaluateErrorCategoryTrigger(entries, {
      result: { status: 'running', text: 'Started background command ENOENT' },
    });
    assert.equal(bgStartHits.length, 0);

    // 后台任务真实终态报错（带 Task id 头）：剥头后应正常命中 path_not_found
    const bgFinishHits = evaluateErrorCategoryTrigger(entries, {
      result: {
        isError: true,
        text: 'Task id "t-42" finished with result:\nDuration: 1s\nError: ENOENT: no such file or directory, open foo.txt',
      },
    });
    assert.equal(bgFinishHits.length, 1);
    assert.equal(bgFinishHits[0].trigger.value, 'path_not_found');

    // [Review Minor-1] 带明确 isError:true 或 exitCode:1 且正文以 [cron]/[monitor] 开头的真实报错仍应触发 error_category
    const cronRealErrHits = evaluateErrorCategoryTrigger(entries, {
      result: {
        isError: true,
        text: '[cron] Error: ENOENT: no such file or directory, open cron.job',
      },
    });
    assert.equal(cronRealErrHits.length, 1);
    assert.equal(cronRealErrHits[0].trigger.value, 'path_not_found');
  });

  it('safety-guard git commit prompt reflects v0.29.0 non-self-approval review discipline', () => {
    const res = evaluatePreExecuteGuard(
      { name: 'run_command', arguments: { CommandLine: 'git commit -m "feat: sync"' } },
      { settings: createDefaultSettings(), lastUserInput: '请帮我提交改动', activity: { files: 3, changedLines: 8 } },
    );
    assert.equal(res.kind, 'deny');
    assert.equal(res.category, 'commit_review');
    assert.match(res.reason, /独立审查/);
    assert.match(res.reason, /已阻止提交/);
    assert.doesNotMatch(res.reason, /#skip-review/);
  });
});

// ---------------------------------------------------------------------------
// 2. tiangongUsage v3 投影：modelSelection / reasoningEffort / reasoningTokens 精确折叠
// ---------------------------------------------------------------------------
describe('Suite 2: tiangongUsage v3 Projection (modelSelection, reasoningEffort, reasoningTokens)', () => {
  it('tracks modelSelection, adapterDefaults, reasoningEffort, and reasoningTokens with 5-way conservation and retry semantics', () => {
    const def = createTiangongUsageProjectionDefinition();
    assert.equal(def.key, USAGE_PROJECTION_KEY);
    assert.equal(def.stateVersion, USAGE_PROJECTION_VERSION);
    assert.equal(USAGE_PROJECTION_VERSION, 3);

    const baseTime = new Date(2026, 11, 16, 14, 0, 0).getTime();
    let state = def.init({ createdAt: baseTime }, 0);
    const apply = (ev) => {
      state = def.apply(state, ev);
      return state;
    };

    // 1. model/selection 选定 deepseek-flash + high，view 应立即同步 modelSelection.next
    apply({
      type: 'model/selection',
      time: baseTime + 100,
      data: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
    });
    const viewAfterSelect = def.wire.view(state);
    assert.deepEqual(viewAfterSelect.modelSelection, {
      lastUsed: null,
      next: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
    });

    // 同配置重复 model/selection 必须保持 Object.is 引用稳定
    const stateBeforeDup = state;
    apply({
      type: 'model/selection',
      time: baseTime + 150,
      data: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
    });
    assert.equal(state, stateBeforeDup);
    assert.equal(def.wire.view(state), viewAfterSelect);

    // 2. request/header 消费 pending 并记录 effective reasoningEffort
    apply({
      type: 'request/header',
      time: baseTime + 200,
      data: {
        header: {
          config: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
        },
      },
    });
    const viewAfterHeader = def.wire.view(state);
    assert.notEqual(viewAfterHeader, viewAfterSelect);
    assert.deepEqual(viewAfterHeader.modelSelection, {
      lastUsed: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
      next: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
    });

    // 3. Turn 1 Step 1：先来 attempt（含 reasoningTokens），后被 message 替换（同 turn/step）
    apply({ type: 'step/start', time: baseTime + 300, data: { turn: 1, step: 1 } });
    apply({
      type: 'assistant/attempt',
      time: baseTime + 600,
      data: {
        turn: 1,
        step: 1,
        stream: [
          { type: 'chunk', time: baseTime + 450, chunk: { type: 'reasoning-delta', text: 'thinking...' } },
          {
            type: 'chunk',
            time: baseTime + 590,
            chunk: {
              type: 'usage',
              usage: { inputTokens: 1000, outputTokens: 500, cacheReadTokens: 2000, cacheWriteTokens: 0, reasoningTokens: 300 },
            },
          },
        ],
      },
    });
    // 同 (turn=1, step=1) 终态替换
    apply({
      type: 'assistant/message',
      time: baseTime + 900,
      data: {
        turn: 1,
        step: 1,
        usage: { inputTokens: 1000, outputTokens: 800, cacheReadTokens: 2000, cacheWriteTokens: 0, reasoningTokens: 520 },
      },
    });
    apply({ type: 'step/end', time: baseTime + 910, data: { turn: 1, step: 1 } });

    // 4. Turn 1 Step 2：发生 llm/retry-started（关闭替换槽，后续尝试累加）+ 超界 reasoningTokens 钳位至 outputTokens
    apply({ type: 'step/start', time: baseTime + 1000, data: { turn: 1, step: 2 } });
    apply({
      type: 'assistant/attempt',
      time: baseTime + 1200,
      data: {
        turn: 1,
        step: 2,
        stream: [
          {
            type: 'chunk',
            time: baseTime + 1190,
            chunk: {
              type: 'usage',
              usage: { inputTokens: 200, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 150 },
            },
          },
        ],
      },
    });
    apply({ type: 'llm/retry-started', time: baseTime + 1300, data: { turn: 1, step: 2 } });
    apply({
      type: 'assistant/message',
      time: baseTime + 1600,
      data: {
        turn: 1,
        step: 2,
        usage: { inputTokens: 250, outputTokens: 300, cacheReadTokens: 400, cacheWriteTokens: 0, reasoningTokens: 180 },
      },
    });
    apply({ type: 'step/end', time: baseTime + 1610, data: { turn: 1, step: 2 } });
    apply({ type: 'turn/end', time: baseTime + 1620, data: { turn: 1 } });

    // 5. Turn 2：同模型切换推理档位到 low（adapterDefaults.reasoningEffort = true），且下步再预选 deepseek-v4-pro / max
    apply({
      type: 'request/header',
      time: baseTime + 2000,
      data: {
        header: {
          config: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' },
          adapterDefaults: { reasoningEffort: true },
        },
      },
    });
    apply({ type: 'step/start', time: baseTime + 2100, data: { turn: 2, step: 1 } });
    apply({
      type: 'assistant/message',
      time: baseTime + 2500,
      data: {
        turn: 2,
        step: 1,
        usage: {
          inputTokens: 500,
          outputTokens: 400,
          cacheReadTokens: 1000,
          cacheWriteTokens: 0,
          completion_tokens_details: { reasoning_tokens: 90 },
        },
      },
    });
    apply({ type: 'tool/call', time: baseTime + 2600, data: { callId: 'c1', turn: 2 } });
    apply({ type: 'tool/result', time: baseTime + 2850, data: { callId: 'c1', turn: 2 } });
    apply({ type: 'step/end', time: baseTime + 2900, data: { turn: 2, step: 1 } });
    apply({ type: 'turn/end', time: baseTime + 2910, data: { turn: 2 } });

    // 预选下一轮切换模型与推理档
    apply({
      type: 'model/selection',
      time: baseTime + 3000,
      data: { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'max' },
    });

    // 验证 Schema 严格解析
    const parsedState = TIANGONG_USAGE_STATE_SCHEMA.parse(state);
    const view = def.wire.view(parsedState);
    const parsedView = TIANGONG_USAGE_VIEW_SCHEMA.parse(view);

    // 验证 Token 总量不被 reasoningTokens 重复计入
    // Input: 1000 + 200 + 250 + 500 = 1950
    // Output: 800 + 100 + 300 + 400 = 1600
    // CacheRead: 2000 + 0 + 400 + 1000 = 3400
    // ReasoningTokens: 520 + 100(clamped from 150) + 180 + 90 = 890
    assert.deepEqual(parsedView.totals, {
      uncachedInputTokens: 1950,
      outputTokens: 1600,
      cacheReadTokens: 3400,
      cacheWriteTokens: 0,
    });
    assert.equal(parsedView.reasoningTokens, 890);

    // 五方守恒：totals === byDay === byModel === byReasoning === turns
    assert.deepEqual(sumBucketMap(parsedView.byDay), parsedView.totals);
    assert.deepEqual(sumBucketMap(parsedView.byModel), parsedView.totals);
    assert.deepEqual(sumBucketMap(parsedView.byReasoning), parsedView.totals);
    assert.deepEqual(sumBucketMap(parsedView.turns), parsedView.totals);
    assert.equal(sumReasoningMap(parsedView.byDay), parsedView.reasoningTokens);
    assert.equal(sumReasoningMap(parsedView.byModel), parsedView.reasoningTokens);
    assert.equal(sumReasoningMap(parsedView.byReasoning), parsedView.reasoningTokens);
    assert.equal(sumReasoningMap(parsedView.turns), parsedView.reasoningTokens);

    // 分推理档明细与工具耗时归因
    assert.equal(parsedView.byReasoning.high.reasoningTokens, 800);
    assert.equal(parsedView.byReasoning.low.reasoningTokens, 90);
    assert.equal(parsedView.byReasoning.low.toolMs, 250);
    assert.equal(parsedView.byModel['deepseek-flash'].reasoningEfforts.high.reasoningTokens, 800);
    assert.equal(parsedView.byModel['deepseek-flash'].reasoningEfforts.low.reasoningTokens, 90);
    assert.equal(parsedView.turns['1'].reasoningEffort, 'high');
    assert.equal(parsedView.turns['2'].reasoningEffort, 'low');

    // modelSelection 视图准确体现 lastUsed(defaulted) 与 pending next 切换
    assert.deepEqual(parsedView.modelSelection, {
      lastUsed: {
        provider: 'deepseek-account',
        model: 'deepseek-flash',
        reasoningEffort: 'low',
        reasoningEffortDefaulted: true,
      },
      next: {
        provider: 'deepseek-account',
        model: 'deepseek-v4-pro',
        reasoningEffort: 'max',
      },
    });

    // 成本估算以 outputTokens 为准，绝不把 reasoningTokens 二次计费
    const costRes = estimateByModelCost(parsedView.byModel, {
      costEnabled: true,
      currency: 'CNY',
      priceTable: {
        'deepseek-flash': { inputPer1M: 1, cacheHitPer1M: 0.1, cacheWritePer1M: 1, outputPer1M: 2 },
      },
    });
    const expectedCost = Math.round(((1950 * 1 + 3400 * 0.1 + 1600 * 2) / 1_000_000) * 1e6) / 1e6;
    assert.equal(costRes.totalCost, expectedCost);
  });

  it('maintains 5-way conservation across cross-effort/model retry and identical-usage bucket migration', () => {
    const def = createTiangongUsageProjectionDefinition();
    const t0 = new Date(2026, 11, 16, 16, 0, 0).getTime();
    let state = def.init({ createdAt: t0 }, 0);
    const apply = (ev) => {
      state = def.apply(state, ev);
      return state;
    };

    // A. retry 跨不同 model 与 reasoningEffort：attempt(high, deepseek-flash) -> retry -> message(low, deepseek-chat)
    apply({
      type: 'request/header',
      time: t0 + 10,
      data: {
        header: {
          config: {
            provider: 'deepseek-account',
            model: 'deepseek-flash',
            reasoningEffort: 'high',
          },
        },
      },
    });
    apply({
      type: 'assistant/attempt',
      time: t0 + 200,
      data: {
        turn: 1,
        step: 1,
        stream: [
          { type: 'chunk', time: t0 + 200, chunk: { type: 'usage', usage: { inputTokens: 300, outputTokens: 500, cacheReadTokens: 100, cacheWriteTokens: 0, reasoningTokens: 400 } } },
        ],
      },
    });
    apply({ type: 'llm/retry-started', time: t0 + 300, data: { turn: 1, step: 1 } });
    apply({
      type: 'request/header',
      time: t0 + 350,
      data: {
        header: {
          config: {
            provider: 'deepseek-account',
            model: 'deepseek-chat',
            reasoningEffort: 'low',
          },
        },
      },
    });
    apply({
      type: 'assistant/message',
      time: t0 + 600,
      data: {
        turn: 1,
        step: 1,
        usage: { inputTokens: 400, outputTokens: 200, cacheReadTokens: 50, cacheWriteTokens: 0, reasoningTokens: 60 },
      },
    });

    assert.deepEqual(state.totals, { uncachedInputTokens: 700, outputTokens: 700, cacheReadTokens: 150, cacheWriteTokens: 0 });
    assert.equal(state.reasoningTokens, 460);
    assert.deepEqual(sumBucketMap(state.byReasoning), state.totals);
    assert.equal(sumReasoningMap(state.byReasoning), state.reasoningTokens);
    assert.equal(state.byReasoning.high.reasoningTokens, 400);
    assert.equal(state.byReasoning.low.reasoningTokens, 60);
    assert.equal(state.byModel['deepseek-flash'].reasoningEfforts.high.reasoningTokens, 400);
    assert.equal(state.byModel['deepseek-chat'].reasoningEfforts.low.reasoningTokens, 60);

    // B. 同一 (turn, step) 下 usage 未变（usageChanged===false）但 model/effort 迁移（needsMigration===true）
    apply({
      type: 'request/header',
      time: t0 + 1000,
      data: { header: { config: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' } } },
    });
    apply({
      type: 'assistant/attempt',
      time: t0 + 1200,
      data: {
        turn: 2,
        step: 1,
        stream: [
          { type: 'chunk', time: t0 + 1200, chunk: { type: 'usage', usage: { inputTokens: 100, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 80 } } },
        ],
      },
    });
    // 无 retry，request/header 变更 model & effort，随后 assistant/message 携带完全相同的 usage
    apply({
      type: 'request/header',
      time: t0 + 1250,
      data: { header: { config: { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'xhigh' } } },
    });
    apply({
      type: 'assistant/message',
      time: t0 + 1300,
      data: {
        turn: 2,
        step: 1,
        usage: { inputTokens: 100, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 80 },
      },
    });

    assert.deepEqual(sumBucketMap(state.byDay), state.totals);
    assert.deepEqual(sumBucketMap(state.byModel), state.totals);
    assert.deepEqual(sumBucketMap(state.byReasoning), state.totals);
    assert.deepEqual(sumBucketMap(state.turns), state.totals);
    assert.equal(sumReasoningMap(state.byReasoning), state.reasoningTokens);
    assert.equal(state.byReasoning.xhigh.reasoningTokens, 80);
    assert.equal(state.byReasoning.high.reasoningTokens, 400);
    assert.equal(state.byModel['deepseek-v4-pro'].reasoningEfforts.xhigh.reasoningTokens, 80);
  });
});

// ---------------------------------------------------------------------------
// 3. aggregator 聚合引擎与 RPC：历史兜底、v1 升级衔接、推理档筛选与 Bidi 脱敏
// ---------------------------------------------------------------------------
describe('Suite 3: Usage Aggregator & RPC Reasoning Effort Synchronization', () => {
  it('hydrates reasoningEffort from DSH modelSelection for legacy v1 & builtin-fallback sessions, filters by reasoningEffort, and redacts secrets', async () => {
    await withTempDir('tg-v029-agg-', async (tmpRoot) => {
      const dshHome = join(tmpRoot, 'dsh-home');
      const sessionsDir = join(dshHome, 'storages', 'session_projcache', 'sessions');
      mkdirSync(sessionsDir, { recursive: true });

      const nowMs = new Date(2026, 11, 17, 10, 0, 0).getTime();
      const todayKey = formatLocalDayKey(nowMs);

      // 会话 A：真实 DSH 历史会话结构（v1 tiangongUsage 无 byReasoning + 原生 modelSelection.lastUsed.reasoningEffort = "high"）
      writeFileSync(join(sessionsDir, 'sess-v1-high.json'), JSON.stringify({
        version: 7,
        record: {
          identity: { createdAt: nowMs - 3600_000, cwd: 'C:/repo/a' },
          rows: {
            title: { val: 'Legacy v1 Session High' },
            modelSelection: {
              ver: 3,
              val: {
                lastUsed: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
                pending: null,
              },
            },
            tiangongUsage: {
              ver: 1,
              val: {
                totals: { uncachedInputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 80_000, cacheWriteTokens: 0 },
                byDay: {
                  [todayKey]: { uncachedInputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 80_000, cacheWriteTokens: 0, steps: 4, turns: 1, llmMs: 1200, toolMs: 100 },
                },
                byModel: {
                  'deepseek-flash': { uncachedInputTokens: 10_000, outputTokens: 2_000, cacheReadTokens: 80_000, cacheWriteTokens: 0, steps: 4, llmMs: 1200, toolMs: 100, provider: 'deepseek-account' },
                },
                turns: {},
                lastActivityAt: nowMs - 600_000,
              },
            },
          },
        },
      }), 'utf8');

      // 会话 B：v2 tiangongUsage（含 reasoningTokens 与 byReasoning: xhigh）
      writeFileSync(join(sessionsDir, 'sess-v2-xhigh.json'), JSON.stringify({
        version: 7,
        record: {
          identity: { createdAt: nowMs - 1800_000, cwd: 'C:/repo/b' },
          rows: {
            title: { val: 'V2 XHigh Deep Reasoning' },
            modelSelection: {
              ver: 3,
              val: {
                lastUsed: { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'xhigh' },
                pending: null,
              },
            },
            tiangongUsage: {
              ver: 2,
              val: {
                totals: { uncachedInputTokens: 5_000, outputTokens: 3_000, cacheReadTokens: 20_000, cacheWriteTokens: 0 },
                reasoningTokens: 2_100,
                byDay: {
                  [todayKey]: { uncachedInputTokens: 5_000, outputTokens: 3_000, cacheReadTokens: 20_000, cacheWriteTokens: 0, reasoningTokens: 2_100, steps: 2, turns: 1, llmMs: 2500, toolMs: 0 },
                },
                byModel: {
                  'deepseek-v4-pro': {
                    uncachedInputTokens: 5_000,
                    outputTokens: 3_000,
                    cacheReadTokens: 20_000,
                    cacheWriteTokens: 0,
                    reasoningTokens: 2_100,
                    steps: 2,
                    llmMs: 2500,
                    toolMs: 0,
                    provider: 'deepseek-account',
                    reasoningEfforts: {
                      xhigh: { uncachedInputTokens: 5_000, outputTokens: 3_000, cacheReadTokens: 20_000, cacheWriteTokens: 0, reasoningTokens: 2_100, steps: 2, llmMs: 2500, toolMs: 0 },
                    },
                  },
                },
                byReasoning: {
                  xhigh: { uncachedInputTokens: 5_000, outputTokens: 3_000, cacheReadTokens: 20_000, cacheWriteTokens: 0, reasoningTokens: 2_100, steps: 2, llmMs: 2500, toolMs: 0 },
                },
                turns: {},
                lastActivityAt: nowMs - 300_000,
              },
            },
          },
        },
      }), 'utf8');

      // 会话 C：历史 builtin-fallback（无 tiangongUsage）且 reasoningEffort 含 Bidi 粘连密钥 -> 必须清洗为 unspecified 且不泄漏密钥
      const gluedSecret = ['sk', '\u200Eproj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-');
      writeFileSync(join(sessionsDir, 'sess-fallback-secret.json'), JSON.stringify({
        version: 7,
        record: {
          identity: { createdAt: nowMs - 900_000, cwd: 'C:/repo/c' },
          rows: {
            title: { val: 'Builtin Fallback Secret Guard' },
            tokenUsage: {
              ver: 2,
              val: { totals: { uncachedInputTokens: 1_000, outputTokens: 500, cacheReadTokens: 2_000, cacheWriteTokens: 0 } },
            },
            sessionStats: { ver: 1, val: { turns: 1, steps: 1, llmMs: 400, toolMs: 0 } },
            modelSelection: {
              ver: 3,
              val: {
                lastUsed: { provider: 'deepseek-account', model: 'deepseek-chat', reasoningEffort: gluedSecret },
                pending: null,
              },
            },
          },
        },
      }), 'utf8');

      assert.equal(USAGE_SUMMARY_SCHEMA_VERSION, 3);
      const agg = createUsageAggregator({
        dshHome,
        store: {
          async ready() {},
          getSettings: () => createDefaultSettings(),
          listUsageSummaries: () => new Map(),
          putUsageSummary: async () => {},
          deleteUsageSummary: async () => true,
        },
      });
      const rpc = createUsageRpcHandler({ usageAggregator: agg });

      // 1. 全量概览
      const ovRes = await rpc(USAGE_RPC_METHODS.overview, { range: '7d', nowMs });
      assert.equal(ovRes.ok, true);
      const ov = ovRes.value;
      assert.equal(ov.summary.reasoningTokens, 2_100);
      assert.ok(ov.summary.reasoningShare > 0);
      assert.deepEqual(
        ov.reasoningEfforts.map((r) => r.effort),
        ['high', 'xhigh', UNSPECIFIED_REASONING_EFFORT],
      );
      assert.equal(ov.reasoningEfforts[0].totalTokens, 92_000);
      assert.equal(ov.reasoningEfforts[1].reasoningTokens, 2_100);

      // 确认无凭据泄漏
      const serialized = JSON.stringify(ov);
      assert.ok(!serialized.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'));

      // 模型分布内嵌 reasoningEfforts
      const flashModel = ov.models.find((m) => m.model === 'deepseek-flash');
      assert.ok(flashModel);
      assert.equal(flashModel.reasoningEfforts[0].effort, 'high');

      // 2. 按 reasoningEffort 筛选
      const filteredXhigh = await rpc(USAGE_RPC_METHODS.overview, {
        range: '7d',
        reasoningEffort: 'xhigh',
        nowMs,
      });
      assert.equal(filteredXhigh.ok, true);
      assert.equal(filteredXhigh.value.reasoningEffort, 'xhigh');
      assert.deepEqual(
        filteredXhigh.value.sessions.items.map((s) => s.sessionId),
        ['sess-v2-xhigh'],
      );

      // 按 unspecified 筛选命中兜底会话 C
      const filteredUnspec = await rpc(USAGE_RPC_METHODS.overview, {
        range: '7d',
        reasoningEffort: UNSPECIFIED_REASONING_EFFORT,
        nowMs,
      });
      assert.equal(filteredUnspec.ok, true);
      assert.deepEqual(
        filteredUnspec.value.sessions.items.map((s) => s.sessionId),
        ['sess-fallback-secret'],
      );

      // 3. sessionDetail 返回 reasoningTokens / byReasoning / primaryReasoningEffort / modelSelection
      const detRes = await rpc(USAGE_RPC_METHODS.sessionDetail, { sessionId: 'sess-v2-xhigh', nowMs });
      assert.equal(detRes.ok, true);
      assert.equal(detRes.value.reasoningTokens, 2_100);
      assert.equal(detRes.value.primaryReasoningEffort, 'xhigh');
      assert.equal(detRes.value.byReasoning.xhigh.reasoningTokens, 2_100);
      assert.equal(detRes.value.modelSelection.lastUsed.reasoningEffort, 'xhigh');

      // 4. today 返回 reasoningTokens
      const todayRes = await rpc(USAGE_RPC_METHODS.today, { nowMs });
      assert.equal(todayRes.ok, true);
      assert.equal(todayRes.value.reasoningTokens, 2_100);

      agg.dispose();
    });
  });

  it('invalidates stale schemaVersion=1 L2 cache even when (mtimeMs, size) match and slices multi-day multi-effort sessions proportionally for 1d range', async () => {
    await withTempDir('tg-v029-l2-range-', async (tmpRoot) => {
      const dshHome = join(tmpRoot, 'dsh-home');
      const sessionsDir = join(dshHome, 'storages', 'session_projcache', 'sessions');
      mkdirSync(sessionsDir, { recursive: true });

      const nowMs = new Date(2026, 11, 17, 15, 0, 0).getTime();
      const todayKey = formatLocalDayKey(nowMs);
      const yestKey = formatLocalDayKey(nowMs - 24 * 3600_000);
      const filePath = join(sessionsDir, 'sess-multiday.json');
      writeFileSync(filePath, JSON.stringify({
        version: 7,
        record: {
          identity: { createdAt: nowMs - 30 * 3600_000, cwd: 'C:/repo/m' },
          rows: {
            title: { val: 'Multi-day Multi-effort Session' },
            tiangongUsage: {
              ver: 2,
              val: {
                totals: { uncachedInputTokens: 2000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0 },
                reasoningTokens: 700,
                byDay: {
                  [yestKey]: { uncachedInputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 300, steps: 2, turns: 1, llmMs: 1000, toolMs: 0 },
                  [todayKey]: { uncachedInputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 400, steps: 2, turns: 1, llmMs: 1000, toolMs: 0 },
                },
                byModel: {
                  'deepseek-flash': {
                    uncachedInputTokens: 2000,
                    outputTokens: 1000,
                    cacheReadTokens: 0,
                    cacheWriteTokens: 0,
                    reasoningTokens: 700,
                    steps: 4,
                    llmMs: 2000,
                    toolMs: 0,
                    provider: 'deepseek-account',
                    reasoningEfforts: {
                      high: { uncachedInputTokens: 1500, outputTokens: 800, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 700, steps: 3, llmMs: 1500, toolMs: 0 },
                      low: { uncachedInputTokens: 500, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, steps: 1, llmMs: 500, toolMs: 0 },
                    },
                  },
                },
                byReasoning: {
                  high: { uncachedInputTokens: 1500, outputTokens: 800, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 700, steps: 3, llmMs: 1500, toolMs: 0 },
                  low: { uncachedInputTokens: 500, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, steps: 1, llmMs: 500, toolMs: 0 },
                },
                lastActivityAt: nowMs - 60_000,
              },
            },
          },
        },
      }), 'utf8');

      const st = statSync(filePath);
      const persistedWrites = [];
      // 预置一个 mtimeMs/size 完全匹配但 schemaVersion=1 的陈旧 L2 缓存（无 byReasoning / reasoningTokens）
      const staleL2 = new Map([
        ['sess-multiday', {
          schemaVersion: 1,
          sessionId: 'sess-multiday',
          mtimeMs: Math.trunc(st.mtimeMs),
          size: st.size,
          source: 'tiangongUsage',
          totals: { uncachedInputTokens: 2000, outputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0 },
          byDay: {},
          byModel: {},
        }],
      ]);

      const agg = createUsageAggregator({
        dshHome,
        persistSummaries: true,
        store: {
          async ready() {},
          getSettings: () => createDefaultSettings(),
          listUsageSummaries: () => staleL2,
          putUsageSummary: async (id, rec) => { persistedWrites.push({ id, rec }); },
          deleteUsageSummary: async () => true,
        },
      });
      const rpc = createUsageRpcHandler({ usageAggregator: agg });

      const ov1d = await rpc(USAGE_RPC_METHODS.overview, { range: '1d', nowMs });
      assert.equal(ov1d.ok, true);
      // 必须淘汰旧 v1 缓存并从磁盘重新水合出 1d 切片的推理数据
      assert.equal(ov1d.value.meta.cacheHits, 0);
      assert.equal(ov1d.value.meta.cacheMisses, 1);
      assert.equal(ov1d.value.summary.totalTokens, 1500);
      assert.equal(ov1d.value.summary.reasoningTokens, 400);
      assert.ok(ov1d.value.reasoningEfforts.length === 2);
      for (const eff of ov1d.value.reasoningEfforts) {
        assert.ok(eff.reasoningTokens <= eff.totals.outputTokens);
      }
      assert.equal(
        ov1d.value.reasoningEfforts.reduce((acc, r) => acc + r.totalTokens, 0),
        1500,
      );

      // 等待防抖落盘后应写回当前 schemaVersion
      await new Promise((r) => setTimeout(r, 180));
      assert.ok(persistedWrites.some((w) => w.id === 'sess-multiday' && w.rec.schemaVersion === USAGE_SUMMARY_SCHEMA_VERSION));
      agg.dispose();
    });
  });
});

// ---------------------------------------------------------------------------
// 4. Client UI（真实 lib/client.js）：RightContextTab / TurnTailBar / UsageTab 推理适配渲染
// ---------------------------------------------------------------------------
describe('Suite 4: Client UI Built Bundle (lib/client.js) Reasoning & ModelSelection Rendering', () => {
  it('renders synced modelSelection, pending switch notice, reasoningEffort, reasoningTokens, and reasoning filter in built client bundle', async () => {
    const { React, mount } = createLightweightReact();
    const clientMod = loadBuiltClientBundle(React);

    const registeredSlots = new Map();
    const overviewRequests = [];
    const mockCtx = {
      locale: {
        register() { return () => {}; },
        bind() { return (k) => zhDict[k] ?? k; },
        getLocale() { return { active: 'zh-CN' }; },
      },
      layout: {
        selectPanel() {},
      },
      slots: {
        inject(_name, fn) { return fn(); },
        register(meta, component) {
          const key = `${meta.name}:${meta.key ?? meta.id ?? ''}`;
          registeredSlots.set(key, { meta, component });
          return () => registeredSlots.delete(key);
        },
      },
      connection: {
        rpc: {
          async call(_carrierPath, _endpoint, callPayload) {
            const { method, payload } = callPayload || {};
            if (method === USAGE_RPC_METHODS.overview) {
              overviewRequests.push(payload);
              const allSessions = [
                {
                  sessionId: 's-high',
                  title: 'High Reasoning Session',
                  firstPrompt: 'Deep dive',
                  createdAt: Date.now() - 1000,
                  lastActivityAt: Date.now(),
                  cwd: '/repo',
                  source: 'tiangongUsage',
                  primaryModel: 'deepseek-flash',
                  models: ['deepseek-flash'],
                  primaryReasoningEffort: 'high',
                  reasoningEfforts: ['high'],
                  totals: { uncachedInputTokens: 1000, outputTokens: 2000, cacheReadTokens: 5000, cacheWriteTokens: 0 },
                  totalTokens: 8000,
                  reasoningTokens: 1400,
                  cacheHitRate: 5000 / 6000,
                  turnCount: 2,
                  stepCount: 3,
                  llmMs: 1200,
                  toolMs: 100,
                  cost: null,
                  costPartial: false,
                },
                {
                  sessionId: 's-low',
                  title: 'Low Reasoning Session',
                  firstPrompt: 'Quick check',
                  createdAt: Date.now() - 2000,
                  lastActivityAt: Date.now() - 500,
                  cwd: '/repo',
                  source: 'tiangongUsage',
                  primaryModel: 'deepseek-flash',
                  models: ['deepseek-flash'],
                  primaryReasoningEffort: 'low',
                  reasoningEfforts: ['low'],
                  totals: { uncachedInputTokens: 500, outputTokens: 500, cacheReadTokens: 1000, cacheWriteTokens: 0 },
                  totalTokens: 2000,
                  reasoningTokens: 0,
                  cacheHitRate: 1000 / 1500,
                  turnCount: 1,
                  stepCount: 1,
                  llmMs: 300,
                  toolMs: 0,
                  cost: null,
                  costPartial: false,
                },
              ];
              const items = payload.reasoningEffort
                ? allSessions.filter((s) => s.reasoningEfforts.includes(payload.reasoningEffort))
                : allSessions;
              return {
                ok: true,
                value: {
                  range: payload.range || '7d',
                  sortBy: payload.sortBy || 'tokens',
                  query: payload.query || '',
                  model: payload.model || '',
                  reasoningEffort: payload.reasoningEffort || '',
                  currency: 'CNY',
                  costEnabled: false,
                  summary: {
                    totals: { uncachedInputTokens: 1500, outputTokens: 2500, cacheReadTokens: 6000, cacheWriteTokens: 0 },
                    totalTokens: 10_000,
                    promptTokens: 7_500,
                    reasoningTokens: 1_400,
                    reasoningShare: 1400 / 2500,
                    sessionCount: 2,
                    activeSessionCount: 2,
                    totalIndexedSessions: 2,
                    turnCount: 3,
                    stepCount: 4,
                    llmMs: 1500,
                    toolMs: 100,
                    cacheHitRate: 6000 / 7500,
                    cost: { enabled: false, currency: 'CNY', estimated: false, partial: false, totalCost: null, unpricedModels: [] },
                  },
                  heatmap: { days: [], maxTokens: 0, totalTokens: 10_000, activeDays: 1 },
                  models: [
                    {
                      model: 'deepseek-flash',
                      provider: 'deepseek-account',
                      totals: { uncachedInputTokens: 1500, outputTokens: 2500, cacheReadTokens: 6000, cacheWriteTokens: 0 },
                      totalTokens: 10_000,
                      reasoningTokens: 1_400,
                      reasoningEfforts: [
                        { effort: 'high', totalTokens: 8000, reasoningTokens: 1400, share: 0.8, steps: 3 },
                        { effort: 'low', totalTokens: 2000, reasoningTokens: 0, share: 0.2, steps: 1 },
                      ],
                      share: 1,
                      cacheHitRate: 0.8,
                      steps: 4,
                      llmMs: 1500,
                      toolMs: 100,
                      cost: null,
                      priced: false,
                    },
                  ],
                  reasoningEfforts: [
                    {
                      effort: 'high',
                      totals: { uncachedInputTokens: 1000, outputTokens: 2000, cacheReadTokens: 5000, cacheWriteTokens: 0 },
                      totalTokens: 8000,
                      reasoningTokens: 1400,
                      reasoningShare: 0.7,
                      share: 0.8,
                      cacheHitRate: 5000 / 6000,
                      steps: 3,
                      llmMs: 1200,
                      toolMs: 100,
                      models: ['deepseek-flash'],
                    },
                    {
                      effort: 'low',
                      totals: { uncachedInputTokens: 500, outputTokens: 500, cacheReadTokens: 1000, cacheWriteTokens: 0 },
                      totalTokens: 2000,
                      reasoningTokens: 0,
                      reasoningShare: null,
                      share: 0.2,
                      cacheHitRate: 1000 / 1500,
                      steps: 1,
                      llmMs: 300,
                      toolMs: 0,
                      models: ['deepseek-flash'],
                    },
                  ],
                  sessions: { items, totalMatched: items.length, totalInRange: 2, offset: 0, limit: 50 },
                  meta: { generatedAt: Date.now(), elapsedMs: 5, cacheHits: 2, cacheMisses: 0, fallbackSessions: 0 },
                },
              };
            }
            if (method === 'settings.get') {
              return {
                ok: true,
                value: { settings: createDefaultSettings(), legacyStatus: { exists: false, readable: false } },
              };
            }
            return { ok: true, value: {} };
          },
        },
      },
      inject(_deps, fn) {
        return fn(this);
      },
      get(key) {
        return this[key];
      },
      on() { return () => {}; },
    };

    const disposeClient = clientMod.apply(mockCtx);

    // A. RightContextTab：验证 modelSelection 同步、待切换提示条、推理档位与推理 Token
    const RightTabComp = registeredSlots.get(`sidebar.right.pane.tab:${SLOTS.rightTabId}`)?.component;
    assert.equal(typeof RightTabComp, 'function');

    const projMap = new Map([
      ['contextPressure', { projectedTokens: 40_000, contextWindow: 128_000 }],
      ['tokenUsage', { totals: { uncachedInputTokens: 2000, outputTokens: 1000, cacheReadTokens: 8000, cacheWriteTokens: 0 } }],
      ['sessionStats', { turns: 1, steps: 2, llmMs: 1200, toolMs: 50 }],
      ['modelSelection', {
        lastUsed: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
        next: { provider: 'deepseek-account', model: 'deepseek-v4-pro', reasoningEffort: 'xhigh' },
      }],
      [USAGE_PROJECTION_KEY, {
        totals: { uncachedInputTokens: 2000, outputTokens: 1000, cacheReadTokens: 8000, cacheWriteTokens: 0 },
        reasoningTokens: 650,
        byModel: { 'deepseek-flash': { uncachedInputTokens: 2000, outputTokens: 1000, cacheReadTokens: 8000, cacheWriteTokens: 0, reasoningTokens: 650, steps: 2, llmMs: 1200, toolMs: 50 } },
        byReasoning: { high: { uncachedInputTokens: 2000, outputTokens: 1000, cacheReadTokens: 8000, cacheWriteTokens: 0, reasoningTokens: 650, steps: 2, llmMs: 1200, toolMs: 50 } },
        turns: {
          1: {
            turn: 1,
            uncachedInputTokens: 2000,
            outputTokens: 1000,
            cacheReadTokens: 8000,
            cacheWriteTokens: 0,
            reasoningTokens: 650,
            reasoningEffort: 'high',
            steps: 2,
            retries: 0,
            llmMs: 1200,
            toolMs: 50,
            model: 'deepseek-flash',
            provider: 'deepseek-account',
          },
        },
        lastTurn: 1,
        lastActivityAt: Date.now(),
      }],
    ]);
    const useProjection = (k) => projMap.get(k);

    const ctxMount = mount(RightTabComp, { sessionId: 'sess-ui-1', useProjection });
    const ctxText = collectText(ctxMount.getTree()).join(' | ');
    assert.match(ctxText, /deepseek-flash/);
    assert.match(ctxText, /高 \(high\)/);
    assert.match(ctxText, /下步将切换至 deepseek-v4-pro · 极高 \(xhigh\)/);
    assert.match(ctxText, /推理 Token/);
    assert.match(ctxText, /650/);
    ctxMount.unmount();

    // A2. [Review Major-2] 适配器默认推理档（DSH modelSelection.lastUsed 省略 reasoningEffort，但 tiangongUsage 已记为 high+defaulted，且 nextSel 为同模型 high）不得误报待切换提示条
    const defaultedProjMap = new Map([
      ['contextPressure', { projectedTokens: 20_000, contextWindow: 128_000 }],
      ['tokenUsage', { totals: { uncachedInputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 } }],
      ['sessionStats', { turns: 1, steps: 1, llmMs: 400, toolMs: 0 }],
      ['modelSelection', {
        lastUsed: { provider: 'deepseek-account', model: 'deepseek-flash' },
        next: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
      }],
      [USAGE_PROJECTION_KEY, {
        totals: { uncachedInputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 },
        reasoningTokens: 300,
        modelSelection: {
          lastUsed: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high', reasoningEffortDefaulted: true },
          next: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high', reasoningEffortDefaulted: true },
        },
        byModel: { 'deepseek-flash': { uncachedInputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 300, steps: 1, llmMs: 400, toolMs: 0 } },
        byReasoning: { high: { uncachedInputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 300, steps: 1, llmMs: 400, toolMs: 0 } },
        turns: {},
        lastTurn: 1,
        lastActivityAt: Date.now(),
      }],
    ]);
    const defaultedMount = mount(RightTabComp, { sessionId: 'sess-ui-def', useProjection: (k) => defaultedProjMap.get(k) });
    const defaultedText = collectText(defaultedMount.getTree()).join(' | ');
    assert.match(defaultedText, /高 \(high\) \(默认\)/);
    assert.ok(!defaultedText.includes('下步将切换至'), 'must not show false-positive pending switch banner for adapter-defaulted effort');
    defaultedMount.unmount();

    // A3. [Review Major-1] 同模型从显式 high 切回默认/未指定（nextSel 省略 reasoningEffort）时，待切换提示条必须显式标出「默认 / 未指定」
    const resetEffortProjMap = new Map([
      ['contextPressure', { projectedTokens: 20_000, contextWindow: 128_000 }],
      ['tokenUsage', { totals: { uncachedInputTokens: 1000, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 } }],
      ['sessionStats', { turns: 1, steps: 1, llmMs: 400, toolMs: 0 }],
      ['modelSelection', {
        lastUsed: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
        next: { provider: 'deepseek-account', model: 'deepseek-flash' },
      }],
      [USAGE_PROJECTION_KEY, projMap.get(USAGE_PROJECTION_KEY)],
    ]);
    const resetMount = mount(RightTabComp, { sessionId: 'sess-ui-reset', useProjection: (k) => resetEffortProjMap.get(k) });
    const resetText = collectText(resetMount.getTree()).join(' | ');
    assert.match(resetText, /下步将切换至 deepseek-flash · 默认 \/ 未指定/);
    resetMount.unmount();

    // B. TurnTailBar：验证每轮展示推理档位与思考 Token
    const TurnTailComp = registeredSlots.get(`conversation.chat.turnTail:${SLOTS.turnTailId}`)?.component;
    assert.equal(typeof TurnTailComp, 'function');
    const tailMount = mount(TurnTailComp, { turn: 1, useProjection });
    const tailText = collectText(tailMount.getTree()).join(' | ');
    assert.match(tailText, /思考 650/);
    assert.match(tailText, /推理 高 \(high\)/);
    tailMount.unmount();

    // C. Main Panel -> UsageTab：验证按推理档位分布、点击触发 reasoningEffort 筛选与清除
    const mainEntry = registeredSlots.get(`main:${SLOTS.mainPanelKey}`);
    assert.equal(typeof mainEntry?.component, 'function');
    const mainMount = mount(mainEntry.component, mainEntry.meta.inject());
    await new Promise((r) => setTimeout(r, 40));

    const mainText = collectText(mainMount.getTree()).join(' | ');
    assert.match(mainText, /按推理档位分布/);
    assert.match(mainText, /含思考推理 1\.4k/);
    assert.match(mainText, /高 \(high\)/);
    assert.match(mainText, /低 \(low\)/);

    // 点击「按推理档位分布」下的 high 行，触发带 reasoningEffort: 'high' 的 overview RPC
    const reasoningCard = findNodes(
      mainMount.getTree(),
      (n) => n.type === 'section' && String(n.props?.className || '').includes('tg-dsh-reasoningCard'),
    )[0];
    assert.ok(reasoningCard, 'UsageTab should render tg-dsh-reasoningCard');
    const highBtn = findNodes(
      reasoningCard,
      (n) => n.type === 'button' && String(n.props?.className || '').includes('tg-dsh-modelRow'),
    )[0];
    assert.ok(highBtn);
    highBtn.props.onClick();
    await new Promise((r) => setTimeout(r, 40));

    assert.ok(
      overviewRequests.some((req) => req.reasoningEffort === 'high'),
      'clicking reasoning tier row should query usage.overview with reasoningEffort="high"',
    );
    const filteredText = collectText(mainMount.getTree()).join(' | ');
    assert.match(filteredText, /清除推理档筛选（高 \(high\)）/);
    assert.match(filteredText, /High Reasoning Session/);
    assert.ok(!filteredText.includes('Low Reasoning Session'));

    mainMount.unmount();
    disposeClient?.();
  });
});
