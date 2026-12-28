// Size bands follow v2.1.2. DSH loads selected sections, so these are document
// diagnostics only. They do not claim the model received an expanded prefix.
const thresholds = { soft: 12 * 1024, high: 16 * 1024, critical: 22 * 1024, limit: 24 * 1024 };

function crossHostCount(lines) {
  let fence;
  const hits = new Set();
  for (const line of lines) {
    const marker = /^\s*(\x60{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (fence || /^\s*(?:>|<!--)/.test(line) ||
        /仅适用于\s*Claude|自动忽略|忽略.{0,80}Claude|与\s*Antigravity\s*运行环境冲突/i.test(line)) continue;
    if (/\bstart_session\b/.test(line)) hits.add('claude');
    if (/\binvoke_subagent\b/.test(line)) hits.add('antigravity');
  }
  return hits.size;
}

export function measureDocument(text, indexed, core) {
  const bytes = Buffer.byteLength(text, 'utf8');
  const lines = text.split(/\r\n?|\n/);
  const level = bytes >= thresholds.critical ? 'critical'
    : bytes >= thresholds.high ? 'high' : bytes >= thresholds.soft ? 'warn' : 'normal';
  return {
    bytes, lines: lines.length, level, crossHost: crossHostCount(lines),
    unindexedLarge: !core && !indexed && (lines.length >= 150 || bytes >= 10 * 1024),
  };
}

export function summarizeDocuments(docs, skipped, limited) {
  // No file names, snippets, metadata values or raw errors in the audit.
  const summary = {
    files: docs.length, bytes: 0, lines: 0, warn: 0, high: 0, critical: 0, atLimit: 0,
    crossHost: 0, unindexedLarge: 0, skipped, limited,
  };
  for (const doc of docs) {
    summary.bytes += doc.bytes;
    summary.lines += doc.lines;
    if (doc.level !== 'normal') summary[doc.level]++;
    if (doc.bytes >= thresholds.limit) summary.atLimit++;
    summary.crossHost += doc.crossHost;
    if (doc.unindexedLarge) summary.unindexedLarge++;
  }
  return summary;
}

export function wantsRuleAudit(query) {
  const text = String(query ?? '').slice(0, 8000);
  if (/(?:不要|不用|别|无需|先不|不必|禁止)\s*(?:再|帮我|执行)?\s*(?:整理|瘦身|拆分|精简|压缩|体检|审计|梳理|\/personal-audit)/i.test(text)) return false;
  if (/(?:^|\s)\/personal-audit(?=$|\s)/i.test(text)) return true;
  if (/天工(?:源码|仓库|代码|项目|模块)|在天工里(?:开发|实现|加入|写)|(?:实现|调试|修改|测试).{0,20}(?:个人规则|personal-docs|personal-rules-audit)/i.test(text)) return false;
  return /(?:个人|全局|环境)(?:规则|文档|笔记|约定)|本机环境/.test(text) &&
    /整理|瘦身|拆分|拆解|精简|压缩|体检|审计|梳理|归类|挂接|接入|建索引|清理/.test(text);
}

export function formatRuleAudit(index) {
  const titles = new Set(), bodies = new Set();
  let pointers = 0, duplicateBodies = 0;
  for (const item of index) {
    titles.add(item.title.trim().toLowerCase());
    if (item.pointer) pointers++;
    else if (item.bodyKey) {
      if (bodies.has(item.bodyKey)) duplicateBodies++;
      bodies.add(item.bodyKey);
    }
  }
  const lines = [
    '个人规则只读体检 · ' + index.length + ' 节，重复节名 ' + (index.length - titles.size) +
      '，重复正文 ' + duplicateBodies + '，仅指针 ' + pointers,
  ];
  const a = index.audit;
  if (a) {
    lines.push('可读文档 ' + a.files + ' 份，' + a.lines + ' 行，共 ' + (a.bytes / 1024).toFixed(1) +
      ' KiB。跳过空白或不可用文件 ' + a.skipped + (a.limited ? '，已达扫描上限，统计可能不完整' : '') + '。');
    lines.push('单文档体积参考 · 12–<16 KiB ' + a.warn + ' 份，16–<22 KiB ' + a.high +
      ' 份，≥22 KiB ' + a.critical + ' 份，其中 ≥24 KiB ' + a.atLimit + ' 份。');
    lines.push('疑似跨宿主条款 ' + a.crossHost + ' 处，未入索引的长文档 ' + a.unindexedLarge + ' 份。');
  }
  lines.push('先核对重复项和适用宿主，预览通用规则、宿主约定、情景规则和环境指针的拆分方案。未经确认不得改写。');
  return lines.join('\n');
}
