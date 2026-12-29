/** 固定发行源。普通版信任 GitHub，受管版另验本地固定的两份签名。 */
import { createHash, createPublicKey, verify } from 'node:crypto';
import { parseLosslessJson } from '../../upstream/checked-json.mjs';
import { PACKAGE_NAME } from '../shared/constants.mjs';

const repository = 'erii0811/TianGong';
const listUrl = 'https://api.github.com/repos/' + repository + '/releases?per_page=100';
const assetRoot = 'https://github.com/' + repository + '/releases/download/';
const signatureFile = 'tiangong-update.json';
const archiveName = version => 'erii0811-tiangong-dsh-' + version + '.tgz';
const maxPackage = 16 * 1024 * 1024;
const maxStatement = 16 * 1024;
const maxAge = 90 * 24 * 60 * 60 * 1000;
const fields = ['schema', 'repository', 'name', 'version', 'tag', 'asset', 'bytes', 'sha256', 'issuedAt', 'expiresAt'];
const stages = { alpha: 0, rc: 1, stable: 2 };

function check(value, reason) {
  if (!value) throw new Error(reason);
}

function versionParts(value) {
  if (typeof value !== 'string' || value.length > 80) return;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(alpha|rc)\.(0|[1-9]\d*))?$/.exec(value);
  if (!match) return;
  const [, major, minor, patch, stage = 'stable', build = '0'] = match;
  const parts = [+major, +minor, +patch, stages[stage], +build];
  if (parts.every(Number.isSafeInteger)) return parts;
}

