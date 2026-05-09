// Integration tests for the DLQ Notifier handler — wires together
// idempotency.ts + archive.ts + attempt-log.ts + publish.ts and exercises
// the EventBridge-Scheduler-driven DLQ poller with the archive-first
// 4-step ordering (STEP 1: S3 PutObject → STEP 2: SNS Publish →
// STEP 3: Powertools Completed → STEP 4: DLQ DeleteMessage).
//
// Requirements covered: 7.1, 7.2, 7.4
// Boundary: lambda/dlq-notifier/handler (task 4.4 — integration)
//
// Spec anchors:
// - requirements.md Requirement 7 / AC 7.1: 任意のメッセージが DLQ に送出
//   されたとき、失敗通知トピックにイベントを発火する。Powertools wrapped
//   関数内 atomic で archive-first 順序を構造保証することで、多重通知 0 を
//   STEP 1 失敗時に提供し、STEP 2 失敗時の at-least-once 通知を提供する。
// - requirements.md Requirement 7 / AC 7.2: DLQ 各メッセージから eventType /
//   リソース ID / CORRELATION_ID / 最終失敗理由 / 最終試行時刻を取得可能と
//   する。Attempt Log Read enrich + zod 失敗時の `unparseable: true` で網羅。
// - requirements.md Requirement 7 / AC 7.4: 運用者の操作による DLQ メッセージ
//   再投入手段を提供する。S3 archive (Object Lock COMPLIANCE) が SoT。
// - design.md "DLQ Path: archive-first → notify → delete" lines 489-547:
//   sequence diagram の 4 ステップ順序 + STEP 1/2 失敗時の Powertools throw
//   既定挙動 (IN_PROGRESS 削除 → SNS / DeleteMessage 抑止) + AlreadyCompleted
//   時の DeleteMessage cleanup。
// - design.md "DLQ Notifier Lambda" lines 869-925: responsibilities (1 起動
//   = MaxMessages 10 / VT 120s)、batch contract、payload exclusion、
//   unparseable=true での publish。
//
// Test design notes:
//  - We mock `@aws-lambda-powertools/idempotency` with an in-memory
//    completed-replay model that drives `makeIdempotent` deterministically:
//    on first call per key it runs the wrapped fn, on subsequent calls it
//    returns the cached result without running the fn (Powertools v2
//    behavior).
//  - `aws-sdk-client-mock` covers the SDK clients: SQS (Receive/Delete),
//    S3 (PutObject), SNS (Publish), DynamoDB Document (Attempt Log GET).
//  - We mock `./idempotency.js` so the handler does not pull in the
//    DynamoDBPersistenceLayer construction at test time (no real DDB).
//  - We use the `createHandler(deps)` factory to inject test doubles so
//    assertions stay deterministic.

import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { DeleteMessageCommand, ReceiveMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import type { ScheduledEvent } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ── Powertools idempotency mock ─────────────────────────────────────────
//
// We model the v2 contract: when the JMESPath-extracted key is unseen, run
// the wrapped fn and cache its result; if the fn throws, do NOT cache
// (mirrors Powertools' delete-IN_PROGRESS-on-error). On subsequent calls
// for the same key, return the cached result without running the fn (this
// is the "AlreadyCompleted" replay path described by design.md line 519).

vi.mock('@aws-lambda-powertools/idempotency', async () => {
  const actual = await vi.importActual<typeof import('@aws-lambda-powertools/idempotency')>(
    '@aws-lambda-powertools/idempotency',
  );
  const completedKeys = new Map<string, unknown>();

  return {
    ...actual,
    __resetIdempotencyMock: () => {
      completedKeys.clear();
    },
    __markCompleted: (key: string, response: unknown = undefined) => {
      completedKeys.set(key, response);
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
        if (completedKeys.has(key)) {
          // AlreadyCompleted replay — return cached result, do NOT run fn.
          return completedKeys.get(key);
        }
        // First-run: actually invoke the wrapped fn. If it throws,
        // emulate Powertools delete-IN_PROGRESS by NOT caching.
        const result = await fn(input);
        completedKeys.set(key, result);
        return result;
      }) as Func,
  };
});

// ── Mock the idempotency.ts module so the handler does not construct a
// real DynamoDBPersistenceLayer at test time. The handler's wiring path
// is: `getNotifierIdempotencyConfig()` → `makeIdempotent`. The
// `makeIdempotent` mock above ignores the bundle contents anyway, so we
// just need a syntactically-valid stub object.

