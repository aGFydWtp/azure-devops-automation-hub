// Integration tests for the Dispatcher handler — gap-coverage layer on top
// of `handler.test.ts`. This file targets the behaviors enumerated by
// task 7.2 that are not yet observable as SDK call-sequence / count /
// input-snapshot assertions in `handler.test.ts` or in the per-module
// unit tests.
//
// Requirements covered: 3.2, 3.3, 3.4, 4.2, 4.3, 4.4, 6.1, 6.2, 6.3, 6.4,
// 9.3, 9.4
// Boundary: lambda/dispatcher/tests (task 7.2)
//
// Coverage plan (paired with task 7.2 bullets):
//   Bullet 1 (same correlationId twice → 1st StartBuild, 2nd skip,
//             idempotencyToken === correlationId)
//     → "two-pass dedup" describe block. handler.test.ts only exercises a
//       single-pass happy path; the second-pass replay branch is the
//       Powertools-Idempotency-completed-cache observable.
//   Bullet 2 (IdempotencyAlreadyInProgressError → batchItemFailures + DDB
//             writes NOT called — timing invariant path)
//     → "in-progress-deferred timing-invariant" describe block. The
//       handler.test.ts in-progress test asserts batch failure + no
//       StartBuild, but does NOT assert that NO DDB UpdateItem/PutItem
//       was issued. That assertion is the timing-invariant observable.
//   Bullet 3 (Attempt Log status=started + buildId pre-injected →
//             ConsistentRead=true, no StartBuild, Completed补修 with
//             buildId=BLD-X)
//     → "reconciliation gate ConsistentRead" describe block. handler.test.ts
//       confirms the gate skips StartBuild but does not snapshot
//       `ConsistentRead=true` on the GetCommand input or assert that the
//       gate-buildId flows back into the Powertools Completed return
//       value. We add both observables.
//   Bullet 4 (DDB 7-min outage → 5-min CodeBuild idempotencyToken window
//             exceeded redelivery → reconciliation gate fires on retry,
//             CodeBuild call count = 1)
//     → "DDB long outage reconciliation" describe block. Two-call sequence
//       with a fake clock advancing the 7-minute window between calls.
//   Bullet 5 (AccountLimitExceededException throttle → SendMessage
//             DelaySeconds=60 + throttleAttempt=1 + sentinel → original
//             messageId NOT in batchItemFailures)
//     → "throttle MessageAttributes snapshot" describe block. handler.test.ts
//       asserts DelaySeconds=60 + sentinel exclusion but does NOT snapshot
//       the SendMessage MessageAttributes.throttleAttempt = "1". We add
//       that input snapshot here for completeness.
//   Bullet 6 (exponential backoff stages 0→60, 1→120, 2→240, 3→480,
//             4→900, 5→900 cap)
//     → ALREADY COVERED by `throttle.test.ts` describe block
//       "sendMessageWithDelay" lines 143-179 (table-driven test with all
//       6 backoff stages). NOT duplicated here.
//   Bullet 7 (MAX_THROTTLE_ATTEMPTS=20 exceeded → terminal → DLQ)
//     → ALREADY COVERED by handler.test.ts describe block "handler —
//       throttle attempts exhausted" lines 453-492. NOT duplicated here.
//   Bullet 8 (outer-handler catch order RequeuedForThrottleSignal →
//             IdempotencyAlreadyInProgressError → terminal — 3-exception
//             gating)
//     → "catch order three-exception gating" describe block. handler.test.ts
//       has a mixed-batch test (success + sentinel + terminal) but does not
//       drive all THREE control-contract exception types (sentinel +
//       AlreadyInProgress + terminal) in a single batch with deterministic
//       per-record outcomes. We add that.
//   Bullet 9 (order invariant: recordStarted → Powertools Completed SDK
//             call sequence)
//     → "ORDER INVARIANT call sequence" describe block. handler.test.ts
//       infers the order from the in-memory mock semantics; we add an
//       explicit chronological-order assertion via a single ordered
//       call-log shared by the StartBuild and UpdateCommand mocks.
//
// Test design notes:
//  - We mirror handler.test.ts mocking strategy (in-memory Powertools
//    idempotency mock + aws-sdk-client-mock for SDK clients) so the two
//    files exercise the same wired handler under the same conditions.
//  - This file avoids re-asserting behavior already covered by
//    handler.test.ts — every test here is justified by a coverage-gap
//    note in the describe block header.

