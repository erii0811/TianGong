/** Local comparison of two already available commits. Never fetch, update a ref,
 * or write a manifest. Output contains relative names only, never patch contents. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { findCredentialsWithBidiCuts, stripControlAndBidi } from '../src/dsh/memory/types.mjs';

const [dir,repo,base,head]=process.argv.slice(2);
assert.equal(process.argv.length,6,'pass local repository, owner/name and two full commit IDs');
assert.ok(/^[a-z0-9][\w.-]{0,38}\/[a-z0-9][\w.-]{0,99}$/i.test(repo)&&!repo.includes('..'));
assert.ok([base,head].every(id=>/^[0-9a-f]{40}$/.test(id)));
function git(...args) {
  return execFileSync('git',['--no-lazy-fetch','--no-replace-objects','-C',dir,...args],{
    encoding:'utf8',windowsHide:true,timeout:12000,maxBuffer:1024*1024,stdio:['ignore','pipe','ignore'],
    env:{...process.env,GIT_TERMINAL_PROMPT:'0',GIT_ALLOW_PROTOCOL:'',GIT_OPTIONAL_LOCKS:'0'},
  });
}
const counts=git('rev-list','--left-right','--count',base+'...'+head).trim().split(/\s+/).map(Number);
const [behind,ahead_by]=counts;
assert.ok(counts.length===2&&counts.every(Number.isSafeInteger));
const status=behind?(ahead_by?'diverged':'behind'):(ahead_by?'ahead':'identical');
const fields=git('diff','--name-status','--no-ext-diff','--no-textconv','--find-renames','-z',base+'...'+head).split('\0');
assert.equal(fields.pop(),'');
const files=[];
const name=()=>{
  const path=fields.shift();
  assert.ok(path && path.length<=512 && stripControlAndBidi(path)===path && !path.includes('\uFFFD')
    && !findCredentialsWithBidiCuts(path).length && !path.startsWith('/') && !path.split('/').includes('..'),
  'unsafe path, no report written');
  return path;
};
while (fields.length && files.length<300) {
  const code=fields.shift()[0];
  const previous_filename=code==='R'?name():undefined;
  files.push({status:({R:'renamed',M:'modified',A:'added',D:'removed',T:'modified'})[code]??'modified',
    filename:name(),previous_filename});
}
const output=JSON.stringify({repo,base_commit:{sha:base},head,status,ahead_by,files});
assert.ok(Buffer.byteLength(output,'utf8')<65534,'report exceeds the local reader limit');
console.log(output);
