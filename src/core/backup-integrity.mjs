/**
 * 离线 SQLite 备份的物理核验。已删除内容可能横跨记录页、溢出页及多帧 WAL，
 * 逻辑行和连续字节均未命中时仍要证明归档中没有未经整理的历史页。
 */
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const MAX_MEMORY_IMAGE = 64 * 1024 * 1024;

function verify(condition) {
  if (!condition) throw new Error('离线备份未能完整核验');
}

function readAt(fd, buffer, offset) {
  verify(readSync(fd, buffer, 0, buffer.length, offset) === buffer.length);
  return buffer;
}

/**
 * 只认同一代、以完整提交结束的 WAL。不能让 SQLite 在读写打开时自行忽略截断帧、
 * 损坏帧或混杂的旧日志，再把无法恢复的原件当成已清洗。
 */
function checkWal(path, size, pageSize, mainFd, mainSize, onCommit = null) {
  const frame = Buffer.allocUnsafe(pageSize + 24);
  verify(size > 32 && (size - 32) % frame.length === 0);
  const fd = openSync(path, 'r');
  try {
    const header = readAt(fd, Buffer.alloc(32), 0);
    const magic = header.readUInt32BE(0);
    verify((magic === 0x377f0682 || magic === 0x377f0683) &&
      header.readUInt32BE(4) === 3007000 && header.readUInt32BE(8) === pageSize);
    const word = magic === 0x377f0682 ? 'readUInt32LE' : 'readUInt32BE';
    let a = 0, b = 0;
    const sum = (bytes, start, end) => {
      for (let i = start; i < end; i += 8) {
        a = (a + bytes[word](i) + b) >>> 0;
        b = (b + bytes[word](i + 4) + a) >>> 0;
      }
    };
    sum(header, 0, 24);
    verify(header.readUInt32BE(24) === a && header.readUInt32BE(28) === b);
    // 用最后一帧的提交大小还原只读逻辑视图。先核实上限，不能按日志声称的大小任意分配内存。
    const pages = readAt(fd, Buffer.alloc(8), size - frame.length).readUInt32BE(4);
    const length = pages * pageSize;
    verify(pages > 0 && length <= mainSize + (size - 32) / frame.length * pageSize);
    // 较旧的 Node 没有反序列化接口。大库同样只登记待整理，逻辑核验推迟到独占事务内。
    const image = !onCommit && typeof DatabaseSync.prototype.deserialize === 'function' && length <= MAX_MEMORY_IMAGE
      ? Buffer.alloc(length) : null;
    if (image) readAt(mainFd, image.subarray(0, mainSize), 0);
    for (let offset = 32; offset < size; offset += frame.length) {
      readAt(fd, frame, offset);
      const page = frame.readUInt32BE(0);
      verify(page > 0 && frame.subarray(8, 16).equals(header.subarray(16, 24)));
      sum(frame, 0, 8);
      sum(frame, 24, frame.length);
      verify(frame.readUInt32BE(16) === a && frame.readUInt32BE(20) === b);
      if (onCommit && frame.readUInt32BE(4)) onCommit(offset + frame.length);
      if (image && page <= pages) frame.copy(image, (page - 1) * pageSize, 24);
    }
    verify(frame.readUInt32BE(4) === pages);
    return image;
  } finally { closeSync(fd); }
}

/** 只验宿主的单代完整 WAL，不加载逻辑镜像，不通过可写连接接管日志。 */
export function verifyHostWal(path, { main, wal }) {
  const fd = openSync(path, 'r');
  try {
    const current = fstatSync(fd);
    verify(current.dev === main.dev && current.ino === main.ino && current.size === main.size);
    const header = readAt(fd, Buffer.alloc(100), 0);
    verify(header.subarray(0, 16).equals(Buffer.from('SQLite format 3\0')));
    const size = header.readUInt16BE(16);
    const pageSize = size === 1 ? 65536 : size;
    verify(pageSize >= 512 && (pageSize & (pageSize - 1)) === 0 && main.size % pageSize === 0);
    verify(header[18] === 2 && header[19] === 2 && wal?.size > 0);
    let commitCount = 0;
    const ends = [];
    checkWal(path + '-wal', wal.size, pageSize, fd, main.size, end => {
      if (++commitCount <= 8) ends.push(end);
    });
    return { commitCount, ends };
  } finally {
    closeSync(fd);
  }
}

