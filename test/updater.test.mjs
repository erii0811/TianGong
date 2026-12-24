import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  closeSync,
  existsSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';

import {
  DEPLOY_FILES,
  FORK_ORIGIN,
  FORK_SCHEMA_VERSION,
  LEGACY_STATIC_RULE_PATH,
  LEGACY_STATIC_RULE_SHA256,
  PACKAGE_ID,
  PLUGIN_REPOSITORY,
  applyBundleToPluginDir,
  decodeReleaseBundle,
  releaseBundleFilename,
  releaseChecksumFilename,
  sha256Hex,
  validateReleaseBundle
} from '../src/core/release-package.mjs';
import {
  acknowledgeReleaseNotes,
  acquireUpdateLock,
  assertAllowedDownloadUrl,
  checkForRelease,
  checkReleaseViaWebRedirect,
  compareVersions,
  getUpdateStatePath,
  isDragonRiderBusy,
  parseChangelogEntries,
  parseRepositorySlug,
  readChangelogEntryForVersion,
  readInstalledVersion,
  readRecentReleaseNotes,
  readUpdateState,
  reconcileReleaseNotesState,
  releaseUpdateLock,
  runBackgroundPollOnce,
  runUpdateCheck,
  runUpdateInstall,
  startBackgroundUpdater,
  stopDragonSidecars
} from '../src/core/updater.mjs';
import { PLUGIN_DISPLAY_NAME, SIDECAR_ID } from '../src/core/plugin-meta.mjs';
import { saveSettings } from '../src/core/settings.mjs';
import { readEvents } from '../src/core/events.mjs';
import { createControlServer } from '../src/sidecar/control-server.mjs';

function makeTempDir(prefix = 'dr-updater-test-') {
  const root = (() => {
    try {
      return realpathSync.native(tmpdir());
    } catch {
      return tmpdir();
    }
  })();
  return mkdtempSync(join(root, prefix));
}

function withTempSandbox(fn) {
  const base = makeTempDir();
  const dataDir = join(base, 'data');
  const pluginRoot = join(base, 'plugin');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(pluginRoot, { recursive: true });
  return Promise.resolve()
    .then(() => fn({ base, dataDir, pluginRoot }))
    .finally(() => {
      try {
        rmSync(base, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    });
}

function createSyntheticBundle(version = '0.5.0', {
  repository = PLUGIN_REPOSITORY,
  forkOrigin = FORK_ORIGIN,
  forkSchemaVersion = FORK_SCHEMA_VERSION,
  id = PACKAGE_ID,
  manifestOverrides = {},
  fileOverrides = {},
  omitFiles = [],
  pluginJsonRawBytes = null,
} = {}) {
  const manifest = {
    name: PACKAGE_ID,
    displayName: PLUGIN_DISPLAY_NAME,
    version,
    repository: `https://github.com/${PLUGIN_REPOSITORY}`,
    homepage: `https://github.com/${PLUGIN_REPOSITORY}`,
    ...manifestOverrides,
  };

  const defaultContent = (rel) => {
    if (rel === 'plugin.json') {
      return pluginJsonRawBytes || Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    }
    if (rel === 'hooks.json') {
      return Buffer.from('{"hooks":{}}\n', 'utf8');
    }
    if (rel === 'sidecars/dragon-bridge/sidecar.json') {
      return Buffer.from(`{"id":"${SIDECAR_ID}","version":"${version}"}\n`, 'utf8');
    }
    if (rel === 'CHANGELOG.md') {
      return Buffer.from(
        `# 更新日志\n\n## v${version}（2026-12-23）\n\n独立龙骑士 v${version} 概要。\n\n### 新增与增强\n- 新增独立热更新引擎\n`,
        'utf8'
      );
    }
    return Buffer.from(`// synthetic ${rel} v${version}\n`, 'utf8');
  };

  const omitSet = new Set(omitFiles);
  const files = {};
  for (const rel of DEPLOY_FILES) {
    if (omitSet.has(rel)) continue;
    const raw = Object.hasOwn(fileOverrides, rel)
      ? (Buffer.isBuffer(fileOverrides[rel]) ? fileOverrides[rel] : Buffer.from(String(fileOverrides[rel]), 'utf8'))
      : defaultContent(rel);
    files[rel] = {
      encoding: 'base64',
      size: raw.length,
      sha256: sha256Hex(raw),
      content: raw.toString('base64'),
    };
  }

  return {
    schemaVersion: 1,
    id,
    displayName: PLUGIN_DISPLAY_NAME,
    forkOrigin,
    forkSchemaVersion,
    repository,
    version,
    createdAt: '2026-12-23T01:00:00.000Z',
    files,
  };
}

function packBundleGz(bundleObj) {
  const gzBytes = gzipSync(Buffer.from(JSON.stringify(bundleObj), 'utf8'));
  const sha = sha256Hex(gzBytes);
  return { gzBytes, sha };
}

function seedInstalledPlugin(pluginRoot, version = '0.4.1', extraFiles = {}) {
  const baseBundle = createSyntheticBundle(version);
  const decoded = validateReleaseBundle(baseBundle, { expectedVersion: version });
  applyBundleToPluginDir(pluginRoot, { bundle: decoded.bundle, decodedFiles: decoded.decoded });
  for (const [rel, content] of Object.entries(extraFiles)) {
    const abs = join(pluginRoot, ...rel.split('/'));
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}

function makeMockResponse({ status = 200, body = '', headers = {}, url = '' } = {}) {
  const buf = Buffer.isBuffer(body)
    ? body
    : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  const lowerHeaders = new Map(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)])
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: {
      get(name) {
        return lowerHeaders.get(String(name).toLowerCase()) ?? null;
      },
    },
    body: (async function* () {
      if (buf.length > 0) yield buf;
    })(),
    async arrayBuffer() {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
    async text() {
      return buf.toString('utf8');
    },
  };
}

// =============================================================================
// 1. compareVersions / parseRepositorySlug / jlxzl/TianGong 全链路拦截
// =============================================================================

test('updater semver & slug: compareVersions 与 parseRepositorySlug 边界与安全拦截', () => {
  // SemVer 比较
  assert.equal(compareVersions('0.5.0', '0.4.1'), 1);
  assert.equal(compareVersions('v0.4.1', '0.4.1'), 0);
  assert.equal(compareVersions('V1.2.3+build.99', '1.2.3'), 0);
  assert.equal(compareVersions('0.5.0-rc.1', '0.5.0'), -1);
  assert.equal(compareVersions('0.5.0-alpha.2', '0.5.0-alpha.10'), -1);
  assert.equal(compareVersions('0.5.0-1', '0.5.0-alpha'), -1);
  assert.equal(compareVersions('0.5.0-alpha', '0.5.0-alpha.1'), -1);
  assert.equal(compareVersions('0.10.0', '0.4.9'), 1);
  assert.equal(compareVersions('not-semver', '0.4.1'), null);
  assert.equal(compareVersions('0.4.1-01', '0.4.1'), null);
  assert.equal(compareVersions(null, '0.4.1'), null);

  // parseRepositorySlug 合法形态
  assert.deepEqual(parseRepositorySlug('erii0811/TianGong'), {
    owner: 'erii0811',
    repo: 'TianGong',
    slug: 'erii0811/TianGong',
  });
  assert.deepEqual(parseRepositorySlug('https://github.com/erii0811/TianGong.git'), {
    owner: 'erii0811',
    repo: 'TianGong',
    slug: 'erii0811/TianGong',
  });
  assert.deepEqual(parseRepositorySlug('git+https://www.github.com/erii0811/TianGong/'), {
    owner: 'erii0811',
    repo: 'TianGong',
    slug: 'erii0811/TianGong',
  });

  // parseRepositorySlug 非法/危险形态拦截
  assert.equal(parseRepositorySlug(''), null);
  assert.equal(parseRepositorySlug('https://evil.com/erii0811/TianGong'), null);
  const fakeCredUrl = `https://user:${['ghp', '123456789012345678901234567890'].join('_')}@github.com/erii0811/TianGong`;
  assert.equal(parseRepositorySlug(fakeCredUrl), null);
  assert.equal(parseRepositorySlug('https://user@github.com/erii0811/TianGong'), null);
  assert.equal(parseRepositorySlug('https://github.com:8443/erii0811/TianGong'), null);
  assert.equal(parseRepositorySlug('https://github.com/erii0811/../jlxzl/TianGong'), null);
  assert.equal(parseRepositorySlug('erii0811/TianGong/extra'), null);
  assert.equal(parseRepositorySlug('erii0811/TianGong.git.git'), null);
  assert.equal(parseRepositorySlug('../TianGong'), null);
  assert.equal(parseRepositorySlug('erii0811/..'), null);
  assert.equal(parseRepositorySlug('erii0811/Tian\nGong'), null);
  assert.equal(parseRepositorySlug('https://github.com/erii0811/TianGong?foo=1'), null);
  assert.equal(parseRepositorySlug('ftp://github.com/erii0811/TianGong'), null);
});

test('updater upstream block: jlxzl/TianGong 各类变体全链路拦截且零网络请求', async () => {
  await withTempSandbox(async ({ dataDir, pluginRoot }) => {
    seedInstalledPlugin(pluginRoot, '0.4.1');
    let networkCalls = 0;
    const failFetch = async () => {
      networkCalls += 1;
      throw new Error('should not issue any network call');
    };

    const blockedInputs = [
      'jlxzl/TianGong',
      'JLXZL/tiangong',
      'https://github.com/jlxzl/TianGong',
      'https://github.com/jlxzl/TianGong.git',
      'git+https://www.github.com/jlxzl/TianGong.git',
      'ssh://git@github.com/jlxzl/TianGong.git',
      'git@github.com:jlxzl/TianGong.git',
      'github:jlxzl/TianGong',
      'https://github.com/erii0811/%2e%2e/jlxzl/TianGong',
    ];

    for (const repo of blockedInputs) {
      const checkRes = await checkForRelease({ repository: repo, currentVersion: '0.4.1', fetchImpl: failFetch });
      assert.equal(checkRes.status, 'fork-source-blocked', `checkForRelease must block ${repo}`);
      assert.equal(checkRes.canInstall, false);

      const redirectRes = await checkReleaseViaWebRedirect(repo, { currentVersion: '0.4.1', fetchImpl: failFetch });
      assert.equal(redirectRes.status, 'fork-source-blocked', `checkReleaseViaWebRedirect must block ${repo}`);
    }

    const stateAfterCheck = await runUpdateCheck({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      repository: 'jlxzl/TianGong',
      force: true,
      fetchImpl: failFetch,
    });
    assert.equal(stateAfterCheck.status, 'fork-source-blocked');
    assert.equal(stateAfterCheck.canInstall, false);

    const installRes = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      repository: 'https://github.com/jlxzl/TianGong.git',
      fetchImpl: failFetch,
    });
    assert.equal(installRes.ok, false);
    assert.equal(installRes.applied, false);
    assert.equal(installRes.updateState.status, 'fork-source-blocked');
    assert.equal(networkCalls, 0);
  });
});

// =============================================================================
// 2. release-package 集成：三档写序、BOM/篡改/上游拦截、旧规则精确清理、失败回滚
// =============================================================================

