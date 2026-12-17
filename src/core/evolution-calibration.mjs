/**
 * 校准只写本机额度守卫的三个字段。设置文件沿用正常保存的锁与原件校验，但不经过
 * 全量清洗，防止改动其他设置。先持久化操作意图，再在审批事务最后一步原子替换文件。
 * 若替换后进程退出，重入只补记可核实的结果，绝不依据未完成的意图再写一次用户文件。
 */
import { createHash } from 'node:crypto';
import { withFileLockSync } from './atomic-fs.mjs';
import { parseCheckedJson } from './checked-json.mjs';
import { appendEvent, getEventsPath } from './events.mjs';
import { checkExclusiveLockSkip, openEvolutionDb, withEvolutionWriteTransaction } from './evolution-store.mjs';
import { redactCredentialText } from './privacy-redact.mjs';
import { DEFAULT_SETTINGS, getPluginDataDir, getSettingsPath } from './settings.mjs';
import { assertManagedFile, readManagedRecord } from './tiangong-home.mjs';

const KIND = 'tiangong_calibration';
const INTENT = 'setting_calibration_intent';
const DDL = `
  CREATE TABLE IF NOT EXISTS setting_calibrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT, proposal_id INTEGER NOT NULL UNIQUE,
    setting_path TEXT NOT NULL, before_json TEXT NOT NULL, after_json TEXT NOT NULL,
    original_depth INTEGER NOT NULL, draft_hash TEXT NOT NULL, ts INTEGER NOT NULL, undone_ms INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_setting_calibration_active
    ON setting_calibrations(setting_path, id DESC) WHERE undone_ms IS NULL;
`;
const isBool = val => typeof val === 'boolean';
const paths = new Map([
  ['uiCraft.autoInjectEnabled', isBool],
  ['sculta3d.autoInjectEnabled', isBool],
  ['dailyReview.minSubstantiveFiles', val => Number.isInteger(val) && val >= 1 && val <= 50]
]);
const validId = id => Number.isSafeInteger(id) && id > 0;
const object = v => v && typeof v === 'object' && !Array.isArray(v);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const allowedKeys = new Set(['settingPath', 'currentValue', 'suggestedValue', 'reason', 'suggestionType', 'expiresMs']);

export function validateSettingCalibration(draft) {
  if (!object(draft) || !['settingPath', 'currentValue', 'suggestedValue', 'reason'].every(key => Object.hasOwn(draft, key)) ||
      Object.keys(draft).some(key => !allowedKeys.has(key))) {
    return { ok: false, reason: '校准提案须明确设置项、原值、建议值与原因，不能包含额外操作。' };
  }
  const { settingPath, currentValue, suggestedValue, reason, suggestionType, expiresMs } = draft;
  const valid = paths.get(settingPath);
  if (!valid || !valid(currentValue) || !valid(suggestedValue)) {
    return { ok: false, reason: '校准仅支持 UI Craft、Sculta 3D 自动注入开关和 1 至 50 的日常审查文件数整数阈值。' };
  }
  if (typeof reason !== 'string' || !reason.trim() ||
      (suggestionType !== undefined && (settingPath !== 'sculta3d.autoInjectEnabled' || suggestionType !== 'narrow_trigger_or_add_exclusions')) ||
      (expiresMs !== undefined && !validId(expiresMs))) {
    return { ok: false, reason: '校准原因、建议类型或有效期不合法。' };
  }
  return { ok: true, value: {
    settingPath, currentValue, suggestedValue, reason: redactCredentialText(reason.trim()).slice(0, 400),
    ...(suggestionType ? { suggestionType } : {}), ...(expiresMs ? { expiresMs } : {})
  } };
}

class CalibrationError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

function check(ok, reason = 'proposal_changed', message = '校准提案已失效或已处理，请刷新后核实。') {
  if (!ok) throw new CalibrationError(reason, message);
}

function write(opts, fn) {
  const tx = withEvolutionWriteTransaction(fn, opts);
  check(!tx.skipped, 'exclusive_lock', '演进库正在维护，请稍后重试。');
  return tx.value;
}

function proposal(db, proposalId, status, now) {
  const row = db.prepare('SELECT * FROM evolution_inbox WHERE id=? AND status=? AND target_kind=?')
    .get(proposalId, status, KIND);
  check(row);
  const validated = validateSettingCalibration(parseCheckedJson(row.draft_payload_json));
  check(validated.ok, 'invalid_proposal', validated.reason);
  const { settingPath, currentValue: before, suggestedValue: after, expiresMs } = validated.value;
  if (status === 'pending') {
    check(row.created_ms <= now && (!expiresMs || now < expiresMs), 'expired', '校准提案已过期或创建时间无效。');
  }
  return { proposalId, settingPath, before, after, draftHash: hash([row.created_ms, row.draft_payload_json]) };
}

