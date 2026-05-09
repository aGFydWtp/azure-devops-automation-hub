// Unit tests for `replay-archive.ts` — S3 archive 起点の DLQ replay CLI.
//
// Requirements covered: 7.4
// Boundary: scripts/replay-archive (task 6.1)
//
// Spec anchors:
// - requirements.md Requirement 7 / AC 7.4: 「DLQ メッセージを運用者の操作で
//   再投入する手段を提供する(具体的手段は design で確定)」。本 CLI は
//   S3 Archive Bucket(Object Lock COMPLIANCE)から DLQ メッセージ JSON を
//   取得し、`body` フィールドのみを Main Queue に `SendMessage` で再投入する
//   公式運用ツール。S3 オブジェクトは削除しない(再送後も調査記録として保持)。
// - design.md line 269 (`scripts/replay-archive.ts` row in File Structure Plan):
//   "S3 Archive Bucket からメッセージを取得して Main Queue に再送する補助 CLI
//   (運用者が明示実行)。S3 オブジェクトは Object Lock 下で削除されないため、
//   再送後も調査記録として保持される"。
// - design.md line 540: archive object schema は
//   `{ sqsMessageId, receiptHandle, body, attributes, messageAttributes,
//   archivedAt, lastFailureReason, attemptCount, lastAttemptAt }`。replay は
//   この構造から `body` のみを取り出して Main Queue へ再送する。
// - design.md line 546: 「運用者が S3 Archive Bucket からメッセージ JSON を
//   取得 → body を Main Queue に再送。S3 オブジェクトは Object Lock COMPLIANCE
//   で削除されないため、再送後も調査記録として保持される(notifier idempotency
//   記録は TTL 14 日で自然失効、再送時は新 receiveCount=1 で処理再開)」。
// - design.md lines 869-925 (DLQ Notifier Lambda) / line 905: archive object
//   key shape は `s3://event-router-{env}-dlq-archive/yyyy/MM/dd/{sqsMessageId}.json`。
//   本 CLI はこのパスを `--date YYYY-MM-DD <sqsMessageId>` 引数から再構築する。
// - design.md line 917: 「DLQ から削除されたメッセージは S3 Archive Bucket
//   (Object Lock COMPLIANCE)に保存されているため、operator は S3 から body を
//   取り出して `replay-archive.ts` で Main Queue に再送可能」。
//
// Observable (task 6.1):
//   mock の `GetObjectCommand` 結果から body を抽出し、`SendMessageCommand`
//   に元 body と元 message attribute(`throttleAttempt` などを **引き継がない**)
//   で投入されることを assert。

import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { replayArchive } from './replay-archive.js';

const s3Mock = mockClient(S3Client);
const sqsMock = mockClient(SQSClient);

const BUCKET = 'event-router-dev-dlq-archive';
const QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/123456789012/event-router-dev-main';
const SQS_MESSAGE_ID = 'msg-abc-123';
const DATE = '2026-05-09';
const EXPECTED_KEY = `2026/05/09/${SQS_MESSAGE_ID}.json`;
// Original CanonicalEvent body that was enqueued into the Main Queue and
// later DLQ'd. The replay CLI must re-enqueue this verbatim.
const ORIGINAL_BODY_JSON = JSON.stringify({
  eventType: 'git.pullrequest.created',
  correlationId: 'corr-xyz',
  resource: { id: 'pr-1' },
});

interface ArchiveObjectShape {
  readonly sqsMessageId: string;
  readonly body: string;
  readonly attributes?: Record<string, string>;
  readonly messageAttributes?: Record<string, unknown>;
  readonly receiptHandle?: string;
}

function makeArchiveObject(overrides?: Partial<ArchiveObjectShape>): string {
  const base: ArchiveObjectShape = {
    sqsMessageId: SQS_MESSAGE_ID,
    body: ORIGINAL_BODY_JSON,
    attributes: { ApproximateReceiveCount: '11' },
    messageAttributes: {
      throttleAttempt: { DataType: 'Number', StringValue: '5' },
      'x-correlation-id': { DataType: 'String', StringValue: 'corr-xyz' },
    },
    receiptHandle: 'rh-original',
    ...overrides,
  };
  return JSON.stringify(base);
}