test('release-package: 三档顺序、BOM/篡改/上游仓拦截、精确旧规则清理与中途失败逆序回滚', async () => {
  await withTempSandbox(async ({ pluginRoot }) => {
    // 2a. 三档写入顺序与 plugin.json 末写
    const v050 = createSyntheticBundle('0.5.0');
    const { gzBytes } = packBundleGz(v050);
    const decoded = decodeReleaseBundle(gzBytes, '0.5.0');
    assert.equal(decoded.bundle.version, '0.5.0');
    assert.equal(decoded.decodedFiles.size, DEPLOY_FILES.length);

    const writeOrder = [];
    const applied = applyBundleToPluginDir(pluginRoot, decoded, {
      beforeWriteFile: (rel) => writeOrder.push(rel),
    });
    assert.equal(applied.version, '0.5.0');
    assert.equal(applied.filesWritten, DEPLOY_FILES.length);
    assert.equal(applied.retiredLegacyRule, false);
    assert.equal(writeOrder[writeOrder.length - 1], 'plugin.json');
    assert.deepEqual(
      writeOrder.slice(writeOrder.length - 3, writeOrder.length - 1).sort(),
      ['hooks.json', 'sidecars/dragon-bridge/sidecar.json']
    );
    assert.equal(readInstalledVersion(pluginRoot), '0.5.0');

    // 2b. UTF-8 BOM in plugin.json 必须拒收
    const bomManifestBytes = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(JSON.stringify({ name: PACKAGE_ID, version: '0.5.1', repository: PLUGIN_REPOSITORY }), 'utf8'),
    ]);
    const bomBundle = createSyntheticBundle('0.5.1', { pluginJsonRawBytes: bomManifestBytes });
    assert.throws(
      () => decodeReleaseBundle(packBundleGz(bomBundle).gzBytes, '0.5.1'),
      /UTF-8 BOM/
    );

    // 2c. 文件哈希篡改拒收
    const tamperedBundle = createSyntheticBundle('0.5.2');
    tamperedBundle.files['README.md'].content = Buffer.from('tampered content', 'utf8').toString('base64');
    assert.throws(
      () => decodeReleaseBundle(packBundleGz(tamperedBundle).gzBytes, '0.5.2'),
      /哈希校验失败/
    );

    // 2d. 上游仓指向拒收（外层对象 + 内层 plugin.json，覆盖 api/raw/codeload 变体）
    const upstreamOuter = createSyntheticBundle('0.5.3', {
      repository: { type: 'git', url: 'https://github.com/jlxzl/TianGong.git' },
    });
    assert.throws(
      () => decodeReleaseBundle(packBundleGz(upstreamOuter).gzBytes, '0.5.3'),
      /上游原版天工/
    );
    const upstreamManifest = createSyntheticBundle('0.5.4', {
      manifestOverrides: { homepage: 'https://github.com/erii0811/%2e%2e/jlxzl/TianGong' },
    });
    assert.throws(
      () => decodeReleaseBundle(packBundleGz(upstreamManifest).gzBytes, '0.5.4'),
      /上游原版天工/
    );

    const upstreamHostVariants = [
      'https://api.github.com/repos/jlxzl/TianGong/releases/latest',
      'https://api.github.com/repos/erii0811/%2e%2e/jlxzl/TianGong/releases/latest',
      'https://raw.githubusercontent.com/jlxzl/TianGong/main/plugin.json',
      'https://codeload.github.com/jlxzl/TianGong/zip/refs/heads/main',
    ];
    for (const variant of upstreamHostVariants) {
      const badOuter = createSyntheticBundle('0.5.5', { repository: variant });
      assert.throws(() => validateReleaseBundle(badOuter), /上游原版天工/, `validateReleaseBundle must block outer ${variant}`);
      assert.throws(() => decodeReleaseBundle(packBundleGz(badOuter).gzBytes, '0.5.5'), /上游原版天工/, `decodeReleaseBundle must block outer ${variant}`);

      const badManifestRepo = createSyntheticBundle('0.5.6', { manifestOverrides: { repository: variant } });
      assert.throws(() => validateReleaseBundle(badManifestRepo), /上游原版天工/, `validateReleaseBundle must block manifest.repository ${variant}`);
      assert.throws(() => decodeReleaseBundle(packBundleGz(badManifestRepo).gzBytes, '0.5.6'), /上游原版天工/, `decodeReleaseBundle must block manifest.repository ${variant}`);

      const badManifestHomepage = createSyntheticBundle('0.5.7', { manifestOverrides: { homepage: variant } });
      assert.throws(() => validateReleaseBundle(badManifestHomepage), /上游原版天工/, `validateReleaseBundle must block manifest.homepage ${variant}`);
      assert.throws(() => decodeReleaseBundle(packBundleGz(badManifestHomepage).gzBytes, '0.5.7'), /上游原版天工/, `decodeReleaseBundle must block manifest.homepage ${variant}`);
    }

    // 2d-2. 预解码 applyBundleToPluginDir 缺失 id / forkOrigin / forkSchemaVersion / 核心文件时写前抛错且不写盘
    const preDecodedBase = decodeReleaseBundle(packBundleGz(createSyntheticBundle('0.5.8')).gzBytes, '0.5.8');
    const untouchedDir = join(pluginRoot, 'predecoded-untouched');
    let preDecodedWriteAttempts = 0;
    const preDecodedOpts = {
      beforeWriteFile: () => {
        preDecodedWriteAttempts += 1;
      },
    };
    const invalidPreDecodedCases = [
      {
        label: 'missing id',
        payload: { bundle: { ...preDecodedBase.bundle, id: undefined }, decodedFiles: new Map(preDecodedBase.decodedFiles) },
        pattern: /id 不匹配/,
      },
      {
        label: 'missing forkOrigin',
        payload: { bundle: { ...preDecodedBase.bundle, forkOrigin: undefined }, decodedFiles: new Map(preDecodedBase.decodedFiles) },
        pattern: /来源不匹配/,
      },
      {
        label: 'missing forkSchemaVersion',
        payload: { bundle: { ...preDecodedBase.bundle, forkSchemaVersion: undefined }, decodedFiles: new Map(preDecodedBase.decodedFiles) },
        pattern: /结构版本不匹配/,
      },
      {
        label: 'missing plugin.json',
        payload: (() => {
          const files = new Map(preDecodedBase.decodedFiles);
          files.delete('plugin.json');
          return { bundle: { ...preDecodedBase.bundle }, decodedFiles: files };
        })(),
        pattern: /缺少核心文件：plugin\.json/,
      },
      {
        label: 'missing hooks.json',
        payload: (() => {
          const files = new Map(preDecodedBase.decodedFiles);
          files.delete('hooks.json');
          return { bundle: { ...preDecodedBase.bundle }, decodedFiles: files };
        })(),
        pattern: /缺少核心文件：hooks\.json/,
      },
    ];
    for (const c of invalidPreDecodedCases) {
      assert.throws(
        () => applyBundleToPluginDir(untouchedDir, c.payload, preDecodedOpts),
        c.pattern,
        `pre-decoded apply must reject ${c.label}`
      );
    }
    assert.equal(preDecodedWriteAttempts, 0, '预解码前置校验失败不得触发任何落盘写入');
    assert.equal(existsSync(untouchedDir), false, '预解码前置校验失败不得创建目标目录');

    // 2e. 精确旧规则清理 vs 用户自定义规则保留
    const customRulePath = join(pluginRoot, ...LEGACY_STATIC_RULE_PATH.split('/'));
    mkdirSync(dirname(customRulePath), { recursive: true });
    writeFileSync(customRulePath, '# user custom rule\n', 'utf8');
    const keepRes = applyBundleToPluginDir(pluginRoot, decoded);
    assert.equal(keepRes.retiredLegacyRule, false);
    assert.equal(readFileSync(customRulePath, 'utf8'), '# user custom rule\n');

    // 无条件校验 LEGACY_STATIC_RULE_SHA256 与双端安装脚本（install.ps1 / install.sh）保持三端一致；
    // v0.3.0 已退役静态规则原像未存仓库，故不伪造原像，亦不向生产 applyBundleToPluginDir 暴露任意哈希删除覆写参数。
    const installPs1Text = readFileSync(fileURLToPath(new URL('../scripts/install.ps1', import.meta.url)), 'utf8');
    const installShText = readFileSync(fileURLToPath(new URL('../scripts/install.sh', import.meta.url)), 'utf8');
    const ps1ShaMatch = installPs1Text.match(/Hash\s+-eq\s+'([0-9a-fA-F]{64})'/);
    const shShaMatch = installShText.match(/digest\("hex"\)==="([0-9a-f]{64})"/);
    assert.ok(ps1ShaMatch, 'scripts/install.ps1 必须声明历史静态规则 SHA-256');
    assert.ok(shShaMatch, 'scripts/install.sh 必须声明历史静态规则 SHA-256');
    assert.equal(ps1ShaMatch[1].toLowerCase(), LEGACY_STATIC_RULE_SHA256);
    assert.equal(shShaMatch[1], LEGACY_STATIC_RULE_SHA256);

    // 无条件验证仓库现行 rules/AGENTS.md（v0.4.0+ Hook 正本，哈希不同于历史静态规则）绝不被误删且字节完整保留
    const repoCurrentRulePath = fileURLToPath(new URL('../rules/AGENTS.md', import.meta.url));
    assert.equal(existsSync(repoCurrentRulePath), true, '仓库现行 rules/AGENTS.md 必须存在');
    const repoCurrentRuleBytes = readFileSync(repoCurrentRulePath);
    assert.notEqual(sha256Hex(repoCurrentRuleBytes), LEGACY_STATIC_RULE_SHA256);
    writeFileSync(customRulePath, repoCurrentRuleBytes);
    const keepCurrentRes = applyBundleToPluginDir(pluginRoot, decoded);
    assert.equal(keepCurrentRes.retiredLegacyRule, false);
    assert.equal(existsSync(customRulePath), true);
    assert.equal(Buffer.compare(readFileSync(customRulePath), repoCurrentRuleBytes), 0);

    // 2f. 中途写入失败严格逆序回滚并置 rolledBack = true
    writeFileSync(join(pluginRoot, 'README.md'), 'ORIGINAL_README_SENTINEL', 'utf8');
    const v060 = decodeReleaseBundle(packBundleGz(createSyntheticBundle('0.6.0')).gzBytes, '0.6.0');
    let caughtErr = null;
    try {
      applyBundleToPluginDir(pluginRoot, v060, {
        beforeWriteFile: (rel) => {
          if (rel === 'plugin.json') {
            throw new Error('simulated_disk_full');
          }
        },
      });
    } catch (err) {
      caughtErr = err;
    }
    assert.ok(caughtErr, 'mid-write failure must throw');
    assert.equal(caughtErr.rolledBack, true);
    assert.equal(readFileSync(join(pluginRoot, 'README.md'), 'utf8'), 'ORIGINAL_README_SENTINEL');
    assert.equal(readInstalledVersion(pluginRoot), '0.5.0');
  });
});

// =============================================================================
// 3. checkForRelease / Web Redirect 降级 / 下载 URL 白名单 / 字节上限
// =============================================================================

