import { GUARD_LIMITS } from '../shared/constants.mjs';
import { redactTextForOutput } from '../memory/types.mjs';
import { reviewChecklist } from './repo-hygiene.mjs';

export function needsDailyReview(activity, guards = {}) {
  if (!activity || guards.commitReviewEnabled === false) return false;
  return activity.files >= (guards.commitReviewMinFiles ?? GUARD_LIMITS.defaultMinReviewFiles)
    || activity.changedLines >= (guards.commitReviewMinLines ?? GUARD_LIMITS.defaultMinReviewLines);
}

export function buildDailyReviewReason(activity, { root, warnings = [], detail, showVerification = true } = {}) {
  const parts = [
    '【天工提交前审查】缺少当前候选的独立审查证据，已阻止提交。涉及 ' + activity.files + ' 个源码文件，估计变动 ' + activity.changedLines + ' 行。',
    '请核对 git diff，补齐变更范围的独立复核、明确结论与最新测试结果。',
  ];
  const checklist = reviewChecklist(root);
  if (checklist) parts.push('项目自检清单见 ' + checklist + '。');
  if (warnings.length) parts.push('仓库卫生提示：' + warnings.slice(0, 3).join('、') + '。');
  if (showVerification && activity.verification !== 'live') parts.push('尚未见实机入口验证。');
  if (detail) parts.push(detail);
  return redactTextForOutput(parts.join(' '));
}
