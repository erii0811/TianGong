const verification = 'src/modules/quota-guard/live-verification-guard.mjs';
const review = 'src/modules/quota-guard/daily-review-guard.mjs';
function sample(id, title, module, from, to, reason, upstream = verification) {
  return { id, title, upstream, file: 'src/dsh/guards/' + module + '.mjs', from, to, reason,
    test: 'test/evo-G.test.mjs', match: '^' + id.split('.')[0] + ' ' };
}

export default [
  sample('G64', '写入尚未返回时切换项目仍消除欠验', 'verification',
    'start.root === directory(exec)', 'true', 'moving root promoted'),
  sample('G63', '部分成功的移动保留旧实测', 'session-input', "op?.status === 'failed'", 'false',
    'partial move kept live'),
  sample('G61', '切换目录后消除旧工作区欠验', 'session-input', "return !!written && relative(written, root) === '';",
    'return true;', 'foreign root erased verification debt'),
  sample('G62', '空测试计划也被计为有效', 'verification', '1\\.\\.0\\b|', '', 'empty plan counted'),
  sample('G51', '内层失败误计为成功', 'tool-result', ' || part.success === false', '',
    'nested failure granted live'),
  sample('G52', '矛盾的 TAP 失败被结尾摘要覆盖', 'verification', 'not ok\\b|FAIL\\b', 'FAIL\\b',
    'contradictory pass accepted'),
  sample('G53', '并发旧结果覆盖新失败', 'session-input',
    "if (level === 'live' && attempts.get(source) !== st.latestAttempt) return false;", '',
    'old success won race'),
  sample('G54', '被替换的结果仍作验证', 'verification', 'replaced ? failures.replaced', 'false ? failures.replaced',
    'invalid retry retained success'),
  sample('G55', '实机缺口连同欠审一并略过', 'verification', 'if (!activity.writeSeq) return;',
    'if (activity.verification === "none") return;', 'partial commit erased debt', review),
  sample('G56', '补丁中混入失败文件', 'session-input', 'applied|committed|completed', 'failed|applied|committed|completed',
    'patch scope drift', review),
  sample('G57', '移动文件只跟踪目标', 'session-input', " || op.kind === 'move'", '', 'move source forgotten', review),
  sample('G58', '请求路径覆盖实际写入路径', 'session-input', 'value?.path ?? args.file_path', 'args.file_path ?? value?.path',
    'actual write ignored', review),
  sample('G59', '暂存文件同名修改漏审', 'daily-review', 'last.versions.get(file.id) !== file.version',
    'false', 'staged delta lost', review),
  sample('G59.2', '新回合误用先前复审范围', 'daily-review', 'last.turn !== turn || ', '',
    'review baseline crossed turns', review),
  sample('G59.3', '审前缺少原则文档', 'daily-review', 'const refs = principles(root);', 'const refs = [];',
    'principles missing', 'src/core/repo-tiangong.mjs'),
  sample('G60', '指定路径复审忽略工作树内容', 'repo-hygiene', 'workingDigest ?? oid', 'oid',
    'working bytes ignored', review),
  sample('G60.2', '切换提交范围后沿用旧候选', 'daily-review', ' || last.base !== scope.base', '',
    'candidate scope reused', review),
];