test('checkForRelease: GitHub API 正常命中、非龙骑士附件拒收、403/429 Web Redirect 降级与 URL 白名单', async () => {
  const expectedBundle = releaseBundleFilename('0.5.0');
  const expectedShaFile = releaseChecksumFilename('0.5.0');
  const fakeDigest = 'a'.repeat(64);

  // 3a. 正常命中（含 GitHub digest）
  const fakeReleaseToken = ['ghp', 'realSecretToken12345678901234567890'].join('_');
  const hitRes = await checkForRelease({
    repository: PLUGIN_REPOSITORY,
    currentVersion: '0.4.1',
    fetchImpl: async (url) => {
      assert.equal(url, `https://api.github.com/repos/${PLUGIN_REPOSITORY}/releases/latest`);
      return makeMockResponse({
        status: 200,
        url,
        body: {
          tag_name: 'v0.5.0',
          published_at: '2026-12-23T01:00:00Z',
          body: `新增热更新能力 ${fakeReleaseToken}`,
          assets: [
            {
              name: expectedBundle,
              state: 'uploaded',
              digest: `sha256:${fakeDigest}`,
              browser_download_url: `https://github.com/${PLUGIN_REPOSITORY}/releases/download/v0.5.0/${expectedBundle}`,
            },
            {
              name: expectedShaFile,
              state: 'uploaded',
              browser_download_url: `https://github.com/${PLUGIN_REPOSITORY}/releases/download/v0.5.0/${expectedShaFile}`,
            },
          ],
        },
      });
    },
  });
  assert.equal(hitRes.status, 'available');
  assert.equal(hitRes.latestVersion, '0.5.0');
  assert.equal(hitRes.canInstall, true);
  assert.equal(hitRes.asset.sha256, fakeDigest);
  assert.ok(hitRes.notes.includes('新增热更新能力'));
  assert.ok(!hitRes.notes.includes(fakeReleaseToken), 'release notes must redact secrets');

  // 3b. 非龙骑士附件（例如仅含天工包或异常 state）必须返回 unsupported-release 且 canInstall=false
  const nonDragonRes = await checkForRelease({
    repository: PLUGIN_REPOSITORY,
    currentVersion: '0.4.1',
    fetchImpl: async () =>
      makeMockResponse({
        status: 200,
        body: {
          tag_name: 'v1.1.0',
          assets: [
            { name: 'tiangong-v1.1.0.bundle.gz', state: 'uploaded' },
            { name: 'tiangong-v1.1.0.bundle.gz.sha256', state: 'uploaded' },
            { name: releaseBundleFilename('1.1.0'), state: 'starter' },
          ],
        },
      }),
  });
  assert.equal(nonDragonRes.status, 'unsupported-release');
  assert.equal(nonDragonRes.canInstall, false);
  assert.equal(nonDragonRes.asset, null);

  // 3c. HTTP 403/429 降级至 Web Redirect，并 HEAD 探测 .bundle.gz 与 .sha256
  for (const rateCode of [403, 429]) {
    const headHits = [];
    const fallbackRes = await checkForRelease({
      repository: PLUGIN_REPOSITORY,
      currentVersion: '0.4.1',
      fetchImpl: async (url, init = {}) => {
        if (url.startsWith('https://api.github.com/')) {
          return makeMockResponse({ status: rateCode, body: { message: 'rate limit' } });
        }
        if (url === `https://github.com/${PLUGIN_REPOSITORY}/releases/latest`) {
          assert.equal(init.redirect, 'manual');
          return makeMockResponse({
            status: 302,
            headers: { location: `https://github.com/${PLUGIN_REPOSITORY}/releases/tag/v0.5.0` },
          });
        }
        if (init.method === 'HEAD' && url.includes('/releases/download/v0.5.0/')) {
          headHits.push(url);
          return makeMockResponse({
            status: 302,
            headers: { location: `https://objects.githubusercontent.com/assets/${encodeURIComponent(url.split('/').pop())}` },
          });
        }
        if (init.method === 'HEAD' && url.startsWith('https://objects.githubusercontent.com/')) {
          return makeMockResponse({ status: 200, url });
        }
        throw new Error(`unexpected fetch: ${init.method || 'GET'} ${url}`);
      },
    });
    assert.equal(fallbackRes.status, 'available');
    assert.equal(fallbackRes.latestVersion, '0.5.0');
    assert.equal(fallbackRes.canInstall, true);
    assert.equal(headHits.length, 2);
  }

  // 3d. Web Redirect 最新 tag 不含龙骑士 bundle.gz 时返回 unsupported-release
  const redirectNoDragon = await checkReleaseViaWebRedirect(PLUGIN_REPOSITORY, {
    currentVersion: '0.4.1',
    fetchImpl: async (url, init = {}) => {
      if (url.endsWith('/releases/latest')) {
        return makeMockResponse({
          status: 302,
          headers: { location: `https://github.com/${PLUGIN_REPOSITORY}/releases/tag/v1.2.0` },
        });
      }
      if (init.method === 'HEAD') {
        return makeMockResponse({ status: 404 });
      }
      throw new Error(`unexpected: ${url}`);
    },
  });
  assert.equal(redirectNoDragon.status, 'unsupported-release');
  assert.equal(redirectNoDragon.canInstall, false);

  // 3e. 下载 URL 白名单：首跳仅 github.com / api.github.com，跳转后仅 github.com / *.githubusercontent.com，禁 HTTP 与 userinfo
  assert.doesNotThrow(() => assertAllowedDownloadUrl('https://github.com/erii0811/TianGong/releases/download/v0.5.0/a.gz', false));
  assert.doesNotThrow(() => assertAllowedDownloadUrl('https://api.github.com/repos/erii0811/TianGong/releases/latest', false));
  assert.doesNotThrow(() => assertAllowedDownloadUrl('https://objects.githubusercontent.com/release-asset/1', true));
  assert.throws(() => assertAllowedDownloadUrl('https://objects.githubusercontent.com/release-asset/1', false), /不允许的更新下载域名/);
  assert.throws(() => assertAllowedDownloadUrl('https://evil.com/dragon-rider.bundle.gz', true), /不允许的更新下载域名/);
  assert.throws(() => assertAllowedDownloadUrl('https://github.com.evil.com/a.gz', true), /不允许的更新下载域名/);
  assert.throws(() => assertAllowedDownloadUrl('http://github.com/erii0811/TianGong/a.gz', false), /HTTPS/);
  assert.throws(() => assertAllowedDownloadUrl('https://user:pass@github.com/erii0811/TianGong/a.gz', false), /HTTPS/);
  assert.throws(() => assertAllowedDownloadUrl('https://user@objects.githubusercontent.com/a.gz', true), /HTTPS/);
  assert.throws(() => assertAllowedDownloadUrl('https://github.com:8443/erii0811/TianGong/a.gz', false), /端口/);
  assert.throws(() => assertAllowedDownloadUrl('https://a..b.githubusercontent.com/a.gz', true), /域名/);
  // B3: api.github.com/repos/jlxzl/TianGong（含 %2e%2e）与 raw.githubusercontent.com/jlxzl/TianGong 必须拦截
  assert.throws(
    () => assertAllowedDownloadUrl('https://api.github.com/repos/jlxzl/TianGong/releases/latest', false),
    /已拦截上游原版天工仓库/
  );
  assert.throws(
    () => assertAllowedDownloadUrl('https://api.github.com/repos/erii0811/%2e%2e/jlxzl/TianGong/releases/latest', false),
    /已拦截上游原版天工仓库/
  );
  assert.throws(
    () => assertAllowedDownloadUrl('https://raw.githubusercontent.com/jlxzl/TianGong/main/dragon-rider-v0.5.0.bundle.gz', true),
    /已拦截上游原版天工仓库/
  );
  assert.throws(
    () => assertAllowedDownloadUrl('https://raw.githubusercontent.com/erii0811/%2e%2e/jlxzl/TianGong/main/x.gz', true),
    /已拦截上游原版天工仓库/
  );
  // B3: checkForRelease 对响应 response.url 路径前缀做同仓校验
  await assert.rejects(
    () =>
      checkForRelease({
        repository: PLUGIN_REPOSITORY,
        currentVersion: '0.4.1',
        fetchImpl: async () =>
          makeMockResponse({
            status: 200,
            url: 'https://api.github.com/repos/other-owner/other-repo/releases/latest',
            body: { tag_name: 'v0.5.0', assets: [] },
          }),
      }),
    /与配置仓库不匹配/
  );
  await assert.rejects(
    () =>
      checkForRelease({
        repository: PLUGIN_REPOSITORY,
        currentVersion: '0.4.1',
        fetchImpl: async () =>
          makeMockResponse({
            status: 200,
            url: 'https://api.github.com/repos/jlxzl/TianGong/releases/latest',
            body: { tag_name: 'v1.0.1', assets: [] },
          }),
      }),
    /已拦截上游原版天工仓库/
  );

  // 3f. API 返回恶意外链或跨仓 browser_download_url 必须被拦截
  await assert.rejects(
    () =>
      checkForRelease({
        repository: PLUGIN_REPOSITORY,
        currentVersion: '0.4.1',
        fetchImpl: async () =>
          makeMockResponse({
            status: 200,
            body: {
              tag_name: 'v0.5.0',
              assets: [
                {
                  name: expectedBundle,
                  state: 'uploaded',
                  digest: `sha256:${fakeDigest}`,
                  browser_download_url: 'https://evil.example.com/dragon-rider-v0.5.0.bundle.gz',
                },
              ],
            },
          }),
      }),
    /不允许的更新下载域名/
  );
  await assert.rejects(
    () =>
      checkForRelease({
        repository: PLUGIN_REPOSITORY,
        currentVersion: '0.4.1',
        fetchImpl: async () =>
          makeMockResponse({
            status: 200,
            body: {
              tag_name: 'v0.5.0',
              assets: [
                {
                  name: expectedBundle,
                  state: 'uploaded',
                  digest: `sha256:${fakeDigest}`,
                  browser_download_url: 'https://github.com/other-attacker/fake-repo/releases/download/v0.5.0/dragon-rider-v0.5.0.bundle.gz',
                },
              ],
            },
          }),
      }),
    /与配置的 GitHub 仓库不匹配/
  );

  // 3g. API 响应体超出 1MB 字节上限必须被拒绝
  await assert.rejects(
    () =>
      checkForRelease({
        repository: PLUGIN_REPOSITORY,
        currentVersion: '0.4.1',
        fetchImpl: async () =>
          makeMockResponse({
            status: 200,
            body: Buffer.alloc(1024 * 1024 + 64, 0x20),
          }),
      }),
    /超出大小上限/
  );
});

// =============================================================================
// 4. isDragonRiderBusy / runUpdateInstall / 锁释放顺序 / 退避 / stopDragonSidecars
// =============================================================================

test('isDragonRiderBusy: dragon-runs 账本、Fail-Closed 损坏检测与 Hook 活跃写入窗口', async () => {
  await withTempSandbox(async ({ dataDir }) => {
    const now = Date.now();
    // 全空目录 -> 空闲
    assert.equal(await isDragonRiderBusy({ dataDir, now }), false);

    // 写入未归档 RUNNING 运行记录 -> 忙
    const runsDir = join(dataDir, 'dragon-runs');
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(
      join(runsDir, 'index.json'),
      JSON.stringify({
        schemaVersion: 1,
        runs: [
          {
            runId: 'run-active-1',
            wsHash: 'ws0001',
            state: 'RUNNING',
            archived: false,
            updatedAt: new Date(now - 5000).toISOString(),
          },
        ],
      }),
      'utf8'
    );
    assert.equal(await isDragonRiderBusy({ dataDir, now }), true);

    // 超时僵尸 RUNNING（> staleRunningMs）-> 不再视为忙
    assert.equal(
      await isDragonRiderBusy({ dataDir, now: now + 25 * 3600 * 1000, staleRunningMs: 24 * 3600 * 1000 }),
      false
    );

    // 已归档 RUNNING -> 空闲
    writeFileSync(
      join(runsDir, 'index.json'),
      JSON.stringify({
        schemaVersion: 1,
        runs: [
          {
            runId: 'run-archived-1',
            wsHash: 'ws0001',
            state: 'RUNNING',
            archived: true,
            updatedAt: new Date(now - 5000).toISOString(),
          },
        ],
      }),
      'utf8'
    );
    assert.equal(await isDragonRiderBusy({ dataDir, now }), false);

    // 损坏 index.json（complete === false）-> Fail-Closed 返回忙
    writeFileSync(join(runsDir, 'index.json'), '{not-valid-json', 'utf8');
    assert.equal(await isDragonRiderBusy({ dataDir, now }), true);

    // 恢复空 index，验证 events.jsonl 与 state/host.json 活跃写入窗口
    writeFileSync(join(runsDir, 'index.json'), JSON.stringify({ schemaVersion: 1, runs: [] }), 'utf8');
    assert.equal(await isDragonRiderBusy({ dataDir, now }), false);

    const eventsPath = join(dataDir, 'events.jsonl');
    writeFileSync(eventsPath, '{"event":"PreToolUse"}\n', 'utf8');
    assert.equal(await isDragonRiderBusy({ dataDir, now: Date.now(), idleWindowMs: 120_000 }), true);

    const oldDate = new Date(Date.now() - 300_000);
    utimesSync(eventsPath, oldDate, oldDate);
    assert.equal(await isDragonRiderBusy({ dataDir, now: Date.now(), idleWindowMs: 120_000 }), false);

    const stateDir = join(dataDir, 'state');
    mkdirSync(stateDir, { recursive: true });
    const hostPath = join(stateDir, 'host.json');
    writeFileSync(hostPath, '{"keys":{}}\n', 'utf8');
    assert.equal(await isDragonRiderBusy({ dataDir, now: Date.now(), idleWindowMs: 120_000 }), true);
    utimesSync(hostPath, oldDate, oldDate);
    assert.equal(await isDragonRiderBusy({ dataDir, now: Date.now(), idleWindowMs: 120_000 }), false);
  });
});

