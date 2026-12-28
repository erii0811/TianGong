const docs = 'src/core/personal-docs.mjs';
const audit = 'src/core/personal-rules-audit.mjs';
const delivery = 'src/modules/quota-guard/memory-delivery.mjs';
function sample(id, title, from, to, reason, upstream = docs, module = 'personal-rules') {
  return { id, title, file: 'src/dsh/memory/' + module + '.mjs', from, to,
    test: 'test/evo-M.test.mjs', match: '^' + id + ' ', reason, upstream };
}
export default [
  { ...sample('M66', '未派发的工具拒绝仍注入个人规则', 'dispatched===scope && ', '', 'undispatched tool delivered rules', delivery),
    file:'src/dsh/context/hooks.mjs' },
  sample('M51', '单文件 UTF-8 体积分级', "Buffer.byteLength(text, 'utf8')", 'text.length',
    'wrong document band', audit, 'personal-audit'),
  sample('M52', '长文档行数与体积任一超限', 'lines.length >= 150 || bytes >= 10 * 1024',
    'lines.length >= 150 && bytes >= 10 * 1024', 'unindexed size threshold lost', audit, 'personal-audit'),
  sample('M53', '正文查重比较完整内容', 'hash(fullBody.replace(', 'hash(rule.body.replace(',
    'wrong duplicate body count', audit),
  sample('M54', '保留入口文件不进召回', '(?:index|readme)', '(?:index)', 'unsafe personal file admitted'),
  sample('M55', '工作区路径的多段通配', 'matchGlob(pattern, file)', 'pattern === file', 'local path glob missed'),
  sample('M56', '命令中的单参数通配', "part === '*' || ", '', 'wildcard command missed'),
  sample('M57', '读取终态失败的错误类别', 'value?.stderr?.text, ', '', 'actual failure missed', delivery),
  sample('M58', '自动提醒隐藏指针文件路径', 'noticeReference(item) +', 'item.ref +', 'pointer location leaked'),
  sample('M59', '跨触发方式共享同版去重', 'state?.seen?.has(item.revision)', 'state?.seen?.has(item.ref)',
    'same revision repeated', delivery),
  sample('M60', '主动查询可搜索普通节正文', 'item.body.toLowerCase().includes(query)', 'item.body.toLowerCase() === query',
    'public body search missed'),
  sample('M61', '反引号命令只提取工具与子命令', "commands.push(cmd[1] + ' ' + cmd[2])", 'commands.push(token)',
    'backtick command missed'),
  sample('M62', '否定语境不触发体检', '不要|不用|别|无需', '不要|别|无需', 'negated request triggered audit',
    'src/modules/quota-guard/on-demand-inject.mjs', 'personal-audit'),
  sample('M63', '代码围栏中示例不计跨宿主问题', 'if (fence || ', 'if (', 'cross-host example counted', audit, 'personal-audit'),
  sample('M64', '远端执行在扫描前退出', 'exec.host || ', '', 'excluded operation read personal files', delivery),
  sample('M65', '工具回调保留去重状态', 'tool: true, state, paths', 'tool: true, paths', 'tool recall state dropped', delivery),
];
