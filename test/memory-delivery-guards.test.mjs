/**
 * 天工（TianGong）送达钩子 Fail-Open 与行为条件判定回归测试
 * - 会话状态写不进去（空锁残留、状态文件位置被占成目录）时，「首次拦截」降级为放行，不会变成每次都拦
 * - 空锁或内容残缺的锁超过宽限期按过期清理
 * - 「先回答再动手」：只读排查命令不算改动、请求句不算提问；git 全局参数、包了一层 Shell、here-string 正确识别
 * - 全部为合成数据，使用独立临时目录
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { EMPTY_LOCK_GRACE_MS, withFileLockSync } from '../src/core/atomic-fs.mjs';
import { EVOLUTION_SCHEMA_VERSION } from '../src/core/evolution-contract.mjs';
import { isLikelyMutatingCommand, isQuestionMessage } from '../src/core/memory-delivery-format.mjs';
import { getStatePath } from '../src/core/state.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { clearMemoryIndexHookCache, getMemoryIndexPathForHook } from '../src/modules/quota-guard/memory-delivery.mjs';

const tempDirs = [];
test.after(() => {
  clearMemoryIndexHookCache();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'tg-delivery-guard-'));
  tempDirs.push(root);
  const ws = join(root, 'workspace');
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'agy');
  const configRoot = join(root, 'config');
  for (const d of [ws, dataDir, appDataDir, configRoot]) mkdirSync(d, { recursive: true });
  const wsHash = workspaceHash(ws);
  const entry = {
    id: 25, scope: 'global', stackTag: '', memoryType: 'lesson', category: '', tier: 'T2', pinned: false, title: 'PowerShell 内联 node -e',
    description: '', guidance: '把脚本写进临时 .mjs 再用 node 执行。', bodyFull: '', howToApply: '要执行多行脚本时', hosts: ['antigravity'],
    filePath: '', sourceRef: '', sourceType: 'native', pathGlobs: [], errorHashes: [], errorCategories: [], commands: ['node -e'],
    behaviors: [], keywords: [], lastHitMs: 0, updatedMs: 1
  };
  const indexPath = getMemoryIndexPathForHook(wsHash, { dataDir });
  mkdirSync(dirname(indexPath), { recursive: true });
  writeFileSync(indexPath, JSON.stringify({ schemaVersion: EVOLUTION_SCHEMA_VERSION, generatedMs: Date.now(), workspaceHash: wsHash, entries: [entry] }), 'utf8');
  return { root, ws, dataDir, opts: (now) => ({ dataDir, appDataDir, now, perfNow: () => 1000, agConfigRoot: configRoot }) };
}

test('文件锁：空锁或内容残缺的锁超过宽限期按过期清理，宽限期内仍等待', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-lock-'));
  tempDirs.push(dir);
  const lockPath = join(dir, 'x.lock');
  writeFileSync(lockPath, '');
  assert.throws(() => withFileLockSync(lockPath, () => 1, { timeoutMs: 60 }), /获取文件锁超时/, '刚创建的空锁（可能正在写入）不抢');
  const old = new Date(Date.now() - EMPTY_LOCK_GRACE_MS - 5000);
  utimesSync(lockPath, old, old);
  assert.equal(withFileLockSync(lockPath, () => 'ok', { timeoutMs: 60 }), 'ok', '超过宽限期的空锁视为崩溃残留');
  assert.equal(existsSync(lockPath), false, '用完释放');
  writeFileSync(lockPath, '{"pid":');
  utimesSync(lockPath, old, old);
  assert.equal(withFileLockSync(lockPath, () => 'ok', { timeoutMs: 60 }), 'ok', '内容残缺的旧锁同样清理');
});

test('会话状态写不进去时，命令提醒的「首次拦截」降级为放行，不会每次都拦；锁残留过期后恢复首次拦截一次', () => {
  const env = setup();
  const now = Date.parse('2026-12-12T07:00:00Z');
  const cid = 'conv-empty-lock';
  const payload = { conversationId: cid, rootConversationId: cid, workspacePaths: [env.ws], lastUserInput: '跑一下', toolCall: { name: 'run_command', args: { CommandLine: 'node -e "console.log(2)"' } } };
  const lockPath = `${getStatePath(env.dataDir, `${cid}::memoryDelivery`)}.lock`;
  mkdirSync(dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, '');
  const blocked = dispatchHookEvent('PreToolUse', payload, env.opts(now));
  assert.notEqual(blocked.decision, 'deny', '状态写不进去时不拦截');

  const old = new Date(Date.now() - EMPTY_LOCK_GRACE_MS - 5000);
  utimesSync(lockPath, old, old);
  const first = dispatchHookEvent('PreToolUse', payload, env.opts(now + 1000));
  assert.equal(first.decision, 'deny', '空锁过期清理后恢复首次拦截');
  const second = dispatchHookEvent('PreToolUse', payload, env.opts(now + 2000));
  assert.notEqual(second.decision, 'deny', '重发放行');

  // 状态文件位置被占成目录：同样放行
  const cid2 = 'conv-dir-state';
  mkdirSync(getStatePath(env.dataDir, `${cid2}::memoryDelivery`), { recursive: true });
  for (let i = 0; i < 2; i += 1) {
    const res = dispatchHookEvent('PreToolUse', { ...payload, conversationId: cid2, rootConversationId: cid2 }, env.opts(now + 3000 + i));
    assert.notEqual(res.decision, 'deny', `状态文件位置被占时第 ${i + 1} 次也不拦截`);
  }
});

test('先回答再动手：只读排查命令不算改动类命令，改动类命令照常识别（git 全局参数、包一层 Shell、here-string 后的命令）', () => {
  const readOnly = [
    'rg -n "=>" src',
    'git log --format="%h -> %s" -5',
    'Set-Location D:/repo; git status',
    'rg -n move src',
    'grep -rn copy src',
    'git stash list',
    'git tag -l',
    'git tag',
    'git branch -a',
    'node -e "[1,2].map(x=>x*2)"',
    'Get-Content a.log | Select-String "a > b"',
    'rg -t md TODO',
    'git diff HEAD~1 -- src > NUL',
    'echo done 2>&1',
    'curl.exe -sS -o NUL https://example.invalid',
    'az vm list --output table',
    'git config --get user.name',
    'npm ls --depth=0',
    "$x = @'\nrm -rf /tmp/x\nNew-Item y\n'@\nssh host $x"
  ];
  for (const c of readOnly) assert.equal(isLikelyMutatingCommand(c), false, `只读：${c}`);
  const mutating = [
    'git add -A',
    'git --no-pager commit -m x',
    'git -C "D:/my repo" commit -m x',
    'git stash',
    'git stash pop',
    'git tag v1.2.0',
    'git branch -D old',
    'Remove-Item -Recurse dist',
    'Get-ChildItem *.log | Remove-Item',
    'powershell -Command "Remove-Item -Recurse dist"',
    'cmd /c del a.txt',
    'echo hi > out.txt',
    'npm i lodash',
    'sed -e s/a/b/ -i f.txt',
    'Invoke-WebRequest https://example.invalid -OutFile a.zip',
    'curl -o a.zip https://example.invalid',
    "$script = @'\n$x = 'Stop'\n'@\n$script | Set-Content run.ps1",
    "$x = @'\nit's\n'@\nRemove-Item z"
  ];
  for (const c of mutating) assert.equal(isLikelyMutatingCommand(c), true, `改动：${c}`);
});

test('先回答再动手：以「好吗、可以吗、吧、嘛」结尾的请求句不算提问，求证式提问与真正的疑问仍算', () => {
  for (const t of ['你直接改嘛', '改一下好吗？', '把按钮换成蓝色可以吗？', '就按这个方案做吧？', '提交一下吧？', '快点改嘛', '帮我把按钮改成蓝色吗', '能不能帮我改一下？']) {
    assert.equal(isQuestionMessage(t), false, `请求：${t}`);
  }
  for (const t of ['这个函数为什么会超时？', '现在的方案可行吗', '这个报错是什么？', 'why does it fail?', '已经发版了是吧？', '这个对吧？']) {
    assert.equal(isQuestionMessage(t), true, `提问：${t}`);
  }
});

test('先回答再动手（经真实钩子）：提问后只读排查放行、请求句后改文件放行，真正提问后改文件首次拦截', () => {
  const env = setup();
  const now = Date.parse('2026-12-12T08:00:00Z');
  const indexPath = getMemoryIndexPathForHook(workspaceHash(env.ws), { dataDir: env.dataDir });
  writeFileSync(indexPath, JSON.stringify({
    schemaVersion: EVOLUTION_SCHEMA_VERSION,
    generatedMs: Date.now(),
    workspaceHash: workspaceHash(env.ws),
    entries: [{
      id: 70, scope: 'project_private', stackTag: '', memoryType: 'feedback', category: '', tier: 'T2', pinned: false, title: '提问先回答再动手',
      description: '', guidance: '用户提问时先回答。', bodyFull: '', howToApply: '用户最后一条消息是提问时', hosts: [], filePath: '', sourceRef: '',
      sourceType: 'native', pathGlobs: [], errorHashes: [], errorCategories: [], commands: [], behaviors: ['answer_before_act'], keywords: [],
      lastHitMs: 0, updatedMs: 1
    }]
  }), 'utf8');
  clearMemoryIndexHookCache();
  const writeQuestionTranscript = (cid, question) => {
    const tdir = join(env.root, 'agy', 'brain', cid, '.system_generated', 'logs');
    mkdirSync(tdir, { recursive: true });
    const p = join(tdir, 'transcript_full.jsonl');
    writeFileSync(p, [
      { type: 'USER_INPUT', step_index: 1, content: question },
      { type: 'PLANNER_RESPONSE', step_index: 2, content: '', tool_calls: [{ name: 'read_file', args: { Path: 'a.ts' } }] }
    ].map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    return p;
  };
  const base = (cid, lastUserInput) => ({ conversationId: cid, rootConversationId: cid, workspacePaths: [env.ws], lastUserInput, transcriptPath: writeQuestionTranscript(cid, lastUserInput) });
  for (const cmd of ['rg -n "=>" src', 'git log --format="%h -> %s"', 'Set-Location D:/repo; git status', 'git stash list']) {
    const res = dispatchHookEvent('PreToolUse', { ...base('conv-q-ro', '这个按钮为什么不显示？'), toolCall: { name: 'run_command', args: { CommandLine: cmd } } }, env.opts(now));
    assert.notEqual(res.decision, 'deny', `只读命令放行：${cmd}`);
  }
  for (const msg of ['你直接改嘛', '改一下好吗？', '就按这个方案做吧？']) {
    const res = dispatchHookEvent('PreToolUse', { ...base(`conv-req-${msg.length}`, msg), toolCall: { name: 'edit_file', args: { TargetFile: 'a.ts' } } }, env.opts(now));
    assert.notEqual(res.decision, 'deny', `请求句放行：${msg}`);
  }
  const tdir = join(env.root, 'agy', 'brain', 'conv-q-edit', '.system_generated', 'logs');
  mkdirSync(tdir, { recursive: true });
  const transcriptPath = join(tdir, 'transcript_full.jsonl');
  writeFileSync(transcriptPath, [
    { type: 'USER_INPUT', step_index: 1, content: '这个按钮为什么不显示？' },
    { type: 'PLANNER_RESPONSE', step_index: 2, content: '', tool_calls: [{ name: 'read_file', args: { Path: 'a.ts' } }] }
  ].map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  const ask = dispatchHookEvent('PreToolUse', { ...base('conv-q-edit', '这个按钮为什么不显示？'), transcriptPath, toolCall: { name: 'edit_file', args: { TargetFile: 'a.ts' } } }, env.opts(now));
  assert.equal(ask.decision, 'deny');
});

test('会话状态写不进去时：开局补注不注入（记不住「已补注」就不补，避免每轮重复注入），子代理任务文本记不下也不报错，钩子照常放行', () => {
  const env = setup();
  const now = Date.parse('2026-12-12T09:00:00Z');
  const cid = 'conv-start-dir';
  mkdirSync(getStatePath(env.dataDir, `${cid}::memoryDelivery`), { recursive: true });
  const start = { conversationId: cid, rootConversationId: cid, workspacePaths: [env.ws], invocationNum: 0, initialNumSteps: 0, lastUserInput: '开始' };
  for (let i = 0; i < 2; i += 1) {
    const res = dispatchHookEvent('PreInvocation', start, env.opts(now + i));
    assert.equal((res.injectSteps || []).length, 0, `第 ${i + 1} 次：状态写不进时不注入`);
  }
  // 对照：状态可写的会话照常注入一次
  const ok = dispatchHookEvent('PreInvocation', { ...start, conversationId: 'conv-start-ok', rootConversationId: 'conv-start-ok' }, env.opts(now));
  assert.equal((ok.injectSteps || []).length, 1);

  // 子代理任务文本队列的位置被占成目录：invoke_subagent 照常放行
  const parent = 'conv-parent-dir';
  mkdirSync(getStatePath(env.dataDir, `${parent}::subagentBriefs`), { recursive: true });
  mkdirSync(getStatePath(env.dataDir, `${parent}::memoryDelivery`), { recursive: true });
  const tu = dispatchHookEvent('PreToolUse', {
    conversationId: parent, rootConversationId: parent, workspacePaths: [env.ws], lastUserInput: '派个子代理',
    toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Model: 'inherit', Prompt: '执行 node -e 脚本核对' } }
  }, env.opts(now));
  assert.equal(tu.decision, 'allow');
  const child = dispatchHookEvent('PreInvocation', { conversationId: 'conv-child-dir', rootConversationId: parent, workspacePaths: [env.ws], invocationNum: 0, initialNumSteps: 0, lastUserInput: '' }, env.opts(now + 10));
  assert.ok(Array.isArray(child.injectSteps) || Object.keys(child).length === 0, '子代理首轮不报错');
});
