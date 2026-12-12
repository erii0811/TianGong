/**
 * 测试辅助：拦截 node:fs 调用，记录（或按需抛错）落在指定目录前缀下的文件系统访问
 * - 修改 node:fs 的 CommonJS 导出后调用 syncBuiltinESMExports，使各模块以 ESM 具名导入的 fs 函数同步生效
 * - 覆盖同步、回调与 promises 三套接口；改名、复制、链接这类两个路径的调用两个路径都检查
 * - 每次命中记录调用耗时（在被调函数外部计时）；observeAll 可观察全部调用（供子进程预载记录临时目录外的写入）
 * - 只用于断言「对某目录零创建、零读取」与模拟「目录暂时读不到」，restore() 后恢复原函数
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SYNC_FNS = [
  'statSync', 'lstatSync', 'existsSync', 'readdirSync', 'readFileSync', 'openSync', 'opendirSync', 'mkdirSync',
  'writeFileSync', 'appendFileSync', 'realpathSync', 'accessSync', 'renameSync', 'rmSync', 'rmdirSync', 'unlinkSync',
  'copyFileSync', 'cpSync', 'symlinkSync', 'linkSync', 'readlinkSync', 'truncateSync', 'chmodSync', 'utimesSync', 'mkdtempSync',
  'createReadStream', 'createWriteStream', 'watch', 'watchFile'
];
const CALLBACK_FNS = [
  'stat', 'lstat', 'exists', 'readdir', 'readFile', 'open', 'opendir', 'mkdir', 'writeFile', 'appendFile', 'realpath', 'access',
  'rename', 'rm', 'rmdir', 'unlink', 'copyFile', 'cp', 'symlink', 'link', 'readlink', 'truncate', 'chmod', 'utimes', 'mkdtemp'
];
const PROMISE_FNS = [
  'stat', 'lstat', 'readdir', 'readFile', 'open', 'opendir', 'mkdir', 'writeFile', 'appendFile', 'realpath', 'access',
  'rename', 'rm', 'rmdir', 'unlink', 'copyFile', 'cp', 'symlink', 'link', 'readlink', 'truncate', 'chmod', 'utimes', 'mkdtemp'
];
const TWO_PATH_FNS = new Set(['rename', 'copyFile', 'cp', 'symlink', 'link']);
const WRITE_FNS = new Set([
  'mkdir', 'writeFile', 'appendFile', 'rename', 'rm', 'rmdir', 'unlink', 'copyFile', 'cp', 'symlink', 'link', 'truncate', 'chmod',
  'utimes', 'mkdtemp', 'createWriteStream'
]);

function baseName(fnName) {
  return String(fnName).replace(/^promises\./, '').replace(/Sync$/, '').replace(/\.native$/, '');
}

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
 * 是否为写入类调用（含以写方式打开文件）
 */
export function isWriteCall(fnName, args = []) {
  const base = baseName(fnName);
  if (WRITE_FNS.has(base)) return true;
  if (base === 'open') {
    const flags = args[1];
    if (typeof flags === 'string') return /[wa+]/.test(flags);
    if (typeof flags === 'number') return (flags & 3) !== 0;
  }
  return false;
}

/**
 * spyFsPaths(prefixes, { throwFor, observeAll }) -> { calls: [{ fn, path, ms }], restore() }
 * throwFor(fnName, path) 返回 Error 时抛出该错误（模拟权限、占用等读不到的情况）
 * observeAll(fnName, paths, args) 对每次调用（不论是否命中前缀）回调一次，抛错时中止该调用
 */
export function spyFsPaths(prefixes, { throwFor = null, observeAll = null } = {}) {
  const keys = (Array.isArray(prefixes) ? prefixes : [prefixes]).filter(Boolean).map(normalizeKey);
  const calls = [];
  const originals = [];
  const matches = (p) => {
    if (!p || keys.length === 0) return false;
    let k;
    try {
      k = normalizeKey(p);
    } catch {
      return false;
    }
    return keys.some((prefix) => k === prefix || k.startsWith(`${prefix}/`));
  };
  const makeSpy = (original, label) => function spied(...args) {
    const paths = [toPathString(args[0])];
    if (TWO_PATH_FNS.has(baseName(label))) paths.push(toPathString(args[1]));
    if (typeof observeAll === 'function') observeAll(label, paths.filter(Boolean), args);
    const hits = paths.filter((p) => matches(p));
    if (hits.length === 0) return original.apply(this, args);
    if (typeof throwFor === 'function') {
      for (const p of hits) {
        const err = throwFor(label, p);
        if (err) {
          calls.push({ fn: label, path: p, ms: 0, threw: String(err.code || err.message || '') });
          throw err;
        }
      }
    }
    const t0 = performance.now();
    try {
      return original.apply(this, args);
    } finally {
      const ms = performance.now() - t0;
      for (const p of hits) calls.push({ fn: label, path: p, ms });
    }
  };
  const wrap = (target, name, label) => {
    const original = target[name];
    if (typeof original !== 'function') return;
    const wrapped = makeSpy(original, label);
    for (const key of Object.keys(original)) wrapped[key] = original[key];
    // util.promisify.custom 等符号属性一并保留（fs.exists、fs.read 等靠它 promisify）
    for (const sym of Object.getOwnPropertySymbols(original)) wrapped[sym] = original[sym];
    if (typeof original.native === 'function') wrapped.native = makeSpy(original.native, `${label}.native`);
    target[name] = wrapped;
    originals.push([target, name, original]);
  };
  for (const name of SYNC_FNS) wrap(fs, name, name);
  for (const name of CALLBACK_FNS) wrap(fs, name, name);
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
