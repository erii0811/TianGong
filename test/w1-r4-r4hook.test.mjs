/** W1 第四轮，排队提醒与情境命中共用预算，Git 输出选项和重定向分别判断。 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { EVOLUTION_SCHEMA_VERSION } from '../src/core/evolution-contract.mjs';
import { publishExternalDeliveryIds } from '../src/core/external-delivery-state.mjs';
import { getPendingSignalsPath } from '../src/core/friction-log.mjs';
import { isLikelyMutatingCommand } from '../src/core/memory-delivery-format.mjs';
import { redactCredentialText } from '../src/core/privacy-redact.mjs';
import { loadSettings } from '../src/core/settings.mjs';
import { getStateKey, getStatePath } from '../src/core/state.mjs';
import { updateTiangongConfig } from '../src/core/tiangong-home.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import {
  applyMemoryDeliveryPreToolUse, clearMemoryIndexHookCache,
  evaluateMemoryDeliveryPreInvocation, getMemoryIndexPathForHook
} from '../src/modules/quota-guard/memory-delivery.mjs';

function queued(t, { external = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tg-r4hook-'));
  t.after(() => {
    clearMemoryIndexHookCache();
    rmSync(root, { recursive: true, force: true });
  });
  const dataDir = join(root, 'data');
  const appDataDir = join(root, 'app');
  const workspace = join(root, 'workspace');
  for (const dir of [dataDir, appDataDir, workspace]) mkdirSync(dir);
  const ctx = {
    dataDir, appDataDir, agConfigRoot: join(root, 'config'), tiangongHome: join(root, 'memory'),
    now: Date.now(), settings: loadSettings({ dataDir })
  };
  assert.equal(updateTiangongConfig({ imports: { claude: { enabled: external } } }, ctx).ok, true);
  const hash = workspaceHash(workspace);
  const index = getMemoryIndexPathForHook(hash, ctx);
  mkdirSync(dirname(index), { recursive: true });
  const pathHit = { id: 1, tier: 'T2', memoryType: 'lesson', title: '目录约束', pathGlobs: ['src/**/*.mjs'] };
  const cmdHit = { id: 2, tier: 'T2', memoryType: 'project', title: '构建提醒', commands: ['npm run build'], pathGlobs: ['src/**/*.mjs'] };
  const put = entries => writeFileSync(index, JSON.stringify({ schemaVersion: EVOLUTION_SCHEMA_VERSION, workspaceHash: hash, entries }));
  put([pathHit, cmdHit, ...(external ? [{ ...cmdHit, id: 3, sourceType: 'external', title: '旧来源' }] : [])]);
  if (external) publishExternalDeliveryIds(index, dataDir, [3]);
  const transcriptPath = join(root, 'turn.jsonl');
  const tool_calls = [{ name: 'edit_file', args: { TargetFile: join(workspace, 'src', 'core', 'demo.mjs') } }];
  writeFileSync(transcriptPath, JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls }) + '\n');
  const payload = { conversationId: 'demo', rootConversationId: 'demo', workspacePaths: [workspace], invocationNum: 2, transcriptPath };
  const toolCall = { name: 'run_command', args: { CommandLine: 'npm run build' } };
  assert.deepEqual(applyMemoryDeliveryPreToolUse({ ...payload, toolCall }, ctx, { decision: 'allow' }), { decision: 'allow' });
  const key = 'demo::memoryDelivery';
  const state = () => getStateKey(key, ctx);
  assert.equal(state().pending.length, external ? 2 : 1);
  const file = getStatePath(dataDir, key);
  const signal = getPendingSignalsPath(dataDir);
  const run = (nowPerf = () => 0, onPrepare = () => {}) => {
    const result = evaluateMemoryDeliveryPreInvocation(payload, {
      ...ctx,
      prepareSystemMessage(text) {
        const message = redactCredentialText(text);
        onPrepare(message);
        return { systemMessage: { systemMessage: message } };
      }
    }, { nowPerf });
    return (result.injectSteps || []).map(s => s.systemMessage.systemMessage);
  };
  const events = () => readFileSync(signal, 'utf8').trim().split('\n').map(line => {
    const { payload: p } = JSON.parse(line);
    return [p.ids, p.mode, p.trigger.kind];
  });
  return {
    run, state, file, signal, events, removeExternal: () => put([pathHit, cmdHit]),
    replaceQueued: updates => put(updates ? [{ ...cmdHit, ...updates, pathGlobs: [] }] : [])
  };
}

test('非阻断提醒排队后降档、撤销模式或移除记忆，取消待送且不虚记送达', t => {
  for (const updates of [{ tier: 'T0' }, { tier: 'T1' }, { commands: ['npm test'] }, null]) {
    const f = queued(t);
    f.replaceQueued(updates);
    assert.deepEqual(f.run(), []);
    assert.deepEqual(f.state().pending, []);
    assert.deepEqual(f.state().reminded, []);
    assert.equal(existsSync(f.signal), false);
  }
});

test('排队后过时与正文更新，投递时按当前索引重新渲染', t => {
  const f = queued(t);
  f.replaceQueued({ health: 'outdated', title: '构建环境变更', guidance: '重新安装依赖' });
  const steps = f.run();
  assert.equal(steps.length, 1);
  assert.match(steps[0], /待核实.*构建环境变更/);
  assert.match(steps[0], /重新安装依赖/);
  assert.doesNotMatch(steps[0], /构建提醒/);
  assert.deepEqual(f.events(), [[[2], 'after_tool', 'command']]);
});

