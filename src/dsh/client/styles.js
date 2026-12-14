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
  min-width: 0;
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
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 22%,
    var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent))
  );
  border-radius: 999px;
  font-size: 11px;
  line-height: 18px;
  font-weight: 550;
  color: color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 75%,
    var(--dsw-alias-label-primary, CanvasText)
  );
  background: color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 8%,
    var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas))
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
  min-width: 0;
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
    var(--dsw-alias-state-warn-primary, var(--dsw-alias-label-secondary, GrayText)) 32%,
    var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent))
  );
  border-radius: 999px;
  font-size: 11px;
  line-height: 18px;
  font-weight: 600;
  color: var(--dsw-alias-state-warn-label, color-mix(in srgb, var(--dsw-alias-state-warn-primary, CanvasText) 58%, var(--dsw-alias-label-primary, CanvasText)));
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
  color: color-mix(
    in srgb,
    var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary, Highlight)) 68%,
    var(--dsw-alias-label-primary, CanvasText)
  );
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

.tg-dsh-statusPill[data-tone="ready"] .tg-dsh-statusDot,
.tg-dsh-serviceBadge[data-available="true"] .tg-dsh-statusDot {
  background: var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary, Highlight));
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
  border-color: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)));
  color: var(--dsw-alias-label-primary-inverted, var(--dsw-alias-bg-base, HighlightText));
  background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)));
  font-weight: 600;
}

.tg-dsh-buttonPrimary:hover:not(:disabled) {
  border-color: var(--dsw-alias-button-primary-hover, var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, Highlight)));
  background: var(--dsw-alias-button-primary-hover, color-mix(in srgb, var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary, Highlight)) 88%, var(--dsw-alias-label-primary, CanvasText)));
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
  color: color-mix(
    in srgb,
    var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary, Highlight)) 68%,
    var(--dsw-alias-label-primary, CanvasText)
  );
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
  width: 100%;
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

.tg-dsh-pingRow > .tg-dsh-input,
.tg-dsh-memSearchWrap > .tg-dsh-input,
.tg-dsh-pathRow > .tg-dsh-input {
  flex: 1 1 220px;
  width: auto;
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
  color: color-mix(
    in srgb,
    var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary, Highlight)) 68%,
    var(--dsw-alias-label-primary, CanvasText)
  );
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
  min-width: 0;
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
  color: color-mix(
    in srgb,
    var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary, Highlight)) 68%,
    var(--dsw-alias-label-primary, CanvasText)
  );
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

/* --- M1 Memory Tab --- */
.tg-dsh-memStats {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 112px), 1fr));
  gap: 8px;
  min-width: 0;
}

.tg-dsh-memStatCell {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 9px 11px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-memStatLabel {
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary, GrayText);
  overflow-wrap: anywhere;
}

.tg-dsh-memStatValue {
  font-size: 16px;
  line-height: 22px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary, CanvasText);
}

.tg-dsh-banner {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid color-mix(
    in srgb,
    var(--dsw-alias-state-warn-primary, var(--dsw-alias-label-secondary, GrayText)) 32%,
    var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent))
  );
  border-radius: 10px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary, CanvasText);
  background: color-mix(
    in srgb,
    var(--dsw-alias-state-warn-primary, var(--dsw-alias-label-secondary, GrayText)) 9%,
    var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas))
  );
}

.tg-dsh-memToolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.tg-dsh-memSearchWrap {
  flex: 1 1 220px;
  min-width: 0;
  display: flex;
  align-items: center;
}

.tg-dsh-memFilters {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.tg-dsh-select {
  min-width: 0;
  max-width: 100%;
  min-height: 32px;
  padding: 5px 10px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  border-radius: 8px;
  color: var(--dsw-alias-label-primary, CanvasText);
  background: var(--dsw-alias-bg-layer-1, Canvas);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
}

.tg-dsh-select:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
  outline-offset: 1px;
}

.tg-dsh-select:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.tg-dsh-textarea {
  width: 100%;
  min-width: 0;
  min-height: 88px;
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  border-radius: 8px;
  color: var(--dsw-alias-label-primary, CanvasText);
  background: var(--dsw-alias-bg-layer-1, Canvas);
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  resize: vertical;
}

.tg-dsh-textarea::placeholder {
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary, GrayText));
}

.tg-dsh-textarea:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
  outline-offset: 1px;
}

.tg-dsh-emptyBox {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
  padding: 20px 18px;
  border: 1px dashed var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-emptyTitle {
  margin: 0;
  font-size: 14px;
  line-height: 20px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, CanvasText);
}

.tg-dsh-emptyDesc {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary, GrayText);
  overflow-wrap: anywhere;
}

.tg-dsh-memList {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.tg-dsh-memItem {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  padding: 14px 16px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1, Canvas);
}

