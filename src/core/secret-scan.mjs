/**
 * 天工（TianGong）凭据扫描与清洗的底层工具（方案 §10：存量清洗一次、扫描只报位置与类别）
 * - 数据库：逐表逐文本列扫描与清洗（JSON 文本按逐个字符串 + 键名语境判断，与入库脱敏同一口径）；扫描以只读连接进行，不迁移、不升级库结构
 * - 清洗只改写含凭据的单元格：含凭据的触发器整行删除（凭据片段不作为触发器；单独看不出、连同所属记忆的标题与正文才认得出的同样删除）；
 *   记忆标题脱敏后撞唯一键时加编号后缀
 * - 清洗连接开启 secure_delete，清洗后整理全文检索段并 VACUUM、截断 WAL，避免原文留在空闲页或日志里；备份等库文件一律整理，
 *   在用的库在改写了单元格或字节级扫描有命中时整理
 * - 字节级扫描：直接按字节扫描数据库文件（含 -wal），发现逻辑清洗后仍残留在空闲页里的原文
 * - 文件：文本文件（记忆、备份里的技能与草案、宿主侧缓存）按文本扫描与清洗；只报位置、条数与类别，不回显凭据原文
 * - 零第三方依赖、全链路 Fail-Open
 */

import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { atomicWriteFileSync, withFileLockSync } from './atomic-fs.mjs';
import {
  STRUCTURAL_CREDENTIAL_RULE_IDS,
  findContextualTriggerCredentials,
  findCredentials,
  redactCredentials,
  redactCredentialsDeep
} from './privacy-redact.mjs';

const BYTE_SCAN_CHUNK = 4 * 1024 * 1024;
const BYTE_SCAN_OVERLAP = 4096;
const MAX_BYTE_SCAN_BYTES = 512 * 1024 * 1024;
const MAX_TEXT_FILE_BYTES = 16 * 1024 * 1024;
const MAX_WALK_FILES = 20000;
const MAX_WALK_DEPTH = 10;
const DB_FILE_RE = /\.(?:db|sqlite|sqlite3)(?:-wal|-journal)?$/i;
const DB_MAIN_FILE_RE = /\.(?:db|sqlite|sqlite3)$/i;
const TEXT_FILE_EXTS = new Set(['.md', '.json', '.jsonl', '.txt', '.log', '.yaml', '.yml', '.toml', '.ini', '.ps1', '.psm1', '.sh', '.cmd', '.bat', '.mjs', '.js', '.cjs', '.ts', '.py', '.csv', '.xml', '.html', '.css', '.env']);
const FTS_TABLE = 'memories_fts';
const CONTEXT_TRIGGER_KINDS = Object.freeze({ command: 0, keyword: 1, path: 2 });

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function looksLikeJson(text) {
  const t = text.trimStart();
  return t.startsWith('{') || t.startsWith('[');
}

/**
 * 统计一个单元格里的凭据：JSON 文本按「逐个字符串 + 键名语境 + 记忆形状的触发器语境」判断（与入库脱敏同一口径），
 * 其余按整段文本判断。返回 { count, labels }
 */
export function countCellSecrets(raw) {
  const text = String(raw ?? '');
  if (!text) return { count: 0, labels: [] };
  if (looksLikeJson(text)) {
    try {
      const res = redactCredentialsDeep(JSON.parse(text));
      return { count: res.count, labels: res.count > 0 ? res.labels : [] };
    } catch {
      // 不是合法 JSON：按文本处理
    }
  }
  const found = findCredentials(text);
  return { count: found.length, labels: [...new Set(found.map((f) => f.label))] };
}

/**
 * 清洗一个单元格：返回 { text, count }（count 为 0 时 text 原样）。识别出错时返回 { text: 原文, count: 0, failed: true }：
 * 清洗不改写原文（不把库里的内容整段换成占位），由调用方记为失败、下次重试；扫描侧按出错计入，不会误报为干净
 */
