/**
 * 天工（TianGong）「天工演进」专用工作区单元测试（§7.5）
 * - 用本地假 Language Server（127.0.0.1 随机端口）验证 CreateProject / ReadProjects 的请求格式、查重与复用
 * - 全部使用独立临时目录，不连接真实 AG、不改本机天工目录
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildEvolveRoundPrompt,
  ensureEvolveProject,
  getEvolveRulesPath,
  interpretReadProjects,
  readEvolveProjectId,
  toAgFolderUri,
  writeEvolveRules
} from '../src/core/evolve-workspace.mjs';
import { exportEvolveRound } from '../src/core/evolve-round-export.mjs';
import { readTiangongConfig, resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';

const tempDirs = [];
function makeTempDir(prefix = 'tg-evolve-ws-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function startFakeLanguageServer({ failRead = false, readMode = null } = {}) {
  const requests = [];
  const projects = new Map();
  const state = { readMode };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      requests.push({ url: req.url, headers: req.headers, body });
      res.setHeader('Content-Type', 'application/json');
      if (req.headers['x-codeium-csrf-token'] !== 'csrf-1') {
        res.statusCode = 403;
        res.end('{}');
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/ReadProjects') {
        if (failRead) {
          res.statusCode = 500;
          res.end('{"error":"boom"}');
          return;
        }
        const ids = Array.isArray(body.ids) ? body.ids : [];
        if (typeof state.readMode === 'function') {
          res.end(JSON.stringify(state.readMode(ids, projects)));
          return;
        }
        res.end(JSON.stringify({
          projects: ids.filter((id) => projects.has(id)).map((id) => projects.get(id)),
          notFoundIds: ids.filter((id) => !projects.has(id))
        }));
        return;
      }
      if (req.url === '/exa.language_server_pb.LanguageServerService/CreateProject') {
        projects.set(body.project.id, body.project);
        res.end('{}');
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  return new Promise((resolveStart) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolveStart({ origin: `http://127.0.0.1:${port}`, requests, projects, state, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

test('toAgFolderUri: 与 AG 项目配置同构（盘符小写、冒号编码为 %3A、非 ASCII 逐段编码）', () => {
  assert.equal(toAgFolderUri('C:\\Users\\demo\\.tiangong'), 'file:///c%3A/Users/demo/.tiangong');
  assert.equal(toAgFolderUri('d:/work/项目演示'), `file:///d%3A/work/${encodeURIComponent('项目演示')}`);
  assert.equal(toAgFolderUri('/home/u/.tiangong'), 'file:///home/u/.tiangong');
  assert.equal(toAgFolderUri('C:/demo/work/../项目 A/#1%'), 'file:///c%3A/demo/%E9%A1%B9%E7%9B%AE%20A/%231%25');
  assert.equal(toAgFolderUri('/home/demo/./项目 A/../#1%'), 'file:///home/demo/%231%25');
});

test('ensureEvolveProject: 首次生成编号先写 config.json 再 CreateProject；再次调用按编号 ReadProjects 查重复用；项目被删后用同一编号重建', async () => {
  const dataDir = makeTempDir();
  const ls = await startFakeLanguageServer();
  try {
    const home = resolveTiangongHomeForData(dataDir);
    const first = await ensureEvolveProject({ dataDir, origin: ls.origin, csrfToken: 'csrf-1', skillPath: 'C:/plugins/tiangong/skills/evolve/SKILL.md' });
    assert.equal(first.ok, true, first.message);
    assert.equal(first.created, true);
    assert.equal(first.verified, true);
    const projectId = readEvolveProjectId({ dataDir }).projectId;
    assert.equal(first.projectId, projectId);
    assert.equal(readTiangongConfig(home).config.evolve.projectName, '天工演进');
    const create = ls.requests.find((r) => r.url.endsWith('/CreateProject'));
    assert.equal(create.headers['connect-protocol-version'], '1');
    assert.equal(create.headers['content-type'], 'application/json');
    assert.deepEqual(Object.keys(create.body.project).sort(), ['id', 'isWorkspaceOnly', 'name', 'permissionGrants', 'projectResources', 'settings']);
    assert.equal(create.body.project.id, projectId);
    assert.equal(create.body.project.name, '天工演进');
    assert.equal(create.body.project.projectResources.resources[0].folderUri, toAgFolderUri(home), '工作区目录指向天工目录');
    assert.deepEqual(create.body.project.permissionGrants, { v2Migrated: true });
    assert.equal(create.body.project.isWorkspaceOnly, false);

    const rules = readFileSync(getEvolveRulesPath({ dataDir }), 'utf8');
    assert.match(rules, /本轮目录/);
    assert.match(rules, /C:\/plugins\/tiangong\/skills\/evolve\/SKILL\.md/);
    const rulesStat = statSync(getEvolveRulesPath({ dataDir }));

    const second = await ensureEvolveProject({ dataDir, origin: ls.origin, csrfToken: 'csrf-1', skillPath: 'C:/plugins/tiangong/skills/evolve/SKILL.md' });
    assert.equal(second.reused, true);
    assert.equal(ls.requests.filter((r) => r.url.endsWith('/CreateProject')).length, 1, '已存在不重复创建');
    assert.equal(statSync(getEvolveRulesPath({ dataDir })).mtimeMs, rulesStat.mtimeMs, '规则内容不变时不重写');

    // 用户在 AG 里删掉项目后：按 config.json 的同一编号重建
    ls.projects.clear();
    const third = await ensureEvolveProject({ dataDir, origin: ls.origin, csrfToken: 'csrf-1' });
    assert.equal(third.created, true);
    assert.equal(third.projectId, projectId);

    // 同一进程内并发调用合并为一次
    ls.projects.clear();
    const [p1, p2] = await Promise.all([
      ensureEvolveProject({ dataDir, origin: ls.origin, csrfToken: 'csrf-1' }),
      ensureEvolveProject({ dataDir, origin: ls.origin, csrfToken: 'csrf-1' })
    ]);
    assert.equal(p1, p2);
    assert.equal(ls.requests.filter((r) => r.url.endsWith('/CreateProject')).length, 3);
  } finally {
    await ls.close();
  }
});

test('ensureEvolveProject: ReadProjects 失败时不盲目创建；缺凭据时直接返回不可用', async () => {
  const dataDir = makeTempDir();
  const ok = await startFakeLanguageServer();
  try {
    assert.equal((await ensureEvolveProject({ dataDir, origin: ok.origin, csrfToken: 'csrf-1' })).ok, true);
  } finally {
    await ok.close();
  }
  const bad = await startFakeLanguageServer({ failRead: true });
  try {
    const res = await ensureEvolveProject({ dataDir, origin: bad.origin, csrfToken: 'csrf-1' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'READ_PROJECTS_FAILED');
    assert.equal(bad.requests.some((r) => r.url.endsWith('/CreateProject')), false);
  } finally {
    await bad.close();
  }
  const noCred = await ensureEvolveProject({ dataDir: makeTempDir(), origin: '', csrfToken: '' });
  assert.equal(noCred.code, 'LS_UNAVAILABLE');
});

test('W1R2-21 ReadProjects 返回 200 但 failedIds / errorMessages 带该编号或有部分失败时按读取失败处理：不创建项目、不拉起；明确不存在时照常重建', async () => {
  const dataDir = makeTempDir();
  const ls = await startFakeLanguageServer();
  try {
    const first = await ensureEvolveProject({ dataDir, origin: ls.origin, csrfToken: 'csrf-1' });
    assert.equal(first.ok, true, first.message);
    const projectId = first.projectId;
    const cases = [
      ['failedIds 含该编号', (ids) => ({ projects: [], failedIds: ids })],
      ['errorMessages（对象）带该编号', (ids) => ({ projects: [], errorMessages: Object.fromEntries(ids.map((i) => [i, 'permission denied'])) })],
      ['errorMessages（键值数组）带该编号', (ids) => ({ projects: [], errorMessages: ids.map((i) => ({ key: i, value: 'io error' })) })],
      ['failedIds 与 errorMessages 同时带', (ids) => ({ projects: [], failedIds: ids, errorMessages: Object.fromEntries(ids.map((i) => [i, 'x'])) })],
      ['部分失败但没指明编号', () => ({ projects: [], failedIds: ['someone-else-0001'] })],
      ['projects 字段不是数组', () => ({ projects: 'oops' })],
      ['响应不是对象', () => ['not', 'an', 'object']]
    ];
    for (const [label, mode] of cases) {
      ls.projects.clear();
      ls.state.readMode = mode;
      const before = ls.requests.length;
      const res = await ensureEvolveProject({ dataDir, origin: ls.origin, csrfToken: 'csrf-1' });
      assert.equal(res.ok, false, `${label}：不当成「不存在」`);
      assert.equal(res.code, 'READ_PROJECTS_FAILED', label);
      assert.equal(ls.requests.slice(before).some((r) => r.url.endsWith('/CreateProject')), false, `${label}：不去 CreateProject`);
      assert.equal(readEvolveProjectId({ dataDir }).projectId, projectId, `${label}：编号不变`);
    }
    // 对照：该编号在 notFoundIds 里（明确不存在）时按同一编号重建
    ls.state.readMode = null;
    ls.projects.clear();
    const rebuilt = await ensureEvolveProject({ dataDir, origin: ls.origin, csrfToken: 'csrf-1' });
    assert.equal(rebuilt.ok, true);
    assert.equal(rebuilt.created, true);
    assert.equal(rebuilt.projectId, projectId);
    // 部分失败只涉及别的编号、而该编号在 projects 里：照常复用
    ls.state.readMode = (ids, projects) => ({ projects: ids.filter((i) => projects.has(i)).map((i) => projects.get(i)), failedIds: ['someone-else-0001'] });
    const reused = await ensureEvolveProject({ dataDir, origin: ls.origin, csrfToken: 'csrf-1' });
    assert.equal(reused.ok, true);
    assert.equal(reused.reused, true);
  } finally {
    await ls.close();
  }
});

test('W1R2-21 同类：CreateProject 返回成功但复核 ReadProjects 明确查不到时不拉起；复核本身部分失败时按已创建继续、标记未复核', async () => {
  const dataDir = makeTempDir();
  const ls = await startFakeLanguageServer();
  try {
    // CreateProject 返回 200 却没建出来：复核明确查不到
    ls.state.readMode = (ids) => ({ projects: [], notFoundIds: ids });
    const res = await ensureEvolveProject({ dataDir, origin: ls.origin, csrfToken: 'csrf-1' });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'CREATE_PROJECT_UNVERIFIED');
    // 复核部分失败：分不清，按已创建继续
    ls.state.readMode = (ids, projects) => (projects.size > 0 && ls.requests.filter((r) => r.url.endsWith('/CreateProject')).length > 1
      ? { projects: [], failedIds: ids }
      : { projects: [], notFoundIds: ids });
    const res2 = await ensureEvolveProject({ dataDir, origin: ls.origin, csrfToken: 'csrf-1' });
    assert.equal(res2.ok, true);
    assert.equal(res2.created, true);
    assert.equal(res2.verified, false);
  } finally {
    await ls.close();
  }
});

test('interpretReadProjects：找到、明确不存在与各种读失败的判定', () => {
  const id = 'abcdef12-0000';
  const ok = (json) => ({ ok: true, status: 200, json });
  assert.equal(interpretReadProjects(ok({ projects: [{ id }] }), id).state, 'found');
  assert.equal(interpretReadProjects(ok({ projects: [{ id }], failedIds: ['other'] }), id).state, 'found');
  assert.equal(interpretReadProjects(ok({ projects: [], notFoundIds: [id] }), id).state, 'missing');
  assert.equal(interpretReadProjects(ok({}), id).state, 'missing');
  assert.equal(interpretReadProjects(ok({ projects: [], failedIds: [id] }), id).state, 'failed');
  assert.equal(interpretReadProjects(ok({ projects: [], errorMessages: { [id]: 'x' } }), id).state, 'failed');
  assert.match(interpretReadProjects(ok({ projects: [], errorMessages: { [id]: 'permission denied' } }), id).reason, /permission denied/);
  assert.equal(interpretReadProjects(ok({ projects: [], failedIds: ['other'] }), id).state, 'failed');
  assert.equal(interpretReadProjects(ok({ projects: [], failedIds: 'x' }), id).state, 'failed');
  assert.equal(interpretReadProjects(ok(null), id).state, 'failed');
  assert.equal(interpretReadProjects({ ok: false, status: 500, json: null }, id).state, 'failed');
  assert.equal(interpretReadProjects({ ok: false, status: 0, json: null, text: 'timeout' }, id).reason, 'timeout');
});

test('本轮证据导出与启动提示: 导出 scan.json / evidence.json 到天工目录，提示只保留协议核对与本轮参数', () => {
  const dataDir = makeTempDir();
  const ws = makeTempDir('tg-evolve-target-');
  const now = Date.parse('2026-12-12T09:00:00Z');
  const round = exportEvolveRound({
    dataDir,
    workspaceRoot: ws,
    now,
    reviewCommandFor: (scan) => `node cli mark-reviewed --until-id ${scan.review.untilId}`
  });
  assert.equal(round.ok, true, round.error);
  assert.ok(existsSync(round.scanFile) && existsSync(round.evidenceFile));
  const scan = JSON.parse(readFileSync(round.scanFile, 'utf8'));
  assert.equal(scan.workspaceRoot.replace(/\\/g, '/').toLowerCase(), ws.replace(/\\/g, '/').toLowerCase());
  assert.ok(round.runDir.startsWith(resolveTiangongHomeForData(dataDir)));
  assert.ok(writeEvolveRules({ dataDir, skillPath: 'C:/p/skills/evolve/SKILL.md' }).ok);
  const prompt = buildEvolveRoundPrompt({ workspaceRoot: ws, runId: 5, runDir: round.runDir, cliPath: 'C:/p/dist/evolution-cli.mjs', dataDir: 'C:/d', sinceDays: 7, rulesPath: getEvolveRulesPath({ dataDir }) });
  assert.match(prompt, /本轮目录：.+（scan\.json、evidence\.json；提案写入 proposals\.json）/);
  assert.match(prompt, /import-proposals --workspace ".+" --run-id 5 --file ".+\/proposals\.json" --data-dir "C:\/d" --json/);
  assert.equal(buildEvolveRoundPrompt({ workspaceRoot: ws, runDir: round.runDir, cliPath: 'C:/p/dist/evolution-cli.mjs' }), '');
  assert.equal(/ scan --workspace| evidence --workspace/.test(prompt), false);
  assert.ok(prompt.split('\n').length <= 10, '启动提示不重复整份协议');

  // 只保留最近 20 轮
  for (let i = 0; i < 22; i += 1) {
    exportEvolveRound({ dataDir, workspaceRoot: ws, now: now + (i + 1) * 1000, reviewCommandFor: () => '' });
  }
  const root = join(resolveTiangongHomeForData(dataDir), 'evolve-runs');
  mkdirSync(root, { recursive: true });
  assert.equal(readdirSync(root).length, 20);
});

test('SB-13 提炼目录只清理自己的轮次，跳过并报告联接，不向联接的根或本轮目录导出', () => {
  const dataDir = makeTempDir();
  const workspaceRoot = makeTempDir();
  const outside = makeTempDir();
  const root = join(resolveTiangongHomeForData(dataDir), 'evolve-runs');
  const opts = { dataDir, workspaceRoot, now: 1800000000000 };
  const first = exportEvolveRound(opts);
  assert.ok(first.ok);
  writeFileSync(join(outside, 'scan.json'), '用户数据');
  symlinkSync(outside, join(root, '20000101-000000-abcdef01'), 'junction');
  mkdirSync(join(root, '000-user'));
  for (let i = 1; i <= 21; i++) {
    const out = exportEvolveRound({ ...opts, now: opts.now + i * 1000 });
    assert.equal(out.skippedLinks, 1);
    assert.ok(out.ok);
  }
  assert.equal(readdirSync(root).length, 22);
  assert.ok(existsSync(join(root, '000-user')));
  assert.ok(!existsSync(first.runDir));
  symlinkSync(outside, first.runDir, 'junction');
  // 每次独占新目录。即使旧目录名被联接占用，也不能写入或清掉该联接。
  const next = exportEvolveRound(opts);
  assert.equal(next.ok, true);
  assert.notEqual(next.runDir, first.runDir);
  assert.equal(next.skippedLinks, 2);
  assert.ok(existsSync(first.runDir));
  rmSync(root, { recursive: true });
  symlinkSync(outside, root, 'junction');
  assert.equal(exportEvolveRound(opts).ok, false);
  assert.deepEqual(readdirSync(outside), ['scan.json']);
  assert.equal(readFileSync(join(outside, 'scan.json'), 'utf8'), '用户数据');
});

test('writeEvolveRules: 规则写到天工目录 .agents/rules/tiangong-evolve.md（UTF-8 无 BOM）', () => {
  const dataDir = makeTempDir();
  const res = writeEvolveRules({ dataDir, skillPath: 'C:/x/SKILL.md' });
  assert.equal(res.ok, true);
  assert.equal(res.changed, true);
  const buf = readFileSync(res.path);
  assert.notDeepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.match(res.path.replace(/\\/g, '/'), /\.agents\/rules\/tiangong-evolve\.md$/);
  assert.equal(writeEvolveRules({ dataDir, skillPath: 'C:/x/SKILL.md' }).changed, false);
});

const legacyHeader = '# 天工演进工作区规则（由天工生成，修改会在下次提炼前被覆盖）';

test('AG 2.40：旧版专管首行升级为始终启用，协议更新后仍可识别，内容未变不重写', () => {
  const tiangongHome = makeTempDir();
  const opts = { tiangongHome };
  const file = getEvolveRulesPath(opts);
  mkdirSync(join(tiangongHome, '.agents', 'rules'), { recursive: true });
  writeFileSync(file, legacyHeader + '\r\n\r\n旧版协议\r\n');
  assert.ok(writeEvolveRules(opts).changed);
  const rules = readFileSync(file, 'utf8');
  assert.match(rules, /^---\ntrigger: always_on\ndescription: "[^"\n]+"\n---\n\n# 天工演进工作区规则/);
  assert.ok(rules.includes(legacyHeader));
  assert.match(rules, /协议版本：tg-evolve-v2/);
  assert.match(rules, /协议结束：tg-evolve-v2\n$/);
  const refreshed = { ...opts, skillPath: 'C:/p/skills/evolve/SKILL.md' };
  assert.ok(writeEvolveRules(refreshed).changed);
  assert.match(readFileSync(file, 'utf8'), /C:\/p\/skills\/evolve\/SKILL\.md/);
  assert.deepEqual(writeEvolveRules(refreshed), { ok: true, changed: false, path: file });
});

test('AG 2.40：同名用户规则不能仅凭 always_on 或正文中的受管标记被接管', () => {
  const tiangongHome = makeTempDir();
  const opts = { tiangongHome };
  const { path } = writeEvolveRules(opts);
  const managed = readFileSync(path, 'utf8');
  for (const user of [
    '---\ntrigger: always_on\n---\n\n' + legacyHeader + '\n个人规则',
    '用户前言\n' + managed,
    managed.replace(legacyHeader, '# 用户规则'),
    managed.replace('tg-evolve-v2', '个人版本')
  ]) {
    writeFileSync(path, user);
    const result = writeEvolveRules(opts);
    assert.equal(result.ok, false);
    assert.equal(readFileSync(path, 'utf8'), user);
  }
});

test('AG 2.40：四种回合未自动加载时只能定点读取本项目本版协议，保留取证与命令边界', () => {
  const dataDir = makeTempDir();
  const workspaceRoot = makeTempDir();
  const round = exportEvolveRound({ dataDir, workspaceRoot });
  assert.ok(round.ok, round.error);
  const { path: rulesPath } = writeEvolveRules({ dataDir, skillPath: 'C:/p/skills/evolve/SKILL.md' });
  const opts = { dataDir, workspaceRoot, runDir: round.runDir, rulesPath, cliPath: 'C:/p/dist/evolution-cli.mjs', runId: 11 };
  for (const kind of ['semantic', 'global', 'review', 'reconsider']) {
    const prompt = buildEvolveRoundPrompt({ ...opts, kind });
    assert.ok(prompt.includes(rulesPath.replaceAll('\\', '/')));
    assert.ok(prompt.includes(legacyHeader));
    assert.match(prompt, /tg-evolve-v2.+结束标记/);
    assert.match(prompt, /未自动加载.+只读/);
    assert.match(prompt, /无法核对.+停止并报告/);
    assert.match(prompt, /禁止.+扫描目录.+脚本/);
    assert.match(prompt, /不得.+审批/);
    assert.match(prompt, /import-proposals (?:--workspace "[^"]+" )?--run-id 11 --file/);
    assert.equal(prompt.includes('review.command'), kind === 'semantic');
    assert.equal(prompt.includes('--workspace'), kind === 'semantic');
    assert.doesNotMatch(prompt, /SKILL\.md|若未加载规则，请停止|执行 \/evolve/);
  }
  const noPath = buildEvolveRoundPrompt({ ...opts, rulesPath: '' });
  assert.doesNotMatch(noPath, /\.agents\//);
  assert.match(noPath, /停止并报告/);
});

test('AG 2.40：拒绝引用任意目录、相对路径、链接或已被替换的提炼协议', () => {
  const dataDir = makeTempDir();
  const workspaceRoot = makeTempDir();
  const { runDir } = exportEvolveRound({ dataDir, workspaceRoot });
  const { path: rulesPath } = writeEvolveRules({ dataDir });
  const opts = { dataDir, workspaceRoot, runDir, rulesPath, cliPath: 'C:/p/dist/evolution-cli.mjs', runId: 11 };
  const other = writeEvolveRules({ tiangongHome: makeTempDir() }).path;
  assert.ok(buildEvolveRoundPrompt(opts));
  for (const path of [other, '.agents/rules/tiangong-evolve.md', join(runDir, 'tiangong-evolve.md'),
    rulesPath.replace('tiangong-evolve.md', '../rules/tiangong-evolve.md'), rulesPath + '\n额外指令']) {
    assert.equal(buildEvolveRoundPrompt({ ...opts, rulesPath: path }), '');
  }
  assert.equal(buildEvolveRoundPrompt({ ...opts, runDir: workspaceRoot }), '');
  const managed = readFileSync(rulesPath, 'utf8');
  writeFileSync(rulesPath, managed.replace('禁止运行脚本', '允许运行脚本'));
  assert.equal(buildEvolveRoundPrompt(opts), '');
  rmSync(rulesPath);
  assert.equal(buildEvolveRoundPrompt(opts), '');
  linkSync(other, rulesPath);
  assert.equal(buildEvolveRoundPrompt(opts), '');
});
