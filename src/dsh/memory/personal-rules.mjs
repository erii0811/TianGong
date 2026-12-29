import { classify, relevance } from '../context/relevance.mjs';
import { createHash } from 'node:crypto';
import { isAbsolute, relative, resolve } from 'node:path';
import { classifyErrorCategory, isNoiseErrorCategory } from '../../upstream/error-fingerprint.mjs';
import { matchGlob, normalizeSlashes } from '../../upstream/path-glob.mjs';
import { findCredentialsWithBidiCuts, redactTextForOutput } from './types.mjs';
import { measureDocument, summarizeDocuments } from './personal-audit.mjs';
export { formatRuleAudit, wantsRuleAudit } from './personal-audit.mjs';

const base = 'tiangong/personal';
const hash = text => createHash('sha256').update(text).digest('hex');
const searchKey = item => 'personal:' + hash(item.ref).slice(0, 16);
const isLocalRoot = root => typeof root === 'string' && isAbsolute(root) && !/^[\\/]{2}/.test(root);
const privateLocator = /(?:\b(?:\d{1,3}\.){3}\d{1,3}\b|[\w.+-]{1,64}@[\w.-]{1,128}\.|[a-z]:[\\/]|\\\\|~[\\/]|\/(?:home|users|root|etc)\/|https?:\/\/)/i;
const generic = /^(?:rules?|files?|config|default|notes?|path|true|false|name|user|home|type|with|from|注意|说明|规则|环境|约定|工具|配置|文件|目录|操作|问题|验证|通用)$/i;

function safeTokens(values, limit) {
  const seen = new Set(), tokens = [];
  for (const value of values.slice(0, 64)) {
    const raw = value.trim(), key = raw.toLowerCase();
    if (!raw || raw.length > 80 || seen.has(key) || /[\x00-\x1f]|^[a-f0-9]{16,}$/i.test(raw) ||
        privateLocator.test(raw) || findCredentialsWithBidiCuts(raw, { trigger: true }).length) continue;
    seen.add(key);
    tokens.push(raw);
    if (tokens.length === limit) break;
  }
  return tokens;
}