export function redactCell(raw) {
  const text = String(raw ?? '');
  if (!text) return { text, count: 0 };
  if (looksLikeJson(text)) {
    try {
      const res = redactCredentialsDeep(JSON.parse(text));
      if (res.failed) return { text, count: 0, failed: true };
      return res.count > 0 ? { text: JSON.stringify(res.value), count: res.count } : { text, count: 0 };
    } catch {
      // 不是合法 JSON：按文本处理
    }
  }
  const res = redactCredentials(text);
  if (res.failed) return { text, count: 0, failed: true };
  return { text: res.text, count: res.count };
}

/**
 * 列出库里的内容表：普通表（排除 sqlite_ 内部表与全文检索影子表）与虚拟表
 */
export function listContentTables(db) {
  const rows = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all();
  const virtual = rows.filter((r) => /^CREATE VIRTUAL TABLE/i.test(String(r.sql || ''))).map((r) => String(r.name));
  const tables = rows
    .map((r) => String(r.name))
    .filter((n) => !n.startsWith('sqlite_') && !virtual.includes(n) && !virtual.some((v) => n.startsWith(`${v}_`)));
  return { tables, virtual };
}

function tableHasColumn(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all().some((r) => String(r.name) === column);
  } catch {
    return false;
  }
}

/**
 * 库里的触发器连同所属记忆的标题、正文合并识别（与记忆写入、MCP 拒收同一口径）：默认只返回单独看不含凭据、
 * 合并后才认得出的触发器行（单独就含凭据的由逐单元格扫描处理）；includeIndividual 为 true 时两类都返回。
 * memoryId 给定时只看这一条记忆。返回 [{ rowid, memoryId, count, labels, failed? }]（failed 表示识别出错：写入路径照样丢弃，
 * 清洗路径不删、报失败）
 */
export function findContextualTriggerRows(db, { memoryId = 0, includeIndividual = false } = {}) {
  const out = [];
  try {
    if (!tableHasColumn(db, 'memory_triggers', 'value') || !tableHasColumn(db, 'project_memories', 'guidance')) return out;
    const onlyId = Math.trunc(Number(memoryId) || 0);
    const rows = db.prepare(`
      SELECT t.rowid AS rid, t.memory_id AS mid, t.kind AS kind, t.value AS value, m.title AS title, m.guidance AS guidance
      FROM memory_triggers t JOIN project_memories m ON m.id = t.memory_id
      WHERE t.kind IN ('command', 'keyword', 'path')${onlyId > 0 ? ' AND t.memory_id = ?' : ''}
      ORDER BY t.memory_id ASC, t.rowid ASC
    `).all(...(onlyId > 0 ? [onlyId] : []));
    const byMemory = new Map();
    for (const r of rows) {
      const mid = Number(r.mid);
      if (!byMemory.has(mid)) byMemory.set(mid, { title: String(r.title || ''), body: String(r.guidance || ''), items: [] });
      byMemory.get(mid).items.push({ rowid: Number(r.rid), kind: String(r.kind), value: String(r.value ?? '') });
    }
    for (const [memoryId, mem] of byMemory) {
      const items = mem.items.slice().sort((a, b) => (CONTEXT_TRIGGER_KINDS[a.kind] - CONTEXT_TRIGGER_KINDS[b.kind]) || (a.rowid - b.rowid));
      const spans = findContextualTriggerCredentials({ title: mem.title, body: mem.body }, items.map((i) => i.value));
      items.forEach((item, k) => {
        if (spans[k].length === 0) return;
        if (!includeIndividual && findCredentials(item.value).length > 0) return;
        const hit = { rowid: item.rowid, memoryId, count: spans[k].length, labels: [...new Set(spans[k].map((s) => s.label))] };
        if (spans[k].some((s) => s.failed)) hit.failed = true;
        out.push(hit);
      });
    }
  } catch {
    // 合并识别失败不影响逐单元格扫描结论
  }
  return out;
}

/**
 * 在调用方的写事务内删除一条记忆里含凭据的触发器（单独就认得出的与连同标题、正文才认得出的都删；记忆写入、修订、
 * 恢复与库结构升级搬迁触发器后调用，与库内扫描清洗同一口径）。返回删除的行数
 */
