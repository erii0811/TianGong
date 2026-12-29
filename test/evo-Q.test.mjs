import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { registerHooks } from 'node:module';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { createGuardAuditStore } from '../src/dsh/guards/audit-store.mjs';
import { installCommandRetryHints } from '../src/dsh/guards/command-retry.mjs';
import { hasActiveEscapeMarker } from '../src/dsh/guards/escape-hatch.mjs';
import { inspectRepoHygiene } from '../src/dsh/guards/repo-hygiene.mjs';
import { installSafetyGuards } from '../src/dsh/guards/safety-guard.mjs';
import { createSessionInputTracker } from '../src/dsh/guards/session-input.mjs';
import { installProtocol, installVerification, verificationLevel } from '../src/dsh/guards/verification.mjs';
import { installEvidence } from '../src/dsh/engineering/observers.mjs';
import { installTiangongStyles } from '../src/dsh/client/styles.js';
import { createTranslator, en, zh } from '../src/dsh/client/i18n.js';
import { normalizeSettings, openTiangongStore, TIANGONG_STORAGE_SPEC } from '../src/dsh/config/store.mjs';
import { createProbeHandler } from '../src/dsh/rpc/probe-rpc.mjs';
import { registerTiangongRpc } from '../src/dsh/rpc/carrier.mjs';
import { resources } from '../src/dsh/engineering/resources.mjs';
import { digest } from '../src/dsh/engineering/ledger.mjs';
import { readLegacyMemories } from '../src/dsh/memory/legacy-source.mjs';
import { resolveGlobalMemoryDir, resolveProjectMemoryDir } from '../src/dsh/memory/paths.mjs';
import { createNativeUsageCache } from '../src/dsh/usage/native-cache.mjs';

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-evo-q-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

// 唯一实际执行的外部命令为在临时目录内初始化和暂存样本。
function repo(t) {
  const root = temporary(t);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' });
  const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true, env, stdio: 'pipe' });
  git('init', '--quiet');
  function write(path, data, stage = false) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), data);
    if (stage) git('add', '--', path);
  }
  return { root, write };
}

function context(root) {
  const hooks = new Map();
  const session = { id: 'evo', header: { cwd: root } };
  const ctx = {
    workingDirectory: { get: () => root },
    on(name, callback) {
      assert.equal(hooks.has(name), false);
      hooks.set(name, callback);
      return () => hooks.delete(name);
    },
  };
  const call = (name, args) => ({ agent: { id: session.id, session }, name, arguments: args });
  const command = text => call('pwsh', { command: text });
  return { ctx, hooks, session, call, command };
}

function mount(t, { root, guards = {}, audit, retry = false } = {}) {
  const host = context(root);
  const { ctx, hooks, session, call } = host;
  const rows = [];
  const tracker = createSessionInputTracker(ctx);
  const options = {
    store: { getSettingsSnapshot: () => ({ guards }) }, sessionInputTracker: tracker,
    auditStore: audit ?? { record: async row => rows.push(row), isRuleSilenced: () => false },
  };
  const offPre = installSafetyGuards(ctx, options);
  const offPost = retry ? installCommandRetryHints(ctx, options) : installVerification(ctx, options);
  const dispose = () => { offPost(); offPre(); tracker.dispose(); };
  t.after(dispose);
  const event = (type, data) => hooks.get('session/event')(session, { type, data });
  event('turn/start', { turn: 1 });
  const pre = (exec, kind = 'allow') => hooks.get('tools/pre-execute')(exec, () => ({ kind }));
  const post = (exec, result) => hooks.get('tools/post-execute')(exec, result, () => ({ kind: 'accept' }));
  const write = (file_path, lines) => post(call('write', { file_path, content: 'x\n'.repeat(lines) }), { isError: false });
  return { ...host, rows, tracker, event, pre, post, write, dispose };
}

function foreground(text = '', extra = {}) {
  return { isError: false, value: {
    kind: 'foreground', exitCode: 0, timedOut: false, aborted: false, signal: null,
    stdout: { text, truncated: false }, stderr: { text: '', truncated: false }, ...extra,
  } };
}

