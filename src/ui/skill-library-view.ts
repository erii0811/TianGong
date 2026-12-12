/**
 * 天工（TianGong）技能库视图（方案 §9）：技能库里的技能、各宿主覆盖层、生成状态与冲突、收归、立即生成
 * - 生成时机：改变宿主技能列表的生成默认等到没有热缓存时进行；「立即生成」不判定，运行中的会话下一轮会重建一次提示缓存
 * - 零受限 DOM 注入 API
 */

import type { InsightsHostCaller } from './insights-types';
import {
  createButton,
  createEl,
  errorMessage,
  formatDateTime,
  renderStateBox,
  type ChoiceDialogController
} from './evolution-common';

export interface SkillLibraryDeps {
  callHost: InsightsHostCaller;
  dialog: ChoiceDialogController;
  onStatus?: (text: string, isError?: boolean) => void;
}

export interface SkillLibraryController {
  load: () => Promise<void>;
  isLoadedOnce: () => boolean;
  markStale: () => void;
  dispose: () => void;
}

interface HostInfo {
  id: string;
  label: string;
  enabled: boolean;
  available: boolean;
  /** false：外部工具宿主未开启且从未生成过，为不打扰没有检查它的目录（可用性未知） */
  probed?: boolean;
  reason: string;
  root: string;
}

interface SkillInfo {
  name: string;
  description: string;
  overlays: string[];
  files: number;
  origin: Record<string, unknown> | null;
  error: string;
  hostStates: Record<string, { state: string; message?: string; cacheSensitive?: boolean }>;
}

interface SkillStatus {
  libraryDir: string;
  hosts: HostInfo[];
  skills: SkillInfo[];
  adoptable: Array<{ name: string; hosts: string[]; description: string }>;
  pendingRemovals: Array<{ host: string; name: string }>;
  pending: Record<string, { since: number; names: string[]; reason: string }>;
  lastSync: { at: number; mode: string; written: number; removed: number; deferred: number; conflicts: number } | null;
  cacheNote: string;
  configError?: { code: string; message: string; backupPath: string } | null;
}

const HOST_STATE_LABELS: Record<string, { label: string; tone: string }> = {
  generated: { label: '已生成', tone: 'is-ok' },
  outdated: { label: '待更新', tone: 'is-warn' },
  not_generated: { label: '未生成', tone: 'is-warn' },
  conflict_user_managed: { label: '冲突：用户自管同名技能', tone: 'is-danger' },
  conflict_modified: { label: '冲突：生成副本被手动改过', tone: 'is-danger' },
  conflict_linked: { label: '用户自管：宿主里是链接或非普通目录', tone: 'is-danger' },
  conflict_render_failed: { label: '生成失败', tone: 'is-danger' },
  disabled: { label: '未开启', tone: 'is-muted' },
  unavailable: { label: '未检测到宿主', tone: 'is-muted' },
  unknown: { label: '开关状态未知', tone: 'is-muted' }
};

const ORIGIN_LABELS: Record<string, string> = {
  adopt: '收归',
  draft: '技能草案',
  migrated_draft: '旧版草案迁入'
};

const PENDING_REASON_LABELS: Record<string, string> = {
  running: '有运行中的会话',
  warm: '会话缓存尚未过期',
  read_failed: '读不到会话状态'
};

