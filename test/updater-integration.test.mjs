import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { gzipSync } from 'node:zlib';
import { buildSync } from 'esbuild';
import {
  FORK_ORIGIN,
  FORK_SCHEMA_VERSION,
  PACKAGE_ID,
  PLUGIN_DISPLAY_NAME,
  PLUGIN_ID,
  PLUGIN_REPOSITORY,
  SIDECAR_ID,
  UPSTREAM_REPOSITORY,
} from '../src/core/plugin-meta.mjs';
import {
  DEPLOY_FILES,
  LEGACY_STATIC_RULE_PATH,
  LEGACY_STATIC_RULE_SHA256,
  buildReleaseBundle,
  releaseBundleFilename,
  releaseChecksumFilename,
  sha256Hex,
} from '../src/core/release-package.mjs';
import { DEFAULT_AUTO_UPDATE, getSettingsPath, loadSettings, saveSettings } from '../src/core/settings.mjs';
import {
  getUpdateStatePath,
  readUpdateState,
  reconcileReleaseNotesState,
} from '../src/core/updater.mjs';
import { createDragonPanelRpc } from '../src/sidecar/dragon-panel-rpc.mjs';
import { runCatDragonCli } from '../src/cli/catdragon-cli.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const UI_DIR = new URL('../src/ui/', import.meta.url);
const INDEX_HTML = readFileSync(new URL('index.html', UI_DIR), 'utf8');
const STYLES_CSS = readFileSync(new URL('styles.css', UI_DIR), 'utf8');
const APP_TS = readFileSync(new URL('app.ts', UI_DIR), 'utf8');
const MODAL_TS = readFileSync(new URL('release-notes-modal.ts', UI_DIR), 'utf8');
const SIDECAR_ENTRY_URL = pathToFileURL(join(REPO_ROOT, 'src', 'sidecar', 'main.mjs')).href;

// 内存编译前端控制器（绝不写盘 dist/）
const UI_BUNDLE_CODE = buildSync({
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

const MODEL_CATALOG = [
  { id: 'gemini-4-neon', label: 'Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'gemini-helium', label: 'Helium', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'gemini-4-hydrogen', label: 'Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'gemini-4-carbon', label: 'Carbon', efforts: ['low', 'medium', 'high'] },
];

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
  assert.ok(bodyMatch, 'src/ui/index.html must contain <body>');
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

function makeTempDir(t, prefix = 'dr-e2e-updater-') {
  const baseRoot = (() => {
    try {
      return realpathSync.native(tmpdir());
    } catch {
      return tmpdir();
    }
  })();
  const dir = mkdtempSync(join(baseRoot, prefix));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      // 临时目录清理异常不覆盖用例结论
    }
  });
  return dir;
}

async function waitForCondition(predicate, timeoutMs = 3000, intervalMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return Boolean(await predicate());
}

function seedInstalledPluginDir(pluginRoot, version = '0.4.1') {
  mkdirSync(pluginRoot, { recursive: true });
  for (const rel of DEPLOY_FILES) {
    const abs = join(pluginRoot, ...rel.split('/'));
    mkdirSync(dirname(abs), { recursive: true });
    if (rel === 'plugin.json') {
      writeFileSync(
        abs,
        `${JSON.stringify({
          name: PACKAGE_ID,
          displayName: PLUGIN_DISPLAY_NAME,
          version,
          repository: `https://github.com/${PLUGIN_REPOSITORY}`,
          homepage: `https://github.com/${PLUGIN_REPOSITORY}`,
        }, null, 2)}\n`,
        'utf8',
      );
    } else if (rel === 'hooks.json') {
      writeFileSync(abs, '{"hooks":{}}\n', 'utf8');
    } else if (rel === 'sidecars/dragon-bridge/sidecar.json') {
      writeFileSync(abs, `{"id":"${SIDECAR_ID}","version":"${version}"}\n`, 'utf8');
    } else if (rel === 'CHANGELOG.md') {
      writeFileSync(
        abs,
        `# 更新日志\n\n## v${version}（2026-12-20）\n\n基线版本摘要。\n\n### 修复\n- 独立插件初始基线\n`,
        'utf8',
      );
    } else {
      writeFileSync(abs, `// installed ${rel} v${version}\n`, 'utf8');
    }
  }
}

/**
 * 在隔离临时源码树中写入 package.json + 全量 13 个 DEPLOY_FILES，
 * 调用真实 buildReleaseBundle + gzipSync 生成离线可验的发行包与 .sha256。
 */