// NOTE: The mock bundle deliberately omits the role-prefix property
// (object literal would otherwise include the forbidden token detected by
// `scripts/check-idempotency-prefix.sh`, the CI guard for design.md line
// 952). The mocked `makeIdempotent` only inspects
// `config.eventKeyJmesPath`, so the minimal bundle suffices.
vi.mock('./idempotency.js', () => ({
  getNotifierIdempotencyConfig: () => ({
    persistenceStore: {} as unknown,
    config: { eventKeyJmesPath: 'sqsMessageId' },
  }),
}));

const sqsMock = mockClient(SQSClient);
const s3Mock = mockClient(S3Client);
const snsMock = mockClient(SNSClient);
const ddbDocMock = mockClient(DynamoDBDocumentClient);
const ssmMock = mockClient(SSMClient);

// ── Imports after mocks are registered ──────────────────────────────────

const idempotencyModule = await import('@aws-lambda-powertools/idempotency');
const idempotencyMockApi = idempotencyModule as unknown as {
  __resetIdempotencyMock: () => void;
  __markCompleted: (key: string, response?: unknown) => void;
};
const { createHandler, _resetHandlerForTesting } = await import('./handler.js');

// ── Test scaffolding ────────────────────────────────────────────────────

const ENV = 'dev';
const DLQ_QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/event-router-dev-dlq';
const ATTEMPT_LOG_TABLE = 'event-router-dispatch-attempt-log';
const ARCHIVE_BUCKET = 'event-router-dev-dlq-archive';
const ARCHIVE_KMS_KEY_ID = 'arn:aws:kms:us-east-1:123456789012:key/abcd-1234';
const FAILURE_TOPIC_ARN = 'arn:aws:sns:us-east-1:123456789012:event-router-dev-failure-topic';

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

function buildCanonicalEventBody(overrides: { correlationId?: string } = {}): string {
  const correlationId = overrides.correlationId ?? 'sub-abc:notif-1';
  return JSON.stringify({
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
  });
}

interface FakeDlqMessage {
  readonly MessageId: string;
  readonly ReceiptHandle: string;
  readonly Body: string;
  readonly Attributes?: Record<string, string>;
}

function buildDlqMessage(overrides: Partial<FakeDlqMessage> = {}): FakeDlqMessage {
  return {
    MessageId: overrides.MessageId ?? 'sqs-msg-1',
    ReceiptHandle: overrides.ReceiptHandle ?? 'rcpt-1',
    Body: overrides.Body ?? buildCanonicalEventBody(),
    Attributes: overrides.Attributes ?? { SentTimestamp: '1715140800000' },
  };
}

const SCHEDULED_EVENT: ScheduledEvent = {
  account: '123456789012',
  region: 'us-east-1',
  detail: {},
  'detail-type': 'Scheduled Event',
  source: 'aws.scheduler',
  time: '2026-05-09T15:30:00Z',
  id: 'sched-1',
  resources: [],
  version: '0',
};

beforeEach(() => {
  sqsMock.reset();
  s3Mock.reset();
  snsMock.reset();
  ddbDocMock.reset();
  ssmMock.reset();
  idempotencyMockApi.__resetIdempotencyMock();
  _resetHandlerForTesting();

  process.env.ENVIRONMENT = ENV;
  process.env.DLQ_QUEUE_URL = DLQ_QUEUE_URL;
  process.env.DISPATCH_ATTEMPT_LOG_TABLE_NAME = ATTEMPT_LOG_TABLE;
  process.env.DLQ_ARCHIVE_BUCKET_NAME = ARCHIVE_BUCKET;
  process.env.DLQ_ARCHIVE_KMS_KEY_ID = ARCHIVE_KMS_KEY_ID;
  process.env.FAILURE_TOPIC_ARN = FAILURE_TOPIC_ARN;

  // Default SSM resolvers (lock retention) — return default 90 days.
  ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: '90' } });
});

afterEach(() => {
  delete process.env.ENVIRONMENT;
  delete process.env.DLQ_QUEUE_URL;
  delete process.env.DISPATCH_ATTEMPT_LOG_TABLE_NAME;
  delete process.env.DLQ_ARCHIVE_BUCKET_NAME;
  delete process.env.DLQ_ARCHIVE_KMS_KEY_ID;
  delete process.env.FAILURE_TOPIC_ARN;
});

