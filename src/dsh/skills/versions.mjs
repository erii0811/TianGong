import { redactSensitiveText } from '../../upstream/privacy-redact.mjs';
import { assertNoSecretsInMemoryInput, stripControlAndBidi } from '../memory/types.mjs';
import { assetLedger, conflict, digest, invalid } from '../memory/asset-ledger.mjs';
import { mergeSkillText } from './merge.mjs';

export const namespace = 'tiangong-';
const policy = 'dsh-0.3-manual-v1';
const ident = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const readOnlyTools = new Set(['read', 'read_image', 'glob', 'grep']);

function text(value, max, required = true) {
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())
    || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(value)) throw invalid();
  assertNoSecretsInMemoryInput(value);
  if (stripControlAndBidi(value) !== value || redactSensitiveText(value) !== value) throw invalid();
  return value.trim();
}

export function permissionChange(from, to) {
  return !from ? Boolean(to.tools.length) : from.license !== to.license || from.description !== to.description
    || JSON.stringify(from.tools) !== JSON.stringify(to.tools);
}

export function version(state, id) {
  return state.versions.find(item => item.id === id);
}

export function prepare(state, input, evidence) {
  const name = text(input.name, 48);
  if (!ident.test(name) || input.scope && input.scope !== 'project' || input.files !== undefined
    || input.script !== undefined || input.permissions !== undefined || input.triggers !== undefined) throw invalid();
  const prior = version(state, state.bindings.find(row => row.name === name)?.id);
  const mode = input.mode ?? 'source';
  if (!['source', 'local', 'resolve'].includes(mode) || (!prior && mode !== 'source')) throw invalid();
  const source = text(input.source ?? prior?.source ?? 'local', 120);
  const license = text(input.license ?? '', 120, false);
  const licensed = Boolean(license) && !/^(unknown|none|n\/a|未授权|未知)$/i.test(license);
  const incoming = licensed ? text(input.body, 16_384) : '';
  const description = text(input.description ?? prior?.description ?? name, 256);
  if (!Array.isArray(input.tools ?? []) || (input.tools?.length ?? 0) > 16) throw invalid();
  const tools = [...new Set(input.tools ?? prior?.tools ?? [])].sort();
  if (tools.some(tool => typeof tool !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(tool))) throw invalid();
  const manifest = digest([name, source, license, description, incoming, tools]);
  const revision = text(input.revision ?? manifest.slice(0, 16), 96);
  const conflicts = [];
  let upstream = incoming;
  let body = incoming;
  let preview;
  if (licensed && prior) {
    if (input.baseId!==undefined && input.baseId!==prior.id) conflicts.push('missing-base');
    if (prior.source !== source) conflicts.push('different-source');
    if (mode === 'local') {
      upstream = prior.upstream;
    } else if (mode === 'resolve') {
      const pending = version(state, input.conflictId);
      if (!pending?.conflicts.includes('overlap') || pending.parentId !== prior.id
        || pending.source !== source || state.rejected.includes(pending.id)) throw conflict();
      upstream = pending.upstream;
    } else {
      const merged = mergeSkillText(prior.upstream, prior.body, incoming);
      body = merged.body;
      conflicts.push(...merged.conflicts);
      if (conflicts.length) preview = { base: prior.upstream, local: prior.body, remote: incoming };
    }
  }
  if (tools.some(tool => !readOnlyTools.has(tool)) || /^\s*(?:#!|[{]%-?\s*include|<\/?skill_(?:content|instructions|resources)\b)/im.test(body)
    || /(?:```|~~~)\s*(?:ba)?sh\b|(?:```|~~~)\s*(?:powershell|pwsh|cmd|javascript|js|python)\b/i.test(body)) {
    conflicts.push('unsafe-capability');
  }
  if (state.versions.some(v => v.name === name && v.source === source && v.revision === revision
    && v.licensed && v.manifest !== manifest)) conflicts.push('changed-revision');
  if (prior && conflicts.length && licensed) preview={base:prior.upstream,local:prior.body,remote:incoming};
  if (licensed) text(body, 16_384);
  const entry = { name, source, revision, license, licensed, body, tools, description, manifest, policy,
    ...((evidence || prior?.feedbackProof) && { feedbackProof: evidence ?? prior.feedbackProof }),
    upstream, conflicts, ...(preview && { preview }), parentId: prior?.id ?? '', mode, createdMs: Date.now() };
  entry.permissionsChanged = permissionChange(prior, entry);
  return { ...entry, id: digest(entry) };
}

export function library(dshHome, workspace) {
  return assetLedger(dshHome, 'skills', workspace, () => ({ versions: [], bindings: [], rejected: [], intent: null }), state => {
    if (!Array.isArray(state.versions) || !Array.isArray(state.bindings)
      || !Array.isArray(state.rejected) || state.versions.length > 100) throw conflict();
    if (state.samples && (!Array.isArray(state.samples) || state.samples.length>128)
      || state.metrics && (!Array.isArray(state.metrics) || state.metrics.length>100)) throw conflict();
    for (const { id, ...entry } of state.versions) {
      if (id !== digest(entry) || entry.policy !== policy || !ident.test(entry.name) || !Array.isArray(entry.conflicts)
        || !Array.isArray(entry.tools) || (entry.parentId && !version(state, entry.parentId))) throw conflict();
      if (entry.preview) for (const key of ['base','local','remote']) text(entry.preview[key],16_384,false);
      for (const field of ['description', 'source', 'revision', 'license', 'body', 'upstream']) text(entry[field], 16_384, false);
    }
    for (const row of state.bindings) {
      const item = version(state, row.id);
      if (item?.name !== row.name || item.conflicts.length || !item.licensed || state.rejected.includes(item.id)
        || (row.rollbackId && version(state, row.rollbackId)?.name !== item.name)) throw conflict();
    }
  });
}
