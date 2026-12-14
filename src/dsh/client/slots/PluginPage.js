/**
 * 天工 DSH 主面板、侧栏图标与插件详情动作槽位注册
 * - 对齐 `@xmanrui/dsh-im` 的 `sidebar.panellist` / `main` / `plugins.detail.actions` 真实 DSH 注册写法。
 */

import * as React from 'react';
import { LOCALE_NAMESPACE, PACKAGE_NAME, SLOTS } from '../../shared/constants.mjs';
import { createTranslator } from '../i18n.js';

const h = React.createElement;

/**
 * 16x16 线条风天工星盘图标（对齐 assets/logo.svg）。
 */
export function TiangongSidebarIcon({ size = 16 } = {}) {
  return h(
    'svg',
    {
      className: 'tg-dsh-sidebarIcon',
      'aria-hidden': true,
      focusable: false,
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.15,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
    },
    h('circle', { cx: 8, cy: 8, r: 5 }),
    h('path', { d: 'M8 1.6V3M8 13V14.4M1.6 8H3M13 8H14.4' }),
    h('path', { d: 'M8 5.4L10.6 8L8 10.6L5.4 8Z' }),
  );
}

function OpenTiangongAction({ subject, packageName, onOpen, getOpenLabel, t }) {
  if (subject?.kind !== 'bundle' && subject?.kind !== 'row') return null;
  if (subject.pkg?.name !== packageName) return null;
  if (subject.kind === 'row' && subject.row?.moduleName !== packageName) return null;

  let label = typeof getOpenLabel === 'function' ? getOpenLabel() : '';
  if (!label && typeof t === 'function') {
    const candidate = t('action.openPanel');
    if (candidate && candidate !== 'action.openPanel') {
      label = candidate;
    }
  }
  if (!label) {
    label = 'Open TianGong';
  }

  return h(
    'button',
    {
      type: 'button',
      className: 'tg-dsh-pluginOpen',
      onClick: onOpen,
    },
    label,
  );
}

function TiangongPluginPage({ renderPanel }) {
  return h(
    'div',
    { className: 'tg-dsh-pluginPage' },
    h(
      'div',
      { className: 'tg-dsh-pluginPageContent' },
      typeof renderPanel === 'function' ? renderPanel() : null,
    ),
  );
}

function disposeHandle(handle) {
  if (typeof handle === 'function') {
    handle();
  } else if (typeof handle?.dispose === 'function') {
    handle.dispose();
  }
}

/**
 * 安装天工 `main`、`sidebar.panellist` 与 `plugins.detail.actions` 槽位。
 * @param {object} ctx
 * @param {{ packageName?: string, renderPanel?: () => unknown, getLabel?: () => string, getOpenLabel?: () => string }} [options]
 * @returns {() => void}
 */
export function installTiangongPluginPage(
  ctx,
  {
    packageName = PACKAGE_NAME,
    renderPanel,
    getLabel,
    getOpenLabel,
  } = {},
) {
  if (typeof ctx?.inject !== 'function') {
    return () => {};
  }

  const fallbackTranslate = createTranslator(ctx);
  const resolveLabel = typeof getLabel === 'function'
    ? getLabel
    : () => fallbackTranslate('sidebar.title');
  const resolveOpenLabel = typeof getOpenLabel === 'function'
    ? getOpenLabel
    : () => fallbackTranslate('action.openPanel');

  const stopInject = ctx.inject(['layout'], (pageCtx) => {
    const slots = pageCtx?.slots ?? ctx?.slots;
    if (typeof slots?.inject !== 'function' || typeof slots?.register !== 'function') {
      return () => {};
    }

    return slots.inject('main', () => {
      const innerDisposers = [];
      let cleaned = false;
      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        for (const handle of [...innerDisposers].reverse()) {
          try {
            disposeHandle(handle);
          } catch {
            // Ensure remaining slot registrations still unwind cleanly.
          }
        }
      };

      try {
        innerDisposers.push(
          slots.register(
            {
              name: 'main',
              key: SLOTS.mainPanelKey,
              locale: LOCALE_NAMESPACE,
              inject: () => ({ renderPanel }),
            },
            TiangongPluginPage,
          ),
        );

        innerDisposers.push(
          slots.inject('sidebar.panellist', () =>
            slots.register(
              {
                name: 'sidebar.panellist',
                id: SLOTS.sidebarPanelId,
                order: SLOTS.sidebarOrder,
                label: () => resolveLabel(),
                locale: LOCALE_NAMESPACE,
              },
              TiangongSidebarIcon,
            )),
        );

        innerDisposers.push(
          slots.inject('plugins.detail.actions', () =>
            slots.register(
              {
                name: 'plugins.detail.actions',
                id: SLOTS.pluginDetailActionId,
                order: 20,
                locale: LOCALE_NAMESPACE,
                inject: () => ({
                  packageName,
                  getOpenLabel: resolveOpenLabel,
                  onOpen: () => pageCtx?.layout?.selectPanel?.(SLOTS.mainPanelKey),
                }),
              },
              OpenTiangongAction,
            )),
        );
      } catch (err) {
        cleanup();
        throw err;
      }

      return cleanup;
    });
  });

  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    disposeHandle(stopInject);
  };
}
