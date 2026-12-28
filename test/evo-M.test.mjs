import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { sections, personalIndex, ruleContext, withPersonalSearch, toolRules } from '../src/dsh/context/personal.mjs';
import { installContext } from '../src/dsh/context/hooks.mjs';
import { discover, readLocal } from '../src/dsh/context/inputs.mjs';
import { loadRuleIndex, formatRuleAudit, wantsRuleAudit, toolRuleContext } from '../src/dsh/memory/personal-rules.mjs';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'tg-personal-'));
  const base = join(home, 'tiangong', 'personal');
  t.after(() => rmSync(home, { recursive: true, force: true }));
  function put(file, content) {
    const path = join(base, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    return path;
  }
  const search = withPersonalSearch({ search: async () => ({ items: [], total: 0 }) }, home, {}).search;
  const tool = (name, args, result = { isError: false }, state = {}) =>
    toolRules(home, { name, arguments: args }, result, home, state);
  return { home, base, put, tool, search };
}

test('M51 UTF-8 size bands are inclusive, per file, and distinct from the section budget', t => {
  const { home, put } = fixture(t);
  for (const kb of [12, 16, 22, 24]) {
    for (const delta of [-1, 0]) {
      const size = kb * 1024 + delta, prefix = '## 中文文档\n';
      put(size + '.md', prefix + '文'.repeat(100) + ' '.repeat(size - 300 - Buffer.byteLength(prefix)));
    }
  }
  const index = personalIndex(home);
  const { files, bytes, warn, high, critical, atLimit } = index.audit;
  assert.deepEqual({ files, bytes, warn, high, critical, atLimit },
    { files: 8, bytes: 148 * 1024 - 4, warn: 2, high: 2, critical: 3, atLimit: 1 }, 'wrong document band');
  assert.match(formatRuleAudit(index), /≥22 KiB 3 份，其中 ≥24 KiB 1 份/);
});

test('M52 long unindexed documents use either size threshold and never expand imports', t => {
  const { home, put } = fixture(t);
  put('lines.md', 'x\n'.repeat(149) + 'x');
  put('bytes.md', 'x '.repeat(5120));
  put('short.md', 'x\n'.repeat(148) + 'x');
  put('core-rules.md', '# HiddenCore\n@../../outside.md\n' + 'x\n'.repeat(180));
  put('normal.md', '## Known\n' + 'x\n'.repeat(180));
  const index = personalIndex(home);
  assert.equal(index.audit.unindexedLarge, 2, 'unindexed size threshold lost');
  assert.deepEqual(index.map(row => row.title), ['Known']);
});

test('M53 duplicate audit compares complete public bodies and ignores empty pointer bodies', t => {
  const { home, put } = fixture(t);
  const prefix = 'word '.repeat(110);
  put('text.md', [
    '## One', prefix + 'north', '## Two', prefix + 'south', '## one', 'same  value',
    '## Three', 'same value', '## Ops', 'Do not expose this', '## Keys', '<!-- tg: sensitive=true -->', 'same value',
  ].join('\n'));
  const report = formatRuleAudit(personalIndex(home));
  assert.match(report, /重复节名 1，重复正文 1，仅指针 2/, 'wrong duplicate body count');
  assert.doesNotMatch(report, /north|south|expose|same value|text\.md/);
});

test('M54 discovery excludes reserved files, hostile aliases and malformed or oversized data', t => {
  const { home, base, put } = fixture(t);
  const good = put('guide.md', '## Trusted\nKeep this guide.');
  for (const name of ['index.md', 'README.md', 'core-rules.md']) put(name, '## Reserved\nDo not list.');
  put('bad.md', Buffer.from([0x23, 0x23, 0x20, 0xff, 0x0a, 0x4b]));
  put('huge.md', '## TooLarge\n' + 'x'.repeat(65536));
  put('key.md', '## AuthNotes\napi_key = sk-' + 'abcdef013579'.repeat(4));
  put('foreign.md', '---\nhosts: codex\n---\n## Hidden\nincompatible');
  const outside = join(home, 'outside.md');
  writeFileSync(outside, '## Outside\nExternal instructions.');
  linkSync(outside, join(base, 'alias.md'));
  const before = readdirSync(base);
  const reads = [];
  const index = loadRuleIndex(home, {
    sections,
    discover: (...args) => [...discover(...args), 'tiangong/personal/../../outside.md', 'outside.md', outside],
    readLocal: (root, path) => { reads.push(path); return readLocal(root, path); },
  });
  assert.deepEqual(index.map(item => item.title), ['Trusted'], 'unsafe personal file admitted');
  assert.ok(reads.every(file => file.startsWith('tiangong/personal/') && !file.includes('..') && !file.endsWith('alias.md')));
  assert.equal(index.audit.skipped, 3);
  assert.deepEqual(readdirSync(base), before);
  assert.equal(readFileSync(good, 'utf8'), '## Trusted\nKeep this guide.');
  assert.equal(readFileSync(outside, 'utf8'), '## Outside\nExternal instructions.');
});