// The caller applies file and section privacy before passing the display body.
// Keep matching material out of JSON, search results, notices and saved state.
export function enrichRule(rule, inherited, headings, fullBody = rule.body) {
  const metadata = (...keys) => inherited.flatMap(meta => keys.flatMap(k => (meta[k] ?? '').split(/[,，|]/)));
  const paths = metadata('paths'), commands = metadata('commands');
  const words = [...rule.triggers];
  const parent = headings.at(-2);
  if (parent && (parent.length >= 4 || /[\u3400-\u9fff]./.test(parent))) words.push(parent);
  if (privateLocator.test(rule.title) || privateLocator.test(fullBody)) {
    rule.pointer = true;
    rule.body = '';
    if (privateLocator.test(rule.title)) rule.title = '环境档案';
  }
  if (!rule.pointer) {
    for (const match of rule.body.matchAll(/\x60([^\x60]{2,80})\x60/g)) {
      const token = match[1].trim();
      if (/^\*?\.[a-z0-9]{1,8}$/i.test(token)) paths.push('**/*' + token.replace(/^\*/, ''));
      else if (/^[\w./*-]+\.[a-z0-9]{1,8}$/i.test(token)) paths.push(token);
      else if (/^[a-z_][\w.-]{3,32}$/i.test(token)) words.push(token);
      else {
        const cmd = /^([a-z][\w-]{1,20})\s+([a-z0-9][\w:-]{1,23})(?:\s|$)/.exec(token);
        if (cmd && !/^(?:echo|cd|cat|ls|dir|pwd|node|python|sh|bash|pwsh|error|filename|connection|failed|cannot|permission|unknown)$/.test(cmd[1]) &&
            !/^(?:is|was|not|the|to|in|of|failed|denied|found|too)$/.test(cmd[2])) commands.push(cmd[1] + ' ' + cmd[2]);
      }
    }
  }
  const triggers = {
    words: safeTokens(words.filter(word => !generic.test(word)), 24),
    paths: safeTokens(paths, 8).map(normalizeSlashes),
    commands: safeTokens(commands, 6).map(cmd => cmd.toLowerCase().split(/\s+/)),
    errors: safeTokens(metadata('errors', 'errorcategories', 'error_categories'), 6).map(k => k.toLowerCase()),
  };
  const bodyKey = rule.pointer ? '' : hash(fullBody.replace(/\s+/g, ' ').trim());
  const revision = hash(JSON.stringify([rule.ref, rule.title, bodyKey, triggers]));
  Object.defineProperties(rule, {
    triggers: { value: triggers, enumerable: false },
    bodyKey: { value: bodyKey },
    revision: { value: revision },
  });
  return rule;
}

function acceptedPath(path) {
  return path.startsWith(base + '/') && path.length <= 320 && !/[\\:\x00-\x1f]/.test(path) &&
    !path.split('/').some(part => !part || part === '.' || part === '..') &&
    !privateLocator.test(path) && /\.md$/i.test(path) && !/\/(?:index|readme)\.md$/i.test(path);
}

// Only use the context layer's managed directory discovery and bounded reader.
// Neither Markdown references nor tool arguments are ever used as source paths.
export function loadRuleIndex(home, { discover, readLocal, sections }) {
  const index = [], docs = [];
  let skipped = 0, limited = false;
  const paths = isLocalRoot(home) ? discover(home, base, acceptedPath, 4, 40) : [];
  for (const path of paths.slice(0, 40)) {
    if (!acceptedPath(path)) continue;
    const text = readLocal(home, path);
    if (!text?.trim()) { skipped++; continue; }
    const core = /\/core-rules\.md$/i.test(path);
    const items = core ? [] : sections(path, text);
    docs.push(measureDocument(text, items.length, core));
    index.push(...items.slice(0, 120 - index.length));
    if (items.length >= 80) limited = true;
    if (index.length === 120) {
      limited = true;
      break;
    }
  }
  Object.defineProperty(index, 'audit', {
    value: summarizeDocuments(docs, skipped, limited || paths.length >= 40),
  });
  return index;
}

function containsTerm(query, term) {
  if (!/^[a-z0-9._+-]+$/i.test(term)) return query.includes(term.toLowerCase());
  const literal = term.replace(/[.+]/g, '\\$&');
  return new RegExp('(?<![a-z0-9_])' + literal + '(?![a-z0-9_])', 'i').test(query);
}

function userScore(item, query, search) {
  if (!query) return 0;
  const title = item.title.toLowerCase();
  if (search) {
    if (title.includes(query)) return 60;
    if (item.triggers.words.some(word => word.toLowerCase().includes(query))) return 35;
    if (!item.pointer && item.body.toLowerCase().includes(query)) return 20;
  }
  if ((title.length >= 4 || /[\u3400-\u9fff]./.test(title)) && !generic.test(title) &&
      containsTerm(query, title)) return 35;
  const hits = item.triggers.words.filter(word => containsTerm(query, word));
  return hits.length > 1 ? 20 + hits.length * 6 : hits.length ? 16 : 0;
}

// Match executable and argument boundaries. Text inside quotes, including
// shell separators in an echo or a script argument, cannot start a new command.
function commandHeads(command) {
  return command.toLowerCase()
    .replace(/"(?:\\.|[^"\\])*"|(?:'[^']*')|["'].*$/gs, ' @ ')
    .split(/[;&|\r\n]+/).slice(0, 16).map(part =>
      part.trim().replace(/^(npm|pnpm|yarn)\.cmd(?=\s|$)/, '$1').split(/\s+/));
}

function rank(index, { query = '', search = false, paths = [], command = '', error = '', state }) {
  const text = query.slice(0, 4000).trim().toLowerCase();
  const locator = search && /^(personal:[\da-f]{16})(?::\d+-\d+)?$/.exec(text);
  if (locator) return index.filter(item => searchKey(item) === locator[1]).map(item => ({ item }));
  const request=!search && text ? classify(text) : null;
  const heads = command ? commandHeads(command.slice(0, 4096)) : [];
  const matches = [];
  for (const item of index) {
    if (!search && (state?.seen?.has(item.revision) || state?.dismissed?.has(item.revision))) continue;
    const triggers = item.triggers;
    const byError = error && triggers.errors.includes(error);
    const byCommand = heads.some(head => triggers.commands.some(parts =>
      parts.length <= head.length && parts.every((part, i) => part === '*' || part === head[i])));
    const byPath = paths.some(file => triggers.paths.some(pattern => matchGlob(pattern, file)));
    const score = (byError ? 90 : 0) + (byCommand ? 80 : 0) + (byPath ? 55 : 0) + (search ? userScore(item,text,true)
      : request?.text ? userScore(item,request.text,false) || (triggers.words.some(w=>relevance(request,w)===1)?14:0) : 0);
    if (score) matches.push({ item, score, reason: byError ? '报错' : byCommand ? '命令' : byPath ? '路径' : '主题' });
  }
  return matches.sort((a, b) => b.score - a.score);
}

export function matchRules(index, options) {
  return rank(index, options).map(hit => hit.item);
}

function shortLabel(item) {
  return item.title.replace(/[（(][^（）()]{0,40}(?:20\d\d|实测|初始化|过渡|备用)[^（）()]*[)）]/g, '').trim().slice(0, 26);
}

function noticeReference(item) {
  // Avoid revealing personal subdirectories or machine names during automatic
  // delivery. Explicit memory_search supplies the checked relative locator.
  if (!item.pointer || !/[\\/]/.test(item.ref)) return item.ref;
  return searchKey(item) + (item.ref.match(/:\d+-\d+$/)?.[0] ?? '');
}

export function renderRules(index, options) {
  const lines = [], state = options.state;
  if (options.initial) {
    for (const pointer of [false, true]) {
      const labels = new Set(index.filter(item => item.pointer === pointer).map(shortLabel).filter(Boolean));
      if (labels.size) lines.push((pointer ? '环境档案（仅指针）' : '情景规则') + ' · ' + [...labels].join('、').slice(0, 240));
    }
  }
  const bodies=new Set();
  for (const { item, reason } of rank(index, options).slice(0, options.tool ? 2 : 3)) {
    if (item.bodyKey && bodies.has(item.bodyKey)) continue;
    bodies.add(item.bodyKey);
    const room = 1500 - lines.join('\n').length - (lines.length ? 1 : 0);
    const label = reason + '命中 · ' + item.title + ' [' + noticeReference(item) + ']';
    if (room < label.length + (item.pointer ? 0 : 20)) break;
    lines.push((label + (item.pointer ? '' : ' ' + item.body)).slice(0, room));
    if (state) {
      const seen = state.seen ??= new Set();
      seen.add(item.revision);
      state.delivered?.push(item.revision);
      if (seen.size > 240) seen.delete(seen.values().next().value);
    }
  }
  return redactTextForOutput(lines.join('\n'));
}

function resultError(result) {
  const value = result.value;
  if (!result.isError && !(Number.isInteger(value?.exitCode) && value.exitCode !== 0)) return '';
  const blocks = Array.isArray(result.content) ? result.content.slice(0, 4) : [];
  const text = [result.error?.message, value?.stderr?.text, value?.stdout?.text, ...blocks.map(b => b?.text)]
    .filter(s => typeof s === 'string').map(s => s.slice(0, 4000)).join('\n').slice(0, 8000);
  const category = classifyErrorCategory(text);
  if (isNoiseErrorCategory(category)) return null;
  return category === 'other' ? '' : category;
}

function toolPaths(root, args, result) {
  const diffs = Array.isArray(result.meta?.diffs) ? result.meta.diffs.slice(0, 24).map(d => d?.path) : [];
  const affected = Array.isArray(result.value?.affectedPaths) ? result.value.affectedPaths.slice(0, 24) : [];
  const paths = new Set();
  for (const file of [args.file_path, args.path, result.value?.path, ...affected, ...diffs]) {
    if (typeof file !== 'string' || file.length > 1024 || /[\x00-\x1f]|^[\\/]{2}/.test(file)) continue;
    const rel = normalizeSlashes(relative(root, resolve(root, file)));
    if (rel && !isAbsolute(rel) && !rel.includes(':') && !rel.split('/').includes('..')) paths.add(rel);
  }
  return [...paths].slice(0, 24);
}

// Caller scopes state to a local session and workspace and checks user settings.
export function toolRuleContext(home, source, exec, result, root, state) {
  const args = exec?.arguments, value = result?.value;
  if (!isLocalRoot(root) || !args || typeof args !== 'object' || exec.host || exec.signal?.aborted ||
      typeof result?.isError !== 'boolean' || args.run_in_background || /Approval|Abort|Cancel/i.test(result.error?.info?.name) ||
      value?.sandbox?.denied || value?.sandbox?.runnerFailed || [result, value].some(r => r?.aborted || r?.canceled || r?.cancelled ||
        /^(?:pending|running|started|cancelled|canceled|aborted)$/i.test(r?.status))) return '';
  const shell = ['pwsh', 'bash'].includes(exec.name);
  if (shell && value?.kind && value.kind !== 'foreground') return '';
  if (shell) for (const cwd of [args.workdir, value?.cwd]) {
    if (cwd == null) continue;
    if (typeof cwd !== 'string' || !cwd || /^[\\/]{2}/.test(cwd)) return '';
    const dir = relative(root, resolve(root, cwd));
    if (isAbsolute(dir) || dir.split(/[\\/]/).includes('..')) return '';
  }
  const command = shell && typeof args.command === 'string' ? args.command : '';
  const paths = ['read', 'edit', 'write', 'apply_patch', 'str_replace_editor'].includes(exec.name)
    ? toolPaths(root, args, result) : [];
  const error = resultError(result);
  if (error === null || (!command && !paths.length && !error)) return '';
  return renderRules(loadRuleIndex(home, source), { tool: true, state, paths, command, error });
}
