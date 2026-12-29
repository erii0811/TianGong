// Build a portable GitHub updater or a controller with fixed enterprise trust.
import { mkdirSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { build } from 'esbuild';
import { parseLosslessJson } from '../src/upstream/checked-json.mjs';
import { validateKeys } from '../src/dsh/update/feed.mjs';
import { local, snapshot, ensure } from '../src/dsh/update/storage.mjs';

export async function buildController(file, output) {
  if (file === '--github') {
    return writeBundle(output, "export { name, inject, apply } from './src/dsh/update/github-entry.mjs';", true);
  }
  ensure(local(file).size <= 4096);
  const { keys, initial, channel = 'stable', root } = parseLosslessJson(readFileSync(file, 'utf8'));
  validateKeys(keys);
  ensure(['stable', 'rc'].includes(channel));
  const policy = { keys: { issuer: keys.issuer, approver: keys.approver }, channel, root,
    initial: { path: initial.path, archive: initial.archive, sha256: initial.sha256 } };
  local(root, true);
  ensure(!readdirSync(root).length && root !== output && dirname(output) !== root);
  snapshot(policy, null);
  const code = [
    "import {controller} from './src/dsh/update/controller.mjs';",
    "export const inject = ['connection'];",
    "export const name = 'tiangong-dsh-updates';",
    'export function apply(ctx) {',
    '  ctx.effect(() => controller(ctx, ' + JSON.stringify(policy) + ').dispose, name);',
    '}',
  ].join('\n');
  return writeBundle(output, code, false);
}

async function writeBundle(output, code, github) {
  local(dirname(output), true);
  const name = '@erii0811/tiangong-dsh-updates';
  const pkg = { name, version: github ? '0.2.0' : '0.1.0', private: true, type: 'module',
    main: './index.js', license: 'GPL-3.0-only',
    description: github ? 'TianGong DSH automatic updates from erii0811/TianGong on GitHub' : 'TianGong managed updates',
    dsh: { bundle: { patch: './cordis.patch.yml' }, compatibility: {
      dsh: '0.3.0-rc.1', dshReleases: { '0.3.0-rc.1': 'compatible' }, profiles: ['web','desktop'],
    } } };
  const result = await build({
    stdin: { contents: code, resolveDir: resolve(import.meta.dirname, '..') },
    bundle: true, format: 'esm', platform: 'node', target: 'node22', external: ['@deepseek-ai/*'], write: false,
  });
  mkdirSync(output, { mode: 0o700 });
  const write = (name, content) => writeFileSync(join(output, name), content, { mode: 0o600, flag: 'wx' });
  write('index.js', result.outputFiles[0].contents);
  write('cordis.patch.yml', "- insert:\n    - id: tiangong-dsh-updates\n      name: '" + name + "'\n");
  write('package.json', JSON.stringify(pkg, null, 2));
  write('LICENSE', readFileSync(new URL('../LICENSE', import.meta.url)));
}

if (import.meta.main) {
  try {
    ensure(process.argv.length === 4);
    await buildController(process.argv[2] === '--github' ? '--github' : resolve(process.argv[2]), resolve(process.argv[3]));
    console.log('Controller built locally. No profile was modified.');
  } catch {
    console.error('Cannot build controller. Check policy, public keys, baseline and dedicated directories.');
    process.exitCode = 1;
  }
}
