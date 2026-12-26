// Independent operator tooling. Never executes package code, edits a profile or
// follows a package-provided launch target. Pin the inventory out of band.
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync,lstatSync,realpathSync,openSync,readSync,closeSync,fstatSync,
  mkdirSync,readdirSync} from 'node:fs';
import {join,dirname,resolve} from 'node:path';
import assert from 'node:assert/strict';
import {inspectRelease,packageEntries} from './release-attestation.mjs';

export const dx12Switch='--disable-gpu-process-for-dx12-info-collection';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const hex=/^[0-9a-f]{64}$/;
function directory(p) {
  assert.equal(realpathSync(p),resolve(p));
  assert.ok(lstatSync(p).isDirectory());
}
function fileDigest(path,limit=1024*1024*1024){
  const s=lstatSync(path,{bigint:true});
  assert.ok(s.isFile() && s.nlink===1n && s.size<=BigInt(limit) && realpathSync(path)===resolve(path));
  const same=t=>['dev','ino','mtimeNs','ctimeNs','size'].every(k=>s[k]===t[k]);
  const fd=openSync(path,'r');
  try{
    const buf=Buffer.allocUnsafe(256*1024),hash=createHash('sha256');
    assert.ok(same(fstatSync(fd,{bigint:true})));
    let total=0,n;
    while((n=readSync(fd,buf))>0){total+=n;assert.ok(total<=limit);hash.update(buf.subarray(0,n));}
    assert.ok(BigInt(total)===s.size && same(fstatSync(fd,{bigint:true})) && same(lstatSync(path,{bigint:true})));
    return hash.digest('hex');
  }finally{closeSync(fd);}
}
export function inventory(archive,desktop,build){
  assert.match(build,hex);
  directory(desktop);
  return {profile:'tiangong.dsh.deployment.v1',...inspectRelease(archive),build,
    exe:fileDigest(join(desktop,'DeepSeek Harness.exe')),asar:fileDigest(join(desktop,'resources','app.asar')),
    platform:process.platform,arch:process.arch,gpuMode:'skip-dx12-info',args:[dx12Switch]};
}

export function checkDeployment(archive,desktop,target,plan,pin,stage=false) {
  assert.match(pin,hex);
  assert.equal(fileDigest(plan,8192),pin,'plan');
  const bytes=readFileSync(plan);
  assert.equal(sha(bytes),pin,'plan');
  const p=JSON.parse(bytes);
  const current=inventory(archive,desktop,p.build);
  assert.deepEqual(current,p,'deployment drift');
  const entries=packageEntries(archive,p.artifact);
  const root=resolve(target);
  directory(dirname(root));
  if(stage){
    mkdirSync(root,{mode:0o700}); // exclusive, never merge with an existing tree
    directory(root);
    for(const [name,data] of entries){
      const path=join(root,name);
      mkdirSync(dirname(path),{recursive:true,mode:0o700});
      directory(dirname(path));
      writeFileSync(path,data,{mode:0o600,flag:'wx'});
    }
  }
  const expected=new Map(entries);
  function inspect(folder,prefix=''){
    directory(folder);
    for(const name of readdirSync(folder)){
      const path=join(folder,name),key=prefix+name;
      if(lstatSync(path).isDirectory()){
        assert.ok(entries.some(([k])=>k.startsWith(key+'/')),'extra directory');
        inspect(path,key+'/');
      }else{
        assert.ok(expected.has(key),'extra file');
        assert.equal(fileDigest(path,16*1024*1024),sha(expected.get(key)),'file mismatch');
        expected.delete(key);
      }
    }
  }
  inspect(root);
  assert.equal(expected.size,0,'missing files');
  return {...p,environment:pin,files:entries.length,release:false};
}

if(import.meta.main){
  try{
    const [command,archive,desktop,arg,plan,...rest]=process.argv.slice(2);
    assert.equal(rest.length,0);
    if(command==='inventory'){
      assert.equal(plan,undefined);
      console.log(JSON.stringify(inventory(archive,desktop,arg)));
    }else{
      assert.ok(command==='stage'||command==='verify');
      console.log(JSON.stringify(checkDeployment(archive,desktop,arg,plan,process.env.TIANGONG_DEPLOYMENT_SHA256,command==='stage')));
    }
  }catch{console.error(JSON.stringify({verified:false,release:false,reason:'deployment-rejected'}));process.exitCode=1;}
}
