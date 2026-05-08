// Dispatcher-side Powertools Idempotency wiring.
//
// Requirements covered: 4.2, 4.3, 4.4, 9.4
// Boundary: lambda/dispatcher/idempotency (task 3.1)
//
// Spec anchors:
// - requirements.md Requirement 4 / AC 4.2-4.4: 同じ dedup キーが未失効で
//   既存ならキューに投入せず HTTP 200 + `deduped`、新規キーには TTL を
//   設定し期限切れ後は再処理を許可、dedup 判定はキュー投入とジョブ起動の前。
// - requirements.md Requirement 9 / AC 9.4: 同一 dedup キーへの大量重複到来
//   (バースト)を、後続のジョブ起動を 1 回に抑えて吸収する。
// - design.md "Components and Interfaces" lines 619-625: Dispatcher 内部
//   `idempotency.ts` は Powertools Idempotency 設定 + role-derived prefix +
//   key=`correlationId`(SQS 再配信抑止用途)を提供。
// - design.md "Async Compute — Dispatcher" lines 740-787: 三層抑止のうち
//   Dispatcher 段は `correlationId` キーで Powertools Idempotency を構築し、
//   Lambda crash 後の stale IN_PROGRESS を自動失効、TTL 14d = SQS retention
//   等価で SQS 滞留窓を完全カバー。
//   timing invariant: max(LambdaTimeout=30s, inProgressExpiresAfterSeconds=90s)
//   + VisibilityTimeout=60s = 150s < 300s(CodeBuild idempotencyToken 5 分窓
//   に 60s 安全マージン)を構造的に保つ。
// - design.md "Storage / State" lines 928-956: 共有 DynamoDB Idempotency
//   Table の role-derived prefix は shared factory(`createIdempotencyConfig`)
//   が機械的に付与する。**本モジュールは role-prefix リテラルを直書きせず**、
//   CI guard `scripts/check-idempotency-prefix.sh` の検出パターンに抵触しない
//   ことが Phase 1 契約。
//
// IMPLEMENTATION NOTE — Powertools TS 2.33.0 limitation
// (this module's central design ↔ runtime gap):
//
//   The design.md timing invariant references
//   `inProgressExpiresAfterSeconds=90` as if it were a Powertools
//   `IdempotencyConfig` option. In **Powertools TS 2.33.0** (the version
//   pinned by `lambda/router/package.json`), this option is **NOT exposed**:
//   `IdempotencyConfigOptions` (in `@aws-lambda-powertools/idempotency/types`)
//   does not declare it, and the underlying
//   `BasePersistenceLayer.saveInProgress` derives the in-progress expiry
//   directly from `Date.now() + remainingTimeInMillis` (the Lambda's own
//   remaining execution time), not from a configured constant. Only the
//   Python port currently surfaces `in_progress_expires_after_seconds`.
//
//   This is acceptable for the design.md timing invariant **because the
//   invariant is preserved structurally** by the CDK-configured Lambda
//   timeout. With LambdaTimeout=30s, the in-progress expiry is at most
//   `now + 30s`, so:
//
//      max(LambdaTimeout=30s, effective in-progress expiry ≤ 30s)
//        + VisibilityTimeout=60s
//        = 90s < 300s (CodeBuild idempotencyToken 5-min window).
//
//   The 90s upper bound from design.md remains an upper bound; the runtime
//   value is tighter. When Powertools TS adds the option (tracked upstream
//   at aws-powertools/powertools-lambda-typescript), this module should be
//   updated to set it explicitly via the factory, and the shared factory's
//   `IdempotencyConfigOverrides` type will already permit it (it forwards
//   the full Powertools `IdempotencyConfigOptions` minus
//   `expiresAfterSeconds`). No change to the timing invariant is needed.

import { createIdempotencyConfig, type IdempotencyConfigBundle } from '@event-router/shared';

/**
 * Returns the Powertools Idempotency configuration bundle for the Dispatcher
 * Lambda. The role-derived prefix is produced **mechanically by the shared
 * factory** (`shared/src/idempotency-config.ts`); this module never spells
 * the prefix literal itself, satisfying the CI guard contract
 * (design.md line 952).
 *
 * The bundle is directly spreadable into Powertools `makeIdempotent`:
 *
 * ```ts
 * import { makeIdempotent } from "@aws-lambda-powertools/idempotency";
 * import { getDispatcherIdempotencyConfig } from "./idempotency.js";
 *
 * const cfg = getDispatcherIdempotencyConfig();
 * const handler = makeIdempotent(originalHandler, cfg);
 * ```
 *
 * Powertools internally prepends the role-derived prefix to the
 * `correlationId` extracted via `eventKeyJmesPath`, producing the final
 * DynamoDB `id` shape `<role-prefix><correlationId>` (design.md line 939).
 *
 * Configuration rationale:
 * - `eventKeyJmesPath: "correlationId"` — Dispatcher の冪等キーは
 *   CanonicalEvent の top-level `correlationId` 一本(design.md line 624 /
 *   939)。`subscriptionId:notificationId` の決定論的結合で生成済み。
 *   per-kind derivation は不要(Router 段でのみ resource-derived key を使う)。
 * - `useLocalCache: true` — 同一 Lambda 実行プロセス内の連続再呼出を
 *   in-process LRU で吸収し、DDB 往復を削減。
 * - `throwOnNoIdempotencyKey: true` — `correlationId` が抽出できないペイロード
 *   は無音で素通りさせず例外化し、上流(Router の CanonicalEvent zod 検証)
 *   との contract 破綻を即時可視化。
 * - `expiresAfterSeconds`(TTL 14d 既定)は factory 内で
 *   `DISPATCHER_IDEMPOTENCY_TTL_SECONDS` 環境変数または設計初期値
 *   1209600 秒(SQS `MessageRetentionPeriod` 上限と等価)から導出される
 *   ため、**ここで指定しない**(factory の `Omit<*, 'expiresAfterSeconds'>`
 *   が型レベルで指定経路を閉じる)。
 * - **`inProgressExpiresAfterSeconds=90`**: 上記モジュール冒頭の
 *   IMPLEMENTATION NOTE 参照。Powertools TS 2.33.0 は本オプションを未公開で
 *   あり、timing invariant は CDK の Lambda timeout=30s で構造的に保証する。
 */
export function getDispatcherIdempotencyConfig(): IdempotencyConfigBundle {
  // The factory is the SOLE allowed entry point for prefix derivation.
  // No prefix argument is passed — the role string `"dispatcher"` is the
  // input that maps mechanically to the persistence prefix.
  return createIdempotencyConfig('dispatcher', {
    eventKeyJmesPath: 'correlationId',
    throwOnNoIdempotencyKey: true,
    useLocalCache: true,
  });
}