test('runUpdateInstall: 忙->闲延迟、下载期间变忙二次拦截、瞬态重试、锁先于重启释放与审计事件', async () => {
  await withTempSandbox(async ({ dataDir, pluginRoot }) => {
    seedInstalledPlugin(pluginRoot, '0.4.1');
    const v050Bundle = createSyntheticBundle('0.5.0');
    const { gzBytes, sha } = packBundleGz(v050Bundle);
    const bundleName = releaseBundleFilename('0.5.0');
    const shaName = releaseChecksumFilename('0.5.0');

    const makeReleaseFetch = ({ failFirstBundleOnce = false, onBundleFetch = null } = {}) => {
      let bundleAttempts = 0;
      return async (url) => {
        if (url === `https://api.github.com/repos/${PLUGIN_REPOSITORY}/releases/latest`) {
          return makeMockResponse({
            status: 200,
            url,
            body: {
              tag_name: 'v0.5.0',
              published_at: '2026-12-23T02:00:00Z',
              body: 'v0.5.0 新特性发布',
              assets: [
                {
                  name: bundleName,
                  state: 'uploaded',
                  browser_download_url: `https://github.com/${PLUGIN_REPOSITORY}/releases/download/v0.5.0/${bundleName}`,
                },
                {
                  name: shaName,
                  state: 'uploaded',
                  browser_download_url: `https://github.com/${PLUGIN_REPOSITORY}/releases/download/v0.5.0/${shaName}`,
                },
              ],
            },
          });
        }
        if (url === `https://objects.githubusercontent.com/dl/${shaName}`) {
          return makeMockResponse({ status: 200, url, body: `${sha}  ${bundleName}\n` });
        }
        if (url.endsWith(`/${shaName}`)) {
          return makeMockResponse({
            status: 302,
            headers: { location: `https://objects.githubusercontent.com/dl/${shaName}` },
          });
        }
        if (url === `https://objects.githubusercontent.com/dl/${bundleName}`) {
          return makeMockResponse({ status: 200, url, body: gzBytes });
        }
        if (url.endsWith(`/${bundleName}`)) {
          bundleAttempts += 1;
          onBundleFetch?.(bundleAttempts);
          if (failFirstBundleOnce && bundleAttempts === 1) {
            return makeMockResponse({ status: 503, body: 'transient upstream error' });
          }
          return makeMockResponse({
            status: 302,
            headers: { location: `https://objects.githubusercontent.com/dl/${bundleName}` },
          });
        }
        throw new Error(`unexpected fetch url: ${url}`);
      };
    };

    // 4a. auto 模式初始忙碌 -> 直接延迟跳过
    const deferredBefore = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      triggerSource: 'auto',
      isBusyFn: async () => true,
      fetchImpl: async () => {
        throw new Error('should not fetch when already busy');
      },
    });
    assert.equal(deferredBefore.ok, true);
    assert.equal(deferredBefore.applied, false);
    assert.equal(deferredBefore.skipped, true);
    assert.equal(readInstalledVersion(pluginRoot), '0.4.1');

    // 4b. auto 模式下载校验期间变为忙碌 -> 落盘前二次拦截，不覆盖磁盘且锁释放
    let busyNow = false;
    const deferredMid = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      triggerSource: 'auto',
      isBusyFn: async () => busyNow,
      retryDelayMs: 0,
      fetchImpl: makeReleaseFetch({
        onBundleFetch: () => {
          busyNow = true;
        },
      }),
    });
    assert.equal(deferredMid.ok, true);
    assert.equal(deferredMid.applied, false);
    assert.equal(deferredMid.skipped, true);
    assert.equal(deferredMid.updateState.status, 'available');
    assert.equal(readInstalledVersion(pluginRoot), '0.4.1');
    assert.equal(existsSync(join(dataDir, 'update.lock')), false);

    // 4c. 空闲态正式安装（含瞬态 503 重试 1 次）+ 验证锁必须先于 onRequestSelfRestart 释放
    const observedEvents = [];
    let lockPresentDuringRestart = null;
    const installed = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      triggerSource: 'auto',
      isBusyFn: async () => false,
      retryDelayMs: 0,
      fetchImpl: makeReleaseFetch({ failFirstBundleOnce: true }),
      onStateWritten: (st) => observedEvents.push(st.status),
      onRequestSelfRestart: async (info) => {
        lockPresentDuringRestart = existsSync(join(dataDir, 'update.lock'));
        assert.equal(info.fromVersion, '0.4.1');
        assert.equal(info.toVersion, '0.5.0');
        return { restarted: true };
      },
    });

    assert.equal(installed.ok, true);
    assert.equal(installed.applied, true);
    assert.equal(installed.willSelfRestart, true);
    assert.equal(lockPresentDuringRestart, false, 'update.lock 必须在触发 onRequestSelfRestart 之前释放');
    assert.equal(existsSync(join(dataDir, 'update.lock')), false);
    assert.equal(readInstalledVersion(pluginRoot), '0.5.0');
    assert.equal(installed.updateState.status, 'completed');
    assert.equal(installed.updateState.restarted, true);
    assert.equal(installed.updateState.needsManualRefresh, false);
    assert.equal(installed.updateState.pendingReleaseNotes?.toVersion, '0.5.0');
    assert.equal(installed.updateState.pendingReleaseNotes?.fromVersion, '0.4.1');
    assert.ok(observedEvents.includes('downloading'));
    assert.ok(observedEvents.includes('verifying'));
    assert.ok(observedEvents.includes('installing'));
    assert.ok(observedEvents.includes('completed'));

    const auditEvents = readEvents({ dataDir, event: 'AutoUpdate' });
    assert.equal(auditEvents.length, 1);
    assert.equal(auditEvents[0].action, 'updated');
    assert.equal(auditEvents[0].rule, 'auto_update');

    // 4c-2. deferRestartMs > 0 与 stopOtherSidecars 组合：先释锁再触发停止与延迟重启
    const v051Bundle = createSyntheticBundle('0.5.1');
    const v051Packed = packBundleGz(v051Bundle);
    const v051Name = releaseBundleFilename('0.5.1');
    let deferredRestartCalled = false;
    let lockDuringDeferredRestart = null;
    const deferRes = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.5.0',
      triggerSource: 'manual',
      stopOtherSidecars: true,
      deferRestartMs: 25,
      retryDelayMs: 0,
      fetchImpl: async (url) => {
        if (url.startsWith('https://api.github.com/')) {
          return makeMockResponse({
            status: 200,
            body: {
              tag_name: 'v0.5.1',
              assets: [{ name: v051Name, state: 'uploaded', digest: `sha256:${v051Packed.sha}` }],
            },
          });
        }
        if (url.endsWith(`/${v051Name}`)) {
          return makeMockResponse({ status: 200, body: v051Packed.gzBytes });
        }
        throw new Error(`unexpected: ${url}`);
      },
      onRequestSelfRestart: async () => {
        lockDuringDeferredRestart = existsSync(join(dataDir, 'update.lock'));
        deferredRestartCalled = true;
        return { restarted: true };
      },
    });
    assert.equal(deferRes.ok, true);
    assert.equal(deferRes.applied, true);
    assert.equal(deferRes.willSelfRestart, true);
    assert.equal(existsSync(join(dataDir, 'update.lock')), false);
    assert.equal(deferredRestartCalled, false, 'deferRestartMs > 0 应先返回结果再异步触发重启');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(deferredRestartCalled, true);
    assert.equal(lockDuringDeferredRestart, false);
    assert.equal(readUpdateState({ dataDir, currentVersion: '0.5.1' }).restarted, true);

    // 4c-3. runUpdateCheck 缓存命中（!force）与强制刷新（force=true）
    let checkCalls = 0;
    const checkFetch = async (url) => {
      checkCalls += 1;
      return makeMockResponse({
        status: 200,
        url,
        body: {
          tag_name: 'v0.5.1',
          assets: [{ name: v051Name, state: 'uploaded', digest: `sha256:${v051Packed.sha}` }],
        },
      });
    };
    const nowTick = Date.now() + 1000;
    const check1 = await runUpdateCheck({ dataDir, pluginRoot, currentVersion: '0.5.1', force: true, fetchImpl: checkFetch, now: nowTick });
    assert.equal(check1.status, 'current');
    assert.equal(checkCalls, 1);
    const checkCached = await runUpdateCheck({ dataDir, pluginRoot, currentVersion: '0.5.1', force: false, fetchImpl: checkFetch, now: nowTick + 5000 });
    assert.equal(checkCached.status, 'current');
    assert.equal(checkCalls, 1, '检查间隔内非强制检查应命中缓存');
    const checkForced = await runUpdateCheck({ dataDir, pluginRoot, currentVersion: '0.5.1', force: true, fetchImpl: checkFetch, now: nowTick + 5000 });
    assert.equal(checkForced.status, 'current');
    assert.equal(checkCalls, 2, 'force=true 应绕过缓存重新查询');

    // 4c-4. 未过期 no-release（releaseUrl: ''）缓存下，以 force: false 传入非法 repository 不得短路命中缓存，必须落入 invalid-config 且零外网请求
    const statePath = getUpdateStatePath(dataDir);
    const noReleaseNow = nowTick + 10_000;
    writeFileSync(
      statePath,
      JSON.stringify({
        forkOrigin: FORK_ORIGIN,
        status: 'no-release',
        currentVersion: '0.5.1',
        latestVersion: '',
        releaseUrl: '',
        canInstall: false,
        lastCheckedAt: noReleaseNow,
        at: noReleaseNow,
      }),
      'utf8'
    );
    let invalidRepoFetchCalls = 0;
    const invalidCheck = await runUpdateCheck({
      dataDir,
      pluginRoot,
      currentVersion: '0.5.1',
      repository: 'invalid repo',
      force: false,
      now: noReleaseNow + 1000,
      fetchImpl: async () => {
        invalidRepoFetchCalls += 1;
        throw new Error('invalid repo must not issue network requests');
      },
    });
    assert.equal(invalidCheck.status, 'invalid-config');
    assert.equal(invalidCheck.canInstall, false);
    assert.equal(invalidRepoFetchCalls, 0);
  });
});

