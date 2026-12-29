// Offline Windows integration exercise. Only the transport and fault boundaries are simulated.
// Run in a disposable <lab>/plugin. Do not install or import this file into an ordinary profile.
import assert from 'node:assert/strict';
import {existsSync,readFileSync,writeFileSync,realpathSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname,resolve,basename} from 'node:path';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mockReleases} from '../../test/fixtures/update-release.mjs';
import {githubReleases} from '../../test/fixtures/github-releases.mjs';
import {controller} from '../../src/dsh/update/controller.mjs';
import {distribution,snapshot} from '../../src/dsh/update/storage.mjs';
import {verifyDelivery} from '../../scripts/prepare-update.mjs';
import {fingerprint} from '../../scripts/check-acceptance.mjs';

const pkg='@erii0811/tiangong-dsh',profile='tgopen', prior='95c795905f8621d24ef143557de4e9e735e8bfc0cb304d47c2d831915ba5d434';
const read=f=>JSON.parse(readFileSync(f,'utf8'));
const write=(file,data)=>writeFileSync(file,typeof data==='string'?data:JSON.stringify(data),{flag:'wx'});
const project=realpathSync(resolve(import.meta.dirname,'../..'));
const lab=dirname(project);
const checkRoot=()=>{
  assert.ok(process.platform==='win32' && project===join(lab,'plugin') && !existsSync(join(project,'.git')));
  assert.equal(realpathSync(tmpdir()),join(lab,'tmp'));
};
export const name='tg-open-test',inject=['connection'];
export function apply(ctx){
  checkRoot();
  const box=realpathSync(process.env.TG_OPEN_BOX);
  assert.ok(dirname(box)===tmpdir() && basename(box).startsWith('tg-release-'));
  assert.equal(process.env.DSH_HOME,join(box,'home'));
  assert.equal(process.cwd(),join(box,'project'));
  assert.equal(readFileSync(join(box,'owner'),'utf8'),process.env.TG_OPEN_ID);
  ctx.effect(()=>{
    const timer=setTimeout(async()=>{
      const step=process.env.TG_OPEN_STEP;
      const log=value=>write(join(box,step+'.json'),value);
      try{
        const {version,archive,approved,initial,scenario,github}=read(join(box,'config.json'));
        const manager=ctx.get('pluginManager');
        const installed=async()=>(await manager.listBundles({names:[pkg]}))[0];
        const feed=github ? githubReleases() : mockReleases();
        if(github && step==='first'){
          feed.publish('0.2.0-rc.3',readFileSync(initial.archive));
          feed.publish(version,readFileSync(archive));
        }
        const policyFile=join(box,'public-policy.json');
        if(step==='first' && github){
          write(policyFile,{mode:'github',root:join(box,'state'),profile:join(box,'home','profiles',profile),channel:'stable'});
          assert.ok((await installed()).source.startsWith('file:'));
        }else if(step==='first'){
          write(policyFile,{keys:feed.keys,root:join(box,'state'),initial,channel:'stable'});
          const envelope=feed.publish(version,readFileSync(archive));
          const file=join(box,'tiangong-update.json');
          write(file,envelope);
          assert.ok(verifyDelivery(archive,approved,file,feed.keys,'0.2.0-rc.3','rc').verified);
        }
        const policy=read(policyFile);
        const changes=[];
        // The facade forwards all changes to the native manager. Only this test caller sees a lost reply.
        const facade={
          listBundles:opts=>manager.listBundles(opts),
          async removeBundle(id){
            assert.equal(id,pkg);
            const result=await manager.removeBundle(id);
            assert.equal(result.application,'applied');
            changes.push('remove');
            if(scenario==='interrupt'&&step==='first'){
              assert.equal(await installed(),undefined);
              log({step,changes,installed:null,requests:feed.count(),interrupted:true});
              process.exit(86);
            }
            return result;
          },
          async installBundle(path,opts){
            const result=await manager.installBundle(path,opts);
            const active=(await installed()).version;
            changes.push(active);
            if(scenario==='lost'&&active===version)throw Error('simulated lost install reply');
            return result;
          }
        };
        const services={connection:ctx.connection,on:ctx.on.bind(ctx),emit:ctx.emit.bind(ctx),
          get:key=>key==='pluginManager'?facade:ctx.get(key)};
        const app=controller(services,policy,{request:feed.request,schedule:()=>null,cancel:()=>{}});
        if(scenario==='isolated'){
          await app.run();
          assert.equal(app.view().status,'blocked');
          assert.equal(feed.count(),0);
          assert.deepEqual(changes,[]);
          const active=await installed();
          assert.ok(active.source.startsWith('file:') && active.enabled && active.version==='0.2.0-rc.3');
          await app.dispose();
          log({step,status:'blocked',installed:active.version,changes,requests:0});
          process.exit(0);
        }
        if(step==='first'&&version.includes('-rc.')){
          await app.run();
          assert.equal(app.view().status,'current');
          assert.equal(changes.length,0);
          assert.equal(app.rpc('updates.configure',{channel:'rc',enabled:true,confirmed:true}).channel,'rc');
        }
        await app.run();
        const row=await installed(),state=app.view(),answers=[];
        ctx.emit('tiangong-dsh/update-ready',x=>answers.push(x.version));
        const expected=scenario==='success'?version:'0.2.0-rc.3';
        assert.equal(row.version,expected);
        assert.deepEqual(answers,[expected]);
        assert.equal(state.current,expected);
        assert.equal(state.status,step==='second'&&scenario!=='interrupt'?'current':
          scenario==='success'?'updated':'rolled-back');
        if(step==='second'&&scenario==='interrupt')assert.equal(feed.count(),0);
        if(step==='first'&&scenario==='lost'){
          await app.run();
          assert.equal(app.view().status,'blocked');
        }
        assert.deepEqual(changes,step==='second'?(scenario==='interrupt'?[expected]:[]):
          scenario==='lost'?['remove',version,'remove',expected]:['remove',version]);
        await app.dispose();
        log({step,status:state.status,installed:row.version,changes,requests:feed.count(),ready:answers[0]});
        process.exit(0);
      }catch(error){
        log({error:error.name,code:error.code,at:error.stack?.match(/open-update-lab.mjs:\d+/)?.[0]});
        process.exit(1);
      }
    },1800);
    return ()=>clearTimeout(timer);
  });
}
if(import.meta.main){
  checkRoot();
  const [desktop,base,archive,approved,mode='signed']=process.argv.slice(2);
  assert.ok(['github','signed'].includes(mode));
  const github=mode==='github';
  const {version}=distribution(archive,approved),before=fingerprint();
  const baseline=distribution(base,prior);
  const results=[];
  for(const scenario of ['success','lost','interrupt',...github?['isolated']:[]]){
    const box=mkdtempSync(join(tmpdir(),'tg-release-')),id=randomUUID();
    const home=join(box,'home'),work=join(box,'project'),path=join(box,'base'),dir=join(home,'profiles',profile);
    const native=github && scenario!=='isolated';
    for(const d of [work,native?home:dir,join(box,'state'),join(box,'local'),join(box,'roam')])mkdirSync(d,{recursive:true});
    write(join(box,'owner'),id);
    const initial={path,archive:base,sha256:prior};
    for(const [file,data] of baseline.entries){
      mkdirSync(dirname(join(path,file)),{recursive:true});
      writeFileSync(join(path,file),data,{flag:'wx'});
    }
    snapshot({initial},null);
    write(join(box,'config.json'),{version,archive,approved,initial,scenario,github});
    if(!native){
      write(join(dir,'package.json'),{name:'dsh-profile-tgopen',private:true,dependencies:{},
        dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app']}}});
      for(const f of ['cordis.yml','cordis.patch.yml'])write(join(dir,f),'[]\n');
    }
    const sentinels=['home/tiangong/memory','home/tiangong/skills','project/.tiangong-dsh/memory',
      'project/.tiangong-dsh/engineering','project/.tiangong-dsh/settings'].map(d=>join(box,d,'sentinel.txt'));
    for(const f of sentinels){mkdirSync(dirname(f),{recursive:true});write(f,id);}
    const patch=join(box,'probe.yml');
    write(patch,'- insert:\n    - id: tg-open-test\n      name: '+JSON.stringify(import.meta.filename.replaceAll('\\','/'))+'\n');
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>
      /^(Path|ComSpec|SystemRoot|windir|SystemDrive|ProgramFiles(?:\(x86\))?|PATHEXT|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(k)));
    Object.assign(env,{HOME:box,USERPROFILE:box,DSH_HOME:home,TEMP:tmpdir(),TMP:tmpdir(),TMPDIR:tmpdir(),
      LOCALAPPDATA:join(box,'local'),APPDATA:join(box,'roam'),npm_config_offline:'true',npm_config_ignore_scripts:'true',
      ELECTRON_RUN_AS_NODE:'1',TG_OPEN_ID:id,TG_OPEN_BOX:box,HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',NO_PROXY:'localhost,127.0.0.1'});
    function run(step,args,expected=0){
      const result=spawnSync(join(desktop,'DeepSeek Harness.exe'),['--expose-internals',
        join(desktop,'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'),...args],
        {env:{...env,TG_OPEN_STEP:step},cwd:work,windowsHide:true,timeout:65000,stdio:'ignore'});
      const log=join(box,step+'.json');
      if(result.status!==expected&&existsSync(log))console.error(read(log).at??'unexpected stage');
      assert.equal(result.status,expected,scenario+' '+step);
      for(const f of sentinels)assert.equal(readFileSync(f,'utf8'),id);
      return step==='add'?null:read(log);
    }
    run('add',['plugin','--profile',profile,'add',github?base:path,'--offline','--ignore-scripts']);
    if(native){
      // Let the CLI choose its own package layout. Only enable Web in this
      // disposable profile after the native installer has initialized it.
      const file=join(dir,'package.json'),manifest=read(file);
      const bundles=manifest.dsh.profile.bundles;
      if(!bundles.includes('@deepseek-ai/dsh-web-app'))bundles.splice(1,0,'@deepseek-ai/dsh-web-app');
      writeFileSync(file,JSON.stringify(manifest));
    }
    const args=['--profile',profile,'--patch',patch,'--host','127.0.0.1','--port','0','--no-open'];
    const one=run('first',args,scenario==='interrupt'?86:0),two=run('second',args);
    assert.ok(!one.error&&!two.error);
    assert.equal(fingerprint(),before);
    assert.ok(dirname(box)===tmpdir() && realpathSync(box)===box && readFileSync(join(box,'owner'),'utf8')===id);
    rmSync(box,{recursive:true,maxRetries:4});
    results.push({scenario,one,two,sentinels:sentinels.length,clean:!existsSync(box)});
  }
  console.log(JSON.stringify({build:before,artifact:approved,version,results,offline:true,mode,ephemeral:!github,release:false},null,2));
}
