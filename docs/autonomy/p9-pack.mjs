// Frozen offline specimens. Never infer approval, trust or an upgrade order from semver.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {lstatSync,readFileSync,readdirSync,realpathSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {inspectRelease,packageEntries} from '../../scripts/release-attestation.mjs';

export const build='da4d00a0387b73fb645aec7ef149c2f8c582921972720fb1f4e0a82732f081e2';
export const pins=Object.freeze({
  candidate:'710b59a0b9027cb7e489628fb0b595026949c2a72c76115d3bef82a65af70877',
  rc:'40ccd79d0dfe988e94b2bb79bd957671d6924ee42a2f0a65f2936f262c1762ab',
  old:'6244ac1564ffed7e81ddb6bd478449a560e0b953f8e7aaa608c62aaf1f58ae50',
  alpha:'1e2ad265b4ed50d5abd22998070e1d9a2efca6a4d68f05ff50e11da4eaab098a'
});
export const versions={candidate:'0.2.0-alpha.2',rc:'0.2.0-rc.1',old:'0.2.0-alpha.2',alpha:'0.2.0-alpha.1'};
export const archive=(folder,key)=>join(folder,key+'-'+pins[key].slice(0,12)+'.tgz');
export const sha=buf=>createHash('sha256').update(buf).digest('hex');
export const hash=path=>sha(readFileSync(path));
const sort=items=>items.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
export function inspect(path,key){
  const info=inspectRelease(path);
  assert.equal(info.artifact,pins[key],key+' archive mismatch');
  assert.equal(info.version,versions[key]);
  const files=sort(packageEntries(path,pins[key]).map(([path,data])=>({path,bytes:data.length,sha256:sha(data)})));
  assert.equal(new Set(files.map(f=>f.path.toLowerCase())).size,files.length);
  return {...info,bytes:lstatSync(path).size,files,tree:sha(JSON.stringify(files))};
}

// Native pnpm uses a private content store. Count physical names without following junctions.
// The normal deployment verifier still requires single-link files.
function localLinks(box){
  const counts=new Map();
  function visit(path){
    assert.equal(realpathSync(path),resolve(path));
    for(const name of readdirSync(path)){
      const child=join(path,name),s=lstatSync(child,{bigint:true});
      if(s.isDirectory())visit(child);
      else if(s.isFile() && s.nlink>1n){
        const id=s.dev+':'+s.ino;
        counts.set(id,1+(counts.get(id)??0));
      }
    }
  }
  visit(join(box,'home','profiles','desktop','node_modules'));
  visit(join(box,'local','pnpm','store','v11','files'));
  return counts;
}
export function readBack(folder,expected,box){
  const links=box?localLinks(box):new Map();
  if(box)assert.ok(folder.startsWith(join(box,'home','profiles','desktop','node_modules')+'\\'));
  const rows=[];
  const wanted=new Map(expected.files.map(f=>[f.path,f]));
  function walk(path,prefix){
    assert.equal(realpathSync(path),resolve(path));
    assert.ok(lstatSync(path).isDirectory());
    for(const name of readdirSync(path)){
      const child=join(path,name),relative=prefix+name,s=lstatSync(child);
      if(s.isDirectory()){
        assert.ok(expected.files.some(f=>f.path.startsWith(relative+'/')),'extra directory');
        walk(child,relative+'/');
      }else{
        const f=wanted.get(relative);
        assert.ok(f && s.isFile() && s.size===f.bytes,'unexpected file '+relative);
        if(s.nlink!==1){
          const {dev,ino}=lstatSync(child,{bigint:true});
          assert.equal(links.get(dev+':'+ino),s.nlink,'unaccounted hard link '+relative);
        }
        assert.equal(realpathSync(child),resolve(child));
        assert.equal(hash(child),f.sha256,relative);
        rows.push(f);
      }
    }
  }
  walk(folder,'');
  assert.deepEqual(sort(rows),expected.files);
  assert.equal(sha(JSON.stringify(rows)),expected.tree);
  return {artifact:expected.artifact,version:expected.version,tree:expected.tree,files:rows.length};
}
