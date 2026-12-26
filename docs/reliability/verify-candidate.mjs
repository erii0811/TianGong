// Offline only. Read the package as data, never load code from the archive.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { inspectRelease, packageEntries } from '../../scripts/release-attestation.mjs';

export const sha = data => createHash('sha256').update(data).digest('hex');

export function verifyCandidate(inventory, file, root, tools = root) {
  const { build, ...pkg } = inventory.candidate;
  const { components } = inventory;
  for (const [name, digest] of Object.entries(components)) {
    assert.match(name, /^[a-z-]+\.(?:mjs|ps1)$/);
    assert.equal(sha(readFileSync(join(tools, 'scripts', name))), digest, name);
  }

  // Use the archived lib files in the build fingerprint. A local developer build may be older.
  assert.deepEqual(inspectRelease(file), pkg);
  const entries = new Map(packageEntries(file, pkg.artifact));
  assert.equal(entries.size, inventory.files);
  for (const [name, data] of entries) {
    if (!name.startsWith('lib/')) assert.ok(data.equals(readFileSync(join(root, name))), name);
  }
  const inputs = ['package.json', 'cordis.patch.yml', 'docs/INHERITANCE.md', 'docs/ACCEPTANCE-106.md',
    'lib/index.js', 'lib/client.js'];
  const from = name => /^(scripts|test)(\/|$)/.test(name) ? tools : root;
  for (const dir of ['src', 'test', 'scripts', 'locale']) {
    for (const item of readdirSync(join(from(dir), dir), { recursive: true, withFileTypes: true })) {
      if (item.isFile() && /\.(?:m?js|json|ps1)$/.test(item.name)) {
        inputs.push(relative(from(dir), join(item.parentPath, item.name)).replaceAll('\\', '/'));
      }
    }
  }
  const fingerprint = createHash('sha256');
  for (const name of inputs.sort()) {
    fingerprint.update(name).update('\0').update(entries.get(name) ?? readFileSync(join(from(name), name))).update('\0');
  }
  assert.equal(fingerprint.digest('hex'), build);
  return { inputs:inputs.length, files:entries.size };
}
