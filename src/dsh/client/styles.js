/**
 * 天工 DSH Client 样式底座
 * - 100% 使用 DSH 主题变量 `--dsw-alias-*`（禁止硬编码浅/深色 hex 色值），自适应亮暗主题。
 * - 所有类名统一使用 `.tg-dsh-` 前缀；数字统一启用 `font-variant-numeric: tabular-nums`。
 */

export const TIANGONG_STYLE_ID = 'tiangong-dsh-styles';

export const TIANGONG_STYLES_CSS = String.raw`
.tg-dsh-workStack, .tg-dsh-workItem, .tg-dsh-workField {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  overflow-wrap: anywhere;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary);
}
.tg-dsh-workStack { gap: 16px; }
.tg-dsh-coopGrid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 150px), 1fr));
  gap: 10px;
  min-width: 0;
}
.tg-dsh-coop summary { cursor: pointer; overflow-wrap: anywhere; }
.tg-dsh-coop .tg-dsh-workRow > *, .tg-dsh-resources .tg-dsh-workRow > * {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
}
.tg-dsh-coop .tg-dsh-usageMetaChip, .tg-dsh-resources .tg-dsh-usageMetaChip { white-space: normal; }
.tg-dsh-coop details[open] > summary { margin-bottom: 10px; }
.tg-dsh-coop summary:focus-visible { outline: 2px solid var(--dsw-alias-label-primary); }

.tg-dsh-workRow {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}
.tg-dsh-workItem {
  border-top: 1px solid var(--dsw-alias-border-l1);
  padding-block: 12px;
  align-items: stretch;
}
.tg-dsh-workField { gap: 6px; font-size: 13px; }
.tg-dsh-workRow > .tg-dsh-workField { flex: 1 1 160px; }
.tg-dsh-workField .tg-dsh-input { width: 100%; box-sizing: border-box; min-width: 0; }
.tg-dsh-workField textarea { resize: vertical; min-height: 96px; }
.tg-dsh-workText { white-space: pre-wrap; margin: 0; }
.tg-dsh-boardPreview > summary {
  cursor: pointer;
  font-size: 13px;
  color: var(--dsw-alias-label-secondary);
}
.tg-dsh-boardPreview > summary:focus-visible { outline: 2px solid var(--dsw-alias-label-primary); }
.tg-dsh-boardPreview[open] > summary { margin-bottom: 10px; }
.tg-dsh-boardText {
  overflow: auto;
  max-height: 22rem;
  font: 13px/1.6 ui-monospace, Consolas, monospace;
  font-variant-numeric: tabular-nums;
}
.tg-dsh-boardCheck {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  line-height: 1.45;
  font-size: 14px;
}
.tg-dsh-boardCheck input { accent-color: var(--dsw-alias-brand-primary); }
.tg-dsh-boardCheck:has(input:checked) { color: var(--dsw-alias-label-secondary); }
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
.tg-dsh-settings *::after,
.tg-dsh-ctxRoot,
.tg-dsh-ctxRoot *,
.tg-dsh-ctxRoot *::before,
.tg-dsh-ctxRoot *::after,
.tg-dsh-turnTail,
.tg-dsh-turnTail *,
.tg-dsh-turnTail *::before,
.tg-dsh-turnTail *::after,
.tg-dsh-composerOverlay,
.tg-dsh-composerOverlay *,
.tg-dsh-composerOverlay *::before,
.tg-dsh-composerOverlay *::after,
.tg-dsh-sessionMemory,
.tg-dsh-sessionMemory *,
.tg-dsh-sessionMemory *::before,
.tg-dsh-sessionMemory *::after {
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
  flex-wrap: wrap;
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
  max-width: 100%;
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
  overflow-wrap: anywhere;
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

.tg-dsh-destination {
  margin-inline-end: auto;
  max-width: 100%;
}

.tg-dsh-workspacePicker {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  min-width: 0;
}

.tg-dsh-workspacePicker .tg-dsh-select {
  flex: 1 1 240px;
  text-overflow: ellipsis;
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
  max-width: 100%;
  padding: 1px 8px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 999px;
  font-size: 11px;
  line-height: 16px;
  font-weight: 550;
  color: var(--dsw-alias-label-secondary, GrayText);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
  overflow-wrap: anywhere;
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

.tg-dsh-badge[data-level="warn"] {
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

.tg-dsh-badge[data-level="high"] {
  border-color: color-mix(
    in srgb,
    var(--dsw-alias-state-error-primary, currentColor) 35%,
    var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent))
  );
  font-weight: 600;
  color: var(--dsw-alias-state-error-primary, currentColor);
  background: color-mix(
    in srgb,
    var(--dsw-alias-state-error-primary, currentColor) 10%,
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

/* --- M2 Usage Insights Tab --- */
.tg-dsh-usageTab {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}

.tg-dsh-directoryFilter {
  max-width: min(100%, 19rem);
  font-variant-numeric: tabular-nums;
}
.tg-dsh-usageControls {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}

.tg-dsh-rangeGroup {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 3px;
  max-width: 100%;
  padding: 3px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 9px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-rangeBtn {
  min-height: 30px;
  padding: 4px 10px;
  border: 1px solid transparent;
  border-radius: 6px;
  color: var(--dsw-alias-label-secondary, GrayText);
  background: transparent;
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition: background-color 150ms ease-out, border-color 150ms ease-out, color 150ms ease-out;
}

.tg-dsh-rangeBtn:hover {
  color: var(--dsw-alias-label-primary, CanvasText);
  background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-rangeBtn[data-active="true"] {
  color: var(--dsw-alias-label-primary, CanvasText);
  background: var(--dsw-alias-bg-layer-1, Canvas);
  border-color: var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  font-weight: 600;
}

.tg-dsh-rangeBtn:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
  outline-offset: 1px;
}

.tg-dsh-usageMetaRow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.tg-dsh-usageMetaChip {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 999px;
  font-size: 11px;
  line-height: 16px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, GrayText);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-usageKpiGrid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 195px), 1fr));
  gap: 10px;
  min-width: 0;
}

.tg-dsh-usageKpiCard {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  padding: 12px 14px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-usageKpiHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 24px;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.tg-dsh-usageKpiLabel {
  font-size: 11px;
  line-height: 16px;
  font-weight: 550;
  color: var(--dsw-alias-label-secondary, GrayText);
}

.tg-dsh-usageKpiValue {
  font-size: 18px;
  line-height: 24px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary, CanvasText);
  overflow-wrap: anywhere;
}

.tg-dsh-usageKpiSub {
  margin: 0;
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, GrayText);
  overflow-wrap: anywhere;
}

.tg-dsh-heatmapCard {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.tg-dsh-heatmapScroll {
  width: 100%;
  max-width: 100%;
  overflow-x: auto;
  min-width: 0;
  padding: 2px 0;
}

.tg-dsh-heatmapSvg {
  display: block;
  margin-inline: auto;
  width: 100%;
  min-width: 240px;
  max-width: 540px;
  height: auto;
}

.tg-dsh-heatCell {
  fill: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
  stroke: var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  stroke-width: 1px;
  cursor: pointer;
  transition: opacity 150ms ease-out, stroke 150ms ease-out;
}

.tg-dsh-heatCell[data-level="0"] {
  fill: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-heatCell[data-level="1"] {
  fill: color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 24%,
    var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas))
  );
}

.tg-dsh-heatCell[data-level="2"] {
  fill: color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 48%,
    var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas))
  );
}

.tg-dsh-heatCell[data-level="3"] {
  fill: color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 74%,
    var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas))
  );
}

.tg-dsh-heatCell[data-level="4"] {
  fill: var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
}

.tg-dsh-heatCell:hover,
.tg-dsh-heatCell[data-selected="true"] {
  stroke: var(--dsw-alias-label-primary, CanvasText);
  stroke-width: 1.5px;
}

.tg-dsh-heatCell:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
  outline-offset: 1px;
}

.tg-dsh-heatmapFoot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 14px;
  min-width: 0;
}

.tg-dsh-heatmapSelected {
  margin: 0;
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary, CanvasText);
  overflow-wrap: anywhere;
}

.tg-dsh-heatmapLegend {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: auto;
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary, GrayText);
}

.tg-dsh-heatLegendSwatch {
  display: inline-block;
  width: 10px;
  height: 10px;
  border-radius: 2px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-heatLegendSwatch[data-level="1"] {
  background: color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 24%,
    var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas))
  );
}

.tg-dsh-heatLegendSwatch[data-level="2"] {
  background: color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 48%,
    var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas))
  );
}

.tg-dsh-heatLegendSwatch[data-level="3"] {
  background: color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 74%,
    var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas))
  );
}

.tg-dsh-heatLegendSwatch[data-level="4"] {
  background: var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
}

.tg-dsh-modelCard {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.tg-dsh-modelList {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.tg-dsh-modelRow {
  width: 100%;
  min-width: 0;
  min-height: 36px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 10px;
  text-align: left;
  font: inherit;
  color: var(--dsw-alias-label-primary, CanvasText);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
  cursor: pointer;
  transition: background-color 150ms ease-out, border-color 150ms ease-out;
}

.tg-dsh-modelRow:hover {
  background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-1, Canvas));
  border-color: var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent));
}

.tg-dsh-modelRow[data-selected="true"] {
  border-color: var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
  background: color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 8%,
    var(--dsw-alias-bg-layer-1, Canvas)
  );
}

.tg-dsh-modelRow:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
  outline-offset: 1px;
}

.tg-dsh-modelRowHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 12px;
  min-width: 0;
  width: 100%;
}

.tg-dsh-modelNameWrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  max-width: 100%;
  flex: 1 1 160px;
}

.tg-dsh-modelName {
  font-size: 12px;
  line-height: 18px;
  font-weight: 600;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  color: var(--dsw-alias-label-primary, CanvasText);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.tg-dsh-modelMeta {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 10px;
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, GrayText);
  min-width: 0;
}

.tg-dsh-modelBarTrack {
  width: 100%;
  height: 5px;
  border-radius: 999px;
  overflow: hidden;
  background: var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
}

.tg-dsh-modelBarFill {
  height: 100%;
  min-width: 2px;
  border-radius: 999px;
  background: var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
  transition: width 150ms ease-out;
}

.tg-dsh-modelEffortRow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
  min-width: 0;
}

.tg-dsh-effortChip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  padding: 1px 7px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 14%, transparent));
  border-radius: 999px;
  font-size: 10.5px;
  line-height: 15px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, GrayText);
  background: var(--dsw-alias-bg-layer-1, Canvas);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tg-dsh-reasoningCard {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.tg-dsh-rankingCard {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.tg-dsh-usageToolbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}

.tg-dsh-usageSearchWrap {
  flex: 1 1 220px;
  min-width: 0;
  display: flex;
  align-items: center;
}

.tg-dsh-usageSearchWrap > .tg-dsh-input {
  flex: 1 1 220px;
  width: auto;
}

.tg-dsh-sessionList {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.tg-dsh-sessionRow {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 14px;
  min-width: 0;
  padding: 12px 14px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent));
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1, Canvas);
  transition: border-color 150ms ease-out, background-color 150ms ease-out;
}

.tg-dsh-sessionRow:hover {
  border-color: var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 28%, transparent));
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-sessionRowMain {
  flex: 1 1 260px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.tg-dsh-sessionHead {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 8px;
  min-width: 0;
}

.tg-dsh-sessionTitle {
  margin: 0;
  flex: 1 1 160px;
  min-width: 0;
  font-size: 13px;
  line-height: 20px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, CanvasText);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tg-dsh-sessionPrompt {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary, GrayText);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}

.tg-dsh-sessionBadges {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  min-width: 0;
}

.tg-dsh-sessionBadges .tg-dsh-badge {
  display: inline-block;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tg-dsh-sessionMetrics {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, GrayText);
  min-width: 0;
}

.tg-dsh-sessionRowSide {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  justify-content: center;
  gap: 6px;
  flex: 0 0 auto;
  min-width: 0;
}

/* --- M2 Settings Usage & Price Table --- */
.tg-dsh-currencyRow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.tg-dsh-currencyInput {
  width: 108px;
  flex: none;
  text-transform: uppercase;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}

.tg-dsh-currencyPresets {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.tg-dsh-priceTableWrap {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  container-type: inline-size;
}

.tg-dsh-priceGridHeader {
  display: grid;
  grid-template-columns: minmax(120px, 1.4fr) repeat(4, minmax(64px, 1fr)) auto;
  align-items: center;
  gap: 8px;
  padding: 0 10px;
  font-size: 11px;
  line-height: 16px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary, GrayText);
  min-width: 0;
}

.tg-dsh-priceRow {
  display: grid;
  grid-template-columns: minmax(120px, 1.4fr) repeat(4, minmax(64px, 1fr)) auto;
  align-items: center;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1, Canvas);
  min-width: 0;
}

.tg-dsh-priceModelName {
  font-size: 12px;
  line-height: 18px;
  font-weight: 600;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  color: var(--dsw-alias-label-primary, CanvasText);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.tg-dsh-priceCell {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.tg-dsh-priceCellLabel {
  display: none;
  font-size: 11px;
  line-height: 15px;
  color: var(--dsw-alias-label-secondary, GrayText);
}

.tg-dsh-priceTableInput {
  font-variant-numeric: tabular-nums;
}

.tg-dsh-priceRowActions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  min-width: 0;
}

.tg-dsh-priceAddCard {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border: 1px dashed var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1, Canvas);
  min-width: 0;
}

.tg-dsh-priceAddGrid {
  display: grid;
  grid-template-columns: minmax(120px, 1.4fr) repeat(4, minmax(64px, 1fr)) auto;
  align-items: end;
  gap: 8px;
  min-width: 0;
}

.tg-dsh-priceFooter {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
  min-width: 0;
}

@container (max-width: 560px) {
  .tg-dsh-priceGridHeader {
    display: none;
  }
  .tg-dsh-priceRow,
  .tg-dsh-priceAddGrid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .tg-dsh-priceModelName,
  .tg-dsh-priceAddModelCell,
  .tg-dsh-priceRowActions {
    grid-column: 1 / -1;
  }
  .tg-dsh-priceCellLabel {
    display: block;
  }
}

/* --- M2 Right Context Tab --- */
.tg-dsh-ctxRoot {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  padding: 12px;
  color: var(--dsw-alias-label-primary, CanvasText);
}

.tg-dsh-ctxHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 8px;
  min-width: 0;
}

.tg-dsh-ctxTitle {
  margin: 0;
  font-size: 14px;
  line-height: 20px;
  font-weight: 650;
  color: var(--dsw-alias-label-primary, CanvasText);
  min-width: 0;
  overflow-wrap: anywhere;
}

.tg-dsh-ctxHeaderBadges {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 6px;
  max-width: 100%;
  min-width: 0;
}

.tg-dsh-ctxModelBadge {
  display: inline-block;
  vertical-align: middle;
  max-width: 100%;
  padding: 2px 8px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 14%, transparent));
  border-radius: 999px;
  font-size: 11px;
  line-height: 16px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  color: var(--dsw-alias-label-secondary, GrayText);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tg-dsh-ctxEffortBadge {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  padding: 2px 8px;
  border: 1px solid color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 24%,
    var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 14%, transparent))
  );
  border-radius: 999px;
  font-size: 11px;
  line-height: 16px;
  color: color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 72%,
    var(--dsw-alias-label-primary, CanvasText)
  );
  background: color-mix(
    in srgb,
    var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight)) 8%,
    var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas))
  );
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tg-dsh-ctxNextSwitch {
  margin: 0;
  padding: 6px 10px;
  border: 1px solid color-mix(
    in srgb,
    var(--dsw-alias-state-warn-primary, var(--dsw-alias-brand-primary, Highlight)) 30%,
    var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 14%, transparent))
  );
  border-radius: 8px;
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-primary, CanvasText);
  background: color-mix(
    in srgb,
    var(--dsw-alias-state-warn-primary, var(--dsw-alias-brand-primary, Highlight)) 8%,
    var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas))
  );
  overflow-wrap: anywhere;
}

.tg-dsh-ctxSection {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-ctxSectionHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}

.tg-dsh-ctxSectionTitle {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, CanvasText);
}

.tg-dsh-ctxBarTrack {
  width: 100%;
  height: 8px;
  border-radius: 999px;
  overflow: hidden;
  background: var(--dsw-alias-bg-layer-1, Canvas);
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
}

.tg-dsh-ctxBarFill {
  height: 100%;
  min-width: 2px;
  border-radius: 999px;
  background: var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
  transition: width 150ms ease-out, background-color 150ms ease-out;
}

.tg-dsh-ctxBarFill[data-level="normal"] {
  background: var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
}

.tg-dsh-ctxBarFill[data-level="warn"] {
  background: var(--dsw-alias-state-warn-primary, var(--dsw-alias-brand-primary, Highlight));
}

.tg-dsh-ctxBarFill[data-level="high"] {
  background: var(--dsw-alias-state-error-primary, var(--dsw-alias-state-warn-primary, Highlight));
}

.tg-dsh-ctxBarMeta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 10px;
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, GrayText);
  min-width: 0;
}

.tg-dsh-ctxStackBar {
  display: flex;
  width: 100%;
  height: 8px;
  border-radius: 999px;
  overflow: hidden;
  gap: 1px;
  background: var(--dsw-alias-bg-layer-1, Canvas);
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
}

.tg-dsh-ctxStackSeg {
  height: 100%;
  min-width: 2px;
  transition: width 150ms ease-out;
}

.tg-dsh-ctxStackSeg[data-kind="system"],
.tg-dsh-ctxLegendDot[data-kind="system"] {
  background: var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
}

.tg-dsh-ctxStackSeg[data-kind="tools"],
.tg-dsh-ctxLegendDot[data-kind="tools"] {
  background: var(--dsw-alias-state-warn-primary, color-mix(in srgb, var(--dsw-alias-brand-primary, Highlight) 55%, var(--dsw-alias-label-primary, CanvasText)));
}

.tg-dsh-ctxStackSeg[data-kind="messages"],
.tg-dsh-ctxLegendDot[data-kind="messages"] {
  background: var(--dsw-alias-state-success-primary, color-mix(in srgb, var(--dsw-alias-brand-primary, Highlight) 35%, var(--dsw-alias-label-secondary, GrayText)));
}

.tg-dsh-ctxLegend {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.tg-dsh-ctxLegendItem {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, GrayText);
  min-width: 0;
}

.tg-dsh-ctxLegendDot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 2px;
  flex: none;
  margin-right: 6px;
}

.tg-dsh-ctxKvGrid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 116px), 1fr));
  gap: 6px;
  min-width: 0;
}

.tg-dsh-ctxKvCell {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  padding: 7px 9px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 10%, transparent));
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1, Canvas);
}

.tg-dsh-ctxKvLabel {
  font-size: 11px;
  line-height: 15px;
  color: var(--dsw-alias-label-secondary, GrayText);
  overflow-wrap: anywhere;
}

.tg-dsh-ctxKvVal {
  font-size: 12px;
  line-height: 18px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary, CanvasText);
  overflow-wrap: anywhere;
}

.tg-dsh-ctxCostRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 10px;
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary, CanvasText);
  min-width: 0;
}

.tg-dsh-ctxHint {
  margin: 0;
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary, GrayText);
  overflow-wrap: anywhere;
}

.tg-dsh-ctxTurnsList {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.tg-dsh-ctxTurnItem {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 10px;
  padding: 6px 8px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 10%, transparent));
  border-radius: 8px;
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, GrayText);
  background: var(--dsw-alias-bg-layer-1, Canvas);
  min-width: 0;
}

.tg-dsh-ctxEmpty {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  padding: 14px 12px;
  border: 1px dashed var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-ctxTabTitle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  font-size: 12px;
  line-height: 18px;
}

/* --- M2 Turn Tail Inline Bar --- */
.tg-dsh-turnTail {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 8px;
  min-width: 0;
  max-width: 100%;
  margin-top: 4px;
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, GrayText);
}

.tg-dsh-turnTailItem {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  white-space: nowrap;
}

.tg-dsh-turnTailDot {
  width: 3px;
  height: 3px;
  border-radius: 50%;
  flex: none;
  background: var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 35%, transparent));
}

.tg-dsh-turnTailBadge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 999px;
  font-size: 11px;
  line-height: 15px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, GrayText);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

@media (pointer: coarse) {
  .tg-dsh-pluginOpen,
  .tg-dsh-button,
  .tg-dsh-tab,
  .tg-dsh-rangeBtn,
  .tg-dsh-modelRow,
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

/* Wave 2 (M3): Balance Card, SearchTab, Composer Quick Memory Overlay & Session Memory Section */
.tg-dsh-balanceCard {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  padding: 12px 14px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent));
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-balanceHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 12px;
  min-width: 0;
}

.tg-dsh-balanceWallets {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 10px;
  min-width: 0;
}

.tg-dsh-balanceWallet {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1, Canvas);
}

.tg-dsh-balanceWallet[data-low="true"] {
  border-color: color-mix(
    in srgb,
    var(--dsw-alias-state-warn-primary, currentColor) 45%,
    var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent))
  );
}

.tg-dsh-balanceWalletHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.tg-dsh-balanceCurrency {
  font-size: 11px;
  line-height: 16px;
  font-weight: 650;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  color: var(--dsw-alias-label-secondary, GrayText);
}

.tg-dsh-balanceTotalRow {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.tg-dsh-balanceTotal {
  font-size: 18px;
  line-height: 24px;
  font-weight: 700;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary, CanvasText);
}

.tg-dsh-balanceMeta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 12px;
  font-size: 11px;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, GrayText);
}

.tg-dsh-balanceAlert {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  line-height: 16px;
  font-weight: 600;
  color: var(--dsw-alias-state-warn-label, color-mix(in srgb, var(--dsw-alias-state-warn-primary, CanvasText) 62%, var(--dsw-alias-label-primary, CanvasText)));
  background: color-mix(
    in srgb,
    var(--dsw-alias-state-warn-primary, currentColor) 14%,
    var(--dsw-alias-bg-layer-1, Canvas)
  );
}

.tg-dsh-balanceUnavailable {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary, GrayText);
}

.tg-dsh-searchTab {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}

.tg-dsh-searchForm {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.tg-dsh-searchForm .tg-dsh-input {
  flex: 1 1 220px;
  min-width: 0;
}

.tg-dsh-searchResultsMeta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 12px;
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, GrayText);
}

.tg-dsh-searchList {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.tg-dsh-searchItem {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: 12px 14px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent));
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1, Canvas);
}

.tg-dsh-searchSnippet {
  margin: 0;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
  font-size: 12px;
  line-height: 18px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--dsw-alias-label-primary, CanvasText);
}

.tg-dsh-searchFooter {
  display: flex;
  justify-content: center;
  padding-top: 4px;
}

.tg-dsh-composerWrap {
  position: relative;
  display: inline-flex;
  align-items: center;
}

.tg-dsh-composerBtn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 28px;
  padding: 0 10px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 18%, transparent));
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1, Canvas);
  color: var(--dsw-alias-label-primary, CanvasText);
  font-size: 12px;
  line-height: 18px;
  font-weight: 550;
  cursor: pointer;
  transition: background-color 150ms ease, border-color 150ms ease;
}

.tg-dsh-composerBtn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2, Canvas));
}

.tg-dsh-composerOverlay {
  position: fixed;
  z-index: 1200;
  width: min(360px, calc(100vw - 24px));
  max-height: min(380px, calc(100vh - 32px));
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 22%, transparent));
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1, Canvas);
  color: var(--dsw-alias-label-primary, CanvasText);
  box-shadow: 0 10px 28px color-mix(in srgb, var(--dsw-alias-label-primary, CanvasText) 16%, transparent);
  overflow: hidden;
}

.tg-dsh-composerHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.tg-dsh-composerSearchRow {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.tg-dsh-composerSearchRow .tg-dsh-input {
  flex: 1 1 auto;
  min-width: 0;
}

.tg-dsh-composerBody {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.tg-dsh-composerList {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.tg-dsh-composerItem {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-sessionMemory {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.tg-dsh-sessionMemoryToolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.tg-dsh-sessionMemorySearchWrap {
  flex: 1 1 auto;
  min-width: 0;
}

.tg-dsh-sessionMemorySearchWrap .tg-dsh-input {
  width: 100%;
  box-sizing: border-box;
}

.tg-dsh-sessionMemoryList {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.tg-dsh-sessionMemoryItem {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1, Canvas);
}

.tg-dsh-sessionMemoryHead {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 4px;
  min-width: 0;
}

.tg-dsh-sessionMemoryTitleBtn {
  flex: 1 1 auto;
  min-width: 0;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  text-align: left;
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, CanvasText);
  cursor: pointer;
  overflow-wrap: anywhere;
}

.tg-dsh-sessionMemoryTitleBtn:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, var(--dsw-alias-state-business-primary, Highlight));
  outline-offset: 2px;
}

.tg-dsh-sessionMemoryBody {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  padding-top: 6px;
  border-top: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  font-size: 12px;
  line-height: 18px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--dsw-alias-label-secondary, GrayText);
}

/* --- M4 Dev Servers Tab --- */
.tg-dsh-statusPill[data-tone="warn"] {
  border-color: color-mix(
    in srgb,
    var(--dsw-alias-state-warn-primary, var(--dsw-alias-label-secondary, GrayText)) 38%,
    var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent))
  );
  color: color-mix(
    in srgb,
    var(--dsw-alias-state-warn-primary, var(--dsw-alias-label-secondary, GrayText)) 76%,
    var(--dsw-alias-label-primary, CanvasText)
  );
  background: color-mix(
    in srgb,
    var(--dsw-alias-state-warn-primary, var(--dsw-alias-label-secondary, GrayText)) 12%,
    var(--dsw-alias-bg-layer-1, Canvas)
  );
}

.tg-dsh-statusPill[data-tone="warn"] .tg-dsh-statusDot {
  background: var(--dsw-alias-state-warn-primary, var(--dsw-alias-label-secondary, GrayText));
}

.tg-dsh-statusPill[data-tone="stopped"] {
  border-color: var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  color: var(--dsw-alias-label-secondary, GrayText);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-devTab,
.tg-dsh-devTab *,
.tg-dsh-devTab *::before,
.tg-dsh-devTab *::after {
  box-sizing: border-box;
}

.tg-dsh-devTab {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}

.tg-dsh-devList {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.tg-dsh-devItem {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  padding: 14px 16px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-devCommand {
  margin: 0;
  padding: 6px 10px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-1, Canvas);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary, CanvasText);
  overflow-wrap: anywhere;
  word-break: break-word;
}

.tg-dsh-devMeta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
  min-width: 0;
  font-size: 12px;
  line-height: 18px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-secondary, GrayText);
  overflow-wrap: anywhere;
}

.tg-dsh-devDetectedCard {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  padding: 14px 16px;
  border: 1px dashed var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1, Canvas));
}

.tg-dsh-devDetectedList {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.tg-dsh-devDetectedItem {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 8px;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1, Canvas);
}

.tg-dsh-devDetectedItem > .tg-dsh-memItemHead {
  flex: 1 1 100%;
  width: 100%;
}

.tg-dsh-devLogsDrawer {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 20%, transparent));
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1, Canvas);
}

.tg-dsh-devLogsHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}

.tg-dsh-devLogsOutput {
  margin: 0;
  max-height: 260px;
  overflow: auto;
  overscroll-behavior: contain;
  padding: 8px 10px;
  border: 1px solid var(--dsw-alias-border-l1, color-mix(in srgb, currentColor 12%, transparent));
  border-radius: 8px;
  background: var(--dsw-alias-bg-base, var(--dsw-alias-bg-layer-2, Canvas));
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  line-height: 17px;
  font-variant-numeric: tabular-nums;
  color: var(--dsw-alias-label-primary, CanvasText);
}

.tg-dsh-devLogLine {
  display: block;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: break-word;
}

@media (prefers-reduced-motion: reduce) {
  .tg-dsh-spinner {
    animation: none;
  }
  .tg-dsh-button,
  .tg-dsh-composerBtn,
  .tg-dsh-tab,
  .tg-dsh-pluginOpen,
  .tg-dsh-switchTrack,
  .tg-dsh-switchThumb,
  .tg-dsh-radioOption,
  .tg-dsh-rangeBtn,
  .tg-dsh-heatCell,
  .tg-dsh-modelRow,
  .tg-dsh-modelBarFill,
  .tg-dsh-sessionRow,
  .tg-dsh-ctxBarFill,
  .tg-dsh-ctxStackSeg {
    transition: none;
  }
}
`;

let activeMountCount = 0;

/**
 * 向 document.head 注入天工样式（引用计数，重复挂载不泄露）。
 * @returns {() => void}
 */
export function installTiangongStyles(onChange) {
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

  // Only report ownership of this plugin's style node. Never expose a DOM handle.
  const report = () => {
    try { onChange?.({mounts:activeMountCount,connected:styleEl.isConnected===true}); } catch {}
  };
  report();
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
    report();
  };
}