.tg-dsh-memItem[data-readonly="true"] {
  border-color: color-mix(
    in srgb,
    var(--dsw-alias-state-warn-primary, var(--dsw-alias-label-secondary, GrayText)) 28%,
    var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent))
  );
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-memItem[data-disabled="true"] {
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-memItemHead {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  min-width: 0;
}

.tg-dsh-memTitleBlock {
  flex: 1 1 240px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.tg-dsh-memBadges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.tg-dsh-memId {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 999px;
  font-size: 11px;
  line-height: 16px;
  font-weight: 600;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, GrayText);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 8px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 999px;
  font-size: 11px;
  line-height: 16px;
  font-weight: 550;
  color: var(--dsw-alias-label-secondary, GrayText);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-badge[data-tone="pinned"] {
  border-color: color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 22%,
    var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent))
  );
  color: color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 75%,
    var(--dsw-alias-label-primary, CanvasText)
  );
  background: color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 8%,
    var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas))
  );
}

.tg-dsh-badge[data-tone="readonly"] {
  border-color: color-mix(
    in srgb,
    var(--dsw-alias-state-warn-primary, var(--dsw-alias-label-secondary, GrayText)) 32%,
    var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent))
  );
  font-weight: 600;
  color: var(--dsw-alias-state-warn-label, color-mix(in srgb, var(--dsw-alias-state-warn-primary, CanvasText) 58%, var(--dsw-alias-label-primary, CanvasText)));
  background: color-mix(
    in srgb,
    var(--dsw-alias-state-warn-primary, var(--dsw-alias-label-secondary, GrayText)) 10%,
    var(--dsw-alias-bg-layer-1, Canvas)
  );
}

.tg-dsh-badge[data-tone="disabled"] {
  border-style: dashed;
  color: var(--dsw-alias-label-secondary, GrayText);
}

.tg-dsh-badge[data-tone="ready"] {
  border-color: color-mix(
    in srgb,
    var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary, Highlight)) 35%,
    var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent))
  );
  color: color-mix(
    in srgb,
    var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary, Highlight)) 68%,
    var(--dsw-alias-label-primary, CanvasText)
  );
  background: color-mix(
    in srgb,
    var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary, Highlight)) 10%,
    var(--dsw-alias-bg-layer-1, Canvas)
  );
}

.tg-dsh-memTitle {
  margin: 0;
  font-size: 13px;
  line-height: 20px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, CanvasText);
  overflow-wrap: anywhere;
}

.tg-dsh-memSummary {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary, GrayText);
  overflow-wrap: anywhere;
}

.tg-dsh-triggerList {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.tg-dsh-triggerChip {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  padding: 1px 7px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 6px;
  font-size: 11px;
  line-height: 16px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  color: var(--dsw-alias-label-secondary, GrayText);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
  overflow-wrap: anywhere;
}

.tg-dsh-memFoot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  min-width: 0;
  padding-top: 8px;
  border-top: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
}

.tg-dsh-memMetaRow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
  min-width: 0;
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, GrayText);
}

.tg-dsh-memActions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.tg-dsh-buttonDanger {
  border-color: color-mix(
    in srgb,
    var(--dsw-alias-state-error-primary, currentColor) 42%,
    var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent))
  );
  color: var(--dsw-alias-state-error-primary, currentColor);
  background: color-mix(
    in srgb,
    var(--dsw-alias-state-error-primary, currentColor) 9%,
    var(--dsw-alias-bg-layer-1, Canvas)
  );
}

.tg-dsh-buttonDanger:hover:not(:disabled) {
  border-color: var(--dsw-alias-state-error-primary, currentColor);
  background: color-mix(
    in srgb,
    var(--dsw-alias-state-error-primary, currentColor) 16%,
    var(--dsw-alias-bg-layer-1, Canvas)
  );
}

.tg-dsh-inlineConfirm {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.tg-dsh-memDetails {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  padding: 12px 14px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-memDetailBlock {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.tg-dsh-memDetailLabel {
  font-size: 11px;
  line-height: 16px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary, GrayText);
}

.tg-dsh-memDetailBody {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--dsw-alias-label-primary, CanvasText);
}

.tg-dsh-mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  line-height: 16px;
  overflow-wrap: anywhere;
  color: var(--dsw-alias-label-secondary, GrayText);
}

.tg-dsh-readonlyNotice {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid color-mix(
    in srgb,
    var(--dsw-alias-state-warn-primary, var(--dsw-alias-label-secondary, GrayText)) 32%,
    var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent))
  );
  border-left: 3px solid var(--dsw-alias-state-warn-primary, var(--dsw-alias-label-secondary, GrayText));
  border-radius: 8px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary, CanvasText);
  background: color-mix(
    in srgb,
    var(--dsw-alias-state-warn-primary, var(--dsw-alias-label-secondary, GrayText)) 8%,
    var(--dsw-alias-bg-layer-1, Canvas)
  );
  overflow-wrap: anywhere;
}

.tg-dsh-formPanel {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
  padding: 16px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-formGrid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr));
  gap: 12px;
  min-width: 0;
}

.tg-dsh-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.tg-dsh-fieldLabel {
  font-size: 12px;
  line-height: 18px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, CanvasText);
}

