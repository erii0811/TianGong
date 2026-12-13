// 活动搜索库和额度库的脱敏分为两步。替换提交与旧页整理之间中断，逻辑扫描为零也不能表明完成。
const KEY = 'host_redaction_pending_v1';

function encoded(state) {
  if (state?.kind === 'full') return '{"kind":"full"}';
  if (state?.kind === 'search' && Number.isSafeInteger(state.id) && state.id > 0) {
    return JSON.stringify({ kind: 'search', id: state.id });
  }
  throw new Error('清洗范围无效');
}

export function readCleanupState(db) {
  const table = db.prepare("SELECT type FROM main.sqlite_schema WHERE name='schema_meta' COLLATE NOCASE").get();
  if (!table) return null;
  if (table.type !== 'table' || db.prepare(
    "SELECT 1 FROM main.sqlite_schema WHERE type='trigger' AND tbl_name='schema_meta' COLLATE NOCASE LIMIT 1"
  ).get()) throw new Error('无法确认清洗标记的存储结构');
  const rows = db.prepare(`
    SELECT typeof(value) AS kind, length(CAST(value AS BLOB)) AS size, substr(CAST(value AS BLOB), 1, 65) AS bytes
    FROM main.schema_meta WHERE key=? LIMIT 2
  `).all(KEY);
  if (!rows.length) return null;
  const { kind, size, bytes } = rows[0];
  if (rows.length !== 1 || kind !== 'text' || !size || size > 64) throw new Error('无法确认清洗标记');
  const text = Buffer.from(bytes).toString('utf8');
  let state;
  try { state = JSON.parse(text); } catch { throw new Error('清洗标记损坏'); }
  if (encoded(state) !== text) throw new Error('清洗标记格式不符');
  return state;
}

/** 必须与内容更新在同一个写事务里，不能在事务外提前声称已处理。 */
export function setCleanupState(db, state) {
  const value = encoded(state);
  if (!db.isTransaction) throw new Error('缺少清洗事务');
  const current = readCleanupState(db);
  if (current && encoded(current) !== value) throw new Error('尚有其他清洗等待整理');
  if (!current) db.prepare('INSERT INTO main.schema_meta(key,value) VALUES(?,?)').run(KEY, value);
  if (encoded(readCleanupState(db)) !== value) throw new Error('清洗标记未写入');
}

/** 调用者已在独占下核实正文、索引、整理和截断。删除标记不会重新写入原数据。 */
export function clearCleanupState(db, state) {
  const value = encoded(state);
  db.exec('BEGIN EXCLUSIVE');
  try {
    if (encoded(readCleanupState(db)) !== value ||
        db.prepare('DELETE FROM main.schema_meta WHERE key=? AND value=?').run(KEY, value).changes !== 1 ||
        readCleanupState(db)) throw new Error('清洗范围已变化');
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* 已被 SQLite 回滚 */ }
    throw error;
  }
}
