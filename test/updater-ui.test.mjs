import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { buildSync } from 'esbuild';

const UI_DIR = new URL('../src/ui/', import.meta.url);
const INDEX_HTML = readFileSync(new URL('index.html', UI_DIR), 'utf8');
const STYLES_CSS = readFileSync(new URL('styles.css', UI_DIR), 'utf8');
const APP_TS = readFileSync(new URL('app.ts', UI_DIR), 'utf8');
const MODAL_TS = readFileSync(new URL('release-notes-modal.ts', UI_DIR), 'utf8');

const BUNDLE_CODE = buildSync({
  entryPoints: [fileURLToPath(new URL('app.ts', UI_DIR))],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: 'panel',
  platform: 'browser',
  target: 'es2022',
  minify: false,
  charset: 'utf8',
  define: {
    __DRAGON_RIDER_VERSION__: JSON.stringify('0.4.1'),
  },
}).outputFiles[0].text;

const MODAL_BUNDLE_CODE = buildSync({
  entryPoints: [fileURLToPath(new URL('release-notes-modal.ts', UI_DIR))],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: 'rnModal',
  platform: 'browser',
  target: 'es2022',
  minify: false,
  charset: 'utf8',
}).outputFiles[0].text;

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

function decodeEntities(raw) {
  return String(raw || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function parseAttributes(rawAttrs) {
  const attrs = Object.create(null);
  const attrRe = /([A-Za-z_:][A-Za-z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = attrRe.exec(rawAttrs)) !== null) {
    const key = m[1];
    const val = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[key] = decodeEntities(val);
  }
  return attrs;
}

function parseBodyToAst(fullHtml) {
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(fullHtml);
  assert.ok(bodyMatch, 'index.html must contain <body>');
  const stripped = bodyMatch[1].replace(/<!--[\s\S]*?-->/g, '');
  const root = { tag: 'fragment', children: [] };
  const stack = [root];
  const tokenRe = /(<\/?[A-Za-z][A-Za-z0-9-]*\b[^>]*>|[^<]+)/g;
  let m;
  while ((m = tokenRe.exec(stripped)) !== null) {
    const tok = m[1];
    const parent = stack[stack.length - 1];
    if (tok.startsWith('</')) {
      const closeTag = tok.slice(2, -1).trim().toLowerCase();
      for (let i = stack.length - 1; i >= 1; i -= 1) {
        if (stack[i].tag === closeTag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }
    if (tok.startsWith('<')) {
      const selfClosing = tok.endsWith('/>');
      const inner = tok.slice(1, selfClosing ? -2 : -1).trim();
      const spaceIdx = inner.search(/\s/);
      const tag = (spaceIdx === -1 ? inner : inner.slice(0, spaceIdx)).toLowerCase();
      const rawAttrs = spaceIdx === -1 ? '' : inner.slice(spaceIdx + 1);
      const attrs = parseAttributes(rawAttrs);
      const node = { tag, ...(Object.keys(attrs).length > 0 ? { attrs } : {}) };
      if (!parent.children) parent.children = [];
      parent.children.push(node);
      if (!selfClosing && !VOID_TAGS.has(tag)) {
        node.children = [];
        stack.push(node);
      }
      continue;
    }
    const decoded = decodeEntities(tok);
    if (!decoded.trim()) continue;
    if (!parent.children) parent.children = [];
    parent.children.push({ text: decoded });
  }
  return root.children;
}

const FULL_TEMPLATE_AST = parseBodyToAst(INDEX_HTML);

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function createRichDomEnv({ supportShowModal = true } = {}) {
  let activeElement = null;
  const focusLog = [];

  class MockTextNode {
    constructor(text) {
      this.nodeType = 3;
      this.textContent = String(text ?? '');
      this.parentNode = null;
    }
  }

  class MockElement extends EventTarget {
    constructor(tagName) {
      super();
      this.nodeType = 1;
      this.tagName = String(tagName || 'div').toUpperCase();
      this.nodeName = this.tagName;
      this.children = [];
      this.attrs = new Map();
      this.dataset = {};
      this.style = {};
      this.parentNode = null;
      this.id = '';
      this.className = '';
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this.value = '';
      this.type = '';
      this.open = false;
      this.scrollTop = 0;
      this._text = '';
      this._connectedOverride = null;
      this.showModalCalls = 0;
      this.closeCalls = 0;

      if (this.tagName === 'DIALOG' && supportShowModal) {
        this.showModal = () => {
          this.showModalCalls += 1;
          this.open = true;
          this.attrs.set('open', '');
        };
        this.close = () => {
          this.closeCalls += 1;
          this.open = false;
          this.attrs.delete('open');
          this.dispatchEvent(new Event('close'));
        };
      }
    }

    get firstChild() {
      return this.children[0] || null;
    }

    get lastElementChild() {
      for (let i = this.children.length - 1; i >= 0; i -= 1) {
        if (this.children[i]?.nodeType === 1) return this.children[i];
      }
      return null;
    }

    get options() {
      return this.children.filter((c) => c.tagName === 'OPTION');
    }

    get isConnected() {
      if (this._connectedOverride !== null) return this._connectedOverride;
      let cur = this;
      while (cur) {
        if (cur === shadowRoot || cur === docBody) return true;
        cur = cur.parentNode;
      }
      return false;
    }

    set isConnected(val) {
      this._connectedOverride = Boolean(val);
    }

    get textContent() {
      if (this.children.length === 0) return this._text;
      return this.children.map((c) => c.textContent || '').join('');
    }

    set textContent(val) {
      this.children = [];
      this._text = String(val ?? '');
    }

    setAttribute(key, value) {
      const k = String(key);
      const v = String(value ?? '');
      this.attrs.set(k, v);
      if (k === 'id') this.id = v;
      if (k === 'class') this.className = v;
      if (k === 'hidden') this.hidden = true;
      if (k === 'open') this.open = true;
      if (k === 'type') this.type = v;
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this.dataset[camel] = v;
      }
    }

    getAttribute(key) {
      const k = String(key);
      if (k === 'id') return this.id || null;
      if (k === 'class') return this.className || null;
      if (k === 'hidden') return this.hidden ? '' : null;
      if (k === 'open') return this.open ? '' : null;
      return this.attrs.has(k) ? this.attrs.get(k) : null;
    }

    hasAttribute(key) {
      const k = String(key);
      if (k === 'hidden') return Boolean(this.hidden);
      if (k === 'open') return Boolean(this.open);
      return this.attrs.has(k);
    }

    removeAttribute(key) {
      const k = String(key);
      this.attrs.delete(k);
      if (k === 'hidden') this.hidden = false;
      if (k === 'open') this.open = false;
    }

    appendChild(node) {
      if (!node) return node;
      if (node.parentNode && typeof node.parentNode.removeChild === 'function') {
        node.parentNode.removeChild(node);
      }
      node.parentNode = this;
      this.children.push(node);
      return node;
    }

    append(...nodes) {
      for (const n of nodes) this.appendChild(n);
    }

    removeChild(node) {
      const idx = this.children.indexOf(node);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        node.parentNode = null;
      }
      return node;
    }

    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    }

    remove() {
      if (this.parentNode && typeof this.parentNode.removeChild === 'function') {
        this.parentNode.removeChild(this);
      }
    }

    contains(target) {
      if (!target) return false;
      if (this === target) return true;
      for (const child of this.children) {
        if (child === target) return true;
        if (typeof child.contains === 'function' && child.contains(target)) return true;
      }
      return false;
    }

    getElementById(id) {
      if (this.id === id) return this;
      for (const child of this.children) {
        if (typeof child.getElementById === 'function') {
          const hit = child.getElementById(id);
          if (hit) return hit;
        }
      }
      return null;
    }

    querySelectorAll(selector) {
      const out = [];
      const attrMatch = /^\[([a-zA-Z0-9_-]+)\]$/.exec(selector);
      const classMatch = /^\.([a-zA-Z0-9_-]+)$/.exec(selector);
      const walk = (node) => {
        for (const child of node.children) {
          if (child.nodeType !== 1) continue;
          if (attrMatch && child.hasAttribute(attrMatch[1])) out.push(child);
          else if (classMatch && String(child.className).split(/\s+/).includes(classMatch[1])) out.push(child);
          else if (child.tagName.toLowerCase() === selector.toLowerCase()) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }

    focus() {
      activeElement = this;
      focusLog.push(this.id || this.tagName);
    }
  }

  const docBody = new MockElement('body');
  const shadowRoot = new MockElement('shadow-root');
  Object.defineProperty(shadowRoot, 'activeElement', {
    get() {
      return activeElement && shadowRoot.contains(activeElement) ? activeElement : null;
    },
  });

  const doc = {
    body: docBody,
    get activeElement() {
      return activeElement;
    },
    set activeElement(el) {
      activeElement = el;
    },
    createElement: (tag) => new MockElement(tag),
    createElementNS: (_ns, tag) => new MockElement(tag),
    createTextNode: (text) => new MockTextNode(text),
    contains: (el) => docBody.contains(el),
  };

  return {
    doc,
    shadowRoot,
    focusLog,
    getActiveElement: () => activeElement,
    setActiveElement: (el) => { activeElement = el; },
  };
}

function makeDefaultSettings(autoUpdateOverride = {}) {
  return {
    schemaVersion: 1,
    pluginId: 'dragon-rider',
    enabled: true,
    geminiModel: 'gemini-3-pro',
    autoUpdate: {
      autoCheckOnStart: true,
      autoInstallOnIdle: false,
      checkIntervalHours: 6,
      repository: 'erii0811/TianGong',
      ...autoUpdateOverride,
    },
    modules: {
      quotaGuard: {
        modelRouting: {
          requireExplicitSwarmModel: true,
          autoFillModelByRoleName: true,
          enforceMonitorModel: true,
          overrideSubagentFlash: false,
          enforceResearchSubagentFlash: true,
          readOnlySubagentTypes: ['research'],
          researchSubagentModel: 'gemini-3-flash',
          roles: {
            l1Core: 'gemini-3-pro',
            l2Worker: 'gemini-3-pro',
            lightReviewer: 'gemini-3-flash',
            codeReviewer: 'gemini-3-pro',
            visualReviewer: 'gemini-3-pro',
            fixer: 'gemini-3-pro',
            monitor: 'gemini-3-flash',
          },
        },
      },
      catRideDragon: {
        enabled: true,
        autoInjectEnabled: true,
        stopGuardEnabled: true,
        roleSwitchEnabled: false,
        externalReviewEnabled: false,
        defaultExecutor: 'gpt',
        defaultReviewer: 'auto',
        defaultWorkspaceMode: 'worktree',
        defaultSandbox: 'workspace-write',
        proxyMode: 'inherit_system',
        codexPath: 'codex',
        defaultModel: 'gpt-5-codex',
        defaultReasoningEffort: 'high',
        timeoutSec: 900,
        maxRounds: 3,
        maxDiffFiles: 25,
        maxDiffLines: 1500,
        disableCodexMcp: true,
        runHygieneAudit: true,
        autoDeleteThreadOnClose: false,
        extraDenyReadGlobs: ['secrets/**'],
      },
    },
  };
}

function mountPanelHarness({
  supportShowModal = true,
  handlers = {},
  version = '0.4.1',
} = {}) {
  const dom = createRichDomEnv({ supportShowModal });
  const eventMap = new Map();
  const calls = [];

  const context = {
    document: dom.doc,
    setTimeout,
    clearTimeout,
    URL,
    Event,
    EventTarget,
    Promise,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    RegExp,
    JSON,
  };
  runInNewContext(BUNDLE_CODE, context);

  const defaultHandlers = {
    'panel.getState': async () => ({
      ok: true,
      plugin: { id: 'dragon-rider', version },
      settings: makeDefaultSettings(),
      modelCatalog: [
        { id: 'gemini-3-pro', label: 'Gemini 3 Pro', efforts: [] },
        { id: 'gemini-3-flash', label: 'Gemini 3 Flash', efforts: [] },
      ],
      trustedWorkspaces: [],
      doctorWorkspaces: [],
      updateState: {
        forkOrigin: 'dragon-rider',
        status: 'idle',
        currentVersion: version,
        latestVersion: '',
        canInstall: false,
        lastCheckedAt: null,
        pendingReleaseNotes: null,
      },
    }),
    'panel.catRideDragonRuns': async () => ({
      ok: true,
      runs: [],
      totalAll: 0,
      complete: true,
      summary: { total: 0, running: 0, pending: 0, cleanupPending: 0, complete: true },
    }),
    'panel.saveSettings': async ({ settings }) => ({ ok: true, settings }),
    'panel.checkUpdate': async () => ({
      ok: true,
      updateState: {
        forkOrigin: 'dragon-rider',
        status: 'current',
        currentVersion: version,
        latestVersion: version,
        canInstall: false,
        lastCheckedAt: Date.now(),
        pendingReleaseNotes: null,
      },
    }),
    'panel.applyUpdate': async () => ({
      ok: true,
      applied: true,
      willSelfRestart: false,
      updateState: {
        forkOrigin: 'dragon-rider',
        status: 'completed',
        currentVersion: version,
        latestVersion: '0.5.0',
        canInstall: false,
        lastUpdatedAt: Date.now(),
      },
    }),
    'panel.getReleaseNotes': async () => ({
      ok: true,
      currentVersion: version,
      pendingReleaseNotes: null,
      entries: [],
      highlightVersions: [],
      releaseUrl: 'https://github.com/erii0811/TianGong/releases',
    }),
    'panel.ackUpdateNotes': async ({ version: ackVer }) => ({
      ok: true,
      updateState: {
        forkOrigin: 'dragon-rider',
        status: 'current',
        currentVersion: ackVer || version,
        latestVersion: ackVer || version,
        canInstall: false,
        lastSeenReleaseNotesVersion: ackVer || version,
        pendingReleaseNotes: null,
      },
    }),
    ...handlers,
  };

  const unmount = context.panel.mountDragonRiderPanel(
    { shadowRoot: dom.shadowRoot },
    {
      templateAst: FULL_TEMPLATE_AST,
      stylesCss: STYLES_CSS,
      version,
      onEvent(eventName, fn) {
        if (!eventMap.has(eventName)) eventMap.set(eventName, new Set());
        eventMap.get(eventName).add(fn);
        return () => eventMap.get(eventName)?.delete(fn);
      },
      callHost(method, params) {
        const snapshot = params === undefined ? undefined : structuredClone(params);
        calls.push({ method, params: snapshot });
        const fn = defaultHandlers[method];
        if (!fn) return Promise.reject(new Error(`Unexpected RPC: ${method}`));
        return Promise.resolve(fn(snapshot));
      },
    }
  );

  return {
    dom,
    calls,
    unmount,
    $: (id) => dom.shadowRoot.getElementById(id),
    emit(eventName, payload) {
      const set = eventMap.get(eventName);
      if (!set) return;
      for (const fn of [...set]) fn(payload);
    },
    listenerCount(eventName) {
      return eventMap.get(eventName)?.size || 0;
    },
  };
}

test('安全门禁：内存编译产物与 UI 源码零 HTML 注入点、零 emoji、零天工命名残留且遵循样式红线', () => {
  const htmlSinkRe = new RegExp(['\\b(?:in', 'nerHTML|ou', 'terHTML|insertAdja', 'centHTML)\\b'].join(''));
  const tgGlobalRe = new RegExp(['__tian', 'gong|data-tian', 'gong-root|tg-rn-'].join(''));
  const emojiRe = /\p{Extended_Pictographic}/u;

  assert.equal(htmlSinkRe.test(BUNDLE_CODE), false, 'bundle must not contain HTML sink APIs');
  assert.equal(emojiRe.test(BUNDLE_CODE), false, 'bundle must not contain emoji');
  assert.equal(tgGlobalRe.test(BUNDLE_CODE), false, 'bundle must not contain TianGong namespace leftovers');

  for (const [label, src] of [
    ['src/ui/index.html', INDEX_HTML],
    ['src/ui/styles.css', STYLES_CSS],
    ['src/ui/app.ts', APP_TS],
    ['src/ui/release-notes-modal.ts', MODAL_TS],
  ]) {
    assert.equal(emojiRe.test(src), false, `${label} must not contain emoji`);
    const stripped = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.equal(htmlSinkRe.test(stripped), false, `${label} must not use HTML sinks`);
    assert.equal(tgGlobalRe.test(src), false, `${label} must not contain TianGong namespace leftovers`);
  }

  assert.equal(/transition\s*:\s*all\b/i.test(STYLES_CSS), false, 'styles.css must never use transition: all');
  assert.match(STYLES_CSS, /overscroll-behavior:\s*contain/);
  assert.match(STYLES_CSS, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(STYLES_CSS, /\.dr-version-btn:focus-visible/);
  assert.match(STYLES_CSS, /dialog\.dr-rn-dialog:focus-visible/);
  assert.match(STYLES_CSS, /overflow-wrap:\s*anywhere/);
  assert.match(STYLES_CSS, /font-variant-numeric:\s*tabular-nums/);
  // WCAG AA 对比度修复回归：禁止双层 --dr-accent-soft 叠加，次级文字与语义横幅正文使用 --dr-ink
  assert.match(STYLES_CSS, /\.dr-update-banner\s+\.dr-pill-accent,\s*[\r\n]+\.dr-rn-ver-item\.is-selected\s+\.dr-rn-ver-tag\s*\{\s*background:\s*var\(--dr-bg\);/);
  assert.match(STYLES_CSS, /\.dr-update-banner-desc\s*\{[^}]*color:\s*var\(--dr-ink\);/);
  assert.match(STYLES_CSS, /\.dr-rn-ver-item\.is-selected\s+\.dr-rn-ver-date\s*\{\s*color:\s*var\(--dr-ink\);/);
  assert.match(STYLES_CSS, /\.dr-update-banner\s+\.dr-btn-ghost\s*\{\s*color:\s*var\(--dr-ink\);/);
  assert.match(STYLES_CSS, /\.dr-upd-message\[data-tone="ok"\]\s*\{[^}]*color:\s*var\(--dr-ink\);/);
  assert.match(STYLES_CSS, /\.dr-upd-message\[data-tone="warn"\]\s*\{[^}]*color:\s*var\(--dr-ink\);/);
  assert.match(STYLES_CSS, /\.dr-upd-message\[data-tone="danger"\]\s*\{[^}]*color:\s*var\(--dr-ink\);/);
  assert.match(STYLES_CSS, /\.dr-rn-notice\s*\{[^}]*color:\s*var\(--dr-ink\);/);
  assert.match(STYLES_CSS, /\.dr-rn-ver-item\.is-selected\s+\.dr-rn-ver-label\s*\{\s*color:\s*var\(--dr-accent-hover\);/);
  assert.match(STYLES_CSS, /\.dr-rn-ver-tag\s*\{[^}]*background:\s*var\(--dr-bg\);/);
  assert.match(STYLES_CSS, /\.dr-rn-head\s+\.dr-pill-accent,\s*[\r\n]+\.dr-rn-head\s+\.dr-pill-ok\s*\{\s*background:\s*var\(--dr-bg\);/);
  assert.match(STYLES_CSS, /#dr-version-pill\.dr-pill-ok,[\s\S]*?#dr-upd-status-pill\.dr-pill-ok,[\s\S]*?#dr-upd-status-pill\.dr-pill-warn,[\s\S]*?#dr-upd-status-pill\.dr-pill-danger,[\s\S]*?\.dr-rn-entry\s+\.dr-pill-ok\s*\{\s*background:\s*var\(--dr-bg\);/);
  // 窄屏与矮视口防裁切回归
  const bannerActionsMatch = /\.dr-update-banner-actions\s*\{([^}]*)\}/.exec(STYLES_CSS);
  assert.ok(bannerActionsMatch, '.dr-update-banner-actions block must exist');
  assert.match(bannerActionsMatch[1], /min-width:\s*0;/);
  assert.match(bannerActionsMatch[1], /max-width:\s*100%;/);
  assert.doesNotMatch(bannerActionsMatch[1], /flex-shrink:\s*0;/);
  const rnStateMatch = /\.dr-rn-state\s*\{([^}]*)\}/.exec(STYLES_CSS);
  assert.ok(rnStateMatch, '.dr-rn-state block must exist');
  assert.match(rnStateMatch[1], /min-height:\s*0;/);
  assert.match(rnStateMatch[1], /overflow-y:\s*auto;/);
  assert.match(rnStateMatch[1], /overscroll-behavior:\s*contain;/);
  assert.match(rnStateMatch[1], /align-items:\s*safe center;/);
  assert.match(rnStateMatch[1], /align-content:\s*safe center;/);
});

test('初始化加载正确渲染版本胶囊、可折叠更新横幅、更新区块状态与 autoUpdate 表单', async (t) => {
  const h = mountPanelHarness({
    handlers: {
      'panel.getState': async () => ({
        ok: true,
        plugin: { id: 'dragon-rider', version: '0.4.1' },
        settings: makeDefaultSettings({
          autoCheckOnStart: false,
          autoInstallOnIdle: true,
          checkIntervalHours: 12,
          repository: 'erii0811/TianGong',
        }),
        modelCatalog: [],
        trustedWorkspaces: [],
        doctorWorkspaces: [],
        updateState: {
          forkOrigin: 'dragon-rider',
          status: 'available',
          currentVersion: '0.4.1',
          latestVersion: '0.5.0',
          canInstall: true,
          lastCheckedAt: Date.UTC(2026, 4, 1, 10, 30),
          notes: '### 新特性\n- 支持热更新',
          releaseUrl: 'https://github.com/erii0811/TianGong/releases/tag/v0.5.0',
          pendingReleaseNotes: null,
        },
      }),
    },
  });
  t.after(h.unmount);
  await flushMicrotasks();

  const versionPill = h.$('dr-version-pill');
  assert.equal(versionPill.tagName, 'BUTTON');
  assert.equal(h.$('dr-version-text').textContent, 'v0.4.1');
  assert.equal(h.$('dr-version-dot').hidden, false);
  assert.equal(h.$('dr-version-hint').hidden, false);
  assert.match(h.$('dr-version-hint').textContent, /0\.5\.0/);
  assert.match(versionPill.getAttribute('aria-label'), /0\.5\.0/);

  assert.equal(h.$('dr-update-banner').hidden, false);
  assert.match(h.$('dr-banner-title').textContent, /0\.5\.0/);
  assert.equal(h.$('dr-banner-install').hidden, false);
  assert.equal(h.$('dr-banner-notes').hidden, false);

  assert.equal(h.$('dr-upd-current-version').textContent, 'v0.4.1');
  assert.equal(h.$('dr-upd-latest-version').textContent, 'v0.5.0');
  assert.equal(h.$('dr-upd-status-label').textContent, '发现新版本');
  assert.notEqual(h.$('dr-upd-last-checked').textContent, '尚未检查');
  assert.equal(h.$('dr-btn-apply-update').hidden, false);
  assert.equal(h.$('dr-btn-apply-update').textContent, '安装 v0.5.0');

  assert.equal(h.$('dr-upd-auto-check').checked, false);
  assert.equal(h.$('dr-upd-auto-install').checked, true);
  assert.equal(h.$('dr-upd-interval').value, '12');
  assert.equal(h.$('dr-upd-repo').value, 'erii0811/TianGong');
  assert.equal(h.$('dr-upd-repo').getAttribute('aria-describedby'), 'dr-upd-repo-hint');
  assert.ok(h.$('dr-upd-repo-hint'), '#dr-upd-repo-hint should exist');
  assert.match(h.$('dr-upd-repo-hint').textContent, /jlxzl\/TianGong/);

  // 焦点位于 #dr-banner-dismiss 时收起横幅：横幅隐藏且焦点迁回 #dr-version-pill；更高版本且不可自动安装时重新出现且隐藏安装按钮
  const dismissBtn = h.$('dr-banner-dismiss');
  dismissBtn.focus();
  assert.equal(h.dom.getActiveElement(), dismissBtn);
  dismissBtn.dispatchEvent(new Event('click'));
  assert.equal(h.$('dr-update-banner').hidden, true);
  assert.equal(h.dom.getActiveElement(), versionPill, 'dismissing focused banner must return focus to #dr-version-pill');

  h.emit('update_state_changed', {
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'available',
      currentVersion: '0.4.1',
      latestVersion: '0.5.1',
      canInstall: false,
      lastCheckedAt: Date.now(),
    },
  });
  assert.equal(h.$('dr-update-banner').hidden, false);
  assert.equal(h.$('dr-banner-install').hidden, true);
  assert.equal(h.$('dr-btn-apply-update').hidden, true);
  assert.match(h.$('dr-upd-message').textContent, /手动更新/);
});

test('检查更新与立即安装具备在途防重、180ms 防闪烁、异步竞态保护、事件实时刷新与自重启提示', async (t) => {
  const checkDeferred = createDeferred();
  const applyDeferred = createDeferred();
  let slowGetStateDeferred = null;

  const h = mountPanelHarness({
    handlers: {
      'panel.getState': async () => {
        if (slowGetStateDeferred) return slowGetStateDeferred.promise;
        return {
          ok: true,
          plugin: { id: 'dragon-rider', version: '0.4.1' },
          settings: makeDefaultSettings(),
          modelCatalog: [],
          trustedWorkspaces: [],
          doctorWorkspaces: [],
          updateState: {
            forkOrigin: 'dragon-rider',
            status: 'idle',
            currentVersion: '0.4.1',
            canInstall: false,
          },
        };
      },
      'panel.checkUpdate': () => checkDeferred.promise,
      'panel.applyUpdate': () => applyDeferred.promise,
    },
  });
  t.after(h.unmount);
  await flushMicrotasks();

  const checkBtn = h.$('dr-btn-check-update');
  const applyBtn = h.$('dr-btn-apply-update');
  const loadingBox = h.$('dr-upd-loading');

  // 按钮不预禁
  assert.equal(checkBtn.disabled, false);

  // 触发检查更新，连点两次仅发一次 RPC，且 180ms 内不闪烁 loading
  checkBtn.dispatchEvent(new Event('click'));
  checkBtn.dispatchEvent(new Event('click'));
  assert.equal(h.calls.filter((c) => c.method === 'panel.checkUpdate').length, 1);
  assert.deepEqual(h.calls.find((c) => c.method === 'panel.checkUpdate').params, { force: true });
  assert.equal(checkBtn.disabled, true);
  assert.equal(checkBtn.getAttribute('aria-busy'), 'true');
  assert.equal(checkBtn.textContent, '检查中...');
  assert.equal(loadingBox.hidden, true);

  await delay(210);
  assert.equal(loadingBox.hidden, false);

  checkDeferred.resolve({
    ok: true,
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'available',
      currentVersion: '0.4.1',
      latestVersion: '0.6.0',
      canInstall: true,
      lastCheckedAt: Date.now(),
    },
  });
  await flushMicrotasks();

  assert.equal(loadingBox.hidden, true);
  assert.equal(checkBtn.disabled, false);
  assert.equal(checkBtn.getAttribute('aria-busy'), null);
  assert.equal(checkBtn.textContent, '检查更新');
  assert.equal(applyBtn.hidden, false);
  assert.equal(applyBtn.textContent, '安装 v0.6.0');

  // 异步竞态：缓慢的 panel.getState 返回旧状态，不得覆盖期间到达的 update_state_changed
  slowGetStateDeferred = createDeferred();
  h.$('dr-btn-refresh').dispatchEvent(new Event('click'));
  h.emit('update_state_changed', {
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'fork-source-blocked',
      currentVersion: '0.4.1',
      error: '已拦截上游仓库 jlxzl/TianGong',
    },
  });
  slowGetStateDeferred.resolve({
    ok: true,
    plugin: { id: 'dragon-rider', version: '0.4.1' },
    settings: makeDefaultSettings(),
    modelCatalog: [],
    trustedWorkspaces: [],
    doctorWorkspaces: [],
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'idle',
      currentVersion: '0.4.1',
    },
  });
  await flushMicrotasks();
  assert.equal(h.$('dr-upd-status-label').textContent, '上游仓已拦截');
  assert.match(h.$('dr-upd-message').textContent, /jlxzl\/TianGong/);

  // 校验限流、不兼容退避与回滚提示
  for (const [status, expectedLabel] of [
    ['rate-limited', '请求受限'],
    ['unsupported-release', '版本不兼容'],
    ['rolled-back', '已安全回滚'],
  ]) {
    h.emit('update_state_changed', {
      updateState: {
        forkOrigin: 'dragon-rider',
        status,
        currentVersion: '0.4.1',
        incompatibleVersion: '9.9.9',
      },
    });
    assert.equal(h.$('dr-upd-status-label').textContent, expectedLabel);
    assert.equal(h.$('dr-upd-message').hidden, false);
  }

  // 切回可安装态并触发立即安装：防重 + 过程事件实时更新 + 自重启明确提示
  h.emit('update_state_changed', {
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'available',
      currentVersion: '0.4.1',
      latestVersion: '0.6.0',
      canInstall: true,
    },
  });
  applyBtn.dispatchEvent(new Event('click'));
  h.$('dr-banner-install').dispatchEvent(new Event('click'));
  assert.equal(h.calls.filter((c) => c.method === 'panel.applyUpdate').length, 1);
  assert.equal(applyBtn.disabled, true);
  assert.equal(applyBtn.getAttribute('aria-busy'), 'true');

  h.emit('update_state_changed', {
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'verifying',
      currentVersion: '0.4.1',
      latestVersion: '0.6.0',
      canInstall: false,
    },
  });
  assert.equal(h.$('dr-upd-status-label').textContent, '校验中');
  assert.equal(applyBtn.disabled, true);

  applyDeferred.resolve({
    ok: true,
    applied: true,
    willSelfRestart: true,
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'completed',
      currentVersion: '0.4.1',
      latestVersion: '0.6.0',
      restarted: true,
      needsManualRefresh: true,
      sidecarNotice: '后台服务已触发重载',
    },
  });
  await flushMicrotasks();

  assert.equal(h.$('dr-upd-status-label').textContent, '更新已完成');
  assert.match(h.$('dr-upd-message').textContent, /正在重启新版龙骑士控制台/);
  assert.match(h.$('dr-upd-message').textContent, /后台服务已触发重载/);
  assert.match(h.$('dr-toast').textContent, /正在重启新版龙骑士控制台/);
});

test('保存设置携带顶层 autoUpdate 并完整保留 M3 与 Swarm 既有字段', async (t) => {
  let savedPayload = null;
  const h = mountPanelHarness({
    handlers: {
      'panel.saveSettings': async ({ settings }) => {
        savedPayload = settings;
        return { ok: true, settings };
      },
    },
  });
  t.after(h.unmount);
  await flushMicrotasks();

  h.$('dr-upd-auto-check').checked = false;
  h.$('dr-upd-auto-install').checked = true;
  h.$('dr-upd-interval').value = '24';
  h.$('dr-upd-repo').value = 'erii0811/TianGong';
  h.$('dr-opt-max-rounds').value = '5';
  h.$('dr-opt-overrideSubagentFlash').checked = true;

  h.$('dr-settings-form').dispatchEvent(new Event('submit', { cancelable: true }));
  await flushMicrotasks();

  assert.ok(savedPayload, 'saveSettings should be called');
  assert.deepEqual(savedPayload.autoUpdate, {
    autoCheckOnStart: false,
    autoInstallOnIdle: true,
    checkIntervalHours: 24,
    repository: 'erii0811/TianGong',
  });
  assert.equal(savedPayload.enabled, true);
  assert.equal(savedPayload.geminiModel, 'gemini-3-pro');
  assert.equal(savedPayload.modules.catRideDragon.defaultModel, 'gpt-5-codex');
  assert.equal(savedPayload.modules.catRideDragon.maxRounds, 5);
  assert.deepEqual(savedPayload.modules.catRideDragon.extraDenyReadGlobs, ['secrets/**']);
  assert.deepEqual(savedPayload.modules.quotaGuard.modelRouting, {
    overrideSubagentFlash: true,
  });

  // 边界夹紧与空仓库回落默认
  h.$('dr-upd-interval').value = '999';
  h.$('dr-upd-repo').value = '   ';
  h.$('dr-settings-form').dispatchEvent(new Event('submit', { cancelable: true }));
  await flushMicrotasks();
  assert.equal(savedPayload.autoUpdate.checkIntervalHours, 168);
  assert.equal(savedPayload.autoUpdate.repository, 'erii0811/TianGong');
});

test('发版说明弹窗：输入框聚焦不抢焦点、whats-new 自动弹出聚焦 dialog 容器、关闭与 Escape 触发 ack 并归还焦点', async (t) => {
  const pendingNotes = {
    fromVersion: '0.4.1',
    toVersion: '0.5.0',
    updatedAt: Date.now(),
    source: 'auto',
    releaseUrl: 'https://github.com/erii0811/TianGong/releases/tag/v0.5.0',
    notes: '### 热更新上线\n- 支持原子回滚',
    sidecarNotice: '热更新已完成切换',
    needsManualRefresh: true,
  };
  const notesPayload = {
    ok: true,
    currentVersion: '0.5.0',
    pendingReleaseNotes: pendingNotes,
    entries: [
      {
        version: '0.5.0',
        date: '2026-05-01',
        summary: '新增完整检查更新与热更新能力',
        body: '',
        sections: [
          { title: '新增功能', items: ['面板检查更新与一键安装', '原生无障碍发版说明弹窗'] },
        ],
      },
    ],
    highlightVersions: ['0.5.0'],
    releaseUrl: 'https://github.com/erii0811/TianGong/releases/tag/v0.5.0',
  };

  const h = mountPanelHarness({
    handlers: {
      'panel.getReleaseNotes': async () => notesPayload,
    },
  });
  t.after(h.unmount);
  await flushMicrotasks();

  // 1) 当 input / textarea / select 聚焦时，不得自动抢焦点弹出 whats-new
  for (const fieldId of ['dr-runs-search', 'dr-opt-deny-globs', 'dr-opt-executor']) {
    h.dom.setActiveElement(h.$(fieldId));
    h.emit('update_state_changed', {
      updateState: {
        forkOrigin: 'dragon-rider',
        status: 'current',
        currentVersion: '0.5.0',
        pendingReleaseNotes: pendingNotes,
      },
    });
    await flushMicrotasks();
    const dlg = h.$('dr-rn-dialog');
    assert.equal(Boolean(dlg && dlg.open), false, `focused ${fieldId} must block auto whats-new modal`);
    assert.equal(h.calls.filter((c) => c.method === 'panel.ackUpdateNotes').length, 0);
    assert.equal(h.$('dr-version-hint').textContent, '新说明');
  }

  // 2) 非输入态时，whats-new 自动弹出、使用 showModal()、聚焦 <dialog> 容器而非确认按钮
  const idleBtn = h.$('dr-btn-refresh');
  idleBtn.focus();
  h.emit('update_state_changed', {
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'current',
      currentVersion: '0.5.0',
      pendingReleaseNotes: pendingNotes,
    },
  });
  await flushMicrotasks();

  const dialog = h.$('dr-rn-dialog');
  assert.ok(dialog, 'dialog should be mounted');
  assert.equal(dialog.open, true);
  assert.equal(dialog.showModalCalls, 1);
  assert.equal(dialog.getAttribute('closedby'), 'closerequest');
  assert.equal(h.dom.getActiveElement(), dialog, 'whats-new must focus <dialog> container to prevent accidental Enter ack');
  assert.equal(h.$('dr-rn-title').textContent, '龙骑士已更新至 v0.5.0');
  assert.equal(h.$('dr-rn-notice').hidden, false);
  assert.match(h.$('dr-rn-notice').textContent, /热更新已完成切换/);
  assert.match(h.$('dr-rn-content').textContent, /新增完整检查更新与热更新能力/);
  assert.match(h.$('dr-rn-content').textContent, /原生无障碍发版说明弹窗/);

  // 3) 点击确认按钮关闭 -> 调一次 panel.ackUpdateNotes 并归还焦点至触发元素
  h.$('dr-rn-confirm').dispatchEvent(new Event('click'));
  await flushMicrotasks();
  assert.equal(dialog.open, false);
  const ackCalls = h.calls.filter((c) => c.method === 'panel.ackUpdateNotes');
  assert.equal(ackCalls.length, 1);
  assert.deepEqual(ackCalls[0].params, { version: '0.5.0' });
  assert.equal(h.dom.getActiveElement(), idleBtn);
  assert.equal(h.$('dr-version-hint').hidden, true);

  // 4) Escape / cancel 关闭 whats-new 同样触发 ack 且将焦点归还至 #dr-version-pill
  const nextPending = { ...pendingNotes, fromVersion: '0.5.0', toVersion: '0.5.1' };
  h.dom.setActiveElement(h.$('dr-runs-search'));
  h.emit('update_state_changed', {
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'current',
      currentVersion: '0.5.1',
      pendingReleaseNotes: nextPending,
    },
  });
  await flushMicrotasks();
  assert.equal(dialog.open, false);

  const versionPill = h.$('dr-version-pill');
  versionPill.focus();
  versionPill.dispatchEvent(new Event('click'));
  await flushMicrotasks();
  assert.equal(dialog.open, true);
  assert.equal(h.dom.getActiveElement(), dialog);

  const escEv = new Event('keydown', { cancelable: true });
  escEv.key = 'Escape';
  dialog.dispatchEvent(escEv);
  await flushMicrotasks();
  assert.equal(dialog.open, false);
  const allAcks = h.calls.filter((c) => c.method === 'panel.ackUpdateNotes');
  assert.equal(allAcks.length, 2);
  assert.deepEqual(allAcks[1].params, { version: '0.5.1' });
  assert.equal(h.dom.getActiveElement(), versionPill);
});

