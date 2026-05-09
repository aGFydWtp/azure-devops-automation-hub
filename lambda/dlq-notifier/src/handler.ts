// DLQ Notifier handler — EventBridge-Scheduler-driven DLQ poller that
// implements the archive-first 4-step ordering inside a Powertools
// Idempotency wrapped function:
//   STEP 1: S3 PutObject (Object Lock COMPLIANCE) →
//   STEP 2: SNS Publish (failure topic) →
//   STEP 3: Powertools Completed (atomic at wrapped fn return) →
//   STEP 4: SQS DeleteMessage (DLQ residue cleanup).
//
// Requirements covered: 7.1, 7.2, 7.4
// Boundary: lambda/dlq-notifier/handler (task 4.4 — integration)
//
// Spec anchors:
// - requirements.md Requirement 7 / AC 7.1: 任意のメッセージが DLQ に送出
//   されたとき、失敗通知トピックにイベントを発火する。Powertools wrapped
//   関数内 atomic で archive-first 順序を構造保証することで、STEP 1 失敗時
//   の多重通知 0 と STEP 2 失敗時の at-least-once 通知を両立。
// - requirements.md Requirement 7 / AC 7.2: DLQ 各メッセージから eventType /
//   リソース ID / CORRELATION_ID / 最終失敗理由 / 最終試行時刻を取得可能と
//   する。Attempt Log Read enrich + zod 失敗時の `unparseable: true` で網羅。
// - requirements.md Requirement 7 / AC 7.4: 運用者の操作による DLQ メッセージ
//   再投入手段を提供する。S3 archive (Object Lock COMPLIANCE) が SoT、
//   `scripts/replay-archive.ts` 入力源。
// - design.md "DLQ Path: archive-first → notify → delete" lines 489-547:
//   sequence diagram の 4 ステップ順序 + STEP 1/2 失敗時の Powertools throw
//   既定挙動 (IN_PROGRESS 削除 → SNS / DeleteMessage 抑止) + AlreadyCompleted
//   時の DeleteMessage cleanup + at-least-once SNS の根拠。
// - design.md "Components and Interfaces" line 630: `dlq-notifier/handler.ts`
//   の責務 (DLQ ReceiveMessage + payload 解釈 + Attempt Log 参照 + 4 ステップ
//   順序、Powertools Idempotency wrapped)。
// - design.md "DLQ Notifier Lambda" lines 869-925: responsibilities
//   (1 起動 = MaxMessages 10 / VT 120s)、batch contract、payload exclusion、
//   unparseable=true での publish、archive cardinality = exactly-once at
//   sqsMessageId level、SNS = at-least-once。
// - design.md line 911: Batch contract — `MaxNumberOfMessages=10`,
//   `VisibilityTimeout=120s`, `AttributeNames=All`,
//   `MessageAttributeNames=All`。
//
// IMPLEMENTATION NOTE — STEP 3 → STEP 4 ordering boundary
//
//   Powertools v2 writes the Completed record AS PART OF the wrapped
//   function's successful return; it does NOT expose a "Completed
//   written" callback. Therefore STEP 4 (DeleteMessage) MUST be issued
//   from the OUTER handler AFTER `await wrappedProcess(...)` resolves
//   successfully — that resolution is the synchronous-after signal that
//   Powertools has already persisted Completed.
//
//   For the AlreadyCompleted replay path, Powertools returns the cached
//   result without invoking the inner function. The inner function tracks
//   "did I run on this invocation?" via a per-invocation boolean closure;
//   the outer handler distinguishes the two cases by inspecting that
//   boolean and emits the matching log line (`dlq:archived-and-notified`
//   vs `dlq:already-archived-deleted`). DeleteMessage is issued in BOTH
//   cases (residue cleanup is the design contract — design line 522).
//
//   This split is structural rather than aesthetic: it preserves the
//   spec's STEP 1 → 2 → 3 → 4 ordering even though Powertools' API
//   conflates "fn returns" with "Completed persisted".

