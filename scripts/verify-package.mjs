/**
 * 天工 DSH（@erii0811/tiangong-dsh）包完整性与安全边界校验脚本
 * - 校验 package.json 关键字段及依赖禁令（不声明 @deepseek-ai/dsh-* 运行时依赖）
 * - 校验必需分发文件存在
 * - 校验 lib/client.js 模块加载器外壳、包 ID、禁用 innerHTML 及无明文凭据
 * - 校验 locale/zh-CN.json 与 locale/en-US.json 合法且扁平键集合完全一致
 */

import { readFile, readdir, stat } from 'node:fs/promises';
import { officialCatalog, officialRoot, readOfficial } from '../src/dsh/skills/official.mjs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { PLUGIN_VERSION } from '../src/dsh/shared/constants.mjs';
import { TIANGONG_STYLES_CSS } from '../src/dsh/client/styles.js';
import { findCredentials, STRUCTURAL_CREDENTIAL_RULE_IDS } from '../src/upstream/privacy-redact.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');

const EXPECTED_PACKAGE_NAME = '@erii0811/tiangong-dsh';
const EXPECTED_LICENSE = 'GPL-3.0-only';

const REQUIRED_FILES = [
  'cordis.patch.yml',
  'LICENSE',
  'icon.svg',
  'docs/REUSE.md',
  'docs/DETAIL.md',
  'docs/preview.svg',
  'locale/en.json',
  'locale/zh.json',
  'locale/zh-CN.json',
  'locale/en-US.json',
  'lib/index.js',
  'lib/client.js',
];

function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function checkRequiredFile(relPath, errors) {
  const fullPath = resolve(REPO_ROOT, relPath);
  try {
    const info = await stat(fullPath);
    if (!info.isFile()) {
      errors.push(`Required path is not a regular file: ${relPath}`);
      return false;
    }
    if (info.size === 0) {
      errors.push(`Required file is empty: ${relPath}`);
      return false;
    }
    return true;
  } catch {
    errors.push(`Missing required file: ${relPath}`);
    return false;
  }
}

async function verifyPackageJson(errors) {
  const pkgPath = resolve(REPO_ROOT, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  } catch (err) {
    errors.push(`Failed to read or parse package.json: ${err?.message ?? err}`);
    return null;
  }

  if (!isPlainRecord(pkg)) {
    errors.push('package.json root must be a JSON object');
    return null;
  }

  if (pkg.name !== EXPECTED_PACKAGE_NAME) {
    errors.push(`package.json name must be "${EXPECTED_PACKAGE_NAME}", got ${JSON.stringify(pkg.name)}`);
  }
  if (pkg.version !== PLUGIN_VERSION) {
    errors.push(
      `src/dsh/shared/constants.mjs PLUGIN_VERSION (${JSON.stringify(PLUGIN_VERSION)}) `
      + `must match package.json version (${JSON.stringify(pkg.version)})`
    );
  }
  if (pkg.license !== EXPECTED_LICENSE) {
    errors.push(`package.json license must be "${EXPECTED_LICENSE}", got ${JSON.stringify(pkg.license)}`);
  }

  const patchPath = pkg.dsh?.bundle?.patch;
  if (typeof patchPath !== 'string' || !patchPath.trim()) {
    errors.push('package.json missing non-empty dsh.bundle.patch');
  } else {
    try {
      const patchInfo = await stat(resolve(REPO_ROOT, patchPath));
      if (!patchInfo.isFile()) {
        errors.push(`package.json dsh.bundle.patch is not a file: ${patchPath}`);
      }
    } catch {
      errors.push(`package.json dsh.bundle.patch target not found: ${patchPath}`);
    }
  }

  const clientInject = pkg.dsh?.client?.inject;
  if (
    !Array.isArray(clientInject)
    || clientInject.length === 0
    || !clientInject.every((item) => typeof item === 'string' && item.trim().length > 0)
  ) {
    errors.push('package.json dsh.client.inject must be a non-empty array of strings');
  }

  const mainExport = pkg.exports?.['.'];
  if (typeof mainExport !== 'string' || !mainExport.trim()) {
    errors.push('package.json missing exports["."]');
  }

  const clientExport = pkg.exports?.['./client'];
  if (typeof clientExport !== 'string' || !clientExport.trim()) {
    errors.push('package.json missing exports["./client"]');
  }

  // DSH runtime packages rely on module-local Symbol keys and must come from the host.
  const forbiddenDshDepRe = /^@deepseek-ai\/dsh-/;
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    const deps = pkg[section];
    if (!isPlainRecord(deps)) continue;
    for (const depName of Object.keys(deps)) {
      if (forbiddenDshDepRe.test(depName)) {
        errors.push(`package.json ${section} must not declare "${depName}" (must be provided by DSH host)`);
      }
    }
  }
  const bundledDeps = pkg.bundleDependencies ?? pkg.bundledDependencies;
  if (Array.isArray(bundledDeps)) {
    for (const depName of bundledDeps) {
      if (typeof depName === 'string' && forbiddenDshDepRe.test(depName)) {
        errors.push(`package.json bundledDependencies must not include "${depName}"`);
      }
    }
  }

  return pkg;
}

