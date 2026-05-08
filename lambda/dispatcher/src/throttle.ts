// Dispatcher 側 throttle/quota 枯渇の re-enqueue + DelaySeconds 指数バックオフ
// + RequeuedForThrottleSignal sentinel(outer-handler の制御契約)。
//
// Requirements covered: 6.3, 9.3
// Boundary: lambda/dispatcher/throttle (task 3.5)
//
// Spec anchors:
// - design.md line 245 (File Structure Plan): Dispatcher 内部 `throttle.ts` は
//   throttle allowlist 判定(`Throttling/LimitExceeded/ServiceUnavailable/
//   AccountLimitExceeded`)+ 再 enqueue + DelaySeconds 指数バックオフ計算
//   + `RequeuedForThrottleSignal` sentinel 例外型(outer-handler が catch して
//   batch success に変換するための制御契約)を提供する。
// - design.md lines 399-417 (Throttle 再 enqueue の制御契約):
//   `RequeuedForThrottleSignal extends Error`(`originalMessageId` /
//   `newMessageId` / `throttleAttempt`)を Powertools idempotent wrapped
//   関数の内部で SendMessage(再 enqueue)成功後に throw、outer-handler が
//   必ずこの型を catch して batch success に変換する。
// - design.md lines 420-466 (制御フロー / outer-handler 分岐順序):
//   `dispatchEventInner` の throttle 経路で `recordFailure(throttle)` →
//   `sendMessageWithDelay(event, attempt)` → `throw new
//   RequeuedForThrottleSignal(event.sqsMessageId, newMessageId, attempt)` の
//   順を厳守。outer-handler は `RequeuedForThrottleSignal` →
//   `IdempotencyAlreadyInProgressError` → terminal の順で分岐する。
// - design.md line 484 (Async Path Key Decisions): `ThrottlingException` /
//   `LimitExceededException` / `ServiceUnavailableException` /
//   `AccountLimitExceededException` を terminal と区別して捕捉、`SQSClient.send(
//   new SendMessageCommand(...))` で同 Main Queue へ再 enqueue、message
//   attribute `throttleAttempt = N+1`、`DelaySeconds = min(60 * 2^N, 900)`、
//   SQS DelaySeconds 上限 900s でキャップ。
// - design.md line 650 (Public API Surface): `dispatcher/throttle.ts` の責務
//   = throttle allowlist 判定 + 再 enqueue + DelaySeconds 指数バックオフ計算
//   + MAX_THROTTLE_ATTEMPTS 監視 + `RequeuedForThrottleSignal` sentinel 例外型
//   export(outer-handler が型ベースで catch する制御契約の型基盤)。
// - design.md lines 994-1000 (SQS Main Queue throttle/quota 処理): 再 enqueue
//   ロジック / `ChangeMessageVisibility` 不採用の理由 / `MAX_THROTTLE_ATTEMPTS=20`
//   初期値・SSM `/event-router/{env}/dispatcher/max-throttle-attempts` で可変
//   / Dispatcher Powertools Idempotency 整合 / Terminal 経路。
// - design.md line 1383 (External-source contract): SQS DelaySeconds 上限
//   900 秒(15 分)— AWS SQS API リファレンスの確定値。
// - requirements.md 6.3: ジョブランナー起動がスロットルや一過性エラーで失敗
//   したとき、キューメッセージの可視性を維持して規定回数まで再試行する。
// - requirements.md 9.3: ジョブランナーの同時実行クォータに達したとき、
//   受信したイベントをキューで保持し、クォータ復旧後に順次起動する。

import { getParameter } from '@aws-lambda-powertools/parameters/ssm';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import type { SQSMessageAttributes } from 'aws-lambda';

/**
 * Maximum value SQS accepts for `DelaySeconds` on `SendMessage`. Pinned at
 * 900 seconds (= 15 minutes) per AWS SQS API reference (design.md line
 * 1383). The exponential backoff formula `min(60 * 2^N, 900)` saturates at
 * this cap, which is the structural guarantee that 4-hour-plus quota
 * recovery windows are reachable within `MAX_THROTTLE_ATTEMPTS=20`.
 */
