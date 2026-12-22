// This is the comparison view only. Never feed normalized text to a digest,
// an apply operation, a read receipt, or a rollback.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkoutGitEnv, requireCheck } from './worktree.mjs';
import { SNAPSHOT_LIMITS } from './constants.mjs';

function countLines(text) {
  let n = 0;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) n++;
  return n + Number(text.length > 0 && !text.endsWith('\n'));
}

// Coordinates are zero-based, half-open ranges. Keep line terminators on the
// tokens so "a" and "a\n" remain distinguishable, unlike LF versus CRLF.
const lines = text => text.match(/[^\n]*\n|[^\n]+$/g) || [];
const range = (a, b, removed, added) => ({ a, b, removed, added });

// Myers' shortest edit path. Store just the reachable diagonals at each depth.
// Sparse edits in long files are cheap. Bound the trace and the comparisons,
// switching to Git for dense changes instead of estimating a whole-file span.
function sparseDiff(a, b) {
  const trace = [];
  let work = 0;
  for (let d = 0; d <= 1024; d++) {
    const prev = trace[d - 1];
    const row = new Int32Array(d + 1);
    trace.push(row);
    for (let i = 0; i <= d; i++) {
      const k = 2 * i - d;
      let x = !d ? 0 : i === 0 || (i < d && prev[i - 1] < prev[i]) ? prev[i] : prev[i - 1] + 1;
      let y = x - k;
      while (x < a.length && y < b.length && a[x] === b[y]) {
        if (++work > 4_000_000) return null;
        x++; y++;
      }
      row[i] = x;
      if (x === a.length && y === b.length) {
        const hunks = [];
        for (let depth = d; depth > 0; depth--) {
          const last = trace[depth - 1];
          const insert = i === 0 || (i < depth && last[i - 1] < last[i]);
          if (!insert) i--;
          const old = last[i], current = old - (2 * i - (depth - 1));
          const next = hunks.at(-1);
          const removed = Number(!insert), added = Number(insert);
          if (next && next.a === old + removed && next.b === current + added) {
            next.a = old; next.b = current;
            next.removed += removed; next.added += added;
          } else hunks.push(range(old, current, removed, added));
        }
        return hunks.reverse();
      }
    }
  }
  return null;
}

function denseDiff(before, after, { gitBin }) {
  requireCheck(gitBin, 'text_diff_unavailable');
  // --ignore-cr-at-eol can also equate an unterminated last line with a
  // terminated line *inside* the other file. Compare normalized bytes only.
  const dir = mkdtempSync(join(tmpdir(), 'dragon-diff-'));
  let result;
  try {
    writeFileSync(join(dir, 'after'), after, { flag: 'wx', mode: 0o600 });
    result = spawnSync(gitBin, ['diff', '--no-index', '--no-ext-diff', '--no-textconv',
      '--no-color', '--text', '--minimal', '--unified=0', '--', '-', 'after'], {
      cwd: dir, env: checkoutGitEnv(), input: before, encoding: 'utf8',
      maxBuffer: 4 * SNAPSHOT_LIMITS.maxFileBytes, timeout: 30000, windowsHide: true,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
  requireCheck(result.status === 1 && !result.error, 'text_diff_unavailable');
  const hunks = [];
  for (const m of result.stdout.matchAll(/(?:^|\n)@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/g)) {
    const removed = Number(m[2] ?? 1), added = Number(m[4] ?? 1);
    hunks.push(range(Number(m[1]) - Number(removed > 0), Number(m[3]) - Number(added > 0), removed, added));
  }
  requireCheck(hunks.length, 'text_diff_unavailable');
  return hunks;
}

// If both files have mixed endings, a style label alone can hide a
// conversion. Compare corresponding lines, skipping unpaired additions.
function mixedChanged(before, after, hunks) {
  const endings = text => {
    const kinds = new Uint8Array(countLines(text));
    let row = 0;
    for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) {
      kinds[row++] = text[i - 1] === '\r' ? 2 : 1;
    }
    return kinds;
  };
  const left = endings(before), right = endings(after);
  let i = 0, j = 0;
  for (const { a, b, removed, added } of hunks) {
    const end = a + Math.min(removed, added);
    for (; i < end; i++, j++) if (left[i] && right[j] && left[i] !== right[j]) return true;
    i = a + removed;
    j = b + added;
  }
  for (; i < left.length; i++, j++) if (left[i] !== right[j]) return true;
  return false;
}

export function textDiff(before, after, opts = {}) {
  const old = (before ?? '').replaceAll('\r\n', '\n');
  const current = (after ?? '').replaceAll('\r\n', '\n');
  const eolOnly = before != null && after != null && before !== after && old === current;
  let hunks = [];
  if (old !== current) {
    const n = countLines(old), m = countLines(current);
    if (!n || !m) hunks = [range(0, 0, n, m)];
    else {
      const sparse = n + m <= 500_000 && Math.abs(n - m) <= 1024
        ? sparseDiff(lines(old), lines(current)) : null;
      hunks = sparse ?? denseDiff(old, current, opts);
    }
  }
  let insertions = 0, deletions = 0;
  for (const h of hunks) { insertions += h.added; deletions += h.removed; }
  const style = s => !s?.includes('\n') ? 'none' : !s.includes('\r\n') ? 'lf'
    : /(^|[^\r])\n/.test(s) ? 'mixed' : 'crlf';
  const from = style(before), to = style(after);
  const eolChanged = eolOnly || (from !== 'none' && to !== 'none' && from !== to) ||
    (from === 'mixed' && to === 'mixed' && old !== current && mixedChanged(before, after, hunks));
  const finalNewlineChanged = before != null && after != null && before.endsWith('\n') !== after.endsWith('\n');
  return { insertions, deletions, hunks, eolOnly, eolChanged, finalNewlineChanged };
}

export function addTextStat(stats, delta) {
  stats.insertions += delta.insertions;
  stats.deletions += delta.deletions;
  stats.totalLines = stats.insertions + stats.deletions;
  if (delta.eolChanged) stats.eolChangedFiles++;
  if (delta.eolOnly) stats.eolOnlyFiles++;
  if (delta.finalNewlineChanged) stats.finalNewlineChangedFiles++;
}
