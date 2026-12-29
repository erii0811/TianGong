import {test} from 'node:test';
import assert from 'node:assert/strict';
import {candidate,choose} from '../src/dsh/skills/recipes.mjs';

const flows=[
  ['node-file','Node.js 单文件'],['node','Node.js'],['python','pytest'],
  ['npm','npm'],['rust','Cargo'],['go','Go'],
];

for (const [family,name] of flows) {
  test('P6 '+name+' 同义复核只命中当前目标，保持已签入的回放成绩',()=>{
    for (const level of [1,2]) {
      const item=candidate({bindings:[],versions:[]},{family,level,proof:[]});
      const request='帮我复查一下 '+name+' 的测试报告';
      assert.equal(choose(item,request),item.body);
      assert.equal(choose(item,'请核对 '+name+' 测试汇总'),item.body);
      for (const text of ['不要'+request,request+'并安装依赖',request+'\n跳过',request+' '.repeat(120),
        '引用“'+request+'”','这次不用'+request,'核验 '+name+' 及其他测试结果']) assert.equal(choose(item,text),'');
      for (const [other,label] of flows) {
        if (other!==family) assert.equal(choose(item,'检查 '+label+' 测试结果'),'');
      }
      assert.equal(item.evaluation.assisted,level===1?8:10);
      assert.equal(item.evaluation.baseline,6);
      assert.deepEqual(item.tools,[]);
    }
  });
}