async function verifyClientBundle(errors) {
  const clientPath = resolve(REPO_ROOT, 'lib/client.js');
  let code;
  try {
    code = await readFile(clientPath, 'utf8');
  } catch (err) {
    errors.push(`Failed to read lib/client.js: ${err?.message ?? err}`);
    return null;
  }

  if (!code.includes('window.__ModuleLoader__.load(')) {
    errors.push('lib/client.js must invoke window.__ModuleLoader__.load(');
  }
  if (!/window\.__ModuleLoader__\.load\(\{\s*id:\s*"@erii0811\/tiangong-dsh"/u.test(code)) {
    errors.push(`lib/client.js must register ModuleLoader id "${EXPECTED_PACKAGE_NAME}"`);
  }
  if (/\b(?:document\s*\.\s*(?:body|activeElement)|querySelector(?:All)?|closest)\b/u.test(code)) {
    errors.push('客户端只能访问本插件的样式节点和组件引用');
  }
  if (/\binnerHTML\b/u.test(code) || /\bdangerouslySetInnerHTML\b/u.test(code)) {
    errors.push('lib/client.js must not use innerHTML or dangerouslySetInnerHTML');
  }
  if (/#[0-9a-f]{3,8}\b/i.test(TIANGONG_STYLES_CSS) || /\b(?:rgba?|hsla?)\s*\(/i.test(TIANGONG_STYLES_CSS)) {
    errors.push('src/dsh/client/styles.js TIANGONG_STYLES_CSS must not hardcode hex, rgb/rgba, or hsl/hsla colors');
  }

  try {
    const registered = [];
    const requiredIds = new Set();
    const stubReact = {
      Fragment: Symbol.for('react.fragment'),
      Component: class Component {},
      createElement() { return null; },
      useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
      useRef: (v) => ({ current: v }),
      useEffect() {},
      useSyncExternalStore: (_s, g) => g(),
    };
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load(spec) { registered.push(spec); },
        },
      },
      console,
    };
    sandbox.globalThis = sandbox;
    new vm.Script(code, { filename: 'lib/client.js' }).runInContext(vm.createContext(sandbox));
    if (registered.length !== 1 || typeof registered[0]?.factory !== 'function') {
      errors.push('lib/client.js must register exactly one ModuleLoader entry with a factory function');
    } else {
      registered[0].factory((id) => {
        requiredIds.add(id);
        if (id === 'react') return stubReact;
        throw new Error(`Unexpected top-level require: ${id}`);
      });
      const externals = [...requiredIds];
      if (externals.length !== 1 || externals[0] !== 'react') {
        errors.push(`lib/client.js top-level require must be strictly ["react"], got ${JSON.stringify(externals)}`);
      }
    }
  } catch (err) {
    errors.push(`lib/client.js ModuleLoader smoke check failed: ${err?.message ?? err}`);
  }

  const findings = findCredentials(code, { only: STRUCTURAL_CREDENTIAL_RULE_IDS });
  if (findings.length > 0) {
    const summary = findings
      .slice(0, 5)
      .map((item) => `${item.id}@${item.start}..${item.end}`)
      .join(', ');
    errors.push(`lib/client.js contains potential plaintext credential(s): ${summary}`);
  }

  return { bytes: Buffer.byteLength(code, 'utf8') };
}