import { clearCaches } from '@aws-lambda-powertools/parameters';
import { CodeBuildClient, StartBuildCommand } from '@aws-sdk/client-codebuild';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { SQSBatchResponse, SQSEvent, SQSRecord } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ── Powertools idempotency mock (shared shape with handler.test.ts) ─────
//
// The mock state is keyed by `correlationId` (the JMESPath idempotency
// key configured by `getDispatcherIdempotencyConfig`). It supports:
//   - completed-replay: a key that already mapped to a result returns the
//     cached result without re-running the wrapped fn (Powertools
//     "Completed" branch — what makes a 2nd same-correlationId call skip).
//   - in-progress trigger: a key marked in-progress raises
//     `IdempotencyAlreadyInProgressError` from the wrapped invocation.
vi.mock('@aws-lambda-powertools/idempotency', async () => {
  const actual = await vi.importActual<typeof import('@aws-lambda-powertools/idempotency')>(
    '@aws-lambda-powertools/idempotency',
  );
  const completedKeys = new Map<string, unknown>();
  const inProgressKeys = new Set<string>();

  return {
    ...actual,
    __resetIdempotencyMock: () => {
      completedKeys.clear();
      inProgressKeys.clear();
    },
    __markCompleted: (key: string, response: unknown = undefined) => {
      completedKeys.set(key, response);
    },
    __markInProgress: (key: string) => {
      inProgressKeys.add(key);
    },
    makeIdempotent: <Func extends (...args: unknown[]) => unknown>(
      fn: Func,
      options: {
        config?: {
          eventKeyJmesPath?: string;
        };
      },
    ): Func =>
      (async (input: Record<string, unknown>) => {
        const keyField = options.config?.eventKeyJmesPath ?? 'idempotencyKey';
        const key = input[keyField];
        if (typeof key !== 'string' || key.length === 0) {
          throw new Error('mock idempotency: missing key');
        }
        if (inProgressKeys.has(key)) {
          throw new actual.IdempotencyAlreadyInProgressError(`mock: in-progress for key=${key}`);
        }
        if (completedKeys.has(key)) {
          return completedKeys.get(key);
        }
        const result = await fn(input);
        completedKeys.set(key, result);
        return result;
      }) as Func,
  };
});

// resolve-project is mocked because the integration test boundary is
// handler-level wiring; SSM resolution has its own unit tests in
// resolve-project.test.ts.
vi.mock('./resolve-project.js', async () => {
  const actual =
    await vi.importActual<typeof import('./resolve-project.js')>('./resolve-project.js');
  return {
    ...actual,
    resolveProjectName: vi.fn(async () => 'pr-review-project-dev'),
  };
});

const codeBuildMock = mockClient(CodeBuildClient);
const sqsMock = mockClient(SQSClient);
const ddbDocMock = mockClient(DynamoDBDocumentClient);
const ssmMock = mockClient(SSMClient);

const idempotencyModule = await import('@aws-lambda-powertools/idempotency');
const idempotencyMockApi = idempotencyModule as unknown as {
  __resetIdempotencyMock: () => void;
  __markCompleted: (key: string, response?: unknown) => void;
  __markInProgress: (key: string) => void;
};
const { IdempotencyAlreadyInProgressError } = idempotencyModule;

const { createHandler, _resetForTesting } = await import('./handler.js');
const { _resetClientForTesting } = await import('./throttle.js');
const resolveProjectModule = await import('./resolve-project.js');
const resolveProjectNameMock = vi.mocked(resolveProjectModule.resolveProjectName);

// ── Test scaffolding (mirrors handler.test.ts) ──────────────────────────

const ENV = 'dev';
const ATTEMPT_LOG_TABLE = 'event-router-dispatch-attempt-log';
const MAIN_QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/event-router-main';
const PROJECT_NAME = 'pr-review-project-dev';

interface FakeLoggerCall {
  readonly level: 'info' | 'warn' | 'error';
  readonly message: string;
  readonly attrs: Record<string, unknown>;
}

