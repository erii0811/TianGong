// Run from a disposable <lab>/plugin only. Retain the archived P9 scripts unchanged.
// Bind the two input packages before loading the offline CLI or either plugin.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync,realpathSync,mkdirSync,copyFileSync,constants} from 'node:fs';
import {join,dirname} from 'node:path';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {fingerprint} from '../../scripts/check-acceptance.mjs';
import {inventory} from '../../scripts/desktop-deployment.mjs';
import {inspectRelease} from '../../scripts/release-attestation.mjs';

const here=import.meta.dirname, root=realpathSync(join(here,'../..')), lab=dirname(root);
assert.equal(root,join(lab,'plugin'));
assert.equal(realpathSync(tmpdir()),join(lab,'tmp'));
assert.ok(!existsSync(join(root,'.git')) && process.platform==='win32');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const [desktop,baseline,archive,digest,planPin,...extra]=process.argv.slice(2);
assert.ok(!extra.length && ((digest===undefined && planPin===undefined) ||
  [digest,planPin].every(v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v))));
const build=fingerprint();
const prior='95c795905f8621d24ef143557de4e9e735e8bfc0cb304d47c2d831915ba5d434';
const candidate=digest??'607c2cb195d1278401c173faf9e8390e923efc18b66fbbd59996b6447371a90b';
const plan=readFileSync(join(lab,'reports','deployment.json'));
assert.equal(sha(plan),planPin??'dc8febf90a5dfc79c0cdf034290a04a467031a28bc01d73f7d5a0fb84571157a');
const {version:target}=JSON.parse(plan);
assert.match(target,/^\d+\.\d+\.\d+(?:-rc\.\d+)?$/);
assert.notEqual(candidate,prior);
const bundle=join(lab,'bundle');
mkdirSync(bundle);
for(const [key,input,expected,version] of [['rc',baseline,prior,'0.2.0-rc.3'],['candidate',archive,candidate,target]]){
  assert.equal(sha(readFileSync(input)),expected);
  assert.equal(inspectRelease(input).version,version);
  const file=join(bundle,key+'-'+expected.slice(0,12)+'.tgz');
  copyFileSync(input,file,constants.COPYFILE_EXCL);
  assert.equal(sha(readFileSync(file)),expected);
  if(key==='candidate')assert.deepEqual(inventory(file,desktop,build),JSON.parse(plan));
}

function materialize(name,expected,changes){
  const bytes=readFileSync(join(here,'p9-'+name+'.mjs'));
  assert.equal(sha(bytes),expected);
  let source=bytes.toString('utf8').replaceAll('\r\n','\n');
  for(const [from,to] of changes){
    assert.equal(source.split(from).length,2,from);
    source=source.replace(from,()=>to);
  }
  const file=join(here,'local-p7-'+name+'.mjs');
  writeFileSync(file,source,{flag:'wx'});
  return file;
}
materialize('pack','5691828825ce3e6143b16cfdfbdde8e604ae24c9ffb99a177a7787dbacf8485e',[
  ['da4d00a0387b73fb645aec7ef149c2f8c582921972720fb1f4e0a82732f081e2',build],
  ['710b59a0b9027cb7e489628fb0b595026949c2a72c76115d3bef82a65af70877',candidate],
  ['40ccd79d0dfe988e94b2bb79bd957671d6924ee42a2f0a65f2936f262c1762ab',prior],
  ["candidate:'0.2.0-alpha.2',rc:'0.2.0-rc.1'","candidate:'"+target+"',rc:'0.2.0-rc.3'"],
]);
materialize('client','c0db03a26d0e8e179476637ebeb51d90f6778b3e9613ef0eb5c360efce385950',[
  ['await check(records);',[
    'await check(records);',
    "if(version==='"+target+"'){",
    "  const settings=async()=>{const response=await call('settings','settings.get');",
    "    if(!response.ok || response.value.storageBackend!=='storageDomain')throw Error('storage');",
    "    return response.value.settings.officialSkills;};",
    '  const flags=await settings();',
    "  if(Object.keys(flags).length!==12 || flags.pause!==add || !flags.handoff)throw Error('preferences');",
    "  if(add && !(await call('settings','settings.update',{officialSkills:{pause:false}})).ok)throw Error('disable');",
    "  if((await settings()).pause!==false)throw Error('persistence');",
    '}',
  ].join('\n') ],
]);
// Account for live unrelated desktop processes by PID, without querying their
// arguments or closing them. A replacement, disappearing or extra PID fails.
const driver=materialize('profile','940ea5c63cc125a281f405c66ff18891e58a8ec250886adf9d8ecd0e172e1f25',[
  ["'./p9-pack.mjs'","'./local-p7-pack.mjs'"],
  ["'p9-client.mjs'","'local-p7-client.mjs'"],
  [String.raw`const idle=()=>!/DeepSeek Harness\.exe/i.test(sys('tasklist',['/FI','IMAGENAME eq DeepSeek Harness.exe','/NH','/FO','CSV']));`,[
    "function processes(){return sys('tasklist',['/FI','IMAGENAME eq DeepSeek Harness.exe','/NH','/FO','CSV']).split(/\\r?\\n/).filter(x=>/DeepSeek Harness\\.exe/i.test(x)).map(x=>{",
    " const id=/^\"DeepSeek Harness\\.exe\",\"(\\d+)\"/i.exec(x);assert.ok(id);return Number(id[1]);}).sort((a,b)=>a-b);}",
    'const before=processes();',
    'const idle=()=>JSON.stringify(before)===JSON.stringify(processes());',
  ].join('\n')],
  ['const exit=once(child,','assert.ok(child.pid && !before.includes(child.pid));const exit=once(child,'],
  ['{arm,signature,episodes,clean:true','{arm,signature,episodes,preexisting:before.length,remaining:processes().length,pauseDisabledPreserved:true,clean:true'],
]);
process.argv[3]='rc';
await import(pathToFileURL(driver).href);
