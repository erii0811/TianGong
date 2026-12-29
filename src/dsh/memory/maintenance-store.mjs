// 只改变投影。Markdown、原有编号与批准记录始终留在原处。
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { assetLedger, conflict, digest } from './asset-ledger.mjs';
import { createMetaReader } from './store-access.mjs';

export const DAY = 86_400_000;
export const MAX_ROWS = 512;
const hash = x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
const time = x => Number.isSafeInteger(x) && x >= 0;
const changes = { duplicate:['normal','merged'], unused:['normal','demand'], archive:['demand','archived'] };

export function fileIdentity(item) {
  const st = lstatSync(item.filePath, { bigint: true });
  if (!st.isFile() || st.nlink !== 1n) throw conflict();
  return createHash('sha256').update([st.dev, st.ino, st.birthtimeNs, st.mtimeNs].join(':')).digest('hex').slice(0, 16);
}

export function subject(item, meta) {
  if (item.readOnly || item.source!==item.scope || !item.filePath) return null;
  const identity = fileIdentity(item);
  const ref = digest(item.key);
  const version = digest([ref,identity,item.contentHash,meta?.updatedMs,!!meta?.pinned,!!meta?.disabled,
    meta?.triggers,meta?.lastHitMs,meta?.hitCount]);
  return {ref,version,identity,protected:!!(meta?.pinned || meta?.disabled || item.pinned || item.disabled
    || Object.values(meta?.triggers ?? {}).some(list=>list.length))};
}

export function rootKey(root) {
  const st=lstatSync(root,{bigint:true});
  if (!st.isDirectory()) throw conflict();
  const key=process.platform==='win32'?root.replaceAll('\\','/').toLowerCase():root;
  return digest([key,String(st.dev),String(st.ino),String(st.birthtimeNs)]);
}

export function controlLedger(home) {
  return assetLedger(home,'maintenance','control',()=>({enabled:true,generation:0}),s=>{
    if (!s || typeof s.enabled!=='boolean' || !time(s.generation)) throw conflict();
  });
}

export function scopeLedger(home,root,scope) {
  const name = scope==='global' ? 'global' : rootKey(root);
  return assetLedger(home,'maintenance',name,()=>({
    lastRun:0,reviewed:0,signal:'',job:null,rows:[],stats:{duplicate:0,conflict:0,stale:0},
  }),s=>{
    if (!s || !time(s.lastRun) || !time(s.reviewed) || (s.signal!=='' && !hash(s.signal))
        || !['duplicate','conflict','stale'].every(k=>time(s.stats?.[k]))
        || !Array.isArray(s.rows) || s.rows.length>MAX_ROWS) throw conflict();
    const j=s.job;
    if (j && (!hash(j.id) || !hash(j.lease) || !time(j.start) || !time(j.until)
      || !Number.isInteger(j.attempt) || j.attempt<1 || j.attempt>3)) throw conflict();
    for (const row of s.rows) {
      const pair = changes[row.reason];
      if (!pair || pair[0]!==row.previous || pair[1]!==row.current
        || !time(row.at) || !time(row.undone) || ![row.ref,row.version,row.source,row.id,row.job].every(hash)
        || (row.reason==='duplicate' && (!hash(row.peer) || !hash(row.peerVersion) || row.peer===row.ref))) throw conflict();
    }
  });
}

export function latest(rows, entry) {
  return rows.find(r=>r.ref===entry.ref && r.version===entry.version && !r.undone);
}

// 不缓存跨请求状态。原件被编辑、置顶、重新保存或重新命中时立刻停止使用旧决策。
// 合并还须验证保留项。缺失、损坏或竞争时一律回到正常交付。
// Decisions apply only to a source version in one physical project. No memory body or path is stored.
export function knowledgeDecisions(home,root) {
  return assetLedger(home,'knowledge-review',rootKey(root),()=>({revision:0,reviewed:[],hidden:[]}),state=>{
    if (!time(state.revision) || !['reviewed','hidden'].every(key=>Array.isArray(state[key]) &&
      state[key].length<=MAX_ROWS && state[key].every(hash))) throw conflict();
  });
}

export function externalVersion(item) {
  if (!item.readOnly || !['legacy-global','legacy-project'].includes(item.source)) throw conflict();
  return digest([item.source,item.filePath,item.key,item.contentHash,fileIdentity(item)]);
}

export function deliveryModes(home,root,items,store) {
  const modes = new Map();
  if (root && items.some(item=>item.readOnly)) {
    let hidden;
    try { hidden=new Set(knowledgeDecisions(home,root).read().hidden); } catch { /* skip uncertain external delivery */ }
    for (const item of items) if (item.readOnly) {
      try { if (!hidden || hidden.has(externalVersion(item))) modes.set(item.key,'hidden'); }
      catch { modes.set(item.key,'hidden'); }
    }
  }
  for (const scope of ['project','global']) {
    try {
      if ((scope==='project' && !root) || !items.some(r=>r.source===scope && !r.readOnly)) continue;
      const {rows}=scopeLedger(home,root,scope).read();
      if (!rows.length) continue;
      const targets = new Set(rows.flatMap(r=>[r.ref,r.peer]));
      const active = new Map();
      const readMeta = createMetaReader(store,root);
      for (const item of items) {
        if (item.source!==scope || item.readOnly || !targets.has(digest(item.key))) continue;
        const entry=subject(item,readMeta(item));
        if (entry) active.set(entry.ref,{...entry,key:item.key});
      }
      for (const entry of active.values()) {
        const row=latest(rows,entry);
        if (!row || entry.protected) continue;
        if (row.peer) {
          const peer=active.get(row.peer);
          if (!peer || peer.version!==row.peerVersion || latest(rows,peer)) continue;
        }
        modes.set(entry.key,row.current);
      }
    } catch { /* 不能确认来源时不降权。 */ }
  }
  return modes;
}
