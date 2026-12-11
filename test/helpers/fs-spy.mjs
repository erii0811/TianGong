/**
 * 测试辅助：拦截 node:fs 调用，记录（或按需抛错）落在指定目录前缀下的文件系统访问
 * - 修改 node:fs 的 CommonJS 导出后调用 syncBuiltinESMExports，使各模块以 ESM 具名导入的 fs 函数同步生效
 * - 只用于断言「对某目录零创建、零读取」与模拟「目录暂时读不到」，restore() 后恢复原函数
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SYNC_FNS = [
  'statSync', 'lstatSync', 'existsSync', 'readdirSync', 'readFileSync', 'openSync', 'opendirSync', 'mkdirSync',
  'writeFileSync', 'appendFileSync', 'realpathSync', 'accessSync', 'renameSync', 'rmSync', 'rmdirSync', 'unlinkSync',
  'copyFileSync', 'cpSync', 'symlinkSync', 'utimesSync', 'mkdtempSync', 'createReadStream', 'createWriteStream',
  'watch', 'watchFile', 'stat', 'lstat', 'readdir', 'readFile', 'open', 'mkdir', 'writeFile', 'access', 'opendir'
];
const PROMISE_FNS = ['stat', 'lstat', 'readdir', 'readFile', 'open', 'mkdir', 'writeFile', 'access', 'opendir', 'rm', 'cp', 'rename'];

function toPathString(arg) {
  if (typeof arg === 'string') return arg;
  if (arg instanceof URL) {
    try {
      return fileURLToPath(arg);
    } catch {
      return '';
    }
  }
  if (Buffer.isBuffer(arg)) return arg.toString('utf8');
  return '';
}

function normalizeKey(p) {
  return resolve(p).replace(/\\/g, '/').toLowerCase();
}

/**
 * spyFsPaths(prefixes, { throwFor }) -> { calls: [{ fn, path }], restore() }
 * throwFor(fnName, path) 返回 Error 时抛出该错误（模拟权限、占用等读不到的情况）
 */
export function spyFsPaths(prefixes, { throwFor = null } = {}) {
  const keys = (Array.isArray(prefixes) ? prefixes : [prefixes]).filter(Boolean).map(normalizeKey);
  const calls = [];
  const originals = [];
  const matches = (p) => {
    if (!p) return false;
    let k;
    try {
      k = normalizeKey(p);
    } catch {
      return false;
    }
    return keys.some((prefix) => k === prefix || k.startsWith(`${prefix}/`));
  };
  const wrap = (target, name, label) => {
    const original = target[name];
    if (typeof original !== 'function') return;
    const wrapped = function spied(...args) {
      const p = toPathString(args[0]);
      if (matches(p)) {
        calls.push({ fn: label, path: p });
        if (typeof throwFor === 'function') {
          const err = throwFor(label, p);
          if (err) throw err;
        }
      }
      return original.apply(this, args);
    };
    for (const key of Object.keys(original)) {
      wrapped[key] = original[key];
    }
    if (typeof original.native === 'function') {
      const nativeOriginal = original.native;
      wrapped.native = function spiedNative(...args) {
        const p = toPathString(args[0]);
        if (matches(p)) {
          calls.push({ fn: `${label}.native`, path: p });
          if (typeof throwFor === 'function') {
            const err = throwFor(`${label}.native`, p);
            if (err) throw err;
          }
        }
        return nativeOriginal.apply(this, args);
      };
    }
    target[name] = wrapped;
    originals.push([target, name, original]);
  };
  for (const name of SYNC_FNS) wrap(fs, name, name);
  for (const name of PROMISE_FNS) wrap(fsp, name, `promises.${name}`);
  syncBuiltinESMExports();
  return {
    calls,
    restore() {
      for (const [target, name, original] of originals.reverse()) target[name] = original;
      syncBuiltinESMExports();
    }
  };
}