test('发版说明弹窗 history 模式覆盖加载态、错误重试态、空态、正常切换、降级 open 属性、焦点断连保护与卸载清理', async (t) => {
  const deferred1 = createDeferred();
  let callIdx = 0;

  const h = mountPanelHarness({
    supportShowModal: false,
    handlers: {
      'panel.getReleaseNotes': () => {
        callIdx += 1;
        if (callIdx === 1) return deferred1.promise;
        if (callIdx === 2) {
          return Promise.resolve({
            ok: true,
            currentVersion: '0.4.1',
            pendingReleaseNotes: null,
            entries: [],
            highlightVersions: [],
            releaseUrl: 'javascript:alert(1)',
          });
        }
        return Promise.resolve({
          ok: true,
          currentVersion: '0.4.1',
          pendingReleaseNotes: null,
          entries: [
            {
              version: '0.5.0',
              date: '2026-05-02',
              summary: '结构化发版说明',
              body: '',
              sections: [{ title: '改进', items: ['支持 `panel.checkUpdate` 增量刷新'] }],
            },
            {
              version: '0.4.1',
              date: '2026-04-20',
              summary: '',
              body: '### 基础版本\n- 支持 **双核协同**\n> 离线可读\n```\nnode scripts/test.mjs\n```',
              sections: [],
            },
          ],
          highlightVersions: [],
          releaseUrl: 'https://github.com/erii0811/TianGong/releases',
        });
      },
    },
  });
  t.after(h.unmount);
  await flushMicrotasks();

  const notesBtn = h.$('dr-btn-release-notes');
  notesBtn.focus();
  notesBtn.dispatchEvent(new Event('click'));
  await flushMicrotasks(2);

  // 无 showModal 时降级为 open 属性，并立即进入 loading 态
  const dialog = h.$('dr-rn-dialog');
  assert.equal(dialog.hasAttribute('open'), true);
  assert.equal(dialog.getAttribute('closedby'), 'closerequest');
  assert.equal(h.$('dr-rn-loading').hidden, false);
  assert.equal(h.$('dr-rn-error').hidden, true);
  assert.equal(h.$('dr-rn-body').hidden, true);

  // 错误态 + 点击重试（含防重连点）进入空态，且过滤非 https 危险链接
  deferred1.reject(new Error('network_down'));
  await flushMicrotasks();
  assert.equal(h.$('dr-rn-loading').hidden, true);
  assert.equal(h.$('dr-rn-error').hidden, false);
  assert.match(h.$('dr-rn-error-text').textContent, /network_down/);

  const callsBeforeRetry = h.calls.filter((c) => c.method === 'panel.getReleaseNotes').length;
  h.$('dr-rn-retry').dispatchEvent(new Event('click'));
  h.$('dr-rn-retry').dispatchEvent(new Event('click'));
  assert.equal(h.calls.filter((c) => c.method === 'panel.getReleaseNotes').length, callsBeforeRetry + 1);
  await flushMicrotasks();
  assert.equal(h.$('dr-rn-error').hidden, true);
  assert.equal(h.$('dr-rn-empty').hidden, false);
  assert.equal(h.$('dr-rn-release-link').hidden, true);

  // 通过 cancel 事件关闭并验证焦点归还给原触发按钮
  dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
  await flushMicrotasks();
  assert.equal(dialog.hasAttribute('open'), false);
  assert.equal(h.dom.getActiveElement(), notesBtn);

  // 第三次打开：正常态、版本切换与安全 https 链接
  const versionPill = h.$('dr-version-pill');
  versionPill.focus();
  versionPill.dispatchEvent(new Event('click'));
  await flushMicrotasks();
  assert.equal(h.$('dr-rn-body').hidden, false);
  assert.equal(h.$('dr-rn-release-link').hidden, false);
  assert.equal(h.$('dr-rn-release-link').getAttribute('href'), 'https://github.com/erii0811/TianGong/releases');

  const navBtns = h.$('dr-rn-sidebar').children;
  assert.equal(navBtns.length, 2);
  navBtns[0].dispatchEvent(new Event('click'));
  assert.match(h.$('dr-rn-content').textContent, /结构化发版说明/);
  const secondBtnBefore = h.$('dr-rn-sidebar').children[1];
  secondBtnBefore.focus();
  secondBtnBefore.dispatchEvent(new Event('click'));
  assert.match(h.$('dr-rn-content').textContent, /双核协同/);
  assert.match(h.$('dr-rn-content').textContent, /node scripts\/test\.mjs/);
  // 侧栏切换版本后焦点必须落回重建后的新选中按钮，且仍位于弹窗内部，随后 Escape 仍由弹窗捕获关闭并归还焦点
  const activeAfterSwitch = h.dom.getActiveElement();
  assert.notEqual(activeAfterSwitch, secondBtnBefore);
  assert.equal(activeAfterSwitch.getAttribute('data-version-key'), '0.4.1');
  assert.equal(activeAfterSwitch.getAttribute('aria-current'), 'true');
  assert.equal(dialog.contains(activeAfterSwitch), true);

  const escAfterSwitch = new Event('keydown', { cancelable: true });
  escAfterSwitch.key = 'Escape';
  dialog.dispatchEvent(escAfterSwitch);
  await flushMicrotasks();
  assert.equal(dialog.hasAttribute('open'), false);
  assert.equal(h.dom.getActiveElement(), versionPill);

  // 再次打开并在关闭前让触发按钮脱离文档，验证不得尝试聚焦已断连节点
  versionPill.focus();
  versionPill.dispatchEvent(new Event('click'));
  await flushMicrotasks();
  assert.equal(dialog.hasAttribute('open'), true);
  const focusCountBefore = h.dom.focusLog.length;
  versionPill.isConnected = false;
  h.$('dr-rn-close').dispatchEvent(new Event('click'));
  await flushMicrotasks();
  assert.equal(dialog.hasAttribute('open'), false);
  assert.equal(h.dom.focusLog.length, focusCountBefore);
  assert.equal(h.calls.filter((c) => c.method === 'panel.ackUpdateNotes').length, 0);

  // 卸载时清理全部订阅并移除 <dialog> 节点
  assert.equal(h.listenerCount('update_state_changed'), 1);
  h.unmount();
  assert.equal(h.listenerCount('update_state_changed'), 0);
  assert.equal(h.$('dr-rn-dialog'), null);
});