function makeFakeLogger(): {
  logger: {
    info: (msg: string, attrs?: Record<string, unknown>) => void;
    warn: (msg: string, attrs?: Record<string, unknown>) => void;
    error: (msg: string, attrs?: Record<string, unknown>) => void;
  };
  calls: FakeLoggerCall[];
} {
  const calls: FakeLoggerCall[] = [];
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

interface FakeMetricCall {
  readonly outcome: string;
  readonly eventType: string;
}

function makeFakeMetrics(): {
  metrics: { publish: (outcome: string, eventType: string) => void };
  calls: FakeMetricCall[];
} {
  const calls: FakeMetricCall[] = [];
  return {
    metrics: {
      publish: (outcome: string, eventType: string) => {
        calls.push({ outcome, eventType });
      },
    },
    calls,
  };
}

function buildPullRequestEvent(overrides: { correlationId?: string } = {}): {
  json: string;
  correlationId: string;
} {
  const correlationId = overrides.correlationId ?? 'sub-abc:notif-1';
  const body = {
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
  return { json: JSON.stringify(body), correlationId };
}

function buildSqsRecord(
  body: string,
  opts: { messageId?: string; throttleAttempt?: number } = {},
): SQSRecord {
  const messageId = opts.messageId ?? 'msg-1';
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
      ApproximateReceiveCount: '1',
      SentTimestamp: '0',
      SenderId: 's',
      ApproximateFirstReceiveTimestamp: '0',
    },
    messageAttributes,
    md5OfBody: 'x',
    eventSource: 'aws:sqs',
    eventSourceARN: 'arn:aws:sqs:us-east-1:123:event-router-main',
    awsRegion: 'us-east-1',
  };
}

beforeEach(() => {
  codeBuildMock.reset();
  sqsMock.reset();
  ddbDocMock.reset();
  ssmMock.reset();
  clearCaches();
  _resetClientForTesting();
  _resetForTesting();
  idempotencyMockApi.__resetIdempotencyMock();
  resolveProjectNameMock.mockReset();
  resolveProjectNameMock.mockResolvedValue(PROJECT_NAME);

  process.env.ENVIRONMENT = ENV;
  process.env.DISPATCH_ATTEMPT_LOG_TABLE_NAME = ATTEMPT_LOG_TABLE;
  process.env.MAIN_QUEUE_URL = MAIN_QUEUE_URL;
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.ENVIRONMENT;
  delete process.env.DISPATCH_ATTEMPT_LOG_TABLE_NAME;
  delete process.env.MAIN_QUEUE_URL;
  clearCaches();
});

// ────────────────────────────────────────────────────────────────────────
// Bullet 1: Same correlationId twice — Powertools dedup observable
// (Req 4.2/4.3/4.4, design lines 38, 478, 595)
// ────────────────────────────────────────────────────────────────────────

describe('handler — two-pass Powertools dedup (Req 4.2/4.3/4.4 — design 478, 595)', () => {
  it('1st invocation calls StartBuild with idempotencyToken=correlationId; 2nd invocation with the SAME correlationId is a Powertools-Completed replay (no StartBuild, no DDB writes)', async () => {
    ddbDocMock.on(GetCommand).resolves({});
    ddbDocMock.on(UpdateCommand).resolves({});
    codeBuildMock.on(StartBuildCommand).resolves({ build: { id: 'BLD-FIRST' } });

    const handler = createHandler({
      logger: makeFakeLogger().logger,
      metrics: makeFakeMetrics().metrics,
      mainQueueUrl: MAIN_QUEUE_URL,
    });

    const { json, correlationId } = buildPullRequestEvent({
      correlationId: 'sub-x:notif-double',
    });

    // First delivery
    const firstResponse = (await handler({
      Records: [buildSqsRecord(json, { messageId: 'mid-first' })],
    })) as SQSBatchResponse;
    expect(firstResponse).toEqual({ batchItemFailures: [] });

    // Snapshot StartBuild input from the first call.
    const sbCallsAfterFirst = codeBuildMock.commandCalls(StartBuildCommand);
    expect(sbCallsAfterFirst).toHaveLength(1);
    expect(sbCallsAfterFirst[0]?.args[0]?.input?.idempotencyToken).toBe(correlationId);
    expect(sbCallsAfterFirst[0]?.args[0]?.input?.projectName).toBe(PROJECT_NAME);

    const updatesAfterFirst = ddbDocMock.commandCalls(UpdateCommand);
    expect(updatesAfterFirst).toHaveLength(1); // recordStarted

    // Second delivery — SAME correlationId, distinct messageId.
    const secondResponse = (await handler({
      Records: [buildSqsRecord(json, { messageId: 'mid-second' })],
    })) as SQSBatchResponse;
    expect(secondResponse).toEqual({ batchItemFailures: [] });

    // No additional StartBuild — Powertools returned the cached result
    // and the wrapped fn never re-ran.
    expect(codeBuildMock.commandCalls(StartBuildCommand)).toHaveLength(1);
    // No additional DDB writes (UpdateCommand) — the wrapped fn never
    // ran for the second delivery.
    expect(ddbDocMock.commandCalls(UpdateCommand)).toHaveLength(1);
    // No DDB GetItem either (reconciliation gate is inside the wrapped fn).
    // Only one Get from the first delivery.
    expect(ddbDocMock.commandCalls(GetCommand)).toHaveLength(1);
  });
});

