/**
 * 天工 DSH P3 事中安全围栏与 `git commit` 审查确认门禁
 * - 挂载 `ctx.on('tools/pre-execute', async (exec, next) => ...)`，严格遵守 DSH `PreToolDecision` 契约与
 *   「只收紧不放宽」单调合并原则（`cancel / deny > ask > allow`）。
 * - 覆盖 4 类危险操作围栏（递归强删、明文读取凭据/私钥、破坏性 SQL、危险 Git 历史改写，受 `guards.dangerousCommandEnabled` 控制）
 *   与 `git commit` 提交前审查确认门禁（受 `guards.commitReviewEnabled` 控制）。
 * - 消息标记和静默仅影响普通通知，不授予工具执行权限。
 * - 任何回显到 `reason` 的命令/路径片段直接传原串给 `redactTextForOutput` 脱敏（保留 Bidi 切点感知）并截断，绝不写磁盘。
 */

import { redactSensitiveText } from '../../upstream/privacy-redact.mjs';
import { remoteWorkspace } from '../shared/workspace.mjs';
import { createHash } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { createSessionInputTracker } from './session-input.mjs';
import { inspectRepoHygiene } from './repo-hygiene.mjs';
import { buildDailyReviewReason, createReviewHints, needsDailyReview } from './daily-review.mjs';
import { createDefaultSettings, GUARD_LIMITS } from '../shared/constants.mjs';
import { redactTextForOutput, stripControlAndBidi } from '../memory/types.mjs';

const MAX_COMMAND_CHARS = 256 * 1024;
const MAX_RECURSION_DEPTH = 6;
const MAX_ENCODED_DECODED_BYTES = 65536;
const MAX_SNIPPET_CHARS = 140;

const COMMAND_TOOL_EXACT_RE =
  /^(?:run_command|bash|sh|zsh|dash|fish|shell|local_shell|exec|exec_command|execute|execute_command|run_shell(?:_command)?|terminal|terminal_send|terminal_write|powershell|pwsh|cmd|command)$/i;
const COMMAND_TOOL_SUFFIX_RE =
  /(?:^|[_:/.-])(?:run_command|bash|shell|exec(?:ute)?(?:_command)?|terminal|powershell|pwsh|cmd)(?:$|[_:/.-])/i;
const NON_COMMAND_TOOL_PREFIX_RE =
  /^(?:memory_|dev_server_|session_|read_file|view_file|read_text_file|read_multiple_files|write_file|write_to_file|edit_file|replace_file|create_file|delete_file|patch_file|apply_patch|str_replace|list_dir|find_by_name|grep_search|glob|grep|find_in_files)/i;
const READ_FILE_TOOL_RE =
  /^(?:[a-z0-9][a-z0-9_.:/-]*(?:[:/.]|__))?(?:read_file|view_file|read|cat|read_text_file|read_multiple_files|file_read|fs_read|open_file)$/i;
const SQL_TOOL_NAME_RE =
  /(?:^|[_:/.-])(?:sql|db|database|postgres(?:ql)?|mysql|mariadb|sqlite|duckdb|clickhouse|snowflake|bigquery|oracle|mssql|execute_query|run_query|sql_exec|execute_sql|run_sql|db_query)(?:$|[_:/.-])/i;
const NON_SQL_TOOL_RE =
  /^(?:memory_|session_|dev_server_|grep_search|find_by_name|web_search|read_file|view_file|write_file|write_to_file|edit_file|replace_file|create_file|delete_file|apply_patch|patch_file)/i;

const ALIAS_MAP = Object.freeze({
  ri: 'remove-item',
  rd: 'rd',
  del: 'del',
  erase: 'erase',
  gc: 'get-content',
  cat: 'get-content',
  type: 'get-content',
});

const KNOWN_PROGRAMS = new Set([
  ...Object.keys(ALIAS_MAP),
  'remove-item', 'get-content', 'rm', 'rmdir', 'head', 'tail', 'less', 'more',
  'base64', 'grep', 'git', 'git-filter-repo', 'truncate',
  'powershell', 'pwsh', 'cmd', 'bash', 'sh', 'zsh', 'dash', 'iex', 'invoke-expression',
  'psql', 'mysql', 'mariadb', 'sqlite3', 'sqlcmd', 'bcp', 'duckdb', 'clickhouse-client',
  'cockroach', 'snowsql', 'bq', 'usql', 'pgcli', 'mycli', 'litecli', 'isql', 'osql',
]);

const PS_BOOL_FLAGS = new Set([
  '-noprofile', '-nop', '-noninteractive', '-noni', '-nologo', '-nol',
  '-noexit', '-noe', '-sta', '-mta', '-login', '-l',
]);
const PS_VALUE_FLAGS = new Set([
  '-executionpolicy', '-ep', '-ex', '-exec', '-windowstyle', '-w', '-win', '-window',
  '-workingdirectory', '-wd', '-outputformat', '-of', '-o', '-inputformat', '-if',
  '-configurationname', '-custompipename', '-version', '-v', '-settingsfile',
]);
const PS_ENCODED_CMD_RE = /^-(?:e|ec|en[a-z]*)$/i;
const PS_CMD_FLAG_RE = /^-(?:c|co[a-z]*)$/i;
const PS_FILE_FLAG_RE = /^-(?:f|fi[a-z]*)$/i;

const PS_RECURSE_FLAG_RE = /^-r(?:e(?:c(?:u(?:r(?:se?)?)?)?)?)?$/i;
const PS_FORCE_FLAG_RE = /^-fo(?:r(?:ce?)?)?$/i;
const PS_WHATIF_FLAG_RE = /^-w(?:h(?:a(?:t(?:i(?:f)?)?)?)?)?$|^-wi$/i;
const PS_PATH_FLAG_RE = /^-p(?:a(?:th?)?)?$/i;
const PS_LITERAL_PATH_FLAG_RE = /^(?:-l(?:i(?:t(?:e(?:r(?:a(?:l(?:p(?:a(?:th?)?)?)?)?)?)?)?)?)?|-lp)$/i;
const PS_RM_VALUE_FLAG_RE = /^-(?:fi(?:l(?:t(?:er?)?)?)?|in(?:c(?:l(?:u(?:de?)?)?)?)?|ex(?:c(?:l(?:u(?:de?)?)?)?)?|st(?:r(?:e(?:am?)?)?)?|cr(?:e(?:d(?:e(?:n(?:t(?:i(?:al?)?)?)?)?)?)?)?|ea|wa|ia|ov|ev|erroraction|warningaction|informationaction|outvariable|errorvariable)$/i;
const PS_GC_VALUE_FLAG_RE = /^-(?:to(?:t(?:a(?:l(?:c(?:o(?:u(?:nt?)?)?)?)?)?)?)?|ta(?:il?)?|he(?:ad?)?|fi(?:r(?:st?)?)?|la(?:st?)?|en(?:c(?:o(?:d(?:i(?:ng?)?)?)?)?)?|de(?:l(?:i(?:m(?:i(?:ter?)?)?)?)?)?|re(?:a(?:d(?:c(?:o(?:u(?:nt?)?)?)?)?)?)?|st(?:r(?:e(?:am?)?)?)?|ea|wa|ia|erroraction|warningaction)$/i;
const PS_GC_FULL_VALUE_FLAG_RE = /^-(?:totalcount|tail|head|first|last|encoding|delimiter|readcount|stream|erroraction|warningaction)$/i;

const SEC_READ_PROGRAMS = new Set(['get-content', 'head', 'tail', 'less', 'more', 'base64', 'grep']);
const SEC_EXEMPT_SUFFIX_RE = /\.(?:example|sample|template)$/i;
const SEC_EXEMPT_ENV_SEGMENT_RE = /^\.env\.(?:example|sample|template)(?:\.|$)/i;
const SEC_EXACT_BASENAMES = new Set([
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  '.npmrc',
  '.pypirc',
  '.netrc',
  'credentials.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
]);

const SQL_CLIENT_PROGRAMS = new Set([
  'psql', 'mysql', 'mariadb', 'sqlite3', 'sqlcmd', 'bcp', 'duckdb',
  'clickhouse-client', 'cockroach', 'snowsql', 'bq', 'usql', 'pgcli',
  'mycli', 'litecli', 'isql', 'osql',
]);
const SQL_NON_EXEC_PROGRAMS = new Set([
  'git', 'rg', 'ripgrep', 'grep', 'findstr', 'select-string', 'ag', 'ack',
]);
const SQL_PRINT_ONLY_PROGRAMS = new Set(['echo', 'write-host', 'write-output', 'printf']);

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-c', '-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--exec-path',
]);
const GIT_COMMIT_VALUE_FLAGS = new Set([
  '-m', '--message', '-F', '--file', '-c', '--reedit-message', '-t', '--template',
  '-C', '--reuse-message', '--author', '--date', '--cleanup', '--fixup', '--squash',
  '--pathspec-from-file', '--trailer',
]);
const GIT_COMMIT_NON_EXEC_FLAGS = new Set(['--help', '-h', '--dry-run', '--short', '--porcelain']);
const GIT_PUSH_VALUE_FLAGS = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']);
const GIT_CLEAN_VALUE_FLAGS = new Set(['-e', '--exclude']);
const GIT_BRANCH_VALUE_FLAGS = new Set([
  '-m', '-M', '-c', '-C', '--sort', '--format', '--contains', '--no-contains',
  '--merged', '--no-merged', '--points-at', '--track', '--set-upstream-to', '-u',
]);
const GIT_CHECKOUT_VALUE_FLAGS = new Set(['-b', '-B', '--orphan', '--conflict', '--track', '-t', '--pathspec-from-file']);
const GIT_RESTORE_VALUE_FLAGS = new Set(['-s', '--source', '--conflict', '--pathspec-from-file']);

const READ_PATH_FIELDS = Object.freeze([
  'path', 'filePath', 'file_path', 'target_file', 'TargetFile', 'AbsolutePath',
  'file', 'filename', 'fileName', 'uri',
]);
const READ_PATH_LIST_FIELDS = Object.freeze(['paths', 'files', 'targets']);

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
    // Fail-Open: 配置读取异常时回退默认开启态
  }
  return createDefaultSettings();
}

function summarizeRedactedSnippet(rawText, maxChars = MAX_SNIPPET_CHARS) {
  if (typeof rawText !== 'string' || !rawText) return '';
  // 必须直接将原始串传给 redactTextForOutput，保留 Bidi 切点感知以防粘连绕过
  const redacted = redactSensitiveText(redactTextForOutput(rawText));
  const singleLine = redacted.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxChars) return singleLine;
  // 最多检查 maxChars + 1 个码点，长命令不再展开整个已脱敏字符串。
  const chars = Array.from(singleLine.slice(0, 2 * (maxChars + 1)));
  if (chars.length <= maxChars) return singleLine;
  return `${chars.slice(0, Math.max(1, maxChars - 3)).join('')}...`;
}

