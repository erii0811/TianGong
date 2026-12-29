/** 仅当前页订阅。所有写操作带上打开时的工作区和版本，失败保留草稿。 */
import * as React from 'react';
import { RPC_CHANNELS, GUARD_RPC_METHODS as GUARDS } from '../../shared/constants.mjs';
import { callTiangongRpc } from '../../rpc/carrier.mjs';
import { unwrapRpcResult } from './MemoryTab.js';

import { CollabPanel } from './CollabPanel.js';

const h = React.createElement;
const button = (label, onClick, disabled = false, tone = '') => h('button', {
  type: 'button', className: 'tg-dsh-button ' + (tone ? 'tg-dsh-button' + tone : ''), onClick, disabled,
}, label);
const row = (...children) => h('div', { className: 'tg-dsh-workRow' }, ...children);
const hint = text => h('p', { className: 'tg-dsh-cardSubtitle' }, text);
const badge = value => h('span', { className: 'tg-dsh-usageMetaChip' }, value);
const card = (...children) => h('section', { className: 'tg-dsh-card tg-dsh-workStack' }, ...children);
const heading = title => h('h3', { className: 'tg-dsh-cardTitle' }, title);
const date = ts => ts ? new Date(ts).toLocaleString() : '—';
function field(label, value, change, multiline = false) {
  return h('label', { className: 'tg-dsh-workField' }, label,
    h(multiline ? 'textarea' : 'input', {
      className: 'tg-dsh-input', value: value ?? '', onChange: e => change(e.target.value),
      ...(multiline ? { rows: 4 } : { type: 'text' }),
    }));
}
function select(label, value, items, change) {
  return h('label', { className: 'tg-dsh-workField' }, label,
    h('select', { className: 'tg-dsh-input', value, onChange: e => change(e.target.value) },
      items.map(([key, title]) => h('option', { key, value: key }, title))));
}

function Confirm({ label, confirm, t, disabled, approval = true, detail }) {
  const [pending, set] = React.useState(false);
  return pending === approval
    ? row(detail ? hint(detail) : null,
        button(t('work.confirm') + ' · ' + label, () => { set(false); confirm(); }, disabled, 'Danger'),
        button(t('work.cancel'), () => set(false)))
    : button(label, () => set(approval), disabled);
}

function useResource(connection, channel, method, t, onMemoriesMutated, target) {
  const [data, setData] = React.useState(null);
  const [message, setMessage] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const request = React.useRef(null);
  const writing = React.useRef(false);
  const run = async (action, payload = {}, onCommit) => {
    if (writing.current) return false;
    writing.current = Boolean(action);
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const invoke = async (name, body) => unwrapRpcResult(
      await callTiangongRpc(connection, channel, name, { ...body, ...target }, controller.signal),
    );
    setBusy(true);
    setMessage('');
    let committed = false;
    try {
      if (action) {
        const response = await invoke(action, payload);
        committed = true;
        if (!controller.signal.aborted) onCommit?.(response);
        if ((action === 'review.decide' && payload.action !== 'reject')
          || (action === 'review.maintain' && payload.action === 'undo')) onMemoriesMutated?.();
      }
      if (controller.signal.aborted) return false;
      const result = await invoke(method, {});
      if (controller.signal.aborted) return false;
      setData({ ...result, ...target });
      if (committed) setMessage(t('work.saved'));
      return true;
    } catch (err) {
      if (!controller.signal.aborted) {
        if (method === 'knowledge.audit') {
          setData(null);
          setMessage(t(committed ? 'work.reloadFailed' : 'knowledge.reload'));
          return committed;
        }
        if (action === 'review.maintain' || (method === 'review.overview' && (!action || committed))) {
          // 提交结果不明或回读失败时，先刷新再允许操作，避免重用旧版确认。
          setData(prev => prev?.maintenance ? { ...prev, maintenance: { ...prev.maintenance, version: null } } : prev);
        }
        if (method === 'skills.overview') {
          const invalid = !committed && action && ['tiangong/invalid-argument', 'tiangong/secret-detected'].includes(err?.code);
          // 保留本地草稿和三方内容。写入结果不明或刷新失败时，先回读再允许操作。
          setData(prev => prev && { ...prev, stale: !invalid });
          setMessage(t(committed ? 'work.reloadFailed' : invalid ? 'asset.invalid'
            : err?.code === 'tiangong/conflict' ? 'asset.changed' : 'asset.reload'));
          return committed;
        }
        const boardWrite = action === 'engineering.boardWrite' || action === 'engineering.boardRecover';
        const issue = boardWrite && err?.code === 'tiangong/conflict' ? 'board.reload'
          : boardWrite && err?.code === 'tiangong/unsafe-board' ? 'board.unsafe'
          : action === 'review.maintain' && err?.code === 'tiangong/conflict' ? 'maintenance.conflict'
          : action === 'review.maintain' ? 'maintenance.reload'
          : action === 'engineering.prepare' && err?.code === 'tiangong/conflict' ? 'evidence.conflict'
          : action === 'engineering.prepare' && err?.code === 'tiangong/evidence-unavailable' ? 'engineering.unavailable'
          : null;
        setMessage(committed ? t('work.reloadFailed') : issue ? t(issue) : String(err?.message || t('work.failed')));
      }
      return committed;
    } finally {
      if (request.current === controller) {
        writing.current = false;
        if (!controller.signal.aborted) setBusy(false);
      }
    }
  };
  React.useEffect(() => {
    setData(null);
    void run();
    return () => {
      request.current?.abort();
      request.current = null;
      writing.current = false;
    };
  }, [connection, method, target.workspaceId, target.workspaceRoot, target.scopeKey]);
  return { data, message, busy, run, locked: busy || data?.readOnly === true, t };
}