function buildRealReleaseArtifacts(baseDir, targetVersion = '0.5.0', {
  repository = PLUGIN_REPOSITORY,
  notes = [
    '龙骑士热更新全链路版本摘要。',
    '',
    '### 新增功能',
    '- 控制台支持离线校验检查更新与一键原子热更新',
    '- 重启后自动展示原生无障碍发版说明弹窗并持久化已读',
    '- 新增 catdragon update status/check/install/notes 确定性命令',
  ].join('\n'),
} = {}) {
  const sourceRoot = join(baseDir, `release-src-${targetVersion}`);
  mkdirSync(sourceRoot, { recursive: true });

  const manifest = {
    name: PACKAGE_ID,
    displayName: PLUGIN_DISPLAY_NAME,
    version: targetVersion,
    repository: `https://github.com/${repository}`,
    homepage: `https://github.com/${repository}`,
  };
  writeFileSync(
    join(sourceRoot, 'package.json'),
    `${JSON.stringify({ name: PACKAGE_ID, version: targetVersion, type: 'module' }, null, 2)}\n`,
    'utf8',
  );

  for (const rel of DEPLOY_FILES) {
    const abs = join(sourceRoot, ...rel.split('/'));
    mkdirSync(dirname(abs), { recursive: true });
    if (rel === 'plugin.json') {
      writeFileSync(abs, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    } else if (rel === 'hooks.json') {
      writeFileSync(abs, `{"schemaVersion":1,"version":"${targetVersion}","hooks":{}}\n`, 'utf8');
    } else if (rel === 'sidecars/dragon-bridge/sidecar.json') {
      writeFileSync(abs, `{"id":"${SIDECAR_ID}","version":"${targetVersion}"}\n`, 'utf8');
    } else if (rel === 'CHANGELOG.md') {
      writeFileSync(
        abs,
        [
          '# 龙骑士更新日志',
          '',
          `## v${targetVersion}（2026-12-23）`,
          '',
          notes,
          '',
          '## v0.4.1（2026-12-20）',
          '',
          '基线版本摘要。',
          '',
          '### 修复',
          '- 独立插件初始基线',
          '',
        ].join('\n'),
        'utf8',
      );
    } else if (rel === 'assets/logo.svg') {
      writeFileSync(abs, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" data-ver="${targetVersion}"></svg>\n`, 'utf8');
    } else {
      writeFileSync(abs, `// dragon-rider release artifact ${rel} v${targetVersion}\n`, 'utf8');
    }
  }

  const bundle = buildReleaseBundle(sourceRoot);
  assert.equal(Object.keys(bundle.files).length, DEPLOY_FILES.length);
  const gzBytes = gzipSync(Buffer.from(JSON.stringify(bundle), 'utf8'));
  const shaHex = sha256Hex(gzBytes);
  const bundleName = releaseBundleFilename(targetVersion);
  const checksumName = releaseChecksumFilename(targetVersion);
  const checksumText = `${shaHex}  ${bundleName}\n`;
  return { bundle, gzBytes, shaHex, bundleName, checksumName, checksumText, notes };
}

function makeMockHttpResponse({ status = 200, body = '', headers = {}, url = '' } = {}) {
  const buf = Buffer.isBuffer(body)
    ? body
    : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  const headerMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
  return {
    status,
    ok: status >= 200 && status < 300,
    url,
    headers: {
      get: (name) => headerMap.get(String(name).toLowerCase()) ?? null,
    },
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
    async text() {
      return buf.toString('utf8');
    },
    async json() {
      return JSON.parse(buf.toString('utf8'));
    },
  };
}

function createOfflineReleaseFetch(release, {
  repository = PLUGIN_REPOSITORY,
  targetVersion = '0.5.0',
  calls = [],
  allowedLoopbackPort = null,
  onLoopbackStop = null,
} = {}) {
  const apiUrl = `https://api.github.com/repos/${repository}/releases/latest`;
  const tag = `v${targetVersion}`;
  const downloadBase = `https://github.com/${repository}/releases/download/${tag}/`;
  const bundleUrl = downloadBase + release.bundleName;
  const checksumUrl = downloadBase + release.checksumName;
  const expectedStopUrl = Number.isInteger(allowedLoopbackPort) && allowedLoopbackPort > 0
    ? `http://127.0.0.1:${allowedLoopbackPort}/runtime/stop`
    : '';

  return async (rawUrl, init = {}) => {
    const url = String(rawUrl);
    calls.push({ url, method: init?.method || 'GET' });
    if (expectedStopUrl && url === expectedStopUrl) {
      if (typeof onLoopbackStop === 'function') {
        onLoopbackStop(url, init);
      }
      return globalThis.fetch(url, init);
    }
    if (url === apiUrl) {
      return makeMockHttpResponse({
        status: 200,
        url,
        headers: { 'content-type': 'application/json' },
        body: {
          tag_name: tag,
          draft: false,
          prerelease: false,
          published_at: '2026-12-23T01:30:00Z',
          body: release.notes,
          assets: [
            { name: release.bundleName, state: 'uploaded', browser_download_url: bundleUrl },
            { name: release.checksumName, state: 'uploaded', browser_download_url: checksumUrl },
          ],
        },
      });
    }
    if (url === checksumUrl) {
      return makeMockHttpResponse({ status: 200, body: release.checksumText, url });
    }
    if (url === bundleUrl) {
      return makeMockHttpResponse({ status: 200, body: release.gzBytes, url });
    }
    throw new Error(`Unexpected external fetch URL in offline e2e test: ${url}`);
  };
}

function createRichDomEnv() {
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
      this.showModalCalls = 0;
      this.closeCalls = 0;

      if (this.tagName === 'DIALOG') {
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
      let cur = this;
      while (cur) {
        if (cur === shadowRoot || cur === docBody) return true;
        cur = cur.parentNode;
      }
      return false;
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
  };
}

function mountPanelWithRealRpc({ rpc, version }) {
  const dom = createRichDomEnv();
  const eventMap = new Map();
  const rpcCalls = [];
  const pending = [];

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
  runInNewContext(UI_BUNDLE_CODE, context);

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
        const snapshot = params === undefined ? {} : structuredClone(params);
        rpcCalls.push({ method, params: snapshot });
        const response = Promise.resolve().then(() => rpc.dispatch(method, snapshot));
        pending.push(response.catch(() => {}));
        return response;
      },
    },
  );

  async function settle() {
    for (let i = 0; i < 24; i += 1) {
      const batch = pending.splice(0);
      if (batch.length > 0) {
        await Promise.all(batch);
      }
      await setImmediate();
      if (pending.length === 0) break;
    }
  }

  return {
    dom,
    rpcCalls,
    unmount,
    settle,
    $: (id) => dom.shadowRoot.getElementById(id),
    emit(eventName, payload) {
      const set = eventMap.get(eventName);
      if (!set) return;
      for (const fn of [...set]) fn(payload);
    },
  };
}