/**
 * 老版本在提交后没有留下整理标记。逻辑视图已脱敏时，旧值仍可能只在主件或 WAL 的中途提交。
 * 用已校验的历史镜像读取，不对活动库使用 immutable，不创建落盘副本。预算不足时保留待整理状态。
 */
export function hostWalNeedsCleanup(path, { main, wal }, scan) {
  const { commitCount, ends } = verifyHostWal(path, { main, wal });
  if (typeof DatabaseSync.prototype.deserialize !== 'function' || commitCount > ends.length ||
      (main.size + wal.size) * commitCount > MAX_MEMORY_IMAGE) return true;
  const fd = openSync(path, 'r');
  try {
    const source = readAt(fd, Buffer.allocUnsafe(main.size), 0);
    source[18] = source[19] = 1;
    const db = new DatabaseSync(':memory:');
    try {
      db.deserialize(source);
      db.exec('PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF');
      requireIntegrity(db);
      const prior = scan(db);
      verify(prior.ok);
      if (prior.total) return true;
    } finally { db.close(); }
  } finally { closeSync(fd); }
  // 最新一次提交由活动库的只读扫描覆盖。此前每个完整提交单独检查。
  for (const size of ends.slice(0, -1)) {
    const { logical } = inspectBackup(path, { main, wal: { size } }, db => {
      db.exec('PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF');
      return scan(db);
    });
    if (!logical) return true;
    verify(logical.ok);
    if (logical.total) return true;
  }
  return false;
}