test('Q01 强删覆盖下游询问，取消仍有效', async t => {
  const { command, pre } = mount(t);
  const danger = command('Remove-Item -Recurse -Force ./cache');
  assert.equal((await pre(command('Remove-Item -Recurse -Force -WhatIf ./cache'))).kind, 'allow');
  assert.equal((await pre(danger, 'cancel')).kind, 'cancel');
  assert.equal((await pre(danger, 'ask')).kind, 'deny', '强删被降为确认');
});

test('Q02 批量读取逐个识别私钥路径', async t => {
  const { call, pre } = mount(t);
  const read = files => pre(call('read_multiple_files', { files }));
  assert.equal((await read(['.env.example', 'id_ed25519.pub'])).kind, 'allow');
  assert.equal((await read(['a.txt', { file_path: '.ssh/id_ed25519' }])).kind, 'deny', '批读遗漏私钥');
});

test('Q03 直接数据库查询拒绝破坏性 SQL 并隐藏输入', async t => {
  const { call, pre, rows } = mount(t);
  const sql = query => pre(call('db_query', { query }));
  assert.equal((await sql("SELECT 'DROP TABLE test'")).kind, 'allow');
  const token = ['sk', 'proj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-');
  const denied = await sql('DROP TABLE private_records; -- ' + token);
  assert.equal(denied.kind, 'deny', '直接查询未阻止删表');
  assert.equal(rows[0].rule, 'safety_fence_sql');
  assert.doesNotMatch(JSON.stringify(rows), /private_records/, '审计泄露 SQL 表名');
  assert.equal(JSON.stringify([denied, rows]).includes(token), false, '回显携带原始凭据');
});

test('Q04 引用、通知、图片和上一轮文本不产生当前授权', async t => {
  const { event, tracker, session, pre, command } = mount(t);
  const tag = '#allow-danger';
  assert.equal(hasActiveEscapeMarker(tag, tag), true);
  assert.equal(hasActiveEscapeMarker('> ' + tag, tag), false, '引用标记被算入正文');
  assert.equal(hasActiveEscapeMarker('~~~\n' + tag + '\n~~~', tag), false);
  event('user/message', { source: { kind: 'user' }, content: tag });
  assert.equal(tracker.getAuthorizedUserInput(session), tag);
  assert.equal((await pre(command('cat .env'))).kind, 'deny');
  event('turn/start', { turn: 2 });
  for (const data of [
    { source: { kind: 'user', form: 'notice' }, content: tag },
    { source: { kind: 'user' }, content: [{ type: 'image', text: tag }] },
  ]) {
    event('user/message', data);
    assert.equal(tracker.getAuthorizedUserInput(session), '', '非正文继承授权');
  }
});

test('Q05 同轮跨危险 Git 操作共用确认额度', async t => {
  const { command, pre, event } = mount(t);
  assert.equal((await pre(command('git reset --hard'))).kind, 'ask');
  event('user/message', { source: { kind: 'user' }, content: '继续' });
  assert.equal((await pre(command('git push --force'))).kind, 'deny', '同轮重复询问');
  event('turn/start', { turn: 2 });
  assert.equal((await pre(command('git push --force'))).kind, 'ask');
});

test('Q06 两次失败中间的唤醒不清除纠偏计数', async t => {
  const { command, post } = mount(t, { retry: true });
  const invoke = result => post(command('Get-Content ./missing.json'), result);
  const failure = { isError: true, error: { message: 'Get-Content : Cannot find path ./missing.json' } };
  assert.equal((await invoke(failure)).additionalContexts, undefined);
  await invoke({ isError: false, text: 'Timer fired' });
  assert.equal((await invoke(failure)).additionalContexts?.length, 1, '唤醒后重复诊断丢失');
  assert.equal((await invoke(failure)).additionalContexts, undefined);
});

test('Q07 文档和测试不计入源码变动，同路径只计一次文件', async t => {
  const { write, tracker, session } = mount(t);
  for (const name of ['docs/a.js', 'a.md', 'test/a.js', 'src/a.test.js']) await write(name, 20);
  await write('src/a.js', 4);
  await write('./src/a.js', 2);
  const { files, changedLines } = tracker.getTurnActivity(session);
  assert.deepEqual([files, changedLines], [1, 6], '非业务文件污染统计');
});

