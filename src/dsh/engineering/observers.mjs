import { physicalRoot, workspaceOf } from '../host/workspaces.mjs';
import { randomUUID } from 'node:crypto';
import { isAbsolute, relative, resolve } from 'node:path';
import { findCredentialsWithBidiCuts, stripControlAndBidi } from '../memory/types.mjs';
import { redactSensitiveText } from '../../upstream/privacy-redact.mjs';
import { digest, reject } from './ledger.mjs';
import { toolFailure } from '../guards/tool-result.mjs';
import { workspaceIdentity } from './claims.mjs';
import { controlStamp } from './relay.mjs';
import { snapshot, testCommand } from './evidence.mjs';

export { workspaceOf };

function service(ctx, key) {
  try { return typeof ctx.get === 'function' ? ctx.get(key) : ctx[key]; }
  catch { return undefined; }
}

function localAgents(ctx) {
  try {
    const agents = service(ctx, 'agents')?.list?.();
    return Array.isArray(agents) ? agents : [];
  } catch { return []; }
}

// 不以 RPC 传入路径授权文件读取。只有明确的宿主默认根或原生本机会话可选。
export function resolveWorkspace(ctx, fallback, requested) {
  const root = physicalRoot(typeof fallback === 'function' ? fallback() : fallback);
  if (requested === undefined) return root;
  if (root && requested === root) return root;
  if (typeof requested !== 'string' || !isAbsolute(requested)) reject('workspace-required');
  const authorized = [root];
  for (const agent of localAgents(ctx)) {
    try { authorized.push(workspaceOf(ctx, agent.session)); } catch { /* 跳过正在销毁的会话 */ }
  }
  const selected = authorized.find((candidate) => candidate && !relative(candidate, requested));
  if (!selected) reject('workspace-required');
  return selected;
}

function display(raw) {
  if (typeof raw !== 'string' || raw.length > 1024 || findCredentialsWithBidiCuts(raw).length) return '…';
  return redactSensitiveText(stripControlAndBidi(raw)).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 120);
}

// 仅主动读取实时任务视图，不加入团队、不读取 job 输出、不修改生命周期。
export function observe(ctx, root) {
  const teams = [];
  const jobs = [];
  const registry = service(ctx, 'agentTeams');
  const background = service(ctx, 'jobs');
  const subagents = service(ctx, 'subagents');
  const visited = new Set();
  for (const agent of localAgents(ctx)) {
    try {
      if (!agent?.id || agent.session?.id !== agent.id || workspaceOf(ctx, agent.session) !== root) continue;
    } catch { continue; }
    try {
      const lead = subagents?.rootOf?.(agent) ?? agent;
      if (registry?.listTasks && !visited.has(lead) && workspaceOf(ctx, lead.session) === root) {
        visited.add(lead);
        for (const task of registry.listTasks(lead)) {
          if (teams.length >= 256) break;
          if (!['pending', 'in_progress', 'completed'].includes(task.status)) continue;
          teams.push({ id: digest(lead.id).slice(0, 10) + '/' + display(String(task.id)),
            name: display(task.subject), status: task.status, ready: task.ready === true });
        }
      }
    } catch { /* 单个不可用的原生团队不影响其余工作区事实。 */ }
    try {
      for (const job of background?.list?.(agent.id) ?? []) {
        if (jobs.length >= 256) break;
        // list(caller) 同时返回未归属任务。label 通常含完整命令，面板只展示生产者。
        if (job.owner !== agent.id || !['running', 'stopping', 'completed', 'killed', 'failed'].includes(job.status)) continue;
        jobs.push({ id: display(job.id), name: display(job.kind), status: job.status });
      }
    } catch { /* 宿主允许未装载 jobs。 */ }
  }
  return { teams, jobs };
}

