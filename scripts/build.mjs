/**
 * 天工 DSH（@erii0811/tiangong-dsh）构建脚本
 * - Host: src/dsh/host/index.mjs -> lib/index.js (ESM, node22, external @deepseek-ai/*)
 * - Client: src/dsh/client/index.js -> lib/client.js (CJS + window.__ModuleLoader__.load 外壳, chrome110)
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');

async function loadPackageManifest() {
  const pkgPath = resolve(REPO_ROOT, 'package.json');
  const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
  if (typeof pkg.name !== 'string' || !pkg.name.trim()) {
    throw new Error('package.json is missing a valid "name" field');
  }
  return pkg;
}

async function buildHost(isProduction) {
  const outfile = resolve(REPO_ROOT, 'lib/index.js');
  await build({
    entryPoints: [resolve(REPO_ROOT, 'src/dsh/host/index.mjs')],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: ['node22'],
    mainFields: ['module', 'main'],
    external: ['@deepseek-ai/*'],
    banner: {
      js: [
        "import { createRequire as __tgCreateRequire } from 'node:module';",
        "import { dirname as __tgDirname } from 'node:path';",
        "import { fileURLToPath as __tgFileURLToPath } from 'node:url';",
        'const require = __tgCreateRequire(import.meta.url);',
        'const __filename = __tgFileURLToPath(import.meta.url);',
        'const __dirname = __tgDirname(__filename);',
      ].join('\n'),
    },
    sourcemap: false,
    legalComments: 'eof',
    minify: isProduction,
  });
  return outfile;
}

async function buildClient(pkgName, isProduction) {
  const outfile = resolve(REPO_ROOT, 'lib/client.js');
  const result = await build({
    entryPoints: [resolve(REPO_ROOT, 'src/dsh/client/index.js')],
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    target: ['chrome110'],
    external: ['react', 'react-dom', '@deepseek-ai/*'],
    write: false,
    sourcemap: false,
    legalComments: 'none',
    minify: isProduction,
  });

  const bundled = result.outputFiles?.[0]?.text;
  if (!bundled) {
    throw new Error('esbuild did not produce a client bundle');
  }

  const wrapped = [
    'window.__ModuleLoader__.load({',
    `  id: ${JSON.stringify(pkgName)},`,
    '  factory: (require) => {',
    '    var module = { exports: {} };',
    '    var exports = module.exports;',
    bundled.replace(/\r?\n+$/u, ''),
    '    return module.exports;',
    '  }',
    '});',
    '',
  ].join('\n');

  await writeFile(outfile, wrapped, 'utf8');
  return outfile;
}

async function main() {
  const pkg = await loadPackageManifest();
  const isProduction = process.env.NODE_ENV === 'production';
  await mkdir(resolve(REPO_ROOT, 'lib'), { recursive: true });

  const [hostOut, clientOut] = await Promise.all([
    buildHost(isProduction),
    buildClient(pkg.name, isProduction),
  ]);

  console.log(`[build] Built Host bundle: ${hostOut}`);
  console.log(`[build] Built Client bundle: ${clientOut}`);
}

main().catch((err) => {
  console.error(`[build] Failed: ${err?.stack ?? err}`);
  process.exit(1);
});
