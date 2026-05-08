// Dispatcher SQS batch handler — Powertools-wrapped inner function +
// outer-handler with sentinel/AlreadyInProgress/terminal catch order.
//
// Requirements covered: 3.2, 3.3, 3.4, 4.2, 4.3, 4.4, 6.1, 6.2, 6.3, 6.4,
// 8.2, 8.3, 9.3, 9.4
// Boundary: lambda/dispatcher/handler (task 3.6 — integration)
//
// Spec anchors:
// - design.md "Async Path" lines 350-490: full handler control flow,
//   reconciliation gate, throttle re-enqueue + sentinel contract,
//   outer-handler catch order, four-layer dedup, ORDER INVARIANT
//   (recordStarted BEFORE Powertools Completed).
// - design.md "Async Compute — Dispatcher" lines 740-787: three-layer
//   suppression; timing invariant `max(LambdaTimeout=30s,
//   inProgressExpiresAfterSeconds=90s) + VisibilityTimeout=60s = 150s
//   < 300s` is preserved structurally by CDK.
// - design.md line 487 (順序 invariant): Dispatcher 成功 path で **必ず
//   `recordStarted(buildId)` を Powertools Completed 書き込みより前に実行**
//   する。
// - requirements.md 3.2/3.3/3.4: buildspec / payload / SSM 任意入力を
//   buildspec 入力源として採用しない、`projectName` + 環境変数のみで上書き。
//   `start-build.ts` の 3-field-only seam で構造的に閉じる。
// - requirements.md 4.2/4.3/4.4: dedup を後続のキュー投入およびジョブ起動の
//   前に行う。Dispatcher 段は Powertools Idempotency + Attempt Log
//   reconciliation gate の二段で StartBuild 重複起動を抑止。
// - requirements.md 6.1/6.2/6.3/6.4: ジョブランナー起動 + 規定の env vars
//   + スロットル再試行 + DLQ 送出。
// - requirements.md 8.2/8.3: ジョブ起動成否を CORRELATION_ID 単位で記録、
//   起動成功/失敗カウンタのメトリクス出力。
// - requirements.md 9.3/9.4: ジョブランナー同時実行クォータ枯渇時のキュー
//   保留 + バースト時のジョブ起動 1 回吸収。

import {
  IdempotencyAlreadyInProgressError,
  makeIdempotent,
} from '@aws-lambda-powertools/idempotency';
import { Logger } from '@aws-lambda-powertools/logger';
import { Metrics, MetricUnit } from '@aws-lambda-powertools/metrics';
import { CanonicalEvent, type IdempotencyConfigBundle } from '@event-router/shared';
import type { SQSBatchItemFailure, SQSBatchResponse, SQSEvent } from 'aws-lambda';

import { type AttemptLog, createAttemptLog } from './attempt-log.js';
import { buildEnvironmentVariablesOverride } from './build-env-vars.js';
import { getDispatcherIdempotencyConfig } from './idempotency.js';
import { resolveProjectName } from './resolve-project.js';
import { type BuildStarter, createBuildStarter } from './start-build.js';
import {
  getMaxThrottleAttempts as defaultGetMaxThrottleAttempts,
  isRequeuedForThrottleSignal,
  isThrottleAllowlisted,
  RequeuedForThrottleSignal,
  readThrottleAttempt,
  sendMessageWithDelay,
} from './throttle.js';

// ────────────────────────────────────────────────────────────────────────
// Logger / Metrics narrow seams (kept minimal so tests can inject doubles)
// ────────────────────────────────────────────────────────────────────────

/**
 * Narrow logger interface used by the handler. The production binding is
 * Powertools `Logger` (whose `info` / `warn` / `error` methods accept
 * `(message, attrs)` calls). Tests inject a fake that captures every
 * `(level, message, attrs)` call so log-line assertions don't depend on
 * stdout interception.
 */
export interface DispatcherLoggerLike {
  info(message: string, attrs?: Record<string, unknown>): void;
  warn(message: string, attrs?: Record<string, unknown>): void;
  error(message: string, attrs?: Record<string, unknown>): void;
}

