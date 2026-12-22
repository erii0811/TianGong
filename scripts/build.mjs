/**
 * 龙骑士（Dragon Rider）自包含构建脚本
 * 输出零第三方运行时依赖的 dist/*.mjs 与内嵌侧栏客户端，强制执行无 innerHTML / 无 emoji / 零天工命名空间冲突安全校验
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, '..');
const DIST_DIR = join(REPO_ROOT, 'dist');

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

/**
 * 零依赖确定性 HTML -> JSON AST 解析器（仅解析受控源码 src/ui/index.html 的 body 内容）
 */
function parseHtmlFragmentToAst(html) {
  const stripped = String(html || '').replace(/<!--[\s\S]*?-->/g, '');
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
      const node = {
        tag,
        ...(Object.keys(attrs).length > 0 ? { attrs } : {}),
      };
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

function extractBodyHtml(fullHtml) {
  const match = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(fullHtml);
  if (!match) throw new Error('src/ui/index.html 缺少 <body> 区块');
  return match[1].trim();
}

function assertClientBundleSafe(code, label) {
  const checks = [
    { re: /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/, msg: '禁止使用 innerHTML / outerHTML / insertAdjacentHTML' },
    { re: /\p{Extended_Pictographic}/u, msg: '禁止在客户端产物中包含 emoji 字符' },
    { re: /\b(?:__tiangongHost|__tiangongNative|__tiangongReceive|__tiangongBootPending)\b/, msg: '检测到原版天工全局命名空间冲突标识' },
    { re: /data-tiangong-root/, msg: '检测到原版天工 DOM 根标记冲突' },
  ];
  for (const c of checks) {
    if (c.re.test(code)) {
      throw new Error(`[build safety] ${label} 未通过安全校验：${c.msg}`);
    }
  }
}

async function runBuild() {
  mkdirSync(DIST_DIR, { recursive: true });
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  const plugin = JSON.parse(readFileSync(join(REPO_ROOT, 'plugin.json'), 'utf8'));
  if (pkg.version !== plugin.version) {
    throw new Error(`版本号不一致：package.json=${pkg.version} vs plugin.json=${plugin.version}`);
  }
  const version = pkg.version;

  const indexHtml = readFileSync(join(REPO_ROOT, 'src', 'ui', 'index.html'), 'utf8');
  const stylesCss = readFileSync(join(REPO_ROOT, 'src', 'ui', 'styles.css'), 'utf8');
  const templateAst = parseHtmlFragmentToAst(extractBodyHtml(indexHtml));

  // 1. 构建注入至 Antigravity 页面的侧栏控制台脚本（IIFE）
  const sidebarOutPath = join(DIST_DIR, 'sidebar-panel.js');
  await build({
    entryPoints: [join(REPO_ROOT, 'src', 'sidecar', 'sidebar-panel.js')],
    outfile: sidebarOutPath,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    minify: false,
    charset: 'utf8',
    define: {
      __DRAGON_RIDER_VERSION__: JSON.stringify(version),
      __DRAGON_RIDER_CLIENT_VERSION__: JSON.stringify(version),
      __DRAGON_RIDER_PANEL_TEMPLATE_AST__: JSON.stringify(templateAst),
      __DRAGON_RIDER_PANEL_STYLES_CSS__: JSON.stringify(stylesCss),
    },
  });

  const sidebarSource = readFileSync(sidebarOutPath, 'utf8');
  assertClientBundleSafe(sidebarSource, 'dist/sidebar-panel.js');

  // 2. 构建 Sidecar 主程序（内联侧栏脚本）
  await build({
    entryPoints: [join(REPO_ROOT, 'src', 'sidecar', 'main.mjs')],
    outfile: join(DIST_DIR, 'sidecar.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    charset: 'utf8',
    define: {
      __DRAGON_RIDER_VERSION__: JSON.stringify(version),
      __DRAGON_RIDER_CLIENT_VERSION__: JSON.stringify(version),
      __DRAGON_RIDER_SIDEBAR_PANEL_SOURCE__: JSON.stringify(sidebarSource),
    },
  });

  // 3. 构建 Hook 调度器
  await build({
    entryPoints: [join(REPO_ROOT, 'src', 'hooks', 'dispatch.mjs')],
    outfile: join(DIST_DIR, 'hook-dispatch.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    charset: 'utf8',
    define: {
      __DRAGON_RIDER_RULES__: JSON.stringify(readFileSync(join(REPO_ROOT, 'rules', 'AGENTS.md'), 'utf8')),
      __DRAGON_RIDER_VERSION__: JSON.stringify(version),
    },
  });

  // 4. 构建确定性 catdragon CLI
  await build({
    entryPoints: [join(REPO_ROOT, 'src', 'cli', 'catdragon-cli.mjs')],
    outfile: join(DIST_DIR, 'catdragon-cli.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    charset: 'utf8',
    define: {
      __DRAGON_RIDER_VERSION__: JSON.stringify(version),
    },
  });

  for (const out of ['sidebar-panel.js', 'sidecar.mjs', 'hook-dispatch.mjs', 'catdragon-cli.mjs']) {
    if (!existsSync(join(DIST_DIR, out))) {
      throw new Error(`构建产物缺失：dist/${out}`);
    }
  }

  console.log(`[龙骑士] 构建完成 v${version}（4 项产物，已通过零 innerHTML / 零 emoji / 零天工命名空间冲突安全校验）`);
}

runBuild().catch((err) => {
  console.error(`[龙骑士] 构建失败：${err?.message || err}`);
  process.exit(1);
});
