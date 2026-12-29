import { posix } from 'node:path';
import { digest } from '../memory/asset-ledger.mjs';
import { classify, clean, safePath } from './files.mjs';

const norm=value=>value.normalize('NFC').trim().replace(/\s+/g,' ').toLowerCase();
const anchor=value=>norm(value).replace(/[^\p{L}\p{N}_ -]/gu,'').replace(/ /g,'-');
const mark=value=>digest(value).slice(0,32);

// Link destinations are keys into the live inventory, never paths to open. No prose in the index.
export function facts(path,text) {
  const links=[], rules=[], headings=[];
  const result={links,rules,headings};
  const body=text.trim().replace(/\r\n/g,'\n');
  if (body) result.body=mark(body);
  let fence='',line=0,frontmatter=false;
  for (const raw of text.split('\n')) {
    line++;
    const value=raw.trim();
    if (line===1 && value==='---') { frontmatter=true; continue; }
    if (frontmatter) {
      if (value==='---' || value==='...') frontmatter=false;
      continue;
    }
    if (/^(?:\x60{3}|~~~)/.test(value)) {
      if (!fence) fence=value[0];
      else if (value[0]===fence) fence='';
      continue;
    }
    if (fence || !value) continue;
    if (value.length>2048) { result.limited=true; continue; }
    if (!clean(value)) continue;
    const title=value.match(/^#{1,6}\s+(.+)/);
    if (title) headings.push(mark(anchor(title[1])));
    const named=value.match(/^<a\s+(?:id|name)=["']([\p{L}\p{N}_-]+)["']\s*><\/a>$/iu);
    if (named) headings.push(mark(anchor(named[1])));
    for (const match of value.matchAll(/\]\(([^()\s]{1,300})(?:\s+"[^"]*")?\)/g)) {
      try {
        const [part,section]=match[1].split('#');
        const name=decodeURIComponent(part);
        if (/^(?:\/|[a-z]+:)/i.test(name)) continue;
        const target=name ? posix.join(posix.dirname(path),name) : path;
        if (!safePath(target) || !classify(target)) continue;
        links.push([line,mark(target),section?mark(anchor(decodeURIComponent(section))):'']);
      } catch { /* Unsupported URI, never follow it. */ }
    }
    const rule=norm(value.replace(/^[-*]\s+/,'').replace(/[。.]$/,''));
    const pair=rule.match(/^([\p{L}\p{N}_. -]{2,50})\s*(?::\s+|[=：]\s*)([^=]{1,80})$/u);
    const modal=rule.match(/^(必须|禁止|不得|must not |must )\s*(.{2,100})$/u);
    if (pair) {
      const token=pair[2].replace(/\x60/g,'').replace(/[（(].*[)）]$/u,'').trim();
      if (token) rules.push([line,mark(['key',pair[1].trim()]),mark(token)]);
    }
    if (modal) rules.push([line,mark(['rule',modal[2]]),mark(['必须','must '].includes(modal[1]))]);
    if (links.length+rules.length+headings.length>96) {
      result.limited=true;
      links.length=Math.min(links.length,96);
      break;
    }
  }
  return result;
}

export function inspectFacts(rows,emit,complete) {
  const byPath=new Map(rows.map(row=>[mark(row.path),row]));
  const bodies=new Map(),rules=new Map();
  for (const row of rows) {
    const {body,links=[],rules:claims=[]}=row.facts??{};
    const source={path:row.path};
    if (body) {
      const peer=bodies.get(body);
      if (peer) emit('duplicate',{...source,peer:peer.path},[row.hash,peer.hash]);
      else bodies.set(body,row);
    }
    for (const [line,key,value] of claims) {
      const peer=rules.get(key);
      if (!peer) rules.set(key,{line,row,value});
      else if (peer.value!==value)
        emit('conflict',{...source,line,peer:peer.row.path,peerLine:peer.line},[row.hash,peer.row.hash]);
    }
    for (const [line,key,section] of links) {
      const target=byPath.get(key);
      if (!target && complete) emit('missing-link',{...source,line},[row.hash,key,section]);
      if (section && target?.facts && !target.facts.limited && !target.facts.headings.includes(section))
        emit('missing-heading',{...source,line,peer:target.path},[row.hash,target.hash,key,section]);
    }
  }
}