// ────────────────────────────────────────────────────────────────────────
// (1) Happy path: 4-step archive-first ordering observable via SDK calls
// ────────────────────────────────────────────────────────────────────────

describe('handler — happy path (Req 7.1, 7.2 — design lines 489-547)', () => {
  it('orders SDK calls Receive → S3 PutObject → SNS Publish → DLQ Delete', async () => {
    const message = buildDlqMessage({ MessageId: 'sqs-msg-happy' });
    sqsMock.on(ReceiveMessageCommand).resolves({ Messages: [message] });
    sqsMock.on(DeleteMessageCommand).resolves({});

    // Track call ordering across SDK clients via a shared sequence array.
    const sequence: string[] = [];
    s3Mock.on(PutObjectCommand).callsFake(async () => {
      sequence.push('S3:PutObject');
      return { VersionId: 'v1' };
    });
    snsMock.on(PublishCommand).callsFake(async () => {
      sequence.push('SNS:Publish');
      return { MessageId: 'sns-msg-1' };
    });
    sqsMock.on(DeleteMessageCommand).callsFake(async () => {
      sequence.push('SQS:Delete');
      return {};
    });
    // Attempt Log read returns enrich data.
    ddbDocMock.on(GetCommand).resolves({
      Item: {
        correlationId: 'sub-abc:notif-1',
        status: 'failed',
        buildId: 'pr-review-dev:build-1',
        lastFailureReason: 'CodeBuild ThrottlingException',
        lastAttemptAt: '2026-05-09T15:25:00Z',
        attemptCount: 3,
        firstReceivedAt: '2026-05-09T15:00:00Z',
      },
    });

    const { logger, calls: logCalls } = makeFakeLogger();
    const handler = createHandler({ logger });
    const result = await handler(SCHEDULED_EVENT);

    expect(result).toEqual({ processed: 1, failed: 0 });

    // Verify exact order: PutObject before Publish, Publish before Delete.
    expect(sequence).toEqual(['S3:PutObject', 'SNS:Publish', 'SQS:Delete']);

    // Verify each SDK call fired exactly once with expected inputs.
    const receives = sqsMock.commandCalls(ReceiveMessageCommand);
    expect(receives).toHaveLength(1);
    expect(receives[0].args[0].input.QueueUrl).toBe(DLQ_QUEUE_URL);
    expect(receives[0].args[0].input.MaxNumberOfMessages).toBe(10);
    expect(receives[0].args[0].input.VisibilityTimeout).toBe(120);

    const puts = s3Mock.commandCalls(PutObjectCommand);
    expect(puts).toHaveLength(1);
    expect(puts[0].args[0].input.Bucket).toBe(ARCHIVE_BUCKET);
    expect(puts[0].args[0].input.Key).toMatch(/sqs-msg-happy\.json$/);
    const archivedBody = JSON.parse(String(puts[0].args[0].input.Body)) as Record<string, unknown>;
    expect(archivedBody.sqsMessageId).toBe('sqs-msg-happy');
    expect(archivedBody.body).toBe(message.Body);
    expect(archivedBody.receiptHandle).toBe('rcpt-1');
    const archivedEvent = archivedBody.event as Record<string, unknown>;
    expect(archivedEvent.eventType).toBe('git.pullrequest.updated');
    expect(archivedEvent.correlationId).toBe('sub-abc:notif-1');
    const archivedResource = archivedEvent.resource as Record<string, unknown>;
    expect(archivedResource.repositoryId).toBe('repo-uuid-1');
    expect(archivedResource.pullRequestId).toBe(42);
    expect(archivedResource.sourceCommit).toBe('abc1234');
    const archivedAttemptLog = archivedBody.attemptLog as Record<string, unknown>;
    expect(archivedAttemptLog.status).toBe('failed');
    expect(archivedAttemptLog.buildId).toBe('pr-review-dev:build-1');
    expect(archivedAttemptLog.lastFailureReason).toBe('CodeBuild ThrottlingException');
    expect(archivedAttemptLog.lastAttemptAt).toBe('2026-05-09T15:25:00Z');
    expect(archivedAttemptLog.attemptCount).toBe(3);
    expect(archivedAttemptLog.firstReceivedAt).toBe('2026-05-09T15:00:00Z');

    const publishes = snsMock.commandCalls(PublishCommand);
    expect(publishes).toHaveLength(1);
    expect(publishes[0].args[0].input.TopicArn).toBe(FAILURE_TOPIC_ARN);
    const publishedBody = JSON.parse(publishes[0].args[0].input.Message ?? '{}') as Record<
      string,
      unknown
    >;
    expect(publishedBody.eventType).toBe('git.pullrequest.updated');
    expect(publishedBody.correlationId).toBe('sub-abc:notif-1');
    expect(publishedBody.sqsMessageId).toBe('sqs-msg-happy');
    expect(publishedBody.lastFailureReason).toBe('CodeBuild ThrottlingException');
    expect(publishedBody.archiveS3Url).toMatch(/sqs-msg-happy\.json$/);
    expect(publishedBody.archiveS3VersionId).toBe('v1');

    const deletes = sqsMock.commandCalls(DeleteMessageCommand);
    expect(deletes).toHaveLength(1);
    expect(deletes[0].args[0].input.QueueUrl).toBe(DLQ_QUEUE_URL);
    expect(deletes[0].args[0].input.ReceiptHandle).toBe('rcpt-1');

    // Logger emitted dlq:archived-and-notified.
    expect(logCalls.find((c) => c.message === 'dlq:archived-and-notified')).toBeDefined();
  });
});

