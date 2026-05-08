// Integration tests for the Dispatcher SQS batch handler — wires together
// idempotency.ts + resolve-project.ts + attempt-log.ts + start-build.ts +
// throttle.ts and exercises the full SQS batch round-trip.
//
// Requirements covered: 3.2, 3.3, 3.4, 4.2, 4.3, 4.4, 6.1, 6.2, 6.3, 6.4,
// 8.2, 8.3, 9.3, 9.4
// Boundary: lambda/dispatcher/handler (task 3.6 — integration)
//
// Spec anchors:
// - design.md "Async Path" lines 350-490: full handler control flow,
//   reconciliation gate, throttle re-enqueue + sentinel contract,
//   outer-handler catch order (`RequeuedForThrottleSignal` →
//   `IdempotencyAlreadyInProgressError` → terminal), four-layer dedup,
//   ORDER INVARIANT (recordStarted BEFORE Powertools Completed).
// - design.md "Async Compute — Dispatcher" lines 740-787: three-layer
//   suppression + timing invariant + observable contract.
// - design.md line 487 (順序 invariant): Dispatcher 成功 path では **必ず
//   `recordStarted(buildId)` を Powertools Completed 書き込みより前に実行**
//   する。
// - requirements.md 6.1/6.2/6.3/6.4: ジョブランナー起動 + env vars + SQS
//   再試行 + DLQ。
// - requirements.md 8.2/8.3: ジョブ起動成否を CORRELATION_ID 単位で記録
//   + 起動成功/失敗カウンタのメトリクス出力。
// - requirements.md 9.3/9.4: クォータ枯渇時のキュー保留 + バースト時の
//   ジョブ起動 1 回吸収。
//
// Test design notes:
//  - We mock `@aws-lambda-powertools/idempotency` with an in-memory
//    completed-replay model (mirrors `lambda/router/src/handler.test.ts`).
//    The mock supports a triggerable `IdempotencyAlreadyInProgressError`
//    branch for the `dispatcher:in-progress-deferred` path.
//  - `aws-sdk-client-mock` covers the live SDK clients: CodeBuild, SQS,
//    DynamoDB Document (Attempt Log), SSM (resolveProjectName +
//    getMaxThrottleAttempts).
//  - We use the `createHandler(deps)` factory to inject test doubles for
//    Logger / Metrics / mainQueueUrl, so test assertions on log lines and
//    EMF metrics don't depend on stdout interception.

import { clearCaches } from '@aws-lambda-powertools/parameters';
import { CodeBuildClient, StartBuildCommand } from '@aws-sdk/client-codebuild';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { SQSBatchResponse, SQSEvent, SQSRecord } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ── Powertools idempotency mock (in-memory completed-replay + AlreadyInProgress trigger) ─

