import { createHash } from 'node:crypto';
import type { CanonicalEvent as CanonicalEventType } from '../canonical-event.js';

/**
 * Worker-side **defense-in-depth** test fixtures (Requirement 11.4 /
 * design.md "File Structure Plan" line 267 / "Components and Interfaces" line
 * 652).
 *
 * ### Defense-in-depth context note
 *
 * 本基盤の重複起動抑止 contract(Req 4.2 / 4.4 / 9.4)は **Router 6h Powertools
 * Idempotency + Dispatcher 14d Powertools Idempotency + CodeBuild StartBuild
 * `idempotencyToken=correlationId`** の三層で完結している(design.md
 * "Boundary Commitments" line 46 / "Requirement Mapping" line 786 / line
 * 1241)。本 fixtures は worker spec が `CORRELATION_ID` ベースの
 * defense-in-depth(Azure DevOps API 副作用 — comment 二重投稿、Work Item
 * 二重更新 — の保護)を実装する際の **検証補助** として提供される(design.md
 * "Boundary Commitments" line 47: 「Worker 側 `CORRELATION_ID` 利用は
 * defense-in-depth(本 spec の前提条件ではない)」)。
 *
 * **本 fixtures は本基盤の正常動作の前提条件ではない**。
 *
 * ### Usage
 *
 * Worker spec のテストコードから cross-package import:
 *
 * ```ts
 * import {
 *   CanonicalEvent,
 *   PR_FIXTURE,
 *   fixedCorrelationId,
 * } from "@event-router/shared";
 *
 * const event = CanonicalEvent.parse({
 *   ...PR_FIXTURE,
 *   correlationId: fixedCorrelationId("my-test-case"),
 * });
 * ```
 *
 * @see {@link CanonicalEventType} — fixtures conform to this zod-inferred type
 *      (design.md "Data Models" line 1054-1095).
 */

// `CanonicalEvent` zod schema lives in `../canonical-event.ts` and is the only
// authority on the message shape. These fixtures are typed against the
// inferred type so that any drift in the schema (e.g., a new required field)
// breaks fixture compilation rather than silently shipping invalid handoff
// helpers to worker specs.

/**
 * Well-formed `pull_request` CanonicalEvent fixture
 * (eventType `git.pullrequest.updated`).
 *
 * Defense-in-depth note: see module-level JSDoc. Worker tests asserting
 * CORRELATION_ID-based dedup of Azure DevOps comment side-effects can use
 * this fixture as the canonical input shape; the platform's own dedup
 * contract does not depend on those assertions.
 */
export const PR_FIXTURE: CanonicalEventType = {
  schemaVersion: '1',
  correlationId: fixedCorrelationId('pr-fixture'),
  traceId: fixedTraceId('pr-fixture'),
  eventType: 'git.pullrequest.updated',
  organization: 'contoso',
  project: 'web-app',
  receivedAt: '2026-05-08T12:34:56.000Z',
  routing: {
    logicalRouteId: 'pr-review',
  },
  resource: {
    kind: 'pull_request',
    repositoryId: 'repo-uuid-1',
    pullRequestId: 42,
    sourceCommit: 'abc1234567890',
  },
};

/**
 * Well-formed `work_item` CanonicalEvent fixture (eventType
 * `workitem.updated`).
 *
 * Defense-in-depth note: see module-level JSDoc. Worker tests asserting
 * CORRELATION_ID-based dedup of Work Item update side-effects can use this
 * fixture as the canonical input shape; the platform's own dedup contract
 * does not depend on those assertions.
 */
export const WORK_ITEM_FIXTURE: CanonicalEventType = {
  schemaVersion: '1',
  correlationId: fixedCorrelationId('work-item-fixture'),
  traceId: fixedTraceId('work-item-fixture'),
  eventType: 'workitem.updated',
  organization: 'contoso',
  project: 'web-app',
  receivedAt: '2026-05-08T12:34:56.000Z',
  routing: {
    logicalRouteId: 'work-item-classifier',
  },
  resource: {
    kind: 'work_item',
    workItemId: 9001,
    revision: 7,
  },
};

/**
 * Well-formed `build` CanonicalEvent fixture (eventType `build.complete`).
 *
 * Defense-in-depth note: see module-level JSDoc. Worker tests asserting
 * CORRELATION_ID-based dedup of build-completion side-effects can use this
 * fixture as the canonical input shape; the platform's own dedup contract
 * does not depend on those assertions.
 */
