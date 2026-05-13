// Truncation — per-file line cap + global byte cap + Azure-API page-limit
// propagation. Produces a single `TruncationReport` that the PromptBuilder
// passes to Claude AND the PR-comment writer surfaces back to humans, so the
// reviewer is never silently working from a partial diff.
//
// Requirements: 4.2, 9.4
//
// Why this lives between `diff-builder` and `prompt-builder`:
//
//   The Claude prompt has two hard ceilings: per-file readability (a 10k-line
//   diff drowns the model) and overall budget (256KB after which prompt
//   construction overruns Azure comment posting and Claude latency). NoiseFilter
//   removes obviously-not-worth-reviewing files upstream; this module is the
//   second line of defense, applied to whatever `getItem` + `diff-builder` did
//   produce.
//
// Why per-file cap runs BEFORE global cap:
//
//   Per-file truncation is cheap and predictable (we always keep head+tail of
//   each file, never lose a file outright at this stage). Running it first
//   minimizes how much work the global cap has to do, and ensures the global
//   cap's "drop largest first" heuristic doesn't waste capacity on a single
//   pathological diff that would have been compressed anyway.
//
// Purity contract:
//
//   - No I/O, no SDK calls, no time-of-day reads. Pure function over its input.
//   - Does NOT mutate the input array or input objects (tests assert this).
//   - Deterministic: same input → same output.
//   - No external dependencies — `Buffer.byteLength` is Node built-in.

// ---------------------------------------------------------------------------
// Constants — design.md Truncation §"per-file line cap" / "global byte cap"
// ---------------------------------------------------------------------------

/** Per-file line count above which we collapse the middle. */
const PER_FILE_LINE_CAP = 500;
/** Lines preserved from the head of each over-cap file. */
const KEEP_HEAD = 250;
/** Lines preserved from the tail of each over-cap file. */
const KEEP_TAIL = 250;
/** Global byte ceiling across ALL `unifiedDiff` strings, post per-file cap. */
const GLOBAL_BYTE_CAP = 256 * 1024;

/** Placeholder substituted for `unifiedDiff` when a file is globally dropped. */
const GLOBAL_DROP_PLACEHOLDER = '[file truncated for global cap]';

// ---------------------------------------------------------------------------
// Local minimal interfaces
// ---------------------------------------------------------------------------
//
// These are intentionally structural / minimal so they're forward-compatible
// with the canonical types defined by sibling modules:
//
//   - `FileDiffLike` is structurally compatible with task 2.9 `diff-builder`'s
//     `FileDiff` (path, optional originalPath on renames, changeType,
//     unifiedDiff string, binary flag).
//   - `NoiseFilterDroppedEntry` matches `IterationChangeFiltered.dropped[i]`
//     from task 2.4 `noise-filter`.
//   - `ChangesResultLike` is the subset of task 2.8 `azure-devops-client`'s
//     `IterationChangesResult` that this module needs to copy through.
//
// Once those tasks land with their official types, this module's call sites
// stay binary-compatible because we only depend on the public fields named
// here, not on nominal type identity.

/** Per-file diff payload — structurally compatible with `FileDiff` (task 2.9). */
export interface FileDiffLike {
  readonly path: string;
  readonly originalPath?: string;
  readonly changeType: string;
  readonly unifiedDiff: string;
  readonly binary: boolean;
}

/**
 * One entry of `IterationChangeFiltered.dropped` from `noise-filter`. The
 * `reason` discriminator lets us split into `noiseFilteredPaths` (noise/binary)
 * versus `overFileCapPaths` (file-count cap overflow) per design.md.
 */
export interface NoiseFilterDroppedEntry {
  readonly path: string;
  readonly reason: 'noise' | 'binary' | 'over-file-cap';
}

/**
 * Subset of `IterationChangesResult` (task 2.8) we copy through to the report.
 * `apiPageLimitReached: true` means Azure's PR-iteration-changes pagination
 * hit `MAX_CHANGES_PAGES` (3) before the API returned its last page, so the
 * downstream diffs are an under-count of the real PR.
 */
export interface ChangesResultLike {
  readonly apiPageLimitReached: boolean;
  readonly pagesFetched: number;
  readonly totalEntriesFetched: number;
}

// ---------------------------------------------------------------------------
// TruncationReport — design.md Truncation Service Interface
// ---------------------------------------------------------------------------

