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

function Confirm({ label, confirm, t, disabled }) {
  const [pending, set] = React.useState(false);
  return pending
    ? row(button(t('work.confirm') + ' · ' + label, () => { set(false); confirm(); }, disabled, 'Danger'),
        button(t('work.cancel'), () => set(false)))
    : button(label, () => set(true), disabled);
}

function useResource(connection, channel, method, t, onMemoriesMutated, target) {
  const [data, setData] = React.useState(null);
  const [message, setMessage] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const request = React.useRef(null);
  const writing = React.useRef(false);
  const run = async (action, payload = {}) => {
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
        await invoke(action, payload);
        committed = true;
        if (action === 'review.decide' && payload.action !== 'reject') onMemoriesMutated?.();
      }
      if (controller.signal.aborted) return false;
      const result = await invoke(method, {});
      if (controller.signal.aborted) return false;
      setData({ ...result, ...target });
      if (committed) setMessage(t('work.saved'));
      return true;
    } catch (err) {
      if (!controller.signal.aborted) {
        setMessage(committed ? t('work.reloadFailed') : String(err?.message || t('work.failed')));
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

function SkillLibrary({ connection, t, workspaceId, workspaceRoot }) {
  const [scopeKey,setScopeKey] = React.useState('');
  const { data, run, locked, message } = useResource(connection, RPC_CHANNELS.engineering,
    'skills.overview', t, null, {workspaceId,workspaceRoot,scopeKey:scopeKey||undefined});
  const [form,setForm] = React.useState(null);
  const [permission,setPermission] = React.useState('');
  const change = k => value => setForm(prev=>({...prev,[k]:value}));
  const start = (v={},mode='source') => {
    setPermission('');
    setForm({name:v.name??'',source:v.source??'local',license:v.license??'',description:v.description??'',
      tools:v.tools?.join(', ')??'',body:v.body??'',mode,conflictId:mode==='resolve'?v.id:undefined});
  };
  const save = async () => {
    if (await run('skills.draft',{...form,description:form.description||form.name,revision:form.revision||undefined,
      tools:splitList(form.tools)})) setForm(null);
  };
  const decide = (v,action) => h(Confirm,{key:action,t,label:t('asset.'+action),
    disabled:locked || (action==='publish' || action==='rollback') && (!data.nativeAvailable
      || (v.permissionsChanged || action==='rollback') && permission!==v.id),
    confirm: async () => {
      await run('skills.decide',{id:v.id,action,confirmed:true,confirmPermissions:permission===v.id,selectedKey:data.target});
      setPermission('');
    }});
  return card(row(heading(t('asset.title')),button(t('asset.new'),()=>start(),!data||locked||!!form),
      button(t('work.reload'),()=>run(),locked)),
    hint(t('asset.boundary')),message?hint(message):null,
    data?.scopes?.length ? row(select(t('asset.target'),data.activeScope||'',
      [['',t('asset.choose')],...data.scopes.map(x=>[x.key,x.label])],
      value=>{if(!locked){setPermission('');setScopeKey(value);}})) : null,
    data&&!data.nativeAvailable?hint(t('asset.unavailable')):null,
    form ? h('div',{className:'tg-dsh-workStack'},
      ...['name','description','source','license','revision','tools','body'].map(k=>
        h(React.Fragment,{key:k},field(t('asset.'+k),form[k],change(k),k==='body'))),
      row(button(t('asset.draft'),save,locked||!form.name.trim()||!form.license.trim()||!form.body.trim(),'Primary'),
        button(t('work.cancel'),()=>setForm(null),locked))) : null,
    ...(data?.versions??[]).map(v=>h('article',{className:'tg-dsh-workItem',key:v.id},
      row(h('strong',null,v.name),badge(t('asset.status.'+v.status)),badge(v.revision)),
      v.mountedIn ? hint(t('asset.target')+' '+v.mountedIn) : null,
      hint([v.description,v.source,v.license,v.tools.join(', ')].filter(Boolean).join(' · ')),
      v.body ? h('details',null,h('summary',null,t('asset.body')),h('p',{className:'tg-dsh-workText'},v.body)):null,
      v.conflicts.length ? hint(t('asset.conflict')+' · '+v.conflicts.join(', ')):null,
      v.preview ? h('details',null,h('summary',null,t('asset.diff')),
        ...['base','local','remote'].map(k=>h('p',{key:k,className:'tg-dsh-workText'},t('asset.'+k)+' · '+v.preview[k]))) : null,
      v.rollbackId ? hint(t('asset.rollback')+' · '+(data.versions.find(x=>x.id===v.rollbackId)?.revision??'—')) : null,
      (v.permissionsChanged && (v.status==='draft'||v.current) || v.rollbackId) ? h('label',null,
        h('input',{type:'checkbox',checked:permission===v.id,onChange:e=>setPermission(e.target.checked?v.id:'')}),
        t('asset.permissions')) : null,
      row(v.status==='draft'||v.current&&v.status==='inactive'?decide(v,'publish'):null,
        ['draft','conflict'].includes(v.status)?decide(v,'reject'):null,
        v.status==='active'||v.interrupted?decide(v,'disable'):null,
        v.rollbackId?decide(v,'rollback'):null,
        v.status==='active'?button(t('asset.local'),()=>start(v,'local'),!!form||locked):null,
        v.status==='active'?button(t('asset.remote'),()=>start(v),!!form||locked):null,
        v.conflicts.includes('overlap')?button(t('asset.resolve'),()=>start(v,'resolve'),!!form||locked):null))));
}

function MemoryReview({ data, run, locked, t, connection }) {
  const [draft, setDraft] = React.useState(null);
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
      button(t('asset.title'),()=>showLibrary(!library),!data.workspaceId),
      button(t('review.create'), () => setDraft({ kind: 'experience', workspaceRoot: data.workspaceRoot,
        scope: 'project', title: '', body: '', source: '', reason: '' }), locked || Boolean(draft), 'Primary')),
    hint(t('review.description')),
    row(...['active', 'disabled', 'stale', 'duplicate', 'unused', 'pending'].map(key =>
      badge(t('review.' + key) + ' ' + (stats[key] ?? 0))))),
    library ? h(SkillLibrary,{connection,t,workspaceId:data.workspaceId,workspaceRoot:data.workspaceRoot}) : null,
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
        row(h('strong', null, p.title), badge(t('review.' + p.status)), badge(t('review.' + p.scope)), date(p.createdMs)),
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
    row(heading(title('open')), button(title('load'), () => load(false), busy || !data.workspaceRoot),
      sample || busy ? button(title('hide'), hide) : null, status ? hint(t('work.' + status)) : null),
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
  const { board, principles, entries } = hints;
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

function Engineering({ data, run, locked, t, connection }) {
  const [draft, setDraft] = React.useState(null);
  const [lesson, setLesson] = React.useState(null);
  const submitLesson = async () => {
    if (await run('review.propose', lesson)) setLesson(null);
  };
  const start = () => setDraft({
    workspaceRoot: data.workspaceRoot, revision: data.revision, title: data.title,
    tasks: data.tasks.map(({ id, title, dependsOn, files, acceptance, command, resources, liveRequired }) =>
      ({ id, title, dependsOn: dependsOn.join(', '), files: files.join(', '), acceptance, command,
        resources:resources?.join(', ')??'', liveRequired:!!liveRequired })),
  });
  const save = async () => {
    const tasks = draft.tasks.map(item => ({ ...item, files: splitList(item.files), dependsOn: splitList(item.dependsOn),
      resources:splitList(item.resources??'') }));
    if (await run('engineering.save', { ...draft, tasks })) setDraft(null);
  };
  const list = (title, entries) => card(heading(title), !entries.length ? hint(t('engineering.empty')) : null,
    entries.map(x => h('div', { key: x.id, className: 'tg-dsh-workItem' },
      row(h('strong', null, x.name || x.command), badge(x.status ? t('engineering.status.' + x.status) : t(x.valid ? 'engineering.valid' : 'engineering.stale')),
        x.at ? date(x.at) : null))));
  return h(React.Fragment, null,
    !draft && !lesson ? h(ProjectHints, { hints: data.hints, t }) : null,
    card(row(heading(data.title || t('engineering.new')), badge(t('engineering.revision') + ' ' + data.revision),
      button(t('engineering.edit'), start, locked || Boolean(draft || lesson), 'Primary')), hint(t('engineering.description')),
    lesson ? card(heading(t('review.experience')), hint(t('engineering.lessonHint')),
      field(t('work.title'), lesson.title, title => setLesson({ ...lesson, title })),
      field(t('review.body'), lesson.body, body => setLesson({ ...lesson, body }), true),
      hint(lesson.source), row(button(t('review.submit'), submitLesson,
        locked || !lesson.body.trim() || !lesson.title.trim()
          || !data.tasks.some(item => item.id === lesson.taskId && item.receiptId === lesson.source && item.status === 'verified')),
      button(t('work.cancel'), () => setLesson(null), locked))) : null,
    !draft && !lesson ? h(CollabPanel, { connection, t, data, refresh: () => run() }) : null,
    draft ? h('div', { className: 'tg-dsh-workStack' },
      field(t('work.title'), draft.title, title => setDraft({ ...draft, title })),
      draft.tasks.map((task, i) => {
        const change = key => value => setDraft({ ...draft,
          tasks: draft.tasks.map((x, j) => i === j ? { ...x, [key]: value } : x) });
        return h('div', { key: i, className: 'tg-dsh-workItem' },
          row(field(t('engineering.id'), task.id, change('id')), field(t('work.title'), task.title, change('title')),
            field(t('engineering.dependsOn'), task.dependsOn, change('dependsOn'))),
          row(field(t('engineering.files'), task.files, change('files')),
            field(t('engineering.resources'), task.resources, change('resources')),
            field(t('engineering.command'), task.command, change('command'))),
          field(t('engineering.acceptance'), task.acceptance, change('acceptance')),
          h('label',null,h('input',{type:'checkbox',checked:!!task.liveRequired,onChange:e=>change('liveRequired')(e.target.checked)}),
            t('engineering.liveRequired')),
          button(t('engineering.remove'), () => setDraft({ ...draft, tasks: draft.tasks.filter((_, j) => i !== j) }), locked));
      }),
      row(button(t('engineering.add'), () => setDraft({ ...draft, tasks: [...draft.tasks, {
        id: '', title: '', dependsOn: '', files: '', command: 'npm test', acceptance: '',
      }] }), locked), button(t('engineering.save'), save, locked || !draft.title.trim() || !draft.tasks.length, 'Primary'),
      button(t('work.cancel'), () => setDraft(null), locked)))
      : data.tasks.map(task => h('article', { key: task.id, className: 'tg-dsh-workItem' },
        row(badge(t('engineering.' + task.status)), h('strong', null, task.id + ' · ' + task.title),
          task.verifiedAt ? date(task.verifiedAt) : null,
          task.status === 'verified' ? button(t('review.create'), () => setLesson({
            kind: 'experience', scope: 'project', workspaceRoot: data.workspaceRoot,
            taskId: task.id, title: task.title, body: '', source: task.receiptId, reason: task.acceptance.slice(0, 300),
          }), locked || Boolean(lesson)) : null,
          task.canVerify ? h(Confirm, { key: task.receiptId, label: t('engineering.verify'), disabled: locked, t,
            confirm: () => run('engineering.verify', { taskId: task.id, receiptId: task.receiptId,
              revision: data.revision, workspaceRoot: data.workspaceRoot }) }) : null),
        hint(task.acceptance), row(h('code', null, task.command), ...task.files.map(badge)),
        task.resources?.length ? hint(t('engineering.resources')+' · '+task.resources.join(', ')) : null,
        data.workspaceId ? row(button(t('evidence.check'),()=>run('engineering.audit',
          {taskId:task.id,revision:data.revision,workspaceRoot:data.workspaceRoot}),locked),
          task.delivery?.eligible && !task.delivery.accepted ? h(Confirm,{t,disabled:locked,label:t('evidence.accept'),
            confirm:()=>run('engineering.audit',{workspaceRoot:data.workspaceRoot,taskId:task.id,revision:data.revision,
              confirmed:true,accept:true,contract:task.delivery.contract})}) : null,
          task.delivery ? badge(t('evidence.'+(task.delivery.stale?'stale':task.delivery.accepted?'accepted':
            task.delivery.eligible?'ready':'missing'))) : null) : null,
        task.delivery?.live ? hint(t('evidence.live.'+task.delivery.live.status)
          +(task.delivery.live.request?' · '+task.delivery.live.request.slice(0,16):'')
          +(task.delivery.live.issuer?' · '+task.delivery.live.issuer:'')) : null,
        task.delivery ? hint([...task.delivery.reasons.map(r=>t('evidence.'+r)),
          ...(task.delivery.coverage??[]).map(f=>task.files[f.index]+' '+f.covered+'/'+(f.total??'?'))].join(' · ')) : null,
        task.dependsOn?.length ? hint(t('engineering.dependsOn') + ' · ' + task.dependsOn.join(', ')) : null,
        task.sharedWith?.length ? hint(t('engineering.shared') + ' · ' + task.sharedWith.join(', ')) : null,
        task.snapshotUnavailable ? hint(t('engineering.unavailable')) : null,
        task.status === 'stale' && !task.changedFiles?.length ? hint(t('engineering.recheck')) : null,
        task.reusedFiles?.length ? hint(t('engineering.reused') + ' · ' + task.reusedFiles.join(', ')) : null,
        task.changedFiles?.length ? hint(t('engineering.changed') + ' · ' + task.changedFiles.join(', ')) : null))),
    list(t('engineering.receipts'), data.receipts), list(t('engineering.teams'), data.teams),
    list(t('engineering.jobs'), data.jobs),
    !draft && !lesson ? h(ResourcePanel, { connection, t, data, key: data.revision }) : null);
}

const panels = {
  guards: [GuardAudit, RPC_CHANNELS.guards, GUARDS.auditList],
  review: [MemoryReview, RPC_CHANNELS.engineering, 'review.overview'],
  engineering: [Engineering, RPC_CHANNELS.engineering, 'engineering.overview'],
};
export function WorkbenchTab({ connection, t, kind, onMemoriesMutated, target = {} }) {
  const [Panel, channel, method] = panels[kind];
  const state = useResource(connection, channel, method, t, onMemoriesMutated, target);
  return h('div', { className: 'tg-dsh-workStack', role: 'tabpanel', id: 'tg-dsh-tabpanel-' + kind,
    'aria-labelledby': 'tg-dsh-tab-' + kind, 'aria-busy': state.busy },
  row(state.data?.workspaceRoot ? hint(state.data.workspaceRoot) : null,
    button(t('work.reload'), () => state.run(), state.busy),
    state.data?.readOnly ? badge(t('work.readOnly')) : null,
    h('span', { role: 'status' }, state.busy ? t('work.loading') : state.message)),
  state.data ? h(Panel, { ...state, connection, key: state.data.workspaceRoot ?? kind }) : null);
}
