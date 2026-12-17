/** 记忆详情中的硬约束草案。只能提交待审提案，守卫可用性以服务端回放为准。 */
import type { EvolutionMemoryItem, InsightsHostCaller } from './insights-types';
import { createButton, createEl, errorMessage, TIER_LABELS } from './evolution-common';

export interface GuardSpec {
  mode: 'warn' | 'deny';
  patterns: string[];
  excluded?: string[];
}

export interface GuardEvidence {
  version: number;
  total: number;
  warnRisk: number;
  denyRisk: number;
  warn: boolean;
  deny: boolean;
}

interface GuardOptions {
  guard: GuardSpec | null;
  patterns: string[];
  calibration: GuardEvidence | null;
}

export const GUARD_SCOPE = '仅检查 Antigravity 主会话和 invoke_subagent 子代理的 run_command。蜂群 worker 只收到派工补注，执行命令时不会被拦截。';
export const GUARD_MODES = '警告（warn）在同一会话首次命中时拦截。严格（deny）每次拦截。确需原样执行时，可按拦截提示单独发送放行码，10 分钟内在相同目录单次放行。';

export function guardSummary(guard: GuardSpec): string {
  return `${guard.mode === 'deny' ? '严格' : '警告'}（${guard.mode}） · ${guard.patterns.join('、')}`;
}

export function guardProof(c: GuardEvidence | null): string {
  if (!c?.total) return '没有可核实的回放结果，暂不能启用命令守卫。';
  return [
    `本版规则 v${c.version} · 7 天全量 run_command 回放 · 按所选组合计算`,
    `警告误拦风险 ${c.warnRisk}/${c.total}（${(100 * c.warnRisk / c.total).toFixed(3)}%） · 须 ≤ 1% · ${c.warn ? '通过' : '未通过'}`,
    `严格误拦风险 ${c.denyRisk}/${c.total} · 须零误拦 · ${c.deny ? '通过' : '未通过'}`
  ].join('\n');
}

// 只展示后端返回的固定结构，用户不能输入正则或实际命令。
const PATTERN_HELP: Record<string, string> = {
  escaped_quote: '引号转义',
  assign: '链式赋值',
  heredoc: '多行输入',
  unchecked_read: '直接读取文件',
  variable_redirect: '变量重定向',
  chained_dir: '串联目录命令'
};

function choice(value: string, label: string) {
  const opt = createEl('option', '', label);
  opt.value = value;
  return opt;
}