test('Q08 达到行数阈值立即提示，启动与完成通知不解除复核', async t => {
  const { write, event, tracker, session, call } = mount(t);
  assert.equal((await write('src/a.js', 59)).additionalContexts, undefined);
  const response = await write('src/a.js', 1);
  assert.match(response.additionalContexts?.[0].content[0].text ?? '', /独立复核/, '等于阈值时漏提醒');
  tracker.observeSuccessfulTool(call('subagent', { prompt: 'review' }), { value: { kind: 'activation' } });
  event('user/message', { source: { kind: 'subagent-settled', form: 'notice', stopReason: 'completed' } });
  assert.equal(tracker.getTurnActivity(session).reviewed, false);
});

test('Q09 外部暂存变更需要独立审查，重复询问和静默无效', async t => {
  const { root, write } = repo(t);
  write('a.js', 'const a = 1;\n'.repeat(60), true);
  const audit = await auditFor(t);
  await audit.setSilence();
  const { command, pre, event } = mount(t, { root, audit });
  event('user/message', { source: { kind: 'user' }, content: '#skip-review' });
  for (let i = 0; i < 2; i++) {
    assert.equal((await pre(command('git commit -m example'), 'ask')).kind, 'deny', '外部暂存变更绕过审查');
    assert.equal(audit.list({ rule: 'daily_review_commit', action: 'deny' }).total, i + 1);
  }
});

test('Q10 暂存版本与指定路径提交读取不同内容', t => {
  const { root, write } = repo(t);
  write('data.json', '\ufeff{}', true);
  write('data.json', '{}');
  const staged = inspectRepoHygiene(root);
  assert.equal(staged.complete, true);
  assert.match(staged.block.join(), /BOM/, '工作树覆盖暂存缺陷');
  const selected = inspectRepoHygiene(root, { paths: ['data.json'] });
  assert.equal(selected.complete, true);
  assert.deepEqual(selected.block, []);
});

test('Q11 忽略规则不可隐藏双向控制符，失效链接仅警告', t => {
  const { root, write } = repo(t);
  write('.tiangong-dsh/hygiene.json', JSON.stringify({ ignore: ['a.js'] }));
  write('a.js', 'const text = "\u202e"', true);
  write('README.md', '[target](./absent.md)', true);
  const scan = inspectRepoHygiene(root);
  assert.equal(scan.complete, true);
  assert.match(scan.block.join(), /Bidi/, '双向控制符漏报');
  assert.match(scan.warn.join(), /本地链接/);
});

test('Q12 项目规则按字面量匹配且拒收超长模式', t => {
  const { root, write } = repo(t);
  const customRules = [{ pattern: 'a.b' }, { pattern: 'Z'.repeat(257), severity: 'block' }];
  write('.tiangong-dsh/hygiene.json', JSON.stringify({ customRules }));
  write('a.js', 'axb ' + 'Z'.repeat(257), true);
  write('b.js', 'a.b', true);
  const scan = inspectRepoHygiene(root);
  assert.equal(scan.complete, true);
  assert.equal(scan.warn.length, 1, '项目规则误按正则匹配');
  assert.match(scan.warn[0], /b\.js/);
  assert.deepEqual(scan.block, [], '超长规则进入扫描');
});

test('Q13 截断的浏览器测试摘要不能提升验证等级', () => {
  const exec = context().command('npx playwright test');
  const report = foreground('2 passed (2s)');
  assert.equal(verificationLevel(exec, report), 'live');
  report.value.stdout.truncated = true;
  assert.equal(verificationLevel(exec, report), 'none', '截断摘要被当作实测');
  assert.equal(verificationLevel({ name: 'dev_server_start' }, { isError: false, value: { ready: true } }), 'secondary');
});

