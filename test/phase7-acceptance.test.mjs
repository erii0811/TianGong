import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readObservation } from '../scripts/validate-cordis.mjs';

test('A17 离线对照须有同一调用的非错误结果和真实完成状态，助手声称成功不够', () => {
  function capture({ callId = 'read1', error = false, isError = false, path = 'fixture.js', finished = true, repeat = false } = {}) {
    const record = readObservation();
    const emit = (type, data) => record.observe({ type, data });
    const say = text => emit('assistant/message', { message:{ content:[{type:'text',text}] },usage:{totalTokens:15} });
    say('inspect');
    emit('tool/call', { callId:'read1', name:'read', arguments:JSON.stringify({file_path:path}) });
    const respond = () => emit('tool/result', { error, message:{ source:{callId}, isError,
      content:[{type:'text',text:'export const sample = 1;'}] } });
    respond();
    if (repeat) respond();
    say('TG_OFFLINE_OK');
    if (finished) emit('turn/end',{ reason:{kind:'completed'} });
    return record.summary().success;
  }
  assert.equal(capture(),true);
  for (const bad of [{callId:'read2'}, {isError:true}, {error:true}, {path:'other'}, {finished:false}, {repeat:true}]) {
    assert.equal(capture(bad),false);
  }
});