export function compareVersions(a, b) {
  const left = versionParts(a), right = versionParts(b);
  check(left && right, '版本号无效');
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

function candidate(version, current, channel) {
  const parts = versionParts(version);
  return parts && parts[3] >= stages[channel] && compareVersions(version, current) > 0;
}

function pinnedKey(pem) {
  // createPublicKey 也接受私钥和证书，此处只接受单个 Ed25519 SPKI 公钥。
  check(typeof pem === 'string' && pem.length <= 256, '更新公钥缺失或格式无效');
  const normalized = pem.replaceAll('\r\n', '\n').trim();
  check(normalized.startsWith('-----BEGIN PUBLIC KEY-----\n'), '更新公钥格式无效');
  let key;
  try {
    key = createPublicKey(normalized);
  } catch {
    throw new Error('更新公钥解析失败');
  }
  check(key.asymmetricKeyType === 'ed25519' && key.export({ format: 'pem', type: 'spki' }).trim() === normalized,
    '更新公钥必须是 Ed25519 SPKI');
  return key;
}

function policy(current, channel, keys) {
  check(versionParts(current) && (channel === 'stable' || channel === 'rc'), '当前版本或更新渠道无效');
  const issuer = pinnedKey(keys?.issuer), approver = pinnedKey(keys?.approver);
  check(!issuer.equals(approver), '发行与审批必须使用两把不同的公钥');
  return { current, channel, issuer, approver };
}

// Only an explicitly selected, keyless controller may trust GitHub alone.
// Missing or invalid enterprise keys never select this policy.
export function updateMode({ mode = 'signed', keys }) {
  check(mode === 'signed' || (mode === 'github' && keys === undefined), '更新信任配置无效');
  return mode;
}

export function validateKeys(keys) {
  policy('0.0.0', 'stable', keys);
}

function signatureValid(data, key, signature) {
  if (typeof signature !== 'string' || signature.length !== 88) return false;
  const bytes = Buffer.from(signature, 'base64');
  return bytes.length === 64 && bytes.toString('base64') === signature && verify(null, data, key, bytes);
}

function checkTime({ issuedAt, expiresAt }, now) {
  check([issuedAt, expiresAt, now].every(Number.isSafeInteger) && issuedAt >= 0 &&
    issuedAt <= now && now < expiresAt && expiresAt - issuedAt <= maxAge, '更新声明尚未生效、已过期或有效期无效');
}

function checkEnvelope(envelope, { current, channel, issuer, approver }, now) {
  check(envelope && typeof envelope === 'object' && !Array.isArray(envelope) &&
    Object.keys(envelope).length === 3 && ['statement', 'issuer', 'approver'].every(k => Object.hasOwn(envelope, k)),
    '更新签名文件格式无效');
  const s = envelope.statement;
  const names = s && typeof s === 'object' ? Object.getOwnPropertyNames(s) : [];
  check(names.length === fields.length && fields.every((k, i) => k === names[i]) &&
    (Object.getPrototypeOf(s) === Object.prototype || Object.getPrototypeOf(s) === null) &&
    s.schema === 'tiangong-dsh-update-v1' && s.repository === repository && s.name === PACKAGE_NAME &&
    candidate(s.version, current, channel) && s.tag === 'dsh-v' + s.version && s.asset === archiveName(s.version) &&
    Number.isSafeInteger(s.bytes) && s.bytes > 0 && s.bytes <= maxPackage &&
    typeof s.sha256 === 'string' && /^[0-9a-f]{64}$/.test(s.sha256), '更新声明与发行要求不符');
  checkTime(s, now);
  const data = Buffer.from(JSON.stringify(s), 'utf8');
  check(signatureValid(data, issuer, envelope.issuer) && signatureValid(data, approver, envelope.approver),
    '更新双签名验证失败');
  return s;
}

/** 在安装前可再次离线验证保存的声明。 */
export function verifyEnvelope(envelope, { current, channel, keys, now = Date.now() }) {
  return checkEnvelope(envelope, policy(current, channel, keys), now);
}

function latest(releases, { current, channel }) {
  check(Array.isArray(releases) && releases.length <= 100, '发行列表无效');
  const seen = new Set();
  let selected;
  for (const release of releases) {
    check(typeof release?.tag_name === 'string', '发行标签无效');
    if (!release.tag_name.startsWith('dsh-v') || release.draft === true) continue;
    const version = release.tag_name.slice(5);
    if (!candidate(version, current, channel)) continue;
    check(release.draft === false && release.prerelease === version.includes('-rc.'), '发行状态与标签不符');
    check(!seen.has(version), '发行标签重复');
    seen.add(version);
    if (!selected || compareVersions(version, selected.version) > 0) selected = { version, release };
  }
  return selected;
}

function asset(release, name, limit) {
  check(Array.isArray(release.assets), '更新附件列表无效');
  const matches = release.assets.filter(item => item?.name === name);
  check(matches.length === 1, '更新附件缺失或重复');
  const { browser_download_url, state, size, digest } = matches[0];
  const url = assetRoot + release.tag_name + '/' + name;
  check(browser_download_url === url && (state === undefined || state === 'uploaded') &&
    (digest == null || (typeof digest === 'string' && /^sha256:[0-9a-f]{64}$/.test(digest))) &&
    (size === undefined || (Number.isSafeInteger(size) && size > 0 && size <= limit)), '更新附件地址或元数据无效');
  return { url, limit, size, sha256: digest?.slice(7) };
}

function githubAsset(release, name, limit) {
  const result = asset(release, name, limit);
  const entry = release.assets.find(a => a.name === name);
  check(entry.state === 'uploaded' && result.size && result.sha256 &&
    Number.isSafeInteger(entry.id) && entry.id > 0, 'GitHub 附件元数据不完整');
  return { ...result, id: entry.id };
}

function githubStatement(version, release, checkedAt) {
  const name = archiveName(version);
  const pkg = githubAsset(release, name, maxPackage);
  const sum = githubAsset(release, name + '.sha256', 512);
  const statement = { schema: 'tiangong-github-v1', repository, name: PACKAGE_NAME, version,
    tag: release.tag_name, asset: name, bytes: pkg.size, sha256: pkg.sha256,
    releaseId: release.id, packageId: pkg.id, checksumId: sum.id, checksum: sum.sha256, checkedAt };
  return { pkg, sum, statement };
}

// Local receipt only. Never accepted by verifyEnvelope or the signing CLI.
export function verifyReceipt(envelope, options) {
  if (updateMode(options) === 'signed') return verifyEnvelope(envelope, options);
  const { current, channel, now = Date.now(), archived = false } = options;
  const s = envelope?.statement;
  check(s && Object.keys(envelope).length === 1 && Object.hasOwn(envelope, 'statement') &&
    s.schema === 'tiangong-github-v1' && s.repository === repository && s.name === PACKAGE_NAME &&
    versionParts(current) && ['stable', 'rc'].includes(channel) && candidate(s.version, current, channel) &&
    s.tag === 'dsh-v' + s.version && s.asset === archiveName(s.version) &&
    Number.isSafeInteger(s.bytes) && s.bytes > 0 && s.bytes <= maxPackage &&
    [s.sha256, s.checksum].every(h => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h)) &&
    [s.releaseId, s.packageId, s.checksumId].every(n => Number.isSafeInteger(n) && n > 0) &&
    s.packageId !== s.checksumId && Number.isSafeInteger(s.checkedAt) && s.checkedAt > 0 &&
    (archived || (s.checkedAt <= now && now - s.checkedAt < 86_400_000)), 'GitHub 更新记录无效或过期');
  return s;
}

