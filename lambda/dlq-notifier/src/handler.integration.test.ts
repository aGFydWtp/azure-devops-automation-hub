// Integration tests for the DLQ Notifier handler — task 7.3.
//
// This file complements `handler.test.ts` (task 4.4) by closing two
// observable gaps required by tasks.md task 7.3 lines 273, 277:
//
//   (Gap A) The 4-step happy path snapshot in `handler.test.ts` asserts
//           sequence + body / publish payload, but does NOT assert the
//           handler-level `ObjectLockMode=COMPLIANCE` /
//           `ObjectLockRetainUntilDate=now+90d` fields on the S3
//           PutObjectCommand input. Task 7.3 line 273 makes those snapshot
//           assertions explicit at the integration layer (the underlying
//           contract is unit-tested in `archive.test.ts`, but the
//           integration test is the spec-mandated observable for
//           STEP 1 enforcement at the wired handler).
//
//   (Gap B) Task 7.3 line 277 mandates a 25-message DLQ + 3-invocation
//           "全件保証" simulation: 1 起動 = MaxMessages 10, 3 cycles drain
//           25 messages with cumulative 25 S3 archives + 25 SNS publishes
//           + DLQ empty. `handler.test.ts` does NOT cover this multi-cycle
//           drain. We exercise it here against the real `createArchiveClient`
//           / `createSnsPublisher` / `createAttemptLogReader` wiring (the
//           archive client uses SSM-resolved retention defaulting to 90).
//
// Requirements covered: 7.1, 7.2, 7.4
// Boundary: lambda/dlq-notifier (co-located test, project convention)
//
// Spec anchors:
// - requirements.md Requirement 7 / AC 7.1: 任意のメッセージが DLQ に送出
//   されたとき、失敗通知トピックにイベントを発火する。Notifier handler は
//   Powertools wrapped 関数内で archive-first 4 ステップを atomic 実行し、
//   STEP 1 失敗時の多重通知 0 と STEP 2 失敗時の at-least-once 通知を両立。
//   `1 起動 = MaxMessages 10` の制約下で 25 件 DLQ が 3 周期で空になる。
// - requirements.md Requirement 7 / AC 7.2: DLQ 各メッセージから eventType /
//   リソース ID / CORRELATION_ID / 最終失敗理由 / 最終試行時刻を取得可能と
//   する。Attempt Log Read 失敗時の `lastFailureReason: "unknown"` で網羅。
// - requirements.md Requirement 7 / AC 7.4: 運用者の操作による DLQ メッセージ
//   再投入手段を提供する。Object Lock COMPLIANCE retention=90d で archive
//   object の改ざん不可を構造保証(`ObjectLockMode=COMPLIANCE`、
//   `ObjectLockRetainUntilDate=now+90d` を STEP 1 入力にスナップショット)。
// - design.md "DLQ Path: archive-first → notify → delete" lines 489-547:
//   sequence diagram + key decisions("archive-first で全件処理保証"、
//   "Notifier 1 起動あたりの処理上限" = MaxMessages 10 × 1 ループ)。
// - design.md line 905: archive object key shape は
//   `s3://event-router-{env}-dlq-archive/yyyy/MM/dd/{sqsMessageId}.json`、
//   Object Lock COMPLIANCE retention=90d、SSM
//   `/event-router/{env}/dlq-archive/lock-retention-days` で運用変更可。
// - design.md "DLQ Notifier Lambda" lines 869-925: responsibilities
//   (1 起動 = MaxMessages 10 / VT 120s)、batch contract、archive cardinality
//   = exactly-once at sqsMessageId level、SNS = at-least-once。
//
// Test design notes:
//  - We mock `@aws-lambda-powertools/idempotency` with the same in-memory
//    completed-replay model as `handler.test.ts` (Powertools v2 cache-hit
//    on second-receive of the same `sqsMessageId`).
//  - We mock `./idempotency.js` so the handler does not pull in the
//    DynamoDBPersistenceLayer at test time.
//  - We bind `aws-sdk-client-mock` against SQS / S3 / SNS / DynamoDB
//    Document / SSM clients and let the handler use the *real*
//    `createArchiveClient()` / `createSnsPublisher()` /
//    `createAttemptLogReader()` so this test exercises the full wiring
//    rather than the inner-fn contract alone.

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
// Mirrors the model used by `handler.test.ts`: first call per
// `eventKeyJmesPath`-extracted key runs the wrapped fn and caches the
// result; subsequent calls return the cache without running the fn
// (Powertools v2 AlreadyCompleted replay path, design.md line 519).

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
          return completedKeys.get(key);
        }
        // First-run: execute the wrapped fn. If it throws, do NOT cache
        // (mirrors Powertools' delete-IN_PROGRESS-on-error).
        const result = await fn(input);
        completedKeys.set(key, result);
        return result;
      }) as Func,
  };
});