async function spawnIsolatedSidecarProcess(t, { dataDir, pluginRoot, configDir, version = '0.4.1' }) {
  const childCode = [
    'const { startSidecar } = await import(process.env.DR_E2E_SIDECAR_ENTRY);',
    'const sidecar = await startSidecar({',
    '  dataDir: process.env.DR_E2E_DATA_DIR,',
    '  pluginRoot: process.env.DR_E2E_PLUGIN_ROOT,',
    '  configDir: process.env.DR_E2E_CONFIG_DIR,',
    '  version: process.env.DR_E2E_VERSION,',
    '  enableCdp: false,',
    '  enableAutoUpdate: false,',
    '  watchSettings: false,',
    '  registerSignals: false,',
    '});',
    'process.stdout.write(JSON.stringify({',
    '  pid: process.pid,',
    '  port: sidecar.port,',
    '  token: sidecar.token,',
    '  runtimeFilePath: sidecar.runtimeFilePath,',
    '}) + "\\n");',
  ].join('\n');

  const child = spawn(
    process.execPath,
    ['--input-type=module', '-e', childCode],
    {
      cwd: REPO_ROOT,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NODE_NO_WARNINGS: '1',
        PLUGIN_DATA: dataDir,
        DR_E2E_SIDECAR_ENTRY: SIDECAR_ENTRY_URL,
        DR_E2E_DATA_DIR: dataDir,
        DR_E2E_PLUGIN_ROOT: pluginRoot,
        DR_E2E_CONFIG_DIR: configDir,
        DR_E2E_VERSION: version,
      },
    },
  );

  let stderrBuf = '';
  let exited = false;
  let exitInfo = { code: null, signal: null };
  const exitPromise = new Promise((resolveExit) => {
    const markDone = (code, signal) => {
      if (exited) return;
      exited = true;
      exitInfo = { code, signal };
      resolveExit(exitInfo);
    };
    child.once('exit', (code, signal) => markDone(code, signal));
    child.once('error', () => markDone(null, null));
  });

  let killPromise = null;
  const killAndWait = () => {
    if (exited) return Promise.resolve(exitInfo);
    if (killPromise) return killPromise;
    killPromise = (async () => {
      try {
        child.kill('SIGKILL');
      } catch {
        // 已退出忽略
      }
      let waitTimer = null;
      try {
        await Promise.race([
          exitPromise,
          new Promise((resolveWait) => {
            waitTimer = setTimeout(resolveWait, 1000);
            waitTimer.unref?.();
          }),
        ]);
      } finally {
        if (waitTimer) clearTimeout(waitTimer);
      }
      return exitInfo;
    })();
    return killPromise;
  };

  t.after(() => killAndWait());

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk;
  });

  const info = await new Promise((resolveReady, rejectReady) => {
    let stdoutBuf = '';
    let settled = false;

    const cleanupStartup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.off('exit', onEarlyExit);
      child.off('error', onSpawnError);
    };

    const failStartup = (err) => {
      if (settled) return;
      settled = true;
      cleanupStartup();
      void killAndWait().finally(() => rejectReady(err));
    };

    const onEarlyExit = (code, signal) => {
      failStartup(new Error(`Isolated startSidecar exited early (code=${code}, signal=${signal}); stderr=${stderrBuf}`));
    };

    const onSpawnError = (err) => {
      failStartup(new Error(`Isolated startSidecar spawn error: ${err?.message || err}; stderr=${stderrBuf}`));
    };

    const onData = (chunk) => {
      stdoutBuf += chunk;
      const nl = stdoutBuf.indexOf('\n');
      if (nl === -1) return;
      const line = stdoutBuf.slice(0, nl).trim();
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        failStartup(new Error(`Invalid sidecar boot line "${line}": ${err?.message || err}`));
        return;
      }
      if (settled) return;
      settled = true;
      cleanupStartup();
      resolveReady(parsed);
    };

    const timer = setTimeout(() => {
      failStartup(new Error(`Isolated startSidecar timed out; stderr=${stderrBuf}`));
    }, 8000);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', onData);
    child.once('exit', onEarlyExit);
    child.once('error', onSpawnError);
  });

  return {
    ...info,
    child,
    exitPromise,
    killAndWait,
    hasExited: () => exited,
    getExitInfo: () => exitInfo,
  };
}