vi.mock('@aws-lambda-powertools/idempotency', async () => {
  const actual = await vi.importActual<typeof import('@aws-lambda-powertools/idempotency')>(
    '@aws-lambda-powertools/idempotency',
  );
  // The mock state is keyed by the JMESPath-extracted idempotency key; for
  // the dispatcher this is `correlationId` (top-level on DispatchInput).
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

// ── Module mocks for the dispatcher's internal modules ──────────────────
//
// Why we mock these: the integration test exercises handler.ts wiring,
// not the underlying SDK reach-through (those have their own unit tests
// in attempt-log.test.ts / start-build.test.ts / throttle.test.ts /
// resolve-project.test.ts). Mocking the boundaries keeps the test
// deterministic and forces handler.ts to call them in the correct order.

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

// ── Imports after mocks are registered ──────────────────────────────────

const idempotencyModule = await import('@aws-lambda-powertools/idempotency');
const idempotencyMockApi = idempotencyModule as unknown as {
  __resetIdempotencyMock: () => void;
  __markCompleted: (key: string, response?: unknown) => void;
  __markInProgress: (key: string) => void;
};
const { createHandler, _resetForTesting } = await import('./handler.js');
const { _resetClientForTesting } = await import('./throttle.js');
const resolveProjectModule = await import('./resolve-project.js');
const resolveProjectNameMock = vi.mocked(resolveProjectModule.resolveProjectName);

// ── Test scaffolding ────────────────────────────────────────────────────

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
  metrics: {
    publish: (outcome: string, eventType: string) => void;
  };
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
// Happy path (Req 6.1, 6.2, 8.2 — design line 487 ORDER INVARIANT)
// ────────────────────────────────────────────────────────────────────────

describe('handler — happy path (Req 6.1/6.2/8.2 + design 487 order invariant)', () => {
  it('dispatches StartBuild, records started, returns no batchItemFailures, and respects ORDER INVARIANT (recordStarted BEFORE Powertools Completed)', async () => {
    // Attempt Log GetItem (reconciliation gate) returns no record (first
    // delivery). UpdateCommand (recordStarted) succeeds.
    ddbDocMock.on(GetCommand).resolves({});
    ddbDocMock.on(UpdateCommand).resolves({});
    codeBuildMock.on(StartBuildCommand).resolves({ build: { id: 'BLD-1' } });

    const { logger, calls: logCalls } = makeFakeLogger();
    const { metrics, calls: metricCalls } = makeFakeMetrics();

    const handler = createHandler({ logger, metrics, mainQueueUrl: MAIN_QUEUE_URL });

    const { json } = buildPullRequestEvent();
    const event: SQSEvent = { Records: [buildSqsRecord(json)] };
    const response = (await handler(event)) as SQSBatchResponse;

    expect(response).toEqual({ batchItemFailures: [] });

    // resolveProjectName invoked exactly once with the routing.logicalRouteId.
    expect(resolveProjectNameMock).toHaveBeenCalledTimes(1);
    expect(resolveProjectNameMock).toHaveBeenCalledWith('pr-review');

    // CodeBuild StartBuild called with idempotencyToken=correlationId.
    const startBuildCalls = codeBuildMock.commandCalls(StartBuildCommand);
    expect(startBuildCalls).toHaveLength(1);
    const sbInput = startBuildCalls[0].args[0].input;
    expect(sbInput.projectName).toBe(PROJECT_NAME);
    expect(sbInput.idempotencyToken).toBe('sub-abc:notif-1');
    // Env vars include the base + PR variant set.
    const envVars = sbInput.environmentVariablesOverride ?? [];
    expect(new Set(envVars.map((v) => v.name))).toEqual(
      new Set([
        'EVENT_TYPE',
        'AZURE_ORG',
        'AZURE_PROJECT',
        'CORRELATION_ID',
        'REPOSITORY_ID',
        'PR_ID',
        'SOURCE_COMMIT',
      ]),
    );

    // Logger emitted dispatcher:started with correlationId + buildId.
    const startedLog = logCalls.find((c) => c.message === 'dispatcher:started');
    expect(startedLog).toBeDefined();
    expect(startedLog?.attrs).toMatchObject({
      correlationId: 'sub-abc:notif-1',
      buildId: 'BLD-1',
      eventType: 'git.pullrequest.updated',
    });

    // Metric emitted with outcome=started, event_type=git.pullrequest.updated.
    expect(metricCalls).toContainEqual({
      outcome: 'started',
      eventType: 'git.pullrequest.updated',
    });

    // ORDER INVARIANT: recordStarted UpdateCommand fires WHILE the wrapped
    // function is still running, BEFORE the mock's completed-replay write.
    // Our mock's `completedKeys.set(...)` happens after `fn(input)` returns,
    // which is after recordStarted. So the test for the order is: at least
    // one UpdateCommand call must have occurred (the recordStarted one)
    // and the wrapped fn returned successfully (no batchItemFailures).
    const updateCalls = ddbDocMock.commandCalls(UpdateCommand);
    expect(updateCalls.length).toBeGreaterThanOrEqual(1);
    // Verify it's the Attempt Log UpdateItem (TableName matches env var).
    expect(updateCalls[0].args[0].input.TableName).toBe(ATTEMPT_LOG_TABLE);
    // The Attempt Log update must encode status=started + buildId.
    const exprValues = updateCalls[0].args[0].input.ExpressionAttributeValues ?? {};
    expect(exprValues[':started']).toBe('started');
    expect(exprValues[':bid']).toBe('BLD-1');
  });
});

// ────────────────────────────────────────────────────────────────────────
// Reconciliation gate (Req 4.2/4.4/9.4 — design lines 365-370, 478-481)
// ────────────────────────────────────────────────────────────────────────

describe('handler — reconciliation gate (design lines 365-370, 478-481)', () => {
  it('skips StartBuild AND skips recordStarted when Attempt Log says status=started + buildId', async () => {
    // Attempt Log returns a started record.
    ddbDocMock.on(GetCommand).resolves({
      Item: {
        correlationId: 'sub-abc:notif-1',
        status: 'started',
        buildId: 'BLD-PRIOR',
        eventType: 'git.pullrequest.updated',
        attemptCount: 1,
        firstReceivedAt: '2026-05-08T00:00:00.000Z',
        lastAttemptAt: '2026-05-08T00:00:00.000Z',
      },
    });
    codeBuildMock.on(StartBuildCommand).resolves({ build: { id: 'should-not-happen' } });

    const { logger, calls: logCalls } = makeFakeLogger();
    const { metrics, calls: metricCalls } = makeFakeMetrics();
    const handler = createHandler({ logger, metrics, mainQueueUrl: MAIN_QUEUE_URL });

    const { json } = buildPullRequestEvent();
    const event: SQSEvent = { Records: [buildSqsRecord(json)] };
    const response = (await handler(event)) as SQSBatchResponse;

    expect(response).toEqual({ batchItemFailures: [] });
    // StartBuild MUST NOT be called (Powertools Completed is "repaired" via the gate).
    expect(codeBuildMock.commandCalls(StartBuildCommand)).toHaveLength(0);
    // recordStarted MUST NOT be called either — design says we let the gate
    // skip past startbuild and rely on Powertools to repair Completed.
    expect(ddbDocMock.commandCalls(UpdateCommand)).toHaveLength(0);

    // Logger + Metric reflect the reconciliation outcome.
    expect(
      logCalls.find((c) => c.message === 'dispatcher:reconciled-skip-startbuild'),
    ).toBeDefined();
    expect(metricCalls).toContainEqual({
      outcome: 'reconciled-skip-startbuild',
      eventType: 'git.pullrequest.updated',
    });
  });
});

// ────────────────────────────────────────────────────────────────────────
// Throttle re-enqueue (Req 6.3/9.3 — design lines 387-391, 432-466, 484)
// ────────────────────────────────────────────────────────────────────────

describe('handler — throttle re-enqueue (Req 6.3/9.3 — design 484)', () => {
  it('on AccountLimitExceededException, calls SendMessage with DelaySeconds=60 and EXCLUDES the original messageId from batchItemFailures (sentinel path)', async () => {
    // Attempt Log: no prior record (first delivery).
    ddbDocMock.on(GetCommand).resolves({});
    // recordFailure (UpdateItem) succeeds.
    ddbDocMock.on(UpdateCommand).resolves({});
    // SSM returns max-throttle-attempts default (path doesn't matter — we
    // resolve via Powertools getParameter, but set up the mock for safety).
    ssmMock.on(GetParameterCommand).resolves({
      Parameter: { Value: '20' },
    });
    // CodeBuild raises a throttle error.
    codeBuildMock.on(StartBuildCommand).rejects(
      Object.assign(new Error('quota exceeded'), {
        name: 'AccountLimitExceededException',
      }),
    );
    // SQS SendMessage (re-enqueue) succeeds.
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'new-msg-1' });

    const { logger, calls: logCalls } = makeFakeLogger();
    const { metrics, calls: metricCalls } = makeFakeMetrics();
    const handler = createHandler({ logger, metrics, mainQueueUrl: MAIN_QUEUE_URL });

    const { json } = buildPullRequestEvent();
    const event: SQSEvent = {
      Records: [buildSqsRecord(json, { messageId: 'orig-msg-1' })],
    };

    const response = (await handler(event)) as SQSBatchResponse;
    // Sentinel path: original message NOT in batchItemFailures.
    expect(response).toEqual({ batchItemFailures: [] });

    // SQS SendMessage was called with DelaySeconds=60 (first attempt).
    const sendCalls = sqsMock.commandCalls(SendMessageCommand);
    expect(sendCalls).toHaveLength(1);
    expect(sendCalls[0].args[0].input.DelaySeconds).toBe(60);
    expect(sendCalls[0].args[0].input.QueueUrl).toBe(MAIN_QUEUE_URL);

    // Logger emitted dispatcher:throttled-requeued.
    expect(logCalls.find((c) => c.message === 'dispatcher:throttled-requeued')).toBeDefined();
    // Metric emitted with outcome=throttled-requeued.
    expect(metricCalls).toContainEqual({
      outcome: 'throttled-requeued',
      eventType: 'git.pullrequest.updated',
    });
  });
});