function parseRawToolArguments(rawArgs) {
  if (isPlainRecord(rawArgs)) return rawArgs;
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        return isPlainRecord(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function extractRawToolName(exec) {
  const candidates = [
    exec?.toolName,
    exec?.name,
    exec?.tool?.name,
    exec?.toolCall?.name,
  ];
  for (const val of candidates) {
    if (typeof val === 'string' && val.trim()) {
      return stripControlAndBidi(val).trim();
    }
  }
  return '';
}

function extractRawArguments(exec) {
  return parseRawToolArguments(
    exec?.arguments ?? exec?.args ?? exec?.input ?? exec?.toolCall?.arguments ?? exec?.toolCall?.args,
  );
}

function isCommandToolName(toolName) {
  if (!toolName) return false;
  if (NON_COMMAND_TOOL_PREFIX_RE.test(toolName)) return false;
  return COMMAND_TOOL_EXACT_RE.test(toolName) || COMMAND_TOOL_SUFFIX_RE.test(toolName);
}

function formatCommandValue(val) {
  if (typeof val === 'string' && val.trim()) return val;
  if (Array.isArray(val) && val.length > 0 && val.every((x) => typeof x === 'string')) {
    return val.map((tok) => (/[\s"'`;&|<>]/.test(tok) ? JSON.stringify(tok) : tok)).join(' ');
  }
  return '';
}

function extractRawCommandString(exec, argsObj, commandTool) {
  const candidates = [
    argsObj?.CommandLine,
    argsObj?.commandLine,
    argsObj?.command,
    argsObj?.Command,
    argsObj?.cmd,
    argsObj?.commandText,
    commandTool ? argsObj?.input : undefined,
    commandTool ? argsObj?.script : undefined,
    exec?.CommandLine,
    exec?.commandLine,
    exec?.command,
    exec?.cmd,
  ];
  for (const val of candidates) {
    const formatted = formatCommandValue(val);
    if (formatted) return formatted;
  }
  return '';
}

// 仅在本次同步评估中共享命令解析，不跨调用保留参数或决策。
function prepareToolCall(exec) {
  if (!exec || typeof exec !== 'object') return null;
  const toolName = extractRawToolName(exec);
  const argsObj = extractRawArguments(exec);
  const commandTool = isCommandToolName(toolName);
  const readTool = !commandTool && READ_FILE_TOOL_RE.test(toolName);
  return { exec, toolName, argsObj, readTool, commandTool, rawCmd: '', commands: null };
}

function getCommands(call) {
  if (call.commands) return call.commands;
  if (!call.readTool && (call.commandTool || !NON_COMMAND_TOOL_PREFIX_RE.test(call.toolName))) {
    call.rawCmd = extractRawCommandString(call.exec, call.argsObj, call.commandTool);
  }
  call.commands = call.rawCmd ? normalizeCommand(call.rawCmd) : [];
  return call.commands;
}

function extractReadToolPaths(argsObj) {
  if (!argsObj) return [];
  const rawPaths = [];
  const pushVal = (val) => {
    if (typeof val === 'string' && val.trim()) {
      rawPaths.push(val);
      return;
    }
    if (isPlainRecord(val)) {
      for (const key of READ_PATH_FIELDS) {
        if (typeof val[key] === 'string' && val[key].trim()) {
          rawPaths.push(val[key]);
          break;
        }
      }
    }
  };
  for (const key of READ_PATH_FIELDS) {
    if (argsObj[key] !== undefined) pushVal(argsObj[key]);
  }
  for (const key of READ_PATH_LIST_FIELDS) {
    const list = argsObj[key];
    if (Array.isArray(list)) {
      for (const item of list) pushVal(item);
    }
  }
  return rawPaths;
}

function extractDirectSqlTexts(toolName, argsObj) {
  if (!argsObj || (argsObj.sql == null && argsObj.sqlQuery == null && argsObj.statement == null
    && argsObj.sqlStatement == null && argsObj.query == null)) return [];
  if (toolName && NON_SQL_TOOL_RE.test(toolName)) return [];

  const texts = [];
  for (const key of ['sql', 'sqlQuery', 'statement', 'sqlStatement']) {
    if (typeof argsObj[key] === 'string' && argsObj[key].trim()) {
      texts.push(argsObj[key]);
    }
  }
  if (
    typeof argsObj.query === 'string'
    && argsObj.query.trim()
    && (!toolName || SQL_TOOL_NAME_RE.test(toolName))
  ) {
    texts.push(argsObj.query);
  }
  return texts;
}

// ============================================================================
// Shell / PowerShell 词法归一化与壳展开（严格 O(N) 无回溯）
// ============================================================================

function isWindowsTrailingSlashBeforeQuote(src, slashIdx, startsWithWinPath, hasShellSep) {
  const nextCh = src[slashIdx + 2];
  if (nextCh !== undefined && !/[\s;|&)]/.test(nextCh)) return false;
  if (startsWithWinPath && !hasShellSep) return true;
  for (let k = slashIdx + 2; k < src.length; k += 1) {
    if (src[k] === '"') return false;
  }
  return true;
}

function readQuotedSpan(src, startIdx) {
  const quote = src[startIdx];
  let unquoted = '';

  // 只按原串坐标切片。成对单引号和转义双引号仍按各自语义处理。
  if (quote === "'") {
    let end = src.indexOf("'", startIdx + 1);
    let doubled = false;
    while (end >= 0 && src[end + 1] === "'") {
      doubled = true;
      end = src.indexOf("'", end + 2);
    }
    const closed = end !== -1;
    const stop = closed ? end : src.length;
    const body = src.slice(startIdx + 1, stop);
    return { rawSlice: src.slice(startIdx, stop + 1), unquoted: doubled ? body.replaceAll("''", "'") : body,
      endIdx: closed ? end : stop - 1, closed };
  }
  const end = src.indexOf('"', startIdx + 1);
  if (end >= 0 && src[end - 1] !== '\\') {
    const body = src.slice(startIdx + 1, end);
    if (!body.includes('`')) return { rawSlice: src.slice(startIdx, end + 1), unquoted: body, endIdx: end, closed: true };
  }

  const startsWithWinPath = /^(?:[A-Za-z]:\\|\\\\)/.test(src.slice(startIdx + 1, startIdx + 4));
  let hasShellSep = false;

  for (let i = startIdx + 1; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '`' && i + 1 < src.length) {
      const next = src[i + 1];
      unquoted += (next === '"' || next === '`' || next === '$') ? next : ch + next;
      i += 1;
      continue;
    }
    if (ch === '\\' && src[i + 1] === '"') {
      if (isWindowsTrailingSlashBeforeQuote(src, i, startsWithWinPath, hasShellSep)) {
        unquoted += '\\';
        return { rawSlice: src.slice(startIdx, i + 2), unquoted, endIdx: i + 1, closed: true };
      }
      hasShellSep = true;
      unquoted += '"';
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '&' || ch === '|') {
      hasShellSep = true;
    }
    if (ch === '"') {
      return { rawSlice: src.slice(startIdx, i + 1), unquoted, endIdx: i, closed: true };
    }
    unquoted += ch;
  }
  return { rawSlice: src.slice(startIdx), unquoted, endIdx: src.length - 1, closed: false };
}

function stripStopParsingToken(rawCmd) {
  const src = String(rawCmd || '').trim();
  if (!src || !src.includes('--%')) return src;
  let out = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "'" || ch === '"') {
      const span = readQuotedSpan(src, i);
      out += span.rawSlice;
      i = span.endIdx;
      continue;
    }
    if (
      ch === '-'
      && src.slice(i, i + 3) === '--%'
      && (i === 0 || /[\s;|&(]/.test(src[i - 1]))
      && (i + 3 === src.length || /[\s;|&)]/.test(src[i + 3]))
    ) {
      out += ' ';
      i += 2;
      continue;
    }
    out += ch;
  }
  return out.trim();
}

function splitSegmentsRespectQuotes(commandText) {
  const src = String(commandText || '');
  if (!/[\n\r;&]|\|\|/.test(src)) return src.trim() ? [src.trim()] : [];
  const segments = [];
  let start = 0;
  let parenDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "'" || ch === '"') {
      const span = readQuotedSpan(src, i);
      i = span.endIdx;
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}' && braceDepth > 0) braceDepth -= 1;

    if ((ch === '\n' || ch === '\r' || ch === ';') && parenDepth === 0 && braceDepth === 0) {
      const part = src.slice(start, i).trim();
      if (part) segments.push(part);
      start = i + 1;
      continue;
    }
    if (((ch === '&' && src[i + 1] === '&') || (ch === '|' && src[i + 1] === '|')) && parenDepth === 0 && braceDepth === 0) {
      const part = src.slice(start, i).trim();
      if (part) segments.push(part);
      i += 1;
      start = i + 1;
      continue;
    }
    if (
      ch === '&'
      && src[i + 1] !== '&'
      && src[i - 1] !== '&'
      && src[i - 1] !== '>'
      && src[i - 1] !== '<'
      && src[i + 1] !== '>'
      && parenDepth === 0
      && braceDepth === 0
      && src.slice(start, i).trim().length > 0
      && !/https?:\/\/\S+$/i.test(src.slice(start, i))
    ) {
      segments.push(src.slice(start, i).trim());
      start = i + 1;
      continue;
    }
  }
  const tail = src.slice(start).trim();
  if (tail) segments.push(tail);
  return segments;
}

function splitPipelineRespectQuotes(segment) {
  const src = String(segment || '');
  if (!src.includes('|')) return src.trim() ? [src.trim()] : [];
  const stages = [];
  let start = 0;
  let parenDepth = 0;
  let braceDepth = 0;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "'" || ch === '"') {
      const span = readQuotedSpan(src, i);
      i = span.endIdx;
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}' && braceDepth > 0) braceDepth -= 1;

    if (ch === '|' && src[i + 1] !== '|' && src[i - 1] !== '|' && parenDepth === 0 && braceDepth === 0) {
      const part = src.slice(start, i).trim();
      if (part) stages.push(part);
      start = i + 1;
      continue;
    }
  }
  const tail = src.slice(start).trim();
  if (tail) stages.push(tail);
  return stages;
}

function stripOutQuotePsBackticks(token) {
  const src = String(token || '');
  if (!src.includes('`')) return src;
  let out = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '`' && i + 1 < src.length && !/\s/.test(src[i + 1])) {
      out += src[i + 1];
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function tokenizeArgsSafe(text) {
  const src = String(text || '');
  if (!/['"`]/.test(src)) return src.match(/\S+/g) ?? [];
  const tokens = [];
  let cur = '';
  let hasToken = false;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "'" || ch === '"') {
      const span = readQuotedSpan(src, i);
      cur += span.unquoted;
      hasToken = true;
      i = span.endIdx;
      continue;
    }
    if (ch === '`' && i + 1 < src.length && !/\s/.test(src[i + 1])) {
      cur += src[i + 1];
      hasToken = true;
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken || cur) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken || cur) tokens.push(cur);
  return tokens;
}

function stripCommandPrefixes(stageText) {
  let rest = String(stageText || '').trim();
  for (let i = 0; i < 8; i += 1) {
    if (rest.startsWith('&') && !rest.startsWith('&&')) {
      rest = rest.slice(1).trimStart();
      continue;
    }
    if (rest.startsWith('!') && rest.length > 1 && /\s/.test(rest[1])) {
      rest = rest.slice(1).trimStart();
      continue;
    }
    if (rest.startsWith('. ') || rest.startsWith('.\t')) {
      rest = rest.slice(1).trimStart();
      continue;
    }
    const envAssign = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)\s+/.exec(rest);
    if (envAssign) {
      rest = rest.slice(envAssign[0].length).trimStart();
      continue;
    }
    const wrapper = /^(?:env|sudo|doas|command|nice|nohup|time|exec|then|else|do|timeout\s+\S+)\s+/i.exec(rest);
    if (wrapper) {
      rest = rest.slice(wrapper[0].length).trimStart();
      continue;
    }
    break;
  }
  return rest;
}