function GuardAudit({ data, run, locked, t }) {
  const [action, setAction] = React.useState('');
  const [rule, setRule] = React.useState('');
  const [now, setNow] = React.useState(() => Date.now());
  const until = data.silence?.untilMs || 0;
  const minutes = Math.max(0, Math.ceil((until - Math.max(Date.now(), now)) / 60000));
  React.useEffect(() => {
    if (!minutes) return undefined;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(50, until - (minutes - 1) * 60000 - Date.now()));
    return () => clearTimeout(timer);
  }, [until, minutes, now]);
  const entries = data.entries ?? [];
  const visible = entries.filter(x => (!rule || x.rule === rule) && (!action || x.action === action));
  const rules = [...new Set(entries.map(x => x.rule))].sort();
  const actions = ['deny', 'ask', 'allow', 'remind', 'silent_skip'];
  return h(React.Fragment, null,
    card(row(heading(t('audit.quality')), badge(minutes ? t('audit.remaining', { minutes }) : t('audit.on')),
      button(minutes ? t('audit.resume') : t('audit.silence'), () => {
        setNow(Date.now());
        void run(GUARDS.silenceSet, minutes ? { clear: true } : { durationMs: 3600000 });
      }, locked)), hint(t('audit.description'))),
    card(row(heading(t('audit.recent')), badge(visible.length + ' / ' + entries.length), badge(data.backend),
      h(Confirm, { label: t('audit.clear'), confirm: () => run(GUARDS.auditClear, { confirmed: true }),
        t, disabled: locked || !entries.length })),
    row(select(t('audit.rule'), rule, [['', t('work.all')], ...rules.map(x => [x, x])], setRule),
      select(t('audit.action'), action, [['', t('work.all')], ...actions.map(x => [x, t('audit.' + x)])], setAction)),
    !visible.length ? hint(t('audit.empty')) : null,
    visible.map(x => h('article', { className: 'tg-dsh-workItem', key: x.id },
      row(badge(t('audit.' + x.action)), h('strong', null, x.rule), date(x.ts),
        !x.persisted ? badge(t('audit.volatile')) : null),
      hint([x.hook, x.target, x.reason].filter(Boolean).join(' · '))))));
}

function SkillExport({ text, t }) {
  const [status, setStatus] = React.useState('');
  const copy = async () => {
    try {
      await globalThis.navigator.clipboard.writeText(text);
      setStatus('asset.copied');
    } catch {
      setStatus('asset.copyManual');
    }
  };
  return h('details', { className: 'tg-dsh-boardPreview' },
    h('summary', null, t('asset.export')),
    h('label', { className: 'tg-dsh-workField' },
      h('textarea', { className: 'tg-dsh-input', 'aria-label': t('asset.export'), readOnly: true, value: text })),
    row(button(t('asset.copy'), copy), h('span', { role: 'status' }, status && t(status))));
}

function SkillAutomation({ data, manage, t }) {
  const { enabled, observed, shared = [] } = data.automation;
  const session = data.scopes?.find(scope => scope.key === data.activeScope)?.label;
  return h('section', { className: 'tg-dsh-workStack' },
    row(heading(t('asset.auto.title')), badge(t('asset.auto.observed', { count: observed })),
      manage(enabled ? 'disable' : 'enable')),
    hint(t('asset.auto.policy')),
    shared.length ? h('details', { className: 'tg-dsh-boardPreview' },
      h('summary', null, t('asset.auto.shared') + ' · ' + shared.length),
      shared.map(item => h('article', { className: 'tg-dsh-workItem', key: item.id },
        row(h('strong', null, item.name), badge(item.revision), item.license),
        h('p', { className: 'tg-dsh-workText' }, item.body),
        row(item.own ? manage('revoke', item)
          : manage('adopt', item, !enabled || !data.nativeAvailable || !session,
            t('asset.auto.adoptDetail', { ...item, session })))))) : null);
}

