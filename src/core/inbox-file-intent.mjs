/** 文件审批在发布前登记、与收件箱决定同一事务清除。读者不能消费未完成的发布。 */
import { DatabaseSync } from 'node:sqlite';
import { getHomeEvolutionDbPath } from './evolution-db-location.mjs';
import { checkDatabasePaths } from './secret-scan.mjs';

export const FILE_INTENT_PREFIX = 'inbox_file_intent:';

export function hasInboxFileIntent(db, kind, workspaceHash) {
  return Boolean(db.prepare(`SELECT 1 FROM schema_meta WHERE key GLOB ?
    AND CASE WHEN json_valid(value) THEN json_extract(value,'$.kind')=?
      AND (? IS NULL OR json_extract(value,'$.workspaceHash')=?) ELSE 1 END LIMIT 1`)
    .get(FILE_INTENT_PREFIX + '*', kind, workspaceHash ?? null, workspaceHash ?? null));
}

export function readInboxFileIntents(dataDir, proposalId) {
  // 未建库的技能库仍可单独使用，避免为了核查审批触发旧库迁移。
  const path = getHomeEvolutionDbPath(dataDir);
  if (!checkDatabasePaths(path, { optional: true })) return [];
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=3000');
    return proposalId == null
      ? db.prepare('SELECT key,value FROM schema_meta WHERE key GLOB ?').all(FILE_INTENT_PREFIX + '*')
      : db.prepare('SELECT key,value FROM schema_meta WHERE key=?').all(FILE_INTENT_PREFIX + Number(proposalId));
  } finally {
    db.close();
  }
}