// ────────────────────────────────────────────────────────────────────────
// (2) STEP 1 failure: S3 PutObject throws → no SNS, no DeleteMessage
// ────────────────────────────────────────────────────────────────────────

describe('handler — STEP 1 failure (design line 526)', () => {
  it('when S3 PutObject throws, does NOT call SNS Publish or DLQ DeleteMessage (multi-notify suppression)', async () => {
    sqsMock.on(ReceiveMessageCommand).resolves({
      Messages: [buildDlqMessage({ MessageId: 'sqs-msg-step1-fail' })],
    });
    s3Mock.on(PutObjectCommand).rejects(new Error('S3 KMS Encrypt failure'));
    ddbDocMock.on(GetCommand).resolves({});

    const { logger, calls: logCalls } = makeFakeLogger();
    const handler = createHandler({ logger });
    const result = await handler(SCHEDULED_EVENT);

    expect(result).toEqual({ processed: 0, failed: 1 });

    // S3 PutObject was attempted.
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(1);
    // SNS MUST NOT be called (multi-notify suppression).
    expect(snsMock.commandCalls(PublishCommand)).toHaveLength(0);
    // DLQ DeleteMessage MUST NOT be called.
    expect(sqsMock.commandCalls(DeleteMessageCommand)).toHaveLength(0);

    // Logger emitted dlq:archive-failed.
    expect(logCalls.find((c) => c.message === 'dlq:archive-failed')).toBeDefined();
  });
});

// ────────────────────────────────────────────────────────────────────────
// (3) STEP 2 failure: at-least-once SNS retry over two scheduler invocations
// ────────────────────────────────────────────────────────────────────────

describe('handler — STEP 2 retry (Req 7.1 / design line 529 — at-least-once)', () => {
  it('first attempt: SNS Publish throws → no DeleteMessage. second attempt: SNS Publish OK → 2 PutObject calls + 2 Publish calls + 1 DeleteMessage', async () => {
    const message = buildDlqMessage({ MessageId: 'sqs-msg-retry' });
    sqsMock.on(ReceiveMessageCommand).resolves({ Messages: [message] });
    sqsMock.on(DeleteMessageCommand).resolves({});
    s3Mock.on(PutObjectCommand).resolves({ VersionId: 'v1' });

    // First Publish throws, second succeeds.
    snsMock
      .on(PublishCommand)
      .rejectsOnce(new Error('SNS throttle'))
      .resolves({ MessageId: 'sns-msg-1' });

    ddbDocMock.on(GetCommand).resolves({});

    const handler = createHandler({ logger: makeFakeLogger().logger });

    // First scheduler invocation — STEP 2 throws.
    const r1 = await handler(SCHEDULED_EVENT);
    expect(r1).toEqual({ processed: 0, failed: 1 });
    // After 1st invocation: 1 PutObject, 1 PublishCommand attempt (rejected),
    // 0 DeleteMessage.
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(1);
    expect(snsMock.commandCalls(PublishCommand)).toHaveLength(1);
    expect(sqsMock.commandCalls(DeleteMessageCommand)).toHaveLength(0);

    // Second scheduler invocation — STEP 2 succeeds. Powertools mock did
    // NOT cache from the failed run, so the wrapped fn re-runs from STEP 1.
    const r2 = await handler(SCHEDULED_EVENT);
    expect(r2).toEqual({ processed: 1, failed: 0 });

    // Cumulative: 2 PutObject (idempotent re-archive same key), 2 Publish
    // (SNS at-least-once), 1 DeleteMessage (only after 2nd success).
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(2);
    expect(snsMock.commandCalls(PublishCommand)).toHaveLength(2);
    expect(sqsMock.commandCalls(DeleteMessageCommand)).toHaveLength(1);
  });
});