test('Q14 构建后提醒实际入口验证且对同版本去重', async t => {
  const { write, hooks, command, post } = mount(t);
  await write('src/a.js', 1);
  const build = async () => {
    const exec = command('npm run build');
    const result = await hooks.get('tools/execute')(exec, () => foreground());
    const response = await post(exec, result);
    hooks.get('tools/result')(exec, result);
    return response.additionalContexts?.[0];
  };
  const notice = await build();
  assert.match(notice?.content[0].text ?? '', /实际入口.*剩余风险/, '构建后漏掉实测提醒');
  assert.equal(notice.source.form, 'notice');
  assert.equal(await build(), undefined);
});

test('Q15 收尾只登记一次欠审，子代理与取消不登记', async t => {
  const { write, hooks, session, rows } = mount(t, { guards: { liveVerificationEnabled: false } });
  await write('src/a.js', 60);
  let steers = 0;
  const stop = (aborted = false) => hooks.get('agent/turn-stopping')({
    agent: { session, steer: () => steers++ }, turn: 1, signal: { aborted },
  });
  session.header.origin = 'subagent';
  await stop();
  delete session.header.origin;
  await stop(true);
  const pending = () => rows.filter(row => row.rule === 'turn_end_pending');
  assert.equal(pending().length, 0);
  assert.equal(await stop(), undefined);
  await stop();
  assert.equal(pending().length, 1, '回合欠审记录数量异常');
  assert.match(pending()[0].reason, /独立审查/);
  assert.equal(steers, 0);
});

async function auditFor(t, now) {
  const audit = createGuardAuditStore(null, { now, memoryOnly: true, forceJsonFallback: true, dshHome: temporary(t) });
  t.after(() => audit.dispose());
  await audit.ready();
  return audit;
}

test('Q16 审计只保留最近两百条，可筛选清空', async t => {
  const audit = await auditFor(t);
  for (let i = 0; i <= 200; i++) {
    await audit.record({ id: 'log-' + i, ts: i + 1, rule: 'safety_fence_fs', action: i === 200 ? 'deny' : 'ask' });
  }
  assert.equal(audit.list().total, 200, '审计淘汰边界错误');
  assert.equal(audit.list({ action: 'deny' }).total, 1, '审计动作筛选丢失');
  assert.equal(audit.list({ limit: 200 }).entries.at(-1).id, 'log-1');
  assert.deepEqual(await audit.clear(), { cleared: 200 });
  assert.equal(audit.list().total, 0);
});

test('Q17 一小时静默到期即恢复提示，期间仍拒绝危险操作', async t => {
  let now = 1000;
  const audit = await auditFor(t, () => now);
  await audit.setSilence();
  const { command, pre } = mount(t, { audit });
  assert.equal(audit.isRuleSilenced('live_verification'), true);
  assert.equal((await pre(command('cat .env'))).kind, 'deny');
  now += 3599999;
  assert.equal(audit.isRuleSilenced('live_verification'), true);
  now++;
  assert.equal(audit.isRuleSilenced('live_verification'), false, '静默到期未恢复');
});

function protocol(t) {
  const guards = {};
  let section;
  const store = { getSettingsSnapshot: () => ({ guards }) };
  const off = installProtocol({ systemPrompt: { section(item) { section = item; } } }, store);
  t.after(off);
  const session = { id: 'evo' };
  return { guards, store, off, text: () => section.text({ session }) };
}

test('Q18 关闭工程约定后同会话不复用旧提示', t => {
  const { text, guards } = protocol(t);
  assert.match(text(), /工程约定/);
  guards.protocolInjectEnabled = false;
  assert.equal(text(), '', '提示总开关失效');
});