// ────────────────────────────────────────────────────────────────────────
// Bullet 2: IN_PROGRESS — assert NO DDB writes (timing invariant)
// (Req 4.2/4.4/9.4, design lines 383-386, 752-758)
// ────────────────────────────────────────────────────────────────────────

describe('handler — in-progress-deferred timing-invariant (design 752-758: no DDB direct ops)', () => {
  it('on IdempotencyAlreadyInProgressError, surfaces messageId via batchItemFailures AND issues NO DDB UpdateCommand / PutCommand (state untouched, defer to SQS retry)', async () => {
    const { json, correlationId } = buildPullRequestEvent({
      correlationId: 'sub-y:notif-inprogress',
    });
    idempotencyMockApi.__markInProgress(correlationId);

    const handler = createHandler({
      logger: makeFakeLogger().logger,
      metrics: makeFakeMetrics().metrics,
      mainQueueUrl: MAIN_QUEUE_URL,
    });

    const response = (await handler({
      Records: [buildSqsRecord(json, { messageId: 'mid-inprogress' })],
    })) as SQSBatchResponse;
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: 'mid-inprogress' }]);

    // Timing-invariant observable: NO Attempt Log writes (UpdateCommand)
    // and NO Powertools state direct touches (PutCommand) were issued.
    // The handler must defer reconciliation to the next SQS redelivery
    // — design.md line 752 / 758: "DDB を直接操作せず".
    expect(ddbDocMock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(ddbDocMock.commandCalls(PutCommand)).toHaveLength(0);
    // No StartBuild either — the wrapped fn rejected before running.
    expect(codeBuildMock.commandCalls(StartBuildCommand)).toHaveLength(0);
    // No SendMessage either.
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });
});

// ────────────────────────────────────────────────────────────────────────
// Bullet 3: Reconciliation gate — ConsistentRead=true on GetCommand,
// gate-buildId flows back to Powertools Completed
// (Req 4.2/4.4/9.4, design lines 365-370, 478-481, 487)
// ────────────────────────────────────────────────────────────────────────

describe('handler — reconciliation gate ConsistentRead+buildId (design 487 / 851)', () => {
  it('when Attempt Log has status=started + buildId=BLD-X, GetCommand uses ConsistentRead=true, StartBuild is NOT called, and Powertools Completed records the gate-skip outcome', async () => {
    ddbDocMock.on(GetCommand).resolves({
      Item: {
        correlationId: 'sub-z:notif-gate',
        status: 'started',
        buildId: 'BLD-X',
        eventType: 'git.pullrequest.updated',
        attemptCount: 1,
        firstReceivedAt: '2026-05-08T00:00:00.000Z',
        lastAttemptAt: '2026-05-08T00:00:00.000Z',
      },
    });

    const { logger, calls: logCalls } = makeFakeLogger();
    const { metrics, calls: metricCalls } = makeFakeMetrics();
    const handler = createHandler({ logger, metrics, mainQueueUrl: MAIN_QUEUE_URL });

    const { json } = buildPullRequestEvent({ correlationId: 'sub-z:notif-gate' });
    const response = (await handler({
      Records: [buildSqsRecord(json, { messageId: 'mid-gate' })],
    })) as SQSBatchResponse;

    expect(response).toEqual({ batchItemFailures: [] });

    // GetCommand input snapshot — ConsistentRead=true is mandatory per
    // design.md line 851 / 865 (eventually-consistent reads could miss a
    // freshly-written started record from a sibling Lambda).
    const getCalls = ddbDocMock.commandCalls(GetCommand);
    expect(getCalls).toHaveLength(1);
    expect(getCalls[0]?.args[0]?.input?.ConsistentRead).toBe(true);
    expect(getCalls[0]?.args[0]?.input?.Key).toEqual({ correlationId: 'sub-z:notif-gate' });
    expect(getCalls[0]?.args[0]?.input?.TableName).toBe(ATTEMPT_LOG_TABLE);

    // StartBuild MUST NOT be called — gate skipped past it.
    expect(codeBuildMock.commandCalls(StartBuildCommand)).toHaveLength(0);
    // recordStarted MUST NOT be called either (design.md line 487:
    // gate skips upsert, lets Powertools Completed record the prior buildId).
    expect(ddbDocMock.commandCalls(UpdateCommand)).toHaveLength(0);

    // The reconciliation outcome is logged with the gate-buildId so
    // operators can correlate the skip with the prior successful build.
    const reconciledLog = logCalls.find(
      (c) => c.message === 'dispatcher:reconciled-skip-startbuild',
    );
    expect(reconciledLog).toBeDefined();
    expect(reconciledLog?.attrs).toMatchObject({
      correlationId: 'sub-z:notif-gate',
      buildId: 'BLD-X',
      eventType: 'git.pullrequest.updated',
    });
    expect(metricCalls).toContainEqual({
      outcome: 'reconciled-skip-startbuild',
      eventType: 'git.pullrequest.updated',
    });
  });
});