function parseStageHead(stageText) {
  const cleaned = stripCommandPrefixes(stageText);
  if (!cleaned) return { program: '', rawToken: '', rest: '', cleaned: '' };
  const match = /^("([^"]*)"|'([^']*)'|([^\s]+))(?:\s+([\s\S]*))?$/.exec(cleaned);
  if (!match) return { program: '', rawToken: '', rest: '', cleaned };
  let rawToken = match[2] ?? match[3] ?? match[4] ?? '';
  let rest = String(match[5] || '').trim();
  if (match[4] !== undefined) {
    rawToken = stripOutQuotePsBackticks(rawToken);
    const ltIdx = rawToken.indexOf('<');
    if (ltIdx > 0 && !rawToken.includes('<<')) {
      const redirPart = rawToken.slice(ltIdx);
      rawToken = rawToken.slice(0, ltIdx);
      rest = rest ? `${redirPart} ${rest}` : redirPart;
    }
  }
  const sepIdx = Math.max(rawToken.lastIndexOf('/'), rawToken.lastIndexOf('\\'));
  let base = (sepIdx >= 0 ? rawToken.slice(sepIdx + 1) : rawToken)
    .replace(/\.(?:exe|cmd|bat|ps1|sh)$/i, '')
    .toLowerCase();
  if (
    match[4] !== undefined
    && !rawToken.includes(':')
    && !rawToken.includes('/')
    && rawToken.includes('\\')
    && !rawToken.startsWith('.\\')
    && !rawToken.startsWith('..\\')
  ) {
    const unescaped = rawToken.replace(/\\/g, '');
    if (/^[a-z0-9._-]+$/i.test(unescaped)) {
      const unescapedBase = unescaped.replace(/\.(?:exe|cmd|bat|ps1|sh)$/i, '').toLowerCase();
      if (KNOWN_PROGRAMS.has(unescapedBase) || !KNOWN_PROGRAMS.has(base)) {
        base = unescapedBase;
      }
    }
  }
  return {
    program: base,
    rawToken,
    rest,
    cleaned,
  };
}

function extractQuotedLiteral(rawText) {
  let s = String(rawText || '').trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    const inner = s.slice(1, -1).trim();
    if (!inner) break;
    s = inner;
  }
  if (s.length < 2 || (s[0] !== "'" && s[0] !== '"')) return null;
  const span = readQuotedSpan(s, 0);
  return (span.closed && span.endIdx === s.length - 1) ? span.unquoted : null;
}

function decodePowershellEncodedCommand(rawArg) {
  const compact = String(rawArg ?? '').replace(/\s+/g, '');
  if (!compact || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    return '';
  }
  if (Math.ceil((compact.length * 3) / 4) > MAX_ENCODED_DECODED_BYTES + 3) {
    return '';
  }
  try {
    const buf = Buffer.from(compact, 'base64');
    if (buf.length === 0 || buf.length % 2 !== 0 || buf.length > MAX_ENCODED_DECODED_BYTES) {
      return '';
    }
    const decoded = buf.toString('utf16le');
    if (!decoded.trim() || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFD]/.test(decoded)) {
      return '';
    }
    return stripControlAndBidi(decoded);
  } catch {
    return '';
  }
}

function normalizePsFlag(flag) {
  const lower = String(flag || '').toLowerCase();
  return lower.startsWith('/') ? `-${lower.slice(1)}` : lower;
}

function isPsEncodedFlag(flag) {
  const norm = normalizePsFlag(flag);
  if (!norm.startsWith('-') || !PS_ENCODED_CMD_RE.test(norm)) return false;
  return norm === '-ec' || '-encodedcommand'.startsWith(norm);
}

function isPsCommandFlag(flag) {
  const norm = normalizePsFlag(flag);
  if (!norm.startsWith('-') || !PS_CMD_FLAG_RE.test(norm)) return false;
  return '-command'.startsWith(norm);
}

function isPsFileFlag(flag) {
  const norm = normalizePsFlag(flag);
  if (!norm.startsWith('-') || !PS_FILE_FLAG_RE.test(norm)) return false;
  return '-file'.startsWith(norm);
}

function isPsBoolFlag(norm) {
  if (PS_BOOL_FLAGS.has(norm)) return true;
  return (
    (norm.length >= 4 && '-noprofile'.startsWith(norm))
    || (norm.length >= 5 && '-noninteractive'.startsWith(norm))
    || (norm.length >= 4 && '-nologo'.startsWith(norm))
    || (norm.length >= 4 && '-noexit'.startsWith(norm))
  );
}

function isPsValueFlag(norm) {
  if (PS_VALUE_FLAGS.has(norm)) return true;
  return (
    (norm.length >= 3 && '-executionpolicy'.startsWith(norm))
    || (norm.length >= 2 && '-windowstyle'.startsWith(norm))
    || (norm.length >= 3 && '-workingdirectory'.startsWith(norm))
    || (norm.length >= 3 && '-outputformat'.startsWith(norm))
    || (norm.length >= 3 && '-inputformat'.startsWith(norm))
    || (norm.length >= 5 && '-configurationname'.startsWith(norm))
    || (norm.length >= 3 && '-custompipename'.startsWith(norm))
    || (norm.length >= 3 && '-settingsfile'.startsWith(norm))
    || (norm.length >= 2 && '-version'.startsWith(norm))
  );
}

function extractPowershellInner(rest) {
  const tokens = tokenizeArgsSafe(rest);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const colonOrEq = /^([^:=]+)[:=]([\s\S]*)$/.exec(tok);
    const flagPart = colonOrEq ? colonOrEq[1] : tok;
    const inlineVal = colonOrEq ? colonOrEq[2] : null;
    const normFlag = normalizePsFlag(flagPart);

    if (isPsEncodedFlag(flagPart)) {
      const b64 = inlineVal !== null ? inlineVal : (i + 1 < tokens.length ? tokens[i + 1] : '');
      return { kind: 'encoded', payload: b64 };
    }
    if (isPsCommandFlag(flagPart)) {
      const tailTokens = inlineVal !== null
        ? (inlineVal ? [inlineVal, ...tokens.slice(i + 1)] : tokens.slice(i + 1))
        : tokens.slice(i + 1);
      const inner = tailTokens.join(' ').trim();
      if (!inner || inner === '-') return { kind: 'none' };
      return { kind: 'command', payload: inner };
    }
    if (isPsFileFlag(flagPart)) return { kind: 'file' };
    if (isPsBoolFlag(normFlag)) continue;
    if (isPsValueFlag(normFlag)) {
      if (inlineVal === null) i += 1;
      continue;
    }
    if (tok.startsWith('-')) continue;
    const inner = tokens.slice(i).join(' ').trim();
    return inner ? { kind: 'command', payload: inner } : { kind: 'none' };
  }
  return { kind: 'none' };
}