const SQS_MAX_DELAY_SECONDS = 900;

/**
 * Initial backoff in seconds for the first throttle (`attempt=0` →
 * `DelaySeconds=60`). Pinned by design.md line 996 (`min(60 * 2^N, 900)`).
 */
const BASE_DELAY_SECONDS = 60;

/**
 * Default value for `MAX_THROTTLE_ATTEMPTS` when the SSM override is
 * absent / invalid. Pinned by design.md line 998: 20 attempts × averaged
 * ~13 min backoff (4 attempts ramping + 16 attempts capped at 900s) yields
 * ≈ 4.25 h cumulative quota-recovery wait.
 */
export const MAX_THROTTLE_ATTEMPTS_DEFAULT = 20;

/**
 * Cache TTL applied to the SSM `max-throttle-attempts` lookup. Pinned at
 * 300 seconds to mirror `resolve-project.ts:CACHE_TTL_SECONDS` so all
 * SSM-derived runtime knobs share the same operator-visible refresh
 * cadence (operations runbook expectation).
 */
export const MAX_THROTTLE_ATTEMPTS_CACHE_TTL_SECONDS = 300;

/**
 * `Symbol.for(...)`-keyed brand for `RequeuedForThrottleSignal`. The
 * registry-keyed form keeps the brand stable across duplicate
 * module-graph instances (vitest hot reloads, transitive `__esModule`
 * shims), so the `isRequeuedForThrottleSignal` predicate in outer-handler
 * keeps working even when bundler-induced duplicate module instances
 * defeat plain `instanceof`. Mirror of `resolve-project.ts`'s
 * `PROJECT_NOT_RESOLVED_BRAND` pattern.
 */
const REQUEUED_FOR_THROTTLE_BRAND: unique symbol = Symbol.for(
  '@event-router/dispatcher.RequeuedForThrottleSignal',
);

/**
 * Sentinel exception thrown by the Powertools-wrapped Dispatcher inner
 * function after a successful re-enqueue (`SendMessageCommand`) for a
 * throttle/quota event. The outer SQS batch handler MUST catch this type
 * specifically and convert the original message into a batch success
 * (=delete) so that the original `messageId` is NOT included in
 * `batchItemFailures` (design.md lines 405-466).
 *
 * Construction order in the dispatcher inner function (design.md line
 * 432-437) is mandatory:
 *   1. `recordFailure(correlationId, "throttle")` — Attempt Log first
 *   2. `sendMessageWithDelay(...)` — emit the new delayed message
 *   3. `throw new RequeuedForThrottleSignal(...)` — Powertools deletes
 *      IN_PROGRESS, sentinel propagates to outer-handler
 *
 * The carried fields support outer-handler observability:
 *   - `originalMessageId`: the SQS messageId the inner saw (drives the
 *     "do NOT add to batchItemFailures" decision).
 *   - `newMessageId`: the just-enqueued delayed message id (logged for
 *     correlation between original / requeued occurrences).
 *   - `throttleAttempt`: the **already-incremented** attempt count
 *     attached to the new message (design.md line 996: `N+1`).
 */
export class RequeuedForThrottleSignal extends Error {
  /**
   * Marker used by `isRequeuedForThrottleSignal` for predicate-based
   * detection across module-graph duplicates. Plain `instanceof` is also
   * supported in the common single-instance case.
   */
  public readonly [REQUEUED_FOR_THROTTLE_BRAND] = true;

  readonly originalMessageId: string;
  readonly newMessageId: string;
  readonly throttleAttempt: number;

  constructor(args: {
    originalMessageId: string;
    newMessageId: string;
    throttleAttempt: number;
  }) {
    super(
      `Requeued message ${args.originalMessageId} → ${args.newMessageId} (attempt=${args.throttleAttempt})`,
    );
    this.name = 'RequeuedForThrottleSignal';
    this.originalMessageId = args.originalMessageId;
    this.newMessageId = args.newMessageId;
    this.throttleAttempt = args.throttleAttempt;
    // Restore prototype after `super()` so `instanceof` works under
    // ES5-targeted transpilation (defensive — tsconfig targets ES2024
    // here, but downstream bundlers may still rewrite the chain).
    Object.setPrototypeOf(this, RequeuedForThrottleSignal.prototype);
  }
}

