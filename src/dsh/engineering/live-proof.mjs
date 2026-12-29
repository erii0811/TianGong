// The trust anchor is provisioned by the Host operator. Neither the project,
// the model, the UI nor the signed envelope may choose a verification key.
import { createPublicKey, randomBytes, verify } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest, readStable } from './ledger.mjs';
import { needsLive } from './claims.mjs';

const hash = value => digest(JSON.stringify(value));
const hex = value => typeof value==='string' && /^[0-9a-f]{64}$/.test(value);
const ttl=60*60*1000;
const missing = reason => ({valid:false,reason});
const fields = (value,keys) => value && !Array.isArray(value) && typeof value==='object'
  && Object.keys(value).length===keys.length && keys.every(k=>Object.hasOwn(value,k));
const profile='tiangong.dsh.live.v2';
const common=['entry','restart','failure','cleanup'];
const suites={host:common,desktop:[...common,'renderer','slots','theme','keyboard','accessibility','responsive']};
const installation=dirname(fileURLToPath(import.meta.url));

// Always sample the actual installed build. The operator separately pins the
// version of the target environment and the reviewed suite for this task.
export function installedBuild(dir=installation) {
  const sample=name=>{
    const bytes=readStable(dir,name,8*1024*1024);
    if (!bytes?.length) throw Error('missing-build');
    return digest(bytes);
  };
  return {host:sample('index.js'),client:sample('client.js')};
}

function authority(config) {
  if (!config || !hex(config.principal) || !hex(config.workspace) || !hex(config.suite)
    || !['host','desktop'].includes(config.scope) || !hex(config.task)
    || !hex(config.environment) || !hex(config.artifact)
    || (config.scope==='desktop' && !['default','skip-dx12-info'].includes(config.gpuMode))
    || typeof config.version!=='string' || !/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i.test(config.version) || config.version.length>48
    || typeof config.publicKey!=='string' || config.publicKey.length!==60) return;
  const der=Buffer.from(config.publicKey,'base64');
  const key=createPublicKey({key:der,format:'der',type:'spki'});
  if (key.asymmetricKeyType!=='ed25519' || key.export({format:'der',type:'spki'}).toString('base64')!==config.publicKey) return;
  const {principal,workspace,task,suite,scope,version,environment,artifact}=config;
  const issuer=digest(der);
  const gpuMode=scope==='desktop'?config.gpuMode:null;
  return {key,issuer,principal,workspace,task,suite,scope,version,environment,artifact,gpuMode,
    policy:hash([profile,issuer,principal,workspace,task,suite,scope,version,environment,artifact,gpuMode])};
}