function extractCmdOrPosixShellInner(program, rest) {
  if (program === 'cmd') {
    const src = String(rest || '');
    let i = 0;
    while (i < src.length) {
      while (i < src.length && /\s/.test(src[i])) i += 1;
      if (i >= src.length) break;
      const ch = src[i];
      if (ch === '"' || ch === "'") {
        i = readQuotedSpan(src, i).endIdx + 1;
        continue;
      }
      const slice = src.slice(i);
      const preFlag = /^\/(?:[dauqs]|t:[^\s/"']{1,2}|[efv]:(?:on|off))(?=$|\s|\/|["'])/i.exec(slice);
      if (preFlag) {
        i += preFlag[0].length;
        continue;
      }
      if (/^\/[ck]/i.test(slice)) {
        const rawTail = src.slice(i + 2).trim();
        if (!rawTail) return '';
        if (rawTail.startsWith('"')) {
          const span = readQuotedSpan(rawTail, 0);
          if (span.closed && span.endIdx === rawTail.length - 1) {
            return span.unquoted.trim();
          }
        }
        return rawTail;
      }
      while (i < src.length && !/\s/.test(src[i]) && src[i] !== '"' && src[i] !== "'") i += 1;
    }
    return '';
  }

  const tokens = tokenizeArgsSafe(rest);
  let hasCFlag = false;
  const valueFlags = new Set(['-o', '+o', '--rcfile', '--init-file']);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = String(tokens[i] ?? '');
    if (tok === '--') {
      return hasCFlag && i + 1 < tokens.length ? String(tokens[i + 1] || '').trim() : '';
    }
    if (valueFlags.has(tok)) {
      if (i + 1 < tokens.length) i += 1;
      continue;
    }
    if (!tok.startsWith('--') && /^-[a-z]*c[a-z]*$/i.test(tok)) {
      hasCFlag = true;
      continue;
    }
    if ((tok.startsWith('-') || tok.startsWith('+')) && tok !== '-' && tok !== '+') {
      continue;
    }
    return hasCFlag ? String(tokens[i] || '').trim() : '';
  }
  return '';
}

function extractIexInner(rest) {
  let body = String(rest || '').trim();
  if (!body) return '';
  if (/^-(?:c|co[a-z]*)(?:[:=]\s*|\s+)/i.test(body)) {
    body = body.replace(/^-(?:c|co[a-z]*)(?:[:=]|\s+)\s*/i, '').trim();
  }
  const lit = extractQuotedLiteral(body);
  return lit !== null ? lit : '';
}

function extractXargsInner(rest) {
  const tokens = tokenizeArgsSafe(rest);
  const valueFlags = new Set([
    '-I', '-J', '-L', '-n', '-P', '-s', '-d', '-E', '-a',
    '--replace', '--max-args', '--max-procs', '--max-lines', '--max-chars', '--delimiter', '--eof', '--arg-file',
  ]);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok) continue;
    if (tok === '--') {
      return tokens.slice(i + 1).map((t) => (/[\s"'`]/.test(t) ? JSON.stringify(t) : t)).join(' ').trim();
    }
    if (valueFlags.has(tok)) {
      i += 1;
      continue;
    }
    if (/^-[IJLnPsdEa]/.test(tok) && tok.length > 2) continue;
    if (tok.startsWith('-')) continue;
    return tokens.slice(i).map((t) => (/[\s"'`]/.test(t) ? JSON.stringify(t) : t)).join(' ').trim();
  }
  return '';
}

function scanDoubleQuotedEmbedded(rawInner, blocks) {
  for (let i = 0; i < rawInner.length; i += 1) {
    const ch = rawInner[i];
    if (ch === '\\' && i + 1 < rawInner.length) {
      i += 1;
      continue;
    }
    if (ch === '`' && i + 1 < rawInner.length && (rawInner[i + 1] === '`' || rawInner[i + 1] === '$' || rawInner[i + 1] === '"')) {
      i += 1;
      continue;
    }
    if (ch === '$' && rawInner[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      while (j < rawInner.length && depth > 0) {
        const c = rawInner[j];
        if (c === "'") {
          j = readQuotedSpan(rawInner, j).endIdx + 1;
          continue;
        }
        if (c === '\\' && j + 1 < rawInner.length) {
          j += 2;
          continue;
        }
        if (c === '`' && j + 1 < rawInner.length && (rawInner[j + 1] === '`' || rawInner[j + 1] === '$' || rawInner[j + 1] === '"')) {
          j += 2;
          continue;
        }
        if (c === '(') depth += 1;
        else if (c === ')') depth -= 1;
        j += 1;
      }
      if (depth === 0) {
        const inner = rawInner.slice(i + 2, j - 1).trim();
        if (inner) blocks.push(inner);
        i = j - 1;
        continue;
      }
    }
    if (ch === '`') {
      let j = i + 1;
      let foundClose = false;
      while (j < rawInner.length) {
        const c = rawInner[j];
        if (c === '\\' && j + 1 < rawInner.length) {
          j += 2;
          continue;
        }
        if (c === '`' && rawInner[j + 1] === '`') {
          j += 2;
          continue;
        }
        if (c === '`') {
          foundClose = true;
          break;
        }
        j += 1;
      }
      if (foundClose) {
        const inner = rawInner.slice(i + 1, j);
        if (/\s/.test(inner) && inner.trim()) blocks.push(inner.trim());
        i = j;
      }
    }
  }
}

function extractEmbeddedBlocks(stageText) {
  const src = String(stageText || '');
  const blocks = [];
  const stack = [];
  let prevNonSpace = '';

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "'" || ch === '"') {
      const span = readQuotedSpan(src, i);
      if (ch === '"') {
        const bodyEnd = span.closed ? span.endIdx : src.length;
        scanDoubleQuotedEmbedded(src.slice(i + 1, bodyEnd), blocks);
      }
      i = span.endIdx;
      prevNonSpace = ch;
      continue;
    }
    if (ch === '\\' && i + 1 < src.length && (src[i + 1] === '$' || src[i + 1] === '`')) {
      prevNonSpace = src[i + 1];
      i += 1;
      continue;
    }
    if (ch === '`' && i + 1 < src.length && (src[i + 1] === '`' || src[i + 1] === '$')) {
      prevNonSpace = src[i + 1];
      i += 1;
      continue;
    }
    if (ch === '`') {
      let j = i + 1;
      let foundClose = false;
      while (j < src.length) {
        const c = src[j];
        if (c === '\\' && j + 1 < src.length && (src[j + 1] === '$' || src[j + 1] === '`')) {
          j += 2;
          continue;
        }
        if (c === '`' && src[j + 1] === '`') {
          j += 2;
          continue;
        }
        if (c === "'" || c === '"') {
          j = readQuotedSpan(src, j).endIdx + 1;
          continue;
        }
        if (c === '`') {
          foundClose = true;
          break;
        }
        j += 1;
      }
      if (foundClose) {
        const inner = src.slice(i + 1, j);
        if (/\s/.test(inner) && inner.trim()) blocks.push(inner.trim());
        i = j;
        prevNonSpace = '`';
        continue;
      }
    }
    if (ch === '$' && src[i + 1] === '(') {
      stack.push({ type: 'subexpr', start: i + 2, isSubshell: false });
      prevNonSpace = '(';
      i += 1;
      continue;
    }
    if (ch === '(') {
      const isSubshell = prevNonSpace === '' || /[;&|(]/.test(prevNonSpace);
      stack.push({ type: 'paren', start: i + 1, isSubshell });
      prevNonSpace = '(';
      continue;
    }
    if (ch === '{') {
      stack.push({ type: 'brace', start: i + 1, isSubshell: false });
      prevNonSpace = '{';
      continue;
    }
    if (ch === ')' && stack.length > 0) {
      const top = stack.pop();
      if (top.type === 'subexpr' || (top.type === 'paren' && top.isSubshell)) {
        const inner = src.slice(top.start, i).trim();
        if (inner) blocks.push(inner);
      }
      prevNonSpace = ')';
      continue;
    }
    if (ch === '}' && stack.length > 0) {
      const top = stack.pop();
      if (top.type === 'brace') {
        const inner = src.slice(top.start, i).trim();
        if (inner) blocks.push(inner);
      }
      prevNonSpace = '}';
      continue;
    }
    if (!/\s/.test(ch)) prevNonSpace = ch;
  }
  return blocks;
}

function expandCommandText(rawCmd, { depth, inPowershell, inCmd, commands }) {
  const cleaned = stripStopParsingToken(rawCmd);
  if (!cleaned) return;

  const segments = splitSegmentsRespectQuotes(cleaned);
  for (const seg of segments) {
    const stages = splitPipelineRespectQuotes(seg);
    const heads = stages.map(parseStageHead);
    const pipelinePrograms = heads.map((head) => head.program);

    for (let idx = 0; idx < stages.length; idx += 1) {
      const stageRaw = stages[idx];
      const { program, rest } = heads[idx];
      if (!program) continue;

      if (
        (program === 'iex' || program === 'invoke-expression')
        && !rest
        && idx > 0
        && depth < MAX_RECURSION_DEPTH
      ) {
        const prevHead = heads[idx - 1];
        let prevLit = extractQuotedLiteral(stages[idx - 1]);
        if (prevLit === null && SQL_PRINT_ONLY_PROGRAMS.has(prevHead.program)) {
          prevLit = extractQuotedLiteral(prevHead.rest);
        }
        if (prevLit !== null) {
          expandCommandText(prevLit, { depth: depth + 1, inPowershell: true, inCmd, commands });
          continue;
        }
      }

      if (program === 'powershell' || program === 'pwsh') {
        const inner = extractPowershellInner(rest);
        if (inner.kind === 'encoded') {
          const decoded = decodePowershellEncodedCommand(inner.payload);
          if (decoded && depth < MAX_RECURSION_DEPTH) {
            expandCommandText(decoded, { depth: depth + 1, inPowershell: true, inCmd, commands });
          }
          continue;
        }
        if (inner.kind === 'command' && depth < MAX_RECURSION_DEPTH) {
          expandCommandText(inner.payload, { depth: depth + 1, inPowershell: true, inCmd, commands });
          continue;
        }
        if (inner.kind === 'file') continue;
      }

      if (program === 'cmd' || program === 'bash' || program === 'sh' || program === 'zsh' || program === 'dash') {
        const inner = extractCmdOrPosixShellInner(program, rest);
        if (inner && depth < MAX_RECURSION_DEPTH) {
          expandCommandText(inner, {
            depth: depth + 1,
            inPowershell,
            inCmd: program === 'cmd' ? true : inCmd,
            commands,
          });
          continue;
        }
      }

      if ((program === 'iex' || program === 'invoke-expression') && depth < MAX_RECURSION_DEPTH) {
        const inner = extractIexInner(rest);
        if (inner) {
          expandCommandText(inner, { depth: depth + 1, inPowershell: true, inCmd, commands });
          continue;
        }
      }

      if (program === 'xargs' && depth < MAX_RECURSION_DEPTH) {
        const inner = extractXargsInner(rest);
        if (inner) {
          expandCommandText(inner, { depth: depth + 1, inPowershell, inCmd, commands });
          continue;
        }
      }

      const args = tokenizeArgsSafe(rest);
      const canonicalProgram = ALIAS_MAP[program] || program;
      commands.push({
        text: stageRaw,
        program,
        canonicalProgram,
        args,
        git: program === 'git' ? parseGitSubcommand(args) : null,
        rawRest: rest,
        pipelinePrograms,
        inPowershell: Boolean(inPowershell),
        inCmd: Boolean(inCmd),
      });

      if (depth < MAX_RECURSION_DEPTH && /[({`]/.test(stageRaw)) {
        const blocks = extractEmbeddedBlocks(stageRaw);
        for (const blk of blocks) {
          expandCommandText(blk, {
            depth: depth + 1,
            inPowershell: Boolean(inPowershell || blk.includes('$')),
            inCmd,
            commands,
          });
        }
      }
    }
  }
}

function normalizeCommand(rawCmd) {
  const bounded = stripControlAndBidi(String(rawCmd || '')).slice(0, MAX_COMMAND_CHARS);
  const commands = [];
  const line = bounded.trim();
  // 无管道、转义、包装器或引号的简单命令只分词一次。仍交给原有全部分类规则。
  const plain = /^([a-zA-Z][a-zA-Z0-9_-]*)(?: +([a-zA-Z0-9_./*-][a-zA-Z0-9_./* -]*))?$/.exec(line);
  if (plain && !/^(?:env|sudo|doas|command|nice|nohup|time|exec|then|else|do|timeout|powershell|pwsh|cmd|bash|sh|zsh|dash|iex|invoke-expression|xargs)$/i.test(plain[1])) {
    const program = plain[1].toLowerCase();
    const rawRest = plain[2] || '';
    const args = rawRest ? rawRest.split(/ +/) : [];
    return [{ text: line, program, canonicalProgram: ALIAS_MAP[program] || program,
      args, git: program === 'git' ? parseGitSubcommand(args) : null, rawRest,
      pipelinePrograms: [program], inPowershell: false, inCmd: false }];
  }
  if (line) {
    expandCommandText(bounded, { depth: 0, inPowershell: false, inCmd: false, commands });
  }
  return commands;
}

// ============================================================================
// Git 子命令解析与规则（共用基础，供 dangerous_git、recursive_delete 与 git commit 共享）
// ============================================================================

function parseGitSubcommand(args) {
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (!tok) continue;
    if (tok === '--') return { subCmd: '', subArgs: [] };
    if (GIT_GLOBAL_VALUE_FLAGS.has(tok)) {
      i += 1;
      continue;
    }
    if (tok.startsWith('-C') || tok.startsWith('-c')) continue;
    if (/^--(?:git-dir|work-tree|namespace|super-prefix|config-env|exec-path)=/i.test(tok)) continue;
    if (tok.startsWith('-')) continue;
    return { subCmd: tok.toLowerCase(), subArgs: args.slice(i + 1) };
  }
  return { subCmd: '', subArgs: [] };
}

function collectFlagsBeforeDoubleDash(subArgs, valueFlags) {
  const flags = [];
  for (let i = 0; i < subArgs.length; i += 1) {
    const tok = subArgs[i];
    if (!tok) continue;
    if (tok === '--') break;
    if (valueFlags && valueFlags.has(tok)) {
      i += 1;
      continue;
    }
    if (tok.startsWith('-') && tok !== '-') {
      flags.push(tok);
    }
  }
  return flags;
}

function collectGitPositionals(subArgs, valueFlags) {
  const preDash = [];
  const postDash = [];
  let afterDash = false;
  for (let i = 0; i < subArgs.length; i += 1) {
    const tok = subArgs[i];
    if (!tok) continue;
    if (!afterDash && tok === '--') {
      afterDash = true;
      continue;
    }
    if (afterDash) {
      postDash.push(tok);
      continue;
    }
    if (valueFlags && valueFlags.has(tok)) {
      i += 1;
      continue;
    }
    if (tok.startsWith('--') && tok.includes('=')) continue;
    if (tok.startsWith('-') && tok !== '-') continue;
    preDash.push(tok);
  }
  return { preDash, postDash, hasDoubleDash: afterDash };
}

function isDotWorktreeTarget(tok) {
  const clean = String(tok || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return clean === '.' || clean === ':/';
}

function isGitCleanRecursiveForce(cmd) {
  if (cmd.program !== 'git') return false;
  const { subCmd, subArgs } = cmd.git;
  if (subCmd !== 'clean') return false;

  const flags = collectFlagsBeforeDoubleDash(subArgs, GIT_CLEAN_VALUE_FLAGS);
  if (hasHelpFlag(flags)) return false;

  const shortFlags = flags.filter(
    (f) => !f.startsWith('--') && !(f.startsWith('-e') && f.length > 2) && /^-[a-zA-Z]+$/.test(f),
  );
  const hasDryRun = flags.some((f) => {
    const l = f.toLowerCase();
    return l === '--dry-run' || l === '--whatif';
  }) || shortFlags.some((f) => f.toLowerCase().includes('n'));
  if (hasDryRun) return false;

  const hasForce = flags.some((f) => {
    const l = f.toLowerCase();
    return l === '--force' || l.startsWith('--force=');
  }) || shortFlags.some((f) => f.toLowerCase().includes('f'));
  const hasDirectory = shortFlags.some((f) => f.toLowerCase().includes('d'));
  return hasForce && hasDirectory;
}

// ============================================================================
// 类别 1：递归强删目录/文件树 (recursive_delete)
// ============================================================================

function parsePsBoolInline(inlineVal) {
  if (inlineVal === null) return true;
  const clean = String(inlineVal).trim().toLowerCase();
  return clean !== '$false' && clean !== 'false' && clean !== '0';
}

function parsePowershellRemoveFlags(args) {
  let recursive = false;
  let force = false;
  let whatIf = false;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (!tok) continue;
    if (tok === '--') break;
    const colonOrEq = /^([^:=]+)[:=]([\s\S]*)$/.exec(tok);
    const flagPart = colonOrEq ? colonOrEq[1] : tok;
    const inlineVal = colonOrEq ? colonOrEq[2] : null;
    if (!flagPart.startsWith('-')) continue;
    if (PS_RECURSE_FLAG_RE.test(flagPart)) {
      if (parsePsBoolInline(inlineVal)) recursive = true;
      continue;
    }
    if (PS_FORCE_FLAG_RE.test(flagPart)) {
      if (parsePsBoolInline(inlineVal)) force = true;
      continue;
    }
    if (PS_WHATIF_FLAG_RE.test(flagPart)) {
      if (parsePsBoolInline(inlineVal)) whatIf = true;
      continue;
    }
    if ((PS_PATH_FLAG_RE.test(flagPart) || PS_LITERAL_PATH_FLAG_RE.test(flagPart) || PS_RM_VALUE_FLAG_RE.test(flagPart)) && inlineVal === null) {
      i += 1;
    }
  }
  return { recursive, force, whatIf };
}

function parseCmdDeleteFlags(args) {
  let hasSlashS = false;
  let hasSlashQ = false;
  let hasSlashF = false;
  for (const tok of args) {
    if (!tok) continue;
    if (/^(?:\/[sqfp])+$/i.test(tok)) {
      if (/\/s/i.test(tok)) hasSlashS = true;
      if (/\/q/i.test(tok)) hasSlashQ = true;
      if (/\/f/i.test(tok)) hasSlashF = true;
    }
  }
  return { hasSlashS, hasSlashQ, hasSlashF };
}

function parseUnixRmFlags(args) {
  let recursive = false;
  let force = false;
  for (const tok of args) {
    if (tok === '--') break;
    if (!tok.startsWith('-') || tok === '-') continue;
    const lower = tok.toLowerCase();
    if (lower === '--recursive') {
      recursive = true;
    } else if (lower === '--force') {
      force = true;
    } else if (!lower.startsWith('--') && /^-[a-zA-Z]+$/.test(tok)) {
      if (/[rR]/.test(tok)) recursive = true;
      if (/f/.test(tok) && !/^-fo/i.test(tok)) force = true;
    }
  }
  return { recursive, force };
}

function checkRecursiveDeleteRule(cmd) {
  const { program, canonicalProgram, args } = cmd;

  if (program === 'rm') {
    const unix = parseUnixRmFlags(args);
    const ps = parsePowershellRemoveFlags(args);
    if (!ps.whatIf && ((unix.recursive && unix.force) || (ps.recursive && ps.force))) {
      return {
        category: 'recursive_delete',
        ruleId: 'tiangong_danger_recursive_delete',
        summary: '递归强删目录/文件树 (rm)',
      };
    }
    return null;
  }

  if (canonicalProgram === 'remove-item') {
    const ps = parsePowershellRemoveFlags(args);
    if (!ps.whatIf && ps.recursive && ps.force) {
      return {
        category: 'recursive_delete',
        ruleId: 'tiangong_danger_recursive_delete',
        summary: `递归强删目录/文件树 (${program})`,
      };
    }
    return null;
  }

  if (program === 'rmdir' || program === 'rd') {
    const cmdFlags = parseCmdDeleteFlags(args);
    const ps = parsePowershellRemoveFlags(args);
    if ((cmdFlags.hasSlashS && cmdFlags.hasSlashQ) || (!ps.whatIf && ps.recursive && ps.force)) {
      return {
        category: 'recursive_delete',
        ruleId: 'tiangong_danger_recursive_delete',
        summary: `递归强删目录 (${program})`,
      };
    }
    return null;
  }

  if (program === 'del' || program === 'erase') {
    const cmdFlags = parseCmdDeleteFlags(args);
    const ps = parsePowershellRemoveFlags(args);
    if (
      (cmdFlags.hasSlashS && (cmdFlags.hasSlashF || cmdFlags.hasSlashQ))
      || (!ps.whatIf && ps.recursive && ps.force)
    ) {
      return {
        category: 'recursive_delete',
        ruleId: 'tiangong_danger_recursive_delete',
        summary: `递归强删文件树 (${program})`,
      };
    }
    return null;
  }

  if (isGitCleanRecursiveForce(cmd)) {
    return {
      category: 'recursive_delete',
      ruleId: 'tiangong_danger_recursive_delete',
      summary: 'git clean 强制清理未跟踪目录与文件',
    };
  }

  return null;
}

// ============================================================================
// 类别 2：明文读取凭据/私钥文件 (secret_read)
// ============================================================================

function unwrapPathToken(raw) {
  let s = String(raw ?? '').trim();
  if (s.length >= 2 && ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"')))) {
    s = s.slice(1, -1).trim();
  }
  return s.replace(/^\d*<+/, '').trim();
}

function isSensitiveSecretPath(rawPath) {
  const cleaned = unwrapPathToken(stripControlAndBidi(rawPath)).replace(/\\/g, '/').replace(/\/+$/, '');
  if (!cleaned) return false;
  const lower = cleaned.toLowerCase();
  const base = lower.includes('/') ? lower.slice(lower.lastIndexOf('/') + 1) : lower;
  if (!base) return false;

  if (SEC_EXEMPT_SUFFIX_RE.test(base)) return false;
  if (SEC_EXEMPT_ENV_SEGMENT_RE.test(base)) return false;
  if (base.endsWith('.pub')) return false;

  if (base === '.env' || base.startsWith('.env.') || base === '.env*') return true;
  if (SEC_EXACT_BASENAMES.has(base)) return true;
  if (base.endsWith('.pem') || base.endsWith('.p12') || base.endsWith('.pfx')) return true;
  if (/(?:^|\/)\.aws\/credentials$/.test(lower)) return true;
  if (/(?:^|\/)\.ssh\/id_[^/]+$/.test(lower)) return true;

  return false;
}

function splitCommaPathTargets(items) {
  const out = [];
  for (const item of items) {
    const clean = unwrapPathToken(item);
    if (!clean) continue;
    if (clean.includes(',')) {
      for (const part of clean.split(',')) {
        const sub = unwrapPathToken(part);
        if (sub) out.push(sub);
      }
    } else {
      out.push(clean);
    }
  }
  return out;
}

function parseGrepTargetFiles(args) {
  const files = [];
  let hasExplicitPattern = false;
  let seenPatternPositional = false;
  let afterDoubleDash = false;
  const valueFlags = new Set([
    '-m', '--max-count', '-A', '--after-context', '-B', '--before-context', '-C', '--context',
    '-d', '--directories', '-D', '--devices', '--include', '--exclude', '--exclude-from',
    '--exclude-dir', '--label', '--color', '--colour', '--binary-files',
  ]);

  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (!tok) continue;
    if (!afterDoubleDash && tok === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith('-') && tok !== '-') {
      if (tok === '-e' || tok === '--regexp') {
        hasExplicitPattern = true;
        i += 1;
        continue;
      }
      if (/^(?:-e|--regexp=)/.test(tok)) {
        hasExplicitPattern = true;
        continue;
      }
      if (tok === '-f' || tok === '--file') {
        hasExplicitPattern = true;
        if (i + 1 < args.length) {
          files.push(args[i + 1]);
          i += 1;
        }
        continue;
      }
      if (/^--file=([\s\S]+)$/.test(tok)) {
        hasExplicitPattern = true;
        files.push(tok.slice('--file='.length));
        continue;
      }
      if (valueFlags.has(tok)) {
        i += 1;
        continue;
      }
      continue;
    }

    if (!hasExplicitPattern && !seenPatternPositional) {
      seenPatternPositional = true;
      continue;
    }
    files.push(tok);
  }
  return files;
}

function collectInputRedirectionTargets(args) {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (!tok) continue;
    if (/^\d*<$/.test(tok)) {
      if (i + 1 < args.length) {
        out.push(args[i + 1]);
        i += 1;
      }
      continue;
    }
    const inline = /^\d*<([^\s<][^]*)$/.exec(tok);
    if (inline && !inline[1].startsWith('&')) {
      out.push(inline[1]);
    }
  }
  return out;
}

function parseCommandSecretReadTargets(cmd) {
  const { canonicalProgram, program, inPowershell, args } = cmd;
  const targets = [...collectInputRedirectionTargets(args)];

  if (canonicalProgram === 'get-content') {
    const rawTargets = [];
    const psValueFlagRe = (program === 'cat' && !inPowershell) ? PS_GC_FULL_VALUE_FLAG_RE : PS_GC_VALUE_FLAG_RE;
    for (let i = 0; i < args.length; i += 1) {
      const tok = args[i];
      if (!tok || /^\d*<(?:\S|$)/.test(tok)) continue;
      const colonOrEq = /^([^:=]+)[:=]([\s\S]*)$/.exec(tok);
      const flagPart = colonOrEq ? colonOrEq[1] : tok;
      const inlineVal = colonOrEq ? colonOrEq[2] : null;
      if (flagPart.startsWith('-') && flagPart !== '-') {
        if (PS_PATH_FLAG_RE.test(flagPart) || PS_LITERAL_PATH_FLAG_RE.test(flagPart)) {
          if (inlineVal !== null) {
            if (inlineVal) rawTargets.push(inlineVal);
          } else if (i + 1 < args.length) {
            rawTargets.push(args[i + 1]);
            i += 1;
          }
          continue;
        }
        if (psValueFlagRe.test(flagPart) && inlineVal === null) i += 1;
        continue;
      }
      rawTargets.push(tok);
    }
    return [...targets, ...splitCommaPathTargets(rawTargets)];
  }

  if (program === 'grep') {
    return [...targets, ...parseGrepTargetFiles(args)];
  }

  let afterDoubleDash = false;
  const skipValueFlags = new Set(['-n', '-c', '-w', '--lines', '--bytes', '--wrap', '-p', '-P', '-x', '-b', '-h', '-j', '-t', '-T']);
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (!tok || /^\d*<(?:\S|$)/.test(tok)) continue;
    if (!afterDoubleDash && tok === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith('-') && tok !== '-') {
      if (skipValueFlags.has(tok) && i + 1 < args.length) {
        i += 1;
      }
      continue;
    }
    targets.push(tok);
  }
  return targets;
}

function checkCommandSecretReadRule(cmd) {
  if (!SEC_READ_PROGRAMS.has(cmd.canonicalProgram)) return null;
  const targets = parseCommandSecretReadTargets(cmd);
  for (const target of targets) {
    if (isSensitiveSecretPath(target)) {
      return {
        category: 'secret_read',
        ruleId: 'tiangong_danger_secret_read',
        summary: `${cmd.program} 尝试明文读取敏感凭据/私钥文件`,
      };
    }
  }
  return null;
}

// ============================================================================
// 类别 3：破坏性 SQL (destructive_sql)
// ============================================================================

function stripSqlComments(sql) {
  const src = String(sql || '');
  let out = '';
  let quote = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === quote && src[i + 1] === quote) {
        out += ch + ch;
        i += 1;
        continue;
      }
      if (ch === '\\' && quote === "'" && i + 1 < src.length) {
        out += ch + src[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      out += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '-' && src[i + 1] === '-') {
      i += 2;
      while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i += 1;
      out += ' ';
      if (i < src.length) out += src[i];
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const closeIdx = src.indexOf('*/', i + 2);
      if (closeIdx !== -1) {
        out += ' ';
        i = closeIdx + 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function maskSqlSingleQuotedLiterals(sql) {
  const src = String(sql || '');
  let out = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inSingle) {
      if (ch === "'" && src[i + 1] === "'") {
        i += 1;
        continue;
      }
      if (ch === '\\' && i + 1 < src.length) {
        i += 1;
        continue;
      }
      if (ch === "'") {
        inSingle = false;
        out += "'";
      }
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === '"' && src[i + 1] === '"') {
        out += '"';
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += "'";
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    }
    out += ch;
  }
  return out;
}

function splitSqlStatements(text) {
  const src = String(text || '');
  const stmts = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === quote && src[i + 1] === quote) {
        cur += ch + ch;
        i += 1;
        continue;
      }
      if (ch === '\\' && quote === "'" && i + 1 < src.length) {
        cur += ch + src[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ';') {
      if (cur.trim()) stmts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) stmts.push(cur.trim());
  return stmts;
}

function unwrapBalancedParens(expr) {
  let s = String(expr || '').trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let wrapsAll = true;
    for (let i = 0; i < s.length; i += 1) {
      if (s[i] === '(') depth += 1;
      else if (s[i] === ')') {
        depth -= 1;
        if (depth === 0 && i < s.length - 1) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (!wrapsAll || depth !== 0) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function isTautologicalWhereTail(tailText) {
  const whereMatch = /\bWHERE\b([\s\S]*)$/i.exec(tailText);
  if (!whereMatch) return true;
  let cond = String(whereMatch[1] || '')
    .replace(/\b(?:RETURNING|ORDER\s+BY|LIMIT)\b[\s\S]*$/i, '')
    .replace(/;+\s*$/, '')
    .trim();
  cond = unwrapBalancedParens(cond);
  if (!cond) return true;
  return /^(?:1\s*=\s*1|true)(?:\s+OR\s+(?:1\s*=\s*1|true))*$/i.test(cond);
}

const SQL_IDENT_SRC = '(?:\\[[^\\]\\r\\n]+\\]|`[^`\\r\\n]+`|"[^"\\r\\n]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\\s*\\.\\s*(?:\\[[^\\]\\r\\n]+\\]|`[^`\\r\\n]+`|"[^"\\r\\n]+"|[A-Za-z_][A-Za-z0-9_$]*)){0,2}';
const BARE_TRUNCATE_STMT_RE = new RegExp(
  `^\\s*TRUNCATE\\s+(?:ONLY\\s+)?${SQL_IDENT_SRC}(?:\\s*,\\s*${SQL_IDENT_SRC})*(?:\\s+(?:RESTART|CONTINUE)\\s+IDENTITY)?(?:\\s+(?:CASCADE|RESTRICT))?\\s*$`,
  'i',
);

function detectDestructiveSqlOperation(sqlText, { program = '', maskStringLiterals = true, allowBareTruncate = true } = {}) {
  const raw = stripControlAndBidi(String(sqlText || ''));
  if (!raw || !/\b(?:drop|truncate|delete)\b/i.test(raw)) return '';
  const commentFree = stripSqlComments(raw);
  const prepared = maskStringLiterals ? maskSqlSingleQuotedLiterals(commentFree) : commentFree;
  const stmts = splitSqlStatements(prepared);

  for (const stmt of stmts) {
    if (/\bDROP\s+(?:TEMPORARY\s+)?(?:TABLE|DATABASE|SCHEMA)\b/i.test(stmt)) {
      return 'DROP TABLE / DATABASE / SCHEMA';
    }
    if (
      /\bTRUNCATE\s+TABLE\b/i.test(stmt)
      || (allowBareTruncate && program !== 'truncate' && BARE_TRUNCATE_STMT_RE.test(stmt))
    ) {
      return 'TRUNCATE';
    }
    const delMatch = /\bDELETE\s+(?:(?:LOW_PRIORITY|QUICK|IGNORE)\s+)*FROM\s+(?:\[[^\]\r\n]+\]|`[^`\r\n]+`|"[^"\r\n]+"|[A-Za-z_][A-Za-z0-9_$.]*)(?:\s*\.\s*(?:\[[^\]\r\n]+\]|`[^`\r\n]+`|"[^"\r\n]+"|[A-Za-z_][A-Za-z0-9_$]*)){0,2}([\s\S]*)$/i.exec(stmt);
    if (delMatch && isTautologicalWhereTail(delMatch[1] || '')) {
      return 'DELETE FROM 无有效 WHERE 条件';
    }
  }
  return '';
}

function hasInlineScriptFlag(program, args) {
  for (const tok of args) {
    if (!tok || tok === '--') break;
    if (program === 'node') {
      if (/^(?:-e|--eval(?:=[\s\S]*)?)$/i.test(tok)) return true;
    } else if (tok === '-c' || /^-c[\s\S]+/.test(tok)) {
      return true;
    }
  }
  return false;
}

function extractInlineQuotedStrings(scriptText) {
  const src = String(scriptText || '');
  const out = [];
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch !== "'" && ch !== '"' && ch !== '`') continue;
    let body = '';
    let j = i + 1;
    while (j < src.length) {
      const c = src[j];
      if (c === '\\' && j + 1 < src.length) {
        body += src[j + 1];
        j += 2;
        continue;
      }
      if (c === ch) {
        if (/\b(?:drop|truncate|delete)\b/i.test(body)) {
          out.push(body);
        }
        break;
      }
      body += c;
      j += 1;
    }
    i = j;
  }
  return out;
}

function collectCommandSqlChunks(cmd) {
  const chunks = [];
  for (const tok of cmd.args || []) {
    if (/\s/.test(tok) && /\b(?:drop|truncate|delete)\b/i.test(tok)) {
      chunks.push(tok);
    }
  }
  if (chunks.length === 0) {
    chunks.push((cmd.args || []).join(' ') || cmd.text);
  }
  return chunks;
}

function checkCommandSqlRule(cmd) {
  if (SQL_NON_EXEC_PROGRAMS.has(cmd.program)) return null;
  if (!/\b(?:drop|truncate|delete)\b/i.test(cmd.text)) return null;
  const hasSqlClientInPipe = Array.isArray(cmd.pipelinePrograms)
    && cmd.pipelinePrograms.some((p) => SQL_CLIENT_PROGRAMS.has(p));
  if (SQL_PRINT_ONLY_PROGRAMS.has(cmd.program) && !hasSqlClientInPipe) {
    return null;
  }

  const isNodeOrPython = cmd.program === 'node' || /^python(?:\d(?:\.\d+)?)?$|^py$/.test(cmd.program);
  const hasInlineFlag = isNodeOrPython && hasInlineScriptFlag(cmd.program, cmd.args || []);
  const isSqlContext = SQL_CLIENT_PROGRAMS.has(cmd.program)
    || hasSqlClientInPipe
    || (cmd.args || []).some((a) => SQL_CLIENT_PROGRAMS.has(String(a).toLowerCase()));

  if (isNodeOrPython && !hasInlineFlag && !isSqlContext) {
    return null;
  }

  const chunks = collectCommandSqlChunks(cmd);
  if (hasInlineFlag) {
    const extractedLiterals = [];
    for (const chunk of chunks) {
      extractedLiterals.push(...extractInlineQuotedStrings(chunk));
    }
    for (const lit of extractedLiterals) {
      const op = detectDestructiveSqlOperation(lit, {
        program: cmd.program,
        maskStringLiterals: true,
        allowBareTruncate: isSqlContext,
      });
      if (op) {
        return {
          category: 'destructive_sql',
          ruleId: 'tiangong_danger_destructive_sql',
          summary: `破坏性 SQL 操作 (${op})`,
        };
      }
    }
    if (extractedLiterals.length > 0) return null;
  }

  for (const chunk of chunks) {
    const op = detectDestructiveSqlOperation(chunk, {
      program: cmd.program,
      maskStringLiterals: !hasInlineFlag,
      allowBareTruncate: isSqlContext,
    });
    if (op) {
      return {
        category: 'destructive_sql',
        ruleId: 'tiangong_danger_destructive_sql',
        summary: `破坏性 SQL 操作 (${op})`,
      };
    }
  }
  return null;
}

// ============================================================================
// 类别 4：危险 Git 历史改写 (dangerous_git) & git commit 门禁
// ============================================================================

function hasHelpFlag(flags) {
  return flags.some((f) => f === '--help' || f === '-h');
}

function checkDangerousGitRule(cmd) {
  if (cmd.program === 'git-filter-repo') {
    const flags = collectFlagsBeforeDoubleDash(cmd.args, null);
    if (hasHelpFlag(flags)) return null;
    return {
      category: 'dangerous_git',
      ruleId: 'tiangong_danger_git_history',
      summary: 'git-filter-repo 重写 Git 历史',
    };
  }
  if (cmd.program !== 'git') return null;
  const { subCmd, subArgs } = cmd.git;
  if (!subCmd) return null;

  if (subCmd === 'reset') {
    const flags = collectFlagsBeforeDoubleDash(subArgs, null);
    if (hasHelpFlag(flags)) return null;
    if (flags.some((f) => f === '--hard')) {
      return {
        category: 'dangerous_git',
        ruleId: 'tiangong_danger_git_history',
        summary: 'git reset --hard 永久丢弃未提交改动',
      };
    }
    return null;
  }

  if (subCmd === 'push') {
    const flags = collectFlagsBeforeDoubleDash(subArgs, GIT_PUSH_VALUE_FLAGS);
    if (hasHelpFlag(flags)) return null;
    const hasForce = flags.some((f) => {
      const lower = f.toLowerCase();
      return lower === '--force' || (!lower.startsWith('--') && /^-[a-z]*f[a-z]*$/.test(lower));
    });
    if (hasForce) {
      return {
        category: 'dangerous_git',
        ruleId: 'tiangong_danger_git_history',
        summary: 'git push --force / -f 强制覆盖远端历史',
      };
    }
    return null;
  }

  if (subCmd === 'checkout') {
    const flags = collectFlagsBeforeDoubleDash(subArgs, GIT_CHECKOUT_VALUE_FLAGS);
    if (hasHelpFlag(flags)) return null;
    const { preDash, postDash } = collectGitPositionals(subArgs, GIT_CHECKOUT_VALUE_FLAGS);
    if ([...preDash, ...postDash].some(isDotWorktreeTarget)) {
      return {
        category: 'dangerous_git',
        ruleId: 'tiangong_danger_git_history',
        summary: 'git checkout . 丢弃全部工作区修改',
      };
    }
    return null;
  }

  if (subCmd === 'restore') {
    const flags = collectFlagsBeforeDoubleDash(subArgs, GIT_RESTORE_VALUE_FLAGS);
    if (hasHelpFlag(flags)) return null;
    const hasStaged = flags.some((f) => f === '--staged' || (!f.startsWith('--') && /^-[a-zA-Z]*S[a-zA-Z]*$/.test(f)));
    const hasWorktree = flags.some((f) => f === '--worktree' || (!f.startsWith('--') && /^-[a-zA-Z]*W[a-zA-Z]*$/.test(f)));
    if (hasStaged && !hasWorktree) return null;
    const { preDash, postDash } = collectGitPositionals(subArgs, GIT_RESTORE_VALUE_FLAGS);
    if ([...preDash, ...postDash].some(isDotWorktreeTarget)) {
      return {
        category: 'dangerous_git',
        ruleId: 'tiangong_danger_git_history',
        summary: 'git restore . 丢弃全部工作区修改',
      };
    }
    return null;
  }

  if (subCmd === 'branch') {
    const flags = collectFlagsBeforeDoubleDash(subArgs, GIT_BRANCH_VALUE_FLAGS);
    if (hasHelpFlag(flags)) return null;
    const hasDelete = flags.some((f) => f.toLowerCase() === '--delete' || (!f.startsWith('--') && /^-[a-zA-Z]*d[a-zA-Z]*$/.test(f)));
    const hasForce = flags.some((f) => f.toLowerCase() === '--force' || (!f.startsWith('--') && /^-[a-zA-Z]*f[a-zA-Z]*$/.test(f)));
    const hasForceDelete = flags.some((f) => !f.startsWith('--') && /^-[a-zA-Z]*D[a-zA-Z]*$/.test(f)) || (hasDelete && hasForce);
    if (hasForceDelete) {
      return {
        category: 'dangerous_git',
        ruleId: 'tiangong_danger_git_history',
        summary: 'git branch -D 强制删除分支',
      };
    }
    return null;
  }

  if (subCmd === 'filter-branch' || subCmd === 'filter-repo') {
    const flags = collectFlagsBeforeDoubleDash(subArgs, null);
    if (hasHelpFlag(flags)) return null;
    return {
      category: 'dangerous_git',
      ruleId: 'tiangong_danger_git_history',
      summary: `git ${subCmd} 重写仓库历史`,
    };
  }

  return null;
}

function isCommandStageGitCommit(cmd) {
  if (cmd.program !== 'git') return false;
  const { subCmd, subArgs } = cmd.git;
  if (subCmd !== 'commit') return false;
  let dryRun = false;
  for (let i = 0; i < subArgs.length; i += 1) {
    const tok = subArgs[i];
    if (!tok) continue;
    if (tok === '--') break;
    if (GIT_COMMIT_VALUE_FLAGS.has(tok) || (!tok.startsWith('--') && /^-[a-zA-Z]*[mFcCt]$/.test(tok))) {
      i += 1;
      continue;
    }
    if (tok.startsWith('-') && tok !== '-') {
      // 含反向开关的组合不能靠第一个 --dry-run 断定无副作用。
      if (/^--no-(?:dry-run|short|porcelain)$/.test(tok)) return true;
      if (GIT_COMMIT_NON_EXEC_FLAGS.has(tok)) dryRun = true;
    }
  }
  return !dryRun;
}

// ============================================================================
// 公开分类函数、纯评估器与 Hook 挂载器
// ============================================================================

/**
 * 识别高危工具调用（4 类：递归强删、明文读凭据、破坏性 SQL、危险 Git 历史改写）。
 * 未命中返回 `null`。
 * @param {object} exec
 * @returns {{ category: string, ruleId: string, summary: string, snippet: string } | null}
 */
export function classifyDangerousToolCall(exec) {
  const hit = classifyPreparedDanger(prepareToolCall(exec));
  if (!hit) return null;
  const { category, ruleId, summary, target } = hit;
  return { category, ruleId, summary, snippet: summarizeRedactedSnippet(target) };
}

const COMMAND_RULES = [checkRecursiveDeleteRule, checkCommandSecretReadRule, checkCommandSqlRule, checkDangerousGitRule];

// 原始目标仅供本次同步判断，确认需要回显后再脱敏。放行审计仅记录规则摘要。
function classifyPreparedDanger(call) {
  if (!call) return null;
  const { toolName, argsObj, readTool } = call;
  if (readTool) {
    const rawPaths = extractReadToolPaths(argsObj);
    for (const rawPath of rawPaths) {
      if (isSensitiveSecretPath(rawPath)) {
        return {
          category: 'secret_read',
          ruleId: 'tiangong_danger_secret_read',
          summary: `${toolName} 尝试明文读取敏感凭据/私钥文件`,
          target: rawPath,
        };
      }
    }
  }

  const sqlTexts = extractDirectSqlTexts(toolName, argsObj);
  for (const rawSql of sqlTexts) {
    const op = detectDestructiveSqlOperation(rawSql);
    if (op) {
      return {
        category: 'destructive_sql',
        ruleId: 'tiangong_danger_destructive_sql',
        summary: `破坏性 SQL 操作 (${op})`,
        target: rawSql,
      };
    }
  }

  const commands = getCommands(call);
  if (!commands.length) return null;
  // 优先级跨所有命令段生效，回显时仍需处理完整原串。
  for (const check of COMMAND_RULES) {
    for (const cmd of commands) {
      const hit = check(cmd);
      if (hit) return { ...hit, target: call.rawCmd };
    }
  }

  return null;
}

/**
 * 判断工具调用是否为命令行中的真实 `git commit`（排除 `--help` / `-h` / `--dry-run` 与纯输出字符串）。
 * @param {object} exec
 * @returns {boolean}
 */
export function isGitCommitToolCall(exec) {
  const call = prepareToolCall(exec);
  return Boolean(call && getCommands(call).some(isCommandStageGitCommit));
}

const AUDIT_RULE = {
  recursive_delete: 'safety_fence_fs',
  secret_read: 'safety_fence_secret',
  destructive_sql: 'safety_fence_sql',
  dangerous_git: 'safety_fence_git',
};

function recordAudit(auditStore, exec, rule, action, reason, target = 'git commit') {
  if (!auditStore) return;
  try {
    const rawId = exec?.agent?.session?.id ?? exec?.session?.id ?? exec?.sessionId ?? '';
    const id = redactTextForOutput(String(rawId));
    const sessionId = /^[a-z0-9_.-]{1,100}$/i.test(id) ? id : '';
    const pending = auditStore.record({
      hook: 'pre-execute', rule, action, sessionId,
      target: redactTextForOutput(target).slice(0, GUARD_LIMITS.maxTargetChars),
      reason: redactTextForOutput(reason).slice(0, GUARD_LIMITS.maxReasonChars),
    });
    pending?.catch?.(() => {});
  } catch {
    // 审计存储故障不改变已计算的决定。
  }
}

function currentDirectory(ctx, exec, call, defaultWorkspaceRoot) {
  const session = exec?.agent?.session ?? exec?.session;
  let base;
  try {
    const directory = ctx?.get?.('workingDirectory') ?? ctx?.workingDirectory;
    base = directory?.get?.(session);
  } catch {
    // 允许缺失的 workingDirectory 服务。
  }
  base = base || session?.header?.cwd || session?.cwd;
  if (!base) base = typeof defaultWorkspaceRoot === 'function' ? defaultWorkspaceRoot() : defaultWorkspaceRoot;
  const directory = call.argsObj?.workdir ?? call.argsObj?.cwd ?? exec?.cwd;
  if (typeof directory === 'string' && directory) {
    if (isAbsolute(directory)) return directory;
    if (typeof base === 'string' && isAbsolute(base)) return resolve(base, directory);
  }
  return typeof base === 'string' && isAbsolute(base) ? base : '';
}

// 只接受确定的本地单步调用。包装器、环境赋值、复合命令、交互选取与替换索引都需要分步。
function commitTarget(call, commits, runtime) {
  const stage = commits[0];
  if (commits.length !== 1 || getCommands(call).length !== 1 || stage.text !== call.rawCmd.trim()
    || !/^git(?:\.exe)?\s/i.test(stage.text) || /[$\x60\r\n<>%]/.test(stage.text)
    || call.argsObj?.env || call.argsObj?.run_in_background
    || remoteWorkspace(runtime.ctx?.get?.('workingDirectory') ?? runtime.ctx?.workingDirectory, call.exec)) return null;
  let cwd = currentDirectory(runtime.ctx, call.exec, call, runtime.defaultWorkspaceRoot);
  const end = stage.args.length - stage.git.subArgs.length - 1;
  for (let i = 0; i < end; i++) {
    const flag = stage.args[i];
    if (flag === '--no-pager') continue;
    if (!flag.startsWith('-C')) return null;
    const dir = flag === '-C' ? stage.args[++i] : flag.slice(2);
    if (dir) cwd = isAbsolute(dir) ? dir : cwd ? resolve(cwd, dir) : '';
  }
  const args = stage.git.subArgs;
  const paths = [];
  let includeTracked = false, include = false, only = false;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (tok === '--') { paths.push(...args.slice(i + 1)); break; }
    if (!tok.startsWith('-')) { paths.push(tok); continue; }
    if (tok.startsWith('--')) {
      const flag = tok.split('=', 1)[0];
      if (flag === '--pathspec-from-file') return null;
      if (GIT_COMMIT_VALUE_FLAGS.has(flag)) {
        if (tok === flag) i++;
      } else if (tok === '--all') includeTracked = true;
      else if (tok === '--include') include = true;
      else if (tok === '--only') only = true;
      else if (!/^--(?:no-)?(?:verify|edit|signoff|quiet|verbose|status|allow-empty|allow-empty-message|gpg-sign(?:=.*)?)$/.test(tok)) return null;
      continue;
    }
    // -am 等短旗标簇中，消息参数内的 a、i 等字符不是额外选项。
    for (let j = 1; j < tok.length; j++) {
      const flag = tok[j];
      if ('mFcCt'.includes(flag)) { if (j === tok.length - 1) i++; break; }
      if (flag === 'S') break;
      if (flag === 'a') includeTracked = true;
      else if (flag === 'i') include = true;
      else if (flag === 'o') only = true;
      else if (!'nqvse'.includes(flag)) return null;
    }
  }
  if (!cwd || (includeTracked && (paths.length || only || include)) || (include && only)
    || ((include || only) && !paths.length) || paths.some(p => !p || /[*?\[\]{}~]/.test(p))) return null;
  return { cwd, selection: { includeTracked, paths, include } };
}

function buildDangerReason(hit, kind) {
  const action = kind === 'ask' ? '需要确认后方可执行'
    : hit.category === 'dangerous_git' ? '本轮危险 Git 确认次数已达上限，已阻止执行' : '已阻止执行';
  const parts = ['【天工安全围栏】检测到高危操作（' + hit.summary + '），' + action + '。'];
  const snippet = summarizeRedactedSnippet(hit.target);
  if (snippet) parts.push('目标/命令片段：' + snippet);
  return redactTextForOutput(parts.join(' '));
}

function readActivity(tracker, exec) {
  try {
    return tracker?.getTurnActivity?.(exec);
  } catch {
    return null;
  }
}

function unknownCommit(auditStore, exec) {
  const reason = '【天工提交检查】无法确定本次提交范围。请在本地仓库分步暂存，核对 git diff --cached 后单独提交。';
  recordAudit(auditStore, exec, 'repo_hygiene_commit', 'deny', reason);
  return { kind: 'deny', category: 'repo_hygiene', ruleId: 'repo_hygiene_commit', reason };
}

function readCommit(call, commits, cfg, runtime, activity) {
  const target = commitTarget(call, commits, runtime);
  if (!target) return null;
  const { exec } = call;
  const { selection } = target;
  const scan = inspectRepoHygiene(target.cwd, {
    personalPaths: cfg.repoHygienePersonalPaths, hygiene: cfg.repoHygieneEnabled !== false, ...selection,
    requiresLive:runtime?.requiresLive, collectReviewScope: Boolean(runtime?.reviewHints),
  });
  if (scan.complete) {
    // 绑定实际调用、目标目录、候选版本、启用策略和写入锚点，不缓存原文或文件内容。
    scan.fingerprint = createHash('sha256').update(JSON.stringify([
      1, scan.fingerprint, target.cwd, selection, call.toolName, call.rawCmd, exec.callId,
      exec.agent?.session?.id ?? exec.session?.id ?? exec.sessionId, cfg.repoHygieneEnabled, cfg.repoHygienePersonalPaths,
      cfg.commitReviewEnabled, cfg.commitReviewMinFiles, cfg.commitReviewMinLines,
      activity?.writeAnchor, activity?.files, activity?.changedLines,
    ])).digest('hex');
  }
  return { exec, cwd: scan.root, selection, scan };
}

// Host 在审批和独立审查回读均结束后、实际派发前调用。不得在此重新取得授权。
export function recheckCommit(exec, previous, { ctx, store, defaultWorkspaceRoot, sessionInputTracker, auditStore, requiresLive } = {}) {
  try {
    if (exec && exec === previous?.exec && previous.scan?.complete && !exec.signal?.aborted) {
      const call = prepareToolCall(exec);
      const commits = getCommands(call).filter(isCommandStageGitCommit);
      const current = readCommit(call, commits, safeGetSettings(store).guards ?? {},
        { ctx, defaultWorkspaceRoot, requiresLive }, readActivity(sessionInputTracker, exec));
      if (current?.scan.complete && !current.scan.block.length && current.cwd === previous.cwd
        && current.scan.fingerprint === previous.scan.fingerprint) return { approved: true };
    }
  } catch {
    // 无法重读也不能沿用先前的判定。
  }
  const reason = '【天工提交检查】提交范围、版本或策略已变化或无法核实，请重新检查后提交。';
  recordAudit(auditStore, exec, 'repo_hygiene_commit', 'deny', reason);
  return { approved: false, reason };
}

function checkCommitQuality(call, commits, cfg, runtime, activity) {
  const { exec } = call;
  const auditStore = runtime?.auditStore;
  let checked;
  if (runtime) {
    checked = readCommit(call, commits, cfg, runtime, activity);
    if (!checked) return unknownCommit(auditStore, exec);
    const { scan } = checked;
    const rule = 'repo_hygiene_commit';
    if (scan.block.length) {
      const reason = redactTextForOutput('【天工仓库卫生】已阻止提交。' + scan.block.slice(0, 4).join('、')
        + '。请修复并重新暂存。');
      recordAudit(auditStore, exec, rule, 'deny', '仓库卫生检查未通过。');
      return { kind: 'deny', category: 'repo_hygiene', ruleId: rule, reason };
    }
    if (!scan.complete) return unknownCommit(auditStore, exec);
    if (scan.warn.length) recordAudit(auditStore, exec, rule, 'allow', '仓库卫生检查有提示。');
    // 索引中可能包含跨轮或外部写入。两种信号均可触发复核，不能相加重复计数。
    activity = { ...activity, reviewed: false,
      files: Math.max(activity?.files ?? 0, scan.files),
      changedLines: Math.max(activity?.changedLines ?? 0, scan.changedLines) };
  }
  if (!checked?.scan.liveRequired && !needsDailyReview(activity, cfg)) {
    if (checked) runtime.beforeCommit?.(checked);
    return null;
  }
  const { scan, selection } = checked ?? {};
  const rule = 'daily_review_commit';
  let detail;
  if (scan && typeof runtime.reviewPolicy === 'function') {
    try {
      const review = runtime.reviewPolicy({ exec, cwd: scan.root, activity, selection });
      if (!scan.liveRequired && review?.nativeApprovalPending === true && runtime.beforeCommit && cfg.repoHygieneEnabled !== false) {
        // The host execute wrapper must obtain a fresh native approval and commit the one-use audit first.
        runtime.beforeCommit(checked);
        return null;
      }
      if (review?.approved === true) {
        runtime.beforeCommit?.(checked);
        recordAudit(auditStore, exec, rule, 'allow', '已核实当前候选的独立审查证据。');
        return null;
      }
      if (typeof review?.reason === 'string') detail = summarizeRedactedSnippet(review.reason);
    } catch {
      detail = '审查证据暂时无法核实。';
    }
  }
  const reason = buildDailyReviewReason(activity, {
    root: scan?.root, warnings: scan?.warn, detail, showVerification: cfg.liveVerificationEnabled !== false,
    increment: runtime?.reviewHints?.(exec.agent?.session ?? exec.session, runtime.turn(exec), scan?.reviewScope),
  });
  recordAudit(auditStore, exec, rule, 'deny', '当前候选缺少有效独立审查。');
  return { kind: 'deny', reason, category: 'commit_review', ruleId: 'tiangong_commit_review' };
}

function evaluateGuard(exec, options, runtime) {
  const settings = options?.settings && typeof options.settings === 'object' ? options.settings : safeGetSettings(options?.store);
  const cfg = settings?.guards || {};
  const call = prepareToolCall(exec);
  if (!call) return { kind: 'allow' };
  const tracker = options?.sessionInputTracker;
  const hit = cfg.dangerousCommandEnabled === false ? null : classifyPreparedDanger(call);
  const commits = !runtime?.requiresLive && cfg.commitReviewEnabled === false && (!runtime || cfg.repoHygieneEnabled === false)
    ? [] : getCommands(call).filter(isCommandStageGitCommit);
  if (!hit && !commits.length) return { kind: 'allow' };

  const activity = options.activity ?? readActivity(tracker, exec);
  const auditStore = runtime?.auditStore;
  let pending = null;
  if (hit) {
    const rule = AUDIT_RULE[hit.category];
    const limit = Number.isInteger(cfg.dangerousGitMaxAskPerTurn)
      ? Math.max(0, Math.min(3, cfg.dangerousGitMaxAskPerTurn)) : GUARD_LIMITS.defaultMaxGitAskPerTurn;
    const ask = hit.category === 'dangerous_git' && (activity?.gitAskCount || 0) < limit;
    const kind = ask ? 'ask' : 'deny';
    const reason = buildDangerReason(hit, kind);
    pending = { kind, reason, category: hit.category, ruleId: hit.ruleId };
    if (!ask) {
      recordAudit(auditStore, exec, rule, kind, hit.summary, hit.summary);
      return pending;
    }
  }
  if (commits.length) {
    try {
      const quality = checkCommitQuality(call, commits, cfg, runtime, activity);
      if (quality) return quality;
    } catch {
      return unknownCommit(auditStore, exec);
    }
  }
  if (pending) {
    try {
      if (runtime && tracker?.claimGitAsk?.(exec, cfg.dangerousGitMaxAskPerTurn ?? GUARD_LIMITS.defaultMaxGitAskPerTurn) === false) {
        pending.kind = 'deny';
        pending.reason = buildDangerReason(hit, 'deny');
      }
    } catch {
      pending.kind = 'deny';
      pending.reason = '【天工安全围栏】无法核实本轮确认次数，已阻止执行。';
    }
    recordAudit(auditStore, exec, AUDIT_RULE[hit.category], pending.kind, hit.summary, hit.summary);
    return pending;
  }
  return { kind: 'allow' };
}

/** 纯分类入口不读盘、不计数。挂载的宿主钩子增加真实暂存检查、次数限制和审计。 */
export function evaluatePreExecuteGuard(exec, options = {}) {
  return evaluateGuard(exec, options ?? {}, null);
}

function normalizeDecisionKind(rawKind) {
  if (rawKind === 'allow' || rawKind === 'deny' || rawKind === 'ask' || rawKind === 'cancel') return rawKind;
  if (typeof rawKind !== 'string') return '';
  const clean = stripControlAndBidi(rawKind).trim().toLowerCase();
  if (clean === 'cancel' || clean === 'deny' || clean === 'ask' || clean === 'allow') {
    return clean;
  }
  return '';
}

/**
 * 在 DSH Host 上挂载 M5 事中安全围栏与 `git commit` 审查确认门禁（监听 `tools/pre-execute`）。
 * 严格遵循「只收紧不放宽」（`cancel / deny > ask > allow`），返回幂等 `dispose()`。
 * @param {object} ctx
 * @param {{ store?: object, sessionInputTracker?: object, auditStore?: object, logger?: object, defaultWorkspaceRoot?: string | Function, reviewPolicy?: Function, beforeCommit?: Function }} [options]
 * @returns {() => void}
 */
export function installSafetyGuards(ctx, { store, sessionInputTracker, auditStore, logger, defaultWorkspaceRoot, reviewPolicy, beforeCommit, requiresLive, onReady } = {}) {
  const activeLogger = logger ?? (typeof ctx?.logger === 'function' ? ctx.logger('tiangong-safety-guard') : ctx?.logger);
  let disposed = false;
  let offPreExecute = null;

  if (typeof ctx?.on !== 'function') {
    activeLogger?.warn?.('[tiangong-safety-guard] ctx.on is unavailable; skipping safety guards.');
    return () => {
      disposed = true;
    };
  }

  const ownedTracker = sessionInputTracker ? null : createSessionInputTracker(ctx, { logger: activeLogger });
  const options = { store, sessionInputTracker: sessionInputTracker ?? ownedTracker };
  const runtime = { ctx, auditStore, defaultWorkspaceRoot, reviewPolicy, beforeCommit, requiresLive,
    reviewHints: createReviewHints(), turn: exec => options.sessionInputTracker?.getCurrentTurn?.(exec) };

  const onPreExecute = async (exec, next) => {
    const runNext = () => (typeof next === 'function' ? next() : undefined);
    if (disposed || exec?.signal?.aborted) {
      return runNext();
    }

    const downstream = await runNext();
    if (disposed || exec?.signal?.aborted) {
      return downstream;
    }

    const downstreamKind = normalizeDecisionKind(downstream?.kind ?? downstream?.decision);
    if (downstreamKind === 'deny' || downstreamKind === 'cancel') {
      return downstream;
    }

    try {
      const evaluated = evaluateGuard(exec, options, runtime);
      if (evaluated.kind === 'deny' || (evaluated.kind === 'ask' && downstreamKind !== 'ask')) {
        const base = isPlainRecord(downstream) ? downstream : {};
        const merged = {
          ...base,
          kind: evaluated.kind,
          reason: evaluated.reason,
        };
        delete merged.decision;
        if (evaluated.kind === 'deny') delete merged.displayReason;
        return merged;
      }
      return downstream;
    } catch {
      activeLogger?.warn?.('[tiangong-safety-guard] pre-execute guard failed.');
      return { kind: 'deny', reason: '【天工安全围栏】无法核实本次操作，已阻止执行。' };
    }
  };

  try {
    const cleanup = ctx.on('tools/pre-execute', onPreExecute);
    if (typeof cleanup === 'function') {
      offPreExecute = cleanup;
    } else if (typeof cleanup?.dispose === 'function') {
      offPreExecute = () => cleanup.dispose();
    } else if (typeof ctx?.off === 'function') {
      offPreExecute = () => ctx.off('tools/pre-execute', onPreExecute);
    }
    if (offPreExecute) onReady?.();
  } catch (err) {
    activeLogger?.warn?.(`[tiangong-safety-guard] failed to subscribe tools/pre-execute: ${err?.message ?? err}`);
  }

  return () => {
    if (disposed) return;
    disposed = true;
    ownedTracker?.dispose();
    const off = offPreExecute;
    offPreExecute = null;
    try {
      off?.();
    } catch {
      // ignore cleanup error
    }
  };
}
