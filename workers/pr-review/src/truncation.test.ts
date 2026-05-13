// Unit tests for `truncation.ts` — per-file line cap + global byte cap + Azure
// API page-limit propagation, producing a single `TruncationReport` consumed by
// PromptBuilder / PR-comment body.
//
// Requirements covered: 4.2, 9.4
// Boundary: workers/pr-review/truncation (task 2.5)
//
// Spec anchors:
// - requirements.md Req 4.2: diff サイズが上限を超えるときに縮約戦略を適用し、
//   縮約事実をレビューコメントと構造化ログの両方に明示する。`TruncationReport`
//   はその「事実」を一次ソースとして PromptBuilder / PR コメントに配る形。
// - requirements.md Req 9.4: 縮約フラグ発火条件のケースと縮約事実明示が
//   単体テストで検証されること。
// - design.md Truncation §"per-file line cap" / "global byte cap" /
//   "TruncationReport" — このテストで直接検証する 8 フィールド統合形。
//
// Note: task 2.4 (noise-filter `IterationChangeFiltered.dropped`), task 2.8
// (`IterationChangesResult` from azure-devops-client), task 2.9 (`FileDiff` from
// diff-builder) はまだ全部は揃っていないため、`truncation.ts` 側で構造的に互換な
// LOCAL 最小 interface を定義する想定。テストでは plain object literal を渡す。

import { describe, expect, it } from 'vitest';
import { applyTruncation, type FileDiffLike } from './truncation.js';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/** Build a `FileDiffLike` with sensible defaults. */
function makeDiff(
  path: string,
  unifiedDiff: string,
  opts: { binary?: boolean; changeType?: string; originalPath?: string } = {},
): FileDiffLike {
  return {
    path,
    ...(opts.originalPath !== undefined ? { originalPath: opts.originalPath } : {}),
    changeType: opts.changeType ?? 'edit',
    unifiedDiff,
    binary: opts.binary ?? false,
  };
}

/**
 * Produce a unified diff of exactly `n` lines. We don't care about the content
 * matching a real `createPatch` output here — the truncation module operates
 * on `unifiedDiff` as an opaque string and only cares about line count / byte
 * count.
 */
function diffOfLines(n: number, lineContent = 'line'): string {
  return Array.from({ length: n }, (_, i) => `${lineContent}-${i + 1}`).join('\n');
}

/** A canonical "empty" / no-op `IterationChangesResult` shape. */
const EMPTY_CHANGES_RESULT = {
  pagesFetched: 1,
  apiPageLimitReached: false,
  totalEntriesFetched: 0,
};

// ---------------------------------------------------------------------------
// (a) Per-file 500-line cap — 1000-line diff → 501-line output
// ---------------------------------------------------------------------------

describe('applyTruncation — per-file 500-line cap', () => {
  it('truncates a 1000-line diff to head 250 + marker line + tail 250 = 501 lines', () => {
    const diff = makeDiff('src/big.ts', diffOfLines(1000));
    const { diffs, report } = applyTruncation({
      diffs: [diff],
      noiseFilterDropped: [],
      changesResult: EMPTY_CHANGES_RESULT,
    });

    const out = diffs[0];
    expect(out).toBeDefined();
    if (!out) throw new Error('unreachable');
    const lines = out.unifiedDiff.split('\n');
    // 250 head + 1 marker + 250 tail = 501 lines.
    expect(lines.length).toBe(501);
    // Head preserved verbatim.
    expect(lines[0]).toBe('line-1');
    expect(lines[249]).toBe('line-250');
    // Marker line is the literal text required by Req 4.2.
    // 1000 - 500 = 500 lines truncated.
    expect(lines[250]).toBe('[... truncated 500 lines ...]');
    // Tail preserved verbatim — last 250 lines of original (lines 751..1000).
    expect(lines[251]).toBe('line-751');
    expect(lines[500]).toBe('line-1000');

    // (c) report entry shape: originalLines = 1000, keptLines = 500
    // (keptLines counts the kept head+tail content lines, NOT the marker).
    expect(report.truncatedFiles).toEqual([
      { path: 'src/big.ts', originalLines: 1000, keptLines: 500 },
    ]);
  });

  it('does NOT truncate a diff at exactly 500 lines (boundary)', () => {
    const diff = makeDiff('src/exact.ts', diffOfLines(500));
    const { diffs, report } = applyTruncation({
      diffs: [diff],
      noiseFilterDropped: [],
      changesResult: EMPTY_CHANGES_RESULT,
    });

    const out = diffs[0];
    expect(out).toBeDefined();
    if (!out) throw new Error('unreachable');
    expect(out.unifiedDiff.split('\n').length).toBe(500);
    expect(report.truncatedFiles).toEqual([]);
  });

  it('does NOT mutate the input array or input FileDiff objects', () => {
    const original = diffOfLines(1000);
    const inputDiff = makeDiff('src/big.ts', original);
    const inputArray = [inputDiff];
    const snapshotUnified = inputDiff.unifiedDiff;
    const snapshotLen = inputArray.length;

    applyTruncation({
      diffs: inputArray,
      noiseFilterDropped: [],
      changesResult: EMPTY_CHANGES_RESULT,
    });

    // Input not mutated.
    expect(inputDiff.unifiedDiff).toBe(snapshotUnified);
    expect(inputArray.length).toBe(snapshotLen);
    expect(inputArray[0]).toBe(inputDiff);
  });
});

