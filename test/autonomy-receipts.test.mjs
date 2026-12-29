import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {checkActivation,checkNative,checkVolumes} from '../scripts/check-p7.mjs';

function rejectsChanges(check,control,changes) {
  for (const [label,change] of Object.entries(changes)) {
    const probe=structuredClone(control);
    change(probe);
    assert.throws(()=>check(probe),{code:'ERR_ASSERTION'},label);
  }
}

// 合成对照仅用于复核器单测，不作为物理双盘或激活实测回执。
function volumeRows(side) {
  return [
    ['both','control','restored-once'],
    ['backup','before','retry-once'],
    ['backup','after','retry-once'],
    ['backup','lost','retry-once'],
    ['backup','race','manual-preserved'],
    ['board','before','retry-once'],
    ['board','after','stale-rejected'],
    ['board','lost','stale-rejected'],
    ['board','race','manual-preserved'],
  ].map(([stage,mode,outcome])=>({
    id:[side,stage,mode].join('.'),stage,mode,outcome,clean:true,
    ...(mode==='control'?{nativeError:'EXDEV'}:{}),
  }));
}

test('P7 宿主与跨卷原始证据不得删减、错配或用字符串冒充成功',()=>{
  const native=JSON.parse(readFileSync(new URL('../docs/reliability/evidence/native-faults-round-7.json',import.meta.url),'utf8'));
  native.hostBuild=createHash('sha256').update(readFileSync(new URL('../lib/index.js',import.meta.url))).digest('hex');
  const b04=probe=>probe.rows.find(row=>row.boundary==='B04');
  checkNative(native);
  rejectsChanges(checkNative,native,{
    '错用其他构建':p=>{p.hostBuild='0'.repeat(64)},
    '成功标志为字符串':p=>{p.ok='true'},
    '缺少原生中断记录':p=>p.rows.pop(),
    'B04 缺少屏障':p=>{delete b04(p).barrier},
    'B04 缺少审批':p=>{delete b04(p).approval},
    'B04 缺少审批请求序号':p=>{delete b04(p).approval.asked},
    'B04 审批先于请求':p=>{b04(p).approval.decided=b04(p).approval.asked-1},
    'B04 未决冒充已提交':p=>{b04(p).effect='committed'},
    'B04 重复批准':p=>{b04(p).repeatedApprovals=1},
    'B04 未清理':p=>{b04(p).cleaned=false},
    '恢复后未收工':p=>{p.rows.find(r=>r.boundary==='B09').outcome.closed=false},
  });

  const volumes={
    physical:true,
    volumes:[
      {disk:0,partition:1,bus:'NVMe',fs:'NTFS',offline:false,readOnly:false},
      {disk:1,partition:2,bus:'NVMe',fs:'NTFS',offline:false,readOnly:false},
    ],
    rows:[...volumeRows('AB'),...volumeRows('BA')],
  };
  assert.equal(checkVolumes(volumes),true);
  const sameDisk=structuredClone(volumes);
  sameDisk.volumes[1].disk=0;
  sameDisk.physical=false;
  assert.equal(checkVolumes(sameDisk),false);
  rejectsChanges(checkVolumes,volumes,{
    '缺少卷文件系统':p=>{delete p.volumes[0].fs},
    '数组冒充设备总线':p=>{p.volumes[1].bus=['NVMe']},
    '同盘异分区冒充双盘':p=>{p.volumes[1].disk=0},
    '缺少反向样本':p=>p.rows.pop(),
    '用正向样本重复充数':p=>{p.rows[9]=p.rows[0]},
    '缺少跨卷改名错误':p=>{delete p.rows[0].nativeError},
    '对照清理为字符串':p=>{p.rows[0].clean='true'},
    '反向故障清理为字符串':p=>{p.rows.at(-1).clean='true'},
    '看板丢响应后错误重试':p=>{p.rows.find(r=>r.id==='BA.board.lost').outcome='retry-once'},
  });

  const base={created:1,started:1,assigned:0,phase:'running',unknown:false,spent:2048,reserve:2048,clean:true};
  const balance={committed:2048,available:26752};
  const uncertain={...balance,phase:'reconciling',frozen:true,disposition:'uncertain',lookup:'native-task-and-child'};
  const activation={rows:[
    {...base,mode:'control',killed:false,assigned:1,end:'returned',snapshot:{...balance,phase:'running',frozen:false}},
    {...base,mode:'before',killed:true,started:0,end:null,snapshot:{...uncertain}},
    {...base,mode:'after',killed:true,end:null,snapshot:{...uncertain}},
    {...base,mode:'lost',killed:false,end:'uncertain',snapshot:{...uncertain}},
    {...base,mode:'race',killed:false,phase:'pending',unknown:true,end:'failed',snapshot:{...balance,phase:'pending',frozen:true}},
  ]};
  checkActivation(activation);
  rejectsChanges(checkActivation,activation,{
    '缺少竞态记录':p=>p.rows.pop(),
    '余额为负':p=>{p.rows[0].snapshot.available=-1},
    '启动前已有子进程':p=>{p.rows[1].started=1},
    '启动后重复指派':p=>{p.rows[2].assigned=1},
    '丢响应后伪造成功终态':p=>{p.rows[3].end='returned'},
    '丢响应后缺少核对路径':p=>{delete p.rows[3].snapshot.lookup},
    '收工竞态未冻结':p=>{p.rows[4].snapshot.frozen=false},
    '清理标志为字符串':p=>{p.rows[4].clean='true'},
  });
});