function assertBoth(f, steps) {
  assert.equal(steps.length, 2);
  assert.match(steps[0], /#2 \[project\]/);
  assert.match(steps[1], /#1 \[lesson\]/);
  assert.deepEqual(f.state().pending, []);
  assert.deepEqual(f.state().reminded, ['2', '1']);
  assert.deepEqual(f.run(), []);
  assert.deepEqual(f.events(), [[[2], 'after_tool', 'command'], [[1], undefined, 'path']]);
}

test('W1R4-24 待送与路径命中一次提交，首条记账不再占用下一条的计算时间', t => {
  const f = queued(t);
  let locked = false;
  const steps = f.run(() => {
    if (existsSync(f.signal)) return 8.001;
    if (existsSync(f.file + '.lock')) locked = true;
    return locked ? 8 : 0;
  });
  assert.equal(locked, true);
  assertBoth(f, steps);
});

test('W1R4-24 第二条出口或锁内超时均保留队列和原状态，重试只送一次', t => {
  const f = queued(t);
  const before = readFileSync(f.file);
  let prepared = 0;
  assert.deepEqual(f.run(() => prepared === 2 ? 8.001 : 0, () => { prepared++; }), []);
  assert.equal(prepared, 2);
  assert.deepEqual(readFileSync(f.file), before);
  assert.deepEqual(f.run(() => existsSync(f.file + '.lock') ? 8.001 : 0), []);
  assert.deepEqual(readFileSync(f.file), before);
  assert.equal(existsSync(f.signal), false);
  assertBoth(f, f.run());
});

test('W1R4-24 准备两组提醒期间原件变化，不另取快照单独提交第二组', t => {
  const f = queued(t);
  const changed = readFileSync(f.file, 'utf8') + ' ';
  let prepared = 0;
  assert.deepEqual(f.run(() => 0, () => {
    if (++prepared === 1) writeFileSync(f.file, changed);
  }), []);
  assert.equal(readFileSync(f.file, 'utf8'), changed);
  assert.equal(existsSync(f.signal), false);
  assertBoth(f, f.run());
});

test('W1R4-24 预算将尽时优先提交已准备的待送提醒，新命中留待下次', t => {
  const f = queued(t);
  let clock = 0;
  const first = f.run(() => clock, () => { clock = 7; });
  assert.equal(first.length, 1);
  assert.match(first[0], /#2 \[project\]/);
  assert.deepEqual(f.state().reminded, ['2']);
  assert.deepEqual(f.events(), [[[2], 'after_tool', 'command']]);
  assertBoth(f, [...first, ...f.run()]);
});

test('W1R4-24 旧队列重复编号只送一次，已移除的外部来源不送也不记账', t => {
  const f = queued(t, { external: true });
  f.removeExternal();
  const prior = JSON.parse(readFileSync(f.file));
  const meta = prior.keys['demo::memoryDelivery'];
  meta.reminded = [];
  meta.pending.push(meta.pending[0]);
  writeFileSync(f.file, JSON.stringify(prior));
  const steps = f.run();
  assert.doesNotMatch(steps.join(''), /旧来源/);
  assert.equal(steps.join('').split('#2 [').length - 1, 1);
  assertBoth(f, steps);
});

function check(commands, expected) {
  assert.deepEqual(commands.filter(c => isLikelyMutatingCommand(c) !== expected), []);
}

test('W1R4-42 Git 引号外紧贴短横或等号的文件重定向属于改动', () => {
  check([
    'git diff --stat -->stats.txt', 'git log --format=%h->log.txt', 'git log -1 --format=>log.txt',
    'git -C "demo repo" log -1 --format=>>"log file"', 'git diff -- --output=readme->result.txt',
    'cmd /c "git diff --stat -->stats.txt"', 'bash -c "git log -1 --format=>log.txt"',
    'git diff 2>&1 --stat -->log.txt', 'git -C demo diff --stat -->>stats.txt',
    'git log --format=%h->NUL >log.txt', 'git status | git.exe log --format=>log.txt',
    'powershell -Command "Remove-Item demo.txt" "# ok"', "powershell -Command 'echo hi' '; Remove-Item demo.txt'"
  ], true);
  check([
    'git log --format="%h->%s"', "git log --format='=>'", 'git diff -- "a->b"', 'git status # -->log',
    'cmd /c git log --format="%h->%s"', 'cmd /c git diff -- "path->name"',
    'git diff --stat -->NUL', 'git log --format=>>/dev/null', 'git log --format=%h->&2',
    'node -e "console.log([1].map(x=>x+1))"', "Write-Output @'\ngit log --format=>x\n'@"
  ], false);
});

test('W1R4-43 Git 的独立双短横之后只按路径判断，外层重定向仍有效', () => {
  check([
    'git diff -- --output=readme', 'git diff -- --output file', 'git log -- "--output=demo file"',
    'git -C demo show HEAD -- --output=x', 'git diff -- --out=example', 'git diff -- --out-file notes',
    'git archive HEAD -- -o path', 'git format-patch --stdout -1 -- --output-directory=src',
    'cmd /c git diff -- --out=file', 'pwsh -c git log -- --out-file',
    'git diff -- --output=x >NUL 2>&1', 'bash -c "git diff -- --output=demo"'
  ], false);
  check([
    'git diff -- --output=x >report', 'git log --output=x -- --output=y', 'git diff --out=report -- path',
    'git archive -o result HEAD -- -o', 'git format-patch -1 -- --stdout', 'git hash-object -w -- file',
    'git config -- user.name --list', 'git diff -- --output=demo && git add file'
  ], true);
});