function SkillLibrary({ connection, t, workspaceId, workspaceRoot, parentLocked }) {
  const [scopeKey, setScopeKey] = React.useState('');
  const { data, run, busy, locked, message } = useResource(connection, RPC_CHANNELS.engineering,
    'skills.overview', t, null, { workspaceId, workspaceRoot, scopeKey: scopeKey || undefined });
  const [form, setForm] = React.useState(null);
  const [permission, setPermission] = React.useState(null);
  const automation = data?.automation;
  const disabled = locked || parentLocked || !workspaceId || !workspaceRoot || !data?.target
    || data.stale || data.scopeKey !== (scopeKey || undefined);
  const manageDisabled = disabled || automation?.version == null || automation.version === '';
  const change = key => value => setForm(prev => ({ ...prev, [key]: value }));
  const start = (v = {}, mode = 'source') => {
    setPermission(null);
    setForm({ name: v.name ?? '', source: v.source ?? 'local', license: v.license ?? '', description: v.description ?? '',
      tools: v.tools?.join(', ') ?? '', body: v.body ?? '', mode, conflictId: mode === 'resolve' ? v.id : undefined,
      baseId: mode === 'resolve' ? v.parentId : v.id });
  };
  const save = async () => {
    if (await run('skills.draft', { ...form, description: form.description || form.name, revision: form.revision || undefined,
      tools: splitList(form.tools) })) setForm(null);
  };
  // 每次回读都会产生新的快照，哪怕版本号未变也必须重新核对目标与权限。
  const manage = (action, item, blocked = false, detail) => h(Confirm, {
    key: action, t, approval: data, detail, label: t('asset.auto.' + action),
    disabled: manageDisabled || blocked,
    confirm: () => run('skills.manage', { action, version: automation.version, confirmed: true,
      ...(item ? { id: item.id } : {}), selectedKey: data.target }),
  });
  const decide = (v, action, checked) => h(Confirm, {
    key: action + checked, t, approval: data, label: t('asset.' + action),
    disabled: disabled || (action === 'publish' || action === 'rollback') && (!data.nativeAvailable
      || (v.permissionsChanged || action === 'rollback') && !checked),
    confirm: () => run('skills.decide', { id: v.id, action, confirmed: true, confirmPermissions: checked, selectedKey: data.target }),
  });
  return card(row(heading(t('asset.title')), button(t('asset.new'), () => start(), disabled || !!form),
      automation ? button(t('asset.import'), () => setForm({ mode: 'import', text: '', edit: 0 }), manageDisabled || !!form) : null,
      button(t('work.reload'), () => run(), busy), data?.readOnly ? badge(t('work.readOnly')) : null),
    hint(t('asset.boundary')), h('span', { role: 'status' }, busy ? t('work.loading') : message),
    data?.scopes?.length ? row(select(t('asset.target'), data.activeScope || '',
      [['', t('asset.choose')], ...data.scopes.map(x => [x.key, x.label])],
      value => { if (!busy) setScopeKey(value); })) : null,
    data && !data.nativeAvailable ? hint(t('asset.unavailable')) : null,
    automation ? h(SkillAutomation, { data, manage, t }) : null,
    form?.mode === 'import' ? h('div', { className: 'tg-dsh-workStack' },
      field(t('asset.paste'), form.text, text => setForm(prev => ({ ...prev, text, edit: prev.edit + 1 })), true),
      row(h(Confirm, {
        key: form.edit, t, approval: data, label: t('asset.submitImport'), disabled: manageDisabled || !form.text.trim(),
        confirm: () => run('skills.manage', { action: 'import', version: automation.version,
          confirmed: true, text: form.text, selectedKey: data.target }, () => setForm(null)),
      }), button(t('work.cancel'), () => setForm(null), busy)))
    : form ? h('div', { className: 'tg-dsh-workStack' },
      ...['name', 'description', 'source', 'license', 'revision', 'tools', 'body'].map(k =>
        h(React.Fragment, { key: k }, field(t('asset.' + k), form[k], change(k), k === 'body'))),
      row(button(t('asset.draft'), save, disabled || !form.name.trim() || !form.license.trim() || !form.body.trim(), 'Primary'),
        button(t('work.cancel'), () => setForm(null), busy))) : null,
    ...(data?.versions ?? []).map(v => {
      const { auto, conflicts = [] } = v;
      const checked = permission?.data === data && permission.id === v.id;
      const running = auto && v.current && ['trial', 'stable'].includes(auto.stage);
      const rollback = data.versions.find(x => x.id === v.rollbackId);
      const manualRollback = !auto && v.rollbackId && !rollback?.auto;
      return h('article', { className: 'tg-dsh-workItem', key: v.id },
        row(h('strong', null, v.name), badge(t('asset.status.' + v.status)), badge(v.revision),
          auto ? badge(t('asset.auto.' + auto.stage)) : null),
        v.mountedIn ? hint(t('asset.target') + ' ' + v.mountedIn) : null,
        hint([v.description, v.source, v.license, v.tools?.join(', ')].filter(Boolean).join(' · ')),
        auto ? row(hint(t('asset.auto.evidence', auto)), hint(t('asset.auto.comparison', auto)),
          hint(t('asset.auto.results', auto))) : null,
        v.body ? h('details', null, h('summary', null, t('asset.body')), h('p', { className: 'tg-dsh-workText' }, v.body)) : null,
        v.portable ? h(SkillExport, { t, text: v.portable }) : null,
        conflicts.length ? hint(t('asset.conflict') + ' · ' + conflicts.join(', ')) : null,
        v.preview ? h('details', null, h('summary', null, t('asset.diff')),
          ...['base', 'local', 'remote'].map(k => h('p', { key: k, className: 'tg-dsh-workText' }, t('asset.' + k) + ' · ' + v.preview[k]))) : null,
        v.rollbackId ? hint(t('asset.rollback') + ' · ' + (rollback?.revision ?? '—')) : null,
        !auto && (v.permissionsChanged && (v.status === 'draft' || v.current) || manualRollback) ? h('label', null,
          h('input', { type: 'checkbox', checked, disabled, onChange: e => setPermission(e.target.checked ? { data, id: v.id } : null) }),
          t('asset.permissions')) : null,
        row(!auto && (v.status === 'draft' || v.current && v.status === 'inactive') ? decide(v, 'publish', checked) : null,
          !auto && ['draft', 'conflict'].includes(v.status) ? decide(v, 'reject', checked) : null,
          v.status === 'active' || v.interrupted || running ? decide(v, 'disable', checked) : null,
          manualRollback ? decide(v, 'rollback', checked) : null,
          running ? manage('degrade', v) : null,
          running && auto.stage === 'stable' && auto.promotable === true && !conflicts.length
            ? manage('promote', v, false, t('asset.auto.promoteDetail', v)) : null,
          !auto && v.status === 'active' ? button(t('asset.local'), () => start(v, 'local'), !!form || disabled) : null,
          !auto && v.status === 'active' ? button(t('asset.remote'), () => start(v), !!form || disabled) : null,
          !auto && conflicts.includes('overlap') ? button(t('asset.resolve'), () => start(v, 'resolve'), !!form || disabled) : null));
    }));
}

