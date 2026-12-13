/**
 * 天工（TianGong）技能库、常驻规则接入与「没有热缓存」判定单元测试
 * 全部使用临时插件数据目录、临时天工目录、临时宿主配置目录与临时 Claude 配置目录，夹具为合成数据
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  OVERLAY_FULL_REPLACE,
  OVERLAY_OMIT_SECTION,
  adoptHostSkill,
  buildOverlayFromVersion,
  canonicalSkillText,
  getSkillLibraryDir,
  getSkillLibraryStatus,
  getSkillManifestPath,
  installSkillFromDraft,
  isValidSkillName,
  migrateLegacySkillDrafts,
  previewSkillForHost,
  readSkillManifest,
  renderSkillForHost,
  setSkillHostEnabled,
  syncSkillLibrary
} from '../src/core/skill-library.mjs';
import {
  cancelPendingResidentRuleChange,
  findResidentRuleReferences,
  getResidentRuleStatus,
  processPendingResidentRuleChange,
  requestResidentRuleChange
} from '../src/core/resident-rule-link.mjs';
import { evaluateHostCacheState, resolveCacheExpiryMinutes } from '../src/core/host-cache-state.mjs';
import { resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';
import { collectResidentCorpus, residentPathKey } from '../src/core/resident-rules.mjs';
import { createInboxProposal } from '../src/core/evolution-store.mjs';
import { createCdpBridge } from '../src/sidecar/cdp-bridge.mjs';
import { createServerSupervisor } from '../src/modules/dev-servers/supervisor.mjs';
import { spyFsPaths } from './helpers/fs-spy.mjs';

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
test.after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

const COLD = () => ({ cold: true, reason: '' });
const WARM = () => ({ cold: false, reason: 'running' });

function setupEnv(prefix = 'tg-skill-') {
  const base = makeTempDir(prefix);
  const dataDir = join(base, 'plugin-data');
  const appDataDir = join(base, 'antigravity');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });
  const configRoot = join(base, 'config');
  mkdirSync(configRoot, { recursive: true });
  const claudeConfigDir = join(base, 'claude-config');
  const home = resolveTiangongHomeForData(dataDir);
  const opts = { dataDir, appDataDir, claudeConfigDir };
  return { base, dataDir, appDataDir, configRoot, claudeConfigDir, home, opts, agSkills: join(configRoot, 'skills'), claudeSkills: join(claudeConfigDir, 'skills') };
}

function writeLibrarySkill(env, name, text, { overlays = {}, files = {} } = {}) {
  const dir = join(getSkillLibraryDir({ tiangongHome: env.home }), name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), text);
  for (const [h, t] of Object.entries(overlays)) {
    mkdirSync(join(dir, 'hosts'), { recursive: true });
    writeFileSync(join(dir, 'hosts', `${h}.md`), t);
  }
  for (const [rel, t] of Object.entries(files)) {
    mkdirSync(join(dir, ...rel.split('/').slice(0, -1)), { recursive: true });
    writeFileSync(join(dir, ...rel.split('/')), t);
  }
  return dir;
}

const BASE = [
  '---',
  'name: plan-run',
  'description: 按计划执行（通用）',
  '---',
  '',
  '# 按计划执行',
  '',
  '开头说明。',
  '',
  '## 准备',
  '',
  '读计划。',
  '',
  '## 派工',
  '',
  '用子会话派工。',
  '',
  '## 收尾',
  '',
  '汇总结论。',
  '',
  '```text',
  '## 代码块里的井号不是小节',
  '```',
  ''
].join('\n');

// =============================================================================
// 1. 覆盖层渲染与合并
// =============================================================================

test('覆盖层渲染：YAML 头覆盖、开头替换、同名小节替换、省略、追加与按锚点插入；代码块里的 ## 不算小节', () => {
  const overlay = [
    '---',
    'description: 按计划执行（AG）',
    '---',
    '开头说明（AG 版）。',
    '',
    '## 派工',
    '',
    '用 invoke_subagent / swarm 派工。',
    '',
    '## 准备',
    OVERLAY_OMIT_SECTION,
    '',
    '## AG 专属',
    '<!-- 天工：插在「派工」之后 -->',
    '',
    'run_workflow 写法。',
    '',
    '## 前置检查',
    '<!-- 天工：插在开头 -->',
    '',
    '先确认额度。',
    '',
    '## 附录',
    '',
    '末尾追加。',
    ''
  ].join('\n');
  const out = renderSkillForHost(BASE, overlay);
  assert.match(out, /^---\nname: plan-run\ndescription: 按计划执行（AG）\n---\n开头说明（AG 版）。/);
  const order = ['## 前置检查', '## 派工', '## AG 专属', '## 收尾', '## 附录'].map((h) => out.indexOf(`\n${h}\n`));
  assert.ok(order.every((i) => i > 0), JSON.stringify(order));
  assert.deepEqual([...order].sort((a, b) => a - b), order, '小节顺序：开头插入、锚点插入、末尾追加');
  assert.ok(out.indexOf('## 代码块里的井号不是小节') > out.indexOf('## 收尾') && out.indexOf('## 代码块里的井号不是小节') < out.indexOf('## 附录'), '代码块里的 ## 留在原小节');
  assert.ok(!out.includes('读计划。'), '省略的小节不出现');
  assert.ok(out.includes('用 invoke_subagent / swarm 派工。'));
  assert.equal(renderSkillForHost(BASE, `${OVERLAY_FULL_REPLACE}\n---\nname: plan-run\n---\n整篇\n`), '---\nname: plan-run\n---\n整篇\n');
  assert.equal(renderSkillForHost(BASE, null), BASE);
});

test('由主版本与宿主版本计算覆盖层：能用小节差异表达且渲染等价时用差异，否则整篇替换', () => {
  const ag = BASE.replace('description: 按计划执行（通用）', 'description: 按计划执行（AG）')
    .replace('用子会话派工。', '用 invoke_subagent 派工。')
    .replace('## 收尾', '## AG 补充\n\nswarm 写法。\n\n## 收尾');
  const built = buildOverlayFromVersion(BASE, ag);
  assert.equal(built.mode, 'sections');
  assert.ok(!built.overlayText.includes('读计划。'), '覆盖层只记差异');
  assert.equal(canonicalSkillText(renderSkillForHost(BASE, built.overlayText)), canonicalSkillText(ag));

  const dropped = BASE.replace('## 准备\n\n读计划。\n\n', '');
  const builtDrop = buildOverlayFromVersion(BASE, dropped);
  assert.equal(builtDrop.mode, 'sections');
  assert.ok(builtDrop.overlayText.includes(OVERLAY_OMIT_SECTION));
  assert.equal(canonicalSkillText(renderSkillForHost(BASE, builtDrop.overlayText)), canonicalSkillText(dropped));

  assert.equal(buildOverlayFromVersion(BASE, BASE.replace(/\n/g, '\r\n')).mode, 'same', '只差换行风格视为相同');
  const renamed = BASE.replace('name: plan-run', 'name: other');
  const builtRename = buildOverlayFromVersion(BASE, renamed);
  assert.equal(builtRename.mode, 'replace', '名称不同只能整篇替换');
  assert.equal(canonicalSkillText(renderSkillForHost(BASE, builtRename.overlayText)), canonicalSkillText(renamed));
  assert.equal(isValidSkillName('按计划执行'), true);
  assert.equal(isValidSkillName('../x'), false);
  assert.equal(isValidSkillName('.hidden'), false);
});

// =============================================================================
// 2. 生成、清单、冲突与缓存时机
// =============================================================================

test('生成到 AG：新增技能改变技能列表，有热缓存时排队、没有热缓存时写；只改正文的随时写；生成清单记录哈希', () => {
  const env = setupEnv('tg-skill-gen-');
  const o = { ...env.opts, configRoot: env.configRoot };
  // 没有技能库也从未生成过：不写任何文件
  const none = syncSkillLibrary({ ...o, mode: 'auto', cacheStateFn: COLD });
  assert.equal(none.written, 0);
  assert.equal(existsSync(getSkillManifestPath(o)), false);

  writeLibrarySkill(env, 'plan-run', BASE, { files: { 'scripts/check.txt': '附带文件\n' } });
  const warm = syncSkillLibrary({ ...o, mode: 'auto', cacheStateFn: WARM });
  assert.equal(warm.written, 0);
  assert.equal(warm.deferred, 1);
  assert.equal(existsSync(join(env.agSkills, 'plan-run')), false);
  assert.deepEqual(readSkillManifest(o).pending.antigravity.names, ['plan-run']);

  const cold = syncSkillLibrary({ ...o, mode: 'auto', cacheStateFn: COLD });
  assert.equal(cold.written, 1);
  assert.equal(readFileSync(join(env.agSkills, 'plan-run', 'SKILL.md'), 'utf8'), BASE);
  assert.equal(readFileSync(join(env.agSkills, 'plan-run', 'scripts', 'check.txt'), 'utf8'), '附带文件\n');
  const manifest = readSkillManifest(o);
  assert.ok(manifest.hosts.antigravity.skills['plan-run'].files['SKILL.md']);
  assert.equal(manifest.pending.antigravity, undefined);
  assert.notEqual(readFileSync(join(env.agSkills, 'plan-run', 'SKILL.md'))[0], 0xef, '无 BOM');

  // 只改正文（名称与描述不变）：有热缓存时也直接写
  writeLibrarySkill(env, 'plan-run', BASE.replace('汇总结论。', '汇总结论并给出风险。'));
  const bodyOnly = syncSkillLibrary({ ...o, mode: 'auto', cacheStateFn: WARM });
  assert.equal(bodyOnly.written, 1);
  assert.equal(bodyOnly.hosts.antigravity.written[0].sensitive, false);
  assert.ok(readFileSync(join(env.agSkills, 'plan-run', 'SKILL.md'), 'utf8').includes('给出风险'));

  // 描述变化：缓存敏感，有热缓存时排队；手动立即生成不判定
  writeLibrarySkill(env, 'plan-run', BASE.replace('按计划执行（通用）', '按计划执行（新描述）'));
  assert.equal(syncSkillLibrary({ ...o, mode: 'auto', cacheStateFn: WARM }).deferred, 1);
  const now = syncSkillLibrary({ ...o, mode: 'now', cacheStateFn: WARM });
  assert.equal(now.written, 1);
  assert.ok(readFileSync(join(env.agSkills, 'plan-run', 'SKILL.md'), 'utf8').includes('新描述'));
});

test('不覆盖用户自管的同名技能与被手动改过的生成副本；强制覆盖先备份；技能移出技能库后只删天工生成的文件', () => {
  const env = setupEnv('tg-skill-conflict-');
  const o = { ...env.opts, configRoot: env.configRoot };
  mkdirSync(join(env.agSkills, 'user-own'), { recursive: true });
  writeFileSync(join(env.agSkills, 'user-own', 'SKILL.md'), '---\nname: user-own\ndescription: 用户自管\n---\n正文\n');
  writeLibrarySkill(env, 'user-own', '---\nname: user-own\ndescription: 天工版\n---\n天工正文\n');
  writeLibrarySkill(env, 'managed', '---\nname: managed\ndescription: 天工生成\n---\n正文\n');
  const r1 = syncSkillLibrary({ ...o, mode: 'now' });
  assert.equal(r1.hosts.antigravity.conflicts[0].kind, 'user_managed');
  assert.ok(readFileSync(join(env.agSkills, 'user-own', 'SKILL.md'), 'utf8').includes('用户自管'), '同名用户技能不被覆盖');
  const status = getSkillLibraryStatus(o);
  assert.equal(status.skills.find((s) => s.name === 'user-own').hostStates.antigravity.state, 'conflict_user_managed');

  // 生成副本被手动改过：不覆盖
  writeFileSync(join(env.agSkills, 'managed', 'SKILL.md'), '---\nname: managed\ndescription: 天工生成\n---\n用户改过\n');
  writeLibrarySkill(env, 'managed', '---\nname: managed\ndescription: 天工生成\n---\n新正文\n');
  const r2 = syncSkillLibrary({ ...o, mode: 'now' });
  assert.ok(r2.hosts.antigravity.conflicts.some((c) => c.name === 'managed' && c.kind === 'modified'));
  assert.ok(readFileSync(join(env.agSkills, 'managed', 'SKILL.md'), 'utf8').includes('用户改过'));

  // 强制覆盖：先备份到天工目录 backups/
  const r3 = syncSkillLibrary({ ...o, mode: 'now', force: ['managed', 'user-own'] });
  assert.equal(r3.hosts.antigravity.backups.length, 2);
  assert.ok(r3.hosts.antigravity.backups.every((b) => existsSync(join(b.path, 'SKILL.md'))));
  assert.ok(readFileSync(join(env.agSkills, 'managed', 'SKILL.md'), 'utf8').includes('新正文'));

  // 移出技能库：只删天工生成的文件，用户放进去的文件保留
  writeFileSync(join(env.agSkills, 'managed', 'user-note.txt'), '用户自己的文件\n');
  rmSync(join(getSkillLibraryDir(o), 'managed'), { recursive: true, force: true });
  const r4 = syncSkillLibrary({ ...o, mode: 'now' });
  assert.equal(r4.hosts.antigravity.released.some((x) => x.name === 'managed' && x.reason === 'modified'), true, '目录里多了用户文件：交还给用户，不删除');
  assert.ok(existsSync(join(env.agSkills, 'managed', 'user-note.txt')));

  // 未被改动的生成副本：技能移出技能库后删除
  writeLibrarySkill(env, 'temp-skill', '---\nname: temp-skill\ndescription: 临时\n---\n正文\n');
  syncSkillLibrary({ ...o, mode: 'now' });
  assert.ok(existsSync(join(env.agSkills, 'temp-skill', 'SKILL.md')));
  rmSync(join(getSkillLibraryDir(o), 'temp-skill'), { recursive: true, force: true });
  const r5 = syncSkillLibrary({ ...o, mode: 'auto', cacheStateFn: WARM });
  assert.equal(r5.deferred, 1, '删除技能同样改变技能列表，有热缓存时排队');
  syncSkillLibrary({ ...o, mode: 'auto', cacheStateFn: COLD });
  assert.equal(existsSync(join(env.agSkills, 'temp-skill')), false);
});

test('SB-07 草案入库与旧版归位拒绝联接目标，保留技能、旧草案与已有宿主副本', () => {
  const env = setupEnv();
  const o = { ...env.opts, configRoot: env.configRoot, mode: 'now' };
  const dir = writeLibrarySkill(env, 'demo', BASE);
  assert.equal(syncSkillLibrary(o).written, 1);
  const outside = join(env.base, 'outside');
  const draftsDir = join(env.dataDir, 'evolution-drafts');
  mkdirSync(outside);
  mkdirSync(draftsDir);
  writeFileSync(join(outside, 'SKILL.md'), '用户正文');
  writeFileSync(join(draftsDir, 'global-demo.md'), '旧草案');
  rmSync(dir, { recursive: true });
  symlinkSync(outside, dir, 'junction');
  const install = installSkillFromDraft({ name: 'demo', content: '新草案' }, o);
  const move = migrateLegacySkillDrafts({ ...o, draftsDir });
  const sync = syncSkillLibrary(o);
  assert.deepEqual([install.ok, move.failed, sync.removed], [false, 1, 0]);
  assert.equal(readFileSync(join(outside, 'SKILL.md'), 'utf8'), '用户正文');
  assert.equal(readFileSync(join(draftsDir, 'global-demo.md'), 'utf8'), '旧草案');
  assert.ok(existsSync(join(env.agSkills, 'demo', 'SKILL.md')));
  assert.ok(lstatSync(dir).isSymbolicLink());
});

test('SB-07 技能库根目录是联接时不收归、不生成、不往外部目录写入', () => {
  const env = setupEnv();
  const o = { ...env.opts, configRoot: env.configRoot, mode: 'now' };
  const root = getSkillLibraryDir(o);
  const outside = join(env.base, 'outside');
  mkdirSync(dirname(root), { recursive: true });
  mkdirSync(outside);
  symlinkSync(outside, root, 'junction');
  mkdirSync(join(env.agSkills, 'demo'), { recursive: true });
  writeFileSync(join(env.agSkills, 'demo', 'SKILL.md'), BASE);
  assert.equal(adoptHostSkill({ name: 'demo', hosts: ['antigravity'] }, o).ok, false);
  assert.equal(installSkillFromDraft({ name: 'test', content: '新草案' }, o).ok, false);
  assert.equal(syncSkillLibrary(o).ok, false);
  assert.deepEqual(readdirSync(outside), []);
});

test('SB-08 强制覆盖写到第二个文件或换入目录失败，原件与清单不变，备份可取，重试成功', () => {
  for (const failAt of ['write', 'rename']) {
    const env = setupEnv();
    const o = { ...env.opts, configRoot: env.configRoot, mode: 'now', force: ['demo'] };
    const dir = join(env.agSkills, 'demo');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), '用户正文');
    writeFileSync(join(dir, 'notes.md'), '用户笔记');
    writeLibrarySkill(env, 'demo', BASE, { files: { 'scripts/run.ps1': 'Write-Host demo' } });
    const spy = spyFsPaths([env.agSkills], { throwFor(fn, path) {
      const p = String(path).replace(/\\/g, '/');
      const hit = failAt === 'write' ? fn === 'writeFileSync' && p.includes('/scripts/run.ps1')
        : fn === 'renameSync' && /\/\.tg-new-[^/]+$/.test(p);
      return hit ? Object.assign(new Error('目录被占用'), { code: 'EBUSY' }) : null;
    } });
    let result;
    try { result = syncSkillLibrary(o); } finally { spy.restore(); }
    const host = result.hosts.antigravity;
    assert.equal(host.conflicts[0]?.kind, 'write_failed');
    assert.deepEqual(readdirSync(env.agSkills), ['demo']);
    assert.deepEqual(readdirSync(dir).sort(), ['SKILL.md', 'notes.md']);
    assert.equal(readFileSync(join(dir, 'SKILL.md'), 'utf8'), '用户正文');
    assert.equal(readFileSync(join(host.backups[0].path, 'notes.md'), 'utf8'), '用户笔记');
    assert.equal(readSkillManifest(o).hosts.antigravity.skills.demo, undefined);
    assert.equal(syncSkillLibrary(o).written, 1);
    assert.equal(readFileSync(join(dir, 'scripts', 'run.ps1'), 'utf8'), 'Write-Host demo');
  }
});

for (const changed of ['source', 'target']) {
  test('技能目录短暂占用后保留并发改动 ' + changed, () => {
    const env = setupEnv();
    const opts = { ...env.opts, configRoot: env.configRoot, mode: 'now' };
    const target = join(env.agSkills, 'demo');
    writeLibrarySkill(env, 'demo', BASE);
    let dir;
    let attempts = 0;
    const spy = spyFsPaths([env.base], { throwFor(fn, path) {
      if (fn !== 'renameSync' || !/\/\.tg-new-[^/]+$/.test(String(path).replace(/\\/g, '/'))) return null;
      if (++attempts !== 1) return null;
      dir = changed === 'source' ? String(path) : target;
      if (changed === 'target') mkdirSync(dir);
      writeFileSync(join(dir, 'SKILL.md'), '并发编辑');
      return Object.assign(new Error('短暂占用'), { code: 'EACCES' });
    } });
    let result;
    try { result = syncSkillLibrary(opts); } finally { spy.restore(); }
    assert.equal(attempts, 1);
    assert.equal(result.written, 0);
    assert.equal(readFileSync(join(dir, 'SKILL.md'), 'utf8'), '并发编辑');
    assert.equal(readSkillManifest(opts).hosts.antigravity.skills.demo, undefined);
  });
}

for (const step of ['adopt', 'install', 'save']) {
  test('技能目录改名遇到短暂占用，复核后自动重试 ' + step, () => {
    const env = setupEnv();
    const opts = { ...env.opts, configRoot: env.configRoot, mode: 'now' };
    const target = join(env.agSkills, 'demo');
    const library = join(getSkillLibraryDir(opts), 'demo');
    if (step === 'adopt') {
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, 'SKILL.md'), BASE);
    } else {
      writeLibrarySkill(env, 'demo', BASE);
      if (step === 'save') {
        assert.equal(syncSkillLibrary(opts).written, 1);
        writeLibrarySkill(env, 'demo', BASE + '\n新增说明\n');
      }
    }
    let blocked = false;
    const spy = spyFsPaths([env.base], { throwFor(fn, path) {
      if (blocked || fn !== 'renameSync') return null;
      const from = String(path).replace(/\\/g, '/');
      const hit = step === 'adopt' ? /\/\.adopt-[^/]+$/.test(from) :
        step === 'install' ? /\/\.tg-new-[^/]+$/.test(from) : from === target.replace(/\\/g, '/');
      if (!hit) return null;
      blocked = true;
      return Object.assign(new Error('短暂占用'), { code: 'EPERM' });
    } });
    let result;
    try {
      result = step === 'adopt' ? adoptHostSkill({ name: 'demo', hosts: ['antigravity'] }, opts) : syncSkillLibrary(opts);
    } finally { spy.restore(); }
    assert.equal(blocked, true);
    if (step === 'adopt') assert.equal(result.ok, true);
    else assert.equal(result.written, 1);
    assert.equal(readFileSync(join(library, 'SKILL.md'), 'utf8'), step === 'save' ? BASE + '\n新增说明\n' : BASE);
    assert.ok(existsSync(join(target, 'SKILL.md')));
  });
}

test('SB-08 生成清单写入失败，新增、更新、移除与强制覆盖一并恢复，重试不误判为手改', () => {
  const env = setupEnv();
  const o = { ...env.opts, configRoot: env.configRoot, mode: 'now', force: ['forced'] };
  for (const name of ['updated', 'removed', 'forced']) writeLibrarySkill(env, name, BASE);
  assert.equal(syncSkillLibrary(o).written, 3);
  writeFileSync(join(env.agSkills, 'forced', 'SKILL.md'), '手动改过');
  const before = snapshotTree(env.agSkills);
  const manifest = getSkillManifestPath(o);
  const record = readFileSync(manifest);
  writeLibrarySkill(env, 'created', BASE);
  writeLibrarySkill(env, 'updated', BASE + '\n新增说明\n');
  rmSync(join(getSkillLibraryDir(o), 'removed'), { recursive: true });
  const spy = spyFsPaths([dirname(manifest)], { throwFor(fn, path) {
    if (fn === 'writeFileSync' && String(path).includes('skills.json.') && String(path).endsWith('.tmp')) {
      return Object.assign(new Error('写入失败'), { code: 'EIO' });
    }
  } });
  let res;
  try { res = syncSkillLibrary(o); } finally { spy.restore(); }
  assert.equal(res.ok, false);
  assert.deepEqual(snapshotTree(env.agSkills), before);
  assert.deepEqual(readFileSync(manifest), record);
  assert.equal(res.hosts.antigravity.backups.length, 1);
  assert.equal(syncSkillLibrary(o).written, 3);
});

test('Claude 宿主：默认关闭、没有 Claude 配置目录时不可开启且不创建目录；开启后生成到 Claude 技能目录，宿主覆盖层生效', () => {
  const env = setupEnv('tg-skill-claude-');
  const o = { ...env.opts, configRoot: env.configRoot };
  writeLibrarySkill(env, 'plan-run', BASE, { overlays: { claude: '## 派工\n\n用 start_session 派子会话。\n' } });
  syncSkillLibrary({ ...o, mode: 'now' });
  assert.equal(existsSync(env.claudeConfigDir), false, '没有 Claude 配置目录时不创建');
  assert.equal(setSkillHostEnabled('claude', true, o).code, 'HOST_UNAVAILABLE');
  const st0 = getSkillLibraryStatus(o);
  assert.equal(st0.hosts.find((h) => h.id === 'claude').available, false);
  assert.equal(st0.hosts.find((h) => h.id === 'claude').probed, false, '未开启且从未生成过：不探测');
  assert.equal(st0.skills[0].hostStates.claude.state, 'disabled');
  const scanned0 = getSkillLibraryStatus({ ...o, scanHosts: ['claude'] });
  assert.equal(scanned0.hosts.find((h) => h.id === 'claude').reason, 'no_config_dir', '显式扫描时才探测');
  assert.equal(scanned0.skills[0].hostStates.claude.state, 'unavailable');
  assert.equal(existsSync(env.claudeConfigDir), false);

  mkdirSync(env.claudeConfigDir, { recursive: true });
  assert.equal(setSkillHostEnabled('claude', true, o).ok, true);
  const r = syncSkillLibrary({ ...o, mode: 'now' });
  assert.equal(r.hosts.claude.written.length, 1);
  const claudeText = readFileSync(join(env.claudeSkills, 'plan-run', 'SKILL.md'), 'utf8');
  assert.ok(claudeText.includes('用 start_session 派子会话。'));
  assert.ok(!readFileSync(join(env.agSkills, 'plan-run', 'SKILL.md'), 'utf8').includes('start_session'));
  const preview = previewSkillForHost({ name: 'plan-run', host: 'claude' }, o);
  assert.equal(preview.equal, true);

  // 关闭 Claude 生成：天工生成的副本按自动时机删除
  setSkillHostEnabled('claude', false, o);
  syncSkillLibrary({ ...o, mode: 'auto', cacheStateFn: COLD });
  assert.equal(existsSync(join(env.claudeSkills, 'plan-run')), false);
});

test('Claude 未开启且从未生成过：技能库状态（含面板 RPC 与命令行）对 Claude 目录零访问、不列候选；显式扫描后才列出可收归的 Claude 技能', async () => {
  const env = setupEnv('tg-skill-claude-quiet-');
  const o = { ...env.opts, configRoot: env.configRoot };
  mkdirSync(join(env.claudeSkills, 'user-claude-skill'), { recursive: true });
  writeFileSync(join(env.claudeSkills, 'user-claude-skill', 'SKILL.md'), '---\nname: user-claude-skill\ndescription: 用户自管的 Claude 技能\n---\n正文\n');
  writeLibrarySkill(env, 'plan-run', BASE);
  const supervisor = createServerSupervisor({ dataDir: env.dataDir });
  const bridge = createCdpBridge({ dataDir: env.dataDir, appDataDir: env.appDataDir, claudeConfigDir: env.claudeConfigDir, supervisor, portFile: join(env.base, 'missing-port') });
  const { runEvolutionCli } = await import('../src/cli/evolution-cli.mjs');
  const spy = spyFsPaths([env.claudeConfigDir]);
  let st;
  let rpc;
  let cli = '';
  try {
    st = getSkillLibraryStatus(o);
    rpc = await bridge.dispatchRpc('skills.getStatus', {});
    await runEvolutionCli(['skills-status', '--data-dir', env.dataDir, '--config-root', env.configRoot, '--claude-config-dir', env.claudeConfigDir, '--json'], { stdout: (t) => { cli += t; }, cacheStateFn: COLD });
    syncSkillLibrary({ ...o, mode: 'auto', cacheStateFn: COLD });
  } finally {
    spy.restore();
    await bridge.stop();
    await supervisor.stopAll();
  }
  assert.deepEqual(spy.calls, [], `Claude 未开启时不得访问 Claude 目录：${JSON.stringify(spy.calls)}`);
  for (const status of [st, rpc, JSON.parse(cli)]) {
    const claude = status.hosts.find((h) => h.id === 'claude');
    assert.equal(claude.enabled, false);
    assert.equal(claude.probed, false, '未探测');
    assert.equal(status.adoptable.length, 0, '不列 Claude 候选');
    assert.equal(status.skills[0].hostStates.claude.state, 'disabled');
  }

  // 显式扫描 Claude 技能（收归前的单独操作）：才探测并列出可收归的技能
  const scanned = getSkillLibraryStatus({ ...o, scanHosts: ['claude'] });
  assert.equal(scanned.hosts.find((h) => h.id === 'claude').available, true);
  assert.deepEqual(scanned.adoptable.map((a) => [a.name, a.hosts]), [['user-claude-skill', ['claude']]]);
  const scannedRpc = await (async () => {
    const sup = createServerSupervisor({ dataDir: env.dataDir });
    const br = createCdpBridge({ dataDir: env.dataDir, appDataDir: env.appDataDir, claudeConfigDir: env.claudeConfigDir, supervisor: sup, portFile: join(env.base, 'missing-port') });
    try {
      return await br.dispatchRpc('skills.getStatus', { scanHosts: ['claude'] });
    } finally {
      await br.stop();
      await sup.stopAll();
    }
  })();
  assert.deepEqual(scannedRpc.adoptable.map((a) => a.name), ['user-claude-skill']);
});

// =============================================================================
// 3. 收归、草案入库与旧草案迁移
// =============================================================================

test('收归：合并两个宿主版本为通用流程加覆盖层，逐个宿主渲染与原文等价；原副本先备份，之后由天工生成', () => {
  const env = setupEnv('tg-skill-adopt-');
  mkdirSync(env.claudeConfigDir, { recursive: true });
  const o = { ...env.opts, configRoot: env.configRoot };
  const agText = BASE.replace('用子会话派工。', '用 invoke_subagent / swarm 派工。').replace('description: 按计划执行（通用）', 'description: 按计划执行（AG）');
  const claudeText = BASE.replace('用子会话派工。', '用 start_session 派子会话。');
  mkdirSync(join(env.agSkills, 'plan-run', 'refs'), { recursive: true });
  writeFileSync(join(env.agSkills, 'plan-run', 'SKILL.md'), agText);
  writeFileSync(join(env.agSkills, 'plan-run', 'refs', 'a.md'), '参考\n');
  mkdirSync(join(env.claudeSkills, 'plan-run', 'refs'), { recursive: true });
  writeFileSync(join(env.claudeSkills, 'plan-run', 'SKILL.md'), claudeText.replace(/\n/g, '\r\n'));
  writeFileSync(join(env.claudeSkills, 'plan-run', 'refs', 'a.md'), '参考\n');

  const st0 = getSkillLibraryStatus(o);
  assert.deepEqual(st0.adoptable.map((a) => [a.name, a.hosts.sort()]), [['plan-run', ['antigravity']]], 'Claude 未开启时不扫描它的技能');
  const scanned = getSkillLibraryStatus({ ...o, scanHosts: ['claude'] });
  assert.deepEqual(scanned.adoptable.map((a) => [a.name, a.hosts.sort()]), [['plan-run', ['antigravity', 'claude']]]);

  const res = adoptHostSkill({ name: 'plan-run', hosts: ['claude', 'antigravity'], primaryHost: 'claude' }, o);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.overlays, ['antigravity']);
  assert.deepEqual(res.enabledHosts, ['claude'], '收归后来源宿主的技能生成随之开启');
  assert.equal(res.backups.length, 2);
  const lib = join(getSkillLibraryDir(o), 'plan-run');
  assert.equal(canonicalSkillText(readFileSync(join(lib, 'SKILL.md'), 'utf8')), canonicalSkillText(claudeText));
  assert.ok(existsSync(join(lib, 'hosts', 'antigravity.md')));
  assert.ok(existsSync(join(lib, 'refs', 'a.md')));

  const sync = syncSkillLibrary({ ...o, mode: 'auto', cacheStateFn: WARM });
  assert.equal(sync.deferred, 0, '收归后名称与描述不变，统一换行风格不改变技能列表');
  assert.equal(canonicalSkillText(readFileSync(join(env.agSkills, 'plan-run', 'SKILL.md'), 'utf8')), canonicalSkillText(agText));
  assert.equal(canonicalSkillText(readFileSync(join(env.claudeSkills, 'plan-run', 'SKILL.md'), 'utf8')), canonicalSkillText(claudeText));
  const st1 = getSkillLibraryStatus(o);
  assert.equal(st1.adoptable.length, 0);
  assert.equal(st1.skills[0].hostStates.antigravity.state, 'generated');
  assert.equal(st1.skills[0].hostStates.claude.state, 'generated');

  // 附带文件不一致时不收归
  mkdirSync(join(env.agSkills, 'other', 'x'), { recursive: true });
  writeFileSync(join(env.agSkills, 'other', 'SKILL.md'), '---\nname: other\n---\n正文\n');
  writeFileSync(join(env.agSkills, 'other', 'x', 'f.txt'), 'AG\n');
  mkdirSync(join(env.claudeSkills, 'other', 'x'), { recursive: true });
  writeFileSync(join(env.claudeSkills, 'other', 'SKILL.md'), '---\nname: other\n---\n正文\n');
  writeFileSync(join(env.claudeSkills, 'other', 'x', 'f.txt'), 'Claude\n');
  assert.equal(adoptHostSkill({ name: 'other', hosts: ['antigravity', 'claude'] }, o).code, 'FILES_DIFFER');
  assert.equal(existsSync(join(getSkillLibraryDir(o), 'other')), false);
});

test('技能草案入库：缺 YAML 头时补上、名称与目录一致；同名已存在先备份；旧插件私有草案迁进技能库并移入备份', () => {
  const env = setupEnv('tg-skill-draft-');
  const o = { ...env.opts, configRoot: env.configRoot };
  const r1 = installSkillFromDraft({ name: 'db-check', content: '# 数据库检查\n\n步骤正文\n', description: '数据库迁移前检查' }, o);
  assert.equal(r1.ok, true);
  const text = readFileSync(r1.filePath, 'utf8');
  assert.match(text, /^---\nname: db-check\ndescription: "数据库迁移前检查"\n---\n/);
  const r2 = installSkillFromDraft({ name: 'db-check', content: '---\nname: wrong\ndescription: 新版\n---\n新正文\n' }, o);
  assert.equal(r2.replaced, true);
  assert.ok(existsSync(join(r2.backup, 'SKILL.md')));
  assert.match(readFileSync(r2.filePath, 'utf8'), /^---\nname: db-check\n/);
  assert.equal(installSkillFromDraft({ name: 'db-check', content: '---\nname: db-check\ndescription: 新版\n---\n新正文\n' }, o).unchanged, true);

  const drafts = join(env.dataDir, 'evolution-drafts');
  mkdirSync(drafts, { recursive: true });
  writeFileSync(join(drafts, '0123456789abcdef-lint-fix.md'), '---\nname: lint-fix\ndescription: 修 lint\n---\n正文\n');
  writeFileSync(join(drafts, 'global-release-check.md'), '# 发版检查\n\n正文\n');
  const mig = migrateLegacySkillDrafts({ ...o, draftsDir: drafts });
  assert.equal(mig.migrated, 2);
  assert.equal(existsSync(drafts), false, '旧草案目录移出插件数据目录');
  assert.ok(existsSync(join(mig.backup, 'global-release-check.md')));
  assert.ok(existsSync(join(getSkillLibraryDir(o), 'lint-fix', 'SKILL.md')));
  assert.ok(existsSync(join(getSkillLibraryDir(o), 'release-check', 'SKILL.md')));
  assert.equal(readSkillManifest(o).library['lint-fix'].workspaceHash, '0123456789abcdef');
});

// =============================================================================
// 4. 常驻规则接入
// =============================================================================

test('常驻规则接入：确认后在 AG 用户级规则末尾追加一行引用（global.md 不存在时创建）；按文件内容识别已接入；撤销只删这一行', () => {
  const env = setupEnv('tg-rules-');
  const o = { ...env.opts };
  const rulesPath = join(env.configRoot, 'AGENTS.md');
  writeFileSync(rulesPath, '@[全局约定](./notes/x.md)\r\n\r\n# 我的规则\r\n\r\n- 全程中文');
  const st0 = getResidentRuleStatus(o);
  assert.equal(st0.connected, false);
  assert.equal(st0.rulesFilePath, rulesPath);

  // 有热缓存：排队，不写
  const queued = requestResidentRuleChange('connect', { ...o, cacheStateFn: WARM });
  assert.equal(queued.queued, true);
  assert.equal(readFileSync(rulesPath, 'utf8').includes('天工常驻规则'), false);
  assert.equal(getResidentRuleStatus(o).pending.action, 'connect');
  assert.equal(processPendingResidentRuleChange({ ...o, cacheStateFn: WARM }).processed, false);
  const applied = processPendingResidentRuleChange({ ...o, cacheStateFn: COLD });
  assert.equal(applied.processed, true);
  const text = readFileSync(rulesPath, 'utf8');
  assert.ok(text.startsWith('@[全局约定](./notes/x.md)\r\n\r\n# 我的规则\r\n\r\n- 全程中文\r\n@[天工常驻规则]('), '只在末尾追加，沿用原换行风格');
  assert.ok(existsSync(st0.globalPath), 'global.md 不存在时创建');
  const st1 = getResidentRuleStatus(o);
  assert.equal(st1.connected, true);
  assert.equal(st1.pending, null);
  // 已常驻判定能展开这条引用
  const corpus = collectResidentCorpus({ appDataDir: env.appDataDir, workspaceRoots: [] });
  assert.ok(corpus.paths.has(residentPathKey(st0.globalPath)));

  // 撤销：只删这一行
  const off = requestResidentRuleChange('disconnect', { ...o, mode: 'now' });
  assert.equal(off.applied, true);
  assert.equal(readFileSync(rulesPath, 'utf8'), '@[全局约定](./notes/x.md)\r\n\r\n# 我的规则\r\n\r\n- 全程中文', '接入时补的结尾换行撤销时一并去掉，与原文件一致');

  // 手工加的引用（绝对路径、file:// 写法）也识别为已接入；夹在文字里的引用不删
  const abs = st0.globalPath.replace(/\\/g, '/');
  writeFileSync(rulesPath, `# 规则\n参见 @[天工](${abs}) 的经验\n`);
  assert.equal(getResidentRuleStatus(o).connected, true);
  assert.equal(getResidentRuleStatus(o).inlineOnly, true);
  assert.equal(requestResidentRuleChange('disconnect', { ...o, mode: 'now' }).result.code, 'INLINE_REFERENCE');
  assert.equal(findResidentRuleReferences(`@[x](file:///${abs.replace(/^\//, '')})\n`, { rulesFilePath: rulesPath, globalPath: st0.globalPath }).referenced, true);
  assert.equal(requestResidentRuleChange('connect', { ...o, mode: 'now' }).result.alreadyConnected, true, '已接入时不重复追加');

  // 规则文件不存在时：接入会创建它
  rmSync(rulesPath);
  requestResidentRuleChange('connect', { ...o, mode: 'now' });
  assert.match(readFileSync(rulesPath, 'utf8'), /^@\[天工常驻规则\]\(.+global\.md\)\n$/);
  requestResidentRuleChange('disconnect', { ...o, cacheStateFn: WARM });
  assert.equal(cancelPendingResidentRuleChange(o).cancelled, true);
  assert.equal(getResidentRuleStatus(o).connected, true);
});

// =============================================================================
// 5. 没有热缓存判定
// =============================================================================

test('没有热缓存判定：没有会话库为冷；有运行中的会话或最近活动在过期线内为热；过期线取冷启动熔断设置', () => {
  const base = makeTempDir('tg-cache-');
  assert.equal(evaluateHostCacheState({ appDataDir: base }).cold, true);
  writeFileSync(join(base, 'conversation_summaries.db'), '');
  const now = 10_000_000_000;
  assert.equal(evaluateHostCacheState({ appDataDir: base, now, hasRunningFn: () => true, readSummariesFn: () => [] }).reason, 'running');
  const warm = evaluateHostCacheState({ appDataDir: base, now, hasRunningFn: () => false, readSummariesFn: () => [{ lastModifiedMs: now - 30 * 60_000 }] });
  assert.equal(warm.cold, false);
  assert.equal(warm.reason, 'warm');
  assert.equal(warm.coolAt, now + 30 * 60_000);
  assert.equal(evaluateHostCacheState({ appDataDir: base, now, hasRunningFn: () => false, readSummariesFn: () => [{ lastModifiedMs: now - 61 * 60_000 }] }).cold, true);
  assert.equal(evaluateHostCacheState({ appDataDir: base, now, expiryMinutes: 120, hasRunningFn: () => false, readSummariesFn: () => [{ lastModifiedMs: now - 61 * 60_000 }] }).cold, false);
  assert.equal(evaluateHostCacheState({ appDataDir: base, now, hasRunningFn: () => { throw new Error('x'); } }).reason, 'read_failed');
  assert.equal(resolveCacheExpiryMinutes({ modules: { quotaGuard: { cacheProtection: { coldStartIdleMinutes: 30 } } } }), 30);
  assert.equal(resolveCacheExpiryMinutes(null), 60);
});

test('没有热缓存判定：会话库读不到（打不开、表结构对不上、最后活动时间读不出）时按有热缓存处理，不因「没有运行中的会话」判成冷', () => {
  const base = makeTempDir('tg-cache-unreadable-');
  const dbPath = join(base, 'conversation_summaries.db');
  const now = 10_000_000_000;
  // 会话库打不开、而「是否有运行中会话」恰好返回 false
  writeFileSync(dbPath, 'not a sqlite database at all, just bytes');
  const garbage = evaluateHostCacheState({ appDataDir: base, now, hasRunningFn: () => false });
  assert.equal(garbage.cold, false, '会话库打不开时不判成没有热缓存');
  assert.equal(garbage.reason, 'read_failed');

  // 表结构对不上（宿主升级后没有最后修改时间列），用真实的判定函数
  rmSync(dbPath);
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, killed INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT '', not_fully_idle INTEGER NOT NULL DEFAULT 0);
    INSERT INTO conversation_summaries (conversation_id) VALUES ('conv-1');`);
  db.close();
  const noTime = evaluateHostCacheState({ appDataDir: base, now });
  assert.equal(noTime.cold, false, '有会话但读不出最后活动时间时不判成冷');
  assert.equal(noTime.reason, 'read_failed');

  // 会话库正常、确实没有会话：没有热缓存
  const db2 = new DatabaseSync(dbPath);
  db2.exec('DELETE FROM conversation_summaries;');
  db2.close();
  const empty = evaluateHostCacheState({ appDataDir: base, now });
  assert.equal(empty.cold, true);
  assert.equal(empty.reason, '');
});

test('生成清单被篡改时：技能名或文件相对路径越出宿主目录的条目不予采信，删除与覆盖都不越界', () => {
  const env = setupEnv('tg-skill-manifest-');
  const o = { ...env.opts, configRoot: env.configRoot };
  const sha = (t) => createHash('sha256').update(Buffer.from(t)).digest('hex');
  // 宿主技能目录之外的用户文件
  const victimDir = join(env.configRoot, 'victim');
  mkdirSync(victimDir, { recursive: true });
  writeFileSync(join(victimDir, 'important.txt'), 'keep');
  const victimFile = join(env.configRoot, 'victim2.txt');
  writeFileSync(victimFile, 'keep too');

  // 技能名越界：清单里 '../victim' 的文件哈希与目标目录完全一致，看起来像「未被改动的生成副本」
  mkdirSync(env.agSkills, { recursive: true });
  mkdirSync(dirname(getSkillManifestPath(o)), { recursive: true });
  writeFileSync(getSkillManifestPath(o), JSON.stringify({
    version: 1,
    hosts: { antigravity: { root: env.agSkills, skills: { '../victim': { files: { 'important.txt': sha('keep') }, listingKey: '', generatedAt: 1 } } } },
    library: {},
    pending: {}
  }));
  const r1 = syncSkillLibrary({ ...o, mode: 'now' });
  assert.equal(r1.ok, true);
  assert.ok(existsSync(join(victimDir, 'important.txt')), '技能名越界的条目不删除宿主目录之外的文件');
  assert.equal(r1.manifestDropped, 1, '不予采信的条目计数');
  assert.equal(Object.keys(readSkillManifest(o).hosts.antigravity?.skills || {}).includes('../victim'), false, '写回清单时去掉越界条目');

  // 文件相对路径越界：正常生成后篡改清单，再「备份后覆盖」
  writeLibrarySkill(env, 'plan-run', BASE);
  syncSkillLibrary({ ...o, mode: 'now' });
  const manifest = JSON.parse(readFileSync(getSkillManifestPath(o), 'utf8'));
  manifest.hosts.antigravity.skills['plan-run'].files['../../victim2.txt'] = sha('keep too');
  writeFileSync(getSkillManifestPath(o), JSON.stringify(manifest));
  const r2 = syncSkillLibrary({ ...o, mode: 'now', force: ['plan-run'] });
  assert.equal(r2.ok, true);
  assert.ok(existsSync(victimFile), '文件相对路径越界时不删除宿主目录之外的文件');
  assert.ok(existsSync(join(env.agSkills, 'plan-run', 'SKILL.md')), '技能照常生成');
  const st = getSkillLibraryStatus(o);
  assert.equal(st.skills.find((s) => s.name === 'plan-run').hostStates.antigravity.state, 'generated');
});

function snapshotTree(dir) {
  const out = {};
  const walk = (cur, rel) => {
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(join(cur, ent.name), r);
      else out[r] = readFileSync(join(cur, ent.name), 'utf8');
    }
  };
  walk(dir, '');
  return out;
}

test('W1R2-13 宿主里的技能目录被换成指向宿主目录之外的目录联接：移出技能库、覆盖更新、备份后覆盖都按用户自管处理，不写、不删、不读其中的文件', () => {
  const env = setupEnv('tg-skill-junction-');
  const o = { ...env.opts, configRoot: env.configRoot };
  const names = ['to-remove', 'to-update', 'to-force'];
  for (const n of names) writeLibrarySkill(env, n, `---\nname: ${n}\ndescription: ${n} 描述\n---\n正文\n`, { files: { 'scripts/run.txt': `${n} 脚本\n` } });
  assert.equal(syncSkillLibrary({ ...o, mode: 'now' }).written, 3);
  // 把生成副本原样搬到宿主目录之外，宿主里换成指向它的目录联接（内容与清单哈希完全一致的最坏情况）
  const outside = join(env.base, 'user-dotfiles');
  mkdirSync(outside, { recursive: true });
  for (const n of names) {
    cpSync(join(env.agSkills, n), join(outside, n), { recursive: true });
    rmSync(join(env.agSkills, n), { recursive: true, force: true });
    symlinkSync(join(outside, n), join(env.agSkills, n), 'junction');
  }
  // 宿主里另有一个从没生成过的目录联接（收归、预览也不跟随读取）
  mkdirSync(join(outside, 'user-linked'), { recursive: true });
  writeFileSync(join(outside, 'user-linked', 'SKILL.md'), '---\nname: user-linked\ndescription: 用户的\n---\n用户正文\n');
  symlinkSync(join(outside, 'user-linked'), join(env.agSkills, 'user-linked'), 'junction');
  const before = snapshotTree(outside);
  const linkPaths = [...names, 'user-linked'].map((n) => join(env.agSkills, n));
  const childAccess = (calls) => calls.filter((c) => linkPaths.some((p) => c.path.replace(/\\/g, '/').toLowerCase().startsWith(`${p.replace(/\\/g, '/').toLowerCase()}/`)));
  const nonLstatOnLink = (calls) => calls.filter((c) => c.fn !== 'lstatSync' && linkPaths.some((p) => c.path.replace(/\\/g, '/').toLowerCase() === p.replace(/\\/g, '/').toLowerCase()));

  // 1. 移出技能库；2. 覆盖更新（技能库正文与附带文件都变了）
  rmSync(join(getSkillLibraryDir(o), 'to-remove'), { recursive: true, force: true });
  writeLibrarySkill(env, 'to-update', '---\nname: to-update\ndescription: to-update 描述\n---\n新正文\n', { files: { 'scripts/run.txt': '新脚本\n' } });
  const spy1 = spyFsPaths(linkPaths);
  let r1;
  try {
    r1 = syncSkillLibrary({ ...o, mode: 'now' });
  } finally {
    spy1.restore();
  }
  const h1 = r1.hosts.antigravity;
  assert.equal(h1.removed.includes('to-remove'), false, '移出技能库时不删联接');
  assert.ok(h1.released.some((x) => x.name === 'to-remove' && x.reason === 'linked'), '交还给用户自管');
  assert.ok(h1.conflicts.some((c) => c.name === 'to-update' && c.kind === 'linked'), '覆盖更新：按用户自管记冲突');
  assert.equal(h1.written.length, 0, '不往联接里写');
  assert.deepEqual(childAccess(spy1.calls), [], '不读、不写、不删联接里的文件');
  assert.deepEqual(nonLstatOnLink(spy1.calls), [], '对联接本身只做 lstat');

  // 3. 备份后覆盖：强制覆盖也不动联接，不做备份
  writeLibrarySkill(env, 'to-force', '---\nname: to-force\ndescription: to-force 描述\n---\n新正文\n');
  const spy2 = spyFsPaths(linkPaths);
  let r2;
  try {
    r2 = syncSkillLibrary({ ...o, mode: 'now', force: ['to-force', 'to-update'] });
  } finally {
    spy2.restore();
  }
  const h2 = r2.hosts.antigravity;
  assert.ok(h2.conflicts.some((c) => c.name === 'to-force' && c.kind === 'linked'));
  assert.ok(h2.conflicts.some((c) => c.name === 'to-update' && c.kind === 'linked'));
  assert.equal(h2.backups.length, 0, '不备份、不覆盖');
  assert.equal(h2.written.length, 0);
  assert.deepEqual(childAccess(spy2.calls), []);
  assert.deepEqual(nonLstatOnLink(spy2.calls), []);

  // 联接目标里的文件原样保留，联接本身也都还在
  assert.deepEqual(snapshotTree(outside), before, '宿主目录之外的文件一个不少、内容不变');
  for (const p of linkPaths) assert.equal(lstatSync(p).isSymbolicLink(), true, `${p} 仍是联接`);

  // 状态：按用户自管显示，不列待删除项、不列可收归项；收归与预览不跟随读取
  const spy3 = spyFsPaths(linkPaths);
  let st;
  let adopt;
  let preview;
  try {
    st = getSkillLibraryStatus(o);
    adopt = adoptHostSkill({ name: 'user-linked', hosts: ['antigravity'] }, o);
    preview = previewSkillForHost({ name: 'to-update', host: 'antigravity' }, o);
  } finally {
    spy3.restore();
  }
  assert.equal(st.skills.find((s) => s.name === 'to-update').hostStates.antigravity.state, 'conflict_linked');
  assert.equal(st.skills.find((s) => s.name === 'to-force').hostStates.antigravity.state, 'conflict_linked');
  assert.equal(st.pendingRemovals.length, 0);
  assert.equal(st.adoptable.some((a) => a.name === 'user-linked'), false);
  assert.equal(adopt.ok, false);
  assert.equal(adopt.code, 'LINKED_SKILL_DIR');
  assert.equal(preview.hostText, null);
  assert.equal(preview.userManaged, 'link');
  assert.deepEqual(childAccess(spy3.calls), []);
  assert.equal(existsSync(join(getSkillLibraryDir(o), 'user-linked')), false, '不收归');
  assert.deepEqual(snapshotTree(outside), before);
});

// =============================================================================
// 6. 面板 RPC 与草案批准后生成
// =============================================================================

test('面板 RPC：立即生成与规则接入需确认；技能草案批准后进技能库并按自动时机生成到 AG', async () => {
  const env = setupEnv('tg-skill-rpc-');
  const supervisor = createServerSupervisor({ dataDir: env.dataDir });
  const bridge = createCdpBridge({
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    claudeConfigDir: env.claudeConfigDir,
    supervisor,
    portFile: join(env.base, 'missing-port')
  });
  try {
    writeLibrarySkill(env, 'plan-run', BASE);
    const need = await bridge.dispatchRpc('skills.generateNow', {});
    assert.equal(need.requiresConfirmation, true);
    assert.match(need.note, /重建一次提示缓存/);
    const gen = await bridge.dispatchRpc('skills.generateNow', { confirm: true });
    assert.equal(gen.sync.written, 1);
    assert.ok(existsSync(join(env.agSkills, 'plan-run', 'SKILL.md')));
    const st = await bridge.dispatchRpc('skills.getStatus', {});
    assert.equal(st.skills[0].hostStates.antigravity.state, 'generated');
    await assert.rejects(() => bridge.dispatchRpc('skills.setHostEnabled', { host: 'claude', enabled: true }), (e) => e.code === 'HOST_UNAVAILABLE');

    const rulesNeed = await bridge.dispatchRpc('rules.connect', {});
    assert.equal(rulesNeed.requiresConfirmation, true);
    assert.ok(rulesNeed.line.includes('global.md'));
    const conn = await bridge.dispatchRpc('rules.connect', { confirm: true, mode: 'now' });
    assert.equal(conn.status.connected, true);

    const proposal = createInboxProposal({
      targetKind: 'skill_draft',
      title: '发版前检查',
      rationale: '多步流程',
      draftPayload: { name: 'release-check', content: '---\nname: release-check\ndescription: 发版前检查\n---\n步骤\n' }
    }, { dataDir: env.dataDir });
    const decided = await bridge.dispatchRpc('evolution.decideProposal', { proposalId: proposal.id, action: 'approve_private' });
    assert.equal(decided.ok, true);
    assert.equal(decided.skillName, 'release-check');
    assert.ok(existsSync(join(getSkillLibraryDir({ dataDir: env.dataDir }), 'release-check', 'SKILL.md')));
    assert.equal(decided.skillSync.written + decided.skillSync.deferred, 1, '按自动时机生成或排队');
  } finally {
    await bridge.stop();
    await supervisor.stopAll();
  }
  assert.equal(readdirSync(env.base).includes('claude-config'), false, '全程不创建 Claude 配置目录');
});

test('CLI：skills-status / skills-sync / skills-host / rules-connect / rules-disconnect', async () => {
  const env = setupEnv('tg-skill-cli-');
  const { runEvolutionCli } = await import('../src/cli/evolution-cli.mjs');
  writeLibrarySkill(env, 'plan-run', BASE);
  const run = async (args) => {
    let out = '';
    const code = await runEvolutionCli([...args, '--data-dir', env.dataDir, '--config-root', env.configRoot, '--claude-config-dir', env.claudeConfigDir, '--json'], {
      stdout: (t) => { out += t; },
      cacheStateFn: COLD
    });
    return { code, json: JSON.parse(out) };
  };
  const st = await run(['skills-status']);
  assert.equal(st.code, 0);
  assert.equal(st.json.skills[0].hostStates.antigravity.state, 'not_generated');
  const sync = await run(['skills-sync']);
  assert.equal(sync.json.written, 1);
  assert.ok(existsSync(join(env.agSkills, 'plan-run', 'SKILL.md')));
  assert.equal((await run(['skills-host', '--host', 'claude', '--enable'])).code, 1, '没有 Claude 配置目录时不能开启');
  assert.equal((await run(['rules-connect'])).code, 1, '未加 --yes 不写');
  const conn = await run(['rules-connect', '--yes', '--now']);
  assert.equal(conn.json.status.connected, true);
  const off = await run(['rules-disconnect', '--yes', '--now']);
  assert.equal(off.json.status.connected, false);
  assert.equal(existsSync(env.claudeConfigDir), false);
});