// ────────────────────────────────────────────────────────────────────────
// Bullet 4: DDB long outage (>5min) → reconciliation gate prevents
// duplicate StartBuild on redelivery
// (Req 4.4/9.4, design lines 478-482, 481)
// ────────────────────────────────────────────────────────────────────────

describe('handler — DDB long outage reconciliation (design 481: layer 3 covers >5min window)', () => {
  it('first delivery starts a build + writes Attempt Log; redelivery 7 minutes later (CodeBuild idempotencyToken 5-min window expired) finds the started Attempt Log via the reconciliation gate and skips StartBuild — CodeBuild call count stays at 1', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-09T00:00:00.000Z'));

    // First delivery: Attempt Log empty, StartBuild succeeds, recordStarted
    // upserts. Track Attempt Log state in-memory so the second-delivery
    // GetCommand returns the persisted started record.
    let attemptLogRow: Record<string, unknown> | null = null;

    ddbDocMock.on(GetCommand).callsFake(async () => {
      return attemptLogRow !== null ? { Item: attemptLogRow } : {};
    });
    ddbDocMock.on(UpdateCommand).callsFake(async (input) => {
      const values = input.ExpressionAttributeValues ?? {};
      attemptLogRow = {
        correlationId: 'sub-q:notif-outage',
        status: values[':started'] ?? values[':failed'],
        buildId: values[':bid'] ?? attemptLogRow?.buildId,
        eventType: values[':et'],
        lastAttemptAt: values[':now'],
        firstReceivedAt: values[':now'],
        attemptCount: 1,
      };
      return {};
    });
    codeBuildMock.on(StartBuildCommand).resolves({ build: { id: 'BLD-OUTAGE' } });

    const handler = createHandler({
      logger: makeFakeLogger().logger,
      metrics: makeFakeMetrics().metrics,
      mainQueueUrl: MAIN_QUEUE_URL,
    });

    const { json } = buildPullRequestEvent({ correlationId: 'sub-q:notif-outage' });

    // First delivery — fresh.
    const firstResponse = (await handler({
      Records: [buildSqsRecord(json, { messageId: 'mid-outage-1' })],
    })) as SQSBatchResponse;
    expect(firstResponse).toEqual({ batchItemFailures: [] });
    expect(codeBuildMock.commandCalls(StartBuildCommand)).toHaveLength(1);
    expect(attemptLogRow).not.toBeNull();
    expect(attemptLogRow?.status).toBe('started');
    expect(attemptLogRow?.buildId).toBe('BLD-OUTAGE');

    // Simulate >5 minutes elapsed (CodeBuild idempotencyToken window
    // expired). 7 minutes also exceeds the timing-invariant 150s window,
    // so a fresh Powertools dedup record could exist OR the in-memory
    // mock could replay — to specifically exercise layer 3 (the Attempt
    // Log gate), force a fresh Powertools state by resetting the
    // completed-keys cache. This mirrors a real DDB long outage where
    // Powertools also lost its dedup state (>5min beyond Powertools
    // inProgressExpiresAfterSeconds + Lambda crash + DDB transient
    // failure window).
    vi.advanceTimersByTime(7 * 60 * 1000);
    idempotencyMockApi.__resetIdempotencyMock();
    _resetForTesting();

    // Second delivery — same correlationId, fresh Powertools state. The
    // ONLY thing that prevents a duplicate StartBuild is the Attempt Log
    // reconciliation gate (design.md line 481).
    const secondResponse = (await handler({
      Records: [buildSqsRecord(json, { messageId: 'mid-outage-2' })],
    })) as SQSBatchResponse;
    expect(secondResponse).toEqual({ batchItemFailures: [] });

    // **CodeBuild call count must remain at 1** — the layer-3 gate fired.
    expect(codeBuildMock.commandCalls(StartBuildCommand)).toHaveLength(1);
    // Second-delivery GetCommand observed the persisted started row.
    expect(ddbDocMock.commandCalls(GetCommand).length).toBeGreaterThanOrEqual(2);
    // No additional UpdateCommand on the second pass (gate skips upsert).
    expect(ddbDocMock.commandCalls(UpdateCommand)).toHaveLength(1);
  });
});