function MemoryMaintenance({ data, run, locked, t }) {
  const { workspaceId, workspaceRoot, maintenance } = data;
  const { enabled, available, version, lastRunMs, stats, adjustments = [] } = maintenance;
  const disabled = locked || !workspaceId || !workspaceRoot || version == null || version === '';
  const control = (action, item) => h(Confirm, {
    // 调整或工作区发生变化后，不把上一次点击沿用到新的目标。
    key: JSON.stringify([workspaceId, workspaceRoot, version, enabled, available, data.readOnly, action, item]),
    t, label: t('maintenance.' + action), disabled: disabled || (action === 'enable' && !available),
    confirm: () => run('review.maintain', {
      action, workspaceRoot, version, confirmed: true, ...(item ? { id: item.id } : {}),
    }),
  });
  return card(
    row(heading(t('maintenance.title')), badge(t(enabled ? 'maintenance.enabled' : 'maintenance.disabled')),
      control(enabled ? 'disable' : 'enable')),
    hint(t('maintenance.description')),
    !available ? hint(t('maintenance.unavailable')) : null,
    row(hint(t('maintenance.lastRun', { time: date(lastRunMs) })),
      ...['duplicate', 'conflict', 'stale', 'onDemand', 'archived'].map(key =>
        badge(t('maintenance.stat.' + key) + ' ' + (stats?.[key] ?? '—')))),
    adjustments.length ? h('details', { className: 'tg-dsh-boardPreview' },
      h('summary', null, t('maintenance.adjustments', { count: adjustments.length })),
      adjustments.map(item => h('article', { className: 'tg-dsh-workItem', key: item.id },
        row(h('strong', null, item.title), badge(t('review.' + item.scope)), date(item.at)),
        row(badge(t('maintenance.reason.' + item.reason)),
          t('maintenance.state.' + item.previous) + ' → ' + t('maintenance.state.' + item.current),
          item.canUndo === true && item.id ? control('undo', item) : hint(t('maintenance.cannotUndo')))))) : null);
}

function KnowledgeReview({ workspaceId, workspaceRoot, connection, t }) {
  const {data,busy,message,run,locked}=useResource(connection,RPC_CHANNELS.engineering,
    'knowledge.audit',t,null,{workspaceId,workspaceRoot});
  const where=(path,line)=>path ? path+(line? '#L'+line : '') : '';
  return card(
    row(heading(t('knowledge.title')),button(t('work.reload'),()=>run(),busy),
      h('span',{role:'status'},busy?t('work.loading'):message)),
    hint(t('knowledge.boundary')),
    data && hint(t('manage.sources',Object.fromEntries(['document','source','test','memories','skills','external']
      .map(key=>[key,data.summary[key]??'—'])))),
    data && row(badge(t('knowledge.'+data.summary.status)),
      badge(t('knowledge.findings')+' '+data.summary.findings),
      badge(t('knowledge.reviewed')+' '+data.summary.reviewed),
      data.readOnly ? badge(t('work.readOnly')) : null),
    ...(data?.items??[]).map((item,i)=>h('div',{className:'tg-dsh-workRow',key:item.ticket??i},
      badge(t('knowledge.'+item.kind)),
      hint([where(item.path,item.line),where(item.peer,item.peerLine)].filter(Boolean).join(' ↔ ')),
      item.done ? badge(t('knowledge.reviewed')) : null,
      item.ticket ? h(Confirm,{label:t('knowledge.'+item.action),t,disabled:locked,
        detail:t('knowledge.boundary'),confirm:()=>run('knowledge.decide',{
          ticket:item.ticket,action:item.action,confirmed:true,
        })}) : null)),
  );
}

