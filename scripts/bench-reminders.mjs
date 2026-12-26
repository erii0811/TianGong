/** 四组临时 Markdown，核对空库与仅命中一条时的文件读取次数。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createTiangongStoreController } from '../src/dsh/config/store.mjs';
import { createMemoryService } from '../src/dsh/memory/service.mjs';
import { installMemoryReminders } from '../src/dsh/memory/reminders.mjs';

const base = fs.mkdtempSync(join(tmpdir(), 'tg-hit-probe-'));
const home = join(base, 'home');
const work = join(base, 'project');
const original = fs.readFileSync;
let store, stop, hit;
try {
  fs.mkdirSync(home);
  fs.mkdirSync(work);
  store = createTiangongStoreController({}, { memoryOnly: true, dshHome: home });
  await store.ready();
  const service = createMemoryService({ store, dshHome: home, defaultWorkspaceRoot: work });
  const hooks = new Map();
  stop = installMemoryReminders({ on(key, fn) {
    hooks.set(key, fn);
    return () => hooks.delete(key);
  } }, { store, memoryService: { ...service, recordHits(...args) {
    hit = service.recordHits(...args);
    return hit;
  } } });
  let size = 0, folder, raw;
  for (const n of [0, 10, 100, 1000]) {
    if (n && !folder) {
      const { item } = await service.save({ scope: 'project', workspaceRoot: work, memoryType: 'lesson',
        title: 'Guide', body: 'content', triggers: { paths: ['src/Guide/**'] } });
      folder = dirname(item.filePath);
      raw = original(item.filePath, 'utf8');
      size++;
    }
    while (size < n) {
      const name = 'Note' + size++;
      fs.writeFileSync(join(folder, name + '.md'), raw.replaceAll('Guide', name).replace('content', name));
    }
    let reads = 0;
    fs.readFileSync = function (file, ...args) {
      if (typeof file === 'string' && dirname(file) === folder && file.endsWith('.md')) reads++;
      return original(file, ...args);
    };
    syncBuiltinESMExports();
    hit = undefined;
    const begin = performance.now();
    const result = await hooks.get('tools/post-execute')({ sessionId: 'batch-' + n, cwd: work,
      arguments: { path: 'src/Guide/main.js' } }, { text: 'ok' }, async () => ({ kind: 'accept' }));
    await hit;
    const ms = performance.now() - begin;
    assert.equal(result.additionalContexts?.length ?? 0, n ? 1 : 0);
    if (n) assert.match(JSON.stringify(result.additionalContexts), /Guide/);
    const firstReads=reads;
    const hot=[];
    if(n===1000) for(let i=0;i<31;i++) {
      reads=0;
      hit=undefined;
      const start=performance.now();
      const reminder=await hooks.get('tools/post-execute')({sessionId:'hot-'+i,cwd:work,
        arguments:{path:'src/Guide/main.js'}},{text:'ok'},async()=>({kind:'accept'}));
      await hit;
      hot.push(+(performance.now()-start).toFixed(2));
      assert.equal(reminder.additionalContexts?.length,1);
      assert.match(JSON.stringify(reminder.additionalContexts),/Guide/);
      assert.ok(reads>0 && reads<=3);
    }
    fs.readFileSync = original;
    syncBuiltinESMExports();
    const percentile=p=>hot.toSorted((a,b)=>a-b)[Math.ceil(p*hot.length)-1];
    console.log(JSON.stringify({n,reads:firstReads,ms:+ms.toFixed(2),
      ...(hot.length?{hot,p50:percentile(.5),p95:percentile(.95),p99:percentile(.99)}:{})}));
  }
} finally {
  fs.readFileSync = original;
  syncBuiltinESMExports();
  stop?.();
  await store?.dispose();
  assert.equal(dirname(base), resolve(tmpdir()));
  assert.equal(fs.realpathSync(base), base);
  fs.rmSync(base, { recursive: true, force: true });
}