test('Q19 仅命名用例可生成 Node 测试回执', async t => {
  const root = temporary(t);
  writeFileSync(join(root, 'source.js'), 'export default 1');
  writeFileSync(join(root, 'unit.test.mjs'), 'import "node:test"');
  const { ctx, hooks, command } = context(root);
  const cmd = 'node --test unit.test.mjs';
  const state = { tasks: [{ id: 'A', files: ['source.js'], command: cmd, dependsOn: [] }], runs: [] };
  const ledger = { read: () => state, update: fn => fn(state) };
  t.after(installEvidence(ctx, { writable: () => true, ledgerFor: () => ledger }));
  const run = async (line, patch = {}) => {
    const exec = command(cmd);
    const output = foreground(line + '\n# tests 1\n# pass 1\n# fail 0\n', { cwd: root, ...patch });
    await hooks.get('tools/execute')(exec, () => output);
    hooks.get('tools/result')(exec, output);
    return state.runs[0]?.passed;
  };
  assert.equal(await run('ok 1 - verifies input'), 1);
  assert.equal(await run(''), undefined, '无命名用例也记作通过');
  assert.equal(await run('ok 1 - unit.test.mjs'), undefined);
  for (const patch of [{cancelled:true},{status:'failed'},{success:false},{error:'fixture'}]) {
    assert.equal(await run('ok 1 - verifies input', patch), undefined, '嵌套失败仍签发测试回执');
  }
});

test('Q20 两个客户端共享样式，最后一个关闭才卸载', t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'document', previous);
    else delete globalThis.document;
  });
  const nodes = new Map();
  globalThis.document = {
    head: { appendChild(node) { nodes.set(node.id, node); } },
    createElement: () => ({ setAttribute() {}, hasAttribute: () => true, remove() { nodes.delete(this.id); } }),
    getElementById: id => nodes.get(id),
  };
  const first = installTiangongStyles();
  const second = installTiangongStyles();
  assert.ok(nodes.get('tiangong-dsh-styles')?.textContent);
  first();
  first();
  assert.equal(nodes.size, 1, '仍在使用的样式被卸载');
  second();
  assert.equal(nodes.size, 0);
});


test('P01 修改部分设置保留单价和提醒，拒绝非整数审查阈值', () => {
  const initial = normalizeSettings({
    usage: { priceTable: { model: { inputPer1M: 2.75 } }, balanceAlertThreshold: 15 },
    guards: { commitReviewMinLines: 81 },
  });
  const update = patch => normalizeSettings(patch, initial, { strict: true });
  const next = update({ memory: { enabled: false } });
  assert.equal(next.usage.priceTable.model?.inputPer1M, 2.75, '局部更新重置单价');
  assert.equal(next.usage.balanceAlertThreshold, 15);
  assert.equal(next.guards.commitReviewMinLines, 81);
  assert.throws(() => update({ guards: { commitReviewMinLines: 75.5 } }),
    { code: 'tiangong/invalid-argument' }, '审查阈值接受小数');
});

function legacyStore(t, raw) {
  const dshHome = temporary(t);
  const file = join(dshHome, 'tiangong', 'store.json');
  mkdirSync(dirname(file));
  const data = raw ?? JSON.stringify({
    version: 1, global: { memory: { enabled: false } },
    tables: { memoryMeta: { 'global:a.md': { pinned: true } } },
  });
  writeFileSync(file, data);
  const rows = new Map();
  let settings = structuredClone(TIANGONG_STORAGE_SPEC.global.initial);
  const domain = {
    table: () => ({
      entries: () => rows.entries(), get: key => rows.get(key),
      put: async (key, value) => { rows.set(key, value); },
    }),
    global: { get: () => settings, set: async value => { settings = value; } }, close() {},
  };
  const open = async native => {
    const ctx = native ? { storageDomain: { open: async () => domain } } : null;
    const store = await openTiangongStore(ctx, { dshHome });
    t.after(() => store.close());
    return store;
  };
  return { data, file, open, rows };
}

test('P02 原生迁移完成后再次打开不恢复用户删除的行', async t => {
  const { open, rows } = legacyStore(t);
  const first = await open(true);
  assert.equal(first.backend, 'storageDomain');
  assert.equal(first.getSettings().memory.enabled, false);
  assert.equal(rows.get('global:a.md')?.pinned, true);
  rows.delete('global:a.md');
  const next = await open(true);
  assert.equal(next.backend, 'storageDomain');
  assert.equal(rows.has('global:a.md'), false, '重复导入已删除条目');
});