/**
 * Brand-symbol-aware type predicate for {@link RequeuedForThrottleSignal}.
 * Outer-handler MUST use this (or `instanceof`) at the top of its catch
 * chain — `RequeuedForThrottleSignal` → `IdempotencyAlreadyInProgressError`
 * → terminal — to avoid double-routing the original message into both
 * `batchItemFailures` and the new delayed enqueue (design.md line 473).
 */
export function isRequeuedForThrottleSignal(err: unknown): err is RequeuedForThrottleSignal {
  if (err === null || err === undefined) return false;
  if (typeof err !== 'object') return false;
  return (err as { [REQUEUED_FOR_THROTTLE_BRAND]?: unknown })[REQUEUED_FOR_THROTTLE_BRAND] === true;
}

/**
 * Throttle allowlist of AWS SDK error names that MUST trigger the re-enqueue
 * + `RequeuedForThrottleSignal` path (design.md line 484/995). Pinned set
 * (no wildcard / regex matching) to keep the terminal/throttle classifier
 * structurally auditable from the spec.
 */
const THROTTLE_ALLOWLIST: ReadonlySet<string> = new Set([
  'ThrottlingException',
  'LimitExceededException',
  'ServiceUnavailableException',
  // CodeBuild's account-level concurrency-quota exhaustion error name —
  // explicitly added per design.md line 484 (Codex review correction).
  'AccountLimitExceededException',
]);

/**
 * Extract a candidate AWS SDK error name from a value, looking at:
 *   1. `err.name` (AWS SDK v3 standard — the SDK sets `.name` on errors,
 *      NOT a class-instance check; this is also how the router's
 *      `ssm.ts:isParameterNotFoundError` matches its terminal class).
 *   2. `err.__type` (older SDK / on-the-wire error type).
 *   3. `err.cause.name` (Powertools 2.x wraps SDK errors in
 *      `GetParameterError` etc and exposes the original on `.cause`).
 *
 * Returns `undefined` for non-object / non-error inputs so the caller can
 * short-circuit cleanly.
 */
function extractErrorNames(err: unknown): readonly string[] {
  if (err === null || err === undefined) return [];
  if (typeof err !== 'object') return [];

  const names: string[] = [];
  const obj = err as { name?: unknown; __type?: unknown; cause?: unknown };

  if (typeof obj.name === 'string') names.push(obj.name);
  if (typeof obj.__type === 'string') names.push(obj.__type);

  if (obj.cause !== undefined && obj.cause !== null && typeof obj.cause === 'object') {
    const cause = obj.cause as { name?: unknown; __type?: unknown };
    if (typeof cause.name === 'string') names.push(cause.name);
    if (typeof cause.__type === 'string') names.push(cause.__type);
  }

  return names;
}

/**
 * Returns `true` if the given error belongs to the throttle/quota
 * allowlist (design.md line 484/995). Used by the dispatcher inner
 * function to branch between re-enqueue + sentinel and terminal-throw
 * (which goes to `batchItemFailures` and accumulates toward
 * `maxReceiveCount=10` for DLQ).
 *
 * Matching is by error name string (AWS SDK v3 sets `.name`, not a
 * shared class hierarchy), with defensive secondary paths via `__type`
 * and Powertools-wrapped `cause.name` (mirror of
 * `resolve-project.ts:isSsmParameterNotFound`).
 */
export function isThrottleAllowlisted(err: unknown): boolean {
  for (const name of extractErrorNames(err)) {
    if (THROTTLE_ALLOWLIST.has(name)) return true;
  }
  return false;
}

// ────────────────────────────────────────────────────────────────────────────
// SQS re-enqueue (sendMessageWithDelay) — design line 484/996
// ────────────────────────────────────────────────────────────────────────────

/**
 * Inputs for {@link sendMessageWithDelay}. The body is passed verbatim
 * (the canonical-event JSON the inner function received) so the new
 * delayed message arrives in the exact original encoding — defending
 * against drift between original and requeued payloads (design.md line
 * 996: "同 CanonicalEvent body").
 */
