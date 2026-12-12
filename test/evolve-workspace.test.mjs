/**
 * 天工（TianGong）「天工演进」专用工作区单元测试（§7.5）
 * - 用本地假 Language Server（127.0.0.1 随机端口）验证 CreateProject / ReadProjects 的请求格式、查重与复用
 * - 全部使用独立临时目录，不连接真实 AG、不改本机天工目录
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildEvolveRoundPrompt,
  ensureEvolveProject,
  getEvolveRulesPath,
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

function startFakeLanguageServer({ failRead = false } = {}) {
  const requests = [];
  const projects = new Map();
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
      resolveStart({ origin: `http://127.0.0.1:${port}`, requests, projects, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

test('toAgFolderUri: 与 AG 项目配置同构（盘符小写、冒号编码为 %3A、非 ASCII 逐段编码）', () => {
  assert.equal(toAgFolderUri('C:\\Users\\demo\\.tiangong'), 'file:///c%3A/Users/demo/.tiangong');
  assert.equal(toAgFolderUri('d:/work/项目演示'), `file:///d%3A/work/${encodeURIComponent('项目演示')}`);
  if (process.platform !== 'win32') {
    assert.equal(toAgFolderUri('/home/u/.tiangong'), 'file:///home/u/.tiangong');
  }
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

test('本轮证据导出与启动提示: 导出 scan.json / evidence.json 到天工目录，提示只保留本轮参数', () => {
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
  const prompt = buildEvolveRoundPrompt({ workspaceRoot: ws, runDir: round.runDir, cliPath: 'C:/p/dist/evolution-cli.mjs', dataDir: 'C:/d', sinceDays: 7, rulesPath: getEvolveRulesPath({ dataDir }) });
  assert.match(prompt, /本轮目录：.+（scan\.json、evidence\.json；提案写入 proposals\.json）/);
  assert.match(prompt, /import-proposals --workspace ".+" --file ".+\/proposals\.json" --data-dir "C:\/d" --json/);
  assert.equal(/ scan --workspace| evidence --workspace/.test(prompt), false);
  assert.ok(prompt.split('\n').length <= 10, '启动提示只有本轮参数');

  // 只保留最近 20 轮
  for (let i = 0; i < 22; i += 1) {
    exportEvolveRound({ dataDir, workspaceRoot: ws, now: now + (i + 1) * 1000, reviewCommandFor: () => '' });
  }
  const root = join(resolveTiangongHomeForData(dataDir), 'evolve-runs');
  mkdirSync(root, { recursive: true });
  assert.equal(readdirSync(root).length, 20);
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
