/** 两套守卫基准使用同一挂载与卸载流程，仅在内存保留配置。 */
import { existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));

export async function loadCode(dir) {
  const from = (file) => import(pathToFileURL(resolve(dir, 'src/dsh', file)).href);
  return {
    modern: existsSync(resolve(dir, 'src/dsh/guards/daily-review.mjs')),
    config: await from('config/store.mjs'),
    input: await from('guards/session-input.mjs'),
    safety: await from('guards/safety-guard.mjs'),
    retry: await from('guards/command-retry.mjs'),
  };
}

export function loadHooks({ config, input, safety, retry }) {
  return async () => {
    const hooks = new Map();
    const warnings = [];
    const ctx = {
      logger: { warn: (message) => warnings.push(message) },
      on(name, fn) {
        assert.ok(!hooks.has(name));
        hooks.set(name, fn);
        return () => hooks.delete(name);
      },
    };
    const store = config.createTiangongStoreController(null, { memoryOnly: true, forceJsonFallback: true, dshHome: root });
    await store.ready();
    assert.equal(store.backend, 'memory');
    const sessionInputTracker = input.createSessionInputTracker(ctx);
    const offPre = safety.installSafetyGuards(ctx, { store, sessionInputTracker });
    const offPost = retry.installCommandRetryHints(ctx, { store, sessionInputTracker });
    return {
      event: hooks.get('session/event'),
      pre: hooks.get('tools/pre-execute'),
      post: hooks.get('tools/post-execute'),
      async dispose() {
        offPost();
        offPre();
        sessionInputTracker.dispose();
        await store.dispose();
        assert.equal(hooks.size, 0);
        assert.deepEqual(warnings, []);
      },
    };
  };
}
