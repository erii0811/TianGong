// Read only the model choices. No user status body, account, or CSRF value is persisted.
import { join } from 'node:path';
import { readFileSync, lstatSync } from 'node:fs';
import { atomicWriteFileSync } from './atomic-fs.mjs';
import { FALLBACK_CATALOG } from './swarm-routing.mjs';
import { detectCredentialLabel } from './privacy-redact.mjs';

const file = dataDir => join(dataDir, 'host-models.json');
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const ID = /^gemini-[a-z0-9][\w.-]{0,95}$/;

export function extractCatalog(raw) {
  const models = new Map();
  const visit = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 12) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    if ([node, node.quotaInfo].some(n => n && (n.disabled || n.isDisabled || n.locked ||
      n.isLocked || n.available === false || n.isAvailable === false || n.enabled === false))) return;
    const value = [node.modelId, node.id, node.modelOrAlias?.model, node.name]
      .map(v => typeof v === 'string' ? v.trim().toLowerCase().replace(/-tiered-/, '-') : '')
      .find(v => ID.test(v) && !/orchestrator|claude|gpt/.test(v));
    if (value) {
      const suffix = /-(low|medium|high|xhigh|max)$/.exec(value)?.[1];
      const id = suffix ? value.slice(0, -(suffix.length + 1)) : value;
      const known = FALLBACK_CATALOG.find(m => m.id === id);
      const label = String(node.displayName || node.label || known?.label || id)
        .replace(/\s*\((?:low|medium|high|xhigh|max)\)$/i, '').trim();
      if (ID.test(id) && !detectCredentialLabel(label) && !detectCredentialLabel(id) &&
          !/claude|gpt|opus|sonnet|haiku|anthropic|openai|orchestrator/i.test(label)) {
        const row = models.get(id) || { id, label: /^[\w .()+-]{1,80}$/.test(label) ? label : id, efforts: new Set() };
        if (suffix) row.efforts.add(suffix);
        for (const list of [node.efforts, node.thinkingLevels, node.supportedEfforts]) {
          if (!Array.isArray(list)) continue;
          row.declared = true;
          for (const e of list) {
            const effort = String(e).toLowerCase();
            if (EFFORTS.includes(effort)) row.efforts.add(effort);
          }
        }
        models.set(id, row);
      }
    }
    for (const item of Object.values(node)) visit(item, depth + 1);
  };
  visit(raw, 0);
  return [...models.values()].map(({ id, label, efforts, declared }) => ({
    id, label, efforts: efforts.size || declared ? EFFORTS.filter(e => efforts.has(e)) :
      [...(FALLBACK_CATALOG.find(m => m.id === id)?.efforts || [])],
  }));
}

export function cachedCatalog(dataDir, now = Date.now()) {
  try {
    const st = lstatSync(file(dataDir));
    if (!st.isFile() || st.size > 256 * 1024) return [];
    const { models, at } = JSON.parse(readFileSync(file(dataDir), 'utf8'));
    return Number.isFinite(at) && at <= now && now - at < 5 * 60_000 ? extractCatalog(models) : [];
  } catch { return []; }
}

export function rememberCatalog(raw, dataDir, now = Date.now()) {
  const models = extractCatalog(raw);
  if (models.length) {
    try { atomicWriteFileSync(file(dataDir), JSON.stringify({ at: now, models })); } catch { /* read-only profile */ }
  }
  return models;
}

export async function refreshCatalog(dataDir, { env = process.env, fetcher = globalThis.fetch } = {}) {
  try {
    const token = env.ANTIGRAVITY_CSRF_TOKEN;
    if (!token) return cachedCatalog(dataDir);
    const address = env.ANTIGRAVITY_LS_ADDRESS || 'localhost:5387';
    const url = new URL(address.includes('://') ? address : 'http://' + address);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.username || url.password ||
      !['http:', 'https:'].includes(url.protocol)) return [];
    const response = await fetcher(url.origin + '/exa.language_server_pb.LanguageServerService/GetUserStatus', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(1200),
      headers: { 'Content-Type': 'application/json', 'x-codeium-csrf-token': token },
      body: '{}',
    });
    if (response.ok) return rememberCatalog(await response.json(), dataDir);
  } catch { /* short-lived local cache only */ }
  return cachedCatalog(dataDir);
}
