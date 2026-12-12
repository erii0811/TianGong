/**
 * 天工（TianGong）敏感信息识别与通用隐私脱敏模块
 * 零第三方运行时依赖，供仓库卫生静态扫描与诊断包导出共用同一套凭据、会话 URI、Bidi 与个人路径规则
 */

export const PLACEHOLDER_USERNAMES = new Set([
  '<user>', '<username>', '<name>', 'user', 'username', 'alice', 'bob',
  'example', 'yourname', 'runner', 'vscode', 'admin', 'test', 'xxx', 'dev', 'foo', 'bar'
]);

export const SECRET_PLACEHOLDER_RE = /(?:EXAMPLE|DUMMY|FAKE|PLACEHOLDER|XXXX|00000000)/i;
export const ADJACENT_PREFIX_PLACEHOLDER_RE = /(?:EXAMPLE|DUMMY|FAKE|PLACEHOLDER|XXXX)[_-]$/i;
export const ADJACENT_SUFFIX_PLACEHOLDER_RE = /^[_-](?:EXAMPLE|DUMMY|FAKE|PLACEHOLDER|XXXX)/i;

export const SECRET_PATTERNS = [
  {
    label: 'GitHub Token',
    re: /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{20,}(?![A-Za-z0-9_])/g
  },
  {
    label: 'GitHub Fine-Grained PAT',
    re: /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{30,}(?![A-Za-z0-9_])/g
  },
  {
    label: 'Google API Key',
    re: /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35,}(?![A-Za-z0-9_-])/g
  },
  {
    label: 'API Secret Key (sk-)',
    re: /(?<![A-Za-z0-9_-])sk-(?:proj-)?[A-Za-z0-9]{24,}(?![A-Za-z0-9_-])/g
  },
  {
    label: 'Private Key Block',
    re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
    allowLinePlaceholder: true
  }
];

export const CONVERSATION_URI_RE = /conversation:\/\/[0-9a-f-]{8,}/gi;
export const CONVERSATION_REGEX_LITERAL_RE = /new\s+RegExp\b|\/[^/\r\n]*conversation:\\\//i;
export const CONVERSATION_FIXTURE_LINE_RE = /(?:EXAMPLE|DUMMY|FAKE|PLACEHOLDER|XXXX|00000000-0000|11111111-1111|aaaaaaaa-aaaa|12345678-1234)/i;

export const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;

export const WIN_USER_PATH_RE = /(?<![A-Za-z0-9_])([A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)(<[^>\s]+>|\$\{[^}\s]+\}|\{[^}\s]+\}|[^\s\\\/"'`:;,)}\]>]+)(?:(?:\\\\|\\|\/)[^\s"'`<>)}\]]*)?)/gi;
export const POSIX_USER_PATH_RE = /(^|[\s"'`(=,:;\[\]{}<>|]|file:\/\/)(\/(?:Users|home)\/(<[^>\s]+>|\$\{[^}\s]+\}|\{[^}\s]+\}|[^\s\\\/"'`:;,)}\]>]+)(?:\/[^\s"'`<>)}\]]*)?)/g;

const LINE_PLACEHOLDER_RE = /(?:\b(?:EXAMPLE|DUMMY|FAKE|PLACEHOLDER|XXXX)\b|00000000)/i;
const PEM_BLOCK_RE = /-----BEGIN ((?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY)-----(?:(?!(?:-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----))[\s\S])*?-----END \1-----/g;
const INDEX_EXTRA_SECRET_PATTERNS = [
  /(?<![A-Za-z0-9_-])sk-(?:ant|svcacct|proj)-[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_-])/g,
  /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/g
];
const WIN_USERS_PREFIX_RE = /^[A-Za-z]:(?:\\\\|\\|\/)Users(?:\\\\|\\|\/)/i;
const POSIX_USERS_PREFIX_RE = /^\/(?:Users|home)\//;
const FORBIDDEN_CLONE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_REDACT_DEPTH = 12;

/**
 * 脱敏展示明文密钥 token（保留前后少量字符定位，私钥头保持原样供审计提示使用）
 */
export function maskSecretToken(raw) {
  const s = String(raw || '');
  if (s.startsWith('-----BEGIN')) return s;
  if (s.length <= 12) return `${s.slice(0, 4)}***`;
  return `${s.slice(0, 6)}***${s.slice(-4)}`;
}

/**
 * 判断路径中的用户名段是否为示例/模板占位符
 */
export function isPlaceholderUsername(rawName) {
  const clean = String(rawName || '').trim();
  if (!clean) return true;
  if (PLACEHOLDER_USERNAMES.has(clean.toLowerCase())) return true;
  if (/^<[^>]+>$/.test(clean) || /^\{[^}]+\}$/.test(clean) || /^\$\{[^}]+\}$/.test(clean)) return true;
  if (/^%[^%]+%$/.test(clean) || /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(clean)) return true;
  if (/^x{3,}$/i.test(clean)) return true;
  return false;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizePathSuffix(rest) {
  if (!rest) return '';
  const unified = rest.replace(/\\+/g, '/');
  return unified.startsWith('/') ? unified : `/${unified}`;
}

function redactLineSecrets(line) {
  let out = line;
  for (const spec of SECRET_PATTERNS) {
    const re = new RegExp(spec.re.source, spec.re.flags);
    if (spec.allowLinePlaceholder) {
      if (LINE_PLACEHOLDER_RE.test(out)) continue;
      out = out.replace(re, '<REDACTED_PRIVATE_KEY>');
      continue;
    }
    out = out.replace(re, (token, ...args) => {
      const offset = args[args.length - 2];
      const sourceStr = args[args.length - 1];
      const before = sourceStr.slice(Math.max(0, offset - 20), offset);
      const after = sourceStr.slice(offset + token.length, offset + token.length + 20);
      const isPlaceholder =
        SECRET_PLACEHOLDER_RE.test(token) ||
        ADJACENT_PREFIX_PLACEHOLDER_RE.test(before) ||
        ADJACENT_SUFFIX_PLACEHOLDER_RE.test(after);
      if (isPlaceholder) return token;
      return maskSecretToken(token);
    });
  }
  return out;
}

const CONVERSATION_PLACEHOLDER_ID_RE = /^(?:00000000-0000|11111111-1111|aaaaaaaa-aaaa|12345678-1234)/i;

function redactLineConversationUris(line) {
  if (CONVERSATION_REGEX_LITERAL_RE.test(line)) {
    return line;
  }
  const re = new RegExp(CONVERSATION_URI_RE.source, CONVERSATION_URI_RE.flags);
  return line.replace(re, (uri, offset, sourceStr) => {
    const idPart = uri.slice('conversation://'.length);
    if (/^([0-9a-f-])\1+$/i.test(idPart) || CONVERSATION_PLACEHOLDER_ID_RE.test(idPart)) {
      return uri;
    }
    const before = sourceStr.slice(Math.max(0, offset - 20), offset);
    if (/(?:EXAMPLE|DUMMY|FAKE|PLACEHOLDER|XXXX)\s*$/i.test(before)) {
      return uri;
    }
    return 'conversation://<redacted>';
  });
}

function redactLinePersonalPaths(line, lowerCurrentUser, currentUserDriveRe) {
  const winRe = new RegExp(WIN_USER_PATH_RE.source, WIN_USER_PATH_RE.flags);
  let out = line.replace(winRe, (fullMatch, _capturedFull, userName) => {
    const isCurrent = Boolean(lowerCurrentUser && String(userName || '').toLowerCase() === lowerCurrentUser);
    if (!isCurrent && isPlaceholderUsername(userName)) return fullMatch;
    const prefixMatch = WIN_USERS_PREFIX_RE.exec(fullMatch);
    const tailIdx = (prefixMatch ? prefixMatch[0].length : 0) + String(userName || '').length;
    const rest = fullMatch.slice(tailIdx);
    return `<USER_HOME>${normalizePathSuffix(rest)}`;
  });

  const posixRe = new RegExp(POSIX_USER_PATH_RE.source, POSIX_USER_PATH_RE.flags);
  out = out.replace(posixRe, (fullMatch, prefix, fullPath, userName, offset, sourceStr) => {
    const slashPos = offset + prefix.length;
    const prefixBeforeSlash = sourceStr.slice(0, slashPos);
    if (/(?:^|[\s"'`(=,:;\[\]{}<>|]|file:\/\/\/?)[A-Za-z]:$/i.test(prefixBeforeSlash)) {
      return fullMatch;
    }
    const isCurrent = Boolean(lowerCurrentUser && String(userName || '').toLowerCase() === lowerCurrentUser);
    if (!isCurrent && isPlaceholderUsername(userName)) return fullMatch;
    const prefixMatch = POSIX_USERS_PREFIX_RE.exec(fullPath);
    const tailIdx = (prefixMatch ? prefixMatch[0].length : 0) + String(userName || '').length;
    const rest = fullPath.slice(tailIdx);
    return `${prefix}<USER_HOME>${normalizePathSuffix(rest)}`;
  });

  if (currentUserDriveRe) {
    currentUserDriveRe.lastIndex = 0;
    out = out.replace(currentUserDriveRe, (_fullMatch, _drivePrefix, rest) => {
      return `<USER_HOME>${normalizePathSuffix(rest || '')}`;
    });
  }

  return out;
}

