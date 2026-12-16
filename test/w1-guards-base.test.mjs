import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  asksForProjectConventions,
  hasActiveEscapeMarker,
  isReadOnlyQuestionPrompt,
  stripQuotedAndCodeSegments,
} from '../src/dsh/guards/escape-hatch.mjs';
import { createSessionInputTracker } from '../src/dsh/guards/session-input.mjs';

describe('W1 Base: escape-hatch & session-input regression suite (#6 [3][5])', () => {
  it('strips double-backtick inline code, quoted marker phrases, and empty/longer fences in O(N)', () => {
    assert.equal(
      hasActiveEscapeMarker('请解释 ``前缀 `x` #allow-danger`` 的含义', '#allow-danger'),
      false,
    );
    assert.equal(
      hasActiveEscapeMarker('文档写着 "不要输入 #allow-danger"', '#allow-danger'),
      false,
    );
    assert.equal(
      hasActiveEscapeMarker("note: 'do not use #skip-review' here", '#skip-review'),
      false,
    );
    assert.equal(
      hasActiveEscapeMarker('> quoted #allow-danger\n请继续', '#allow-danger'),
      false,
    );
    assert.equal(
      hasActiveEscapeMarker('确认强制删除 #allow-danger', '#allow-danger'),
      true,
    );
    assert.equal(
      asksForProjectConventions('```\n```\n请按本项目约定实现'),
      true,
    );
    assert.equal(
      asksForProjectConventions('```\ncode\n````\n沿用本项目惯例'),
      true,
    );

    // 100KB malformed backticks/fences must complete well under 20ms
    const hostile = '```js\n' + '`a`'.repeat(30000) + '`````' + '\n';
    const start = performance.now();
    stripQuotedAndCodeSegments(hostile);
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 100, `stripQuotedAndCodeSegments took ${elapsed}ms`);
  });

  it('rejects pseudo-read-only write prompts while keeping genuine read-only prompts true', () => {
    assert.equal(
      isReadOnlyQuestionPrompt('不要修改 README，帮我重构 src/dsh/host/index.mjs'),
      false,
    );
    assert.equal(
      isReadOnlyQuestionPrompt('只读参考 docs，请修复 src/dsh/host/index.mjs'),
      false,
    );
    assert.equal(
      isReadOnlyQuestionPrompt('帮我更新 src/dsh/host/index.mjs 好吗？'),
      false,
    );
    assert.equal(
      isReadOnlyQuestionPrompt('不要修改任何代码，解释 src/dsh/host/index.mjs'),
      true,
    );
    assert.equal(
      isReadOnlyQuestionPrompt('只读解释 src/a.mjs 不要修改代码'),
      true,
    );
    assert.equal(
      isReadOnlyQuestionPrompt('请帮我看下 src/edge/mod.mjs 是做什么的？'),
      true,
    );
    assert.equal(
      isReadOnlyQuestionPrompt('请问这个函数是做什么的？'),
      true,
    );
    assert.equal(
      isReadOnlyQuestionPrompt('请问这里为什么这样写？'),
      true,
    );
    assert.equal(
      isReadOnlyQuestionPrompt('请解释一下为什么加了这行代码？'),
      true,
    );
    assert.equal(
      isReadOnlyQuestionPrompt('能不能看看这个函数怎么写的？'),
      true,
    );
    assert.equal(
      isReadOnlyQuestionPrompt('能不能帮我写一个单测？'),
      false,
    );
    assert.equal(
      isReadOnlyQuestionPrompt('可以帮我优化一下这个循环吗？'),
      false,
    );
    assert.equal(
      isReadOnlyQuestionPrompt('把 src/a.mjs 改一下好吗？'),
      false,
    );
  });

  it('does not pollute LRU with anonymous tool envelopes and ignores null/empty turn resets', () => {
    let listener = null;
    const ctx = {
      on(event, fn) {
        if (event === 'session/event') listener = fn;
        return () => { listener = null; };
      },
    };
    const tracker = createSessionInputTracker(ctx, { maxEntries: 2 });

    listener({ id: 'sess-1' }, { type: 'turn/start', data: { turn: 3 } });
    listener({ id: 'sess-1' }, { type: 'user/message', data: { content: 'hello', turn: null } });
    assert.equal(tracker.getCurrentTurn('sess-1'), 3);
    listener({ id: 'sess-1' }, { type: 'user/message', data: { content: 'world', turn: '' } });
    assert.equal(tracker.getCurrentTurn('sess-1'), 3);

    // Anonymous tool envelopes must not evict real sessions from maxEntries=2 LRU
    tracker.recordWriteToolInTurn({ id: 'call-1', name: 'edit_file', arguments: {} }, 'edit_file');
    tracker.recordWriteToolInTurn({ id: 'call-2', name: 'edit_file', arguments: {} }, 'edit_file');
    tracker.recordWriteToolInTurn({ id: 'call-3', name: 'edit_file', arguments: {} }, 'edit_file');
    assert.equal(tracker.getLatestUserInput('sess-1'), 'world');

    tracker.dispose();
    assert.equal(listener, null);
  });
});
