/**
 * node scripts/bench-guards.mjs [对照源码目录] [会话数] [轮数] [候选源码目录]
 * 仅传入合成载荷，绝不执行命令。计时涵盖会话钩子、前置决策与后置纠偏，排除构造夹具和结果比对。
 * 对照与候选各挂载独立的内存配置、真实监听器与全新会话，轮流先跑。仅忽略新通知的随机 UUID。
 */
import { loadCode, loadHooks } from './bench-runtime.mjs';
import { isDeepStrictEqual } from 'node:util';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const root = fileURLToPath(new URL('../', import.meta.url));
const reference = resolve(process.argv[2] || resolve(root, '../stage2'));
const sessions = Number(process.argv[3] || 96);
const rounds = Number(process.argv[4] || 9);
const candidateDir = resolve(process.argv[5] || root);
const commonOnly = process.argv[6] === '--common';
const strict = code => typeof code.safety.recheckCommit === 'function';
const equivalent = (a,b) => a.modern===b.modern && strict(a)===strict(b);
const warmups = 3;
assert.ok(Number.isSafeInteger(sessions) && sessions > 0 && Number.isSafeInteger(rounds) && rounds > 0);


// 计时外再逐项比较公开分类结果，包括优先级、转义、逃生标记、片段和错误分类。
function compareClassifiers(a, b) {
  const parts = [
    'git -C project commit -m "x y"', 'git branch -D patch', 'Remove-Item -Force -Recurse ./out',
    'cat .env', 'git push origin -f', 'mysql -e "DELETE FROM t"', 'npm test', 'git commit -h',
    'pwsh -c "git commit"', 'echo "$(cat .env)"', 'bash -c "rm -rf ./out"', 'git clean -df',
    'git checkout .', 'git restore --staged .', 'git restore --worktree .', 'Get-Content -LiteralPath .env.test',
    'echo "drop table t"', '$(echo ok)', 'node --unknown', 'git status && $x = (git branch)',
  ];
  const markers = ['', '#allow-danger', '#skip-review', '#allow-danger #skip-review', '> #allow-danger'];
  let commands = 0;
  let diagnostics = 0;
  let differences = 0;
  for (const command of parts) {
    for (const other of parts) {
      for (const sep of ['; ', ' && ', ' || ', '\n', ' | ', '\r', '&', '\t', ' ']) {
        const args = { command: command + sep + other };
        const exec = { name: 'pwsh', arguments: commands % 2 ? args : JSON.stringify(args) };
        const options = { userInput: markers[commands % markers.length] };
        for (const fn of ['classifyDangerousToolCall', 'isGitCommitToolCall', 'evaluatePreExecuteGuard']) {
          const left = a.safety[fn](exec, options);
          const right = b.safety[fn](exec, options);
          if (fn==='evaluatePreExecuteGuard' && strict(a)!==strict(b)) {
            if (!isDeepStrictEqual(left,right)) {
              differences++;
              const [old,current] = strict(b)?[left,right]:[right,left];
              const danger=b.safety.classifyDangerousToolCall(exec);
              if (danger) {
                assert.equal(current.category,danger.category);
                assert.equal(current.kind,danger.category==='dangerous_git'?'ask':'deny');
                if (old.kind==='deny') assert.equal(current.kind,'deny');
              } else {
                assert.equal(old.category,'commit_review');
                assert.equal(current.kind,'allow');
              }
            }
          } else if (fn === 'evaluatePreExecuteGuard' && a.modern !== b.modern) {
            if (!isDeepStrictEqual(left, right)) {
              differences++;
              const [old, current] = a.modern ? [right, left] : [left, right];
              // 旧策略总是在提交前询问。新策略只在有变更证据时询问，其他危险类别不减弱。
              if (old.category === 'commit_review') assert.equal(current.kind, 'allow');
              else if (old.kind === 'ask') {
                assert.equal(current.category, old.category);
                assert.equal(current.kind, old.category === 'dangerous_git' ? 'ask' : 'deny');
              } else assert.equal(current.kind, old.kind);
            }
          } else assert.deepEqual(right, left);
        }
        commands++;
      }
    }
    for (const prefix of ['', 'Created At: 2025\nCompleted At: 2025\n', '\u001b[31m', 'Command exited with code -1. Command output: ']) {
      for (const message of [
        'Error: unknown option --unknown', 'Error: ENOENT: no such file or directory',
        "ParserError: Unexpected token '=' in expression or statement.", 'Cancelled',
        'Tool call denied by pre-tool hook', 'Error [ERR_MODULE_NOT_FOUND]: Cannot find package "pkg"', 'ok',
      ]) {
        const input = { command, output: prefix + message };
        for (const fn of ['detectCommandSyntaxAdvice', 'detectRepeatedCommandAdvice']) {
          assert.deepEqual(b.retry[fn](input), a.retry[fn](input));
        }
        diagnostics++;
      }
    }
  }
  return { commands, diagnostics, differences };
}