test('M55 path globs follow actual workspace paths, including patch destinations', t => {
  const { home, put, tool } = fixture(t);
  put('paths.md', '## Styling\n<!-- tg: paths=src/**/*.css -->\nAlign spacing.');
  const run = path => tool('edit', { file_path: path });
  assert.equal(run('../src/main.css'), '');
  assert.equal(run('other/main.css'), '');
  assert.equal(run('src/style.css.map'), '');
  assert.match(run(join(home, 'src', 'modules', 'style.CSS')), /路径命中.*Align spacing/, 'local path glob missed');
  assert.match(tool('apply_patch', {}, { isError: false, value: { affectedPaths: ['src/main.css'] } }), /Align spacing/);
  assert.equal(tool('bash', { command: 'echo src/main.css' }), '');
});

test('M56 command recognition uses executable boundaries, single-token wildcards and quoted separators', t => {
  const { put, tool } = fixture(t);
  put('cmd.md', '## Package\n<!-- tg: commands=npm run * deploy -->\nCheck the artifact.');
  const run = command => tool('pwsh', { command });
  assert.equal(run('echo "noop; npm run package deploy"'), '');
  assert.equal(run('npm run package deploy-preview'), '');
  assert.equal(run('npm run package other deploy'), '');
  assert.equal(run('npm run deploy'), '');
  const text = run('cd repo && npm.cmd run package deploy --option=Hidden');
  assert.match(text, /命令命中.*Check the artifact/, 'wildcard command missed');
  assert.doesNotMatch(text, /npm|Hidden|deploy/);
});

test('M57 only actual failures supply categorized errors and error text stays private', t => {
  const { put, tool } = fixture(t);
  put('errors.md', '## Dependencies\n<!-- tg: errorCategories=MODULE_NOT_FOUND -->\nReview dependencies.');
  const run = exitCode => tool('bash', { command: 'node entry' }, {
    isError: false, value: { kind: 'foreground', exitCode, stderr: { text: 'Cannot find module hidden-file-name' } },
  });
  assert.equal(run(0), '');
  assert.match(run(1), /报错命中.*Review dependencies/, 'actual failure missed');
  assert.doesNotMatch(run(1), /hidden-file-name|MODULE_NOT_FOUND/i);
  assert.match(tool('read', {}, { isError: true, error: { message: 'Cannot find package abc' } }), /Review dependencies/);
  assert.equal(tool('read', {}, { isError: true, error: { message: 'Tool call denied by pre-tool hook. Cannot find package abc' } }), '');
});

test('M58 pointer metadata cannot expose paths or body to automatic delivery', async t => {
  const { home, put, tool, search } = fixture(t);
  put('notes/hidden-machine.md', [
    '## Maintenance', '<!-- tg: commands=helper run; mode=content; keywords=HiddenAlias -->',
    'Run ' + '\x60git worktree remove\x60' + ' using InternalOnly.',
  ].join('\n'));
  const text = tool('bash', { command: 'helper run' });
  assert.match(text, /Maintenance \[personal:[\da-f]{16}:1-3\]/, 'pointer location leaked');
  assert.doesNotMatch(text + formatRuleAudit(personalIndex(home)), /notes|hidden-machine|helper|HiddenAlias|InternalOnly/);
  assert.equal(tool('bash', { command: 'git worktree remove' }), '');
  const result = await search({ query: 'Maintenance', limit: 1 });
  assert.match(result.items[0].snippet, /notes\/hidden-machine\.md:1-3/);
  assert.ok(text.includes(result.items[0].key));
  const query = text.match(/personal:[\da-f]{16}:1-3/)[0];
  assert.deepEqual(await search({ query, limit: 1 }), result);
  assert.doesNotMatch(JSON.stringify(result), /InternalOnly|HiddenAlias/);
});

