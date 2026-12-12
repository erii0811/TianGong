/**
 * 测试辅助：子进程预载（node --import），在任何业务模块加载之前挂上文件系统与子进程拦截，进程退出时把记录写到
 * TG_SPY_OUT.<pid>.json
 * - TG_SPY_WATCH：JSON 数组，受监视的目录前缀（记录函数名、路径、外部计时的耗时）
 * - TG_SPY_ALLOW_WRITE：JSON 数组，允许写入的目录前缀；之外的写入全部记录（不阻止）
 * - 子进程（spawn / exec / fork 等）全部记录命令与参数
 * 只用于端到端测试断言「对某目录零创建、零读取」「没有临时目录外的写入」「没有拉起外部程序」
 */

import fs from 'node:fs';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { resolve } from 'node:path';
import { isWriteCall, spyFsPaths } from './fs-spy.mjs';

// 写出记录用的原始函数：在挂拦截之前取出，自身落盘不被记成写入
const rawOpenSync = fs.openSync;
const rawWriteSync = fs.writeSync;
const rawCloseSync = fs.closeSync;
const OUT = process.env.TG_SPY_OUT || '';
const parseList = (raw) => {
  try {
    const v = JSON.parse(raw || '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x) : [];
  } catch {
    return [];
  }
};
const norm = (p) => {
  try {
    return resolve(p).replace(/\\/g, '/').toLowerCase();
  } catch {
    return '';
  }
};
const allow = parseList(process.env.TG_SPY_ALLOW_WRITE).map(norm).filter(Boolean);
const writesOutside = [];
const spawns = [];
const spy = spyFsPaths(parseList(process.env.TG_SPY_WATCH), {
  observeAll(fn, paths, args) {
    if (!isWriteCall(fn, args)) return;
    for (const p of paths) {
      const k = norm(p);
      if (k && !allow.some((pre) => k === pre || k.startsWith(`${pre}/`))) writesOutside.push({ fn, path: p });
    }
  }
});
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  const original = cp[name];
  if (typeof original !== 'function') continue;
  cp[name] = function spiedChildProcess(...args) {
    spawns.push({ fn: name, command: String(args[0]).slice(0, 300), args: Array.isArray(args[1]) ? args[1].map((a) => String(a).slice(0, 200)) : [] });
    return original.apply(this, args);
  };
}
syncBuiltinESMExports();

let flushed = '';
function flush() {
  if (!OUT) return;
  const data = JSON.stringify({ pid: process.pid, argv: process.argv.slice(1), calls: spy.calls, writesOutside, spawns });
  if (data === flushed) return;
  flushed = data;
  try {
    const fd = rawOpenSync(`${OUT}.${process.pid}.json`, 'w');
    rawWriteSync(fd, data);
    rawCloseSync(fd);
  } catch {
    // 记录写不出时由断言发现缺少该进程的记录
  }
}
process.on('exit', flush);
const timer = setInterval(flush, 500);
if (typeof timer.unref === 'function') timer.unref();
