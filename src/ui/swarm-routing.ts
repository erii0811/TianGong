const ROLES = {
  l1Core: 'L1 攻坚工程师',
  l2Worker: 'L2 实施工程师',
  lightReviewer: '独立代码初审',
  codeReviewer: '独立代码终审',
  visualReviewer: '独立视觉审查',
  fixer: '替补接管（Fixer）',
  monitor: '看门狗（monitor）',
};

const SWITCHES = [
  'requireExplicitSwarmModel', 'autoFillModelByRoleName', 'enforceMonitorModel',
  'overrideSubagentFlash', 'enforceResearchSubagentFlash',
] as const;

type ModelRouting = Record<typeof SWITCHES[number], boolean> & {
  roles: Record<string, string>;
  researchSubagentModel: string;
  readOnlySubagentTypes: string[];
};

export interface HostModel {
  id: string;
  label: string;
  efforts: string[];
}

function addOption(select: HTMLSelectElement, value: string, label: string): void {
  const option = document.createElement('option');
  option.value = value;
  option.textContent = label;
  select.appendChild(option);
}

function modelId(id: string, effort: string): string {
  return effort ? `${id}-${effort}` : id;
}

export function renderModelRouting(root: ShadowRoot, routing: ModelRouting | undefined, catalog: HostModel[]) {
  const section = root.getElementById('dr-swarm-routing');
  if (!section) return;
  section.hidden = !routing;
  if (!routing) return;

  // 用目录中的合法组合反查已保存的值，避免把型号本身的连字符误当成强度分隔符。
  const models = new Map<string, HostModel>();
  const pairs = new Map<string, { id: string; effort: string }>();
  for (const model of catalog) {
    if (!model?.id || !Array.isArray(model.efforts)) continue;
    models.set(model.id, model);
    for (const effort of model.efforts.length ? model.efforts : ['']) {
      pairs.set(modelId(model.id, effort), { id: model.id, effort });
    }
  }
  root.getElementById('dr-routing-empty')!.hidden = models.size > 0;
  section.setAttribute('data-empty', String(models.size === 0));
  const roles = root.getElementById('dr-route-roles')!;
  const targets = root.getElementById('dr-route-targets')!;
  roles.replaceChildren();
  targets.replaceChildren();

  function renderRow(parent: HTMLElement, key: string, title: string, saved: string) {
    const current = pairs.get(saved);
    const row = document.createElement('div');
    row.className = 'dr-route-row';
    const label = document.createElement('label');
    label.className = 'dr-label';
    label.textContent = title;
    const model = document.createElement('select');
    model.className = 'dr-select';
    model.id = `dr-route-model-${key}`;
    model.setAttribute('aria-label', title.endsWith('模型') ? title : `${title}模型`);
    label.htmlFor = model.id;
    const effort = document.createElement('select');
    effort.className = 'dr-select';
    effort.id = `dr-route-effort-${key}`;
    effort.setAttribute('aria-label', `${title}推理强度`);
    const note = document.createElement('span');
    note.className = 'dr-route-note';
    note.id = `dr-route-note-${key}`;
    if (!current) {
      addOption(model, '', '保留原配置');
      note.textContent = models.size ? `${saved} 当前不可用，未重新选择时保留原值。` : saved;
    }
    for (const item of models.values()) addOption(model, item.id, item.label || item.id);
    model.value = current?.id ?? '';
    model.disabled = models.size === 0;

    function fillEfforts(preferred: string) {
      note.hidden = Boolean(model.value);
      if (note.hidden) model.removeAttribute('aria-describedby');
      else model.setAttribute('aria-describedby', note.id);
      const efforts = models.get(model.value)?.efforts || [];
      effort.replaceChildren();
      effort.disabled = !efforts.length;
      if (!efforts.length) {
        addOption(effort, '', model.value ? '无强度选项' : '不可用');
        return;
      }
      for (const value of efforts) addOption(effort, value, value);
      effort.value = efforts.includes(preferred) ? preferred : efforts.includes('high') ? 'high' : efforts.at(-1)!;
    }
    fillEfforts(current?.effort || '');
    model.addEventListener('change', () => fillEfforts(effort.value));
    row.append(label, model, effort, note);
    parent.appendChild(row);

    return () => {
      if (model.disabled) return saved;
      const selected = models.get(model.value);
      if (!selected || (selected.efforts.length && !selected.efforts.includes(effort.value))) return saved;
      return modelId(selected.id, selected.efforts.length ? effort.value : '');
    };
  }

  const roleInputs = Object.entries(ROLES).map(([key, title]) => ({
    key, read: renderRow(roles, key, title, routing.roles[key]),
  }));
  const readSubagent = renderRow(targets, 'researchSubagentModel', '子代理固定模型', routing.researchSubagentModel);
  const input = (key: string) => root.getElementById(`dr-opt-${key}`) as HTMLInputElement;
  for (const key of SWITCHES) input(key).checked = routing[key];
  const types = input('readOnlySubagentTypes');
  const initialTypes = routing.readOnlySubagentTypes.join(', ');
  types.value = initialTypes;

  // 仅提交实际变更，目录暂缺或保存其他设置时不重写原有型号。
  return () => {
    const patch: Partial<ModelRouting> = {};
    const changedRoles: Record<string, string> = {};
    for (const { key, read } of roleInputs) {
      const value = read();
      if (value !== routing.roles[key]) changedRoles[key] = value;
    }
    if (Object.keys(changedRoles).length) patch.roles = changedRoles;
    const subagent = readSubagent();
    if (subagent !== routing.researchSubagentModel) patch.researchSubagentModel = subagent;
    for (const key of SWITCHES) {
      if (input(key).checked !== routing[key]) patch[key] = input(key).checked;
    }
    if (types.value !== initialTypes) {
      patch.readOnlySubagentTypes = [...new Set(types.value.split(/[,，]/).map(s => s.trim()).filter(Boolean))];
    }
    return Object.keys(patch).length ? patch : undefined;
  };
}
