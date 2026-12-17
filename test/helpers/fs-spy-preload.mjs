/**
 * 测试辅助：子进程预载（node --import），在任何业务模块加载之前挂上文件系统、node:sqlite 与子进程拦截，记录写到
 * TG_SPY_OUT.<pid>-<启动时刻>-<随机后缀>.json
 * - 文件名带启动时刻与随机后缀：Windows 上进程号很快复用，全量并行时同一用例里两个进程撞号不会互相覆盖记录
 * - 预载完成时先落一次记录，之后每 500 ms 与进程（或线程）退出时更新（先写临时文件再改名，读取方不会读到写了一半的记录）
 * - TG_SPY_WATCH：JSON 数组，受监视的目录前缀（记录函数名、路径、外部计时的耗时）
 * - TG_SPY_ALLOW_WRITE：JSON 数组，允许写入的目录前缀；之外的写入全部记录（不阻止），SQLite 以读写方式打开库文件同样算写入
 * - TG_SPY_FAKE_PID：只供本辅助自身的回归测试模拟进程号复用（文件名里的进程号用它）
 * - 子进程（spawn / exec / fork 等）全部记录命令与参数；Worker 线程（--import 预载不会在 Worker 里执行）记录创建，
 *   以代码字符串创建的 Worker 在代码前插入本预载，线程里的访问同样记录（记录里带 threadId）
 * 只用于端到端测试断言「对某目录零创建、零读取」「没有临时目录外的写入」「没有拉起外部程序」
 */

import fs from 'node:fs';
import cp from 'node:child_process';
import wt from 'node:worker_threads';
import { randomBytes } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isWriteCall, spyFsPaths } from './fs-spy.mjs';

// 写出记录用的原始函数：在挂拦截之前取出，自身落盘不被记成写入
const rawOpenSync = fs.openSync;
const rawWriteSync = fs.writeSync;
const rawCloseSync = fs.closeSync;
const rawRenameSync = fs.renameSync;
const SELF_PATH = fileURLToPath(import.meta.url);
const OUT = process.env.TG_SPY_OUT || '';
const FAKE_PID = /^\d+$/.test(process.env.TG_SPY_FAKE_PID || '') ? process.env.TG_SPY_FAKE_PID : '';
const RECORD_PATH = OUT ? `${OUT}.${FAKE_PID || process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}.json` : '';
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
  includeSqlite: true,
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
// Worker 线程：--import 预载只在主线程执行，代码字符串创建的 Worker 在代码前先加载本预载（ESM 与 CommonJS 代码都可用）
const OriginalWorker = wt.Worker;
if (typeof OriginalWorker === 'function') {
  const preloadLine = `process.getBuiltinModule('node:module').createRequire(${JSON.stringify(SELF_PATH)})(${JSON.stringify(SELF_PATH)});\n`;
  class Worker extends OriginalWorker {
    constructor(...args) {
      const options = args[1] && typeof args[1] === 'object' ? args[1] : {};
      const evalCode = options.eval === true && typeof args[0] === 'string';
      spawns.push({ fn: 'Worker', command: evalCode ? '[eval]' : String(args[0]).slice(0, 300), args: [] });
      if (evalCode) args[0] = `${preloadLine}${args[0]}`;
      super(...args);
    }
  }
  wt.Worker = Worker;
}
syncBuiltinESMExports();

function writeRecord(path, data) {
  const fd = rawOpenSync(path, 'w');
  try {
    rawWriteSync(fd, data);
  } finally {
    rawCloseSync(fd);
  }
}

let flushed = '';
function flush() {
  if (!RECORD_PATH) return;
  const data = JSON.stringify({ pid: process.pid, threadId: wt.threadId, argv: process.argv.slice(1), calls: spy.calls, writesOutside, spawns });
  if (data === flushed) return;
  flushed = data;
  try {
    const tmp = `${RECORD_PATH}.tmp`;
    writeRecord(tmp, data);
    try {
      rawRenameSync(tmp, RECORD_PATH);
    } catch {
      // 改名失败（目标正被占用）时直接覆盖写
      writeRecord(RECORD_PATH, data);
    }
  } catch {
    // 记录写不出时由断言发现缺少该进程的记录
  }
}
// 预载完成时先落一次：进程被强行结束或还没到第一次定时写出时，也留有本进程挂了拦截的记录
flush();
process.on('exit', flush);
const timer = setInterval(flush, 500);
if (typeof timer.unref === 'function') timer.unref();
