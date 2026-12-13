/**
 * 采集、概览和 scan 共用的编辑降噪条件。只凭单条记录不能决定噪声：
 * 另一个会话（含已审阅）在同一窗口重复编辑同一文件，仍值得看。
 * 旧版没有失败交替标记，无法还原编辑顺序时保留证据。
 */
export function noiseEditSql({
  cutoffTs = 0, untilId = Number.MAX_SAFE_INTEGER, untilTs = Number.MAX_SAFE_INTEGER, alias = 'friction_signals'
} = {}) {
  if (!/^[a-z_][a-z_0-9]*$/i.test(alias) || ![cutoffTs, untilId, untilTs].every(Number.isSafeInteger)) {
    throw new TypeError('编辑噪声查询参数无效');
  }
  return `(CASE WHEN ${alias}.signal_type = 'repeat_file_edit'
      AND ${alias}.conversation_id <> '' AND ${alias}.fingerprint <> ''
      AND json_valid(${alias}.payload_json)
    THEN CASE WHEN json_type(${alias}.payload_json, '$.interleavedFailure') = 'false'
      AND NOT EXISTS (
        SELECT 1 FROM friction_signals AS peer_edit
        WHERE peer_edit.signal_type = 'repeat_file_edit'
          AND peer_edit.fingerprint = ${alias}.fingerprint
          AND peer_edit.workspace_hash = ${alias}.workspace_hash
          AND peer_edit.conversation_id <> '' AND peer_edit.conversation_id <> ${alias}.conversation_id
          AND peer_edit.ts BETWEEN ${cutoffTs} AND ${untilTs} AND peer_edit.id <= ${untilId}
      ) THEN 1 ELSE 0 END
    ELSE 0 END)`;
}
