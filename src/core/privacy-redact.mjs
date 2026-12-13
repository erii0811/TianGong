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
// 通用隐私脱敏（诊断导出、本地检索索引）出错时整段换成的占位：不把没处理过的原文送出或写入索引
export const SENSITIVE_REDACTION_ERROR_TEXT = '<REDACTED_ON_ERROR>';

/**
 * 脱敏出错时的安全取值：字符串整段换成占位，数组与对象换成空容器（不送出没处理过的内容），其余原样
 */
function failSafeValue(value, placeholder) {
  if (typeof value === 'string') return placeholder;
  if (Array.isArray(value)) return [];
  if (value && typeof value === 'object') return {};
  return value;
}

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
    // 出错时不返回原文：整段换成占位，调用方照常继续
    return SENSITIVE_REDACTION_ERROR_TEXT;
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
    // 出错时不返回原对象：字符串换成占位，对象与数组换成空容器
    return failSafeValue(value, SENSITIVE_REDACTION_ERROR_TEXT);
  }
}

// =============================================================================
// 演进数据统一凭据规则（线索、即时记忆、提案证据入库前脱敏与存量扫描共用）
// 覆盖四类：密钥（私钥/云厂商密钥）、令牌（平台令牌/JWT/Bearer）、口令（赋值/命令行参数）、连接串（含密码的连接串与带凭据 URL）
// =============================================================================

export const REDACTED_MARK_PREFIX = '[已脱敏';
// 识别出错（某条规则抛错）时的类别与占位：送给模型与入库的文本整段换成占位说明，识别结果按整段含凭据处理（拒收、计入扫描、
// 不作为触发器），清洗不改写原文、报失败；任何情况下都不把原文当作「没有凭据」原样返回
export const REDACTION_ERROR_ID = 'redaction_error';
export const REDACTION_ERROR_LABEL = '凭据（识别出错）';
export const REDACTION_ERROR_TEXT = `${REDACTED_MARK_PREFIX}:${REDACTION_ERROR_LABEL}]`;

/**
 * 键名分两类：口令类（password / passwd / passphrase / passcode，以及独立成词的 pass、pwd）与密钥令牌类（token / key / secret / credential）
 */
const PASSWORD_KEY_ENDINGS = ['password', 'passwd', 'passphrase', 'passcode'];
const SECRET_KEY_ENDINGS = [
  'secret', 'secretkey', 'clientsecret', 'apisecret',
  'apikey', 'accesskey', 'accountkey', 'privatekey', 'authkey', 'masterkey', 'encryptionkey', 'signingkey',
  'token', 'accesstoken', 'authtoken', 'apitoken', 'bearertoken', 'refreshtoken', 'sessiontoken',
  'csrftoken', 'idtoken', 'credential', 'credentials'
];
// pass / pwd 只在独立成词时算口令键：DB_PASS、MYSQL_PWD、dbPass、--pass 算；bypass、compass 不算
const SHORT_PASSWORD_KEY_RE = /(?:^|[^A-Za-z])(?:pass|pwd)$/i;
const CAMEL_PASSWORD_KEY_RE = /[a-z0-9](?:Pass|PASS|Pwd|PWD)$/;
// keytool 一类的口令参数：-storepass、-keypass、-srcstorepass、-destkeypass、-new
const KEYTOOL_PASSWORD_PARAM_RE = /^(?:src|dest)?(?:store|key)pass$/i;
// 否定或交互类前缀的开关（--no-password、--skip-password、--without-password、--ask-pass、--prompt-password）不接收口令
const NEGATED_FLAG_KEY_RE = /^(?:no|skip|without|disable|ignore|ask|prompt)[-_]/i;
// 凭据键名（上面两类结尾、独立成词的 pass / pwd、keytool 的 storepass / keypass）一定含其中一个字母串
const CREDENTIAL_KEY_HINT_RE = /pass|pwd|secret|key|token|credential/i;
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
// 分隔符必须实际消耗字符，避免算法名前缀加长口令时在同一串字母上反复回溯。
const ALGORITHM_NAME_RE = /^(?:(?:AES|RSA|DSA|ECDSA|ED25519|HMAC|SHA|MD5|PBKDF2?|BCRYPT|SCRYPT|HKDF|DES|3DES|TOTP|HOTP|OTP|JWT|JWS|JWE|OAUTH2?|SSO|SAML|NTLM|KERBEROS)[A-Z0-9]*(?:[-_/][A-Z0-9]+)*|ARGON\w*(?:[-/][A-Z0-9]+(?:[-_/][A-Z0-9]+)*)?)$/i;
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
  if (NEGATED_FLAG_KEY_RE.test(raw)) return '';
  if (PASSWORD_KEY_ENDINGS.some((ending) => key.endsWith(ending))) return 'password';
  if (SHORT_PASSWORD_KEY_RE.test(raw) || CAMEL_PASSWORD_KEY_RE.test(raw)) return 'password';
  if (forParam && KEYTOOL_PASSWORD_PARAM_RE.test(raw)) return 'password';
  if (COUNTER_TOKEN_KEY_RE.test(key)) return '';
  if (forParam && /credentials?$/.test(key)) return '';
  if (SECRET_KEY_ENDINGS.some((ending) => key.endsWith(ending))) return 'secret';
  return '';
}

