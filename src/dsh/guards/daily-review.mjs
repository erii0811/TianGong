import { GUARD_LIMITS } from '../shared/constants.mjs';
import { redactTextForOutput } from '../memory/types.mjs';
import { reviewChecklist } from './repo-hygiene.mjs';
import { principles } from '../context/inputs.mjs';

export function needsDailyReview(activity, guards = {}) {
  if (!activity || guards.commitReviewEnabled === false) return false;
  return activity.files >= (guards.commitReviewMinFiles ?? GUARD_LIMITS.defaultMinReviewFiles)
    || activity.changedLines >= (guards.commitReviewMinLines ?? GUARD_LIMITS.defaultMinReviewLines);
}

// 比较同一会话、轮次和 Git 基线下相邻两次拒绝。前一次拒绝没有审查效力。
export function createReviewHints() {
  const previous = new WeakMap();
  return (session, turn, scope) => {
    if (!session || typeof session !== 'object') return '';
    const last = previous.get(session);
    if (!scope) {
      previous.delete(session);
      return '候选过多，需核对全部提交范围。';
    }
    const versions = new Map(scope.files.map(file => [file.id, file.version]));
    previous.set(session, { turn, base: scope.base, versions });
    if (!last || last.turn !== turn || last.base !== scope.base) return '';
    const added = scope.files.filter(file => !last.versions.has(file.id));
    const changed = scope.files.filter(file => last.versions.has(file.id) && last.versions.get(file.id) !== file.version);
    const removed = last.versions.size + added.length - versions.size;
    if (!added.length && !changed.length && !removed) return '与上次拦截的候选一致，仍需独立复核。';
    const names = [...added, ...changed].map(file => file.label).filter(Boolean).slice(0, 4);
    return '与本轮上次拦截的候选相比，新增 ' + added.length + '、修改 ' + changed.length + '、移出 ' + removed
      + ' 个文件。' + (names.length ? '优先复核 ' + names.join('、') + ' 及受影响的调用链。' : '')
      + '仍须核实完整候选的审查证据。';
  };
}

export function buildDailyReviewReason(activity, { root, warnings = [], detail, increment, showVerification = true } = {}) {
  const parts = [
    '【天工提交前审查】缺少当前候选的独立审查证据，已阻止提交。涉及 ' + activity.files + ' 个源码文件，估计变动 ' + activity.changedLines + ' 行。',
    '请用 git diff 核对提交候选，补齐变更范围的独立复核、明确结论与最新测试结果。',
  ];
  if (increment) parts.push(increment);
  const checklist = reviewChecklist(root);
  if (checklist) parts.push('项目自检清单见 ' + checklist + '。');
  const refs = principles(root);
  if (refs.length) parts.push('项目原则与威胁模型见 ' + refs.join('、') + '。');
  if (warnings.length) parts.push('仓库卫生提示：' + warnings.slice(0, 3).join('、') + '。');
  if (showVerification && activity.verification !== 'live') parts.push('尚未见实机入口验证。');
  if (detail) parts.push(detail);
  return redactTextForOutput(parts.join(' '));
}
