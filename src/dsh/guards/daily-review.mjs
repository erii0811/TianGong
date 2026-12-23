import { GUARD_LIMITS } from '../shared/constants.mjs';
import { redactTextForOutput } from '../memory/types.mjs';
import { reviewChecklist } from './repo-hygiene.mjs';

export function needsDailyReview(activity, guards = {}) {
  if (!activity || guards.commitReviewEnabled === false || activity.reviewed) return false;
  return activity.files >= (guards.commitReviewMinFiles ?? GUARD_LIMITS.defaultMinReviewFiles)
    || activity.changedLines >= (guards.commitReviewMinLines ?? GUARD_LIMITS.defaultMinReviewLines);
}

export function buildDailyReviewReason(activity, { root, warnings = [], snippet, showVerification = true } = {}) {
  const parts = [
    '【天工提交前审查确认】本轮涉及 ' + activity.files + ' 个源码文件，估计变动 ' + activity.changedLines + ' 行。',
    '请核对当前快照的 git diff、独立代码审查结论与最新测试结果。改过代码不自证放行。',
  ];
  const checklist = reviewChecklist(root);
  if (checklist) parts.push('项目自检清单见 ' + checklist + '。');
  if (warnings.length) parts.push('仓库卫生提示：' + warnings.slice(0, 3).join('、') + '。');
  if (showVerification && activity.verification !== 'live') parts.push('尚未见实机入口验证。');
  if (snippet) parts.push('命令片段：' + snippet);
  parts.push('本轮如需跳过审查门禁，请在用户消息正文附上 #skip-review。');
  return redactTextForOutput(parts.join(' '));
}
