/** 旧库迁移与归位共用的来源、标记及内容核对。标记里的定位字段不能用脱敏占位符替代。 */
import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { atomicWriteFileSync } from './atomic-fs.mjs';
import { parseCheckedJson } from './checked-json.mjs';
import { requirePlainPath } from './secret-scan.mjs';
import { unsafeMemoryPath } from './tiangong-home.mjs';

const MAX_MARKER_BYTES = 1024 * 1024;
export const LEGACY_DB_STAGING_DIRNAME = '.relocating';
const record = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const count = n => Number.isSafeInteger(n) && n >= 0;
const digest = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
const timestamp = s => typeof s === 'string' && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
const location = s => typeof s === 'string' && isAbsolute(s) && !s.includes('\0') && !unsafeMemoryPath(s);
const mapOf = (value, valid) => record(value) && Object.entries(value).every(([k, v]) =>
  !['constructor', '__proto__', 'prototype'].includes(k) && valid(v));

export function validLegacyId(id) {
  return typeof id === 'string' && /^[a-f0-9]{24}$/.test(id);
}

function validBaseline(v) {
  return record(v) && timestamp(v.migratedAt) && mapOf(v.counts, count) && mapOf(v.sequences, count) &&
    (v.digests === undefined || mapOf(v.digests, digest));
}

export function checkedOrigin(raw) {
  const value = parseCheckedJson(raw);
  if (!validBaseline(value) || !validLegacyId(value.legacyDbId)) throw new Error('迁移来源结构异常');
  return value;
}

function parseMarker(text) {
  const v = parseCheckedJson(text);
  const wm = v?.signalWatermark;
  // 未能确认来源时补写的标记没有原库水位。此后遇见的旧库一律按重建库核实。
  const unknown = v?.repaired === true && v.legacyDbId === '' &&
    ['legacy_db_id_mismatch', 'home_db_without_origin'].includes(v.repairNote);
  if (!record(v) || !timestamp(v.migratedAt) || !location(v.migratedTo) ||
      (!unknown && (!validBaseline(v) || !validLegacyId(v.legacyDbId))) ||
      (wm !== undefined && (!record(wm) || !validLegacyId(wm.legacyDbId) || !count(wm.id))) ||
      (v.legacySize !== undefined && !count(v.legacySize)) ||
      (v.stagedDigest !== undefined && !digest(v.stagedDigest)) ||
      (v.stagedContentDigest !== undefined && !digest(v.stagedContentDigest)) ||
      (v.copyProof !== undefined && (!record(v.copyProof) || !digest(v.copyProof.source) || !digest(v.copyProof.copy))) ||
      (v.remigratedFrom !== undefined && !location(v.remigratedFrom)) ||
      (v.backedUpTo !== undefined && !location(v.backedUpTo)) ||
      (v.backedUpAt !== undefined && !timestamp(v.backedUpAt)) ||
      (v.backedUpFiles !== undefined && (!Array.isArray(v.backedUpFiles) ||
        !v.backedUpFiles.every(f => typeof f === 'string' && /^evolution\.db(?:-wal|-shm|-journal)?$/.test(f))))) {
    throw new Error('迁移标记结构异常');
  }
  return v;
}

/** 只在确实不存在时返回 null。读取失败、编码损坏、重复键、含凭据或异常结构交由调用方保留原件。 */
export function checkedMarker(path) {
  if (unsafeMemoryPath(path)) throw new Error('标记路径异常');
  const st = requirePlainPath(path, { optional: true });
  if (!st) return null;
  if (st.size > MAX_MARKER_BYTES) throw new Error('迁移标记超出上限');
  const bytes = readFileSync(path);
  if (st.size !== bytes.length) throw new Error('迁移标记读取不完整');
  const value = parseMarker(new TextDecoder('utf8', { fatal: true }).decode(bytes));
  return { value, bytes, st };
}

export function checkMarkerVersion(path, previous) {
  const current = requirePlainPath(path, { optional: true });
  if (previous ? (!current || previous.st.ino !== current.ino || previous.st.dev !== current.dev ||
        previous.bytes.length !== current.size || !previous.bytes.equals(readFileSync(path))) : current) {
    throw new Error('迁移标记已变化');
  }
}

export function encodeMarker(value, previous) {
  const text = JSON.stringify(value, null, 2) + '\n';
  parseMarker(text);
  const content = (previous?.bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? '\uFEFF' : '') + text;
  if (Buffer.byteLength(content) > MAX_MARKER_BYTES) throw new Error('迁移标记超出上限');
  return content;
}

export function writeMarker(path, value, previous = null) {
  if (unsafeMemoryPath(path)) throw new Error('标记路径异常');
  const content = encodeMarker(value, previous);
  const beforeReplace = () => checkMarkerVersion(path, previous);
  beforeReplace();
  atomicWriteFileSync(path, content, { beforeReplace });
}

/** 整库流式核对，避免一次性读入大文件。 */
export function dbDigest(path) {
  requirePlainPath(path);
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(256 * 1024);
  const fd = openSync(path, 'r');
  try {
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (!n) return hash.digest('hex');
      hash.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
}

function hashRow(hash, row) {
  hash.update(JSON.stringify(row, (_, v) => typeof v === 'bigint' ? { integer: String(v) } : v) + '\n');
}

/**
 * 清洗事务内和整理后分别核对。与迁移时的业务摘要不同，这里包括身份、全部新增行和线索处理标志。
 * 只把最终摘要放进迁移标记，不复制单元格内容。按表名和行顺序读取，不依赖 VACUUM 改变的物理页面。
 */
export function stagedContentDigest(db, tables) {
  const hash = createHash('sha256');
  for (const table of tables.toSorted()) {
    hashRow(hash, table);
    const stmt = db.prepare('SELECT * FROM "' + table.replaceAll('"', '""') + '" ORDER BY rowid');
    stmt.setReadBigInts(true);
    for (const row of stmt.iterate()) hashRow(hash, row);
  }
  return hash.digest('hex');
}

/**
 * 只对迁移时已存在的业务行求摘要，新增编号沿用计数和线索归并逻辑。SQLite 物理页、索引、身份及线索
 * 消费标志不属于业务内容。对来源副本和归位实物使用相同算法，不比较已升级、清洗或正常写入的活动库。
 */
export function businessDigests(db, tables, sequences) {
  const result = Object.create(null);
  for (const table of tables) {
    if (table === 'schema_meta') continue;
    const q = '"' + table.replaceAll('"', '""') + '"';
    const hash = createHash('sha256');
    const seq = sequences[table] ?? (table === 'friction_signals' ? 0 : undefined);
    const sql = 'SELECT * FROM ' + q + (seq === undefined ? '' : ' WHERE rowid <= ?') + ' ORDER BY rowid';
    const stmt = db.prepare(sql);
    stmt.setReadBigInts(true);
    for (const row of stmt.iterate(...(seq === undefined ? [] : [seq]))) {
      if (table === 'friction_signals') delete row.processed;
      hashRow(hash, row);
    }
    result[table] = hash.digest('hex');
  }
  return result;
}
