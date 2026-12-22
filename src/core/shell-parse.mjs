/**
 * 龙骑士（Dragon Rider）轻量确定性 Shell 片段与命令解析器
 * 兼容 Windows PowerShell 5.1（正确处理带尾反斜杠的双引号路径、$(...) 子表达式与 { ... } 块体）与 POSIX Shell
 * 零第三方运行时依赖
 */

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-c', '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--exec-path'
]);

const GIT_COMMIT_VALUE_FLAGS = new Set([
  '-m', '--message', '-f', '--file', '-c', '--reedit-message', '-t', '--template',
  '--reuse-message', '--author', '--date', '--cleanup', '--fixup', '--squash',
  '--pathspec-from-file', '--trailer'
]);

const NON_COMMIT_FLAGS = new Set(['--help', '-h', '--dry-run', '--short', '--porcelain']);
const WRAPPED_SHELLS = new Set(['pwsh', 'powershell', 'cmd', 'bash', 'sh', 'zsh']);
const SHELL_LEADING_KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', 'for', 'try', 'catch', 'finally', 'env', 'command', 'call', 'exec', 'nohup']);

export function stripCodeBlocksAndInlineCode(raw) {
  const s = String(raw || '');
  if (!s) return '';
  return s
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\r\n]*`/g, ' ');
}

export function hasEscapeHatch(text, tag) {
  if (typeof text !== 'string' || !text || !tag) return false;
  const stripped = stripCodeBlocksAndInlineCode(text);
  const escaped = String(tag).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|[\\s(\\[{\u3000,;，；])${escaped}(?=$|[\\s)\\]}\u3000,;，；.!。！？?])`, 'i');
  return re.test(stripped);
}

/**
 * 提取 $(...) 子表达式（含双引号内 "$(...)"）与未引用 { ... } 脚本块的内层命令
 */