/**
 * Narrow metrics interface used by the handler. The production binding
 * publishes a single `DispatcherResult` count metric per record using
 * Powertools `Metrics.singleMetric()` so dimension state does not bleed
 * across records (Powertools v2 Metrics dimensions are namespace-wide
 * unless `singleMetric()` is used). Tests inject a fake that captures
 * every `publish(outcome, eventType)` call.
 */
export interface DispatcherMetricsLike {
  publish(outcome: string, eventType: string): void;
}

/**
 * Build the production Logger seam from a fresh Powertools `Logger`
 * instance. The Powertools `Logger.info(message, ...extras)` signature is
 * deliberately variadic and accepts a wide range of extra-input shapes;
 * our narrow `(message, attrs?)` seam is a strict subset, so we forward
 * `attrs` as the single extra payload object — exactly the shape
 * Powertools serializes to a structured log line.
 */
function makeDefaultLoggerSeam(): DispatcherLoggerLike {
  const logger = new Logger({ serviceName: 'event-router-dispatcher' });
  return {
    info(message: string, attrs?: Record<string, unknown>): void {
      logger.info(message, attrs ?? {});
    },
    warn(message: string, attrs?: Record<string, unknown>): void {
      logger.warn(message, attrs ?? {});
    },
    error(message: string, attrs?: Record<string, unknown>): void {
      logger.error(message, attrs ?? {});
    },
  };
}

/**
 * Build the production Metrics seam from a Powertools `Metrics` instance.
 * Each `publish(...)` call uses `singleMetric()` to scope dimensions to
 * the single `DispatcherResult` count emission, so per-record dimensions
 * (`outcome`, `event_type`) do not leak into subsequent emissions in the
 * same Lambda invocation (design.md line 8.3 contract — per-outcome
 * counters, no cross-record bleed).
 */
function makeDefaultMetricsSeam(metrics: Metrics): DispatcherMetricsLike {
  return {
    publish(outcome: string, eventType: string): void {
      const single = metrics.singleMetric();
      single.addDimension('outcome', outcome);
      single.addDimension('event_type', eventType);
      single.addMetric('DispatcherResult', MetricUnit.Count, 1);
    },
  };
}

// ────────────────────────────────────────────────────────────────────────
// Module-scoped lazy production singletons (mirror enqueue.ts pattern)
// ────────────────────────────────────────────────────────────────────────

/**
 * Module-scoped wrapped dispatcher — built lazily so that test mocks of
 * `getDispatcherIdempotencyConfig` / Powertools `makeIdempotent` are
 * honored when `createHandler({})` is called. Reset by `_resetForTesting`
 * between tests.
 */
let cachedWrappedDispatch: ((input: DispatchInput) => Promise<void>) | null = null;

/**
 * Test-only: reset the module-scoped lazy singletons so `aws-sdk-client-mock`
 * + the mocked Powertools `makeIdempotent` rebind cleanly between tests.
 */
export function _resetForTesting(): void {
  cachedWrappedDispatch = null;
}

// ────────────────────────────────────────────────────────────────────────
// DispatchInput shape (the value passed into the Powertools-wrapped fn)
// ────────────────────────────────────────────────────────────────────────

/**
 * Input passed to {@link dispatchEventInner} (the Powertools-wrapped
 * function). The `correlationId` field is the JMESPath idempotency key
 * configured by `getDispatcherIdempotencyConfig` (`eventKeyJmesPath:
 * "correlationId"` — design.md line 624). The remaining fields are the
 * dispatcher's working set.
 */
interface DispatchInput {
  /** Top-level idempotency key consumed by Powertools (JMESPath). */
  readonly correlationId: string;
  /** Parsed canonical event payload. */
  readonly event: CanonicalEvent;
  /** SQS messageId of the inbound record (carried into the sentinel). */
  readonly sqsMessageId: string;
  /** Verbatim original SQS body for re-enqueue (no re-serialization). */
  readonly sqsMessageBody: string;
  /** 0-based current throttle attempt parsed from `messageAttributes`. */
  readonly currentThrottleAttempt: number;
}