test('runUpdateInstall: SHA-256 篡改拒绝、重定向外域拦截、并发锁冲突、回滚与不兼容版本自动退避', async () => {
  await withTempSandbox(async ({ dataDir, pluginRoot }) => {
    seedInstalledPlugin(pluginRoot, '0.4.1');
    const v050Bundle = createSyntheticBundle('0.5.0');
    const { gzBytes, sha } = packBundleGz(v050Bundle);
    const bundleName = releaseBundleFilename('0.5.0');
    const shaName = releaseChecksumFilename('0.5.0');

    // 4d. SHA-256 篡改拒绝 & 文件名不匹配拒绝 & 超 16KB 校验文件拒绝
    const badShaRes = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      retryDelayMs: 0,
      fetchImpl: async (url) => {
        if (url.startsWith('https://api.github.com/')) {
          return makeMockResponse({
            status: 200,
            body: {
              tag_name: 'v0.5.0',
              assets: [
                { name: bundleName, state: 'uploaded' },
                { name: shaName, state: 'uploaded' },
              ],
            },
          });
        }
        if (url.endsWith(`/${shaName}`)) {
          return makeMockResponse({ status: 200, body: `${'f'.repeat(64)}  ${bundleName}\n` });
        }
        if (url.endsWith(`/${bundleName}`)) {
          return makeMockResponse({ status: 200, body: gzBytes });
        }
        throw new Error(`unexpected: ${url}`);
      },
    });
    assert.equal(badShaRes.ok, false);
    assert.equal(badShaRes.applied, false);
    assert.equal(badShaRes.updateState.status, 'failed');
    assert.match(badShaRes.error, /SHA-256 校验失败/);
    assert.equal(readInstalledVersion(pluginRoot), '0.4.1');

    const badShaNameRes = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      retryDelayMs: 0,
      fetchImpl: async (url) => {
        if (url.startsWith('https://api.github.com/')) {
          return makeMockResponse({
            status: 200,
            body: {
              tag_name: 'v0.5.0',
              assets: [
                { name: bundleName, state: 'uploaded' },
                { name: shaName, state: 'uploaded' },
              ],
            },
          });
        }
        if (url.endsWith(`/${shaName}`)) {
          return makeMockResponse({ status: 200, body: `${sha}  tiangong-v0.5.0.bundle.gz\n` });
        }
        throw new Error(`unexpected: ${url}`);
      },
    });
    assert.equal(badShaNameRes.ok, false);
    assert.match(badShaNameRes.error, /文件名不匹配/);

    const oversizeShaRes = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      retryDelayMs: 0,
      fetchImpl: async (url) => {
        if (url.startsWith('https://api.github.com/')) {
          return makeMockResponse({
            status: 200,
            body: {
              tag_name: 'v0.5.0',
              assets: [
                { name: bundleName, state: 'uploaded' },
                { name: shaName, state: 'uploaded' },
              ],
            },
          });
        }
        if (url.endsWith(`/${shaName}`)) {
          return makeMockResponse({ status: 200, body: Buffer.alloc(16 * 1024 + 32, 0x61) });
        }
        throw new Error(`unexpected: ${url}`);
      },
    });
    assert.equal(oversizeShaRes.ok, false);
    assert.match(oversizeShaRes.error, /超出大小上限/);

    // 4e. 下载 302 跳转非 GitHub 域名被拒绝
    const badRedirectRes = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      retryDelayMs: 0,
      fetchImpl: async (url) => {
        if (url.startsWith('https://api.github.com/')) {
          return makeMockResponse({
            status: 200,
            body: {
              tag_name: 'v0.5.0',
              assets: [{ name: bundleName, state: 'uploaded', digest: `sha256:${sha}` }],
            },
          });
        }
        if (url.endsWith(`/${bundleName}`)) {
          return makeMockResponse({
            status: 302,
            headers: { location: 'https://evil.attacker.invalid/pwn.gz' },
          });
        }
        throw new Error(`unexpected: ${url}`);
      },
    });
    assert.equal(badRedirectRes.ok, false);
    assert.match(badRedirectRes.error, /不允许的更新下载域名/);

    // 4f. update.lock 并发冲突（活 PID 持锁、非对象 JSON 宽限期保护、旁锁安全回收陈旧锁）
    const lockPath = join(dataDir, 'update.lock');
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, nonce: 'other-holder', at: Date.now() }), 'utf8');
    const lockConflictRes = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      fetchImpl: async () => {
        throw new Error('must not fetch when locked');
      },
    });
    assert.equal(lockConflictRes.ok, false);
    assert.match(lockConflictRes.error, /已有更新任务正在执行中/);

    // B1: 宽限期内的非对象 JSON 锁（null / 0 / false / []）受 EMPTY_LOCK_GRACE_MS 保护，不得立即删除
    for (const nonObjJson of ['null', '0', 'false', '[]']) {
      writeFileSync(lockPath, nonObjJson, 'utf8');
      const graceProtected = await runUpdateInstall({
        dataDir,
        pluginRoot,
        currentVersion: '0.4.1',
        fetchImpl: async () => {
          throw new Error('must not fetch during non-object lock grace period');
        },
      });
      assert.equal(graceProtected.ok, false);
      assert.match(graceProtected.error, /已有更新任务正在执行中/);
      assert.equal(existsSync(lockPath), true, `宽限期内非对象锁 ${nonObjJson} 不得被误删`);
    }

    // B1: 超过宽限期的非对象 JSON 锁可经旁锁安全回收
    writeFileSync(lockPath, 'null', 'utf8');
    const pastGrace = new Date(Date.now() - 5000);
    utimesSync(lockPath, pastGrace, pastGrace);
    const nonObjRecovered = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      fetchImpl: async () =>
        makeMockResponse({
          status: 200,
          body: {
            tag_name: 'v0.4.1',
            assets: [{ name: releaseBundleFilename('0.4.1'), state: 'uploaded', digest: `sha256:${sha}` }],
          },
        }),
    });
    assert.equal(nonObjRecovered.ok, true);
    assert.equal(existsSync(lockPath), false);
    assert.equal(existsSync(`${lockPath}.reap`), false);

    // B1: 死 PID 陈旧锁在旁锁被活跃进程占用时不得绕过旁锁删除
    writeFileSync(lockPath, JSON.stringify({ pid: 99999999, nonce: 'dead-holder', at: Date.now() - 5000 }), 'utf8');
    const reapLockPath = `${lockPath}.reap`;
    writeFileSync(reapLockPath, JSON.stringify({ pid: process.pid, nonce: 'active-reaper', at: Date.now() }), 'utf8');
    const blockedByReap = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      fetchImpl: async () => {
        throw new Error('must not bypass reap side-lock');
      },
    });
    assert.equal(blockedByReap.ok, false);
    assert.equal(existsSync(lockPath), true, '旁锁被占用时不得绕过直接删锁');
    rmSync(reapLockPath, { force: true });

    // B1: 死 PID 残留锁经旁锁核验后正常回收并释放
    const staleLockRecover = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      fetchImpl: async () =>
        makeMockResponse({
          status: 200,
          body: {
            tag_name: 'v0.4.1',
            assets: [{ name: releaseBundleFilename('0.4.1'), state: 'uploaded', digest: `sha256:${sha}` }],
          },
        }),
    });
    assert.equal(staleLockRecover.ok, true);
    assert.equal(staleLockRecover.updateState.status, 'current');
    assert.equal(existsSync(lockPath), false);
    assert.equal(existsSync(reapLockPath), false);

    // 4g. 落盘中途异常 -> 自动回滚并记录 rolled-back 状态与审计事件
    writeFileSync(join(pluginRoot, 'README.md'), 'KEEP_ME_ON_ROLLBACK', 'utf8');
    const rollbackRes = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      retryDelayMs: 0,
      beforeWriteFile: (rel) => {
        if (rel === 'plugin.json') throw new Error('disk_write_fault');
      },
      fetchImpl: async (url) => {
        if (url.startsWith('https://api.github.com/')) {
          return makeMockResponse({
            status: 200,
            body: {
              tag_name: 'v0.5.0',
              assets: [{ name: bundleName, state: 'uploaded', digest: `sha256:${sha}` }],
            },
          });
        }
        if (url.endsWith(`/${bundleName}`)) {
          return makeMockResponse({ status: 200, body: gzBytes });
        }
        throw new Error(`unexpected: ${url}`);
      },
    });
    assert.equal(rollbackRes.ok, false);
    assert.equal(rollbackRes.applied, false);
    assert.equal(rollbackRes.updateState.status, 'rolled-back');
    assert.equal(readFileSync(join(pluginRoot, 'README.md'), 'utf8'), 'KEEP_ME_ON_ROLLBACK');
    assert.equal(readInstalledVersion(pluginRoot), '0.4.1');
    const rollbackEvents = readEvents({ dataDir, event: 'AutoUpdate', action: 'rolled-back' });
    assert.equal(rollbackEvents.length, 1);

    // 4h. 不兼容发行包记录 incompatibleVersion，后续 auto 退避，手动触发可清除退避并安装修复版
    const incompatBundle = createSyntheticBundle('0.5.1', { forkOrigin: 'legacy-unknown' });
    const incompatPacked = packBundleGz(incompatBundle);
    const v051Name = releaseBundleFilename('0.5.1');

    const incompatRes = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      triggerSource: 'auto',
      isBusyFn: async () => false,
      retryDelayMs: 0,
      fetchImpl: async (url) => {
        if (url.startsWith('https://api.github.com/')) {
          return makeMockResponse({
            status: 200,
            body: {
              tag_name: 'v0.5.1',
              assets: [{ name: v051Name, state: 'uploaded', digest: `sha256:${incompatPacked.sha}` }],
            },
          });
        }
        if (url.endsWith(`/${v051Name}`)) {
          return makeMockResponse({ status: 200, body: incompatPacked.gzBytes });
        }
        throw new Error(`unexpected: ${url}`);
      },
    });
    assert.equal(incompatRes.ok, false);
    assert.equal(incompatRes.updateState.incompatibleVersion, '0.5.1');

    // 自动模式遇到同版本 incompatibleVersion 应退避不重复下载
    let downloadCalledOnBackoff = false;
    const backoffRes = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      triggerSource: 'auto',
      isBusyFn: async () => false,
      fetchImpl: async (url) => {
        if (url.startsWith('https://api.github.com/')) {
          return makeMockResponse({
            status: 200,
            body: {
              tag_name: 'v0.5.1',
              assets: [{ name: v051Name, state: 'uploaded', digest: `sha256:${incompatPacked.sha}` }],
            },
          });
        }
        downloadCalledOnBackoff = true;
        throw new Error('must not download on incompatible backoff');
      },
    });
    assert.equal(backoffRes.ok, true);
    assert.equal(backoffRes.applied, false);
    assert.equal(backoffRes.skipped, true);
    assert.equal(backoffRes.reason, 'incompatible_version');
    assert.equal(downloadCalledOnBackoff, false);

    // 手动重试可绕过退避并成功安装修复后的 v0.5.1
    const fixedBundle = createSyntheticBundle('0.5.1');
    const fixedPacked = packBundleGz(fixedBundle);
    const manualRetry = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      triggerSource: 'manual',
      retryDelayMs: 0,
      fetchImpl: async (url) => {
        if (url.startsWith('https://api.github.com/')) {
          return makeMockResponse({
            status: 200,
            body: {
              tag_name: 'v0.5.1',
              assets: [{ name: v051Name, state: 'uploaded', digest: `sha256:${fixedPacked.sha}` }],
            },
          });
        }
        if (url.endsWith(`/${v051Name}`)) {
          return makeMockResponse({ status: 200, body: fixedPacked.gzBytes });
        }
        throw new Error(`unexpected: ${url}`);
      },
    });
    assert.equal(manualRetry.ok, true);
    assert.equal(manualRetry.applied, true);
    assert.equal(manualRetry.updateState.incompatibleVersion, '');
    assert.equal(readInstalledVersion(pluginRoot), '0.5.1');
  });
});

test('stopDragonSidecars: 严格校验 runtime/*.json 并在真实本地环回 HTTP 服务上完成鉴权停止', async () => {
  await withTempSandbox(async ({ dataDir }) => {
    const runtimeDir = join(dataDir, 'runtime');
    mkdirSync(runtimeDir, { recursive: true });

    let stopRequested = false;
    const validToken = randomBytes(24).toString('hex');
    const server = createControlServer({
      token: validToken,
      version: '0.4.1',
      onStopRequest: () => {
        stopRequested = true;
      },
    });
    const listenInfo = await server.start(0);

    try {
      // 合法存活记录（通过 excludePid 设为一个非当前 PID 模拟另一存活实例）
      writeFileSync(
        join(runtimeDir, 'valid-sidecar.json'),
        JSON.stringify({
          id: SIDECAR_ID,
          pid: process.pid,
          host: '127.0.0.1',
          port: listenInfo.port,
          token: validToken,
        }),
        'utf8'
      );

      // 各类非法记录：均应被静默跳过，不发起任何 HTTP 请求
      writeFileSync(
        join(runtimeDir, 'wrong-id.json'),
        JSON.stringify({ id: 'tiangong-bridge', pid: process.pid, host: '127.0.0.1', port: listenInfo.port, token: validToken }),
        'utf8'
      );
      writeFileSync(
        join(runtimeDir, 'bad-token.json'),
        JSON.stringify({ id: SIDECAR_ID, pid: process.pid, host: '127.0.0.1', port: listenInfo.port, token: 'not-48-hex' }),
        'utf8'
      );
      writeFileSync(
        join(runtimeDir, 'bad-port.json'),
        JSON.stringify({ id: SIDECAR_ID, pid: process.pid, host: '127.0.0.1', port: 70000, token: validToken }),
        'utf8'
      );
      writeFileSync(
        join(runtimeDir, 'bad-host.json'),
        JSON.stringify({ id: SIDECAR_ID, pid: process.pid, host: '10.0.0.1', port: listenInfo.port, token: validToken }),
        'utf8'
      );
      writeFileSync(
        join(runtimeDir, 'dead-pid.json'),
        JSON.stringify({ id: SIDECAR_ID, pid: 99999999, host: '127.0.0.1', port: listenInfo.port, token: validToken }),
        'utf8'
      );
      writeFileSync(join(runtimeDir, 'corrupt.json'), '{broken', 'utf8');

      // 先测试 excludePid === process.pid 时不会停自己
      const selfSkip = await stopDragonSidecars({ dataDir, excludePid: process.pid, timeoutMs: 2000 });
      assert.deepEqual(selfSkip, { stopped: 0, attempted: 0 });
      assert.equal(stopRequested, false);

      // 使用不同的 excludePid，向真实本地 127.0.0.1 控制服务发起 Bearer 停止请求
      const outcome = await stopDragonSidecars({ dataDir, excludePid: process.pid + 1, timeoutMs: 2000 });
      assert.deepEqual(outcome, { stopped: 1, attempted: 1 });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(stopRequested, true);
    } finally {
      await server.stop();
    }
  });
});

// =============================================================================
// 5. 发版说明状态机、>512KB CHANGELOG 安全截断、凭据脱敏、forkOrigin 重置与轮询器
// =============================================================================