function isReferenceOrPlaceholder(value, literalStem = false) {
  return value.startsWith(REDACTED_MARK_PREFIX) ||
    CREDENTIAL_VALUE_SKIP_RE.test(value) ||
    CREDENTIAL_REFERENCE_RE.test(value) ||
    SECRET_PLACEHOLDER_RE.test(value) ||
    (!literalStem && MEMBER_ACCESS_RE.test(value)) ||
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

// 已定界口令按字符种类判断，不要求数字前后紧邻某种字母。
const PASSWORD_SYMBOL_RE = /[!@#$%^&*+~]/;
const VERSION_WORD_RE = /^\d*[A-Z]*[a-z]+\d*$/;
function mixedPassword(value) {
  return /\d/.test(value) && /[a-z]/i.test(value) &&
    ((/[a-z]/.test(value) && /[A-Z]/.test(value)) || PASSWORD_SYMBOL_RE.test(value) ||
      (!/\s/.test(value) && /^\D*\d+\D+\d/.test(value)));
}

// 汉字可能是字段值的一部分，也可能是说明。保留单独列举的字符、英文单词和版本号。
function mixedChinesePassword(value) {
  if (!/^[\t\x20-\x7e\u3400-\u4dbf\u4e00-\u9fff]+$/.test(value) || !mixedPassword(value)) return false;
  if (PASSWORD_SYMBOL_RE.test(value)) return true;
  const compact = value.replace(/[\s\u3400-\u4dbf\u4e00-\u9fff]/g, '');
  return compact.length * 2 >= value.length && !VERSION_WORD_RE.test(compact);
}

// 已定界的值中，分隔符前已有完整混排口令时，后续点号、斜杠、括号属于口令。
// 普通路径、成员名或索引表达式不能仅因扩展名、属性或下标中含数字而符合此条件。
function hasPasswordStem(value) {
  const end = value.search(/[.\\/[{]/);
  if (end < 6) return false;
  const stem = value.slice(0, end);
  return mixedPassword(stem) && !VERSION_WORD_RE.test(stem);
}

// 标准与 URL 安全 Base64 都可带末尾填充。分别核对两套字母表，排除属性赋值中的等号。
function hasBase64Padding(value) {
  return value.endsWith('=') && value.length % 4 === 0 &&
    /^(?:[A-Za-z0-9+/]+|[A-Za-z0-9_-]+)={1,2}$/.test(value);
}

// &&、|| 也能连接布尔表达式。只放宽明确的 export、PowerShell 环境变量和命令开头的大写变量赋值。
function isShellAssignment(text, offset, assignment) {
  if (/^\$env:[A-Z_]\w*=$/i.test(assignment)) return true;
  if (!/^[A-Za-z_]\w*=$/.test(assignment)) return false;
  let i = offset;
  while (i && (text[i - 1] === ' ' || text[i - 1] === '\t')) i -= 1;
  if (i < offset && /(?:^|[^\w.-])export$/.test(text.slice(Math.max(0, i - 7), i))) return true;
  return /^[A-Z_][A-Z0-9_]*=$/.test(assignment) && (!i || /[;\r\n|&"'`>$：，。]/.test(text[i - 1]));
}

/**
 * 判断赋值/参数中的取值是否像真实凭据（排除占位符、变量引用、代码表达式、路径、标识符与常见非凭据词）
 * - kind 为 password（口令类键名）：纯数字也算（如 7166766）；字母取值要求大小写混合或至少 10 个字符
 * - kind 为 secret（密钥令牌类键名）：纯数字不算（计数字段），其余要求含数字或符号，或至少 20 个字符
 * - strong 为 true（命令行明确的口令参数，如 --password、-P、-AsPlainText 字面量）：只排除占位符与引用，不看强度
 * - quoted 为 true（取值写在引号里，是字面量）：括号是取值的一部分，不按函数调用排除
 */
function looksLikeSecretValue(rawValue, { kind = 'secret', minLength = 6, strong = false, quoted = false } = {}) {
  const value = String(rawValue || '').trim();
  if (value.length < minLength) return false;
  const passwordLiteral = kind === 'password' && quoted;
  const literalStem = passwordLiteral && hasPasswordStem(value);
  if (isReferenceOrPlaceholder(value, literalStem)) return false;
  // 较长的编码串也可能全是字母或以斜杠开头，不要按模板属性或文件路径排除。
  if (value.length >= 24 && hasBase64Padding(value)) return true;
  if (CJK_CHAR_RE.test(value) && !(passwordLiteral && mixedChinesePassword(value))) return false;
  if (/\s/.test(value)) {
    // 只在边界已知的字面量中接受空白。保留普通说明、变量、比较和调用表达式；
    // 不能按 ;、|、&& 切成若干段分别遮蔽，否则较短的末段会残留。
    if (!quoted || /[\r\n]|(?:^|\s)process\.env\./.test(value)) return false;
    const pieces = value.split(/\s+/);
    // 紧贴片段末尾的填充按整个字面量判断，独立的 == 或 === 仍是代码比较。
    const mixed = passwordLiteral && mixedPassword(value);
    if (pieces.some((part, i) => {
      if (/^\$[\w{]/.test(part)) return !i || !passwordLiteral || !mixedPassword(pieces[i - 1]) || !mixedPassword(part);
      if (!/[=!<>]=/.test(part)) return false;
      return !(part.length > 2 && part.endsWith('==') && !/[=!<>]=/.test(part.slice(0, -2)) &&
        (i === pieces.length - 1 || mixed));
    })) return false;
    const passwordWithNumber = kind === 'password' && pieces.length === 2 && /\d{3,}/.test(value);
    if (!passwordWithNumber && !pieces.some((part) => /[a-z]/i.test(part) && /[\d!@#$%^*+~]/.test(part))) return false;
  }
  // 括号：不带引号的取值含括号是函数调用或表达式（代码）；带引号的字面量里括号可以是口令的一部分（"Db6(pass)Kk"），
  // 但以括号开头（正则分组、元组）、函数调用形状（getPassword()）与正则量词（(a+)+$）仍按代码处理
  if (/[()]/.test(value) && (!quoted || /^\(/.test(value) || /^[A-Za-z_$][\w$.]*\(.*\)$/.test(value) || /\)[+*?{]|\(\?/.test(value))) return false;
  // 取反、选项、泛型与索引表达式仍排除；明确的口令字面量也可以从 ! 或 - 起笔。
  if (/^</.test(value) || (!literalStem && /[[{]/.test(value))) return false;
  if (/^[-!]/.test(value)) {
    const rest = value.slice(1);
    if (!passwordLiteral || value.startsWith('--') || !mixedPassword(rest) || BOOLEAN_FLAG_KEY_RE.test(rest) || isReferenceOrPlaceholder(rest, literalStem)) return false;
  }
  // 属性名加等号（:disabled=）是模板属性片段，不是凭据
  if (/^[A-Za-z_][A-Za-z_-]*=$/.test(value)) return false;
  if (!literalStem && looksLikePathValue(value)) return false;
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
 * Bearer / Basic 后面的取值是否形似令牌：
 * - 只有字母的长单词（Basic authenticationSchemeHandler）：40 字以上或能按 base64 解出「用户:口令」才算；
 * - 英文单词用连字符、斜杠、点或下划线连起来、又不含数字的说明文字（basic configuration/setup、
 *   bearer token-refresh-middleware）不算（各段都是小写词、首字母大写词或全大写缩写）；其余（含数字、base64 符号或大小写混排）算
 */
function looksLikeAuthToken(token) {
  if (/^[A-Za-z]+$/.test(token)) return token.length >= 40 || isBasicAuthPayload(token);
  if (!/\d/.test(token) && /^[A-Za-z]+(?:[-/._~][A-Za-z]+)+$/.test(token)) {
    const prose = token.split(/[-/._~]/).every((w) => /^[A-Z]?[a-z]+$/.test(w) || /^[A-Z]+$/.test(w));
    if (prose) return false;
  }
  return true;
}

/**
 * 在同一行内查找闭合引号。JSON 按反斜杠层数，PowerShell 按单双引号各自的转义规则。
 * 未知来源的命令行兼容反斜杠和反引号转义。找不到返回 -1。
 */
function findClosingQuote(text, from, close, max = text.length, escaped = 0, mode = 'command') {
  const end = Math.min(text.length, from + max);
  const escapable = close === '"' || close === "'";
  for (let j = from; j < end; j += 1) {
    const c = text[j];
    if (c === '\n' || c === '\r') return -1;
    if (mode === 'powershell') {
      if (close === '"' && c === '`' && !/[\r\n]/.test(text[j + 1])) j += 1;
      else if (c === close) {
        if (text[j + 1] !== close) return j;
        j += 1;
      }
      continue;
    }
    if (c !== close) continue;
    // JSON 每多包一层，n 个反斜杠加引号会变成 2n+1 个。只接受与开头同一层的
    // 引号，保留之前成对的字面反斜杠。每段反斜杠只由紧随的引号回看一次。
    if (!escapable && !escaped) return j;
    let k = j;
    while (k > from && text[k - 1] === '\\') k -= 1;
    if ((j - k) % (2 * (escaped + 1)) !== escaped) continue;
    if (mode === 'command' && escapable && k > from && text[k - 1] === '`') continue;
    return j;
  }
  return -1;
}

/**
 * 转义引号（\"…\" 或 \'…\'，JSON 字符串里的命令行）从 from 起在同一行、最多 max 个字符内的收尾位置（反斜杠所在下标），找不到返回 -1
 */
function findEscapedQuoteClose(text, from, quote, max = text.length) {
  const end = Math.min(text.length - 1, from + max);
  for (let j = from; j < end; j += 1) {
    const c = text[j];
    if (c === '\n' || c === '\r') return -1;
    if (c === '\\' && text[j + 1] === quote) return j;
  }
  return -1;
}

/**
 * 从 from 起找第一个语句分隔符（换行、;、|、&&、||；pipe 为 false 时 | 与 || 不算），用于把命令行参数限定在同一条命令里。
 * 同一行内成对的单引号、双引号与转义引号（\"…\"）里的分隔符是参数的一部分（-Q "select 1; select 2"、-H "Cookie: a=1; b=2"、
 * -i "a|b.sql"），跳过；引号在本行内不成对时按普通字符处理。一次扫完，线性耗时；limit 之前没找到返回 limit
 */
function statementEnd(text, from, { pipe = true, limit = text.length } = {}) {
  let i = from;
  // 同一行已经确认没有某种闭引号，后续遇到同类字符不能反复向后搜索。
  let unmatched = '';
  while (i < limit) {
    const c = text[i];
    if (c === '\n' || c === '\r' || c === ';') return i;
    if (c === '|') {
      if (pipe) return i;
      i += 1;
      continue;
    }
    if (c === '&' && text[i + 1] === '&') return i;
    if ((c === '"' || c === "'" || c === '`') && !unmatched.includes(c)) {
      const close = findClosingQuote(text, i + 1, c, limit - i - 1);
      if (close >= 0) {
        i = close + 1;
        continue;
      }
      unmatched += c;
    } else if (c === '\\' && (text[i + 1] === '"' || text[i + 1] === "'")) {
      const close = findEscapedQuoteClose(text, i + 2, text[i + 1], limit - i - 2);
      i = close >= 0 ? close + 2 : i + 2;
      continue;
    }
    i += 1;
  }
  return limit;
}

/**
 * pos 所在语句的起点（在 [floor, pos) 内按换行、;、&& 切分，| 不算，引号里的分隔符跳过）：供管道写法 'X' | ConvertTo-SecureString 回看
 */
function statementStartBefore(text, floor, pos) {
  let start = floor;
  for (;;) {
    const end = statementEnd(text, start, { pipe: false, limit: pos });
    if (end >= pos) return start;
    start = end + 1;
  }
}

/**
 * 参数已经由凭据键或选项定位。取同一行的完整字面量，日志在引号中途结束时也要保护已采到的部分。
 * 返回的 end 含闭合引号，脱敏范围只取 start 与 value.length。
 */
function readQuotedValue(text, pos, quote, escaped = 0, mode = 'command') {
  const start = pos + escaped + 1;
  const open = text[start - 1];
  let close;
  let end;
  if (open !== quote) {
    // 中文引号只包一层。再遇同一种开引号就结束本段，避免连续残缺标签反复扫描到行尾。
    end = start;
    while (end < text.length && text[end] !== open && text[end] !== quote && text[end] !== '\n' && text[end] !== '\r') end += 1;
    close = text[end] === quote ? end : -1;
  } else {
    close = findClosingQuote(text, start, quote, text.length, escaped, mode);
    end = close - escaped;
    if (close < 0) {
      end = start;
      while (end < text.length && text[end] !== '\n' && text[end] !== '\r') end += 1;
    }
  }
  if (end <= start) return null;
  const value = text.slice(start, end);
  // 缺少闭引号时排除普通短词和代码里的标签拼接、方法调用（"password=" + (...)、'password='.repeat(...)）。
  if (close < 0 && /^(?:[a-z]{1,9}$|['"]?[ \t]*\+[ \t]+|(?:[^'"]*['"])?\.[A-Za-z_$][\w$]*\()/i.test(value)) return null;
  return { value, start, end: close < 0 ? end : close + 1, quoted: true };
}

// 末尾标点可能很长。只从末尾向前找一次，避免未锚定的重复匹配。
function trimTokenEnd(value, punctuation) {
  let end = value.length;
  while (end && punctuation.includes(value[end - 1])) end -= 1;
  return value.slice(0, end);
}

/** 裸值按语法边界取全，不能把扫描窗口当成参数末尾。raw 保留结尾的 , : ] }。 */
function readArgValue(text, pos, { raw = false } = {}) {
  const ch = text[pos];
  if (ch === '\\' && (text[pos + 1] === '"' || text[pos + 1] === "'")) {
    return readQuotedValue(text, pos, text[pos + 1], 1);
  }
  if (ch === '"' || ch === "'" || ch === '`') return readQuotedValue(text, pos, ch);
  const m = /^[^\s"'`;|&<>)\u2018-\u201f\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]+/.exec(text.slice(pos));
  if (!m) return null;
  const value = raw ? m[0] : trimTokenEnd(m[0], ',:]}');
  return value ? { value, start: pos, end: pos + m[0].length, quoted: false } : null;
}

/**
 * 把 [from, to) 内的命令行参数按空白切成词（引号里的整段算一个词），最多 max 个。返回 [{ value, start, end, quoted }]
 */
function tokenizeArgs(text, from, to, max = 40) {
  const tokens = [];
  let i = from;
  while (i < to && tokens.length < max) {
    while (i < to && /\s/.test(text[i])) i += 1;
    if (i >= to) break;
    const arg = readArgValue(text, i, { raw: true });
    if (arg && (arg.end <= to || arg.quoted) && arg.end > i) {
      tokens.push(arg);
      i = arg.end;
      continue;
    }
    // 空引号或不成对的引号：到下一个空白为止算一个词
    const start = i;
    while (i < to && !/\s/.test(text[i])) i += 1;
    tokens.push({ value: text.slice(start, i), start, end: i, quoted: false });
  }
  return tokens;
}

// 语句与命令的起点字符：命令名紧跟其后时处在命令位置（换行、;、|、&、括号、花括号、反引号与引号）
const COMMAND_HEAD_CHARS = new Set(['\n', '\r', ';', '|', '&', '(', '{', '`', '"', "'"]);
const COMMAND_SCAN_MAX = 260;

// 命令行里的「词」只由 ASCII 可见字符组成：中文与全角标点（数据库：sqlcmd …、用sqlcmd -P …连接）按分隔处理
function isWordChar(c) {
  return c !== undefined && c.charCodeAt(0) < 0x80 && !/\s/.test(c) && !COMMAND_HEAD_CHARS.has(c);
}

// 须单独取下一词的选项。--user=x、-uroot 等已自带值；--non-interactive 等开关不占下一词。
// 合并短选项时仅允许无值开关排在前面。-4i 仍需要下一词，-4ifile 已给出文件名。
const SUDO_VALUE_OPTION = /^(?:-[AbEHikKlnPSsVv]*[CDghpRTrUut]|--(?:user|group|host|prompt|chdir|chroot|role|type|close-from|command-timeout|other-user))$/;
const SSH_VALUE_OPTION = /^-[1246AaCfGgKkMNnqsTtVvXxYy]*[BbcDEeFIiJLlmOopQRSWw]$/;
const COMMAND_WRAPPER_RE = /(?:^|[\\/])(?:sudo|env|ssh|docker|docker-compose|podman|nerdctl|kubectl|oc)(?:\.exe)?$/i;
const DATA_COMMAND_RE = /(?:^|[\\/])(?:echo|printf|git|scp|sftp|psql|mkdir|tar|cat|ls|which|where|whereis)(?:\.exe)?$/i;
const CONTAINER_VALUE_OPTION = /^(?:-[ditT]*[cefhlmnpuvwH]|--(?:config|context|host|kubeconfig|namespace|cluster|user|container|env|env-file|workdir|name|hostname|network|entrypoint|publish|volume|mount|label|platform|restart|add-host|runtime|userns|memory|project-name|file))$/;

function skipCommandOptions(words, from, takesValue) {
  let i = from;
  while (words[i]?.startsWith('-')) {
    const option = words[i++];
    if (option === '--') break;
    if (takesValue.test(option)) i += 1;
  }
  return i;
}

function commandWords(segment) {
  return (segment.match(/"[^"]*"|'[^']*'|\S+/g) || []).map((word) => word.replace(/^["']|["']$/g, ''));
}

// 成对引号、转义空白及紧挨它们的普通字符组成同一参数。路径里的反斜杠原样保留。
// 仅在引号外识别提示符，目录部分不能作为正在执行的程序或参数。
function commandPrefixWords(before) {
  const words = [];
  const segment = before.replace(/\b(?:ba|da|z|k)?sh(?:\.exe)?\s+-[a-z]*c\s+["']/gi, ';');
  const parts = /(?:"[^"]*"|'[^']*'|\\[ \t\\;|&"']|[^\s\\"'`;|&({：]|\\)+|\S/g;
  for (const [part] of segment.matchAll(parts)) {
    if (/^["']/.test(part) && part.length > 1) words.push(part.slice(1, -1));
    else if (COMMAND_HEAD_CHARS.has(part) || /[:：]$|^(?:.*[\\/:~][^\\/:~]*)?[$#%>]$/.test(part)) words.length = 0;
    // 保留无引号的中文文件名这个参数，同时允许「试试ssh」这类紧挨汉字的命令。
    else words.push(part.replace(/^[\u3400-\u9fff]+(?=[a-z])/i, ''));
  }
  return words;
}

// 只在子命令位置启用 login，容器名或主机名恰好叫 login 不算。
function isLoginCommand(text, from) {
  const prefix = text.slice(from, from + COMMAND_SCAN_MAX);
  if (!/^\s*["']?(?:login\b|-)/i.test(prefix)) return false;
  const words = commandWords(prefix);
  return /^login$/i.test(words[skipCommandOptions(words, 0, CONTAINER_VALUE_OPTION)]);
}

// 跳过可执行文件名的收尾引号，否则其后的第一对参数引号会被错配。
function commandArgsStart(text, end) {
  return /["'`]/.test(text[end]) ? end + 1 : end;
}

// 查询、请求头等已成对引用的参数内出现 -P、-p、-u 等文本，不是新选项。
function* commandFlags(segment, pattern) {
  let cursor = 0;
  let unmatched = '';
  let flag;
  while ((flag = pattern.exec(segment)) !== null) {
    while (cursor < flag.index) {
      const ch = segment[cursor++];
      if ((ch === '"' || ch === "'" || ch === '`') && !unmatched.includes(ch)) {
        const close = findClosingQuote(segment, cursor, ch);
        if (close >= 0) cursor = close + 1;
        else unmatched += ch;
      } else if (ch === '\\' && /["']/.test(segment[cursor])) {
        const close = findEscapedQuoteClose(segment, cursor + 1, segment[cursor]);
        cursor = close >= 0 ? close + 2 : cursor + 1;
      }
    }
    if (cursor <= flag.index) yield flag;
  }
}

/**
 * 命令名是否处在命令位置：语句开头（含管道、&&、;、括号、引号之后），或跟在 sudo、exec、容器名、主机名这类前缀词之后。
 * 以下不算：命令名是长选项的取值（docker run --name mongo、--entrypoint mysql、--name=mongo），
 * 或同一个词里前面还有路径与赋值以外的内容（@mysql/xdevapi）。回看有上限，保持线性耗时
 */
function isCommandPosition(text, start, end) {
  // 同一个词里命令名前面只允许路径前缀（C:\Tools\sqlcmd.exe、/usr/bin/mysql、.\sqlcmd）或赋值（CMD=sqlcmd）
  const floor = Math.max(0, start - COMMAND_SCAN_MAX);
  let i = start;
  while (i > floor && isWordChar(text[i - 1])) i -= 1;
  if (i > 0 && isWordChar(text[i - 1])) return false;
  // 可执行文件路径中的空格不表示新参数，例如 tool --binary "C:/Program Files/curl.exe"。
  if (/[\\/]/.test(text[start - 1]) && /["']/.test(text[end])) {
    const quotedPath = /["'](?:[A-Za-z]:)?[.\\/][^"'\r\n]*[\\/]$/.exec(text.slice(floor, start));
    if (quotedPath) i = floor + quotedPath.index + 1;
  }
  const prefix = text.slice(i, start);
  if (prefix) {
    if (/^-/.test(prefix) || /^\/[A-Za-z]+[:=]$/.test(prefix) || prefix.includes('://')) return false;
    if (!/[\\/=:]$/.test(prefix)) return false;
    // 候选名称本身也可能是提示符中的最后一级目录。
    if (/[\\/]$/.test(prefix) && /^(?:[ \t]*[$#%]|>)(?:[ \t]|$)/.test(text.slice(end, end + COMMAND_SCAN_MAX))) return false;
  }
  // 前一个词：引号开头的命令（bash -c "mysql …"、"CommandLine":"sqlcmd …"）再往前看一个词
  let j = i;
  const quoted = text[j - 1] === '"' || text[j - 1] === "'";
  if (quoted) j -= 1;
  const wsFloor = Math.max(0, j - COMMAND_SCAN_MAX);
  while (j > wsFloor && (text[j - 1] === ' ' || text[j - 1] === '\t')) j -= 1;
  if (j === 0 || /\s/.test(text[j - 1])) return true;
  const before = text.slice(wsFloor, j);
  if (/["'][A-Za-z_]\w*=[^"'\r\n]*$/.test(before) && /["']/.test(text[end])) return false;
  const words = commandPrefixWords(before.slice(Math.max(before.lastIndexOf('\n'), before.lastIndexOf('\r')) + 1));
  // 逐层略过包装命令及其固定的位置参数。若候选本身是选项的值、主机或容器，
  // 消费后位置会超过前缀词数；ssh host mysql、docker exec db mysql 则刚好到达命令位置。
  // 日志时间、提示符、英文引导词可能位于包装命令之前。优先从已知程序解析，
  // 禁止跳过 echo、git 等已知只传普通参数的程序。
  // 形如「[级别] 模块 包装命令 ...」的日志，模块名也可能与程序同名。
  const loggedWrapper = /^\[[^\]]+\]$/.test(words[0]) && /^[\w.-]+$/.test(words[1]) && COMMAND_WRAPPER_RE.test(words[2]);
  let pos = loggedWrapper ? 2 : words.findIndex((word) => COMMAND_WRAPPER_RE.test(word) || DATA_COMMAND_RE.test(word));
  if (pos < 0) pos = 0;
  while (pos < words.length) {
    const word = words[pos++];
    const cmd = word.split(/[\\/]/).pop().replace(/\.exe$/i, '').toLowerCase();
    if (/^[A-Za-z_]\w*=/.test(word) || cmd === 'exec' || cmd === 'command' || word === '--') continue;
    if (cmd === 'sudo') {
      pos = skipCommandOptions(words, pos, SUDO_VALUE_OPTION);
    } else if (cmd === 'env') {
      pos = skipCommandOptions(words, pos, /^(?:-u|--unset|-C|--chdir)$/);
    } else if (cmd === 'ssh') {
      pos = skipCommandOptions(words, pos, SSH_VALUE_OPTION) + 1;
    } else if (/^(?:docker|docker-compose|podman|nerdctl|kubectl|oc)$/.test(cmd)) {
      pos = skipCommandOptions(words, pos, CONTAINER_VALUE_OPTION);
      if (words[pos] === 'compose' || words[pos] === 'container') pos = skipCommandOptions(words, pos + 1, CONTAINER_VALUE_OPTION);
      if (!/^(?:exec|run)$/.test(words[pos])) return false;
      pos = skipCommandOptions(words, pos + 1, CONTAINER_VALUE_OPTION) + 1;
    } else {
      // 保留日志前缀、自然语言、bash -c 等语境，排除只在传普通参数的命令。
      if (DATA_COMMAND_RE.test(cmd)) return quoted && /\s/.test(text[end]);
      return !/^(?:--[A-Za-z]|-[hHuvlion]$)/.test(words.at(-1));
    }
  }
  return pos === words.length;
}

// 长选项没有固定的命令名。只跳过已知查询、请求头的参数区间，保留 sh -c "…"
// 或日志里整条命令的识别。按语句顺序一次遍历，不能为每个 --password 重扫全文。
function* quotedCommandData(text) {
  const commands = /(?<![\w.-])(sqlcmd|mysql|mysqlsh|mariadb|curl)(?:\.exe)?(?![\w.-])/gi;
  let m;
  while ((m = commands.exec(text)) !== null) {
    if (!isCommandPosition(text, m.index, commands.lastIndex)) continue;
    const from = commandArgsStart(text, commands.lastIndex);
    const end = statementEnd(text, from);
    commands.lastIndex = end;
    const args = text.slice(from, end);
    const cmd = m[1].toLowerCase();
    // 短选项可以合并，只有不取值的开关可以出现在 H 或 e 前面。
    const options = cmd === 'curl' ? /(?<![\w-])(?:-[012346afgiIjkLlMNOpqRsSvV#]*H|--header)(?:[ \t]+|=)?/g :
      cmd === 'sqlcmd' ? /(?<![\w-])-[Qq][ \t]*/g : /(?<![\w-])(?:-[ABcfGHiLnNqrstvVW]*e|--execute)(?:[ \t]+|=)?/g;
    for (const f of commandFlags(args, options)) {
      const i = f.index + f[0].length;
      const escaped = args[i] === '\\' ? 1 : 0;
      const quote = args[i + escaped];
      if (quote !== '"' && quote !== "'") continue;
      const close = findClosingQuote(args, i + escaped + 1, quote, args.length, escaped);
      if (close >= 0) yield { start: from + i, end: from + close };
    }
  }
}

/**
 * 按命令限定的短参数口令：只在命令名匹配且处在命令位置时启用，避免误伤 ssh -p 22、mkdir -p、scp -P 22、
 * docker run --name mongo -p 27017 mongo；attached 为 true 时同时识别紧贴写法（mysql -pXXX）；login 表示需要登录子命令；
 * weakSeparated 为 true 时分写的取值按口令强度判断（mysql -p 后面分写的通常是库名）
 */
const COMMAND_SHORT_PASSWORD_FLAGS = Object.freeze([
  { re: /(?<![\w.-])(?:sqlcmd|bcp|osql)(?:\.exe)?(?![\w.-])/gi, flag: 'P', attached: true },
  { re: /(?<![\w.-])(?:mysql|mysqldump|mysqladmin|mysqlimport|mysqlcheck|mysqlshow|mysqlpump|mysqlsh|mariadb|mariadb-dump|mariadb-admin)(?:\.exe)?(?![\w.-])/gi, flag: 'p', attached: true, weakSeparated: true },
  { re: /(?<![\w.-])(?:redis-cli|valkey-cli|keydb-cli)(?:\.exe)?(?![\w.-])/gi, flag: 'a', attached: false },
  { re: /(?<![\w.-])sshpass(?![\w.-])/gi, flag: 'p', attached: true },
  { re: /(?<![\w.-])(?:psexec|psexec64|paexec)(?:\.exe)?(?![\w.-])/gi, flag: 'p', attached: false },
  { re: /(?<![\w.-])(?:mongo|mongosh|mongodump|mongorestore|mongoexport|mongoimport)(?:\.exe)?(?![\w.-])/gi, flag: 'p', attached: false },
  { re: /(?<![\w.-])(?:docker|podman|nerdctl|buildah|skopeo|oras|az|oc|cf)(?:\.exe)?(?![\w.-])/gi, flag: 'p', attached: false, login: true }
].map((spec) => ({
  ...spec,
  option: '-' + spec.flag,
  flagRe: new RegExp(`(?<![\\w-])-${spec.flag}(${spec.attached ? '(?=[^\\s-])|' : ''}[ \\t]+(?=[^\\s-]))`, 'g')
})));

// 中文标签取值的引号（ASCII 引号、反引号、中文引号与直角引号）与对应的收尾引号
const ZH_QUOTE_CLOSERS = Object.freeze({ '"': '"', "'": "'", '`': '`', '\u201c': '\u201d', '\u2018': '\u2019', '\u300c': '\u300d', '\u300e': '\u300f' });
// 标签后的说明描述的是口令的属性（长度、次数、有效期、规则、文件、指纹等），后面的数字或词不是取值
const ZH_DESC_META_RE = /长度|长短|位数|次数|个数|数量|时间|日期|期限|有效期|过期|周期|规则|策略|强度|复杂|格式|要求|提示|字段|参数|变量|选项|文件|路径|目录|位置|哈希|摘要|指纹|公钥|证书|算法|类型|模式|方式|名称|名字/;
const ZH_DESC_OTHER_RE = /桶|池|学|错|失败|校验|验证|输入|框|管理(?!员)|生成|存储|加密|解密|轮换|服务|中心/;
// 「账号/密码：A/B」一类写法：标签前是账号、用户名加斜杠时取值按斜杠后段
const ZH_ACCOUNT_SLASH_RE = /(?:账号|帐号|账户|帐户|用户名|用户|登录名|user(?:name)?|login|account)[ \t]*[/／][ \t]*$/i;
// 不含数字与大写字母的斜杠分隔小写词（keys/id_rsa）是相对路径，不是口令
const LOWER_RELATIVE_PATH_RE = /^[a-z_.-]+(?:\/[a-z_.-]+)+$/;

// 带凭据 URL：片段在空白、引号、尖括号与控制字符处截止（库文件字节里相邻字段之间隔着记录头，不会拼成一段）
const URL_RUN_STOP_RE = /[\s"'`<>\x00-\x1f\x7f\ufffd]/;
const URL_HOST_RE = /^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9._~%-]*[A-Za-z0-9])?)/;

/**
 * 带凭据 URL 的口令位置（相对于协议头之后的片段开头）。口令里的 @ 后可能恰好像主机加路径（P@ss/word@host），
 * 在同一候选内继续找后面的主机。已到主机端口、查询参数、片段或路径里的 @scope/包名时停止。
 * 用户名不含 / ? #；口令至少 3 字、不是引用或占位；「主机:端口/路径/@包名」里端口加路径不算口令。返回 { start, end } 或 null
 */
function findUrlPassword(authority) {
  const colon = authority.indexOf(':');
  if (colon < 0 || /[/?#@]/.test(authority.slice(0, colon))) return null;
  const from = colon + 1;
  if (/^\d{1,5}[/?#]/.test(authority.slice(from, from + 6))) return null;
  let chosen = -1;
  let last = -1;
  let cursor = from;
  for (let at = authority.indexOf('@', from); at >= 0; at = authority.indexOf('@', at + 1)) {
    if (chosen >= from + 3) {
      // 无效的 @ 不能让同一段路径被逐个回看，含 @ 的路径也不可能是单一邮箱名。
      const tail = authority.slice(Math.max(cursor, last + 1), at);
      if (/[?#]/.test(tail)) break;
      // 已有完整的用户、口令和主机时，路径里的包作用域、包版本、域名后的邮箱不是新的主机分隔。
      const next = authority.slice(at + 1);
      if (tail.endsWith('/') && /^[\w.-]+\//.test(next)) break;
      if (tail.startsWith('/') && /^v?\d+\.\d+(?:\.|\/|$)/.test(next)) break;
      if (last < cursor && authority.slice(chosen + 1, cursor).includes('.') && /^\/(?:[\w.-]+\/)*[a-z._-]+$/i.test(tail) &&
          /^[\w.-]+\.[a-z]{2,}(?:[/?#]|$)/i.test(next)) break;
    }
    last = at;
    const host = URL_HOST_RE.exec(authority.slice(at + 1, at + 301));
    if (!host) continue;
    cursor = at + 1 + host[0].length;
    if (authority[cursor] === '@') continue;
    chosen = at;
    if (/^:\d{1,5}(?:[/?#]|$)/.test(authority.slice(cursor, cursor + 7))) break;
  }
  if (chosen < 0) chosen = last;
  if (chosen < from + 3) return null;
  const pwd = authority.slice(from, chosen);
  if (pwd.includes('#') || isReferenceOrPlaceholder(pwd)) return null;
  return { start: from, end: chosen };
}

/**
 * 统一凭据规则：find(text) 返回 { start, end } 需替换的凭据片段（只覆盖密钥本体，保留键名与上下文）。
 * 送达会逐字段及合并后分别调用。只在规则内部按各分支共有的必要条件跳过扫描，
 * 保留每条规则入口与异常处理。新增写法时须同步检查该规则的前置条件。
 */
export const CREDENTIAL_RULES = Object.freeze([
  {
    id: 'private_key',
    label: '私钥',
    find(text) {
      const out = [];
      if (!text.includes('-----')) return out;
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
      if (!/gh[pousr]_|github_pat_|xox[baprs]-|eyJ|npm_/i.test(text)) return out;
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
      if (!/AIza|sk-|AKIA|ASIA|AKID|LTAI/i.test(text)) return out;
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
      if (!/Bearer|Basic/i.test(text)) return out;
      const re = /\b(?:Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{16,})/gi;
      let m;
      while ((m = re.exec(text)) !== null) {
        const token = m[1];
        if (SECRET_PLACEHOLDER_RE.test(token) || token.startsWith(REDACTED_MARK_PREFIX)) continue;
        // 取值要形似令牌：只有字母的长单词（Basic authenticationSchemeHandler）与英文说明文字（basic configuration/setup、
        // bearer token-refresh-middleware）不算；Basic 后的纯字母串能按 base64 解出「用户:口令」时同样算凭据
        if (!looksLikeAuthToken(token)) continue;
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
      if (!text.includes('://') || !text.includes('@')) return out;
      // 协议名限长并锚定在词首；用户名允许为空（redis://:口令@主机）。口令里可以有 @ 与 /（P@ssw0rd、Ab12/Cd34）：
      // 在同一个无空白片段内（到下一个协议头为止）按「@ 之后紧跟主机名」定界
      const re = /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\//g;
      let m;
      while ((m = re.exec(text)) !== null) {
        const from = m.index + m[0].length;
        let end = from;
        while (end < text.length && !URL_RUN_STOP_RE.test(text[end])) {
          if (text[end] === ':' && text[end + 1] === '/' && text[end + 2] === '/') {
            // 片段里还有下一个协议头时，本段只到它的协议名之前（逗号分隔的多个连接串各自定界）
            let s = end;
            while (s > from && end - s < 32 && /[A-Za-z0-9+.-]/.test(text[s - 1])) s -= 1;
            end = s;
            break;
          }
          end += 1;
        }
        re.lastIndex = Math.max(re.lastIndex, end);
        const span = findUrlPassword(text.slice(from, end));
        if (span) out.push({ start: from + span.start, end: from + span.end });
      }
      return out;
    }
  },
  {
    id: 'connection_string_password',
    label: '连接串',
    find(text) {
      const out = [];
      if (!text.includes('=') || !CONN_CONTEXT_RE.test(text)) return out;
      const re = /(?<![A-Za-z0-9_])(?:password|pwd)\s*=\s*(?:"([^"\r\n]{3,})"|'([^'\r\n]{3,})'|([^;'"`\s\u2018-\u201f\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]{3,}))/gi;
      let m;
      while ((m = re.exec(text)) !== null) {
        let raw = String(m[1] ?? m[2] ?? m[3]);
        const rawStart = m.index + m[0].length - raw.length - (m[3] === undefined ? 1 : 0);
        // 逗号分隔的连接串（Redis：主机:端口,password=X,defaultDatabase=0）取值在逗号处截止
        if (m[3] !== undefined && text[m.index - 1] === ',') raw = raw.split(',')[0];
        // 去掉二次转义引号留下的结尾反斜杠（Password=X\";）
        const value = trimTokenEnd(raw, '\\');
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
      // 凭据键名（口令、密钥、令牌三类）都含这些字母串之一：文本里一个都没有时不可能命中，直接跳过（a=a=…、a://a://… 一类长文本不再逐键试取值）
      if (!CREDENTIAL_KEY_HINT_RE.test(text)) return out;
      // 键名锚定在词首（线性耗时）；支持 = : => := 与全角冒号、等号；取值可带引号
      // 多层转义的 JSON（\"password\":\"X\"、\\\"password\\\":\\\"X\\\"）同样识别；不带引号的取值在中文字符处截止，
      // 先判断键名，再读完整取值。避免在 a=a=… 一类长输入上为每个普通键重扫整段后缀。
      const re = /(?<![\w.$-])([A-Za-z_$][\w.$:-]{0,79})(\\*["']?)[ \t]*(?:=>|:=|[:=：＝])[ \t]*(\\*["'`])?/g;
      let m;
      while ((m = re.exec(text)) !== null) {
        const matchIndex = m.index;
        // 普通键的值里可能嵌着密码（"ConnectionString": "...,password=X,..."）。
        re.lastIndex = matchIndex + m[1].length;
        const kind = credentialKeyKind(m[1]);
        if (!kind) continue;
        const quoted = m[3] !== undefined;
        const start = matchIndex + m[0].length;
        if (m[2] && /["']$/.test(m[2])) {
          // 键名带引号时，前面是「?」的是三元表达式（cond ? 'a-pass' : 'a-fail'），不是键值对
          const before = text.slice(Math.max(0, matchIndex - 4), matchIndex);
          if (/\?\s*\\*["']$/.test(before)) continue;
        }
        let value;
        if (quoted) {
          const quote = m[3].at(-1);
          const mode = m[3].length === 1 && !m[2] && m[1].startsWith('$') && quote !== '`' ? 'powershell' : 'assignment';
          const arg = readQuotedValue(text, start - m[3].length, quote, m[3].length - 1, mode);
          if (!arg) continue;
          value = arg.value;
        } else {
          // 裸写的 pass / pwd 加冒号多见于测试报告。URL 不是凭据值，继续检查 URL 内部的赋值。
          if (/^(?:pass|pwd)$/i.test(m[1]) && !/=/.test(m[0].slice(m[1].length + m[2].length))) continue;
          if (URL_VALUE_RE.test(text.slice(start, start + 35))) continue;
          // 紧贴取值的 || 也要留下，单个竖线仍按原有裸值语法处理。
          value = /^(?:[^\s"'`;,&|)}\]\\\u2018-\u201f\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]|\|(?!\|))+/.exec(text.slice(start))?.[0];
          if (!value) continue;
          // 连续的 password=password=… 同属一个裸值，排除时也只检查一次。
          re.lastIndex = start + value.length;
        }
        let valueEnd = start + value.length;
        let literal = quoted;
        if (!quoted) {
          // 括号夹在取值中间、后面还接着字符的（DB_PASS=Db6(pass)Kk）不是函数调用，括号是取值的一部分
          if (/^[^()]+\([^()]+$/.test(value) && text[valueEnd] === ')') {
            const tail = /^\)[A-Za-z0-9!@#$%^&*_+~-]+(?=$|[\s"'`;,&)}\]\\])/.exec(text.slice(valueEnd));
            if (tail) {
              value += tail[0];
              valueEnd += tail[0].length;
              literal = true;
            }
          }
          // 普通比较与布尔表达式仍跳过。Shell 环境变量赋值后，&& 和 || 分隔的是下一条命令。
          const after = text.slice(valueEnd, valueEnd + 4);
          if (/^[ \t]*(?:&&|\|\|)/.test(after) && !isShellAssignment(text, matchIndex, m[0])) continue;
          if (/^[ \t]*(?:[=!<>]=|[?+<>]|\.[A-Za-z_])/.test(after)) continue;
        }
        if (!looksLikeSecretValue(value, { kind, quoted: literal })) continue;
        out.push({ start, end: valueEnd });
        re.lastIndex = valueEnd;
      }
      return out;
    }
  },
  {
    id: 'cli_secret_flag',
    label: '口令',
    find(text) {
      const out = [];
      if (!text.includes('-') && !text.includes('/')) return out;
      // 长参数与 PowerShell / Go 风格参数：--password X、--db-password=X、-Password 'X'、-NuGetApiKey X、-storepass X
      const re = /(?<![\w-])(-{1,2})([A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*)(?:[ \t]*[=:][ \t]*|[ \t]+)(?=[^\s-])/g;
      let m;
      const quoted = quotedCommandData(text);
      let literal;
      while ((m = re.exec(text)) !== null) {
        const name = m[2];
        if (m[1] === '-' && name.length < 3) continue;
        const kind = credentialKeyKind(name, { forParam: true });
        if (!kind) continue;
        while (!literal || (!literal.done && literal.value.end <= m.index)) literal = quoted.next();
        if (!literal.done && m.index >= literal.value.start) continue;
        const arg = readArgValue(text, m.index + m[0].length);
        if (!arg) continue;
        if (!arg.quoted) re.lastIndex = arg.end;
        if (!looksLikeSecretValue(arg.value, kind === 'password' ? { kind, minLength: 4, strong: true, quoted: arg.quoted } : { kind, minLength: 4, quoted: arg.quoted })) continue;
        out.push({ start: arg.start, end: arg.start + arg.value.length });
      }
      // Windows 斜杠参数：/p:X、/pass:X、/pwd:X（msbuild 的 /p:名称=值 不算）
      const slashRe = /(?<![\w/\\:.])\/(?:p|pass|pwd|password|passwd)[:=](?=\S)/gi;
      while ((m = slashRe.exec(text)) !== null) {
        const arg = readArgValue(text, m.index + m[0].length);
        if (!arg) continue;
        if (!arg.quoted) slashRe.lastIndex = arg.end;
        if (arg.value.includes('=') && !hasBase64Padding(arg.value)) continue;
        if (!looksLikeSecretValue(arg.value, { kind: 'password', minLength: 4, strong: true, quoted: arg.quoted })) continue;
        out.push({ start: arg.start, end: arg.start + arg.value.length });
      }
      // openssl 的 -pass / -passin / -passout pass:X
      const opensslRe = /(?<![\w-])-pass(?:in|out)?[ \t]+(?=(?:\\?["'])?pass:)/gi;
      while ((m = opensslRe.exec(text)) !== null) {
        // "pass:口令" 和 pass:"口令" 的引号位置不同。
        const wrapped = text[opensslRe.lastIndex].toLowerCase() !== 'p';
        const arg = readArgValue(text, opensslRe.lastIndex + (wrapped ? 0 : 5));
        if (!arg) continue;
        const value = arg.value.slice(wrapped ? 5 : 0);
        if (!looksLikeSecretValue(value, { kind: 'password', minLength: 3, strong: true, quoted: arg.quoted })) continue;
        const start = arg.start + (wrapped ? 5 : 0);
        out.push({ start, end: start + value.length });
      }
      return out;
    }
  },
  {
    id: 'cli_short_password',
    label: '口令',
    find(text) {
      const out = [];
      if (!text.includes('-')) return out;
      for (const spec of COMMAND_SHORT_PASSWORD_FLAGS) {
        if (!text.includes(spec.option)) continue;
        // 命令与参数的模式固定。每次使用前清零，避免上次扫描异常中断后漏掉开头。
        const { re, flagRe } = spec;
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(text)) !== null) {
          // 命令名作为参数取值出现（docker run --name mongo -p 27017 mongo）时不启用
          const from = commandArgsStart(text, re.lastIndex);
          if (spec.login && !isLoginCommand(text, from)) continue;
          if (!isCommandPosition(text, m.index, re.lastIndex)) continue;
          const to = statementEnd(text, from);
          const segment = text.slice(from, to);
          // 同一语句里后面再出现的命令名，其参数段是本段的后缀：一次扫完，保持线性耗时
          re.lastIndex = Math.max(re.lastIndex, to);
          flagRe.lastIndex = 0;
          for (const f of commandFlags(segment, flagRe)) {
            // 语句边界只限定选项位置。明确的口令从原行读取，截断的引号内仍可能有 ;、| 或 &&。
            const arg = readArgValue(text, from + f.index + f[0].length);
            if (!arg) continue;
            if (!arg.quoted) flagRe.lastIndex = arg.end - from;
            const separated = f[1].length > 0;
            const strong = !(separated && spec.weakSeparated);
            if (!looksLikeSecretValue(arg.value, { kind: 'password', minLength: 4, strong, quoted: arg.quoted })) continue;
            out.push({ start: arg.start, end: arg.start + arg.value.length });
          }
          re.lastIndex = Math.max(re.lastIndex, to);
        }
      }
      // curl 的 -u 用户:口令、--user 用户:口令（只脱敏冒号后的口令）；smbclient 的 -U 用户%口令
      // --user 和 --proxy-user 也都包含 -u。
      if (!text.includes('-u') && !text.includes('-U')) return out;
      const userRe = /(?<![\w.-])(?:curl|smbclient|rpcclient)(?:\.exe)?(?![\w.\\/:-])/gi;
      let m;
      while ((m = userRe.exec(text)) !== null) {
        if (!isCommandPosition(text, m.index, userRe.lastIndex)) continue;
        const from = commandArgsStart(text, userRe.lastIndex);
        const to = statementEnd(text, from);
        const segment = text.slice(from, to);
        const isSmb = /^(?:smbclient|rpcclient)/i.test(m[0]);
        const optRe = isSmb ? /(?<![\w-])(?:-U|--user)(?:[ \t]+|=)(?=\S)/g : /(?<![\w-])(?:-u|-U|--user|--proxy-user)(?:[ \t]+|=)?(?=[^\s-])/g;
        for (const f of commandFlags(segment, optRe)) {
          const arg = readArgValue(text, from + f.index + f[0].length, { raw: true });
          if (!arg) continue;
          if (!arg.quoted) optRe.lastIndex = arg.end - from;
          const sepIdx = arg.value.indexOf(isSmb ? '%' : ':');
          if (sepIdx <= 0) continue;
          let pwd = arg.value.slice(sepIdx + 1);
          if (!arg.quoted) pwd = trimTokenEnd(pwd, ',:]}');
          let start = arg.start + sepIdx + 1;
          // -u svc:"口令" 仅在口令部分有引号，用户名与冒号应原样保留。
          if (!pwd && !arg.quoted) {
            const inner = readArgValue(text, arg.end);
            if (!inner?.quoted) continue;
            pwd = inner.value;
            start = inner.start;
          }
          if (pwd.length < 3 || isReferenceOrPlaceholder(pwd) || /^\$/.test(pwd)) continue;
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
      if (!text.includes('-') || !/-AsPlainText/i.test(text)) return out;
      const re = /ConvertTo-SecureString/gi;
      let m;
      let boundary = 0;
      while ((m = re.exec(text)) !== null) {
        // 只回看上一条已处理语句之后的部分，避免截断管道里的长字面量；起点与终点都跳过引号里的分隔符
        // （明文字面量里带竖线或分号时，整个字面量仍算同一条语句的参数）
        const stmtStart = statementStartBefore(text, boundary, m.index);
        const stmtEnd = statementEnd(text, m.index + m[0].length);
        const tail = text.slice(m.index + m[0].length, stmtEnd);
        boundary = stmtEnd;
        re.lastIndex = Math.max(re.lastIndex, stmtEnd);
        if (!/(?<![\w-])-AsPlainText(?![\w-])/i.test(tail)) continue;
        const pushLiteral = (value, start) => {
          if (!value || value.startsWith('$') || isReferenceOrPlaceholder(value) || value.length < 3) return;
          out.push({ start, end: start + value.length });
        };
        const litRe = /(["'])([^"'\r\n]+)\1|(?<![\w-])-String[ \t]+([^\s"'`;|]+)/g;
        let l;
        while ((l = litRe.exec(tail)) !== null) {
          const base = m.index + m[0].length + l.index;
          if (l[2] !== undefined) pushLiteral(l[2], base + 1);
          else if (l[3] !== undefined) pushLiteral(l[3], base + l[0].length - l[3].length);
        }
        const head = text.slice(stmtStart, m.index);
        const pipe = /(["'])([^"'\r\n]+)\1[ \t]*\|[ \t]*$/.exec(head);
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
      if (!/[密口秘令]/.test(text)) return out;
      // 中文标签：密码是 X、密码：X、口令 X、密钥=X、令牌为 X（裸值仅取 ASCII，排除「密码错误」「令牌数」等普通说法）。
      // 标签后允许一段括注（密码（测试库）：X）或不超过 64 个汉字的说明（改为、设置为、换成了），说明要以是、为、成、了结尾
      // 或后接冒号、等号，且不是长度、次数、有效期、文件、指纹这类属性说明；取值可以包一层引号（ASCII 引号、反引号、中文引号），
      // 全角空格算空白，取值里可以有斜杠（「账号/密码：A/B」取斜杠后段）。
      // 取值必须以字母、数字或常见口令符号开头（排除 "密码" [ref=..]、密钥/token、\n 转义、.vscode/ 等界面、说明与路径文字），
      // 以斜杠结尾的目录与 @scope/包名不算；没有连接词时还要求含数字（排除「请选择密钥 fde-keypair」「SSH密钥 management」）；
      // 「密码、口令」后的纯数字算口令，「密钥、秘钥、令牌」后的纯数字是计数（本轮消耗令牌 350000），不算
      const re = /(密码|口令|密钥|秘钥|令牌)(?:[（(]([^（）()\r\n]{1,128})[）)]|([\u3400-\u4dbf\u4e00-\u9fff]{1,64}))?[ \t\u3000]*(是|为|[:：=＝])?[ \t\u3000]*/g;
      let m;
      while ((m = re.exec(text)) !== null) {
        const desc = m[3] || '';
        let connected = Boolean(m[4]);
        // 说明里也可能起了下一条标签，避免长说明跨过它导致漏报。
        re.lastIndex = m.index + m[1].length;
        if (ZH_DESC_META_RE.test(m[2] || desc)) continue;
        if (desc) {
          if (ZH_DESC_OTHER_RE.test(desc)) continue;
          if (/[是为成了]$/.test(desc)) connected = true;
          else if (!m[4]) continue;
        }
        const pos = m.index + m[0].length;
        let value = '';
        let start = pos;
        let quoted = false;
        const ch = text[pos];
        if (ch === '\\' && (text[pos + 1] === '"' || text[pos + 1] === "'")) {
          const arg = readArgValue(text, pos);
          if (!arg) continue;
          value = arg.value;
          start = arg.start;
          quoted = true;
        } else if (ZH_QUOTE_CLOSERS[ch]) {
          const arg = readQuotedValue(text, pos, ZH_QUOTE_CLOSERS[ch]);
          if (!arg) continue;
          value = arg.value;
          start = arg.start;
          quoted = true;
        } else {
          const run = /^[A-Za-z0-9!@#$%^&*_+.~?=:/-]+/.exec(text.slice(pos));
          if (!run) continue;
          value = trimTokenEnd(run[0], '.:,?');
        }
        if (!value || (!/^[A-Za-z0-9!@#$%^&*_+~-]/.test(value) && !(quoted && /^[\u3400-\u4dbf\u4e00-\u9fff]/.test(value)) && !hasBase64Padding(value))) continue;
        // 以斜杠结尾的是目录（.vscode/、dist/），@scope/包名是依赖包，不是取值
        if (/[\\/]$/.test(value) || /^@[a-z0-9-]+\//i.test(value)) continue;
        if (value.includes('/')) {
          if (ZH_ACCOUNT_SLASH_RE.test(text.slice(Math.max(0, m.index - 12), m.index))) {
            const k = value.indexOf('/');
            value = value.slice(k + 1);
            start += k + 1;
          } else if (LOWER_RELATIVE_PATH_RE.test(value)) {
            continue;
          }
        }
        // 账号和斜杠不参与 Base64 长度校验。
        if (!quoted && value.includes('=') && !hasBase64Padding(value)) continue;
        if (!connected && !/\d/.test(value)) continue;
        const kind = m[1] === '密码' || m[1] === '口令' ? 'password' : 'secret';
        if (!looksLikeSecretValue(value, { kind, quoted })) continue;
        out.push({ start, end: start + value.length });
      }
      return out;
    }
  },
  {
    id: 'xml_key_value',
    label: '口令',
    find(text) {
      const out = [];
      // 每次只处理一个开始标签。按属性顺序读取完整引号对，避免把其他属性内的 key=、value= 或 > 当作边界。
      if (!text.includes('=') || !/value\s*=/i.test(text)) return out;
      // 日志还会只摘出一对属性。没有标签边界时保留原有的同一行、相邻且键在前的片段识别。
      if (!text.includes('<')) {
        const pair = /(?<![\w:.-])(?:key|name)[ \t]*=[ \t]*(\\?["'])([^"'<>\r\n\\]{1,80})\1[ \t]+value[ \t]*=[ \t]*(\\?["'])([^"'<>\r\n\\]+)\3/gi;
        for (const m of text.matchAll(pair)) {
          const kind = credentialKeyKind(m[2]);
          if (!kind || !looksLikeSecretValue(m[4], { kind, quoted: true })) continue;
          const end = m.index + m[0].length - m[3].length;
          out.push({ start: end - m[4].length, end });
        }
        return out;
      }
      const re = /<[A-Za-z_:][\w:.-]*(?=\s)[^<]*/g;
      const attr = /\s+([\w:.-]+)(?:\s*=\s*(\\?["']))?/y;
      let m;
      while ((m = re.exec(text)) !== null) {
        const tag = m[0];
        attr.lastIndex = tag.search(/\s/);
        let kind = '';
        let a;
        const values = [];
        while ((a = attr.exec(tag)) !== null) {
          if (!a[2]) continue; // HTML 表单也可有不带值的属性
          const start = attr.lastIndex;
          const end = tag.indexOf(a[2], start);
          if (end < 0) break;
          attr.lastIndex = end + a[2].length;
          if (/^(?:key|name)$/i.test(a[1]) && end - start <= 80) kind ||= credentialKeyKind(tag.slice(start, end));
          if (/^value$/i.test(a[1])) values.push({ start, end });
        }
        if (!kind) continue;
        for (const { start, end } of values) {
          if (looksLikeSecretValue(tag.slice(start, end), { kind, quoted: true })) {
            out.push({ start: m.index + start, end: m.index + end });
          }
        }
      }
      return out;
    }
  },
  {
    id: 'pgpass_entry',
    label: '口令',
    find(text) {
      const out = [];
      if (!/:(?:\d{1,5}|\*):/.test(text)) return out;
      // .pgpass 五字段，字段内的 \: 与 \\ 各算一个字符。单标签主机容易与冒号分隔的缓存键混淆，
      // 要求独占一行（允许中文标签前缀）且库名、用户名不纯为编号。带点主机及 localhost 仍允许嵌入文本。
      const re = /(?<![\w.:/@\\#-])(\*|[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*):(\d{1,5}|\*):((?:\\[:\\]|[^\s:'"`\\]){1,128}):((?:\\[:\\]|[^\s:'"`\\]){1,128}):/g;
      let m;
      while ((m = re.exec(text)) !== null) {
        const [, host, port, db, user] = m;
        if (port !== '*' && !(Number(port) >= 1 && Number(port) <= 65535)) continue;
        const single = host !== '*' && host !== 'localhost' && !host.includes('.');
        if (single && (/^\d+$/.test(db) || /^\d+$/.test(user))) continue;
        const start = re.lastIndex;
        // 独占行的第五字段允许空白，直到行尾；未转义的冒号仍表示多了一列。
        // 不读完每一个候选之后的全部文本，以免同一长行上反复扫描。
        let i = m.index;
        while (i && (text[i - 1] === ' ' || text[i - 1] === '\t')) i -= 1;
        const standalone = !i || /[\r\n：]/.test(text[i - 1]);
        const tail = text.slice(start);
        const line = standalone && /^((?:\\[:\\ \t]|[^\r\n:\\])+)(?=[\r\n]|$)/.exec(tail);
        // 完整第五字段只有一个替换范围。首段已像口令时也不能回退到只遮首段，
        // 尾段里的点号、下标和路径分隔符都是已有边界内的普通字符。
        if (line) {
          const value = line[1];
          const options = { kind: 'password', quoted: true };
          const space = value.search(/[ \t]/);
          if (looksLikeSecretValue(value, options) || (space >= 0 && (
            looksLikeSecretValue(value.slice(0, space), options) ||
            looksLikeSecretValue(value.replace(/[ \t]/g, ''), options)
          ))) {
            out.push({ start, end: start + value.length });
            re.lastIndex = start + value.length;
          }
          continue;
        }
        if (single) continue;
        const value = /^((?:\\[:\\]|[^\s:'"`\\])+)(?=$|[\s'"`])/.exec(tail)?.[1];
        if (value && looksLikeSecretValue(value, { kind: 'password' })) out.push({ start, end: start + value.length });
      }
      return out;
    }
  },
  {
    id: 'cli_positional_password',
    label: '口令',
    find(text) {
      const out = [];
      if (!/net|schtasks/i.test(text)) return out;
      // 位置参数口令（按命令名逐个识别）：net user 用户 口令、net use \\服务器\共享 口令 /user:用户（口令也可在 /user 之后）、
      // schtasks 的 /RP 口令与 /P 口令、dotnet user-secrets set 键 值（键名像口令、密钥、令牌时）；* 表示交互输入，不算
      const re = /(?<![\w.\\/-])(net|net1|schtasks|dotnet)(?:\.exe)?(?![\w.-])/gi;
      const push = (tok, opts) => {
        if (tok && looksLikeSecretValue(tok.value, opts)) out.push({ start: tok.start, end: tok.start + tok.value.length });
      };
      let m;
      while ((m = re.exec(text)) !== null) {
        if (!isCommandPosition(text, m.index, re.lastIndex)) continue;
        const from = commandArgsStart(text, re.lastIndex);
        const to = statementEnd(text, from);
        re.lastIndex = Math.max(re.lastIndex, to);
        const tokens = tokenizeArgs(text, from, to);
        const cmd = m[1].toLowerCase();
        const strongPw = (tok) => ({ kind: 'password', minLength: 4, strong: true, quoted: Boolean(tok?.quoted) });
        if (cmd === 'net' || cmd === 'net1') {
          const sub = String(tokens[0]?.value || '').toLowerCase();
          const args = tokens.slice(1).filter((t) => !t.value.startsWith('/'));
          if (sub === 'user') {
            // net user 用户名 口令 [/add]：第二个位置参数是口令
            if (args.length >= 2) push(args[1], strongPw(args[1]));
          } else if (sub === 'use') {
            // net use [盘符|*] \\服务器\共享 [口令] [/user:用户] [口令]：共享路径之后第一个位置参数是口令
            const shareIdx = args.findIndex((t) => /^\\\\[^\\]/.test(t.value));
            if (shareIdx >= 0 && args[shareIdx + 1]) push(args[shareIdx + 1], strongPw(args[shareIdx + 1]));
          }
        } else if (cmd === 'schtasks') {
          for (let i = 0; i + 1 < tokens.length; i += 1) {
            if (/^\/(?:rp|p)$/i.test(tokens[i].value) && !tokens[i + 1].value.startsWith('/')) push(tokens[i + 1], strongPw(tokens[i + 1]));
          }
        } else if (cmd === 'dotnet') {
          const k = tokens.findIndex((t) => t.value.toLowerCase() === 'user-secrets');
          const setIdx = k >= 0 ? tokens.findIndex((t, i) => i > k && t.value.toLowerCase() === 'set') : -1;
          if (setIdx < 0) continue;
          const args = [];
          for (let i = setIdx + 1; i < tokens.length && args.length < 2; i += 1) {
            const v = tokens[i].value;
            if (/^-/.test(v)) {
              // --project / -p / --id / -c 带取值的选项连同取值跳过；--verbose 这类开关只跳过本身
              if (!/^(?:-v|--verbose|-h|--help|-\?)$/i.test(v)) i += 1;
              continue;
            }
            args.push(tokens[i]);
          }
          const kind = args.length === 2 ? credentialKeyKind(args[0].value) : '';
          if (kind === 'password') push(args[1], strongPw(args[1]));
          else if (kind) push(args[1], { kind, minLength: 4, quoted: args[1].quoted });
        }
      }
      return out;
    }
  }
]);

/**
 * 特征明确、不依赖上下文的规则（平台令牌、云厂商密钥、私钥、Bearer、带凭据 URL）：二进制内容（数据库文件字节）里也不会因相邻字段拼接误报
 */
export const STRUCTURAL_CREDENTIAL_RULE_IDS = Object.freeze(['private_key', 'platform_token', 'cloud_key', 'bearer_token', 'url_credentials']);

/**
 * 跑全部（或指定的）规则并合并重叠片段。任何一条规则抛错都向上抛出：调用方据此返回安全结果
 * （整段按凭据处理），不能丢掉这条规则的结果继续，否则这条规则负责的凭据会原样漏过
 */
function collectCredentialSpans(text, onlyRuleIds = null) {
  const spans = [];
  for (const rule of CREDENTIAL_RULES) {
    if (onlyRuleIds && !onlyRuleIds.includes(rule.id)) continue;
    const found = rule.find(text);
    if (!Array.isArray(found)) throw new TypeError(`凭据规则 ${rule.id} 返回值不是数组`);
    for (const span of found) {
      if (span && span.end > span.start) spans.push({ ...span, id: rule.id, label: rule.label });
    }
  }
  if (spans.length === 0) return spans;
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
 * 查找文本中的凭据片段（返回规则编号、类别与位置；不返回凭据原文）；only 为规则编号数组时只跑这些规则。
 * 识别出错时按整段含凭据返回一个片段（规则编号 redaction_error）：拒收、计入扫描、不作为触发器，不当作没有凭据
 */
export function findCredentials(text, { only = null } = {}) {
  let raw = '';
  try {
    if (text === null || text === undefined) return [];
    raw = typeof text === 'string' ? text : String(text);
    if (!raw) return [];
    return collectCredentialSpans(raw, Array.isArray(only) ? only : null).map(({ id, label, start, end }) => ({ id, label, start, end }));
  } catch {
    return [{ id: REDACTION_ERROR_ID, label: REDACTION_ERROR_LABEL, start: 0, end: raw.length }];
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
 * 统一凭据脱敏：把凭据本体替换为「[已脱敏:类别]」，保留键名与上下文供归因与检索。返回 { text, count, labels }；
 * 识别出错时整段换成「[已脱敏:凭据（识别出错）]」并带 failed: true（送达与入库用占位，清洗据此不改写原文、报失败），不返回原文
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
    return { text: REDACTION_ERROR_TEXT, count: 1, labels: [REDACTION_ERROR_LABEL], failed: true };
  }
}

/**
 * 只返回脱敏后的文本（便捷封装；识别出错时为整段占位）
 */
export function redactCredentialText(text) {
  return redactCredentials(text).text;
}

// 预热样本：带上各条规则的锚点（私钥头、平台令牌与云厂商密钥前缀、Bearer / Basic、带凭据 URL、连接串、赋值、
// 长短参数与命令名、引号里的分隔符、明文 SecureString、XML 属性对、.pgpass 行、位置参数口令、中文标签与引号），
// 取值都是占位，只为让每条规则的正则都执行到。V8 按目标字符串是单字节还是双字节分别编译正则，纯 ASCII 与含中文的样本各跑一遍。
// 私钥头按片段拼接：源码里不出现完整的私钥头，仓库卫生扫描不会把预热样本当成明文私钥
const WARMUP_ASCII_SAMPLE = [
  '-----BEGIN ' + 'PRIVATE KEY-----', 'ghp_x github_pat_x xoxb-x eyJx.eyJx.x npm_x AIzaX sk-x AKIAX ASIAX AKIDX LTAIX',
  'Authorization: Bearer x Basic y', 'redis://u:p@h', 'Server=h;User Id=u;Password=x;', 'password=x api_key: y token => z',
  '--password x -Password x /p:x -pass pass:x', 'sqlcmd -Q "a; b" -P x; mysql -px; redis-cli -a x; docker login -p x; curl -u u:p h',
  "ConvertTo-SecureString 'x' -AsPlainText", '<add key="k" value="v" />', 'h.x:5432:d:u:p',
  'net user u p /add; net use \\\\s\\x p /user:u; schtasks /RP p; dotnet user-secrets set k v'
].join('\n');
const WARMUP_SAMPLES = Object.freeze([WARMUP_ASCII_SAMPLE, `${WARMUP_ASCII_SAMPLE}\n密码是 x 口令：y 密码改为 “x” 账号/密码：u/p`]);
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
function applyCredentialSpans(raw, spans, replacement = '') {
  if (!Array.isArray(spans) || spans.length === 0) return raw;
  let out = '';
  let cursor = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    out += raw.slice(cursor, span.start) + (replacement || `${REDACTED_MARK_PREFIX}:${span.label}]`);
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
 * 触发器常常只写参数片段，不带命令名。在通用规则之外，仅对以选项开头的匹配片段补查 -P、-p、-a。
 * 忽略端口、转发规则、路径、占位符及普通单词；完整命令仍按命令名判断（例如 git add -a、scp -P）。
 */
function collectTriggerSpans(text) {
  const spans = collectCredentialSpans(text);
  if (!/^\s*(?:\*\s*)?-/.test(text)) return spans;
  const flag = /(?:^|\s|^\*)-([Ppa])(?:[ \t]*[=:][ \t]*|[ \t]+|(?=[^\s-]))/g;
  let m;
  while ((m = flag.exec(text)) !== null) {
    if (m[1] === 'a' && m[0].endsWith('a')) continue;
    const arg = readArgValue(text, flag.lastIndex);
    if (!arg) continue;
    if (!arg.quoted) flag.lastIndex = arg.end;
    const { value, quoted, start } = arg;
    if (/^\d{1,5}$/.test(value) && Number(value) <= 65535) continue;
    if (/^(?:[\d.]+:)?\d{1,5}:\d{1,5}(?:\/(?:tcp|udp))?$/i.test(value)) continue;
    if (/[\\/]$/.test(value) || LOWER_RELATIVE_PATH_RE.test(value) || /^@[a-z0-9-]+\//i.test(value)) continue;
    if (!looksLikeSecretValue(value, { kind: 'password', minLength: 4, quoted })) continue;
    spans.push({ id: 'cli_short_password', label: '口令', start, end: start + value.length });
  }
  return mergeSpanList(spans);
}

/** 仅用于触发器取值，返回形状与 findCredentials 一致，供截断、规范化和去重前检查。 */
export function findTriggerCredentials(value) {
  let text = '';
  try {
    text = String(value ?? '');
    return text ? collectTriggerSpans(text) : [];
  } catch {
    return [{ id: REDACTION_ERROR_ID, label: REDACTION_ERROR_LABEL, start: 0, end: text.length }];
  }
}

/**
 * 触发器按匹配片段检查，再连同所属记忆的标题、正文合并识别：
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
      if (v) out[i] = collectTriggerSpans(v).map(({ start, end, label }) => ({ start, end, label }));
    });
    const flat = (s) => String(s ?? '').replace(/[\r\n\t\f\v]/g, ' ');
    let text = [flat(title), flat(body)].filter((s) => s.trim()).join(' ');
    if (!text.trim() && list.length < 2) return out;
    const regions = [];
    list.forEach((v, i) => {
      if (!v) return;
      text += ' ';
      regions.push({ i, start: text.length, end: text.length + v.length });
      text += flat(v);
    });
    if (regions.length === 0) return out;
    let first = 0;
    for (const span of collectCredentialSpans(text)) {
      while (first < regions.length && regions[first].end <= span.start) first += 1;
      for (let i = first; i < regions.length && regions[i].start < span.end; i += 1) {
        const r = regions[i];
        out[r.i].push({ start: Math.max(r.start, span.start) - r.start, end: Math.min(r.end, span.end) - r.start, label: span.label });
      }
    }
    return out.map(mergeSpanList);
  } catch {
    // 识别出错：每条非空触发器都按整条含凭据处理（MCP 拒收、写入时丢弃、扫描计入；清洗按 failed 标记报失败、不删），不当作没有凭据
    return list.map((v) => (v ? [{ start: 0, end: v.length, label: REDACTION_ERROR_LABEL, failed: true }] : []));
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
 * 无标题的修订补丁、送达索引条目（带 bodyFull 字段）同样检查触发器，截断后的索引正文不参加合并。
 * 返回 { node, count, labels, failed }（没有改动时 node 为原对象；failed 表示识别出错、触发器已整条换成占位）
 */
function redactMemoryLikeTriggers(node) {
  const none = { node, count: 0, labels: [], failed: false };
  if (!node || typeof node !== 'object' || Array.isArray(node)) return none;
  const title = typeof node.title === 'string' ? node.title : '';
  const body = Object.hasOwn(node, 'bodyFull') ? '' : [node.body, node.guidance].find((v) => typeof v === 'string' && v.trim()) || '';
  const refs = [];
  if (Array.isArray(node.triggers)) {
    node.triggers.forEach((t, i) => {
      const kind = t?.kind;
      if (typeof kind === 'string' && Object.hasOwn(CONTEXT_TRIGGER_KIND_ORDER, kind) && typeof t.value === 'string') {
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
  let failed = false;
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
    for (const s of spans[k]) {
      labels.add(s.label);
      if (s.failed) failed = true;
    }
  });
  return out ? { node: out, count, labels: [...labels], failed } : none;
}

/**
 * JSON 已经给出了完整边界，键名与赋值规则共用判断。长字符串及含转义字符的字面量按字段整体检查。
 */
function keyedCredentialLabel(key, value) {
  let text;
  let quoted = false;
  if (typeof value === 'string') {
    text = value;
    quoted = true;
  } else if (typeof value === 'number' && Number.isFinite(value)) text = String(value);
  else return '';
  if (!text) return '';
  const kind = credentialKeyKind(key);
  if (!kind) return '';
  if (quoted && (text.length > 256 || /[\r\n"'`\\]/.test(text))) {
    const trimmed = text.trim();
    const literalStem = kind === 'password' && hasPasswordStem(trimmed);
    if (!trimmed || isReferenceOrPlaceholder(trimmed, literalStem) || (!literalStem && looksLikePathValue(trimmed))) return '';
    if (kind === 'secret' && /^\d+$/.test(trimmed)) return '';
    return '口令';
  }
  return looksLikeSecretValue(text, { kind, quoted }) ? '口令' : '';
}

/**
 * 深度克隆并对对象/数组执行统一凭据脱敏（不修改入参，防循环引用）：
 * - 全部字符串按统一规则逐个脱敏；
 * - 键名像口令、密钥、令牌（DB_PASSWORD、apiToken、client_secret 等）时取值整体按凭据判断，与文本里「"键": "值"」的口径一致；
 * - 键名本身含凭据的同样脱敏（撞名时加「#序号」后缀，不丢取值）；
 * - 记忆形状的对象（标题 + 正文 + 触发器）里的触发器连同标题、正文合并识别。
 * 线索、提案入库与库、文件的扫描清洗共用这一口径。返回 { value, count, labels }；有字符串识别出错时该字符串已换成整段占位，
 * 结果另带 failed: true（清洗据此不改写原文、报失败）。使用显式栈，任意深度的合法 JSON 都不截断。
 * 循环引用只替换回指，普通的共享引用在各自路径分别处理。遍历本身出错时不返回原对象。
 */
export function redactCredentialsDeep(value) {
  let count = 0;
  let failed = false;
  const labels = new Set();
  const ancestors = new Set();
  const stack = [];
  const record = (res) => {
    if (res.failed) failed = true;
    count += res.count;
    for (const label of res.labels) labels.add(label);
  };
  const errorValue = () => {
    failed = true;
    count += 1;
    labels.add(REDACTION_ERROR_LABEL);
    return REDACTION_ERROR_TEXT;
  };
  const begin = (node) => {
    if (typeof node === 'string') {
      const res = redactCredentials(node);
      record(res);
      return res.text;
    }
    if (node === null || node === undefined || typeof node !== 'object') return node;
    if (ancestors.has(node)) return errorValue();
    ancestors.add(node);
    const ctx = redactMemoryLikeTriggers(node);
    record(ctx);
    const out = Array.isArray(node) ? new Array(node.length) : {};
    stack.push({ node, src: ctx.node, out, keys: Object.keys(ctx.node), index: 0 });
    return out;
  };
  try {
    const out = begin(value);
    while (stack.length) {
      const frame = stack[stack.length - 1];
      if (frame.index === frame.keys.length) {
        ancestors.delete(frame.node);
        stack.pop();
        continue;
      }
      const key = frame.keys[frame.index++];
      let val;
      try {
        val = frame.src[key];
      } catch {
        val = errorValue();
      }
      if (Array.isArray(frame.out) && /^\d+$/.test(key)) {
        frame.out[key] = begin(val);
        continue;
      }
      const keyRes = redactCredentials(key);
      record(keyRes);
      let outKey = keyRes.text;
      if (keyRes.count > 0) {
        // 连尚未处理的原键也预留，避免后来的普通键覆盖先脱敏的值。
        frame.next ??= new Map();
        let n = frame.next.get(outKey) || 2;
        while (Object.hasOwn(frame.src, outKey) || Object.hasOwn(frame.out, outKey)) outKey = `${keyRes.text}#${n++}`;
        frame.next.set(keyRes.text, n);
      }
      const label = keyedCredentialLabel(key, val);
      if (label) {
        count += 1;
        labels.add(label);
      }
      // 直接定义数据属性，__proto__ 不触发原型 setter，constructor、prototype 等自有键也原样保留。
      Object.defineProperty(frame.out, outKey, {
        value: label ? `${REDACTED_MARK_PREFIX}:${label}]` : begin(val),
        enumerable: true, configurable: true, writable: true
      });
    }
    return failed ? { value: out, count, labels: [...labels], failed: true } : { value: out, count, labels: [...labels] };
  } catch {
    labels.add(REDACTION_ERROR_LABEL);
    return { value: failSafeValue(value, REDACTION_ERROR_TEXT), count: count + 1, labels: [...labels], failed: true };
  }
}

// 原始文本和去控制符后的文本都可能有凭据。将原文命中的范围投影到规范化文本后合并，
// 防止控制符恰好在令牌中间时只替换前半段，或移除后原本有效的词边界消失。
function indexCredentialText(raw, token) {
  const strip = (s) => s.replace(BIDI_CONTROL_RE, '').replace(/[\u0000\u0001\u0002]/g, '');
  const normalized = strip(raw);
  const spans = collectCredentialSpans(normalized);
  if (normalized === raw) return applyCredentialSpans(normalized, spans, token);
  let cursor = 0;
  let pos = 0;
  for (const span of collectCredentialSpans(raw)) {
    const start = pos + strip(raw.slice(cursor, span.start)).length;
    pos = start + strip(raw.slice(span.start, span.end)).length;
    spans.push({ start, end: pos });
    cursor = span.end;
  }
  return applyCredentialSpans(normalized, mergeSpanList(spans), token);
}

/**
 * 面向本地全文检索索引（search-fts.db）的仅凭据脱敏：
 * - 移除 Bidi 控制符与 \u0000/\u0001/\u0002 控制符；
 * - 先按统一凭据规则整段识别，再保留索引专用的密钥与 conversation:// URI 规则，替换为 [secret]；
 * - 显式保留个人路径，供本地检索匹配（对外诊断导出时仍使用 redactSensitiveText）；
 * - 出错时整段换成替换词，不把没处理过的原文写进索引。
 */
export function redactIndexSecrets(text, replacement = '[secret]') {
  const token = typeof replacement === 'string' && replacement ? replacement : '[secret]';
  try {
    if (text === null || text === undefined) return '';
    const raw = typeof text === 'string' ? text : String(text);
    if (!raw) return '';

    let input = raw;
    // 工具参数或错误对象有时整段以 JSON 文本传入，转义后的口令需在字段边界内识别。
    if (/^\s*[\[{]/.test(raw)) {
      let obj;
      try { obj = JSON.parse(raw); } catch { /* 普通日志仍按文本处理 */ }
      if (obj) {
        const checked = redactCredentialsDeep(obj);
        if (checked.failed) return token;
        if (checked.count) input = JSON.stringify(checked.value).replace(/\[已脱敏:[^\]]+\]/g, () => token);
      }
    }
    let out = indexCredentialText(input, token);
    // 替换值按字面量写入，不解释 $& 等替换模板，避免把命中的凭据重新插回。
    const replace = () => token;
    out = out.replace(new RegExp(PEM_BLOCK_RE.source, PEM_BLOCK_RE.flags), replace);
    for (const spec of SECRET_PATTERNS) {
      out = out.replace(new RegExp(spec.re.source, spec.re.flags), replace);
    }
    for (const extraRe of INDEX_EXTRA_SECRET_PATTERNS) {
      out = out.replace(new RegExp(extraRe.source, extraRe.flags), replace);
    }
    out = out.replace(new RegExp(CONVERSATION_URI_RE.source, CONVERSATION_URI_RE.flags), replace);
    return out;
  } catch {
    return token;
  }
}