test('回归：check/apply 异常分支竞态不覆写终态或进行中态、自重启前不抢弹 whats-new、慢 ack 不覆写新状态', async (t) => {
  // 1) applyUpdate 在途推送 completed + needsManualRefresh:false 且随后 RPC 断连 reject：不得抢弹且不得覆写为 failed
  const applyDeferred = createDeferred();
  const h1 = mountPanelHarness({
    handlers: {
      'panel.getState': async () => ({
        ok: true,
        plugin: { id: 'dragon-rider', version: '0.4.1' },
        settings: makeDefaultSettings(),
        modelCatalog: [],
        trustedWorkspaces: [],
        doctorWorkspaces: [],
        updateState: {
          forkOrigin: 'dragon-rider',
          status: 'available',
          currentVersion: '0.4.1',
          latestVersion: '0.6.0',
          canInstall: true,
        },
      }),
      'panel.applyUpdate': () => applyDeferred.promise,
    },
  });
  t.after(h1.unmount);
  await flushMicrotasks();

  h1.$('dr-btn-apply-update').dispatchEvent(new Event('click'));
  h1.emit('update_state_changed', {
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'completed',
      currentVersion: '0.4.1',
      latestVersion: '0.6.0',
      restarted: true,
      needsManualRefresh: false,
      pendingReleaseNotes: { fromVersion: '0.4.1', toVersion: '0.6.0', source: 'manual' },
    },
  });
  await flushMicrotasks();
  assert.equal(Boolean(h1.$('dr-rn-dialog')?.open), false, 'installing phase must suppress auto whats-new modal');
  assert.equal(h1.calls.filter((c) => c.method === 'panel.getReleaseNotes').length, 0);

  applyDeferred.reject(new Error('bridge disconnected during restart'));
  await flushMicrotasks();
  assert.equal(h1.$('dr-upd-status-label').textContent, '更新已完成', 'catch must not overwrite completed state');
  assert.notEqual(h1.$('dr-toast').getAttribute('data-tone'), 'error', 'completed state must not show error toast');

  // 2) checkUpdate 在途收到 downloading 后 reject：不得覆写进行中状态为 failed；无新事件时 reject 正常转 failed
  const checkDeferred1 = createDeferred();
  let checkCall = 0;
  const h2 = mountPanelHarness({
    handlers: {
      'panel.checkUpdate': () => {
        checkCall += 1;
        if (checkCall === 1) return checkDeferred1.promise;
        return Promise.reject(new Error('dns_error'));
      },
    },
  });
  t.after(h2.unmount);
  await flushMicrotasks();

  h2.$('dr-btn-check-update').dispatchEvent(new Event('click'));
  h2.emit('update_state_changed', {
    updateState: { forkOrigin: 'dragon-rider', status: 'downloading', currentVersion: '0.4.1', latestVersion: '0.6.0' },
  });
  checkDeferred1.reject(new Error('rpc timeout'));
  await flushMicrotasks();
  assert.equal(h2.$('dr-upd-status-label').textContent, '下载中', 'catch must not overwrite active downloading state');

  // 回归到空闲后再次检查报错应正常进入 failed
  h2.emit('update_state_changed', {
    updateState: { forkOrigin: 'dragon-rider', status: 'idle', currentVersion: '0.4.1' },
  });
  h2.$('dr-btn-check-update').dispatchEvent(new Event('click'));
  await flushMicrotasks();
  assert.equal(h2.$('dr-upd-status-label').textContent, '更新失败');
  assert.match(h2.$('dr-upd-message').textContent, /dns_error/);

  // 3) 慢 ackUpdateNotes 不覆写期间到来的新 updateState，且不重置 willSelfRestartPending
  const ackDeferred1 = createDeferred();
  let ackCount = 0;
  const h3 = mountPanelHarness({
    handlers: {
      'panel.getReleaseNotes': async () => ({
        ok: true,
        currentVersion: '0.5.0',
        pendingReleaseNotes: { fromVersion: '0.4.1', toVersion: '0.5.0', source: 'auto' },
        entries: [{ version: '0.5.0', date: '2026-05-01', summary: 'v0.5.0 说明', body: '', sections: [] }],
        highlightVersions: ['0.5.0'],
        releaseUrl: 'https://github.com/erii0811/TianGong/releases/tag/v0.5.0',
      }),
      'panel.ackUpdateNotes': () => {
        ackCount += 1;
        if (ackCount === 1) return ackDeferred1.promise;
        return Promise.resolve({
          ok: true,
          updateState: {
            forkOrigin: 'dragon-rider',
            status: 'current',
            currentVersion: '0.5.1',
            latestVersion: '0.5.1',
            pendingReleaseNotes: null,
            lastSeenReleaseNotesVersion: '0.5.1',
          },
        });
      },
    },
  });
  t.after(h3.unmount);
  await flushMicrotasks();

  h3.emit('update_state_changed', {
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'current',
      currentVersion: '0.5.0',
      pendingReleaseNotes: { fromVersion: '0.4.1', toVersion: '0.5.0', source: 'auto' },
    },
  });
  await flushMicrotasks();
  assert.equal(h3.$('dr-rn-dialog').open, true);

  // 关闭触发慢 ack1
  h3.$('dr-rn-confirm').dispatchEvent(new Event('click'));
  await flushMicrotasks(2);

  // 期间到来新状态 available v0.6.0（同时带有旧 pending 0.5.0）
  h3.emit('update_state_changed', {
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'available',
      currentVersion: '0.5.0',
      latestVersion: '0.6.0',
      canInstall: true,
      pendingReleaseNotes: { fromVersion: '0.4.1', toVersion: '0.5.0', source: 'auto' },
    },
  });

  // 慢 ack1 返回旧的 current v0.5.0 快照
  ackDeferred1.resolve({
    ok: true,
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'current',
      currentVersion: '0.5.0',
      latestVersion: '0.5.0',
      pendingReleaseNotes: null,
      lastSeenReleaseNotesVersion: '0.5.0',
    },
  });
  await flushMicrotasks();
  assert.equal(h3.$('dr-upd-status-label').textContent, '发现新版本', 'stale ack must not overwrite available status');
  assert.equal(h3.$('dr-update-banner').hidden, false);
  assert.equal(h3.$('dr-upd-latest-version').textContent, 'v0.6.0');
  // 后台推送 completed + restarted:true 亦不得抢弹 whats-new
  h3.emit('update_state_changed', {
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'completed',
      currentVersion: '0.5.0',
      latestVersion: '0.6.0',
      restarted: true,
      pendingReleaseNotes: { fromVersion: '0.5.0', toVersion: '0.6.0', source: 'auto' },
    },
  });
  await flushMicrotasks();
  assert.equal(h3.$('dr-rn-dialog').open, false, 'background completed+restarted must suppress auto whats-new');
});