// Mock `./idempotency.js` so the handler does not construct a real
// DynamoDBPersistenceLayer at test time. The mock bundle deliberately
// omits the `keyPrefix` field — `scripts/check-idempotency-prefix.sh`
// scans for the prefix literal and the factory file is the sole permitted
// site (design.md line 952).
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
};
const { createHandler, _resetHandlerForTesting } = await import('./handler.js');

// ── Test scaffolding ────────────────────────────────────────────────────

const ENV = 'dev';
const DLQ_QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/event-router-dev-dlq';
const ATTEMPT_LOG_TABLE = 'event-router-dispatch-attempt-log';
const ARCHIVE_BUCKET = 'event-router-dev-dlq-archive';
const ARCHIVE_KMS_KEY_ID = 'arn:aws:kms:us-east-1:123456789012:key/abcd-1234';
const FAILURE_TOPIC_ARN = 'arn:aws:sns:us-east-1:123456789012:event-router-dev-failure-topic';

const MILLIS_PER_DAY = 86_400_000;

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

  // Default SSM resolver returns 90 (the design-pinned default retention,
  // design.md line 905). The integration test asserts the handler honours
  // this value end-to-end on the PutObjectCommand input.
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
// (A) Happy path STEP 1 input snapshot:
//     ObjectLockMode=COMPLIANCE + RetainUntilDate=now+90d (Req 7.4 / 7.3
//     line 273).
//
//     `archive.test.ts` covers the same contract at the unit level; here
//     we assert the wired handler emits the same input via the production
//     `createArchiveClient()` path (no archiveClient injection). This is
//     the integration-layer regression guard against any future handler
//     change that bypasses or weakens the archive client.
// ────────────────────────────────────────────────────────────────────────

