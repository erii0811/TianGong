import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {githubReleases} from './fixtures/github-releases.mjs';
import {fetchUpdate,verifyReceipt,verifyEnvelope} from '../src/dsh/update/feed.mjs';

const options = {current:'0.2.0-rc.3', channel:'stable', mode:'github'};
const data = Buffer.from('package');
const sha = v => createHash('sha256').update(v).digest('hex');

test('GitHub 普通更新核对两个附件，渠道独立且不接受草稿或降级', async () => {
  const f=githubReleases();
  f.publish('0.3.0',data);
  f.publish('0.4.0-rc.2',data);
  f.publish('0.5.0',data).draft=true;
  f.releases.unshift({tag_name:'v9.0.0'});
  const get = extra => fetchUpdate({...options,...extra,request:f.request});
  const stable=await get();
  assert.deepEqual(stable.bytes,data);
  assert.equal(stable.envelope.statement.version,'0.3.0');
  assert.equal(stable.envelope.statement.sha256,sha(data));
  assert.equal(f.calls.length,3);
  assert.ok(f.calls[1].endsWith('.tgz.sha256') && f.calls[2].endsWith('.tgz'));
  assert.equal((await get({channel:'rc'})).envelope.statement.version,'0.4.0-rc.2');
  assert.equal(await get({current:'0.3.0'}),null);
  assert.equal(await get({current:'0.4.0-rc.3'}),null);
  assert.throws(()=>verifyReceipt(stable.envelope,{...options,now:stable.envelope.statement.checkedAt+86400000}));
  assert.throws(()=>verifyEnvelope(stable.envelope,options));
});

test('普通更新拒绝错误文件名、摘要、长度、下载路径、内容和缺失的 GitHub 元数据', async () => {
  for(const change of [
    a=>a.pop(), a=>a.push(a[1]), a=>delete a[0].digest, a=>delete a[1].digest, a=>delete a[1].size,
    a=>delete a[0].id, a=>a[0].id=a[1].id, a=>a[1].state='open', a=>a[0].size++,
    a=>a[1].browser_download_url='https://github.com/untrusted/other/checksum',
    a=>a[0].digest='sha256:'+'0'.repeat(64),
    (a,f)=>f.files.set(a[0].browser_download_url,Buffer.from('PACKAge')),
    (a,f)=>f.files.set(a[1].browser_download_url,Buffer.alloc(a[1].size,65)),
    (a,f)=>{const b=Buffer.from(sha(data)+'  wrong.tgz\n');a[1].digest='sha256:'+sha(b);a[1].size=b.length;
      f.files.set(a[1].browser_download_url,b);},
  ]){
    const f=githubReleases();
    f.publish('0.2.0',data);
    change(f.publish('0.3.0',data).assets,f);
    await assert.rejects(fetchUpdate({...options,request:f.request}));
    assert.ok(!f.calls.some(url=>url.includes('dsh-v0.2.0')));
  }
});

test('普通版信任来源只能显式指定，缺少受管密钥或混合模式时联网前停止',async()=>{
  const f=githubReleases();
  f.publish('0.3.0',data);
  for(const extra of [{mode:undefined},{mode:'signed'},{mode:'auto'},{keys:null},{keys:{}}])
    await assert.rejects(fetchUpdate({...options,...extra,request:f.request}));
  assert.equal(f.count(),0);
});

test('待机复核识别被替换、被撤下的发行和稳定版切换，禁止沿用旧摘要',async()=>{
  const f=githubReleases();
  const r=f.publish('0.3.0',data);
  const config={...options,request:f.request};
  const {envelope:recheck}=await fetchUpdate(config);
  assert.deepEqual(await fetchUpdate({...config,recheck}),{envelope:recheck});
  r.assets[0].id+=2;
  assert.deepEqual(await fetchUpdate({...config,recheck}),{changed:true});
  r.draft=true;
  assert.equal(await fetchUpdate({...config,recheck}),null);
  assert.equal(f.count(),6);
});
