/**
 * 自动提炼消耗配额。宿主、设置或任一额度窗口无法核实就暂停，不影响手动入口。
 * 热更新允许忽略缺库或僵尸会话，这里需要主动确认每个未终止的会话都已空闲。
 */
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getAntigravityRoot, getDefaultQuotaSamplesPath, readQuotaSamples } from './antigravity-db.mjs';
import { getQuotaHotDbPath, queryActiveQuotaFromStore } from './quota-store.mjs';
import { allowsAutomaticEvolution } from './evolution-scheduler-scope.mjs';
import { checkDatabasePaths, requirePlainPath } from './secret-scan.mjs';
import { getSettingsPath, sanitizeSettings } from './settings.mjs';
import { readManagedRecord, resolveTiangongHomeForData } from './tiangong-home.mjs';
import { normalizeWorkspaceRoot, workspaceHash } from './workspace-key.mjs';
import { readWorkspaceMeta } from './evolution-store.mjs';

export function schedulerSettings(dataDir) {
  const raw = readManagedRecord(dataDir, getSettingsPath(dataDir)).value || {};
  const guard = raw.modules?.quotaGuard;
  const evolution = guard?.evolution;
  if ([raw.modules, guard, guard?.quota, evolution].some(v =>
    v !== undefined && (!v || typeof v !== 'object' || Array.isArray(v))) ||
    [raw.enabled, guard?.enabled, evolution?.enabled, evolution?.autoEvolveEnabled]
      .some(v => v !== undefined && typeof v !== 'boolean')) throw new Error('自动提炼开关无法确认');
  const settings = sanitizeSettings(raw, { dataDir });
  const qg = settings.modules.quotaGuard;
  return {
    enabled: settings.enabled && qg.enabled && qg.evolution.enabled,
    auto: qg.evolution.autoEvolveEnabled,
    quota: qg.quota, inboxSoftCap: qg.evolution.inboxSoftCap
  };
}

function idleGate({ appDataDir }) {
  let db;
  try {
    const file = join(getAntigravityRoot(appDataDir), 'conversation_summaries.db');
    checkDatabasePaths(file);
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=250');
    const { total, running, unknown } = db.prepare(
      "SELECT COUNT(*) AS total, COUNT(CASE WHEN killed=0 AND " +
      "(status='CASCADE_RUN_STATUS_RUNNING' OR not_fully_idle=1) THEN 1 END) AS running, " +
      "COUNT(CASE WHEN killed=1 OR (killed=0 AND not_fully_idle=0 AND " +
      "status IN ('CASCADE_RUN_STATUS_IDLE','CASCADE_RUN_STATUS_ARCHIVED')) " +
      'THEN NULL ELSE 1 END) AS unknown FROM conversation_summaries'
    ).get();
    if (running) return 'host_busy';
    return total && !unknown ? '' : 'idle_unknown';
  } catch {
    return 'idle_unknown';
  } finally {
    db?.close();
  }
}

// 旧版迁移会把缺失的余额填成 1，还会把布尔、字符串和越界值转成合法数字。
// 无检查点的孤立摘要只能由原样本同一时刻、同一桶和重置窗口佐证。不能用旧文件替代热库。
function verifiedScalars(opts, snapshot) {
  const keys = ['fiveHour', 'weekly'].filter(k => !snapshot[k].checkpointCount);
  if (!keys.length) return true;
  const quotaSamplesPath = getDefaultQuotaSamplesPath(opts);
  requirePlainPath(quotaSamplesPath);
  const original = readQuotaSamples({ ...opts, quotaSamplesPath });
  return keys.every(k => original[k]?.active && !original[k].checkpointCount &&
    ['id', 'lastAt', 'resetTimeMs', 'fraction'].every(field => original[k][field] === snapshot[k][field]));
}

function quotaGate({ dataDir, appDataDir, quotaSamplesPath }, quota, now) {
  try {
    const opts = { dataDir, appDataDir, quotaSamplesPath, freshnessMinutes: quota.freshnessMinutes, now };
    const hot = !quotaSamplesPath && checkDatabasePaths(getQuotaHotDbPath(opts), { optional: true });
    if (!hot) requirePlainPath(quotaSamplesPath || getDefaultQuotaSamplesPath(opts));
    const snapshot = hot ? queryActiveQuotaFromStore({ ...opts, verifySamples: true }) : readQuotaSamples(opts);
    // 已建热库读失败，不能改用偶然留存的旧快照。BYOK 也不能替代可核实的 5h 与周配额。
    if (!snapshot?.available) return 'quota_unknown';
    const { fiveHour, weekly } = snapshot;
    if (![fiveHour, weekly].every(b => b?.fresh === true && b.active === true &&
          b.poolKey === 'gemini' && Number.isFinite(b.remainingPct) && b.remainingPct >= 0 && b.remainingPct <= 100 &&
          b.lastAt > 0 && b.lastAt <= now && Number.isSafeInteger(b.resetTimeMs) && b.resetTimeMs > now) ||
        fiveHour.window !== '5h' || weekly.window !== 'weekly' || fiveHour.accountEmail !== weekly.accountEmail ||
        fiveHour.id.slice(0, -'::gemini-5h'.length) !== weekly.id.slice(0, -'::gemini-weekly'.length) ||
        hot && !verifiedScalars(opts, snapshot)) return 'quota_unknown';
    if (fiveHour.remainingPct <= Math.max(quota.singleSession5hWindDownPct, quota.swarm5hSoftFreezePct) ||
        weekly.remainingPct <= Math.max(quota.weeklyWindDownPct, quota.weeklySoftFreezePct)) return 'low_quota';
    return '';
  } catch {
    return 'quota_unknown';
  }
}

export function automaticGate(ctx, settings, now) {
  if (!settings.enabled || !settings.auto) return 'disabled';
  return quotaGate(ctx, settings.quota, now) || idleGate(ctx);
}

/** 只按登记元数据与现有目录的规范哈希匹配，不从线索、标题或提案猜测项目路径。 */
export function schedulerWorkspace(hash, dataDir) {
  try {
    if (!/^[a-f0-9]{16}$/.test(hash)) return null;
    const meta = readWorkspaceMeta(hash, { dataDir });
    const root = meta?.workspaceRoot;
    if (!root || !isAbsolute(root) || meta.workspaceHash !== hash) return null;
    requirePlainPath(root, { directory: true });
    const workspaceRoot = normalizeWorkspaceRoot(root);
    if (resolve(workspaceRoot) !== resolve(normalizeWorkspaceRoot(root, { collapseWorktree: false })) ||
        workspaceHash(workspaceRoot) !== hash || workspaceHash(resolveTiangongHomeForData(dataDir), { requireExists: false }) === hash) {
      return null;
    }
    if (!allowsAutomaticEvolution(hash, dataDir)) return null;
    return { workspaceRoot, workspaceName: meta.name, workspaceHash: hash };
  } catch {
    return null;
  }
}