describe('handler integration — STEP 1 input snapshot (Req 7.4, 7.3 line 273)', () => {
  it('issues PutObjectCommand with ObjectLockMode=COMPLIANCE and ObjectLockRetainUntilDate=now+90d', async () => {
    const message = buildDlqMessage({ MessageId: 'sqs-msg-objlock-snap' });
    sqsMock.on(ReceiveMessageCommand).resolves({ Messages: [message] });
    sqsMock.on(DeleteMessageCommand).resolves({});
    s3Mock.on(PutObjectCommand).resolves({ VersionId: 'v1' });
    snsMock.on(PublishCommand).resolves({ MessageId: 'sns-msg-1' });
    ddbDocMock.on(GetCommand).resolves({});

    // Freeze the wall clock so retain-until math is deterministic. The
    // production `createArchiveClient()` defaults `nowDate` to
    // `() => new Date()`, so vi's fake timer drives both the partition
    // date (yyyy/MM/dd) and the retain-until Date.
    const FROZEN_NOW = new Date('2026-05-09T15:30:00Z');
    vi.useFakeTimers();
    vi.setSystemTime(FROZEN_NOW);

    try {
      const handler = createHandler({ logger: makeFakeLogger().logger });
      const result = await handler(SCHEDULED_EVENT);
      expect(result).toEqual({ processed: 1, failed: 0 });

      const puts = s3Mock.commandCalls(PutObjectCommand);
      expect(puts).toHaveLength(1);

      // Bucket / Key / SSE wiring (design.md line 894 / 905).
      const input = puts[0]?.args[0].input;
      expect(input?.Bucket).toBe(ARCHIVE_BUCKET);
      expect(input?.Key).toBe('2026/05/09/sqs-msg-objlock-snap.json');
      expect(input?.ContentType).toBe('application/json');
      expect(input?.ServerSideEncryption).toBe('aws:kms');
      expect(input?.SSEKMSKeyId).toBe(ARCHIVE_KMS_KEY_ID);

      // Object Lock snapshot (Req 7.4 / task 7.3 line 273).
      expect(input?.ObjectLockMode).toBe('COMPLIANCE');
      expect(input?.ObjectLockRetainUntilDate).toBeInstanceOf(Date);
      const retainUntil = input?.ObjectLockRetainUntilDate as Date;
      // 90d * 86_400_000 ms after the frozen now.
      expect(retainUntil.getTime()).toBe(FROZEN_NOW.getTime() + 90 * MILLIS_PER_DAY);
      // Sanity: 2026-05-09T15:30Z + 90d = 2026-08-07T15:30Z.
      expect(retainUntil.toISOString()).toBe('2026-08-07T15:30:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });
});

// ────────────────────────────────────────────────────────────────────────
// (B) Attempt Log empty (entry not found) → archive + Publish proceed
//     with `lastFailureReason: "unknown"` (Req 7.2 / task 7.3 line 278 /
//     design.md line 881).
//
//     `handler.test.ts` covers the throw path (DDB error) and the
//     unparseable body path; this case is the in-between "DDB returns
//     empty Item" scenario explicit in task 7.3.
// ────────────────────────────────────────────────────────────────────────

describe('handler integration — Attempt Log empty (Req 7.2, 7.3 line 278)', () => {
  it('when GetItem returns no Item, archives + publishes with lastFailureReason="unknown"', async () => {
    sqsMock.on(ReceiveMessageCommand).resolves({
      Messages: [buildDlqMessage({ MessageId: 'sqs-msg-no-attempt-log' })],
    });
    sqsMock.on(DeleteMessageCommand).resolves({});
    s3Mock.on(PutObjectCommand).resolves({ VersionId: 'v1' });
    snsMock.on(PublishCommand).resolves({ MessageId: 'sns-msg' });
    // GetCommand resolves with no `Item` field.
    ddbDocMock.on(GetCommand).resolves({});

    const handler = createHandler({ logger: makeFakeLogger().logger });
    const result = await handler(SCHEDULED_EVENT);

    expect(result).toEqual({ processed: 1, failed: 0 });

    // SNS Publish carries lastFailureReason="unknown".
    const publishes = snsMock.commandCalls(PublishCommand);
    expect(publishes).toHaveLength(1);
    const publishedBody = JSON.parse(publishes[0]?.args[0].input.Message ?? '{}') as Record<
      string,
      unknown
    >;
    expect(publishedBody.lastFailureReason).toBe('unknown');
    expect(publishedBody.sqsMessageId).toBe('sqs-msg-no-attempt-log');
    expect(publishedBody.archiveS3Url).toMatch(/sqs-msg-no-attempt-log\.json$/);
    expect(publishedBody.archiveS3VersionId).toBe('v1');

    // Archive object also carries lastFailureReason="unknown" (Req 7.2).
    const puts = s3Mock.commandCalls(PutObjectCommand);
    expect(puts).toHaveLength(1);
    const archivedBody = JSON.parse(String(puts[0]?.args[0].input.Body)) as Record<string, unknown>;
    const archivedAttemptLog = archivedBody.attemptLog as Record<string, unknown>;
    expect(archivedAttemptLog.lastFailureReason).toBe('unknown');

    // DLQ DeleteMessage is issued (full happy path, even with empty
    // Attempt Log).
    expect(sqsMock.commandCalls(DeleteMessageCommand)).toHaveLength(1);
  });
});

// ────────────────────────────────────────────────────────────────────────
// (C) 25-message DLQ + 3-invocation drain (全件保証, Req 7.1 / task 7.3
//     line 277).
//
//     Simulates `1 起動 = MaxMessages 10` over 3 EventBridge Scheduler
//     invocations (cycles): 10 + 10 + 5 = 25 messages drained, 25 S3
//     archives + 25 SNS publishes + 25 DLQ DeleteMessages, DLQ empty at
//     end of cycle 3. The test substitutes a programmatic SQS ReceiveMessage
//     mock that pops up to 10 messages from a shared in-memory queue and
//     a DeleteMessage mock that removes the matching ReceiptHandle, so we
//     can observe the exact accumulation.
// ────────────────────────────────────────────────────────────────────────

describe('handler integration — 25-message DLQ drains over 3 cycles (Req 7.1, 7.3 line 277)', () => {
  it('processes 10 + 10 + 5 across 3 invocations: 25 archives + 25 publishes + DLQ empty', async () => {
    // Build 25 distinct DLQ messages with stable receipt-handle / id pairs.
    interface QueuedMessage {
      readonly MessageId: string;
      readonly ReceiptHandle: string;
      readonly Body: string;
      readonly Attributes: Record<string, string>;
    }
    const queue: QueuedMessage[] = [];
    for (let i = 0; i < 25; i += 1) {
      const id = `sqs-msg-batch-${String(i).padStart(2, '0')}`;
      queue.push({
        MessageId: id,
        ReceiptHandle: `rcpt-${i}`,
        Body: buildCanonicalEventBody({ correlationId: `sub-batch:notif-${i}` }),
        Attributes: { SentTimestamp: '1715140800000' },
      });
    }

    // Programmatic ReceiveMessage: pop up to 10 from the in-memory queue
    // each invocation. Visibility-timeout simulation is unnecessary for
    // this test because each invocation completes STEP 1-4 fully before
    // returning, and the next invocation reads the remaining tail.
    sqsMock
      .on(ReceiveMessageCommand)
      .callsFake(async (cmdInput: { MaxNumberOfMessages?: number }) => {
        const max = cmdInput.MaxNumberOfMessages ?? 10;
        const taken = queue.splice(0, max);
        return { Messages: taken.length === 0 ? undefined : taken };
      });

    // DeleteMessage simulation: remove from queue is unnecessary because
    // ReceiveMessage already consumed via `splice`. We just record the
    // call so we can assert cumulative DeleteMessage count = 25.
    sqsMock.on(DeleteMessageCommand).resolves({});

    // S3 returns a unique VersionId per call so SNS payload assertions can
    // distinguish them if needed; here we just use a stable value and
    // count calls.
    s3Mock.on(PutObjectCommand).resolves({ VersionId: 'v1' });
    snsMock.on(PublishCommand).resolves({ MessageId: 'sns-msg' });
    ddbDocMock.on(GetCommand).resolves({});

    const { logger, calls: logCalls } = makeFakeLogger();
    const handler = createHandler({ logger });

    // Cycle 1: drains messages 0-9.
    const r1 = await handler(SCHEDULED_EVENT);
    expect(r1).toEqual({ processed: 10, failed: 0 });
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(10);
    expect(snsMock.commandCalls(PublishCommand)).toHaveLength(10);
    expect(sqsMock.commandCalls(DeleteMessageCommand)).toHaveLength(10);
    // 15 still queued.
    expect(queue).toHaveLength(15);

    // Cycle 2: drains messages 10-19.
    const r2 = await handler(SCHEDULED_EVENT);
    expect(r2).toEqual({ processed: 10, failed: 0 });
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(20);
    expect(snsMock.commandCalls(PublishCommand)).toHaveLength(20);
    expect(sqsMock.commandCalls(DeleteMessageCommand)).toHaveLength(20);
    expect(queue).toHaveLength(5);

    // Cycle 3: drains tail messages 20-24 (5 remaining).
    const r3 = await handler(SCHEDULED_EVENT);
    expect(r3).toEqual({ processed: 5, failed: 0 });
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(25);
    expect(snsMock.commandCalls(PublishCommand)).toHaveLength(25);
    expect(sqsMock.commandCalls(DeleteMessageCommand)).toHaveLength(25);
    // DLQ is empty.
    expect(queue).toHaveLength(0);

    // Cumulative: 25 distinct sqsMessageIds were archived (verified via
    // PutObjectCommand input bodies). Build a set of archived sqsMessageId
    // values and confirm coverage.
    const archivedIds = new Set<string>();
    for (const call of s3Mock.commandCalls(PutObjectCommand)) {
      const body = JSON.parse(String(call.args[0].input.Body)) as Record<string, unknown>;
      archivedIds.add(String(body.sqsMessageId));
    }
    expect(archivedIds.size).toBe(25);
    for (let i = 0; i < 25; i += 1) {
      expect(archivedIds.has(`sqs-msg-batch-${String(i).padStart(2, '0')}`)).toBe(true);
    }

    // Cumulative `dlq:archived-and-notified` log lines = 25. This is the
    // strongest signal that all 25 messages traversed the full STEP 1-4
    // happy path without a residue-cleanup branch.
    const notifiedLogs = logCalls.filter((c) => c.message === 'dlq:archived-and-notified');
    expect(notifiedLogs).toHaveLength(25);

    // 4th cycle: empty receive, no work.
    const r4 = await handler(SCHEDULED_EVENT);
    expect(r4).toEqual({ processed: 0, failed: 0 });
    // Counts unchanged after cycle 4.
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(25);
    expect(snsMock.commandCalls(PublishCommand)).toHaveLength(25);
    expect(sqsMock.commandCalls(DeleteMessageCommand)).toHaveLength(25);
  });
});

// ────────────────────────────────────────────────────────────────────────
// (D) 4-step ordering via cumulative SDK call sequence across multiple
//     messages in one batch (Req 7.1 / design.md lines 489-547).
//
//     `handler.test.ts` asserts the 3-call ordering for a single-message
//     batch. This case asserts the same invariant per-message inside a
//     multi-message batch: for each `sqsMessageId` the order is always
//     S3:Put → SNS:Publish → SQS:Delete (no interleaving violation).
// ────────────────────────────────────────────────────────────────────────

describe('handler integration — per-message 4-step ordering inside batch (Req 7.1)', () => {
  it('within a 5-message batch, every sqsMessageId observes Put → Publish → Delete strictly in order', async () => {
    const messages: FakeDlqMessage[] = [];
    for (let i = 0; i < 5; i += 1) {
      messages.push(
        buildDlqMessage({
          MessageId: `sqs-msg-order-${i}`,
          ReceiptHandle: `rcpt-order-${i}`,
          Body: buildCanonicalEventBody({ correlationId: `sub-order:notif-${i}` }),
        }),
      );
    }
    sqsMock.on(ReceiveMessageCommand).resolves({ Messages: messages });

    interface SequenceEntry {
      readonly step: 'S3:PutObject' | 'SNS:Publish' | 'SQS:Delete';
      readonly sqsMessageId: string;
    }
    const sequence: SequenceEntry[] = [];

    s3Mock.on(PutObjectCommand).callsFake(async (cmdInput: { Body?: unknown }) => {
      // Extract sqsMessageId from the JSON body (the handler embeds it as
      // the canonical archive identifier per design.md line 905).
      const parsed = JSON.parse(String(cmdInput.Body)) as Record<string, unknown>;
      sequence.push({ step: 'S3:PutObject', sqsMessageId: String(parsed.sqsMessageId) });
      return { VersionId: 'v1' };
    });
    snsMock.on(PublishCommand).callsFake(async (cmdInput: { Message?: string }) => {
      const parsed = JSON.parse(cmdInput.Message ?? '{}') as Record<string, unknown>;
      sequence.push({ step: 'SNS:Publish', sqsMessageId: String(parsed.sqsMessageId) });
      return { MessageId: 'sns-msg' };
    });
    sqsMock.on(DeleteMessageCommand).callsFake(async (cmdInput: { ReceiptHandle?: string }) => {
      // Recover sqsMessageId from the receipt-handle naming convention used
      // by `buildDlqMessage` above.
      const rcpt = cmdInput.ReceiptHandle ?? '';
      const idx = rcpt.replace('rcpt-order-', '');
      sequence.push({ step: 'SQS:Delete', sqsMessageId: `sqs-msg-order-${idx}` });
      return {};
    });
    ddbDocMock.on(GetCommand).resolves({});

    const handler = createHandler({ logger: makeFakeLogger().logger });
    const result = await handler(SCHEDULED_EVENT);
    expect(result).toEqual({ processed: 5, failed: 0 });

    // For every sqsMessageId, find the index of each step in `sequence`
    // and assert Put < Publish < Delete (no overlap, no out-of-order).
    for (let i = 0; i < 5; i += 1) {
      const id = `sqs-msg-order-${i}`;
      const putIdx = sequence.findIndex((e) => e.step === 'S3:PutObject' && e.sqsMessageId === id);
      const pubIdx = sequence.findIndex((e) => e.step === 'SNS:Publish' && e.sqsMessageId === id);
      const delIdx = sequence.findIndex((e) => e.step === 'SQS:Delete' && e.sqsMessageId === id);
      expect(putIdx).toBeGreaterThanOrEqual(0);
      expect(pubIdx).toBeGreaterThan(putIdx);
      expect(delIdx).toBeGreaterThan(pubIdx);
    }
    // Total 15 entries (5 messages × 3 steps each).
    expect(sequence).toHaveLength(15);
  });
});
