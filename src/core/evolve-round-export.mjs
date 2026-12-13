/**
 * 天工（TianGong）提炼本轮证据导出（方案 §7.5）
 * - Sidecar 在拉起「天工演进」提炼会话前，把目标工作区本轮的 scan 结果与各主题 evidence 导出到
 *   <天工目录>/evolve-runs/<时间>-<工作区哈希前 8 位>/（即「天工演进」项目自己的工作区内），提炼会话只读这个目录，
 *   不依赖读取其他工作区的权限设置
 * - 只保留最近 MAX_EVOLVE_RUN_DIRS 轮；UTF-8 无 BOM、原子写；落盘前整体脱敏；全链路 Fail-Open
 */

import { lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from './atomic-fs.mjs';
import { MAX_EVOLVE_RUN_DIRS } from './evolution-contract.mjs';
import { collectClusterEvidence, scanWorkspaceEvolution } from './evolution-scan.mjs';
import { getEvolveRunsRoot } from './evolve-workspace.mjs';
import { redactCredentialText, redactCredentialsDeep } from './privacy-redact.mjs';

const EVIDENCE_ITEMS_PER_CLUSTER = 4;
const MAX_EVIDENCE_CLUSTERS = 80;

function pad2(n) {
  return String(n).padStart(2, '0');
}

function runDirName(nowMs, wsHash) {
  const d = new Date(nowMs);
  const stamp = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  return `${stamp}-${String(wsHash || 'ws').slice(0, 8)}`;
}

function ensureRunDirectory(path) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && (!entry.isDirectory() || entry.isSymbolicLink())) throw new Error('提炼目录已被链接或其他文件占用，本轮不导出');
  if (!entry) mkdirSync(path, { recursive: true });
}

function pruneOldRuns(root, keep, current) {
  let skippedLinks = 0;
  try {
    const dirs = [];
    for (const e of readdirSync(root, { withFileTypes: true })) {
      if (e.isSymbolicLink()) skippedLinks++;
      else if (e.isDirectory() && /^\d{8}-\d{6}-(?:[a-f0-9]{8}|ws)$/i.test(e.name)) {
        const full = join(root, e.name);
        if (full !== current) dirs.push(full);
      }
    }
    for (const stale of dirs.sort().reverse().slice(Math.max(0, keep - 1))) {
      if (lstatSync(stale).isDirectory()) rmSync(stale, { recursive: true, force: true });
    }
  } catch {
    // 清理失败不影响本轮
  }
  return skippedLinks;
}

/**
 * 导出一轮提炼证据：返回 { ok, runDir, clusters, scanFile, evidenceFile }
 * reviewCommandFor(scan) 由调用方给出完整的 mark-reviewed 命令（含 CLI 路径与数据目录）
 */
export function exportEvolveRound({
  dataDir,
  appDataDir,
  tiangongHome,
  workspaceRoot,
  sinceDays = 7,
  now = Date.now(),
  reviewCommandFor = null
} = {}) {
  try {
    const nowMs = Math.trunc(Number(now) || Date.now());
    const scan = scanWorkspaceEvolution({ dataDir, workspaceRoot, sinceDays, now: nowMs });
    const review = scan.review
      ? { ...scan.review, command: typeof reviewCommandFor === 'function' ? reviewCommandFor(scan) : '' }
      : null;
    const root = getEvolveRunsRoot({ dataDir, tiangongHome });
    const runDir = join(root, runDirName(nowMs, scan.workspaceHash));
    ensureRunDirectory(root);
    ensureRunDirectory(runDir);
    const evidence = {};
    const clusters = Array.isArray(scan.clusters) ? scan.clusters : [];
    for (const cluster of clusters.slice(0, MAX_EVIDENCE_CLUSTERS)) {
      const key = String(cluster?.key || '').trim();
      if (!key) continue;
      try {
        const ev = collectClusterEvidence({
          dataDir,
          appDataDir,
          workspaceRoot: scan.workspaceRoot,
          clusterKey: key,
          sinceDays: scan.sinceDays,
          limit: EVIDENCE_ITEMS_PER_CLUSTER,
          now: nowMs
        });
        evidence[key] = { found: Boolean(ev.found), items: Array.isArray(ev.items) ? ev.items : [] };
      } catch (err) {
        evidence[key] = { found: false, items: [], error: redactCredentialText(String(err?.message || err)).slice(0, 200) };
      }
    }
    const scanFile = join(runDir, 'scan.json');
    const evidenceFile = join(runDir, 'evidence.json');
    // 落盘前整体脱敏（天工目录可查看、可备份、可纳入 Git）：scan 与 evidence 已逐段先脱敏再截断，这里兜住其余字段
    const scanDoc = redactCredentialsDeep({ ok: true, exportedAt: nowMs, ...scan, review }).value;
    const evidenceDoc = redactCredentialsDeep({ exportedAt: nowMs, workspaceRoot: scan.workspaceRoot, clusters: evidence }).value;
    atomicWriteFileSync(scanFile, JSON.stringify(scanDoc, null, 2) + '\n');
    atomicWriteFileSync(evidenceFile, JSON.stringify(evidenceDoc, null, 2) + '\n');
    const skippedLinks = pruneOldRuns(root, MAX_EVOLVE_RUN_DIRS, runDir);
    return { ok: true, runDir, clusters: clusters.length, scanFile, evidenceFile, skippedLinks, review: scanDoc.review ?? review };
  } catch (err) {
    return { ok: false, runDir: '', clusters: 0, error: String(err?.message || err) };
  }
}
