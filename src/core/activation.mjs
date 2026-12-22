// Only the host owns plugin switches. Never enable/disable a plugin from a hook.
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { parseLosslessJson } from './checked-json.mjs';
import { parseWorkspaceUri, PLUGIN_ID } from './plugin-meta.mjs';
import { createHash } from 'node:crypto';
import { getStateKey, updateStateKey } from './state.mjs';

const record = v => v && typeof v === 'object' && !Array.isArray(v);
const stat = path => lstatSync(path, { throwIfNoEntry: false });

function readObject(file) {
  const st = stat(file);
  if (!st) return null;
  if (!st.isFile() || st.size > 2 * 1024 * 1024) throw Error('unsafe_config');
  const obj = parseLosslessJson(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (!record(obj)) throw Error('invalid_config');
  return obj;
}

function switchValue(map, key) {
  if (!Object.hasOwn(map, key)) return undefined;
  const entry = map[key];
  if (typeof entry === 'boolean') return entry;
  if (!record(entry) || ('enabled' in entry && typeof entry.enabled !== 'boolean')) throw Error('invalid_switch');
  return entry.enabled;
}

export function hostConfigDir(env = process.env) {
  const root = env.PLUGIN_ROOT || env.AGY_PLUGIN_ROOT;
  const installed = root && basename(dirname(root)) === 'plugins' ? dirname(dirname(root)) : '';
  const app = env.ANTIGRAVITY_APP_DATA_DIR ||
    (env.PLUGIN_DATA && basename(dirname(env.PLUGIN_DATA)) === 'plugin_data' ? dirname(dirname(env.PLUGIN_DATA)) : '');
  const clientHome = app && /^antigravity(?:-cli|-ide)?$/i.test(basename(app)) ? dirname(app) : '';
  const config = env.ANTIGRAVITY_CONFIG_DIR || env.AGY_CONFIG_DIR ||
    (installed && basename(installed) === 'config' ? installed : '') ||
    join(clientHome || env.GEMINI_HOME || join(homedir(), '.gemini'), 'config');
  if (!isAbsolute(config)) throw Error('invalid_profile');
  return resolve(config);
}

export function workspacePaths(payload = {}) {
  const paths = [payload.workspaceRoot, ...(Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [])];
  if (!paths.some(Boolean)) paths.push(payload.cwd || process.cwd());
  return [...new Set(paths.filter(Boolean).map(v => parseWorkspaceUri(v?.workspaceRoot || v).path))];
}

const CONTEXT_KEY = 'host::workspaces';

// No project paths in the audit log. This private, per-client state lets the
// background bridge see concurrent workspaces without walking other sessions.
export function clientWorkspaces(dataDir) {
  const contexts = getStateKey(CONTEXT_KEY, { dataDir })?.contexts || [];
  return [...new Set(contexts.flatMap(c => c.roots))];
}

export function hookWorkspaces(payload, dataDir) {
  const id = payload.rootConversationId || payload.conversationId;
  if (!id) return workspacePaths(payload);
  const scope = createHash('sha256').update(String(id)).digest('hex').slice(0, 16);
  const previous = getStateKey(CONTEXT_KEY, { dataDir })?.contexts?.find(c => c.scope === scope);
  if (!payload.workspaceRoot && !payload.workspacePaths?.length && !payload.cwd) {
    return previous?.roots || workspacePaths(payload);
  }
  // Partial worker callbacks cannot narrow the coordinator's workspace set.
  const incoming = workspacePaths(payload);
  let roots = [...new Set([...(previous?.roots || []), ...incoming])];
  if (previous?.roots.length !== roots.length) {
    updateStateKey(CONTEXT_KEY, prev => {
      const contexts = prev?.contexts || [];
      const found = contexts.find(c => c.scope === scope);
      roots = [...new Set([...(found?.roots || []), ...roots])];
      return { contexts: [...contexts.filter(c => c.scope !== scope), { scope, roots }].slice(-64) };
    }, { dataDir });
  }
  return roots;
}

function discoveryScopes(roots, global) {
  const scopes = new Set([global]);
  for (const root of roots) {
    if (!isAbsolute(root) || root.includes('\0')) throw Error('invalid_workspace');
    for (let dir = resolve(root); ; dir = dirname(dir)) {
      scopes.add(join(dir, '.agents'));
      if (stat(join(dir, '.git')) || stat(join(dir, '.jj')) || dirname(dir) === dir) break;
    }
  }
  return scopes;
}

function inspectScope(dir) {
  const st = stat(dir);
  if (!st) return { state: 'absent' };
  if (!st.isDirectory()) throw Error('unsafe_scope');
  const config = readObject(join(dir, 'config.json')) || {};
  const map = Object.hasOwn(config, 'plugins') ? config.plugins : {};
  if (!record(map)) throw Error('invalid_plugins');
  const disabled = config.disabledPlugins || [];
  if (!Array.isArray(disabled)) throw Error('invalid_disabled_plugins');
  const ownOff = (switchValue(map, PLUGIN_ID) ?? !disabled.includes(PLUGIN_ID)) === false;
  const hint = switchValue(map, 'tiangong');
  let state = hint === true ? 'unknown' : hint === false ? 'disabled' : 'absent';
  const plugins = join(dir, 'plugins');
  const folder = stat(plugins);
  if (!folder) return { state, ownOff };
  if (!folder.isDirectory()) throw Error('invalid_plugins_path');
  for (const entry of readdirSync(plugins, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const canonical = entry.name.toLowerCase() === 'tiangong';
    if (entry.isSymbolicLink() || (canonical && !entry.isDirectory())) throw Error('ambiguous_plugin');
    if (!entry.isDirectory()) continue;
    const base = join(plugins, entry.name);
    let manifest = readObject(join(base, 'plugin.json'));
    for (const meta of ['.antigravity-plugin', '.gemini-plugin']) {
      if (manifest) break;
      const dir = join(base, meta);
      if (stat(dir)?.isSymbolicLink()) throw Error('unsafe_manifest');
      manifest = readObject(join(dir, 'plugin.json'));
    }
    if (!canonical && manifest?.name?.toLowerCase() !== 'tiangong') continue;
    if (switchValue(map, entry.name) === false) {
      if (state === 'absent') state = 'disabled';
      continue;
    }
    if (manifest?.name?.toLowerCase() !== 'tiangong') throw Error('partial_install');
    // agy 1.5.16 still lists these legacy "disabled" plugins as active.
    if (switchValue(map, entry.name) === undefined &&
        (disabled.includes(entry.name) || manifest.disabled === true || manifest.enabled === false)) {
      throw Error('legacy_switch');
    }
    return { state: 'enabled', ownOff };
  }
  return { state, ownOff };
}

// A workspace cannot turn off a personal installation. A second installation
// anywhere in a multi-root project is enough to keep this instance passive.
export function activation({ settings, env = process.env, roots = [], configDir } = {}) {
  if (settings?.enabled === false) return { active: false, reason: 'user_disabled' };
  try {
    const global = configDir || hostConfigDir(env);
    if (!isAbsolute(global) || ((env.ANTIGRAVITY_CONFIG_DIR || env.AGY_CONFIG_DIR || configDir) && !stat(global))) {
      throw Error('missing_profile');
    }
    const scopes = discoveryScopes(roots, global);
    // Some CLI versions ignore GEMINI_HOME. A plugin_root or explicit config
    // directory has priority, otherwise check the shared profile too.
    if (env.GEMINI_HOME && !configDir && !env.ANTIGRAVITY_CONFIG_DIR && !env.AGY_CONFIG_DIR &&
        !env.PLUGIN_ROOT && !env.AGY_PLUGIN_ROOT) scopes.add(join(homedir(), '.gemini', 'config'));
    const states = [...scopes].map(inspectScope);
    if (states.some(s => s.ownOff)) return { active: false, reason: 'host_disabled' };
    if (states.some(s => s.state === 'enabled')) return { active: false, reason: 'tiangong_enabled' };
    if (states.some(s => s.state === 'unknown')) throw Error('unknown');
    return { active: true, reason: states.some(s => s.state === 'disabled') ? 'tiangong_disabled' : 'tiangong_absent' };
  } catch {
    return { active: false, reason: 'unknown' };
  }
}