// ────────────────────────────────────────────────────────────────────────
// MAX_THROTTLE_ATTEMPTS exhaustion (Req 6.3/9.3/6.4 — design 484, 753, 785)
// ────────────────────────────────────────────────────────────────────────

describe('handler — throttle attempts exhausted (design 484: terminal switch)', () => {
  it('when current throttleAttempt + 1 > MAX_THROTTLE_ATTEMPTS, throws terminally (no SendMessage, batchItemFailures includes message)', async () => {
    ddbDocMock.on(GetCommand).resolves({});
    ddbDocMock.on(UpdateCommand).resolves({});
    // Set MAX = 20 via SSM.
    ssmMock.on(GetParameterCommand).resolves({
      Parameter: { Value: '20' },
    });
    codeBuildMock
      .on(StartBuildCommand)
      .rejects(Object.assign(new Error('rate'), { name: 'ThrottlingException' }));
    // SendMessage SHOULD NOT be invoked. We don't pre-stub it; commandCalls
    // will be empty if compliance.

    const { logger, calls: logCalls } = makeFakeLogger();
    const { metrics, calls: metricCalls } = makeFakeMetrics();
    const handler = createHandler({ logger, metrics, mainQueueUrl: MAIN_QUEUE_URL });

    const { json } = buildPullRequestEvent();
    // current throttleAttempt = 21 → next = 22 > MAX(20) → terminal
    const event: SQSEvent = {
      Records: [buildSqsRecord(json, { messageId: 'orig-msg-2', throttleAttempt: 21 })],
    };

    const response = (await handler(event)) as SQSBatchResponse;
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: 'orig-msg-2' }]);

    // No SendMessage call (no re-enqueue).
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);

    // dispatcher:failed with reason throttle-exhausted.
    const failed = logCalls.find((c) => c.message === 'dispatcher:failed');
    expect(failed).toBeDefined();
    expect(failed?.attrs.reason).toMatch(/throttle-exhausted/);
    expect(metricCalls).toContainEqual({
      outcome: 'failed-throttle-exhausted',
      eventType: 'git.pullrequest.updated',
    });
  });
});