export function createConstraintSection(
  memory: EvolutionMemoryItem, body: string, callHost: InsightsHostCaller,
  onProposed: (message: string) => void, openInbox: (rules: boolean, memoryId?: number) => void
): HTMLElement {
  const box = createEl('div', 'evo-mc-edit-form');
  const { id, tier = 'T1' } = memory;
  const active = tier === 'T3';
  const global = memory.scope === 'global';
  const name = (key: string) => `evo-constraint-${key}-${id}`;
  const manage = createButton('查看规则与撤销记录', 'btn btn-sm btn-ghost');
  manage.addEventListener('click', () => openInbox(true, id));
  if (tier === 'T4') {
    box.append(createEl('p', 'hint', '请在收件箱的规则记录中撤销补丁。恢复原档位后，可再编辑或删除这条记忆。'), manage);
    return box;
  }
  if (memory.sourceType !== 'native' || memory.status !== 'active' ||
      !global && memory.scope !== 'project_private') return box;

  const healthy = memory.health !== 'conflicted';
  const eligible = healthy && memory.memoryType === 'lesson' && !!body.trim() &&
    (!memory.hosts?.length || memory.hosts.includes('antigravity'));
  if (!active && !healthy) return box;
  const summary = createEl('div', 'hint evo-mc-text');
  const open = createButton(active ? '调整守卫或申请降档' : '提出硬约束', 'btn btn-sm', name('open'));
  const area = createEl('div', 'evo-mc-edit-form');
  const status = createEl('div', 'hint');
  status.setAttribute('role', 'status');
  const actions = createEl('div', 'evo-item-actions');
  actions.appendChild(open);
  box.append(summary, actions, area, status);
  let options: GuardOptions | undefined;
  const loadOptions = async () => {
    const result: GuardOptions = await callHost('evolution.getGuardOptions', { memoryId: id });
    if (!Array.isArray(result?.patterns)) throw new Error('未能读取已校验的模式');
    options = result;
    if (active) {
      summary.textContent = result.guard
        ? [`当前守卫 · ${guardSummary(result.guard)}`, `已排除 ${result.guard.excluded?.length || 0} 个命令上下文`, GUARD_SCOPE, GUARD_MODES].join('\n')
        : '守卫配置不可用，请核对修订记录或申请降档。';
    }
    return result;
  };
  if (active) {
    summary.textContent = '正在核对当前守卫…';
    void loadOptions().catch(err => { summary.textContent = errorMessage(err, '读取守卫失败，请刷新'); });
  }

  open.addEventListener('click', () => {
    open.hidden = true;
    area.textContent = '';
    status.className = 'hint';
    status.textContent = '';
    const target = createEl('select', 'evo-select');
    target.id = name('target');
    target.setAttribute('aria-label', '提案目标档位');
    if (eligible) target.appendChild(choice('T3', 'T3 命令守卫'));
    if (active) {
      for (const value of ['T2', 'T1', 'T0']) target.appendChild(choice(value, TIER_LABELS[value]));
    } else target.appendChild(choice('T4', TIER_LABELS.T4));
    target.value = target.options[0].value;
    const hint = createEl('p', 'hint');
    const controls = createEl('div', 'evo-mc-edit-form');
    const label = createEl('label');
    const text = createEl('textarea', 'evo-textarea');
    text.id = name('text');
    label.setAttribute('for', text.id);
    const submit = createButton('提交到收件箱', 'btn btn-sm btn-accent', name('submit'));
    const cancel = createButton('取消', 'btn btn-sm btn-ghost');
    const foot = createEl('div', 'evo-form-actions');
    foot.append(submit, cancel);
    area.append(target, hint, controls, label, text, foot);
    const mode = createEl('select', 'evo-select');
    mode.id = name('mode');
    mode.setAttribute('aria-label', '守卫模式');
    const warn = choice('warn', '警告 · 首次拦截');
    const deny = choice('deny', '严格 · 每次拦截');
    mode.append(warn, deny);
    const proof = createEl('p', 'hint evo-mc-text');
    proof.setAttribute('role', 'status');
    let checks: HTMLInputElement[] = [];
    let evidence: GuardEvidence | null = null;
    let seq = 0;
    let sending = false;
    let reason = '';
    let ruleText = body;
    const selected = () => checks.filter(c => c.checked).map(c => c.value);
    const valid = () => !!text.value.trim() && (target.value !== 'T3' ||
      !!selected().length && (mode.value === 'warn' ? evidence?.warn === true : mode.value === 'deny' && evidence?.deny === true));
    const update = () => {
      submit.disabled = sending || !valid();
      warn.disabled = !evidence?.warn;
      deny.disabled = !evidence?.deny;
    };
    const recalibrate = async () => {
      const request = ++seq;
      const patterns = selected();
      evidence = null;
      update();
      if (!patterns.length) {
        proof.textContent = '请选择与这条经验有关的模式，天工会重新核对回放。';
        return;
      }
      proof.textContent = '正在核对所选模式…';
      try {
        const res: GuardOptions = await callHost('evolution.getGuardOptions', { memoryId: id, patterns });
        if (request !== seq) return;
        evidence = res?.calibration;
        proof.textContent = guardProof(evidence);
      } catch (err) {
        if (request === seq) proof.textContent = errorMessage(err, '未能核对回放，请重新选择模式');
      }
      update();
    };
    const refreshTarget = async () => {
      const request = ++seq;
      controls.textContent = '';
      const rule = target.value === 'T4';
      label.textContent = rule ? '常驻规则正文（最多 8 KiB，请勿包含个人路径或凭据）' : '变更原因';
      text.rows = rule ? 5 : 2;
      text.maxLength = rule ? 8192 : 600;
      text.value = rule ? ruleText : reason;
      hint.textContent = rule
        ? (global ? '写入天工全局规则，接入后跨项目常驻。' : '写入本项目天工专用规则片段，可能随 Git 共享。') +
          '审批时展示实际差异，写入会影响提示缓存。'
        : target.value === 'T3'
          ? GUARD_SCOPE + GUARD_MODES + (active ? '重新批准守卫将重置已有的命令排除记录。' : '')
          : '批准后撤下命令守卫，保留记忆内容。进入 T4 前请先降至软档。';
      evidence = null;
      update();
      if (target.value !== 'T3') return;
      controls.appendChild(createEl('p', 'hint', '正在加载守卫模式…'));
      try {
        const data = options || await loadOptions();
        if (request !== seq) return;
        const group = createEl('fieldset', 'evo-choice-group');
        group.appendChild(createEl('legend', 'evo-inline-label', '仅勾选与本条经验相关的命令模式'));
        checks = data.patterns.map((pattern, index) => {
          const check = createEl('input');
          check.type = 'checkbox';
          check.id = name(`pattern-${index}`);
          check.value = pattern;
          check.checked = data.guard?.patterns.includes(pattern) || false;
          check.addEventListener('change', () => { void recalibrate(); });
          const row = createEl('label', 'evo-choice-row');
          const help = PATTERN_HELP[pattern.split(':').at(-1) || ''];
          row.append(check, createEl('code', '', pattern), createEl('span', 'hint', help || ''));
          group.appendChild(row);
          return check;
        });
        controls.textContent = '';
        controls.append(group, mode, proof);
        mode.value = data.guard?.mode || 'warn';
        evidence = data.guard ? data.calibration : null;
        proof.textContent = evidence ? guardProof(evidence) : '勾选后将核对回放。警告误拦率须 ≤ 1%，严格模式须零误拦。';
        update();
      } catch (err) {
        if (seq === request) controls.textContent = errorMessage(err, '读取守卫失败，请重新打开');
      }
    };
    target.addEventListener('change', () => { void refreshTarget(); });
    mode.addEventListener('change', update);
    text.addEventListener('input', () => {
      if (target.value === 'T4') ruleText = text.value;
      else reason = text.value;
      update();
    });
    const close = () => { seq++; area.textContent = ''; open.hidden = false; };
    cancel.addEventListener('click', close);
    submit.addEventListener('click', async () => {
      if (sending || !valid()) return;
      const rule = target.value === 'T4';
      const draftPayload = rule
        ? { memoryId: id, target: global ? 'global' : 'project', text: text.value.trim() }
        : { memoryId: id, fromTier: tier, toTier: target.value, reason: text.value.trim(),
            ...(target.value === 'T3' ? { guard: { patterns: selected(), mode: mode.value } } : {}) };
      sending = true;
      cancel.disabled = target.disabled = mode.disabled = text.disabled = true;
      checks.forEach(c => { c.disabled = true; });
      update();
      try {
        const res = await callHost('evolution.proposeChange', {
          memoryId: id, targetKind: rule ? 'rule_patch' : 'tier_change', draftPayload
        });
        if (!res?.ok || !res.proposalId) throw new Error(res?.error || '未能保存提案');
        close();
        const msg = `${res.deduplicated ? '已有同类提案' : '已提交提案'} #${res.proposalId}，请在收件箱核对并审批。当前档位不变。`;
        status.className = 'hint';
        status.textContent = msg;
        const link = createButton('打开收件箱', 'btn btn-sm btn-ghost');
        link.addEventListener('click', () => openInbox(false));
        status.appendChild(link);
        onProposed(msg);
      } catch (err) {
        status.className = 'hint is-error';
        status.textContent = errorMessage(err, '提案提交失败，请重试');
        sending = false;
        cancel.disabled = target.disabled = mode.disabled = text.disabled = false;
        checks.forEach(c => { c.disabled = false; });
        update();
      }
    });
    void refreshTarget();
  });
  return box;
}
