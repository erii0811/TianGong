// Loaded only as a second, disposable Cordis plugin in the offline Host.
// The delivery probe supplies the native agent, scripted approvals and model.
import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { appendFileSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply as delivery, inject } from './probe-delivery.mjs';

export { inject };
export const name = 'tg-desktop-faults';

export async function apply(ctx) {
  const home = dirname(dirname(fileURLToPath(import.meta.url)));
  const { TG_PROBE_ID: id, TG_FAULT: fault, TG_RUN: run, DSH_HOME: dsh } = process.env;
  const root = join(home, 'repo');
  assert.ok(home === process.env.USERPROFILE && home === process.env.HOME && dsh === join(home, '.dsh'));
  assert.equal(realpathSync(root), root);
  assert.equal(readFileSync(join(home, 'fixture-id'), 'utf8'), id);
  assert.match(run, /^[a-f0-9-]{36}$/);
  assert.ok(['control', 'restart', 'B08', 'B08-flush', 'B09', 'B04'].includes(fault));
  const { digest, workspaceLedger } = await import(new URL('ledger.mjs', process.env.TG_PROBE_CORE));
  const disk = workspaceLedger(dsh, root);
  const store = ctx.get('sessionPersistence');
  const write = (suffix, data) => {
    const file = join(home, run + '.' + suffix);
    writeFileSync(file + '.tmp', JSON.stringify(data), { flag: 'wx' });
    renameSync(file + '.tmp', file);
  };
  const hold = point => {
    write('blocked', { point, pid: process.pid });
    // Stop outside the ledger lock. No fallback to normal dispatch on timeout.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
    throw Error('The parent did not terminate the fixture');
  };
  delivery(ctx);
  ctx.on('tools/result', (exec, result) => {
    if (exec.agent?.id !== 'session-' + id || exec.name !== 'pwsh'
      || exec.arguments.command !== 'Set-Content -Path old-write.txt -Value stale') return;
    appendFileSync(join(home, 'write-attempts'), JSON.stringify({
      denied: result.isError, conflict: /conflict/i.test(JSON.stringify(result)),
    }) + '\n');
  });
  ctx.on('agent/created', async ({ agent, source }) => {
    if (agent.session.header.origin === 'subagent') return;
    const t = disk.read().coordination?.transfer;
    if (!t) return; // The delivery probe first tests a separate disposable agent.
    if (agent.id === 'session-' + id) {
      assert.equal(source, 'resume');
      const target = await store.stat(t.target);
      const listed = (await store.list()).filter(s => s.header.id === t.target).length;
      if (target) {
        assert.equal(target.header.cwd, root);
        assert.equal(digest(JSON.stringify([t.target, target.header.createdAt])), t.subject);
      }
      write('lookup', { listed, persisted: !!target, materialized: !!target?.location });
      return;
    }
    assert.equal(t.target, agent.id);
    assert.equal(ctx.agents.get(t.target), agent);
    assert.ok(!ctx.tools.get('pwsh', agent) && !ctx.tools.get('edit', agent));
    // JSONL stat/list can expose an in-process pending Session with no file.
    // The second variant *explicitly* forces durability before the same cut.
    if (fault === 'B08-flush') await store.flush();
    const saved = await store.stat(t.target);
    assert.equal(saved?.header.cwd, root);
    assert.equal(saved.header.createdAt, agent.session.header.createdAt);
    const subject = digest(JSON.stringify([agent.id, saved.header.createdAt]));
    assert.equal(subject, t.subject);
    const sessions = await store.list();
    assert.equal(sessions.filter(s => s.header.id === agent.id).length, 1);
    appendFileSync(join(home, 'registrations'), JSON.stringify({
      source, subject, sessions: sessions.length, state: t.state, materialized: !!saved.location,
    }) + '\n');
    // DSH awaits this serial announcement before agents.create can resolve.
    if (fault === 'B08' || fault === 'B08-flush') hold('registered-before-create-return');
  });
  if (fault === 'B09') {
    // Only this marked request's own response is held. Do not replace a DSH
    // service or alter the handler, the plugin bundle, or its durable writes.
    const requests = channel('http.server.request.start');
    const gate = ({ request, response }) => {
      if (request.headers['x-tg-probe'] !== run || request.url !== '/api/tiangong-dsh/engineering') return;
      response.writeHead = function (status) {
        assert.equal(status, 200);
        assert.equal(this.headersSent, false);
        assert.equal(disk.read().coordination.transfer.state, 'committed');
        hold('committed-before-http-headers');
      };
    };
    ctx.effect(() => {
      requests.subscribe(gate);
      return () => requests.unsubscribe(gate);
    });
  }
  if (fault === 'B04') {
    ctx.on('tools/execute', async (exec, next) => {
      if (exec.agent?.id !== 'session-' + id || exec.name !== 'pwsh'
        || exec.arguments.command !== 'git commit -m "offline fixture"') return next();
      const row = disk.read().exceptionAudit[0];
      assert.equal(row.call, digest(exec.callId));
      assert.equal(row.state, 'spent');
      await store.flush();
      const handle = await store.open(exec.agent.id, 'read', { signal: AbortSignal.timeout(4000) });
      try {
        const { events } = await handle.read(0, 1024);
        const asked = events.filter(e => e.type === 'approval/asked' && e.data.callId === exec.callId);
        assert.equal(asked.length, 1);
        const answers = events.filter(e => e.type === 'approval/decided' && e.data.id === asked[0].data.id);
        assert.deepEqual(answers.map(e => e.data.outcome), ['allowed-once']);
        assert.ok(!events.some(e => e.type === 'tool/result' && e.data.message?.source?.callId === exec.callId));
        write('approval', { asked: asked[0].seq, decided: answers[0].seq });
      } finally { await handle.close(); }
      hold('spent-before-tool-body');
    });
  }
  const hostPackage = join(dirname(process.argv[1]), '..', 'package.json');
  const version = JSON.parse(readFileSync(hostPackage, 'utf8')).version;
  write('ready', { pid: process.pid, ppid: process.ppid, exe: process.execPath, node: process.version, version });
}