function MemoryReview({ data, run, locked, t, connection }) {
  const [draft, setDraft] = React.useState(null);
  const [inspect,showInspection] = React.useState(false);
  const [library,showLibrary] = React.useState(false);
  const stats = data.stats ?? {};
  const submit = async () => {
    if (await run(draft.fingerprint?'review.evolve':'review.propose', draft)) setDraft(null);
  };
  const issueDraft = item => ({
    kind: 'correction', title: item.title, scope: item.scope, key: item.key, expectedHash: item.contentHash,
    workspaceRoot: data.workspaceRoot, body: '', reason: '', source: '',
  });
  const set = key => value => setDraft(prev => ({ ...prev, [key]: value }));
  return h(React.Fragment, null,
    card(row(heading(t('review.health')),
      button(t('knowledge.title'),()=>showInspection(!inspect),!data.workspaceId || !data.workspaceRoot),
      button(t('asset.title'),()=>showLibrary(!library),!data.workspaceId),
      button(t('review.create'), () => setDraft({ kind: 'experience', workspaceRoot: data.workspaceRoot,
        scope: 'project', title: '', body: '', source: '', reason: '' }), locked || Boolean(draft), 'Primary')),
    hint(t('review.description')),
    row(...['active', 'disabled', 'stale', 'duplicate', 'unused', 'pending'].map(key =>
      badge(t('review.' + key) + ' ' + (stats[key] ?? 0))))),
    data.maintenance ? h(MemoryMaintenance, { data, run, locked, t }) : null,
    inspect ? h(KnowledgeReview,{key:JSON.stringify([data.workspaceId,data.workspaceRoot]),
      connection,t,workspaceId:data.workspaceId,workspaceRoot:data.workspaceRoot}) : null,
    library ? h(SkillLibrary, { key: JSON.stringify([data.workspaceId, data.workspaceRoot, data.readOnly]),
      connection, t, workspaceId: data.workspaceId, workspaceRoot: data.workspaceRoot, parentLocked: locked }) : null,
    data.evolution ? card(heading(t('evolution.title')),
      hint(t('evolution.stats',data.evolution.stats)),
      ...data.evolution.groups.slice(0,20).map(group=>{
        const {fingerprint,eligible,shared,globalEligible}=group;
        const act=shared?'revoke':'grant';
        return row(h('code',{key:fingerprint},fingerprint.slice(0,10)),
          badge(t('evolution.group',{n:group.tasks,r:group.recurrences})),
          button(t('evolution.correct'),()=>run('review.feedback',{fingerprint,action:'correct',workspaceRoot:data.workspaceRoot}),locked),
          eligible?button(t('evolution.draft'),()=>setDraft({kind:'experience',scope:'project',globalEligible,fingerprint,
            workspaceRoot:data.workspaceRoot,title:'',body:''}),locked||!!draft):null,
          eligible||shared?h(Confirm,{t,label:t('evolution.'+act),disabled:locked,
            confirm:()=>run('review.share',{fingerprint,action:act,workspaceRoot:data.workspaceRoot,confirmed:true})}):null);
      }).map((element,i)=>h(React.Fragment,{key:data.evolution.groups[i].fingerprint},element))) : null,
    draft ? card(heading(t('review.' + draft.kind)),
      draft.kind === 'experience'
        ? row(field(t('work.title'), draft.title, set('title')),
          select(t('review.scope'), draft.scope, (draft.fingerprint&&!draft.globalEligible?['project']:['project', 'global']).map(x => [x, t('review.' + x)]), set('scope')))
        : h('strong', null, draft.title),
      field(t('review.body'), draft.body, set('body'), true),
      draft.fingerprint ? hint(t('evolution.draft')+' · '+draft.fingerprint.slice(0,10)) :
        row(field(t('review.reason'), draft.reason, set('reason')), field(t('review.source'), draft.source, set('source'))),
      row(button(t('review.submit'), submit, locked || !draft.title.trim() || !draft.body.trim(), 'Primary'),
        button(t('work.cancel'), () => setDraft(null), locked))) : null,
    card(heading(t('review.proposals')), !data.proposals?.length ? hint(t('review.noProposals')) : null,
      (data.proposals ?? []).map(p => h('article', { className: 'tg-dsh-workItem', key: p.id },
        row(h('strong', null, p.title), badge(t(p.status === 'approved' && p.kind === 'experience' && /^(用户偏好|用户纠正) · [0-9a-f]{64}$/.test(p.source)
          ? 'review.autoSaved' : 'review.' + p.status)), badge(t('review.' + p.scope)), date(p.createdMs)),
        p.previousBody ? hint(t('review.before') + ' · ' + p.previousBody) : null,
        h('p', { className: 'tg-dsh-workText' }, p.body), hint([p.source, p.reason].filter(Boolean).join(' · ')),
        p.sourceInvalid?hint(t('evolution.invalid')):null,
        p.interrupted&&!p.canReconcile ? hint(t('review.interrupted')) : row(...(p.interrupted?['reconcile']:p.status === 'pending' ? p.sourceInvalid?['reject']:['approve', 'reject'] : p.status === 'approved' ? ['undo'] : []).map(action =>
          h(Confirm, { key: action, t, disabled: locked, label: t('review.' + action),
            confirm: () => run('review.decide', { id: p.id, action, confirmed: true, workspaceRoot: data.workspaceRoot }) })))))),
    card(heading(t('review.issues')), !data.issues?.length ? hint(t('review.noIssues')) : null,
      (data.issues ?? []).map(item => h('article', { key: item.key + item.kind, className: 'tg-dsh-workItem' },
        row(badge(t('review.' + item.kind)), h('strong', null, item.title), badge(t('review.' + item.scope)),
          item.contentHash ? button(t('review.correction'), () => setDraft(issueDraft(item)), locked || Boolean(draft)) : null),
        hint(t('review.detail.' + item.kind))))),
    card(heading(t('review.attribution')), data.truncated ? hint(t('review.limit')) : null,
      (data.attribution ?? []).map(item => h('article', { key: item.key, className: 'tg-dsh-workItem' },
        row(h('strong', null, item.title), badge(t('review.' + item.scope)), badge(item.origin),
          badge(t('review.hits') + ' ' + item.hitCount), date(item.lastHitMs),
          button(t('review.correction'), () => setDraft(issueDraft(item)), locked || Boolean(draft)))))));
}


const splitList = text => text.split(/[,，\n]/).map(x => x.trim()).filter(Boolean);
function ResourcePanel({ connection, t, data }) {
  const title = k => t('resources.' + k);
  const [sample, setSample] = React.useState(null);
  const [limit, setLimit] = React.useState(20);
  const [status, setStatus] = React.useState('');
  const current = React.useRef(null);
  React.useEffect(() => () => current.current?.abort(), [connection, data.workspaceRoot]);
  const load = async graph => {
    current.current?.abort();
    const next = new AbortController();
    current.current = next;
    setStatus('loading');
    try {
      const result = unwrapRpcResult(await callTiangongRpc(connection, RPC_CHANNELS.engineering,
        'engineering.resources', { workspaceId: data.workspaceId, workspaceRoot: data.workspaceRoot, graph }, next.signal));
      if (next.signal.aborted) return;
      setSample(result);
      setLimit(20);
      setStatus('');
    } catch {
      if (!next.signal.aborted) setStatus('failed');
    }
  };
  const hide = () => { current.current?.abort(); setSample(null); setStatus(''); };
  const metric = (key, value) => h('div', { className: 'tg-dsh-workItem', key },
    hint(title(key)), h('strong', null, value));
  const busy = status === 'loading';
  const asSize = bytes => (bytes / 1048576).toFixed(1) + ' MiB';
  const graph = sample?.local;
  return h('section', { className: 'tg-dsh-card tg-dsh-workStack tg-dsh-resources', 'aria-busy': busy },
    h('div', { className: 'tg-dsh-cardHeader' }, heading(title('open')),
      row(button(title('load'), () => load(false), busy || !data.workspaceRoot),
        sample || busy ? button(title('hide'), hide) : null, status ? hint(t('work.' + status)) : null)),
    sample ? h(React.Fragment, null,
      h('div', { className: 'tg-dsh-coopGrid' },
        metric('rss', asSize(sample.memory.rss)), metric('heap', asSize(sample.memory.heapUsed)),
        metric('ms', sample.inspectedMs + ' ms')),
      hint(title('snap')), heading(title('upstream')),
      row(badge('v' + sample.upstream.version), h('code', { title: sample.upstream.commit }, sample.upstream.commit.slice(0, 12)),
        badge(title('pin') + ' ' + sample.upstream.pinned)),
      hint(title('delta') + ' · ' + sample.upstream.changed.join(', ')),
      sample.comparison ? row(badge(t('projectHints.reference')+' v'+sample.comparison.version),
        h('code',{title:sample.comparison.commit},sample.comparison.commit.slice(0,12)),
        hint(sample.comparison.changed.join(', '))) : null,
      heading(title('caps')),
      row(badge(title('scopes') + ' ' + sample.scopes), badge(title('providers') + ' ' + (sample.providers ?? '—'))),
      h('div', { className: 'tg-dsh-coopGrid' }, ...Object.entries(sample.capabilities)
        .map(([k, names]) => metric(k, names.join(', ') || title(sample.scopes ? 'missing' : 'unknown')))),
      hint(title('hint')), row(heading(title('graphLabel')), button(title('graphRun'), () => load(true), busy || !data.tasks.length)),
      hint(title('localHint')), graph ? h(React.Fragment, null,
        row(badge(title('nodes') + ' ' + graph.nodes), badge(title('edge') + ' ' + graph.edges.length)),
        graph.limited ? hint(title('limited')) : null,
        ...graph.edges.slice(0, limit).map(([source, target], i) =>
          h('code', { key: i, className: 'tg-dsh-workItem' }, source + ' → ' + target)),
        graph.edges.length > limit ? button(title('more'), () => setLimit(limit + 20)) : null) : null) : null);
}

