// Unit tests for `attempt-log.ts` — Dispatch Attempt Log reconciliation gate
// Read + upsert (`status=started` / `status=failed`).
//
// Requirements covered: 4.2, 4.4, 6.3, 6.4, 7.2, 9.4
// Boundary: lambda/dispatcher/attempt-log (task 3.3)
//
// Spec anchors:
// - design.md "Dispatcher attempt-log.ts" lines 827-870: Service Interface +
//   Implementation Notes. `getStartedRecord` は `GetItem` の
//   `ConsistentRead=true`、`recordStarted` / `recordFailure` は
//   `UpdateItem` で `ADD attemptCount :one` +
//   `SET firstReceivedAt = if_not_exists(firstReceivedAt, :now)`、TTL は
//   `expiration` 属性で個別管理。失敗→成功 / 成功→失敗 双方許容
//   (Invariants line 861)。
// - design.md "DynamoDB Dispatch Attempt Log Table" lines 958-980: スキーマ
//   (`correlationId` PK、`status` / `buildId` / `lastFailureReason` /
//   `lastAttemptAt` / `attemptCount` / `firstReceivedAt` / `expiration`)、
//   TTL は SSM `/event-router/{env}/idempotency/attempt-log-ttl-seconds`
//   (初期 1209600 秒 = 14 日)。Dispatcher は `PutItem` / `UpdateItem` /
//   `GetItem`、Notifier は `GetItem` のみ。
// - requirements.md 4.2 / 4.4: 同 dedup キーが未失効で既存ならキューに投入
//   せず、TTL 切れ後は再処理を許可。本モジュールは StartBuild の reconciliation
//   gate を提供し、CodeBuild idempotencyToken 5 分窓を超えた DDB 再配信でも
//   再起動を防止する第二層を担う。
// - requirements.md 6.3 / 6.4: ジョブランナー起動失敗時のリトライ + DLQ
//   送出に必要な `lastFailureReason` を蓄積する。
// - requirements.md 7.2: DLQ Notifier が `lastFailureReason` /
//   `lastAttemptAt` / `attemptCount` を SNS 通知に enrich できる Read 源。
// - requirements.md 9.4: バースト時に同 dedup キーへの大量重複到来を、
//   後続のジョブ起動を 1 回に抑えて吸収する。

import type {
  DynamoDBClient,
  GetItemCommand as RawGetItemCommand,
  UpdateItemCommand as RawUpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createAttemptLog } from './attempt-log.js';

// Mock the DocumentClient — `aws-sdk-client-mock` intercepts `.send()` calls
// regardless of which Command class was passed in (DocumentClient maps
// `GetCommand` → underlying `GetItemCommand`, but the mock's `commandCalls`
// matcher recognizes both surfaces). We assert against `GetCommand` /
// `UpdateCommand` since those are what production code instantiates and what
// gets passed to `.send()` at the DocumentClient layer.
const ddbDocMock = mockClient(DynamoDBDocumentClient);

const TABLE = 'event-router-dev-dispatch-attempt-log';
const CORRELATION_ID = 'sub-abc:notif-123';
const EVENT_TYPE = 'git.pullrequest.updated';
const BUILD_ID = 'pr-review-project-dev:build-uuid-1';

// 2026-05-09T00:00:00Z = 1762646400 epoch seconds.
const FIXED_DATE = new Date('2026-05-09T00:00:00Z');
const FIXED_EPOCH_SECONDS = Math.floor(FIXED_DATE.getTime() / 1000);
const DEFAULT_TTL_SECONDS = 1209600; // 14 days, design.md line 972
const EXPECTED_DEFAULT_EXPIRATION = FIXED_EPOCH_SECONDS + DEFAULT_TTL_SECONDS;

beforeEach(() => {
  ddbDocMock.reset();
  process.env.DISPATCH_ATTEMPT_LOG_TABLE_NAME = TABLE;
  delete process.env.DISPATCH_ATTEMPT_LOG_TTL_SECONDS;
  vi.useFakeTimers();
  vi.setSystemTime(FIXED_DATE);
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.DISPATCH_ATTEMPT_LOG_TABLE_NAME;
  delete process.env.DISPATCH_ATTEMPT_LOG_TTL_SECONDS;
});

// Helper: construct an AttemptLog wired to the mocked DocumentClient. Tests
// inject the mocked DocumentClient via the DI port so we don't construct a
// fresh client per test (the module-default lazy client would also work but
// would couple tests to `ddbDocMock` interception order).
function makeLog() {
  // The mock's underlying client is itself a DynamoDBDocumentClient; the
  // factory accepts any compatible client.
  return createAttemptLog({
    client: ddbDocMock as unknown as DynamoDBDocumentClient,
  });
}