export function dropContextualTriggerRows(db, { memoryId = 0 } = {}) {
  let dropped = 0;
  for (const hit of findContextualTriggerRows(db, { memoryId, includeIndividual: true })) {
    try {
      dropped += Number(db.prepare('DELETE FROM memory_triggers WHERE rowid = ?').run(hit.rowid)?.changes || 0);
    } catch {
      // 单行删除失败留给存量清洗处理
    }
  }
  return dropped;
}

/**
 * 只读扫描一个已打开的库：返回 { total, byTable: { 表.列: 条数 }, findings: [{ table, column, rowid, count, labels }] }
 * 全文检索虚拟表是记忆正文的镜像，默认不重复计数（其中的残留由字节级扫描发现）
 */
export function scanDatabaseSecrets(db, { maxFindings = 200, includeVirtual = false } = {}) {
  const result = { total: 0, byTable: {}, findings: [] };
  const { tables, virtual } = listContentTables(db);
  for (const table of includeVirtual ? [...tables, ...virtual] : tables) {
    let stmt;
    try {
      stmt = db.prepare(`SELECT rowid AS __rid, * FROM ${quoteIdent(table)}`);
    } catch {
      continue;
    }
    let iter;
    try {
      iter = stmt.iterate();
    } catch {
      continue;
    }
    try {
      for (const row of iter) {
        for (const [col, val] of Object.entries(row)) {
          if (col === '__rid' || typeof val !== 'string' || !val) continue;
          const res = countCellSecrets(val);
          if (res.count <= 0) continue;
          const key = `${table}.${col}`;
          result.byTable[key] = (result.byTable[key] || 0) + res.count;
          result.total += res.count;
          if (result.findings.length < maxFindings) {
            result.findings.push({ table, column: col, rowid: Number(row.__rid), count: res.count, labels: res.labels });
          }
        }
      }
    } catch {
      // 单表读取失败跳过
    }
  }
  // 触发器连同所属记忆的标题、正文合并识别（「-P 口令」一类单独看认不出的写法）
  for (const hit of findContextualTriggerRows(db)) {
    const key = 'memory_triggers.value';
    result.byTable[key] = (result.byTable[key] || 0) + hit.count;
    result.total += hit.count;
    if (result.findings.length < maxFindings) {
      result.findings.push({ table: 'memory_triggers', column: 'value', rowid: hit.rowid, count: hit.count, labels: hit.labels });
    }
  }
  return result;
}

/**
 * 在调用方的写事务内清洗一个已打开的库（不提交、不整理）：
 * - 含凭据的单元格改写为「[已脱敏:类别]」；JSON 文本展开后逐个字符串清洗
 * - memory_triggers 的触发器取值含凭据时整行删除（凭据片段不作为触发器，也避免改写后撞唯一键）
 * - project_memories 的标题脱敏后与同作用域标题撞唯一键时，加「（#编号）」后缀
 * - 识别出错的单元格与触发器不改写、不删除，记入 failed（不把库里的内容整段换成占位；ok 为 false，调用方不写完成标记、下次重试）
 * 单行失败记入 failed 继续处理其余行。返回 { redacted, byTable, droppedTriggers, renamedTitles, failed, touchedMemoryIds }
 */
