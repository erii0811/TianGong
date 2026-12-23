import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { createTranslator } from '../src/dsh/client/i18n.js';

// 用宿主提供的最小 React 接口直接渲染源码，避免依赖上一次构建的客户端。
const react = `
  export const Fragment = Symbol('fragment');
  export const createElement = (type, props, ...children) => ({ type, props, children: children.flat() });
  export const useEffect = () => {};
  export const useSyncExternalStore = (_, getSnapshot) => getSnapshot();
`;
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name !== 'react') return next(name, context);
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(react) };
  },
});
const { RightContextTab } = await import('../src/dsh/client/slots/RightContextTab.js')
  .finally(() => hooks.deregister());
const t = createTranslator({ locale: { getLocale: () => ({ active: 'zh-CN' }) } });

function text(node) {
  return node?.children ? node.children.map(text).join('') : String(node ?? '');
}

function render(data) {
  const tree = RightContextTab({ sessionId: 'demo', useProjection: key => data[key], t });
  const nodes = [];
  function visit(node) {
    if (!node?.children) return;
    nodes.push(node);
    node.children.forEach(visit);
  }
  visit(tree);
  const find = name => nodes.filter(node => node.props?.className?.split(' ').includes('tg-dsh-' + name));
  return { find, content: text(tree), label: name => find(name).map(text).join(' ') };
}

test('当前模型缺档位时不借用其他模型、其他供应商或全会话的历史档位', () => {
  const current = { model: 'now', provider: 'a' };
  for (const previous of [{ model: 'old', provider: 'a' }, { model: 'now', provider: 'b' }, null]) {
    const view = render({
      sessionStats: { turns: 2 },
      modelSelection: { lastUsed: current },
      tiangongUsage: {
        modelSelection: previous && { lastUsed: { ...previous, reasoningEffort: 'high' } },
        byReasoning: { high: { outputTokens: 500 } },
      },
    });
    assert.equal(view.label('ctxModelBadge'), 'now');
    assert.equal(view.label('ctxEffortBadge'), '');
    assert.match(view.content, /推理档位默认 \/ 未指定/);
  }
});

test('同模型适配器默认档位可补充当前选择，切换另一个档位时单独显示', () => {
  const lastUsed = { model: 'now', provider: 'a' };
  const tiangongUsage = { modelSelection: {
    lastUsed: { ...lastUsed, reasoningEffort: 'high', reasoningEffortDefaulted: true },
  } };
  const show = reasoningEffort => render({
    sessionStats: { steps: 1 },
    modelSelection: { lastUsed, next: { ...lastUsed, reasoningEffort } },
    tiangongUsage,
  });
  assert.equal(show('high').label('ctxNextSwitch'), '');
  const view = show('low');
  assert.match(view.label('ctxEffortBadge'), /高 \(high\) \(默认\)/);
  assert.match(view.label('ctxNextSwitch'), /now · 低 \(low\)/);
  const reset = render({ modelSelection: { lastUsed: { ...lastUsed, reasoningEffort: 'high' }, next: lastUsed } });
  assert.equal(reset.label('ctxNextSwitch'), '下步将切换至 now · 默认 / 未指定');
});

test('只有待切换模型时仍显示下一步提示，首轮前不把它标成当前模型', () => {
  const next = { model: 'future', reasoningEffort: 'low' };
  for (const modelSelection of [{ next }, { pending: next }]) {
    const view = render({ modelSelection });
    assert.match(view.content, /等待首轮请求/);
    assert.equal(view.label('ctxModelBadge'), '未记录');
    assert.equal(view.label('ctxEffortBadge'), '');
    assert.equal(view.label('ctxNextSwitch'), '下步将切换至 future · 低 (low)');
  }
  const selected = render({ tiangongUsage: { modelSelection: { next } }, sessionStats: { turns: 1 } });
  assert.equal(selected.label('ctxNextSwitch'), '下步将切换至 future · 低 (low)');
  assert.equal(selected.label('ctxModelBadge'), '未记录');
});

test('缺报占用量时不展示零压力和剩余空间，真实零值与未知窗口分别处理', () => {
  const show = contextPressure => render({ contextPressure, sessionStats: { steps: 1 } });
  for (const projectedTokens of [undefined, null, -1, false, '']) {
    const partial = show({ projectedTokens, contextWindow: 100 });
    assert.equal(partial.find('ctxBarFill').length, 0);
    assert.match(partial.content, /已用 — \/ 100/);
    assert.doesNotMatch(partial.content, /充裕|剩余可用|已用 0/);
  }
  assert.match(show({ surfaceTokens: 0, contextWindow: 100 }).content, /已用 0 \/ 100/);
  assert.match(show({ pressureTokens: 12 }).content, /当前占用 12（窗口上限未知）/);
});

test('分类有缺失或与上报总量不一致时保留计数，避免将局部构成绘成完整占比', () => {
  for (const contextBreakdown of [
    { systemTokens: 10 },
    { breakdown: { systemTokens: 10, toolsTokens: null, messageTokens: 20 } },
    { surfaceTokens: 100, breakdown: { systemTokens: 10, toolsTokens: 0, messageTokens: 20 } },
  ]) {
    const view = render({ contextBreakdown });
    assert.match(view.content, /分类数据不完整/);
    assert.match(view.label('ctxLegend'), /系统提示10/);
    assert.doesNotMatch(view.label('ctxLegend'), /%/);
    assert.equal(view.find('ctxStackBar').length, 0);
  }
  const complete = render({
    contextBreakdown: { surfaceTokens: 40, breakdown: { systemTokens: 10, toolsTokens: 0, messageTokens: 30 } },
  });
  assert.deepEqual(complete.find('ctxStackSeg').map(node => node.props.style.width), ['25.00%', '75.00%']);
  assert.match(complete.label('ctxLegend'), /工具定义0 \(0%\)/);
  assert.doesNotMatch(complete.content, /分类数据不完整/);
  const empty = render({ sessionStats: { turns: 1 } });
  assert.match(empty.content, /暂无分类构成数据/);
  assert.doesNotMatch(empty.content, /分类数据不完整/);
});
