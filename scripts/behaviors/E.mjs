const board = 'src/core/task-board.mjs';
const graph = 'src/core/codegraph-detect.mjs';
const receipts = 'src/core/test-receipts.mjs';
function sample(id, title, module, from, to, reason, upstream) {
  return { id, title, file: 'src/dsh/engineering/' + module + '.mjs', from, to,
    test: 'test/evo-E.test.mjs', match: '^' + id + ' ', reason, upstream };
}
export default [
  sample('E62', '遗漏 CommonJS 模块引用', 'inspection', "receiver === 'module'", 'false',
    '遗漏 module.require 依赖', receipts),
  sample('E51', '恢复后展示最新待办', 'orchestration',
    'const board = boardAt(root);', 'const board = null;', '恢复未重读本地看板', board),
  sample('E52', '断点不持久化待办正文', 'orchestration',
    'board: boardProgress(boardAt(root))', 'board: boardAt(root)', '待办正文写入账本', board),
  sample('E53', '不同看板来源不可比较', 'orchestration',
    'prior.path === board?.path', 'board', '误比较不同来源', board),
  sample('E54', '新待办独立于已勾选计数', 'orchestration',
    'prior.done !== board.done || prior.pending !== board.pending', 'prior.done !== board.done', '未发现新增待办', board),
  sample('E55', '无扩展名的目录索引引用', 'inspection',
    "if (kind === 'directory') {", "if (kind === 'directory' && spec.endsWith('/')) {", '目录索引引用缺失', graph),
  sample('E56', '带选项的动态导入', 'inspection',
    "if (token === ')' || token === ',') include(pending);", "if (token === ')') include(pending);", '动态导入目标缺失', graph),
  sample('E57', '动态表达式无法静态求值', 'inspection',
    'if (file.unknown) limited = true;', 'if (file.unknown) limited = false;', '动态未知引用误报完整', graph),
  sample('E58', '拒绝同名多后缀歧义', 'inspection',
    'candidates.length !== 1', 'candidates.length === 0', '歧义目标被当成唯一依赖', graph),
  sample('E59', '依赖内容变化撤销验收', 'inspection',
    'extra.map(([name, file]) => [name, file.hash])', 'extra.map(([name]) => name)', '依赖变化保留旧验收', receipts),
  sample('E60', '自动发现的测试入口追踪辅助依赖', 'blueprint',
    'files: [...task.files, ...tests]', 'files: task.files', '自动发现遗漏辅助模块', receipts),
  sample('E61', '原生模块不能推断为同名脚本', 'inspection',
    "if (probe(parent, name + '.node')) reject();", '', '原生模块被同名脚本掩盖', graph),
];