test('回归：whats-new 在 loading/error 态关闭不误 ack，且跨次打开不残留旧 releaseUrl 并严格校验 HTTPS 链接', async (t) => {
  let reqIdx = 0;
  const loadingDeferred = createDeferred();
  const pendingNoFallback = {
    fromVersion: '0.4.1',
    toVersion: '0.5.0',
    source: 'auto',
    notes: '',
  };

  const h = mountPanelHarness({
    handlers: {
      'panel.getReleaseNotes': () => {
        reqIdx += 1;
        // 1: whats-new loading 态提前关闭
        if (reqIdx === 1) return loadingDeferred.promise;
        // 2: whats-new error 态关闭
        if (reqIdx === 2) return Promise.reject(new Error('fetch_failed'));
        // 3: history 成功并带合法含空白 URL（应 trim 后写入 href）
        if (reqIdx === 3) {
          return Promise.resolve({
            ok: true,
            currentVersion: '0.5.0',
            pendingReleaseNotes: pendingNoFallback,
            entries: [{ version: '0.5.0', date: '2026-05-01', summary: '正式说明', body: '', sections: [] }],
            highlightVersions: ['0.5.0'],
            releaseUrl: '  https://github.com/erii0811/TianGong/releases/tag/v0.5.0  ',
          });
        }
        // 4: 再次打开失败，不得残留上次的 releaseUrl
        if (reqIdx === 4) return Promise.reject(new Error('second_open_failed'));
        // 5: 含 userinfo 的 https URL 必须被拦截
        return Promise.resolve({
          ok: true,
          currentVersion: '0.5.0',
          pendingReleaseNotes: null,
          entries: [{ version: '0.5.0', date: '2026-05-01', summary: '链接测试', body: '', sections: [] }],
          highlightVersions: [],
          releaseUrl: 'https://user:secret@github.com/erii0811/TianGong/releases',
        });
      },
    },
  });
  t.after(h.unmount);
  await flushMicrotasks();

  // 1) loading 态关闭 whats-new -> 严禁调用 ackUpdateNotes
  h.emit('update_state_changed', {
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'current',
      currentVersion: '0.5.0',
      pendingReleaseNotes: pendingNoFallback,
    },
  });
  await flushMicrotasks(2);
  const dialog = h.$('dr-rn-dialog');
  assert.equal(dialog.open, true);
  assert.equal(dialog.getAttribute('closedby'), 'closerequest');
  assert.equal(h.$('dr-rn-loading').hidden, false);
  assert.equal(h.$('dr-rn-confirm').textContent, '关闭', 'whats-new loading state must label confirm button as 关闭');
  h.$('dr-rn-close').dispatchEvent(new Event('click'));
  await flushMicrotasks();
  assert.equal(h.calls.filter((c) => c.method === 'panel.ackUpdateNotes').length, 0, 'loading close must not ack');
  assert.equal(h.$('dr-version-hint').textContent, '新说明');

  // 2) error 态关闭 whats-new -> 按钮文案为「关闭」且严禁调用 ackUpdateNotes
  h.$('dr-version-pill').dispatchEvent(new Event('click'));
  await flushMicrotasks();
  assert.equal(h.$('dr-rn-error').hidden, false);
  assert.equal(h.$('dr-rn-confirm').textContent, '关闭', 'whats-new error state must label confirm button as 关闭');
  h.$('dr-rn-close').dispatchEvent(new Event('click'));
  await flushMicrotasks();
  assert.equal(h.calls.filter((c) => c.method === 'panel.ackUpdateNotes').length, 0, 'error close must not ack');

  // 3) ready 态关闭 whats-new -> 按钮文案变为「知道了」、校验 trimmed href 并正常 ack 一次
  h.$('dr-version-pill').dispatchEvent(new Event('click'));
  await flushMicrotasks();
  assert.equal(h.$('dr-rn-body').hidden, false);
  assert.equal(h.$('dr-rn-confirm').textContent, '知道了', 'whats-new ready state must label confirm button as 知道了');
  assert.equal(h.$('dr-rn-release-link').hidden, false);
  assert.equal(
    h.$('dr-rn-release-link').getAttribute('href'),
    'https://github.com/erii0811/TianGong/releases/tag/v0.5.0'
  );
  h.$('dr-rn-confirm').dispatchEvent(new Event('click'));
  await flushMicrotasks();
  assert.equal(h.calls.filter((c) => c.method === 'panel.ackUpdateNotes').length, 1);

  // 4) 再次打开失败时不得残留第 3 次的 releaseUrl
  h.$('dr-btn-release-notes').dispatchEvent(new Event('click'));
  await flushMicrotasks();
  assert.equal(h.$('dr-rn-error').hidden, false);
  assert.equal(h.$('dr-rn-release-link').hidden, true, 'must not leak previous open releaseUrl on error');
  assert.equal(h.$('dr-rn-release-link').getAttribute('href'), null);
  h.$('dr-rn-close').dispatchEvent(new Event('click'));
  await flushMicrotasks();

  // 5) 带 userinfo 的 https URL 必须被拒绝
  h.$('dr-btn-release-notes').dispatchEvent(new Event('click'));
  await flushMicrotasks();
  assert.equal(h.$('dr-rn-body').hidden, false);
  assert.equal(h.$('dr-rn-release-link').hidden, true, 'https URL with userinfo must be rejected');

  // 6) whats-new 传入纯空白 pending.notes 且拉取失败时必须进入错误态而非正文态，且关闭不得误 ack
  const hWs = mountPanelHarness({
    version: '0.5.0',
    handlers: {
      'panel.getReleaseNotes': () => Promise.reject(new Error('whitespace_notes_fetch_failed')),
    },
  });
  t.after(hWs.unmount);
  await flushMicrotasks();

  hWs.emit('update_state_changed', {
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'current',
      currentVersion: '0.5.0',
      pendingReleaseNotes: {
        fromVersion: '0.4.1',
        toVersion: '0.5.0',
        source: 'auto',
        notes: '   \n\t  ',
      },
    },
  });
  await flushMicrotasks();
  assert.equal(hWs.$('dr-rn-dialog')?.open, true);
  assert.equal(hWs.$('dr-rn-error').hidden, false, 'whitespace-only notes must fall into error state on fetch failure');
  assert.equal(hWs.$('dr-rn-body').hidden, true, 'whitespace-only notes must not render body on fetch failure');
  hWs.$('dr-rn-close').dispatchEvent(new Event('click'));
  await flushMicrotasks();
  assert.equal(
    hWs.calls.filter((c) => c.method === 'panel.ackUpdateNotes').length,
    0,
    'closing whitespace-notes error dialog must not ack'
  );

  // 释放未决 promise 避免悬空
  loadingDeferred.resolve({ ok: true, currentVersion: '0.5.0', pendingReleaseNotes: null, entries: [], highlightVersions: [], releaseUrl: '' });
});