test('release notes & state: >512KB CHANGELOG 安全截断、首次安装静默、外部覆盖合成、脱敏与 forkOrigin/超时重置', async () => {
  await withTempSandbox(async ({ dataDir, pluginRoot }) => {
    // 5a. 构造 >512KB 的 CHANGELOG.md（含围栏代码块伪标题与明文凭据）
    const fakeChangelogToken = ['ghp', 'SecretReleaseToken1234567890123456'].join('_');
    const hugePadding = `- 历史归档条目 ${'x'.repeat(200)}\n`.repeat(3000);
    const changelogContent = [
      '# 更新日志（Changelog）',
      '',
      '## v0.5.0（2026-12-23）',
      '',
      '龙骑士独立热更新上线。',
      '',
      '### 新增与增强',
      `- 支持热更新与脱敏：token=${fakeChangelogToken}`,
      '```markdown',
      '## v9.9.9（2099-01-01）',
      '- 围栏代码块里的伪标题必须忽略',
      '```',
      '',
      '## v0.4.1（2026-12-22）',
      '',
      '- 稳定版基线',
      '',
      '## v0.1.0（2026-12-01）',
      hugePadding,
    ].join('\n');
    assert.ok(Buffer.byteLength(changelogContent, 'utf8') > 512 * 1024);

    seedInstalledPlugin(pluginRoot, '0.4.1', { 'CHANGELOG.md': changelogContent });

    // parseChangelogEntries 结构化解析与伪标题忽略
    const parsedEntries = parseChangelogEntries(changelogContent, { limit: 10 });
    assert.equal(parsedEntries.some((e) => e.version === '9.9.9'), false);
    assert.equal(parsedEntries[0].version, '0.5.0');
    assert.equal(parsedEntries[0].date, '2026-12-23');
    assert.equal(parsedEntries[0].summary, '龙骑士独立热更新上线。');
    assert.equal(parsedEntries[0].sections[0].title, '新增与增强');
    assert.ok(!parsedEntries[0].body.includes(fakeChangelogToken));

    // readChangelogEntryForVersion 对 >512KB 文件安全截断头部 256KB 读取
    const v050Body = readChangelogEntryForVersion(pluginRoot, '0.5.0');
    assert.ok(v050Body.includes('支持热更新与脱敏'));
    assert.ok(!v050Body.includes(fakeChangelogToken));

    // 5b. 首次全新安装：静默记录 lastSeenReleaseNotesVersion，不弹出 pendingReleaseNotes
    const firstState = reconcileReleaseNotesState({ dataDir, pluginRoot, currentVersion: '0.4.1' });
    assert.equal(firstState.lastSeenReleaseNotesVersion, '0.4.1');
    assert.equal(firstState.pendingReleaseNotes, null);

    // 5c. 外部覆盖升级至 0.5.0：自动合成 pendingReleaseNotes（source='external'）且 notes 脱敏
    const upgradedState = reconcileReleaseNotesState({ dataDir, pluginRoot, currentVersion: '0.5.0' });
    assert.ok(upgradedState.pendingReleaseNotes);
    assert.equal(upgradedState.pendingReleaseNotes.fromVersion, '0.4.1');
    assert.equal(upgradedState.pendingReleaseNotes.toVersion, '0.5.0');
    assert.equal(upgradedState.pendingReleaseNotes.source, 'external');
    assert.ok(upgradedState.pendingReleaseNotes.notes.length <= 6000);
    assert.ok(!upgradedState.pendingReleaseNotes.notes.includes(fakeChangelogToken));

    // readRecentReleaseNotes 输出契约
    const recent = readRecentReleaseNotes({ dataDir, pluginRoot, currentVersion: '0.5.0', limit: 8 });
    assert.equal(recent.currentVersion, '0.5.0');
    assert.equal(recent.pendingReleaseNotes?.toVersion, '0.5.0');
    assert.deepEqual(recent.highlightVersions, ['0.5.0']);
    assert.ok(recent.releaseUrl.startsWith(`https://github.com/${PLUGIN_REPOSITORY}/releases`));
    assert.ok(recent.entries.length >= 2);
    assert.ok(Array.isArray(recent.entries[0].sections));

    // 5d. acknowledgeReleaseNotes 清理 pendingReleaseNotes
    const acked = acknowledgeReleaseNotes({ dataDir, version: '0.5.0', currentVersion: '0.5.0' });
    assert.equal(acked.lastSeenReleaseNotesVersion, '0.5.0');
    assert.equal(acked.pendingReleaseNotes, null);

    // 5e. forkOrigin 失配自动重置为 idle 并清空 latestVersion 与 pendingReleaseNotes
    const statePath = getUpdateStatePath(dataDir);
    writeFileSync(
      statePath,
      JSON.stringify({
        forkOrigin: 'cat-ride-dragon',
        status: 'available',
        currentVersion: '0.4.1',
        latestVersion: '1.9.9',
        pendingReleaseNotes: { toVersion: '1.9.9', notes: 'legacy' },
        at: Date.now(),
      }),
      'utf8'
    );
    const resetForkState = readUpdateState({ dataDir, currentVersion: '0.5.0' });
    assert.equal(resetForkState.forkOrigin, FORK_ORIGIN);
    assert.equal(resetForkState.status, 'idle');
    assert.equal(resetForkState.latestVersion, '');
    assert.equal(resetForkState.pendingReleaseNotes, null);

    // 5f. checking/downloading/verifying/installing 超过 180_000ms 自动重置为 idle 防死锁
    const baseNow = 1_800_000_000_000;
    writeFileSync(
      statePath,
      JSON.stringify({
        forkOrigin: FORK_ORIGIN,
        status: 'downloading',
        currentVersion: '0.5.0',
        latestVersion: '0.6.0',
        notes: 'a'.repeat(8000),
        at: baseNow - 181_000,
      }),
      'utf8'
    );
    const unstuck = readUpdateState({ dataDir, currentVersion: '0.5.0', now: baseNow });
    assert.equal(unstuck.status, 'idle');
    assert.equal(unstuck.notes.length, 6000);
  });
});

test('background updater: shouldPollFn=false 彻底静默，开启后空闲自动检查并安装', async () => {
  await withTempSandbox(async ({ dataDir, pluginRoot }) => {
    seedInstalledPlugin(pluginRoot, '0.4.1');
    saveSettings(
      {
        enabled: true,
        autoUpdate: {
          autoCheckOnStart: true,
          autoInstallOnIdle: true,
          checkIntervalHours: 6,
          repository: PLUGIN_REPOSITORY,
        },
      },
      { dataDir }
    );

    let fetchCount = 0;
    const v050 = createSyntheticBundle('0.5.0');
    const { gzBytes, sha } = packBundleGz(v050);
    const bundleName = releaseBundleFilename('0.5.0');

    const mockFetch = async (url) => {
      fetchCount += 1;
      if (url.startsWith('https://api.github.com/')) {
        return makeMockResponse({
          status: 200,
          body: {
            tag_name: 'v0.5.0',
            assets: [{ name: bundleName, state: 'uploaded', digest: `sha256:${sha}` }],
          },
        });
      }
      if (url.endsWith(`/${bundleName}`)) {
        return makeMockResponse({ status: 200, body: gzBytes });
      }
      throw new Error(`unexpected: ${url}`);
    };

    // shouldPollFn 返回 false 时，无论 triggerNow 还是定时器均彻底静默，零网络请求、零状态写入
    const updater = startBackgroundUpdater({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      shouldPollFn: () => false,
      isBusyFn: async () => false,
      fetchImpl: mockFetch,
      startupDelayMs: 10,
      pollIntervalMs: 25,
    });
    try {
      const skipped = await updater.triggerNow();
      assert.equal(skipped.skipped, true);
      assert.equal(skipped.reason, 'poller_gated');
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(fetchCount, 0);
      assert.equal(existsSync(getUpdateStatePath(dataDir)), false);
      assert.equal(readInstalledVersion(pluginRoot), '0.4.1');
    } finally {
      updater.stop();
    }

    // shouldPollFn 返回 true 且空闲时，执行检查并自动热更新
    const pollRes = await runBackgroundPollOnce({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      shouldPollFn: () => true,
      isBusyFn: async () => false,
      fetchImpl: mockFetch,
    });
    assert.equal(pollRes.checkedNow, true);
    assert.equal(pollRes.updated, true);
    assert.equal(readInstalledVersion(pluginRoot), '0.5.0');
    assert.ok(fetchCount >= 2);
  });
});

test('runUpdateCheck concurrent takeover (B2): 挂起期间安装完成升级至 0.5.0 时，正常返回与报错均不倒退覆写', async () => {
  const v050 = createSyntheticBundle('0.5.0');
  const { gzBytes, sha } = packBundleGz(v050);
  const bundleName = releaseBundleFilename('0.5.0');

  const makeInstallFetch = () => async (url) => {
    if (url.startsWith('https://api.github.com/')) {
      return makeMockResponse({
        status: 200,
        url,
        body: {
          tag_name: 'v0.5.0',
          assets: [{ name: bundleName, state: 'uploaded', digest: `sha256:${sha}` }],
        },
      });
    }
    if (url.endsWith(`/${bundleName}`)) {
      return makeMockResponse({ status: 200, url, body: gzBytes });
    }
    throw new Error(`unexpected: ${url}`);
  };

  // 路径 1：runUpdateCheck 的 fetchImpl 挂起期间完成升级，随后 fetchImpl 正常返回旧版视角 available
  await withTempSandbox(async ({ dataDir, pluginRoot }) => {
    seedInstalledPlugin(pluginRoot, '0.4.1');
    let releaseCheckFetch;
    let checkStartedResolve;
    const checkStarted = new Promise((r) => { checkStartedResolve = r; });
    const checkSuspended = new Promise((r) => { releaseCheckFetch = r; });
    let checkOnStateWrittenCount = 0;

    const checkPromise = runUpdateCheck({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      force: true,
      onStateWritten: () => {
        checkOnStateWrittenCount += 1;
      },
      fetchImpl: async (url) => {
        checkStartedResolve();
        await checkSuspended;
        return makeMockResponse({
          status: 200,
          url,
          body: {
            tag_name: 'v0.5.0',
            assets: [{ name: bundleName, state: 'uploaded', digest: `sha256:${sha}` }],
          },
        });
      },
    });

    await checkStarted;
    const installRes = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      triggerSource: 'manual',
      retryDelayMs: 0,
      fetchImpl: makeInstallFetch(),
    });
    assert.equal(installRes.ok, true);
    assert.equal(installRes.applied, true);
    assert.equal(installRes.updateState.status, 'completed');
    assert.equal(installRes.updateState.currentVersion, '0.5.0');

    releaseCheckFetch();
    const checkOut = await checkPromise;
    assert.equal(checkOut.status, 'completed');
    assert.equal(checkOut.currentVersion, '0.5.0');
    assert.equal(checkOut.canInstall, false);
    assert.equal(checkOnStateWrittenCount, 0, '已被并发安装接管时不得落盘或触发 onStateWritten');

    const diskState = readUpdateState({ dataDir });
    assert.equal(diskState.status, 'completed');
    assert.equal(diskState.currentVersion, '0.5.0');
    assert.equal(diskState.canInstall, false);
  });

  // 路径 2：runUpdateCheck 的 fetchImpl 挂起期间完成升级，随后 fetchImpl 抛出网络错误
  await withTempSandbox(async ({ dataDir, pluginRoot }) => {
    seedInstalledPlugin(pluginRoot, '0.4.1');
    let rejectCheckFetch;
    let checkStartedResolve;
    const checkStarted = new Promise((r) => { checkStartedResolve = r; });
    const checkSuspended = new Promise((_r, rej) => { rejectCheckFetch = rej; });
    let checkOnStateWrittenCount = 0;

    const checkPromise = runUpdateCheck({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      force: true,
      onStateWritten: () => {
        checkOnStateWrittenCount += 1;
      },
      fetchImpl: async () => {
        checkStartedResolve();
        await checkSuspended;
        throw new Error('unreachable');
      },
    });

    await checkStarted;
    const installRes = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      triggerSource: 'manual',
      retryDelayMs: 0,
      fetchImpl: makeInstallFetch(),
    });
    assert.equal(installRes.ok, true);
    assert.equal(installRes.applied, true);

    rejectCheckFetch(new Error('ETIMEDOUT simulated network failure'));
    const checkOut = await checkPromise;
    assert.equal(checkOut.status, 'completed');
    assert.equal(checkOut.currentVersion, '0.5.0');
    assert.equal(checkOut.error, '');
    assert.equal(checkOnStateWrittenCount, 0, '错误路径同样不得覆写已完成的新版状态');

    const diskState = readUpdateState({ dataDir });
    assert.equal(diskState.status, 'completed');
    assert.equal(diskState.currentVersion, '0.5.0');
    assert.equal(diskState.error, '');
  });
});

