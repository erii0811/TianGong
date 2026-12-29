/** Explicit scratch parents only. Never create or mount disks. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {dirname,join,parse,resolve} from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {boardOverview,writeBoard,recoverBoard} from '../src/dsh/engineering/board.mjs';
import {workspaceIdentity} from '../src/dsh/engineering/claims.mjs';
import {digest} from '../src/dsh/engineering/ledger.mjs';
import {fingerprint} from './check-acceptance.mjs';

const original='- [ ] 原计划\n',next='- [x] 复核完成\n',manual='- [ ] 手工修改\n';
const legacy=[{id:'older',title:'恢复旧任务',dependsOn:['first'],status:'blocked',revision:1}];
const target=root=>join(root,'.tiangong-dsh','task-board.md');
const archive=(root,home)=>join(home,'tiangong','board-backups',workspaceIdentity(root),digest(original)+'.md');
const read=file=>fs.readFileSync(file,'utf8');
const change=(root,home,text,version=boardOverview(root,legacy).version)=>writeBoard(root,{text,version},legacy,home,()=>{});

function volume(parent) {
  const where=fs.realpathSync.native(resolve(parent)),drive=parse(where).root[0];
  assert.match(where,/^[a-z]:\\/i);
  assert.ok(!where.split(/[\\/]/).some(s=>/^\.tiangong[. ]*$/i.test(s)));
  assert.ok(fs.statSync(where).isDirectory());
  const query="$ErrorActionPreference='Stop';$p=Get-Partition -DriveLetter "+drive+
    ";$d=Get-Disk -Number $p.DiskNumber;$v=Get-Volume -DriveLetter "+drive+
    ";[pscustomobject]@{disk=$d.Number;bus=[string]$d.BusType;partition=$p.PartitionNumber;fs=$v.FileSystem;offline=$d.IsOffline;readOnly=$d.IsReadOnly}|ConvertTo-Json -Compress";
  const disk=JSON.parse(execFileSync('pwsh.exe',['-NonInteractive','-NoProfile','-Command',query],
    {windowsHide:true,encoding:'utf8',timeout:30000}));
  assert.ok(Number.isInteger(disk.disk) && !disk.offline && !disk.readOnly);
  return {where,disk};
}

// Only the parent can create the random, empty sandbox. The child receives no path
// arguments other than the two directories created by the parent.
function worker() {
  const [root,home,stage,mode]=process.argv.slice(3);
  for (const dir of [root,home]) {
    assert.match(dir,/[\\/]tg-board-p7-[\w-]{6}$/);
    assert.equal(fs.realpathSync.native(dir),dir);
  }
  const file=stage==='backup'?archive(root,home):target(root);
  assert.equal(read(target(root)),original);
  const open=fs.openSync, rename=fs.renameSync;
  const hit=point=>{
    if (point===mode) {
      fs.writeFileSync(join(home,'reached'),point,{flag:'wx'});
      process.kill(process.pid,'SIGKILL');
    }
  };
  fs.openSync=(path,flags,...args)=>{
    if (flags==='wx' && String(path).startsWith(file+'.') && String(path).endsWith('.tmp')) hit('before');
    if (stage==='backup' && path===file && fs.existsSync(file)) hit('lost');
    return open(path,flags,...args);
  };
  fs.renameSync=(a,b)=>{
    assert.equal(dirname(a),dirname(b));
    const value=rename(a,b);
    if (b===file) hit('after');
    return value;
  };
  syncBuiltinESMExports();
  change(root,home,next);
  if (mode==='lost' && stage==='board') hit('lost');
  throw Error('interruption missed');
}

function withPair(a,b,fn) {
  const created=[];
  const fresh=parent=>{
    const dir=fs.mkdtempSync(join(parent,'tg-board-p7-'));
    assert.equal(dirname(dir),parent);
    const st=fs.lstatSync(dir,{bigint:true});
    assert.ok(st.isDirectory() && !st.isSymbolicLink() && st.ino);
    created.push({dir,st});
    return dir;
  };
  try {return fn(fresh(a),fresh(b));}
  finally {
    for (const {dir,st} of created) {
      const live=fs.lstatSync(dir,{bigint:true});
      assert.ok(live.isDirectory() && !live.isSymbolicLink() && live.ino===st.ino && live.dev===st.dev);
      assert.equal(fs.realpathSync.native(dir),dir);
      fs.rmSync(dir,{recursive:true,maxRetries:4});
      assert.ok(!fs.existsSync(dir));
    }
  }
}

function exercise(root,home,id,stage,mode) {
  const file=target(root),backup=archive(root,home);
  const {version}=change(root,home,original);
  const recover=()=>recoverBoard(root,{confirmed:true,ids:['older'],version:boardOverview(root,legacy).version},legacy,home,()=>{});
  const row={id,stage,mode};
  if (mode==='control') {
    const a=join(root,'cross'),b=join(home,'cross');
    fs.writeFileSync(a,'test',{flag:'wx'});
    assert.throws(()=>fs.renameSync(a,b),{code:'EXDEV'});
    assert.ok(read(a)==='test' && !fs.existsSync(b));
    row.nativeError='EXDEV';
    change(root,home,next,version);
    assert.equal(read(backup),original);
    change(root,home,read(backup));
    assert.equal(read(file),original);
    const restored=recover();
    assert.match(restored.text,/older · 恢复旧任务/);
    assert.equal(recover().version,restored.version);
    assert.equal(read(backup),original);
    row.outcome='restored-once';
  } else if (mode==='race') {
    let seen=false;
    const open=fs.openSync;
    const dest=stage==='backup'?backup:file;
    fs.openSync=(path,flags,...args)=>{
      const fd=open(path,flags,...args);
      if (flags==='wx' && String(path).startsWith(dest+'.') && String(path).endsWith('.tmp')) {
        seen=true;
        fs.writeFileSync(dest,manual,{flag:stage==='backup'?'wx':'w'});
      }
      return fd;
    };
    syncBuiltinESMExports();
    try {assert.throws(()=>change(root,home,next,version),{code:'tiangong/conflict'});}
    finally {fs.openSync=open;syncBuiltinESMExports();}
    assert.ok(seen);
    assert.equal(read(dest),manual);
    assert.equal(read(stage==='backup'?file:backup),original);
    row.outcome='manual-preserved';
  } else {
    const result=spawnSync(process.execPath,[import.meta.filename,'--worker',root,home,stage,mode],
      {windowsHide:true,timeout:15000,encoding:'utf8'});
    assert.ok(!result.error && (result.status!==0 || result.signal));
    assert.equal(read(join(home,'reached')),mode);
    const applied=stage==='board' && (mode==='after' || mode==='lost');
    assert.equal(read(file),applied?next:original);
    if (stage==='backup' && mode==='before') assert.ok(!fs.existsSync(backup));
    else assert.equal(read(backup),original);
    if (applied) assert.throws(()=>change(root,home,next,version),{code:'tiangong/conflict'});
    else change(root,home,next,version);
    assert.equal(read(file),next);
    assert.equal(read(backup),original);
    row.outcome=applied?'stale-rejected':'retry-once';
    // Trigger the next legitimate write to reap a dead writer's PID lock.
    if (applied) change(root,home,original);
  }
  for (const dir of [dirname(file),dirname(backup)]) assert.ok(!fs.readdirSync(dir).some(f=>/\.(tmp|lock|reap)$/.test(f)));
  return {...row,clean:true};
}

if (process.argv[2]==='--worker') worker();
else {
  const [p,q,strict]=process.argv.slice(2);
  assert.ok(process.platform==='win32' && p && q && (!strict || strict==='--require-physical'));
  const a=volume(p),b=volume(q);
  assert.notEqual(fs.statSync(a.where).dev,fs.statSync(b.where).dev,'distinct volumes required');
  const physical=a.disk.disk!==b.disk.disk && [a,b].every(v=>/^(NVMe|SATA|SAS|USB|SD|ATA)$/i.test(v.disk.bus));
  const report={signature:fingerprint(),volumes:[a.disk,b.disk],physical,rows:[]};
  for(const [from,to,label] of [[a,b,'AB'],[b,a,'BA']]) {
    const run=(stage,mode)=>report.rows.push(withPair(from.where,to.where,(root,home)=>
      exercise(root,home,[label,stage,mode].join('.'),stage,mode)));
    run('both','control');
    for(const stage of ['backup','board']) for(const mode of ['before','after','lost','race']) run(stage,mode);
  }
  assert.equal(report.signature,fingerprint());
  assert.equal(report.rows.length,18);
  console.log(JSON.stringify(report,null,2));
  if(strict && !physical)process.exitCode=2;
}
