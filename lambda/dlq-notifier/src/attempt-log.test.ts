// Unit tests for `dlq-notifier/attempt-log.ts` — Read-only Dispatch Attempt
// Log GetItem wrapper for SNS notification enrichment.
//
// Requirements covered: 7.1, 7.2
// Boundary: lambda/dlq-notifier/attempt-log (task 4.3)
//
// Spec anchors:
// - design.md "Components and Interfaces" line 632:
//   `dlq-notifier/attempt-log.ts` は Notifier 内部 / Dispatch Attempt Log の
//   Read のみ(`correlationId` で GetItem)/ Req 7.2.
// - design.md "DLQ Notifier Lambda" lines 869-925: 各メッセージから
//   `correlationId` を抽出し、**Dispatch Attempt Log を GetItem で参照**して
//   `lastFailureReason` / `lastAttemptAt` / `attemptCount` を取得し SNS
//   message + S3 archive object の両方に enrich する(line 879)。
//   Notifier IAM は Attempt Log Table に対して `GetItem` のみ
//   (line 892 + line 968)。
// - design.md "DynamoDB Dispatch Attempt Log Table" lines 958-980:
//   PK = `correlationId`、属性 = `eventType` / `status` / `buildId` /
//   `lastFailureReason` / `lastAttemptAt` / `attemptCount` / `firstReceivedAt`
//   / `expiration`。
// - requirements.md 7.1: 任意のメッセージが DLQ に送出されたとき、失敗
//   通知トピックにイベントを発火する。Read-only enrich は SNS message に
//   `lastFailureReason` / `lastAttemptAt` / `attemptCount` を含めるための
//   情報源を提供する。
// - requirements.md 7.2: DLQ 各メッセージから eventType / リソース ID /
//   CORRELATION_ID / 最終失敗理由 / 最終試行時刻を取得可能にする。
//
// CRITICAL DESIGN INVARIANT (write surface absent):
// Notifier IAM は `dynamodb:GetItem` のみ付与される(design line 892)。
// このモジュールは「IAM 拒否」の上位に **export 表面で write 関数を提供
// しない** という第二層の構造ガードを置く。`recordStarted` /
// `recordFailure` / `UpdateCommand` / `PutCommand` のいずれも export せず、
// テスト 1 は実行時 export keys を assert、テスト 2 は source-text level で
// `UpdateCommand` / `PutCommand` の文字列が現れないことを assert する。

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import * as attemptLogModule from './attempt-log.js';
import { createAttemptLogReader } from './attempt-log.js';

const ddbDocMock = mockClient(DynamoDBDocumentClient);

const TABLE = 'event-router-dev-dispatch-attempt-log';
const CORRELATION_ID = 'sub-abc:notif-123';
const EVENT_TYPE = 'git.pullrequest.updated';
const BUILD_ID = 'pr-review-project-dev:build-uuid-1';

beforeEach(() => {
  ddbDocMock.reset();
  process.env.DISPATCH_ATTEMPT_LOG_TABLE_NAME = TABLE;
});

afterEach(() => {
  delete process.env.DISPATCH_ATTEMPT_LOG_TABLE_NAME;
});

function makeReader() {
  return createAttemptLogReader({
    client: ddbDocMock as unknown as DynamoDBDocumentClient,
  });
}

describe('attempt-log module: public surface lock (Req 7.2 — IAM GetItem only)', () => {
  it('exports ONLY createAttemptLogReader as a runtime value (no write helpers)', () => {
    // Types are erased at runtime, so the only inspectable surface is the
    // set of runtime-export keys. The Notifier role has dynamodb:GetItem only
    // (design line 892); exporting any write helper would create a code path
    // that IAM would reject at runtime — the structural guard is to refuse
    // to even compile such a path.
    const runtimeKeys = Object.keys(attemptLogModule).filter(
      (k) => typeof (attemptLogModule as Record<string, unknown>)[k] !== 'undefined',
    );

    // Allowed runtime exports.
    expect(runtimeKeys).toContain('createAttemptLogReader');

    // Forbidden runtime exports (write helpers + raw DDB write commands).
    const forbidden = [
      'recordStarted',
      'recordFailure',
      'update',
      'put',
      'Update',
      'Put',
      'UpdateCommand',
      'PutCommand',
      'createAttemptLog', // dispatcher's write-capable factory must not leak here
    ];
    for (const name of forbidden) {
      expect(runtimeKeys).not.toContain(name);
    }
  });

  it('source file does not import or reference UpdateCommand / PutCommand', () => {
    // Defense in depth: even if a future refactor exports a write helper
    // under a different name, importing UpdateCommand / PutCommand from
    // `@aws-sdk/lib-dynamodb` is the only realistic way to send a write to
    // the table. A grep on the source rules out the entire write path
    // structurally.
    const here = fileURLToPath(new URL('./attempt-log.ts', import.meta.url));
    const src = readFileSync(here, 'utf-8');

    expect(src.includes('UpdateCommand')).toBe(false);
    expect(src.includes('PutCommand')).toBe(false);
  });
});