export interface RequeueParams {
  /** Same SQS Main Queue URL the inner function was triggered from. */
  readonly queueUrl: string;
  /** Verbatim canonical-event JSON body of the original message. */
  readonly messageBody: string;
  /** SQS messageId of the original (the one to be batch-success-deleted). */
  readonly originalMessageId: string;
  /** 0-based current attempt count read from the inbound message. */
  readonly currentAttempt: number;
}

/** Result handed back to the caller (typically the dispatcher inner). */
export interface RequeueResult {
  /** SQS messageId of the newly enqueued delayed message. */
  readonly newMessageId: string;
  /** The exact `DelaySeconds` value used (post-cap). */
  readonly delaySeconds: number;
  /** `currentAttempt + 1` — already incremented for the new message. */
  readonly newThrottleAttempt: number;
}

/** Optional dependency-injection seam for tests. */
export interface RequeueDeps {
  readonly client?: SQSClient;
}

/**
 * Compute the delay for the given 0-based attempt count, saturated at the
 * SQS API ceiling. Pinned formula `min(60 * 2^N, 900)` (design.md line
 * 996). Exposed for unit-test inspection but not part of the public
 * boundary contract.
 */
function computeDelaySeconds(currentAttempt: number): number {
  const ramped = BASE_DELAY_SECONDS * 2 ** currentAttempt;
  return Math.min(ramped, SQS_MAX_DELAY_SECONDS);
}

// Module-scoped lazy SQS client (mirror enqueue.ts pattern). Reset by
// tests via `_resetClientForTesting` so `aws-sdk-client-mock` binds the
// freshly-created instance per test.
let sqsClient: SQSClient | null = null;

function getSqsClient(): SQSClient {
  if (sqsClient === null) {
    sqsClient = new SQSClient({});
  }
  return sqsClient;
}

/**
 * Re-enqueue an original message onto the same SQS Main Queue with a
 * computed exponential `DelaySeconds` and an incremented `throttleAttempt`
 * message attribute, then return the new `messageId` for the caller to
 * embed in {@link RequeuedForThrottleSignal} (design.md lines 432-437,
 * 996).
 *
 * Behavior contract:
 *   - `DelaySeconds = min(60 * 2^N, 900)` where N = `currentAttempt`.
 *   - Message attribute `throttleAttempt = N+1` of `DataType: Number`.
 *   - Body is forwarded verbatim (no re-serialization, no normalization).
 *   - SDK errors propagate verbatim so the inner function can decide
 *     between retry (transient SDK error) and terminal (re-enqueue itself
 *     failed → fall back to normal throw → `batchItemFailures`).
 *   - If SQS unexpectedly returns no `MessageId`, throws an `Error` so
 *     the caller does NOT throw a `RequeuedForThrottleSignal` for a
 *     phantom new message (design.md line 471: "SendMessage 失敗時は
 *     `throw err`、新メッセージは作られない").
 */