/**
 * 对任意文本执行隐私脱敏：移除 Bidi 控制字符、脱敏明文凭据/私钥块、替换真实 conversation URI 与个人绝对路径
 */
export function redactSensitiveText(text, { currentUserName = '' } = {}) {
  try {
    if (text === null || text === undefined) return '';
    const raw = typeof text === 'string' ? text : String(text);
    if (!raw) return '';

    const cleanCurrentUser = String(currentUserName || '').trim();
    const lowerCurrentUser = cleanCurrentUser.toLowerCase();
    const currentUserDriveRe = (
      cleanCurrentUser.length >= 2 && !isPlaceholderUsername(cleanCurrentUser)
    )
      ? new RegExp(
          `(?<![A-Za-z0-9_])([A-Za-z]:(?:\\\\\\\\|\\\\|\\/))${escapeRegExp(cleanCurrentUser)}((?:(?:\\\\\\\\|\\\\|\\/)[^\\s"'\`<>)}\\]\\r\\n]*)?)(?=$|[\\s\\\\\\/"'\`:;,)}\\]>])`,
          'gi'
        )
      : null;

    // 1. 先移除 Unicode Bidi 隐藏控制符，避免干扰后续匹配
    let working = raw.replace(new RegExp(BIDI_CONTROL_RE.source, BIDI_CONTROL_RE.flags), '');

    // 2. 多行完整 PEM 私钥块优先整体脱敏（跳过占位符示例块）
    working = working.replace(new RegExp(PEM_BLOCK_RE.source, PEM_BLOCK_RE.flags), (block) => {
      const firstLine = block.split(/\r?\n/, 1)[0] || '';
      if (LINE_PLACEHOLDER_RE.test(firstLine)) return block;
      return '<REDACTED_PRIVATE_KEY>';
    });

    // 3. 逐行保留原始换行符并执行凭据、会话 URI 与个人路径脱敏
    const segments = working.split(/(\r?\n)/);
    for (let i = 0; i < segments.length; i += 2) {
      let line = segments[i];
      if (!line) continue;
      line = redactLineSecrets(line);
      line = redactLineConversationUris(line);
      line = redactLinePersonalPaths(line, lowerCurrentUser, currentUserDriveRe);
      segments[i] = line;
    }

    return segments.join('');
  } catch {
    return typeof text === 'string' ? text : '';
  }
}

/**
 * 深度克隆并递归脱敏对象/数组中的全部字符串值（防循环引用、最大深度 12，绝不修改入参）
 */
export function redactSensitiveObject(value, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};

  function walk(node, depth, ancestors) {
    if (typeof node === 'string') {
      return redactSensitiveText(node, safeOpts);
    }
    if (
      node === null ||
      node === undefined ||
      typeof node !== 'object'
    ) {
      return node;
    }

    if (node instanceof Date) {
      return new Date(node.getTime());
    }
    if (node instanceof RegExp) {
      return new RegExp(node.source, node.flags);
    }

    if (ancestors.has(node)) {
      return '[Circular]';
    }
    if (depth >= MAX_REDACT_DEPTH) {
      return '[MaxDepth]';
    }

    ancestors.add(node);
    try {
      if (Array.isArray(node)) {
        const outArr = new Array(node.length);
        for (let i = 0; i < node.length; i += 1) {
          outArr[i] = walk(node[i], depth + 1, ancestors);
        }
        return outArr;
      }

      if (node instanceof Set) {
        const outSet = new Set();
        for (const item of node) {
          outSet.add(walk(item, depth + 1, ancestors));
        }
        return outSet;
      }

      if (node instanceof Map) {
        const outMap = new Map();
        for (const [k, v] of node.entries()) {
          const nextKey = typeof k === 'string' ? redactSensitiveText(k, safeOpts) : k;
          outMap.set(nextKey, walk(v, depth + 1, ancestors));
        }
        return outMap;
      }

      if (node instanceof Error) {
        const errOut = {
          name: redactSensitiveText(node.name || 'Error', safeOpts),
          message: redactSensitiveText(node.message || '', safeOpts)
        };
        if (typeof node.stack === 'string') {
          errOut.stack = redactSensitiveText(node.stack, safeOpts);
        }
        return errOut;
      }

      const outObj = {};
      for (const [key, val] of Object.entries(node)) {
        if (FORBIDDEN_CLONE_KEYS.has(key)) continue;
        outObj[key] = walk(val, depth + 1, ancestors);
      }
      return outObj;
    } finally {
      ancestors.delete(node);
    }
  }

  try {
    return walk(value, 0, new Set());
  } catch {
    return value;
  }
}

// =============================================================================
// 演进数据统一凭据规则（线索、即时记忆、提案证据入库前脱敏与存量扫描共用）
// 覆盖四类：密钥（私钥/云厂商密钥）、令牌（平台令牌/JWT/Bearer）、口令（赋值/命令行参数）、连接串（含密码的连接串与带凭据 URL）
// =============================================================================

export const REDACTED_MARK_PREFIX = '[已脱敏';

/**
 * 键名分两类：口令类（password / passwd / passphrase / passcode，以及独立成词的 pass、pwd）与密钥令牌类（token / key / secret / credential）
 */
