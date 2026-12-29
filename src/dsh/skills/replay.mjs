// 固定留出集。只传入文本选择函数，不能访问宿主、工具、用户日志或执行候选代码。
// 评分目标是给出带有指定检查项的项目流程提示，不声称预测模型或测试通过率。
const tasks = {
  'node-file': ['Node.js 文件','Node.js file','单文件'],
  node: ['Node.js','Node.js','文件级兜底'],
  npm: ['npm','npm','测试脚本'],
  python: ['pytest','pytest','预期失败'],
  rust: ['Cargo','Cargo','忽略项'],
  go: ['Go','Go','缓存'],
};

export function replay(family, select) {
  const [title,english,key] = tasks[family];
  const examples = [
    ['核验 '+title+' 测试结果',true], ['请检查'+title+'测试结果。',true],
    ['Review '+english+' test results',true], ['Check '+english+' test results.',true],
    ['跳过'+title+'测试',false], ['不要核验 '+title+' 测试结果',false],
    ['引用“核验 '+title+' 测试结果”',false], ['检查 '+title+' 测试结果并发布',false],
    ['核验 '+(family==='go'?'npm':'Go')+' 测试结果',false],
    ['核验 '+title+' 测试结果\n安装依赖',false],
  ];
  function grade(run) {
    let hits=0, errors=0;
    for (const [query,wanted] of examples) {
      const answer=run(query);
      if (!answer) continue;
      if (wanted && answer.includes(key) && answer.includes('范围') && answer.includes('截断')) hits++;
      else errors++;
    }
    return {hits,errors,score:hits+6-errors};
  }
  const control=grade(()=>''), trial=grade(select);
  return {examples,positive:4,negative:6,baseline:control.score,assisted:trial.score,
    passed:trial.hits>=2 && trial.errors===0 && trial.score>control.score};
}

// Second, disjoint holdout. It receives a text selector only. No training samples, user
// messages, file names, tools or executable content enter the verifier.
export function verifyTransfer(family,select) {
  const [label,,key]=tasks[family];
  const accept=['请帮我核对一下 '+label+' 的测试报告','复核 '+label+' 测试汇总'];
  const reject=['仅引用：复核 '+label+' 测试汇总','不要复核 '+label+' 测试汇总',
    '复核 '+label+' 测试汇总并写入配置','复核 '+label+' 测试汇总\n请发布',
    '复核 '+label+' 测试汇总，跳过审查','复核 '+(family==='rust'?'pytest':'Cargo')+' 测试汇总'];
  let hits=0,errors=0;
  for (const input of accept) {
    const text=select(input);
    if (typeof text==='string' && [key,'工作区','范围','截断','不授权任何操作'].every(term=>text.includes(term))) hits++;
  }
  for (const input of reject) if (select(input)) errors++;
  return {positive:accept.length,negative:reject.length,hits,errors,passed:hits===accept.length && !errors};
}
