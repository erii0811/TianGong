/** 仅在展开后预览原生 Team。派工、恢复与放行都须逐次确认。 */
import * as React from 'react';
import { RPC_CHANNELS } from '../../shared/constants.mjs';
import { callTiangongRpc } from '../../rpc/carrier.mjs';
import { unwrapRpcResult } from './MemoryTab.js';

const h = React.createElement;
const row = (...children) => h('div', { className: 'tg-dsh-workRow' }, ...children);
const grid = (...children) => h('div', { className: 'tg-dsh-coopGrid' }, ...children);
const hint = text => h('p', { className: 'tg-dsh-cardSubtitle' }, text);
const chip = text => h('span', { className: 'tg-dsh-usageMetaChip tg-dsh-tabular' }, text);
const button = (text, onClick, disabled = false, tone = '') => h('button', {
  type: 'button', className: 'tg-dsh-button' + (tone ? ' tg-dsh-button' + tone : ''), onClick, disabled,
}, text);
const field = (name, control) => h('label', { className: 'tg-dsh-workField' }, name, control);
const running = record => record.status === 'running';
const modes = ['assist', 'orchestrate', 'auto', 'adaptive'];
const roles = ['review', 'implement', 'verify'];
const errors = ['conflict', 'not-selected', 'evidence-required', 'host-unavailable', 'retry-limit', 'read-only'];
const manual = ['assist', 'manual-required', 'no-evidence', 'no-gain', 'positive-gain', 'manual'];
const number = value => value == null ? '—' : value.toLocaleString();

async function request(connection, payload, signal) {
  return unwrapRpcResult(await callTiangongRpc(connection, RPC_CHANNELS.engineering,
    'engineering.coordinate', payload, signal));
}