export function extractNestedSubcommands(raw) {
  const text = String(raw || '');
  const out = [];
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = '';
      continue;
    }
    if (quote === '"') {
      if (ch === '`' && i + 1 < text.length) {
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = '';
        continue;
      }
      // PowerShell 与 POSIX 双引号内同样会求值 $(...)
      if (ch === '$' && text[i + 1] === '(') {
        let depth = 1;
        let j = i + 2;
        let innerQuote = '';
        for (; j < text.length && depth > 0; j += 1) {
          const c = text[j];
          if (innerQuote) {
            if (c === innerQuote) innerQuote = '';
            continue;
          }
          if (c === '"' || c === "'") innerQuote = c;
          else if (c === '(') depth += 1;
          else if (c === ')') depth -= 1;
        }
        if (depth === 0) {
          const body = text.slice(i + 2, j - 1).trim();
          if (body) out.push(body);
          i = j - 1;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '$' && text[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      let innerQuote = '';
      for (; j < text.length && depth > 0; j += 1) {
        const c = text[j];
        if (innerQuote) {
          if (c === innerQuote) innerQuote = '';
          continue;
        }
        if (c === '"' || c === "'") innerQuote = c;
        else if (c === '(') depth += 1;
        else if (c === ')') depth -= 1;
      }
      if (depth === 0) {
        const body = text.slice(i + 2, j - 1).trim();
        if (body) out.push(body);
        i = j - 1;
      }
      continue;
    }
    if (ch === '{') {
      let depth = 1;
      let j = i + 1;
      let innerQuote = '';
      for (; j < text.length && depth > 0; j += 1) {
        const c = text[j];
        if (innerQuote) {
          if (c === innerQuote) innerQuote = '';
          continue;
        }
        if (c === '"' || c === "'") innerQuote = c;
        else if (c === '{') depth += 1;
        else if (c === '}') depth -= 1;
      }
      if (depth === 0) {
        const body = text.slice(i + 1, j - 1).trim();
        if (body) out.push(body);
        i = j - 1;
      }
    }
  }
  return out;
}

/**
 * 按未引用的分号、&&、|| 与换行切分顶层 Shell 命令段
 */
export function splitShellSegments(raw) {
  const text = String(raw || '');
  const segments = [];
  let current = '';
  let quote = '';
  let braceDepth = 0;
  let parenDepth = 0;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      current += ch;
      if (ch === '`' && quote === '"' && i + 1 < text.length) {
        current += text[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '{') { braceDepth += 1; current += ch; continue; }
    if (ch === '}' && braceDepth > 0) { braceDepth -= 1; current += ch; continue; }
    if (ch === '(') { parenDepth += 1; current += ch; continue; }
    if (ch === ')' && parenDepth > 0) { parenDepth -= 1; current += ch; continue; }

    if (braceDepth === 0 && parenDepth === 0) {
      if (ch === ';' || ch === '\n' || ch === '\r') {
        if (current.trim()) segments.push(current.trim());
        current = '';
        continue;
      }
      if ((ch === '&' && text[i + 1] === '&') || (ch === '|' && text[i + 1] === '|')) {
        if (current.trim()) segments.push(current.trim());
        current = '';
        i += 1;
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

/**
 * 按未引用的单竖线 `|` 切分管道阶段
 */
export function splitPipelineStages(segment) {
  const text = String(segment || '');
  const stages = [];
  let current = '';
  let quote = '';
  let braceDepth = 0;
  let parenDepth = 0;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      current += ch;
      if (ch === '`' && quote === '"' && i + 1 < text.length) {
        current += text[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '{') { braceDepth += 1; current += ch; continue; }
    if (ch === '}' && braceDepth > 0) { braceDepth -= 1; current += ch; continue; }
    if (ch === '(') { parenDepth += 1; current += ch; continue; }
    if (ch === ')' && parenDepth > 0) { parenDepth -= 1; current += ch; continue; }

    if (braceDepth === 0 && parenDepth === 0 && ch === '|' && text[i + 1] !== '|') {
      if (current.trim()) stages.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) stages.push(current.trim());
  return stages;
}

/**
 * 将参数串按引号边界切分为 token 数组（保留 Windows 路径尾反斜杠语义）
 */
export function tokenizeShellArgs(raw) {
  const text = String(raw || '').trim();
  if (!text) return [];
  const tokens = [];
  let current = '';
  let quote = '';
  let hasToken = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '`' && quote === '"' && i + 1 < text.length) {
        current += text[i + 1];
        i += 1;
        hasToken = true;
        continue;
      }
      if (ch === quote) {
        quote = '';
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

function normalizeProgramName(rawToken) {
  const clean = String(rawToken || '')
    .trim()
    .replace(/^&+/, '')
    .replace(/^["']|["']$/g, '')
    .replace(/\\/g, '/');
  if (!clean) return '';
  const base = clean.split('/').pop() || '';
  return base.replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
}

export function extractFirstProgram(stage) {
  const trimmed = String(stage || '').trim().replace(/^&\s*/, '');
  if (!trimmed) return { program: '', rest: '', tokens: [] };
  const tokens = tokenizeShellArgs(trimmed);
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    const lower = tok.toLowerCase();
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok) || SHELL_LEADING_KEYWORDS.has(lower)) {
      idx += 1;
      continue;
    }
    break;
  }
  if (idx >= tokens.length) return { program: '', rest: '', tokens: [] };
  const program = normalizeProgramName(tokens[idx]);
  const restTokens = tokens.slice(idx + 1);
  return { program, rest: restTokens.join(' '), tokens: restTokens };
}

function joinRawCommandTail(arr) {
  if (arr.length <= 1) return arr[0] || '';
  return arr.join(' ');
}

/**
 * 拆解 pwsh/powershell/cmd/bash/sh/zsh 外壳封装的内层命令
 * 直接接收已切分好的 tokens 数组（不再经 JSON.stringify 二次转义，避免破坏内层引号）
 */
export function extractWrappedShellInnerCommand(program, tokensOrRest) {
  const tokens = Array.isArray(tokensOrRest) ? tokensOrRest : tokenizeShellArgs(tokensOrRest);
  if (tokens.length === 0) return '';
  if (program === 'pwsh' || program === 'powershell') {
    for (let i = 0; i < tokens.length; i += 1) {
      const lower = tokens[i].toLowerCase();
      if (lower === '-command' || lower === '-c') {
        return joinRawCommandTail(tokens.slice(i + 1)).trim();
      }
      if (lower.startsWith('-command:') || lower.startsWith('-c:')) {
        const first = tokens[i].slice(tokens[i].indexOf(':') + 1);
        const tail = first ? [first, ...tokens.slice(i + 1)] : tokens.slice(i + 1);
        return joinRawCommandTail(tail).trim();
      }
    }
    return '';
  }
  if (program === 'cmd') {
    for (let i = 0; i < tokens.length; i += 1) {
      const lower = tokens[i].toLowerCase();
      if (lower === '/c' || lower === '/k') {
        return joinRawCommandTail(tokens.slice(i + 1)).trim();
      }
    }
    return '';
  }
  if (program === 'bash' || program === 'sh' || program === 'zsh') {
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok === '-c' || tok === '-lc' || tok === '-ec') {
        return joinRawCommandTail(tokens.slice(i + 1)).trim();
      }
    }
    return '';
  }
  return '';
}

function hasNonCommitFlag(commitTailTokens) {
  for (let i = 0; i < commitTailTokens.length; i += 1) {
    const tok = String(commitTailTokens[i] || '');
    if (!tok) continue;
    if (tok === '--') break;
    const lower = tok.toLowerCase();
    // 支持独立值参数（-m / --message / -F 等）以及合并短参数末尾带值（如 -am "--dry-run"）
    if (GIT_COMMIT_VALUE_FLAGS.has(lower) || (/^-[a-z]+[mfct]$/i.test(tok) && !tok.startsWith('--'))) {
      i += 1;
      continue;
    }
    if (lower.startsWith('-m') && lower.length > 2) continue;
    if (lower.startsWith('--message=') || lower.startsWith('--file=') || lower.startsWith('--author=')) continue;
    if (NON_COMMIT_FLAGS.has(lower)) return true;
  }
  return false;
}

/**
 * 判定命令文本是否包含真实执行的 `git commit`（支持 -C、外壳嵌套、$(...) / "$(...)" / { ... } 子块，排除 --help / --dry-run）
 */
export function isGitCommitCommand(commandText, depth = 0) {
  const raw = String(commandText || '');
  if (!raw || depth > 3 || !/\bgit\b/i.test(raw) || !/\bcommit\b/i.test(raw)) return false;

  for (const nested of extractNestedSubcommands(raw)) {
    if (isGitCommitCommand(nested, depth + 1)) return true;
  }

  for (const seg of splitShellSegments(raw)) {
    for (const stage of splitPipelineStages(seg)) {
      const { program, tokens } = extractFirstProgram(stage);
      if (!program) continue;
      if (WRAPPED_SHELLS.has(program)) {
        const inner = extractWrappedShellInnerCommand(program, tokens);
        if (inner && isGitCommitCommand(inner, depth + 1)) return true;
        continue;
      }
      if (program !== 'git') continue;
      let subIdx = -1;
      for (let i = 0; i < tokens.length; i += 1) {
        const t = tokens[i];
        if (!t) continue;
        if (t === '--') break;
        if (GIT_GLOBAL_VALUE_FLAGS.has(t)) {
          i += 1;
          continue;
        }
        if (t.startsWith('-')) continue;
        subIdx = i;
        break;
      }
      if (subIdx >= 0 && tokens[subIdx].toLowerCase() === 'commit') {
        if (!hasNonCommitFlag(tokens.slice(subIdx + 1))) return true;
      }
    }
  }
  return false;
}
