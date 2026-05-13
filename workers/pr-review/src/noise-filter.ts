// NoiseFilter — pre-`getItem` path-stage exclusion of lockfile / generated /
// minified / binary candidates, plus a hard ceiling on the number of files
// pushed downstream to the diff pipeline.
//
// Requirements: 4.2
//
// Why this lives BEFORE `getItem` (and not after):
//
//   Azure DevOps' PR-iteration-changes endpoint can return thousands of
//   entries on large PRs (generated lockfiles, image assets, etc.). The
//   pipeline downstream of this filter calls `getItem` once per surviving
//   change — that's a per-file Azure REST round trip charged against both the
//   200 TSTU/5min rate limit and the worker's 5-minute deadline. Filtering at
//   the `IterationChange[]` stage on `change.item.path` alone keeps every
//   "obviously not worth reviewing" file out of the `getItem` fan-out.
//
// Why patterns are hardcoded (not config):
//
//   design.md NoiseFilter §"Phase 1 ではパターン固定" — Phase 1 deliberately ships
//   a frozen list. Operational logs from real PRs will drive iteration; making
//   this configurable now would just open the bikeshed before we have data.
//
// Purity contract:
//
//   - No I/O, no SDK calls, no time-of-day reads. Pure function over its input.
//   - Does not mutate the input array (tests assert this).
//   - Deterministic: same input → same output.

/**
 * Minimal structural shape of an Azure DevOps `IterationChange` that this
 * filter needs to inspect. Task 2.8 (`azure-devops-types.ts`) will introduce
 * the full `IterationChange` zod schema; once that lands, this local interface
 * is structurally subsumed by it and call sites won't need to change.
 *
 * We only read three things path-stage:
 *   - `item.path`            — for pattern matching
 *   - `item.gitObjectType`   — `'blob'` is reviewable, anything else (tree,
 *                              commit/submodule) is treated as binary
 *   - `changeType`           — kept on the value so downstream consumers
 *                              (diff-builder, rename handling) see it
 *
 * `originalPath` is preserved on rename entries for the same reason.
 */
export interface IterationChangeLike {
  readonly changeType: string;
  readonly originalPath?: string;
  readonly item: {
    readonly path: string;
    readonly gitObjectType?: string;
  };
}

/**
 * Result of `filterIterationChanges`. `dropped[].reason` is the audit trail
 * Req 4.2 expects to surface back into the PR comment and structured log.
 */
export type IterationChangeFiltered = {
  readonly kept: IterationChangeLike[];
  readonly dropped: { path: string; reason: 'noise' | 'binary' | 'over-file-cap' }[];
};

/**
 * Default cap on the number of files forwarded to the diff pipeline. Sized to
 * the typical "reviewable" PR; design.md picks 40 as a Phase 1 starting point
 * (cf. NoiseFilter Service Interface).
 */
const DEFAULT_FILE_CAP = 40;

const CHANGE_TYPE_PRIORITY = new Map<string, number>([
  ['add', 0],
  ['edit', 1],
  ['rename', 2],
  ['delete', 3],
]);

// ---------------------------------------------------------------------------
// Noise pattern matching
// ---------------------------------------------------------------------------

// Image / binary asset extensions. Listed in design.md NoiseFilter §1.
// Matched case-insensitively against the path tail.
const NOISE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.pdf', '.svg', '.zip'] as const;

// Filenames that are themselves package-manager lockfiles regardless of
// directory. The `**/*.lock` glob is handled by the generic `.lock` suffix
// check below; these three are called out explicitly because their names
// don't end in `.lock`.
const LOCK_FILENAMES = new Set(['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock']);

// Directory segments whose presence anywhere in the path marks the file as
// noise. We match on `/seg/` so we don't accidentally hit `dist-something/`.
const NOISE_DIR_SEGMENTS = ['/node_modules/', '/dist/', '/build/', '/__snapshots__/'];

// `foo.min.js`, `bar.min.css`, `baz.min.mjs`, etc.
// `\.min\.[a-z0-9]+$` matches the literal `.min.<ext>` at end of path,
// case-insensitive (so `.MIN.JS` is also caught — rare, but cheap).
const MINIFIED_RE = /\.min\.[a-z0-9]+$/i;

/**
 * Decide if a `path` matches any of the hardcoded noise patterns. Pure
 * string-level check — no fs access, no glob library.
 *
 * The 17 patterns enforced (design.md NoiseFilter section 1):
 *   1. `(any)/*.lock`             -> endsWith('.lock')
 *   2. `(any)/pnpm-lock.yaml`     -> basename === 'pnpm-lock.yaml'
 *   3. `(any)/package-lock.json`  -> basename === 'package-lock.json'
 *   4. `(any)/yarn.lock`          -> basename === 'yarn.lock' (also matches #1)
 *   5. `(any)/*.min.<ext>`        -> MINIFIED_RE
 *   6. `(any)/node_modules/(any)` -> path contains '/node_modules/'
 *   7. `(any)/dist/(any)`         -> path contains '/dist/'
 *   8. `(any)/build/(any)`        -> path contains '/build/'
 *   9. `(any)/*.snap`             -> endsWith('.snap')
 *  10. `(any)/__snapshots__/(any)` -> path contains '/__snapshots__/'
 *  11-17. binary asset exts: .png .jpg .jpeg .gif .pdf .svg .zip
 */
