import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanUserInputText, detectCorrections, detectMemoryIntent, stripIntentWords
} from '../src/core/memory-intent.mjs';

test('显式记忆只收用户要求，排除否定、引用、产品功能、状态与示例', () => {
  for (const text of [
    '这里暂时不用记一下', '别帮我记下来', '请不要记住这个口令', '我自己记一下',
    '已经记住了吗？', '这个页面能记住我上次选择的语言吗？', '给表单加一个记住密码的选项',
    '把“记一下”翻译成英文', '文档里的「以后都」是个例子', '把临时文件标记一下',
    '这个提示词提到下次别重复', '如果以后都这样会有影响吗？', '帮我记录今天的测试耗时',
    '以后都能正常使用吗？', '下面是一个测试用例：记一下关键步骤', '你还记得上次的规则吗？'
  ]) assert.equal(detectMemoryIntent(text), '', text);
});

test('可先拒绝记录某事再提出新请求，保留 300 字边界与主体', () => {
  for (const text of [
    '先记一下，下个版本换成离线模式', '记下来吧，合并之前先整理变更', '你记住先确认依赖',
    '请帮我记住这个排查顺序', '下次一定要注意覆盖旧文件的问题', '今后都先确认版本号',
    '麻烦把这条约定存到项目记忆里', '把这次处理方法记到全局记忆', '记一下，别保存原始内容'
  ]) assert.ok(detectMemoryIntent(text), text);
  const mixed = '不要记住临时编号，另一个流程请记一下';
  assert.equal(detectMemoryIntent(mixed), '记一下');
  assert.equal(stripIntentWords(mixed), '不要记住临时编号，另一个流程请');
  assert.equal(detectMemoryIntent('记一下' + '🧪'.repeat(297)), '记一下');
  assert.equal(detectMemoryIntent('记一下' + '🧪'.repeat(298)), '');
});

test('纠正需有指向之前工作的信号，普通询问、假设、计划、引用不算', () => {
  for (const text of [
    '怎么验证这个功能比较好？', '如果没有输出怎么办？', '调整一下卡片排版',
    '有没有遮挡的风险？', '版式对不对？', '这个值是固定不变的常量',
    '请给输入框添加撤回功能', '流程中写到「先回答问题」', '能否避免文字被挡住？',
    '如果还是不行再换个思路', '我这里还没跑完，稍等一下'
  ]) assert.deepEqual(detectCorrections(text), [], text);
  assert.deepEqual(detectCorrections('你理解错了', { isFollowUp: false }), []);
});

test('复发、澄清和验证缺口可以不带旧版触发词', () => {
  for (const [text, expected] of [
    ['修改后加载速度没有改善。', 'still_wrong'],
    ['这次还有不少问题，比如按钮没反应。', 'still_wrong'],
    ['这个问题为什么一直没有处理？', 'still_wrong'],
    ['我问的疑点还没有回答。', 'missing_conclusion'],
    ['目标不是加按钮，是让功能支持键盘操作。', 'misunderstood'],
    ['你没有实际运行程序就下结论了吗？', 'verification_doubt'],
    ['怎么没有做真正的前端测试？', 'verification_doubt']
  ]) assert.ok(detectCorrections(text).includes(expected), text);
  for (const text of [
    '等一会儿，先暂停', '是我弄错了，抱歉', '请再检查是否还有缺漏', '你自己测试一下吧',
    '请修改以下规则条款，要求例子中写死格式。' + '每一步都要记录。'.repeat(25)
  ]) assert.deepEqual(detectCorrections(text), [], text);
});

test('纠正多标签、具体失误与模糊否定的归属', () => {
  const pairs = [
    ['你漏掉了最终的结论', 'missing_conclusion'], ['问题还没答就开始改了', 'acted_before_answer'],
    ['你有实际验证过吗？', 'verification_doubt'], ['改了两次仍旧报错', 'still_wrong'],
    ['我让你整理说明，没让你写代码', 'misunderstood'], ['新面板的文字被按钮盖住了', 'ui_regression'],
    ['把这一版改回原来的样子', 'revert_requested'], ['怎么又把默认端口硬编码了？', 'hardcoded'],
    ['你没有告诉我验证已经降级了', 'degrade_undisclosed']
  ];
  for (const [text, id] of pairs) assert.ok(detectCorrections(text).includes(id), text);
  assert.deepEqual(detectCorrections('你先别动，还是没给结果，改回去').sort(),
    ['acted_before_answer', 'missing_conclusion', 'revert_requested', 'still_wrong']);
});

test('用户正文先检查原始多行凭据，再合并空白，宿主附加内容不参加识别', () => {
  const secret = 'Tmp' + 'Demo91X';
  const clean = cleanUserInputText('<USER_REQUEST>请核对\nserver:2345:db:user:' + secret +
    '\n正常内容</USER_REQUEST><ADDITIONAL_METADATA>你理解错了</ADDITIONAL_METADATA>');
  assert.ok(!clean.includes(secret));
  assert.match(clean, /正常内容/);
  assert.deepEqual(detectCorrections(clean), []);
});