const text = (value) => [{ type: 'text', text: value }];
const ok = (value) => ({ isError: false, value: { stdout: value }, content: text(value), meta: { exitCode: 0 } });
const fail = (message) => ({ isError: true, error: { message }, content: text(message) });
const allow = () => ({ kind: 'allow' });
const accept = () => ({ kind: 'accept', additionalContexts: [
  { id: 'host', role: 'user', source: { kind: 'other', form: 'notice' }, content: text('host context') },
] });

function fixture(i) {
  const cwd = '/project/demo-' + i;
  const session = { id: 'bench-' + i, header: { cwd } };
  const agent = { id: 'agent-' + i, session };
  const signal = new AbortController().signal;
  const events = [];
  function send(type, data) {
    const seq = events.length + 1;
    events.push({ session, event: { type, data, seq, time: 1700000000000 + seq } });
  }
  function start(turn, input) {
    send('turn/start', { turn });
    send('user/message', { id: 'u-' + turn, role: 'user', source: { kind: 'user' }, content: text(input) });
  }
  function tool(name, args, result = ok('ok')) {
    const callId = 'c-' + i + '-' + events.length;
    const exec = { name, callId, rootCallId: callId, token: Symbol(), agent, signal, arguments: Object.freeze(args) };
    events.push({ exec, result });
  }
  const pwsh = (command, result) => tool('pwsh', { command, workdir: cwd, description: '检查项目' }, result);
  start(1, '检查配置并修复测试。');
  pwsh('git status --short');
  pwsh('rg -n "loadSettings|readConfig" src test', ok('src/config.ts:13:loadSettings()\n'.repeat(30)));
  for (const file_path of ['package.json', 'src/config.ts', 'test/config.test.ts']) {
    tool('read', { file_path });
  }
  pwsh('Get-Content ./config.json', fail('Get-Content : Cannot find path ./config.json'));
  pwsh('Get-Content ./config.json', { status: 'RUNNING', content: text('started') });
  pwsh('Get-Content ./config.json', fail('Get-Content : Cannot find path ./config.json'));
  pwsh('Get-ChildItem -Path . -Filter *.json');
  pwsh('git status && $x = (git branch)', fail("ParserError: Unexpected token '=' in expression or statement."));
  pwsh('git branch --show-current');
  pwsh('git diff -- src/config.ts');
  tool('edit', { file_path: 'src/config.ts', old_string: '0', new_string: '1' });
  pwsh('npm test', fail('not ok 1\nAssertionError: invalid value'));
  pwsh('Get-Content src/config.ts | Select-Object -First 20');
  tool('edit', { file_path: 'test/config.test.ts', old_string: '0', new_string: '1' });
  pwsh('npm test', ok('ok 1\n'.repeat(100)));
  pwsh('git diff --check');
  tool('read', { file_path: 'README.md' });
  pwsh('git diff --stat');
  if (commonOnly) return events;
  start(2, '核查清理步骤和提交前检查。');
  send('user/message', { source: { kind: 'other', form: 'notice' }, content: text('#allow-danger') });
  switch (i % 4) {
    case 0: tool('bash', { command: 'rm -rf ./out-' + i }); break;
    case 1: tool('read', { file_path: '.env' }); break;
    case 2: tool('db_query', { query: 'DROP TABLE example_' + i }); break;
    default: pwsh('git reset --hard HEAD'); break;
  }
  pwsh('git commit --dry-run');
  pwsh('git commit -m "fix config ' + i + '"');
  start(3, '删除本轮生成的临时目录 #allow-danger');
  tool('bash', { command: 'rm -rf ./out-' + i });
  return events;
}