export function createLiveVerifier(home,config,build=installedBuild) {
  if (Array.isArray(config)) {
    // Per-task keys may differ. Never pick a winner between ambiguous pins.
    const entries=config.length<=64?config.map(pin=>({workspace:pin?.workspace,task:pin?.task,
      verifier:createLiveVerifier(home,Array.isArray(pin)?null:pin,build)})):[];
    const lookup=(data,task)=>{
      const matches=entries.filter(item=>item.workspace===data.binding && item.task===digest(task.id));
      return matches.length===1?matches[0].verifier:null;
    };
    return {
      inspect:(data,task,...args)=>lookup(data,task)?.inspect(data,task,...args)??missing('scope'),
      current:(data,task,claim)=>!needsLive(task) || lookup(data,task)?.current(data,task,claim)===true,
    };
  }
  let pin,boot;
  try {
    pin=authority(config);
    if (pin) boot=build();
  } catch { pin=null; }
  function inspect(data,task,claim,previous,create=false) {
    try {
      if (!pin) return missing('unconfigured');
      const {candidate,workspace,sources,review,test}=claim;
      const session=data.coordination;
      if (data.binding!==workspace || pin.workspace!==workspace || pin.task!==digest(task.id)
        || (task.files.some(x=>/^(?:src\/dsh\/client|locale)\//i.test(x.replaceAll('\\','/'))) && pin.scope!=='desktop')) return missing('scope');
      if (!review?.valid || !test?.valid || !session?.principal || !hex(candidate) || !hex(sources)
        || [review.actor,test.actor,session.principal,digest(session.owner??'')].includes(pin.principal)
        || !hex(review.actor) || !hex(test.actor) || !hex(session.principal)
        || session.owner===pin.principal.slice(0,16) || review.actor===test.actor) return missing('separation');
      const {host,client}=build();
      if (!hex(host) || !hex(client) || boot.host!==host || boot.client!==client) return missing('build');
      const now=Date.now();
      const subject=hash([pin.policy,workspace,pin.task,candidate,sources,session.generation,
        session.principal,review.actor,test.actor,review.refs,review.at,test.call,test.result,test.at,host,client]);
      let request=previous?.request;
      const limit=Math.min(review.expiresAt,test.expiresAt);
      if (!Number.isSafeInteger(limit) || limit<=now) return missing('expired');
      if (request?.subject!==subject || request?.expiresAt<=now) {
        if (!create) return missing('stale');
        request={profile,subject,nonce:randomBytes(32).toString('hex'),issuer:pin.issuer,principal:pin.principal,
          workspace,task:pin.task,candidate,sources,generation:session.generation,host,client,version:pin.version,
          scope:pin.scope,suite:pin.suite,environment:pin.environment,artifact:pin.artifact,
          gpuMode:pin.gpuMode,issuedAt:now,expiresAt:Math.min(limit,now+ttl)};
      }
      if (!hex(request.nonce) || request.issuedAt>now || request.expiresAt>limit
        || request.expiresAt>request.issuedAt+ttl) return missing('stale');
      const deny=reason=>({valid:false,reason,request});
      const path=join(home,'tiangong','live',request.nonce+'.json');
      const bytes=readStable(home,path,16*1024);
      if (!bytes) return deny('pending');
      const envelope=JSON.parse(bytes.toString('utf8'));
      if (!fields(envelope,['statement','signature']) || typeof envelope.signature!=='string'
        || !/^[A-Za-z0-9+/]{86}==$/.test(envelope.signature)) return deny('invalid');
      const p=envelope.statement;
      if (!fields(p,['profile','request','environment','run','start','end','checks','exit'])
        || p.profile!==profile || p.request!==hash(request) || p.environment!==pin.environment || !hex(p.run)
        || !Number.isSafeInteger(p.start) || !Number.isSafeInteger(p.end) || p.start<request.issuedAt
        || p.end<p.start || p.end>now || p.end>=request.expiresAt) return deny('binding');
      if (!Array.isArray(p.checks) || p.checks.length!==suites[pin.scope].length ||
        p.checks.some((row,i)=>!Array.isArray(row) || row.length!==3 || row[0]!==suites[pin.scope][i]
          || row[1]!=='pass' || !hex(row[2])) || new Set(p.checks.map(row=>row[2])).size!==p.checks.length) return deny('coverage');
      if (pin.scope==='desktop') {
        // The custodian attests to the independent observer's verdict, never
        // just the return code of the application that was under test.
        const e=p.exit;
        if (!fields(e,['raw','cycles','primaries','gpu','assists','late','native','primaryOnly','clean','code','gpuMode'])
          || e.gpuMode!==pin.gpuMode
          || e.raw!==p.checks[3][2] || e.cycles!==20 || e.primaries!==3 || !Number.isSafeInteger(e.gpu) || e.gpu<3
          || e.assists!==0 || e.late!==0 || e.native!==true || e.primaryOnly!==true || e.clean!==true
          || e.code!==0) return deny('coverage');
      } else if(p.exit!==null) return deny('coverage');
      const signature=Buffer.from(envelope.signature,'base64');
      if (signature.toString('base64')!==envelope.signature ||
        !verify(null,Buffer.from(JSON.stringify(p)),pin.key,signature)) return deny('signature');
      return {valid:true,request,at:p.end,expiresAt:request.expiresAt,issuer:pin.issuer,
        ref:hash([p,envelope.signature]),environment:p.environment,run:p.run,checks:p.checks.map(x=>x[0])};
    } catch { return missing('invalid'); }
  }
  function current(data,task,claim) {
    if (!needsLive(task)) return true;
    if (!claim?.live?.valid) return false;
    const latest=inspect(data,task,claim,claim.live);
    return latest.valid && latest.ref===claim.live.ref;
  }
  return {inspect,current};
}
