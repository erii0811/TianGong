/** Only read bounded, credential-free workspace files. Never follow a link. */
import { openSync, closeSync, fstatSync, readSync, readdirSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { assertManagedFile, isManagedHomePath } from '../../upstream/tiangong-home.mjs';
import { parseCheckedJson } from '../../upstream/checked-json.mjs';
import { findCredentialsWithBidiCuts, stripControlAndBidi, redactTextForOutput } from '../memory/types.mjs';

export function clean(value) {
  return redactTextForOutput(stripControlAndBidi(value)).replace(/\s+/g, ' ').trim();
}

export function readLocal(root, rel, limit = 65536) {
  if (!root || !rel || rel.includes(':') || rel.split(/[\\/]/).includes('..')) return;
  const file = join(root, rel);
  let fd;
  try {
    const st = assertManagedFile(root, file);
    if (!st?.size || st.size > limit) return;
    fd = openSync(file, 'r');
    const current = fstatSync(fd);
    if (current.dev !== st.dev || current.ino !== st.ino || current.nlink !== 1 || current.size !== st.size) return;
    const bytes = Buffer.alloc(st.size + 1);
    if (readSync(fd, bytes) !== st.size) return;
    const text = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,st.size));
    if (text.includes('\0') || findCredentialsWithBidiCuts(text).length) return;
    return text;
  } catch { return; }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function discover(root, base, accept, depth = 4, limit = 40) {
  const pending = [[base,0]], files = [];
  for (let n=0; root && pending.length && n<80 && files.length<limit; n++) {
    const [directory,level] = pending.shift(), dir = join(root,directory);
    if (directory && !isManagedHomePath(root,dir,{directory:true})) continue;
    try {
      for (const entry of readdirSync(dir,{withFileTypes:true}).slice(0,256)) {
        const name = entry.name;
        if (entry.isSymbolicLink() || /^(?:\.git|node_modules|vendor|build|dist|\.tmp|\.venv|coverage|target)$/i.test(name)) continue;
        const rel = directory ? directory+'/'+name : name;
        if (entry.isDirectory() && level<depth && pending.length<150) pending.push([rel,level+1]);
        if (entry.isFile() && accept(rel) && files.length<limit && reference(root,rel)) files.push(rel);
      }
    } catch { /* Missing or inaccessible subtrees supply no hints. */ }
  }
  return files.sort();
}

export function parseBoard(markdown, checks, activeLines) {
  let next = 0;
  let fence, done = 0, pending = 0;
  const items = [];
  for (const line of markdown.split(/\r?\n/)) {
    const start = next;
    next += line.length + (markdown[start + line.length] === '\r' ? 2 : 1);
    const delimiter = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (delimiter) {
      if (!fence) fence = delimiter[1];
      else if (delimiter[1].startsWith(fence) && !delimiter[2].trim()) fence = undefined;
      continue;
    }
    if (fence) continue;
    const task = /^\s*(?:[-+*]|\d+\.)\s+\[([ xX])\]\s+(.+)/.exec(line);
    if (!task) continue;
    activeLines?.add(line);
    task[2] = task[2].replace(/\s*<!-- tg-recovery-[0-9a-f]{64} -->\s*$/, '');
    if (checks && checks.length < 100) checks.push({ offset:start + line.indexOf('[') + 1,
      done:task[1] !== ' ', title:clean(task[2]).slice(0,160) });
    if (task[1] !== ' ') { done++; continue; }
    pending++;
    if (items.length < 6) items.push(clean(task[2]).slice(0,120));
  }
  return { done, pending, items };
}

export function taskBoard(root) {
  for (const path of ['.tiangong-dsh/task-board.md','.tiangong/task-board.md','.tiangong/execution-board.md']) {
    const text = readLocal(root,path);
    if (text?.trim()) return { path, ...parseBoard(text) };
  }
  return null;
}

function reference(root,path) {
  try {
    return Boolean(root && clean(path)===path && !findCredentialsWithBidiCuts(path).length &&
      assertManagedFile(root,join(root,path))?.isFile());
  } catch { return false; }
}

export function principles(root) {
  const groups = [
    ['.tiangong/PRODUCT.md','docs/PRODUCT.md','PRODUCT.md'],
    ['.tiangong/design-system.md','DESIGN.md','docs/DESIGN.md',],
    ['.tiangong/SECURITY.md','docs/SECURITY.md','SECURITY.md'],
  ];
  return groups.map(paths=>paths.find(path=>reference(root,path))).filter(Boolean);
}

