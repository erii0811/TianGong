/**
 * 命令守卫的封闭语法。学习、全量回放、收件箱和执行前检查共用此处。
 * 只输出结构名，不保存命令、代码、参数、路径或用户正则。语义变更须递增版本并重新校准。
 */
import { createHash } from 'node:crypto';

export const GUARD_RULE_VERSION = 1;
const PATTERNS = new Set([
  'node -e :escaped_quote', 'python -c :escaped_quote', 'pwsh -command :escaped_quote',
  'rg :escaped_quote', 'git && :assign', 'python :heredoc',
  'node -e :unchecked_read', 'node :variable_redirect', 'pnpm :chained_dir'
]);

export function normalizeGuardPatterns(patterns) {
  if (!Array.isArray(patterns) || !patterns.length || patterns.length > 32) return null;
  const unique = new Set(patterns);
  for (const value of unique) if (!PATTERNS.has(value)) return null;
  return [...unique].sort();
}

// 保留原始引号，整段参数只读一次。脚本、here-string、示例与注释中的分隔符不启动另一条命令。
function* statements(text) {
  let words = [];
  let start = 0;
  let before = '';
  for (let i = 0; i < text.length;) {
    const c = text[i];
    if (/[;|&\n\r]/.test(c)) {
      if (words.length) yield { words, before, start };
      words = [];
      before = (c === '&' || c === '|') && text[i + 1] === c ? c + c : c;
      i += before.length;
      continue;
    }
    if (/\s/.test(c)) { i++; continue; }
    if (c === '#') {
      const end = text.indexOf('\n', i);
      if (end === -1) break;
      i = end;
      continue;
    }
    if (text.startsWith('<#', i)) {
      const end = text.indexOf('#>', i + 2);
      if (end === -1) break;
      i = end + 2;
      continue;
    }
    if (!words.length) start = i;
    const left = i;
    if (c === '@' && /["']/.test(text[i + 1]) && /[\r\n]/.test(text[i + 2])) {
      const end = text.indexOf('\n' + text[i + 1] + '@', i + 2);
      i = end === -1 ? text.length : end + 3;
    } else {
      let quote = '';
      while (i < text.length) {
        const ch = text[i];
        if (!quote && /[\s;|&]/.test(ch)) break;
        i++;
        if (ch === '\x60' && quote !== "'" || ch === '\\' && /['"]/.test(text[i])) {
          i++;
        } else if (ch === "'" || ch === '"') {
          if (ch === quote) quote = '';
          else if (!quote) quote = ch;
        }
      }
    }
    words.push(text.slice(left, i));
  }
  if (words.length) yield { words, before, start };
}

const isQuoted = word => /^['"]/.test(word);
const unquote = word => word.replace(/^["']|["']$/g, '');
function program(word) {
  const name = unquote(word).split(/[\\/]/).at(-1).replace(/\.exe$/i, '').toLowerCase();
  if (/^(?:python(?:3(?:\.\d+)?)?|py)$/.test(name)) return 'python';
  if (name === 'powershell') return 'pwsh';
  return name;
}

function inlineArgument(tool, words) {
  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    if (tool === 'node' && /^(-e|--eval)$/.test(word) ||
        tool === 'python' && word === '-c' ||
        tool === 'pwsh' && /^-(c|command)$/i.test(word)) return words[i + 1] || '';
    if (!/^-(?:[a-z0-9]+|-(?:input-type=(?:module|commonjs)|no-warnings))$/i.test(word)) break;
  }
  return '';
}

function searchArguments(words) {
  for (let i = 1; i < words.length; i++) {
    const word = words[i];
    if (word === '-e' || word === '--regexp') {
      if (words[i + 1]) return words[i + 1];
      break;
    }
    if (/^(?:--?(?:glob|type|type-not|encoding|color|context|sort|threads|max-count)|-[gtTAaBCjm])$/.test(word)) i++;
    else if (!word.startsWith('-')) return word;
  }
  return '';
}

export function learnGuardPatterns(command) {
  if (typeof command !== 'string' || !command || command.length > 128 * 1024 || command.includes('\0')) return [];
  const found = new Set();
  let lastTool = '';
  let dirChain = false;
  for (const { words, before, start } of statements(command)) {
    if (before === '&&' && lastTool === 'git' && words[0].startsWith('$') &&
        /^\$[\w:]+\s*=\s*\(\s*git(?:\.exe)?\s/i.test(command.slice(start, start + 256))) found.add('git && :assign');
    const tool = lastTool = program(words[0]);
    const chainedDir = tool === 'pnpm' && words[1] === '--dir' && words.length >= 4 && !isQuoted(words[2]);
    if (chainedDir && dirChain && before === '&&') found.add('pnpm :chained_dir');
    dirChain = chainedDir;
    if (tool === 'rg' || tool === 'grep' || tool === 'git' && words[1] === 'grep') {
      const pattern = searchArguments(tool === 'git' ? words.slice(1) : words);
      if (isQuoted(pattern) && /\\["']/.test(pattern)) found.add('rg :escaped_quote');
      continue;
    }
    if (tool !== 'node' && tool !== 'pwsh' && tool !== 'python') continue;
    if (tool === 'python' && /^python(?:3(?:\.\d+)?)?(?:\.exe)?[ \t]+-(?:[ \t]+)<<[ \t]*['"]?\w+['"]?[ \t]*[\r\n]/i
      .test(command.slice(start, start + 256))) found.add('python :heredoc');
    if (tool === 'node' && words[1] && !words[1].startsWith('-')) {
      if (words.slice(2).some((w, i) => /^>>?"\$/.test(w) || /^>>?$/.test(w) && /^"\$/.test(words[i + 3]))) {
        found.add('node :variable_redirect');
      }
    }
    const script = inlineArgument(tool, words);
    if (!isQuoted(script)) continue;
    if (/\\["']/.test(script)) {
      const name = tool === 'node' ? 'node -e' : tool === 'python' ? 'python -c' : 'pwsh -command';
      found.add(name + ' :escaped_quote');
    } else if (tool === 'node' && /[\r\n]/.test(script) &&
        /\brequire\s*\(\s*(['"])(?:node:)?fs\1\s*\)/.test(script) &&
        /\breadFileSync\s*\(\s*['"][^'"\r\n]*[\\/]/.test(script) &&
        !/\b(?:existsSync\s*\(|try\s*\{)/.test(script)) {
      found.add('node -e :unchecked_read');
    }
  }
  return [...found].sort();
}

export function matchGuardPatterns(patterns, command) {
  const allowed = normalizeGuardPatterns(patterns);
  return allowed ? learnGuardPatterns(command).filter(p => allowed.includes(p)) : [];
}

export function guardCommandHash(command, cwd, workspaceHash) {
  return createHash('sha256').update(JSON.stringify([workspaceHash, cwd.trim(), command.trim()])).digest('hex');
}

/** 只自动排除已证实误拦的完全相同的上下文。权限、模式和硬档位只由审批决定。 */
export function narrowCommandGuard(guard, event) {
  const detail = event?.detail;
  const matches = normalizeGuardPatterns(detail?.patterns);
  const patterns = normalizeGuardPatterns(guard?.patterns);
  const excluded = guard?.excluded ?? [];
  if (!guard?.guardId || event?.eventType !== 'guard_false_block' || detail?.guardId !== guard.guardId ||
      detail.mode !== guard.mode || !(detail.passKind === 'once' || guard.mode === 'warn' && detail.passKind === 'retry') ||
      detail.exitCode !== 0 || typeof detail.receiptHash !== 'string' || !/^[0-9a-f]{64}$/.test(detail.receiptHash) ||
      !Number.isSafeInteger(detail.blockEventId) || !Number.isSafeInteger(detail.passEventId) ||
      detail.blockEventId <= 0 || detail.blockEventId >= detail.passEventId ||
      !matches || !patterns || !matches.every(pattern => patterns.includes(pattern)) ||
      typeof detail.commandHash !== 'string' || !/^[0-9a-f]{64}$/.test(detail.commandHash) || !Array.isArray(excluded) ||
      excluded.length >= 128 || excluded.includes(detail.commandHash)) return null;
  return { ...guard, excluded: [...excluded, detail.commandHash] };
}