export function requireIntegrity(db) {
  verify(db.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok');
}

/** 页内空区连续且为零、无空闲页才可直接认定。碎片、空闲块、指针映射等另行核对。 */
function packedPages(db, fd, size, pageSize) {
  const page = Buffer.allocUnsafe(pageSize);
  let count = 0;
  for (const { pageno, pagetype, ncell, unused } of db.prepare(
    'SELECT pageno, pagetype, ncell, unused FROM dbstat ORDER BY pageno'
  ).iterate()) {
    if (pageno !== ++count) return false;
    if (!unused) continue;
    readAt(fd, page, (pageno - 1) * pageSize);
    let start = pageSize - unused;
    if (pagetype !== 'overflow') {
      const header = pageno === 1 ? 100 : 0;
      start = header + (pagetype === 'internal' ? 12 : 8) + 2 * ncell;
      if (start + unused !== (page.readUInt16BE(header + 5) || 65536)) return false;
    }
    if (page.subarray(start, start + unused).some(v => v !== 0)) return false;
  }
  return count * pageSize === size;
}

/**
 * 重排索引会产生合法碎片。对这种库只在内存中再整理一次，比对全部页；
 * 除 SQLite 自增的文件变更计数、结构版本及对应有效计数外，其余字节均须相同。
 */
function matchesVacuum(fd, size) {
  // 整理需同时持有源镜像、SQLite 的内存数据库和输出。无法在预算内核验时只读保留，
  // 不把「无法比对」解释成普通待整理项，避免每轮都重写同一份大库。
  if (size > MAX_MEMORY_IMAGE || typeof DatabaseSync.prototype.deserialize !== 'function' ||
      typeof DatabaseSync.prototype.serialize !== 'function') {
    throw Object.assign(new Error('无法在内存中核验备份布局'), { code: 'ARCHIVE_LAYOUT_UNVERIFIED' });
  }
  const db = new DatabaseSync(':memory:');
  try {
    const source = readAt(fd, Buffer.allocUnsafe(size), 0);
    // 内存库不支持 WAL。调用者已经核实没有待读取的日志。
    source[18] = source[19] = 1;
    db.deserialize(source);
    db.exec('PRAGMA temp_store=MEMORY; PRAGMA secure_delete=ON; VACUUM');
    const image = db.serialize();
    if (image.byteLength !== size) return false;
    for (const offset of [24, 40, 92]) source.set(image.subarray(offset, offset + 4), offset);
    return source.equals(image);
  } finally { db.close(); }
}

/** 离线只读检查不得让 SQLite 创建或重建 -shm，日志交给独占清洗处理。 */
export function inspectBackup(path, { main, wal, journal }, scan) {
  verify(!journal?.size);
  const fd = openSync(path, 'r');
  let db;
  try {
    const current = fstatSync(fd);
    verify(current.dev === main.dev && current.ino === main.ino && current.size === main.size);
    const header = readAt(fd, Buffer.alloc(100), 0);
    verify(header.subarray(0, 16).equals(Buffer.from('SQLite format 3\0')));
    const encoded = header.readUInt16BE(16);
    const pageSize = encoded === 1 ? 65536 : encoded;
    verify(pageSize >= 512 && (pageSize & (pageSize - 1)) === 0 && main.size % pageSize === 0);
    if (wal?.size) {
      verify(header[18] === 2 && header[19] === 2);
      const image = checkWal(path + '-wal', wal.size, pageSize, fd, main.size);
      if (!image) return { pending: true };
      image[18] = image[19] = 1;
      db = new DatabaseSync(':memory:');
      db.deserialize(image);
      db.exec('PRAGMA query_only=ON');
      requireIntegrity(db);
      verify(db.prepare('PRAGMA page_count').get().page_count * pageSize === image.length);
      return { pending: true, logical: scan(db) };
    }
    db = new DatabaseSync(pathToFileURL(path).href + '?immutable=1', { readOnly: true });
    requireIntegrity(db);
    const logical = scan(db);
    const free = db.prepare('PRAGMA freelist_count').get().freelist_count;
    const pending = free > 0 || (!packedPages(db, fd, main.size, pageSize) && !matchesVacuum(fd, main.size));
    return { logical, pending };
  } finally {
    closeSync(fd);
    db?.close();
  }
}

/** 清洗事务提交前和整理后核对用户行。隐式 rowid 可能被 VACUUM 重排，不能破坏外部引用。 */
export function backupContents(db, { tables, virtual }, allowTriggerGaps) {
  const hash = createHash('sha256');
  const add = value => hash.update(JSON.stringify(value, (_, v) => typeof v === 'bigint' ? { integer: String(v) } : v) + '\n');
  const names = [...tables, ...virtual];
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='sqlite_sequence'").get()) names.push('sqlite_sequence');
  for (const table of names.sort()) {
    const name = '"' + table.replaceAll('"', '""') + '"';
    const fields = db.prepare('SELECT name, type, pk FROM pragma_table_info(?)').all(table);
    const keys = fields.filter(f => f.pk);
    // SQLite 复制有索引的表时保留原始行号。无索引且无 INTEGER PRIMARY KEY 时才可能改号。
    const implicit = !virtual.includes(table) && table !== 'sqlite_sequence' &&
      !(keys.length === 1 && keys[0].type.toUpperCase() === 'INTEGER') &&
      !db.prepare('SELECT 1 FROM pragma_index_list(?)').get(table);
    // 早期触发词表只以 memory_id 关联所属记忆。按业务删除自动词后，剩余手工词仍按原顺序逐列核对。
    const legacyTriggers = implicit && allowTriggerGaps && table === 'memory_triggers' &&
      tables.includes('project_memories') && fields.map(f => f.name).join(',') === 'memory_id,kind,value,evidence_json' &&
      !virtual.length && !db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('trigger','view')").get();
    const rowid = ['rowid', '_rowid_', 'oid'].find(key => fields.every(f => f.name.toLowerCase() !== key));
    verify(rowid);
    add(table);
    const stmt = db.prepare('SELECT ' + rowid + ' AS __rid, * FROM ' + name + ' ORDER BY ' + rowid);
    stmt.setReadBigInts(true);
    let index = 0n;
    for (const row of stmt.iterate()) {
      if (legacyTriggers) delete row.__rid;
      else if (implicit) verify(row.__rid === ++index);
      add(row);
    }
  }
  return hash.digest('hex');
}