describe('createAttemptLogReader: env var validation', () => {
  it('throws a clear error mentioning DISPATCH_ATTEMPT_LOG_TABLE_NAME when env var is missing', () => {
    delete process.env.DISPATCH_ATTEMPT_LOG_TABLE_NAME;
    expect(() => createAttemptLogReader()).toThrow(/DISPATCH_ATTEMPT_LOG_TABLE_NAME/);
  });

  it('throws a clear error when DISPATCH_ATTEMPT_LOG_TABLE_NAME is empty string', () => {
    process.env.DISPATCH_ATTEMPT_LOG_TABLE_NAME = '';
    expect(() => createAttemptLogReader()).toThrow(/DISPATCH_ATTEMPT_LOG_TABLE_NAME/);
  });
});

describe('readByCorrelationId (design lines 632, 879 — Read-only GetItem enrich)', () => {
  it('sends GetCommand with Key={correlationId} and the configured table name', async () => {
    ddbDocMock.on(GetCommand).resolves({
      Item: {
        correlationId: CORRELATION_ID,
        eventType: EVENT_TYPE,
        status: 'failed',
        lastFailureReason: 'CodeBuild ThrottlingException',
        lastAttemptAt: '2026-05-09T15:30:00Z',
        attemptCount: 3,
        firstReceivedAt: '2026-05-09T15:00:00Z',
        buildId: BUILD_ID,
      },
    });

    const reader = makeReader();
    const result = await reader.readByCorrelationId(CORRELATION_ID);

    const calls = ddbDocMock.commandCalls(GetCommand);
    expect(calls).toHaveLength(1);
    const input = calls[0]?.args[0]?.input;
    expect(input?.TableName).toBe(TABLE);
    expect(input?.Key).toEqual({ correlationId: CORRELATION_ID });

    expect(result).toEqual({
      correlationId: CORRELATION_ID,
      eventType: EVENT_TYPE,
      status: 'failed',
      lastFailureReason: 'CodeBuild ThrottlingException',
      lastAttemptAt: '2026-05-09T15:30:00Z',
      attemptCount: 3,
      firstReceivedAt: '2026-05-09T15:00:00Z',
      buildId: BUILD_ID,
    });
  });

  it('returns null when no item exists (Attempt Log entry missing → caller falls back to "unknown")', async () => {
    // Design line 881: Attempt Log にエントリが無い場合は
    // `lastFailureReason: "unknown"` で Publish + archive。null 返却は
    // 呼び出し側がその fallback を選択するための信号。
    ddbDocMock.on(GetCommand).resolves({});

    const reader = makeReader();
    const result = await reader.readByCorrelationId(CORRELATION_ID);

    expect(result).toBeNull();
  });

  it('omits malformed fields (defensive: returns object with only well-typed fields present)', async () => {
    // A row written by an older Lambda version (or a partial write) might
    // have missing or wrong-typed attributes. The reader must NOT crash
    // on such legacy rows — it should return whatever it can parse so the
    // caller can still publish a partial enriched notification.
    ddbDocMock.on(GetCommand).resolves({
      Item: {
        correlationId: CORRELATION_ID,
        // status is missing
        // eventType has wrong type — number instead of string
        eventType: 12345,
        // lastFailureReason is present but empty string — keep as-is
        lastFailureReason: '',
        // attemptCount has wrong type — string instead of number
        attemptCount: 'not-a-number',
        // lastAttemptAt absent
      },
    });

    const reader = makeReader();
    const result = await reader.readByCorrelationId(CORRELATION_ID);

    expect(result).not.toBeNull();
    expect(result?.correlationId).toBe(CORRELATION_ID);
    // Wrong-typed fields are dropped, not coerced.
    expect(result?.eventType).toBeUndefined();
    expect(result?.attemptCount).toBeUndefined();
    expect(result?.status).toBeUndefined();
    expect(result?.lastAttemptAt).toBeUndefined();
    // Empty string stays — the reader's job is data-shape filtering, not
    // semantic validation; '' is still a well-typed string value.
    expect(result?.lastFailureReason).toBe('');
  });

  it('does not pass ConsistentRead (Notifier enrich is read-only and tolerates eventual consistency)', async () => {
    // Unlike the dispatcher reconciliation gate (which requires
    // ConsistentRead=true for exactly-once StartBuild), the Notifier just
    // enriches a notification and does NOT make idempotency decisions
    // off the read result, so eventually-consistent is acceptable here.
    ddbDocMock.on(GetCommand).resolves({
      Item: { correlationId: CORRELATION_ID, status: 'failed', attemptCount: 1 },
    });

    const reader = makeReader();
    await reader.readByCorrelationId(CORRELATION_ID);

    const calls = ddbDocMock.commandCalls(GetCommand);
    const input = calls[0]?.args[0]?.input;
    // Either undefined or false is acceptable — both mean eventual consistency.
    expect(input?.ConsistentRead).not.toBe(true);
  });

  it('propagates SDK errors (caller can choose retry semantics)', async () => {
    const underlying = new Error('ProvisionedThroughputExceededException');
    ddbDocMock.on(GetCommand).rejects(underlying);

    const reader = makeReader();
    await expect(reader.readByCorrelationId(CORRELATION_ID)).rejects.toBe(underlying);
  });
});
