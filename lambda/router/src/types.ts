// Local Result types for the Router pipeline.
//
// Requirements covered: 1.6, 1.7, 8.1, 8.3, 8.4, 10.3, 10.6
// Boundary: lambda/router/types (task 2.5)
//
// Spec anchors:
// - design.md "Components and Interfaces" (line 237) — `types.ts` owns
//   "ローカル型(HTTP レスポンス、エラー)".
// - design.md `RouterResult` Service Interface (line 694-697) — five terminal
//   classifications surfaced via `result-log.ts` for every Router invocation.
// - design.md "Monitoring" (line 1245-1248) — `RouterResult` metric Dimensions
//   are `result_kind` and `event_type`. The discriminator field on the
//   variants below is `kind`; `result-log.ts` maps `kind` -> `result_kind`
//   when emitting the metric.
// - design.md "API Contract" (line 686-687) — bootstrap-not-completed and
//   transient infra failures (SQS / SSM / DDB) map to terminal-error /
//   transient-error variants here so the handler responder can branch on
//   these without re-classifying raw exceptions.
// - requirements.md 8.1 — every Router invocation logs exactly one of:
//   `accepted`, `deduped`, `rejected:not-routed`, `rejected:auth`,
//   `rejected:bad-request`. Those five appear here as discrete `kind`
//   values; `transient-error` and `terminal-error` are internal Router
//   pipeline states that the handler converts into `503`/`500` and a
//   *separate* error log line (not one of the five terminal classifications,
//   per design.md line 671 "段階終了時に `result-log.ts` で結果分類を出力
//   (必ず `accepted` / `deduped` / `rejected:*` のいずれか 1 つ)").

/**
 * Discriminated union of every Router pipeline result the handler must
 * surface. `result-log.ts` consumes this directly:
 *  - the five `accepted` / `deduped` / `rejected:*` kinds map 1:1 to the
 *    `result_kind` log + metric dimension (Req 8.1, design line 1247);
 *  - `transient-error` / `terminal-error` are internal control values that
 *    the handler converts into HTTP 503 / 500 (design line 686-687 + 1212).
 *
 * Field ergonomics:
 *  - `eventType` is required on `accepted` / `deduped` (Router has resolved
 *    the route by this stage) and optional on every other kind (auth /
 *    bad-request fail before route resolution; `not-routed` carries the
 *    received `eventType` literal but no `correlationId` since it never
 *    enters the dedup stage).
 *  - `correlationId` is required on success-path kinds. `rejected:not-routed`
 *    occurs after `correlationId` derivation succeeds but before dedup, so
 *    it is optional there to admit the `bad-request` flow that re-uses the
 *    `not-routed` shape.
 *  - `failureReason` is a structured short string (e.g. `auth_failed`,
 *    `bad_base64`, `missing_subscriptionId`) used for log enrichment and is
 *    NOT a free-form message. Per Req 1.6 / 8.4 it must NEVER carry the
 *    expected secret value or any payload-derived token.
 *  - `cause` on the error variants is a short, redacted summary string used
 *    only by the handler error branch; it MUST NOT contain raw exception
 *    messages that may include SDK request/response metadata.
 */
export type RouterResourceIds = Readonly<Record<string, string | number>>;

export interface RouterLogMetadata {
  readonly traceId?: string;
  readonly receivedAt?: string;
  readonly correlationId?: string;
  readonly resourceIds?: RouterResourceIds;
}

export type RouterResult =
  | ({
      readonly kind: 'accepted';
      readonly eventType: string;
      readonly correlationId: string;
    } & RouterLogMetadata)
  | ({
      readonly kind: 'deduped';
      readonly eventType: string;
      readonly correlationId: string;
    } & RouterLogMetadata)
  | ({
      readonly kind: 'rejected:not-routed';
      readonly eventType: string;
      readonly correlationId?: string;
    } & RouterLogMetadata)
  | ({
      readonly kind: 'rejected:auth';
      readonly eventType?: string;
      readonly failureReason?: string;
    } & RouterLogMetadata)
  | ({
      readonly kind: 'rejected:bad-request';
      readonly eventType?: string;
      readonly failureReason?: string;
    } & RouterLogMetadata)
  | ({
      readonly kind: 'transient-error';
      readonly eventType?: string;
      readonly correlationId?: string;
      readonly cause?: string;
    } & RouterLogMetadata)
  | ({
      readonly kind: 'terminal-error';
      readonly eventType?: string;
      readonly correlationId?: string;
      readonly cause?: string;
    } & RouterLogMetadata);

/**
 * Subset of `RouterResult.kind` that maps 1:1 to the `result_kind`
 * dimension on the `RouterResult` EMF metric (design line 1247). The
 * error kinds (`transient-error`, `terminal-error`) are deliberately
 * excluded from this set because the handler emits a separate error log
 * line for those branches and they are observed via the `503 応答率` /
 * `500 応答率` dimensions described in design line 1251.
 */
export type ResultKind =
  | 'accepted'
  | 'deduped'
  | 'rejected:not-routed'
  | 'rejected:auth'
  | 'rejected:bad-request';