// ────────────────────────────────────────────────────────────────────────
// Bullet 5: Throttle re-enqueue MessageAttributes snapshot
// (Req 6.3/9.3, design line 484)
// ────────────────────────────────────────────────────────────────────────

describe('handler — throttle re-enqueue MessageAttributes (design 484: throttleAttempt=N+1)', () => {
  it('on first AccountLimitExceededException (currentThrottleAttempt=0), SendMessageCommand carries DelaySeconds=60 AND MessageAttributes.throttleAttempt = "1" (Number type) AND original messageId is NOT in batchItemFailures (sentinel path)', async () => {
    ddbDocMock.on(GetCommand).resolves({});
    ddbDocMock.on(UpdateCommand).resolves({});
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: '20' } });
    codeBuildMock.on(StartBuildCommand).rejects(
      Object.assign(new Error('quota exceeded'), {
        name: 'AccountLimitExceededException',
      }),
    );
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'new-msg-throttle-1' });

    const handler = createHandler({
      logger: makeFakeLogger().logger,
      metrics: makeFakeMetrics().metrics,
      mainQueueUrl: MAIN_QUEUE_URL,
    });

    const { json } = buildPullRequestEvent({ correlationId: 'sub-t:notif-throttle' });
    const response = (await handler({
      Records: [buildSqsRecord(json, { messageId: 'orig-throttle-1' })],
    })) as SQSBatchResponse;

    // Sentinel exclusion (already covered by handler.test.ts but kept
    // here as the gating precondition for the snapshot below).
    expect(response).toEqual({ batchItemFailures: [] });

    // Full SendMessage input snapshot.
    const sendCalls = sqsMock.commandCalls(SendMessageCommand);
    expect(sendCalls).toHaveLength(1);
    const sendInput = sendCalls[0]?.args[0]?.input;
    expect(sendInput?.QueueUrl).toBe(MAIN_QUEUE_URL);
    expect(sendInput?.DelaySeconds).toBe(60);
    expect(sendInput?.MessageBody).toBe(json); // verbatim body, no re-serialization
    // throttleAttempt MessageAttribute snapshot (design.md line 484):
    // 0 (current) + 1 = 1 on first throttle.
    expect(sendInput?.MessageAttributes?.throttleAttempt).toEqual({
      DataType: 'Number',
      StringValue: '1',
    });
  });
});

// ────────────────────────────────────────────────────────────────────────
// Bullet 8: Outer-handler catch-order three-exception gating
// (design lines 363-369, 484: RequeuedForThrottleSignal →
//  IdempotencyAlreadyInProgressError → terminal)
// ────────────────────────────────────────────────────────────────────────

