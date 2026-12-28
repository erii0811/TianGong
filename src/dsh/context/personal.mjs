import { enrichRule, loadRuleIndex, matchRules, renderRules, toolRuleContext } from '../memory/personal-rules.mjs';
import { createHash } from 'node:crypto';
import { discover, clean, readLocal } from './inputs.mjs';

const danger = /环境|运维|密钥|密码|凭据|部署|账号|服务器|网络|内网|勿外传|不要外传|secret|token|password|private|credential|deploy|infrastructure|ssh\s*[:：]|access\s+key|(?:^|[\s./_-])(?:env|environment|servers?|ops|infra|network|notes|machine)(?:$|[\s./_-])/i;

function allowed(hosts) {
  const aliases={win:'windows',win32:'windows',mac:'macos',osx:'macos',darwin:'macos','claude-code':'claude',claudecode:'claude'};
  const tags = hosts.toLowerCase().split(/[ ,，|]+/).filter(Boolean).map(s=>aliases[s]??s);
  if (!tags.length || tags.some(s=>!['windows','macos','linux','claude','codex','antigravity','dsh'].includes(s))) return false;
  const os = ({win32:'windows',darwin:'macos'})[process.platform] || process.platform;
  return (!tags.some(s=>['claude','codex','antigravity','dsh'].includes(s)) || tags.includes('dsh'))
    && (!tags.some(s=>['windows','linux','macos'].includes(s)) || tags.includes(os));
}

function metadata(value,record=Object.create(null)) {
  let key;
  const scalar = s=>s.trim().replace(/^['"]|['"]$/g,'');
  for (const line of value.split(/[;\n]/)) {
    const list = /^\s*-\s+(.+)$/.exec(line);
    if (list && key) {
      record[key]=[record[key],scalar(list[1])].filter(Boolean).join(',');
      continue;
    }
    const pair = /^\s*(\w+)\s*[:=]\s*(.*?)\s*$/.exec(line);
    key=pair?.[1].toLowerCase();
    if (!key) {
      if (/mode|sensitive|hosts/i.test(line)) record.invalid=true;
      continue;
    }
    if (!['title','hosts','mode','sensitive','keywords','commands','paths','errors','errorcategories','error_categories'].includes(key)) {
      if (/mode|sensitive|hosts/i.test(key)) record.invalid=true;
      key=undefined;
      continue;
    }
    if (Object.hasOwn(record,key) && ['hosts','mode','sensitive'].includes(key)) record.invalid=true;
    record[key]=pair[2].replace(/^\[|\]$/g,'').split(/[,，|]/).map(scalar).join(',');
  }
  return record;
}

export function sections(path, text) {
  const lines = text.replace(/^\uFEFF/,'').split(/\r?\n/);
  const privateHeader = /勿外传|不要外传|含.*(?:凭据|密钥|密码|内网)|private\s+key|access\s+key|ssh\s*[:：]|password\s*[:：]/i.test(text);
  let start = 0, defaults = Object.create(null), fence;
  if (lines[0].trim() === '---') {
    const end = lines.findIndex((line,i)=>i>0 && line.trim()==='---');
    if (end < 0) return [];
    defaults = metadata(lines.slice(1,end).join('\n'));
    start = end+1;
  }
  const parts = [];
  for (let i=start;i<lines.length;i++) {
    const line = lines[i];
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1].startsWith(fence) && !marker[2].trim()) fence=undefined;
      continue;
    }
    if (fence) continue;
    const heading = /^(#{1,3})\s+(.+)$/.exec(line);
    const note = /^\s*<!--\s*tg(?:-meta)?\s*:\s*(.*?)\s*-->\s*$/i.exec(line);
    if (!note && /<!--\s*tg(?:-meta)?\s*:/i.test(line)) return [];
    if (heading) {
      parts.push({level:heading[1].length,line:i+1,title:clean(heading[2]).slice(0,80),meta:{},body:[]});
    } else if (note) {
      metadata(note[1],parts.at(-1)?.meta ?? defaults);
    } else if (parts.length && line.trim()) parts.at(-1).body.push(line);
  }
  const out = [], stack = [];
  for (const [i,part] of parts.entries()) {
    const {level,title,meta,line,body} = part;
    while (stack.length && stack.at(-1).level>=level) stack.pop();
    stack.push(part);
    const inherited = [defaults,...stack.map(p=>p.meta)];
    if (!title || inherited.some(p=>p.invalid || (p.hosts!==undefined && !allowed(p.hosts)))) continue;
    const pointer = inherited.some(p=>(p.sensitive!==undefined && !/^(?:false|no|0)$/i.test(p.sensitive))
      || (p.mode!==undefined && !/^(?:auto|content)$/i.test(p.mode)))
      || privateHeader || danger.test(path.replaceAll('\\','/')) || danger.test(defaults.title || '') || stack.some(p=>danger.test(p.title)) || danger.test(body.join(' '));
    if (!body.length) continue;
    const end = (parts[i+1]?.line ?? lines.length+1)-1;
    const ref = path+':'+line+'-'+end;
    const terms = [title,...title.split(/[^\p{Letter}\d]+/u),...inherited.flatMap(m=>
      [m.keywords].filter(Boolean).join(',').split(/[,，|]/))];
    const triggers = [...new Set(terms.map(t=>t.trim()).filter(t=>t.length<=80 &&
      (/[\u3400-\u9fff]/.test(t) ? t.length>=2 : t.length>=4 || /^[A-Z]{3}$/.test(t))))].slice(0,24);
    out.push(enrichRule({title,ref,pointer,triggers,body:pointer?'':clean(body.join(' ')).slice(0,500)},inherited,stack.map(p=>p.title),pointer?'':body.join(' ')));
    if (out.length>=80) break;
  }
  return out;
}

const sources={discover,readLocal,sections};
export function personalIndex(home) {
  return loadRuleIndex(home,sources);
}

export function matches(index,query) {
  return matchRules(index,{query,search:true});
}

export function ruleContext(index,query,initial,state) {
  return renderRules(index,{query,initial,state});
}

export function toolRules(home,exec,result,root,state) {
  return toolRuleContext(home,sources,exec,result,root,state);
}

// Decorate only the search tool. Ordinary memory CRUD must never accept personal document keys.
export function withPersonalSearch(service, home, store) {
  return { ...service, async search(args) {
    const result = await service.search(args);
    if (store.readOnly || store.getSettingsSnapshot?.()?.memory?.enabled===false ||
        !args.query?.trim() || args.scope==='project' || args.type) return result;
    const extra = matches(personalIndex(home),args.query).map(({ref,title,body})=>({
      key:'personal:'+createHash('sha256').update(ref).digest('hex').slice(0,16),
      source:'personal',scope:'global',readOnly:true,memoryType:'lesson',title,
      snippet:(ref+' '+body).slice(0,260),score:1,
    }));
    return {items:[...result.items,...extra].slice(0,args.limit),total:result.total+extra.length};
  }};
}