function ProjectHints({ hints, t }) {
  if (!hints) return null;
  const { principles, entries } = hints;
  const board = hints.board?.path === '.tiangong-dsh/task-board.md' ? null : hints.board;
  if (!board && !principles.length && !entries.length) return null;
  return h('section', { className: 'tg-dsh-card tg-dsh-workStack tg-dsh-projectHints' },
    row(heading(t('projectHints.title')), badge(t('projectHints.readOnly'))),
    board ? h(React.Fragment, null,
      row(h('code', null, board.path), badge(t('projectHints.checked') + ' ' + board.done + '/' + (board.done + board.pending))),
      board.items.length ? h('ul', null, board.items.map((title,i) => h('li',{ key:i }, title))) : null,
      board.pending > board.items.length ? hint(t('projectHints.remaining') + ' ' + (board.pending-board.items.length)) : null,
      hint(t('projectHints.explain'))) : null,
    principles.length ? hint(t('projectHints.review') + ' · ' + principles.join(' · ')) : null,
    entries.length ? h('div',null, hint(t('projectHints.verify')),
      entries.map(cmd => h('div',{ key:cmd },h('code',null,cmd)))) : null);
}

function LegacyPreview({ board, disabled, run, t }) {
  const [ids, setIds] = React.useState([]);
  const recover = async () => {
    if (await run('engineering.boardRecover', { version: board.version, ids, confirmed: true })) setIds([]);
  };
  return h('details', { className: 'tg-dsh-boardPreview' },
    h('summary', null, t('board.legacy', { count: board.legacy.length })),
    hint(t('board.legacyHint')),
    board.legacy.map(item => h('div', { className: 'tg-dsh-workItem', key: item.id },
      h('label', { className: 'tg-dsh-boardCheck' },
        h('input', { type: 'checkbox', disabled, checked: ids.includes(item.id),
        onChange: e => setIds(e.target.checked ? [...ids, item.id] : ids.filter(id => id !== item.id)) }),
        h('strong', null, item.id + ' · ' + item.title), badge(t('board.status.' + item.status))),
      item.dependsOn?.length ? hint(t('engineering.dependsOn') + ' · ' + item.dependsOn.join(', ')) : null)),
    row(h(Confirm, { key: JSON.stringify(ids), label: t('board.recover'), confirm: recover,
      disabled: disabled || !ids.length, t })));
}

function TaskBoard({ board, locked, run, t }) {
  const [draft, setDraft] = React.useState(null);
  const [undo, setUndo] = React.useState(null);
  // 只记录刚写入的准确版本。读到外部修改时不把它当作可以撤销的本次写入。
  const change = (method, input) => run(method, input, result => {
    setUndo(board.exists && result?.version && result.version !== board.version
      ? { version: result.version, text: board.text } : null);
  });
  const text = draft?.text ?? board.text;
  const stale = draft && draft.version !== board.version;
  const editing = draft?.editing || stale;
  const readOnly = board.readOnly || board.version == null;
  const disabled = locked || readOnly;
  const save = async () => {
    if (await change('engineering.boardWrite', { version: draft.version, text })) setDraft(null);
  };

  // 只使用 Host 对本版 Markdown 标出的勾选位置。手工编辑后，重新保存才能取得新的位置。
  const checks = board.checks ?? [];
  const total = board.done + board.pending;
  function toggle(offset, checked) {
    const next = text.slice(0, offset) + (checked ? 'x' : ' ') + text.slice(offset + 1);
    setDraft(next === board.text ? null : { version: board.version, text: next });
  }
  const raw = source => h('p', { className: 'tg-dsh-workText tg-dsh-boardText' }, source);
  return card(
    h('div', { className: 'tg-dsh-cardHeader' },
      row(heading(t('board.title')), readOnly ? badge(t('work.readOnly')) : null,
        !draft && total > 0 ? badge(t('projectHints.checked') + ' ' + board.done + '/' + total) : null),
      !editing && !readOnly ? button(t(text ? 'board.edit' : 'board.create'),
        () => setDraft({ version: board.version, text, editing: true }), disabled) : null),
    readOnly ? hint(t('board.reason.' + (board.reason || 'read-only'))) : null,
    stale ? h('div', { className: 'tg-dsh-workItem', role: 'alert' },
      hint(t('board.conflict')), raw(board.text)) : null,
    editing ? h('label', { className: 'tg-dsh-workField' }, t('board.markdown'),
      h('textarea', { className: 'tg-dsh-input', rows: 7, value: text, placeholder: t('board.placeholder'),
        readOnly: disabled || !!stale, onChange: e => setDraft({ ...draft, text: e.target.value }) }))
      : checks.length ? h('div', { className: 'tg-dsh-workStack' },
        checks.map(({ offset, title }) => h('label', { key: offset, className: 'tg-dsh-boardCheck' },
          h('input', { type: 'checkbox', checked: text[offset] !== ' ', disabled,
            onChange: e => toggle(offset, e.target.checked) }), title)),
        total > checks.length ? hint(t('board.more', { count: total - checks.length })) : null,
        h('details', { className: 'tg-dsh-boardPreview' }, h('summary', null, t('board.markdown')), raw(text)))
      : text ? raw(text) : !readOnly ? hint(t('board.empty')) : null,
    text || draft ? hint(t('board.hint')) : null,
    draft ? row(button(t('board.save'), save, disabled || stale || text === board.text || (!board.text && !text.trim()), 'Primary'),
      button(t('work.cancel'), () => setDraft(null), locked)) : null,
    !draft && undo && undo.version === board.version ? h(Confirm, {
      key: undo.version, label: t('board.undo'), disabled, t,
      confirm: () => run('engineering.boardWrite', undo, () => setUndo(null)) }) : null,
    board.legacy?.length ? h(LegacyPreview, { key: board.version, board, t, run: change, disabled: disabled || !!draft }) : null);
}

