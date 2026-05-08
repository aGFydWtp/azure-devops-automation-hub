// DLQ Notifier-side Powertools Idempotency wiring.
//
// Requirements covered: 7.1
// Boundary: lambda/dlq-notifier/idempotency (task 4.1)
//
// Spec anchors:
// - requirements.md Requirement 7 / AC 7.1: 任意のメッセージが DLQ に送出
//   されたとき、失敗通知トピックにイベントを発火する。Notifier の Powertools
//   Idempotency は、archive-first 順序(S3 → SNS → Completed → DLQ Delete)を
//   MessageId 単位で atomic に保証し、多重 archive / 多重 SNS Publish を抑止
//   する dedup ゲート。
// - design.md "Components and Interfaces" line 631: `dlq-notifier/idempotency.ts`
//   は Powertools Idempotency 設定 + role-derived prefix + key=`sqsMessageId`
//   (DLQ メッセージごとの通知冪等)を提供する。
// - design.md "DLQ Notifier Lambda" lines 869-925: archive-first 順序を
//   Powertools Idempotency wrapped 関数内 atomic で構造保証。MessageId 単位
//   `notifier|<sqsMessageId>`、TTL 14d。STEP 1/2 失敗時は Powertools throw で
//   IN_PROGRESS 削除 → 次回 retry。S3 archive は exactly-once at top-version
//   (旧版は Versioning で保持)、SNS は at-least-once(subscriber dedup を
//   `sqsMessageId` で支援)。
// - design.md "Storage / State" lines 928-956: 共有 DynamoDB Idempotency
//   Table の role-derived prefix は shared factory(`createIdempotencyConfig`)
//   が機械的に付与する。**本モジュールは role-prefix リテラルを直書きせず**、
//   CI guard `scripts/check-idempotency-prefix.sh` の検出パターンに抵触しない
//   ことが Phase 1 契約。
//
// IMPLEMENTATION NOTE — Powertools TS 2.31.0+ limitation
//
//   The Powertools TS Idempotency port does not currently expose
//   `inProgressExpiresAfterSeconds` (only the Python port surfaces it). The
//   in-progress expiry is derived directly from
//   `Date.now() + remainingTimeInMillis` at record creation. This is
//   acceptable for the Notifier because the Lambda timeout is bounded by
//   CDK config, and STEP 1-3 失敗時の retry は Scheduler の rate(1m) cadence
//   で次回起動に委ねる(VT=120s が SNS+S3+DDB+DLQ Delete の予算と整合
//   — design.md line 911)。Notifier は Dispatcher 段のような CodeBuild
//   idempotencyToken 5 分窓制約を持たないため、より弛い制約で十分。

import { createIdempotencyConfig, type IdempotencyConfigBundle } from '@event-router/shared';

/**
 * Returns the Powertools Idempotency configuration bundle for the DLQ
 * Notifier Lambda. The role-derived prefix is produced **mechanically by the
 * shared factory** (`shared/src/idempotency-config.ts`); this module never
 * spells the prefix literal itself, satisfying the CI guard contract
 * (design.md line 952).
 *
 * The bundle is directly spreadable into Powertools `makeIdempotent`:
 *
 * ```ts
 * import { makeIdempotent } from "@aws-lambda-powertools/idempotency";
 * import { getNotifierIdempotencyConfig } from "./idempotency.js";
 *
 * const cfg = getNotifierIdempotencyConfig();
 * const handler = makeIdempotent(originalHandler, cfg);
 * ```
 *
 * Powertools internally prepends the role-derived prefix to the
 * `sqsMessageId` extracted via `eventKeyJmesPath`, producing the final
 * DynamoDB `id` shape `<role-prefix><sqsMessageId>` (design.md line 940).
 *
 * Configuration rationale:
 * - `eventKeyJmesPath: "sqsMessageId"` — Notifier の冪等キーは DLQ
 *   メッセージの `sqsMessageId`(design.md line 631 / 940)。MessageId 単位
 *   で archive-first 順序を atomic に保証し、多重 archive / 多重 SNS
 *   Publish を抑止する。handler はこの top-level field を含む payload を
 *   Powertools wrapped 関数に渡す(task 4.4)。
 * - `useLocalCache: true` — 同一 Lambda 実行プロセス内の連続再呼出
 *   (`ReceiveMessage(MaxMessages=10)` で取得した同一 batch 内の重複)を
 *   in-process LRU で吸収し、DDB 往復を削減。
 * - `throwOnNoIdempotencyKey: true` — `sqsMessageId` が抽出できない
 *   payload は無音で素通りさせず例外化し、SQS 受信契約との破綻を即時可視化
 *   する。silent dedup bypass は archive-first 順序の構造保証を破壊する。
 * - `expiresAfterSeconds`(TTL 14d 既定 = 1209600 秒)は factory 内で
 *   `NOTIFIER_IDEMPOTENCY_TTL_SECONDS` 環境変数から導出される
 *   (design.md line 918: SSM `/event-router/{env}/idempotency/notifier-ttl-seconds`
 *   経由で運用変更可)。**ここで指定しない**(factory の
 *   `Omit<*, 'expiresAfterSeconds'>` が型レベルで指定経路を閉じる)。
 */
export function getNotifierIdempotencyConfig(): IdempotencyConfigBundle {
  // The factory is the SOLE allowed entry point for prefix derivation.
  // No prefix argument is passed — the role string `"notifier"` is the
  // input that maps mechanically to the persistence prefix.
  return createIdempotencyConfig('notifier', {
    eventKeyJmesPath: 'sqsMessageId',
    throwOnNoIdempotencyKey: true,
    useLocalCache: true,
  });
}