/**
 * Audit record of every reason a downstream consumer might be seeing a partial
 * picture of the PR. PromptBuilder weaves this into Claude's user message and
 * the comment-marker writer surfaces it in the PR comment body (Req 4.2).
 *
 * Field-by-field rationale:
 *
 *   - `truncatedFiles`: files whose `unifiedDiff` was collapsed to head+tail.
 *     `originalLines` is the pre-truncation line count; `keptLines` is the
 *     literal `KEEP_HEAD + KEEP_TAIL` total (excluding the marker line).
 *   - `globallyDroppedFiles`: files replaced with the placeholder string
 *     because total bytes exceeded the global cap.
 *   - `noiseFilteredPaths`: NoiseFilter drops with `reason: 'noise' | 'binary'`
 *     copied through with their reason preserved — Claude's prompt benefits
 *     from knowing whether the file was skipped because it's a lockfile or
 *     because it's a tree/submodule (different review semantics).
 *   - `overFileCapPaths`: NoiseFilter drops with `reason: 'over-file-cap'` —
 *     these were potentially-reviewable files that didn't make the cut due to
 *     the file count ceiling. Separated from `noiseFilteredPaths` because the
 *     remediation is different (raise cap vs. fix noise patterns).
 *   - `apiPageLimitReached`, `pagesFetched`, `totalEntriesFetched`: verbatim
 *     copies of `IterationChangesResult` fields, so the entire "why is this
 *     partial" story lives in one report object.
 *   - `totalBytes`: post-truncation total byte size of all `unifiedDiff`
 *     strings, useful for observability and asserting the global cap held.
 */
export type TruncationReport = {
  readonly truncatedFiles: { path: string; originalLines: number; keptLines: number }[];
  readonly globallyDroppedFiles: string[];
  readonly noiseFilteredPaths: { path: string; reason: 'noise' | 'binary' }[];
  readonly overFileCapPaths: string[];
  readonly apiPageLimitReached: boolean;
  readonly pagesFetched: number;
  readonly totalEntriesFetched: number;
  readonly totalBytes: number;
};

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Apply per-file and global truncation to a set of `FileDiff` entries and
 * produce both the post-truncation diffs and a unified `TruncationReport`.
 *
 * Algorithm:
 *
 *   1. **Per-file line cap**: for each non-binary diff, if line count exceeds
 *      `PER_FILE_LINE_CAP` (500), replace `unifiedDiff` with:
 *
 *          <head 250 lines>
 *          [... truncated N lines ...]      (N = original - 500)
 *          <tail 250 lines>
 *
 *      producing exactly 501 lines. Binary diffs are passed through unchanged
 *      because their `unifiedDiff` is a diff-builder-emitted marker, not real
 *      diff content — counting / collapsing its lines would be meaningless.
 *      Record each truncated file in `truncatedFiles`.
 *
 *   2. **Global byte cap**: compute total UTF-8 byte size of all `unifiedDiff`
 *      strings post-step-1. While total > `GLOBAL_BYTE_CAP` (256 KB), replace
 *      the currently-largest remaining `unifiedDiff` with the placeholder
 *      `[file truncated for global cap]`. This is the "drop largest first"
 *      heuristic from design.md: it removes the most bytes per replacement,
 *      converging to under-cap in the fewest steps. Record each replaced path
 *      in `globallyDroppedFiles`.
 *
 *   3. **Pass-through fields**: copy `noiseFilterDropped` into the report
 *      split by `reason`, and copy `changesResult.apiPageLimitReached /
 *      pagesFetched / totalEntriesFetched` verbatim.
 *
 *   4. **Final accounting**: compute `totalBytes` over the final `diffs`
 *      array for observability.
 *
 * Immutability:
 *
 *   The input `diffs` array is not mutated. We always return a new array,
 *   with new FileDiff objects for the files that got transformed. Files that
 *   didn't get touched are still returned as new objects (shallow copy) for
 *   uniformity — this keeps consumers' identity assumptions simple, while
 *   the contract test only asserts the input objects aren't mutated.
 */