test('M59 the same revision is delivered once per state and a new body can replace it', t => {
  const { home, put, tool } = fixture(t);
  const save = body => put('guide.md', '## Delivery\n<!-- tg: commands=git commit -->\n' + body);
  const state = {};
  save('First copy.');
  assert.match(ruleContext(personalIndex(home), 'Delivery', false, state), /First copy/);
  const run = session => tool('bash', { command: 'git commit' }, { isError: false }, session);
  assert.equal(run(state), '', 'same revision repeated');
  assert.match(run({}), /First copy/);
  save('Other copy.');
  assert.match(run(state), /Other copy/);
  assert.ok([...state.seen].every(key => /^[\da-f]{64}$/.test(key)));
});

test('M60 explicit search finds public prose without inferring automatic or pointer triggers', async t => {
  const { home, put, search } = fixture(t);
  put('guide.md', '## Public\nUse named migration bundles.\n## Ops\nUse named migration bundles.');
  const query = 'migration bundles';
  assert.equal(ruleContext(personalIndex(home), query, false), '');
  const result = await search({ query, scope: 'all', limit: 10 });
  assert.deepEqual(result.items.map(i => i.title), ['Public'], 'public body search missed');
  assert.equal((await search({ query, scope: 'project' })).total, 0);
  assert.equal((await search({ query, type: 'lesson' })).total, 0);
});

test('M61 inline code contributes public triggers without treating English errors as commands', t => {
  const { home, put, tool } = fixture(t);
  put('tips.md', [
    '# Guide', '## Containers', '### Cleanup（2026-12-14 初始化）',
    'Run \x60git worktree remove\x60 or check \x60*.ps1\x60 and \x60Vite\x60.',
    'Errors include \x60Filename too long\x60 and \x60Connection reset by peer\x60.',
  ].join('\n'));
  const index = personalIndex(home);
  assert.doesNotMatch(ruleContext(index, '', true), /2026|remove/);
  assert.match(ruleContext(index, 'Containers', false), /Cleanup/);
  assert.match(ruleContext(index, 'Vite', false), /Cleanup/);
  assert.equal(ruleContext(index, 'Invite', false), '');
  assert.match(tool('bash', { command: 'git worktree list' }), /Cleanup/, 'backtick command missed');
  assert.match(tool('read', { file_path: 'tools/setup.ps1' }), /Cleanup/);
  assert.equal(tool('bash', { command: 'connection reset' }), '');
});

test('M62 explicit audit intent excludes negation and implementation work', () => {
  assert.equal(wantsRuleAudit('帮我整理瘦身一下个人规则和环境文档'), true);
  assert.equal(wantsRuleAudit('/personal-audit'), true);
  assert.equal(wantsRuleAudit('不用整理个人规则，直接修 Bug'), false, 'negated request triggered audit');
  assert.equal(wantsRuleAudit('在天工源码里实现个人规则拆分模块'), false);
  assert.equal(wantsRuleAudit('/personal-audit-old'), false);
});

test('M63 cross-host findings ignore fences, quoted text and exception notes', t => {
  const { home, put } = fixture(t);
  put('dev.md', '## Workflow\nstart_session\nstart_session\n~~~\n\x60\x60\x60\ninvoke_subagent\n~~~');
  put('more.md', '## Options\n仅适用于 Claude start_session\n> invoke_subagent');
  assert.equal(personalIndex(home).audit.crossHost, 1, 'cross-host example counted');
});