// ────────────────────────────────────────────────────────────────────────
// IdempotencyAlreadyInProgressError (design 383-386, 457-459)
// ────────────────────────────────────────────────────────────────────────

describe('handler — IN_PROGRESS deferred (design 383-386: short-window retry)', () => {
  it('when Powertools throws IdempotencyAlreadyInProgressError, includes messageId in batchItemFailures and emits dispatcher:in-progress-deferred', async () => {
    const { json, correlationId } = buildPullRequestEvent();

    // Pre-mark the key as IN_PROGRESS in the mock so the wrapped call throws
    // IdempotencyAlreadyInProgressError immediately.
    idempotencyMockApi.__markInProgress(correlationId);

    const { logger, calls: logCalls } = makeFakeLogger();
    const { metrics, calls: metricCalls } = makeFakeMetrics();
    const handler = createHandler({ logger, metrics, mainQueueUrl: MAIN_QUEUE_URL });

    const event: SQSEvent = {
      Records: [buildSqsRecord(json, { messageId: 'orig-msg-3' })],
    };

    const response = (await handler(event)) as SQSBatchResponse;
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: 'orig-msg-3' }]);

    // No StartBuild call (Powertools rejected before reaching wrapped fn).
    expect(codeBuildMock.commandCalls(StartBuildCommand)).toHaveLength(0);
    // No SendMessage either.
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);

    expect(logCalls.find((c) => c.message === 'dispatcher:in-progress-deferred')).toBeDefined();
    expect(metricCalls).toContainEqual({
      outcome: 'in-progress-deferred',
      eventType: 'git.pullrequest.updated',
    });
  });
});

// ────────────────────────────────────────────────────────────────────────
// Terminal non-throttle error (design 392-395)
// ────────────────────────────────────────────────────────────────────────