describe('createAttemptLog: env var validation (Req 10.5 path conventions)', () => {
  it('throws a clear error mentioning DISPATCH_ATTEMPT_LOG_TABLE_NAME when env var is missing', () => {
    delete process.env.DISPATCH_ATTEMPT_LOG_TABLE_NAME;
    expect(() => createAttemptLog()).toThrow(/DISPATCH_ATTEMPT_LOG_TABLE_NAME/);
  });

  it('throws a clear error when DISPATCH_ATTEMPT_LOG_TABLE_NAME is empty string', () => {
    process.env.DISPATCH_ATTEMPT_LOG_TABLE_NAME = '';
    expect(() => createAttemptLog()).toThrow(/DISPATCH_ATTEMPT_LOG_TABLE_NAME/);
  });
});

describe('getStartedRecord (design line 851/865 — ConsistentRead=true, status=started gate)', () => {
  it('sends GetCommand with ConsistentRead=true and the correlationId Key', async () => {
    ddbDocMock.on(GetCommand).resolves({
      Item: { correlationId: CORRELATION_ID, status: 'started', buildId: BUILD_ID },
    });

    const log = makeLog();
    const result = await log.getStartedRecord(CORRELATION_ID);

    expect(result).toEqual({ buildId: BUILD_ID });

    // Strongly-consistent read is mandatory per design.md line 865 — any
    // EventuallyConsistent read could miss a freshly-written `status=started`
    // record from a sibling Lambda's just-completed StartBuild path.
    const calls = ddbDocMock.commandCalls(GetCommand);
    expect(calls).toHaveLength(1);
    const input = calls[0]?.args[0]?.input;
    expect(input?.TableName).toBe(TABLE);
    expect(input?.Key).toEqual({ correlationId: CORRELATION_ID });
    expect(input?.ConsistentRead).toBe(true);
  });

  it('returns null when no item exists (first-receive case)', async () => {
    ddbDocMock.on(GetCommand).resolves({}); // no Item field

    const log = makeLog();
    const result = await log.getStartedRecord(CORRELATION_ID);

    expect(result).toBeNull();
  });

  it('returns null when status="failed" (do NOT skip StartBuild on prior failure)', async () => {
    // Invariant from design.md line 861: 失敗→成功 transition must be allowed,
    // so a `status=failed` record must NOT short-circuit the reconciliation
    // gate.
    ddbDocMock.on(GetCommand).resolves({
      Item: {
        correlationId: CORRELATION_ID,
        status: 'failed',
        lastFailureReason: 'CodeBuild ThrottlingException',
        // buildId may be present from an earlier success → later failure path
        buildId: BUILD_ID,
      },
    });

    const log = makeLog();
    const result = await log.getStartedRecord(CORRELATION_ID);

    expect(result).toBeNull();
  });

  it('returns null when status="started" but buildId is missing (defensive)', async () => {
    // Defensive guard: if a partially-written record exists with status=started
    // but no buildId, we cannot perform reconciliation, so we surface as null
    // and let the caller proceed with StartBuild (CodeBuild idempotencyToken
    // remains the inner safety net within its 5-min window).
    ddbDocMock.on(GetCommand).resolves({
      Item: { correlationId: CORRELATION_ID, status: 'started' },
    });

    const log = makeLog();
    const result = await log.getStartedRecord(CORRELATION_ID);

    expect(result).toBeNull();
  });

  it('returns null when status="started" and buildId is empty string', async () => {
    ddbDocMock.on(GetCommand).resolves({
      Item: { correlationId: CORRELATION_ID, status: 'started', buildId: '' },
    });

    const log = makeLog();
    const result = await log.getStartedRecord(CORRELATION_ID);

    expect(result).toBeNull();
  });

  it('propagates SDK errors so caller can reportBatchItemFailures (design line 867)', async () => {
    const underlying = new Error('ProvisionedThroughputExceededException');
    ddbDocMock.on(GetCommand).rejects(underlying);

    const log = makeLog();
    await expect(log.getStartedRecord(CORRELATION_ID)).rejects.toBe(underlying);
  });
});