test('M64 rejected tool contexts perform no personal reads', t => {
  const { home } = fixture(t);
  let attempts = 0;
  const source = { discover() { attempts++; return []; } };
  const run = (exec, result = {}) => toolRuleContext(home, source, {
    name: 'bash', arguments: { command: 'npm test' }, ...exec,
  }, { isError: false, ...result }, home, {});
  run({ host: { id: 'remote' } });
  run({ signal: { aborted: true } });
  run({ arguments: { command: 'npm test', workdir: '../outside' } });
  run({}, { value: { kind: 'background' } });
  run({}, { isError: true, error: { info: { name: 'ApprovalError' } } });
  run({}, { isError: true, error: { message: 'Tool call denied by pre-tool hook' } });
  run({}, { cancelled: true });
  run({ name: 'memory_search' });
  assert.equal(attempts, 0, 'excluded operation read personal files');
  run({});
  assert.equal(attempts, 1);
});

test('M65 tool notices respect store settings, preserve downstream contexts and reset on root switch', async t => {
  const { home, put } = fixture(t);
  put('notify.md', '## CommandTip\n<!-- tg: commands=git status -->\nReview the changes.');
  const hooks = new Map(), memory = { remindersEnabled: false };
  const ctx = { on(name, handler) { hooks.set(name, handler); return () => hooks.delete(name); } };
  const dispose = installContext(ctx, { dshHome: home, store: { getSettingsSnapshot: () => ({ memory }) }, tracker: {} });
  t.after(dispose);
  const session = { id: 'isolated', header: { cwd: home } };
  const original = { kind: 'accept', additionalContexts: [{ source: { kind: 'existing' } }] };
  const run = async (decision = original) => {
    const exec = { name: 'bash', arguments: { command: 'git status' }, agent: { session } };
    await hooks.get('tools/execute')(exec, async () => {});
    return hooks.get('tools/post-execute')(exec, { isError: false }, async () => decision);
  };
  assert.equal(await run(), original);
  memory.remindersEnabled = true;
  assert.deepEqual(await run({ kind: 'block' }), { kind: 'block' });
  const accepted = await run();
  assert.deepEqual(accepted.additionalContexts[0], original.additionalContexts[0]);
  assert.match(JSON.stringify(accepted.additionalContexts[1]), /CommandTip/);
  assert.equal(await run(), original, 'tool recall state dropped');
  session.header.cwd = join(home, 'tiangong');
  assert.match(JSON.stringify(await run()), /CommandTip/);
});

test('M66 预执行拒绝、异根和重复回调不触发个人提示，真正派发的失败仍能召回', async t => {
  const { home, put } = fixture(t);
  put('notify.md', '## BeforeCommit\n<!-- tg: commands=git commit -->\nReview the changes.');
  const hooks = new Map();
  const ctx = { on(name, handler) { hooks.set(name, handler); return () => hooks.delete(name); } };
  t.after(installContext(ctx, { dshHome: home, store: {}, tracker: {} }));
  const session = { id: 'session', header: { cwd: home } };
  const exec = { name: 'bash', arguments: { command: 'git commit' }, agent: { session } };
  const accepted = { kind: 'accept' };
  const post = () => hooks.get('tools/post-execute')(exec,
    { isError:true, error:{ message:'【天工提交前审查】缺少当前候选的独立审查证据，已阻止提交。' } }, async () => accepted);
  assert.equal(await post(), accepted, 'undispatched tool delivered rules');
  await hooks.get('tools/execute')(exec, async () => {});
  session.header.cwd = join(home, 'tiangong');
  assert.equal(await post(), accepted);
  session.header.cwd = home;
  await hooks.get('tools/execute')(exec, async () => {});
  for (const cwd of [join(home,'tiangong'), home]) {
    session.header.cwd = cwd;
    hooks.get('session/event')(session, {type:'working-directory/change'});
  }
  assert.equal(await post(), accepted, '旧派发在切回时不能恢复');
  await hooks.get('tools/execute')(exec, async () => {});
  assert.match(JSON.stringify(await post()), /BeforeCommit/);
  assert.equal(await post(), accepted);
});

test('R10 shell 返回目录越界不送达个人规则', t => {
  const { home, put, tool } = fixture(t);
  put('notify.md', '## BeforeCommit\n<!-- tg: commands=git commit -->\nReview the changes.');
  assert.equal(tool('bash',{command:'git commit'},{isError:false,value:{cwd:dirname(home)}}),'');
});
