import * as React from 'react';
import { callTiangongRpc } from '../../rpc/carrier.mjs';

const h = React.createElement;
const channels = ['stable', 'rc'];
const statuses = new Set([
  'unconfigured', 'disabled', 'idle', 'checking', 'current', 'pending', 'applying',
  'updated', 'rolled-back', 'blocked', 'failed', 'recovery', 'limited',
]);
const refreshDelay = { idle: 8_000, checking: 2_000, applying: 2_000, pending: 60_000, recovery: 60_000 };

function readStatus(response) {
  const data = response?.ok === true ? response.value : response;
  if (response?.ok === false || !statuses.has(data?.status)) return null;
  if (data.status === 'unconfigured') return { status: data.status };
  if (typeof data.enabled !== 'boolean' || !channels.includes(data.channel)) return null;
  return data;
}

function version(value) {
  return typeof value === 'string' && value.length <= 80 && /^\d+\.\d+\.\d+(?:-(?:rc|alpha)\.\d+)?$/.test(value)
    ? 'v' + value : null;
}

function summary(data, t) {
  const current = version(data.current), target = version(data.target);
  const date = Number.isSafeInteger(data.lastCheck) && data.lastCheck >= 0 ? new Date(data.lastCheck) : null;
  const time = date && Number.isFinite(date.getTime())
    ? date.toLocaleString(t('$locale') === 'zh' ? 'zh-CN' : 'en-US', { dateStyle: 'short', timeStyle: 'short' })
    : '—';
  return [
    ['github', 'signed'].includes(data.mode) && t('updates.trust.' + data.mode),
    data.status === 'pending' && ['jobs','agents','unknown'].includes(data.waitingFor) && t('updates.wait.'+data.waitingFor),
    current && t('updates.current', { version: current }),
    target && t('updates.target', { version: target }),
    t('updates.lastCheck', { time }),
  ].filter(Boolean).join(' · ');
}

export function Updates({ ctx, t, renderToggleSwitch }) {
  const [data, setData] = React.useState(null);
  const [busy, setBusy] = React.useState('updates.status');
  const [draft, setDraft] = React.useState(null);
  const flight = React.useRef(null);

  // 打开设置页和刷新只读取本机状态。写入或联网检查需要用户单独确认。
  async function request(method = 'updates.status', payload = {}) {
    if (flight.current) return;
    const controller = new AbortController();
    flight.current = controller;
    setBusy(method);
    setDraft(null);
    let result = null;
    try {
      const connection = ctx?.get?.('connection') ?? ctx?.connection;
      result = readStatus(await callTiangongRpc(connection, '/updates', method, payload, controller.signal));
    } catch (error) {
      // RPC 失败后无法确认实际状态。禁止重放请求，也不向界面透传异常文本。
      if (method === 'updates.status' && error?.details?.httpStatus === 404) result = { status: 'unconfigured' };
    }
    if (controller.signal.aborted) return;
    flight.current = null;
    setData(result);
    setBusy(null);
  }

  React.useEffect(() => {
    void request();
    return () => {
      flight.current?.abort();
      flight.current = null;
    };
  }, [ctx]);

  const status = data?.status;
  // 手动检查只返回受理状态。独立更新器自行推进，等待时仅读取本地进度。
  React.useEffect(() => {
    if (busy || draft || !refreshDelay[status]) return;
    const timer = setTimeout(() => void request(), refreshDelay[status]);
    return () => clearTimeout(timer);
  }, [ctx, data, busy, draft]);

  const configured = data && status !== 'unconfigured';
  const locked = Boolean(busy || draft || !configured || ['checking', 'applying', 'recovery'].includes(status));
  const canCheck = !locked && data.enabled && !['disabled', 'pending', 'limited'].includes(status);
  const message = busy === 'updates.check' ? t('updates.status.checking')
    : busy === 'updates.configure' ? t('settings.saveStatus.saving')
    : data ? t('updates.status.' + status) : busy ? t('work.loading') : t('updates.unavailable');
  const problem = !busy && (!data || ['rolled-back', 'blocked', 'failed', 'recovery'].includes(status));

  function configure(enabled, channel, notice) {
    if (!locked && channels.includes(channel)) setDraft({ enabled, channel, notice });
  }

  function confirm() {
    if (draft.notice === 'check') {
      void request('updates.check', { confirmed: true });
    } else {
      void request('updates.configure', { enabled: draft.enabled, channel: draft.channel, confirmed: true });
    }
  }

  return h('div', { className: 'tg-dsh-card' },
    h('div', { className: 'tg-dsh-cardHeader' },
      h('div', { className: 'tg-dsh-cardHeading' },
        h('h3', { className: 'tg-dsh-cardTitle' }, t('updates.title')),
        h('span', { className: 'tg-dsh-settingsVal', role: 'status', 'data-tone': problem ? 'error' : undefined }, message),
        configured && h('p', { className: 'tg-dsh-cardSubtitle tg-dsh-tabular' }, summary(data, t))),
      h('div', { className: 'tg-dsh-cardActions' },
        h('button', { type: 'button', className: 'tg-dsh-button', disabled: Boolean(busy || draft),
          onClick: () => void request() }, t('updates.refresh')),
        configured && h('button', { type: 'button', className: 'tg-dsh-button', disabled: !canCheck,
          onClick: () => canCheck && setDraft({ notice: 'check' }) }, t('updates.check')))),
    configured && h('div', { className: 'tg-dsh-settingList' },
      h('div', { className: 'tg-dsh-settingItem' },
        h('div', { className: 'tg-dsh-settingInfo' },
          h('span', { className: 'tg-dsh-settingLabel' }, t('updates.enabled')),
          h('p', { className: 'tg-dsh-settingDesc' }, t('updates.schedule'))),
        renderToggleSwitch({
          label: t('updates.enabled'), checked: data.enabled, disabled: locked,
          onLabel: t('settings.toggleOn'), offLabel: t('settings.toggleOff'),
          onToggle: () => configure(!data.enabled, data.channel, data.enabled ? 'disable' : 'enable'),
        })),
      h('div', { className: 'tg-dsh-settingItem' },
        h('div', { className: 'tg-dsh-settingInfo' },
          h('label', { className: 'tg-dsh-settingLabel', htmlFor: 'tg-dsh-update-channel' }, t('updates.channel')),
          h('p', { className: 'tg-dsh-settingDesc' }, t('updates.channelHint'))),
        h('div', { className: 'tg-dsh-settingControl' },
          h('select', { id: 'tg-dsh-update-channel', className: 'tg-dsh-input', disabled: locked,
            value: draft?.channel ?? data.channel,
            onChange: e => configure(data.enabled, e.target.value, 'channel') },
          channels.map(channel => h('option', { key: channel, value: channel }, t('updates.' + channel))))))),
    draft && h('div', { className: 'tg-dsh-inlineConfirm' },
      h('span', { className: 'tg-dsh-settingLabel', role: 'status' },
        t('updates.confirm.' + draft.notice, { channel: t('updates.' + (draft.channel ?? data.channel)) }),
        status === 'pending' ? ' ' + t('updates.discard') : ''),
      h('button', { type: 'button', className: 'tg-dsh-button', onClick: confirm }, t('work.confirm')),
      h('button', { type: 'button', className: 'tg-dsh-button', onClick: () => setDraft(null) }, t('work.cancel'))));
}
