/**
 * Claude 导入缓存升级。旧版曾从含凭据的原文中抽出独立关键词，脱离上下文后无法逐词识别。
 * 只废弃能证明由旧导入器生成的反引号派生项。记忆正文、非导入触发器和新解析结果原样保留。
 * 调用方持有事务，并从受影响行重建 FTS 与送达索引；本模块不打开数据库，不访问外部来源。
 */
export const CLAUDE_TRIGGER_VERSION = 2;

export function hasLegacyClaudeTriggers(evidence) {
  return evidence?.importer === 'claude' && (evidence.triggerVersion == null || evidence.triggerVersion === 1);
}

export function isClaudeDerivedTrigger(trigger) {
  return (trigger?.kind === 'keyword' || trigger?.kind === 'path') && trigger.evidence?.from === 'import:claude';
}

function hasColumns(db, table, names) {
  const columns = new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map((c) => c.name));
  return names.every((name) => columns.has(name));
}

function inspect(db, memoryId, apply) {
  const touched = new Set();
  let droppedTriggers = 0;
  let cleanedSnapshots = 0;
  const params = memoryId ? [memoryId] : [];
  if (hasColumns(db, 'project_memories', ['id', 'source_type', 'source_evidence_json']) &&
      hasColumns(db, 'memory_triggers', ['memory_id', 'kind', 'evidence_json'])) {
    const rows = db.prepare(
      'SELECT t.rowid AS id, t.memory_id, t.kind, t.evidence_json, m.source_evidence_json ' +
      'FROM memory_triggers t JOIN project_memories m ON m.id=t.memory_id ' +
      "WHERE m.source_type='external' AND t.kind IN ('keyword','path')" + (memoryId ? ' AND m.id=?' : '')
    ).all(...params);
    const remove = apply && db.prepare('DELETE FROM memory_triggers WHERE rowid=?');
    for (const row of rows) {
      if (!hasLegacyClaudeTriggers(JSON.parse(row.source_evidence_json || '{}'))) continue;
      if (!isClaudeDerivedTrigger({ kind: row.kind, evidence: JSON.parse(row.evidence_json || '{}') })) continue;
      if (apply) remove.run(row.id);
      touched.add(row.memory_id);
      droppedTriggers++;
    }
  }

  if (hasColumns(db, 'memory_revisions', ['memory_id', 'before_json', 'after_json'])) {
    for (const column of ['before_json', 'after_json']) {
      const rows = db.prepare(
        'SELECT rowid AS id, ' + column + ' AS raw FROM memory_revisions WHERE ' +
        column + " LIKE '%claude%'" + (memoryId ? ' AND memory_id=?' : '')
      ).all(...params);
      const update = apply && db.prepare('UPDATE memory_revisions SET ' + column + '=? WHERE rowid=?');
      for (const row of rows) {
        const snap = JSON.parse(row.raw);
        if (snap?.sourceType !== 'external' || !hasLegacyClaudeTriggers(snap.sourceEvidence)) continue;
        if (!Array.isArray(snap.triggers) || !snap.triggers.some(isClaudeDerivedTrigger)) continue;
        if (apply) {
          // 旧快照由 JSON.stringify 写入。手工改过格式、大整数等不能无损往返时保留原件并回滚。
          if (JSON.stringify(snap) !== row.raw) throw new Error('历史修订无法无损改写，请检查后重试');
          snap.triggers = snap.triggers.filter((t) => !isClaudeDerivedTrigger(t));
          update.run(JSON.stringify(snap), row.id);
        }
        cleanedSnapshots++;
      }
    }
  }
  return { droppedTriggers, cleanedSnapshots, touchedMemoryIds: [...touched] };
}

export function countLegacyClaudeTriggers(db) {
  const result = inspect(db, 0, false);
  return result.droppedTriggers + result.cleanedSnapshots;
}

export function invalidateLegacyClaudeTriggers(db, { memoryId = 0 } = {}) {
  return inspect(db, memoryId, true);
}