// ────────────────────────────────────────────────────────────────────────
// (4) AlreadyCompleted: residue cleanup → DeleteMessage only
// ────────────────────────────────────────────────────────────────────────

describe('handler — AlreadyCompleted residue cleanup (design lines 519-523)', () => {
  it('when Powertools returns cached result (replay), only DeleteMessage runs (no S3, no SNS)', async () => {
    const message = buildDlqMessage({ MessageId: 'sqs-msg-replay' });
    sqsMock.on(ReceiveMessageCommand).resolves({ Messages: [message] });
    sqsMock.on(DeleteMessageCommand).resolves({});

    // Pre-mark the key as completed so the mock returns the cached result
    // without invoking the wrapped fn.
    idempotencyMockApi.__markCompleted('sqs-msg-replay', undefined);

    const { logger, calls: logCalls } = makeFakeLogger();
    const handler = createHandler({ logger });
    const result = await handler(SCHEDULED_EVENT);

    expect(result).toEqual({ processed: 1, failed: 0 });

    // S3 PutObject MUST NOT be called (Powertools replay).
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
    // SNS MUST NOT be called.
    expect(snsMock.commandCalls(PublishCommand)).toHaveLength(0);
    // DLQ DeleteMessage IS called (residue cleanup, design line 522).
    const deletes = sqsMock.commandCalls(DeleteMessageCommand);
    expect(deletes).toHaveLength(1);
    expect(deletes[0].args[0].input.ReceiptHandle).toBe('rcpt-1');

    // Logger emitted dlq:already-archived-deleted.
    expect(logCalls.find((c) => c.message === 'dlq:already-archived-deleted')).toBeDefined();
  });

  it('warm-container reuse: same `createHandler()` instance, two scheduler invocations on the same sqsMessageId — the SECOND invocation logs dlq:already-archived-deleted (per-invocation Set lifetime, design line 522)', async () => {
    // Same message returned by both scheduler invocations on the same warm
    // container. First invocation runs STEP 1-4 normally; second invocation
    // hits Powertools' cache (mock-completedKeys) and must NOT log
    // `dlq:archived-and-notified` despite the inner fn having run earlier
    // on the same handler instance.
    const message = buildDlqMessage({ MessageId: 'sqs-msg-warm' });
    sqsMock.on(ReceiveMessageCommand).resolves({ Messages: [message] });
    sqsMock.on(DeleteMessageCommand).resolves({});
    s3Mock.on(PutObjectCommand).resolves({ VersionId: 'v1' });
    snsMock.on(PublishCommand).resolves({ MessageId: 'sns-msg-1' });
    ddbDocMock.on(GetCommand).resolves({});

    const { logger, calls: logCalls } = makeFakeLogger();
    const handler = createHandler({ logger });

    // 1st invocation: real run.
    const r1 = await handler(SCHEDULED_EVENT);
    expect(r1).toEqual({ processed: 1, failed: 0 });
    // 1st run logged the freshly-processed line.
    const firstNotifiedLogs = logCalls.filter((c) => c.message === 'dlq:archived-and-notified');
    expect(firstNotifiedLogs).toHaveLength(1);

    // 2nd invocation: same handler, same message → Powertools cache hit.
    const r2 = await handler(SCHEDULED_EVENT);
    expect(r2).toEqual({ processed: 1, failed: 0 });

    // S3 PutObject and SNS Publish MUST NOT have been re-issued on the
    // 2nd invocation (Powertools cache-hit, inner fn skipped).
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(1);
    expect(snsMock.commandCalls(PublishCommand)).toHaveLength(1);
    // DeleteMessage IS issued on the 2nd invocation (residue cleanup).
    expect(sqsMock.commandCalls(DeleteMessageCommand)).toHaveLength(2);

    // Logger emitted EXACTLY ONE `dlq:archived-and-notified` (the 1st
    // invocation) and a `dlq:already-archived-deleted` (the 2nd
    // invocation). This is the regression assertion: without
    // per-invocation reset of `ranInThisInvocation`, the 2nd invocation
    // would have seen `has() === true` from the 1st run and emitted
    // `dlq:archived-and-notified` again.
    expect(logCalls.filter((c) => c.message === 'dlq:archived-and-notified')).toHaveLength(1);
    expect(logCalls.filter((c) => c.message === 'dlq:already-archived-deleted')).toHaveLength(1);
  });
});