test('acquireUpdateLock: 正常加锁/释放、瞬态错误有界重试与超宽限期归属复核语义', async () => {
  await withTempSandbox(async ({ dataDir }) => {
    const lockPath = join(dataDir, 'update.lock');
    const reapPath = `${lockPath}.reap`;
    const now = 1_800_000_000_000;

    // 1. 正常加锁、并发拒入与释锁
    const nonce = acquireUpdateLock(dataDir, now);
    assert.equal(typeof nonce, 'string');
    assert.ok(nonce.length > 0);
    assert.equal(existsSync(lockPath), true);
    const diskRec = JSON.parse(readFileSync(lockPath, 'utf8'));
    assert.equal(diskRec.pid, process.pid);
    assert.equal(diskRec.nonce, nonce);
    assert.equal(diskRec.at, now);
    assert.throws(() => acquireUpdateLock(dataDir, now), /已有更新任务正在执行中/);
    releaseUpdateLock(dataDir, nonce);
    assert.equal(existsSync(lockPath), false);

    // 2a. openSync 遇 EBUSY/EPERM 瞬态错误短退避重试后成功
    let openAttempts = 0;
    const retrySleeps = [];
    const retriedNonce = acquireUpdateLock(dataDir, now, {
      openSync: (targetPath, flags) => {
        openAttempts += 1;
        if (openAttempts === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
        if (openAttempts === 2) throw Object.assign(new Error('perm'), { code: 'EPERM' });
        return openSync(targetPath, flags);
      },
      sleepFn: (ms) => retrySleeps.push(ms),
    });
    assert.equal(openAttempts, 3);
    assert.deepEqual(retrySleeps, [10, 20]);
    assert.equal(existsSync(lockPath), true);
    releaseUpdateLock(dataDir, retriedNonce);
    assert.equal(existsSync(lockPath), false);

    // 2b. openSync 持续 EACCES 最多重试 3 次（共 4 次尝试）后抛出原错误
    let exhaustAttempts = 0;
    const exhaustSleeps = [];
    assert.throws(
      () =>
        acquireUpdateLock(dataDir, now, {
          openSync: () => {
            exhaustAttempts += 1;
            throw Object.assign(new Error('access denied'), { code: 'EACCES' });
          },
          sleepFn: (ms) => exhaustSleeps.push(ms),
        }),
      (err) => err?.code === 'EACCES'
    );
    assert.equal(exhaustAttempts, 4);
    assert.deepEqual(exhaustSleeps, [10, 20, 30]);

    // 3a. 写入耗时跨过 EMPTY_LOCK_GRACE_MS 但归属完好（无 .reap、同 dev/ino、原文一致）-> 正常持锁
    let clockOk = 10_000;
    const slowOwnedNonce = acquireUpdateLock(dataDir, now, {
      nowFn: () => {
        const current = clockOk;
        clockOk += 2500;
        return current;
      },
    });
    assert.equal(existsSync(lockPath), true);
    releaseUpdateLock(dataDir, slowOwnedNonce);
    assert.equal(existsSync(lockPath), false);

    // 3b. 写入耗时跨过 EMPTY_LOCK_GRACE_MS 且存在 .reap 旁锁 -> 放弃持锁、截断清空自身句柄（抹除活 PID 防 180s 自锁死），
    // 移除 .reap 且越过宽限期后下一次 acquireUpdateLock 可自动回收并成功获锁
    let clockReap = 20_000;
    let reapUnlinkCalls = 0;
    assert.throws(
      () =>
        acquireUpdateLock(dataDir, now, {
          nowFn: () => {
            const current = clockReap;
            clockReap += 2500;
            return current;
          },
          writeFileSync: (fd, data, enc) => {
            writeFileSync(fd, data, enc);
            writeFileSync(reapPath, JSON.stringify({ pid: process.pid, nonce: 'reaper', at: now }), 'utf8');
          },
          unlinkSync: (p) => {
            reapUnlinkCalls += 1;
            return unlinkSync(p);
          },
        }),
      /更新锁写入超时已失效/
    );
    assert.equal(reapUnlinkCalls, 0, '超宽限期放弃持锁不得按路径调用 unlinkFn');
    assert.equal(existsSync(lockPath), true);
    assert.equal(readFileSync(lockPath, 'utf8'), '', '超宽限期遇 .reap 必须将自有锁文件截断为空串抹除活 PID');
    rmSync(reapPath, { force: true });
    const pastGraceAfterReap = new Date(Date.now() - 5000);
    utimesSync(lockPath, pastGraceAfterReap, pastGraceAfterReap);
    const recoveredAfterTruncate = acquireUpdateLock(dataDir, now);
    assert.equal(typeof recoveredAfterTruncate, 'string');
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).nonce, recoveredAfterTruncate);
    releaseUpdateLock(dataDir, recoveredAfterTruncate);
    assert.equal(existsSync(lockPath), false);

    // 3c. 写入耗时跨过 EMPTY_LOCK_GRACE_MS 且锁内容已易主 -> 抛错且不得误删或截断新持有者活锁
    const otherWinnerRaw = JSON.stringify({ pid: process.pid, nonce: 'other-winner', at: now });
    let clockStolen = 30_000;
    assert.throws(
      () =>
        acquireUpdateLock(dataDir, now, {
          nowFn: () => {
            const current = clockStolen;
            clockStolen += 2500;
            return current;
          },
          writeFileSync: (fd, data, enc) => {
            writeFileSync(fd, data, enc);
            writeFileSync(lockPath, otherWinnerRaw, 'utf8');
          },
        }),
      /更新锁写入超时已失效/
    );
    assert.equal(existsSync(lockPath), true, '锁已易主时不得误删其他持有者的活锁');
    assert.equal(readFileSync(lockPath, 'utf8'), otherWinnerRaw);
    rmSync(lockPath, { force: true });

    // 3d. 超宽限期抛错（即使磁盘呈现同 inode 空锁 ''）：catch 绝不先于检查关闭 fd，且零次调用 unlinkFn（仅安全 ftruncate 自身句柄）
    let clockPastThrow = 40_000;
    let fdClosedFlag = false;
    let closedBeforeCheck = false;
    let pastThrowUnlinkCalls = 0;
    let pastThrowTruncateCalls = 0;
    const opOrder = [];
    assert.throws(
      () =>
        acquireUpdateLock(dataDir, now, {
          nowFn: () => {
            const current = clockPastThrow;
            clockPastThrow += 2500;
            return current;
          },
          writeFileSync: () => {
            throw new Error('simulated_slow_write_fault');
          },
          lstatSync: (p, o) => {
            if (fdClosedFlag) closedBeforeCheck = true;
            opOrder.push('lstat');
            return lstatSync(p, o);
          },
          readFileSync: (p, e) => {
            if (fdClosedFlag) closedBeforeCheck = true;
            opOrder.push('read');
            return readFileSync(p, e);
          },
          ftruncateSync: (fd, len) => {
            if (fdClosedFlag) closedBeforeCheck = true;
            pastThrowTruncateCalls += 1;
            opOrder.push('ftruncate');
            return ftruncateSync(fd, len);
          },
          unlinkSync: (p) => {
            pastThrowUnlinkCalls += 1;
            opOrder.push('unlink');
            return unlinkSync(p);
          },
          closeSync: (fd) => {
            fdClosedFlag = true;
            opOrder.push('close');
            return closeSync(fd);
          },
        }),
      /simulated_slow_write_fault/
    );
    assert.equal(fdClosedFlag, true, 'finally 必须关闭 fd');
    assert.equal(closedBeforeCheck, false, 'catch 绝不得在检查与截断前提前关闭 fd');
    assert.equal(opOrder[opOrder.length - 1], 'close', 'closeSync 必须在最后由 finally 执行');
    assert.equal(pastThrowUnlinkCalls, 0, '超宽限期抛错时严禁调用 unlinkFn 按路径删锁');
    assert.equal(pastThrowTruncateCalls, 1, '仅允许对自有打开句柄调用 ftruncateFn');
    assert.equal(existsSync(lockPath), true);
    assert.equal(readFileSync(lockPath, 'utf8'), '');
    rmSync(lockPath, { force: true });

    // 3e. ops=null 防御兜底
    const nullOpsNonce = acquireUpdateLock(dataDir, now, null);
    assert.equal(typeof nullOpsNonce, 'string');
    releaseUpdateLock(dataDir, nullOpsNonce, null);
    assert.equal(existsSync(lockPath), false);
  });
});

test('updater security regressions: sanitizeHttpsUrl、跨仓 no-release 隔离、活跃锁上游拦截保护与注入 now 宽限期', async () => {
  // (1) readUpdateState / readRecentReleaseNotes / runUpdateCheck({ force: false }) 拒绝伪域、非默认端口、编码穿越与上游仓 releaseUrl
  const badReleaseUrls = [
    'https://evil.example.com/erii0811/TianGong/releases/tag/v0.5.0',
    'https://github.com:8443/erii0811/TianGong/releases/tag/v0.5.0',
    'https://github.com/erii0811/TianGong/%2e%2e/%2e%2e/jlxzl/TianGong/releases/tag/v1.0.1',
    'https://github.com/jlxzl/TianGong/releases/tag/v1.0.1',
  ];

  await withTempSandbox(async ({ dataDir, pluginRoot }) => {
    seedInstalledPlugin(pluginRoot, '0.4.1');
    const statePath = getUpdateStatePath(dataDir);
    const baseNow = 1_800_000_000_000;
    const v041Name = releaseBundleFilename('0.4.1');
    const v041Sha = 'b'.repeat(64);

    for (const badUrl of badReleaseUrls) {
      writeFileSync(
        statePath,
        JSON.stringify({
          forkOrigin: FORK_ORIGIN,
          status: 'available',
          currentVersion: '0.4.1',
          latestVersion: '0.5.0',
          releaseUrl: badUrl,
          canInstall: true,
          lastCheckedAt: baseNow,
          pendingReleaseNotes: {
            fromVersion: '0.4.0',
            toVersion: '0.4.1',
            updatedAt: baseNow,
            source: 'manual',
            releaseUrl: badUrl,
            notes: 'ok',
            sidecarNotice: '',
            needsManualRefresh: false,
          },
          at: baseNow,
        }),
        'utf8'
      );

      const loaded = readUpdateState({ dataDir, currentVersion: '0.4.1', now: baseNow + 1000 });
      assert.equal(loaded.releaseUrl, '', `readUpdateState 必须清空非法 releaseUrl: ${badUrl}`);
      assert.equal(loaded.pendingReleaseNotes?.releaseUrl, '', `pendingReleaseNotes 必须清空非法 releaseUrl: ${badUrl}`);

      const recent = readRecentReleaseNotes({ dataDir, pluginRoot, currentVersion: '0.4.1', now: baseNow + 1000 });
      assert.equal(recent.releaseUrl, `https://github.com/${PLUGIN_REPOSITORY}/releases`, `readRecentReleaseNotes 不得透传非法 releaseUrl: ${badUrl}`);

      let fetchCalls = 0;
      const checked = await runUpdateCheck({
        dataDir,
        pluginRoot,
        currentVersion: '0.4.1',
        repository: PLUGIN_REPOSITORY,
        force: false,
        now: baseNow + 1000,
        fetchImpl: async (url) => {
          fetchCalls += 1;
          return makeMockResponse({
            status: 200,
            url,
            body: {
              tag_name: 'v0.4.1',
              assets: [{ name: v041Name, state: 'uploaded', digest: `sha256:${v041Sha}` }],
            },
          });
        },
      });
      assert.equal(fetchCalls, 1, `非法 releaseUrl 不得短路命中缓存: ${badUrl}`);
      assert.equal(checked.status, 'current');
      assert.equal(checked.releaseUrl, `https://github.com/${PLUGIN_REPOSITORY}/releases/tag/v0.4.1`);
    }
  });

  // (2) 跨仓 no-release（releaseUrl: ''）缓存下切至有效仓 B，force: false 必须重新查询仓 B 不短路命中仓 A
  await withTempSandbox(async ({ dataDir, pluginRoot }) => {
    seedInstalledPlugin(pluginRoot, '0.4.1');
    const statePath = getUpdateStatePath(dataDir);
    const baseNow = 1_800_000_100_000;
    const repoB = 'other-org/dragon-fork';
    const v060Name = releaseBundleFilename('0.6.0');
    const v060Sha = 'c'.repeat(64);

    writeFileSync(
      statePath,
      JSON.stringify({
        forkOrigin: FORK_ORIGIN,
        status: 'no-release',
        currentVersion: '0.4.1',
        latestVersion: '',
        releaseUrl: '',
        canInstall: false,
        lastCheckedAt: baseNow,
        at: baseNow,
      }),
      'utf8'
    );

    const requestedUrls = [];
    const checkedB = await runUpdateCheck({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      repository: repoB,
      force: false,
      now: baseNow + 1000,
      fetchImpl: async (url) => {
        requestedUrls.push(url);
        return makeMockResponse({
          status: 200,
          url,
          body: {
            tag_name: 'v0.6.0',
            assets: [{ name: v060Name, state: 'uploaded', digest: `sha256:${v060Sha}` }],
          },
        });
      },
    });
    assert.deepEqual(requestedUrls, [`https://api.github.com/repos/${repoB}/releases/latest`]);
    assert.equal(checkedB.status, 'available');
    assert.equal(checkedB.latestVersion, '0.6.0');
    assert.equal(checkedB.releaseUrl, `https://github.com/${repoB}/releases/tag/v0.6.0`);
  });

  // (3) 活跃 update.lock / 进行态期间调用 runUpdateInstall({ repository: 'jlxzl/TianGong' })：
  //     零网络返回 fork-source-blocked，且不覆写磁盘 update-state.json 也不触发 onStateWritten
  await withTempSandbox(async ({ dataDir, pluginRoot }) => {
    seedInstalledPlugin(pluginRoot, '0.4.1');
    const statePath = getUpdateStatePath(dataDir);
    const lockPath = join(dataDir, 'update.lock');
    const baseNow = Date.now();

    writeFileSync(
      statePath,
      JSON.stringify({
        forkOrigin: FORK_ORIGIN,
        status: 'downloading',
        currentVersion: '0.4.1',
        latestVersion: '0.5.0',
        releaseUrl: `https://github.com/${PLUGIN_REPOSITORY}/releases/tag/v0.5.0`,
        canInstall: false,
        lastCheckedAt: baseNow,
        at: baseNow,
      }),
      'utf8'
    );
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, nonce: 'live-install-holder', at: baseNow }),
      'utf8'
    );

    let netCalls = 0;
    let stateWriteCallbacks = 0;
    const res = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      repository: 'jlxzl/TianGong',
      now: baseNow + 500,
      onStateWritten: () => {
        stateWriteCallbacks += 1;
      },
      fetchImpl: async () => {
        netCalls += 1;
        throw new Error('blocked repo must not issue network call');
      },
    });

    assert.equal(netCalls, 0);
    assert.equal(stateWriteCallbacks, 0, '活跃锁/进行态期间拦上游仓不得触发 onStateWritten');
    assert.equal(res.ok, false);
    assert.equal(res.applied, false);
    assert.equal(res.willSelfRestart, false);
    assert.equal(res.updateState.status, 'fork-source-blocked');

    const diskAfter = readUpdateState({ dataDir, currentVersion: '0.4.1', now: baseNow + 500 });
    assert.equal(diskAfter.status, 'downloading', '活跃锁期间不得覆写磁盘进行态');
    assert.equal(diskAfter.latestVersion, '0.5.0');
    rmSync(lockPath, { force: true });
  });

  // (4) isUpdateLockActive 在空锁、损坏锁与空对象锁场景下严格遵循注入时钟 now 超过 EMPTY_LOCK_GRACE_MS 后失效
  await withTempSandbox(async ({ dataDir, pluginRoot }) => {
    seedInstalledPlugin(pluginRoot, '0.4.1');
    const lockPath = join(dataDir, 'update.lock');
    const v041Name = releaseBundleFilename('0.4.1');
    const v041Sha = 'd'.repeat(64);

    for (const badLockContent of ['', '{broken-json', '{}']) {
      writeFileSync(lockPath, badLockContent, 'utf8');
      const lockMtime = lstatSync(lockPath).mtimeMs;

      let withinGraceCalls = 0;
      const withinRes = await runUpdateCheck({
        dataDir,
        pluginRoot,
        currentVersion: '0.4.1',
        force: true,
        now: lockMtime + 500,
        fetchImpl: async () => {
          withinGraceCalls += 1;
          throw new Error('must treat lock as active within EMPTY_LOCK_GRACE_MS');
        },
      });
      assert.equal(withinGraceCalls, 0, `宽限期内锁 (${JSON.stringify(badLockContent)}) 应视为活跃`);
      assert.equal(withinRes.status, 'idle');

      let pastGraceCalls = 0;
      const pastRes = await runUpdateCheck({
        dataDir,
        pluginRoot,
        currentVersion: '0.4.1',
        force: true,
        now: lockMtime + 5000,
        fetchImpl: async (url) => {
          pastGraceCalls += 1;
          return makeMockResponse({
            status: 200,
            url,
            body: {
              tag_name: 'v0.4.1',
              assets: [{ name: v041Name, state: 'uploaded', digest: `sha256:${v041Sha}` }],
            },
          });
        },
      });
      assert.equal(pastGraceCalls, 1, `注入 now 超过宽限期后锁 (${JSON.stringify(badLockContent)}) 不应再视为活跃`);
      assert.equal(pastRes.status, 'current');
      rmSync(getUpdateStatePath(dataDir), { force: true });
      rmSync(lockPath, { force: true });
    }
  });
});

