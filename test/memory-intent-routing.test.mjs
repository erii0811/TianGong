/**
 * 天工（TianGong）兜底补记的去向判定（§2.5，W1R2-37）回归夹具
 * - 夹具第一组取自验收 w1r1-21 的全部反例（合成路径，不含任何真实会话或本机路径），判定逐条固定
 * - 第二组覆盖外部项目记忆目录（按 Claude 适配器的编码目录名匹配）与已知工作区：与本工作区关联的算工作区内；
 *   写进另一个已知工作区去向待定（仍按全局提出、标注候选工作区，不自动改投）；同一哈希的已知工作区（worktree）算工作区内
 * - 经兜底补记入库的一条走真实收件箱
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { listInboxProposals } from '../src/core/evolution-store.mjs';
import { createFallbackMemoryProposals } from '../src/core/friction-collector.mjs';
import { buildIntentProposal, classifyIntentWrites, locateIntentWrites } from '../src/core/memory-intent.mjs';

const tempDirs = [];
test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const WS = 'D:/demo-repo/app';
const WS_HASH = '0123456789abcdef';
const HOME = 'C:/Users/demo';
const OTHER = 'D:/another-repo';
const OTHER_HASH = 'fedcba9876543210';
const THIRD = 'D:/third-repo';
const THIRD_HASH = '00112233445566ff';
const PAGE = '记一下，这个接口的分页参数从 1 开始';
const PORT = '记一下，测试服务器的端口是 8443';
const RELEASE = '记一下，这个项目的发布脚本要先跑冒烟测试';

// 第一组：验收 w1r1-21 的反例（expect：落点 | 去向 | 记忆类型 | 路由）
const ACCEPTANCE_CASES = [
  { id: 'inside_abs', quote: PAGE, writes: [`${WS}/docs/api.md`], expect: ['inside', 'memory_private', 'project', 'project_decision'] },
  { id: 'inside_rel', quote: PAGE, writes: ['docs/api.md'], expect: ['inside', 'memory_private', 'project', 'project_decision'] },
  { id: 'inside_case_slash', quote: PAGE, writes: ['d:\\DEMO-REPO\\App\\docs\\api.md'], expect: ['inside', 'memory_private', 'project', 'project_decision'] },
  { id: 'outside_fact', quote: PORT, writes: [`${HOME}/notes/my-env.md`], expect: ['outside', 'memory_global', 'reference', 'machine_fact'] },
  { id: 'outside_practice', quote: '记一下，以后提交前都先跑一遍格式化', writes: [`${HOME}/notes/habits.md`], expect: ['outside', 'memory_global', 'feedback', 'cross_project_preference'] },
  { id: 'outside_plain', quote: '记一下，我习惯用中文写提交信息', writes: [`${HOME}/notes/habits.md`], expect: ['outside', 'memory_global', 'user', 'cross_project_preference'] },
  { id: 'outside_sibling_prefix', quote: PAGE, writes: ['D:/demo-repo/app2/docs/api.md'], expect: ['outside', 'memory_global', 'user', 'cross_project_preference'] },
  { id: 'mixed_inside_outside', quote: PORT, writes: [`${HOME}/notes/my-env.md`, `${WS}/docs/env.md`], expect: ['inside', 'memory_private', 'project', 'project_decision'] },
  { id: 'no_writes_ws', quote: PAGE, writes: [], expect: ['unknown', 'memory_private', 'project', 'project_decision'] },
  { id: 'no_writes_no_ws', quote: PAGE, writes: [], wsHash: '', wsRoot: '', expect: ['unknown', 'memory_global', 'user', 'cross_project_preference'] },
  { id: 'only_brain', quote: PAGE, writes: [`${HOME}/.gemini/antigravity/brain/abcd/scratch/note.md`], expect: ['unknown', 'memory_private', 'project', 'project_decision'] },
  { id: 'only_temp', quote: PAGE, writes: [`${HOME}/AppData/Local/Temp/x/note.md`], expect: ['unknown', 'memory_private', 'project', 'project_decision'] },
  { id: 'only_tmp_unix', quote: PAGE, writes: ['/tmp/x/note.md'], expect: ['unknown', 'memory_private', 'project', 'project_decision'] },
  { id: 'temp_plus_outside', quote: PORT, writes: [`${HOME}/AppData/Local/Temp/x.md`, `${HOME}/notes/my-env.md`], expect: ['outside', 'memory_global', 'reference', 'machine_fact'] },
  { id: 'ws_root_unknown', quote: PORT, writes: [`${HOME}/notes/my-env.md`], wsRoot: '', expect: ['unknown', 'memory_private', 'project', 'project_decision'] },
  // W1R2-37：写进本工作区对应的 Claude 项目记忆目录，内容是本项目的做法 -> 项目记忆
  { id: 'claude_project_memory_dir', quote: RELEASE, writes: [`${HOME}/.claude/projects/D--demo-repo-app/memory/release.md`, `${HOME}/.claude/projects/D--demo-repo-app/memory/MEMORY.md`], expect: ['inside', 'memory_private', 'project', 'project_decision'] },
  // 写进另一个工作区，但采集器没有给出已知工作区：维持「工作区外」
  { id: 'other_workspace', quote: RELEASE, writes: [`${OTHER}/docs/release.md`], expect: ['outside', 'memory_global', 'user', 'cross_project_preference'] }
];

// 第二组：外部项目记忆目录与已知工作区（expect 同上，另断言待定标注、候选工作区与提案挂在哪个工作区）
const KNOWN = [{ workspaceRoot: OTHER, workspaceHash: OTHER_HASH }, { workspaceRoot: THIRD, workspaceHash: THIRD_HASH }];
const ROUTING_CASES = [
  { id: 'claude_dir_backslash_case', quote: RELEASE, writes: [`C:\\Users\\demo\\.claude\\projects\\d--DEMO-repo-app\\memory\\release.md`], expect: ['inside', 'memory_private', 'project', 'project_decision'] },
  { id: 'claude_dir_custom_config', quote: RELEASE, writes: ['E:/tools/claude-config/projects/D--demo-repo-app/memory/release.md'], expect: ['inside', 'memory_private', 'project', 'project_decision'] },
  { id: 'claude_dir_unknown_project', quote: RELEASE, writes: [`${HOME}/.claude/projects/D--unknown-repo/memory/release.md`], known: KNOWN, expect: ['outside', 'memory_global', 'user', 'cross_project_preference'] },
  { id: 'claude_projects_not_memory', quote: RELEASE, writes: [`${HOME}/.claude/projects/D--demo-repo-app/session.jsonl`], expect: ['outside', 'memory_global', 'user', 'cross_project_preference'] },
  {
    id: 'other_workspace_known', quote: RELEASE, writes: [`${OTHER}/docs/release.md`], known: KNOWN,
    expect: ['other_workspace', 'memory_global', 'user', 'cross_project_preference'], pending: [OTHER], attachedTo: OTHER_HASH
  },
  {
    id: 'other_workspace_claude_dir', quote: RELEASE, writes: [`${HOME}/.claude/projects/D--another-repo/memory/release.md`], known: KNOWN,
    expect: ['other_workspace', 'memory_global', 'user', 'cross_project_preference'], pending: [OTHER], attachedTo: OTHER_HASH
  },
  {
    id: 'two_other_workspaces', quote: RELEASE, writes: [`${OTHER}/docs/release.md`, `${THIRD}/docs/release.md`], known: KNOWN,
    expect: ['other_workspace', 'memory_global', 'user', 'cross_project_preference'], pending: [OTHER, THIRD], attachedTo: WS_HASH
  },
  {
    id: 'other_plus_outside', quote: PORT, writes: [`${OTHER}/docs/env.md`, `${HOME}/notes/my-env.md`], known: KNOWN,
    expect: ['other_workspace', 'memory_global', 'reference', 'machine_fact'], pending: [OTHER], attachedTo: WS_HASH
  },
  {
    id: 'nested_known_deepest', quote: RELEASE, writes: ['D:/mono/pkg-b/docs/release.md'],
    known: [{ workspaceRoot: 'D:/mono', workspaceHash: 'aaaaaaaaaaaaaaaa' }, { workspaceRoot: 'D:/mono/pkg-b', workspaceHash: 'bbbbbbbbbbbbbbbb' }],
    expect: ['other_workspace', 'memory_global', 'user', 'cross_project_preference'], pending: ['D:/mono/pkg-b'], attachedTo: 'bbbbbbbbbbbbbbbb'
  },
  // 家目录被当作工作区打开过：写进个人环境笔记仍按全局 reference 提出，只标注待定，不改投成那个「工作区」的项目记忆
  {
    id: 'home_as_known_workspace', quote: PORT, writes: [`${HOME}/notes/my-env.md`], known: [{ workspaceRoot: HOME, workspaceHash: 'cccccccccccccccc' }],
    expect: ['other_workspace', 'memory_global', 'reference', 'machine_fact'], pending: [HOME], attachedTo: 'cccccccccccccccc'
  },
  // 只给路径、没有哈希的已知工作区：标注待定，提案仍挂在本工作区
  { id: 'known_without_hash', quote: RELEASE, writes: [`${OTHER}/docs/release.md`], known: [OTHER], expect: ['other_workspace', 'memory_global', 'user', 'cross_project_preference'], pending: [OTHER], attachedTo: WS_HASH },
  // 已知工作区就是本工作区：不算另一个工作区
  { id: 'known_includes_current', quote: PORT, writes: [`${HOME}/notes/my-env.md`], known: [{ workspaceRoot: WS, workspaceHash: WS_HASH }], expect: ['outside', 'memory_global', 'reference', 'machine_fact'] },
  // worktree 会话（会话记录的是 worktree 路径）写进主仓库或主仓库的 Claude 项目记忆目录：哈希相同，算工作区内
  {
    id: 'worktree_writes_main_repo', quote: RELEASE, wsRoot: `${HOME}/.gemini/antigravity/worktrees/app/fork-1`, writes: [`${WS}/docs/release.md`],
    known: [{ workspaceRoot: WS, workspaceHash: WS_HASH }], expect: ['inside', 'memory_private', 'project', 'project_decision']
  },
  {
    id: 'worktree_writes_main_claude_dir', quote: RELEASE, wsRoot: `${HOME}/.gemini/antigravity/worktrees/app/fork-1`, writes: [`${HOME}/.claude/projects/D--demo-repo-app/memory/release.md`],
    known: [{ workspaceRoot: WS, workspaceHash: WS_HASH }], expect: ['inside', 'memory_private', 'project', 'project_decision']
  }
];

function check(c) {
  const wsHash = c.wsHash ?? WS_HASH;
  const wsRoot = c.wsRoot ?? WS;
  const opts = { workspaceHash: wsHash, knownWorkspaces: c.known || [] };
  const p = buildIntentProposal({ conversationId: `conv-${c.id}`, workspaceHash: wsHash, workspaceRoot: wsRoot, ts: 1, quote: c.quote, writes: c.writes, knownWorkspaces: c.known || [] });
  const actual = [classifyIntentWrites(c.writes, wsRoot, opts), p.targetKind, p.draftPayload.memoryType, p.evidence.route];
  assert.deepEqual(actual, c.expect, `${c.id}：${actual.join(' | ')}`);
  if (c.pending) {
    assert.equal(p.evidence.routePending, true, `${c.id} 标注去向待定`);
    assert.deepEqual(p.evidence.candidateWorkspaces.map((w) => w.workspaceRoot), c.pending, `${c.id} 候选工作区`);
    assert.equal(p.workspaceHash, c.attachedTo, `${c.id} 提案挂在的工作区`);
    assert.match(p.rationale, /去向待定/);
    if (c.attachedTo !== wsHash) assert.equal(p.evidence.sourceWorkspaceHash, wsHash, `${c.id} 记下会话所在的工作区`);
  } else {
    assert.equal(p.evidence.routePending, undefined, `${c.id} 不标注待定`);
    assert.equal(p.workspaceHash, wsHash, `${c.id} 提案挂在会话所在的工作区`);
  }
  return p;
}

test('W1R2-37 兜底补记去向：验收 w1r1-21 的全部反例逐条固定（写进本工作区对应的 Claude 项目记忆目录为项目记忆，其余维持原判）', () => {
  for (const c of ACCEPTANCE_CASES) check(c);
});

test('W1R2-37 兜底补记去向：外部项目记忆目录按 Claude 适配器的编码目录名匹配；写进另一个已知工作区标注待定、列出候选；同一哈希的已知工作区算工作区内', () => {
  for (const c of ROUTING_CASES) check(c);
  const detail = locateIntentWrites([`${OTHER}/docs/a.md`, `${THIRD}/b.md`, `${HOME}/notes/c.md`], WS, { workspaceHash: WS_HASH, knownWorkspaces: KNOWN });
  assert.deepEqual(detail, {
    at: 'other_workspace',
    otherWorkspaces: [{ workspaceRoot: OTHER, workspaceHash: OTHER_HASH }, { workspaceRoot: THIRD, workspaceHash: THIRD_HASH }],
    outsideCount: 1
  });
  // 有一处写在本工作区（含关联的 Claude 项目记忆目录）就是工作区内，不论其余写到哪里
  assert.equal(classifyIntentWrites([`${OTHER}/docs/a.md`, `${HOME}/.claude/projects/D--demo-repo-app/memory/a.md`], WS, { workspaceHash: WS_HASH, knownWorkspaces: KNOWN }), 'inside');
  // 不知道工作区根目录时维持原判，已知工作区也不参与
  assert.equal(classifyIntentWrites([`${OTHER}/docs/a.md`], '', { workspaceHash: WS_HASH, knownWorkspaces: KNOWN }), 'unknown');
});

test('W1R2-37 经兜底补记入库：写进本工作区对应的 Claude 项目记忆目录的「记一下」进收件箱为本工作区的项目记忆提案', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-intent-route-'));
  tempDirs.push(dataDir);
  const sig = {
    signalType: 'memory_intent',
    conversationId: 'conv-claude-dir',
    workspaceHash: WS_HASH,
    ts: 1765500000000,
    target: '记一下',
    payload: { quote: RELEASE, saved: false, writes: [`${HOME}/.claude/projects/D--demo-repo-app/memory/release.md`] }
  };
  const res = createFallbackMemoryProposals([sig], { dataDir, now: 1765500000000, resolveWorkspaceRoot: () => WS });
  assert.equal(res.created, 1);
  const [proposal] = listInboxProposals({ dataDir, status: 'pending' });
  assert.equal(proposal.targetKind, 'memory_private');
  assert.equal(proposal.workspaceHash, WS_HASH);
  assert.equal(proposal.evidence.writesAt, 'inside');
  assert.equal(proposal.draftPayload.memoryType, 'project');
});
