/**
 * 本地记忆复核。健康扫描只提供证据，明确用户偏好可新增，改写和撤销必须经用户裁决。
 */
import { boundWorkspace, physicalRoot, workspaceOf } from '../host/workspaces.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, unlinkSync } from 'node:fs';
import { withFileLockSync } from '../../upstream/atomic-fs.mjs';
import { rebuildRootIndex } from './markdown-repo.mjs';
import { isAbsolute } from 'node:path';
import { computeMemoryReviewDueMs, MAX_MEMORY_INDEX_ENTRIES } from '../../upstream/evolution-contract.mjs';
import { hashMemoryFileBytes, parseMemoryFile, serializeMemoryFile } from '../../upstream/memory-files.mjs';
import { REDACTED_MARK_PREFIX, redactSensitiveText } from '../../upstream/privacy-redact.mjs';
import { normalizeWorkspaceRoot } from '../../upstream/workspace-key.mjs';
import { MEMORY_LIMITS } from '../shared/constants.mjs';
import { appendProposal, openProposalLedger } from './proposals.mjs';
import { canonicalBody, preferenceKey } from './intent.mjs';
import { digest } from './asset-ledger.mjs';
import { hasGlobalOrigin } from './maintenance.mjs';
import { fileIdentity } from './maintenance-store.mjs';
import { evolutionFor } from './evolution.mjs';
import { assertSafeMemoryPath, resolveGlobalMemoryDir, resolveProjectMemoryDir } from './paths.mjs';
import { getMemorySettings } from './store-access.mjs';
import {
  assertNoSecretsInMemoryInput, createMemoryError, MEMORY_ERROR_CODES as ERR, normalizeTitleKey,
  redactMemoryRecord, redactTextForOutput, stripControlAndBidi, validateSaveInput,
} from './types.mjs';

const MONTH = 30 * 86_400_000;
const conflict = () => createMemoryError(ERR.CONFLICT, '记忆、工作区或提案状态已变更，请刷新后重新核对。');
const invalid = () => createMemoryError(ERR.VALIDATION, '提案参数无效，请检查操作、范围和正文。');
const safe = text => redactSensitiveText(redactTextForOutput(text));
const metadata = item => digest([Boolean(item.pinned), Boolean(item.disabled), item.triggers]);
export function sourceRoot(binding) {
  const stat = lstatSync(binding.workspaceRoot, { bigint: true });
  return digest([binding.workspaceRoot, binding.workspaceId, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]);
}
const native = item => item && !item.readOnly && ['project', 'global'].includes(item.scope)
  && item.source === item.scope && item.key?.startsWith(item.scope + ':');

function rootOf(raw) {
  if (!raw) return '';
  if (typeof raw !== 'string' || !isAbsolute(raw) || stripControlAndBidi(raw) !== raw) throw invalid();
  const root = normalizeWorkspaceRoot(raw, { collapseWorktree: true, requireExists: true });
  if ([raw, root].some(path => path.split(/[\\/]/).some(part => part.toLowerCase() === '.tiangong'))) {
    throw createMemoryError(ERR.PATH_VIOLATION, '不支持外部记忆目录作为工作区。');
  }
  return root;
}

