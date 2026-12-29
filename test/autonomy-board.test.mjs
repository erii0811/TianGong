import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs';
import {boardOverview, writeBoard, recoverBoard} from '../src/dsh/engineering/board.mjs';
import {taskBoard} from '../src/dsh/context/inputs.mjs';
import {workspaceIdentity} from '../src/dsh/engineering/claims.mjs';
import {digest} from '../src/dsh/engineering/ledger.mjs';

const legacy=[{id:'old',title:'旧标题',dependsOn:['first'],status:'blocked',source:'engineering',revision:3}];
const conflict={code:'tiangong/conflict'};
function setup(t){
  const temp=mkdtempSync(join(tmpdir(),'tg-board-'));
  t.after(()=>rmSync(temp,{recursive:true,force:true}));
  const root=join(temp,'work'),home=join(temp,'profile');
  mkdirSync(root);
  mkdirSync(home);
  const dir=join(root,'.tiangong-dsh');
  const file=join(dir,'task-board.md');
  const read=()=>boardOverview(root,legacy);
  const save=(text,version=read().version,check=()=>{})=>writeBoard(root,{version,text},legacy,home,check);
  const recover=(input={})=>recoverBoard(root,{ids:['old'],version:read().version,confirmed:true,...input},legacy,home,()=>{});
  return {root,dir,home,file,read,save,recover};
}

test('P2 无看板零写入，旧路径只读，CRLF/中文/非 BMP 字符偏移准确，围栏不计数',t=>{
  const {root,dir,read,save}=setup(t);
  const outside=join(root,'.tiangong');
  mkdirSync(outside);
  const old=join(outside,'task-board.md');
  writeFileSync(old,'- [ ] 外部');
  assert.equal(read().exists,false);
  assert.equal(existsSync(dir),false);
  assert.equal(taskBoard(root).items[0],'外部');
  const text='🌓\r\n~~~\r\n- [x] 示例\r\n~~~\r\n- [ ] 中文\r\n';
  const board=save(text);
  assert.equal(board.pending,1);
  assert.equal(board.done,0);
  const i=board.checks[0].offset;
  assert.equal(save(text.slice(0,i)+'x'+text.slice(i+1)).done,1);
  assert.equal(readFileSync(old,'utf8'),'- [ ] 外部');
});

test('P2 备份按工作区隔离，替换前外部修改、失效回滚与跨工程重放均拒绝',t=>{
  const {root,home,file,save,read}=setup(t);
  const original='- [ ] 版本甲\n';
  const first=save(original);
  const next=save('- [ ] 版本乙\n');
  const backup=join(home,'tiangong','board-backups',workspaceIdentity(root),digest(original)+'.md');
  assert.equal(readFileSync(backup,'utf8'),original);
  assert.equal(save(readFileSync(backup,'utf8'),next.version).text,original);
  const second=setup(t);
  second.save(original);
  assert.throws(()=>second.save('bad',first.version),conflict);
  let n=0;
  assert.throws(()=>save('draft',first.version,()=>{
    if(++n===3) writeFileSync(file,'手改');
  }),conflict);
  assert.equal(n,3);
  assert.equal(read().text,'手改');
  assert.throws(()=>save(original,next.version),conflict);
  assert.equal(readFileSync(file,'utf8'),'手改');
  assert.deepEqual(readdirSync(join(root,'.tiangong-dsh')),['task-board.md']);
});

test('P2 旧项显式恢复、幂等、保留正文和依赖，重名及手改不覆盖',t=>{
  const {save,read,recover}=setup(t);
  assert.throws(()=>recover({confirmed:false}));
  assert.throws(()=>recover({ids:['other']}),conflict);
  assert.throws(()=>recover({ids:['old','old']}));
  save('旧的备注\r\n- [x] 保持');
  const recovered=recover();
  assert.match(recovered.text,/^旧的备注\r\n- \[x\] 保持\r\n- \[ \] old · 旧标题（依赖 first）/);
  assert.equal(recovered.items[0],'old · 旧标题（依赖 first）');
  assert.equal(recover().version,recovered.version);
  for (const edit of [recovered.text.replace('- [ ] old','old'),'~~~\n'+recovered.text+'~~~']) {
    save(edit);
    assert.throws(()=>recover(),conflict);
    assert.equal(read().text,edit);
  }
  const checked=save(recovered.text.replace('[ ]','[x]'));
  assert.equal(recover().version,checked.version);
  save(checked.text.replace('旧标题','手工改名'));
  assert.throws(()=>recover(),conflict);
  assert.match(read().text,/手工改名/);
  save('- [ ] old · 同名任务');
  assert.throws(()=>recover(),conflict);
  save('~~~\n');
  assert.throws(()=>recover(),conflict);
});

test('P2 拒绝秘密、双向控制、超长、坏编码和硬链接，故障不产生覆盖',t=>{
  const {dir,file,root,save,read}=setup(t);
  for(const bad of ['\u202e','ab\x00','字'.repeat(22000),'sk-'+'A'.repeat(48)]) {
    assert.throws(()=>save(bad),{code:'tiangong/unsafe-board'});
  }
  assert.equal(existsSync(dir),false);
  const first=save('safe');
  let i=0;
  assert.throws(()=>save('replacement',first.version,()=>{if(++i===3)throw Error('test interrupt')}),/interrupt/);
  assert.equal(read().text,'safe');
  writeFileSync(file,Buffer.from([0xff]));
  assert.equal(read().readOnly,true);
  writeFileSync(file,'safe');
  linkSync(file,join(root,'alias'));
  assert.equal(read().readOnly,true);
  assert.throws(()=>save('replacement',first.version));
  assert.equal(readFileSync(file,'utf8'),'safe');
});

test('P2 工作区或备份目录落入外部天工时禁止写入',t=>{
  const {root,home,read}=setup(t);
  const external=join(root,'.tiangong');
  mkdirSync(external);
  assert.equal(boardOverview(external).readOnly,true);
  assert.throws(()=>writeBoard(root,{version:read().version,text:'change'},legacy,external,()=>{}),{code:'tiangong/path-violation'});
  assert.throws(()=>writeBoard(external,{version:'x',text:'change'},legacy,home,()=>{}),{code:'tiangong/path-violation'});
  assert.deepEqual(readdirSync(external),[]);
});