export function redactDatabaseSecrets(db) {
  const out = { redacted: 0, byTable: {}, droppedTriggers: 0, renamedTitles: 0, failed: [], touchedMemoryIds: [] };
  const touched = new Set();
  const { tables } = listContentTables(db);
  for (const table of tables) {
    let rows = [];
    try {
      rows = db.prepare(`SELECT rowid AS __rid, * FROM ${quoteIdent(table)}`).all();
    } catch {
      continue;
    }
    for (const row of rows) {
      const sets = {};
      const counts = {};
      const failedCols = [];
      for (const [col, val] of Object.entries(row)) {
        if (col === '__rid' || typeof val !== 'string' || !val) continue;
        const res = redactCell(val);
        if (res.failed) {
          failedCols.push(col);
          continue;
        }
        if (res.count <= 0) continue;
        sets[col] = res.text;
        counts[col] = res.count;
      }
      if (failedCols.length > 0) {
        out.failed.push({ table, rowid: Number(row.__rid), error: `识别出错，未改写：${failedCols.join('、')}` });
      }
      const cols = Object.keys(sets);
      if (cols.length === 0) continue;
      const rowCount = cols.reduce((n, c) => n + counts[c], 0);
      const record = () => {
        for (const c of cols) out.byTable[`${table}.${c}`] = (out.byTable[`${table}.${c}`] || 0) + counts[c];
        out.redacted += rowCount;
      };
      try {
        if (table === 'memory_triggers' && sets.value !== undefined) {
          db.prepare('DELETE FROM memory_triggers WHERE rowid = ?').run(row.__rid);
          out.droppedTriggers += 1;
          if (row.memory_id !== undefined) touched.add(Number(row.memory_id));
          record();
          continue;
        }
        const update = (values) => db.prepare(
          `UPDATE ${quoteIdent(table)} SET ${cols.map((c) => `${quoteIdent(c)} = ?`).join(', ')} WHERE rowid = ?`
        ).run(...cols.map((c) => values[c]), row.__rid);
        try {
          update(sets);
        } catch (err) {
          if (table === 'project_memories' && sets.title !== undefined && /UNIQUE constraint failed/i.test(String(err?.message || ''))) {
            update({ ...sets, title: `${sets.title}（#${row.id ?? row.__rid}）` });
            out.renamedTitles += 1;
          } else {
            throw err;
          }
        }
        if (table === 'project_memories') touched.add(Number(row.id ?? row.__rid));
        if (table === 'memory_triggers' && row.memory_id !== undefined) touched.add(Number(row.memory_id));
        record();
      } catch (err) {
        out.failed.push({ table, rowid: Number(row.__rid), error: String(err?.message || err).slice(0, 200) });
      }
    }
  }
  // 逐单元格清洗之后，再把连同标题、正文才认得出的凭据触发器整行删除（与写入时丢弃同一口径）；识别出错的不删、记失败
  for (const hit of findContextualTriggerRows(db)) {
    if (hit.failed) {
      out.failed.push({ table: 'memory_triggers', rowid: hit.rowid, error: '识别出错，未删除' });
      continue;
    }
    try {
      db.prepare('DELETE FROM memory_triggers WHERE rowid = ?').run(hit.rowid);
      out.droppedTriggers += 1;
      out.redacted += hit.count;
      out.byTable['memory_triggers.value'] = (out.byTable['memory_triggers.value'] || 0) + hit.count;
      touched.add(hit.memoryId);
    } catch (err) {
      out.failed.push({ table: 'memory_triggers', rowid: hit.rowid, error: String(err?.message || err).slice(0, 200) });
    }
  }
  out.touchedMemoryIds = [...touched].filter((id) => Number.isInteger(id) && id > 0);
  return out;
}

/**
 * 整理库文件：VACUUM 重建（去掉空闲页里的旧内容）后截断 WAL。返回 { vacuumed, checkpointed, error? }
 */
export function compactDatabase(db) {
  const out = { vacuumed: false, checkpointed: false };
  try {
    db.exec('VACUUM;');
    out.vacuumed = true;
  } catch (err) {
    out.error = String(err?.message || err);
  }
  try {
    const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    out.checkpointed = Number(row?.busy ?? 0) === 0;
  } catch {
    out.checkpointed = false;
  }
  return out;
}

/**
 * 整理全文检索表：合并段并丢弃已删除条目（检索索引里不再残留旧正文的词元）
 */
export function optimizeFtsTable(db, table = FTS_TABLE) {
  try {
    db.prepare(`INSERT INTO ${quoteIdent(table)}(${quoteIdent(table)}) VALUES('optimize')`).run();
    return true;
  } catch {
    return false;
  }
}

/**
 * 清洗一个库文件（备份副本等，没有其他进程在用）：secure_delete 下逐单元格清洗，重建记忆全文检索；之后不论改写了多少单元格，
 * 一律整理检索段、VACUUM 并截断 WAL，再改回单文件日志模式（凭据原文只剩在已删除行的空闲页、日志里时同样清掉）。
 * 返回 { ok, redacted, byTable, droppedTriggers, renamedTitles, failed, vacuumed }（整理失败时 ok 为 false）
 */