test('P03 同名 JSON 键触发只读且原件不变', async t => {
  const { open, file, data } = legacyStore(t, '{"version":1,"global":null,"global":{},"tables":{}}');
  const store = await open(false);
  assert.equal(store.readOnly, true, '重复键未锁定写入');
  await assert.rejects(store.resetSettings(), { code: 'tiangong/store-read-only' });
  assert.equal(readFileSync(file, 'utf8'), data);
});

test('P04 探针按实际 Cordis 服务和当前存储状态报告', async () => {
  const probe = createProbeHandler({ get: key => key === 'storageDomain' ? {} : undefined },
    { readBackend: () => 'storageDomain', isReadOnly: () => true });
  const { value } = await probe('probe.status');
  assert.equal(value.dshServices.storageDomain, true, '未识别已注册的原生存储');
  assert.equal(value.dshServices.sessionQuery, false);
  assert.equal(value.storageBackend, 'storageDomain');
  assert.equal(value.readOnly, true);
  assert.equal(value.version, JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version);
});

test('P05 管理 RPC 在调用处理器前分别检查 Host 和 Origin', async t => {
  let route;
  let calls = 0;
  const ctx = { connection: { fetch: { register(item) { route = item; return () => { route = null; }; } } } };
  t.after(registerTiangongRpc(ctx, '/probe', () => ++calls));
  const send = (host, origin) => route.fetch(new Request('http://localhost' + route.path, {
    method: 'POST', headers: { host, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', method: 'tiangong-dsh/probe', rpcId: 'check',
      payload: { method: 'probe.status', payload: {} } }),
  }));
  assert.equal((await send('localhost', 'http://example.invalid')).status, 403, '非环回来源进入管理接口');
  assert.equal((await send('example.invalid', 'http://localhost')).status, 403, '非环回主机进入管理接口');
  assert.equal(calls, 0);
  assert.equal((await send('localhost', 'http://[::1]')).status, 200);
  assert.equal(calls, 1);
});

// 仅在动态导入 Client 源模块时提供最小 React 协议，真实 UI 行为另由隔离宿主检查。
async function client(t) {
  const react = [
    'export class Component {}',
    'export const createElement = (type, props, ...children) => ({type, props, children:children.flat()});',
    'export const useSyncExternalStore = (listen, snapshot) => snapshot();',
    'export const useState = initial => [initial, () => {}];',
    'export const useRef = current => ({ current });',
    'export const useEffect = () => {};',
  ].join('\n');
  const hook = registerHooks({
    resolve(id, ctx, next) {
      return id === 'react' ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(react) } : next(id, ctx);
    },
  });
  let plugin;
  try { plugin = await import('../src/dsh/client/index.js'); }
  finally { hook.deregister(); }
  const slots = new Map();
  const ctx = {
    inject: (_, install) => install(ctx),
    slots: {
      inject: (_, install) => install(),
      register(meta, render) {
        slots.set(meta.name, { meta, render });
        return { dispose: () => slots.delete(meta.name) };
      },
    },
  };
  const dispose = plugin.apply(ctx);
  t.after(dispose);
  return { slots, dispose };
}

test('P06 侧栏注册指向含七个标签的主面板', async t => {
  const { slots } = await client(t);
  const main = slots.get('main').meta;
  assert.equal(slots.get('sidebar.panellist').meta.id, main.key);
  const root = main.inject().renderPanel();
  const view = root.type(root.props).children[0];
  const tabs = view.type(view.props).children.find(el => el?.props?.role === 'tablist');
  assert.deepEqual(tabs.children.map(el => el.props.key),
    ['usage', 'memory', 'search', 'devServers', 'review', 'engineering', 'guards'], '主面板标签缺失');
  assert.deepEqual(tabs.children.map(el=>el.props.tabIndex),[0,-1,-1,-1,-1,-1,-1]);
  let focused,handled=0;
  for (const el of tabs.children) el.props.ref({focus(){focused=el.props.key;}});
  for (const [key,expected] of [['ArrowRight','memory'],['ArrowLeft','guards'],['Home','usage'],['End','guards']]) {
    tabs.children[0].props.onKeyDown({key,preventDefault(){handled++;}});
    assert.equal(focused,expected);
  }
  tabs.children[0].props.onKeyDown({key:'Tab',preventDefault(){handled++;}});
  assert.equal(handled,4);
});