describe('recordStarted (design lines 853, 865/970 — UpdateItem upsert with status=started)', () => {
  it('sends UpdateCommand with ADD attemptCount :one + SET status="started" + buildId + eventType', async () => {
    ddbDocMock.on(UpdateCommand).resolves({});

    const log = makeLog();
    await log.recordStarted(CORRELATION_ID, EVENT_TYPE, BUILD_ID);

    const calls = ddbDocMock.commandCalls(UpdateCommand);
    expect(calls).toHaveLength(1);
    const input = calls[0]?.args[0]?.input;

    expect(input?.TableName).toBe(TABLE);
    expect(input?.Key).toEqual({ correlationId: CORRELATION_ID });

    // ADD attemptCount :one is mandated by design.md line 970 for atomic
    // monotonic increments across concurrent retries.
    expect(input?.UpdateExpression).toContain('ADD attemptCount :one');

    // status is a DDB reserved word, so the production module MUST use an
    // ExpressionAttributeNames alias for it.
    expect(input?.ExpressionAttributeNames).toMatchObject({ '#s': 'status' });
    expect(input?.UpdateExpression).toContain('#s = :started');

    expect(input?.ExpressionAttributeValues).toMatchObject({
      ':one': 1,
      ':started': 'started',
      ':bid': BUILD_ID,
      ':et': EVENT_TYPE,
    });
  });

  it('sends UpdateExpression that preserves firstReceivedAt across re-attempts via if_not_exists (structural test)', async () => {
    // Structural test: aws-sdk-client-mock does NOT execute the expression,
    // so we cannot directly observe the "first attempt sets now / re-attempt
    // keeps prior value" runtime behavior — that is enforced by AWS DDB.
    // Instead we verify that the UpdateExpression literally uses the
    // `if_not_exists(firstReceivedAt, :now)` form, which is the structural
    // guarantee required by design.md line 970 / Implementation Notes line 865.
    ddbDocMock.on(UpdateCommand).resolves({});

    const log = makeLog();
    await log.recordStarted(CORRELATION_ID, EVENT_TYPE, BUILD_ID);

    const calls = ddbDocMock.commandCalls(UpdateCommand);
    const input = calls[0]?.args[0]?.input;
    expect(input?.UpdateExpression).toContain(
      'firstReceivedAt = if_not_exists(firstReceivedAt, :now)',
    );
    expect(input?.ExpressionAttributeValues).toMatchObject({
      ':now': FIXED_DATE.toISOString(),
    });
  });

  it('sets lastAttemptAt to the current ISO8601 timestamp', async () => {
    ddbDocMock.on(UpdateCommand).resolves({});

    const log = makeLog();
    await log.recordStarted(CORRELATION_ID, EVENT_TYPE, BUILD_ID);

    const calls = ddbDocMock.commandCalls(UpdateCommand);
    const input = calls[0]?.args[0]?.input;
    expect(input?.UpdateExpression).toContain('lastAttemptAt = :now');
    expect(input?.ExpressionAttributeValues?.[':now']).toBe(FIXED_DATE.toISOString());
  });

  it('sets the expiration TTL attribute as floor(now/1000) + ttl (default 14 days)', async () => {
    ddbDocMock.on(UpdateCommand).resolves({});

    const log = makeLog();
    await log.recordStarted(CORRELATION_ID, EVENT_TYPE, BUILD_ID);

    const calls = ddbDocMock.commandCalls(UpdateCommand);
    const input = calls[0]?.args[0]?.input;
    expect(input?.UpdateExpression).toContain('expiration = :exp');
    expect(input?.ExpressionAttributeValues?.[':exp']).toBe(EXPECTED_DEFAULT_EXPIRATION);
  });

  it('honors DISPATCH_ATTEMPT_LOG_TTL_SECONDS env var when present (SSM-injected)', async () => {
    process.env.DISPATCH_ATTEMPT_LOG_TTL_SECONDS = '604800'; // 7 days
    ddbDocMock.on(UpdateCommand).resolves({});

    const log = makeLog();
    await log.recordStarted(CORRELATION_ID, EVENT_TYPE, BUILD_ID);

    const calls = ddbDocMock.commandCalls(UpdateCommand);
    const input = calls[0]?.args[0]?.input;
    expect(input?.ExpressionAttributeValues?.[':exp']).toBe(FIXED_EPOCH_SECONDS + 604800);
  });

  it('propagates SDK errors so the handler can reportBatchItemFailures', async () => {
    const underlying = new Error('ServiceUnavailable');
    ddbDocMock.on(UpdateCommand).rejects(underlying);

    const log = makeLog();
    await expect(log.recordStarted(CORRELATION_ID, EVENT_TYPE, BUILD_ID)).rejects.toBe(underlying);
  });

  it('does NOT clear lastFailureReason on success (design line 861: 失敗→成功 / 成功→失敗 双方許容)', async () => {
    // The Implementation Notes invariant (line 861) requires the Attempt Log
    // to reflect the latest attempt while preserving prior failure context
    // for debugging. We verify the structural absence of any
    // `REMOVE lastFailureReason` clause and the absence of any
    // `lastFailureReason = ...` SET clause on the success path.
    ddbDocMock.on(UpdateCommand).resolves({});

    const log = makeLog();
    await log.recordStarted(CORRELATION_ID, EVENT_TYPE, BUILD_ID);

    const calls = ddbDocMock.commandCalls(UpdateCommand);
    const input = calls[0]?.args[0]?.input;
    expect(input?.UpdateExpression).not.toContain('REMOVE');
    expect(input?.UpdateExpression).not.toContain('lastFailureReason');
  });
});

