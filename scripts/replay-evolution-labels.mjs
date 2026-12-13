/**
 * 离线回放 W2 文本识别。只读显式指定的 JSON 文件，标准输出不回显正文、理由或路径。
 *
 *   node scripts/replay-evolution-labels.mjs --corpus <样本池> [--diff]
 *   node scripts/replay-evolution-labels.mjs --corrections <纠正> --intents <意图> --degrade <收尾>
 *
 * 样本池为 { users, closings }。逐条标注为数组，必填 id、text、before、label（布尔）、reason。
 * 旧纠正结果是类别数组，意图和收尾是布尔值。回放以消息为单位，另列多标签和原因的分类差异。
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { parseLosslessJson } from '../src/core/checked-json.mjs';
import { CORRECTION_CATEGORIES, detectCorrections, detectMemoryIntent } from '../src/core/memory-intent.mjs';
import { DEGRADE_REASONS, classifyDegradeText } from '../src/core/evolution-feedback.mjs';

const kinds = ['corrections', 'intents', 'degrade'];
const correctionIds = new Set(CORRECTION_CATEGORIES.map((c) => c.id));
const reasons = new Set(DEGRADE_REASONS.map((r) => r.id));

function load(file) {
  const bytes = readFileSync(file);
  return parseLosslessJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

function hit(result) {
  return Array.isArray(result) ? result.length > 0 : Boolean(result);
}

function predict(kind, row) {
  if (kind === 'corrections') return detectCorrections(row.text, row);
  if (kind === 'intents') return Boolean(detectMemoryIntent(row.text));
  return classifyDegradeText(row.text, row);
}

function validate(kind, row, before, seen) {
  // 只接受匿名编号。异常输入（包括伪造的旧分类名）不能借差异清单输出正文。
  if (typeof row.id !== 'string' || !/^[uc][0-9a-f]{18}$/.test(row.id) || seen.has(row.id) ||
      typeof row.text !== 'string' || (kind === 'degrade' ? !row.id.startsWith('c') : !row.id.startsWith('u')) ||
      (row.isFollowUp !== undefined && typeof row.isFollowUp !== 'boolean') ||
      (row.isClosing !== undefined && typeof row.isClosing !== 'boolean')) throw new Error();
  if (kind === 'corrections' ? !Array.isArray(before) || before.some((v) => !correctionIds.has(v)) : typeof before !== 'boolean') throw new Error();
  seen.add(row.id);
}

function replay(rows, kind, labeled) {
  if (!Array.isArray(rows) || !rows.length) throw new Error();
  const seen = new Set();
  const hits = [], changes = [], falsePositives = [], falseNegatives = [], categoryDifferences = [];
  let positives = 0, oldHits = 0, oldCorrect = 0;
  for (const row of rows) {
    const before = labeled ? row.before : row.before[kind];
    validate(kind, row, before, seen);
    const after = predict(kind, row);
    if (hit(after)) hits.push(row.id);
    if (hit(before)) oldHits++;
    if (hit(before) !== hit(after) || (kind === 'corrections' && before.join() !== after.join())) {
      changes.push({ id: row.id, before, after });
    }
    if (!labeled) continue;
    if (typeof row.label !== 'boolean' || typeof row.reason !== 'string' || !row.reason.trim()) throw new Error();
    if (row.label) {
      positives++;
      if (hit(before)) oldCorrect++;
      if (!hit(after)) falseNegatives.push(row.id);
      else if (row.category && kind !== 'intents') {
        if (!(kind === 'corrections' ? correctionIds : reasons).has(row.category)) throw new Error();
        if (!(Array.isArray(after) ? after.includes(row.category) : after === row.category)) {
          categoryDifferences.push({ id: row.id, expected: row.category, after });
        }
      }
    } else if (hit(after)) falsePositives.push(row.id);
  }
  const counts = { total: rows.length, oldHits, newHits: hits.length };
  if (!labeled) return { ...counts, hits, changes };
  const metrics = (totalHits, tp) => ({
    tp, fp: totalHits - tp, fn: positives - tp, tn: rows.length - positives - totalHits + tp,
    recall: positives ? tp / positives : null,
    falseDiscoveryRate: totalHits ? (totalHits - tp) / totalHits : null,
    falsePositiveRate: rows.length > positives ? (totalHits - tp) / (rows.length - positives) : null
  });
  return {
    ...counts, positives, before: metrics(oldHits, oldCorrect), after: metrics(hits.length, positives - falseNegatives.length),
    falsePositives, falseNegatives, categoryDifferences, changes
  };
}

function run() {
  const file = { type: 'string' };
  const { values } = parseArgs({ options: { corpus: file, diff: { type: 'boolean' }, corrections: file, intents: file, degrade: file } });
  const output = {};
  if (values.corpus && !kinds.some((k) => values[k])) {
    const { users, closings } = load(values.corpus);
    for (const kind of kinds) {
      const { hits, ...comparison } = replay(kind === 'degrade' ? closings : users, kind, false);
      output[kind] = values.diff ? comparison : hits;
    }
  } else {
    if (values.diff || values.corpus || !kinds.every((k) => values[k])) throw new Error();
    for (const kind of kinds) output[kind] = replay(load(values[kind]), kind, true);
  }
  return output;
}

try {
  console.log(JSON.stringify(run(), null, 2));
} catch {
  console.error('回放失败，请检查 --corpus [--diff] 或 --corrections、--intents、--degrade 参数以及样本格式、编号、标签和理由。');
  process.exitCode = 1;
}