// ---------------------------------------------------------------------------
// (b) Global 256 KB byte cap — large files replaced by placeholder
// ---------------------------------------------------------------------------

describe('applyTruncation — global 256 KB byte cap', () => {
  it('replaces the largest unifiedDiff with placeholder until total <= 256 KB', () => {
    // Build a single file whose unifiedDiff exceeds 256 KB on its own.
    // Each char is 1 byte in UTF-8 here, so 300_000 bytes > 262_144 (256 KB).
    const huge = 'x'.repeat(300_000);
    // We need to bypass the per-file line cap on a single-line 300_000-byte
    // string — there is no '\n', so it counts as 1 line and is not truncated
    // per-file. That leaves the global cap to handle it.
    const hugeDiff = makeDiff('assets/huge.txt', huge);
    const smallDiff = makeDiff('src/small.ts', diffOfLines(10));

    const { diffs, report } = applyTruncation({
      diffs: [hugeDiff, smallDiff],
      noiseFilterDropped: [],
      changesResult: EMPTY_CHANGES_RESULT,
    });

    // Huge file got placeholdered.
    const hugeOut = diffs.find((d) => d.path === 'assets/huge.txt');
    expect(hugeOut).toBeDefined();
    if (!hugeOut) throw new Error('unreachable');
    expect(hugeOut.unifiedDiff).toBe('[file truncated for global cap]');

    // Small file preserved.
    const smallOut = diffs.find((d) => d.path === 'src/small.ts');
    expect(smallOut).toBeDefined();
    if (!smallOut) throw new Error('unreachable');
    expect(smallOut.unifiedDiff).toBe(diffOfLines(10));

    // Report records the dropped file.
    expect(report.globallyDroppedFiles).toEqual(['assets/huge.txt']);
    // totalBytes recomputed on the final diffs array and is under cap.
    expect(report.totalBytes).toBeLessThanOrEqual(256 * 1024);
  });

  it('replaces files in DESCENDING size order until under the cap', () => {
    // Three large files, none individually over 256KB, but together over.
    // 100 KB + 100 KB + 100 KB = 300 KB. Replacing the first largest (any 100KB
    // file) drops total to ~200 KB which is under cap, so exactly ONE file
    // should be replaced.
    const a = makeDiff('a.txt', 'a'.repeat(100_000));
    const b = makeDiff('b.txt', 'b'.repeat(100_000));
    const c = makeDiff('c.txt', 'c'.repeat(100_000));

    const { diffs, report } = applyTruncation({
      diffs: [a, b, c],
      noiseFilterDropped: [],
      changesResult: EMPTY_CHANGES_RESULT,
    });

    const droppedCount = diffs.filter(
      (d) => d.unifiedDiff === '[file truncated for global cap]',
    ).length;
    expect(droppedCount).toBe(1);
    expect(report.globallyDroppedFiles.length).toBe(1);
    expect(report.totalBytes).toBeLessThanOrEqual(256 * 1024);
  });

  it('does not run global cap when total <= 256 KB', () => {
    const small1 = makeDiff('a.ts', diffOfLines(10));
    const small2 = makeDiff('b.ts', diffOfLines(10));

    const { diffs, report } = applyTruncation({
      diffs: [small1, small2],
      noiseFilterDropped: [],
      changesResult: EMPTY_CHANGES_RESULT,
    });

    expect(report.globallyDroppedFiles).toEqual([]);
    expect(diffs.every((d) => d.unifiedDiff !== '[file truncated for global cap]')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// (d) NoiseFilter dropped paths propagated into the report
// ---------------------------------------------------------------------------

describe('applyTruncation — NoiseFilter propagation', () => {
  it('copies noise + binary drops to noiseFilteredPaths and over-file-cap to overFileCapPaths', () => {
    const { report } = applyTruncation({
      diffs: [],
      noiseFilterDropped: [
        { path: 'pnpm-lock.yaml', reason: 'noise' },
        { path: 'assets/logo.png', reason: 'binary' },
        { path: 'src/41st.ts', reason: 'over-file-cap' },
        { path: 'src/42nd.ts', reason: 'over-file-cap' },
      ],
      changesResult: EMPTY_CHANGES_RESULT,
    });

    expect(report.noiseFilteredPaths).toEqual([
      { path: 'pnpm-lock.yaml', reason: 'noise' },
      { path: 'assets/logo.png', reason: 'binary' },
    ]);
    expect(report.overFileCapPaths).toEqual(['src/41st.ts', 'src/42nd.ts']);
  });

  it('handles empty noiseFilterDropped without error', () => {
    const { report } = applyTruncation({
      diffs: [],
      noiseFilterDropped: [],
      changesResult: EMPTY_CHANGES_RESULT,
    });

    expect(report.noiseFilteredPaths).toEqual([]);
    expect(report.overFileCapPaths).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// (e) Binary files exempt from line-counting / per-file truncation
// ---------------------------------------------------------------------------

describe('applyTruncation — binary files exempt from per-file line cap', () => {
  it('does not truncate binary files even if their unifiedDiff exceeds 500 lines', () => {
    // diff-builder may emit a short marker string for binary files (e.g. an
    // empty unifiedDiff or "Binary files differ"), but a hypothetical large
    // string should still pass through untouched.
    const binDiff = makeDiff('assets/bin.dat', diffOfLines(1000), { binary: true });
    const { diffs, report } = applyTruncation({
      diffs: [binDiff],
      noiseFilterDropped: [],
      changesResult: EMPTY_CHANGES_RESULT,
    });

    const out = diffs[0];
    expect(out).toBeDefined();
    if (!out) throw new Error('unreachable');
    // Unchanged: same 1000-line content.
    expect(out.unifiedDiff.split('\n').length).toBe(1000);
    expect(out.binary).toBe(true);
    // Not reported as truncated.
    expect(report.truncatedFiles).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// (f, g) changesResult propagation — apiPageLimitReached, pagesFetched, totalEntriesFetched
// ---------------------------------------------------------------------------

describe('applyTruncation — changesResult propagation', () => {
  it('propagates apiPageLimitReached: true through to report', () => {
    const { report } = applyTruncation({
      diffs: [],
      noiseFilterDropped: [],
      changesResult: {
        apiPageLimitReached: true,
        pagesFetched: 3,
        totalEntriesFetched: 6000,
      },
    });

    expect(report.apiPageLimitReached).toBe(true);
    expect(report.pagesFetched).toBe(3);
    expect(report.totalEntriesFetched).toBe(6000);
  });

  it('propagates apiPageLimitReached: false (normal case)', () => {
    const { report } = applyTruncation({
      diffs: [],
      noiseFilterDropped: [],
      changesResult: {
        apiPageLimitReached: false,
        pagesFetched: 1,
        totalEntriesFetched: 12,
      },
    });

    expect(report.apiPageLimitReached).toBe(false);
    expect(report.pagesFetched).toBe(1);
    expect(report.totalEntriesFetched).toBe(12);
  });
});

// ---------------------------------------------------------------------------
// Cross-cut: combined per-file + global + propagation behavior
// ---------------------------------------------------------------------------

describe('applyTruncation — combined behavior', () => {
  it('reports a totalBytes consistent with the final diffs array', () => {
    const a = makeDiff('a.ts', 'hello'); // 5 bytes
    const b = makeDiff('b.ts', 'world!'); // 6 bytes
    const { report } = applyTruncation({
      diffs: [a, b],
      noiseFilterDropped: [],
      changesResult: EMPTY_CHANGES_RESULT,
    });
    expect(report.totalBytes).toBe(11);
  });

  it('applies per-file truncation BEFORE measuring global byte cap', () => {
    // A 1000-line diff where each line is e.g. 50 bytes -> ~50KB raw.
    // After per-file truncation (501 lines), it drops well under global cap.
    // No global drop should occur.
    const line = 'x'.repeat(50);
    const diff = makeDiff('src/big.ts', Array.from({ length: 1000 }, () => line).join('\n'));
    const { diffs, report } = applyTruncation({
      diffs: [diff],
      noiseFilterDropped: [],
      changesResult: EMPTY_CHANGES_RESULT,
    });

    expect(report.truncatedFiles.length).toBe(1);
    expect(report.globallyDroppedFiles).toEqual([]);
    const out = diffs[0];
    expect(out).toBeDefined();
    if (!out) throw new Error('unreachable');
    expect(out.unifiedDiff.split('\n').length).toBe(501);
  });

  it('report has all 8 documented fields even in the empty input case', () => {
    const { report } = applyTruncation({
      diffs: [],
      noiseFilterDropped: [],
      changesResult: EMPTY_CHANGES_RESULT,
    });

    // Field presence — guards against shape regression.
    expect(report).toHaveProperty('truncatedFiles');
    expect(report).toHaveProperty('globallyDroppedFiles');
    expect(report).toHaveProperty('noiseFilteredPaths');
    expect(report).toHaveProperty('overFileCapPaths');
    expect(report).toHaveProperty('apiPageLimitReached');
    expect(report).toHaveProperty('pagesFetched');
    expect(report).toHaveProperty('totalEntriesFetched');
    expect(report).toHaveProperty('totalBytes');
  });
});
