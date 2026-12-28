/** Developer-only, explicitly selected pinned checkout. No upstream modules enter the bundle. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { parseBoard, projectEntries, principles, verifyPaths } from '../src/dsh/context/inputs.mjs';
import { sections } from '../src/dsh/context/personal.mjs';

const version='a55a86d6d624c6c08a59580cbed9ca31eb414276';
const snapshot=realpathSync(process.argv[2]);
const git=(...args)=>execFileSync('git',['-C',snapshot,...args],{encoding:'utf8',windowsHide:true}).trim();
assert.equal(git('rev-parse','HEAD'),version,'use the pinned v2.1.2 checkout');
assert.equal(git('status','--porcelain','--','src','test'),'','expected a clean source tree');
const lab=mkdtempSync(join(tmpdir(),'tg-differential-'));
const compare=[];
try {
  Object.assign(process.env,{HOME:lab,USERPROFILE:lab,DSH_HOME:join(lab,'dsh'),TIANGONG_HOME:join(lab,'tg')});
  const module=path=>import(pathToFileURL(join(snapshot,'src',path+'.mjs')).href);
  const {parseTaskBoardCheckboxes}=await module('core/task-board');
  const {parseMarkdownSections, personalDocAllowsHost}=await module('core/personal-docs');
  const {classifyShellCommand}=await module('modules/quota-guard/live-verification-guard');
  const check=(sample,expected,actual,allowedDifference='')=>{
    let same=true;
    try {assert.deepEqual(actual,expected);} catch {same=false;}
    compare.push({sample,same,expected,actual,...(!same&&allowedDifference?{allowedDifference}:{})});
    if (!same && !allowedDifference) process.exitCode=1;
  };
  for(const [key,md] of Object.entries({
    empty:'',done:'- [x] one',mixed:'1. [X] first\n* [ ] next\n+ [ ] more',
    fenced:'~~~\n- [ ] hidden\n~~~\n- [ ] present',limit:'- [ ] waiting\n'.repeat(10),
    nested:'```txt\n~~~\n- [ ] hidden\n```\n- [ ] real',
  })) {
    const input=parseTaskBoardCheckboxes(md);
    check('board/'+key,{done:input.doneCount,pending:input.uncheckedCount,items:input.uncheckedSamples},
      parseBoard(md),key==='nested'?'DSH requires a matching fence delimiter':'');
  }
  for (const [key,header] of Object.entries({
    content:'',alias:'<!-- tg-meta: mode=pointer -->',quoted:'---\nmode: "pointer"\n---',
    inherited:'# Guide\n<!-- tg: hosts=codex -->',foreign:'---\nhosts: [codex]\n---',
    private:'勿外传',directory:'',sensitive:'---\nsensitive: true\n---',
  })) {
    const filePath=join(lab,key==='directory'?'notes':'rules','guide.md');
    const text=header+'\n## Database\nCheck results';
    const source=parseMarkdownSections(text,{filePath}).filter(row=>personalDocAllowsHost(row,'dsh'));
    check('personal/'+key,source.map(row=>[row.title,row.mode==='pointer',Boolean(row.body)]),
      sections(filePath,text).map(row=>[row.title,row.pointer,Boolean(row.body)]));
  }
  mkdirSync(join(lab,'docs'));
  const {resolveRepoPrincipleDocPaths,resolveNearestVerifySkillPaths}=await module('core/repo-tiangong');
  for(const [key,files] of Object.entries({
    root:['PRODUCT.md','SECURITY.md','DESIGN.md'],
    docs:['docs/PRODUCT.md','docs/SECURITY.md','docs/DESIGN.md'],
    overrides:['.tiangong/PRODUCT.md','.tiangong/design-system.md','.tiangong/SECURITY.md'],
  })) {
    for(const file of files) {
      mkdirSync(join(lab,file,'..'),{recursive:true});
      writeFileSync(join(lab,file),'ref');
    }
    check('principles/'+key,resolveRepoPrincipleDocPaths(lab).map(item=>item.rel),principles(lab));
  }
  for(const dir of ['apps/web/.agents','apps/api','apps/.claude','other','']) {
    mkdirSync(join(lab,dir,'skills/verify'),{recursive:true});
    writeFileSync(join(lab,dir,'skills/verify/SKILL.md'),'ref');
  }
  for(const [key,files] of Object.entries({multi:['apps/web/src/a.js','apps/api/src/b.js'],root:['a.js'],outside:['../a.js']})) {
    check('verify/'+key,resolveNearestVerifySkillPaths(lab,files).map(item=>item.rel),verifyPaths(lab,files));
  }
  const commands=['npm run build','npm test','npm run dev','node tmp/smoke.mjs','npm run check:live',
    'dotnet test --filter Category=Live','node dist/hygiene-audit-cli.mjs --git-diff --workspace . --text',
    'node dist/verification-cli.mjs test-plan --workspace . --compact'];
  writeFileSync(join(lab,'docs','test-tiers.json'),JSON.stringify({version:1,tiers:{t3:{entryPoints:commands}}}));
  const candidates=projectEntries(lab);
  for(const cmd of commands) check('t3/'+cmd,
    classifyShellCommand(cmd,0,false,{t3EntryPoints:commands})==='live',candidates.includes(cmd),
    cmd==='node tmp/smoke.mjs'?'DSH also excludes relative temporary directories':'');
  assert.deepEqual(compare.find(x=>x.sample==='board/nested').actual.items,['real']);
  assert.equal(candidates.includes('node tmp/smoke.mjs'),false);
} finally {
  rmSync(lab,{recursive:true,force:true});
}
console.log(JSON.stringify({version,samples:compare.length,equal:compare.filter(item=>item.same).length,compare},null,2));