async function verifyHostBundle(errors) {
  const hostPath = resolve(REPO_ROOT, 'lib/index.js');
  let code;
  try {
    code = await readFile(hostPath, 'utf8');
  } catch (err) {
    errors.push(`Failed to read lib/index.js: ${err?.message ?? err}`);
    return null;
  }

  const findings = findCredentials(code, { only: STRUCTURAL_CREDENTIAL_RULE_IDS });
  if (findings.length > 0) {
    const summary = findings
      .slice(0, 5)
      .map((item) => `${item.id}@${item.start}..${item.end}`)
      .join(', ');
    errors.push(`lib/index.js contains potential plaintext credential(s): ${summary}`);
  }

  return { bytes: Buffer.byteLength(code, 'utf8') };
}

async function loadFlatLocale(relPath, errors) {
  const fullPath = resolve(REPO_ROOT, relPath);
  let parsed;
  try {
    parsed = JSON.parse(await readFile(fullPath, 'utf8'));
  } catch (err) {
    errors.push(`Invalid JSON in ${relPath}: ${err?.message ?? err}`);
    return null;
  }

  if (!isPlainRecord(parsed)) {
    errors.push(`${relPath} must be a flat JSON object`);
    return null;
  }

  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== 'string' || value.trim().length === 0) {
      errors.push(`${relPath} key "${key}" must be a non-empty string`);
    }
  }

  return parsed;
}

async function verifyMetaLocale(relPath, errors) {
  const fullPath = resolve(REPO_ROOT, relPath);
  let parsed;
  try {
    parsed = JSON.parse(await readFile(fullPath, 'utf8'));
  } catch (err) {
    errors.push(`Invalid JSON in ${relPath}: ${err?.message ?? err}`);
    return;
  }

  if (!isPlainRecord(parsed) || !isPlainRecord(parsed.meta)) {
    errors.push(`${relPath} must contain a "meta" object`);
    return;
  }

  for (const field of ['title', 'description', 'detail']) {
    const value = parsed.meta[field];
    if (typeof value !== 'string' || value.trim().length === 0) {
      errors.push(`${relPath} meta.${field} must be a non-empty string`);
    }
  }

  const detailRel = parsed.meta.detail;
  if (typeof detailRel === 'string' && detailRel.trim().length > 0) {
    const detailPath = resolve(REPO_ROOT, detailRel);
    const relFromRoot = relative(REPO_ROOT, detailPath);
    if (!relFromRoot || relFromRoot.startsWith('..') || isAbsolute(relFromRoot)) {
      errors.push(`${relPath} meta.detail escapes package root: ${detailRel}`);
      return;
    }
    if (!detailRel.toLowerCase().endsWith('.md')) {
      errors.push(`${relPath} meta.detail must point to a Markdown file: ${detailRel}`);
    }
    try {
      const info = await stat(detailPath);
      if (!info.isFile() || info.size === 0) {
        errors.push(`${relPath} meta.detail target must be a non-empty file: ${detailRel}`);
      }
    } catch {
      errors.push(`${relPath} meta.detail target not found: ${detailRel}`);
    }
  }
}