export function applyTruncation(args: {
  diffs: readonly FileDiffLike[];
  noiseFilterDropped: readonly NoiseFilterDroppedEntry[];
  changesResult: ChangesResultLike;
}): { diffs: FileDiffLike[]; report: TruncationReport } {
  const { diffs, noiseFilterDropped, changesResult } = args;

  // ---- Step 1: per-file line cap (binary diffs exempt) -------------------
  const truncatedFiles: { path: string; originalLines: number; keptLines: number }[] = [];
  // Build a new array of (potentially new) FileDiff objects. We never mutate
  // the caller's objects; truncated files get a fresh object with the new
  // unifiedDiff, untouched files get a shallow copy.
  const working: FileDiffLike[] = diffs.map((d) => {
    if (d.binary) {
      // Binary files pass through unchanged (and are exempt from line count).
      return { ...d };
    }
    const lines = d.unifiedDiff.split('\n');
    if (lines.length <= PER_FILE_LINE_CAP) {
      return { ...d };
    }
    // Truncate: head 250 + marker + tail 250 = 501 lines.
    const head = lines.slice(0, KEEP_HEAD);
    const tail = lines.slice(lines.length - KEEP_TAIL);
    const truncatedCount = lines.length - KEEP_HEAD - KEEP_TAIL;
    const newUnified = [...head, `[... truncated ${truncatedCount} lines ...]`, ...tail].join('\n');
    truncatedFiles.push({
      path: d.path,
      originalLines: lines.length,
      keptLines: KEEP_HEAD + KEEP_TAIL,
    });
    return { ...d, unifiedDiff: newUnified };
  });

  // ---- Step 2: global byte cap (drop largest first) ----------------------
  const globallyDroppedFiles: string[] = [];
  let totalBytes = working.reduce((sum, d) => sum + Buffer.byteLength(d.unifiedDiff, 'utf8'), 0);
  // Defensive `safety` bound: a file count > 0 always converges because every
  // iteration replaces an N-byte string with the small placeholder, strictly
  // reducing `totalBytes`. The `safety` is here only to make accidental
  // infinite loops (e.g. if `working` is mutated unexpectedly) impossible.
  let safety = working.length + 1;
  while (totalBytes > GLOBAL_BYTE_CAP && safety > 0) {
    safety -= 1;
    // Find the index of the largest still-non-placeholder unifiedDiff.
    let largestIdx = -1;
    let largestBytes = -1;
    for (let i = 0; i < working.length; i += 1) {
      const entry = working[i];
      if (!entry) continue;
      if (entry.unifiedDiff === GLOBAL_DROP_PLACEHOLDER) continue;
      const bytes = Buffer.byteLength(entry.unifiedDiff, 'utf8');
      if (bytes > largestBytes) {
        largestBytes = bytes;
        largestIdx = i;
      }
    }
    if (largestIdx < 0) break; // Nothing left to drop.
    const entry = working[largestIdx];
    if (!entry) break;
    // Replace with placeholder.
    working[largestIdx] = { ...entry, unifiedDiff: GLOBAL_DROP_PLACEHOLDER };
    globallyDroppedFiles.push(entry.path);
    totalBytes -= largestBytes;
    totalBytes += Buffer.byteLength(GLOBAL_DROP_PLACEHOLDER, 'utf8');
  }

  // ---- Step 3: split NoiseFilter dropped by reason -----------------------
  const noiseFilteredPaths: { path: string; reason: 'noise' | 'binary' }[] = [];
  const overFileCapPaths: string[] = [];
  for (const entry of noiseFilterDropped) {
    if (entry.reason === 'over-file-cap') {
      overFileCapPaths.push(entry.path);
    } else {
      // 'noise' or 'binary' — preserve the discriminator so the prompt /
      // PR comment can render a more informative reason.
      noiseFilteredPaths.push({ path: entry.path, reason: entry.reason });
    }
  }

  // ---- Step 4: assemble final report ------------------------------------
  // Recompute totalBytes on the FINAL working array for the report. We've been
  // tracking it during step 2, but recomputing once is cheap and removes any
  // arithmetic-drift risk.
  const finalTotalBytes = working.reduce(
    (sum, d) => sum + Buffer.byteLength(d.unifiedDiff, 'utf8'),
    0,
  );

  const report: TruncationReport = {
    truncatedFiles,
    globallyDroppedFiles,
    noiseFilteredPaths,
    overFileCapPaths,
    apiPageLimitReached: changesResult.apiPageLimitReached,
    pagesFetched: changesResult.pagesFetched,
    totalEntriesFetched: changesResult.totalEntriesFetched,
    totalBytes: finalTotalBytes,
  };

  return { diffs: working, report };
}
