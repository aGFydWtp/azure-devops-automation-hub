// Shared helpers for the three Performance / Load scripts (task 7.6).
//
// Boundary: tests/perf (task 7.6)
//
// What lives here:
//   - Canonical-event payload builder + SQSRecord builder.
//   - Fake Logger / Metrics seams (capture every call) so the perf scripts
//     don't depend on stdout interception.
//   - Handler loader helpers that reset module-internal lazy state before
//     each scenario.
//
// IMPORTANT — Powertools mocking strategy (task 7.6 design decision):
//
// The perf scripts run in TWO modes:
//   (A) Smoke test (perf-smoke.test.ts) under vitest — uses `vi.mock` at the
//       smoke-test file level to short-circuit `@aws-lambda-powertools/
//       idempotency.makeIdempotent` to a deterministic in-memory replay
//       model. This keeps the smoke test sub-second and free of DDB SDK
//       round-trips.
//   (B) Standalone CLI (`tsx src/router-p95.ts` etc.) — uses REAL Powertools
//       with `aws-sdk-client-mock` intercepting the DynamoDBClient that
//       Powertools' DynamoDBPersistenceLayer constructs internally. ESM
//       module bindings are read-only, so we cannot patch
//       `makeIdempotent` from outside vitest; the SDK-level interception
//       is the only portable seam.
//
// Both modes exercise the SAME exported `runXxxPerf()` functions; the
// difference is purely in WHICH SDK clients are intercepted at call time.
// Each `runXxxPerf` configures `aws-sdk-client-mock` for SQS / SSM /
// CodeBuild / DynamoDB unconditionally — when (A) is in effect, the DDB
// calls Powertools would have made are absorbed by the smoke test's
// vi.mock; when (B) is in effect, the DDB-backed Powertools persistence
// layer round-trips through the mock.

import type { SQSBatchResponse, SQSEvent, SQSRecord } from 'aws-lambda';

// ── Canonical event + SQS record builders ───────────────────────────────

/** Canonical-event JSON shape the Dispatcher accepts. Keep in sync with
 * `lambda/dispatcher/src/handler.test.ts:buildPullRequestEvent`. */
export function buildPullRequestCanonical(correlationId: string): unknown {
  return {
    schemaVersion: '1',
    correlationId,
    traceId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
    eventType: 'git.pullrequest.updated',
    organization: 'contoso',
    project: 'web-app',
    receivedAt: '2026-05-09T00:00:00.000Z',
    routing: { logicalRouteId: 'pr-review' },
    resource: {
      kind: 'pull_request',
      repositoryId: 'repo-uuid-1',
      pullRequestId: 42,
      sourceCommit: 'abc1234',
    },
  };
}

export interface BuildSqsRecordOptions {
  readonly messageId?: string;
  readonly throttleAttempt?: number;
  readonly approximateReceiveCount?: number;
}

export function buildSqsRecord(body: string, opts: BuildSqsRecordOptions = {}): SQSRecord {
  const messageId = opts.messageId ?? 'perf-msg-1';
  const messageAttributes: SQSRecord['messageAttributes'] =
    opts.throttleAttempt !== undefined
      ? {
          throttleAttempt: {
            stringValue: String(opts.throttleAttempt),
            dataType: 'Number',
            stringListValues: [],
            binaryListValues: [],
          },
        }
      : {};
  return {
    messageId,
    receiptHandle: `rcpt-${messageId}`,
    body,
    attributes: {
      ApproximateReceiveCount: String(opts.approximateReceiveCount ?? 1),
      SentTimestamp: '0',
      SenderId: 's',
      ApproximateFirstReceiveTimestamp: '0',
    },
    messageAttributes,
    md5OfBody: 'x',
    eventSource: 'aws:sqs',
    eventSourceARN: 'arn:aws:sqs:us-east-1:123:event-router-perf-main',
    awsRegion: 'us-east-1',
  };
}

// ── Fake Logger / Metrics seams ────────────────────────────────────────

export interface DispatcherFakeLoggerCall {
  readonly level: 'info' | 'warn' | 'error';
  readonly message: string;
  readonly attrs: Record<string, unknown>;
}

export interface DispatcherFakeLogger {
  readonly logger: {
    info: (msg: string, attrs?: Record<string, unknown>) => void;
    warn: (msg: string, attrs?: Record<string, unknown>) => void;
    error: (msg: string, attrs?: Record<string, unknown>) => void;
  };
  readonly calls: DispatcherFakeLoggerCall[];
}

export function makeDispatcherFakeLogger(): DispatcherFakeLogger {
  const calls: DispatcherFakeLoggerCall[] = [];
  const make =
    (level: 'info' | 'warn' | 'error') =>
    (message: string, attrs: Record<string, unknown> = {}): void => {
      calls.push({ level, message, attrs });
    };
  return {
    logger: { info: make('info'), warn: make('warn'), error: make('error') },
    calls,
  };
}

export interface DispatcherFakeMetricCall {
  readonly outcome: string;
  readonly eventType: string;
}

export interface DispatcherFakeMetrics {
  readonly metrics: { publish: (outcome: string, eventType: string) => void };
  readonly calls: DispatcherFakeMetricCall[];
}

export function makeDispatcherFakeMetrics(): DispatcherFakeMetrics {
  const calls: DispatcherFakeMetricCall[] = [];
  return {
    metrics: {
      publish: (outcome: string, eventType: string) => {
        calls.push({ outcome, eventType });
      },
    },
    calls,
  };
}

// ── Handler loader (Dispatcher) ────────────────────────────────────────

export type DispatcherCreateHandler = (
  options: import('../../../lambda/dispatcher/src/handler.js').CreateHandlerOptions,
) => (event: SQSEvent) => Promise<SQSBatchResponse>;

export async function loadDispatcherCreateHandler(): Promise<{
  createHandler: DispatcherCreateHandler;
  _resetForTesting: () => void;
}> {
  const handlerModule = await import('../../../lambda/dispatcher/src/handler.js');
  // Reset the throttle module's lazy SQS client so aws-sdk-client-mock
  // intercepts the freshly-created instance (mirrors handler.test.ts
  // beforeEach).
  const throttleModule = await import('../../../lambda/dispatcher/src/throttle.js');
  throttleModule._resetClientForTesting();

  return {
    createHandler: handlerModule.createHandler as DispatcherCreateHandler,
    _resetForTesting: handlerModule._resetForTesting,
  };
}

// ── Handler loader (Router) ────────────────────────────────────────────

export interface RouterAppHandle {
  readonly app: { request: (url: string, init: RequestInit) => Promise<Response> };
  readonly _resetForTesting: () => void;
  readonly _resetEnqueueClient: () => void;
}

export async function loadRouterApp(): Promise<RouterAppHandle> {
  const handlerModule = await import('../../../lambda/router/src/handler.js');
  const enqueueModule = await import('../../../lambda/router/src/enqueue.js');
  return {
    app: handlerModule.app as RouterAppHandle['app'],
    _resetForTesting: handlerModule._resetForTesting,
    _resetEnqueueClient: enqueueModule._resetClientForTesting,
  };
}