function revision(row) {
  const valid = paths.get(row.setting_path);
  const before = JSON.parse(row.before_json);
  const after = JSON.parse(row.after_json);
  check(valid && valid(before) && valid(after) && before !== after &&
    validId(row.id) && validId(row.ts) && (!row.undone_ms || validId(row.undone_ms)) &&
    Number.isInteger(row.original_depth) && row.original_depth >= 0 && row.original_depth <= 4);
  return { id: row.id, settingPath: row.setting_path, before, after, ts: row.ts, undoneMs: row.undone_ms };
}

function activeRevision(db, id) {
  const row = db.prepare('SELECT * FROM setting_calibrations WHERE id=? AND undone_ms IS NULL').get(id);
  check(row, 'not_active', '未找到有效的校准修订，可能已经撤销。');
  const r = revision(row);
  const latest = db.prepare('SELECT id FROM setting_calibrations WHERE setting_path=? AND undone_ms IS NULL ORDER BY id DESC LIMIT 1')
    .get(r.settingPath);
  check(latest.id === id, 'newer_revision', '该项设置还有较新的校准，请按相反顺序撤销。');
  const source = proposal(db, row.proposal_id, 'approved');
  check(source.draftHash === row.draft_hash && source.settingPath === r.settingPath &&
    source.before === r.before && source.after === r.after);
  return { ...source, id, depth: row.original_depth };
}

function settings(opts) {
  return readManagedRecord(opts.dataDir, getSettingsPath(opts.dataDir), { allowBom: false });
}

// 记录原有路径的深度，撤销时只清理由本次操作创建、且仍为空的父节点。
function changedSettings(value, plan) {
  const [group, field] = plan.settingPath.split('.');
  const root = value ?? {};
  const nodes = [root];
  const keys = ['modules', 'quotaGuard', group];
  let depth = 0;
  for (const key of keys) {
    const node = nodes.at(-1);
    if (Object.hasOwn(node, key)) {
      check(object(node[key]), 'invalid_settings', '目标设置的上级结构无效，已保留原件。');
      depth++;
    } else {
      node[key] = {};
    }
    nodes.push(node[key]);
  }
  const section = nodes.at(-1);
  const present = Object.hasOwn(section, field);
  const current = present ? section[field] : DEFAULT_SETTINGS.modules.quotaGuard[group][field];
  check(plan.id ? present && current === plan.after : current === plan.before,
    'setting_changed', '当前设置与预期不一致，已保留用户的修改。');
  if (!plan.id) {
    plan.depth = present ? 4 : depth;
    section[field] = plan.after;
  } else if (plan.depth === 4) {
    section[field] = plan.before;
  } else {
    delete section[field];
    for (let i = keys.length - 1; i >= plan.depth && !Object.keys(nodes[i + 1]).length; i--) delete nodes[i][keys[i]];
  }
  return root;
}

function audit(opts, result) {
  try {
    const file = getEventsPath(opts.dataDir);
    assertManagedFile(opts.dataDir, file);
    assertManagedFile(opts.dataDir, file + '.lock');
    const { settingPath, before, after, ts, undoneMs, id } = result;
    appendEvent({
      ts: undoneMs || ts, event: 'Evolution', action: undoneMs ? 'undo' : 'approve',
      rule: undoneMs ? 'calibration_undone' : id ? 'calibration_applied' : 'calibration_unchanged',
      target: settingPath,
      reason: id ? `校准修订 #${id}，${undoneMs ? after : before} → ${undoneMs ? before : after}` : '设置已符合建议，无需修改。'
    }, opts);
  } catch { /* 演进库保有独立的修订记录，滚动事件日志仅作补充。 */ }
}

function finish(db, plan) {
  const { proposalId, settingPath, before, after, depth, draftHash, at } = plan;
  check(validId(at) && validId(proposalId) && Number.isInteger(depth) && depth >= 0 && depth <= 4);
  let id = plan.id;
  if (id) {
    const prior = activeRevision(db, id);
    check(prior.proposalId === proposalId && prior.draftHash === draftHash && prior.depth === depth);
    check(db.prepare('UPDATE setting_calibrations SET undone_ms=? WHERE id=? AND undone_ms IS NULL').run(at, id).changes === 1);
  } else {
    const source = proposal(db, proposalId, 'pending', at);
    check(source.draftHash === draftHash && source.settingPath === settingPath && source.before === before && source.after === after);
    check(db.prepare("UPDATE evolution_inbox SET status='approved', decided_ms=? WHERE id=? AND target_kind=? AND status='pending'")
      .run(at, proposalId, KIND).changes === 1);
    if (before === after) return { id: null, settingPath, before, after, ts: at, undoneMs: null };
    id = db.prepare(`
      INSERT INTO setting_calibrations(proposal_id,setting_path,before_json,after_json,original_depth,draft_hash,ts)
      VALUES(?,?,?,?,?,?,?)`).run(proposalId, settingPath, JSON.stringify(before), JSON.stringify(after), depth, draftHash, at).lastInsertRowid;
  }
  return revision(db.prepare('SELECT * FROM setting_calibrations WHERE id=?').get(id));
}