test('updater P1 regressions: 后台轮询实时时钟（非冻结 now）与活跃锁期间 runUpdateCheck 上游拦截保护', async () => {
  const v050 = createSyntheticBundle('0.5.0');
  const { gzBytes, sha } = packBundleGz(v050);
  const bundleName = releaseBundleFilename('0.5.0');

  const makeDelayedBundleFetch = (delayMs = 40) => async (url) => {
    if (url.startsWith('https://api.github.com/')) {
      return makeMockResponse({
        status: 200,
        url,
        body: {
          tag_name: 'v0.5.0',
          assets: [{ name: bundleName, state: 'uploaded', digest: `sha256:${sha}` }],
        },
      });
    }
    if (url.endsWith(`/${bundleName}`)) {
      await new Promise((r) => setTimeout(r, delayMs));
      return makeMockResponse({ status: 200, url, body: gzBytes });
    }
    throw new Error(`unexpected: ${url}`);
  };

  // (1a) startBackgroundUpdater().triggerNow() 不注入 now：check 与 bundle 下载间 40ms 延迟，
  //      安装完成后 updateState.lastUpdatedAt 必须严格大于 updateState.lastCheckedAt（直接证伪静态 now 冻结时钟）
  await withTempSandbox(async ({ dataDir, pluginRoot }) => {
    seedInstalledPlugin(pluginRoot, '0.4.1');
    saveSettings(
      {
        enabled: true,
        autoUpdate: {
          autoCheckOnStart: true,
          autoInstallOnIdle: true,
          checkIntervalHours: 6,
          repository: PLUGIN_REPOSITORY,
        },
      },
      { dataDir }
    );

    const timeline = [];
    const updater = startBackgroundUpdater({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      shouldPollFn: () => true,
      isBusyFn: async () => false,
      fetchImpl: makeDelayedBundleFetch(40),
      onStateWritten: (st) => {
        timeline.push({
          status: st.status,
          at: st.at,
          lastCheckedAt: st.lastCheckedAt,
          lastUpdatedAt: st.lastUpdatedAt,
        });
      },
      startupDelayMs: 60_000,
      pollIntervalMs: 60_000,
    });
    try {
      const res = await updater.triggerNow();
      assert.equal(res.checkedNow, true);
      assert.equal(res.updated, true);
      assert.equal(res.ok, true);
      assert.equal(res.applied, true);
      assert.equal(res.updateState.status, 'completed');
      assert.equal(readInstalledVersion(pluginRoot), '0.5.0');
      assert.ok(res.updateState.lastCheckedAt > 0);
      assert.ok(res.updateState.lastUpdatedAt > 0);
      assert.ok(
        res.updateState.lastUpdatedAt > res.updateState.lastCheckedAt,
        `预期 lastUpdatedAt (${res.updateState.lastUpdatedAt}) > lastCheckedAt (${res.updateState.lastCheckedAt})`
      );

      const diskAfter = readUpdateState({ dataDir, currentVersion: '0.5.0' });
      assert.ok(
        diskAfter.lastUpdatedAt > diskAfter.lastCheckedAt,
        `磁盘态预期 lastUpdatedAt (${diskAfter.lastUpdatedAt}) > lastCheckedAt (${diskAfter.lastCheckedAt})`
      );

      const downloadingSnap = timeline.find((s) => s.status === 'downloading');
      const completedSnap = timeline.find((s) => s.status === 'completed');
      assert.ok(downloadingSnap && completedSnap);
      assert.ok(
        completedSnap.at > downloadingSnap.at,
        `预期 completed.at (${completedSnap.at}) > downloading.at (${downloadingSnap.at})`
      );
    } finally {
      updater.stop();
    }
  });

  // (1b) runBackgroundPollOnce 显式传入固定 now 时保持确定性时钟透传
  await withTempSandbox(async ({ dataDir, pluginRoot }) => {
    seedInstalledPlugin(pluginRoot, '0.4.1');
    saveSettings(
      {
        enabled: true,
        autoUpdate: {
          autoCheckOnStart: true,
          autoInstallOnIdle: true,
          checkIntervalHours: 6,
          repository: PLUGIN_REPOSITORY,
        },
      },
      { dataDir }
    );

    const fixedNow = 1_800_000_500_000;
    const pollRes = await runBackgroundPollOnce({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      shouldPollFn: () => true,
      isBusyFn: async () => false,
      fetchImpl: makeDelayedBundleFetch(35),
      now: fixedNow,
    });
    assert.equal(pollRes.checkedNow, true);
    assert.equal(pollRes.updated, true);
    assert.equal(pollRes.updateState.status, 'completed');
    assert.equal(pollRes.updateState.lastCheckedAt, fixedNow);
    assert.equal(pollRes.updateState.lastUpdatedAt, fixedNow);
    assert.equal(pollRes.updateState.at, fixedNow);
    assert.equal(pollRes.updateState.pendingReleaseNotes?.updatedAt, fixedNow);
    assert.equal(readInstalledVersion(pluginRoot), '0.5.0');
  });

  // (2) 活跃 update.lock + 磁盘 downloading 状态期间调用 runUpdateCheck({ repository: 'jlxzl/TianGong' })：
  //     零网络返回 status: 'fork-source-blocked'、零 onStateWritten 回调，且磁盘仍保持 downloading
  await withTempSandbox(async ({ dataDir, pluginRoot }) => {
    seedInstalledPlugin(pluginRoot, '0.4.1');
    const statePath = getUpdateStatePath(dataDir);
    const lockPath = join(dataDir, 'update.lock');
    const baseNow = Date.now();

    writeFileSync(
      statePath,
      JSON.stringify({
        forkOrigin: FORK_ORIGIN,
        status: 'downloading',
        currentVersion: '0.4.1',
        latestVersion: '0.5.0',
        releaseUrl: `https://github.com/${PLUGIN_REPOSITORY}/releases/tag/v0.5.0`,
        canInstall: false,
        lastCheckedAt: baseNow,
        at: baseNow,
      }),
      'utf8'
    );
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, nonce: 'live-check-holder', at: baseNow }),
      'utf8'
    );

    try {
      let netCalls = 0;
      let stateWriteCallbacks = 0;
      const res = await runUpdateCheck({
        dataDir,
        pluginRoot,
        currentVersion: '0.4.1',
        repository: 'jlxzl/TianGong',
        force: true,
        now: baseNow + 500,
        onStateWritten: () => {
          stateWriteCallbacks += 1;
        },
        fetchImpl: async () => {
          netCalls += 1;
          throw new Error('blocked repo must not issue network call');
        },
      });

      assert.equal(netCalls, 0);
      assert.equal(stateWriteCallbacks, 0, '活跃锁/进行态期间 runUpdateCheck 拦上游仓不得触发 onStateWritten');
      assert.equal(res.status, 'fork-source-blocked');
      assert.equal(res.canInstall, false);
      assert.equal(res.latestVersion, '');
      assert.equal(res.releaseUrl, '');

      const diskAfter = readUpdateState({ dataDir, currentVersion: '0.4.1', now: baseNow + 500 });
      assert.equal(diskAfter.status, 'downloading', '活跃锁期间 runUpdateCheck 不得覆写磁盘进行态');
      assert.equal(diskAfter.latestVersion, '0.5.0');
    } finally {
      rmSync(lockPath, { force: true });
    }
  });

  // (3) 磁盘已完成更高版本升级（status: 'completed', currentVersion: '0.5.0'，无活跃锁）时，
  //     滞后旧进程（currentVersion: '0.4.1'）拦截上游仓 jlxzl/TianGong：
  //     runUpdateCheck 与 runUpdateInstall 均零网络返回 fork-source-blocked、零 onStateWritten 回调，且磁盘保持 completed 0.5.0
  await withTempSandbox(async ({ dataDir, pluginRoot }) => {
    seedInstalledPlugin(pluginRoot, '0.4.1');
    const statePath = getUpdateStatePath(dataDir);
    const baseNow = 1_800_000_900_000;

    writeFileSync(
      statePath,
      JSON.stringify({
        forkOrigin: FORK_ORIGIN,
        status: 'completed',
        currentVersion: '0.5.0',
        latestVersion: '0.5.0',
        releaseUrl: `https://github.com/${PLUGIN_REPOSITORY}/releases/tag/v0.5.0`,
        canInstall: false,
        lastCheckedAt: baseNow,
        lastUpdatedAt: baseNow,
        at: baseNow,
      }),
      'utf8'
    );

    let netCalls = 0;
    let stateWriteCallbacks = 0;
    const blockedFetch = async () => {
      netCalls += 1;
      throw new Error('blocked repo must not issue network call');
    };
    const onStateWritten = () => {
      stateWriteCallbacks += 1;
    };

    const checkRes = await runUpdateCheck({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      repository: 'jlxzl/TianGong',
      force: true,
      now: baseNow + 500,
      onStateWritten,
      fetchImpl: blockedFetch,
    });
    assert.equal(netCalls, 0);
    assert.equal(stateWriteCallbacks, 0, '磁盘已完成新版更新时 runUpdateCheck 拦上游仓不得触发 onStateWritten');
    assert.equal(checkRes.status, 'fork-source-blocked');
    assert.equal(checkRes.canInstall, false);
    assert.equal(checkRes.latestVersion, '');
    assert.equal(checkRes.releaseUrl, '');

    const diskAfterCheck = readUpdateState({ dataDir, now: baseNow + 500 });
    assert.equal(diskAfterCheck.status, 'completed', 'runUpdateCheck 不得覆写磁盘已完成态');
    assert.equal(diskAfterCheck.currentVersion, '0.5.0');
    assert.equal(diskAfterCheck.latestVersion, '0.5.0');

    const installRes = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.4.1',
      repository: 'jlxzl/TianGong',
      now: baseNow + 1000,
      onStateWritten,
      fetchImpl: blockedFetch,
    });
    assert.equal(netCalls, 0);
    assert.equal(stateWriteCallbacks, 0, '磁盘已完成新版更新时 runUpdateInstall 拦上游仓不得触发 onStateWritten');
    assert.equal(installRes.ok, false);
    assert.equal(installRes.applied, false);
    assert.equal(installRes.willSelfRestart, false);
    assert.equal(installRes.updateState.status, 'fork-source-blocked');
    assert.equal(installRes.updateState.canInstall, false);
    assert.equal(installRes.updateState.latestVersion, '');
    assert.equal(installRes.updateState.releaseUrl, '');

    const diskAfterInstall = readUpdateState({ dataDir, now: baseNow + 1000 });
    assert.equal(diskAfterInstall.status, 'completed', 'runUpdateInstall 不得覆写磁盘已完成态');
    assert.equal(diskAfterInstall.currentVersion, '0.5.0');
    assert.equal(diskAfterInstall.latestVersion, '0.5.0');
    assert.equal(diskAfterInstall.lastUpdatedAt, baseNow);
  });
});
