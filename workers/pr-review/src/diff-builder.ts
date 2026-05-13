// DiffBuilder — build rename-aware unified diffs from `IterationChange`
// entries + base/target content resolvers.
//
// Task 2.9 — diff-builder boundary.
// Requirements covered:
//   - Req 3.2: Worker reads the iteration diff at SOURCE_COMMIT. This
//     module is the single place that turns the per-file change list
//     (from `azure-devops-client`) + the per-side `GitItem` content
//     (also from `azure-devops-client`) into a normalized `FileDiff[]`
//     that downstream noise-filter / truncation / prompt-builder
//     consume. The unified diff is a `diff` package `createPatch` result
//     so the prompt-builder can pass it through to Claude verbatim.
//
// Why a callback-based interface (`resolveBase` / `resolveTarget`):
//
//   Different change types fetch content from different commits/paths:
//     - edit:    base = sourceCommit:path,        target = targetCommit:path
//     - add:     base = null,                     target = targetCommit:path
//     - delete:  base = sourceCommit:path,        target = null
//     - rename:  base = sourceCommit:originalPath, target = targetCommit:path
//   Encoding that logic here (with hardcoded Azure REST URLs) would tightly
//   couple this pure module to the network layer and make unit testing
//   require an Azure mock. Instead, the caller (azure-devops-client) owns
//   the URL-construction logic and passes per-change closures.
//
// Purity contract:
//
//   - No network, no SDK calls, no time-of-day reads.
//   - Only side effect is invoking the caller-provided async resolvers.
//   - Output order matches input `changes` order — callers rely on this
//     for downstream noise-filter / truncation pairing with the upstream
//     `IterationChangesResult.entries` order.
//
// Binary handling:
//
//   We first treat `item.gitObjectType !== undefined && !== 'blob'` as
//   non-textual before fetching content. For blob items, we also inspect the
//   resolved `ItemContent` metadata and file extension before building a patch.
//   Binary entries:
//     - skip BOTH resolver calls (saves a network round trip against an
//       un-diffable non-blob),
//     - emit `binary: true` with an empty `unifiedDiff`,
//     - never set `originalPath` (rename + binary is degenerate; the
//       prompt-builder + truncation downstream don't need it).

import { createPatch } from 'diff';

import type { ItemContent, IterationChange } from './azure-devops-types.js';

// ---------------------------------------------------------------------------
// Public types — design.md DiffBuilder §"FileDiff"
// ---------------------------------------------------------------------------

/**
 * Per-file diff payload — one entry per `IterationChange`. Consumed by
 * noise-filter (task 2.4 already in tree), truncation (task 2.5), and
 * prompt-builder (task 2.7).
 *
 * Field semantics:
 *   - `path`         — target-side path (post-rename for renames). Used
 *                      as the diff header filename and as the stable
 *                      identifier downstream.
 *   - `originalPath` — base-side path; ONLY set when `changeType ===
 *                      'rename'`. For add/edit/delete/binary it is
 *                      `undefined` so prompt-builder doesn't have to
 *                      special-case stale fields.
 *   - `changeType`   — verbatim from `IterationChange.changeType` so
 *                      downstream consumers can group / filter.
 *   - `unifiedDiff`  — exact output of `diff` package's `createPatch`.
 *                      Empty string when `binary: true`.
 *   - `binary`       — `true` iff the upstream `item.gitObjectType` is
 *                      defined and not `'blob'`. Resolvers are NOT
 *                      called in this case.
 */
export interface FileDiff {
  readonly path: string;
  readonly originalPath?: string;
  readonly changeType: string;
  readonly unifiedDiff: string;
  readonly binary: boolean;
}

/** Resolver callback signature: returns content for one side of one change. */
export type ContentResolver = (change: IterationChange) => Promise<ItemContent | null>;

