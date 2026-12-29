// 仅生成待签字节或验证并组装两个外部签名。此工具不读私钥、不上传、不批准发布。
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { parseLosslessJson } from '../src/upstream/checked-json.mjs';
import { verifyEnvelope } from '../src/dsh/update/feed.mjs';
import { distribution, ensure, local } from '../src/dsh/update/storage.mjs';
import { PACKAGE_NAME } from '../src/dsh/shared/constants.mjs';

export function prepare(archive, sha256, issuedAt, expiresAt) {
  const { version } = distribution(archive, sha256);
  const asset = 'erii0811-tiangong-dsh-' + version + '.tgz';
  ensure(asset === basename(archive) && /^\d+\.\d+\.\d+(?:-rc\.\d+)?$/.test(version));
  ensure(Number.isSafeInteger(issuedAt) && Number.isSafeInteger(expiresAt) &&
    issuedAt <= Date.now() && expiresAt > Date.now() && expiresAt - issuedAt <= 90 * 86_400_000);
  return { schema: 'tiangong-dsh-update-v1', repository: 'erii0811/TianGong', name: PACKAGE_NAME,
    version, tag: 'dsh-v' + version, asset, bytes: local(archive).size, sha256, issuedAt, expiresAt };
}

export function assemble(archive, data, keys, issuer, approver) {
  const statement = parseLosslessJson(data);
  const expected = prepare(archive, statement.sha256, statement.issuedAt, statement.expiresAt);
  ensure(JSON.stringify(expected) === data);
  const envelope = { statement, issuer, approver };
  verifyEnvelope(envelope, { current: '0.0.0-alpha.0', channel: 'rc', keys });
  return envelope;
}

// Verify the final attachment against the operator's approved package and the
// public keys pinned in the intended controller. Never take keys from the feed.
export function verifyDelivery(archive, approved, file, keys, current, channel) {
  ensure(basename(file) === 'tiangong-update.json' && local(file).size <= 16_384);
  const raw = readFileSync(file);
  ensure(raw.length <= 16_384);
  const envelope = parseLosslessJson(new TextDecoder('utf-8', {fatal:true}).decode(raw));
  const s = verifyEnvelope(envelope, {keys, current, channel});
  ensure(s.sha256 === approved && local(archive).size === s.bytes);
  const expected = prepare(archive, approved, s.issuedAt, s.expiresAt);
  ensure(JSON.stringify(expected) === JSON.stringify(s));
  return { verified:true, scope:'offline-update', channel, current, version:s.version,
    artifact:approved, expiresAt:s.expiresAt, release:false };
}

if (import.meta.main) {
  const read = file => {
    ensure(local(resolve(file)).size < 16_384);
    return readFileSync(resolve(file), 'utf8');
  };
  try {
    const [mode, file, ...args] = process.argv.slice(2);
    const archive = resolve(file);
    let value;
    if (mode === 'verify' && args.length === 5) {
      const [approved, manifest, trust, current, channel] = args;
      console.log(JSON.stringify(verifyDelivery(archive, approved, resolve(manifest),
        parseLosslessJson(read(trust)), current, channel)));
    } else if (mode === 'statement' && args.length === 3) {
      value = prepare(archive, args[0], Date.now(), Number(args[1]));
    } else if (mode === 'assemble' && args.length === 5) {
      value = assemble(archive, read(args[0]), parseLosslessJson(read(args[1])), read(args[2]).trim(), read(args[3]).trim());
    } else throw new Error();
    if (mode !== 'verify') {
      const out = resolve(args.at(-1));
      local(dirname(out), true);
      writeFileSync(out, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
      console.log('Local output only. No upload or release approval.');
    }
  } catch {
    console.error('Update metadata rejected. Verify artifact, deadline, signatures and output location.');
    process.exitCode = 1;
  }
}