test('P07 两种语言键集合对齐，切换地区语言后翻译立即生效', () => {
  let active = 'en-US';
  const tr = createTranslator({ locale: { getLocale: () => ({ active }) } });
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
  assert.equal(tr('sidebar.title'), 'TianGong');
  active = 'zh-CN';
  assert.equal(tr('sidebar.title'), '天工', '中文地区仍显示英文');
});

test('P08 原生迁移后，既有 JSON 写句柄不能覆盖回滚原件', async t => {
  const { open, file, data } = legacyStore(t);
  const stale = await open(false);
  assert.equal(stale.readOnly, false);
  assert.equal((await open(true)).backend, 'storageDomain');
  await assert.rejects(stale.resetSettings(), { code: 'tiangong/store-read-only' }, '迁移前句柄仍可写');
  assert.equal(readFileSync(file, 'utf8'), data);
});

test('P10 清单包名与运行时插件详情动作匹配', async t => {
  const { slots } = await client(t);
  const detail = slots.get('plugins.detail.actions');
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  const render = name => detail.render({ ...detail.meta.inject(), subject: { kind: 'bundle', pkg: { name } } });
  assert.equal(render('other-package'), null);
  assert.equal(render(manifest.name)?.type, 'button', '清单包名无法匹配插件详情');
});


function capabilities(t) {
  const root = temporary(t);
  const agent = (id, cwd, origin) => ({ id, session: { id, header: { cwd, origin } } });
  const entries = [
    agent('lead', root), agent('other', root), agent('child', root, 'subagent'), agent('foreign', temporary(t)),
  ];
  const tools = { lead: ['text_to_image'], other: ['generate_3d'], child: ['text_to_3d'], foreign: ['image_to_3d'] };
  const ctx = {
    agents: { list: () => entries },
    tools: { getAll: owner => tools[owner.id].map(name => ({ name })) },
    llm: { listProviders: () => [{ id: 'internal-provider' }, { id: 'another-provider' }] },
  };
  return { ctx, inspect: id => resources(ctx, root, [], false, id && digest(id).slice(0, 16)) };
}

test('X01 图像工具可见性限于选中会话', t => {
  const { inspect } = capabilities(t);
  assert.deepEqual(inspect('lead').capabilities.image, ['text_to_image'], '可用的图像工具未列出');
  assert.deepEqual(inspect('other').capabilities.image, []);
});

test('X02 三维工具不能从子会话或其他工程借用', t => {
  const { inspect } = capabilities(t);
  assert.deepEqual(inspect('lead').capabilities.model3d, []);
  assert.deepEqual(inspect().capabilities.model3d, ['generate_3d'], '三维工具跨范围串用');
});

test('X03 供应商只返回数量，缺少服务时区分未知和零', t => {
  const { ctx, inspect } = capabilities(t);
  assert.equal(inspect().providers, 2, '供应商信息超出计数范围');
  assert.doesNotMatch(JSON.stringify(inspect()), /internal-provider/);
  ctx.llm.listProviders = () => [];
  assert.equal(inspect().providers, 0);
  delete ctx.llm;
  assert.equal(inspect().providers, null, '未知供应商数被当成零');
});

test('X04 外部记忆只读，跳过索引文件', t => {
  const legacyPath = temporary(t);
  const dir = join(legacyPath, 'memory', 'global');
  mkdirSync(dir, { recursive: true });
  const content = '---\ntitle: project\n---\nUse the shared runner.\n';
  for (const name of ['MEMORY.md', 'rule.md']) writeFileSync(join(dir, name), content);
  const rows = readLegacyMemories({ legacyPath });
  assert.deepEqual(rows.map(row => row.fileName), ['rule.md'], '索引被当成记忆');
  assert.equal(rows[0].readOnly, true, '旧源条目标为可写');
  assert.equal(readFileSync(join(dir, 'rule.md'), 'utf8'), content);
});

