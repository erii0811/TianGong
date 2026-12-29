// This bundle is installed once as a native profile package. Never infer a
// target from the active project, an RPC payload or a development link.
import { mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { controller } from './controller.mjs';
import { ensure, installedTree, local } from './storage.mjs';

export const inject = ['connection'];
export const name = 'tiangong-dsh-updates';

function githubPolicy() {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
  ensure(isAbsolute(home));
  const profiles = join(home, 'profiles');
  local(profiles, true);
  const here = realpathSync.native(import.meta.dirname);
  const [profileName] = relative(profiles, here).split(/[\\/]/);
  ensure(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(profileName));
  const profile = resolve(profiles, profileName);
  ensure(installedTree(profile, '@erii0811/tiangong-dsh-updates') === here);
  let root = resolve(home);
  for (const part of ['tiangong', 'updates', profileName]) {
    root = join(root, part);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    local(root, true);
  }
  return { mode: 'github', profile, root, channel: 'stable' };
}

export function apply(ctx) {
  ctx.effect(() => controller(ctx, githubPolicy()).dispose, name);
}