export function CollabPanel({ connection, t, data, refresh, busy: refreshing }) {
  const [open, setOpen] = React.useState(false);
  const [view, setView] = React.useState(null);
  const [choice, setChoice] = React.useState({ role: 'review' });
  const [draft, setDraft] = React.useState(null);
  const [pending, setPending] = React.useState(null);
  const [notice, setNotice] = React.useState('');
  const [loading, setLoading] = React.useState(false);
  const [writing, setWriting] = React.useState(false);
  const [version, reload] = React.useState(0);
  const write = React.useRef(null);
  const { workspaceId, workspaceRoot, revision, tasks } = data;
  const available = Boolean(workspaceId && workspaceRoot);
  const c = (key, vars) => t('coop.' + key, vars);
  const errorText = err => {
    const code = String(err?.code || '').split('/').at(-1);
    return errors.includes(code) ? c('error.' + code) : c('error.failed');
  };
  const query = { workspaceId, workspaceRoot, ...choice };
  // 本地回执已确认的 Git 候选不会出现在批量建议中。只预览这一项的独审资格。
  if (choice.role === 'review' && tasks.length === 1 && tasks[0].status === 'verified') {
    query.taskId = tasks[0].id;
  }
  const taskState = JSON.stringify(tasks.map(item => [item.id, item.status, item.receiptId]));

  React.useEffect(() => {
    setPending(null);
    setWriting(false);
    setDraft(null);
    setView(null);
    setNotice('');
    setChoice({ role: 'review' });
    return () => {
      write.current?.abort();
      write.current = null;
    };
  }, [connection, workspaceId, workspaceRoot]);

  React.useEffect(() => {
    if (!write.current) setPending(null);
  }, [revision, taskState]);

  React.useEffect(() => {
    if (!open || !available || pending) return undefined;
    const controller = new AbortController();
    let timer;
    let previous = [];
    async function load() {
      try {
        const next = await request(connection, { action: 'preview', ...query }, controller.signal);
        if (controller.signal.aborted) return;
        setView(next);
        const active = next.records.filter(running);
        const ended = previous.some(r => running(r) && !active.some(job => job.child === r.child));
        previous = next.records;
        if (active.length) timer = setTimeout(load, 5000);
        if (ended) void refresh?.();
      } catch (err) {
        if (!controller.signal.aborted) {
          setView(null);
          setNotice(errorText(err));
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    setLoading(true);
    void load();
    return () => { clearTimeout(timer); controller.abort(); };
  }, [open, available, connection, workspaceId, workspaceRoot, revision, taskState, choice, version, pending]);

  // 确认使用首次点击时的任务、会话、子项和版本。重复点击及旧版本均不得另发一单。
  async function confirm() {
    if (!pending || locked || write.current || pending.body.revision !== revision) return;
    const controller = new AbortController();
    write.current = controller;
    setWriting(true);
    setNotice('');
    try {
      if (pending.challenge) {
        unwrapRpcResult(await callTiangongRpc(connection,RPC_CHANNELS.engineering,'engineering.armException',
          {workspaceId,workspaceRoot,id:pending.challenge.id,candidate:pending.challenge.candidate,confirmed:true},
          controller.signal));
      } else {
        const next=await request(connection, { ...pending.body, confirmed: true }, controller.signal);
        if (!controller.signal.aborted && ['transfer','reconcileTransfer'].includes(pending.body.action)) {
          setChoice({role:'review',lead:next.lead});
        }
      }
      if (controller.signal.aborted) return;
      if (pending.body.action === 'checkpoint') setDraft(null);
      setNotice(pending.challenge?c('armed'):c('done', { action: pending.label }));
      void refresh?.();
    } catch (err) {
      if (!controller.signal.aborted) setNotice(errorText(err));
    } finally {
      if (write.current === controller) {
        write.current = null;
        setWriting(false);
        setPending(null);
      }
    }
  }

  const locked = refreshing || loading || writing || data.readOnly || view?.readOnly || view?.revision !== revision;
  async function previewException(taskId,lead) {
    if (locked || write.current || pending) return;
    const controller = new AbortController();
    write.current=controller;
    setWriting(true);
    try {
      const body={workspaceId,workspaceRoot,taskId,lead,revision};
      const challenge=unwrapRpcResult(await callTiangongRpc(connection,RPC_CHANNELS.engineering,
        'engineering.previewException',body,controller.signal));
      if (!controller.signal.aborted) setPending({key:'exception/'+taskId,body,challenge,label:c('action.exception'),
        description:c('exceptionHint',{files:challenge.files.join(', '),candidate:challenge.candidate.slice(0,16),
          lead,until:new Date(challenge.expires).toLocaleTimeString()})});
    } catch {
      if (!controller.signal.aborted) setNotice(c('unavailableException'));
    } finally {
      if (write.current===controller){write.current=null;setWriting(false);}
    }
  }
  function action(name, params, description, disabled = false, tone = '') {
    const key = name + '/' + (params.taskId ?? '');
    const label = c('action.' + name);
    if (pending?.key === key) return h('div', { className: 'tg-dsh-workStack', role: 'group', 'aria-label': label },
      hint(pending.description),
      row(button(t('work.confirm') + ' · ' + label, confirm, locked || disabled, 'Danger'),
        button(t('work.cancel'), () => setPending(null), writing)));
    const body = { workspaceId, workspaceRoot, revision, epoch: view.epoch, generation: view.orchestration?.generation,
      action: name === 'batch' ? 'dispatch' : name, ...params };
    const frozen = view.orchestration?.frozen && !['freeze','restore','finish','reopen','takeover','cancel','transfer','reconcileTransfer','reconcileOperations'].includes(name);
    return button(label, () => {
      if (['dispatch','resume','freeze','finish','transfer'].includes(body.action)) body.requestId = globalThis.crypto.randomUUID();
      setPending({ key, label, body, description });
    }, locked || !!pending || disabled || frozen, tone);
  }
  function select(label, value, items, change, disabled = false) {
    return field(label, h('select', { 'aria-label': label,
      className: 'tg-dsh-input', value, disabled: disabled || !!pending || !items.length, onChange: e => change(e.target.value),
    }, items.map(([id, name]) => h('option', { value: id, key: id }, name))));
  }

  function content() {
    if (!available) return hint(c('empty'));
    if (!view) return null;
    const { hosts, routes, records, selection, inspection, spent, orchestration: flow } = view;
    const lead = view.lead || '';
    const host = hosts.find(item => item.key === lead);
    const team = host && host.team !== false;
    const model = choice.model ?? routes[0] ?? '';
    const route = { ...choice, lead, model };
    const config = draft ?? view;
    const mode = config.mode;
    const limit = Number(config.limit);
    const tokenBudget = Number(config.tokenBudget);
    const active = records.some(running);
    const invalid = !Number.isInteger(limit) || limit < 1 || limit > 8
      || !Number.isInteger(tokenBudget) || tokenBudget < Math.max(1, spent) || tokenBudget > 10000000;
    const change = (key, value) => setDraft({ mode, limit: config.limit, tokenBudget: config.tokenBudget, [key]: value });
    const numeric = (key, max) => field(c(key), h('input', { type: 'number', className: 'tg-dsh-input',
      value: config[key], min: 1, max, step: 1, disabled: !!pending || active || data.readOnly || view.readOnly,
      onChange: e => change(key, e.target.value) }));
    const selected = selection.items.filter(item => item.selected && item.reason !== 'manual');
    const batch = selected.map(item => item.id).join(', ');
    const stale = revision !== view.revision;
    const unavailable = !lead || !routes.includes(model) || Boolean(draft);
    const dispatchHint = (id, tokens) => c('dispatchHint', {
      id, lead, model, role: c('role.' + choice.role), tokens: number(tokens),
    });

    function taskRow(task) {
      const item = selection.items.find(x => x.id === task.id);
      const info = inspection.items.find(x => x.id === task.id);
      if (!item || !info) return null;
      const record = records.find(x => x.id === task.id && x.current !== false);
      const id = task.id;
      const state = record?.status;
      const completed = record?.nativeStatus === 'completed';
      const paused = state === 'paused';
      const busy = state === 'running';
      const interrupted = state === 'interrupted' || state === 'uncertain';
      const controls = record ? { taskId: id, child: record.child, lead: record.lead } : {};
      const control = name => action(name, controls, c('control.' + name, { id, lead: record.lead }));
      const canDispatch = info.complete && manual.includes(item.reason) && !unavailable && (selection.availableSlots || item.selected)
        && (!paused || (record.lead === lead && record.role===choice.role && record.model===model));
      const canClose = !completed && state === 'returned' && record.verified && task.status === 'verified'
        && record.receipt === task.receiptId;
      const reason = !info.complete ? 'scope' : item.reason;
      const needsTest = !completed && state === 'returned' && !canClose;
      const reviewPending = !task.delivery || task.delivery.stale
        || task.delivery.reasons?.some(reason => reason === 'review' || reason === 'separation');
      const offerDispatch = team && !busy && !interrupted && (task.status !== 'verified'
        || choice.role === 'review' && reviewPending && item.reason !== 'verified');
      return h('article', { key: id, className: 'tg-dsh-workItem' },
        row(h('strong', null, (task.dependsOn.length ? task.dependsOn.join(' + ') + ' → ' : '') + id + ' · ' + task.title),
          chip(t('engineering.' + task.status)), record ? chip(completed ? t('engineering.status.completed') : c('status.' + state)) : null,
          view.solo === id ? chip(c('timing')) : null),
        record ? hint(c('owner', { lead: record.lead, child: record.child, native: record.native ?? '—' })) : null,
        offerDispatch ? row(chip(c('risk.' + item.risk)),
          item.model ? chip(t('reasoning.effort.' + item.effort)) : null,
          item.estimatedTokens ? chip(c('estimate', { n: number(item.estimatedTokens) })) : null,
          item.netGainMs != null ? chip(c('gain', { ms: number(item.netGainMs) })) : null,
          hint(c('reason.' + reason))) : null,
        item.conflicts.length && !busy ? hint(c('conflicts', { ids: item.conflicts.join(', ') })) : null,
        task.sharedWith?.length ? hint(c('shared', { ids: task.sharedWith.join(', ') })) : null,
        h('details', null, h('summary', null, c('scope', { n: task.files.length, review: info.reviewFiles.length })),
          hint(task.files.join(' · ')), hint(task.acceptance),
          info.reviewFiles.length ? hint(c('review') + ' · ' + info.reviewFiles.join(', ')) : null,
          info.reusedFiles.length ? hint(t('engineering.reused') + ' · ' + info.reusedFiles.join(', ')) : null),
        record?.report ? h('p', { className: 'tg-dsh-workText' }, record.report) : null,
        paused ? hint(c('resumeAs',{role:c('role.'+record.role),model:record.model})) : null,
        needsTest ? hint(task.canVerify ? c('verifyHint') : c('testHint', { command: task.command })) : null,
        row(offerDispatch
          ? action(paused ? 'resume' : 'dispatch', { ...route, taskId: id, binding: item.binding }, dispatchHint(id, item.estimatedTokens),
            !canDispatch, 'Primary') : null,
        team && !active && !paused && !interrupted && task.status === 'ready' && info.complete && !view.solo
          ? action('solo', { taskId: id }, c('soloHint', { id })) : null,
        team && busy ? control('pause') : null,
        team && (busy || paused || interrupted || needsTest || ['failed', 'budget', 'stalled'].includes(state)) ? control('takeover') : null,
        team && (busy || paused) ? control('cancel') : null,
        flow && (!flow.owner || flow.owner===lead) && host && !flow.frozen && workspaceId && !active && !task.liveRequired && !task.resources?.length
          && task.files.length<=2 && item.risk!=='high'
          ? pending?.key==='exception/'+id ? action('exception',{taskId:id},pending.description)
            : button(c('action.exception'),()=>previewException(id,lead),locked||!!pending) : null,
        team && canClose && record.nativeStatus === 'in_progress' ? control('close') : null));
    }

    return h(React.Fragment, null,
      stale ? row(hint(c('error.conflict')), button(t('work.reload'), () => refresh?.(), writing)) : null,
      flow ? h('section',{className:'tg-dsh-workItem'},
        row(h('strong',null,c('phase.'+flow.phase)),chip(c('generation',{n:flow.generation})),
          chip(c('budgetLeft',{n:number(flow.budget.available),reserve:number(flow.budget.reserve)}))),
        flow.checkpoint ? hint(c('point',{at:new Date(flow.checkpoint.at).toLocaleString(),
          ids:flow.checkpoint.drift.join(', ')||'—'})) : null,
        flow.control ? hint(c('inventoryNow',{...flow.control,jobs:flow.control.unknown?c('jobsUnknown'):flow.control.jobs,
          owner:flow.owner??'—',operations:flow.unresolvedOperations})) : null,
        flow.phase==='paused' && flow.control?.blockers.length ? hint(c('blockedTransfer',{
          reasons:flow.control.blockers.map(key=>c('block.'+key)).join(' · ')})) : null,
        flow.report ? hint(c('report',{done:flow.report.done.join(', ')||'—',remaining:flow.report.unfinished.join(', ')||'—',
          unknown:flow.report.unknown.length,local:flow.report.localOnly?.join(', ')||'—',
          jobs:flow.report.unknownJobs ? c('jobsUnknown') : flow.report.jobs.length})) : null,
        flow.board ? hint(c('boardNow',{path:flow.board.path,done:flow.board.done,pending:flow.board.pending})) : null,
        flow.checkpoint?.board ? hint(c('boardThen',{
          path:flow.checkpoint.board.path,done:flow.checkpoint.board.done,pending:flow.checkpoint.board.pending,
          status:c(flow.checkpoint.board.changed===true?'boardChanged':
            flow.checkpoint.board.changed===false?'boardSame':'boardUnknown'),
        })) : null,
        flow.report?.inventory ? hint(c('inventory.'+flow.report.inventory.kind,flow.report.inventory)) : null,
        row(...(flow.phase==='closed'?['reopen']:flow.phase==='paused'?['restore','finish']:
          ['pending','transferring'].includes(flow.phase)?['finish']:['freeze','finish']).map(name=>
          h(React.Fragment,{key:name},action(name,{lead,...(['restore','reopen'].includes(name) && {checkpoint:flow.checkpoint?.id})},
            c('control.'+name),!lead || !!draft || (name==='restore' && flow.control?.canRestore===false))))),
        team && flow.transfer?.enabled ? action('transfer',{lead,enableTeam:true,checkpoint:flow.checkpoint.id},
          c('control.transfer'),lead!==flow.owner || !!draft) : null,
        flow.unresolvedOperations && ['pending','reconciling'].includes(flow.phase)
          ? action('reconcileOperations',{lead},c('control.reconcileOperations',{n:flow.unresolvedOperations}),lead!==flow.owner) : null,
        flow.transfer?.disposition==='uncertain' ? hint(c('uncertainTransfer',{target:flow.transfer.target})) : null,
        ((team && flow.phase==='transferring') || flow.transfer?.reconnect)
          ? action('reconcileTransfer',{lead:flow.owner,enableTeam:true,checkpoint:flow.transfer.checkpoint},
            c('control.reconcileTransfer'),!!draft) : null,
        flow.transfer?.state==='committed' ? hint(c('transferred',{target:flow.transfer.target}))
          : flow.phase==='paused' && !flow.transfer?.enabled ? hint(c('transferDisabled')) : null) : null,
      grid(select(c('lead'), lead, [...(!lead ? [['', c('choose')]] : []),
        ...hosts.map(x => [x.key, x.team === false ? x.key : x.key + ' · ' + x.running + '/' + x.limit])],
      value => { setDraft(null); setChoice({ role: choice.role, lead: value }); })),
      !hosts.length ? hint(c('noHost')) : !lead ? hint(c('choose')) : !team ? hint(c('noTeam')) : null,
      team && tasks.length ? h(React.Fragment, null,
      row(chip(c('mode.' + view.mode)), chip(c('spent', { used: number(spent), max: number(view.tokenBudget) })),
        chip(c('slots', { n: selection.availableSlots }))),
      grid(select(c('mode'), mode, modes.map(id => [id, c('mode.' + id)]), value => change('mode', value),
        active || data.readOnly || view.readOnly),
        numeric('limit', 8), numeric('tokenBudget', 10000000)),
      row(action('checkpoint', { mode, limit, tokenBudget, lead }, c('saveHint', {
        mode: c('mode.' + mode), limit, budget: number(tokenBudget),
      }), active || invalid), draft ? button(t('work.cancel'), () => setDraft(null), !!pending) : null,
      hint(invalid ? c('invalid') : draft ? c('unsaved') : c('policy.' + mode))),
      grid(select(c('model'), model, routes.map(id => [id, id]), value => setChoice({ ...choice, model: value, effort: undefined })),
      select(c('role'), choice.role, roles.map(id => [id, c('role.' + id)]), role => setChoice({ ...choice, role })),
      select(c('effort'), choice.effort ?? '', [['', c('autoEffort')],
        ...['low', 'medium', 'high'].map(id => [id, t('reasoning.effort.' + id)])],
      effort => setChoice({ ...choice, effort: effort || undefined }))),
      !routes.length ? hint(c('noModel')) : null,
      batch ? row(action('batch', { ...route, batch: view.batch }, dispatchHint(batch, selection.estimatedTokens), unavailable, 'Primary'), hint(batch)) : null) : null,
      !tasks.length ? hint(c('empty')) : null,
      tasks.map(taskRow),
      records.length ? h('details', null,
        h('summary', null, c('history', { n: records.length })),
        records.map(r => h('article', { className: 'tg-dsh-workItem', key: r.child },
          row(h('strong', null, r.id + ' · ' + c('attempt', { n: r.attempt })),
            chip(r.nativeStatus === 'completed' ? t('engineering.status.completed') : c('status.' + r.status)),
            c('role.' + r.role), r.model, t('reasoning.effort.' + r.effort)),
          hint([new Date(r.start).toLocaleString(), r.at && new Date(r.at).toLocaleString(),
            c('usage', { n: number(r.tokens), reserve: number(r.reserve) }), r.receipt].filter(Boolean).join(' · ')),
          r.report ? h('p', { className: 'tg-dsh-workText' }, r.report) : null))) : null);
  }

  return h('section', { className: 'tg-dsh-card tg-dsh-workStack tg-dsh-coop', 'aria-busy': writing || loading },
    h('div', { className: 'tg-dsh-cardHeader' },
      h('h3', { className: 'tg-dsh-cardTitle' }, c('title')),
      row(open && available ? button(t('work.reload'), () => { setNotice(''); reload(version + 1); }, loading || !!pending) : null,
        h('button', { type: 'button', className: 'tg-dsh-button', 'aria-expanded': open, disabled: writing,
          onClick: () => {
            if (open) { setView(null); setLoading(false); }
            setOpen(!open);
            setPending(null);
            setNotice('');
          } }, c(open ? 'collapse' : 'expand')))),
    open && (loading || notice) ? h('span', { role: 'status' }, loading ? t('work.loading') : notice) : null,
    open ? content() : null);
}
