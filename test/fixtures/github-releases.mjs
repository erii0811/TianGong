// Public GitHub asset contract. Never contact the network from these fixtures.
import { createHash } from 'node:crypto';

export function githubReleases() {
  const prefix = 'https://github.com/erii0811/TianGong/releases/download/';
  const listing = 'https://api.github.com/repos/erii0811/TianGong/releases?per_page=100';
  const digest = data => createHash('sha256').update(data).digest('hex');
  const releases = [], files = new Map(), calls = [];
  function publish(version, bytes) {
    const tag = 'dsh-v' + version, name = 'erii0811-tiangong-dsh-' + version + '.tgz';
    const id = 1000 + releases.length * 3;
    const asset = (id, name, data) => {
      const url = prefix + tag + '/' + name;
      files.set(url, data);
      return { id, name, size: data.length, digest: 'sha256:' + digest(data), state: 'uploaded',
        browser_download_url: url };
    };
    const entry = { id, tag_name: tag, draft: false, prerelease: version.includes('-rc.'),
      assets: [asset(id + 1, name, bytes), asset(id + 2, name + '.sha256',
        Buffer.from(digest(bytes) + '  ' + name + '\n'))] };
    releases.push(entry);
    return entry;
  }
  async function request(url) {
    calls.push(url);
    if (url === listing) return Response.json(releases);
    if (files.has(url)) return new Response(files.get(url));
    throw new Error('Unknown fixture URL');
  }
  return { publish, releases, files, calls, request, count: () => calls.length };
}