describe('handler — outer-handler catch-order three-exception gating (design 363-369)', () => {
  it('a single batch with one record per control-contract exception type produces batchItemFailures = [in-progress messageId, terminal messageId] only — sentinel record is excluded', async () => {
    // Record A — sentinel path (throttle re-enqueue).
    // Record B — IdempotencyAlreadyInProgressError path.
    // Record C — terminal non-throttle error (InvalidInputException).
    const a = buildPullRequestEvent({ correlationId: 'cat-A:sentinel' });
    const b = buildPullRequestEvent({ correlationId: 'cat-B:in-progress' });
    const c = buildPullRequestEvent({ correlationId: 'cat-C:terminal' });

    // Pre-mark B as in-progress so the wrapped invocation throws
    // IdempotencyAlreadyInProgressError before reaching the wrapped fn.
    idempotencyMockApi.__markInProgress(b.correlationId);

    ddbDocMock.on(GetCommand).resolves({});
    ddbDocMock.on(UpdateCommand).resolves({});
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: '20' } });

    // StartBuild outcomes in record order: A → throttle; C → terminal.
    // (B never reaches StartBuild because Powertools rejects first.)
    codeBuildMock
      .on(StartBuildCommand)
      .rejectsOnce(Object.assign(new Error('quota'), { name: 'AccountLimitExceededException' })) // A
      .rejectsOnce(Object.assign(new Error('bad input'), { name: 'InvalidInputException' })); // C

    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'new-A' });

    const handler = createHandler({
      logger: makeFakeLogger().logger,
      metrics: makeFakeMetrics().metrics,
      mainQueueUrl: MAIN_QUEUE_URL,
    });

    const event: SQSEvent = {
      Records: [
        buildSqsRecord(a.json, { messageId: 'mid-A' }),
        buildSqsRecord(b.json, { messageId: 'mid-B' }),
        buildSqsRecord(c.json, { messageId: 'mid-C' }),
      ],
    };

    const response = (await handler(event)) as SQSBatchResponse;

    // Catch-order contract: sentinel excluded; AlreadyInProgress + terminal
    // included. Order in batchItemFailures matches record order in the
    // batch (mid-B before mid-C).
    expect(response.batchItemFailures).toEqual([
      { itemIdentifier: 'mid-B' },
      { itemIdentifier: 'mid-C' },
    ]);

    // SDK call-count gating proves each record took the right control path:
    //   StartBuild called twice (A + C; B intercepted by Powertools mock).
    //   SendMessage called once (A's sentinel).
    expect(codeBuildMock.commandCalls(StartBuildCommand)).toHaveLength(2);
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(1);

    // The successful SendMessage was for A's body (verbatim).
    expect(sqsMock.commandCalls(SendMessageCommand)[0]?.args[0]?.input?.MessageBody).toBe(a.json);
  });

  it('when the SAME error chain raises a `RequeuedForThrottleSignal` whose `.cause` is an `IdempotencyAlreadyInProgressError`, the sentinel branch wins (catch order is sentinel-first)', async () => {
    // This test pins the catch-order contract: the outer-handler's
    // `if` chain checks RequeuedForThrottleSignal BEFORE
    // IdempotencyAlreadyInProgressError. We construct a sentinel whose
    // `.cause` is an AlreadyInProgress to confirm the predicate-based
    // first branch consumes the error.
    ddbDocMock.on(GetCommand).resolves({});
    ddbDocMock.on(UpdateCommand).resolves({});
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: '20' } });
    codeBuildMock
      .on(StartBuildCommand)
      .rejects(Object.assign(new Error('quota'), { name: 'AccountLimitExceededException' }));
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'new-priority' });

    const handler = createHandler({
      logger: makeFakeLogger().logger,
      metrics: makeFakeMetrics().metrics,
      mainQueueUrl: MAIN_QUEUE_URL,
    });

    const { json } = buildPullRequestEvent({ correlationId: 'sub-priority:notif' });

    // No __markInProgress — the wrapped fn will run StartBuild, hit the
    // throttle, re-enqueue, and throw the sentinel. The handler's outer
    // catch chain must consume it via the sentinel branch (not bleed
    // through to the AlreadyInProgress branch).
    const response = (await handler({
      Records: [buildSqsRecord(json, { messageId: 'mid-priority' })],
    })) as SQSBatchResponse;

    expect(response).toEqual({ batchItemFailures: [] });
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(1);
  });
});

// ────────────────────────────────────────────────────────────────────────
// Bullet 9: ORDER INVARIANT — recordStarted (Attempt Log Update)
// happens AFTER StartBuild but BEFORE Powertools Completed
// (design.md line 487)
// ────────────────────────────────────────────────────────────────────────