function health(items, now) {
  const stats = { total: items.length, active: 0, disabled: 0, stale: 0, duplicate: 0, unused: 0, pending: 0 };
  const issues = [];
  const attribution = [];
  const titles = new Map();
  const bodies = new Map();
  const duplicates = new Set();
  function note(map, value, item) {
    if (!value) return;
    const match = map.get(value);
    if (match) {
      duplicates.add(match);
      duplicates.add(item);
    } else map.set(value, item);
  }
  for (const item of items) {
    if (item.disabled) {
      stats.disabled++;
      continue;
    }
    stats.active++;
    note(titles, normalizeTitleKey(item.title), item);
    note(bodies, item.body.replace(/\r\n?/g, '\n').trim(), item);
  }
  for (const item of items) {
    const target = {
      key: safe(item.key), scope: item.scope, title: safe(item.title), contentHash: item.contentHash,
    };
    const record = (kind, detail) => {
      stats[kind]++;
      if (issues.length < MAX_MEMORY_INDEX_ENTRIES) issues.push({ ...target, kind, detail });
    };
    if (attribution.length < MAX_MEMORY_INDEX_ENTRIES) {
      attribution.push({
        ...target, origin: safe(item.origin), disabled: item.disabled,
        hitCount: item.hitCount, lastHitMs: item.lastHitMs, updatedMs: item.updatedMs,
      });
    }
    if (item.disabled) continue;
    const due = computeMemoryReviewDueMs(item.memoryType, item.updatedMs);
    if (due && due <= now) record('stale', '项目或参考记忆已满 90 天，建议核对是否仍然适用。');
    if (duplicates.has(item)) record('duplicate', '存在同名或相同正文的记忆，请核对适用范围。');
    if (!item.hitCount && !item.lastHitMs && item.updatedMs > 0 && now - item.updatedMs >= MONTH) {
      record('unused', '至少 30 天未记录提醒命中，无法据此判断是否采用。');
    }
  }
  return { stats, issues, attribution, truncated: attribution.length < items.length || issues.length < stats.stale + stats.duplicate + stats.unused };
}

function cleanField(value, max) {
  if (value === undefined) return '';
  if (typeof value !== 'string' || Array.from(value).length > max) throw invalid();
  assertNoSecretsInMemoryInput(value);
  return safe(value).trim();
}

function createDraft(payload, existing) {
  if (!['correction', 'experience'].includes(payload.kind)) throw invalid();
  const correction = payload.kind === 'correction';
  const scope = payload.scope ?? existing?.scope;
  if (!['project', 'global'].includes(scope) || (existing && existing.scope !== scope)) throw invalid();
  const reason = cleanField(payload.reason, MEMORY_LIMITS.maxReasonChars);
  const source = cleanField(payload.source, MEMORY_LIMITS.maxDescriptionChars);
  const previousBody = existing?.body ?? '';
  // 被脱敏或超长的旧正文不适合作为可撤销快照。
  if (correction && (!previousBody || previousBody.includes(REDACTED_MARK_PREFIX)
      || Array.from(previousBody).length > MEMORY_LIMITS.maxBodyChars)) throw conflict();
  const { title, body } = validateSaveInput({
    scope, memoryType: 'lesson', title: existing?.title ?? payload.title, body: payload.body,
  });
  if (previousBody === body || parseMemoryFile(serializeMemoryFile({ title, body })).body !== body) throw invalid();
  return {
    id: randomUUID(), kind: payload.kind, scope, key: existing?.key ?? '', title, body, previousBody,
    reason, source, status: 'pending', createdMs: Date.now(), decidedMs: 0,
    expectedHash: existing?.contentHash ?? '', appliedHash: '', transition: '',
    ...(existing && { expectedIdentity: fileIdentity(existing), metadataHash: metadata(existing) }),
  };
}

// 界面上的审批标识绑定用户实际核对的文本。新增经验落盘后才分配记忆键，保持标识稳定。
function proposalId(row) {
  return createHash('sha256').update(JSON.stringify([
    row.id, row.createdMs, row.kind, row.scope, row.kind === 'correction' ? row.key : '',
    row.expectedHash, row.title, row.previousBody, row.body, row.reason, row.source,
    row.expectedIdentity, row.metadataHash, row.sourceRoot, row.taskId, row.receiptId, row.fingerprint, row.evidence,
  ])).digest('hex');
}

function present({ transition, fileIdentity: identity, stagedKey, stagedHash, stagedIdentity, ...proposal }) {
  return { ...proposal, id: proposalId(proposal), interrupted: Boolean(transition) };
}

