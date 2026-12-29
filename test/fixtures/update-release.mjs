// 一次性测试公钥和合成的 GitHub 响应，仅供离线回归。
import { generateKeyPairSync, sign, createHash } from 'node:crypto';

export function mockReleases() {
  const pairs = ['issuer','approver'].map(() => generateKeyPairSync('ed25519'));
  const [issuer, approver] = pairs.map(p => p.publicKey.export({ type: 'spki', format: 'pem' }));
  const keys = { issuer, approver };
  let listing = [], bytes, envelope, requests = 0;
  function publish(version, body, expiresAt = Date.now() + 3_600_000) {
    bytes = body;
    const tag = 'dsh-v' + version, asset = 'erii0811-tiangong-dsh-' + version + '.tgz';
    const statement = {
      schema: 'tiangong-dsh-update-v1', repository: 'erii0811/TianGong', name: '@erii0811/tiangong-dsh',
      version, tag, asset, bytes: body.length, sha256: createHash('sha256').update(body).digest('hex'),
      issuedAt: Date.now() - 1000, expiresAt,
    };
    const [a, b] = pairs.map(k => sign(null, Buffer.from(JSON.stringify(statement)), k.privateKey).toString('base64'));
    envelope = { statement, issuer: a, approver: b };
    listing = [{ tag_name: tag, draft: false, prerelease: version.includes('-rc.'),
      assets: ['tiangong-update.json', asset].map(name => ({
        name, state: 'uploaded', browser_download_url: 'https://github.com/erii0811/TianGong/releases/download/' + tag + '/' + name,
      })) }];
    return envelope;
  }
  async function request(url) {
    ++requests;
    if (url.startsWith('https://api.github.com/')) return Response.json(listing);
    if (url.endsWith('tiangong-update.json')) return Response.json(envelope);
    if (url.endsWith('.tgz')) return new Response(bytes);
    throw new Error('Unknown test URL');
  }
  return { keys, publish, request, count: () => requests };
}