test('回归：installing/willSelfRestartPending 期间慢 getState 不覆写不抢弹，新版进程 completed+restarted 正常弹 whats-new 且展示已完成文案', async (t) => {
  // (a1) installing 期间发起刷新，慢 panel.getState 返回 completed + pendingReleaseNotes 不得覆写状态且不得抢弹
  const applyDeferred = createDeferred();
  let slowRefreshDeferred = null;
  const h1 = mountPanelHarness({
    version: '0.4.1',
    handlers: {
      'panel.getState': () => {
        if (slowRefreshDeferred) return slowRefreshDeferred.promise;
        return Promise.resolve({
          ok: true,
          plugin: { id: 'dragon-rider', version: '0.4.1' },
          settings: makeDefaultSettings(),
          modelCatalog: [],
          trustedWorkspaces: [],
          doctorWorkspaces: [],
          updateState: {
            forkOrigin: 'dragon-rider',
            status: 'available',
            currentVersion: '0.4.1',
            latestVersion: '0.6.0',
            canInstall: true,
          },
        });
      },
      'panel.applyUpdate': () => applyDeferred.promise,
    },
  });
  t.after(h1.unmount);
  await flushMicrotasks();

  h1.$('dr-btn-apply-update').dispatchEvent(new Event('click'));
  slowRefreshDeferred = createDeferred();
  h1.$('dr-btn-refresh').dispatchEvent(new Event('click'));
  slowRefreshDeferred.resolve({
    ok: true,
    plugin: { id: 'dragon-rider', version: '0.4.1' },
    settings: makeDefaultSettings(),
    modelCatalog: [],
    trustedWorkspaces: [],
    doctorWorkspaces: [],
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'completed',
      currentVersion: '0.4.1',
      latestVersion: '0.6.0',
      restarted: true,
      needsManualRefresh: false,
      pendingReleaseNotes: { fromVersion: '0.4.1', toVersion: '0.6.0', source: 'manual' },
    },
  });
  await flushMicrotasks();
  assert.equal(h1.$('dr-upd-status-label').textContent, '发现新版本', 'installing phase must ignore slow getState updateState');
  assert.equal(Boolean(h1.$('dr-rn-dialog')?.open), false, 'installing phase must not open whats-new via getState');

  // (a2) applyUpdate 返回 willSelfRestart: true 后，后续刷新 getState 亦不得抢弹且保持重启提示
  slowRefreshDeferred = null;
  applyDeferred.resolve({
    ok: true,
    applied: true,
    willSelfRestart: true,
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'completed',
      currentVersion: '0.4.1',
      latestVersion: '0.6.0',
      restarted: true,
      needsManualRefresh: false,
      pendingReleaseNotes: { fromVersion: '0.4.1', toVersion: '0.6.0', source: 'manual' },
    },
  });
  await flushMicrotasks();
  assert.equal(Boolean(h1.$('dr-rn-dialog')?.open), false);
  assert.match(h1.$('dr-upd-message').textContent, /正在重启新版龙骑士控制台/);

  slowRefreshDeferred = createDeferred();
  h1.$('dr-btn-refresh').dispatchEvent(new Event('click'));
  slowRefreshDeferred.resolve({
    ok: true,
    plugin: { id: 'dragon-rider', version: '0.4.1' },
    settings: makeDefaultSettings(),
    modelCatalog: [],
    trustedWorkspaces: [],
    doctorWorkspaces: [],
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'completed',
      currentVersion: '0.4.1',
      latestVersion: '0.6.0',
      restarted: true,
      needsManualRefresh: false,
      pendingReleaseNotes: { fromVersion: '0.4.1', toVersion: '0.6.0', source: 'manual' },
    },
  });
  await flushMicrotasks();
  assert.equal(Boolean(h1.$('dr-rn-dialog')?.open), false, 'willSelfRestartPending must suppress whats-new on refresh');
  assert.match(h1.$('dr-upd-message').textContent, /正在重启新版龙骑士控制台/);

  // (a3) 旧版本进程（0.4.1）独立加载到 completed + needsManualRefresh:false + pending 0.6.0 时不抢弹
  const hOld = mountPanelHarness({
    version: '0.4.1',
    handlers: {
      'panel.getState': async () => ({
        ok: true,
        plugin: { id: 'dragon-rider', version: '0.4.1' },
        settings: makeDefaultSettings(),
        modelCatalog: [],
        trustedWorkspaces: [],
        doctorWorkspaces: [],
        updateState: {
          forkOrigin: 'dragon-rider',
          status: 'completed',
          currentVersion: '0.4.1',
          latestVersion: '0.6.0',
          restarted: true,
          needsManualRefresh: false,
          pendingReleaseNotes: { fromVersion: '0.4.1', toVersion: '0.6.0', source: 'auto' },
        },
      }),
    },
  });
  t.after(hOld.unmount);
  await flushMicrotasks();
  assert.equal(Boolean(hOld.$('dr-rn-dialog')?.open), false, 'old running process must not prematurely open whats-new');
  assert.match(hOld.$('dr-upd-message').textContent, /正在重启新版龙骑士控制台/);

  // (b) 重启后的新版进程（plugin.version === '0.6.0'）加载 completed + currentVersion: '0.6.0' + restarted: true
  //     必须正常弹 whats-new，且状态文案展示「已完成热更新（v0.6.0）。」而非「正在重启...」
  const hNew = mountPanelHarness({
    version: '0.6.0',
    handlers: {
      'panel.getState': async () => ({
        ok: true,
        plugin: { id: 'dragon-rider', version: '0.6.0' },
        settings: makeDefaultSettings(),
        modelCatalog: [],
        trustedWorkspaces: [],
        doctorWorkspaces: [],
        updateState: {
          forkOrigin: 'dragon-rider',
          status: 'completed',
          currentVersion: '0.6.0',
          latestVersion: '0.6.0',
          restarted: true,
          needsManualRefresh: false,
          pendingReleaseNotes: { fromVersion: '0.4.1', toVersion: '0.6.0', source: 'manual' },
        },
      }),
      'panel.getReleaseNotes': async () => ({
        ok: true,
        currentVersion: '0.6.0',
        pendingReleaseNotes: { fromVersion: '0.4.1', toVersion: '0.6.0', source: 'manual' },
        entries: [{ version: '0.6.0', date: '2026-05-03', summary: '新版就绪', body: '', sections: [] }],
        highlightVersions: ['0.6.0'],
        releaseUrl: 'https://github.com/erii0811/TianGong/releases/tag/v0.6.0',
      }),
    },
  });
  t.after(hNew.unmount);
  await flushMicrotasks();
  assert.equal(hNew.$('dr-rn-dialog')?.open, true, 'restarted new process must open whats-new');
  assert.equal(hNew.$('dr-upd-message').textContent, '已完成热更新（v0.6.0）。');
  assert.doesNotMatch(hNew.$('dr-upd-message').textContent, /正在重启/);

  // (c) 首轮 panel.getState 失败时，挂载初渲染已将版本号同步至 options.version
  const hFail = mountPanelHarness({
    version: '0.7.2',
    handlers: {
      'panel.getState': () => Promise.reject(new Error('boot_offline')),
    },
  });
  t.after(hFail.unmount);
  await flushMicrotasks();
  assert.equal(hFail.$('dr-version-text').textContent, 'v0.7.2');
  assert.equal(hFail.$('dr-upd-current-version').textContent, 'v0.7.2');

  // (d) 非自重启安装成功（ok: true, applied: true, willSelfRestart: false + pendingReleaseNotes）必须正常自动弹出 whats-new
  const hManualOk = mountPanelHarness({
    version: '0.4.1',
    handlers: {
      'panel.getState': async () => ({
        ok: true,
        plugin: { id: 'dragon-rider', version: '0.4.1' },
        settings: makeDefaultSettings(),
        modelCatalog: [],
        trustedWorkspaces: [],
        doctorWorkspaces: [],
        updateState: {
          forkOrigin: 'dragon-rider',
          status: 'available',
          currentVersion: '0.4.1',
          latestVersion: '0.6.0',
          canInstall: true,
        },
      }),
      'panel.applyUpdate': async () => ({
        ok: true,
        applied: true,
        willSelfRestart: false,
        updateState: {
          forkOrigin: 'dragon-rider',
          status: 'completed',
          currentVersion: '0.6.0',
          latestVersion: '0.6.0',
          needsManualRefresh: true,
          pendingReleaseNotes: { fromVersion: '0.4.1', toVersion: '0.6.0', source: 'manual' },
        },
      }),
      'panel.getReleaseNotes': async () => ({
        ok: true,
        currentVersion: '0.6.0',
        pendingReleaseNotes: { fromVersion: '0.4.1', toVersion: '0.6.0', source: 'manual' },
        entries: [{ version: '0.6.0', date: '2026-05-03', summary: '非自重启安装成功说明', body: '', sections: [] }],
        highlightVersions: ['0.6.0'],
        releaseUrl: 'https://github.com/erii0811/TianGong/releases/tag/v0.6.0',
      }),
    },
  });
  t.after(hManualOk.unmount);
  await flushMicrotasks();
  hManualOk.$('dr-btn-apply-update').dispatchEvent(new Event('click'));
  await flushMicrotasks();
  assert.equal(hManualOk.$('dr-rn-dialog')?.open, true, 'non-restarting successful apply must auto-open whats-new');
  assert.equal(hManualOk.$('dr-btn-check-update').disabled, false);

  // (e) 安装失败/未生效（applied: false）即使 updateState 残留旧 pendingReleaseNotes，也不得误弹 whats-new
  const hManualFail = mountPanelHarness({
    version: '0.4.1',
    handlers: {
      'panel.getState': async () => ({
        ok: true,
        plugin: { id: 'dragon-rider', version: '0.4.1' },
        settings: makeDefaultSettings(),
        modelCatalog: [],
        trustedWorkspaces: [],
        doctorWorkspaces: [],
        updateState: {
          forkOrigin: 'dragon-rider',
          status: 'available',
          currentVersion: '0.4.1',
          latestVersion: '0.6.0',
          canInstall: true,
        },
      }),
      'panel.applyUpdate': async () => ({
        ok: false,
        applied: false,
        willSelfRestart: false,
        error: 'busy_deferred',
        updateState: {
          forkOrigin: 'dragon-rider',
          status: 'available',
          currentVersion: '0.4.1',
          latestVersion: '0.6.0',
          canInstall: true,
          pendingReleaseNotes: { fromVersion: '0.4.0', toVersion: '0.4.1', source: 'external' },
        },
      }),
    },
  });
  t.after(hManualFail.unmount);
  await flushMicrotasks();
  hManualFail.$('dr-btn-apply-update').dispatchEvent(new Event('click'));
  await flushMicrotasks();
  assert.equal(Boolean(hManualFail.$('dr-rn-dialog')?.open), false, 'failed/unapplied install must not open whats-new');
  assert.match(hManualFail.$('dr-upd-message').textContent, /busy_deferred/);

  // (f) 旧进程（0.4.1）通过 refreshStateAndRuns 加载到 restarted:true（缺省 needsManualRefresh）时不得抢弹 whats-new
  const hOldRestartedOnly = mountPanelHarness({
    version: '0.4.1',
    handlers: {
      'panel.getState': async () => ({
        ok: true,
        plugin: { id: 'dragon-rider', version: '0.4.1' },
        settings: makeDefaultSettings(),
        modelCatalog: [],
        trustedWorkspaces: [],
        doctorWorkspaces: [],
        updateState: {
          forkOrigin: 'dragon-rider',
          status: 'completed',
          currentVersion: '0.4.1',
          latestVersion: '0.6.0',
          restarted: true,
          pendingReleaseNotes: { fromVersion: '0.4.1', toVersion: '0.6.0', source: 'auto' },
        },
      }),
    },
  });
  t.after(hOldRestartedOnly.unmount);
  await flushMicrotasks();
  assert.equal(
    Boolean(hOldRestartedOnly.$('dr-rn-dialog')?.open),
    false,
    'old process with restarted:true and omitted needsManualRefresh must suppress whats-new'
  );
  assert.match(hOldRestartedOnly.$('dr-upd-message').textContent, /正在重启新版龙骑士控制台/);

  // (g) applyUpdate 返回 willSelfRestart:true 且不含 updateState 时，早发晚回的 getState 不得洗掉 willSelfRestartPending
  let staleGetStateDeferred = null;
  const hRestartNoState = mountPanelHarness({
    version: '0.4.1',
    handlers: {
      'panel.getState': () => {
        if (staleGetStateDeferred) return staleGetStateDeferred.promise;
        return Promise.resolve({
          ok: true,
          plugin: { id: 'dragon-rider', version: '0.4.1' },
          settings: makeDefaultSettings(),
          modelCatalog: [],
          trustedWorkspaces: [],
          doctorWorkspaces: [],
          updateState: {
            forkOrigin: 'dragon-rider',
            status: 'available',
            currentVersion: '0.4.1',
            latestVersion: '0.6.0',
            canInstall: true,
          },
        });
      },
      'panel.applyUpdate': async () => ({
        ok: true,
        applied: true,
        willSelfRestart: true,
      }),
    },
  });
  t.after(hRestartNoState.unmount);
  await flushMicrotasks();

  staleGetStateDeferred = createDeferred();
  hRestartNoState.$('dr-btn-refresh').dispatchEvent(new Event('click'));
  hRestartNoState.$('dr-btn-apply-update').dispatchEvent(new Event('click'));
  await flushMicrotasks();
  assert.match(hRestartNoState.$('dr-upd-message').textContent, /正在重启新版龙骑士控制台/);

  staleGetStateDeferred.resolve({
    ok: true,
    plugin: { id: 'dragon-rider', version: '0.4.1' },
    settings: makeDefaultSettings(),
    modelCatalog: [],
    trustedWorkspaces: [],
    doctorWorkspaces: [],
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'available',
      currentVersion: '0.4.1',
      latestVersion: '0.6.0',
      canInstall: true,
    },
  });
  await flushMicrotasks();
  assert.match(
    hRestartNoState.$('dr-upd-message').textContent,
    /正在重启新版龙骑士控制台/,
    'stale getState must not clear willSelfRestartPending after restart-only applyUpdate'
  );

  // (h) 跨版本 pendingReleaseNotes（highlightVersions.length > 1）首次自动弹出 whats-new 默认选中「本次升级汇总」（__upgrade_summary__）
  const hMulti = mountPanelHarness({
    version: '0.6.0',
    handlers: {
      'panel.getState': async () => ({
        ok: true,
        plugin: { id: 'dragon-rider', version: '0.6.0' },
        settings: makeDefaultSettings(),
        modelCatalog: [],
        trustedWorkspaces: [],
        doctorWorkspaces: [],
        updateState: {
          forkOrigin: 'dragon-rider',
          status: 'current',
          currentVersion: '0.6.0',
          latestVersion: '0.6.0',
          pendingReleaseNotes: { fromVersion: '0.4.1', toVersion: '0.6.0', source: 'auto' },
        },
      }),
      'panel.getReleaseNotes': async () => ({
        ok: true,
        currentVersion: '0.6.0',
        pendingReleaseNotes: { fromVersion: '0.4.1', toVersion: '0.6.0', source: 'auto' },
        entries: [
          { version: '0.6.0', date: '2026-05-03', summary: 'v0.6.0 特性', body: '', sections: [] },
          { version: '0.5.0', date: '2026-05-01', summary: 'v0.5.0 特性', body: '', sections: [] },
          { version: '0.4.1', date: '2026-04-20', summary: 'v0.4.1 基础', body: '', sections: [] },
        ],
        highlightVersions: ['0.6.0', '0.5.0'],
        releaseUrl: 'https://github.com/erii0811/TianGong/releases',
      }),
    },
  });
  t.after(hMulti.unmount);
  await flushMicrotasks();
  assert.equal(hMulti.$('dr-rn-dialog')?.open, true);
  const summaryNavBtn = hMulti.$('dr-rn-sidebar').children[0];
  assert.equal(summaryNavBtn.getAttribute('data-version-key'), '__upgrade_summary__');
  assert.equal(summaryNavBtn.getAttribute('aria-current'), 'true');
  assert.match(hMulti.$('dr-rn-content').textContent, /v0\.6\.0 特性/);
  assert.match(hMulti.$('dr-rn-content').textContent, /v0\.5\.0 特性/);

  // (i) panel.applyUpdate 先返回 willSelfRestart: true，随后 update_state_changed 推送延迟自重启失败回退
  //     （status: 'completed', restarted: false, needsManualRefresh: true + pendingReleaseNotes）
  //     必须清零 willSelfRestartPending、文案转为已完成+需手动刷新而非「正在重启」，并正常自动弹出 whats-new
  const hFallback = mountPanelHarness({
    version: '0.4.1',
    handlers: {
      'panel.getState': async () => ({
        ok: true,
        plugin: { id: 'dragon-rider', version: '0.4.1' },
        settings: makeDefaultSettings(),
        modelCatalog: [],
        trustedWorkspaces: [],
        doctorWorkspaces: [],
        updateState: {
          forkOrigin: 'dragon-rider',
          status: 'available',
          currentVersion: '0.4.1',
          latestVersion: '0.6.0',
          canInstall: true,
        },
      }),
      'panel.applyUpdate': async () => ({
        ok: true,
        applied: true,
        willSelfRestart: true,
        updateState: {
          forkOrigin: 'dragon-rider',
          status: 'completed',
          currentVersion: '0.4.1',
          latestVersion: '0.6.0',
          restarted: true,
          needsManualRefresh: false,
          pendingReleaseNotes: { fromVersion: '0.4.1', toVersion: '0.6.0', source: 'manual' },
        },
      }),
      'panel.getReleaseNotes': async () => ({
        ok: true,
        currentVersion: '0.6.0',
        pendingReleaseNotes: { fromVersion: '0.4.1', toVersion: '0.6.0', source: 'manual' },
        entries: [{ version: '0.6.0', date: '2026-05-03', summary: '回退手动刷新说明', body: '', sections: [] }],
        highlightVersions: ['0.6.0'],
        releaseUrl: 'https://github.com/erii0811/TianGong/releases/tag/v0.6.0',
      }),
    },
  });
  t.after(hFallback.unmount);
  await flushMicrotasks();

  hFallback.$('dr-btn-apply-update').dispatchEvent(new Event('click'));
  await flushMicrotasks();
  assert.equal(Boolean(hFallback.$('dr-rn-dialog')?.open), false);
  assert.match(hFallback.$('dr-upd-message').textContent, /正在重启新版龙骑士控制台/);

  hFallback.emit('update_state_changed', {
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'completed',
      currentVersion: '0.4.1',
      latestVersion: '0.6.0',
      restarted: false,
      needsManualRefresh: true,
      sidecarNotice: '延迟自重启失败，已回退为手动刷新',
      pendingReleaseNotes: { fromVersion: '0.4.1', toVersion: '0.6.0', source: 'manual' },
    },
  });
  await flushMicrotasks();
  assert.doesNotMatch(hFallback.$('dr-upd-message').textContent, /正在重启/);
  assert.match(hFallback.$('dr-upd-message').textContent, /已完成热更新（v0\.6\.0）。/);
  assert.match(hFallback.$('dr-upd-message').textContent, /请刷新面板或重启 Antigravity 客户端/);
  assert.equal(hFallback.$('dr-rn-dialog')?.open, true, 'restart fallback must release suppression and open whats-new');
});

