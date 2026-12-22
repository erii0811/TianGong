import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { textDiff } from '../packages/cat-ride-dragon/src/text-diff.mjs';
import { captureBaseline, diffBaselineAndAfter, scanWorkspaceAfter } from '../packages/cat-ride-dragon/src/snapshot.mjs';
import { reviewSnapshot } from '../packages/cat-ride-dragon/src/review.mjs';
import { applyPatchRun, approveRun, auditRun, resumeRun, rollbackRun } from '../packages/cat-ride-dragon/src/index.mjs';
import { readRoundReceipt } from '../packages/cat-ride-dragon/src/store.mjs';
import { sha256Buffer } from '../packages/cat-ride-dragon/src/path-utils.mjs';
import { git } from './helpers/m2-replay.mjs';
import { commit, fixture, success, text, verdict } from './helpers/m2-worktree.mjs';

const content = n => Array.from({ length: n }, (_, i) => 'line ' + (i + 1) + '\n').join('');
const big = content(800);
const edit = big.replace('line 50\n', 'edited\n');
const far = big.replace('line 2\n', 'first\n').replace('line 799\n', 'last\n');
const crlf = s => s.replaceAll('\n', '\r\n');
const count = d => [d.insertions, d.deletions];
const sum = (d, a, b) => {
  assert.deepEqual(count(d), [a, b]);
  assert.equal(d.totalLines, a + b);
};
const ok = r => { assert.equal(r.exitCode, 0, JSON.stringify(r)); return r; };

function harness(t, change) {
  const f = fixture(t, { gate: 'diff' });
  git(f.workspace, 'config', 'core.autocrlf', 'false');
  writeFileSync(f.sourceFile, big);
  git(f.workspace, 'add', 'src/code.txt');
  commit(f.workspace, 'LF baseline');
  f.edit = fn => {
    f.deps.adapter.exec = f.deps.adapter.resume = async () => {
      fn(f);
      const result = success();
      result.parsedEvents.commandExecutions = [{ command: 'node --version', exitCode: 0, status: 'completed' }];
      return result;
    };
  };
  f.edit(change);
  f.start = (patch = {}) => f.dispatch({ verifyCommands: ['node --version'], ...patch });
  f.audit = () => auditRun(f.run, f.deps);
  f.end = async () => {
    ok(await rollbackRun(f.run, f.deps));
    assert.equal(text(f.sourceFile), big);
    f.clean();
  };
  return f;
}

test('stat and audit ignore only CR at LF, keep physical patch and restore exact bytes', async t => {
  for (const [value, changes] of [[crlf(edit), 1], [crlf(big), 0], [far, 2]]) {
    const f = harness(t, f => writeFileSync(f.isolatedFile, value));
    const out = ok(await f.start());
    const audit = ok(await f.audit());
    const r = readRoundReceipt(f.runDir, 1);
    for (const stat of [out.receipt.diffStat, r.diffStat, audit.diffStat]) {
      sum(stat, changes, changes);
      assert.equal(stat.eolChangedFiles, Number(value.includes('\r')));
      assert.equal(stat.eolOnlyFiles, Number(!changes));
    }
    assert.equal(r.diffStat.basis, 'round');
    assert.equal(audit.diffStat.basis, 'candidate');
    assert.match(audit.candidateDigest, /^[a-f0-9]{64}$/);
    const patch = readFileSync(join(f.runDir, audit.patchFile));
    assert.equal(patch.length, audit.diffStat.patchBytes);
    assert.equal(sha256Buffer(patch), audit.patchSha256);
    assert.equal(audit.diffStat.patchInsertions, changes === 2 ? 2 : 800);
    assert.equal(audit.diffStat.patchDeletions, audit.diffStat.patchInsertions);
    assert.equal(text(f.sourceFile), big);
    const approval = { runId: f.run.runId, round: 1, candidateDigest: audit.candidateDigest,
      decision: 'approve', reviewerRef: 'independent', coverage: [{ file: 'src/code.txt', state: 'inspected' }] };
    ok(await applyPatchRun({ ...f.run, verify: true, verdict: approval }, f.deps));
    assert.equal(text(f.sourceFile), value);
    await f.end();
  }
});

test('new files at the 1500-line boundary have identical staged and unstaged counts, empty adds remain visible', async t => {
  for (const staged of [true, false]) for (const finalLF of [true, false]) {
    const f = harness(t, f => {
      writeFileSync(join(f.tree, 'src/empty.txt'), '');
      writeFileSync(join(f.tree, 'src/new.txt'), finalLF ? content(1500) : content(1500).trimEnd());
      if (staged) git(f.tree, 'add', 'src');
    });
    const r = ok(await f.start()).receipt;
    const a = ok(await f.audit());
    for (const stat of [r.diffStat, a.diffStat]) {
      sum(stat, 1500, 0);
      assert.equal(stat.added, 2);
    }
    for (const file of a.changes) assert.equal(file.staged, staged);
    assert.ok(a.candidateDigest);
    await f.end();
  }
});