// ────────────────────────────────────────────────────────────────────────
// Handler factory: assembles an SQS batch handler from injectable deps.
// ────────────────────────────────────────────────────────────────────────

/**
 * Dependency-injection options for {@link createHandler}. Production
 * callers omit options (real Powertools / Logger / Metrics / SDK
 * clients are constructed lazily). Tests inject test doubles for
 * {@link DispatcherLoggerLike} / {@link DispatcherMetricsLike}, an
 * override for `mainQueueUrl`, and stubs for the underlying
 * services so the integration test exercises wiring rather than
 * SDK reach-through.
 */
export interface CreateHandlerOptions {
  readonly logger?: DispatcherLoggerLike;
  readonly metrics?: DispatcherMetricsLike;
  readonly attemptLog?: AttemptLog;
  readonly buildStarter?: BuildStarter;
  readonly idempotencyConfig?: IdempotencyConfigBundle;
  readonly mainQueueUrl?: string;
  readonly getMaxThrottleAttempts?: () => Promise<number>;
}

/**
 * Build the Dispatcher SQS batch handler. The factory pattern lets tests
 * inject narrow seams without dragging in `aws-sdk-client-mock` patches
 * for Powertools internals; production call sites pass nothing and get
 * the lazy real wiring.
 */
export function createHandler(
  options: CreateHandlerOptions = {},
): (event: SQSEvent) => Promise<SQSBatchResponse> {
  const logger: DispatcherLoggerLike = options.logger ?? makeDefaultLoggerSeam();
  const metrics: DispatcherMetricsLike =
    options.metrics ??
    makeDefaultMetricsSeam(new Metrics({ namespace: 'event-router', serviceName: 'dispatcher' }));
  const attemptLog: AttemptLog = options.attemptLog ?? createAttemptLog();
  const buildStarter: BuildStarter = options.buildStarter ?? createBuildStarter();
  const getMaxAttempts = options.getMaxThrottleAttempts ?? defaultGetMaxThrottleAttempts;

  /**
   * Read the SQS Main Queue URL from the injected option or the
   * CDK-injected env var. We resolve at handler-build time rather than
   * at module-import time so test-time `process.env` overrides take
   * effect.
   */
  function readMainQueueUrl(): string {
    if (options.mainQueueUrl !== undefined && options.mainQueueUrl !== '') {
      return options.mainQueueUrl;
    }
    const fromEnv = process.env.MAIN_QUEUE_URL;
    if (fromEnv === undefined || fromEnv === '') {
      throw new Error(
        'MAIN_QUEUE_URL is not set: Dispatcher Lambda requires the CDK-injected MAIN_QUEUE_URL env var to re-enqueue throttled messages (design.md line 758 / Req 9.3).',
      );
    }
    return fromEnv;
  }

  // ── Powertools-wrapped inner function ───────────────────────────────
  //
  // Body of `dispatchEventInner` follows the design.md control flow at
  // lines 422-443:
  //   1. attemptLogGate(correlationId) — reconciliation gate Read.
  //      If status=started + buildId present → log + metric +
  //      return (Powertools writes Completed via the wrapped return).
  //   2. resolveProjectName → buildEnvVars → startBuild → recordStarted →
  //      log + metric + return (ORDER INVARIANT: recordStarted BEFORE
  //      Powertools Completed write).
  //   3. throttle catch:
  //      - if attempt+1 > MAX → recordFailure(throttle-exhausted) →
  //        log + metric + throw err (terminal).
  //      - else → recordFailure(throttle) → sendMessageWithDelay →
  //        log + metric + throw RequeuedForThrottleSignal (sentinel).
  //   4. terminal catch: recordFailure(reason) → log + metric + throw err.

  async function dispatchEventInner(input: DispatchInput): Promise<void> {
    const { event, correlationId, sqsMessageId, sqsMessageBody, currentThrottleAttempt } = input;

    // (1) Reconciliation gate (design.md lines 365-370).
    const started = await attemptLog.getStartedRecord(correlationId);
    if (started !== null) {
      logger.info('dispatcher:reconciled-skip-startbuild', {
        correlationId,
        buildId: started.buildId,
        eventType: event.eventType,
      });
      metrics.publish('reconciled-skip-startbuild', event.eventType);
      // null return → Powertools writes Completed for the prior buildId
      // record (the gate "repairs" the missing Completed write).
      return;
    }

    try {
      // (2) Happy path — resolve → startBuild → recordStarted.
      const projectName = await resolveProjectName(event.routing.logicalRouteId);
      const envVars = buildEnvironmentVariablesOverride(event);
      const { buildId } = await buildStarter.start({
        projectName,
        environmentVariablesOverride: envVars,
        idempotencyToken: correlationId,
      });
      // ORDER INVARIANT (design.md line 487): recordStarted MUST run
      // BEFORE Powertools writes Completed. Powertools does its
      // Completed write only AFTER this wrapped function returns, so
      // any code reached here is structurally-prior-to-Completed.
      await attemptLog.recordStarted(correlationId, event.eventType, buildId);
      logger.info('dispatcher:started', {
        correlationId,
        buildId,
        eventType: event.eventType,
      });
      metrics.publish('started', event.eventType);
      return;
    } catch (err) {
      // (3) Throttle classification (design.md line 484: 4-name allowlist).
      if (isThrottleAllowlisted(err)) {
        const max = await getMaxAttempts();
        const next = currentThrottleAttempt + 1;
        if (next > max) {
          // Throttle exhausted → terminal (design.md line 484).
          await attemptLog.recordFailure(
            correlationId,
            event.eventType,
            `throttle-exhausted:${currentThrottleAttempt}`,
          );
          logger.error('dispatcher:failed', {
            correlationId,
            reason: 'throttle-exhausted',
            attempt: currentThrottleAttempt,
            eventType: event.eventType,
          });
          metrics.publish('failed-throttle-exhausted', event.eventType);
          throw err;
        }

        // Throttle re-enqueue path (design.md lines 432-437):
        // recordFailure → SendMessage → throw sentinel (in this order;
        // SendMessage failure must surface as a normal terminal throw
        // so a phantom new message is never associated with a sentinel).
        await attemptLog.recordFailure(correlationId, event.eventType, 'throttle');
        const requeue = await sendMessageWithDelay({
          queueUrl: readMainQueueUrl(),
          messageBody: sqsMessageBody,
          originalMessageId: sqsMessageId,
          currentAttempt: currentThrottleAttempt,
        });
        logger.info('dispatcher:throttled-requeued', {
          correlationId,
          originalMessageId: sqsMessageId,
          newMessageId: requeue.newMessageId,
          delaySeconds: requeue.delaySeconds,
          throttleAttempt: requeue.newThrottleAttempt,
          eventType: event.eventType,
        });
        metrics.publish('throttled-requeued', event.eventType);
        throw new RequeuedForThrottleSignal({
          originalMessageId: sqsMessageId,
          newMessageId: requeue.newMessageId,
          throttleAttempt: requeue.newThrottleAttempt,
        });
      }

      // (4) Terminal non-throttle (design.md lines 392-395).
      const reason = err instanceof Error ? `${err.name}:${err.message}` : String(err);
      await attemptLog.recordFailure(correlationId, event.eventType, reason);
      logger.error('dispatcher:failed', {
        correlationId,
        reason,
        eventType: event.eventType,
      });
      metrics.publish('failed', event.eventType);
      throw err;
    }
  }

  /**
   * Lazy bind of `makeIdempotent` so the test mock factory has a chance to
   * substitute the wrapper before construction. Once built per Lambda
   * invocation, the wrapped function is reused for every record in the
   * batch (Powertools is invocation-state-free; the persistence layer
   * carries per-key state).
   */
  function getWrappedDispatch(): (input: DispatchInput) => Promise<void> {
    if (cachedWrappedDispatch !== null) return cachedWrappedDispatch;
    const bundle = options.idempotencyConfig ?? getDispatcherIdempotencyConfig();
    cachedWrappedDispatch = makeIdempotent(dispatchEventInner, { ...bundle });
    return cachedWrappedDispatch;
  }

  // ── Outer SQS batch handler ─────────────────────────────────────────
  //
  // Catch order is pinned by design.md line 473 / contract invariant:
  //   1. RequeuedForThrottleSignal → original message NOT in
  //      batchItemFailures (sentinel was the success-of-original outcome).
  //   2. IdempotencyAlreadyInProgressError → message IS in
  //      batchItemFailures (short-window retry).
  //   3. terminal → message IS in batchItemFailures (DLQ on
  //      maxReceiveCount=10).

  return async (event: SQSEvent): Promise<SQSBatchResponse> => {
    const itemFailures: SQSBatchItemFailure[] = [];

    for (const record of event.Records) {
      // ── (a) Parse — failure surfaces as batchItemFailures only.
      let parsed: CanonicalEvent;
      try {
        const decoded = JSON.parse(record.body) as unknown;
        parsed = CanonicalEvent.parse(decoded);
      } catch (err) {
        const reason =
          err instanceof Error ? `parse-error:${err.name}:${err.message}` : 'parse-error:unknown';
        logger.error('dispatcher:failed', {
          messageId: record.messageId,
          reason,
        });
        metrics.publish('failed-parse', 'unknown');
        itemFailures.push({ itemIdentifier: record.messageId });
        continue;
      }

      const currentThrottleAttempt = readThrottleAttempt(record.messageAttributes);

      // ── (b) Wrapped dispatch + outer-handler catch chain.
      try {
        const wrapped = getWrappedDispatch();
        await wrapped({
          correlationId: parsed.correlationId,
          event: parsed,
          sqsMessageId: record.messageId,
          sqsMessageBody: record.body,
          currentThrottleAttempt,
        });
      } catch (err) {
        // 1. RequeuedForThrottleSignal — sentinel path. Original message
        //    is batch-success (NOT added to batchItemFailures); the new
        //    delayed message was already enqueued inside the wrapped fn.
        if (isRequeuedForThrottleSignal(err) || err instanceof RequeuedForThrottleSignal) {
          continue;
        }
        // 2. IdempotencyAlreadyInProgressError — short-window retry. The
        //    timing invariant in idempotency.ts guarantees the in-progress
        //    record self-expires within the CodeBuild API exactly-once
        //    window, so a future SQS redelivery will succeed.
        if (err instanceof IdempotencyAlreadyInProgressError) {
          logger.info('dispatcher:in-progress-deferred', {
            correlationId: parsed.correlationId,
            messageId: record.messageId,
            eventType: parsed.eventType,
          });
          metrics.publish('in-progress-deferred', parsed.eventType);
          itemFailures.push({ itemIdentifier: record.messageId });
          continue;
        }
        // 3. Terminal — SQS retries the message until maxReceiveCount=10
        //    flips it to the DLQ. The Attempt Log already carries the
        //    failure reason for DLQ Notifier enrichment (Req 7.2).
        itemFailures.push({ itemIdentifier: record.messageId });
      }
    }

    return { batchItemFailures: itemFailures };
  };
}

/**
 * Production SQS Lambda handler — wraps {@link createHandler} lazily on
 * first invocation. Lambda runtime invokes this export.
 *
 * Lazy construction is required because {@link createAttemptLog} reads
 * `DISPATCH_ATTEMPT_LOG_TABLE_NAME` eagerly (design.md line 968 / Req
 * 6.4): if we build the handler at module-import time, any unit test that
 * imports this module (e.g., to drive `createHandler` directly) would
 * trigger the env-var check before the test's `beforeEach` populates it.
 * The Lambda cold-start cost of this lazy gate is one boolean check per
 * invocation — negligible.
 */
let _productionHandler: ((event: SQSEvent) => Promise<SQSBatchResponse>) | null = null;
export const handler = async (event: SQSEvent): Promise<SQSBatchResponse> => {
  if (_productionHandler === null) {
    _productionHandler = createHandler();
  }
  return _productionHandler(event);
};