// 只允许已核对的 GitHub 附件跳转一次，绝不跟随 API 分页或重定向到其他地址。
function assetRedirect(location) {
  let target;
  try {
    target = new URL(location);
  } catch {
    throw new Error('更新附件跳转地址无效');
  }
  check(target.protocol === 'https:' && !target.port && !target.username && !target.password && !target.hash &&
    ['release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(target.hostname),
    '更新附件跳转地址不受信任');
  return target.href;
}

async function download({ url, limit, size, sha256 }, request, signal) {
  const listing = url === listUrl;
  const headers = { Accept: listing ? 'application/vnd.github+json' : 'application/octet-stream' };
  for (let hop = 0; ; hop++) {
    signal.throwIfAborted();
    const response = await request(url, {
      method: 'GET', redirect: 'manual', credentials: 'omit', referrerPolicy: 'no-referrer', headers, signal,
    });
    const reader = response.body?.getReader();
    const cancel = () => reader?.cancel().catch(() => {});
    signal.addEventListener('abort', cancel, { once: true });
    try {
      signal.throwIfAborted();
      check(!response.redirected && (!response.url || response.url === url), '更新源发生了意外跳转');
      if ([403, 429].includes(response.status)) {
        const retry = response.headers.get('retry-after');
        const reset = response.headers.get('x-ratelimit-reset');
        const exhausted = response.headers.get('x-ratelimit-remaining') === '0';
        if (exhausted || retry !== null || response.status === 429) {
          const now = Date.now();
          const retryAt = Math.max(now + 60_000,
            /^\d{1,8}$/.test(retry) ? now + Number(retry) * 1000 : 0,
            exhausted && /^\d{1,11}$/.test(reset) ? Number(reset) * 1000 + 1000 : 0);
          throw Object.assign(new Error('GitHub 请求限流'), { code: 'UPDATE_LIMIT', retryAt });
        }
      }
      if (!listing && hop === 0 && [301, 302, 303, 307, 308].includes(response.status)) {
        url = assetRedirect(response.headers.get('location'));
        continue;
      }
      check(response.status === 200 && reader, '获取发行信息或附件失败');
      const length = response.headers.get('content-length');
      check(length === null || (/^\d+$/.test(length) && Number(length) <= (size ?? limit)), '更新响应过大或长度无效');
      // 长度头可能缺失或只反映传输压缩后的大小，始终对实际读取的字节计数。
      const bytes = Buffer.alloc(size ?? limit);
      let offset = 0;
      for (;;) {
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        check(offset + value.byteLength <= bytes.length, '更新响应超过大小限制');
        bytes.set(value, offset);
        offset += value.byteLength;
      }
      check(offset > 0 && (size === undefined || offset === size), '更新附件大小不符');
      const content = bytes.subarray(0, offset);
      if (sha256) check(createHash('sha256').update(content).digest('hex') === sha256, '更新附件摘要不符');
      return content;
    } finally {
      signal.removeEventListener('abort', cancel);
      cancel();
    }
  }
}

function json(bytes) {
  return parseLosslessJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
}

export async function fetchUpdate({ current, channel, keys, mode, signal, request = fetch, now,
  baseline, recheck }) {
  const github = updateMode({ mode, keys }) === 'github';
  check(versionParts(current) && ['stable','rc'].includes(channel), '当前版本或更新渠道无效');
  check((baseline === undefined && recheck === undefined) || github, '受管更新不能切换验证方式');
  const trust = github ? { current, channel, mode } : policy(current, channel, keys);
  const deadline = AbortSignal.timeout(30_000);
  const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
  // 即使请求实现未及时处理 signal，也让宿主能结束等待并卸载插件。
  const get = async options => {
    const cancelled = Promise.withResolvers();
    const stop = () => cancelled.reject(abort.reason);
    abort.addEventListener('abort', stop, { once: true });
    try {
      return await Promise.race([download(options, request, abort), cancelled.promise]);
    } finally {
      abort.removeEventListener('abort', stop);
    }
  };
  const releases = json(await get({ url: listUrl, limit: 4 * 1024 * 1024 }));
  check(Array.isArray(releases) && releases.length <= 100, '发行列表无效');
  const selected = latest(baseline === undefined ? releases :
    releases.filter(r => r?.tag_name === 'dsh-v' + baseline), trust);
  if (!selected) return null;
  const { release, version } = selected;
  if (github) {
    const { pkg, sum, statement } = githubStatement(version, release, recheck?.statement?.checkedAt ?? now ?? Date.now());
    const envelope = { statement };
    verifyReceipt(envelope, { ...trust, now });
    if (recheck) {
      if (JSON.stringify(recheck) !== JSON.stringify(envelope)) return { changed: true };
      return { envelope };
    }
    const checksum = await get(sum);
    const expected = statement.sha256 + '  ' + statement.asset;
    check(['', '\n', '\r\n'].some(eol => checksum.equals(Buffer.from(expected + eol))),
      'GitHub 校验文件与安装包不一致');
    const bytes = await get(pkg);
    return { bytes, envelope };
  }
  const manifest = asset(release, signatureFile, maxStatement);
  const archive = asset(release, archiveName(version), maxPackage);
  const envelope = json(await get(manifest));
  const statement = checkEnvelope(envelope, trust, now ?? Date.now());
  check(statement.version === version && (archive.size === undefined || archive.size === statement.bytes) &&
    (archive.sha256 === undefined || archive.sha256 === statement.sha256), '更新声明与所选发行版本或附件不符');
  const bytes = await get({ ...archive, size: statement.bytes, sha256: statement.sha256 });
  checkTime(statement, now ?? Date.now());
  return { bytes, envelope };
}
