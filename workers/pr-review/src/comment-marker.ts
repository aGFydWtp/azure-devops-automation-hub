// CommentMarker — HTML-comment marker embedded in Azure DevOps PR review
// comments so that re-runs of the worker (same `CORRELATION_ID`) can detect
// their own previously-posted comment thread and skip re-posting.
//
// Requirements: 1.4, 7.3
//
// Why HTML comment:
//
//   Azure DevOps renders PR comments as Markdown. An HTML comment
//   (`<!-- ... -->`) is invisible in the rendered view but preserved verbatim
//   in the raw comment text returned by the comments API. That lets us embed
//   a machine-readable correlation ID without polluting the human-readable
//   review.
//
// Why the body comes first, marker last:
//
//   The marker is an implementation detail — reviewers read the body. Placing
//   the marker on the final line of the comment keeps the diff between
//   `wrapWithMarker(body, id)` and `body` trivial (one trailing line) and
//   keeps `endsWith(MARKER_PREFIX...)` an O(1) sentinel test.
//
// Format contract:
//
//   `<!-- pr-review-worker:correlation-id=<id> -->`
//
//   - Exactly one space before `-->`.
//   - `<id>` is a single non-whitespace token (alphanumeric + `-` etc.).
//   - Empty `<id>` is invalid and must NOT be extracted (defensive parsing —
//     Req 7.3 expects positive detection only on well-formed markers).
//
// Purity contract:
//
//   - No I/O, no time-of-day reads. Pure functions over their inputs.
//   - `extractCorrelationIds` does not mutate its input string (strings are
//     immutable in JS — this is a property of the language, but we also
//     don't call any side-effecting APIs).
//   - Deterministic: same input → same output.

/**
 * Opening portion of the marker (everything before the correlation-id value).
 * Exported so other modules / debugging tools can grep raw PR comments for
 * the marker without re-deriving the string.
 *
 * Closing portion is `MARKER_SUFFIX` (`' -->'` — note the leading space, which
 * is part of the contract). Splitting prefix/suffix lets `wrapWithMarker`
 * concatenate cleanly without ever inlining the literal twice.
 */
export const MARKER_PREFIX = '<!-- pr-review-worker:correlation-id=';
const MARKER_SUFFIX = ' -->';

/**
 * Regex used by `extractCorrelationIds`.
 *
 *   - `<!-- pr-review-worker:correlation-id=` — literal opening (matches
 *     `MARKER_PREFIX`; the literal duplication is unavoidable since regex
 *     source has to be a literal at parse time).
 *   - `([^\s>]+)` — captured correlation-id value: one or more characters
 *     that are NOT whitespace and NOT `>`. The `>` exclusion is a defensive
 *     guard against malformed markers like `<!-- ...id=> -->` (zero-length
 *     values are also rejected since `+` requires ≥1 character).
 *   - ` -->` — exactly one space then the closing. Rejects `id=value-->`
 *     (no separator) and `id=value  -->` (the second space would force the
 *     captured group to extend into whitespace, which `[^\s>]+` forbids,
 *     causing the overall match to fail).
 *
 * The `g` flag drives `matchAll` so we find every marker in a multi-marker
 * comment thread snapshot.
 */
const MARKER_RE = /<!-- pr-review-worker:correlation-id=([^\s>]+) -->/g;

/**
 * Append the correlation-id marker to a PR-comment body.
 *
 * The result is `body + '\n' + MARKER_PREFIX + correlationId + MARKER_SUFFIX`.
 * The leading newline keeps the marker on its own line in the raw comment
 * text. Markdown renderers strip the HTML comment from the rendered view, so
 * reviewers see only `body`.
 *
 * @example
 *   wrapWithMarker('LGTM', 'run-2024-001')
 *   // → 'LGTM\n<!-- pr-review-worker:correlation-id=run-2024-001 -->'
 */
export function wrapWithMarker(body: string, correlationId: string): string {
  return `${body}\n${MARKER_PREFIX}${correlationId}${MARKER_SUFFIX}`;
}

/**
 * Extract every well-formed correlation-id marker from a piece of comment
 * content. Order of returned IDs matches order of appearance in the input.
 *
 * Well-formed = matches `MARKER_RE`:
 *   - non-empty value
 *   - no whitespace inside the value
 *   - exactly one space before the closing `-->`
 *
 * Malformed markers (empty value, missing closing, embedded whitespace,
 * missing separator) yield no entry — Req 7.3 wants only confirmed hits.
 *
 * @example
 *   extractCorrelationIds('a <!-- ...id=A --> b <!-- ...id=B -->')
 *   // → ['A', 'B']
 *   extractCorrelationIds('nothing here')  // → []
 */
export function extractCorrelationIds(content: string): string[] {
  const ids: string[] = [];
  // `matchAll` returns an iterator of RegExpMatchArray; `m[1]` is the
  // captured value. The `g` flag on MARKER_RE is required for matchAll.
  for (const m of content.matchAll(MARKER_RE)) {
    const value = m[1];
    if (value !== undefined && value.length > 0) {
      ids.push(value);
    }
  }
  return ids;
}