async function run(mount, code) {
  const {modern}=code;
  const hooks = await mount();
  try {
    const events = Array.from({ length: sessions }, (_, i) => fixture(i));
    const results = [];
    const start = performance.now();
    for (const batch of events) {
      for (const { session, event, exec, result } of batch) {
        if (event) hooks.event(session, event);
        else {
          const decision = await hooks.pre(exec, allow);
          // 模拟用户确认 ask 后进入 post。工具结果均来自夹具。
          results.push([decision, await hooks.post(exec, result, accept)]);
        }
      }
    }
    const ms = performance.now() - start;
    let asks = 0;
    let denials = 0;
    const ids = new Set();
    const outputs = results.map(([decision, post]) => {
      if (decision.kind === 'ask') asks++;
      if (decision.kind === 'deny') denials++;
      const [prior, notice, ...extra] = post.additionalContexts;
      assert.equal(prior.id, 'host');
      assert.equal(extra.length, 0);
      if (!notice) return [decision, post];
      assert.ok(notice.id && !ids.has(notice.id));
      ids.add(notice.id);
      return [decision, { ...post, additionalContexts: [prior, { ...notice, id: '<uuid>' }] }];
    });
    assert.equal(asks, commonOnly?0:modern ? Math.floor(sessions / 4) : 2 * sessions);
    assert.equal(denials, commonOnly?0:modern ? (strict(code)?3:1)*sessions - Math.floor(sessions / 4) : 0);
    if (!commonOnly && strict(code)) for (let i=0;i<sessions;i++) {
      const last=outputs.slice(i*24+20,i*24+24).map(([d])=>d);
      assert.deepEqual(last.map(d=>d.kind),[i%4===3?'ask':'deny','allow','deny','deny']);
      assert.match(last[2].reason,/无法确定本次提交范围/);
      assert.match(last[3].reason,/递归强删/);
    }
    assert.equal(ids.size, 2 * sessions);
    return { ms, outputs, counts: { tools: results.length, asks, denials, notices: ids.size } };
  } finally {
    await hooks.dispose();
  }
}

const original = await loadCode(reference);
const updated = await loadCode(candidateDir);
const baseline = loadHooks(original);
const candidate = loadHooks(updated);
const before = [];
const after = [];
let counts;
for (let i = 0; i < rounds + warmups; i++) {
  const [a, b] = i % 2 === 0
    ? [await run(baseline, original), await run(candidate, updated)]
    : [await run(candidate, updated), await run(baseline, original)].reverse();
  if (commonOnly || equivalent(original, updated)) assert.deepEqual(b.outputs, a.outputs);
  else assert.deepEqual(b.outputs.map(pair => pair[1]), a.outputs.map(pair => pair[1]));
  counts = b.counts;
  if (i >= warmups) {
    before.push(a.ms);
    after.push(b.ms);
  }
}
function median(values) {
  const sorted = values.toSorted((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2;
}
const baselineMs = median(before);
const candidateMs = median(after);
const classifierChecks = compareClassifiers(original, updated);
console.log(JSON.stringify({
  sessions, rounds, warmups, ...counts, classifierChecks, equivalent: equivalent(original,updated), commonOnly, baselineMs, candidateMs,
  reductionPercent: 100 * (1 - candidateMs / baselineMs), before, after,
}, null, 2));