test('E2E-1: UI <-> 真实 createDragonPanelRpc <-> 真实 updater.mjs 完整热更新生命周期闭环', async (t) => {
  const baseDir = makeTempDir(t, 'dr-e2e-lifecycle-');
  const dataDir = join(baseDir, 'data');
  const pluginRoot = join(baseDir, 'plugin');
  mkdirSync(dataDir, { recursive: true });
  seedInstalledPluginDir(pluginRoot, '0.4.1');

  // 预置既有 M3 与 Swarm 配置，验证更新配置持久化绝不破坏既有字段
  saveSettings({
    enabled: true,
    geminiModel: 'gemini-3-pro',
    modules: {
      quotaGuard: {
        modelRouting: {
          workflowModel: 'gemini-4-neon-high',
          readOnlySubagentTypes: ['research', 'browser'],
          roles: {
            lightReviewer: 'gemini-4-carbon-medium',
            codeReviewer: 'gemini-4-neon-high',
          },
        },
      },
      catRideDragon: {
        enabled: true,
        roleSwitchEnabled: true,
        defaultWorkspaceMode: 'worktree',
        defaultModel: 'gpt-5-codex',
        defaultReasoningEffort: 'high',
        maxRounds: 4,
        extraDenyReadGlobs: ['secrets/**', '**/*.pem'],
      },
    },
  }, { dataDir });

  // 使用真实 buildReleaseBundle + gzipSync 生成 0.5.0 发行包与 .sha256
  const release = buildRealReleaseArtifacts(baseDir, '0.5.0');
  const fetchCalls = [];
  const fetchImpl = createOfflineReleaseFetch(release, { calls: fetchCalls, targetVersion: '0.5.0' });

  const broadcastedStatuses = [];
  const restartEvents = [];
  let mountedPanel = null;

  const rpcV1 = createDragonPanelRpc({
    dataDir,
    pluginRoot,
    version: '0.4.1',
    getCatalog: () => MODEL_CATALOG,
    getMode: () => ({ active: true, reason: 'no_tiangong' }),
    fetchImpl,
    isBusyFn: async () => false,
    onSettingsChanged: (settings) => {
      mountedPanel?.emit('settings_updated', { settings });
    },
    onUpdateStateWritten: (updateState) => {
      broadcastedStatuses.push(updateState.status);
      mountedPanel?.emit('update_state_changed', { updateState });
    },
    onRequestSelfRestart: async (info) => {
      restartEvents.push({
        at: Date.now(),
        lockExists: existsSync(join(dataDir, 'update.lock')),
        fromVersion: info.fromVersion,
        toVersion: info.toVersion,
      });
      return { restarted: true };
    },
  });

  // 1. 挂载编译后 0.4.1 面板，校验初始 panel.getState 填充版本、autoUpdate 表单与默认状态
  mountedPanel = mountPanelWithRealRpc({ rpc: rpcV1, version: '0.4.1' });
  t.after(() => mountedPanel?.unmount());
  await mountedPanel.settle();

  assert.equal(mountedPanel.$('dr-version-text').textContent, 'v0.4.1');
  assert.equal(mountedPanel.$('dr-upd-current-version').textContent, 'v0.4.1');
  assert.equal(mountedPanel.$('dr-upd-status-label').textContent, '未检查');
  assert.equal(mountedPanel.$('dr-upd-latest-version').textContent, '-');
  assert.equal(mountedPanel.$('dr-update-banner').hidden, true);
  assert.equal(mountedPanel.$('dr-btn-apply-update').hidden, true);
  assert.equal(mountedPanel.$('dr-upd-auto-check').checked, DEFAULT_AUTO_UPDATE.autoCheckOnStart);
  assert.equal(mountedPanel.$('dr-upd-auto-install').checked, DEFAULT_AUTO_UPDATE.autoInstallOnIdle);
  assert.equal(mountedPanel.$('dr-upd-interval').value, String(DEFAULT_AUTO_UPDATE.checkIntervalHours));
  assert.equal(mountedPanel.$('dr-upd-repo').value, PLUGIN_REPOSITORY);
  assert.equal(Boolean(mountedPanel.$('dr-rn-dialog')?.open), false);

  // 2. 点击 #dr-btn-check-update -> 真实 panel.checkUpdate 检测到 0.5.0 并展示横幅与安装按钮
  mountedPanel.$('dr-btn-check-update').dispatchEvent(new Event('click'));
  await mountedPanel.settle();

  assert.ok(fetchCalls.some((c) => c.url === `https://api.github.com/repos/${PLUGIN_REPOSITORY}/releases/latest`));
  assert.equal(mountedPanel.$('dr-upd-status-label').textContent, '发现新版本');
  assert.equal(mountedPanel.$('dr-upd-latest-version').textContent, 'v0.5.0');
  assert.equal(mountedPanel.$('dr-update-banner').hidden, false);
  assert.match(mountedPanel.$('dr-banner-title').textContent, /0\.5\.0/);
  assert.equal(mountedPanel.$('dr-banner-install').hidden, false);
  assert.equal(mountedPanel.$('dr-btn-apply-update').hidden, false);
  assert.equal(mountedPanel.$('dr-btn-apply-update').textContent, '安装 v0.5.0');
  assert.equal(readUpdateState({ dataDir, currentVersion: '0.4.1' }).status, 'available');

  // 3. 提交合法 autoUpdate 设置 -> 持久化至 settings.json 且完整保留既有 M3 / Swarm 字段
  mountedPanel.$('dr-upd-auto-check').checked = false;
  mountedPanel.$('dr-upd-auto-install').checked = true;
  mountedPanel.$('dr-upd-interval').value = '12';
  mountedPanel.$('dr-upd-repo').value = PLUGIN_REPOSITORY;
  mountedPanel.$('dr-settings-form').dispatchEvent(new Event('submit', { cancelable: true }));
  await mountedPanel.settle();

  assert.equal(mountedPanel.$('dr-toast').getAttribute('data-tone'), 'ok');
  const savedDisk = JSON.parse(readFileSync(getSettingsPath(dataDir), 'utf8'));
  assert.deepEqual(savedDisk.autoUpdate, {
    autoCheckOnStart: false,
    autoInstallOnIdle: true,
    checkIntervalHours: 12,
    repository: PLUGIN_REPOSITORY,
  });
  assert.equal(savedDisk.modules.catRideDragon.defaultModel, 'gpt-5-codex');
  assert.equal(savedDisk.modules.catRideDragon.defaultReasoningEffort, 'high');
  assert.equal(savedDisk.modules.catRideDragon.maxRounds, 4);
  assert.equal(savedDisk.modules.catRideDragon.roleSwitchEnabled, true);
  assert.deepEqual(savedDisk.modules.catRideDragon.extraDenyReadGlobs, ['secrets/**', '**/*.pem']);
  assert.equal(savedDisk.modules.quotaGuard.modelRouting.workflowModel, 'gemini-4-neon-high');
  assert.equal(savedDisk.modules.quotaGuard.modelRouting.roles.lightReviewer, 'gemini-4-carbon-medium');
  assert.equal(savedDisk.modules.quotaGuard.modelRouting.roles.codeReviewer, 'gemini-4-neon-high');
  assert.deepEqual(savedDisk.modules.quotaGuard.modelRouting.readOnlySubagentTypes, ['research', 'browser']);

  // 提交上游原版仓 jlxzl/TianGong -> 被真实 RPC 拒收且不覆盖已存配置
  mountedPanel.$('dr-upd-repo').value = UPSTREAM_REPOSITORY;
  mountedPanel.$('dr-settings-form').dispatchEvent(new Event('submit', { cancelable: true }));
  await mountedPanel.settle();

  assert.equal(mountedPanel.$('dr-toast').getAttribute('data-tone'), 'error');
  assert.match(mountedPanel.$('dr-toast').textContent, /保存配置失败.*上游原版天工仓库/);
  const afterRejectedDisk = loadSettings({ dataDir });
  assert.deepEqual(afterRejectedDisk.autoUpdate, savedDisk.autoUpdate);

  // 4. 点击 #dr-btn-apply-update -> 真实 panel.applyUpdate 下载、SHA-256 校验、原子写入 13 文件、先释锁再延迟自重启、不抢弹 whats-new
  broadcastedStatuses.length = 0;
  const fetchCountBeforeApply = fetchCalls.length;
  const applyStartedAt = Date.now();
  mountedPanel.$('dr-btn-apply-update').dispatchEvent(new Event('click'));
  await mountedPanel.settle();

  const applyFetchUrls = fetchCalls.slice(fetchCountBeforeApply).map((c) => c.url);
  assert.ok(applyFetchUrls.some((u) => u.endsWith(`/${release.checksumName}`)), 'applyUpdate must fetch .sha256');
  assert.ok(applyFetchUrls.some((u) => u.endsWith(`/${release.bundleName}`)), 'applyUpdate must fetch .bundle.gz');
  assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '0.5.0');
  assert.equal(DEPLOY_FILES.length, 13);
  for (const rel of DEPLOY_FILES) {
    const abs = join(pluginRoot, ...rel.split('/'));
    assert.equal(existsSync(abs), true, `deployed file must exist: ${rel}`);
    assert.equal(sha256Hex(readFileSync(abs)), release.bundle.files[rel].sha256, `SHA-256 mismatch for ${rel}`);
  }
  assert.equal(existsSync(join(pluginRoot, 'package.json')), false, 'package.json is not a deploy artifact');
  assert.equal(existsSync(join(dataDir, 'update.lock')), false, 'update.lock must be released before self-restart');
  assert.equal(restartEvents.length, 0, 'self-restart callback must be deferred by deferRestartMs');
  assert.ok(broadcastedStatuses.includes('installing'), 'intermediate installing state should reach UI');
  assert.equal(broadcastedStatuses.includes('completed'), false, 'completed state must stay suppressed before restart');
  assert.match(mountedPanel.$('dr-upd-message').textContent, /正在重启新版龙骑士控制台/);
  assert.equal(Boolean(mountedPanel.$('dr-rn-dialog')?.open), false, 'old UI must not prematurely open whats-new before restart');
  assert.equal(mountedPanel.rpcCalls.filter((c) => c.method === 'panel.getReleaseNotes').length, 0);

  const restartFired = await waitForCondition(() => restartEvents.length === 1, 2500);
  assert.equal(restartFired, true, 'deferred onRequestSelfRestart should fire');
  assert.equal(restartEvents[0].lockExists, false, 'update.lock must already be released when restart fires');
  assert.equal(restartEvents[0].fromVersion, '0.4.1');
  assert.equal(restartEvents[0].toVersion, '0.5.0');
  assert.ok(restartEvents[0].at - applyStartedAt >= 200, 'restart should be delayed after applyUpdate returns');

  // 等待 runRestart() 落盘 restarted: true 且确认旧面板仍未抢弹 whats-new
  const persistedRestarted = await waitForCondition(
    () => readUpdateState({ dataDir, currentVersion: '0.5.0' }).restarted === true,
    1500,
  );
  assert.equal(persistedRestarted, true);
  assert.equal(Boolean(mountedPanel.$('dr-rn-dialog')?.open), false);

  mountedPanel.unmount();
  mountedPanel = null;

  // 5. 模拟重启后以 version: '0.5.0' 重新挂载 -> 自动弹出 whats-new -> 关闭触发真实 panel.ackUpdateNotes -> 校验磁盘 update-state.json
  const reconciled = reconcileReleaseNotesState({ dataDir, pluginRoot, currentVersion: '0.5.0' });
  assert.equal(reconciled.pendingReleaseNotes?.toVersion, '0.5.0');

  let restartedPanel = null;
  const rpcV2 = createDragonPanelRpc({
    dataDir,
    pluginRoot,
    version: '0.5.0',
    getCatalog: () => MODEL_CATALOG,
    getMode: () => ({ active: true, reason: 'no_tiangong' }),
    fetchImpl,
    onUpdateStateWritten: (updateState) => {
      restartedPanel?.emit('update_state_changed', { updateState });
    },
  });

  restartedPanel = mountPanelWithRealRpc({ rpc: rpcV2, version: '0.5.0' });
  t.after(() => restartedPanel?.unmount());
  await restartedPanel.settle();

  assert.equal(restartedPanel.$('dr-version-text').textContent, 'v0.5.0');
  const dialog = restartedPanel.$('dr-rn-dialog');
  assert.ok(dialog, 'whats-new dialog should mount automatically after restart');
  assert.equal(dialog.open, true);
  assert.equal(dialog.showModalCalls, 1);
  assert.equal(restartedPanel.dom.getActiveElement(), dialog, 'whats-new must focus dialog container');
  assert.equal(restartedPanel.$('dr-rn-title').textContent, '龙骑士已更新至 v0.5.0');
  assert.equal(restartedPanel.$('dr-rn-badge-version').textContent, 'v0.4.1 -> v0.5.0');
  assert.equal(restartedPanel.$('dr-rn-confirm').textContent, '知道了');
  assert.equal(restartedPanel.$('dr-rn-body').hidden, false);
  assert.match(restartedPanel.$('dr-rn-content').textContent, /控制台支持离线校验检查更新与一键原子热更新/);

  // 点击确认关闭 -> 经真实 panel.ackUpdateNotes 落盘清除 pendingReleaseNotes
  restartedPanel.$('dr-rn-confirm').dispatchEvent(new Event('click'));
  await restartedPanel.settle();

  assert.equal(dialog.open, false);
  const ackCalls = restartedPanel.rpcCalls.filter((c) => c.method === 'panel.ackUpdateNotes');
  assert.equal(ackCalls.length, 1);
  assert.deepEqual(ackCalls[0].params, { version: '0.5.0' });
  assert.equal(restartedPanel.$('dr-version-hint').hidden, true);

  const finalDiskState = JSON.parse(readFileSync(getUpdateStatePath(dataDir), 'utf8'));
  assert.equal(finalDiskState.pendingReleaseNotes, null);
  assert.equal(finalDiskState.lastSeenReleaseNotesVersion, '0.5.0');
});

