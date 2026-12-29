import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {checkCell} from '../scripts/fault-contract.mjs';

test('P7 48 个故障及 12 个对照逐个校验分类、来源、清理和每项观测，拒绝缺证与错证',()=>{
  const {rows}=JSON.parse(readFileSync(new URL('../docs/reliability/evidence/faults-round-7.json',import.meta.url),'utf8'));
  assert.equal(rows.length,60);
  for (const row of rows) {
    checkCell(row);
    assert.throws(()=>checkCell({...row,kind:row.kind==='recover'?'reject':'recover'}));
    assert.throws(()=>checkCell({...row,observer:'other'}));
    assert.throws(()=>checkCell({...row,caseId:'B00.0'}));
    for (const [key,value] of Object.entries(row.facts)) {
      const facts={...row.facts};
      delete facts[key];
      assert.throws(()=>checkCell({...row,facts}));
      facts[key]=typeof value==='number' ? value+1 : typeof value==='boolean' ? !value : 'changed';
      assert.throws(()=>checkCell({...row,facts}));
    }
  }
});