export function passingCount(command, root, result) {
  const value = result?.value;
  if (toolFailure(null, result)
    || value?.kind !== 'foreground' || value.exitCode !== 0
    || value.timedOut !== false || value.aborted !== false || value.signal != null || value.stopped
    || value.sandbox?.denied || value.sandbox?.runnerFailed || value.stdout?.truncated !== false
    || value.stderr?.truncated !== false || physicalRoot(value.cwd) !== root) return 0;
  const { stdout, stderr } = value;
  if (typeof stdout.text !== 'string' || typeof stderr.text !== 'string' || stdout.text.length + stderr.text.length > 512 * 1024) return 0;
  const output = (stdout.text + '\n' + stderr.text).replace(/\x1b\[[0-9;]*m/g, '').replaceAll('\r', '');
  if (/^[ℹ#]\s*(?:todo|skipped|cancelled) [1-9]|\b[1-9]\d* (?:skipped|ignored|deselected|xfailed|pending|todo)\b| # (?:SKIP|TODO)\b/im.test(output)) return 0;
  if (/^(?:not ok\b|FAIL\b|Bail out!|[ℹ#]\s*(?:fail|cancelled) [1-9])|\b[1-9]\d* (?:failed|errors?)\b/im.test(output)) return 0;
  if (command.endsWith('pytest')) {
    return Number(output.match(/^[= ]*(\d+) passed\b[^\n]* in [\d.]+s[= ]*$/m)?.[1] ?? 0);
  }
  if (command === 'cargo test') {
    return [...output.matchAll(/^test result: ok\. (\d+) passed; 0 failed;/gm)].reduce((n, m) => n + Number(m[1]), 0);
  }
  if (command === 'go test ./...') {
    return output.split('\n').filter((s) => /^ok\s+\S+\s+[\d.]+s\s*$/.test(s)).length;
  }
  if (command === 'npm test') {
    const tests = output.match(/^\s*Tests:?\s+(\d+) passed\b.*$/m);
    if (tests) return Number(tests[1]);
  }
  // Node TAP / spec 都必须提供唯一完整的汇总行，不能只凭 exitCode 或模型输出。
  const tests = [...output.matchAll(/^[ℹ#] tests (\d+)$/gm)];
  const pass = [...output.matchAll(/^[ℹ#] pass (\d+)$/gm)];
  const fail = [...output.matchAll(/^[ℹ#] fail (\d+)$/gm)];
  if (tests.length !== 1 || pass.length !== 1 || fail.length !== 1 || fail[0][1] !== '0'
    || tests[0][1] !== pass[0][1]) return 0;
  // Node 在默认隔离模式下会把没有任何用例的文件本身报告为通过。
  // 显式要求至少有一个命名用例，并从通过数剔除文件级兜底条目。
  let filesOnly = 0;
  let named = false;
  for (const line of output.split('\n')) {
    const match = /^\s*(?:✔\s+|ok \d+ - )(.+?)\s*$/.exec(line);
    if (!match || / # (?:SKIP|TODO)\b/i.test(line)) continue;
    const label = match[1].replace(/ \([\d.]+ms\)$/, '');
    if (/\.[cm]?[jt]s$/i.test(label)) filesOnly++;
    else named = true;
  }
  return named ? Math.max(0, Number(pass[0][1]) - filesOnly) : 0;
}

export function installEvidence(ctx, { ledgerFor, writable, logger, coordination, beforeDispatch, feedback, finalCheck, observeResult, learning }) {
  const handles = [];
  const calls = new WeakMap();
  let closed = false;

  function warn(message) {
    try { logger?.warn?.(message); } catch { /* 监测不可打断原生工具。 */ }
  }

  function begin(exec) {
    if (closed || !['bash', 'pwsh'].includes(exec.name) || exec.host || exec.signal?.aborted
      || exec.arguments?.run_in_background || !writable()) return;
    const command = testCommand(exec.arguments?.command);
    if (!command) return;
    const root = workspaceOf(ctx, exec.agent?.session);
    if (!root) return;
    const wd = exec.arguments?.workdir;
    if (wd && physicalRoot(resolve(root, wd)) !== root) return;
    const ledger = ledgerFor(root);
    if (!ledger.read().tasks.some((task) => task.command === command)) return;
    const id = randomUUID();
    let before, stamp;
    ledger.update((data) => {
      stamp=controlStamp(data.coordination);
      before = snapshot(root, data.tasks, command).proofs;
      // 新尝试立即撤销该命令旧回执，失败、取消、崩溃或后到的旧成功都不得恢复它。
      data.runs = [{ id, command, startedAt: Date.now() }, ...data.runs.filter((run) => run.command !== command)];
    });
    return { id, command, name: exec.name, root, ledger, before, actor:exec.agent.session.id,
      callId:exec.callId, workspace:workspaceIdentity(root), stamp };
  }

  async function capture(exec, next) {
    let attempt;
    try { attempt = begin(exec); }
    catch { warn('[tiangong] Test evidence capture unavailable.'); }
    learning?.begin(exec);
    const result = await next();
    learning?.capture(exec,result);
    try {
      if (attempt && !closed) {
        const passed = passingCount(attempt.command, attempt.root, result);
        calls.set(exec, { ...attempt, passed });
      }
    } catch { /* 取证失败不得改变工具结果。 */ }
    return result;
  }

  async function execute(exec, next) {
    if (beforeDispatch) await beforeDispatch(exec);
    const start = () => {
      finalCheck?.(exec);
      return capture(exec,next);
    };
    return coordination?.execute ? coordination.execute(exec,start) : start();
  }

  function finalized(exec, result) {
    if (!closed) try { observeResult?.(exec,result); } catch { warn('[tiangong] Operation result remains uncertain.'); }
    const step = learning?.final(exec,result);
    const attempt = calls.get(exec);
    if (!attempt || closed) return;
    calls.delete(exec);
    try {
      const { id, root, command, ledger, before, passed } = attempt;
      if (!writable() || exec.signal?.aborted || exec.host || exec.name !== attempt.name
        || testCommand(exec.arguments?.command) !== command || workspaceOf(ctx, exec.agent?.session) !== root
        || exec.agent?.session?.id !== attempt.actor || exec.callId !== attempt.callId
        || workspaceIdentity(root) !== attempt.workspace || passingCount(command, root, result) !== passed) return;
      const observations = [];
      ledger.update((data) => {
        const run = data.runs.find((item) => item.id === id);
        if (!run || attempt.stamp!==controlStamp(data.coordination)) return false;
        const after = snapshot(root, data.tasks, command).proofs;
        const matched = data.tasks.filter((task) => task.command === command
          && before.get(task.id) && before.get(task.id) === after.get(task.id));
        if (!matched.length) return false;
        if (passed > 0 || (result?.value?.kind === 'foreground' && result.value.exitCode > 0)) {
          for (const task of matched) observations.push({
            workspaceRoot:root, taskRef:digest(task.id), sourceEventRef:digest(JSON.stringify([id,task.id])),runRef:digest(id),
            fingerprint:digest('test-v1:' + command), outcome:passed>0?'success':'failure',
          });
        }
        if (!Number.isSafeInteger(passed) || passed<=0) return false;
        run.actor = attempt.actor;
        run.workspace = attempt.workspace;
        run.tool = attempt.name;
        if (typeof attempt.callId==='string' && attempt.callId.length<=256) run.callId = attempt.callId;
        if (Array.isArray(result.content) && result.content.length) run.outputDigest = digest(JSON.stringify(result.content));
        run.at = Date.now();
        run.passed = passed;
        run.proofs = Object.fromEntries(matched.map(({ id }) => [id, before.get(id)]));
      });
      if (step && observations.length) step.bound = observations[0].taskRef;
      if (feedback) for (const row of observations) {
        Promise.resolve(feedback(row)).catch(()=>warn('[tiangong] Feedback unavailable.'));
      }
    } catch { warn('[tiangong] Test evidence could not be sealed.'); }
  }

  function dispose() {
    closed = true;
    while (handles.length) {
      try { handles.pop()(); } catch { /* 继续卸载 */ }
    }
  }
  try {
    if (typeof ctx.on === 'function') {
      const hooks=[['tools/execute', execute], ['tools/result', finalized]];
      if (coordination?.prepare || learning?.prepare) hooks.unshift(['tools/pre-execute',(exec,next)=>{
        learning?.prepare?.(exec);
        return coordination?.prepare ? coordination.prepare(exec,next) : next();
      }]);
      for (const [name, callback] of hooks) {
        const off = ctx.on(name, callback, name==='tools/pre-execute' ? {prepend:true} : undefined);
        handles.push(typeof off === 'function' ? off
          : () => typeof off?.dispose === 'function' ? off.dispose() : ctx.off?.(name, callback));
      }
    }
  } catch { dispose(); }
  dispose.registered = !closed && handles.length===((coordination?.prepare || learning?.prepare)?3:2);
  return dispose;
}