export function mountSkillLibrary(panel: HTMLElement, deps: SkillLibraryDeps): SkillLibraryController {
  let disposed = false;
  let status: SkillStatus | null = null;
  let loadError = '';
  let loading = false;
  let loadedOnce = false;
  let seq = 0;
  let working = false;
  // 用户点过「扫描」的外部工具宿主：之后读取状态时显式扫描它已有的技能（收归前查看）
  const scanHosts = new Set<string>();

  function render() {
    if (disposed) return;
    panel.textContent = '';
    if (loading && !loadedOnce) {
      panel.appendChild(renderStateBox('正在读取技能库…'));
      return;
    }
    if (loadError) {
      panel.appendChild(renderStateBox(`技能库读取失败：${loadError}`, { error: true, onRetry: () => { void load(); } }));
      return;
    }
    const st = status;
    if (!st) return;

    // 宿主与生成
    const hostCard = createEl('section', 'card evo-sk-hosts');
    hostCard.setAttribute('aria-label', '技能生成宿主');
    hostCard.appendChild(createEl('h3', 'evo-form-heading', '生成到宿主'));
    const configBroken = Boolean(st.configError);
    if (configBroken) {
      const warn = createEl('p', 'evo-error-text', `${st.configError?.message || '天工配置文件 config.json 读不出'}。各宿主的技能生成开关状态未知：天工暂不生成、不删除任何宿主里的技能，修正配置文件后自动恢复（详见「迁移与导入」）。`);
      warn.id = 'evo-sk-config-error';
      warn.setAttribute('role', 'alert');
      hostCard.appendChild(warn);
    }
    const hostRow = createEl('div', 'evo-sk-host-row');
    for (const h of st.hosts) {
      const item = createEl('div', 'evo-sk-host');
      const id = `evo-sk-host-${h.id}`;
      const probed = h.probed !== false;
      const lbl = createEl('label', 'evo-mc-switch-label', h.label);
      lbl.setAttribute('for', id);
      const sw = createEl('input') as HTMLInputElement;
      sw.type = 'checkbox';
      sw.id = id;
      sw.setAttribute('switch', '');
      sw.checked = h.enabled;
      // 未探测的宿主可直接尝试开启：开启时才检查配置目录，没有目录会提示不能开启；配置读不出时不让切换
      sw.disabled = working || configBroken || (probed && !h.available && !h.enabled);
      sw.addEventListener('change', () => { void setHost(h, sw.checked); });
      item.append(lbl, sw);
      item.appendChild(createEl('span', 'hint', configBroken
        ? '配置读不出，开关状态未知'
        : !probed
          ? `未开启；为不打扰，没有检查 ${h.label} 配置目录`
          : h.available
            ? `${h.root}`
            : `未检测到 ${h.label} 配置目录，不能开启，也不会创建目录`));
      hostRow.appendChild(item);
    }
    hostCard.appendChild(hostRow);
    const pendingNames = Object.entries(st.pending || {})
      .map(([host, p]) => `${st.hosts.find((h) => h.id === host)?.label || host}：${p.names.join('、')}（${PENDING_REASON_LABELS[p.reason] || p.reason || '等待没有热缓存'}）`);
    const genRow = createEl('div', 'evo-sk-gen-row');
    const genBtn = createButton('立即生成', 'btn btn-sm btn-accent', 'btn-evo-skills-generate');
    genBtn.disabled = working || configBroken || (st.skills.length === 0 && st.pendingRemovals.length === 0);
    genBtn.addEventListener('click', () => { void generateNow([]); });
    genRow.appendChild(genBtn);
    genRow.appendChild(createEl('span', 'hint', st.cacheNote || '运行中的会话下一轮会重建一次提示缓存。'));
    hostCard.appendChild(genRow);
    if (pendingNames.length > 0) {
      const p = createEl('p', 'evo-sk-pending', `待生成：${pendingNames.join('；')}`);
      p.id = 'evo-sk-pending';
      hostCard.appendChild(p);
    }
    if (st.lastSync) {
      hostCard.appendChild(createEl('p', 'hint evo-tabular', `上次生成 ${formatDateTime(st.lastSync.at)}（${st.lastSync.mode === 'now' ? '手动' : '自动'}）：写入 ${st.lastSync.written}、删除 ${st.lastSync.removed}、待生成 ${st.lastSync.deferred}、冲突 ${st.lastSync.conflicts}`));
    }
    panel.appendChild(hostCard);

    // 技能列表
    const listCard = createEl('section', 'evo-sk-list');
    listCard.appendChild(createEl('h3', 'evo-mc-group-title', `技能库（${st.skills.length}）`));
    if (st.skills.length === 0) {
      listCard.appendChild(renderStateBox('技能库还是空的。批准收件箱里的技能草案，或在下方把宿主里已有的技能收归进来。', { id: 'evo-sk-empty' }));
    }
    const cards = createEl('div', 'evo-cards-list');
    for (const sk of st.skills) {
      const card = createEl('article', 'card evo-item-card');
      card.setAttribute('data-skill-name', sk.name);
      const head = createEl('div', 'evo-item-head');
      head.appendChild(createEl('h4', 'evo-item-title', sk.name));
      const badges = createEl('div', 'evo-badges');
      if (sk.overlays.length > 0) {
        badges.appendChild(createEl('span', 'inline-metric-chip', `宿主覆盖层：${sk.overlays.map((o) => st.hosts.find((h) => h.id === o)?.label || o).join('、')}`));
      }
      if (sk.files > 0) badges.appendChild(createEl('span', 'inline-metric-chip evo-tabular', `附带文件 ${sk.files}`));
      const origin = String(sk.origin?.origin || '');
      if (origin) badges.appendChild(createEl('span', 'status-pill is-muted', ORIGIN_LABELS[origin] || origin));
      head.appendChild(badges);
      card.appendChild(head);
      if (sk.description) card.appendChild(createEl('p', 'evo-item-rationale', sk.description));
      if (sk.error) card.appendChild(createEl('p', 'evo-error-text', sk.error));
      const stateRow = createEl('div', 'evo-sk-states');
      for (const h of st.hosts) {
        const hs = sk.hostStates[h.id] || { state: 'not_generated' };
        const meta = HOST_STATE_LABELS[hs.state] || { label: hs.state, tone: 'is-muted' };
        const pill = createEl('span', `status-pill ${meta.tone}`, `${h.label}：${meta.label}`);
        pill.setAttribute('data-skill-host-state', `${h.id}:${hs.state}`);
        if (hs.message) pill.title = hs.message;
        stateRow.appendChild(pill);
        // 宿主里是链接或非普通目录的技能按用户自管处理，天工不覆盖，不给「备份后覆盖」，只在下面写明处理办法
        if (hs.state === 'conflict_linked') {
          if (hs.message) {
            const note = createEl('p', 'hint', hs.message);
            note.setAttribute('data-skill-linked-note', `${h.id}:${sk.name}`);
            stateRow.appendChild(note);
          }
        } else if (hs.state.startsWith('conflict_') && hs.state !== 'conflict_render_failed') {
          const forceBtn = createButton('备份后覆盖', 'btn btn-sm btn-ghost');
          forceBtn.setAttribute('data-skill-force', `${h.id}:${sk.name}`);
          forceBtn.disabled = working;
          forceBtn.addEventListener('click', () => { void forceOverwrite(sk.name); });
          stateRow.appendChild(forceBtn);
        }
      }
      card.appendChild(stateRow);
      cards.appendChild(card);
    }
    listCard.appendChild(cards);
    panel.appendChild(listCard);

    // 可收归
    const adoptCard = createEl('section', 'card evo-sk-adopt');
    adoptCard.appendChild(createEl('h3', 'evo-form-heading', `可收归的宿主技能（${st.adoptable.length}）`));
    adoptCard.appendChild(createEl('p', 'hint', '收归把宿主里已有的技能导入技能库；同名技能在多个宿主都有时可合并为通用流程加各宿主差异，合并结果与原文等价才落盘，原副本先备份。收归后这些宿主副本改为由天工生成。'));
    const unprobed = configBroken ? [] : st.hosts.filter((h) => h.probed === false);
    if (unprobed.length > 0) {
      const scanRow = createEl('div', 'evo-sk-scan-row');
      for (const h of unprobed) {
        const scanBtn = createButton(`扫描 ${h.label} 技能`, 'btn btn-sm btn-ghost');
        scanBtn.setAttribute('data-skill-scan', h.id);
        scanBtn.disabled = working;
        scanBtn.addEventListener('click', () => {
          scanHosts.add(h.id);
          void load();
        });
        scanRow.appendChild(scanBtn);
      }
      scanRow.appendChild(createEl('span', 'hint', `${unprobed.map((h) => h.label).join('、')} 未开启，平时不读取它的目录；需要收归它的技能时先扫描。`));
      adoptCard.appendChild(scanRow);
    }
    if (st.adoptable.length === 0) {
      adoptCard.appendChild(createEl('p', 'hint', '没有可收归的技能。'));
    } else {
      const ul = createEl('ul', 'evo-sk-adopt-list');
      for (const a of st.adoptable) {
        const li = createEl('li', 'evo-sk-adopt-item');
        li.setAttribute('data-adopt-name', a.name);
        li.appendChild(createEl('span', 'evo-sk-adopt-name', a.name));
        li.appendChild(createEl('span', 'hint', `${a.hosts.map((h) => st.hosts.find((x) => x.id === h)?.label || h).join(' + ')}${a.description ? ` · ${a.description}` : ''}`));
        const btn = createButton('收归', 'btn btn-sm');
        btn.setAttribute('data-skill-adopt', a.name);
        btn.disabled = working;
        btn.addEventListener('click', () => { void adopt(a.name, a.hosts); });
        li.appendChild(btn);
        ul.appendChild(li);
      }
      adoptCard.appendChild(ul);
    }
    panel.appendChild(adoptCard);
  }

  async function load() {
    const mySeq = ++seq;
    loading = true;
    loadError = '';
    render();
    try {
      const res = await deps.callHost('skills.getStatus', scanHosts.size > 0 ? { scanHosts: [...scanHosts] } : {}) as Partial<SkillStatus> | null;
      if (disposed || mySeq !== seq) return;
      status = {
        libraryDir: String(res?.libraryDir || ''),
        hosts: Array.isArray(res?.hosts) ? res!.hosts! : [],
        skills: Array.isArray(res?.skills) ? res!.skills! : [],
        adoptable: Array.isArray(res?.adoptable) ? res!.adoptable! : [],
        pendingRemovals: Array.isArray(res?.pendingRemovals) ? res!.pendingRemovals! : [],
        pending: res?.pending && typeof res.pending === 'object' ? res.pending : {},
        lastSync: res?.lastSync || null,
        cacheNote: String(res?.cacheNote || ''),
        configError: res?.configError && typeof res.configError === 'object' ? res.configError : null
      };
      loadedOnce = true;
    } catch (err) {
      if (disposed || mySeq !== seq) return;
      loadError = errorMessage(err, '读取技能库失败');
    } finally {
      if (!disposed && mySeq === seq) {
        loading = false;
        render();
      }
    }
  }

  async function runWork(fn: () => Promise<void>) {
    if (working) return;
    working = true;
    render();
    try {
      await fn();
    } catch (err) {
      if (!disposed) deps.onStatus?.(`操作失败：${errorMessage(err, '请重试')}`, true);
    } finally {
      working = false;
      if (!disposed) await load();
    }
  }

  async function setHost(h: HostInfo, enabled: boolean) {
    await runWork(async () => {
      await deps.callHost('skills.setHostEnabled', { host: h.id, enabled });
      deps.onStatus?.(enabled
        ? `已开启生成到 ${h.label}（改变技能列表的生成会等到没有热缓存时进行）`
        : `已关闭生成到 ${h.label}（天工生成的副本会在没有热缓存时删除）`);
    });
  }

  async function generateNow(force: string[]) {
    const answer = await deps.dialog.ask({
      title: force.length > 0 ? '备份后覆盖并立即生成' : '立即生成技能',
      message: `${status?.cacheNote || '运行中的会话下一轮会重建一次提示缓存。'}确认现在就写入各宿主的技能目录？`,
      lines: force.length > 0 ? force.map((f) => `覆盖：${f}（原目录先备份到天工目录 backups/）`) : [],
      okLabel: '立即生成'
    });
    if (!answer.ok) return;
    await runWork(async () => {
      const res = await deps.callHost('skills.generateNow', { confirm: true, ...(force.length > 0 ? { force } : {}) }) as { sync?: { written?: number; removed?: number; conflicts?: number } } | null;
      const s = res?.sync || {};
      deps.onStatus?.(`已生成：写入 ${s.written || 0}、删除 ${s.removed || 0}${s.conflicts ? `、冲突 ${s.conflicts}` : ''}`);
    });
  }

  async function forceOverwrite(name: string) {
    await generateNow([name]);
  }

  async function adopt(name: string, hosts: string[]) {
    const labels = (id: string) => status?.hosts.find((h) => h.id === id)?.label || id;
    const choices = hosts.length > 1
      ? hosts.map((h) => ({ value: h, label: `以 ${labels(h)} 版本为通用流程`, hint: '其余宿主只记差异' }))
      : [];
    const answer = await deps.dialog.ask({
      title: `收归技能「${name}」`,
      message: `从 ${hosts.map(labels).join('、')} 导入技能库；原副本先备份，之后由天工生成。${hosts.length > 1 ? '请选择作为通用流程的版本：' : ''}`,
      choices,
      okLabel: '收归'
    });
    if (!answer.ok) return;
    await runWork(async () => {
      const res = await deps.callHost('skills.adopt', { name, hosts, primaryHost: answer.choice || hosts[0], confirm: true }) as { overlays?: string[] } | null;
      deps.onStatus?.(`已收归「${name}」${res?.overlays && res.overlays.length > 0 ? `（宿主差异：${res.overlays.map(labels).join('、')}）` : ''}`);
    });
  }

  return {
    load,
    isLoadedOnce: () => loadedOnce,
    markStale: () => {
      loadedOnce = false;
    },
    dispose: () => {
      disposed = true;
      seq += 1;
    }
  };
}