import {
  IdempotencyAlreadyInProgressError,
  makeIdempotent,
} from '@aws-lambda-powertools/idempotency';
import { Logger } from '@aws-lambda-powertools/logger';
import { DeleteMessageCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { CanonicalEvent, type IdempotencyConfigBundle } from '@event-router/shared';
import type { ScheduledEvent } from 'aws-lambda';

import { type ArchiveClient, type ArchiveResult, createArchiveClient } from './archive.js';
import {
  type AttemptLogReadEntry,
  type AttemptLogReader,
  createAttemptLogReader,
} from './attempt-log.js';
import { getNotifierIdempotencyConfig } from './idempotency.js';
import { createSnsPublisher, type SnsPublisher } from './publish.js';

// ────────────────────────────────────────────────────────────────────────
// Logger narrow seam (kept minimal so tests can inject doubles)
// ────────────────────────────────────────────────────────────────────────

/**
 * Narrow logger interface used by the handler. The production binding is
 * Powertools `Logger` (whose `info` / `warn` / `error` methods accept
 * `(message, attrs)` calls). Tests inject a fake that captures every
 * `(level, message, attrs)` call so log-line assertions do not depend on
 * stdout interception (mirrors the dispatcher's seam at design.md line 740-787).
 */
export interface NotifierLoggerLike {
  info(message: string, attrs?: Record<string, unknown>): void;
  warn(message: string, attrs?: Record<string, unknown>): void;
  error(message: string, attrs?: Record<string, unknown>): void;
}

function makeDefaultLoggerSeam(): NotifierLoggerLike {
  const logger = new Logger({ serviceName: 'event-router-dlq-notifier' });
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

// ────────────────────────────────────────────────────────────────────────
// Default values for SQS receive parameters (design.md line 911)
// ────────────────────────────────────────────────────────────────────────

const DEFAULT_RECEIVE_MAX_MESSAGES = 10;
const DEFAULT_RECEIVE_VISIBILITY_TIMEOUT_SECONDS = 120;

// ────────────────────────────────────────────────────────────────────────
// Module-scoped lazy production singletons
// ────────────────────────────────────────────────────────────────────────

/**
 * Module-scoped wrapped processor. Built lazily so test mocks of
 * `getNotifierIdempotencyConfig` / Powertools `makeIdempotent` are
 * honoured when `createHandler({})` is called. Reset by
 * `_resetHandlerForTesting` between tests.
 */
let cachedWrappedProcess: ((input: WrappedProcessInput) => Promise<WrappedProcessResult>) | null =
  null;

/**
 * Test-only: reset the module-scoped lazy singletons so
 * `aws-sdk-client-mock` + the mocked Powertools `makeIdempotent` rebind
 * cleanly between tests.
 */
export function _resetHandlerForTesting(): void {
  cachedWrappedProcess = null;
}

// ────────────────────────────────────────────────────────────────────────
// Per-invocation flag for the inner / outer split (see top-of-file note)
// ────────────────────────────────────────────────────────────────────────

/**
 * Sentinel returned by the wrapped function. The shape lets the outer
 * handler distinguish a real run (`ran: true`, side effects executed)
 * from an AlreadyCompleted replay (cached `ran: false` value returned by
 * Powertools without invoking the inner fn).
 */
interface WrappedProcessResult {
  readonly ran: boolean;
}

/**
 * Input passed to the Powertools-wrapped `processMessage`. The
 * `sqsMessageId` field is the JMESPath idempotency key configured by
 * `getNotifierIdempotencyConfig` (`eventKeyJmesPath: "sqsMessageId"`,
 * design.md line 631 / 940).
 */
interface WrappedProcessInput {
  /** Top-level idempotency key consumed by Powertools (JMESPath). */
  readonly sqsMessageId: string;
  /** Verbatim original SQS message Body. */
  readonly body: string;
  /** SQS Attributes (e.g. `SentTimestamp`). */
  readonly attributes: Record<string, string> | undefined;
  /** SQS message attributes (custom). */
  readonly messageAttributes: Record<string, unknown> | undefined;
  /** ReceiptHandle is informational only here — outer handler issues Delete. */
  readonly receiptHandle: string | undefined;
}

// ────────────────────────────────────────────────────────────────────────
// Handler factory: assembles the EventBridge-Scheduler-driven handler
// from injectable deps.
// ────────────────────────────────────────────────────────────────────────

/**
 * Dependency-injection options for {@link createHandler}. Production
 * callers omit options (real Powertools / Logger / SDK clients are
 * constructed lazily). Tests inject narrow seams + stubs so the
 * integration test exercises wiring rather than SDK reach-through.
 */
export interface CreateHandlerOptions {
  readonly sqsClient?: SQSClient;
  readonly archiveClient?: ArchiveClient;
  readonly attemptLogReader?: AttemptLogReader;
  readonly snsPublisher?: SnsPublisher;
  readonly idempotencyConfig?: IdempotencyConfigBundle;
  readonly logger?: NotifierLoggerLike;
  readonly dlqQueueUrl?: string;
  readonly receiveMaxMessages?: number;
  readonly receiveVisibilityTimeoutSeconds?: number;
}

/**
 * Outer-handler return shape. `processed` counts messages that completed
 * STEPs 1-4 (or were AlreadyCompleted residue-cleaned). `failed` counts
 * messages whose wrapped function threw — Powertools deleted the
 * IN_PROGRESS record so the next Scheduler invocation will retry from
 * STEP 1 (design.md lines 526 / 529).
 */
export interface NotifierHandlerResult {
  readonly processed: number;
  readonly failed: number;
}

/** Lambda-runtime payload type — EventBridge Scheduler does not deliver
 *  body content the handler reads; the type is kept for documentation. */
export type NotifierEvent = ScheduledEvent | unknown;

/**
 * Build the DLQ Notifier handler. The factory pattern lets tests inject
 * narrow seams without dragging in `aws-sdk-client-mock` patches for
 * Powertools internals; production call sites pass nothing and get the
 * lazy real wiring.
 */
export function createHandler(
  options: CreateHandlerOptions = {},
): (event: NotifierEvent) => Promise<NotifierHandlerResult> {
  const logger: NotifierLoggerLike = options.logger ?? makeDefaultLoggerSeam();
  const sqsClient = options.sqsClient ?? new SQSClient({});
  const receiveMaxMessages = options.receiveMaxMessages ?? DEFAULT_RECEIVE_MAX_MESSAGES;
  const receiveVisibilityTimeoutSeconds =
    options.receiveVisibilityTimeoutSeconds ?? DEFAULT_RECEIVE_VISIBILITY_TIMEOUT_SECONDS;

  /**
   * Resolve the DLQ queue URL from the injected option or the
   * CDK-injected env var. We resolve at handler-build time rather than
   * at module-import time so test-time `process.env` overrides take
   * effect.
   */
  function readDlqQueueUrl(): string {
    if (options.dlqQueueUrl !== undefined && options.dlqQueueUrl !== '') {
      return options.dlqQueueUrl;
    }
    const fromEnv = process.env.DLQ_QUEUE_URL;
    if (fromEnv === undefined || fromEnv === '') {
      throw new Error(
        'DLQ_QUEUE_URL is not set: DLQ Notifier requires the CDK-injected DLQ_QUEUE_URL env var to address the SQS DLQ for ReceiveMessage / DeleteMessage (design.md line 911 / Req 7.1).',
      );
    }
    return fromEnv;
  }

  /**
   * Lazy-build the downstream service clients. We defer construction so
   * test-time env-var overrides applied in `beforeEach` are honoured:
   * `archive-client`, `attempt-log-reader`, and `sns-publisher` all
   * read CDK-injected env vars at construction time, and they would
   * otherwise crash at module import in test runs.
   */
  function buildArchiveClient(): ArchiveClient {
    return options.archiveClient ?? createArchiveClient();
  }
  function buildAttemptLogReader(): AttemptLogReader {
    return options.attemptLogReader ?? createAttemptLogReader();
  }
  function buildSnsPublisher(): SnsPublisher {
    return options.snsPublisher ?? createSnsPublisher();
  }

  // ── Inner: the Powertools-wrapped function ──────────────────────────
  //
  // Body follows design.md lines 489-547:
  //   1. Best-effort parse the SQS Body as a CanonicalEvent. zod failures
  //      are recorded as `unparseable=true` rather than aborting (design
  //      line 922).
  //   2. Read Attempt Log by `correlationId` for SNS / archive enrich
  //      (defensive `null` on read error → `'unknown'` fallback per
  //      design line 881).
  //   3. STEP 1: archiveClient.archive — full DLQ message JSON. Failure
  //      throws → Powertools deletes IN_PROGRESS → outer handler logs
  //      `dlq:archive-failed` and skips DeleteMessage.
  //   4. STEP 2: snsPublisher.publish — enriched event body. Failure
  //      throws → Powertools deletes IN_PROGRESS → outer handler logs
  //      `dlq:publish-failed` and skips DeleteMessage. Next Scheduler
  //      invocation re-archives (idempotent same-key PutObject) and
  //      re-publishes (SNS at-least-once).
  //   5. Record `sqsMessageId` in `ranInThisInvocation` so the outer
  //      handler can emit the correct log line, then return. Powertools
  //      writes Completed AFTER this return; the outer handler then
  //      issues STEP 4 (DeleteMessage).
  //
  // `ranInThisInvocation` is a single Set instance shared with the outer
  // handler via closure. The outer handler **clears** the Set at the
  // start of each scheduler invocation, so identity is invocation-scoped
  // even on warm-container reuse. This achieves two design contracts:
  //   (a) On a warm-container re-invocation, a Powertools cache-hit for
  //       a previously-processed `sqsMessageId` is observed as
  //       `has() === false` → outer logs `dlq:already-archived-deleted`
  //       per design.md line 522.
  //   (b) Memory does not grow unboundedly across invocations (the Set
  //       is reset, never accumulating across the container's lifetime).

  const ranInThisInvocation = new Set<string>();

  async function processMessage(
    input: WrappedProcessInput,
    archiveClient: ArchiveClient,
    attemptLogReader: AttemptLogReader,
    snsPublisher: SnsPublisher,
  ): Promise<WrappedProcessResult> {
    const { sqsMessageId, body, attributes } = input;

    // (1) Best-effort parse.
    let parsed: CanonicalEvent | null = null;
    let unparseable = false;
    try {
      parsed = CanonicalEvent.parse(JSON.parse(body));
    } catch {
      unparseable = true;
    }

    // (2) Defensive Attempt Log read — null on missing or error.
    let logEntry: AttemptLogReadEntry | null = null;
    if (parsed !== null) {
      try {
        logEntry = await attemptLogReader.readByCorrelationId(parsed.correlationId);
      } catch {
        logEntry = null;
      }
    }

    // STEP 1: S3 archive — full DLQ message JSON.
    //
    // We capture the inbound message verbatim (body + receipt metadata +
    // attributes) plus parsed event and Attempt Log enrichment so the
    // archive object is the SoT for any later replay or investigation
    // (Req 7.2 / 7.4). Capturing happens inside the wrapped fn so
    // Powertools' IN_PROGRESS gate covers the entire archive call.
    let archiveResult: ArchiveResult;
    try {
      const fullDlqMessage = {
        sqsMessageId,
        body,
        attributes,
        messageAttributes: input.messageAttributes,
        receiptHandle: input.receiptHandle,
        event: {
          eventType: parsed?.eventType ?? 'unknown',
          correlationId: parsed?.correlationId ?? sqsMessageId,
          ...(parsed?.resource !== undefined ? { resource: parsed.resource } : {}),
          ...(unparseable ? { unparseable: true } : {}),
        },
        attemptLog: {
          ...(logEntry?.status !== undefined ? { status: logEntry.status } : {}),
          ...(logEntry?.buildId !== undefined ? { buildId: logEntry.buildId } : {}),
          ...(logEntry?.firstReceivedAt !== undefined
            ? { firstReceivedAt: logEntry.firstReceivedAt }
            : {}),
          lastFailureReason: logEntry?.lastFailureReason ?? 'unknown',
          ...(logEntry?.lastAttemptAt !== undefined
            ? { lastAttemptAt: logEntry.lastAttemptAt }
            : {}),
          ...(logEntry?.attemptCount !== undefined ? { attemptCount: logEntry.attemptCount } : {}),
        },
      };
      archiveResult = await archiveClient.archive({
        sqsMessageId,
        fullDlqMessage,
      });
    } catch (err) {
      // STEP 1 failure log emitted from inside the wrap so we have full
      // context (sqsMessageId + reason). Powertools then deletes the
      // IN_PROGRESS record on the re-throw (per `getFunctionResult` in
      // the Powertools v2 source — see top-of-file note).
      logger.error('dlq:archive-failed', {
        sqsMessageId,
        reason: err instanceof Error ? `${err.name}:${err.message}` : String(err),
      });
      throw err;
    }

    // STEP 2: SNS Publish — explicit field selection (publish.ts enforces
    // structural no-payload-leak; we just hand it the enrich data).
    try {
      const enqueuedAt = computeEnqueuedAt(attributes);
      await snsPublisher.publish({
        eventType: parsed?.eventType ?? 'unknown',
        correlationId: parsed?.correlationId ?? sqsMessageId,
        sqsMessageId,
        enqueuedAt,
        ...(logEntry?.firstReceivedAt !== undefined
          ? { firstReceivedAt: logEntry.firstReceivedAt }
          : {}),
        lastFailureReason: logEntry?.lastFailureReason ?? 'unknown',
        ...(logEntry?.lastAttemptAt !== undefined ? { lastAttemptAt: logEntry.lastAttemptAt } : {}),
        ...(logEntry?.attemptCount !== undefined ? { attemptCount: logEntry.attemptCount } : {}),
        archiveS3Url: archiveResult.archiveS3Url,
        archiveS3VersionId: archiveResult.versionId,
        ...(unparseable ? { unparseable: true } : {}),
      });
    } catch (err) {
      logger.error('dlq:publish-failed', {
        sqsMessageId,
        archiveS3Url: archiveResult.archiveS3Url,
        archiveS3VersionId: archiveResult.versionId,
        reason: err instanceof Error ? `${err.name}:${err.message}` : String(err),
      });
      throw err;
    }

    // Record that the inner fn ran on THIS scheduler invocation for the
    // `sqsMessageId`. The outer handler consults `ranInThisInvocation`
    // immediately after the wrap returns to choose the log line. The
    // returned `ran: true` flag is informational only — Powertools
    // caches it and replays it on a later invocation, but on that later
    // invocation the outer handler injects a *fresh* Set, so
    // `has(sqsMessageId)` correctly returns false on the cache-hit and
    // we log `dlq:already-archived-deleted` per design.md line 522.
    ranInThisInvocation.add(input.sqsMessageId);

    // STEP 3 (Powertools Completed) is written by Powertools immediately
    // after this `return` — the outer handler then issues STEP 4.
    return { ran: true };
  }

  /**
   * Lazy bind of `makeIdempotent` so the test mock factory has a chance
   * to substitute the wrapper before construction. Once built per Lambda
   * invocation, the wrapped function is reused for every record in the
   * batch (Powertools is invocation-state-free; the persistence layer
   * carries per-key state).
   *
   * The `archiveClient` / `attemptLogReader` / `snsPublisher` instances
   * are bound here per-handler-invocation so the wrapped fn signature
   * stays single-arg (Powertools' JMESPath only inspects the first arg).
   */
  function getWrappedProcess(): (input: WrappedProcessInput) => Promise<WrappedProcessResult> {
    if (cachedWrappedProcess !== null) return cachedWrappedProcess;
    const bundle = options.idempotencyConfig ?? getNotifierIdempotencyConfig();
    const archiveClient = buildArchiveClient();
    const attemptLogReader = buildAttemptLogReader();
    const snsPublisher = buildSnsPublisher();
    cachedWrappedProcess = makeIdempotent(
      (input: WrappedProcessInput) =>
        processMessage(input, archiveClient, attemptLogReader, snsPublisher),
      { ...bundle },
    );
    return cachedWrappedProcess;
  }

  // ── Outer Scheduler-triggered handler ───────────────────────────────
  //
  // Control flow per design.md lines 489-547:
  //   (a) ReceiveMessage(MaxMessages=10, VT=120s) — design line 911.
  //   (b) For each message:
  //       - call wrappedProcess(input).
  //       - on success: STEP 4 — DeleteMessage(receiptHandle).
  //         Distinguish `ran: true` (`dlq:archived-and-notified`) from
  //         `ran: false` cached replay (`dlq:already-archived-deleted`,
  //         design line 522).
  //       - on `IdempotencyAlreadyInProgressError`: another Notifier
  //         instance is mid-processing the same sqsMessageId; let VT
  //         elapse so the next Scheduler invocation can pick it up.
  //         No DeleteMessage.
  //       - on STEP 1 throw: outer logs `dlq:archive-failed`, no Delete
  //         (multi-notify suppression).
  //       - on STEP 2 throw: outer logs `dlq:publish-failed`, no Delete
  //         (next cycle re-archives + re-publishes — SNS at-least-once).

  return async (_event: NotifierEvent): Promise<NotifierHandlerResult> => {
    // Reset the per-invocation Set so warm-container re-invocations start
    // with a fresh "ran in this invocation" view. Without this reset, a
    // Powertools cache-hit for an `sqsMessageId` first processed on a
    // prior invocation would still see `has() === true` and incorrectly
    // log `dlq:archived-and-notified` instead of the design-mandated
    // `dlq:already-archived-deleted` (design.md line 522). Reset rather
    // than reallocate so the inner fn's closure capture stays valid.
    ranInThisInvocation.clear();

    const queueUrl = readDlqQueueUrl();

    // (a) ReceiveMessage.
    const received = await sqsClient.send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: receiveMaxMessages,
        VisibilityTimeout: receiveVisibilityTimeoutSeconds,
        WaitTimeSeconds: 0,
        AttributeNames: ['All'],
        MessageAttributeNames: ['All'],
      }),
    );

    const messages = received.Messages ?? [];
    if (messages.length === 0) {
      return { processed: 0, failed: 0 };
    }

    let processed = 0;
    let failed = 0;
    const wrapped = getWrappedProcess();

    for (const message of messages) {
      const sqsMessageId = message.MessageId ?? '';
      const receiptHandle = message.ReceiptHandle;
      // Convert SDK MessageAttributeValue to plain unknown for archive
      // serialisation. The archive client just JSON.stringify-s this; we
      // intentionally do not project specific fields here.
      const messageAttributes =
        message.MessageAttributes !== undefined
          ? (message.MessageAttributes as unknown as Record<string, unknown>)
          : undefined;

      try {
        // (b) wrapped dispatch. Powertools either runs `processMessage`
        // (recording `sqsMessageId` in `ranInThisInvocation`) or returns
        // the cached result from a prior invocation without running the
        // inner fn. Either case is a "this message is done from STEP 1-3
        // perspective" signal; the only diff is which log line we emit.
        await wrapped({
          sqsMessageId,
          body: message.Body ?? '',
          attributes: message.Attributes,
          messageAttributes,
          receiptHandle,
        });

        // STEP 4: DeleteMessage. Issued AFTER the wrap returns
        // successfully (= Powertools already wrote Completed).
        if (receiptHandle === undefined || receiptHandle === '') {
          logger.warn('dlq:delete-skipped-missing-receipt', { sqsMessageId });
          processed += 1;
          continue;
        }
        try {
          await sqsClient.send(
            new DeleteMessageCommand({
              QueueUrl: queueUrl,
              ReceiptHandle: receiptHandle,
            }),
          );
        } catch (delErr) {
          // STEP 4 failure is exceedingly rare (post-Completed). Log
          // loudly and count as failed so the alarm surfaces; the next
          // Scheduler cycle will replay (Powertools cached) and try
          // STEP 4 again.
          logger.error('dlq:delete-failed', {
            sqsMessageId,
            reason: delErr instanceof Error ? `${delErr.name}:${delErr.message}` : String(delErr),
          });
          failed += 1;
          continue;
        }

        // Distinguish a fresh STEP-1-2 run from an AlreadyCompleted
        // replay. The inner fn populates `ranInThisInvocation` only when
        // it actually executed; a Powertools cache hit returns without
        // touching the set, so `has` correctly differentiates the two.
        if (ranInThisInvocation.has(sqsMessageId)) {
          logger.info('dlq:archived-and-notified', { sqsMessageId });
        } else {
          logger.info('dlq:already-archived-deleted', { sqsMessageId });
        }
        processed += 1;
      } catch (err) {
        if (err instanceof IdempotencyAlreadyInProgressError) {
          // Another Notifier is mid-processing this sqsMessageId. Skip
          // STEP 4 entirely so VT elapses and the next Scheduler cycle
          // picks it up.
          logger.info('dlq:in-progress-deferred', { sqsMessageId });
          failed += 1;
          continue;
        }
        // STEP 1 / STEP 2 throw paths: detailed log emitted from inside
        // the wrap. Outer just counts. No DeleteMessage.
        failed += 1;
      }
    }

    return { processed, failed };
  };
}

