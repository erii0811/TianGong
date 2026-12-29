// Project-local inventory. Never run Git, read user configuration, or follow document links.
import { lstatSync, opendirSync } from 'node:fs';
import { basename, join, posix } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { readStable } from '../engineering/ledger.mjs';
import { assertSafeMemoryPath } from '../memory/paths.mjs';
import { findCredentialsWithBidiCuts, stripControlAndBidi } from '../memory/types.mjs';
import { redactSensitiveText } from '../../upstream/privacy-redact.mjs';

export const limits = Object.freeze({entries:4096,files:600,depth:9,file:96*1024,bytes:6*1024*1024,memoryBytes:384*1024,
  rules:192,memory:96,results:12,output:10000,ms:4000});
const vendor = /^(?:node_modules|coverage|dist|build|target|out|vendor|__pycache__|venv|bower_components|release|generated|secrets?|credentials?|private|certs?|keys?)$/i;
const unsafe = /(?:^|[._-])(?:secret|password|credentials?|token|private[-_]?key|id_rsa|id_ed25519|\.?env|local)(?:[._-]|$)/i;
const test = /(?:^|\/)(?:__tests__|tests?|specs?|e2e|integration)(?:\/|[_-])|[._-](?:test|spec|tests|e2e)\.[^/]+$|(?:Test|Spec)\.(?:kt|java|cs)$/;
const code = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|cpp|hpp|c|h|rb|php|swift|vue|svelte|sql)$/i;
const doc = /\.(?:md|mdx|rst|txt)$/i;
export function clean(value) {
  return typeof value === 'string' && stripControlAndBidi(value) === value &&
    !findCredentialsWithBidiCuts(value).length && redactSensitiveText(value) === value;
}
export function safePath(name) {
  return typeof name === 'string' && name.length <= 240 && !/[\p{C}<>:"|?*\\]/u.test(name) &&
    name.split('/').every(part=>part && !part.startsWith('.') && !/[. ]$/.test(part) &&
      !vendor.test(part) && !unsafe.test(part) && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part)) && clean(name);
}
export function classify(path) {
  if (doc.test(path)) return 'document';
  if (!code.test(path) || /(?:\.min|\.generated|\.bundle|\.d)\.[a-z]+$/i.test(path)) return;
  return test.test(path) ? 'test' : 'source';
}
const decode = bytes => new TextDecoder('utf-8',{fatal:true}).decode(bytes);
export function readText(root,path,budget,max=limits.file) {
  const bytes = readStable(root,join(root,path),Math.min(max,budget.left));
  if (!bytes) return;
  budget.left -= bytes.length;
  const text = decode(bytes);
  if (text.includes('\0')) throw new Error('binary');
  return text;
}

// Git-style root and per-directory rules. Unsupported or unreadable local exclusions
// stop descent into that subtree. No expansion of shell expressions or arbitrary regex.
function exclusions(root,dir,inherited,budget) {
  const rules = inherited.slice(), base = dir ? dir+'/' : '';
  const paths = [base+'.gitignore',base+'.ignore'];
  if (!dir && lstatSync(join(root,'.git'),{throwIfNoEntry:false})?.isDirectory())
    paths.unshift('.git/info/exclude');
  for (const path of paths) {
    const raw = readText(root,path,budget,16384);
    if (!raw) continue;
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim() || line.startsWith('#')) continue;
      const allow = line.startsWith('!');
      const value = line.slice(allow ? 1 : 0).trimEnd();
      const folder = value.endsWith('/');
      const rule = value.replace(/\/$/,'');
      if (!rule || rule.length > 180 || rules.length >= limits.rules ||
          /[\\{}()]|[\u0000-\u001f]|\*{3}/.test(rule) || (rule.match(/\*/g)?.length ?? 0)>10)
        throw new Error('unsupported ignore rule');
      rules.push({base,folder,allow,anchored:rule.includes('/'),pattern:rule.replace(/^\//,'').toLowerCase()});
    }
  }
  return rules;
}

function ignored(rules,path,folder) {
  let ignore = false;
  for (const rule of rules) {
    if (rule.folder && !folder) continue;
    const name = rule.anchored ? path.slice(rule.base.length) : basename(path);
    if (posix.matchesGlob(name.toLowerCase(),rule.pattern)) ignore = !rule.allow;
  }
  return ignore;
}
const priority = path => /^(?:docs?|src|tests?|app|packages|spec|lib)$/i.test(path) ? 0 : 1;

export async function inventory(root,budget,verify) {
  const queue = [{dir:'',rules:[],depth:0}], files = [];
  let seen = 0;
  while (queue.length) {
    await yieldTurn();
    verify();
    const {dir,rules:parent,depth} = queue.shift();
    const folder = join(root,dir);
    try {
      if (dir) {
        assertSafeMemoryPath(root,folder,{allowMissing:false,expectDirectory:true});
        if (lstatSync(join(folder,'.git'),{throwIfNoEntry:false})) continue;
      }
      const rules = exclusions(root,dir,parent,budget);
      const handle = opendirSync(folder);
      const children = [];
      try {
        for (let entry; (entry=handle.readSync());) {
          if (++seen > limits.entries) { budget.partial=true; break; }
          const path = dir ? dir+'/'+entry.name : entry.name;
          if (entry.isSymbolicLink() || !safePath(path) || ignored(rules,path,entry.isDirectory())) continue;
          if (entry.isDirectory()) {
            if (depth>=limits.depth) budget.partial=true;
            else children.push({dir:path,depth:depth+1,rules});
          } else if (entry.isFile()) {
            if (path==='package.json') { budget.manifest=true; continue; }
            const kind = classify(path);
            if (!kind) continue;
            const target=join(root,path);
            const stat = lstatSync(target,{throwIfNoEntry:false,bigint:true});
            if (!stat?.isFile() || stat.nlink !== 1n) continue;
            assertSafeMemoryPath(root,target,{allowMissing:false,expectDirectory:false});
            if (files.length===limits.files) { budget.partial=true; break; }
            budget.stamps?.set(path,[stat.dev,stat.ino,stat.birthtimeNs,stat.size,stat.mtimeNs,stat.ctimeNs].join(':'));
            files.push({path,kind,...(stat.size>limits.file && {pointerOnly:true})});
          }
        }
      } finally { handle.closeSync(); }
      queue.push(...children.sort((a,b)=>priority(basename(a.dir))-priority(basename(b.dir)) || a.dir.localeCompare(b.dir)));
    } catch { budget.partial=true; }
    if (seen>limits.entries || files.length>=limits.files) {budget.partial=true;break;}
  }
  const rank = path => /^README\./i.test(path) ? 0 : /^(?:src|tests?|app|lib)\//i.test(path) ? 1 :
    /^(?:docs?|spec)\//i.test(path) ? 3 : 2;
  return files.sort((a,b)=>rank(a.path)-rank(b.path) || a.path.localeCompare(b.path));
}