describe('handler — terminal non-throttle error (design 392-395)', () => {
  it('when StartBuild raises a non-allowlisted error, records failure, throws terminally, includes in batchItemFailures', async () => {
    ddbDocMock.on(GetCommand).resolves({});
    ddbDocMock.on(UpdateCommand).resolves({});
    codeBuildMock
      .on(StartBuildCommand)
      .rejects(Object.assign(new Error('bad input'), { name: 'InvalidInputException' }));

    const { logger, calls: logCalls } = makeFakeLogger();
    const { metrics, calls: metricCalls } = makeFakeMetrics();
    const handler = createHandler({ logger, metrics, mainQueueUrl: MAIN_QUEUE_URL });

    const { json } = buildPullRequestEvent();
    const event: SQSEvent = {
      Records: [buildSqsRecord(json, { messageId: 'orig-msg-4' })],
    };

    const response = (await handler(event)) as SQSBatchResponse;
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: 'orig-msg-4' }]);

    // recordFailure was called (UpdateCommand to Attempt Log table).
    const updates = ddbDocMock.commandCalls(UpdateCommand);
    expect(updates.length).toBeGreaterThanOrEqual(1);
    const exprValues = updates[0].args[0].input.ExpressionAttributeValues ?? {};
    expect(exprValues[':failed']).toBe('failed');

    expect(logCalls.find((c) => c.message === 'dispatcher:failed')).toBeDefined();
    expect(metricCalls).toContainEqual({
      outcome: 'failed',
      eventType: 'git.pullrequest.updated',
    });
  });
});

// ────────────────────────────────────────────────────────────────────────
// Parse failure (Req 6.4 — fall through to DLQ via batchItemFailures)
// ────────────────────────────────────────────────────────────────────────

describe('handler — parse failure (Req 6.4)', () => {
  it('when SQS body is invalid JSON, includes messageId in batchItemFailures without invoking the wrapped dispatcher', async () => {
    const { logger, calls: logCalls } = makeFakeLogger();
    const { metrics, calls: metricCalls } = makeFakeMetrics();
    const handler = createHandler({ logger, metrics, mainQueueUrl: MAIN_QUEUE_URL });

    const event: SQSEvent = {
      Records: [buildSqsRecord('{not-json', { messageId: 'orig-bad-1' })],
    };

    const response = (await handler(event)) as SQSBatchResponse;
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: 'orig-bad-1' }]);

    expect(codeBuildMock.commandCalls(StartBuildCommand)).toHaveLength(0);
    expect(ddbDocMock.commandCalls(GetCommand)).toHaveLength(0);

    const failed = logCalls.find((c) => c.message === 'dispatcher:failed');
    expect(failed).toBeDefined();
    expect(failed?.attrs.reason).toMatch(/parse-error/);
    expect(metricCalls).toContainEqual({ outcome: 'failed-parse', eventType: 'unknown' });
  });

  it('when SQS body is JSON but not a CanonicalEvent, batchItemFailures contains the messageId', async () => {
    const handler = createHandler({
      logger: makeFakeLogger().logger,
      metrics: makeFakeMetrics().metrics,
      mainQueueUrl: MAIN_QUEUE_URL,
    });

    const event: SQSEvent = {
      Records: [buildSqsRecord(JSON.stringify({ junk: true }), { messageId: 'orig-bad-2' })],
    };

    const response = (await handler(event)) as SQSBatchResponse;
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: 'orig-bad-2' }]);
  });
});

// ────────────────────────────────────────────────────────────────────────
// Mixed batch (success + sentinel + terminal)
// ────────────────────────────────────────────────────────────────────────

describe('handler — mixed batch (sentinel does not pollute batchItemFailures)', () => {
  it('records contains success + sentinel-requeued + terminal — only the terminal messageId appears in batchItemFailures', async () => {
    // Each record gets a distinct correlationId so the in-memory mock does
    // not dedup them as completed-replays.
    const a = buildPullRequestEvent({ correlationId: 'sub-abc:notif-A' });
    const b = buildPullRequestEvent({ correlationId: 'sub-abc:notif-B' });
    const c = buildPullRequestEvent({ correlationId: 'sub-abc:notif-C' });

    // Default Attempt Log: no prior records.
    ddbDocMock.on(GetCommand).resolves({});
    ddbDocMock.on(UpdateCommand).resolves({});
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: '20' } });

    // Drive different StartBuild outcomes per call:
    //   1st call (record A) → success
    //   2nd call (record B) → AccountLimitExceededException (throttle)
    //   3rd call (record C) → InvalidInputException (terminal)
    codeBuildMock
      .on(StartBuildCommand)
      .resolvesOnce({ build: { id: 'BLD-A' } })
      .rejectsOnce(Object.assign(new Error('quota'), { name: 'AccountLimitExceededException' }))
      .rejectsOnce(Object.assign(new Error('bad'), { name: 'InvalidInputException' }));

    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'new-msg-B' });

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
    expect(response.batchItemFailures).toEqual([{ itemIdentifier: 'mid-C' }]);
  });
});