export const BUILD_FIXTURE: CanonicalEventType = {
  schemaVersion: '1',
  correlationId: fixedCorrelationId('build-fixture'),
  traceId: fixedTraceId('build-fixture'),
  eventType: 'build.complete',
  organization: 'contoso',
  project: 'web-app',
  receivedAt: '2026-05-08T12:34:56.000Z',
  routing: {
    logicalRouteId: 'build-summary',
  },
  resource: {
    kind: 'build',
    buildId: 555,
    definitionName: 'main-pipeline',
  },
};

/**
 * Returns a deterministic, non-empty `correlationId` derived from `seed`.
 *
 * Same seed → same value across runs. Worker tests that compare a recorded
 * correlationId against an expected value can pin the expectation to
 * `fixedCorrelationId("my-case")` without depending on wall clock or random
 * generators.
 *
 * Defense-in-depth note: this helper is for worker-side test convenience only.
 * The platform's own correlationId derivation lives in
 * `lambda/router/src/correlation.ts` (design.md "CorrelationId Derivation"
 * lines 1100-1120) and is the deterministic join
 * `${subscriptionId}:${notificationId}` — NOT a hash. Worker tests should
 * therefore treat the value returned here as opaque.
 *
 * @param seed - Free-form string identifying the test case.
 * @returns A non-empty deterministic string suitable for the
 *          `correlationId` field of a CanonicalEvent.
 */
export function fixedCorrelationId(seed: string): string {
  // `fixture-corr|<seed-hex>` keeps the value:
  //   - Non-empty (satisfies CanonicalEvent's `z.string().min(1)`)
  //   - Visibly distinct from any real Service Hook
  //     `subscriptionId:notificationId` (which never contains `|`), so a
  //     fixture value can never be confused with a production correlationId
  //     in logs.
  //   - Deterministic and seed-collision-resistant for the test domain.
  const hex = createHash('sha256').update(seed).digest('hex');
  return `fixture-corr|${hex.slice(0, 32)}`;
}

/**
 * Returns a deterministic UUIDv4-shaped `traceId` derived from `seed`.
 *
 * The returned string passes `z.string().uuid()` (and therefore the
 * `traceId` field of `CanonicalEvent`). Same seed → same value across runs,
 * so worker tests can pin `traceId` expectations without coupling to clock
 * or RNG state.
 *
 * Implementation: SHA-256 of `seed`, formatted in canonical UUIDv4 layout
 * with the version nibble forced to `4` and the variant nibble forced to
 * `8 | 9 | a | b` per RFC 4122 §4.4 (the same constraints `crypto.randomUUID`
 * satisfies, but driven by `seed` for determinism).
 *
 * Defense-in-depth note: see module-level JSDoc. The platform's own `traceId`
 * is minted with `crypto.randomUUID()` per Lambda invocation (design.md
 * line 1077); this helper exists solely so worker tests can compare against
 * a stable expected value.
 *
 * @param seed - Free-form string identifying the test case.
 * @returns A UUIDv4-shaped lowercase string (`xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx`).
 */
export function fixedTraceId(seed: string): string {
  // SHA-256 → 64 hex chars; we use the first 32 (= 128 bits of UUID width).
  const hex = createHash('sha256').update(seed).digest('hex').slice(0, 32);

  // Force version bits (nibble 12 = '4') and variant bits (nibble 16 ∈
  // {8,9,a,b}) per RFC 4122 §4.4. We deterministically map the original
  // variant-position nibble into the {8,9,a,b} set by ANDing with 0b0011 and
  // ORing with 0b1000, identical to `randomUUID`'s constraint logic.
  const versionedNibble = '4';
  const variantSourceHex = hex.charAt(16);
  const variantNibble = ((Number.parseInt(variantSourceHex, 16) & 0x3) | 0x8).toString(16);

  // Layout: 8-4-4-4-12 with the two constrained nibbles substituted.
  const part1 = hex.slice(0, 8);
  const part2 = hex.slice(8, 12);
  const part3 = `${versionedNibble}${hex.slice(13, 16)}`;
  const part4 = `${variantNibble}${hex.slice(17, 20)}`;
  const part5 = hex.slice(20, 32);

  return `${part1}-${part2}-${part3}-${part4}-${part5}`;
}