test('回归：checkUpdate 与 applyUpdate 迟到 resolve 不回退并发推进态且不误拦自身状态推进', async (t) => {
  // (a) checkUpdate 期间收到自身 checking 推送后返回 available：正常更新为「发现新版本」且清零已关闭横幅状态
  const checkSelfDeferred = createDeferred();
  const hA = mountPanelHarness({
    version: '0.4.1',
    handlers: {
      'panel.getState': async () => ({
        ok: true,
        plugin: { id: 'dragon-rider', version: '0.4.1' },
        settings: makeDefaultSettings(),
        modelCatalog: [],
        trustedWorkspaces: [],
        doctorWorkspaces: [],
        updateState: {
          forkOrigin: 'dragon-rider',
          status: 'available',
          currentVersion: '0.4.1',
          latestVersion: '0.6.0',
          canInstall: true,
        },
      }),
      'panel.checkUpdate': () => checkSelfDeferred.promise,
    },
  });
  t.after(hA.unmount);
  await flushMicrotasks();

  hA.$('dr-banner-dismiss').dispatchEvent(new Event('click'));
  assert.equal(hA.$('dr-update-banner').hidden, true);
  hA.$('dr-btn-check-update').dispatchEvent(new Event('click'));
  hA.emit('update_state_changed', {
    updateState: { forkOrigin: 'dragon-rider', status: 'checking', currentVersion: '0.4.1' },
  });
  assert.equal(hA.$('dr-upd-status-label').textContent, '检查中');

  checkSelfDeferred.resolve({
    ok: true,
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'available',
      currentVersion: '0.4.1',
      latestVersion: '0.6.0',
      canInstall: true,
    },
  });
  await flushMicrotasks();
  assert.equal(hA.$('dr-upd-status-label').textContent, '发现新版本');
  assert.equal(hA.$('dr-update-banner').hidden, false, 'self checking -> available must clear dismissedBannerVersion');
  assert.match(hA.$('dr-toast').textContent, /发现新版本 v0\.6\.0/);

  // (b) checkUpdate 期间收到并发 downloading / installing 推送后迟到返回 available：保持安装进行态、不重置已关闭横幅且不弹发现新版本 toast
  for (const [concurrentStatus, expectedLabel] of [
    ['downloading', '下载中'],
    ['installing', '安装中'],
  ]) {
    const checkLateDeferred = createDeferred();
    const hB = mountPanelHarness({
      version: '0.4.1',
      handlers: {
        'panel.getState': async () => ({
          ok: true,
          plugin: { id: 'dragon-rider', version: '0.4.1' },
          settings: makeDefaultSettings(),
          modelCatalog: [],
          trustedWorkspaces: [],
          doctorWorkspaces: [],
          updateState: {
            forkOrigin: 'dragon-rider',
            status: 'available',
            currentVersion: '0.4.1',
            latestVersion: '0.6.0',
            canInstall: true,
          },
        }),
        'panel.checkUpdate': () => checkLateDeferred.promise,
      },
    });
    t.after(hB.unmount);
    await flushMicrotasks();

    hB.$('dr-banner-dismiss').dispatchEvent(new Event('click'));
    assert.equal(hB.$('dr-update-banner').hidden, true);
    hB.$('dr-btn-check-update').dispatchEvent(new Event('click'));
    hB.emit('update_state_changed', {
      updateState: {
        forkOrigin: 'dragon-rider',
        status: concurrentStatus,
        currentVersion: '0.4.1',
        latestVersion: '0.6.0',
      },
    });
    assert.equal(hB.$('dr-upd-status-label').textContent, expectedLabel);

    checkLateDeferred.resolve({
      ok: true,
      updateState: {
        forkOrigin: 'dragon-rider',
        status: 'available',
        currentVersion: '0.4.1',
        latestVersion: '0.6.0',
        canInstall: true,
      },
    });
    await flushMicrotasks();
    assert.equal(hB.$('dr-upd-status-label').textContent, expectedLabel);
    assert.equal(hB.$('dr-toast').hidden, true, `superseded checkUpdate during ${concurrentStatus} must not toast`);

    // 后续再次收到同版本 available 仍应保持横幅收起（证明 dismissedBannerVersion 未被清零）
    hB.emit('update_state_changed', {
      updateState: {
        forkOrigin: 'dragon-rider',
        status: 'available',
        currentVersion: '0.4.1',
        latestVersion: '0.6.0',
        canInstall: true,
      },
    });
    assert.equal(hB.$('dr-update-banner').hidden, true, 'dismissedBannerVersion must remain preserved');
  }

  // (c) checkUpdate 期间收到并发 completed 推送后迟到返回 available：保持「更新已完成」、不回退且不弹 toast
  const checkCompletedDeferred = createDeferred();
  const hC = mountPanelHarness({
    version: '0.4.1',
    handlers: {
      'panel.checkUpdate': () => checkCompletedDeferred.promise,
    },
  });
  t.after(hC.unmount);
  await flushMicrotasks();

  hC.$('dr-btn-check-update').dispatchEvent(new Event('click'));
  hC.emit('update_state_changed', {
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'completed',
      currentVersion: '0.4.1',
      latestVersion: '0.6.0',
      restarted: true,
    },
  });
  checkCompletedDeferred.resolve({
    ok: true,
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'available',
      currentVersion: '0.4.1',
      latestVersion: '0.6.0',
      canInstall: true,
    },
  });
  await flushMicrotasks();
  assert.equal(hC.$('dr-upd-status-label').textContent, '更新已完成');
  assert.equal(hC.$('dr-toast').hidden, true, 'superseded checkUpdate after completed must not toast');

  // (d) applyUpdate 期间收到并发 completed 或 installing 推送后迟到返回非终态 available 失败：不回退为「发现新版本」（completed 态不弹 error toast）
  for (const [concurrentStatus, expectedLabel, expectNoToast] of [
    ['completed', '更新已完成', true],
    ['installing', '安装中', false],
  ]) {
    const applyLateDeferred = createDeferred();
    const hD = mountPanelHarness({
      version: '0.4.1',
      handlers: {
        'panel.getState': async () => ({
          ok: true,
          plugin: { id: 'dragon-rider', version: '0.4.1' },
          settings: makeDefaultSettings(),
          modelCatalog: [],
          trustedWorkspaces: [],
          doctorWorkspaces: [],
          updateState: {
            forkOrigin: 'dragon-rider',
            status: 'available',
            currentVersion: '0.4.1',
            latestVersion: '0.6.0',
            canInstall: true,
          },
        }),
        'panel.applyUpdate': () => applyLateDeferred.promise,
      },
    });
    t.after(hD.unmount);
    await flushMicrotasks();

    hD.$('dr-btn-apply-update').dispatchEvent(new Event('click'));
    hD.emit('update_state_changed', {
      updateState: {
        forkOrigin: 'dragon-rider',
        status: concurrentStatus,
        currentVersion: '0.4.1',
        latestVersion: '0.6.0',
        ...(concurrentStatus === 'completed' ? { restarted: true } : {}),
      },
    });
    applyLateDeferred.resolve({
      ok: false,
      applied: false,
      error: '已有更新任务正在执行中',
      updateState: {
        forkOrigin: 'dragon-rider',
        status: 'available',
        currentVersion: '0.4.1',
        latestVersion: '0.6.0',
        canInstall: true,
      },
    });
    await flushMicrotasks();
    assert.equal(hD.$('dr-upd-status-label').textContent, expectedLabel);
    if (expectNoToast) {
      assert.equal(hD.$('dr-toast').hidden, true, 'completed state must not show error toast on late applyUpdate');
    }
  }

  // (e) 自身 applyUpdate 收到 installing 推送后失败返回 rolled-back：正常从「安装中」转入「已安全回滚」并展示错误
  const applyRollbackDeferred = createDeferred();
  const hE = mountPanelHarness({
    version: '0.4.1',
    handlers: {
      'panel.getState': async () => ({
        ok: true,
        plugin: { id: 'dragon-rider', version: '0.4.1' },
        settings: makeDefaultSettings(),
        modelCatalog: [],
        trustedWorkspaces: [],
        doctorWorkspaces: [],
        updateState: {
          forkOrigin: 'dragon-rider',
          status: 'available',
          currentVersion: '0.4.1',
          latestVersion: '0.6.0',
          canInstall: true,
        },
      }),
      'panel.applyUpdate': () => applyRollbackDeferred.promise,
    },
  });
  t.after(hE.unmount);
  await flushMicrotasks();

  hE.$('dr-btn-apply-update').dispatchEvent(new Event('click'));
  hE.emit('update_state_changed', {
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'installing',
      currentVersion: '0.4.1',
      latestVersion: '0.6.0',
    },
  });
  assert.equal(hE.$('dr-upd-status-label').textContent, '安装中');

  applyRollbackDeferred.resolve({
    ok: false,
    applied: false,
    error: '校验失败',
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'rolled-back',
      currentVersion: '0.4.1',
      latestVersion: '0.6.0',
      error: '校验失败',
    },
  });
  await flushMicrotasks();
  assert.equal(hE.$('dr-upd-status-label').textContent, '已安全回滚');
  assert.match(hE.$('dr-upd-message').textContent, /校验失败/);
  assert.equal(hE.$('dr-toast').getAttribute('data-tone'), 'error');
  assert.match(hE.$('dr-toast').textContent, /校验失败/);
  assert.equal(hE.$('dr-btn-check-update').disabled, false);
  assert.equal(hE.$('dr-btn-apply-update').disabled, false);

  // (f) 并发已收到 completed(restarted:true, latestVersion:'0.6.0')，随后 applyUpdate 迟到返回失败态但携带旧 completed(0.5.9)：
  //     不覆写 v0.6.0 / restarted:true 文案、不合并锁错误、不弹 error toast
  const applyStaleCompletedDeferred = createDeferred();
  const hF = mountPanelHarness({
    version: '0.4.1',
    handlers: {
      'panel.getState': async () => ({
        ok: true,
        plugin: { id: 'dragon-rider', version: '0.4.1' },
        settings: makeDefaultSettings(),
        modelCatalog: [],
        trustedWorkspaces: [],
        doctorWorkspaces: [],
        updateState: {
          forkOrigin: 'dragon-rider',
          status: 'available',
          currentVersion: '0.4.1',
          latestVersion: '0.6.0',
          canInstall: true,
        },
      }),
      'panel.applyUpdate': () => applyStaleCompletedDeferred.promise,
    },
  });
  t.after(hF.unmount);
  await flushMicrotasks();

  hF.$('dr-btn-apply-update').dispatchEvent(new Event('click'));
  hF.emit('update_state_changed', {
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'completed',
      currentVersion: '0.4.1',
      latestVersion: '0.6.0',
      restarted: true,
    },
  });
  assert.equal(hF.$('dr-upd-latest-version').textContent, 'v0.6.0');
  assert.match(hF.$('dr-upd-message').textContent, /正在重启新版龙骑士控制台/);

  applyStaleCompletedDeferred.resolve({
    ok: false,
    applied: false,
    willSelfRestart: false,
    error: '已有更新任务正在执行中',
    updateState: {
      forkOrigin: 'dragon-rider',
      status: 'completed',
      currentVersion: '0.4.1',
      latestVersion: '0.5.9',
    },
  });
  await flushMicrotasks();
  assert.equal(hF.$('dr-upd-status-label').textContent, '更新已完成');
  assert.equal(hF.$('dr-upd-latest-version').textContent, 'v0.6.0', 'stale completed must not overwrite v0.6.0');
  assert.match(hF.$('dr-upd-message').textContent, /正在重启新版龙骑士控制台/);
  assert.doesNotMatch(hF.$('dr-upd-message').textContent, /已有更新任务正在执行中/);
  assert.equal(hF.$('dr-toast').hidden, true, 'superseded completed must not show error toast');

  // (g) 尚未收到事件，applyUpdate 返回失败但同步携带 completed(restarted:false, needsManualRefresh:true)：
  //     切入「更新已完成」、消息不含锁错误、不弹 error toast
  const hG = mountPanelHarness({
    version: '0.4.1',
    handlers: {
      'panel.getState': async () => ({
        ok: true,
        plugin: { id: 'dragon-rider', version: '0.4.1' },
        settings: makeDefaultSettings(),
        modelCatalog: [],
        trustedWorkspaces: [],
        doctorWorkspaces: [],
        updateState: {
          forkOrigin: 'dragon-rider',
          status: 'available',
          currentVersion: '0.4.1',
          latestVersion: '0.6.0',
          canInstall: true,
        },
      }),
      'panel.applyUpdate': async () => ({
        ok: false,
        applied: false,
        willSelfRestart: false,
        error: '已有更新任务正在执行中',
        updateState: {
          forkOrigin: 'dragon-rider',
          status: 'completed',
          currentVersion: '0.4.1',
          latestVersion: '0.6.0',
          restarted: false,
          needsManualRefresh: true,
        },
      }),
    },
  });
  t.after(hG.unmount);
  await flushMicrotasks();

  hG.$('dr-btn-apply-update').dispatchEvent(new Event('click'));
  await flushMicrotasks();
  assert.equal(hG.$('dr-upd-status-label').textContent, '更新已完成');
  assert.match(hG.$('dr-upd-message').textContent, /已完成热更新（v0\.6\.0）。/);
  assert.match(hG.$('dr-upd-message').textContent, /请刷新面板或重启 Antigravity 客户端/);
  assert.doesNotMatch(hG.$('dr-upd-message').textContent, /已有更新任务正在执行中/);
  assert.equal(hG.$('dr-toast').hidden, true, 'synced completed must not show error toast');

  // (h) checkUpdate 推自身 checking 后 reject：退出「检查中」进入「更新失败」且检查按钮恢复可点击
  const checkRejectDeferred = createDeferred();
  const hH = mountPanelHarness({
    version: '0.4.1',
    handlers: {
      'panel.checkUpdate': () => checkRejectDeferred.promise,
    },
  });
  t.after(hH.unmount);
  await flushMicrotasks();

  hH.$('dr-btn-check-update').dispatchEvent(new Event('click'));
  hH.emit('update_state_changed', {
    updateState: { forkOrigin: 'dragon-rider', status: 'checking', currentVersion: '0.4.1' },
  });
  assert.equal(hH.$('dr-upd-status-label').textContent, '检查中');
  assert.equal(hH.$('dr-btn-check-update').disabled, true);

  checkRejectDeferred.reject(new Error('check_timeout'));
  await flushMicrotasks();
  assert.equal(hH.$('dr-upd-status-label').textContent, '更新失败');
  assert.match(hH.$('dr-upd-message').textContent, /check_timeout/);
  assert.equal(hH.$('dr-btn-check-update').disabled, false);
  assert.equal(hH.$('dr-btn-check-update').getAttribute('aria-busy'), null);
});

