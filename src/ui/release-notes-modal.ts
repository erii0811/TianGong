/**
 * 龙骑士（Dragon Rider）原生无障碍发版说明弹窗
 * - 全程纯 DOM API（createElement / textContent），零 HTML 注入点，零 emoji
 * - 原生 <dialog> + showModal()，并在轻量测试 DOM 环境中平滑降级为 open 属性切换
 * - 完整支持 whats-new 与 history 双模式、四态（加载/空/错误重试/正常）及焦点安全归还
 */

export interface PendingReleaseNotes {
  fromVersion?: string;
  toVersion: string;
  updatedAt?: number | string;
  source?: 'auto' | 'manual' | 'external' | string;
  releaseUrl?: string;
  notes?: string;
  sidecarNotice?: string;
  needsManualRefresh?: boolean;
}

export interface ReleaseNotesSection {
  title: string;
  items: string[];
}

export interface ReleaseNotesEntry {
  version: string;
  date?: string;
  summary?: string;
  body?: string;
  sections?: ReleaseNotesSection[];
  releaseUrl?: string;
  isPreview?: boolean;
}

export interface ReleaseNotesPayload {
  ok?: boolean;
  currentVersion: string;
  pendingReleaseNotes: PendingReleaseNotes | null;
  entries: ReleaseNotesEntry[];
  highlightVersions: string[];
  releaseUrl: string;
}

export interface OpenReleaseNotesOptions {
  mode?: 'whats-new' | 'history';
  pending?: PendingReleaseNotes | null;
  initialVersion?: string;
  previewEntry?: ReleaseNotesEntry | null;
  triggerEl?: HTMLElement | null;
  limit?: number;
}

export interface ReleaseNotesModalOptions {
  mountRoot: ShadowRoot | HTMLElement;
  documentRef?: Document;
  fetchReleaseNotes: (limit?: number) => Promise<ReleaseNotesPayload>;
  onAcknowledge?: (version: string) => Promise<void> | void;
}