function isNoisePath(rawPath: string): boolean {
  // Normalize to leading-slash form so substring checks for directory segments
  // (`/dist/`, `/build/`, etc.) work even when the API returns paths without
  // a leading slash. We don't mutate the input; the normalized copy is local.
  const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  const lower = path.toLowerCase();

  // Cheap extension/suffix checks first.
  if (lower.endsWith('.lock')) return true;
  if (lower.endsWith('.snap')) return true;
  for (const ext of NOISE_EXTENSIONS) {
    if (lower.endsWith(ext)) return true;
  }

  // Minified bundle pattern.
  if (MINIFIED_RE.test(path)) return true;

  // Directory-segment checks.
  for (const seg of NOISE_DIR_SEGMENTS) {
    if (lower.includes(seg)) return true;
  }

  // Explicit lockfile basenames (handles cases #2-#4 where the file is not
  // named `*.lock`).
  const lastSlash = path.lastIndexOf('/');
  const basename = lastSlash >= 0 ? path.slice(lastSlash + 1) : path;
  if (LOCK_FILENAMES.has(basename)) return true;

  return false;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Filter an array of `IterationChangeLike` entries down to what should
 * actually be fed into the `getItem` + diff pipeline.
 *
 * Algorithm (single pass, input-order preserving):
 *
 *   1. For each entry, check `item.gitObjectType`. Anything not `'blob'`
 *      (tree, commit/submodule, or missing) is dropped immediately with
 *      `reason: 'binary'`. These cannot be diffed as text and would just
 *      burn `getItem` calls.
 *
 *   2. Otherwise, check `item.path` against the hardcoded noise pattern set
 *      (see `isNoisePath`). Matches drop with `reason: 'noise'`.
 *
 *   3. Surviving entries are sorted by change type priority, preserving input
 *      order within the same type.
 *
 *   4. If `kept.length > fileCap`, slice the first `fileCap` entries back
 *      into `kept` and move the tail into `dropped` with
 *      `reason: 'over-file-cap'`. Input order is preserved so downstream
 *      logs and PR comments name the same files deterministically per run.
 *
 * Change-type priority is add → edit → rename → delete → unknown. This keeps
 * cap selection deterministic while avoiding alphabetical surprises.
 */
export function filterIterationChanges(
  changes: IterationChangeLike[],
  opts?: { fileCap?: number },
): IterationChangeFiltered {
  const fileCap = opts?.fileCap ?? DEFAULT_FILE_CAP;

  const survivors: { change: IterationChangeLike; index: number }[] = [];
  const dropped: { path: string; reason: 'noise' | 'binary' | 'over-file-cap' }[] = [];

  for (const [index, change] of changes.entries()) {
    const path = change.item.path;

    // (Step 1) gitObjectType-based binary skip. Anything not 'blob' is
    // structurally not a reviewable file in Git's object model.
    if (change.item.gitObjectType !== undefined && change.item.gitObjectType !== 'blob') {
      // Path-noise patterns take precedence so paths like `/dist/output`
      // (gitObjectType: 'tree') are surfaced under their more descriptive
      // 'noise' bucket. This matches the test contract in (d) where a
      // `/dist/*` tree may be reported as either reason.
      if (isNoisePath(path)) {
        dropped.push({ path, reason: 'noise' });
      } else {
        dropped.push({ path, reason: 'binary' });
      }
      continue;
    }

    // (Step 2) path-pattern noise.
    if (isNoisePath(path)) {
      dropped.push({ path, reason: 'noise' });
      continue;
    }

    // (Step 3) survivor — collect it (subject to type ordering + cap below).
    survivors.push({ change, index });
  }

  const ordered = [...survivors].sort((a, b) => {
    const aPriority = CHANGE_TYPE_PRIORITY.get(a.change.changeType) ?? Number.MAX_SAFE_INTEGER;
    const bPriority = CHANGE_TYPE_PRIORITY.get(b.change.changeType) ?? Number.MAX_SAFE_INTEGER;
    return aPriority - bPriority || a.index - b.index;
  });

  const kept = ordered.map((entry) => entry.change);

  // (Step 4) enforce fileCap on the ordered survivors. Anything beyond the cap is
  // dropped as `over-file-cap`. Negative or zero caps behave correctly here
  // (slice(0, 0) = []; slice(0) = all).
  if (kept.length > fileCap) {
    const overflow = kept.splice(fileCap);
    for (const change of overflow) {
      dropped.push({ path: change.item.path, reason: 'over-file-cap' });
    }
  }

  return { kept, dropped };
}