/**
 * Compute `enqueuedAt` from the SQS `SentTimestamp` attribute (epoch ms,
 * a string in the SDK shape). Falls back to "now" if unavailable —
 * design.md line 904 lists `enqueuedAt` as a publish field but does not
 * require it to come exclusively from SQS metadata, so a defensive
 * fallback keeps the publish path operational for malformed receives.
 */
function computeEnqueuedAt(attributes: Record<string, string> | undefined): string {
  const sentTimestampRaw = attributes?.SentTimestamp;
  if (sentTimestampRaw !== undefined && sentTimestampRaw !== '') {
    const millis = Number.parseInt(sentTimestampRaw, 10);
    if (Number.isFinite(millis) && millis > 0) {
      return new Date(millis).toISOString();
    }
  }
  return new Date().toISOString();
}

/**
 * Production Lambda handler — wraps {@link createHandler} lazily on
 * first invocation. Lambda runtime invokes this export.
 *
 * Lazy construction is required because the underlying clients (archive,
 * attempt-log, publish) read CDK-injected env vars eagerly: if we build
 * the handler at module-import time, any unit test that imports this
 * module (e.g. to drive `createHandler` directly) would trigger the
 * env-var checks before the test's `beforeEach` populates them.
 */
let _productionHandler: ((event: NotifierEvent) => Promise<NotifierHandlerResult>) | null = null;
export const handler = async (event: NotifierEvent): Promise<NotifierHandlerResult> => {
  if (_productionHandler === null) {
    _productionHandler = createHandler();
  }
  return _productionHandler(event);
};