export async function sendMessageWithDelay(
  params: RequeueParams,
  deps?: RequeueDeps,
): Promise<RequeueResult> {
  const { queueUrl, messageBody, currentAttempt } = params;
  const delaySeconds = computeDelaySeconds(currentAttempt);
  const newAttempt = currentAttempt + 1;

  const client = deps?.client ?? getSqsClient();

  const result = await client.send(
    new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: messageBody,
      DelaySeconds: delaySeconds,
      MessageAttributes: {
        throttleAttempt: {
          DataType: 'Number',
          StringValue: String(newAttempt),
        },
      },
    }),
  );

  if (!result.MessageId) {
    throw new Error(
      `SQS SendMessage returned no MessageId for re-enqueue (originalMessageId="${params.originalMessageId}", attempt=${newAttempt}).`,
    );
  }

  return {
    newMessageId: result.MessageId,
    delaySeconds,
    newThrottleAttempt: newAttempt,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// MAX_THROTTLE_ATTEMPTS — SSM-backed runtime knob (design.md line 998)
// ────────────────────────────────────────────────────────────────────────────

/** Read the environment slug used to build the SSM parameter path. */
function readEnv(): string {
  const raw = process.env.ENVIRONMENT;
  if (raw === undefined || raw === '') {
    throw new Error(
      'ENVIRONMENT is not set: Dispatcher Lambda requires CDK-injected ENVIRONMENT to build /event-router/{env}/... SSM paths (Req 10.5).',
    );
  }
  return raw;
}

/** SSM path for the `MAX_THROTTLE_ATTEMPTS` runtime knob (design.md line 998). */
function buildMaxThrottleAttemptsPath(): string {
  return `/event-router/${readEnv()}/dispatcher/max-throttle-attempts`;
}

/**
 * Resolve the `MAX_THROTTLE_ATTEMPTS` runtime knob from SSM Parameter
 * Store (`/event-router/{env}/dispatcher/max-throttle-attempts`) with a
 * 300-second Powertools cache. Falls back to
 * {@link MAX_THROTTLE_ATTEMPTS_DEFAULT} (= 20) on:
 *   - parameter not found,
 *   - empty / undefined value,
 *   - non-positive integer (`-1`, `0`),
 *   - non-numeric value (`"abc"`, `""`),
 *   - SDK errors (including ThrottlingException).
 *
 * Rationale (design.md line 998 + ops drift tolerance): operational
 * drift in SSM MUST NOT break the throttle path itself. A misconfigured
 * value should degrade to "use the documented default" rather than
 * fail-fast and turn every throttle event into a DLQ.
 */
export async function getMaxThrottleAttempts(): Promise<number> {
  let raw: string | undefined;
  try {
    raw = await getParameter(buildMaxThrottleAttemptsPath(), {
      maxAge: MAX_THROTTLE_ATTEMPTS_CACHE_TTL_SECONDS,
    });
  } catch {
    // Any SDK / Powertools failure → default. Operational drift must not
    // break the throttle path (would otherwise turn every throttle event
    // into a DLQ during an unrelated SSM outage).
    return MAX_THROTTLE_ATTEMPTS_DEFAULT;
  }

  if (raw === undefined || raw === null) return MAX_THROTTLE_ATTEMPTS_DEFAULT;
  const trimmed = raw.trim();
  if (trimmed === '') return MAX_THROTTLE_ATTEMPTS_DEFAULT;

  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return MAX_THROTTLE_ATTEMPTS_DEFAULT;
  return parsed;
}

// ────────────────────────────────────────────────────────────────────────────
// readThrottleAttempt — inbound SQS message attribute reader for handler.ts
// ────────────────────────────────────────────────────────────────────────────

/**
 * Read the `throttleAttempt` message attribute off an inbound SQS record
 * and return it as a number, defaulting to 0 when:
 *   - `messageAttributes` is absent / undefined,
 *   - the `throttleAttempt` key is absent,
 *   - `stringValue` is missing,
 *   - `stringValue` does not parse as a finite number.
 *
 * This is the attempt count the dispatcher inner function passes to
 * {@link sendMessageWithDelay} on a throttle catch (design.md line 996:
 * "message attribute `throttleAttempt = N+1`"). 0 = first delivery (no
 * prior throttle requeue).
 */
export function readThrottleAttempt(messageAttributes: SQSMessageAttributes | undefined): number {
  if (messageAttributes === undefined || messageAttributes === null) return 0;
  const attr = messageAttributes.throttleAttempt;
  if (attr === undefined) return 0;
  const sv = attr.stringValue;
  if (typeof sv !== 'string') return 0;
  const parsed = Number(sv);
  if (!Number.isFinite(parsed)) return 0;
  return parsed;
}

// ────────────────────────────────────────────────────────────────────────────
// Test-only helpers (mirror enqueue.ts:_resetClientForTesting pattern)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Test-only: clear the module-scoped SQS client so the next call to
 * {@link sendMessageWithDelay} constructs a fresh `SQSClient`. Required
 * for `aws-sdk-client-mock` to intercept the client created within each
 * test's lifecycle. Not part of the runtime contract — name prefixed
 * with `_` to discourage production callers.
 */
export function _resetClientForTesting(): void {
  sqsClient = null;
}