function EvidencePanel({ data, run, locked, t }) {
  const [open, setOpen] = React.useState(false);
  const [command, setCommand] = React.useState('node --test');
  const [lesson, setLesson] = React.useState(null);
  const submitLesson = async () => {
    if (await run('review.propose', lesson)) setLesson(null);
  };
  const prepare = () => run('engineering.prepare', {
    revision: data.revision, command: command.trim(), confirmed: true,
  });
  const list = (title, entries) => h('details', { className: 'tg-dsh-boardPreview' },
    h('summary', null, title + ' · ' + entries.length),
    entries.map(x => h('div', { key: x.id, className: 'tg-dsh-workItem' },
      row(h('strong', null, x.name || x.command), badge(x.status ? t('engineering.status.' + x.status) : t(x.valid ? 'engineering.valid' : 'engineering.stale')),
        x.at ? date(x.at) : null))));
  return card(h('div', { className: 'tg-dsh-cardHeader' },
    heading(t('evidence.title')),
    h('button', { type: 'button', className: 'tg-dsh-button', 'aria-expanded': open,
      onClick: () => setOpen(!open) }, t(open ? 'evidence.collapse' : 'evidence.expand'))),
  open ? h(React.Fragment, null,
    hint(t('evidence.prepareHint')),
    row(field(t('engineering.command'), command, setCommand),
      h(Confirm, { key: JSON.stringify([data.revision, command]), label: t('evidence.prepare'), t,
        disabled: locked || !!lesson || !command.trim(), confirm: prepare })),
    lesson ? card(heading(t('review.experience')), hint(t('engineering.lessonHint')),
      field(t('work.title'), lesson.title, title => setLesson({ ...lesson, title })),
      field(t('review.body'), lesson.body, body => setLesson({ ...lesson, body }), true),
      hint(lesson.source), row(button(t('review.submit'), submitLesson,
        locked || !lesson.body.trim() || !lesson.title.trim()
          || !data.tasks.some(item => item.id === lesson.taskId && item.receiptId === lesson.source && item.status === 'verified')),
      button(t('work.cancel'), () => setLesson(null), locked))) : null,
    data.tasks.map(task => h('article', { key: task.id, className: 'tg-dsh-workItem' },
        row(badge(t('engineering.' + task.status)), h('strong', null, task.id + ' · ' + task.title),
          task.verifiedAt ? date(task.verifiedAt) : null,
          task.status === 'verified' ? button(t('review.create'), () => setLesson({
            kind: 'experience', scope: 'project', workspaceRoot: data.workspaceRoot,
            taskId: task.id, title: task.title, body: '', source: task.receiptId, reason: task.acceptance.slice(0, 300),
          }), locked || Boolean(lesson)) : null,
          task.canVerify ? h(Confirm, { key: JSON.stringify([data.revision, task.receiptId]), label: t('engineering.verify'), disabled: locked, t,
            confirm: () => run('engineering.verify', { taskId: task.id, receiptId: task.receiptId,
              revision: data.revision, workspaceRoot: data.workspaceRoot }) }) : null),
        hint(task.acceptance), row(h('code', null, task.command), ...task.files.map(badge)),
        task.resources?.length ? hint(t('engineering.resources')+' · '+task.resources.join(', ')) : null,
        data.workspaceId ? row(button(t('evidence.check'),()=>run('engineering.audit',
          {taskId:task.id,revision:data.revision,workspaceRoot:data.workspaceRoot}),locked),
          task.delivery?.eligible && !task.delivery.stale && !task.delivery.accepted && task.delivery.contract
            ? h(Confirm,{key:JSON.stringify([data.revision, task.delivery.contract]),t,disabled:locked,label:t('evidence.accept'),
            confirm:()=>run('engineering.audit',{workspaceRoot:data.workspaceRoot,taskId:task.id,revision:data.revision,
              confirmed:true,accept:true,contract:task.delivery.contract})}) : null,
          task.delivery ? badge(t('evidence.'+(task.delivery.stale?'stale':task.delivery.accepted?'accepted':
            task.delivery.eligible?'ready':'missing'))) : null) : null,
        task.delivery?.live ? hint(t('evidence.live.'+task.delivery.live.status)
          +(task.delivery.live.request?' · '+task.delivery.live.request.slice(0,16):'')
          +(task.delivery.live.issuer?' · '+task.delivery.live.issuer:'')) : null,
        task.delivery ? hint([...task.delivery.reasons.map(r=>t('evidence.'+r)),
          ...(task.delivery.coverage??[]).map(f=>task.files[f.index]+' '+f.covered+'/'+(f.total??'?'))].join(' · ')) : null,
        task.delivery?.reasons?.some(reason => reason === 'review' || reason === 'separation')
          ? hint(t('evidence.reviewHint')) : null,
        task.dependsOn?.length ? hint(t('engineering.dependsOn') + ' · ' + task.dependsOn.join(', ')) : null,
        task.sharedWith?.length ? hint(t('engineering.shared') + ' · ' + task.sharedWith.join(', ')) : null,
        task.snapshotUnavailable ? hint(t('engineering.unavailable')) : null,
        task.status === 'stale' && !task.changedFiles?.length ? hint(t('engineering.recheck')) : null,
        task.reusedFiles?.length ? hint(t('engineering.reused') + ' · ' + task.reusedFiles.join(', ')) : null,
        task.changedFiles?.length ? hint(t('engineering.changed') + ' · ' + task.changedFiles.join(', ')) : null)),
    list(t('engineering.receipts'), data.receipts), list(t('engineering.teams'), data.teams),
    list(t('engineering.jobs'), data.jobs)) : null);
}

