// 基于共同祖先的逐行 LCS。正文和矩阵都有上限，无法判断时保留三版。
const split = text => text.replace(/\r\n?/g, '\n').split('\n');

function edits(base, next) {
  const n = base.length;
  const m = next.length;
  const scores = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      scores[i][j] = base[i] === next[j] ? scores[i + 1][j + 1] + 1
        : Math.max(scores[i + 1][j], scores[i][j + 1]);
    }
  }
  const result = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && base[i] === next[j]) { i++; j++; continue; }
    const start = i;
    const lines = [];
    while ((i < n || j < m) && base[i] !== next[j]) {
      if (i < n && (j === m || scores[i + 1][j] >= scores[i][j + 1])) i++;
      else lines.push(next[j++]);
    }
    result.push({ start, end: i, lines });
  }
  return result;
}

export function mergeSkillText(base, local, remote) {
  const conflict = reason => ({ body: local, conflicts: [reason], base, local, remote });
  if (typeof base !== 'string') return conflict('missing-base');
  if ([base, local, remote].some(value => typeof value !== 'string')) return conflict('delete-modify');
  if ([base, local, remote].some(value => value.includes('\0'))) return conflict('binary');
  if (local === remote || remote === base) return { body: local, conflicts: [] };
  if (base === local) return { body: remote, conflicts: [] };
  const [before, left, right] = [base, local, remote].map(split);
  if (Math.max(before.length, left.length, right.length) > 512) return conflict('line-limit');
  const changes = [...edits(before, left), ...edits(before, right)].sort((a, b) => a.start - b.start);
  const merged = [];
  let end = 0;
  let previous;
  for (const edit of changes) {
    if (previous && (edit.start < end || previous.start === edit.start)) {
      if (JSON.stringify(previous) === JSON.stringify(edit)) continue;
      return conflict('overlap');
    }
    merged.push(...before.slice(end, edit.start), ...edit.lines);
    end = edit.end;
    previous = edit;
  }
  return { body: [...merged, ...before.slice(end)].join('\n'), conflicts: [] };
}
