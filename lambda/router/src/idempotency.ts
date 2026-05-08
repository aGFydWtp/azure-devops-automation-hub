// Router-side Powertools Idempotency wiring + resource-derived dedup key.
//
// Requirements covered: 4.1, 4.2, 4.3, 4.4
// Boundary: lambda/router/idempotency (task 2.6)
//
// Spec anchors:
// - requirements.md Requirement 4 / AC 4.1: 認証・ルーティング解決を通過した
//   イベントを受信したとき、規定の dedup キー(PR 系: `repoId + prId +
//   sourceCommit`、Work Item 系: `workItemId + rev`、その他種別: 該当する
//   一意識別子の組合せ)を算出する。
// - requirements.md Requirement 4 / AC 4.2-4.4: 同じ dedup キーが未失効で
//   既存ならキューに投入せず HTTP 200 + `deduped`、新規キーには TTL を
//   設定し期限切れ後は再処理を許可、dedup 判定は enqueue 前に行う。
// - design.md "File Structure Plan" line 233: Router 側 `idempotency.ts` は
//   Powertools Idempotency 設定 + キー算出を担う(role-derived prefix)。
// - design.md "Components and Interfaces" line 619: Router `idempotency.ts`
//   は Powertools Idempotency 設定 + role-derived prefix + キー算出を提供。
// - design.md "Idempotency Key Derivation" lines 1192-1203: 三 kind の
//   `deriveIdempotencyKey` 出力契約(PR / WorkItem / Build の
//   per-kind プレフィックス断片を design.md が固定)。
// - design.md "Storage / State" lines 937-944 / line 952: Router の DynamoDB
//   `id` は role-derived prefix + resource-derived key の連結であり、
//   role-derived prefix は shared factory(`createIdempotencyConfig`)が
//   機械的に付与する。**本モジュールは role-prefix リテラルを直書きせず**、
//   CI guard `scripts/check-idempotency-prefix.sh` の検出パターンに
//   抵触しないことが Phase 1 契約。
// - design.md "Boundary Commitments" line 46 (三層冪等化): Router 段は
//   resource-derived key + TTL 6h で SQS への重複 enqueue を抑止し、本基盤
//   側で Req 4.2/4.4/9.4 を完結させる第一層を担う。

import {
  type CanonicalEvent,
  createIdempotencyConfig,
  type IdempotencyConfigBundle,
} from '@event-router/shared';

/**
 * Returns the Powertools Idempotency configuration bundle for the Router
 * Lambda. The role-derived prefix is produced **mechanically by the shared
 * factory** (`shared/src/idempotency-config.ts`); this module never spells
 * the prefix literal itself, satisfying the CI guard contract
 * (design.md line 952).
 *
 * The bundle is directly spreadable into Powertools `makeIdempotent`:
 *
 * ```ts
 * import { makeIdempotent } from "@aws-lambda-powertools/idempotency";
 * import { getRouterIdempotencyConfig } from "./idempotency.js";
 *
 * const cfg = getRouterIdempotencyConfig();
 * const handler = makeIdempotent(originalHandler, cfg);
 * ```
 *
 * Powertools internally prepends the role-derived prefix to the
 * resource-derived key returned by {@link deriveIdempotencyKey}, producing
 * the final DynamoDB `id` shape `<role-prefix><resource-derived-key>`
 * (design.md line 938).
 */
export function getRouterIdempotencyConfig(): IdempotencyConfigBundle {
  // The factory is the SOLE allowed entry point for prefix derivation.
  // No prefix argument is passed — the role string `"router"` is the input
  // that maps mechanically to the persistence prefix. The event key path is
  // fixed to the resource-derived `idempotencyKey`, so volatile fields such as
  // traceId / receivedAt / serializedCanonical never affect dedup.
  return createIdempotencyConfig('router', {
    eventKeyJmesPath: 'idempotencyKey',
    throwOnNoIdempotencyKey: true,
    responseHook: () => ({ outcome: 'deduped' }),
  });
}

/**
 * Derive the resource-portion of the Router idempotency key for a
 * CanonicalEvent.
 *
 * Powertools prepends the role-derived prefix at the persistence layer,
 * so this function returns ONLY the resource-derived portion. The
 * resulting DynamoDB `id` therefore takes the shape (per design.md line
 * 938):
 *
 *   - PR        → <router-prefix>pr|<eventType>|<repositoryId>|<pullRequestId>|<sourceCommit>
 *   - WorkItem  → <router-prefix>wi|<eventType>|<workItemId>|<revision>
 *   - Build     → <router-prefix>bd|<eventType>|<buildId>
 *
 * The per-kind shape is fixed by design.md "Idempotency Key Derivation"
 * lines 1192-1203. All inputs come from CanonicalEvent fields that are
 * validated upstream by the zod schema (`shared/src/canonical-event.ts`);
 * no runtime fallback is needed.
 *
 * Determinism guarantees (Requirement 4.1):
 *   - Pure function: same input → same key.
 *   - Resource-derived only: no UUID, no wall clock, no `traceId`,
 *     no `correlationId`, no `receivedAt`. The Service Hook re-sends for
 *     the same logical resource state therefore collapse to a single key.
 *   - The `eventType` is included so that genuinely distinct lifecycle
 *     events for the same resource (e.g., `git.pullrequest.created` vs
 *     `git.pullrequest.updated` against the same PR) do not collide.
 *
 * @param canonical - A validated CanonicalEvent (post `normalize-azure-event`).
 * @returns The resource-derived key portion (without the role prefix).
 */
export function deriveIdempotencyKey(canonical: CanonicalEvent): string {
  const r = canonical.resource;
  switch (r.kind) {
    case 'pull_request':
      // PR 系: repoId + prId + sourceCommit を含めて push (sourceCommit 変更)
      // ごとに別キーとして扱う(Req 4.1 末尾の「該当する一意識別子の組合せ」
      // 仕様)。
      return `pr|${canonical.eventType}|${r.repositoryId}|${r.pullRequestId}|${r.sourceCommit}`;
    case 'work_item':
      // Work Item 系: workItemId + revision でリビジョン単位の dedup。
      return `wi|${canonical.eventType}|${r.workItemId}|${r.revision}`;
    case 'build':
      // Build 系: buildId は Azure DevOps 内で一意。definitionName は
      // 冪等キーに含めない(design.md line 1201)。
      return `bd|${canonical.eventType}|${r.buildId}`;
  }
}