function OfficialList({connection,t,settingsState,settingsController}) {
  const {data,busy,message,run}=useResource(connection,RPC_CHANNELS.engineering,'skills.catalog',t,null,{});
  const current=settingsState?.data?.officialSkills;
  const locked=!current || settingsState.saving || settingsState.readOnly || busy;
  return h('div',{className:'tg-dsh-workStack'},
    hint(t('manage.scope')),
    row(button(t('work.reload'),()=>run(),busy),
      h('span',{role:'status'},busy?t('work.loading'):message ||
        (settingsState?.saveStatus==='error'?t('manage.error'):''))),
    ...(data?.items??[]).map(item=>{
      const enabled=current?.[item.setting];
      const label=t(enabled?'manage.disable':'manage.enable',{name:item.name});
      return h('article',{className:'tg-dsh-workItem',key:item.name},
        row(h('strong',null,'/'+item.name),badge(item.version),
          badge(enabled===undefined?'—':t(enabled?'settings.toggleOn':'settings.toggleOff'))),
        hint(t('settings.official.'+item.setting+'.desc')),
        hint([item.origin,item.license,'SHA-256 '+item.sha256.slice(0,12)+'…'].join(' · ')),
        h(Confirm,{t,label,key:label,detail:t('manage.scope'),disabled:locked || typeof enabled!=='boolean',
          confirm:()=>{
            const snapshot=settingsController.getSnapshot();
            if (!snapshot.saving && !snapshot.readOnly && snapshot.data?.officialSkills?.[item.setting]===enabled)
              void settingsController.update({officialSkills:{[item.setting]:!enabled}});
          }}));
    }));
}

function Management({data,locked,t,connection,settingsController,settingsState,onReview}) {
  const [open,setOpen]=React.useState('');
  const {workspaceId,workspaceRoot}=data;
  const project={connection,t,workspaceId,workspaceRoot};
  const section=(key,label,disabled=false)=>h('button',{type:'button',className:'tg-dsh-button',
    'aria-expanded':open===key,disabled,onClick:()=>setOpen(open===key?'':key)},t(label));
  return card(heading(t('manage.title')),
    row(section('official','manage.official'),section('project','asset.title',!workspaceId || !workspaceRoot),
      section('knowledge','knowledge.title',!workspaceId || !workspaceRoot),
      button(t('manage.review'),onReview,!workspaceId || !workspaceRoot || !onReview)),
    open==='official'?h(OfficialList,{connection,t,settingsController,settingsState}):null,
    open==='project'?h(SkillLibrary,{...project,parentLocked:locked}):null,
    open==='knowledge'?(settingsState?.data?.officialSkills?.kbAudit===false
      ?hint(t('manage.auditOff')):h(KnowledgeReview,project)):null);
}

function Engineering({ data, run, locked, busy, t, connection, settingsState, settingsController, onReview }) {
  const disabled = locked || !data.workspaceId || !data.workspaceRoot;
  return h(React.Fragment, null,
    data.board ? h(TaskBoard, { board: data.board, run, locked: disabled, t }) : null,
    h(ProjectHints, { hints: data.hints, t }),
    h(EvidencePanel, { data, run, locked: disabled, t }),
    h(CollabPanel, { connection, t, data, busy, refresh: () => run() }),
    h(Management,{data,locked,t,connection,settingsState,settingsController,onReview}),
    h(ResourcePanel, { connection, t, data, key: data.revision }));
}

const panels = {
  guards: [GuardAudit, RPC_CHANNELS.guards, GUARDS.auditList],
  review: [MemoryReview, RPC_CHANNELS.engineering, 'review.overview'],
  engineering: [Engineering, RPC_CHANNELS.engineering, 'engineering.overview'],
};
export function WorkbenchTab({ connection, t, kind, settingsState, settingsController, onReview, onMemoriesMutated, target = {} }) {
  const [Panel, channel, method] = panels[kind];
  const state = useResource(connection, channel, method, t, onMemoriesMutated, target);
  return h('div', { className: 'tg-dsh-workStack', role: 'tabpanel', id: 'tg-dsh-tabpanel-' + kind,
    'aria-labelledby': 'tg-dsh-tab-' + kind, 'aria-busy': state.busy },
  row(state.data?.workspaceRoot ? hint(state.data.workspaceRoot) : null,
    button(t('work.reload'), () => state.run(), state.busy),
    state.data?.readOnly ? badge(t('work.readOnly')) : null,
    h('span', { role: 'status' }, state.busy ? t('work.loading') : state.message)),
  state.data ? h(Panel, { ...state, connection, settingsState, settingsController, onReview, key: state.data.workspaceRoot ?? kind }) : null);
}