const PASSWORD_KEY_ENDINGS = ['password', 'passwd', 'passphrase', 'passcode'];
const SECRET_KEY_ENDINGS = [
  'secret', 'secretkey', 'clientsecret', 'apisecret',
  'apikey', 'accesskey', 'privatekey', 'authkey', 'masterkey', 'encryptionkey', 'signingkey',
  'token', 'accesstoken', 'authtoken', 'apitoken', 'bearertoken', 'refreshtoken', 'sessiontoken',
  'csrftoken', 'idtoken', 'credential', 'credentials'
];
// pass / pwd 只在独立成词时算口令键：DB_PASS、MYSQL_PWD、dbPass、--pass 算；bypass、compass 不算
const SHORT_PASSWORD_KEY_RE = /(?:^|[^A-Za-z])(?:pass|pwd)$/i;
const CAMEL_PASSWORD_KEY_RE = /[a-z0-9](?:Pass|PASS|Pwd|PWD)$/;
// keytool 一类的口令参数：-storepass、-keypass、-srcstorepass、-destkeypass、-new
const KEYTOOL_PASSWORD_PARAM_RE = /^(?:src|dest)?(?:store|key)pass$/i;
// 计数类字段（maxToken、inputTokens、promptTokenCount 等）不是凭据
const COUNTER_TOKEN_KEY_RE = /(?:max|min|input|output|total|num|count|prompt|completion|cached|cache|context|limit|remaining|used|reasoning|thinking|request|response|budget|per|estimated|estimate|avg|average|publickey)tokens?$/;
const CREDENTIAL_VALUE_SKIP_RE = /^(?:true|false|null|nil|none|undefined|required|optional|string|str|number|int|integer|bool|boolean|object|any|bytes|text|value|empty|default|unset|prompt|hidden|masked|redacted|secure|securestring|plaintext|secret|password|passwd|token|changeme|your[_-]?\w*|\*+|x{3,}|\.{3,}|-+)$/i;
const CREDENTIAL_REFERENCE_RE = /^(?:\$\{?[A-Za-z_][\w:]*\}?|\$\{[^}\r\n]{1,80}\}|%[A-Za-z_]\w*%|\{\{[^}]*\}\}|<[^>]*>|\[[^\]]*\]|process\.env\.\w+|\$env:\w+)$/;
// 成员访问（含 ?. 与 C# 的 ! 后缀）：settings.secretKey、cts.Token、passcodeInput.Value!
const MEMBER_ACCESS_RE = /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+!?$/;
// 只含字母的驼峰或帕斯卡命名（userPassword、SecureString）视为标识符，不当作凭据取值
const IDENTIFIER_VALUE_RE = /^(?:[a-z_$][a-z_$]*(?:[A-Z][a-z_$]*)+|[A-Z][a-z]+(?:[A-Z][a-z]+)+)$/;
// 不含数字的小写短横线、下划线、冒号或点号分隔名（badge--fail、sites:passcode、plain_pass）是标识符或样式名；
// 全大写下划线名（ADMIN_PASS）是参数占位名
const SEPARATED_IDENTIFIER_RE = /^(?:[a-z]+(?:(?:--?|_|:|\.)[a-z]+)+|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)$/;
// 颜色值（#009E73）与加密算法名（AES-GCM、HMAC-SHA256、PBKDF2）不是凭据
const COLOR_VALUE_RE = /^#(?:[0-9A-Fa-f]{3,4}|[0-9A-Fa-f]{6}|[0-9A-Fa-f]{8})$/;
const ALGORITHM_NAME_RE = /^(?:AES|RSA|DSA|ECDSA|ED25519|HMAC|SHA|MD5|PBKDF2?|BCRYPT|SCRYPT|ARGON2?\w*|HKDF|DES|3DES|TOTP|HOTP|OTP|JWT|JWS|JWE|OAUTH2?|SSO|SAML|NTLM|KERBEROS)(?:[-_/]?[A-Z0-9]+)*$/i;
const BOOLEAN_FLAG_KEY_RE = /^(?:is|has|use|uses|need|needs|show|enable|enabled|disable|disabled|allow|require|requires|should|can|hide|with|include|skip)[A-Z_]/;
const URL_VALUE_RE = /^[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\//;
const CJK_CHAR_RE = /[\u2018-\u201f\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/;
const CONN_CONTEXT_RE = /(?:server|data source|host|user id|uid|username|database|initial catalog|port)\s*=/i;

function normalizeCredentialKey(rawKey) {
  return String(rawKey || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * 键名类别：'password' | 'secret' | ''（不是凭据键）；forParam 为 true 时用于命令行参数名（-Credential 一类参数接收的是用户名或凭据对象，不算）
 */
function credentialKeyKind(rawKey, { forParam = false } = {}) {
  const raw = String(rawKey || '').trim().replace(/^[$@-]+/, '');
  const key = normalizeCredentialKey(raw);
  if (!key || key.length > 80) return '';
  // 布尔标志（isSecret、hasCredential、useFieldToken、needsToken）不是凭据键
  if (BOOLEAN_FLAG_KEY_RE.test(raw.split(/[.:]/).pop() || '')) return '';
  if (PASSWORD_KEY_ENDINGS.some((ending) => key.endsWith(ending))) return 'password';
  if (SHORT_PASSWORD_KEY_RE.test(raw) || CAMEL_PASSWORD_KEY_RE.test(raw)) return 'password';
  if (forParam && KEYTOOL_PASSWORD_PARAM_RE.test(raw)) return 'password';
  if (COUNTER_TOKEN_KEY_RE.test(key)) return '';
  if (forParam && /credentials?$/.test(key)) return '';
  if (SECRET_KEY_ENDINGS.some((ending) => key.endsWith(ending))) return 'secret';
  return '';
}

function isReferenceOrPlaceholder(value) {
  return value.startsWith(REDACTED_MARK_PREFIX) ||
    CREDENTIAL_VALUE_SKIP_RE.test(value) ||
    CREDENTIAL_REFERENCE_RE.test(value) ||
    SECRET_PLACEHOLDER_RE.test(value) ||
    MEMBER_ACCESS_RE.test(value) ||
    COLOR_VALUE_RE.test(value) ||
    URL_VALUE_RE.test(value);
}

/**
 * 取值是文件路径（指向凭据文件而不是凭据本身，如 GOOGLE_APPLICATION_CREDENTIALS=C:/keys/sa.json）
 */
function looksLikePathValue(value) {
  if (/^(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\.{1,2}[\\/]|\/(?:[A-Za-z0-9._-]+\/)+)/.test(value)) return true;
  return /[\\/]/.test(value) && /\.[A-Za-z][A-Za-z0-9]{0,4}$/.test(value);
}

/**
 * 判断赋值/参数中的取值是否像真实凭据（排除占位符、变量引用、代码表达式、路径、标识符与常见非凭据词）
 * - kind 为 password（口令类键名）：纯数字也算（如 7166766）；字母取值要求大小写混合或至少 10 个字符
 * - kind 为 secret（密钥令牌类键名）：纯数字不算（计数字段），其余要求含数字或符号，或至少 20 个字符
 * - strong 为 true（命令行明确的口令参数，如 --password、-P、-AsPlainText 字面量）：只排除占位符与引用，不看强度
 */
function looksLikeSecretValue(rawValue, { kind = 'secret', minLength = 6, strong = false } = {}) {
  const value = String(rawValue || '').trim();
  if (value.length < minLength || value.length > 512) return false;
  if (/\s/.test(value) || CJK_CHAR_RE.test(value)) return false;
  if (isReferenceOrPlaceholder(value)) return false;
  if (/[()]/.test(value)) return false;
  // 以 - ! < 开头或含 [ { 的是参数、取反、泛型或索引表达式（代码），不是凭据
  if (/^[-!<]/.test(value) || /[[{]/.test(value)) return false;
  // 属性名加等号（:disabled=）是模板属性片段，不是凭据
  if (/^[A-Za-z_][A-Za-z_-]*=$/.test(value)) return false;
  if (looksLikePathValue(value)) return false;
  if (IDENTIFIER_VALUE_RE.test(value) || SEPARATED_IDENTIFIER_RE.test(value) || ALGORITHM_NAME_RE.test(value)) return false;
  if (/^[\d.,_:]+$/.test(value)) return kind === 'password' && /^\d+$/.test(value);
  if (strong) return true;
  const hasDigit = /\d/.test(value);
  const hasSymbol = /[!@#$%^&*+=/?~]/.test(value);
  if (kind === 'password') {
    return hasDigit || hasSymbol || (/[a-z]/.test(value) && /[A-Z]/.test(value)) || value.length >= 10;
  }
  return hasDigit || hasSymbol || value.length >= 20;
}

/**
 * Basic 认证载荷：base64 能解出可打印的「用户:口令」
 */
function isBasicAuthPayload(token) {
  try {
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(token)) return false;
    const decoded = Buffer.from(token, 'base64').toString('latin1');
    return /^[\x20-\x7e]{1,128}:[\x20-\x7e]{1,128}$/.test(decoded);
  } catch {
    return false;
  }
}

/**
 * 在 [from, to) 内找第一个语句分隔符（换行、;、|、&&、||），用于把命令行参数限定在同一条命令里
 */
function statementEnd(text, from) {
  const re = /\r|\n|;|\|\||&&|\|/g;
  re.lastIndex = from;
  const m = re.exec(text);
  return m ? m.index : text.length;
}

/**
 * 解析一个参数取值：引号包裹时取引号内全文，否则取到空白或分隔符为止。返回 { value, start } 或 null
 */
function readArgValue(text, pos) {
  const ch = text[pos];
  // 转义引号（JSON 字符串里的命令行：-P \"X\"）
  if (ch === '\\' && (text[pos + 1] === '"' || text[pos + 1] === "'")) {
    const close = text.indexOf(`\\${text[pos + 1]}`, pos + 2);
    if (close < 0) return null;
    const value = text.slice(pos + 2, close);
    if (!value || /[\r\n]/.test(value)) return null;
    return { value, start: pos + 2 };
  }
  if (ch === '"' || ch === "'") {
    const close = text.indexOf(ch, pos + 1);
    if (close < 0) return null;
    const value = text.slice(pos + 1, close);
    if (!value || /[\r\n]/.test(value)) return null;
    return { value, start: pos + 1 };
  }
  // 不带引号的取值在空白、分隔符或中文字符处截止（「口令 X，别外传」只取 X）
  const m = /^[^\s"'`;|&<>)\u2018-\u201f\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]+/.exec(text.slice(pos, pos + 512));
  if (!m) return null;
  const value = m[0].replace(/[,:\]}]+$/, '');
  return value ? { value, start: pos } : null;
}

/**
 * 按命令限定的短参数口令：只在命令名匹配时启用，避免误伤 ssh -p 22、mkdir -p、scp -P 22
 * attached 为 true 时同时识别紧贴写法（mysql -pXXX）；sub 为必须出现的子命令（docker login）；
 * weakSeparated 为 true 时分写的取值按口令强度判断（mysql -p 后面分写的通常是库名）
 */
const COMMAND_SHORT_PASSWORD_FLAGS = Object.freeze([
  { re: /(?<![\w.-])(?:sqlcmd|bcp|osql)(?:\.exe)?(?![\w.-])/gi, flag: 'P', attached: true },
  { re: /(?<![\w.-])(?:mysql|mysqldump|mysqladmin|mysqlimport|mysqlcheck|mysqlshow|mysqlpump|mysqlsh|mariadb|mariadb-dump|mariadb-admin)(?:\.exe)?(?![\w.-])/gi, flag: 'p', attached: true, weakSeparated: true },
  { re: /(?<![\w.-])(?:redis-cli|valkey-cli|keydb-cli)(?:\.exe)?(?![\w.-])/gi, flag: 'a', attached: false },
  { re: /(?<![\w.-])sshpass(?![\w.-])/gi, flag: 'p', attached: true },
  { re: /(?<![\w.-])(?:psexec|psexec64|paexec)(?:\.exe)?(?![\w.-])/gi, flag: 'p', attached: false },
  { re: /(?<![\w.-])(?:mongo|mongosh|mongodump|mongorestore|mongoexport|mongoimport)(?:\.exe)?(?![\w.-])/gi, flag: 'p', attached: false },
  { re: /(?<![\w.-])(?:docker|podman|nerdctl|buildah|skopeo|oras|az|oc|cf)(?:\.exe)?(?![\w.-])/gi, flag: 'p', attached: false, sub: /(?<![\w-])login(?![\w-])/i }
]);

/**
 * 统一凭据规则：find(text) 返回 { start, end } 需替换的凭据片段（只覆盖密钥本体，保留键名与上下文）
 */
export const CREDENTIAL_RULES = Object.freeze([
  {
    id: 'private_key',
    label: '私钥',
    find(text) {
      const out = [];
      const re = new RegExp(PEM_BLOCK_RE.source, 'g');
      let m;
      while ((m = re.exec(text)) !== null) {
        const firstLine = m[0].split(/\r?\n/, 1)[0] || '';
        if (!LINE_PLACEHOLDER_RE.test(firstLine)) out.push({ start: m.index, end: m.index + m[0].length });
      }
      // 缺少结尾标记或经小写归一化的私钥头（头部与正文之间允许空格）
      const headRe = /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----[ \t]*(?:\r?\n)?[A-Za-z0-9+/=]{16,}(?:\r?\n[A-Za-z0-9+/=]+)*/gi;
      while ((m = headRe.exec(text)) !== null) {
        if (!out.some((s) => m.index >= s.start && m.index < s.end)) {
          out.push({ start: m.index, end: m.index + m[0].length });
        }
      }
      return out;
    }
  },
  {
    id: 'platform_token',
    label: '令牌',
    find(text) {
      const out = [];
      // 前缀不区分大小写：报错文本经小写归一化后仍能识别
      const patterns = [
        /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{20,}(?![A-Za-z0-9_])/gi,
        /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{30,}(?![A-Za-z0-9_])/gi,
        /(?<![A-Za-z0-9_-])xox[baprs]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9-])/gi,
        /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?![A-Za-z0-9_-])/gi,
        /(?<![A-Za-z0-9_-])npm_[A-Za-z0-9]{30,}(?![A-Za-z0-9_-])/gi
      ];
      for (const re of patterns) {
        let m;
        while ((m = re.exec(text)) !== null) {
          if (!SECRET_PLACEHOLDER_RE.test(m[0])) out.push({ start: m.index, end: m.index + m[0].length });
        }
      }
      return out;
    }
  },
  {
    id: 'cloud_key',
    label: '密钥',
    find(text) {
      const out = [];
      const patterns = [
        /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35,}(?![A-Za-z0-9_-])/gi,
        /(?<![A-Za-z0-9_-])sk-(?:proj-|ant-|svcacct-)?[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_-])/g,
        /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Za-z]{16}(?![A-Za-z0-9])/gi,
        // 腾讯云 SecretId（AKID + 32 位）与阿里云 AccessKeyId（LTAI + 12～30 位）
        /(?<![A-Za-z0-9])AKID[0-9A-Za-z]{32}(?![A-Za-z0-9])/g,
        /(?<![A-Za-z0-9])LTAI[0-9A-Za-z]{12,30}(?![A-Za-z0-9])/g
      ];
      for (const re of patterns) {
        let m;
        while ((m = re.exec(text)) !== null) {
          const token = m[0];
          if (SECRET_PLACEHOLDER_RE.test(token)) continue;
          // AKIA / ASIA 原样为全大写；小写或混写形式（归一化残留）要求后 16 位至少含 2 个数字，避免普通单词误报
          if (/^(?:akia|asia)/i.test(token) && token !== token.toUpperCase() && (token.slice(4).match(/\d/g) || []).length < 2) continue;
          out.push({ start: m.index, end: m.index + token.length });
        }
      }
      return out;
    }
  },
  {
    id: 'bearer_token',
    label: '令牌',
    find(text) {
      const out = [];
      const re = /\b(?:Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{16,})/gi;
      let m;
      while ((m = re.exec(text)) !== null) {
        const token = m[1];
        if (SECRET_PLACEHOLDER_RE.test(token) || token.startsWith(REDACTED_MARK_PREFIX)) continue;
        // 只有字母的长单词（如 Basic authenticationSchemeHandler）不是令牌：要求含数字或 base64 / URL 安全符号，或足够长；
        // Basic 后的纯字母串能按 base64 解出「用户:口令」时同样算凭据
        if (!/[\d+/=._~-]/.test(token) && token.length < 40 && !isBasicAuthPayload(token)) continue;
        const start = m.index + m[0].length - token.length;
        out.push({ start, end: start + token.length });
      }
      return out;
    }
  },
  {
    id: 'url_credentials',
    label: '连接串',
    find(text) {
      const out = [];
      if (!text.includes('://')) return out;
      // 协议名限长并锚定在词首，长文本上保持线性耗时；用户名允许为空（redis://:口令@主机）
      const re = /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/([^\s:@/'"`]*):([^\s@/'"`]+)@/g;
      let m;
      while ((m = re.exec(text)) !== null) {
        const pwd = m[2];
        if (pwd.length < 3 || isReferenceOrPlaceholder(pwd)) continue;
        const start = m.index + m[0].length - 1 - pwd.length;
        out.push({ start, end: start + pwd.length });
      }
      return out;
    }
  },
  {
    id: 'connection_string_password',
    label: '连接串',
    find(text) {
      const out = [];
      if (!CONN_CONTEXT_RE.test(text)) return out;
      const re = /(?<![A-Za-z0-9_])(?:password|pwd)\s*=\s*(?:"([^"\r\n]{3,256})"|'([^'\r\n]{3,256})'|([^;'"`\s\u2018-\u201f\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]{3,}))/gi;
      let m;
      while ((m = re.exec(text)) !== null) {
        let raw = String(m[1] ?? m[2] ?? m[3]);
        const rawStart = m.index + m[0].length - raw.length - (m[3] === undefined ? 1 : 0);
        // 逗号分隔的连接串（Redis：主机:端口,password=X,defaultDatabase=0）取值在逗号处截止
        if (m[3] !== undefined && text[m.index - 1] === ',') raw = raw.split(',')[0];
        // 去掉二次转义引号留下的结尾反斜杠（Password=X\";）
        const value = raw.replace(/\\+$/, '');
        if (value.length < 3) continue;
        // 取值是代码（Password = request.Password、Password = password）时不算
        if (isReferenceOrPlaceholder(value) || /[()[\]{}|$\\]/.test(value) || /\s{2,}/.test(value) || value.trim().split(/\s+/).length > 3 || IDENTIFIER_VALUE_RE.test(value)) continue;
        out.push({ start: rawStart, end: rawStart + value.length });
      }
      return out;
    }
  },
  {
    id: 'secret_assignment',
    label: '口令',
    find(text) {
      const out = [];
      // 键名锚定在词首（线性耗时）；支持 = : => := 与全角冒号、等号；取值可带引号
      // 二次转义的 JSON（\"password\":\"X\"）同样识别；不带引号的取值在中文字符处截止
      const re = /(?<![\w.$-])([A-Za-z_$][\w.$:-]{0,79})(\\?["']?)[ \t]*(?:=>|:=|[:=：＝])[ \t]*(?:\\?(["'`])([^"'`\r\n\\]{1,256})\\?\3|([^\s"'`;,&)}\]\\\u2018-\u201f\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]+))/g;
      let m;
      while ((m = re.exec(text)) !== null) {
        // 下一轮从键名之后继续扫：带引号的取值里可能还嵌着键值对（"ConnectionString": "...,password=X,..."）
        const matchIndex = m.index;
        re.lastIndex = matchIndex + m[1].length;
        const kind = credentialKeyKind(m[1]);
        if (!kind) continue;
        const quoted = m[4] !== undefined;
        const value = quoted ? m[4] : m[5];
        if (m[2] && /["']$/.test(m[2])) {
          // 键名带引号时，前面是「?」的是三元表达式（cond ? 'a-pass' : 'a-fail'），不是键值对
          const before = text.slice(Math.max(0, matchIndex - 4), matchIndex);
          if (/\?\s*\\?["']$/.test(before)) continue;
        }
        if (!quoted) {
          // 裸写的 pass / pwd 加冒号多见于测试报告（Step 1 PASS: ...），只认带引号的取值或等号赋值
          if (/^(?:pass|pwd)$/i.test(m[1]) && !/=/.test(m[0].slice(m[1].length + m[2].length))) continue;
          // 取值后紧跟运算符的是代码表达式（auditPass = violations === 0 && ...）
          const after = text.slice(matchIndex + m[0].length, matchIndex + m[0].length + 4);
          if (/^[ \t]*(?:&&|\|\||[=!<>]=|[?+<>]|\.[A-Za-z_])/.test(after)) continue;
        }
        if (!looksLikeSecretValue(value, { kind })) continue;
        const start = quoted ? matchIndex + m[0].lastIndexOf(value) : matchIndex + m[0].length - value.length;
        out.push({ start, end: start + value.length });
      }
      return out;
    }
  },
  {
    id: 'cli_secret_flag',
    label: '口令',
    find(text) {
      const out = [];
      // 长参数与 PowerShell / Go 风格参数：--password X、--db-password=X、-Password 'X'、-NuGetApiKey X、-storepass X
      const re = /(?<![\w-])(-{1,2})([A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*)(?:[ \t]*[=:][ \t]*|[ \t]+)(?=[^\s-])/g;
      let m;
      while ((m = re.exec(text)) !== null) {
        const name = m[2];
        if (m[1] === '-' && name.length < 3) continue;
        const kind = credentialKeyKind(name, { forParam: true });
        if (!kind) continue;
        const arg = readArgValue(text, m.index + m[0].length);
        if (!arg) continue;
        if (!looksLikeSecretValue(arg.value, kind === 'password' ? { kind, minLength: 4, strong: true } : { kind, minLength: 4 })) continue;
        out.push({ start: arg.start, end: arg.start + arg.value.length });
      }
      // Windows 斜杠参数：/p:X、/pass:X、/pwd:X（msbuild 的 /p:名称=值 不算）
      const slashRe = /(?<![\w/\\:.])\/(?:p|pass|pwd|password|passwd)[:=](?=\S)/gi;
      while ((m = slashRe.exec(text)) !== null) {
        const arg = readArgValue(text, m.index + m[0].length);
        if (!arg || arg.value.includes('=')) continue;
        if (!looksLikeSecretValue(arg.value, { kind: 'password', minLength: 4, strong: true })) continue;
        out.push({ start: arg.start, end: arg.start + arg.value.length });
      }
      // openssl 的 -pass / -passin / -passout pass:X
      const opensslRe = /(?<![\w-])-pass(?:in|out)?[ \t]+["']?pass:/gi;
      while ((m = opensslRe.exec(text)) !== null) {
        const arg = readArgValue(text, m.index + m[0].length);
        if (!arg || !looksLikeSecretValue(arg.value.replace(/["']$/, ''), { kind: 'password', minLength: 3, strong: true })) continue;
        const value = arg.value.replace(/["']$/, '');
        out.push({ start: arg.start, end: arg.start + value.length });
      }
      return out;
    }
  },
  {
    id: 'cli_short_password',
    label: '口令',
    find(text) {
      const out = [];
      for (const spec of COMMAND_SHORT_PASSWORD_FLAGS) {
        const re = new RegExp(spec.re.source, spec.re.flags);
        let m;
        while ((m = re.exec(text)) !== null) {
          const from = m.index + m[0].length;
          const to = statementEnd(text, from);
          const segment = text.slice(from, to);
          // 同一语句里后面再出现的命令名，其参数段是本段的后缀：一次扫完，保持线性耗时
          re.lastIndex = Math.max(re.lastIndex, to);
          if (spec.sub && !spec.sub.test(segment)) continue;
          const flagRe = new RegExp(`(?<![\\w-])-${spec.flag}(${spec.attached ? '(?=[^\\s-])|' : ''}[ \\t]+(?=[^\\s-]))`, 'g');
          let f;
          while ((f = flagRe.exec(segment)) !== null) {
            const arg = readArgValue(segment, f.index + f[0].length);
            if (!arg) continue;
            const separated = f[1].length > 0;
            const strong = !(separated && spec.weakSeparated);
            if (!looksLikeSecretValue(arg.value, { kind: 'password', minLength: 4, strong })) continue;
            out.push({ start: from + arg.start, end: from + arg.start + arg.value.length });
          }
          re.lastIndex = Math.max(re.lastIndex, to);
        }
      }
      // curl / wget 的 -u 用户:口令、--user 用户:口令（只脱敏冒号后的口令）；smbclient 的 -U 用户%口令
      const userRe = /(?<![\w.\\/-])(?:curl|curl\.exe|smbclient|rpcclient)(?![\w.-])/gi;
      let m;
      while ((m = userRe.exec(text)) !== null) {
        const from = m.index + m[0].length;
        const to = statementEnd(text, from);
        const segment = text.slice(from, to);
        const isSmb = /^(?:smbclient|rpcclient)$/i.test(m[0]);
        const optRe = isSmb ? /(?<![\w-])(?:-U|--user)(?:[ \t]+|=)(?=\S)/g : /(?<![\w-])(?:-u|-U|--user|--proxy-user)(?:[ \t]+|=)?(?=[^\s-])/g;
        let f;
        while ((f = optRe.exec(segment)) !== null) {
          const arg = readArgValue(segment, f.index + f[0].length);
          if (!arg) continue;
          const sepIdx = arg.value.indexOf(isSmb ? '%' : ':');
          if (sepIdx <= 0) continue;
          const pwd = arg.value.slice(sepIdx + 1);
          if (pwd.length < 3 || isReferenceOrPlaceholder(pwd) || /^\$/.test(pwd)) continue;
          const start = from + arg.start + sepIdx + 1;
          out.push({ start, end: start + pwd.length });
        }
        userRe.lastIndex = Math.max(userRe.lastIndex, to);
      }
      return out;
    }
  },
  {
    id: 'plaintext_secure_string',
    label: '口令',
    find(text) {
      const out = [];
      // ConvertTo-SecureString '明文' -AsPlainText（含 -String 写法与管道写法 '明文' | ConvertTo-SecureString -AsPlainText）
      if (!/-AsPlainText/i.test(text)) return out;
      const re = /ConvertTo-SecureString/gi;
      let m;
      let boundary = 0;
      while ((m = re.exec(text)) !== null) {
        // 语句起点向前最多看 4 KB，且不早于上一条已处理语句的终点（保持线性耗时）
        const floor = Math.max(boundary, m.index - 4096);
        const back = text.slice(floor, m.index);
        const stmtStart = floor + Math.max(0, ...['\n', ';', '\r'].map((c) => back.lastIndexOf(c) + 1));
        const stmtEnd = (() => {
          const re2 = /\r|\n|;|\|/g;
          re2.lastIndex = m.index + m[0].length;
          const e = re2.exec(text);
          return e ? e.index : text.length;
        })();
        const tail = text.slice(m.index + m[0].length, stmtEnd);
        boundary = stmtEnd;
        re.lastIndex = Math.max(re.lastIndex, stmtEnd);
        if (!/(?<![\w-])-AsPlainText(?![\w-])/i.test(tail)) continue;
        const pushLiteral = (value, start) => {
          if (!value || value.startsWith('$') || isReferenceOrPlaceholder(value) || value.length < 3) return;
          out.push({ start, end: start + value.length });
        };
        const litRe = /(["'])([^"'\r\n]{1,256})\1|(?<![\w-])-String[ \t]+([^\s"'`;|]+)/g;
        let l;
        while ((l = litRe.exec(tail)) !== null) {
          const base = m.index + m[0].length + l.index;
          if (l[2] !== undefined) pushLiteral(l[2], base + 1);
          else if (l[3] !== undefined) pushLiteral(l[3], base + l[0].length - l[3].length);
        }
        const head = text.slice(stmtStart, m.index);
        const pipe = /(["'])([^"'\r\n]{1,256})\1[ \t]*\|[ \t]*$/.exec(head);
        if (pipe) pushLiteral(pipe[2], stmtStart + pipe.index + 1);
      }
      return out;
    }
  },
  {
    id: 'zh_label_password',
    label: '口令',
    find(text) {
      const out = [];
      // 中文标签：密码是 X、密码：X、口令 X、密钥=X、令牌为 X（取值必须是 ASCII，排除「密码错误」「令牌数」等普通说法）
      // 取值必须以字母、数字或常见口令符号开头（排除 "密码" [ref=..]、密钥/token、\n 转义等界面与说明文字）；
      // 没有「是 / 为 / 冒号 / 等号」连接时还要求含数字（排除「请选择密钥 fde-keypair」「SSH密钥 management」）
      const re = /(?:密码|口令|密钥|秘钥|令牌)[ \t]*(是|为|[:：=＝])?[ \t]*(?=[A-Za-z0-9!@#$%^&*_+~])/g;
      let m;
      while ((m = re.exec(text)) !== null) {
        const pos = m.index + m[0].length;
        const run = /^[A-Za-z0-9!@#$%^&*_+.~?=:-]+/.exec(text.slice(pos, pos + 256));
        if (!run) continue;
        const value = run[0].replace(/[.:,?]+$/, '');
        if (!value || value.includes('=')) continue;
        if (!m[1] && !/\d/.test(value)) continue;
        if (!looksLikeSecretValue(value, { kind: 'password' })) continue;
        out.push({ start: pos, end: pos + value.length });
      }
      return out;
    }
  }
]);

/**
 * 特征明确、不依赖上下文的规则（平台令牌、云厂商密钥、私钥、Bearer、带凭据 URL）：二进制内容（数据库文件字节）里也不会因相邻字段拼接误报
 */
export const STRUCTURAL_CREDENTIAL_RULE_IDS = Object.freeze(['private_key', 'platform_token', 'cloud_key', 'bearer_token', 'url_credentials']);

function collectCredentialSpans(text, onlyRuleIds = null) {
  const spans = [];
  for (const rule of CREDENTIAL_RULES) {
    if (onlyRuleIds && !onlyRuleIds.includes(rule.id)) continue;
    let found = [];
    try {
      found = rule.find(text);
    } catch {
      found = [];
    }
    for (const span of found) {
      if (span && span.end > span.start) spans.push({ ...span, id: rule.id, label: rule.label });
    }
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span.start < last.end) {
      if (span.end > last.end) last.end = span.end;
      continue;
    }
    merged.push({ ...span });
  }
  return merged;
}

/**
 * 查找文本中的凭据片段（返回规则编号、类别与位置；不返回凭据原文）；only 为规则编号数组时只跑这些规则
 */
export function findCredentials(text, { only = null } = {}) {
  try {
    if (text === null || text === undefined) return [];
    const raw = typeof text === 'string' ? text : String(text);
    if (!raw) return [];
    return collectCredentialSpans(raw, Array.isArray(only) ? only : null).map(({ id, label, start, end }) => ({ id, label, start, end }));
  } catch {
    return [];
  }
}

/**
 * 判断文本是否含凭据（返回首个命中的类别，未命中返回空串）
 */
export function detectCredentialLabel(text) {
  const found = findCredentials(text);
  return found.length > 0 ? found[0].label : '';
}

/**
 * 统一凭据脱敏：把凭据本体替换为「[已脱敏:类别]」，保留键名与上下文供归因与检索
 * 返回 { text, count, labels }
 */
export function redactCredentials(text) {
  try {
    if (text === null || text === undefined) return { text: '', count: 0, labels: [] };
    const raw = typeof text === 'string' ? text : String(text);
    if (!raw) return { text: '', count: 0, labels: [] };
    const spans = collectCredentialSpans(raw);
    if (spans.length === 0) return { text: raw, count: 0, labels: [] };
    let out = '';
    let cursor = 0;
    for (const span of spans) {
      out += raw.slice(cursor, span.start) + `${REDACTED_MARK_PREFIX}:${span.label}]`;
      cursor = span.end;
    }
    out += raw.slice(cursor);
    return { text: out, count: spans.length, labels: [...new Set(spans.map((s) => s.label))] };
  } catch {
    return { text: typeof text === 'string' ? text : '', count: 0, labels: [] };
  }
}

/**
 * 只返回脱敏后的文本（便捷封装）
 */
export function redactCredentialText(text) {
  return redactCredentials(text).text;
}

// 预热样本：带上各条规则的锚点（私钥头、平台令牌与云厂商密钥前缀、Bearer / Basic、带凭据 URL、连接串、赋值、
// 长短参数与命令名、明文 SecureString、中文标签），取值都是占位，只为让每条规则的正则都执行到。
// V8 按目标字符串是单字节还是双字节分别编译正则，纯 ASCII 与含中文的样本各跑一遍
const WARMUP_ASCII_SAMPLE = [
  '-----BEGIN PRIVATE KEY-----', 'ghp_x github_pat_x xoxb-x eyJx.eyJx.x npm_x AIzaX sk-x AKIAX ASIAX AKIDX LTAIX',
  'Authorization: Bearer x Basic y', 'redis://u:p@h', 'Server=h;User Id=u;Password=x;', 'password=x api_key: y token => z',
  '--password x -Password x /p:x -pass pass:x', 'sqlcmd -P x; mysql -px; redis-cli -a x; docker login -p x; curl -u u:p h',
  "ConvertTo-SecureString 'x' -AsPlainText"
].join('\n');
const WARMUP_SAMPLES = Object.freeze([WARMUP_ASCII_SAMPLE, `${WARMUP_ASCII_SAMPLE}\n密码是 x 口令：y`]);
let credentialRulesWarm = false;

/**
 * 预热统一凭据规则（每个进程一次）：规则里的正则在进程里首次执行时编译、再次执行时升级为本地代码，合计约 1–2 ms。
 * 钩子在毫秒级预算里先调用一次，把这部分与模块加载同类的一次性开销与按条脱敏的耗时分开计；返回本次是否实际执行了预热
 */
export function warmUpCredentialRules() {
  if (credentialRulesWarm) return false;
  credentialRulesWarm = true;
  try {
    for (const sample of WARMUP_SAMPLES) {
      for (let i = 0; i < 2; i += 1) collectCredentialSpans(sample);
    }
  } catch {
    // 预热失败不影响之后的脱敏
  }
  return true;
}

/**
 * 把一组片段（相对于原文的位置）替换为「[已脱敏:类别]」
 */
function applyCredentialSpans(raw, spans) {
  if (!Array.isArray(spans) || spans.length === 0) return raw;
  let out = '';
  let cursor = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    out += raw.slice(cursor, span.start) + `${REDACTED_MARK_PREFIX}:${span.label}]`;
    cursor = span.end;
  }
  return out + raw.slice(cursor);
}

function mergeSpanList(spans) {
  const sorted = spans.filter((s) => s && s.end > s.start).sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last && span.start < last.end) {
      if (span.end > last.end) last.end = span.end;
      continue;
    }
    merged.push({ ...span });
  }
  return merged;
}

const CONTEXT_TRIGGER_KIND_ORDER = Object.freeze({ command: 0, keyword: 1, path: 2 });

/**
 * 触发器连同所属记忆的标题、正文合并识别（「-P 口令」这类只有连同命令语境才认得出的写法）：
 * 逐条单独识别之外，把标题、正文与各条触发器依次拼成一段（换行与制表符按空格算，同一条记忆视为同一段语境）再识别一次，
 * 落在某条触发器上的片段算作该触发器的凭据。values 为触发器取值数组（调用方按命令、关键词、路径的顺序给出），
 * 返回与 values 一一对应的片段数组（位置相对于各自取值，空数组表示没有凭据）。
 * 线索入库、MCP 拒收、库内清洗与扫描共用这一口径
 */
export function findContextualTriggerCredentials({ title = '', body = '' } = {}, values = []) {
  const list = (Array.isArray(values) ? values : []).map((v) => (typeof v === 'string' ? v : String(v ?? '')));
  const out = list.map(() => []);
  try {
    list.forEach((v, i) => {
      if (v) out[i] = collectCredentialSpans(v).map(({ start, end, label }) => ({ start, end, label }));
    });
    const flat = (s) => String(s ?? '').replace(/[\r\n\t\f\v]/g, ' ');
    let text = [flat(title), flat(body)].filter((s) => s.trim()).join(' ');
    if (!text.trim()) return out;
    const regions = [];
    list.forEach((v, i) => {
      if (!v) return;
      text += ' ';
      regions.push({ i, start: text.length, end: text.length + v.length });
      text += flat(v);
    });
    if (regions.length === 0) return out;
    for (const span of collectCredentialSpans(text)) {
      for (const r of regions) {
        if (span.end > r.start && span.start < r.end) {
          out[r.i].push({ start: Math.max(r.start, span.start) - r.start, end: Math.min(r.end, span.end) - r.start, label: span.label });
        }
      }
    }
    return out.map(mergeSpanList);
  } catch {
    return out;
  }
}

/**
 * 按合并口径脱敏一组触发器取值（返回与 values 一一对应的脱敏后取值；凭据本体替换为「[已脱敏:类别]」）
 */
export function redactTriggerValuesInContext(context = {}, values = []) {
  const list = (Array.isArray(values) ? values : []).map((v) => (typeof v === 'string' ? v : String(v ?? '')));
  const spans = findContextualTriggerCredentials(context, list);
  return list.map((v, i) => applyCredentialSpans(v, spans[i]));
}

/**
 * 记忆形状的对象（标题 + 正文 + 触发器，如修订快照、提案草案、提炼会话写回的提案）：按合并口径脱敏其中的触发器取值。
 * 送达索引条目（带 bodyFull 字段）只带截断后的正文，其触发器在库里已按全文核对过，这里不重复按截断正文核对
 * 返回 { node, count, labels }（没有改动时 node 为原对象）
 */
function redactMemoryLikeTriggers(node) {
  const none = { node, count: 0, labels: [] };
  if (!node || typeof node !== 'object' || Array.isArray(node)) return none;
  if (Object.prototype.hasOwnProperty.call(node, 'bodyFull')) return none;
  const title = typeof node.title === 'string' ? node.title : '';
  if (!title.trim()) return none;
  const body = [node.body, node.guidance].find((v) => typeof v === 'string' && v.trim()) || '';
  const refs = [];
  if (Array.isArray(node.triggers)) {
    node.triggers.forEach((t, i) => {
      const kind = String(t?.kind || '');
      if (t && typeof t === 'object' && kind in CONTEXT_TRIGGER_KIND_ORDER && typeof t.value === 'string') {
        refs.push({ src: 'triggers', i, rank: CONTEXT_TRIGGER_KIND_ORDER[kind], value: t.value });
      }
    });
  }
  for (const [key, kind] of [['commands', 'command'], ['keywords', 'keyword'], ['pathGlobs', 'path'], ['paths', 'path']]) {
    if (!Array.isArray(node[key])) continue;
    node[key].forEach((v, i) => {
      if (typeof v === 'string') refs.push({ src: key, i, rank: CONTEXT_TRIGGER_KIND_ORDER[kind], value: v });
    });
  }
  if (refs.length === 0) return none;
  refs.sort((a, b) => a.rank - b.rank);
  const spans = findContextualTriggerCredentials({ title, body }, refs.map((r) => r.value));
  let count = 0;
  const labels = new Set();
  let out = null;
  refs.forEach((ref, k) => {
    if (spans[k].length === 0) return;
    if (!out) out = { ...node };
    if (out[ref.src] === node[ref.src]) out[ref.src] = node[ref.src].slice();
    const redacted = applyCredentialSpans(ref.value, spans[k]);
    if (ref.src === 'triggers') out.triggers[ref.i] = { ...out.triggers[ref.i], value: redacted };
    else out[ref.src][ref.i] = redacted;
    count += spans[k].length;
    for (const s of spans[k]) labels.add(s.label);
  });
  return out ? { node: out, count, labels: [...labels] } : none;
}

/**
 * 键名像口令、密钥、令牌（与 secret_assignment 同一套键名判断）时，取值按凭据判断：与「"键": "值"」写法的口径一致
 * （带引号的取值不含引号、反斜杠与换行，最长 256 字；口令类键名的纯数字取值也算）。返回类别标签或空串
 */
function keyedCredentialLabel(key, value) {
  let text;
  if (typeof value === 'string') text = value;
  else if (typeof value === 'number' && Number.isFinite(value)) text = String(value);
  else return '';
  if (!text || text.length > 256 || /[\r\n"'`\\]/.test(text)) return '';
  const kind = credentialKeyKind(key);
  if (!kind) return '';
  return looksLikeSecretValue(text, { kind }) ? '口令' : '';
}

/**
 * 深度克隆并对对象/数组执行统一凭据脱敏（不修改入参，防循环引用）：
 * - 全部字符串按统一规则逐个脱敏；
 * - 键名像口令、密钥、令牌（DB_PASSWORD、apiToken、client_secret 等）时取值整体按凭据判断，与文本里「"键": "值"」的口径一致；
 * - 键名本身含凭据的同样脱敏（撞名时加「#序号」后缀，不丢取值）；
 * - 记忆形状的对象（标题 + 正文 + 触发器）里的触发器连同标题、正文合并识别。
 * 线索、提案入库与库、文件的扫描清洗共用这一口径。返回 { value, count, labels }
 */
export function redactCredentialsDeep(value) {
  let count = 0;
  const labels = new Set();
  const walk = (node, depth, ancestors) => {
    if (typeof node === 'string') {
      const res = redactCredentials(node);
      count += res.count;
      for (const l of res.labels) labels.add(l);
      return res.text;
    }
    if (node === null || node === undefined || typeof node !== 'object') return node;
    if (ancestors.has(node) || depth >= MAX_REDACT_DEPTH) return Array.isArray(node) ? [] : {};
    ancestors.add(node);
    try {
      if (Array.isArray(node)) return node.map((item) => walk(item, depth + 1, ancestors));
      const ctx = redactMemoryLikeTriggers(node);
      count += ctx.count;
      for (const l of ctx.labels) labels.add(l);
      const src = ctx.node;
      const out = {};
      for (const [key, val] of Object.entries(src)) {
        if (FORBIDDEN_CLONE_KEYS.has(key)) continue;
        let outKey = key;
        const keyRes = redactCredentials(key);
        if (keyRes.count > 0) {
          count += keyRes.count;
          for (const l of keyRes.labels) labels.add(l);
          outKey = keyRes.text;
          for (let n = 2; Object.prototype.hasOwnProperty.call(out, outKey) || FORBIDDEN_CLONE_KEYS.has(outKey); n += 1) {
            outKey = `${keyRes.text}#${n}`;
          }
        }
        const keyedLabel = keyedCredentialLabel(key, val);
        if (keyedLabel) {
          count += 1;
          labels.add(keyedLabel);
          out[outKey] = `${REDACTED_MARK_PREFIX}:${keyedLabel}]`;
          continue;
        }
        out[outKey] = walk(val, depth + 1, ancestors);
      }
      return out;
    } finally {
      ancestors.delete(node);
    }
  };
  try {
    const out = walk(value, 0, new Set());
    return { value: out, count, labels: [...labels] };
  } catch {
    return { value, count: 0, labels: [] };
  }
}

/**
 * 面向本地全文检索索引（search-fts.db）的仅凭据脱敏：
 * - 移除 Bidi 控制符与 \u0000/\u0001/\u0002 控制符；
 * - 将全部明文凭据（sk-、ghp_/github_pat_、AIza、PEM 私钥块）与 conversation:// URI 替换为 [secret]；
 * - 显式保留个人路径，供本地检索匹配（对外诊断导出时仍使用 redactSensitiveText）。
 */
export function redactIndexSecrets(text, replacement = '[secret]') {
  try {
    if (text === null || text === undefined) return '';
    const raw = typeof text === 'string' ? text : String(text);
    if (!raw) return '';
    const token = typeof replacement === 'string' && replacement ? replacement : '[secret]';

    let out = raw
      .replace(new RegExp(BIDI_CONTROL_RE.source, BIDI_CONTROL_RE.flags), '')
      .replace(/[\u0000\u0001\u0002]/g, '');

    out = out.replace(new RegExp(PEM_BLOCK_RE.source, PEM_BLOCK_RE.flags), token);
    for (const spec of SECRET_PATTERNS) {
      out = out.replace(new RegExp(spec.re.source, spec.re.flags), token);
    }
    for (const extraRe of INDEX_EXTRA_SECRET_PATTERNS) {
      out = out.replace(new RegExp(extraRe.source, extraRe.flags), token);
    }
    out = out.replace(new RegExp(CONVERSATION_URI_RE.source, CONVERSATION_URI_RE.flags), token);
    return out;
  } catch {
    return typeof text === 'string' ? text : '';
  }
}