/** Input to `buildFileDiffs`. */
export interface BuildFileDiffsInput {
  readonly changes: readonly IterationChange[];
  readonly resolveBase: ContentResolver;
  readonly resolveTarget: ContentResolver;
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

/**
 * Decide whether an `IterationChange` is binary (non-text).
 *
 * The Azure iteration-changes payload sets `item.gitObjectType` to
 * `'blob'` for files. Anything else — `'commit'` (submodule), `'tree'`
 * (directory; shouldn't appear in a change list but defensive), or any
 * future addition — is treated as binary because we cannot construct a
 * textual unified diff for it.
 *
 * If `gitObjectType` is `undefined` we assume blob (Azure occasionally
 * omits the field for plain file edits in older API versions). This
 * matches the conservative "treat as textual unless told otherwise"
 * stance used in `noise-filter.ts`.
 */
function isBinaryChange(change: IterationChange): boolean {
  const t = change.item.gitObjectType;
  return t !== undefined && t !== 'blob';
}

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.pdf',
  '.svg',
  '.zip',
  '.ico',
  '.webp',
  '.woff',
  '.woff2',
]);

function hasBinaryExtension(path: string): boolean {
  const lower = path.toLowerCase();
  for (const ext of BINARY_EXTENSIONS) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

function isBinaryContent(content: ItemContent | null): boolean {
  if (content === null) return false;

  const encoding = content.contentMetadata?.encoding;
  if (encoding !== undefined && encoding !== 65001) return true;

  const contentType = content.contentMetadata?.contentType?.toLowerCase();
  if (
    contentType !== undefined &&
    (contentType.startsWith('image/') ||
      contentType === 'application/octet-stream' ||
      contentType === 'application/pdf' ||
      contentType === 'application/zip')
  ) {
    return true;
  }

  return content.content.includes('\0');
}

/**
 * Build unified diffs for an ordered list of iteration changes.
 *
 * For each change (in input order):
 *   1. If binary → emit a placeholder FileDiff (no resolver calls).
 *   2. Otherwise call `resolveBase(change)` and `resolveTarget(change)`
 *      IN PARALLEL via `Promise.all`. Each may resolve to `null`, which
 *      is substituted with `''` before feeding into `createPatch`.
 *   3. The diff header filename is the target-side `change.item.path`.
 *      For renames the rename relationship is captured by the
 *      `originalPath` field on the returned `FileDiff` (and surfaced in
 *      the PR comment by prompt-builder), not by embedding `old -> new`
 *      in the patch filename — keeps the patch parsable by standard
 *      tooling.
 *   4. `originalPath` is set on the returned `FileDiff` ONLY when
 *      `changeType === 'rename'`; for all other change types it is
 *      omitted so consumers never see a stale value.
 *
 * Returned array length === input array length. Order matches input order.
 */
export async function buildFileDiffs(input: BuildFileDiffsInput): Promise<FileDiff[]> {
  const { changes, resolveBase, resolveTarget } = input;

  // Map each change to a Promise<FileDiff>, then await ALL with
  // Promise.all. This:
  //   (a) preserves input order (Promise.all is order-stable),
  //   (b) runs cross-change resolution in parallel — base/target per
  //       change are also parallel via the inner Promise.all.
  //   (c) propagates the first rejection up to the caller, matching
  //       the worker's overall fail-fast semantics on unrecoverable
  //       Azure errors.
  const diffs = await Promise.all(
    changes.map(async (change): Promise<FileDiff> => {
      const path = change.item.path;
      const changeType = change.changeType;
      const isRename = changeType === 'rename';

      // Binary short-circuit: no content fetch, no createPatch call.
      if (isBinaryChange(change)) {
        return {
          path,
          changeType,
          unifiedDiff: '',
          binary: true,
        };
      }

      // Textual case: fetch both sides in parallel.
      const [baseContent, targetContent] = await Promise.all([
        resolveBase(change),
        resolveTarget(change),
      ]);

      if (
        hasBinaryExtension(path) ||
        isBinaryContent(baseContent) ||
        isBinaryContent(targetContent)
      ) {
        return {
          path,
          changeType,
          unifiedDiff: '',
          binary: true,
        };
      }

      const oldText = baseContent?.content ?? '';
      const newText = targetContent?.content ?? '';
      const unifiedDiff = createPatch(path, oldText, newText);

      // Only attach originalPath for renames. For add/edit/delete we
      // leave the property off entirely (vs setting to `undefined`) so
      // consumers using `'originalPath' in diff` get the right answer.
      if (isRename && change.originalPath !== undefined) {
        return {
          path,
          originalPath: change.originalPath,
          changeType,
          unifiedDiff,
          binary: false,
        };
      }

      return {
        path,
        changeType,
        unifiedDiff,
        binary: false,
      };
    }),
  );

  return diffs;
}