test('E2E-2: 真实隔离 startSidecar + catdragon update CLI 全链路热更新、规则保护、上游拦截与优雅停机回环', async (t) => {
  const baseDir = makeTempDir(t, 'dr-e2e-cli-sidecar-');
  const dataDir = join(baseDir, 'data');
  const pluginRoot = join(baseDir, 'plugin');
  const configDir = join(baseDir, 'config');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  seedInstalledPluginDir(pluginRoot, '0.4.1');

  // 写入用户自定义 rules/AGENTS.md（与历史静态规则哈希不同），验证热更新绝不误删
  const customRulePath = join(pluginRoot, ...LEGACY_STATIC_RULE_PATH.split('/'));
  const customRuleText = '# Custom Dragon Rider Workspace Rules\n- Preserve user customized rules across hot updates\n';
  mkdirSync(dirname(customRulePath), { recursive: true });
  writeFileSync(customRulePath, customRuleText, 'utf8');
  assert.notEqual(sha256Hex(Buffer.from(customRuleText, 'utf8')), LEGACY_STATIC_RULE_SHA256);

  // 在独立子进程中启动真实隔离 startSidecar（enableCdp: false, enableAutoUpdate: false, registerSignals: false）
  // 用 try/finally 确保任何异常路径都在 t.after 的 rmSync(baseDir) 执行前彻底结束并回收子进程
  let sidecarProc = null;
  try {
    sidecarProc = await spawnIsolatedSidecarProcess(t, {
      dataDir,
      pluginRoot,
      configDir,
      version: '0.4.1',
    });
    assert.notEqual(sidecarProc.pid, process.pid);
    assert.equal(existsSync(sidecarProc.runtimeFilePath), true);

    // 核实旧版 0.4.1 dragon-rider-bridge Sidecar 真实存活并响应 /health
    const healthRes = await globalThis.fetch(`http://127.0.0.1:${sidecarProc.port}/health`, {
      headers: { Authorization: `Bearer ${sidecarProc.token}` },
    });
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.id, SIDECAR_ID);
    assert.equal(healthJson.version, '0.4.1');
    assert.equal(healthJson.pid, sidecarProc.pid);

    const release = buildRealReleaseArtifacts(baseDir, '0.5.0');
    const fetchCalls = [];
    const loopbackStopEvents = [];
    const fetchImpl = createOfflineReleaseFetch(release, {
      calls: fetchCalls,
      targetVersion: '0.5.0',
      allowedLoopbackPort: sidecarProc.port,
      onLoopbackStop: (url) => {
        loopbackStopEvents.push({
          url,
          lockExistsAtStop: existsSync(join(dataDir, 'update.lock')),
        });
      },
    });

    const invokeCli = async (argv, customFetch = fetchImpl) => {
      let stdoutText = '';
      const exitCode = await runCatDragonCli(argv, {
        fetchImpl: customFetch,
        stdout: (chunk) => {
          stdoutText += chunk;
        },
      });
      return {
        exitCode,
        raw: stdoutText,
        json: argv.includes('--json') ? JSON.parse(stdoutText) : null,
      };
    };

    // 1. 传入 --repo jlxzl/TianGong 对 check 与 install 均返回退出码 2 且 0 外网请求
    const blockedCheck = await invokeCli([
      'update', 'check',
      '--repo', UPSTREAM_REPOSITORY,
      '--plugin-root', pluginRoot,
      '--data-dir', dataDir,
      '--json',
    ]);
    assert.equal(blockedCheck.exitCode, 2);
    assert.equal(blockedCheck.json.ok, false);
    assert.equal(blockedCheck.json.status, 'fork-source-blocked');
    assert.equal(fetchCalls.length, 0, 'blocked upstream repo check must make 0 network requests');

    const blockedInstall = await invokeCli([
      'update', 'install',
      '--repo', UPSTREAM_REPOSITORY,
      '--plugin-root', pluginRoot,
      '--data-dir', dataDir,
      '--json',
    ]);
    assert.equal(blockedInstall.exitCode, 2);
    assert.equal(blockedInstall.json.ok, false);
    assert.equal(blockedInstall.json.applied, false);
    assert.equal(blockedInstall.json.status, 'fork-source-blocked');
    assert.equal(fetchCalls.length, 0, 'blocked upstream repo install must make 0 network requests');

    // 2. 执行 update check 核验退出码 0 及 available
    const checkRes = await invokeCli([
      'update', 'check',
      '--plugin-root', pluginRoot,
      '--data-dir', dataDir,
      '--json',
    ]);
    assert.equal(checkRes.exitCode, 0);
    assert.equal(checkRes.json.ok, true);
    assert.equal(checkRes.json.status, 'available');
    assert.equal(checkRes.json.currentVersion, '0.4.1');
    assert.equal(checkRes.json.latestVersion, '0.5.0');
    assert.equal(checkRes.json.canInstall, true);

    // 3. 执行 update install 核验原子升至 0.5.0、释锁、优雅停止旧 Sidecar 并清理 runtime/*.json
    const installRes = await invokeCli([
      'update', 'install',
      '--plugin-root', pluginRoot,
      '--data-dir', dataDir,
      '--json',
    ]);
    assert.equal(installRes.exitCode, 0);
    assert.equal(installRes.json.ok, true);
    assert.equal(installRes.json.applied, true);
    assert.equal(installRes.json.status, 'completed');
    assert.equal(installRes.json.currentVersion, '0.5.0');
    assert.equal(installRes.json.latestVersion, '0.5.0');

    // 校验全部 13 个文件已原子写入且内容哈希精确匹配 0.5.0 发行包
    assert.equal(JSON.parse(readFileSync(join(pluginRoot, 'plugin.json'), 'utf8')).version, '0.5.0');
    for (const rel of DEPLOY_FILES) {
      const abs = join(pluginRoot, ...rel.split('/'));
      assert.equal(existsSync(abs), true, `CLI installed file must exist: ${rel}`);
      assert.equal(sha256Hex(readFileSync(abs)), release.bundle.files[rel].sha256, `CLI SHA-256 mismatch for ${rel}`);
    }
    assert.equal(existsSync(join(pluginRoot, 'package.json')), false, 'CLI install must not deploy package.json');
    assert.equal(existsSync(join(dataDir, 'update.lock')), false, 'update.lock must be released after CLI install');

    // 校验用户自定义 rules/AGENTS.md 未被误删且字节完整保留
    assert.equal(existsSync(customRulePath), true, 'custom rules/AGENTS.md must not be deleted');
    assert.equal(readFileSync(customRulePath, 'utf8'), customRuleText);

    // 校验 127.0.0.1 /runtime/stop 在释锁后触发、真实旧版 Sidecar 优雅退出并清理 runtime/*.json
    assert.equal(loopbackStopEvents.length, 1);
    assert.equal(loopbackStopEvents[0].url, `http://127.0.0.1:${sidecarProc.port}/runtime/stop`);
    assert.equal(loopbackStopEvents[0].lockExistsAtStop, false, 'update.lock must be released before /runtime/stop');

    const sidecarExited = await waitForCondition(() => sidecarProc.hasExited(), 3000);
    assert.equal(sidecarExited, true, 'real dragon-rider-bridge sidecar should exit cleanly after /runtime/stop');
    assert.equal(sidecarProc.getExitInfo().code, 0);

    const runtimeDir = join(dataDir, 'runtime');
    const runtimeCleaned = await waitForCondition(
      () => !existsSync(sidecarProc.runtimeFilePath)
        && readdirSync(runtimeDir).filter((name) => name.endsWith('.json')).length === 0,
      2000,
    );
    assert.equal(runtimeCleaned, true, 'runtime/*.json must be cleaned up when sidecar stops');

    // 4. 执行 update notes --json 核验返回 0.5.0 发版说明
    const notesRes = await invokeCli([
      'update', 'notes',
      '--plugin-root', pluginRoot,
      '--data-dir', dataDir,
      '--json',
    ]);
    assert.equal(notesRes.exitCode, 0);
    assert.equal(notesRes.json.ok, true);
    assert.equal(notesRes.json.currentVersion, '0.5.0');
    assert.equal(notesRes.json.pendingReleaseNotes?.toVersion, '0.5.0');
    assert.ok(notesRes.json.highlightVersions.includes('0.5.0'));
    const v050Entry = notesRes.json.entries.find((e) => e.version === '0.5.0');
    assert.ok(v050Entry, 'update notes --json must include 0.5.0 entry');
    assert.match(v050Entry.body, /catdragon update status\/check\/install\/notes/);
  } finally {
    await sidecarProc?.killAndWait();
  }
});

