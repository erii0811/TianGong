/**
 * 天工 DSH 非阻断命令纠偏（对齐上游 v0.27.0 `command-retry`）
 * - 严格非阻断：仅监听 `tools/post-execute`，绝不拦截命令或改写 `result`，仅在命中已校准语法错或重复诊断失败时
 *   向 `downstream.additionalContexts` 追加 1 条脱敏提醒消息。
 * - 首错校准语法纠偏仅在命令结构与解释器/工具直接诊断同时匹配时触发，避免误报。
 * - 重复诊断纠偏（`option` / `package` / `path`）自同会话/同轮第 2 次起触发，并按 `kind:detail` 每会话去重（上限 16 条）。
 */

import { createHash, randomUUID } from 'node:crypto';
import {
  MEMORY_LIMITS,
  REMINDER_MESSAGE_SOURCE_KIND,
  createDefaultSettings,
} from '../shared/constants.mjs';
import { ERROR_SIGNAL_RE } from '../../upstream/error-fingerprint.mjs';
import { redactTextForOutput, stripControlAndBidi } from '../memory/types.mjs';

const MAX_COMMAND_CHARS = 128 * 1024;
const MAX_OUTPUT_CHARS = 64 * 1024;
const MAX_RETRY_HINTS_PER_SESSION = 16;
const MAX_REPEAT_TRACKER_ENTRIES = 32;
const MAX_SUMMARY_CHARS = 180;

