import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compareForSessionStart, matchCommandPattern, renderSessionStartIndex, renderSubSessionIndex, renderReminderBlock
} from '../src/core/memory-delivery-format.mjs';

const memory = (id, values = {}) => ({
  id, memoryType: 'lesson', scope: 'project_private', tier: 'T2',
  title: '核实运行环境', guidance: '先确认环境是否可用', ...values
});

test('W2 送达顺序保留置顶和类型，优先有效和真实使用时间', () => {
  const items = [
    memory(1, { lastHitMs: 9000, lastUsedMs: 0, updatedMs: 2000 }),
    memory(2, { lastUsedMs: 100, updatedMs: 9000 }),
    memory(3, { lastUsedMs: 200 }),
    memory(4, { health: 'effective', rankScore: 1 }),
    memory(5, { memoryType: 'feedback' }),
    memory(6, { memoryType: 'reference', pinned: true })
  ];
  assert.deepEqual([...items].sort(compareForSessionStart).map(m => m.id), [6, 5, 4, 3, 2, 1]);
  assert.deepEqual(renderSessionStartIndex(items).ids, [6, 5, 4, 3, 2, 1]);
  assert.ok(compareForSessionStart(memory(7, { lastHitMs: 80 }), memory(8, { lastHitMs: 30 })) < 0);
});

test('过时标志保留在主会话、子会话、派工和全文提醒，标题截断不移除标志', () => {
  const entry = memory(2, { health: 'outdated', title: '旧说明'.repeat(30) });
  const ordinary = memory(1);
  for (const text of [
    renderSessionStartIndex([entry]).text,
    renderSubSessionIndex([entry], { titleChars: 5 }).text,
    renderSubSessionIndex([entry], { titleChars: 5, forWorker: true }).text,
    renderReminderBlock(entry, { body: '正文' })
  ]) {
    assert.match(text, /#2 \[lesson\].*待核实/);
    assert.equal(text.match(/待核实/g).length, 1);
  }
  assert.doesNotMatch(renderSessionStartIndex([ordinary]).text, /待核实/);
});

test('自动提醒的引号参数只命中实际带引号的完整参数，原词与前缀规则保留', () => {
  const pattern = 'rg -n :quoted';
  assert.ok(matchCommandPattern(pattern, 'rg -n "a b|c" src'));
  assert.ok(matchCommandPattern(pattern, "rg -n 'file.*' test"));
  assert.ok(matchCommandPattern('findstr :quoted', 'findstr "key name" data.txt'));
  for (const command of ['rg -n file src', 'rg -n "incomplete', 'rg -n ; "file"', "echo 'rg -n \"expr\"'"]) {
    assert.equal(matchCommandPattern(pattern, command), false);
  }
  assert.ok(matchCommandPattern('rg -n *', 'rg -n literal'));
  assert.ok(matchCommandPattern('node -e*', 'node -eval demo'));
});

test('转义引号须在当前命令指定的脚本或模式参数里，不能误用路径、后续参数和示例', () => {
  const risk = 'rg -n :escaped_quote';
  assert.ok(matchCommandPattern('node.exe -e :escaped_quote', String.raw`node.exe -e "x=\"hello\""`));
  const arg = String.raw`"id=\"x\"|name"`;
  for (const text of [
    'rg -n ' + arg + ' code', 'git status && RG -n ' + arg,
    '& "D:/demo/bin/rg.exe" -n ' + arg, 'rg -n ' + arg.slice(0, -1)
  ]) assert.ok(matchCommandPattern(risk, text), text);
  for (const text of [
    'rg -n "item" ' + arg, 'echo rg -n ' + arg, 'rg -n name; echo ' + arg,
    'echo "rg -n \\"demo\\"" ', 'rg -n "a|b"', 'rg -n "C:\\temp\\a"',
    '# rg -n ' + arg, 'rg -n "abc" && Other -n ' + arg
  ]) assert.equal(matchCommandPattern(risk, text), false, text);
  assert.ok(matchCommandPattern('node -e :escaped_quote', 'node -e "a\n' + String.raw`b=\"demo\""`));
});
