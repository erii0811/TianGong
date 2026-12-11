/**
 * 测试隔离预载：为当前测试进程指定临时天工目录，并开启「每个显式插件数据目录各带一个嵌套天工目录」隔离，
 * 保证单元测试绝不读写本机真实的 ~/.tiangong。npm test 通过 --import 挂载；涉及天工目录的测试文件首行也会显式导入。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (!globalThis.__tiangongTestHomeIsolated) {
  globalThis.__tiangongTestHomeIsolated = true;
  const home = mkdtempSync(join(tmpdir(), 'tg-test-home-'));
  process.env.TIANGONG_HOME = home;
  process.env.TIANGONG_HOME_PER_DATA_DIR = '1';
  process.on('exit', () => {
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {
      // 临时目录清理失败忽略
    }
  });
}