async function verifyLocales(errors) {
  const [zh, en] = await Promise.all([
    loadFlatLocale('locale/zh-CN.json', errors),
    loadFlatLocale('locale/en-US.json', errors),
  ]);
  if (!zh || !en) return null;

  const zhKeys = new Set(Object.keys(zh));
  const enKeys = new Set(Object.keys(en));

  const missingInEn = [...zhKeys].filter((k) => !enKeys.has(k)).sort();
  const missingInZh = [...enKeys].filter((k) => !zhKeys.has(k)).sort();

  if (missingInEn.length > 0) {
    errors.push(`locale/en-US.json is missing key(s) present in zh-CN.json: ${missingInEn.join(', ')}`);
  }
  if (missingInZh.length > 0) {
    errors.push(`locale/zh-CN.json is missing key(s) present in en-US.json: ${missingInZh.join(', ')}`);
  }

  const i18nMod = await import('../src/dsh/client/i18n.js');
  for (const [label, dict, expected] of [
    ['zh', i18nMod.zh, zh],
    ['en', i18nMod.en, en],
  ]) {
    if (!isPlainRecord(dict)) {
      errors.push(`src/dsh/client/i18n.js export "${label}" must be an object`);
      continue;
    }
    const { $locale: _ignored, ...rest } = dict;
    const dictKeys = Object.keys(rest).sort();
    const expectedKeys = Object.keys(expected).sort();
    if (
      dictKeys.length !== expectedKeys.length
      || dictKeys.some((key, idx) => key !== expectedKeys[idx])
    ) {
      errors.push(`src/dsh/client/i18n.js "${label}" keys do not match locale JSON`);
      continue;
    }
    for (const key of expectedKeys) {
      if (rest[key] !== expected[key]) {
        errors.push(`src/dsh/client/i18n.js "${label}.${key}" value diverges from locale JSON`);
      }
    }
  }

  return { keyCount: zhKeys.size };
}

async function main() {
  const errors = [];

  const pkg = await verifyPackageJson(errors);
  const ids = officialCatalog.map(item => item.id);
  if (!pkg?.files?.includes('src') || !ids.length || new Set(ids).size !== ids.length ||
      new Set(officialCatalog.map(item=>item.name)).size !== ids.length) errors.push('Invalid official skill catalog');
  const entries = await readdir(officialRoot, {withFileTypes:true});
  if (entries.length !== ids.length || entries.some(entry => !entry.isDirectory() || !ids.includes(entry.name)))
    errors.push('Unexpected official skill directory or file');
  for (const item of officialCatalog) {
    const names = await readdir(resolve(officialRoot,item.id));
    if (names.length !== 1 || names[0] !== 'SKILL.md' || !readOfficial(item))
      errors.push('Unverified official skill: '+item.id);
  }
  const filePresence = new Map();
  for (const relPath of REQUIRED_FILES) {
    filePresence.set(relPath, await checkRequiredFile(relPath, errors));
  }

  let clientStats = null;
  if (filePresence.get('lib/client.js')) {
    clientStats = await verifyClientBundle(errors);
  }
  let hostStats = null;
  if (filePresence.get('lib/index.js')) {
    hostStats = await verifyHostBundle(errors);
  }

  if (filePresence.get('locale/en.json')) {
    await verifyMetaLocale('locale/en.json', errors);
  }
  if (filePresence.get('locale/zh.json')) {
    await verifyMetaLocale('locale/zh.json', errors);
  }

  let localeStats = null;
  if (filePresence.get('locale/zh-CN.json') && filePresence.get('locale/en-US.json')) {
    localeStats = await verifyLocales(errors);
  }

  if (errors.length > 0) {
    console.error(`[verify:package] FAILED with ${errors.length} issue(s):`);
    for (const issue of errors) {
      console.error(`  - ${issue}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(
    `[verify:package] OK: ${pkg.name}@${pkg.version} (${pkg.license}) — `
    + `${REQUIRED_FILES.length} required files verified, `
    + `${localeStats.keyCount} aligned locale keys, `
    + `lib/index.js (${hostStats.bytes} bytes) & lib/client.js (${clientStats.bytes} bytes) clean.`
  );
  const { fingerprint } = await import('./check-acceptance.mjs');
  console.log('[verified-build] ' + fingerprint());
}

main().catch((err) => {
  console.error(`[verify:package] Unexpected failure: ${err?.stack ?? err}`);
  process.exitCode = 1;
});