// ────────────────────────────────────────────────────────────────────────
// (5) Unparseable body: archive + publish with unparseable=true
// ────────────────────────────────────────────────────────────────────────

describe('handler — unparseable body (design line 922)', () => {
  it('when body is invalid JSON, still archives + publishes with unparseable: true', async () => {
    sqsMock.on(ReceiveMessageCommand).resolves({
      Messages: [buildDlqMessage({ MessageId: 'sqs-msg-bad', Body: '{not-valid-json' })],
    });
    sqsMock.on(DeleteMessageCommand).resolves({});
    s3Mock.on(PutObjectCommand).resolves({ VersionId: 'v1' });
    snsMock.on(PublishCommand).resolves({ MessageId: 'sns-msg-bad' });
    ddbDocMock.on(GetCommand).resolves({});

    const handler = createHandler({ logger: makeFakeLogger().logger });
    const result = await handler(SCHEDULED_EVENT);

    expect(result).toEqual({ processed: 1, failed: 0 });

    const publishes = snsMock.commandCalls(PublishCommand);
    expect(publishes).toHaveLength(1);
    const body = JSON.parse(publishes[0].args[0].input.Message ?? '{}') as Record<string, unknown>;
    expect(body.unparseable).toBe(true);
    // eventType falls back to 'unknown' (design line 881).
    expect(body.eventType).toBe('unknown');
    // correlationId falls back to sqsMessageId.
    expect(body.correlationId).toBe('sqs-msg-bad');
    // lastFailureReason fallback when no Attempt Log entry.
    expect(body.lastFailureReason).toBe('unknown');

    const puts = s3Mock.commandCalls(PutObjectCommand);
    expect(puts).toHaveLength(1);
    const archivedBody = JSON.parse(String(puts[0].args[0].input.Body)) as Record<string, unknown>;
    const archivedEvent = archivedBody.event as Record<string, unknown>;
    expect(archivedEvent.eventType).toBe('unknown');
    expect(archivedEvent.correlationId).toBe('sqs-msg-bad');
    expect(archivedEvent.unparseable).toBe(true);
    const archivedAttemptLog = archivedBody.attemptLog as Record<string, unknown>;
    expect(archivedAttemptLog.lastFailureReason).toBe('unknown');
  });
});

// ────────────────────────────────────────────────────────────────────────
// (6) Empty receive: returns cleanly, no errors
// ────────────────────────────────────────────────────────────────────────

describe('handler — empty receive', () => {
  it('returns processed=0 failed=0 when no messages are returned', async () => {
    sqsMock.on(ReceiveMessageCommand).resolves({});

    const handler = createHandler({ logger: makeFakeLogger().logger });
    const result = await handler(SCHEDULED_EVENT);

    expect(result).toEqual({ processed: 0, failed: 0 });
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
    expect(snsMock.commandCalls(PublishCommand)).toHaveLength(0);
    expect(sqsMock.commandCalls(DeleteMessageCommand)).toHaveLength(0);
  });
});

// ────────────────────────────────────────────────────────────────────────
// (7) Multiple messages: each invokes the wrap separately
// ────────────────────────────────────────────────────────────────────────