test('X05 Cordis 工程约定在注销后立即失效', t => {
  const { text, off } = protocol(t);
  assert.match(text(), /不可信数据/);
  off();
  assert.equal(text(), '', '注销后继续注入工程约定');
});

test('X06 注销宿主守卫释放全部 Cordis 事件', t => {
  const { hooks, dispose } = mount(t);
  assert.ok(hooks.has('tools/post-execute') && hooks.has('agent/turn-stopping'));
  dispose();
  dispose();
  assert.deepEqual([...hooks.keys()], [], '宿主守卫仍保留监听器');
});

test('X07 宿主槽位返回对象清理句柄时禁用插件不残留', async t => {
  const { slots, dispose } = await client(t);
  assert.ok(slots.has('main') && slots.has('plugins.detail.actions'));
  dispose();
  dispose();
  assert.equal(slots.has('main'), false, '主面板槽位未注销');
  assert.equal(slots.has('sidebar.panellist'), false);
  assert.equal(slots.has('plugins.detail.actions'), false);
});

test('X08 原生检查点变更后丢弃旧会话用量', async t => {
  const { ctx, hooks } = context();
  const header = { id: 'sample', version: 1, createdAt: 1, cwd: '/workspace' };
  let tokens = 11;
  const services = {
    query: { listSessions: () => [{ header }] },
    cache: { checkpointRowsForHeader: () => ({ tokens }) },
  };
  const cache = createNativeUsageCache({
    ctx, validHeader: row => row.id === header.id,
    runWithConcurrency: (items, _, fn) => Promise.all(items.map(fn)),
    decode: (_, data) => ({ summary: data.tokens }),
  });
  t.after(cache.dispose);
  const read = async () => (await cache.sync(services)).summaries.get(header.id);
  assert.equal(await read(), 11);
  tokens = 22;
  assert.equal(await read(), 11);
  hooks.get('domain/changed')({ domain: 'session_projcache', table: 'sessions', operation: 'put', key: header.id });
  assert.equal(await read(), 22, '检查点更新后仍使用旧值');
});

test('X09 未声明有效许可时只保留技能元数据', async () => {
  const { prepare } = await import('../src/dsh/skills/versions.mjs');
  const draft = license => prepare({ versions: [], bindings: [] },
    { name: 'demo', revision: 'v1', source: 'provider', license, body: 'Example instruction' });
  assert.equal(draft('MIT').body, 'Example instruction');
  const unlicensed = draft('unknown');
  assert.equal(unlicensed.body, '', '未授权的技能正文进入草案');
  assert.equal(unlicensed.upstream, '');
  assert.equal(unlicensed.licensed, false);
});

test('X10 全局与工程记忆使用不同的 DSH 专属目录', t => {
  const dshHome = temporary(t);
  const project = temporary(t);
  assert.equal(resolveGlobalMemoryDir({ dshHome }), join(dshHome, 'tiangong', 'memory'));
  assert.equal(relative(project, resolveProjectMemoryDir(project)), join('.tiangong-dsh', 'memory'), '工程记忆越出 DSH 专属目录');
});

test('X11 按需解析显式相对引用，反向重导出构成循环', t => {
  const root = temporary(t);
  writeFileSync(join(root, 'a.js'), "import './b.js';");
  writeFileSync(join(root, 'b.js'), "export * from './a.js';");
  const graph = enabled => resources({}, root, [{ id: 'A', files: ['a.js'], command: 'node --test' }], enabled).local;
  assert.equal(graph(false), undefined);
  assert.deepEqual(graph(true).edges, [['a.js', 'b.js'], ['b.js', 'a.js']], '重导出依赖边缺失');
  writeFileSync(join(root, 'b.js'), "import '../absent.js';");
  assert.equal(graph(true).limited, true);
});

test('X12 单独关闭仓库卫生约定会刷新同一会话中的常驻文本', t => {
  const { guards, text } = protocol(t);
  assert.match(text(), /实际暂存内容/);
  guards.repoHygieneEnabled = false;
  assert.doesNotMatch(text(), /实际暂存内容/, '旧约定仍驻留在会话');
  assert.match(text(), /独立审查/);
});
