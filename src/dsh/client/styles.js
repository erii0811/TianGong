/**
 * 天工 DSH Client 样式底座
 * - 100% 使用 DSH 主题变量 `--dsw-alias-*`（禁止硬编码浅/深色 hex 色值），自适应亮暗主题。
 * - 所有类名统一使用 `.tg-dsh-` 前缀；数字统一启用 `font-variant-numeric: tabular-nums`。
 */

export const TIANGONG_STYLE_ID = 'tiangong-dsh-styles';

export const TIANGONG_STYLES_CSS = String.raw`
.tg-dsh-sidebarIcon {
  display: block;
  flex: none;
}

.tg-dsh-pluginOpen {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 36px;
  padding: 7px 14px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  border-radius: 8px;
  color: var(--dsw-alias-label-primary, CanvasText);
  background: var(--dsw-alias-bg-layer-1, Canvas);
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease;
}

.tg-dsh-pluginOpen:hover {
  background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2, Canvas));
  border-color: var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
}

.tg-dsh-pluginOpen:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
  outline-offset: 2px;
}

.tg-dsh-pluginPage {
  height: 100%;
  min-height: 0;
  overflow: auto;
  box-sizing: border-box;
  padding: 24px clamp(16px, 4vw, 44px) 32px;
  color: var(--dsw-alias-label-primary, CanvasText);
  background: var(--dsw-alias-bg-base, Canvas);
}

.tg-dsh-pluginPage *,
.tg-dsh-pluginPage *::before,
.tg-dsh-pluginPage *::after,
.tg-dsh-settings *,
.tg-dsh-settings *::before,
.tg-dsh-settings *::after {
  box-sizing: border-box;
}

.tg-dsh-pluginPageContent {
  max-width: 980px;
  margin: 0 auto;
}

.tg-dsh-root {
  display: flex;
  flex-direction: column;
  gap: 16px;
  color: var(--dsw-alias-label-primary, CanvasText);
}

.tg-dsh-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px 16px;
  padding: 16px 18px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  border-radius: 14px;
  background: var(--dsw-alias-bg-layer-1, Canvas);
}

.tg-dsh-brand {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.tg-dsh-brandMark {
  width: 36px;
  height: 36px;
  flex: none;
  display: grid;
  place-items: center;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 10px;
  color: var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
  background: color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 10%,
    var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas))
  );
}

.tg-dsh-brandCopy {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.tg-dsh-titleRow {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.tg-dsh-title {
  margin: 0;
  font-size: 18px;
  line-height: 24px;
  font-weight: 700;
  color: var(--dsw-alias-label-primary, CanvasText);
}

.tg-dsh-subtitle {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary, GrayText);
}

.tg-dsh-headerMeta {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.tg-dsh-version {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 999px;
  font-size: 11px;
  line-height: 18px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, GrayText);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-stageBadge {
  display: inline-flex;
  align-items: center;
  padding: 3px 10px;
  border: 1px solid color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 30%,
    var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent))
  );
  border-radius: 999px;
  font-size: 11px;
  line-height: 18px;
  font-weight: 600;
  color: var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
  background: color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 10%,
    var(--dsw-alias-bg-layer-1, Canvas)
  );
}

.tg-dsh-tabs {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  width: fit-content;
  max-width: 100%;
  padding: 4px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-tab {
  min-height: 32px;
  padding: 5px 14px;
  border: 1px solid transparent;
  border-radius: 7px;
  color: var(--dsw-alias-label-secondary, GrayText);
  background: transparent;
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
}

.tg-dsh-tab:hover {
  color: var(--dsw-alias-label-primary, CanvasText);
  background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-tab[aria-selected="true"] {
  color: var(--dsw-alias-label-primary, CanvasText);
  background: var(--dsw-alias-bg-layer-1, Canvas);
  border-color: var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  font-weight: 600;
}

.tg-dsh-tab:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
  outline-offset: 1px;
}

.tg-dsh-card {
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 18px 20px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  border-radius: 14px;
  background: var(--dsw-alias-bg-layer-1, Canvas);
}

.tg-dsh-cardHeader {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
}

.tg-dsh-cardHeading {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.tg-dsh-cardTitleRow {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.tg-dsh-cardTitle {
  margin: 0;
  font-size: 15px;
  line-height: 22px;
  font-weight: 650;
  color: var(--dsw-alias-label-primary, CanvasText);
}

.tg-dsh-cardSubtitle {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary, GrayText);
}

.tg-dsh-cardActions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.tg-dsh-placeholderBadge {
  display: inline-flex;
  align-items: center;
  padding: 2px 9px;
  border: 1px solid color-mix(
    in srgb,
    var(--dsw-alias-state-warn-primary, var(--dsw-alias-label-secondary, GrayText)) 35%,
    var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent))
  );
  border-radius: 999px;
  font-size: 11px;
  line-height: 18px;
  font-weight: 600;
  color: var(--dsw-alias-state-warn-primary, var(--dsw-alias-label-secondary, GrayText));
  background: color-mix(
    in srgb,
    var(--dsw-alias-state-warn-primary, var(--dsw-alias-label-secondary, GrayText)) 10%,
    var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas))
  );
}

.tg-dsh-statusPill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 10px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  border-radius: 999px;
  font-size: 12px;
  line-height: 20px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary, GrayText);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-statusPill[data-tone="ready"] {
  border-color: color-mix(
    in srgb,
    var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary, Highlight)) 35%,
    var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent))
  );
  color: var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary, Highlight));
  background: color-mix(
    in srgb,
    var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary, Highlight)) 10%,
    var(--dsw-alias-bg-layer-1, Canvas)
  );
}

.tg-dsh-statusPill[data-tone="error"] {
  border-color: color-mix(
    in srgb,
    var(--dsw-alias-state-error-primary, currentColor) 35%,
    var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent))
  );
  color: var(--dsw-alias-state-error-primary, currentColor);
  background: color-mix(
    in srgb,
    var(--dsw-alias-state-error-primary, currentColor) 10%,
    var(--dsw-alias-bg-layer-1, Canvas)
  );
}

.tg-dsh-statusDot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: none;
  background: currentColor;
}

.tg-dsh-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 32px;
  padding: 5px 12px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  border-radius: 8px;
  color: var(--dsw-alias-label-primary, CanvasText);
  background: var(--dsw-alias-bg-layer-1, Canvas);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  font-weight: 550;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease;
}

.tg-dsh-button:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2, Canvas));
  border-color: var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
}

.tg-dsh-button:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.tg-dsh-button:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
  outline-offset: 2px;
}

.tg-dsh-buttonPrimary {
  border-color: color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 45%,
    var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent))
  );
  color: var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
  background: color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 10%,
    var(--dsw-alias-bg-layer-1, Canvas)
  );
}

.tg-dsh-buttonPrimary:hover:not(:disabled) {
  background: color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 16%,
    var(--dsw-alias-bg-layer-1, Canvas)
  );
}

.tg-dsh-metricsGrid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 10px;
}

.tg-dsh-metricCell {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-metricLabel {
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary, GrayText);
}

.tg-dsh-metricValue {
  font-size: 14px;
  line-height: 20px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary, CanvasText);
  overflow-wrap: anywhere;
}

.tg-dsh-tabular {
  font-variant-numeric: tabular-nums;
}

.tg-dsh-servicesSection {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding-top: 4px;
  border-top: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
}

.tg-dsh-sectionLabel {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, GrayText);
}

.tg-dsh-servicesGrid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(195px, 1fr));
  gap: 8px;
}

.tg-dsh-serviceBadge {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-serviceName {
  font-size: 12px;
  line-height: 18px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  color: var(--dsw-alias-label-primary, CanvasText);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tg-dsh-serviceState {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: none;
  font-size: 11px;
  line-height: 16px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary, GrayText);
}

.tg-dsh-serviceBadge[data-available="true"] .tg-dsh-serviceState {
  color: var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary, Highlight));
}

.tg-dsh-serviceBadge[data-available="false"] .tg-dsh-serviceState {
  color: var(--dsw-alias-state-error-primary, currentColor);
}

.tg-dsh-pingSection {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-pingRow {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.tg-dsh-input {
  flex: 1 1 220px;
  min-width: 0;
  min-height: 32px;
  padding: 5px 10px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  border-radius: 8px;
  color: var(--dsw-alias-label-primary, CanvasText);
  background: var(--dsw-alias-bg-layer-1, Canvas);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
}

.tg-dsh-input::placeholder {
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, GrayText));
}

.tg-dsh-input:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
  outline-offset: 1px;
}

.tg-dsh-pingResult {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
  color: var(--dsw-alias-label-secondary, GrayText);
}

.tg-dsh-pingResult[data-tone="ready"] {
  color: var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary, Highlight));
}

.tg-dsh-pingResult[data-tone="error"] {
  color: var(--dsw-alias-state-error-primary, currentColor);
}

.tg-dsh-loadingBox {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 14px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 10px;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-secondary, GrayText);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-spinner {
  width: 16px;
  height: 16px;
  flex: none;
  border: 2px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  border-top-color: var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
  border-radius: 50%;
  animation: tg-dsh-spin 0.8s linear infinite;
}

@keyframes tg-dsh-spin {
  to {
    transform: rotate(360deg);
  }
}

.tg-dsh-errorBox {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 14px;
  padding: 12px 14px;
  border: 1px solid color-mix(
    in srgb,
    var(--dsw-alias-state-error-primary, currentColor) 32%,
    var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent))
  );
  border-radius: 10px;
  color: var(--dsw-alias-state-error-primary, currentColor);
  background: color-mix(
    in srgb,
    var(--dsw-alias-state-error-primary, currentColor) 8%,
    var(--dsw-alias-bg-layer-1, Canvas)
  );
}

.tg-dsh-errorCopy {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.tg-dsh-errorCopy strong {
  font-size: 13px;
  line-height: 18px;
}

.tg-dsh-errorCopy span {
  font-size: 12px;
  line-height: 18px;
  overflow-wrap: anywhere;
}

.tg-dsh-settings {
  display: flex;
  flex-direction: column;
  gap: 14px;
  color: var(--dsw-alias-label-primary, CanvasText);
}

.tg-dsh-settingsRows {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.tg-dsh-settingsRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 16px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-settingsKey {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary, GrayText);
}

.tg-dsh-settingsVal {
  font-size: 13px;
  line-height: 20px;
  font-weight: 550;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary, CanvasText);
  overflow-wrap: anywhere;
}

.tg-dsh-settingsVal[data-tone="error"] {
  color: var(--dsw-alias-state-error-primary, currentColor);
}

.tg-dsh-settingsVal[data-tone="ready"] {
  color: var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary, Highlight));
}

.tg-dsh-errorBoundary {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  padding: 16px;
  border: 1px solid color-mix(
    in srgb,
    var(--dsw-alias-state-error-primary, currentColor) 32%,
    var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent))
  );
  border-radius: 12px;
  color: var(--dsw-alias-state-error-primary, currentColor);
  background: color-mix(
    in srgb,
    var(--dsw-alias-state-error-primary, currentColor) 8%,
    var(--dsw-alias-bg-layer-1, Canvas)
  );
}

.tg-dsh-errorBoundaryTitle {
  font-size: 14px;
  line-height: 20px;
}

.tg-dsh-errorBoundaryText {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  overflow-wrap: anywhere;
}

@media (pointer: coarse) {
  .tg-dsh-pluginOpen,
  .tg-dsh-button,
  .tg-dsh-tab {
    min-height: 40px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .tg-dsh-spinner {
    animation: none;
  }
  .tg-dsh-button,
  .tg-dsh-tab,
  .tg-dsh-pluginOpen {
    transition: none;
  }
}
`;

let activeMountCount = 0;

/**
 * 向 document.head 注入天工样式（引用计数，重复挂载不泄露）。
 * @returns {() => void}
 */
export function installTiangongStyles() {
  if (typeof document === 'undefined' || !document.head) {
    return () => {};
  }

  let styleEl = document.getElementById(TIANGONG_STYLE_ID);
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = TIANGONG_STYLE_ID;
    styleEl.setAttribute('data-tiangong-dsh-styles', 'true');
    styleEl.textContent = TIANGONG_STYLES_CSS;
    document.head.appendChild(styleEl);
    activeMountCount = 1;
  } else {
    if (!styleEl.hasAttribute('data-tiangong-dsh-styles')) {
      styleEl.setAttribute('data-tiangong-dsh-styles', 'true');
    }
    if (styleEl.textContent !== TIANGONG_STYLES_CSS) {
      styleEl.textContent = TIANGONG_STYLES_CSS;
    }
    activeMountCount = Math.max(activeMountCount, 0) + 1;
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    activeMountCount = Math.max(0, activeMountCount - 1);
    if (activeMountCount === 0) {
      const current = document.getElementById(TIANGONG_STYLE_ID);
      if (current) {
        current.remove();
      }
    }
  };
}