describe('recordFailure (design line 854/865/970 — UpdateItem upsert with status=failed + reason)', () => {
  const REASON = 'CodeBuild ThrottlingException after retry';

  it('sends UpdateCommand with ADD attemptCount :one + SET status="failed" + lastFailureReason + eventType', async () => {
    ddbDocMock.on(UpdateCommand).resolves({});

    const log = makeLog();
    await log.recordFailure(CORRELATION_ID, EVENT_TYPE, REASON);

    const calls = ddbDocMock.commandCalls(UpdateCommand);
    expect(calls).toHaveLength(1);
    const input = calls[0]?.args[0]?.input;

    expect(input?.TableName).toBe(TABLE);
    expect(input?.Key).toEqual({ correlationId: CORRELATION_ID });

    expect(input?.UpdateExpression).toContain('ADD attemptCount :one');
    expect(input?.ExpressionAttributeNames).toMatchObject({ '#s': 'status' });
    expect(input?.UpdateExpression).toContain('#s = :failed');
    expect(input?.UpdateExpression).toContain('lastFailureReason = :reason');

    expect(input?.ExpressionAttributeValues).toMatchObject({
      ':one': 1,
      ':failed': 'failed',
      ':reason': REASON,
      ':et': EVENT_TYPE,
    });
  });

  it('preserves firstReceivedAt via if_not_exists (re-attempt invariant on failure path)', async () => {
    ddbDocMock.on(UpdateCommand).resolves({});

    const log = makeLog();
    await log.recordFailure(CORRELATION_ID, EVENT_TYPE, REASON);

    const calls = ddbDocMock.commandCalls(UpdateCommand);
    const input = calls[0]?.args[0]?.input;
    expect(input?.UpdateExpression).toContain(
      'firstReceivedAt = if_not_exists(firstReceivedAt, :now)',
    );
    expect(input?.ExpressionAttributeValues?.[':now']).toBe(FIXED_DATE.toISOString());
  });

  it('sets the expiration TTL attribute (design line 972: SQS retention 14d 上限と整合)', async () => {
    ddbDocMock.on(UpdateCommand).resolves({});

    const log = makeLog();
    await log.recordFailure(CORRELATION_ID, EVENT_TYPE, REASON);

    const calls = ddbDocMock.commandCalls(UpdateCommand);
    const input = calls[0]?.args[0]?.input;
    expect(input?.UpdateExpression).toContain('expiration = :exp');
    expect(input?.ExpressionAttributeValues?.[':exp']).toBe(EXPECTED_DEFAULT_EXPIRATION);
  });

  it('does NOT clear buildId on failure (design line 861: 成功→失敗 path keeps prior buildId)', async () => {
    // 成功→失敗 transition must retain any prior buildId so DLQ Notifier
    // enrichment (Req 7.2) can surface "this correlation got a build but
    // later attempts failed". We assert the structural absence of any
    // `REMOVE buildId` clause and any `buildId = :something` SET on this path.
    ddbDocMock.on(UpdateCommand).resolves({});

    const log = makeLog();
    await log.recordFailure(CORRELATION_ID, EVENT_TYPE, REASON);

    const calls = ddbDocMock.commandCalls(UpdateCommand);
    const input = calls[0]?.args[0]?.input;
    expect(input?.UpdateExpression).not.toContain('REMOVE');
    expect(input?.UpdateExpression).not.toContain('buildId');
  });

  it('propagates SDK errors so the handler can reportBatchItemFailures', async () => {
    const underlying = new Error('ProvisionedThroughputExceededException');
    ddbDocMock.on(UpdateCommand).rejects(underlying);

    const log = makeLog();
    await expect(log.recordFailure(CORRELATION_ID, EVENT_TYPE, REASON)).rejects.toBe(underlying);
  });
});

describe('createAttemptLog: default lazy client construction', () => {
  it('lazily constructs a DynamoDBDocumentClient when no client is injected', () => {
    // Smoke test: without a DI client, the factory must still produce an
    // AttemptLog whose methods can be called (we don't actually exercise the
    // network — we just verify construction succeeds with the env wired).
    const log = createAttemptLog();
    expect(log).toBeDefined();
    expect(typeof log.getStartedRecord).toBe('function');
    expect(typeof log.recordStarted).toBe('function');
    expect(typeof log.recordFailure).toBe('function');
  });
});

// Re-export the raw command type imports so unused-import linting doesn't
// strip them from the diff. They document the underlying low-level commands
// that DocumentClient's GetCommand / UpdateCommand wrap (design line 865:
// "AWS SDK v3 `DynamoDBDocumentClient` を再利用").
type _UnusedRawCommands = RawGetItemCommand | RawUpdateItemCommand | DynamoDBClient;
