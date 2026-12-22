/**
 * 龙骑士（Dragon Rider）Antigravity 左侧栏与原生路由注入客户端
 * - 完全独立的全局命名空间（__dragonRiderHost / __dragonRiderReceive / __dragonRiderNative），与原版天工零冲突
 * - 零 innerHTML / outerHTML / insertAdjacentHTML，零 emoji，UTF-8 无 BOM
 * - 优先向 Antigravity TanStack Router 增量注册 `/dragon-rider` 路由；不可用时平滑回退至贴合侧栏宽度的 Shadow DOM 浮层
 */

import { mountDragonRiderPanel } from '../ui/app.ts';

(function bootstrapDragonRiderSidebar() {
  const NATIVE_KEY = '__dragonRiderNative';
  const HOST_BINDING = '__dragonRiderHost';
  const RECEIVE_KEY = '__dragonRiderReceive';
  const BOOT_KEY = '__dragonRiderBootPending';

  const PARENT_ROUTE_ID = '/manager-layout/manager-landing-layout';
  const ROUTE_ID = '/manager-layout/manager-landing-layout/dragon-rider';
  const ROUTE_PATH = '/dragon-rider';

  const ROOT_ATTR = 'data-dragon-rider-root';
  const STYLE_ATTR = 'data-dragon-rider-style';
  const TRIGGER_TESTID = 'dragon-rider-sidebar-trigger';
  const OVERLAY_TESTID = 'dragon-rider-fallback-overlay';

  const CLIENT_VERSION = typeof __DRAGON_RIDER_CLIENT_VERSION__ !== 'undefined'
    ? __DRAGON_RIDER_CLIENT_VERSION__
    : '0.4.0';
  const PANEL_TEMPLATE_AST = typeof __DRAGON_RIDER_PANEL_TEMPLATE_AST__ !== 'undefined'
    ? __DRAGON_RIDER_PANEL_TEMPLATE_AST__
    : null;
  const PANEL_STYLES_CSS = typeof __DRAGON_RIDER_PANEL_STYLES_CSS__ !== 'undefined'
    ? __DRAGON_RIDER_PANEL_STYLES_CSS__
    : '';

  if (globalThis[NATIVE_KEY] && typeof globalThis[NATIVE_KEY].dispose === 'function') {
    try {
      globalThis[NATIVE_KEY].dispose();
    } catch { /* ignore */ }
  }

  let disposed = false;
  let nextRpcSeq = 1;
  const pendingRpcs = new Map();
  const eventListeners = new Map();
  const cleanups = [];

  let navLinkEl = null;
  let styleEl = null;
  let fallbackOverlayEl = null;
  let fallbackMountCleanup = null;
  let fallbackResizeObs = null;
  let domObserver = null;
  let syncTimer = null;
  let routeInstalled = false;
  let lastRouteProbeAt = 0;
  let lastFocusedTrigger = null;

  function callHost(method, params, timeoutMs = 15000) {
    return new Promise((resolvePromise, rejectPromise) => {
      if (disposed) return rejectPromise(new Error('Dragon Rider bridge disposed'));
      const hostFn = globalThis[HOST_BINDING];
      if (typeof hostFn !== 'function') {
        return rejectPromise(new Error('Dragon Rider host binding unavailable'));
      }
      const id = `dr_${Date.now()}_${nextRpcSeq++}`;
      const timer = setTimeout(() => {
        pendingRpcs.delete(id);
        rejectPromise(new Error(`RPC timeout: ${method}`));
      }, timeoutMs);
      pendingRpcs.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
      try {
        hostFn(JSON.stringify({ id, method, params: params || {} }));
      } catch (err) {
        clearTimeout(timer);
        pendingRpcs.delete(id);
        rejectPromise(err);
      }
    });
  }

  function onEvent(eventName, handler) {
    if (!eventListeners.has(eventName)) eventListeners.set(eventName, new Set());
    const set = eventListeners.get(eventName);
    set.add(handler);
    return () => set.delete(handler);
  }

  function handleIncomingMessage(msg) {
    if (disposed || !msg || typeof msg !== 'object') return;
    if (msg.type === 'response' && msg.id && pendingRpcs.has(msg.id)) {
      const entry = pendingRpcs.get(msg.id);
      pendingRpcs.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        const err = new Error(String(msg.error || 'RPC error'));
        err.code = msg.code || 'RPC_ERROR';
        entry.reject(err);
      }
      return;
    }
    if (msg.type === 'event' && msg.event) {
      const set = eventListeners.get(msg.event);
      if (set) {
        for (const fn of set) {
          try {
            fn(msg.payload);
          } catch { /* ignore */ }
        }
      }
    }
  }

  globalThis[RECEIVE_KEY] = handleIncomingMessage;

  function createDragonIconSvg() {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 128 128');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');
    svg.classList.add('dr-nav-icon');

    const g = document.createElementNS(NS, 'g');
    g.setAttribute('stroke', 'currentColor');
    g.setAttribute('stroke-width', '9');
    g.setAttribute('stroke-linecap', 'round');
    g.setAttribute('stroke-linejoin', 'round');

    const shield = document.createElementNS(NS, 'path');
    shield.setAttribute('d', 'M28 22L48 37L64 29L80 37L100 22L106 60C106 85 88 103 64 112C40 103 22 85 22 60Z');
    const wing = document.createElementNS(NS, 'path');
    wing.setAttribute('d', 'M42 66L64 48L86 66');
    const spine = document.createElementNS(NS, 'path');
    spine.setAttribute('d', 'M64 48V88');

    g.appendChild(shield);
    g.appendChild(wing);
    g.appendChild(spine);
    svg.appendChild(g);
    return svg;
  }

  function ensureNavStyles() {
    if (styleEl && styleEl.isConnected) return;
    const existing = document.querySelector(`style[${STYLE_ATTR}="sidebar-nav"]`);
    if (existing) {
      styleEl = existing;
      return;
    }
    styleEl = document.createElement('style');
    styleEl.setAttribute(STYLE_ATTR, 'sidebar-nav');
    styleEl.textContent = [
      `.dr-nav-link { display: flex; align-items: center; gap: 8px; padding: 6px 10px; border-radius: 6px; font-size: 13px; font-weight: 500; line-height: 1.3; text-decoration: none; color: inherit; cursor: pointer; opacity: 0.85; transition: background-color 150ms ease-out, opacity 150ms ease-out; user-select: none; }`,
      `.dr-nav-link:hover { opacity: 1; background-color: rgba(128, 128, 128, 0.14); }`,
      `.dr-nav-link:focus-visible { outline: 2px solid #0f766e; outline-offset: 2px; }`,
      `.dr-nav-link[data-dr-active="true"] { opacity: 1; background-color: rgba(15, 118, 110, 0.16); color: #0f766e; }`,
      `@media (prefers-color-scheme: dark) { .dr-nav-link:focus-visible { outline-color: #2dd4bf; } .dr-nav-link[data-dr-active="true"] { background-color: rgba(45, 212, 191, 0.16); color: #2dd4bf; } }`,
      `.dr-nav-icon { flex-shrink: 0; width: 16px; height: 16px; display: block; }`,
      `.dr-nav-label { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }`,
      `.dr-nav-overlay { position: fixed; top: 0; right: 0; bottom: 0; z-index: 41; display: flex; flex-direction: column; overflow: hidden; background: var(--dr-bg, #ffffff); }`,
      `@media (prefers-color-scheme: dark) { .dr-nav-overlay { background: var(--dr-bg, #15181e); } }`,
      `@media (prefers-reduced-motion: reduce) { .dr-nav-link { transition: none; } }`,
    ].join('\n');
    (document.head || document.documentElement).appendChild(styleEl);
  }

  function findReactFiber(el) {
    if (!el || typeof el !== 'object') return null;
    for (const key of Object.keys(el)) {
      if (key.startsWith('__reactFiber$')) return el[key];
    }
    return null;
  }

  function findHostRouter() {
    const candidates = [
      document.querySelector('a[href="/customizations"]'),
      document.querySelector('[data-testid="sidebar-navigation-items"]'),
      document.getElementById('root')?.firstElementChild,
      document.body?.firstElementChild,
    ].filter(Boolean);

    for (const el of candidates) {
      let node = findReactFiber(el);
      let steps = 0;
      while (node && steps < 256) {
        if (node.tag === 10) {
          const val = node.memoizedProps?.value;
          if (val && typeof val.navigate === 'function' && typeof val.buildRouteTree === 'function' && val.routesById) {
            return val;
          }
        }
        node = node.return;
        steps += 1;
      }
    }
    return null;
  }

  function mountPanelIntoHost(hostEl) {
    return mountDragonRiderPanel(hostEl, {
      callHost,
      onEvent,
      templateAst: PANEL_TEMPLATE_AST,
      stylesCss: PANEL_STYLES_CSS,
      version: globalThis[BOOT_KEY]?.version || CLIENT_VERSION,
    });
  }

  function tryInstallNativeRoute() {
    if (routeInstalled) return true;
    const router = findHostRouter();
    const React = globalThis.React;
    const createFileRoute = globalThis.createFileRoute;
    if (!router || !React || typeof React.createElement !== 'function' || typeof createFileRoute !== 'function') {
      return false;
    }
    const parent = router.routesById?.[PARENT_ROUTE_ID];
    if (!parent) return false;

    const DragonRiderRoutePage = function DragonRiderRoutePage() {
      const hostRef = React.useRef(null);
      React.useEffect(() => {
        const el = hostRef.current;
        if (!el || disposed) return undefined;
        const syncHeight = () => {
          const rect = el.getBoundingClientRect();
          const avail = Math.max(320, Math.floor(window.innerHeight - rect.top));
          el.style.maxHeight = `${avail}px`;
        };
        syncHeight();
        window.addEventListener('resize', syncHeight);
        const unmount = mountPanelIntoHost(el);
        const release = () => {
          const index = cleanups.indexOf(release);
          if (index === -1) return;
          cleanups.splice(index, 1);
          window.removeEventListener('resize', syncHeight);
          if (typeof unmount === 'function') unmount();
          el.replaceChildren();
        };
        cleanups.push(release);
        return release;
      }, []);

      return React.createElement('div', {
        ref: hostRef,
        [ROOT_ATTR]: 'panel-page',
        style: {
          display: 'flex',
          flexDirection: 'column',
          width: '100%',
          height: '100%',
          minHeight: 0,
          overflow: 'hidden',
        },
      });
    };

    let prevTree = router.routeTree;
    try {
      const existing = router.routesById[ROUTE_ID];
      if (existing && typeof existing.update === 'function') {
        existing.update({ component: DragonRiderRoutePage });
      } else {
        if (parent.children !== undefined && !Array.isArray(parent.children)) {
          return false;
        }
        const children = Array.isArray(parent.children) ? parent.children : [];
        const byPath = children.find((r) => r?.options?.path === ROUTE_PATH);
        if (byPath && typeof byPath.update === 'function') {
          byPath.update({ component: DragonRiderRoutePage });
        } else {
          const newRoute = createFileRoute(ROUTE_PATH)({
            getParentRoute: () => parent,
            path: ROUTE_PATH,
            component: DragonRiderRoutePage,
          });
          parent.addChildren([...children, newRoute]);
        }
      }
      prevTree = router.routeTree;
      router.routeTree = null;
      router.update({ routeTree: router.options.routeTree });
      if (window.location.pathname === ROUTE_PATH && typeof router.load === 'function') {
        router.load();
      }
      routeInstalled = true;
      return true;
    } catch {
      if (router.routeTree === null && prevTree) {
        try { router.routeTree = prevTree; } catch { /* ignore */ }
      }
      return false;
    }
  }

  function computeSidebarRightPx() {
    const selectors = [
      '[role="navigation"][aria-label="Sidebar"]',
      '[data-testid="sidebar-split"] > :first-child',
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width > 40 && rect.width <= 520 && rect.height >= window.innerHeight * 0.5) {
        return Math.round(rect.right);
      }
    }
    return 240;
  }

  function closeFallbackOverlay() {
    if (typeof fallbackMountCleanup === 'function') {
      try { fallbackMountCleanup(); } catch { /* ignore */ }
      fallbackMountCleanup = null;
    }
    if (fallbackResizeObs) {
      try { fallbackResizeObs.disconnect(); } catch { /* ignore */ }
      fallbackResizeObs = null;
    }
    if (fallbackOverlayEl && fallbackOverlayEl.parentNode) {
      fallbackOverlayEl.parentNode.removeChild(fallbackOverlayEl);
    }
    fallbackOverlayEl = null;
    updateActiveNavState();
    if (lastFocusedTrigger && typeof lastFocusedTrigger.focus === 'function' && lastFocusedTrigger.isConnected) {
      try { lastFocusedTrigger.focus(); } catch { /* ignore */ }
    }
    lastFocusedTrigger = null;
  }

  function openFallbackOverlay() {
    if (fallbackOverlayEl && fallbackOverlayEl.isConnected) {
      closeFallbackOverlay();
      return;
    }
    lastFocusedTrigger = document.activeElement instanceof HTMLElement ? document.activeElement : navLinkEl;
    ensureNavStyles();
    const overlay = document.createElement('div');
    overlay.className = 'dr-nav-overlay';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-label', '龙骑士控制台');
    overlay.setAttribute(ROOT_ATTR, 'panel-overlay');
    overlay.setAttribute('data-testid', OVERLAY_TESTID);
    overlay.style.left = `${computeSidebarRightPx()}px`;
    (document.body || document.documentElement).appendChild(overlay);
    fallbackOverlayEl = overlay;

    const updateLeft = () => {
      if (fallbackOverlayEl) {
        fallbackOverlayEl.style.left = `${computeSidebarRightPx()}px`;
      }
    };
    const sidebarEl = document.querySelector('[role="navigation"][aria-label="Sidebar"], [data-testid="sidebar-split"] > :first-child');
    if (sidebarEl && typeof ResizeObserver === 'function') {
      fallbackResizeObs = new ResizeObserver(updateLeft);
      fallbackResizeObs.observe(sidebarEl);
    }

    fallbackMountCleanup = mountPanelIntoHost(overlay);
    updateActiveNavState();
  }

  function updateActiveNavState() {
    if (!navLinkEl) return;
    const active = window.location.pathname === ROUTE_PATH || Boolean(fallbackOverlayEl && fallbackOverlayEl.isConnected);
    navLinkEl.setAttribute('data-dr-active', active ? 'true' : 'false');
  }

  async function openDragonRiderPanel() {
    if (tryInstallNativeRoute()) {
      const router = findHostRouter();
      if (router && typeof router.navigate === 'function') {
        try {
          closeFallbackOverlay();
          await router.navigate({ to: ROUTE_PATH });
          updateActiveNavState();
          return;
        } catch {
          // fall back cleanly to overlay
        }
      }
    }
    openFallbackOverlay();
  }

  function isHorizontalFlexRow(el) {
    if (!el) return false;
    const cs = window.getComputedStyle(el);
    return cs.display.includes('flex') && cs.flexDirection.startsWith('row');
  }

  function ensureSidebarNavLink() {
    if (disposed) return;
    ensureNavStyles();

    const navContainer = document.querySelector('[data-testid="sidebar-navigation-items"]');
    const anchor = document.querySelector('a[href="/customizations"]')
      || document.querySelector('[data-testid="plugins-button"]');
    if (!navContainer && !anchor) return;

    if (!navLinkEl) {
      const link = document.createElement('a');
      link.href = ROUTE_PATH;
      link.className = 'dr-nav-link';
      link.setAttribute(ROOT_ATTR, 'sidebar-nav');
      link.setAttribute('data-testid', TRIGGER_TESTID);
      link.setAttribute('aria-label', '打开龙骑士控制台');

      link.appendChild(createDragonIconSvg());
      const label = document.createElement('span');
      label.className = 'dr-nav-label';
      label.textContent = '龙骑士';
      link.appendChild(label);

      link.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openDragonRiderPanel();
      });
      navLinkEl = link;
    }

    let targetParent = navContainer;
    let insertAfter = null;
    if (anchor) {
      let item = anchor;
      let hops = 0;
      const maxHops = navContainer ? 8 : 4;
      while (item.parentElement && item.parentElement !== navContainer && hops < maxHops && isHorizontalFlexRow(item.parentElement)) {
        item = item.parentElement;
        hops += 1;
      }
      if (item.parentElement) {
        targetParent = item.parentElement;
        insertAfter = item;
      }
    }

    if (targetParent && navLinkEl.parentNode !== targetParent) {
      if (insertAfter && insertAfter.parentNode === targetParent) {
        targetParent.insertBefore(navLinkEl, insertAfter.nextSibling || null);
      } else {
        targetParent.appendChild(navLinkEl);
      }
    }

    if (!routeInstalled && Date.now() - lastRouteProbeAt > 1500) {
      lastRouteProbeAt = Date.now();
      tryInstallNativeRoute();
    }
    updateActiveNavState();
  }

  function onGlobalKeyDown(ev) {
    if (ev.key === 'Escape' && fallbackOverlayEl && !document.querySelector('dialog[open]')) {
      closeFallbackOverlay();
    }
  }

  function onGlobalClick(ev) {
    if (!fallbackOverlayEl) return;
    const link = ev.target && typeof ev.target.closest === 'function' ? ev.target.closest('a[href]') : null;
    if (link && link !== navLinkEl && !fallbackOverlayEl.contains(link)) {
      closeFallbackOverlay();
    }
  }

  window.addEventListener('keydown', onGlobalKeyDown);
  window.addEventListener('click', onGlobalClick, true);
  window.addEventListener('popstate', updateActiveNavState);
  cleanups.push(() => window.removeEventListener('keydown', onGlobalKeyDown));
  cleanups.push(() => window.removeEventListener('click', onGlobalClick, true));
  cleanups.push(() => window.removeEventListener('popstate', updateActiveNavState));

  function scheduleSync() {
    if (disposed || syncTimer) return;
    syncTimer = setTimeout(() => {
      syncTimer = null;
      ensureSidebarNavLink();
    }, 120);
  }

  function onDomReady() {
    attachDomObserver();
    ensureSidebarNavLink();
  }

  function attachDomObserver() {
    if (disposed || domObserver || typeof MutationObserver !== 'function') return;
    const target = document.body || document.documentElement;
    if (!target) return;
    domObserver = new MutationObserver((mutations) => {
      for (const m of mutations) {
        const t = m.target;
        const el = t && (t.nodeType === 1 ? t : t.parentElement);
        if (el && typeof el.closest === 'function' && el.closest(`[${ROOT_ATTR}]`)) continue;
        scheduleSync();
        return;
      }
    });
    domObserver.observe(target, { childList: true, subtree: true });
  }

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', onDomReady, { once: true });
    cleanups.push(() => window.removeEventListener('DOMContentLoaded', onDomReady));
  }
  attachDomObserver();
  ensureSidebarNavLink();

  globalThis[NATIVE_KEY] = {
    version: CLIENT_VERSION,
    active: true,
    callHost,
    onEvent,
    refresh: ensureSidebarNavLink,
    openPanel: openDragonRiderPanel,
    dispose() {
      if (disposed) return;
      disposed = true;
      if (syncTimer) clearTimeout(syncTimer);
      try { domObserver?.disconnect(); } catch { /* ignore */ }
      closeFallbackOverlay();
      if (navLinkEl && navLinkEl.parentNode) navLinkEl.parentNode.removeChild(navLinkEl);
      if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl);
      for (const [, entry] of pendingRpcs) {
        clearTimeout(entry.timer);
        entry.reject(new Error('Dragon Rider bridge disposed'));
      }
      pendingRpcs.clear();
      eventListeners.clear();
      for (const fn of [...cleanups]) {
        try { fn(); } catch { /* ignore */ }
      }
      delete globalThis[RECEIVE_KEY];
      delete globalThis[NATIVE_KEY];
    },
  };
})();