export function redactDatabaseFile(dbPath) {
  let db = null;
  try {
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout = 3000;');
    db.exec('PRAGMA secure_delete = ON;');
    db.exec('BEGIN IMMEDIATE;');
    let res;
    try {
      res = redactDatabaseSecrets(db);
      const hasFts = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE name = ?").get(FTS_TABLE));
      if (hasFts && res.redacted > 0 && tableHasColumn(db, 'project_memories', 'guidance')) {
        // 备份里的检索索引按清洗后的正文重建（附加字段不重建，只在备份里使用）
        db.exec(`DELETE FROM ${quoteIdent(FTS_TABLE)};`);
        db.exec(`INSERT INTO ${quoteIdent(FTS_TABLE)}(rowid, title, body, extra) SELECT id, title, guidance, '' FROM project_memories;`);
      }
      db.exec('COMMIT;');
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch { /* noop */ }
      throw err;
    }
    optimizeFtsTable(db);
    const compact = compactDatabase(db);
    try {
      db.exec('PRAGMA journal_mode = DELETE;');
    } catch {
      // 日志模式切换失败不影响清洗结论
    }
    return {
      ok: res.failed.length === 0 && compact.vacuumed,
      ...res,
      vacuumed: compact.vacuumed,
      ...(compact.error ? { error: `整理失败：${compact.error}` } : {})
    };
  } catch (err) {
    return { ok: false, redacted: 0, byTable: {}, droppedTriggers: 0, renamedTitles: 0, failed: [], error: String(err?.message || err) };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 只读扫描一个库文件（逻辑扫描）：打不开时返回 { ok: false }
 */
export function scanDatabaseFile(dbPath, { maxFindings = 200 } = {}) {
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 3000;');
    return { ok: true, ...scanDatabaseSecrets(db, { maxFindings }) };
  } catch (err) {
    return { ok: false, total: 0, byTable: {}, findings: [], error: String(err?.message || err) };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 按字节扫描文件（数据库主文件与 -wal 等）：分块解码为文本后按特征明确的规则查找凭据，用于发现空闲页、日志里的原文残留。
 * 返回 { count, labels, bytes }
 */
export function scanFileBytes(filePath, { maxBytes = MAX_BYTE_SCAN_BYTES } = {}) {
  const out = { count: 0, labels: [], bytes: 0 };
  let fd = null;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return out;
    const total = Math.min(Number(st.size || 0), maxBytes);
    out.bytes = total;
    fd = openSync(filePath, 'r');
    const labels = new Set();
    let pos = 0;
    while (pos < total) {
      const len = Math.min(BYTE_SCAN_CHUNK + BYTE_SCAN_OVERLAP, total - pos);
      const buf = Buffer.allocUnsafe(len);
      const read = readSync(fd, buf, 0, len, pos);
      if (read <= 0) break;
      const last = pos + read >= total;
      // 按 UTF-8 解码（中文标签类规则需要）；起点落在重叠区的命中留给下一块计数，避免重复
      const text = buf.subarray(0, read).toString('utf8');
      const ownChars = last ? Infinity : buf.subarray(0, Math.min(read, BYTE_SCAN_CHUNK)).toString('utf8').length;
      // 二进制页里相邻字段首尾相接，只用特征明确的规则，避免拼接出来的误报
      for (const f of findCredentials(text, { only: STRUCTURAL_CREDENTIAL_RULE_IDS })) {
        if (f.start >= ownChars) continue;
        out.count += 1;
        labels.add(f.label);
      }
      if (last) break;
      pos += BYTE_SCAN_CHUNK;
    }
    out.labels = [...labels];
  } catch {
    // 读不到按无残留处理
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
  return out;
}

/**
 * JSON 与 JSONL 文件按解析后的结构判断（逐个字符串 + 键名语境，与库内 JSON 单元格同一口径；转义引号里的口令也能识别），
 * 解析不了的按整段文本。不再对能解析的 JSON 整段文本补扫：跨字段、跨条目拼出来的片段（前一条标题里的命令名 + 后一条的参数）
 * 在库里逐条看不到，补扫会让文件与库的结论不一致，清洗后重建缓存又写回
 */
function jsonKindOf(filePath) {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.json') return 'json';
  if (ext === '.jsonl') return 'jsonl';
  return '';
}

function countTextSecrets(text, jsonKind) {
  if (jsonKind === 'json') return countCellSecrets(text);
  if (jsonKind === 'jsonl') {
    let count = 0;
    const labels = new Set();
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const res = countCellSecrets(line);
      count += res.count;
      for (const l of res.labels) labels.add(l);
    }
    return { count, labels: [...labels] };
  }
  const found = findCredentials(text);
  return { count: found.length, labels: [...new Set(found.map((f) => f.label))] };
}

/**
 * 重新序列化清洗后的 JSON 时沿用原文件的缩进与结尾换行
 */
function serializeLikeOriginal(original, value) {
  const indentMatch = /^[[{]\r?\n([ \t]+)\S/.exec(original.trimStart());
  const indent = indentMatch ? indentMatch[1] : '';
  const text = indent ? JSON.stringify(value, null, indent) : JSON.stringify(value);
  const eol = /\r\n$/.test(original) ? '\r\n' : (/\n$/.test(original) ? '\n' : '');
  return `${text}${eol}`;
}

/**
 * 清洗一段文本内容：返回 { text, count }；有任何部分识别出错时返回 { text: 原文, count: 0, failed: true }（整篇不改写）
 */
function redactTextContent(text, jsonKind) {
  if (jsonKind === 'jsonl') {
    let count = 0;
    const lines = text.split(/(\r?\n)/);
    for (let i = 0; i < lines.length; i += 2) {
      if (!lines[i].trim()) continue;
      const res = redactCell(lines[i]);
      if (res.failed) return { text, count: 0, failed: true };
      if (res.count > 0) {
        lines[i] = res.text;
        count += res.count;
      }
    }
    return { text: count > 0 ? lines.join('') : text, count };
  }
  if (jsonKind === 'json' && looksLikeJson(text)) {
    try {
      const res = redactCredentialsDeep(JSON.parse(text));
      if (res.failed) return { text, count: 0, failed: true };
      return res.count > 0 ? { text: serializeLikeOriginal(text, res.value), count: res.count } : { text, count: 0 };
    } catch {
      // 不是合法 JSON：按文本处理
    }
  }
  const res = redactCredentials(text);
  return res.failed ? { text, count: 0, failed: true } : res;
}

/**
 * 扫描一个文本文件：返回 { count, labels }（超出大小或读不到时为 0）
 */
export function scanTextFile(filePath) {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_TEXT_FILE_BYTES) return { count: 0, labels: [] };
    return countTextSecrets(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''), jsonKindOf(filePath));
  } catch {
    return { count: 0, labels: [] };
  }
}

/**
 * 清洗一个文本文件（凭据本体替换为「[已脱敏:类别]」，其余字节不变；JSON / JSONL 按解析后的结构清洗后重新序列化，沿用原缩进；BOM 原样保留）。
 * lockPath 给定时在该文件锁内读改写（与写入方同一把锁，避免与钩子并发写互相覆盖）。返回 { changed, count }
 */
export function redactTextFile(filePath, { lockPath = '' } = {}) {
  const run = () => {
    // 列出之后被写入方清理掉的文件（如过期的会话状态）不算失败
    if (!existsSync(filePath)) return { changed: false, count: 0 };
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_TEXT_FILE_BYTES) return { changed: false, count: 0 };
    const buf = readFileSync(filePath);
    const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(bom ? 3 : 0));
    } catch {
      // 不是 UTF-8 文本：整篇重写会损坏原有字节，不改写；里面认得出凭据时报失败，留给人工处理
      const lossy = buf.subarray(bom ? 3 : 0).toString('utf8');
      return countTextSecrets(lossy, jsonKindOf(filePath)).count > 0
        ? { changed: false, count: 0, error: true, reason: 'encoding' }
        : { changed: false, count: 0 };
    }
    const res = redactTextContent(text, jsonKindOf(filePath));
    // 识别出错：不改写（不把文件整篇换成占位），报失败留给下次重试与人工处理
    if (res.failed) return { changed: false, count: 0, error: true, reason: 'redaction_error' };
    if (res.count <= 0) return { changed: false, count: 0 };
    const body = Buffer.from(res.text, 'utf8');
    atomicWriteFileSync(filePath, bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]) : body);
    return { changed: true, count: res.count };
  };
  try {
    if (!lockPath) return run();
    let result = { changed: false, count: 0 };
    withFileLockSync(lockPath, () => {
      result = run();
    }, { timeoutMs: 3000, staleMs: 30000 });
    return result;
  } catch {
    return { changed: false, count: 0, error: true };
  }
}