function intent(db) {
  return db.prepare('SELECT value FROM schema_meta WHERE key=?').get(INTENT)?.value;
}

function clearIntent(db, raw) {
  check(db.prepare('DELETE FROM schema_meta WHERE key=? AND value=?').run(INTENT, raw).changes === 1);
}

// 设置锁仍由调用者持有。若原值未动，丢弃未执行的意图。若结果准确吻合，补交同一笔审批或撤销。
// 出现第三种内容时保留现场，不能把用户另外的改动误报为已批准。
function recover(db, opts) {
  const raw = intent(db);
  if (raw === undefined) return;
  const plan = parseCheckedJson(raw);
  const file = settings(opts);
  const current = hash(file.value);
  check(current === plan.initial || current === plan.result, 'recovery_conflict', '上次校准中断后设置发生变动，已保留原件，请核实。');
  const recovered = current === plan.result ? { ...finish(db, plan), proposalId: plan.proposalId } : null;
  file.check();
  clearIntent(db, raw);
  return recovered;
}

function success(result, proposalId, skipped = false) {
  return { ok: true, skipped, ...result, revisionId: result.id,
    ...(!result.undoneMs ? { proposalId, decision: 'approved', targetKind: KIND } : {}) };
}

function execute(opts, undo) {
  const dataDir = opts.dataDir;
  const id = undo ? opts.id : opts.proposalId;
  try {
    check(validId(id), 'invalid_id', '校准编号无效。');
    const lock = getSettingsPath(dataDir) + '.lock';
    assertManagedFile(dataDir, lock);
    return withFileLockSync(lock, () => {
      const recovered = write(opts, db => recover(db, opts));
      if (recovered) {
        audit(opts, recovered);
        if (undo === Boolean(recovered.undoneMs) && (undo ? recovered.id : recovered.proposalId) === id) {
          return success(recovered, recovered.proposalId, true);
        }
      }
      const { plan, file, changed, unchanged } = write(opts, db => {
        db.exec(DDL);
        const p = undo ? activeRevision(db, id) : proposal(db, id, 'pending', opts.now);
        const record = settings(opts);
        p.at = opts.now;
        p.initial = hash(record.value);
        const next = changedSettings(record.value, p);
        record.check();
        if (p.before === p.after) return { unchanged: finish(db, p) };
        p.result = hash(next);
        db.prepare('INSERT INTO schema_meta(key,value) VALUES(?,?)').run(INTENT, JSON.stringify(p));
        return { plan: p, file: record, changed: next };
      });
      let result = unchanged;
      if (!result) {
        const raw = JSON.stringify(plan);
        let written = false;
        try {
          result = write(opts, db => {
            clearIntent(db, raw);
            const completed = finish(db, plan);
            check(!checkExclusiveLockSkip(opts), 'exclusive_lock', '演进库正在维护，请稍后重试。');
            if (!written) {
              file.write(changed);
              written = true;
            } else {
              // SQLite 忙重试时，已经完成过原子替换，不再重复落盘。
              check(hash(settings(opts).value) === plan.result, 'setting_changed', '设置已被修改。');
            }
            return completed;
          });
        } catch (err) {
          if (!written) {
            try { write(opts, db => clearIntent(db, raw)); } catch { /* 下次按意图核对 */ }
          }
          throw err;
        }
      }
      audit(opts, result);
      return success(result, id);
    });
  } catch (err) {
    const known = err instanceof CalibrationError;
    return { ok: false, skipped: known && err.reason === 'exclusive_lock',
      reason: known ? err.reason : 'calibration_unavailable',
      error: known ? err.message : '暂不能安全处理校准，请核实设置原件、文件锁和修订记录。' };
  }
}

export function approveSettingCalibration({ dataDir, proposalId, now = Date.now(), skipIfLocked = true } = {}) {
  return execute({ dataDir: getPluginDataDir(dataDir), proposalId, now, skipIfLocked }, false);
}

export function undoSettingCalibration({ dataDir, id, now = Date.now() } = {}) {
  return execute({ dataDir: getPluginDataDir(dataDir), id, now }, true);
}

export function listSettingCalibrations({ dataDir } = {}) {
  const opts = { dataDir: getPluginDataDir(dataDir) };
  let db;
  try {
    db = openEvolutionDb({ ...opts, readOnly: true });
    if (!db || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='setting_calibrations'").get()) return [];
    if (intent(db) !== undefined) {
      try {
        const lock = getSettingsPath(opts.dataDir) + '.lock';
        assertManagedFile(opts.dataDir, lock);
        const recovered = withFileLockSync(lock, () => write(opts, writer => recover(writer, opts)), { timeoutMs: 0 });
        if (recovered) audit(opts, recovered);
      } catch { /* 锁忙或原件冲突时仍可查阅已提交的历史 */ }
    }
    return db.prepare('SELECT * FROM setting_calibrations ORDER BY id DESC').all().map(revision);
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* 只读失败不阻断宿主 */ }
  }
}
