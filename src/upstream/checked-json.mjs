/** 配置与用户文件共用的无损 JSON 检查。钩子路径不能加载数据库或扫描服务。 */
import { redactCredentialsDeep } from './privacy-redact.mjs';

/**
 * JSON.parse 会合并重复键、舍入数值。先由解析器验证语法，再线性核对原始键数和数值，
 * 无法无损写回时保留原件。不能把合法 JSON 的遍历、序列化异常当作普通文本重写。
 */
export function checkJsonSource(text, value) {
  let keys = 0;
  let depth = 0;
  let numbersSafe = true;
  let serverArgs = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      while (++i < text.length && text[i] !== '"') if (text[i] === '\\') i++;
    } else if (c === '[' || c === '{') {
      // 控制带缩进输出的内存放大，也避免旧版运行时序列化栈溢出。
      if (++depth > 1024) throw new Error('超过 JSON 维护深度上限');
    } else if (c === ']' || c === '}') {
      depth--;
    } else if (c === ':') {
      keys++;
    } else if (c === '-' || (c >= '0' && c <= '9')) {
      const start = i;
      while (i + 1 < text.length && /[0-9eE.+-]/.test(text[i + 1])) i++;
      const raw = text.slice(start, i + 1);
      if (JSON.stringify(Number(raw)) !== raw || (Number.isInteger(Number(raw)) && !Number.isSafeInteger(Number(raw)))) numbersSafe = false;
    }
  }
  const pending = [value];
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== 'object') continue;
    if (!Array.isArray(node)) keys -= Object.keys(node).length;
    if (Array.isArray(node.runtimeArgs)) serverArgs = true;
    for (const child of Object.values(node)) if (child && typeof child === 'object') pending.push(child);
  }
  return { duplicate: keys !== 0, numbersSafe, serverArgs };
}

/** 解析失败不用原异常的 message，避免把输入片段带到日志或响应。 */
export function parseLosslessJson(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new SyntaxError('JSON 语法损坏，请修正后重试');
  }
  const result = checkJsonSource(text, value);
  if (result.duplicate || !result.numbersSafe) throw new Error('JSON 存在重复键或无法无损保留的数值，已保留原件');
  return value;
}

/** 供执行、保真备份和配置写入使用。只接受可原样使用的数据，绝不返回脱敏副本。 */
export function requireCredentialFree(value) {
  const result = redactCredentialsDeep(value);
  if (result.failed || result.count) {
    throw Object.assign(new Error('内容含疑似凭据或检查失败，已保留原件，请手工检查后重试'), { code: 'SECRET_DETECTED' });
  }
  return value;
}

export function parseCheckedJson(text) {
  return requireCredentialFree(parseLosslessJson(text));
}