export function tierConfig(root) {
  const policy = readLocal(root,'.tiangong/policy.json');
  const custom = policy && parseCheckedJson(policy)?.testTiers;
  if (custom && (typeof custom !== 'string' || !/^[\w.-][\w./-]*\.json$/.test(custom) || custom.includes('..'))) return [];
  for (const path of ['.tiangong-dsh/test-tiers.json',...(custom?[custom]:[]),'.tiangong/test-tiers.json','docs/test-tiers.json']) {
    const text = readLocal(root,path);
    if (!text) continue;
    const config = parseCheckedJson(text);
    if ((config?.version ?? 1) !== 1) return [];
    return config?.tiers ?? {};
  }
  return {};
}

function normalizeCommand(cmd) {
  return cmd.trim().replace(/^(npm|pnpm|yarn)\.cmd /i,'$1 ').replace(/[ \t]+/g,' ');
}

// Declaration is a discovery aid only. Never run a command taken from the project.
function liveCommand(cmd) {
  if (!/^[\w@./:= -]+$/.test(cmd) || /(?:^|[ =])(?:\/|[a-z]:)|(?:^|[ /=])(?:temp|tmp|scratch|\.\.)(?:\/| |$)|(?:^| )--(?:if-present|list|help|version|dry-run|passWithNoTests|collect-only|skip)(?:[ =]|$)/i.test(cmd)) return false;
  if (/(?:^|[ /])(?:build|compile|start|serve|dev|unit)(?:-cli|\.| |$)/i.test(cmd)) return false;
  if (/^(?:npm|pnpm|yarn) /.test(cmd)) {
    const run = /^(?:npm|pnpm|yarn) (?:run )?([\w:.-]+)$/.exec(cmd);
    return Boolean(run && /(?:^|[:.-])(?:live|e2e|smoke)(?:$|[:.-])/i.test(run[1])
      && !/^(?:start|dev|serve|build|unit)(?:$|[:.-])/i.test(run[1]));
  }
  return /^(?:(?:node|python3?|pwsh) [\w./-]*(?:live|smoke|e2e|-cli)[\w.-]*\.(?:[cm]?js|py|ps1)|dotnet test --filter Category=Live|(?:npx )?playwright test)(?: [\w./:= -]+)?$/i.test(cmd);
}

export function projectEntries(root) {
  try {
    const points=tierConfig(root)?.t3?.entryPoints;
    if (!Array.isArray(points)) return [];
    return [...new Set(points.filter(cmd=>typeof cmd==='string' && cmd.length<=240).slice(0,16)
      .flatMap(cmd=>cmd.split('&&')).map(normalizeCommand).filter(liveCommand))];
  } catch { return []; }
}

export function verifyPaths(root,written=[]) {
  if (!root) return [];
  const parents=new Set();
  for (const file of written.slice(0,24)) {
    if (typeof file!=='string' || !file.trim() || file.length>1024 || file.includes('\0')) continue;
    const rel=relative(root,resolve(root,file));
    if (!rel || isAbsolute(rel) || rel.split(sep).some(part=>/^(?:\.\.|\.git|node_modules|vendor|dist|build|\.tmp)$/i.test(part))) continue;
    parents.add(dirname(rel));
  }
  // No observed write, e.g. a manual request before editing. Keep bounded discovery.
  if (!written.length) return discover(root,'',rel=>/(?:^|\/)verify\/SKILL\.md$/i.test(rel),6,5);
  const dirs=new Set(),found=[];
  let level=parents;
  for(let depth=0;depth<8 && level.size;depth++) {
    const next=new Set();
    for(const dir of level) {
      if (dir==='.' || dirs.has(dir)) continue;
      dirs.add(dir);
      next.add(dirname(dir));
    }
    level=next;
  }
  dirs.add('.');
  for(const dir of dirs) {
    for(const prefix of ['.tiangong/','.agents/','.claude/','']) {
      const path=(dir==='.'?'':dir.split(sep).join('/')+'/')+prefix+'skills/verify/SKILL.md';
      if (reference(root,path)) { found.push(path); break; }
    }
    if (found.length===3) break;
  }
  return found;
}

export function declaredCommand(root,exec) {
  const args = exec?.arguments, cmd = args?.command;
  if (!root || !['pwsh','bash'].includes(exec?.name) || exec.host || args?.run_in_background ||
      args.env!=null || typeof cmd!=='string' || cmd.length>240 || /[\r\n]/.test(cmd) ||
      (args.workdir && args.workdir!==root && args.workdir!=='.')) return '';
  const normalized = normalizeCommand(cmd);
  return liveCommand(normalized) && projectEntries(root).includes(normalized) ? normalized : '';
}