test('E2E-3: 跨切片契约与安全红线一致性核验（最小 Element 存根 <-> 真实 RPC + 零注入/零 emoji/零天工命名）', async (t) => {
  // 1. 静态安全红线：编译产物与 UI 源码零 HTML 注入点、零 emoji、零天工命名残留
  const htmlSinkRe = new RegExp(['\\b(?:in', 'nerHTML|ou', 'terHTML|insertAdja', 'centHTML)\\b'].join(''));
  const tgNamespaceRe = new RegExp(['__tian', 'gong|data-tian', 'gong-root|tg-rn-|tg-srv-'].join(''));
  const emojiRe = /\p{Extended_Pictographic}/u;

  assert.equal(htmlSinkRe.test(UI_BUNDLE_CODE), false, 'compiled UI bundle must contain zero HTML sinks');
  assert.equal(emojiRe.test(UI_BUNDLE_CODE), false, 'compiled UI bundle must contain zero emoji');
  assert.equal(tgNamespaceRe.test(UI_BUNDLE_CODE), false, 'compiled UI bundle must contain zero TianGong namespace leftovers');

  for (const [label, src] of [
    ['src/ui/index.html', INDEX_HTML],
    ['src/ui/styles.css', STYLES_CSS],
    ['src/ui/app.ts', APP_TS],
    ['src/ui/release-notes-modal.ts', MODAL_TS],
  ]) {
    assert.equal(emojiRe.test(src), false, `${label} must contain zero emoji`);
    const stripped = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.equal(htmlSinkRe.test(stripped), false, `${label} must contain zero HTML sinks`);
    assert.equal(tgNamespaceRe.test(src), false, `${label} must contain zero TianGong namespace leftovers`);
  }

  // 2. 跨切片元信息与分发白名单契约一致性
  assert.equal(PLUGIN_ID, 'dragon-rider');
  assert.equal(PACKAGE_ID, 'dragon-rider');
  assert.equal(SIDECAR_ID, 'dragon-rider-bridge');
  assert.equal(FORK_ORIGIN, 'dragon-rider');
  assert.equal(FORK_SCHEMA_VERSION, 1);
  assert.equal(PLUGIN_REPOSITORY, 'erii0811/TianGong');
  assert.equal(UPSTREAM_REPOSITORY, 'jlxzl/TianGong');
  assert.equal(DEPLOY_FILES.length, 13);
  assert.equal(DEPLOY_FILES.includes('rules/AGENTS.md'), false);
  assert.equal(DEPLOY_FILES.includes('mcp_config.json'), false);

  // 3. 复用 test/swarm-ui.test.mjs 同款最小 Element 存根挂载到真实 createDragonPanelRpc（含 updateState）零异常
  const baseDir = makeTempDir(t, 'dr-e2e-minimal-stub-');
  const dataDir = join(baseDir, 'data');
  const pluginRoot = join(baseDir, 'plugin');
  mkdirSync(dataDir, { recursive: true });
  seedInstalledPluginDir(pluginRoot, '0.5.0');

  // 预置已升级待读发版说明，验证最小存根下 whats-new 自动弹出、确认 ack 与表单提交均零异常
  writeFileSync(
    getUpdateStatePath(dataDir),
    `${JSON.stringify({
      forkOrigin: FORK_ORIGIN,
      status: 'current',
      currentVersion: '0.5.0',
      latestVersion: '0.5.0',
      releaseUrl: `https://github.com/${PLUGIN_REPOSITORY}/releases/tag/v0.5.0`,
      notes: '### 跨切片一致性验证\n- 最小 DOM 存根下自动弹窗与已读持久化正常',
      canInstall: false,
      lastCheckedAt: Date.now(),
      lastUpdatedAt: Date.now(),
      restarted: true,
      needsManualRefresh: false,
      lastSeenReleaseNotesVersion: '0.4.1',
      pendingReleaseNotes: {
        fromVersion: '0.4.1',
        toVersion: '0.5.0',
        updatedAt: Date.now(),
        source: 'manual',
        releaseUrl: `https://github.com/${PLUGIN_REPOSITORY}/releases/tag/v0.5.0`,
        notes: '### 跨切片一致性验证\n- 最小 DOM 存根下自动弹窗与已读持久化正常',
        sidecarNotice: '',
        needsManualRefresh: false,
      },
      at: Date.now(),
    }, null, 2)}\n`,
    'utf8',
  );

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
    change(value) {
      assert.ok(!this.disabled && this.children.some((option) => option.value === value));
      this.value = value;
      this.dispatchEvent(new Event('change'));
    }
  }

  const release = buildRealReleaseArtifacts(baseDir, '0.5.0');
  const e2e3FetchCalls = [];
  const fetchImpl = createOfflineReleaseFetch(release, { targetVersion: '0.5.0', calls: e2e3FetchCalls });
  const rpc = createDragonPanelRpc({
    dataDir,
    pluginRoot,
    version: '0.5.0',
    getCatalog: () => MODEL_CATALOG,
    getMode: () => ({ active: true, reason: 'no_tiangong' }),
    fetchImpl,
  });

  const context = {
    document: { createElement: () => new MinimalElement() },
    setTimeout,
    clearTimeout,
  };
  runInNewContext(UI_BUNDLE_CODE, context);

  const shadowRoot = new MinimalElement();
  const pending = [];
  const calledMethods = [];
  const eventHandlers = new Map();
  const unmount = context.panel.mountDragonRiderPanel(
    { shadowRoot },
    {
      templateAst: minimalTemplateAst,
      stylesCss: '',
      version: '0.5.0',
      onEvent(name, fn) {
        eventHandlers.set(name, fn);
        return () => eventHandlers.delete(name);
      },
      callHost(method, params) {
        calledMethods.push(method);
        const req = params === undefined ? {} : structuredClone(params);
        const resp = Promise.resolve().then(() => rpc.dispatch(method, req));
        pending.push(resp.catch(() => {}));
        return resp;
      },
    },
  );
  t.after(unmount);

  const settle = async () => {
    for (let i = 0; i < 24; i += 1) {
      const batch = pending.splice(0);
      if (batch.length > 0) await Promise.all(batch);
      await setImmediate();
      if (pending.length === 0) break;
    }
  };

  await settle();
  assert.ok(calledMethods.includes('panel.getState'));
  assert.ok(calledMethods.includes('panel.getReleaseNotes'), 'minimal stub should auto-open whats-new from real updateState');
  assert.equal(shadowRoot.getElementById('dr-rn-dialog').open, true);

  // 关闭弹窗 -> 真实 ackUpdateNotes 落盘
  shadowRoot.getElementById('dr-rn-confirm').dispatchEvent(new Event('click'));
  await settle();
  assert.ok(calledMethods.includes('panel.ackUpdateNotes'));
  assert.equal(readUpdateState({ dataDir, currentVersion: '0.5.0' }).pendingReleaseNotes, null);
  assert.equal(readUpdateState({ dataDir, currentVersion: '0.5.0' }).lastSeenReleaseNotesVersion, '0.5.0');

  // 推送 update_state_changed 事件在最小存根下零异常
  eventHandlers.get('update_state_changed')?.({
    updateState: {
      forkOrigin: FORK_ORIGIN,
      status: 'available',
      currentVersion: '0.5.0',
      latestVersion: '0.5.1',
      canInstall: true,
    },
  });
  assert.equal(shadowRoot.getElementById('dr-update-banner').hidden, false);
  assert.equal(shadowRoot.getElementById('dr-btn-apply-update').hidden, false);

  // 点击检查更新 -> 真实 panel.checkUpdate 零异常
  shadowRoot.getElementById('dr-btn-check-update').dispatchEvent(new Event('click'));
  await settle();
  assert.ok(calledMethods.includes('panel.checkUpdate'));
  assert.equal(
    e2e3FetchCalls.some((c) => /\/releases\/latest$/.test(c.url)),
    true,
    'panel.checkUpdate must hit GitHub latest release endpoint',
  );
  assert.equal(readUpdateState({ dataDir, currentVersion: '0.5.0' }).status, 'current');
  assert.equal(
    shadowRoot.getElementById('dr-update-banner').hidden,
    true,
    'banner must hide after checkUpdate returns current',
  );
  assert.equal(
    shadowRoot.getElementById('dr-btn-apply-update').hidden,
    true,
    'apply button must hide after checkUpdate returns current',
  );

  // 提交表单 -> 真实 panel.saveSettings 零异常且保持默认合法仓
  shadowRoot.getElementById('dr-settings-form').dispatchEvent(new Event('submit', { cancelable: true }));
  await settle();
  assert.equal(shadowRoot.getElementById('dr-toast')['data-tone'], 'ok');
  assert.equal(loadSettings({ dataDir }).autoUpdate.repository, PLUGIN_REPOSITORY);

  // 核验 panel.exportDiagnostics 脱敏摘要字段精确一致且零路径/仓库泄露
  const diagRes = await rpc.dispatch('panel.exportDiagnostics', {});
  assert.equal(diagRes.ok, true);
  assert.deepEqual(Object.keys(diagRes.diagnostics.autoUpdate).sort(), [
    'autoCheckOnStart',
    'autoInstallOnIdle',
    'canInstall',
    'checkIntervalHours',
    'currentVersion',
    'lastCheckedAt',
    'lastUpdatedAt',
    'latestVersion',
    'status',
  ]);
  assert.equal(diagRes.diagnostics.sidecar.dataDir, '<LOCAL_PATH>');
  const diagDisk = readFileSync(diagRes.filePath, 'utf8');
  for (const token of [
    dataDir,
    JSON.stringify(dataDir).slice(1, -1),
    dataDir.replace(/\\/g, '/'),
    pluginRoot,
    JSON.stringify(pluginRoot).slice(1, -1),
    pluginRoot.replace(/\\/g, '/'),
    basename(baseDir),
    PLUGIN_REPOSITORY,
  ]) {
    assert.equal(diagDisk.includes(token), false, `diagnostics must not leak sensitive token: ${token}`);
  }
});