/**
 * 遍历目录下的文件（不跟随符号链接，限深度与数量）
 */
export function walkFiles(root, { maxFiles = MAX_WALK_FILES, maxDepth = MAX_WALK_DEPTH } = {}) {
  const out = [];
  const visit = (dir, depth) => {
    if (depth > maxDepth || out.length >= maxFiles) return;
    let ents = [];
    try {
      ents = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      if (out.length >= maxFiles) return;
      const p = join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) visit(p, depth + 1);
      else if (ent.isFile()) out.push(p);
    }
  };
  try {
    if (existsSync(root) && lstatSync(root).isDirectory()) visit(root, 0);
  } catch {
    // 目录读不到按空处理
  }
  return out;
}

function fileKind(filePath) {
  if (DB_FILE_RE.test(filePath)) return 'database';
  return TEXT_FILE_EXTS.has(extname(filePath).toLowerCase()) ? 'text' : '';
}

/**
 * 扫描一个目录（如天工目录 backups/）：库文件做逻辑扫描与字节扫描，文本文件按文本扫描。
 * 返回 { total, files: [{ file（相对路径）, kind, count, labels }] }
 */
export function scanDirectorySecrets(root, { maxFiles = MAX_WALK_FILES } = {}) {
  const result = { total: 0, files: [] };
  for (const file of walkFiles(root, { maxFiles })) {
    const kind = fileKind(file);
    if (!kind) continue;
    let count = 0;
    const labels = new Set();
    if (kind === 'database') {
      if (DB_MAIN_FILE_RE.test(file)) {
        const logical = scanDatabaseFile(file);
        for (const f of logical.findings || []) for (const l of f.labels) labels.add(l);
        count = Math.max(count, Number(logical.total || 0));
      }
      const bytes = scanFileBytes(file);
      for (const l of bytes.labels) labels.add(l);
      count = Math.max(count, bytes.count);
    } else {
      const res = scanTextFile(file);
      count = res.count;
      for (const l of res.labels) labels.add(l);
    }
    if (count > 0) {
      result.total += count;
      result.files.push({ file: relative(root, file).replace(/\\/g, '/'), kind, count, labels: [...labels] });
    }
  }
  return result;
}

