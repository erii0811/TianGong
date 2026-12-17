/**
 * 天工（TianGong）W1 验收第 2 轮第 4 组回归测试：天工配置文件 config.json 的读写边界（W1R2-14）
 * - 带 UTF-8 BOM 照常读出；修改只改补丁里的键，其余原样保留、不补默认值，写回无 BOM
 * - 损坏、不是 UTF-8、空文件：不回退默认值、不写回，原文件按内容备份到天工目录 backups/，返回错误给调用方
 * - 读不出期间各调用方按「读不到」处理：「天工演进」不生成新编号、不新建项目；外部导入不停止送达、不检测、不写配置；
 *   技能库不删除宿主里天工生成的技能
 * - 全部为合成数据，使用独立临时目录，不连接任何 Language Server
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { encodeClaudeProjectPath } from '../src/core/claude-source.mjs';
import { listProjectMemories, readMemoryIndex } from '../src/core/evolution-store.mjs';
import { ensureEvolveProject, readEvolveProjectId } from '../src/core/evolve-workspace.mjs';
import {
  dismissExternalSourceHint,
  getExternalSourceStatus,
  linkExternalProject,
  setExternalSourceEnabled,
  shouldDetectExternalSource,
  syncExternalSource
} from '../src/core/external-sources.mjs';
import {
  adoptHostSkill,
  getSkillLibraryDir,
  getSkillLibraryStatus,
  setSkillHostEnabled,
  syncSkillLibrary
} from '../src/core/skill-library.mjs';
import {
  TIANGONG_CONFIG_UNREADABLE,
  describeTiangongConfig,
  readTiangongConfig,
  resolveTiangongHomeForData,
  updateTiangongConfig
} from '../src/core/tiangong-home.mjs';
import { normalizeWorkspaceRoot, workspaceHash } from '../src/core/workspace-key.mjs';
import { spyFsPaths } from './helpers/fs-spy.mjs';

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const EVOLVE_ID = '3f1c2b7a-0d4e-4c5b-9a8f-112233445566';

function configBackups(home) {
  const root = join(home, 'backups');
  if (!existsSync(root)) return [];
  return readdirSync(root).filter((d) => existsSync(join(root, d, 'config.json'))).map((d) => join(root, d, 'config.json'));
}

// =============================================================================
// 1. 读写本身
// =============================================================================

test('W1R2-14 config.json 带 UTF-8 BOM：照常读出；修改只改补丁里的键，其余原样保留、不补默认值，写回为无 BOM', () => {
  const home = makeTempDir('tg-cfg-bom-');
  const original = {
    dirVersion: 1,
    imports: { claude: { enabled: true, everEnabledAt: 1, links: { 'D--work-demo': 'd:/work/demo' } } },
    hosts: { claude: { enabled: true } },
    userNote: '用户自己加的键'
  };
  writeFileSync(join(home, 'config.json'), Buffer.concat([BOM, Buffer.from(JSON.stringify(original, null, 4))]));

  const read = readTiangongConfig(home);
  assert.equal(read.ok, true);
  assert.equal(read.hadBom, true);
  assert.equal(read.config.imports.claude.enabled, true, 'BOM 不再让整份配置回退默认值');
  assert.equal(read.config.hosts.claude.enabled, true);

  const res = updateTiangongConfig({ evolve: { projectId: EVOLVE_ID } }, home);
  assert.equal(res.ok, true);
  const buf = readFileSync(join(home, 'config.json'));
  assert.notDeepEqual([...buf.subarray(0, 3)], [...BOM], '写回统一为无 BOM');
  const written = JSON.parse(buf.toString('utf8'));
  assert.deepEqual(written, { ...original, evolve: { projectId: EVOLVE_ID } }, '只改补丁里的键：用户的开关、关联与自定义键原样保留，不补默认值');
  assert.equal(written.hosts.antigravity, undefined, '不以默认值为底整篇重写');
  assert.deepEqual(configBackups(home), [], '读得出时不备份');

  // 内容没变时不写盘
  const before = readFileSync(join(home, 'config.json'));
  assert.equal(updateTiangongConfig({ hosts: { claude: { enabled: true } } }, home).changed, false);
  assert.deepEqual(readFileSync(join(home, 'config.json')), before);
});

test('W1R2-14 config.json 损坏、不是 UTF-8 或为空：读取返回 CONFIG_UNREADABLE，不回退默认值、不写回；原文件按内容备份一次', () => {
  const variants = {
    trailingComma: Buffer.from('{ "dirVersion": 1, "imports": { "claude": { "enabled": true } }, }'),
    gbkEncoded: Buffer.concat([Buffer.from('{"imports":{"claude":{"links":{"k":"d:/'), Buffer.from([0xcf, 0xee, 0xc4, 0xbf]), Buffer.from('"}}}}')]),
    bomThenGarbage: Buffer.concat([BOM, Buffer.from('not json')]),
    empty: Buffer.from('  \n')
  };
  for (const [name, bytes] of Object.entries(variants)) {
    const home = makeTempDir(`tg-cfg-bad-${name}-`);
    const cfgPath = join(home, 'config.json');
    writeFileSync(cfgPath, bytes);

    const read = readTiangongConfig(home);
    assert.equal(read.ok, false, `${name}：读不出`);
    assert.equal(read.code, TIANGONG_CONFIG_UNREADABLE);
    assert.equal(read.config, undefined, `${name}：不给默认值`);
    assert.match(read.message, /天工不会改写它/);

    const upd = updateTiangongConfig({ evolve: { projectId: EVOLVE_ID } }, home);
    assert.equal(upd.ok, false, `${name}：读不出时不写`);
    assert.equal(upd.code, TIANGONG_CONFIG_UNREADABLE);
    assert.deepEqual(readFileSync(cfgPath), bytes, `${name}：原文件一个字节都不改`);

    const backups = configBackups(home);
    assert.equal(backups.length, 1, `${name}：同一内容只备份一次`);
    assert.deepEqual(readFileSync(backups[0]), bytes, `${name}：备份与原文件逐字节一致`);
    assert.equal(read.backupPath, backups[0]);
    const desc = describeTiangongConfig(home);
    assert.equal(desc.ok, false);
    assert.equal(desc.backupPath, backups[0]);
  }
});

// =============================================================================
// 2. 「天工演进」
// =============================================================================

function recordingFetch(knownProjects = new Set()) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(String(init?.body || '{}'));
    calls.push({ url, body });
    if (url.endsWith('/ReadProjects')) {
      const ids = Array.isArray(body.ids) ? body.ids : [];
      return { ok: true, status: 200, text: async () => JSON.stringify({ projects: ids.filter((id) => knownProjects.has(id)).map((id) => ({ id })) }) };
    }
    if (url.endsWith('/CreateProject')) {
      knownProjects.add(body.project.id);
      return { ok: true, status: 200, text: async () => '{}' };
    }
    return { ok: false, status: 404, text: async () => '' };
  };
  return { calls, fetchImpl };
}

test('W1R2-14 「天工演进」：config.json 读不出或编号格式不对时不生成新编号、不新建项目、不发 LS 请求；带 BOM 时沿用原编号', async () => {
  // 读不出：按读取失败处理
  const brokenData = join(makeTempDir('tg-cfg-evo-broken-'), 'plugin-data');
  const brokenHome = resolveTiangongHomeForData(brokenData);
  mkdirSync(brokenHome, { recursive: true });
  const brokenBytes = Buffer.from(`{ "evolve": { "projectId": "${EVOLVE_ID}" }, }`);
  writeFileSync(join(brokenHome, 'config.json'), brokenBytes);
  const ls1 = recordingFetch();
  const r1 = await ensureEvolveProject({ dataDir: brokenData, origin: 'http://127.0.0.1:9', csrfToken: 'csrf-x', fetchImpl: ls1.fetchImpl });
  assert.equal(r1.ok, false);
  assert.equal(r1.code, TIANGONG_CONFIG_UNREADABLE);
  assert.equal(r1.projectId, '');
  assert.match(r1.message, /本次不拉起/);
  assert.equal(ls1.calls.length, 0, '不查重、不新建项目');
  assert.deepEqual(readFileSync(join(brokenHome, 'config.json')), brokenBytes, '不写入新编号');
  assert.equal(readEvolveProjectId({ dataDir: brokenData }).ok, false, '编号是「读不到」而不是「没有」');

  // 编号格式不对：同样不另起编号
  const badIdData = join(makeTempDir('tg-cfg-evo-badid-'), 'plugin-data');
  const badIdHome = resolveTiangongHomeForData(badIdData);
  mkdirSync(badIdHome, { recursive: true });
  const badIdBytes = Buffer.from(JSON.stringify({ dirVersion: 1, evolve: { projectId: '不是编号' } }));
  writeFileSync(join(badIdHome, 'config.json'), badIdBytes);
  const ls2 = recordingFetch();
  const r2 = await ensureEvolveProject({ dataDir: badIdData, origin: 'http://127.0.0.1:9', csrfToken: 'csrf-x', fetchImpl: ls2.fetchImpl });
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'EVOLVE_PROJECT_ID_INVALID');
  assert.equal(ls2.calls.length, 0);
  assert.deepEqual(readFileSync(join(badIdHome, 'config.json')), badIdBytes);

  // 带 BOM：编号照常读出，按编号查重复用，不新建
  const bomData = join(makeTempDir('tg-cfg-evo-bom-'), 'plugin-data');
  const bomHome = resolveTiangongHomeForData(bomData);
  mkdirSync(bomHome, { recursive: true });
  writeFileSync(join(bomHome, 'config.json'), Buffer.concat([BOM, Buffer.from(JSON.stringify({ dirVersion: 1, evolve: { projectId: EVOLVE_ID } }))]));
  const ls3 = recordingFetch(new Set([EVOLVE_ID]));
  const r3 = await ensureEvolveProject({ dataDir: bomData, origin: 'http://127.0.0.1:9', csrfToken: 'csrf-x', fetchImpl: ls3.fetchImpl });
  assert.equal(r3.ok, true, r3.message);
  assert.equal(r3.reused, true);
  assert.equal(r3.projectId, EVOLVE_ID);
  assert.equal(ls3.calls.filter((c) => c.url.endsWith('/CreateProject')).length, 0);
});

// =============================================================================
// 3. 外部导入
// =============================================================================

function memoryMd(name, body) {
  return `---\nname: ${name}\nmetadata:\n  type: feedback\n---\n\n${body}\n`;
}

test('W1R2-14 外部导入：config.json 读不出时不把导入当作已关闭——已导入的记忆照常送达，不检测、不写配置，开关与关联返回错误', () => {
  const base = makeTempDir('tg-cfg-ext-');
  const dataDir = join(base, 'plugin-data');
  mkdirSync(dataDir, { recursive: true });
  const ws = join(base, 'workspaces', 'demo-app');
  mkdirSync(ws, { recursive: true });
  const wsHash = workspaceHash(normalizeWorkspaceRoot(ws, { collapseWorktree: true, requireExists: true }));
  const claudeDir = join(base, 'claude-config');
  const memDir = join(claudeDir, 'projects', encodeClaudeProjectPath(ws), 'memory');
  mkdirSync(memDir, { recursive: true });
  writeFileSync(join(memDir, 'feedback_a.md'), memoryMd('构建前先改完', '一轮改动改完再构建。'));
  const opts = { dataDir, adapterOpts: { claudeConfigDir: claudeDir }, workspaceRoots: [ws] };
  assert.equal(setExternalSourceEnabled('claude', true, opts).ok, true);
  assert.equal(syncExternalSource('claude', opts).counts.imported, 1);
  const row = listProjectMemories({ dataDir }).find((m) => m.sourceType === 'external');
  assert.equal(row.externalState, 'active');

  const cfgPath = join(resolveTiangongHomeForData(dataDir), 'config.json');
  const broken = Buffer.from(readFileSync(cfgPath, 'utf8').replace(/\}\s*$/, ',}'));
  writeFileSync(cfgPath, broken);

  const spy = spyFsPaths([claudeDir]);
  let sync;
  try {
    sync = syncExternalSource('claude', opts);
  } finally {
    spy.restore();
  }
  assert.equal(sync.ok, false);
  assert.equal(sync.reason, 'config_unreadable');
  assert.equal(spy.calls.length, 0, '开关状态未知时不读外部目录');
  assert.equal(listProjectMemories({ dataDir, ids: [row.id] })[0].externalState, 'active', '不按默认值停止送达');
  assert.ok(readMemoryIndex(wsHash, { dataDir }).entries.some((e) => e.id === row.id), '仍在送达索引里');
  assert.equal(shouldDetectExternalSource('claude', { dataDir }), false, '不做低频检测');

  const status = getExternalSourceStatus('claude', opts);
  assert.equal(status.configError.code, TIANGONG_CONFIG_UNREADABLE);
  assert.equal(status.hint.show, false);

  for (const res of [
    setExternalSourceEnabled('claude', false, opts),
    dismissExternalSourceHint('claude', { dataDir }),
    linkExternalProject('claude', 'D--other', '', { dataDir })
  ]) {
    assert.equal(res.ok, false);
    assert.equal(res.code, TIANGONG_CONFIG_UNREADABLE);
  }
  assert.deepEqual(readFileSync(cfgPath), broken, '配置文件不被改写');
  assert.equal(listProjectMemories({ dataDir, ids: [row.id] })[0].externalState, 'active', '关闭请求失败时同样不停止送达');
});

// =============================================================================
// 4. 技能库
// =============================================================================

const SKILL_TEXT = '---\nname: plan-run\ndescription: 按计划执行\n---\n\n# 按计划执行\n\n## 准备\n\n读计划。\n';

test('W1R2-14 技能库：config.json 读不出时不把 Claude 宿主当作已关闭——不删除天工生成的副本、不改生成清单，状态带 configError；收归与开关返回错误', () => {
  const base = makeTempDir('tg-cfg-skill-');
  const dataDir = join(base, 'plugin-data');
  const appDataDir = join(base, 'antigravity');
  const configRoot = join(base, 'config');
  const claudeConfigDir = join(base, 'claude-config');
  for (const d of [dataDir, appDataDir, configRoot, claudeConfigDir]) mkdirSync(d, { recursive: true });
  const home = resolveTiangongHomeForData(dataDir);
  const o = { dataDir, appDataDir, configRoot, claudeConfigDir };
  const libDir = join(getSkillLibraryDir({ tiangongHome: home }), 'plan-run');
  mkdirSync(libDir, { recursive: true });
  writeFileSync(join(libDir, 'SKILL.md'), SKILL_TEXT);
  assert.equal(setSkillHostEnabled('claude', true, o).ok, true);
  const first = syncSkillLibrary({ ...o, mode: 'now' });
  assert.equal(first.hosts.claude.written.length, 1);
  const claudeCopy = join(claudeConfigDir, 'skills', 'plan-run', 'SKILL.md');
  assert.ok(existsSync(claudeCopy));
  const manifestPath = join(home, 'state', 'skills.json');
  const manifestBefore = readFileSync(manifestPath);

  const cfgPath = join(home, 'config.json');
  const broken = Buffer.from('{ "hosts": { "claude": { "enabled": true } }, }');
  writeFileSync(cfgPath, broken);

  for (const mode of ['auto', 'now']) {
    const res = syncSkillLibrary({ ...o, mode, cacheStateFn: () => ({ cold: true, reason: '' }) });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'config_unreadable');
    assert.equal(res.removed, 0);
    assert.ok(existsSync(claudeCopy), `${mode}：天工生成的 Claude 副本不被当作「已关闭」删除`);
  }
  assert.deepEqual(readFileSync(manifestPath), manifestBefore, '生成清单不变');

  const status = getSkillLibraryStatus(o);
  assert.equal(status.configError.code, TIANGONG_CONFIG_UNREADABLE);
  assert.deepEqual(status.pendingRemovals, [], '不列待删除项');
  assert.deepEqual(status.hosts.map((h) => h.reason), ['config_unreadable', 'config_unreadable']);
  assert.equal(status.skills[0].hostStates.claude.state, 'unknown');

  assert.equal(setSkillHostEnabled('claude', false, o).code, TIANGONG_CONFIG_UNREADABLE);
  mkdirSync(join(configRoot, 'skills', 'weekly'), { recursive: true });
  writeFileSync(join(configRoot, 'skills', 'weekly', 'SKILL.md'), '---\nname: weekly\ndescription: 周报\n---\n正文\n');
  const adopt = adoptHostSkill({ name: 'weekly', hosts: ['antigravity'] }, o);
  assert.equal(adopt.ok, false);
  assert.equal(adopt.code, TIANGONG_CONFIG_UNREADABLE);
  assert.equal(existsSync(join(getSkillLibraryDir({ tiangongHome: home }), 'weekly')), false, '收归不落半截');
  assert.deepEqual(readFileSync(cfgPath), broken, '配置文件不被改写');
});
