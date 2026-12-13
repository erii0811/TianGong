// 全新环境用真实钩子验证毫秒级预算。单独调度，避免与大文件、进程树和服务测试争抢 CPU 与磁盘。
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';

const timing = 'fresh-env-e2e.test.mjs';
const files = readdirSync('test').filter((name) => name.endsWith('.test.mjs')).sort();
if (!files.includes(timing)) throw new Error('缺少全新环境端到端测试');
const workers = Math.max(1, Math.min(8, availableParallelism() - 1));
for (const batch of [[timing], files.filter((name) => name !== timing)]) {
  if (!batch.length) continue;
  const result = spawnSync(process.execPath, [
    '--test', `--test-concurrency=${workers}`, '--import', './test/helpers/isolate-tiangong-home.mjs',
    ...batch.map((name) => 'test/' + name), ...process.argv.slice(2)
  ], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status || 1;
}