export function createMemoryReview({ ctx, memoryService, store, dshHome, defaultWorkspaceRoot, checkSource, maintenance } = {}) {
  let disposed = false;
  let queue = Promise.resolve();

  function context(payload, write, signal, observation = false) {
    if (disposed || signal?.aborted) throw createMemoryError(ERR.CANCELLED, '记忆复核已关闭。');
    let selected = boundWorkspace(ctx, payload);
    if (typeof observation === 'function') {
      if (!observation()) throw conflict();
      selected = physicalRoot(payload.workspaceRoot);
      if (!selected) throw conflict();
    }
    if (observation && !selected && payload.workspaceRoot) {
      // 仅内部观察可从本地会话解析目标。管理 RPC 仍须显式绑定用户选定的工作区。
      const agents = ctx?.get?.('agents') ?? ctx?.agents;
      const candidate = physicalRoot(payload.workspaceRoot);
      if (candidate && agents?.list?.().some(agent => {
        try { return workspaceOf(ctx, agent.session) === candidate; } catch { return false; }
      })) selected = candidate;
    }
    const raw = selected ?? (typeof defaultWorkspaceRoot === 'function' ? defaultWorkspaceRoot() : defaultWorkspaceRoot);
    const workspaceRoot = rootOf(raw);
    if ((!selected && (write || payload.workspaceRoot !== undefined) && !payload.workspaceRoot)
      || (payload.workspaceRoot && rootOf(payload.workspaceRoot) !== workspaceRoot)) {
      throw conflict();
    }
    const readOnly = !workspaceRoot || Boolean(store?.readOnly) || getMemorySettings(store).enabled === false;
    if (write && readOnly) throw createMemoryError(ERR.READ_ONLY, '工作区不可用或记忆处于只读状态。');
    // 台账按主仓归档，写入队列仍须校验用户选择的原始工作树。
    const binding = selected ? { workspaceRoot: selected, workspaceId: payload.workspaceId } : { workspaceRoot };
    return { workspaceRoot, readOnly, binding };
  }

  function run(payload, write, signal, fn, observation = false) {
    const execute = async () => {
      try {
        await store?.ready?.();
        const info = context(payload, write, signal, observation);
        const ledger = info.workspaceRoot ? openProposalLedger(dshHome, info.workspaceRoot) : null;
        return await fn(info, ledger);
      } catch (err) {
        if (Object.values(ERR).includes(err?.code)) throw createMemoryError(err.code, err.message);
        throw createMemoryError(ERR.CONFLICT, '本地复核记录暂不可用，请检查工作区、文件与存储状态。');
      }
    };
    const result = queue.then(execute);
    queue = result.catch(() => {});
    return result;
  }

  async function target(workspaceRoot, key, hash) {
    if (typeof key !== 'string' || !/^(project|global):[^\\/:]+\.md$/i.test(key)
        || typeof hash !== 'string' || !/^[0-9a-f]{16}$/.test(hash)) throw invalid();
    const { item } = await memoryService.get({ workspaceRoot, key });
    if (!native(item) || item.key !== key || item.contentHash !== hash) throw conflict();
    return redactMemoryRecord(item);
  }

  function checkProof(events, row, evolution) {
    if (row.scope === 'project' && row.source.startsWith('复测记录 · ')) {
      return events.recoveryProof(row.fingerprint, row.source.slice('复测记录 · '.length));
    }
    return events.proof(row.fingerprint, row.scope, evolution);
  }

  // 只读核验当前命中的自动提炼。手工关键词继续使用原生触发器的显式授权。
  function approvedForDelivery(root,entries) {
    const approved=new Set();
    if (disposed || !root || !entries.length) return approved;
    const workspaceRoot=rootOf(root);
    if (!workspaceRoot) return approved;
    const rows=openProposalLedger(dshHome,workspaceRoot).read();
    for (const item of entries) {
      try {
        if (!native(item) || item.disabled || item.memoryType!=='lesson') continue;
        const id=fileIdentity(item);
        const local=rows.filter(r=>r.key===item.key && r.scope===item.scope);
        if (local.some(r=>r.transition || r.status==='pending')) continue;
        const proof=local.find(r=>r.status==='approved' && r.title===item.title && r.body===item.body
          && r.fileIdentity===id && r.appliedHash===item.contentHash && !r.taskId);
        if (proof) {
          // correction 只替换正文，文件仍带有初始来源。
          const preference=/^(用户偏好|用户纠正) · [a-f0-9]{64}$/;
          if (proof.kind==='correction') {
            if (!preference.test(proof.source) || !preference.test(item.description)) continue;
          } else if (proof.kind!=='experience' || proof.source!==item.description) continue;
          if (!preference.test(proof.source) && !proof.evidence) continue;
          verifySource(proof,workspaceRoot,{workspaceRoot});
        } else if (item.scope!=='global' || !hasGlobalOrigin(dshHome,item,id)) continue;
        approved.add(item.key);
      } catch { /* 证据过期或原件已移动。 */ }
    }
    return approved;
  }

  function overview(payload = {}, signal) {
    return run(payload, false, signal, async ({ workspaceRoot, readOnly }, ledger) => {
      const { items } = await memoryService.list({
        workspaceRoot, source: 'native', scope: workspaceRoot ? 'all' : 'global', includeDisabled: true,
      });
      const scan = health(items.filter(item => native(item) && (workspaceRoot || item.scope === 'global')), Date.now());
      const events = workspaceRoot && evolutionFor(dshHome, workspaceRoot);
      const evolution = events ? events.summarize() : { stats: {}, groups: [], shared: 0 };
      const proposals = ledger?.read().map(row => {
        const item = present(row);
        if (row.evidence) {
          try { item.sourceInvalid = checkProof(events,row,evolution).evidence !== row.evidence; }
          catch { item.sourceInvalid = true; }
        }
        if (row.transition) item.canReconcile = true;
        return item;
      }) ?? [];
      evolution.groups = evolution.groups.map(({ proof, globalProof, ...rest }) => rest);
      scan.stats.pending = proposals.filter(item => item.status === 'pending').length;
      const result={workspaceRoot,readOnly,...scan,proposals,evolution};
      try { if (maintenance && workspaceRoot) result.maintenance=maintenance.overview(workspaceRoot,items); }
      catch { result.maintenance={available:false,enabled:null,version:null}; }
      return result;
    });
  }

  function verifySource(row, workspaceRoot, binding) {
    if (row.evidence && checkProof(evolutionFor(dshHome,workspaceRoot),row).evidence !== row.evidence) {
      throw conflict();
    }
    if (row.taskId) {
      if (row.sourceRoot !== sourceRoot(binding)) throw conflict();
      try {
        const result = checkSource(binding.workspaceRoot, row.taskId, row.receiptId, binding.workspaceId);
        // 文件锁内的最终重查必须同步完成，不能把未结算的异步结果当作通过。
        if (typeof result?.then === 'function') {
          Promise.resolve(result).catch(() => {});
          throw conflict();
        }
        if (result === false) throw conflict();
      } catch { throw conflict(); }
    } else if (/^[\w.-]{1,64} · [\da-f-]{36}$/i.test(row.source)) {
      // 旧版只保存展示文本，无法证明原物理根，要求重新从工程提出。
      throw conflict();
    }
  }

  function submit(payload, signal, evolved) {
    return run(payload, true, signal, async ({ workspaceRoot, binding }, ledger) => {
      const existing = payload.kind === 'correction'
        ? await target(workspaceRoot, payload.key, payload.expectedHash) : null;
      const draft = createDraft(payload, existing);
      if (/^(?:用户纠正|用户偏好|测试记录|复测记录) · /.test(draft.source)) throw invalid();
      if (evolved) {
        const proof = evolutionFor(dshHome, workspaceRoot).proof(payload.fingerprint, draft.scope);
        if (draft.scope === 'global') {
          for (const value of [draft.title, draft.body]) {
            if (safe(value) !== value || /[\\/@`]|(?:^|\s)--?\w|\w+\.\w+/.test(value)
              || value.toLowerCase().includes(workspaceRoot.split(/[\\/]/).at(-1).toLowerCase())) throw invalid();
          }
        }
        Object.assign(draft, proof, { source: 'feedback-v1 · ' + proof.fingerprint.slice(0, 12) });
      }
      if (payload.taskId !== undefined) {
        if (typeof checkSource !== 'function' || draft.kind !== 'experience' || draft.scope !== 'project') throw invalid();
        // 在提案队列内核验任务与回执，不能借用同一次运行中其他任务的验收。
        // 记忆可以折叠工作树，工程回执始终绑定原物理根。
        draft.taskId = payload.taskId;
        draft.receiptId = draft.source;
        draft.sourceRoot = sourceRoot(binding);
        draft.source = cleanField(payload.taskId + ' · ' + draft.source, MEMORY_LIMITS.maxDescriptionChars);
        verifySource(draft, workspaceRoot, binding);
      }
      context(payload, true, signal);
      return ledger.transact((rows, commit) => {
        if (evolved && rows.some(row => row.scope === draft.scope && row.fingerprint === draft.fingerprint
          && (row.evidence === draft.evidence || row.status === 'pending'
            || (['undone', 'rejected'].includes(row.status) && Date.now() - row.decidedMs < 14 * 86_400_000)))) throw conflict();
        if (rows.some(row => row.status === 'pending' && row.kind === draft.kind && row.scope === draft.scope
          && (draft.key ? draft.key === row.key : normalizeTitleKey(draft.title) === normalizeTitleKey(row.title)))) {
          throw createMemoryError(ERR.DUPLICATE, '已有同一记忆的待审提案。');
        }
        appendProposal(rows, draft);
        commit();
        return { proposal: present(draft) };
      });
    });
  }

  async function apply(binding, row, undo, current, hooks) {
    if (row.kind === 'correction') {
      const { item } = await memoryService.update({
        ...binding, key: row.key, expectedHash: current.contentHash,
        patch: { body: undo ? row.previousBody : row.body },
      }, hooks);
      return item;
    }
    if (!undo) {
      const { item } = await memoryService.save({
        ...binding, title: row.title, scope: row.scope, memoryType: 'lesson', body: row.body,
        why: row.reason, description: row.source, overwriteDuplicate: false,
      }, hooks);
      return item;
    }
    await memoryService.forget({ ...binding, key: row.key }, {
      expectedHash: row.appliedHash,
      afterDelete: hooks.afterDelete,
      verifyDeletion(item) {
        hooks.verifyWrite(item);
        if (row.fileIdentity !== fileIdentity(item) || item.pinned || item.disabled
          || Object.values(item.triggers).some(values => values.length)) throw conflict();
      },
    });
    return null;
  }

  async function decide(payload = {}, signal) {
    const { id, action, confirmed } = payload;
    if (!['approve', 'reject', 'undo', 'reconcile'].includes(action) || confirmed !== true
      || typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw invalid();
    return run(payload, true, signal, ({ workspaceRoot, binding }, ledger) => ledger.transact(async (rows, commit) => {
      context(payload, true, signal);
      const row = rows.find(item => proposalId(item) === id);
      if (!row) throw createMemoryError(ERR.NOT_FOUND, '提案不存在。');
      if (action === 'reconcile') {
        if (!row.transition) throw conflict();
        const dir = row.scope === 'global' ? resolveGlobalMemoryDir({ dshHome }) : resolveProjectMemoryDir(workspaceRoot);
        const key = row.stagedKey || row.key;
        const file = key && assertSafeMemoryPath(dir, key.slice(row.scope.length + 1));
        const exists = file && lstatSync(file, { throwIfNoEntry: false });
        const repair = check => {
          context(payload,true,signal);
          const lock = row.kind==='experience' && row.transition==='approve' ? '.repo.lock' : file + '.lock';
          withFileLockSync(assertSafeMemoryPath(dir, lock), () => {
            check();
            rebuildRootIndex(dir, row.scope);
            check();
          });
        };
        if (row.stagedDeleted && !exists) {
          repair(() => { if (lstatSync(file, {throwIfNoEntry:false})) throw conflict(); });
          row.status = 'undone';
          return finish(row, commit);
        }
        if (!row.stagedIdentity || !exists || fileIdentity({filePath:file})!==row.stagedIdentity) {
          // Clear an interrupted intent only on an explicit recheck of the original preimage.
          // A matching new body without our own receipt never proves authorship.
          const undo=row.transition==='undo';
          if (row.kind==='experience' && !undo) {
            const {items}=await memoryService.list({workspaceRoot,scope:row.scope,source:'native',includeDisabled:true});
            if (items.some(item=>item.scope===row.scope && normalizeTitleKey(item.title)===normalizeTitleKey(row.title))) throw conflict();
          } else {
            const item=await target(workspaceRoot,row.key,undo?row.appliedHash:row.expectedHash);
            if (item.title!==row.title || item.body!==(undo?row.body:row.previousBody)
              || fileIdentity(item)!==(undo?row.fileIdentity:row.expectedIdentity)
              || (row.metadataHash && metadata(item)!==row.metadataHash)
              || (row.kind==='experience' && (item.disabled || item.pinned || Object.values(item.triggers).some(x=>x.length)))) throw conflict();
          }
          context(payload,true,signal);
          if (row.stagedIdentity) {
            const stage = assertSafeMemoryPath(dir, '.review-' + row.id + '.tmp');
            if (lstatSync(stage, {throwIfNoEntry:false})) {
              if (fileIdentity({filePath:stage})!==row.stagedIdentity || hashMemoryFileBytes(stage)!==row.stagedHash) throw conflict();
              unlinkSync(stage);
            }
          }
          return finish(row, commit);
        }
        const actual = await target(workspaceRoot, row.stagedKey, row.stagedHash);
        const approved = row.transition === 'approve';
        if (actual.title !== row.title || actual.body !== (approved ? row.body : row.previousBody)
          || fileIdentity(actual) !== row.stagedIdentity || (row.metadataHash && row.metadataHash !== metadata(actual))) throw conflict();
        context(payload, true, signal);
        repair(() => {
          if (fileIdentity(actual)!==row.stagedIdentity || hashMemoryFileBytes(file)!==row.stagedHash) throw conflict();
        });
        if (approved) {
          verifySource(row, workspaceRoot, binding);
          Object.assign(row, { key: actual.key, appliedHash: actual.contentHash, fileIdentity: row.stagedIdentity });
        }
        row.status = approved ? 'approved' : 'undone';
        return finish(row, commit);
      }
      const undo = action === 'undo';
      if (row.transition || row.status !== (undo ? 'approved' : 'pending')) throw conflict();
      return writeDecision(row, action, undo, binding, workspaceRoot, () => context(payload, true, signal), commit);
    }));
  }

  // 仅供 Host 的原生回合观察器调用。外部 RPC 始终经 decide 的显式确认。
  function remember({ workspaceRoot, scope, topic, body, correction, source, identity, check }, signal) {
    const payload = { workspaceRoot };
    return run(payload, true, signal, (info, ledger) => ledger.transact(async (rows, commit) => {
      const confirmRoot = () => {
        if (context(payload,true,signal,check).workspaceRoot !== info.workspaceRoot
          || sourceRoot(info.binding) !== identity) throw conflict();
      };
      confirmRoot();
      const title = (scope === 'global' ? '个人偏好' : '项目约定') + ' · ' + topic;
      const content = canonicalBody(body);
      if (rows.some(r => r.source === source || (r.scope === scope &&
          (r.transition || r.status === 'pending') && (r.title === title || canonicalBody(r.body) === content)))) return 'known';
      const { items: records } = await memoryService.list({ workspaceRoot, source:'native', scope, includeDisabled:true });
      confirmRoot();
      const same=records.filter(item=>canonicalBody(item.body)===content);
      if (same.length) {
        // learning 已按原生事件排除重投。新输入重新确认唯一偏好时保留原件，刷新使用时间。
        const [item]=same;
        if (same.length===1 && native(item) && !item.disabled && !item.pinned && item.title===title
          && !rows.some(r=>r.key===item.key && (r.transition || r.status==='pending'))
          && /^(用户偏好|用户纠正) · [a-f0-9]{64}$/.test(item.description)) {
          await memoryService.recordHits([item.key],{workspaceRoot,explicit:true,verifyUse:confirmRoot,
            nowMs:maintenance?.now(),expectedByKey:new Map([[item.key,item]])});
        }
        return 'known';
      }
      const matches = records.filter(item => normalizeTitleKey(item.title) === normalizeTitleKey(title)
        || preferenceKey(item.body).startsWith(topic+'/'));
      if (matches.length>1) return 'protected';
      const old = matches[0];
      if (old && rows.some(r => r.key === old.key && (r.transition || r.status === 'pending'))) return 'known';
      if (old && (!native(old) || old.disabled || old.pinned)) return 'protected';
      const previous = rows.find(row => row.scope === scope && row.title === title && row.body === body);
      if (previous && (previous.status === 'undone' || previous.status === 'rejected'
        || (previous.status === 'approved' && !old))) return 'known';
      const draft = createDraft({
        scope, title, body, source, kind:old ? 'correction' : 'experience',
        reason:old ? '已存在同一主题的记忆，需核对原文后再修改。'
          : correction ? '用户明确纠正了长期规则。' : '用户明确要求保留的长期偏好。',
      }, old);
      appendProposal(rows, draft);
      // 补记只能新增，不能以纠正为由自动覆写已有内容。
      if (old) { commit(); return 'pending'; }
      await writeDecision(draft, 'approve', false, info.binding, info.workspaceRoot, confirmRoot, commit);
      return 'saved';
    }), check);
  }

  async function writeDecision(row, action, undo, binding, workspaceRoot, check, commit) {
    if (action === 'reject') {
      row.status = 'rejected';
    } else {
      const current = row.key ? await target(workspaceRoot, row.key, undo ? row.appliedHash : row.expectedHash) : null;
      if (current && (current.title !== row.title || current.body !== (undo ? row.body : row.previousBody))) throw conflict();
      const verifyWrite = item => {
        check();
        if (item && ((undo ? row.fileIdentity : row.expectedIdentity) !== fileIdentity(item)
          || (row.metadataHash && row.metadataHash !== metadata(item)))) throw conflict();
        if (!undo) verifySource(row, workspaceRoot, binding);
      };
      verifyWrite(current);
      if (undo && row.kind === 'experience' && (current.pinned || current.disabled
        || Object.values(current.triggers).some(list => list.length))) throw conflict();
      check();
      // 先记下用户裁决。进程中断后禁止自动重放，人工核对可从 interrupted 和前后文恢复。
      row.transition = action;
      commit();
      let result;
      try {
        result = await apply(binding, row, undo, current, {
          verifyWrite(item) {
            verifyWrite(item);
            if (undo && row.kind==='experience') {
              row.stagedDeleted = true;
              commit();
            }
          },
          prepareWrite: { id: row.id, record(item) {
            Object.assign(row, { stagedKey: item.key, stagedHash: item.contentHash, stagedIdentity: fileIdentity(item) });
            commit();
          } },
          afterDelete() {
            row.stagedDeleted = true;
            commit();
          },
          afterWrite(item) {
            if (item.title !== row.title || item.body !== (undo ? row.previousBody : row.body)) throw conflict();
            if (row.stagedIdentity && (row.stagedKey!==item.key || row.stagedHash!==item.contentHash
              || row.stagedIdentity!==fileIdentity(item))) throw conflict();
            Object.assign(row, { stagedKey: item.key, stagedHash: item.contentHash, stagedIdentity: fileIdentity(item) });
            commit();
          },
        });
      } catch (err) {
        if (!row.stagedIdentity && !row.stagedDeleted
          && [ERR.DUPLICATE, ERR.CONFLICT, ERR.VALIDATION, ERR.SECRET_DETECTED, ERR.WORKSPACE_REQUIRED].includes(err?.code)) {
          row.transition = '';
          commit();
        }
        throw err;
      }
      if (result && (result.contentHash !== row.stagedHash || fileIdentity(result) !== row.stagedIdentity)) throw conflict();
      if (!undo) {
        if (!native(result) || result.scope !== row.scope || result.title !== row.title || result.body !== row.body) {
          throw conflict();
        }
        row.key = result.key;
        row.appliedHash = result.contentHash;
        row.fileIdentity = fileIdentity(result);
      }
      row.status = undo ? 'undone' : 'approved';
    }
    return finish(row, commit);
  }

  function finish(row, commit) {
    row.transition = '';
    delete row.stagedIdentity;
    delete row.stagedHash;
    delete row.stagedKey;
    delete row.stagedDeleted;
    row.decidedMs = Date.now();
    commit();
    return { proposal: present(row) };
  }


  // 只记可核对的前台测试结果。摘要不能代替独立审查或交付证明。
  function recordStep({ workspaceRoot, taskRef, runRef, sourceEventRef, command, outcome, failed, attempts, check, bound }, signal) {
    return run({workspaceRoot},true,signal,async (info,ledger) => {
      if (!check()) return;
      const fingerprint = createHash('sha256').update('test-v1:' + command).digest('hex');
      const events = evolutionFor(dshHome,info.workspaceRoot);
      if (!bound) await events.observe({taskRef,runRef,sourceEventRef,fingerprint,outcome});
      if (!check()) return;
      const group = events.summarize().groups.find(row=>row.fingerprint===fingerprint);
      const recurring = group?.eligible && group.recurrences>0;
      const recovered = failed && outcome==='success' && attempts>1;
      if (!recurring && !recovered) return;
      // 不把用户路径、命令参数和工具输出带入提案。
      const name = command.startsWith('node --test') ? 'Node.js' : command === 'npm test' ? 'npm'
        : command.endsWith('pytest') ? 'pytest' : command === 'cargo test' ? 'Cargo' : 'Go';
      const draft = createDraft({kind:'experience',scope:'project',
        title:name+' 测试复核 · '+fingerprint.slice(0,10),
        source:(recurring?'测试记录 · ':'复测记录 · ')+sourceEventRef,
        reason:recurring?'已在独立任务中重复失败，待核对共同原因。':'同一轮重试后通过，尚未确定生效原因。',
        body:recurring ? name+' 测试在至少两个独立任务中失败。下次交付前请复查同一测试入口及失败原因。'
          : name+' 测试初次失败后，重新运行相同的前台测试并核对完整通过数。仅凭进程退出码无法确认测试通过。',
      });
      if (recurring) Object.assign(draft,events.proof(fingerprint,'project'));
      else {
        if (!await events.recovered(bound || taskRef,fingerprint,sourceEventRef)) return;
        Object.assign(draft,events.recoveryProof(fingerprint,sourceEventRef));
      }
      return ledger.transact((rows,commit)=>{
        if (!check()) return;
        const existing = rows.find(r=>r.source===draft.source || r.title===draft.title || r.fingerprint===fingerprint);
        if (existing) {
          // 同一自动复发提案的证据更新后换用新标识，旧页面不能确认新版。
          if (recurring && existing.fingerprint===fingerprint && existing.status==='pending'
            && !existing.transition && existing.source.startsWith('测试记录 · ') && existing.evidence!==draft.evidence) {
            Object.assign(existing,draft);
            commit();
          }
          return;
        }
        appendProposal(rows,draft);
        commit();
      });
    }, check);
  }

  const operation = method => (payload = {}, signal) => run(payload, true, signal, ({ workspaceRoot }) =>
    evolutionFor(dshHome, workspaceRoot)[method](payload), method === 'observe');
  return {
    overview, decide, remember, recordStep, approvedForDelivery,
    maintain(payload={},signal) {
      return run(payload,true,signal,async ({workspaceRoot,binding})=>{
        if (!maintenance || !workspaceRoot || !payload.workspaceRoot) throw invalid();
        const identity=sourceRoot(binding);
        const check=()=>{
          const current=context(payload,true,signal);
          if (workspaceRoot!==current.workspaceRoot || identity!==sourceRoot(current.binding)) throw conflict();
        };
        const {items}=await memoryService.list({workspaceRoot,source:'native',scope:'all',includeDisabled:true});
        return maintenance.decide(payload,workspaceRoot,items,check);
      });
    },
    propose: (payload = {}, signal) => submit(payload, signal, false),
    evolve: (payload = {}, signal) => submit({ workspaceRoot: payload.workspaceRoot, workspaceId: payload.workspaceId,
      kind: 'experience', scope: payload.scope ?? 'project', title: payload.title, body: payload.body,
      fingerprint: payload.fingerprint }, signal, true),
    observe: operation('observe'), feedback: operation('feedback'), share: operation('share'),
    dispose() {
      disposed = true;
      return queue;
    },
  };
}