export interface ReleaseNotesModalController {
  open(opts?: OpenReleaseNotesOptions): Promise<void>;
  close(opts?: { skipAck?: boolean; skipFocusReturn?: boolean }): void;
  isOpen(): boolean;
  getMode(): 'whats-new' | 'history' | null;
  getDialogElement(): HTMLDialogElement | null;
  unmount(): void;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const SUMMARY_KEY = '__upgrade_summary__';

function clearChildren(el: any): void {
  if (!el) return;
  if (el.firstChild && typeof el.removeChild === 'function') {
    while (el.firstChild) {
      el.removeChild(el.firstChild);
    }
    return;
  }
  if (typeof el.replaceChildren === 'function') {
    el.replaceChildren();
    return;
  }
  if (Array.isArray(el.children)) {
    el.children.length = 0;
  }
}

function appendText(doc: Document, parent: any, text: string): void {
  if (!text) return;
  if (typeof doc.createTextNode === 'function') {
    parent.appendChild(doc.createTextNode(text));
    return;
  }
  const span = doc.createElement('span');
  span.textContent = text;
  parent.appendChild(span);
}

function appendInlineMarkdown(doc: Document, parent: Element, rawText: string): void {
  const text = String(rawText || '');
  const tokenRe = /`([^`]+)`|\*\*([^*]+)\*\*/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      appendText(doc, parent, text.slice(lastIdx, match.index));
    }
    if (match[1] !== undefined) {
      const code = doc.createElement('code');
      code.className = 'dr-rn-code';
      code.textContent = match[1];
      parent.appendChild(code);
    } else if (match[2] !== undefined) {
      const strong = doc.createElement('strong');
      strong.textContent = match[2];
      parent.appendChild(strong);
    }
    lastIdx = match.index + match[0].length;
  }
  if (lastIdx < text.length) {
    appendText(doc, parent, text.slice(lastIdx));
  }
}

function renderMarkdownBlocks(doc: Document, container: Element, rawBody: string): void {
  const normalized = String(rawBody || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return;

  const lines = normalized.split('\n');
  const listStack: Array<{ indent: number; ul: HTMLUListElement }> = [];
  let inFence = false;
  let fenceLines: string[] = [];

  const closeLists = () => {
    listStack.length = 0;
  };

  const appendCodeBlock = (codeLines: string[]) => {
    const pre = doc.createElement('pre');
    pre.className = 'dr-rn-pre';
    const code = doc.createElement('code');
    code.textContent = codeLines.join('\n');
    pre.appendChild(code);
    container.appendChild(pre);
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      if (!inFence) {
        closeLists();
        inFence = true;
        fenceLines = [];
      } else {
        inFence = false;
        appendCodeBlock(fenceLines);
        fenceLines = [];
      }
      continue;
    }

    if (inFence) {
      fenceLines.push(rawLine);
      continue;
    }

    if (!trimmed) {
      closeLists();
      continue;
    }

    const h4Match = trimmed.match(/^####\s+(.+)$/);
    if (h4Match) {
      closeLists();
      const h4 = doc.createElement('h4');
      h4.className = 'dr-rn-h4';
      appendInlineMarkdown(doc, h4, h4Match[1].trim());
      container.appendChild(h4);
      continue;
    }

    const h3Match = trimmed.match(/^#{2,3}\s+(.+)$/);
    if (h3Match) {
      closeLists();
      const h3 = doc.createElement('h3');
      h3.className = 'dr-rn-h3';
      appendInlineMarkdown(doc, h3, h3Match[1].trim());
      container.appendChild(h3);
      continue;
    }

    const quoteMatch = trimmed.match(/^>\s*(.+)$/);
    if (quoteMatch) {
      closeLists();
      const quote = doc.createElement('blockquote');
      quote.className = 'dr-rn-quote';
      appendInlineMarkdown(doc, quote, quoteMatch[1].trim());
      container.appendChild(quote);
      continue;
    }

    const listMatch = rawLine.match(/^(\s*)[-*]\s+(.+)$/);
    if (listMatch) {
      const indent = listMatch[1].replace(/\t/g, '  ').length;
      const itemText = listMatch[2].trim();
      while (listStack.length > 0 && indent < listStack[listStack.length - 1].indent) {
        listStack.pop();
      }
      if (listStack.length === 0) {
        const ul = doc.createElement('ul');
        ul.className = 'dr-rn-list';
        container.appendChild(ul);
        listStack.push({ indent, ul });
      } else if (indent > listStack[listStack.length - 1].indent) {
        const parentUl: any = listStack[listStack.length - 1].ul;
        const lastLi =
          parentUl.lastElementChild ||
          (Array.isArray(parentUl.children) && parentUl.children.length > 0
            ? parentUl.children[parentUl.children.length - 1]
            : null);
        const nestedUl = doc.createElement('ul');
        nestedUl.className = 'dr-rn-list';
        if (lastLi && typeof lastLi.appendChild === 'function') {
          lastLi.appendChild(nestedUl);
        } else {
          parentUl.appendChild(nestedUl);
        }
        listStack.push({ indent, ul: nestedUl });
      }
      const li = doc.createElement('li');
      li.className = 'dr-rn-li';
      appendInlineMarkdown(doc, li, itemText);
      listStack[listStack.length - 1].ul.appendChild(li);
      continue;
    }

    closeLists();
    const p = doc.createElement('p');
    p.className = 'dr-rn-p';
    appendInlineMarkdown(doc, p, trimmed);
    container.appendChild(p);
  }

  if (inFence && fenceLines.length > 0) {
    appendCodeBlock(fenceLines);
  }
}

function normalizeSafeHttpsUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1f\x7f\s]/.test(trimmed)) return '';
  if (typeof URL === 'function') {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password) {
        return '';
      }
      return trimmed;
    } catch {
      return '';
    }
  }
  return /^https:\/\/[^/?#@\s]+(?:[/?#][^\s]*)?$/i.test(trimmed) ? trimmed : '';
}

function createCloseIcon(doc: Document): Node {
  if (typeof doc.createElementNS === 'function') {
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '14');
    svg.setAttribute('height', '14');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');
    const path = doc.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', 'M4 4l8 8M12 4l-8 8');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.6');
    path.setAttribute('stroke-linecap', 'round');
    svg.appendChild(path);
    return svg;
  }
  const span = doc.createElement('span');
  span.setAttribute('aria-hidden', 'true');
  span.textContent = 'x';
  return span;
}

export function getDeepActiveElement(mountRoot: any, doc: any): HTMLElement | null {
  let active: any = null;
  if (mountRoot && mountRoot.activeElement) {
    active = mountRoot.activeElement;
  } else if (doc && doc.activeElement) {
    active = doc.activeElement;
  }
  let hops = 0;
  while (active && active.shadowRoot && active.shadowRoot.activeElement && hops < 8) {
    active = active.shadowRoot.activeElement;
    hops += 1;
  }
  return active || null;
}

export function isEditableFocused(mountRoot: any, doc: any): boolean {
  const active: any = getDeepActiveElement(mountRoot, doc);
  if (!active) return false;
  const tag = String(active.tagName || active.nodeName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (active.isContentEditable === true) return true;
  if (typeof active.getAttribute === 'function') {
    const ce = String(active.getAttribute('contenteditable') || '').toLowerCase();
    if (ce === '' && typeof active.hasAttribute === 'function' && active.hasAttribute('contenteditable')) return true;
    if (ce === 'true' || ce === 'plaintext-only') return true;
  }
  if (typeof active.closest === 'function') {
    try {
      if (active.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) {
        return true;
      }
    } catch {
      // 忽略轻量模拟 DOM 的选择器差异
    }
  }
  return false;
}

function isTargetConnected(el: any, mountRoot: any, doc: any): boolean {
  if (!el || typeof el.focus !== 'function') return false;
  if (el.isConnected === false) return false;
  const hasRootContains = Boolean(mountRoot && typeof mountRoot.contains === 'function');
  const hasDocContains = Boolean(doc && typeof doc.contains === 'function');
  if (hasRootContains || hasDocContains) {
    const inRoot = hasRootContains ? Boolean(mountRoot.contains(el)) : false;
    const inDoc = hasDocContains ? Boolean(doc.contains(el)) : false;
    if (!inRoot && !inDoc) return false;
  }
  return true;
}

function tryFocus(el: any): void {
  if (!el || typeof el.focus !== 'function') return;
  try {
    el.focus();
  } catch {
    // 忽略模拟 DOM 环境聚焦异常
  }
}

export function createReleaseNotesModal(options: ReleaseNotesModalOptions): ReleaseNotesModalController {
  const doc = options.documentRef || (typeof document !== 'undefined' ? document : null);
  const mountRoot: any = options.mountRoot;

  let unmounted = false;
  let dialogEl: HTMLDialogElement | null = null;
  let badgePrimaryEl: HTMLElement | null = null;
  let badgeVersionEl: HTMLElement | null = null;
  let titleEl: HTMLElement | null = null;
  let closeBtnEl: HTMLButtonElement | null = null;
  let noticeEl: HTMLElement | null = null;
  let loadingEl: HTMLElement | null = null;
  let errorEl: HTMLElement | null = null;
  let errorTextEl: HTMLElement | null = null;
  let retryBtnEl: HTMLButtonElement | null = null;
  let emptyEl: HTMLElement | null = null;
  let bodyEl: HTMLElement | null = null;
  let sidebarEl: HTMLElement | null = null;
  let contentEl: HTMLElement | null = null;
  let footMetaEl: HTMLElement | null = null;
  let releaseLinkEl: HTMLAnchorElement | null = null;
  let confirmBtnEl: HTMLButtonElement | null = null;

  let currentMode: 'whats-new' | 'history' | null = null;
  let activeView: 'loading' | 'error' | 'empty' | 'ready' = 'loading';
  let activePending: PendingReleaseNotes | null = null;
  let activePreviewEntry: ReleaseNotesEntry | null = null;
  let activePayload: ReleaseNotesPayload | null = null;
  let selectedKey = '';
  let lastOpenOpts: OpenReleaseNotesOptions = {};
  let loadSeq = 0;
  let loadingInFlight = false;
  let isModalOpen = false;
  let openedAtMs = 0;
  let skipAckOnNextClose = false;
  let skipFocusReturnOnNextClose = false;
  let returnFocusTarget: HTMLElement | null = null;

  function isDialogAttributeOpen(): boolean {
    if (!dialogEl) return false;
    const raw: any = dialogEl;
    if (raw.open === true) return true;
    if (typeof raw.hasAttribute === 'function') {
      return raw.hasAttribute('open');
    }
    return Object.prototype.hasOwnProperty.call(raw, 'open') && raw.open !== false;
  }

  function removeElementSafely(el: any): void {
    if (!el) return;
    if (typeof el.remove === 'function') {
      el.remove();
      return;
    }
    if (el.parentNode && typeof el.parentNode.removeChild === 'function') {
      el.parentNode.removeChild(el);
      return;
    }
    if (mountRoot && Array.isArray(mountRoot.children)) {
      const idx = mountRoot.children.indexOf(el);
      if (idx >= 0) mountRoot.children.splice(idx, 1);
    }
  }

  function setViewState(view: 'loading' | 'error' | 'empty' | 'ready'): void {
    activeView = view;
    if (loadingEl) loadingEl.hidden = view !== 'loading';
    if (errorEl) errorEl.hidden = view !== 'error';
    if (emptyEl) emptyEl.hidden = view !== 'empty';
    if (bodyEl) bodyEl.hidden = view !== 'ready';
  }

  function ensureDialogMounted(): boolean {
    if (unmounted || !doc || !mountRoot) return false;
    if (dialogEl) return true;

    const dialog = doc.createElement('dialog') as HTMLDialogElement;
    dialog.id = 'dr-rn-dialog';
    dialog.className = 'dr-rn-dialog';
    dialog.setAttribute('tabindex', '-1');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'dr-rn-title');
    dialog.setAttribute('closedby', 'closerequest');

    // Header
    const head = doc.createElement('div');
    head.className = 'dr-rn-head';

    const headMain = doc.createElement('div');
    headMain.className = 'dr-rn-head-main';

    const badgeRow = doc.createElement('div');
    badgeRow.className = 'dr-rn-badge-row';

    badgePrimaryEl = doc.createElement('span');
    badgePrimaryEl.id = 'dr-rn-badge-primary';
    badgePrimaryEl.className = 'dr-pill dr-pill-accent';
    badgeRow.appendChild(badgePrimaryEl);

    badgeVersionEl = doc.createElement('span');
    badgeVersionEl.id = 'dr-rn-badge-version';
    badgeVersionEl.className = 'dr-pill dr-pill-muted';
    badgeRow.appendChild(badgeVersionEl);
    headMain.appendChild(badgeRow);

    titleEl = doc.createElement('h2');
    titleEl.id = 'dr-rn-title';
    titleEl.className = 'dr-rn-title';
    headMain.appendChild(titleEl);
    head.appendChild(headMain);

    closeBtnEl = doc.createElement('button') as HTMLButtonElement;
    closeBtnEl.id = 'dr-rn-close';
    closeBtnEl.type = 'button';
    closeBtnEl.className = 'dr-rn-close-btn';
    closeBtnEl.setAttribute('aria-label', '关闭发版说明');
    closeBtnEl.appendChild(createCloseIcon(doc));
    closeBtnEl.addEventListener('click', () => {
      close();
    });
    head.appendChild(closeBtnEl);
    dialog.appendChild(head);

    // Optional notice bar
    noticeEl = doc.createElement('div');
    noticeEl.id = 'dr-rn-notice';
    noticeEl.className = 'dr-rn-notice';
    noticeEl.setAttribute('role', 'status');
    noticeEl.hidden = true;
    dialog.appendChild(noticeEl);

    // State: Loading
    loadingEl = doc.createElement('div');
    loadingEl.id = 'dr-rn-loading';
    loadingEl.className = 'dr-rn-state';
    loadingEl.setAttribute('role', 'status');
    loadingEl.hidden = true;
    const spinner = doc.createElement('span');
    spinner.className = 'dr-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    const loadingText = doc.createElement('span');
    loadingText.textContent = '正在加载龙骑士更新日志...';
    loadingEl.appendChild(spinner);
    loadingEl.appendChild(loadingText);
    dialog.appendChild(loadingEl);

    // State: Error + Retry
    errorEl = doc.createElement('div');
    errorEl.id = 'dr-rn-error';
    errorEl.className = 'dr-rn-state dr-rn-state-error';
    errorEl.setAttribute('role', 'alert');
    errorEl.hidden = true;
    errorTextEl = doc.createElement('span');
    errorTextEl.id = 'dr-rn-error-text';
    errorTextEl.className = 'dr-rn-error-text';
    errorTextEl.textContent = '加载更新日志失败。';
    retryBtnEl = doc.createElement('button') as HTMLButtonElement;
    retryBtnEl.id = 'dr-rn-retry';
    retryBtnEl.type = 'button';
    retryBtnEl.className = 'dr-btn dr-btn-secondary';
    retryBtnEl.textContent = '重试';
    retryBtnEl.addEventListener('click', () => {
      if (loadingInFlight) return;
      void loadNotes(lastOpenOpts);
    });
    errorEl.appendChild(errorTextEl);
    errorEl.appendChild(retryBtnEl);
    dialog.appendChild(errorEl);

    // State: Empty
    emptyEl = doc.createElement('div');
    emptyEl.id = 'dr-rn-empty';
    emptyEl.className = 'dr-rn-state';
    emptyEl.hidden = true;
    const emptyText = doc.createElement('span');
    emptyText.textContent = '暂无可展示的版本更新说明记录。';
    emptyEl.appendChild(emptyText);
    dialog.appendChild(emptyEl);

    // State: Ready (sidebar + content)
    bodyEl = doc.createElement('div');
    bodyEl.id = 'dr-rn-body';
    bodyEl.className = 'dr-rn-body';
    bodyEl.hidden = true;

    sidebarEl = doc.createElement('nav');
    sidebarEl.id = 'dr-rn-sidebar';
    sidebarEl.className = 'dr-rn-sidebar';
    sidebarEl.setAttribute('aria-label', '版本列表');
    bodyEl.appendChild(sidebarEl);

    contentEl = doc.createElement('section');
    contentEl.id = 'dr-rn-content';
    contentEl.className = 'dr-rn-content';
    contentEl.setAttribute('aria-live', 'polite');
    bodyEl.appendChild(contentEl);
    dialog.appendChild(bodyEl);

    // Footer
    const foot = doc.createElement('div');
    foot.className = 'dr-rn-foot';

    const footLeft = doc.createElement('div');
    footLeft.className = 'dr-rn-foot-left';

    footMetaEl = doc.createElement('span');
    footMetaEl.id = 'dr-rn-foot-meta';
    footMetaEl.className = 'dr-rn-foot-meta';
    footLeft.appendChild(footMetaEl);

    releaseLinkEl = doc.createElement('a') as HTMLAnchorElement;
    releaseLinkEl.id = 'dr-rn-release-link';
    releaseLinkEl.className = 'dr-rn-link';
    releaseLinkEl.setAttribute('target', '_blank');
    releaseLinkEl.setAttribute('rel', 'noopener noreferrer');
    releaseLinkEl.hidden = true;
    footLeft.appendChild(releaseLinkEl);
    foot.appendChild(footLeft);

    const footActions = doc.createElement('div');
    footActions.className = 'dr-rn-foot-actions';

    confirmBtnEl = doc.createElement('button') as HTMLButtonElement;
    confirmBtnEl.id = 'dr-rn-confirm';
    confirmBtnEl.type = 'button';
    confirmBtnEl.className = 'dr-btn dr-btn-primary';
    confirmBtnEl.textContent = '关闭';
    confirmBtnEl.addEventListener('click', () => {
      close();
    });
    footActions.appendChild(confirmBtnEl);
    foot.appendChild(footActions);
    dialog.appendChild(foot);

    // Escape & cancel & close event handling
    dialog.addEventListener('keydown', (ev: any) => {
      if (ev?.key !== 'Escape' || !isModalOpen) return;
      if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      close();
    });

    dialog.addEventListener('cancel', (ev: any) => {
      if (!isModalOpen) return;
      if (typeof ev?.preventDefault === 'function') ev.preventDefault();
      close();
    });

    dialog.addEventListener('close', () => {
      try {
        (dialog as any).returnValue = '';
      } catch {
        // 忽略只读 returnValue 的模拟环境
      }
      if (isDialogAttributeOpen() || !isModalOpen) return;
      finalizeClose();
    });

    // Backdrop click in history mode (only when pointerdown & pointerup both land outside dialog rect)
    let pressedOutside = false;
    const isOutsideDialog = (ev: any): boolean => {
      if (typeof dialog.getBoundingClientRect !== 'function') return false;
      const r = dialog.getBoundingClientRect();
      if (!r || (r.width === 0 && r.height === 0)) return false;
      return ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom;
    };
    dialog.addEventListener('pointerdown', (ev: any) => {
      if (ev?.button !== 0 || ev?.target !== dialog) {
        pressedOutside = false;
        return;
      }
      pressedOutside = isOutsideDialog(ev);
    });
    dialog.addEventListener('pointerup', (ev: any) => {
      if (
        currentMode === 'history' &&
        Date.now() - openedAtMs >= 200 &&
        pressedOutside &&
        ev?.button === 0 &&
        ev?.target === dialog &&
        isOutsideDialog(ev)
      ) {
        close();
      }
      pressedOutside = false;
    });

    mountRoot.appendChild(dialog);
    dialogEl = dialog;
    return true;
  }

  function buildEffectiveEntries(payload: ReleaseNotesPayload | null): ReleaseNotesEntry[] {
    const rawList = Array.isArray(payload?.entries) ? payload!.entries : [];
    const list: ReleaseNotesEntry[] = rawList
      .filter((item) => item && typeof item.version === 'string' && item.version.trim())
      .map((item) => ({
        version: item.version.trim(),
        date: item.date || '',
        summary: item.summary || '',
        body: item.body || '',
        sections: Array.isArray(item.sections) ? item.sections : [],
        releaseUrl: item.releaseUrl || '',
      }));

    if (
      activePreviewEntry &&
      activePreviewEntry.version &&
      !list.some((item) => item.version === activePreviewEntry!.version)
    ) {
      list.unshift({ ...activePreviewEntry, isPreview: true });
    }

    if (
      list.length === 0 &&
      activePending &&
      activePending.toVersion &&
      (Boolean(String(activePending.notes || '').trim()) ||
        Boolean(String(activePending.sidecarNotice || '').trim()))
    ) {
      list.push({
        version: activePending.toVersion,
        date: '',
        summary: '',
        body: activePending.notes || '',
        sections: [],
        releaseUrl: activePending.releaseUrl || '',
      });
    }

    return list;
  }

  function renderHeaderAndFooter(entries: ReleaseNotesEntry[]): void {
    const currentVer = activePayload?.currentVersion || activePending?.toVersion || '';
    if (currentMode === 'whats-new' && activePending) {
      const toVer = activePending.toVersion || currentVer;
      const fromVer = activePending.fromVersion || '';
      if (badgePrimaryEl) {
        badgePrimaryEl.className = 'dr-pill dr-pill-ok';
        badgePrimaryEl.textContent = activePending.source === 'auto' ? '已自动热更新' : '版本已更新';
      }
      if (badgeVersionEl) {
        badgeVersionEl.textContent = fromVer && fromVer !== toVer ? `v${fromVer} -> v${toVer}` : `v${toVer}`;
      }
      if (titleEl) {
        titleEl.textContent = `龙骑士已更新至 v${toVer}`;
      }
      if (confirmBtnEl) {
        confirmBtnEl.textContent = (activeView === 'loading' || activeView === 'error') ? '关闭' : '知道了';
      }

      const notices: string[] = [];
      if (activePending.sidecarNotice) notices.push(activePending.sidecarNotice);
      if (activePending.needsManualRefresh) {
        notices.push('面板与 Hook 已生效；如宿主状态未同步，请刷新面板或重启 Antigravity 客户端。');
      }
      if (noticeEl) {
        if (notices.length > 0) {
          noticeEl.textContent = notices.join('；');
          noticeEl.hidden = false;
        } else {
          noticeEl.textContent = '';
          noticeEl.hidden = true;
        }
      }
    } else {
      if (badgePrimaryEl) {
        badgePrimaryEl.className = 'dr-pill dr-pill-accent';
        badgePrimaryEl.textContent = '更新日志';
      }
      if (badgeVersionEl) {
        badgeVersionEl.textContent = currentVer ? `当前 v${currentVer}` : '近期版本';
      }
      if (titleEl) {
        titleEl.textContent = '龙骑士版本更新说明';
      }
      if (confirmBtnEl) {
        confirmBtnEl.textContent = '关闭';
      }
      if (noticeEl) {
        noticeEl.textContent = '';
        noticeEl.hidden = true;
      }
    }

    if (footMetaEl) {
      footMetaEl.textContent = entries.length > 0
        ? `共展示 ${entries.length} 个版本记录`
        : '龙骑士发版说明';
    }

    const rawUrl = activePayload?.releaseUrl || activePreviewEntry?.releaseUrl || activePending?.releaseUrl || '';
    const safeUrl = normalizeSafeHttpsUrl(rawUrl);
    if (releaseLinkEl) {
      if (safeUrl) {
        releaseLinkEl.setAttribute('href', safeUrl);
        releaseLinkEl.textContent = safeUrl;
        releaseLinkEl.hidden = false;
      } else {
        releaseLinkEl.removeAttribute('href');
        releaseLinkEl.textContent = '';
        releaseLinkEl.hidden = true;
      }
    }
  }

  function renderEntryArticle(entry: ReleaseNotesEntry, currentVer: string, highlightSet: Set<string>): HTMLElement {
    const article = doc!.createElement('article');
    article.className = 'dr-rn-entry';

    const head = doc!.createElement('div');
    head.className = 'dr-rn-entry-head';

    const titleWrap = doc!.createElement('div');
    titleWrap.className = 'dr-rn-entry-title-wrap';

    const verEl = doc!.createElement('h3');
    verEl.className = 'dr-rn-entry-ver';
    verEl.textContent = `v${entry.version}`;
    titleWrap.appendChild(verEl);

    if (entry.isPreview) {
      const tag = doc!.createElement('span');
      tag.className = 'dr-pill dr-pill-accent';
      tag.textContent = '可更新';
      titleWrap.appendChild(tag);
    } else if (currentMode === 'whats-new' && highlightSet.has(entry.version)) {
      const tag = doc!.createElement('span');
      tag.className = 'dr-pill dr-pill-ok';
      tag.textContent = '本次更新';
      titleWrap.appendChild(tag);
    } else if (currentVer && entry.version === currentVer) {
      const tag = doc!.createElement('span');
      tag.className = 'dr-pill dr-pill-muted';
      tag.textContent = '当前版本';
      titleWrap.appendChild(tag);
    }

    if (entry.date) {
      const dateEl = doc!.createElement('span');
      dateEl.className = 'dr-rn-entry-date';
      dateEl.textContent = entry.date;
      titleWrap.appendChild(dateEl);
    }

    head.appendChild(titleWrap);
    article.appendChild(head);

    if (entry.summary && entry.summary.trim()) {
      const summaryEl = doc!.createElement('p');
      summaryEl.className = 'dr-rn-summary';
      appendInlineMarkdown(doc!, summaryEl, entry.summary.trim());
      article.appendChild(summaryEl);
    }

    const mdWrap = doc!.createElement('div');
    mdWrap.className = 'dr-rn-markdown';

    const sections = Array.isArray(entry.sections)
      ? entry.sections.filter((sec) => sec && (sec.title || (Array.isArray(sec.items) && sec.items.length > 0)))
      : [];

    if (sections.length > 0) {
      for (const sec of sections) {
        if (sec.title) {
          const h4 = doc!.createElement('h4');
          h4.className = 'dr-rn-h4';
          appendInlineMarkdown(doc!, h4, sec.title);
          mdWrap.appendChild(h4);
        }
        if (Array.isArray(sec.items) && sec.items.length > 0) {
          const ul = doc!.createElement('ul');
          ul.className = 'dr-rn-list';
          for (const item of sec.items) {
            if (!item) continue;
            const li = doc!.createElement('li');
            li.className = 'dr-rn-li';
            appendInlineMarkdown(doc!, li, String(item));
            ul.appendChild(li);
          }
          mdWrap.appendChild(ul);
        }
      }
    } else if (entry.body && entry.body.trim()) {
      renderMarkdownBlocks(doc!, mdWrap, entry.body);
    } else if (!entry.summary) {
      const fallback = doc!.createElement('p');
      fallback.className = 'dr-rn-p dr-rn-muted';
      fallback.textContent = '该版本暂无详细变更条目。';
      mdWrap.appendChild(fallback);
    }

    article.appendChild(mdWrap);
    return article;
  }

  function renderSidebarAndContent(
    entries: ReleaseNotesEntry[],
    opts: { restoreSidebarFocus?: boolean } = {}
  ): void {
    if (!doc || !sidebarEl || !contentEl) return;
    const prevActive = getDeepActiveElement(mountRoot, doc);
    const wasFocusInSidebar = Boolean(
      prevActive &&
      ((typeof sidebarEl.contains === 'function' && sidebarEl.contains(prevActive)) ||
        (Array.isArray((sidebarEl as any).children) && (sidebarEl as any).children.includes(prevActive)))
    );
    const shouldRestoreFocus = Boolean(opts.restoreSidebarFocus || wasFocusInSidebar);

    clearChildren(sidebarEl);
    clearChildren(contentEl);

    const highlights = Array.isArray(activePayload?.highlightVersions) ? activePayload!.highlightVersions : [];
    const highlightSet = new Set(highlights);
    const currentVer = activePayload?.currentVersion || '';
    const showMultiSummary = currentMode === 'whats-new' && highlights.length > 1;
    let selectedBtn: HTMLButtonElement | null = null;

    const addNavButton = (key: string, label: string, subLabel: string, badge: string) => {
      const btn = doc.createElement('button') as HTMLButtonElement;
      btn.type = 'button';
      const isSelected = selectedKey === key;
      btn.className = isSelected ? 'dr-rn-ver-item is-selected' : 'dr-rn-ver-item';
      btn.setAttribute('data-version-key', key);
      btn.setAttribute('aria-current', isSelected ? 'true' : 'false');
      if (isSelected) selectedBtn = btn;

      const top = doc.createElement('div');
      top.className = 'dr-rn-ver-top';
      const lbl = doc.createElement('span');
      lbl.className = 'dr-rn-ver-label';
      lbl.textContent = label;
      top.appendChild(lbl);

      if (badge) {
        const tag = doc.createElement('span');
        tag.className = 'dr-rn-ver-tag';
        tag.textContent = badge;
        top.appendChild(tag);
      }
      btn.appendChild(top);

      if (subLabel) {
        const date = doc.createElement('span');
        date.className = 'dr-rn-ver-date';
        date.textContent = subLabel;
        btn.appendChild(date);
      }

      btn.addEventListener('click', () => {
        selectedKey = key;
        renderSidebarAndContent(entries, { restoreSidebarFocus: true });
      });
      sidebarEl!.appendChild(btn);
    };

    if (showMultiSummary) {
      addNavButton(SUMMARY_KEY, '本次升级汇总', `跨越 ${highlights.length} 个版本`, '本次');
    }

    for (const entry of entries) {
      const badge = entry.isPreview
        ? '新版'
        : (currentMode === 'whats-new' && highlightSet.has(entry.version)
            ? '本次'
            : (currentVer && entry.version === currentVer ? '当前' : ''));
      addNavButton(entry.version, `v${entry.version}`, entry.date || '', badge);
    }

    let toRender: ReleaseNotesEntry[] = [];
    if (selectedKey === SUMMARY_KEY && highlights.length > 0) {
      toRender = entries.filter((item) => highlightSet.has(item.version));
    } else if (selectedKey) {
      const hit = entries.find((item) => item.version === selectedKey);
      if (hit) toRender = [hit];
    }
    if (toRender.length === 0 && entries.length > 0) {
      toRender = [entries[0]];
    }

    for (const entry of toRender) {
      contentEl.appendChild(renderEntryArticle(entry, currentVer, highlightSet));
    }
    try {
      contentEl.scrollTop = 0;
    } catch {
      // 忽略只读 scrollTop
    }

    if (shouldRestoreFocus) {
      tryFocus(selectedBtn || dialogEl);
    }
  }

  function showDialogElement(opts?: { refocusDialog?: boolean }): void {
    if (!dialogEl) return;
    dialogEl.setAttribute('closedby', 'closerequest');
    const wasOpen = isModalOpen || isDialogAttributeOpen();
    if (!wasOpen) {
      openedAtMs = Date.now();
      if (typeof dialogEl.showModal === 'function') {
        try {
          dialogEl.showModal();
        } catch {
          dialogEl.setAttribute('open', '');
          try {
            (dialogEl as any).open = true;
          } catch {
            // 忽略只读 open 属性
          }
        }
      } else {
        dialogEl.setAttribute('open', '');
        try {
          (dialogEl as any).open = true;
        } catch {
          // 忽略只读 open 属性
        }
      }
    }
    isModalOpen = true;

    if (!wasOpen) {
      // whats-new 自动弹出时强制聚焦 <dialog> 容器，避免用户敲回车误确认并永久标已读
      const focusTarget = currentMode === 'whats-new' ? dialogEl : (confirmBtnEl || dialogEl);
      tryFocus(focusTarget);
    } else if (opts?.refocusDialog && dialogEl) {
      tryFocus(dialogEl);
    }
  }

  function finalizeClose(): void {
    if (!isModalOpen) return;
    const mode = currentMode;
    const viewAtClose = activeView;
    const ackVersion =
      activePending?.toVersion ||
      activePayload?.pendingReleaseNotes?.toVersion ||
      activePayload?.currentVersion ||
      '';
    const skipAck = skipAckOnNextClose;
    const skipFocus = skipFocusReturnOnNextClose;
    const prevTrigger = returnFocusTarget;

    skipAckOnNextClose = false;
    skipFocusReturnOnNextClose = false;
    returnFocusTarget = null;
    loadSeq += 1;
    loadingInFlight = false;
    isModalOpen = false;
    currentMode = null;
    activePayload = null;
    selectedKey = '';

    if (
      !skipAck &&
      mode === 'whats-new' &&
      viewAtClose !== 'loading' &&
      viewAtClose !== 'error' &&
      ackVersion &&
      typeof options.onAcknowledge === 'function'
    ) {
      activePending = null;
      void Promise.resolve(options.onAcknowledge(ackVersion)).catch(() => {});
    }

    if (!skipFocus && !unmounted && isTargetConnected(prevTrigger, mountRoot, doc)) {
      tryFocus(prevTrigger);
    }
  }

  function close(opts: { skipAck?: boolean; skipFocusReturn?: boolean } = {}): void {
    if (!dialogEl) return;
    if (!isModalOpen && !isDialogAttributeOpen()) return;
    skipAckOnNextClose = Boolean(opts.skipAck);
    skipFocusReturnOnNextClose = Boolean(opts.skipFocusReturn);

    if (typeof dialogEl.close === 'function' && (dialogEl as any).open) {
      try {
        dialogEl.close();
      } catch {
        dialogEl.removeAttribute('open');
      }
      if (isModalOpen) {
        finalizeClose();
      }
      return;
    }

    dialogEl.removeAttribute('open');
    try {
      (dialogEl as any).open = false;
    } catch {
      // 忽略只读 open 属性
    }
    finalizeClose();
  }

  async function loadNotes(
    opts: OpenReleaseNotesOptions,
    loadOpts?: { refocusDialog?: boolean }
  ): Promise<void> {
    if (unmounted) return;
    const seq = ++loadSeq;
    loadingInFlight = true;
    const activeBeforeLoad = getDeepActiveElement(mountRoot, doc);
    const focusInsideError = Boolean(
      activeBeforeLoad &&
      (activeBeforeLoad === retryBtnEl ||
        activeBeforeLoad === errorEl ||
        (typeof (errorEl as any)?.contains === 'function' && (errorEl as any).contains(activeBeforeLoad)))
    );
    if (focusInsideError && dialogEl) {
      tryFocus(dialogEl);
    }
    if (retryBtnEl) {
      retryBtnEl.disabled = true;
      retryBtnEl.setAttribute('aria-busy', 'true');
    }
    setViewState('loading');
    renderHeaderAndFooter([]);
    showDialogElement(loadOpts);

    try {
      const payload = await options.fetchReleaseNotes(opts.limit || 12);
      if (unmounted || seq !== loadSeq) return;
      activePayload = payload || {
        currentVersion: activePending?.toVersion || '',
        pendingReleaseNotes: activePending,
        entries: [],
        highlightVersions: [],
        releaseUrl: '',
      };
      if (currentMode === 'whats-new' && !activePending && activePayload.pendingReleaseNotes) {
        activePending = activePayload.pendingReleaseNotes;
      }

      const entries = buildEffectiveEntries(activePayload);
      const highlights = Array.isArray(activePayload.highlightVersions) ? activePayload.highlightVersions : [];

      if (opts.initialVersion && entries.some((e) => e.version === opts.initialVersion)) {
        selectedKey = opts.initialVersion;
      } else if (activePreviewEntry?.version && entries.some((e) => e.version === activePreviewEntry!.version)) {
        selectedKey = activePreviewEntry.version;
      } else if (currentMode === 'whats-new' && highlights.length > 1) {
        selectedKey = SUMMARY_KEY;
      } else if (
        currentMode === 'whats-new' &&
        activePending?.toVersion &&
        entries.some((e) => e.version === activePending!.toVersion)
      ) {
        selectedKey = activePending.toVersion;
      } else if (activePayload.currentVersion && entries.some((e) => e.version === activePayload!.currentVersion)) {
        selectedKey = activePayload.currentVersion;
      } else {
        selectedKey = entries[0]?.version || '';
      }

      if (entries.length === 0) {
        setViewState('empty');
        renderHeaderAndFooter(entries);
      } else {
        setViewState('ready');
        renderHeaderAndFooter(entries);
        renderSidebarAndContent(entries);
      }
    } catch (err: any) {
      if (unmounted || seq !== loadSeq) return;
      // 若处于 whats-new 且 pending 自带非空白更新说明，降级展示说明内容；否则进入错误态供重试
      if (currentMode === 'whats-new' && Boolean(String(activePending?.notes || '').trim())) {
        activePayload = {
          currentVersion: activePending.toVersion || '',
          pendingReleaseNotes: activePending,
          entries: [
            {
              version: activePending.toVersion || '',
              date: '',
              summary: '',
              body: activePending.notes,
              sections: [],
              releaseUrl: activePending.releaseUrl || '',
            },
          ],
          highlightVersions: activePending.toVersion ? [activePending.toVersion] : [],
          releaseUrl: activePending.releaseUrl || '',
        };
        selectedKey = activePending.toVersion || '';
        const entries = buildEffectiveEntries(activePayload);
        setViewState('ready');
        renderHeaderAndFooter(entries);
        renderSidebarAndContent(entries);
      } else {
        if (errorTextEl) {
          errorTextEl.textContent = `加载更新日志失败：${err?.message || '请稍后重试'}`;
        }
        setViewState('error');
        renderHeaderAndFooter([]);
      }
    } finally {
      if (!unmounted && seq === loadSeq) {
        loadingInFlight = false;
        if (retryBtnEl) {
          retryBtnEl.disabled = false;
          retryBtnEl.removeAttribute('aria-busy');
        }
        if (isModalOpen && focusInsideError) {
          const curActive = getDeepActiveElement(mountRoot, doc);
          if (!curActive || curActive === dialogEl || curActive === (doc as any)?.body) {
            if (activeView === 'error' && retryBtnEl) {
              tryFocus(retryBtnEl);
            } else if (activeView === 'ready' || activeView === 'empty') {
              tryFocus(currentMode === 'whats-new' ? dialogEl : (confirmBtnEl || dialogEl));
            }
          }
        }
      }
    }
  }

  async function open(opts: OpenReleaseNotesOptions = {}): Promise<void> {
    if (unmounted) return;
    if (!ensureDialogMounted()) return;

    const mode = opts.mode || (opts.pending ? 'whats-new' : 'history');
    const prevMode = currentMode;
    const wasAlreadyOpen = isModalOpen;
    if (!isModalOpen) {
      returnFocusTarget = opts.triggerEl || getDeepActiveElement(mountRoot, doc);
    } else if (opts.triggerEl) {
      returnFocusTarget = opts.triggerEl;
    }

    currentMode = mode;
    lastOpenOpts = { ...opts, mode };
    activePayload = null;
    selectedKey = '';
    activePreviewEntry = opts.previewEntry || null;
    if (opts.pending !== undefined) {
      activePending = opts.pending || null;
    } else if (mode === 'history') {
      activePending = null;
    }

    await loadNotes(lastOpenOpts, {
      refocusDialog: wasAlreadyOpen && prevMode !== 'whats-new' && mode === 'whats-new',
    });
  }

  function unmount(): void {
    if (unmounted) return;
    unmounted = true;
    loadSeq += 1;
    loadingInFlight = false;
    close({ skipAck: true, skipFocusReturn: true });
    removeElementSafely(dialogEl);
    activePayload = null;
    selectedKey = '';
    activePending = null;
    activePreviewEntry = null;
    dialogEl = null;
    badgePrimaryEl = null;
    badgeVersionEl = null;
    titleEl = null;
    closeBtnEl = null;
    noticeEl = null;
    loadingEl = null;
    errorEl = null;
    errorTextEl = null;
    retryBtnEl = null;
    emptyEl = null;
    bodyEl = null;
    sidebarEl = null;
    contentEl = null;
    footMetaEl = null;
    releaseLinkEl = null;
    confirmBtnEl = null;
    returnFocusTarget = null;
  }

  return {
    open,
    close,
    isOpen: () => isModalOpen || isDialogAttributeOpen(),
    getMode: () => currentMode,
    getDialogElement: () => dialogEl,
    unmount,
  };
}