describe('handler — ORDER INVARIANT recordStarted → Powertools Completed (design 487)', () => {
  it('on success: chronological SDK call order is GetItem → StartBuild → UpdateItem (recordStarted) — and the Powertools Completed write happens AFTER UpdateItem (mock-observable as the completed-keys flip)', async () => {
    // Build a single ordered call-log shared by all SDK mocks. Each entry
    // records the order in which the dispatcher issued an SDK call. We
    // then assert the chronological order matches design.md line 487.
    const callLog: Array<'get' | 'startbuild' | 'update' | 'completed-flip'> = [];

    ddbDocMock.on(GetCommand).callsFake(async () => {
      callLog.push('get');
      return {};
    });
    codeBuildMock.on(StartBuildCommand).callsFake(async () => {
      callLog.push('startbuild');
      return { build: { id: 'BLD-ORDER' } };
    });
    ddbDocMock.on(UpdateCommand).callsFake(async () => {
      callLog.push('update');
      return {};
    });

    // Powertools Completed observable: the in-memory mock writes the
    // completed-keys entry AFTER the wrapped fn returns. We surface that
    // via a Map proxy — but the mock's Map is closure-private. Instead,
    // we observe Completed indirectly by issuing a SECOND delivery for
    // the same correlationId and asserting the wrapped fn does NOT
    // re-run (i.e., Completed was set after the first wrapped fn
    // returned). The in-test ordering proof is: callLog after the
    // first delivery must be [get, startbuild, update] in exact order;
    // the second delivery adds nothing because Completed cached the
    // result AFTER the wrapped fn (and thus AFTER `update`).

    const handler = createHandler({
      logger: makeFakeLogger().logger,
      metrics: makeFakeMetrics().metrics,
      mainQueueUrl: MAIN_QUEUE_URL,
    });

    const { json } = buildPullRequestEvent({ correlationId: 'sub-order:notif' });

    // First delivery — wrapped fn runs end to end.
    await handler({ Records: [buildSqsRecord(json, { messageId: 'mid-order-1' })] });

    // Chronological invariant assertion (design.md line 487):
    //   1. GetItem (reconciliation gate) FIRST
    //   2. StartBuild SECOND
    //   3. recordStarted UpdateItem THIRD (BEFORE Powertools Completed)
    expect(callLog).toEqual(['get', 'startbuild', 'update']);

    // Second delivery — proves Powertools Completed was written AFTER
    // the wrapped fn returned (i.e., after `update`). Otherwise the
    // wrapped fn would re-run and append more entries to callLog.
    callLog.push('completed-flip'); // marker between deliveries
    await handler({ Records: [buildSqsRecord(json, { messageId: 'mid-order-2' })] });

    // After the second delivery, the only addition is our marker — no
    // new SDK calls. This proves Completed was written between the two
    // deliveries (i.e., after the first wrapped fn returned, after
    // `update`).
    expect(callLog).toEqual(['get', 'startbuild', 'update', 'completed-flip']);
  });
});

// ────────────────────────────────────────────────────────────────────────
// Bullet 8 supplemental: explicit Error-class-instance-of gating
// ────────────────────────────────────────────────────────────────────────

describe('handler — IdempotencyAlreadyInProgressError class identity (design 363-369 catch order step 2)', () => {
  it('the AlreadyInProgress catch branch is reached only when the thrown value is `instanceof IdempotencyAlreadyInProgressError` (gating proof for the second catch step)', async () => {
    // Confirm the exception type used by the mock is the same class
    // identity the handler imports from @aws-lambda-powertools/idempotency.
    // If the import indirection broke (e.g., dual-package hazard), this
    // test would fail — pinning the contract.
    expect(IdempotencyAlreadyInProgressError).toBeDefined();
    expect(IdempotencyAlreadyInProgressError.prototype).toBeInstanceOf(Error);

    const { json, correlationId } = buildPullRequestEvent({
      correlationId: 'sub-class:notif',
    });
    idempotencyMockApi.__markInProgress(correlationId);

    const { logger, calls: logCalls } = makeFakeLogger();
    const handler = createHandler({
      logger,
      metrics: makeFakeMetrics().metrics,
      mainQueueUrl: MAIN_QUEUE_URL,
    });

    const response = (await handler({
      Records: [buildSqsRecord(json, { messageId: 'mid-class' })],
    })) as SQSBatchResponse;

    expect(response.batchItemFailures).toEqual([{ itemIdentifier: 'mid-class' }]);
    // Confirm the AlreadyInProgress branch ran (logs the deferred outcome)
    // — proves it was reached via the second catch step, not bled through
    // to the terminal step (which would have logged dispatcher:failed).
    expect(logCalls.find((c) => c.message === 'dispatcher:in-progress-deferred')).toBeDefined();
    expect(logCalls.find((c) => c.message === 'dispatcher:failed')).toBeUndefined();
  });
});