.tg-dsh-fieldHint {
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, GrayText);
  overflow-wrap: anywhere;
}

.tg-dsh-checkboxRow {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  min-height: 32px;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-primary, CanvasText);
  cursor: pointer;
}

.tg-dsh-formActions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  min-width: 0;
}

.tg-dsh-statusMessage {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: color-mix(
    in srgb,
    var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary, Highlight)) 68%,
    var(--dsw-alias-label-primary, CanvasText)
  );
}

/* --- M1 Settings Controls --- */
.tg-dsh-settingList {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.tg-dsh-settingItem {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 16px;
  min-width: 0;
  padding: 12px 14px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-settingInfo {
  flex: 1 1 260px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.tg-dsh-settingLabel {
  font-size: 13px;
  line-height: 20px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, CanvasText);
}

.tg-dsh-settingDesc {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary, GrayText);
  overflow-wrap: anywhere;
}

.tg-dsh-settingControl {
  flex: 0 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.tg-dsh-switchWrap {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}

.tg-dsh-switchStateText {
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary, GrayText);
}

.tg-dsh-switch {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 32px;
  padding: 0;
  border: 0;
  background: transparent;
  cursor: pointer;
}

.tg-dsh-switch:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
  outline-offset: 2px;
  border-radius: 999px;
}

.tg-dsh-switch:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.tg-dsh-switchTrack {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: 40px;
  height: 22px;
  padding: 2px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-1, Canvas);
  transition: background 0.15s ease, border-color 0.15s ease;
}

.tg-dsh-switch[aria-checked="true"] .tg-dsh-switchTrack {
  border-color: var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
  background: var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
}

.tg-dsh-switchThumb {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--dsw-alias-label-secondary, GrayText);
  transition: transform 0.15s ease, background 0.15s ease;
}

.tg-dsh-switch[aria-checked="true"] .tg-dsh-switchThumb {
  transform: translateX(18px);
  background: var(--dsw-alias-bg-layer-1, Canvas);
}

.tg-dsh-numberInput {
  width: 112px;
  flex: none;
  font-variant-numeric: tabular-nums;
}

.tg-dsh-pathRow {
  width: 100%;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.tg-dsh-pathMeta {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  padding-top: 4px;
}

.tg-dsh-radioGroup {
  width: 100%;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 190px), 1fr));
  gap: 8px;
  min-width: 0;
}

.tg-dsh-radioOption {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 3px;
  min-width: 0;
  min-height: 32px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  border-radius: 8px;
  text-align: left;
  color: var(--dsw-alias-label-primary, CanvasText);
  background: var(--dsw-alias-bg-layer-1, Canvas);
  font: inherit;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease;
}

.tg-dsh-radioOption:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2, Canvas));
}

.tg-dsh-radioOption:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.tg-dsh-radioOption[data-selected="true"] {
  border-color: var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
  background: color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 10%,
    var(--dsw-alias-bg-layer-1, Canvas)
  );
}

.tg-dsh-radioOption:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
  outline-offset: 2px;
}

.tg-dsh-radioTitle {
  font-size: 12px;
  line-height: 18px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, CanvasText);
}

.tg-dsh-radioHint {
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary, GrayText);
  overflow-wrap: anywhere;
}

.tg-dsh-saveFeedback {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, GrayText);
}

.tg-dsh-saveFeedback[data-tone="ready"] {
  color: color-mix(
    in srgb,
    var(--dsw-alias-state-success-primary, var(--dsw-alias-brand-primary, Highlight)) 68%,
    var(--dsw-alias-label-primary, CanvasText)
  );
}

.tg-dsh-saveFeedback[data-tone="error"] {
  color: var(--dsw-alias-state-error-primary, currentColor);
}

.tg-dsh-settingsFooter {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 14px;
  min-width: 0;
  padding-top: 4px;
  border-top: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
}

/* --- M1 Sidebar Trailing Badge --- */
.tg-dsh-sidebarBadge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  min-width: 18px;
  padding: 1px 6px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 14%, transparent));
  border-radius: 999px;
  font-size: 11px;
  line-height: 16px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, GrayText);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-sidebarBadge[data-active="true"] {
  border-color: color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 35%,
    var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent))
  );
  color: var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
  background: color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 10%,
    var(--dsw-alias-bg-layer-1, Canvas)
  );
}

@media (pointer: coarse) {
  .tg-dsh-pluginOpen,
  .tg-dsh-button,
  .tg-dsh-tab,
  .tg-dsh-input,
  .tg-dsh-select,
  .tg-dsh-switch,
  .tg-dsh-radioOption,
  .tg-dsh-checkboxRow {
    min-height: 44px;
  }
  .tg-dsh-switch {
    min-width: 44px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .tg-dsh-spinner {
    animation: none;
  }
  .tg-dsh-button,
  .tg-dsh-tab,
  .tg-dsh-pluginOpen,
  .tg-dsh-switchTrack,
  .tg-dsh-switchThumb,
  .tg-dsh-radioOption {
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