/**
 * Build a mock GetObjectCommand response Body that mimics the AWS SDK v3
 * shape: a Readable stream with a `transformToString` helper. The CLI uses
 * `transformToString` to materialize the archive JSON.
 */
function makeBody(content: string): Readable & { transformToString: () => Promise<string> } {
  const stream = Readable.from([Buffer.from(content, 'utf8')]) as Readable & {
    transformToString: () => Promise<string>;
  };
  stream.transformToString = async () => content;
  return stream;
}

function setRequiredEnv(): void {
  process.env.DLQ_ARCHIVE_BUCKET_NAME = BUCKET;
  process.env.MAIN_QUEUE_URL = QUEUE_URL;
}

function clearRequiredEnv(): void {
  delete process.env.DLQ_ARCHIVE_BUCKET_NAME;
  delete process.env.MAIN_QUEUE_URL;
}

describe('replay-archive (Requirement 7.4 — design lines 269, 540, 546, 869-925, 917)', () => {
  beforeEach(() => {
    s3Mock.reset();
    sqsMock.reset();
    setRequiredEnv();
  });
  afterEach(() => {
    clearRequiredEnv();
  });

  // ── Happy path: GetObject → SendMessage with original body, no MessageAttributes ──
  it('extracts body from archived object and re-enqueues via SendMessageCommand with original body only', async () => {
    s3Mock.on(GetObjectCommand).resolves({ Body: makeBody(makeArchiveObject()) });
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'new-sqs-msg-1' });

    const result = await replayArchive({
      sqsMessageId: SQS_MESSAGE_ID,
      date: DATE,
    });

    // GetObjectCommand was called against the correct bucket + key.
    const getCalls = s3Mock.commandCalls(GetObjectCommand);
    expect(getCalls).toHaveLength(1);
    expect(getCalls[0]?.args[0].input.Bucket).toBe(BUCKET);
    expect(getCalls[0]?.args[0].input.Key).toBe(EXPECTED_KEY);

    // SendMessageCommand was issued exactly once with the original body.
    const sendCalls = sqsMock.commandCalls(SendMessageCommand);
    expect(sendCalls).toHaveLength(1);
    const sendInput = sendCalls[0]?.args[0].input;
    expect(sendInput?.QueueUrl).toBe(QUEUE_URL);
    expect(sendInput?.MessageBody).toBe(ORIGINAL_BODY_JSON);
    // Observable: original message attributes (incl. throttleAttempt) MUST NOT be carried forward.
    expect(sendInput?.MessageAttributes).toBeUndefined();

    // Result shape — wired through.
    expect(result.s3Key).toBe(EXPECTED_KEY);
    expect(result.newSqsMessageId).toBe('new-sqs-msg-1');
    expect(result.bodySnippet.length).toBeGreaterThan(0);
  });

  // ── Observable: throttleAttempt is NOT propagated to the new SendMessage ──
  it('does NOT propagate throttleAttempt (or any other message attribute) into the re-enqueued SendMessageCommand', async () => {
    // Archive object explicitly carries throttleAttempt=5 (Dispatcher would have
    // re-throttled it 5 times before DLQ). Replay must reset this to a fresh send.
    s3Mock.on(GetObjectCommand).resolves({
      Body: makeBody(
        makeArchiveObject({
          messageAttributes: {
            throttleAttempt: { DataType: 'Number', StringValue: '5' },
            other: { DataType: 'String', StringValue: 'value' },
          },
        }),
      ),
    });
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'new-sqs-msg-2' });

    await replayArchive({ sqsMessageId: SQS_MESSAGE_ID, date: DATE });

    const sendInput = sqsMock.commandCalls(SendMessageCommand)[0]?.args[0].input;
    // The strongest assertion: no MessageAttributes object at all.
    expect(sendInput?.MessageAttributes).toBeUndefined();
    // Defense-in-depth: even if a future implementation passes an empty
    // MessageAttributes object, throttleAttempt key MUST NOT be present.
    if (sendInput?.MessageAttributes) {
      expect(Object.keys(sendInput.MessageAttributes)).not.toContain('throttleAttempt');
    }
  });

  // ── Date parsing: YYYY-MM-DD → yyyy/MM/dd S3 key path ──
  it('converts --date YYYY-MM-DD into the yyyy/MM/dd/{sqsMessageId}.json S3 key path', async () => {
    s3Mock.on(GetObjectCommand).resolves({ Body: makeBody(makeArchiveObject()) });
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'mid' });

    await replayArchive({ sqsMessageId: 'abc-123', date: '2026-05-09' });

    const key = s3Mock.commandCalls(GetObjectCommand)[0]?.args[0].input.Key;
    expect(key).toBe('2026/05/09/abc-123.json');
  });

  // ── Invalid date format errors clearly (no zero-pad) ──
  it('throws a clear error when --date is not strict YYYY-MM-DD format', async () => {
    await expect(replayArchive({ sqsMessageId: SQS_MESSAGE_ID, date: '2026-5-9' })).rejects.toThrow(
      /YYYY-MM-DD/,
    );

    await expect(
      replayArchive({ sqsMessageId: SQS_MESSAGE_ID, date: 'not-a-date' }),
    ).rejects.toThrow(/YYYY-MM-DD/);

    // Neither S3 nor SQS should have been touched.
    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0);
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  // ── Missing bucket env + no override → clear error ──
  it('throws a clear error when DLQ_ARCHIVE_BUCKET_NAME is not set and --bucket is not provided', async () => {
    delete process.env.DLQ_ARCHIVE_BUCKET_NAME;

    await expect(replayArchive({ sqsMessageId: SQS_MESSAGE_ID, date: DATE })).rejects.toThrow(
      /DLQ_ARCHIVE_BUCKET_NAME/,
    );
  });

  // ── Missing queue URL env + no override → clear error ──
  it('throws a clear error when MAIN_QUEUE_URL is not set and --queue-url is not provided', async () => {
    delete process.env.MAIN_QUEUE_URL;

    await expect(replayArchive({ sqsMessageId: SQS_MESSAGE_ID, date: DATE })).rejects.toThrow(
      /MAIN_QUEUE_URL/,
    );
  });

  // ── Dry run: GetObject is called, SendMessage is NOT called ──
  it('dry-run mode reads from S3 but does NOT send to SQS, and reports newSqsMessageId=undefined', async () => {
    s3Mock.on(GetObjectCommand).resolves({ Body: makeBody(makeArchiveObject()) });

    const result = await replayArchive({
      sqsMessageId: SQS_MESSAGE_ID,
      date: DATE,
      dryRun: true,
    });

    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(1);
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
    expect(result.newSqsMessageId).toBeUndefined();
    expect(result.s3Key).toBe(EXPECTED_KEY);
  });

  // ── S3 NoSuchKey propagates with the resolved key in the error message ──
  it('propagates S3 errors when the archive object is missing, with the key in the message', async () => {
    const noSuchKey = Object.assign(new Error('The specified key does not exist.'), {
      name: 'NoSuchKey',
    });
    s3Mock.on(GetObjectCommand).rejects(noSuchKey);

    await expect(replayArchive({ sqsMessageId: SQS_MESSAGE_ID, date: DATE })).rejects.toThrow(
      new RegExp(EXPECTED_KEY.replace(/\//g, '\\/')),
    );

    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  // ── Body extraction: the nested `body` is sent, NOT the entire archive JSON ──
  it("sends the archive object's nested `body` field — NOT the whole archive JSON", async () => {
    const archive = makeArchiveObject();
    s3Mock.on(GetObjectCommand).resolves({ Body: makeBody(archive) });
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'mid' });

    await replayArchive({ sqsMessageId: SQS_MESSAGE_ID, date: DATE });

    const messageBody = sqsMock.commandCalls(SendMessageCommand)[0]?.args[0].input.MessageBody;
    expect(messageBody).toBe(ORIGINAL_BODY_JSON);
    // The full archive JSON contains additional top-level keys (sqsMessageId,
    // attributes, messageAttributes, receiptHandle); the body must not be
    // the whole archive.
    expect(messageBody).not.toBe(archive);
    expect(messageBody).not.toContain('"receiptHandle"');
  });

  // ── --bucket flag overrides env ──
  it('uses --bucket override over DLQ_ARCHIVE_BUCKET_NAME env when both are present', async () => {
    s3Mock.on(GetObjectCommand).resolves({ Body: makeBody(makeArchiveObject()) });
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'mid' });

    await replayArchive({
      sqsMessageId: SQS_MESSAGE_ID,
      date: DATE,
      bucket: 'override-bucket',
    });

    expect(s3Mock.commandCalls(GetObjectCommand)[0]?.args[0].input.Bucket).toBe('override-bucket');
  });

  // ── --queue-url flag overrides env ──
  it('uses --queue-url override over MAIN_QUEUE_URL env when both are present', async () => {
    s3Mock.on(GetObjectCommand).resolves({ Body: makeBody(makeArchiveObject()) });
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'mid' });

    const overrideQueue = 'https://sqs.us-east-1.amazonaws.com/123456789012/override-queue';
    await replayArchive({
      sqsMessageId: SQS_MESSAGE_ID,
      date: DATE,
      queueUrl: overrideQueue,
    });

    expect(sqsMock.commandCalls(SendMessageCommand)[0]?.args[0].input.QueueUrl).toBe(overrideQueue);
  });

  // ── Defense in depth: source file MUST NOT reference DeleteObjectCommand ─
  it('source file does not import or reference DeleteObjectCommand (S3 Object Lock COMPLIANCE invariant)', () => {
    const sourcePath = fileURLToPath(new URL('./replay-archive.ts', import.meta.url));
    const source = readFileSync(sourcePath, 'utf8');
    expect(source).not.toMatch(/DeleteObjectCommand/);
  });

  // ── DI seam: an injected S3Client / SQSClient is used end-to-end ────────
  it('uses injected S3Client and SQSClient when provided (DI seam for tests)', async () => {
    const localS3 = new S3Client({ region: 'us-east-1' });
    const localSqs = new SQSClient({ region: 'us-east-1' });
    const localS3Mock = mockClient(localS3);
    const localSqsMock = mockClient(localSqs);

    localS3Mock.on(GetObjectCommand).resolves({ Body: makeBody(makeArchiveObject()) });
    localSqsMock.on(SendMessageCommand).resolves({ MessageId: 'inj-1' });

    const result = await replayArchive(
      { sqsMessageId: SQS_MESSAGE_ID, date: DATE },
      { s3Client: localS3, sqsClient: localSqs },
    );

    expect(result.newSqsMessageId).toBe('inj-1');
    expect(localS3Mock.commandCalls(GetObjectCommand)).toHaveLength(1);
    expect(localSqsMock.commandCalls(SendMessageCommand)).toHaveLength(1);
    // The default singletons must NOT have been used.
    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0);
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  // ── Malformed archive (missing `body` field) → clear error ──────────────
  it('throws when the archive object lacks a `body` string field', async () => {
    s3Mock.on(GetObjectCommand).resolves({
      // @ts-expect-error — intentionally building a malformed archive
      Body: makeBody(JSON.stringify({ sqsMessageId: SQS_MESSAGE_ID })),
    });

    await expect(replayArchive({ sqsMessageId: SQS_MESSAGE_ID, date: DATE })).rejects.toThrow(
      /body/,
    );

    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  // ── Empty S3 Body → clear error ─────────────────────────────────────────
  it('throws when GetObject returns no Body', async () => {
    s3Mock.on(GetObjectCommand).resolves({ Body: undefined });

    await expect(replayArchive({ sqsMessageId: SQS_MESSAGE_ID, date: DATE })).rejects.toThrow(
      /Body/,
    );
  });
});