const ANSI_OSC_RE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const ANSI_DCS_RE = /\u001b[PX^_][^\u001b]*(?:\u001b\\|$)/g;
const ANSI_CSI_RE = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g;
const ANSI_ESC_RE = /\u001b(?:[()#][A-Za-z0-9]|[@-Z\\-_])/g;

const COMMAND_TOOL_NAME_RE =
  /^(?:run_command|bash|sh|zsh|fish|shell|local_shell|exec|exec_command|execute|execute_command|run_shell(?:_command)?|terminal|powershell|pwsh|cmd|command)$/i;
const COMMAND_TOOL_SUFFIX_RE =
  /(?:^|[_:/.-])(?:run_command|bash|shell|exec(?:ute)?(?:_command)?|terminal|powershell|pwsh|cmd)(?:$|[_:/.-])/i;
const NON_COMMAND_TOOL_PREFIX_RE =
  /^(?:memory_|dev_server_|read_file|write_file|edit_file|replace_file|create_file|delete_file|list_dir|find_by_name|grep_search)/i;

const STARTED_NOISE_RE =
  /^(?:Command running in background|Started background command|Background command ID|Tool is running as a background task|(?:Command|Task) (?:has been )?started (?:in (?:the )?background|with (?:task )?id))\b/i;
const DENIED_NOISE_RE = /^(?:Tool call denied by pre-tool hook\b)/i;
const CANCELLED_SIGNAL_RE =
  /^(?:(?:tool (?:call|execution)|operation|command|task|request) (?:was )?cancel(?:l)?ed\b|cancel(?:l)?ed\b|已取消|用户取消)/i;
const TIMER_WAKEUP_RE = /^(?:\[(?:monitor|timer|schedule|cron)\]|Timer\s+(?:fired|wakeup)\b)/i;

const CREATED_COMPLETED_HEADER_RE = /^(?:Created At:[^\r\n]*\r?\n)?(?:Completed At:[^\r\n]*\r?\n)?/i;
const TASK_COMPLETION_HEADER_RE =
  /^Task id "[^"\r\n]+" finished with result:\r?\n(?:Duration:[^\r\n]*\r?\n)?/i;
const EXIT_CODE_WRAPPER_RE = /^Command exited with code (-?\d+)\.?(?:\s*(?:Command output:\s*))?/i;
const TRUNCATED_OUTPUT_PREAMBLE_RE =
  /^The tool's output was truncated due to being too long\. You can find the full output in a file at [^\r\n]+\r?\n\r?\nHere is a preview with the middle of the output truncated:\r?\n(?:\r?\n)?/i;

const PWSH_PARSER_ERROR_RE =
  /^(?:ParserError\s*:|At (?:line:\d+|[^\r\n]+:\d+) char:\d+[\s\S]{0,600}?\+\s*CategoryInfo\s*:\s*ParserError\b)/i;
const INLINE_SYNTAX_HEAD_RE =
  /^(?:\[eval\d*\]|file:\/\/\/[^\n]+\/\[eval\d*\]|File "<string>", line )/i;
const INLINE_SYNTAX_ERROR_RE = /(?:^|\r?\n)SyntaxError:/i;

const REPEATED_TEST_COMMAND_EXCLUDE_RE =
  /(?:^|\s)--test(?=$|\s|=)|\b(?:pytest|jest|vitest|mocha|ava)\b|\b(?:npm|pnpm|yarn|bun|node|cargo|go|dotnet)\s+(?:run\s+)?test(?::[\w-]+)?\b/i;
const REPEATED_OUTPUT_EXCLUDE_RE =
  /(?:AssertionError|ECONN\w*|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|timed out|network error|not ok \d|\b(?:tests?|suites?)\s+failed\b)/i;

const REPEATED_OPTION_ERROR_RE =
  /^(?:[\w.+-]+:\s*)?(?:Error:\s*)?(?:unknown|unrecognized|invalid)\s+(?:options?|flags?|arguments?)[:\s]+['"]?(-{1,2}[a-z0-9][\w-]*)/im;
const REPEATED_PACKAGE_ERROR_RE =
  /^(?:node:[^\n]+\r?\n[\s\S]{0,500})?Error \[ERR_MODULE_NOT_FOUND\]: Cannot find package\b/m;
const REPEATED_PATH_ERROR_RE =
  /^(?:Error(?: \[ERR_MODULE_NOT_FOUND\])?: Cannot find module ['"](?:\.|[a-z]:[\\/]|\/|file:\/\/)|(?:Error:\s*)?ENOENT:\s*no such file or directory|(?:Get-Content|Set-Content|Resolve-Path|Remove-Item|Copy-Item|Move-Item)\s*:\s*Cannot find path\b)/im;

const SYNTAX_ADVICE_TEXT = Object.freeze({
  'git && :assign': '把赋值拆到新语句，确认上一条 Git 命令成功后再取结果。',
  'node -e :unchecked_read': '先确认工作目录和目标文件是否存在，再读取文件并处理读取异常。',
  'node :variable_redirect': '先展开并核对输出路径，确认目录存在，再将结果写入文件。',
  'pnpm :chained_dir': '先核对各个 --dir 目录，给路径加引号，分开执行并逐一检查退出码。',
  'rg :escaped_quote': '用单引号包住搜索表达式，或把模式写入文件后用 -f 读取。',
  'python :heredoc': 'PowerShell 不支持 Bash 的 << 写法。将代码保存为独立脚本再执行，或改用单引号 here-string 管道。',
  'node -e :escaped_quote':
    'PowerShell 中反斜杠不能转义外层引号；可将内联代码保存为独立的脚本文件，或改用单引号 here-string / 单引号包裹并将内部单引号写两次。',
  'python -c :escaped_quote':
    'PowerShell 中反斜杠不能转义外层引号；可将内联代码保存为独立的脚本文件，或改用单引号 here-string / 单引号包裹并将内部单引号写两次。',
  'pwsh -command :escaped_quote':
    'PowerShell 中反斜杠不能转义外层引号；可将内联代码保存为独立的脚本文件，或改用单引号 here-string / 单引号包裹并将内部单引号写两次。',
});

const SYNTAX_PATTERN_PRIORITY = Object.freeze([
  'git && :assign',
  'python :heredoc',
  'rg :escaped_quote',
  'node -e :escaped_quote',
  'python -c :escaped_quote',
  'pwsh -command :escaped_quote',
  'node -e :unchecked_read',
  'node :variable_redirect',
  'pnpm :chained_dir',
]);

const REPEATED_ADVICE_TEXT = Object.freeze({
  option: '先查实际工具版本和对应子命令的 --help，再核对选项名、层级与参数格式。',
  package: '按脚本所在目录核对包解析位置。临时模块不会自动从工作目录找包，先确认项目依赖与导入地址。',
  path: '核对工作目录、脚本相对路径和目标文件是否存在，不要把缺文件当作缺包。',
});

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeGetSettings(store) {
  try {
    const snapshot = store?.getSettingsSnapshot?.();
    if (snapshot && typeof snapshot === 'object') return snapshot;
  } catch {
    // 兼容旧仓库与暂不可用的快照。
  }
  try {
    const raw = store?.getSettings?.();
    if (raw && typeof raw === 'object') return raw;
  } catch {
    // ignore settings read error (Fail-Open)
  }
  return createDefaultSettings();
}

function stripAnsiAndBidi(raw) {
  const stripped = stripControlAndBidi(raw);
  if (!/[\u001b\u009b]/.test(stripped)) return stripped;
  return stripped
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_DCS_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_ESC_RE, '');
}

function boundText(text, maxChars) {
  if (text.length <= maxChars) return text;
  const half = Math.floor(maxChars / 2);
  return `${text.slice(0, half)}\n${text.slice(text.length - half)}`;
}

function stripToolOutputPreambles(rawText) {
  const cleaned = stripAnsiAndBidi(rawText).trim();
  if (!cleaned) return '';
  const bounded = boundText(cleaned, MAX_OUTPUT_CHARS);
  if (!/^(?:Created At:|Completed At:|Task id |The tool's output)/i.test(bounded)) return bounded;
  const headerMatch = CREATED_COMPLETED_HEADER_RE.exec(bounded);
  let body = bounded.slice(headerMatch ? headerMatch[0].length : 0).trimStart();
  body = body.replace(TASK_COMPLETION_HEADER_RE, '').trimStart();
  body = body.replace(TRUNCATED_OUTPUT_PREAMBLE_RE, '').trimStart();
  return body;
}

function normalizeOutputBody(body) {
  if (!body) return '';
  return body.replace(EXIT_CODE_WRAPPER_RE, '').trim();
}

function parseRawToolArguments(rawArgs) {
  if (isPlainRecord(rawArgs)) return rawArgs;
  if (typeof rawArgs === 'string' && rawArgs.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(rawArgs);
      return isPlainRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function extractToolName(exec) {
  const candidates = [
    exec?.toolName,
    exec?.name,
    exec?.tool?.name,
    exec?.toolCall?.name,
  ];
  for (const name of candidates) {
    if (typeof name === 'string' && name.trim()) {
      return stripControlAndBidi(name).trim();
    }
  }
  return '';
}

function extractCommandString(exec, argsObj) {
  // 只有 script 字段依赖命令工具白名单。没有任何候选命令时，无需解析工具名。
  const main = firstCommand(argsObj?.CommandLine, argsObj?.commandLine, argsObj?.command, argsObj?.Command, argsObj?.cmd);
  const script = argsObj?.script;
  const fallback = main ? '' : firstCommand(exec?.CommandLine, exec?.commandLine, exec?.command, exec?.cmd);
  if (!main && !fallback && !script) return '';
  const toolName = extractToolName(exec);
  if (NON_COMMAND_TOOL_PREFIX_RE.test(toolName)) return '';
  if (main) return main;
  if (typeof script === 'string' && script.trim()
    && (COMMAND_TOOL_NAME_RE.test(toolName) || COMMAND_TOOL_SUFFIX_RE.test(toolName))) return script;
  return fallback;
}

function firstCommand(...candidates) {
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim()) {
      return val;
    }
  }
  return '';
}

function pushContentBlocks(chunks, seen, val) {
  const add = (text) => {
    const str = typeof text === 'string' ? text : '';
    const key = str.trim();
    if (!key || seen.has(key)) return;
    seen.add(key);
    chunks.push(str);
  };

  if (typeof val === 'string') {
    add(val);
    return;
  }
  if (val instanceof Error) {
    add(val.stack || val.message || '');
    return;
  }
  if (Array.isArray(val)) {
    for (const part of val) {
      if (typeof part === 'string') {
        add(part);
      } else if (part && typeof part === 'object' && typeof part.text === 'string') {
        add(part.text);
      }
    }
    return;
  }
  if (val && typeof val === 'object') {
    if (typeof val.stderr === 'string') add(val.stderr);
    if (typeof val.message === 'string') add(val.message);
    if (typeof val.text === 'string') add(val.text);
    if (Array.isArray(val.content)) pushContentBlocks(chunks, seen, val.content);
  }
}

function extractCommandResultText(result) {
  if (result === null || result === undefined) return '';
  if (typeof result === 'string') return result;
  if (result instanceof Error) return result.stack || result.message || '';
  if (typeof result !== 'object') return String(result);

  // 常见的单文本块没有可合并的信息，避免为每个短结果建集合。
  if (result.stderr == null && result.error == null && result.text == null && result.message == null
      && result.output == null && result.stdout == null && result.result == null
      && Array.isArray(result.content) && result.content.length === 1
      && typeof result.content[0]?.text === 'string') {
    const value = result.value;
    if (value == null || (typeof value === 'object' && !Array.isArray(value) && !(value instanceof Error)
        && value.stderr == null && value.message == null && value.text == null && value.content == null)) {
      const text = result.content[0].text;
      return text.trim() ? text : '';
    }
  }
  const chunks = [];
  const seen = new Set();
  // 优先 stderr/error/text，再收集 stdout，避免前置 stdout 淹没行首解析器诊断
  for (const field of ['stderr', 'error', 'text', 'message', 'output', 'content', 'stdout', 'value', 'result']) {
    const value = result[field];
    if (value != null) pushContentBlocks(chunks, seen, value);
  }
  return chunks.join('\n');
}

function reportedExitCode(result) {
  if (result && typeof result === 'object') {
    for (const rawCode of [
      result.exitCode,
      result.code,
      result.exit_code,
      result.statusCode,
      result.details?.exitCode,
      result.details?.code,
      result.meta?.exitCode,
      result.value?.kind === 'foreground' ? result.value.exitCode : undefined,
    ]) {
      if (typeof rawCode === 'number' && Number.isInteger(rawCode)) {
        return rawCode;
      }
    }
  }
  return null;
}

function wrappedExitCode(rawResultText, preparedBody) {
  const afterHeader = preparedBody ?? stripToolOutputPreambles(rawResultText);
  const match = EXIT_CODE_WRAPPER_RE.exec(afterHeader);
  if (match) {
    const parsed = Number(match[1]);
    if (Number.isInteger(parsed)) return parsed;
  }
  return null;
}

/**
 * 区分命令终态与非终态（对齐上游 v0.29.0 `tool-result.mjs`）：
 * - `'non_terminal'`：后台仅启动、定时唤醒通知、被前置钩子拒绝、取消/中断，既不误判失败也不误当成功清零重复计数；
 * - `'failed'`：明确非零退出码、错误状态或错误诊断信号；
 * - `'completed'`：明确终态成功。
 */
export function classifyCommandOutcome(exec, result, rawResultText, normalizedOutput) {
  return classifyPreparedOutcome(exec, result, rawResultText, normalizedOutput);
}

function isPendingResult(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.value?.kind === 'background' || (result.value?.kind === 'foreground' && result.value.aborted === true)) return true;
  if (result.cancelled || result.canceled || result.aborted) return true;
  return Boolean(result.status && /^(?:CANCELED|CANCELLED|ABORTED|PENDING|REQUESTED|QUEUED|RUNNING|STARTED|IN_PROGRESS|EXECUTING)$/i.test(String(result.status).trim()));
}

function classifyPreparedOutcome(exec, result, rawResultText, normalizedOutput, preparedBody, reported) {
  if (exec?.signal?.aborted) return 'non_terminal';
  if (preparedBody === undefined && isPendingResult(result)) return 'non_terminal';
  if (
    STARTED_NOISE_RE.test(normalizedOutput)
    || DENIED_NOISE_RE.test(normalizedOutput)
    || CANCELLED_SIGNAL_RE.test(normalizedOutput)
  ) {
    return 'non_terminal';
  }

  const code = reported === undefined ? reportedExitCode(result) : reported;
  const exitCode = code ?? wrappedExitCode(rawResultText, preparedBody);
  if (exitCode !== null) {
    return exitCode !== 0 ? 'failed' : 'completed';
  }

  if (result && typeof result === 'object') {
    if (result.isError === true || result.is_error === true || result.ok === false || result.error) {
      return 'failed';
    }
    const status = String(result.status || '').trim().toUpperCase();
    if (/^(?:ERROR|FAILED|FAILURE|TIMEOUT|TIMED_OUT)$/.test(status)) {
      return 'failed';
    }
  }

  // 仅在无显式进程退出码与无显式错误标记时将定时唤醒文本归类为非终态（位于 isError:false 之前，防定时器回包误清 repeatTracker）
  if (TIMER_WAKEUP_RE.test(normalizedOutput)) {
    return 'non_terminal';
  }

  if (result && typeof result === 'object') {
    if (result.isError === false || result.is_error === false || result.ok === true) {
      return 'completed';
    }
  }

  if (!normalizedOutput) return 'completed';
  const hasError = (
    ERROR_SIGNAL_RE.test(normalizedOutput)
    || PWSH_PARSER_ERROR_RE.test(normalizedOutput)
    || /^rg:\s*regex parse error:/i.test(normalizedOutput)
    || (INLINE_SYNTAX_HEAD_RE.test(normalizedOutput) && INLINE_SYNTAX_ERROR_RE.test(normalizedOutput))
  );
  return hasError ? 'failed' : 'completed';
}

/**
 * 轻量命令行词法分段器（移植自上游 `command-guard.mjs`，尊重引号、转义、注释与 PowerShell here-string）。
 */
function* splitStatements(text) {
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
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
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
    if (c === '@' && /["']/.test(text[i + 1] || '') && /[\r\n]/.test(text[i + 2] || '')) {
      const end = text.indexOf(`\n${text[i + 1]}@`, i + 2);
      i = end === -1 ? text.length : end + 3;
    } else {
      let quote = '';
      while (i < text.length) {
        const ch = text[i];
        if (!quote && /[\s;|&]/.test(ch)) break;
        i += 1;
        if ((ch === '`' && quote !== "'") || (ch === '\\' && i < text.length && /['"]/.test(text[i]))) {
          i += 1;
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

const isQuoted = (word) => /^['"]/.test(word);
const unquote = (word) => String(word || '').replace(/^["']|["']$/g, '');

function normalizeProgramName(word) {
  const name = unquote(word).split(/[\\/]/).at(-1).replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase();
  if (/^(?:python(?:3(?:\.\d+)?)?|py)$/.test(name)) return 'python';
  if (name === 'powershell') return 'pwsh';
  return name;
}

function extractInlineScript(tool, words) {
  for (let i = 1; i < words.length; i += 1) {
    const word = words[i];
    if (tool === 'node') {
      if (/^-(?:e|-eval)$/i.test(word)) return words[i + 1] || '';
      if (/^--eval=(.+)$/i.test(word)) return word.slice('--eval='.length);
      if (!/^-(?:[a-z0-9]+|-(?:input-type=(?:module|commonjs)|no-warnings|experimental-[a-z-]+))$/i.test(word)) break;
      continue;
    }
    if (tool === 'python') {
      if (word === '-c') return words[i + 1] || '';
      if (/^-[WX]$/.test(word)) {
        i += 1;
        continue;
      }
      if (!/^-(?:[a-z0-9]+|-(?:version|isolated))$/i.test(word)) break;
      continue;
    }
    if (tool === 'pwsh') {
      if (/^-(?:c|command)$/i.test(word)) return words[i + 1] || '';
      if (/^-(?:WindowStyle|ExecutionPolicy|InputFormat|OutputFormat)$/i.test(word)) {
        i += 1;
        continue;
      }
      if (!/^-(?:NoProfile|NonInteractive|NoLogo|NoExit|MTA|STA|[a-z0-9]+)$/i.test(word)) break;
    }
  }
  return '';
}

function extractSearchPatterns(words) {
  const patterns = [];
  for (let i = 1; i < words.length; i += 1) {
    const word = words[i];
    if (word === '-e' || word === '--regexp') {
      if (words[i + 1]) patterns.push(words[i + 1]);
      i += 1;
      continue;
    }
    if (/^--regexp=(.+)$/.test(word)) {
      patterns.push(word.slice('--regexp='.length));
      continue;
    }
    if (/^(?:--?(?:glob|type|type-not|encoding|color|context|after-context|before-context|sort|threads|max-count|max-depth|max-filesize|file|pre|pre-glob|engine|replace|field-context-separator|field-match-separator)|-[gtTAaBCjmrfsM])$/.test(word)) {
      i += 1;
      continue;
    }
    if (!word.startsWith('-')) {
      patterns.push(word);
      break;
    }
  }
  return patterns;
}

function extractChainedPnpmDir(words) {
  if (words[1] === '--dir' && words.length >= 4 && !isQuoted(words[2])) {
    return words[2];
  }
  if (/^--dir=([^'"\s]+)$/.test(words[1] || '') && words.length >= 3) {
    return words[1].slice('--dir='.length);
  }
  return '';
}

function learnSyntaxPatterns(command) {
  if (typeof command !== 'string' || !command || command.length > MAX_COMMAND_CHARS || command.includes('\0')) {
    return [];
  }
  // 下方所有语法提示都要求至少一个原始片段。普通路径、选项错误仍进入重复失败诊断。
  if (!/&&|<<|>|\\['"]|readFileSync/.test(command)) return [];
  const found = new Set();
  let lastTool = '';
  let prevPnpmDir = '';

  for (const { words, before, start } of splitStatements(command)) {
    if (
      before === '&&'
      && lastTool === 'git'
      && words[0].startsWith('$')
      && /^\$[\w:]+\s*=/.test(command.slice(start, start + 256))
    ) {
      found.add('git && :assign');
    }

    const tool = normalizeProgramName(words[0]);
    lastTool = tool;

    const curPnpmDir = tool === 'pnpm' ? extractChainedPnpmDir(words) : '';
    if (curPnpmDir && prevPnpmDir && before === '&&') {
      found.add('pnpm :chained_dir');
    }
    prevPnpmDir = curPnpmDir;

    if (tool === 'rg' || tool === 'grep' || (tool === 'git' && words[1] === 'grep')) {
      const patterns = extractSearchPatterns(tool === 'git' ? words.slice(1) : words);
      if (patterns.some((pat) => isQuoted(pat) && /\\["']/.test(pat))) {
        found.add('rg :escaped_quote');
      }
      continue;
    }

    if (tool !== 'node' && tool !== 'pwsh' && tool !== 'python') continue;

    if (tool === 'python') {
      const hasHeredoc = words.slice(1).some((w) => !isQuoted(w) && /^<<-?(?:['"]?\w+['"]?)?$/.test(w));
      if (hasHeredoc) {
        found.add('python :heredoc');
      }
    }

    if (tool === 'node' && words[1] && !words[1].startsWith('-')) {
      const tail = words.slice(2);
      if (tail.some((w, idx) => /^>>?"\$/.test(w) || (/^>>?$/.test(w) && /^"\$/.test(tail[idx + 1] || '')))) {
        found.add('node :variable_redirect');
      }
    }

    const script = extractInlineScript(tool, words);
    if (!isQuoted(script)) continue;

    if (/\\["']/.test(script)) {
      const prefix = tool === 'node' ? 'node -e' : (tool === 'python' ? 'python -c' : 'pwsh -command');
      found.add(`${prefix} :escaped_quote`);
    } else if (
      tool === 'node'
      && /\breadFileSync\s*\(/.test(script)
      && (
        /\brequire\s*\(\s*(['"])(?:node:)?fs\1\s*\)/.test(script)
        || /\bimport\b[^;\n]*\bfrom\s*(['"])(?:node:)?fs\1/.test(script)
        || /\bfs\.readFileSync\s*\(/.test(script)
      )
      && !/\b(?:existsSync\s*\(|try\s*\{)/.test(script)
    ) {
      found.add('node -e :unchecked_read');
    }
  }

  return [...found];
}

function matchesSyntaxDiagnostic(pattern, output) {
  const parser = PWSH_PARSER_ERROR_RE.test(output);
  if (pattern === 'git && :assign') {
    return parser && /unexpected token ['"]?=['"]?/i.test(output);
  }
  if (pattern === 'python :heredoc') {
    return parser && /redirection operator|reserved for future use/i.test(output);
  }
  if (pattern === 'rg :escaped_quote') {
    return parser || /^(?:rg|grep):\s*regex parse error:/i.test(output);
  }
  if (pattern.endsWith(':escaped_quote')) {
    const inline = INLINE_SYNTAX_HEAD_RE.test(output) && INLINE_SYNTAX_ERROR_RE.test(output);
    return parser || inline;
  }
  if (pattern === 'node -e :unchecked_read') {
    return (
      /^(?:node:[^\n]+\r?\n[\s\S]{0,600})?(?:\[eval\d*\]|file:\/\/\/[^\n]+\/\[eval\d*\]|(?:Error:\s*)?ENOENT\b)/i.test(output)
      || /^(?:Error:\s*)?ENOENT:\s*no such file or directory/im.test(output)
    );
  }
  if (pattern === 'pnpm :chained_dir') {
    if (/(?:AssertionError|not ok \d)/i.test(output)) return false;
    return (
      (parser && /'&&'|statement separator|unexpected token/i.test(output))
      || /ERR_PNPM_(?:NO_PKG_MANIFEST|RECURSIVE_EXECUTION|INVALID_DIR)|No package\.json|\bENOENT\b|no such file or directory|cannot find path/i.test(output)
    );
  }
  if (pattern === 'node :variable_redirect') {
    return (
      parser
      || /empty path name|cannot find path|could not find (?:a part of )?the path|\bENOENT\b|no such file or directory/i.test(output)
    );
  }
  return false;
}

function cleanCommandForAdvice(command) {
  if (typeof command !== 'string') return '';
  const cleanCmd = stripControlAndBidi(command);
  return cleanCmd.trim() && cleanCmd.length <= MAX_COMMAND_CHARS && !cleanCmd.includes('\0') ? cleanCmd : '';
}

function detectAdvice(command, output, detect) {
  if (typeof output !== 'string') return null;
  try {
    const cleanCmd = cleanCommandForAdvice(command);
    return cleanCmd ? detect(cleanCmd, normalizeOutputBody(stripToolOutputPreambles(output))) : null;
  } catch {
    return null;
  }
}

// 仅复用两个冻结表的固定脱敏文案，键值都不含命令、输出或会话数据。
const redactedAdvice = new Map();
function staticAdvice(table, key) {
  if (!Object.hasOwn(table, key)) return '';
  const raw = table[key];
  if (!redactedAdvice.has(raw)) redactedAdvice.set(raw, redactTextForOutput(raw));
  return redactedAdvice.get(raw);
}

/**
 * 首错校准语法纠偏：仅在命令结构与解释器/工具直接诊断同时匹配时返回建议，否则返回 `null`。
 * @param {{ command?: string, output?: string }} [input]
 * @returns {{ kind: 'syntax', detail: string, pattern: string, advice: string } | null}
 */
export function detectCommandSyntaxAdvice({ command = '', output = '' } = {}) {
  return detectAdvice(command, output, syntaxAdviceFor);
}

function syntaxAdviceFor(cleanCmd, normalizedOutput) {
  if (!cleanCmd || !normalizedOutput) return null;
  try {
    const patterns = learnSyntaxPatterns(cleanCmd);
    if (patterns.length === 0) return null;

    const matchedPattern = SYNTAX_PATTERN_PRIORITY.find(
      (pat) => patterns.includes(pat) && matchesSyntaxDiagnostic(pat, normalizedOutput),
    );
    if (!matchedPattern) return null;

    const advice = staticAdvice(SYNTAX_ADVICE_TEXT, matchedPattern);
    if (!advice) return null;

    return {
      kind: 'syntax',
      detail: matchedPattern,
      pattern: matchedPattern,
      advice,
    };
  } catch {
    return null;
  }
}

/**
 * 重复失败诊断纠偏分类器：识别可取证的 CLI 选项、包解析或路径缺失错误（跳过常规单测与网络超时错误）。
 * @param {{ command?: string, output?: string }} [input]
 * @returns {{ kind: 'repeated', detail: 'option' | 'package' | 'path', advice: string } | null}
 */
export function detectRepeatedCommandAdvice({ command = '', output = '' } = {}) {
  return detectAdvice(command, output, repeatedAdviceFor);
}

function repeatedAdviceFor(cleanCmd, normalizedOutput) {
  if (!cleanCmd || !normalizedOutput) return null;
  try {
    if (REPEATED_TEST_COMMAND_EXCLUDE_RE.test(cleanCmd) || REPEATED_OUTPUT_EXCLUDE_RE.test(normalizedOutput)) {
      return null;
    }

    const optionMatch = REPEATED_OPTION_ERROR_RE.exec(normalizedOutput);
    if (optionMatch) {
      const option = optionMatch[1];
      const tokens = cleanCmd.trim().split(/\s+/);
      const hasFlag = tokens.some((rawToken) => {
        const token = unquote(rawToken);
        return token === option || token.startsWith(`${option}=`);
      });
      if (hasFlag) {
        return {
          kind: 'repeated',
          detail: 'option',
          advice: staticAdvice(REPEATED_ADVICE_TEXT, 'option'),
        };
      }
    }

    if (REPEATED_PACKAGE_ERROR_RE.test(normalizedOutput)) {
      return {
        kind: 'repeated',
        detail: 'package',
        advice: staticAdvice(REPEATED_ADVICE_TEXT, 'package'),
      };
    }

    if (REPEATED_PATH_ERROR_RE.test(normalizedOutput)) {
      return {
        kind: 'repeated',
        detail: 'path',
        advice: staticAdvice(REPEATED_ADVICE_TEXT, 'path'),
      };
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * 构造对齐 DSH 原生消息结构的只读冻结命令纠偏提醒消息（强制全量脱敏，不回显原始命令与凭据）。
 * @param {{ kind?: string, detail?: string, advice?: string, text?: string } | string | null} matchedAdvice
 * @param {{ repeated?: boolean }} [options]
 */
export function buildCommandRetryNotice(matchedAdvice, { repeated = false } = {}) {
  if (!matchedAdvice) return null;

  const isString = typeof matchedAdvice === 'string';
  const kind = isString ? (repeated ? 'repeated' : 'syntax') : String(matchedAdvice.kind || (repeated ? 'repeated' : 'syntax')).trim();
  const detail = isString ? '' : String(matchedAdvice.detail || matchedAdvice.pattern || '').trim();
  const rawAdvice = isString
    ? matchedAdvice
    : (matchedAdvice.advice ?? matchedAdvice.text ?? '');
  const safeAdvice = redactTextForOutput(String(rawAdvice ?? '')).trim();
  if (!safeAdvice) return null;

  const isRepeated = repeated || kind === 'repeated';
  const prefix = isRepeated
    ? '【天工命令纠偏】连续两次同类诊断失败，先换证据或换方法，避免原样重试。'
    : '【天工命令纠偏】';
  const bodyText = safeAdvice.startsWith('【天工命令纠偏】') ? safeAdvice : `${prefix}${safeAdvice}`;
  const safeText = redactTextForOutput(bodyText);
  if (!safeText) return null;

  const safeDetail = redactTextForOutput(detail || kind).trim() || (isRepeated ? 'repeated' : 'syntax');
  const rawSummary = `天工命令纠偏（${safeDetail}）：${safeAdvice}`;
  const safeSummary = Array.from(redactTextForOutput(rawSummary)).slice(0, MAX_SUMMARY_CHARS).join('');

  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([
      Object.freeze({
        type: 'text',
        text: safeText,
      }),
    ]),
    source: Object.freeze({
      kind: REMINDER_MESSAGE_SOURCE_KIND,
      form: 'notice',
      summary: safeSummary,
    }),
  });
}

function extractSessionObject(source) {
  if (!source || typeof source !== 'object') return null;
  if (source.session && typeof source.session === 'object') return source.session;
  if (source.agent?.session && typeof source.agent.session === 'object') return source.agent.session;
  return null;
}

function extractSessionId(source) {
  const candidates = [
    typeof source === 'string' ? source : '',
    source?.sessionId,
    typeof source?.session === 'string' ? source.session : '',
    source?.session?.id,
    source?.session?.sessionId,
    source?.agent?.session?.id,
    source?.agent?.session?.sessionId,
    source?.agent?.sessionId,
  ];
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function appendAdditionalContext(downstream, noticeMsg) {
  const base = downstream && typeof downstream === 'object' ? downstream : {};
  const prevContexts = Array.isArray(base.additionalContexts) ? base.additionalContexts : [];
  return {
    ...base,
    additionalContexts: [...prevContexts, noticeMsg],
  };
}

function lruGet(map, key) {
  if (!map.has(key)) return undefined;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

function lruSet(map, key, val, maxEntries) {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, val);
}

function createSessionRetryState() {
  return {
    retryHints: new Set(),
    repeatTracker: new Map(),
    lastRepeatedDetail: '',
  };
}

function commandSignature(detail, command) {
  return createHash('sha256')
    .update(JSON.stringify([detail, String(command || '').trim()]))
    .digest('hex');
}

function readTurnSafely(sessionInputTracker, exec) {
  if (typeof sessionInputTracker?.getCurrentTurn !== 'function') return 0;
  try {
    const turn = Number(sessionInputTracker.getCurrentTurn(exec));
    return Number.isInteger(turn) && turn >= 0 ? turn : 0;
  } catch {
    return 0;
  }
}

/**
 * 在 DSH Host 上挂载非阻断命令语法与重复失败纠偏（监听 `tools/post-execute`）。
 * 返回幂等 `dispose()`，卸载时注销监听并清空所有会话状态缓存。
 * @param {object} ctx
 * @param {{ store?: object, sessionInputTracker?: object, logger?: object, maxEntries?: number }} [options]
 * @returns {() => void}
 */
export function installCommandRetryHints(
  ctx,
  { store, sessionInputTracker, logger, maxEntries = MEMORY_LIMITS.maxSessionCacheEntries } = {},
) {
  const activeLogger = logger ?? (typeof ctx?.logger === 'function' ? ctx.logger('tiangong-command-retry') : ctx?.logger);
  const boundedEntries = Number.isInteger(maxEntries) && maxEntries > 0
    ? maxEntries
    : MEMORY_LIMITS.maxSessionCacheEntries;

  let sessionObjMap = new WeakMap();
  const sessionIdMap = new Map();
  let disposed = false;

  const getSessionState = (source) => {
    const sessionObj = extractSessionObject(source);
    const sessionId = extractSessionId(source);

    if (sessionObj && sessionObjMap.has(sessionObj)) {
      const state = sessionObjMap.get(sessionObj);
      if (sessionId && !sessionIdMap.has(sessionId)) {
        const sessionRef = typeof WeakRef === 'function' ? new WeakRef(sessionObj) : null;
        lruSet(sessionIdMap, sessionId, { state, sessionRef }, boundedEntries);
      }
      return state;
    }

    if (sessionId && sessionIdMap.has(sessionId)) {
      const entry = lruGet(sessionIdMap, sessionId);
      if (entry?.state) {
        if (sessionObj) sessionObjMap.set(sessionObj, entry.state);
        return entry.state;
      }
    }

    const fresh = createSessionRetryState();
    if (sessionObj) sessionObjMap.set(sessionObj, fresh);
    if (sessionId) {
      const sessionRef = sessionObj && typeof WeakRef === 'function' ? new WeakRef(sessionObj) : null;
      lruSet(sessionIdMap, sessionId, { state: fresh, sessionRef }, boundedEntries);
    }
    return fresh;
  };

  const peekSessionState = (source) => {
    const sessionObj = extractSessionObject(source);
    const tracked = sessionObj && sessionObjMap.get(sessionObj);
    if (tracked) return tracked;
    const sessionId = extractSessionId(source);
    return sessionId ? lruGet(sessionIdMap, sessionId)?.state ?? null : null;
  };

  // 仅内部已分类的固定提示复用冻结内容。公开的 buildCommandRetryNotice 仍逐次全量脱敏。
  const noticeTemplates = new Map();
  const newNotice = (hintKey, advice) => {
    const template = noticeTemplates.get(hintKey);
    if (template) return Object.freeze({ id: randomUUID(), ...template });
    const first = buildCommandRetryNotice(advice);
    if (first) {
      const { role, content, source } = first;
      noticeTemplates.set(hintKey, { role, content, source });
    }
    return first;
  };

  let offPostExecute = null;
  const clearAllCaches = () => {
    noticeTemplates.clear();
    sessionIdMap.clear();
    sessionObjMap = new WeakMap();
  };

  if (typeof ctx?.on !== 'function') {
    activeLogger?.warn?.('[tiangong-command-retry] ctx.on is unavailable; skipping command retry hints.');
    const noopDispose = () => {
      if (disposed) return;
      disposed = true;
      clearAllCaches();
    };
    return noopDispose;
  }

  const onPostExecute = async (exec, result, next) => {
    const runNext = () => (typeof next === 'function' ? next() : result);
    if (disposed || exec?.signal?.aborted) {
      return runNext();
    }

    const initialSettings = safeGetSettings(store);
    if (initialSettings?.guards?.commandRetryEnabled === false) {
      return runNext();
    }

    const downstream = await runNext();
    if (disposed || exec?.signal?.aborted) {
      return downstream;
    }

    const latestSettings = safeGetSettings(store);
    if (latestSettings?.guards?.commandRetryEnabled === false) {
      return downstream;
    }

    try {
      const argsObj = parseRawToolArguments(exec?.arguments ?? exec?.args ?? exec?.input ?? exec?.toolCall?.arguments);
      const command = extractCommandString(exec, argsObj);
      if (!command) {
        return downstream;
      }

      if (isPendingResult(result)) return downstream;
      const reported = reportedExitCode(result);
      if (reported === 0) {
        // 零退出码只有成功和非终态两种可能。若没有重复失败待清除，二者都是原样透传。
        // ID 复用时仍走原逻辑，以免把非终态消息算作一次 LRU 访问。
        const state = sessionObjMap.get(extractSessionObject(exec));
        if (state ? !state.repeatTracker.size && !state.lastRepeatedDetail
          : !sessionIdMap.has(extractSessionId(exec))) return downstream;
      }
      const rawResultText = extractCommandResultText(result);
      const body = stripToolOutputPreambles(rawResultText);
      const normalizedOutput = normalizeOutputBody(body);
      const outcome = classifyPreparedOutcome(exec, result, rawResultText, normalizedOutput, body, reported);

      if (outcome === 'non_terminal') {
        return downstream;
      }

      if (outcome !== 'failed') {
        const existing = peekSessionState(exec);
        if (existing) {
          existing.lastRepeatedDetail = '';
          existing.repeatTracker.clear();
        }
        return downstream;
      }

      const state = getSessionState(exec);
      if (state.retryHints.size >= MAX_RETRY_HINTS_PER_SESSION) {
        return downstream;
      }

      const cleanCmd = cleanCommandForAdvice(command);
      const syntaxAdvice = syntaxAdviceFor(cleanCmd, normalizedOutput);
      if (syntaxAdvice) {
        state.lastRepeatedDetail = '';
        const hintKey = `${syntaxAdvice.kind}:${syntaxAdvice.detail}`;
        if (state.retryHints.has(hintKey)) {
          return downstream;
        }
        const noticeMsg = newNotice(hintKey, syntaxAdvice);
        if (!noticeMsg) {
          return downstream;
        }
        state.retryHints.add(hintKey);
        return appendAdditionalContext(downstream, noticeMsg);
      }

      const repeatedAdvice = repeatedAdviceFor(cleanCmd, normalizedOutput);
      if (!repeatedAdvice) {
        state.lastRepeatedDetail = '';
        return downstream;
      }

      const detail = repeatedAdvice.detail;
      const hintKey = `${repeatedAdvice.kind}:${detail}`;
      if (state.retryHints.has(hintKey)) {
        state.lastRepeatedDetail = detail;
        return downstream;
      }

      const turn = readTurnSafely(sessionInputTracker, exec);
      const sig = commandSignature(detail, command);
      const prev = state.repeatTracker.get(detail);
      const isContinuingRepeat = Boolean(
        prev && (turn === prev.lastTurn || sig === prev.lastSignature || state.lastRepeatedDetail === detail),
      );
      const nextCount = isContinuingRepeat ? prev.count + 1 : 1;

      lruSet(
        state.repeatTracker,
        detail,
        { count: nextCount, lastTurn: turn, lastSignature: sig },
        MAX_REPEAT_TRACKER_ENTRIES,
      );
      state.lastRepeatedDetail = detail;

      if (nextCount < 2) {
        return downstream;
      }

      const noticeMsg = newNotice(hintKey, repeatedAdvice);
      if (!noticeMsg) {
        return downstream;
      }

      state.retryHints.add(hintKey);
      return appendAdditionalContext(downstream, noticeMsg);
    } catch (err) {
      activeLogger?.warn?.(`[tiangong-command-retry] post-execute check error: ${err?.message ?? err}`);
      return downstream;
    }
  };

  try {
    const cleanup = ctx.on('tools/post-execute', onPostExecute);
    if (typeof cleanup === 'function') {
      offPostExecute = cleanup;
    } else if (typeof cleanup?.dispose === 'function') {
      offPostExecute = () => cleanup.dispose();
    }
  } catch (err) {
    activeLogger?.warn?.(`[tiangong-command-retry] failed to subscribe tools/post-execute: ${err?.message ?? err}`);
  }

  return () => {
    if (disposed) return;
    disposed = true;
    const off = offPostExecute;
    offPostExecute = null;
    try {
      off?.();
    } catch {
      // ignore cleanup error
    }
    clearAllCaches();
  };
}