/**
 * 清洗一个目录：库主文件（逻辑扫描或连同 -wal / -journal 的字节级扫描有命中时，含只剩空闲页残留的）按库清洗并整理
 * （secure_delete + VACUUM，改回单文件），文本文件按文本清洗。
 * 返回 { ok, databases: [{ file, redacted, ok }], textFiles: [{ file, count }], redacted }
 */
export function redactDirectorySecrets(root, { maxFiles = MAX_WALK_FILES } = {}) {
  const out = { ok: true, databases: [], textFiles: [], redacted: 0 };
  for (const file of walkFiles(root, { maxFiles })) {
    const kind = fileKind(file);
    if (kind === 'database' && DB_MAIN_FILE_RE.test(file)) {
      const before = scanFileBytes(file).count +
        ['-wal', '-journal'].reduce((n, suf) => n + (existsSync(`${file}${suf}`) ? scanFileBytes(`${file}${suf}`).count : 0), 0);
      const logical = scanDatabaseFile(file);
      if (before <= 0 && Number(logical.total || 0) <= 0) continue;
      const res = redactDatabaseFile(file);
      out.databases.push({ file: relative(root, file).replace(/\\/g, '/'), redacted: res.redacted, ok: res.ok, vacuumed: Boolean(res.vacuumed) });
      out.redacted += Number(res.redacted || 0);
      if (!res.ok) out.ok = false;
    } else if (kind === 'text') {
      const res = redactTextFile(file);
      if (res.changed) {
        out.textFiles.push({ file: relative(root, file).replace(/\\/g, '/'), count: res.count });
        out.redacted += res.count;
      } else if (res.error) {
        out.ok = false;
      }
    }
  }
  return out;
}