test('回归：弹窗错误态重试焦点闭环与 history 原地切入 whats-new 重聚焦 dialog 容器', async (t) => {
  // 1) history 模式错误态：焦点位于 #dr-rn-retry 点击重试 -> 加载中安全迁焦 #dr-rn-dialog -> 再失败归还 #dr-rn-retry -> 成功归焦 #dr-rn-confirm
  let histCall = 0;
  let histDeferred = null;
  const hHist = mountPanelHarness({
    version: '0.4.1',
    handlers: {
      'panel.getReleaseNotes': () => {
        histCall += 1;
        if (histCall === 1) return Promise.reject(new Error('first_fail'));
        if (histCall === 2) {
          histDeferred = createDeferred();
          return histDeferred.promise;
        }
        histDeferred = createDeferred();
        return histDeferred.promise;
      },
    },
  });
  t.after(hHist.unmount);
  await flushMicrotasks();

  hHist.$('dr-btn-release-notes').dispatchEvent(new Event('click'));
  await flushMicrotasks();
  const histDialog = hHist.$('dr-rn-dialog');
  const histRetry = hHist.$('dr-rn-retry');
  const histConfirm = hHist.$('dr-rn-confirm');
  assert.equal(hHist.$('dr-rn-error').hidden, false);

  histRetry.focus();
  assert.equal(hHist.dom.getActiveElement(), histRetry);
  histRetry.dispatchEvent(new Event('click'));
  await flushMicrotasks(2);
  assert.equal(hHist.$('dr-rn-loading').hidden, false);
  assert.equal(hHist.dom.getActiveElement(), histDialog, 'loading retry must move focus safely to <dialog>');

  histDeferred.reject(new Error('second_fail'));
  await flushMicrotasks();
  assert.equal(hHist.$('dr-rn-error').hidden, false);
  assert.equal(hHist.dom.getActiveElement(), histRetry, 'failed retry must return focus to #dr-rn-retry');

  histRetry.dispatchEvent(new Event('click'));
  await flushMicrotasks(2);
  assert.equal(hHist.dom.getActiveElement(), histDialog);
  histDeferred.resolve({
    ok: true,
    currentVersion: '0.4.1',
    pendingReleaseNotes: null,
    entries: [{ version: '0.4.1', date: '2026-04-20', summary: '重试成功', body: '', sections: [] }],
    highlightVersions: [],
    releaseUrl: 'https://github.com/erii0811/TianGong/releases',
  });
  await flushMicrotasks();
  assert.equal(hHist.$('dr-rn-body').hidden, false);
  assert.equal(hHist.dom.getActiveElement(), histConfirm, 'history retry success must focus #dr-rn-confirm');

  // 2) whats-new 模式错误态重试成功后，焦点必须保持在 #dr-rn-dialog（绝不交给 #dr-rn-confirm 防误按 Enter ack）
  let wnCall = 0;
  let wnDeferred = null;
  const pendingNoNotes = { fromVersion: '0.4.1', toVersion: '0.6.0', source: 'auto', notes: '' };
  const hWn = mountPanelHarness({
    version: '0.6.0',
    handlers: {
      'panel.getState': async () => ({
        ok: true,
        plugin: { id: 'dragon-rider', version: '0.6.0' },
        settings: makeDefaultSettings(),
        modelCatalog: [],
        trustedWorkspaces: [],
        doctorWorkspaces: [],
        updateState: {
          forkOrigin: 'dragon-rider',
          status: 'current',
          currentVersion: '0.6.0',
          latestVersion: '0.6.0',
          pendingReleaseNotes: pendingNoNotes,
        },
      }),
      'panel.getReleaseNotes': () => {
        wnCall += 1;
        if (wnCall === 1) return Promise.reject(new Error('wn_fail'));
        wnDeferred = createDeferred();
        return wnDeferred.promise;
      },
    },
  });
  t.after(hWn.unmount);
  await flushMicrotasks();

  const wnDialog = hWn.$('dr-rn-dialog');
  const wnRetry = hWn.$('dr-rn-retry');
  assert.equal(hWn.$('dr-rn-error').hidden, false);
  wnRetry.focus();
  wnRetry.dispatchEvent(new Event('click'));
  await flushMicrotasks(2);
  assert.equal(hWn.dom.getActiveElement(), wnDialog);

  wnDeferred.resolve({
    ok: true,
    currentVersion: '0.6.0',
    pendingReleaseNotes: pendingNoNotes,
    entries: [{ version: '0.6.0', date: '2026-05-03', summary: '新版说明', body: '', sections: [] }],
    highlightVersions: ['0.6.0'],
    releaseUrl: 'https://github.com/erii0811/TianGong/releases/tag/v0.6.0',
  });
  await flushMicrotasks();
  assert.equal(hWn.$('dr-rn-body').hidden, false);
  assert.equal(hWn.dom.getActiveElement(), wnDialog, 'whats-new retry success must keep focus on <dialog>');

  // 3) 弹窗在 history 模式已打开且焦点位于 #dr-rn-confirm 时，原地以 mode:'whats-new' 重开，焦点必须切回 #dr-rn-dialog
  const dom = createRichDomEnv({ supportShowModal: true });
  const modalCtx = {
    document: dom.doc,
    setTimeout,
    clearTimeout,
    URL,
    Event,
    EventTarget,
    Promise,
    Date,
    Array,
    Object,
    Set,
    RegExp,
    String,
    Boolean,
  };
  runInNewContext(MODAL_BUNDLE_CODE, modalCtx);
  const modal = modalCtx.rnModal.createReleaseNotesModal({
    mountRoot: dom.shadowRoot,
    documentRef: dom.doc,
    fetchReleaseNotes: async () => ({
      ok: true,
      currentVersion: '0.6.0',
      pendingReleaseNotes: { fromVersion: '0.4.1', toVersion: '0.6.0', source: 'auto' },
      entries: [{ version: '0.6.0', date: '2026-05-03', summary: '原地切入验证', body: '', sections: [] }],
      highlightVersions: ['0.6.0'],
      releaseUrl: 'https://github.com/erii0811/TianGong/releases/tag/v0.6.0',
    }),
  });
  t.after(() => modal.unmount());

  await modal.open({ mode: 'history' });
  const dlg = dom.shadowRoot.getElementById('dr-rn-dialog');
  const confirmBtn = dom.shadowRoot.getElementById('dr-rn-confirm');
  assert.equal(dlg.open, true);
  assert.equal(dom.getActiveElement(), confirmBtn, 'history open should focus confirm button');

  await modal.open({
    mode: 'whats-new',
    pending: { fromVersion: '0.4.1', toVersion: '0.6.0', source: 'auto' },
  });
  assert.equal(dlg.open, true);
  assert.equal(modal.getMode(), 'whats-new');
  assert.equal(dom.getActiveElement(), dlg, 'in-place history -> whats-new must refocus <dialog>');
});