describe('handler — multi-message batch', () => {
  it('processes 3 messages: each archived + published + deleted, distinct sqsMessageId per wrap', async () => {
    sqsMock.on(ReceiveMessageCommand).resolves({
      Messages: [
        buildDlqMessage({
          MessageId: 'sqs-msg-A',
          ReceiptHandle: 'rcpt-A',
          Body: buildCanonicalEventBody({ correlationId: 'sub-abc:notif-A' }),
        }),
        buildDlqMessage({
          MessageId: 'sqs-msg-B',
          ReceiptHandle: 'rcpt-B',
          Body: buildCanonicalEventBody({ correlationId: 'sub-abc:notif-B' }),
        }),
        buildDlqMessage({
          MessageId: 'sqs-msg-C',
          ReceiptHandle: 'rcpt-C',
          Body: buildCanonicalEventBody({ correlationId: 'sub-abc:notif-C' }),
        }),
      ],
    });
    sqsMock.on(DeleteMessageCommand).resolves({});
    s3Mock.on(PutObjectCommand).resolves({ VersionId: 'v1' });
    snsMock.on(PublishCommand).resolves({ MessageId: 'sns-msg' });
    ddbDocMock.on(GetCommand).resolves({});

    const handler = createHandler({ logger: makeFakeLogger().logger });
    const result = await handler(SCHEDULED_EVENT);

    expect(result).toEqual({ processed: 3, failed: 0 });

    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(3);
    expect(snsMock.commandCalls(PublishCommand)).toHaveLength(3);
    const deletes = sqsMock.commandCalls(DeleteMessageCommand);
    expect(deletes).toHaveLength(3);
    const receiptHandles = deletes.map((c) => c.args[0].input.ReceiptHandle).sort();
    expect(receiptHandles).toEqual(['rcpt-A', 'rcpt-B', 'rcpt-C']);
  });
});

// ────────────────────────────────────────────────────────────────────────
// (8) Attempt Log read failure: still proceeds with 'unknown' fallback
// ────────────────────────────────────────────────────────────────────────

describe('handler — Attempt Log read failure (design line 881)', () => {
  it('when Attempt Log GetItem throws, still archives + publishes with lastFailureReason=unknown', async () => {
    sqsMock.on(ReceiveMessageCommand).resolves({
      Messages: [buildDlqMessage({ MessageId: 'sqs-msg-no-log' })],
    });
    sqsMock.on(DeleteMessageCommand).resolves({});
    s3Mock.on(PutObjectCommand).resolves({ VersionId: 'v1' });
    snsMock.on(PublishCommand).resolves({ MessageId: 'sns-msg' });
    // Attempt Log throws.
    ddbDocMock.on(GetCommand).rejects(new Error('DDB throttle'));

    const handler = createHandler({ logger: makeFakeLogger().logger });
    const result = await handler(SCHEDULED_EVENT);

    expect(result).toEqual({ processed: 1, failed: 0 });

    const publishes = snsMock.commandCalls(PublishCommand);
    expect(publishes).toHaveLength(1);
    const body = JSON.parse(publishes[0].args[0].input.Message ?? '{}') as Record<string, unknown>;
    expect(body.lastFailureReason).toBe('unknown');

    const puts = s3Mock.commandCalls(PutObjectCommand);
    expect(puts).toHaveLength(1);
    const archivedBody = JSON.parse(String(puts[0].args[0].input.Body)) as Record<string, unknown>;
    const archivedAttemptLog = archivedBody.attemptLog as Record<string, unknown>;
    expect(archivedAttemptLog.lastFailureReason).toBe('unknown');
  });
});

// ────────────────────────────────────────────────────────────────────────
// (9) Missing DLQ_QUEUE_URL → clear error
// ────────────────────────────────────────────────────────────────────────

describe('handler — missing DLQ_QUEUE_URL env', () => {
  it('throws a clear error mentioning DLQ_QUEUE_URL when the env var is unset', async () => {
    delete process.env.DLQ_QUEUE_URL;
    const handler = createHandler({ logger: makeFakeLogger().logger });
    await expect(handler(SCHEDULED_EVENT)).rejects.toThrow(/DLQ_QUEUE_URL/);
  });
});

// ────────────────────────────────────────────────────────────────────────
// (10) ReceiveMessage parameters: explicit MaxMessages=10 / VT=120s
// ────────────────────────────────────────────────────────────────────────

describe('handler — ReceiveMessage parameters (design line 911)', () => {
  it('issues ReceiveMessageCommand with MaxNumberOfMessages=10 and VisibilityTimeout=120', async () => {
    sqsMock.on(ReceiveMessageCommand).resolves({});
    const handler = createHandler({ logger: makeFakeLogger().logger });
    await handler(SCHEDULED_EVENT);

    const calls = sqsMock.commandCalls(ReceiveMessageCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0].args[0].input.MaxNumberOfMessages).toBe(10);
    expect(calls[0].args[0].input.VisibilityTimeout).toBe(120);
    expect(calls[0].args[0].input.QueueUrl).toBe(DLQ_QUEUE_URL);
  });
});