test('over-budget new and rewritten files still block at handback', async t => {
  for (const [added, removed] of [[1501, 0], [800, 800]]) {
    const f = harness(t, f => writeFileSync(removed ? f.isolatedFile : join(f.tree, 'src/new.txt'),
      content(added).replaceAll('line', 'different')));
    const r = await f.start();
    assert.equal(r.state, 'SCOPE_VIOLATION');
    const a = await f.audit();
    sum(a.diffStat, added, removed);
    assert.equal(a.diffStat.maxDiffLines, 1500);
    assert.ok(a.scopeViolations.some(v => v.reason === 'max_diff_lines_exceeded'));
    assert.equal(a.candidateDigest, undefined);
    await f.end();
  }
});

test('net candidate starts at the initial baseline, and the tighter contract still gates multiple rounds', async t => {
  const f = harness(t, f => writeFileSync(f.isolatedFile, edit));
  ok(await f.start({ maxDiffLines: 3 }));
  sum(ok(await f.audit()).diffStat, 1, 1);
  f.edit(f => writeFileSync(f.isolatedFile, crlf(edit.replace('line 799\n', 'second\n'))));
  const next = ok(await resumeRun({ ...f.run, verdict }, f.deps));
  sum(next.receipt.diffStat, 1, 1);
  const a = await f.audit();
  assert.equal(a.reason, 'worktree_diff_limit');
  assert.equal(a.diffStat.maxDiffLines, 3);
  assert.equal(a.diffStat.basis, 'candidate');
  sum(a.diffStat, 2, 2);
  assert.equal(a.candidateDigest, undefined);
  await f.end();
});

test('deletion includes the unterminated final line, and a staged divergence still blocks', async t => {
  const f = harness(t, f => unlinkSync(f.isolatedFile));
  writeFileSync(f.sourceFile, 'one\r\ntwo');
  git(f.workspace, 'add', 'src');
  commit(f.workspace, 'unterminated');
  sum(ok(await f.start()).receipt.diffStat, 0, 2);
  sum(ok(await f.audit()).diffStat, 0, 2);
  ok(await rollbackRun(f.run, f.deps));
  assert.equal(text(f.sourceFile), 'one\r\ntwo');
  f.clean();
  const g = harness(t, g => {
    writeFileSync(g.isolatedFile, edit);
    git(g.tree, 'add', 'src');
    writeFileSync(g.isolatedFile, crlf(big));
  });
  ok(await g.start());
  assert.equal((await g.audit()).reason, 'worktree_ambiguous_stage');
  await g.end();
});

test('logical ranges match Git on fixed inputs and reconstruct repeated lines after LF/CRLF permutations', t => {
  const f = fixture(t);
  const samples = [[big, edit], [big, far], [big, big], ['a\nb\n', 'a\nb'], ['one\n', 'one \n'],
    ['a\nb\nc\n', 'a\nadded\nb\nc\n'], ['b\na\nb\nb\n', 'a\nb\nc\nb\n'], ['a\nb\n', 'a\n\nb\n']];
  for (const [before, after] of samples) {
    writeFileSync(f.sourceFile, before);
    git(f.workspace, 'add', 'src');
    for (const value of [after, crlf(after), after.replace('\n', '\r\n')]) {
      // Git's --ignore-cr-at-eol also hides a missing final LF on some versions.
      // Ask plain Git about explicitly normalized bytes, keeping EOF significant.
      writeFileSync(f.sourceFile, value.replaceAll('\r\n', '\n'));
      const raw = git(f.workspace, 'diff', '--numstat', '--no-textconv', '--no-ext-diff', '--', 'src/code.txt');
      const gitCount = raw ? raw.split('\t').slice(0, 2).map(Number) : [0, 0];
      const d = textDiff(before, value);
      assert.deepEqual(count(d), gitCount);
      assert.deepEqual(d.hunks, textDiff(before, after).hunks);
      const source = before.match(/[^\n]*\n|[^\n]+$/g) || [];
      const target = after.match(/[^\n]*\n|[^\n]+$/g) || [];
      for (const h of d.hunks.toReversed()) source.splice(h.a, h.removed, ...target.slice(h.b, h.b + h.added));
      assert.equal(source.join(''), after);
    }
  }
});

