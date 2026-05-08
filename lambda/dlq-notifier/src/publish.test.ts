// Unit tests for `dlq-notifier/publish.ts` — SNS Failure Topic Publish
// wrapper with strict allow-list of fields in the message body.
//
// Requirements covered: 7.1, 7.2
// Boundary: lambda/dlq-notifier/publish (task 4.3)
//
// Spec anchors:
// - design.md "Components and Interfaces" line 633:
//   `dlq-notifier/publish.ts` は SNS `PublishCommand` ラッパー(enriched
//   failure event)/ Req 7.1, 7.2.
// - design.md "DLQ Notifier Lambda" lines 869-925, 特に line 880:
//   "DLQ メッセージ本体(payload)や シークレットを SNS message に含めない。
//    最低限の `eventType` / `correlationId` / `sqsMessageId` /
//    `firstReceivedAt` / `enqueuedAt` / `lastFailureReason` /
//    `lastAttemptAt` / `attemptCount` / `archiveS3Url` /
//    `archiveS3VersionId` のみ"。
// - design.md line 904 (Published events): JSON 構造、上記 + `unparseable?:
//   boolean` を含める。
// - requirements.md 7.1: 任意のメッセージが DLQ に送出されたとき、失敗
//   通知トピックにイベントを発火する。
// - requirements.md 7.2: DLQ 各メッセージから eventType / リソース ID /
//   CORRELATION_ID / 最終失敗理由 / 最終試行時刻を取得可能にする。
//
// CRITICAL DESIGN INVARIANT (no payload leak):
// SNS message body は payload 本体・PAT・シークレットを含まない。
// 実装は **明示的なフィールドコピー(オブジェクトリテラル)** を採用し、
// `...input` のスプレッドを使わないことで構造的に enforce する。
// テスト 1-2 は実行時にもキー allow-list を検証する第二層の guard。

import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createSnsPublisher, type PublishMessageInput } from './publish.js';

const snsMock = mockClient(SNSClient);

const TOPIC_ARN = 'arn:aws:sns:us-east-1:123456789012:event-router-dev-failure-topic';
const SQS_MESSAGE_ID = 'sqs-msg-id-abcd-1234';
const CORRELATION_ID = 'sub-abc:notif-123';
const EVENT_TYPE = 'git.pullrequest.updated';
const ENQUEUED_AT = '2026-05-09T15:00:00Z';
const FIRST_RECEIVED_AT = '2026-05-09T15:00:01Z';
const LAST_FAILURE_REASON = 'CodeBuild ThrottlingException';
const LAST_ATTEMPT_AT = '2026-05-09T15:30:00Z';
const ATTEMPT_COUNT = 3;
const ARCHIVE_S3_URL = 's3://event-router-dev-dlq-archive/2026/05/09/sqs-msg-id-abcd-1234.json';
const ARCHIVE_S3_VERSION_ID = 'archive-version-id-xyz';
const SNS_MESSAGE_ID = 'sns-message-id-1';

const ALLOWED_BODY_KEYS = [
  'eventType',
  'correlationId',
  'sqsMessageId',
  'enqueuedAt',
  'firstReceivedAt',
  'lastFailureReason',
  'lastAttemptAt',
  'attemptCount',
  'archiveS3Url',
  'archiveS3VersionId',
  'unparseable',
] as const;

function baseInput(): PublishMessageInput {
  return {
    eventType: EVENT_TYPE,
    correlationId: CORRELATION_ID,
    sqsMessageId: SQS_MESSAGE_ID,
    enqueuedAt: ENQUEUED_AT,
    firstReceivedAt: FIRST_RECEIVED_AT,
    lastFailureReason: LAST_FAILURE_REASON,
    lastAttemptAt: LAST_ATTEMPT_AT,
    attemptCount: ATTEMPT_COUNT,
    archiveS3Url: ARCHIVE_S3_URL,
    archiveS3VersionId: ARCHIVE_S3_VERSION_ID,
  };
}

function makePublisher() {
  return createSnsPublisher({ client: snsMock as unknown as SNSClient });
}

beforeEach(() => {
  snsMock.reset();
  process.env.FAILURE_TOPIC_ARN = TOPIC_ARN;
});

afterEach(() => {
  delete process.env.FAILURE_TOPIC_ARN;
});

describe('createSnsPublisher: env var validation', () => {
  it('throws a clear error mentioning FAILURE_TOPIC_ARN when env var is missing', () => {
    delete process.env.FAILURE_TOPIC_ARN;
    expect(() => createSnsPublisher()).toThrow(/FAILURE_TOPIC_ARN/);
  });

  it('throws a clear error when FAILURE_TOPIC_ARN is empty string', () => {
    process.env.FAILURE_TOPIC_ARN = '';
    expect(() => createSnsPublisher()).toThrow(/FAILURE_TOPIC_ARN/);
  });
});