test('最小 Element 存根兼容（对齐 test/swarm-ui.test.mjs 环境无报错）', async (t) => {
  const minimalTemplateAst = [...INDEX_HTML.matchAll(/<(form|div|button|p|input|select|textarea)\b[^>]*\bid="([^"]+)"/g)]
    .map(([, tag, id]) => ({ tag, attrs: { id } }));

  class MinimalElement extends EventTarget {
    children = [];
    style = {};
    value = '';
    setAttribute(key, value) { this[key] = value; }
    removeAttribute(key) { delete this[key]; }
    appendChild(node) { this.children.push(node); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren() { this.children = []; this.value = ''; }
    querySelectorAll() { return []; }
    getElementById(id) {
      if (this.id === id) return this;
      for (const child of this.children) {
        const found = child.getElementById(id);
        if (found) return found;
      }
    }
  }

  const context = {
    document: { createElement: () => new MinimalElement() },
    setTimeout,
    clearTimeout,
  };
  runInNewContext(BUNDLE_CODE, context);

  const shadowRoot = new MinimalElement();
  const listeners = new Map();
  let submittedSettings = null;
  let ackedVersion = '';

  const unmount = context.panel.mountDragonRiderPanel(
    { shadowRoot },
    {
      templateAst: minimalTemplateAst,
      stylesCss: '',
      onEvent(name, fn) {
        listeners.set(name, fn);
      },
      async callHost(method, params) {
        if (method === 'panel.getState') {
          return {
            ok: true,
            plugin: { version: '0.4.1' },
            settings: makeDefaultSettings(),
            modelCatalog: [],
            trustedWorkspaces: [],
            doctorWorkspaces: [],
          };
        }
        if (method === 'panel.catRideDragonRuns') {
          return { ok: true, runs: [], summary: { total: 0, running: 0, pending: 0, cleanupPending: 0 } };
        }
        if (method === 'panel.saveSettings') {
          submittedSettings = params.settings;
          return { ok: true, settings: params.settings };
        }
        if (method === 'panel.checkUpdate') {
          return { ok: true, updateState: { status: 'current', currentVersion: '0.4.1', latestVersion: '0.4.1' } };
        }
        if (method === 'panel.getReleaseNotes') {
          return {
            ok: true,
            currentVersion: '0.5.0',
            pendingReleaseNotes: { toVersion: '0.5.0', source: 'auto' },
            entries: [{ version: '0.5.0', date: '2026-05-01', summary: '兼容测试', body: '- 项 1', sections: [] }],
            highlightVersions: ['0.5.0'],
            releaseUrl: 'https://github.com/erii0811/TianGong/releases',
          };
        }
        if (method === 'panel.ackUpdateNotes') {
          ackedVersion = params.version;
          return { ok: true, updateState: { status: 'current', currentVersion: '0.5.0', pendingReleaseNotes: null } };
        }
        return { ok: true };
      },
    }
  );
  t.after(unmount);

  await flushMicrotasks();

  shadowRoot.getElementById('dr-btn-check-update').dispatchEvent(new Event('click'));
  await flushMicrotasks();

  listeners.get('update_state_changed')({
    updateState: {
      status: 'current',
      currentVersion: '0.5.0',
      pendingReleaseNotes: { toVersion: '0.5.0', source: 'auto' },
    },
  });
  await flushMicrotasks();

  shadowRoot.getElementById('dr-rn-confirm').dispatchEvent(new Event('click'));
  await flushMicrotasks();
  assert.equal(ackedVersion, '0.5.0');

  shadowRoot.getElementById('dr-settings-form').dispatchEvent(new Event('submit', { cancelable: true }));
  await flushMicrotasks();
  assert.equal(submittedSettings.autoUpdate.repository, 'erii0811/TianGong');
});