test('daily review material separates distant ranges, records EOL-only edits and preserves deletions', t => {
  const f = fixture(t);
  writeFileSync(f.sourceFile, big);
  git(f.workspace, 'add', 'src');
  commit(f.workspace, 'daily baseline');
  const capture = () => reviewSnapshot({ workspace: f.workspace, includeContent: true,
    contract: { files: ['src/code.txt'], inputs: [], round: 1 } });
  writeFileSync(f.sourceFile, crlf(edit));
  const [one] = capture().material;
  assert.equal(one.startLine, 47);
  assert.equal(one.after.split('\n').filter(Boolean).length, 7);
  assert.deepEqual(count(one), [1, 1]);
  writeFileSync(f.sourceFile, far);
  const [sparse] = capture().material;
  assert.deepEqual(sparse.ranges.map(r => r.startLine), [1, 796]);
  assert.ok(!JSON.stringify(sparse).includes('line 401'));
  const same = capture();
  writeFileSync(f.sourceFile, crlf(big));
  const eol = capture();
  assert.notEqual(eol.snapshot, same.snapshot);
  assert.deepEqual(count(eol.material[0]), [0, 0]);
  assert.equal(eol.material[0].eolOnly, true);
  unlinkSync(f.sourceFile);
  const [deleted] = capture().material;
  assert.equal(deleted.after, null);
  assert.equal(deleted.before, big);
});

test('mixed endings remain traceable across edits, pure insertions and final LF changes', () => {
  const before = '1\n2\r\n3\n';
  const changed = textDiff(before, '1\r\n2\n4\n');
  assert.deepEqual(count(changed), [1, 1]);
  assert.equal(changed.eolChanged, true);
  assert.equal(changed.eolOnly, false);
  assert.equal(textDiff(before, 'new\r\n' + before).eolChanged, false);
  assert.equal(textDiff(before, '1\n2\r\n3').finalNewlineChanged, true);
  assert.equal(textDiff(before, crlf('1\n2\n3\n')).finalNewlineChanged, false);
});

test('in-place approval cannot exceed the net budget by splitting additions over two rounds', async t => {
  const f = fixture(t);
  let round = 0;
  f.deps.adapter.exec = f.deps.adapter.resume = async () => {
    writeFileSync(f.sourceFile, 'base\n' + 'next\n'.repeat(++round));
    return success();
  };
  sum(ok(await f.dispatch({ workspaceMode: 'in-place', maxDiffLines: 1 })).receipt.diffStat, 1, 0);
  sum(ok(await resumeRun({ ...f.run, verdict }, f.deps)).receipt.diffStat, 1, 0);
  const approval = { decision: 'approve', coverage: [{ file: 'src/code.txt', state: 'inspected' }] };
  const result = await approveRun({ ...f.run, verdict: approval }, f.deps);
  assert.equal(result.reason, 'max_diff_lines_exceeded');
  assert.deepEqual([result.totalLines, result.maxDiffLines], [2, 1]);
  ok(await rollbackRun(f.run, f.deps));
  assert.equal(text(f.sourceFile), 'base\n');
});

test('lost baseline is blocked and keeps the rollback manifest', t => {
  const { workspace, dataDir, sourceFile } = fixture(t);
  const opts = { workspace, baselineDir: join(dataDir, 'base'), writeScopes: ['src/**'], gitBin: 'git' };
  const { baseline } = captureBaseline(opts);
  writeFileSync(sourceFile, content(1501));
  const after = scanWorkspaceAfter({ ...opts, baseline });
  const diff = () => diffBaselineAndAfter({ ...opts, baseline, after });
  sum(diff().diffStat, 1501, 1);
  const backup = join(opts.baselineDir, baseline.scopedFiles['src/code.txt'].backupRel);
  writeFileSync(backup, content(1501));
  assert.ok(diff().scopeViolations.some(v => v.reason === 'text_diff_unavailable'));
  unlinkSync(backup);
  const result = diff();
  assert.ok(result.scopeViolations.some(v => v.reason === 'text_diff_unavailable'));
  assert.deepEqual(result.changedFiles, ['src/code.txt']);
});

test('dense fallback counts a missing LF even when the same text becomes an interior line', () => {
  const diff = (a, b) => count(textDiff(a, b, { gitBin: 'git' }));
  assert.deepEqual(diff(big + 'same\n', crlf(big.replaceAll('line', 'edited')) + 'same'), [801, 801]);
  const before = 'x\n'.repeat(749) + 'same';
  for (const eof of ['', '\n']) {
    const after = crlf('z\n'.repeat(749) + 'same\nnext' + eof);
    assert.deepEqual(diff(before, after), [751, 750]);
    assert.deepEqual(diff(after, before), [750, 751]);
  }
});