describe('publish: body-shape allow-list (design line 880, 904 — no payload / no secrets)', () => {
  it('body keys are a subset of the design-pinned allow-list', async () => {
    snsMock.on(PublishCommand).resolves({ MessageId: SNS_MESSAGE_ID });

    const publisher = makePublisher();
    await publisher.publish(baseInput());

    const calls = snsMock.commandCalls(PublishCommand);
    expect(calls).toHaveLength(1);
    const input = calls[0]?.args[0]?.input;
    expect(input?.Message).toBeDefined();
    const body = JSON.parse(input?.Message ?? '{}') as Record<string, unknown>;

    for (const key of Object.keys(body)) {
      expect(ALLOWED_BODY_KEYS as readonly string[]).toContain(key);
    }
  });

  it('body explicitly excludes payload / secrets even when present on the input object', async () => {
    snsMock.on(PublishCommand).resolves({ MessageId: SNS_MESSAGE_ID });

    // Force-cast: TypeScript will rightly reject these extra fields at
    // compile time. The runtime cast lets us prove that the implementation
    // uses *explicit field selection* rather than a spread, so accidental
    // future extra fields on the input cannot leak into the SNS body.
    const polluted = {
      ...baseInput(),
      payload: { secret: 'PAT-token-DO-NOT-LEAK', body: { huge: 'object' } },
      authorization: 'Bearer should-never-leak',
      pat: 'azure-devops-PAT',
    } as unknown as PublishMessageInput;

    const publisher = makePublisher();
    await publisher.publish(polluted);

    const calls = snsMock.commandCalls(PublishCommand);
    const body = JSON.parse(calls[0]?.args[0]?.input?.Message ?? '{}') as Record<string, unknown>;

    expect(body.payload).toBeUndefined();
    expect(body.authorization).toBeUndefined();
    expect(body.pat).toBeUndefined();

    // Sanity: the legitimate fields still came through.
    expect(body.eventType).toBe(EVENT_TYPE);
    expect(body.correlationId).toBe(CORRELATION_ID);
  });

  it('body includes archiveS3Url and archiveS3VersionId (Observable from task brief)', async () => {
    snsMock.on(PublishCommand).resolves({ MessageId: SNS_MESSAGE_ID });

    const publisher = makePublisher();
    await publisher.publish(baseInput());

    const calls = snsMock.commandCalls(PublishCommand);
    const body = JSON.parse(calls[0]?.args[0]?.input?.Message ?? '{}') as Record<string, unknown>;

    expect(body.archiveS3Url).toBe(ARCHIVE_S3_URL);
    expect(body.archiveS3VersionId).toBe(ARCHIVE_S3_VERSION_ID);
  });

  it('preserves unparseable=true as a boolean (design line 904 + Implementation Note line 922)', async () => {
    snsMock.on(PublishCommand).resolves({ MessageId: SNS_MESSAGE_ID });

    const publisher = makePublisher();
    await publisher.publish({ ...baseInput(), unparseable: true });

    const calls = snsMock.commandCalls(PublishCommand);
    const body = JSON.parse(calls[0]?.args[0]?.input?.Message ?? '{}') as Record<string, unknown>;

    expect(body.unparseable).toBe(true);
    expect(typeof body.unparseable).toBe('boolean');
  });

  it('omits unparseable when input does not set it (no false-positive flag)', async () => {
    snsMock.on(PublishCommand).resolves({ MessageId: SNS_MESSAGE_ID });

    const publisher = makePublisher();
    await publisher.publish(baseInput()); // no `unparseable` field

    const calls = snsMock.commandCalls(PublishCommand);
    const body = JSON.parse(calls[0]?.args[0]?.input?.Message ?? '{}') as Record<string, unknown>;

    expect(body.unparseable).toBeUndefined();
  });
});

describe('publish: SNS PublishCommand metadata', () => {
  it('uses TopicArn from FAILURE_TOPIC_ARN env var', async () => {
    snsMock.on(PublishCommand).resolves({ MessageId: SNS_MESSAGE_ID });

    const publisher = makePublisher();
    await publisher.publish(baseInput());

    const calls = snsMock.commandCalls(PublishCommand);
    expect(calls[0]?.args[0]?.input?.TopicArn).toBe(TOPIC_ARN);
  });

  it('sets MessageAttributes for eventType and correlationId (SNS filter policy support)', async () => {
    snsMock.on(PublishCommand).resolves({ MessageId: SNS_MESSAGE_ID });

    const publisher = makePublisher();
    await publisher.publish(baseInput());

    const calls = snsMock.commandCalls(PublishCommand);
    const attrs = calls[0]?.args[0]?.input?.MessageAttributes;
    expect(attrs).toBeDefined();
    expect(attrs?.eventType?.DataType).toBe('String');
    expect(attrs?.eventType?.StringValue).toBe(EVENT_TYPE);
    expect(attrs?.correlationId?.DataType).toBe('String');
    expect(attrs?.correlationId?.StringValue).toBe(CORRELATION_ID);
  });
});

describe('publish: response handling', () => {
  it('returns the MessageId from the SNS response', async () => {
    snsMock.on(PublishCommand).resolves({ MessageId: SNS_MESSAGE_ID });

    const publisher = makePublisher();
    const result = await publisher.publish(baseInput());

    expect(result).toEqual({ messageId: SNS_MESSAGE_ID });
  });

  it('throws when SNS returns no MessageId (deployment / SDK contract violation)', async () => {
    snsMock.on(PublishCommand).resolves({}); // no MessageId

    const publisher = makePublisher();
    await expect(publisher.publish(baseInput())).rejects.toThrow(/MessageId/);
  });

  it('propagates SDK errors so caller can throw via Powertools (next-cycle retry)', async () => {
    const underlying = new Error('Throttling: Rate exceeded');
    snsMock.on(PublishCommand).rejects(underlying);

    const publisher = makePublisher();
    await expect(publisher.publish(baseInput())).rejects.toBe(underlying);
  });
});
