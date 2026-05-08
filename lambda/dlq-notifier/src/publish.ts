// DLQ Notifier-side SNS Failure Topic Publish wrapper with strict body
// allow-list to prevent payload / secret leakage to subscribers.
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
//   boolean` を含める。**at-least-once**。
// - design.md line 922 (Implementation Notes / Validation): payload 解釈
//   失敗(zod 失敗)を握りつぶさず、`unparseable: true` フラグ付きで Publish。
// - requirements.md 7.1: 任意のメッセージが DLQ に送出されたとき、失敗
//   通知トピックにイベントを発火する。
// - requirements.md 7.2: DLQ 各メッセージから eventType / リソース ID /
//   CORRELATION_ID / 最終失敗理由 / 最終試行時刻を取得可能にする。
//
// IMPLEMENTATION NOTE — explicit field selection (no spread)
//
//   The SNS message body MUST NOT contain payload bodies, PAT values, or
//   any secret. To enforce this structurally, this module **never spreads
//   `input`** into the body object. Every body field is named explicitly
//   in `buildBodyJson` below, so a future regression that adds a new
//   field to `PublishMessageInput` would NOT automatically leak into
//   subscriber-visible JSON — the developer must consciously decide to
//   forward it. The companion test (`publish.test.ts`) verifies this at
//   runtime by passing a polluted input and asserting the polluting keys
//   are absent from the published body.
//
//   `MessageAttributes` carry `eventType` and `correlationId` as String
//   attributes so SNS subscription **filter policies** can route on event
//   type or correlation id without parsing the message body.

import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';

/**
 * Strict, exhaustive shape of the SNS message body. Every field listed
 * here is explicitly forwarded by `buildBodyJson`; nothing else is.
 *
 * - `lastFailureReason` is required at the type level — when no Attempt
 *   Log entry exists, the caller passes the literal `"unknown"` per
 *   design line 881.
 * - `firstReceivedAt`, `lastAttemptAt`, `attemptCount`, `unparseable`
 *   are optional because they are absent on first-receive / unparseable
 *   paths.
 */
export interface PublishMessageInput {
  readonly eventType: string;
  readonly correlationId: string;
  readonly sqsMessageId: string;
  readonly enqueuedAt: string;
  readonly firstReceivedAt?: string;
  readonly lastFailureReason: string;
  readonly lastAttemptAt?: string;
  readonly attemptCount?: number;
  readonly archiveS3Url: string;
  readonly archiveS3VersionId: string;
  readonly unparseable?: boolean;
}

/** Successful publish outcome. `messageId` is the SNS-assigned id. */
export interface PublishResult {
  readonly messageId: string;
}

/**
 * Public surface of the SNS publisher. The handler composes a single
 * shared instance per Lambda execution; tests inject a mocked SNSClient.
 */
export interface SnsPublisher {
  publish(input: PublishMessageInput): Promise<PublishResult>;
}

/**
 * Internal helper — build the JSON body using **explicit field selection**.
 * Do NOT switch this to `JSON.stringify({ ...input })` even though the
 * type would still compile: the spread bypasses the structural guard
 * against future leakage of newly-added input fields. See top-of-file
 * Implementation Note.
 *
 * Optional fields are included only when present, so the resulting JSON
 * carries the smallest valid shape for each scenario (e.g. `unparseable`
 * is absent for parseable messages, not `false`).
 */
function buildBodyJson(input: PublishMessageInput): string {
  const body: {
    eventType: string;
    correlationId: string;
    sqsMessageId: string;
    enqueuedAt: string;
    firstReceivedAt?: string;
    lastFailureReason: string;
    lastAttemptAt?: string;
    attemptCount?: number;
    archiveS3Url: string;
    archiveS3VersionId: string;
    unparseable?: boolean;
  } = {
    eventType: input.eventType,
    correlationId: input.correlationId,
    sqsMessageId: input.sqsMessageId,
    enqueuedAt: input.enqueuedAt,
    lastFailureReason: input.lastFailureReason,
    archiveS3Url: input.archiveS3Url,
    archiveS3VersionId: input.archiveS3VersionId,
  };

  if (input.firstReceivedAt !== undefined) body.firstReceivedAt = input.firstReceivedAt;
  if (input.lastAttemptAt !== undefined) body.lastAttemptAt = input.lastAttemptAt;
  if (input.attemptCount !== undefined) body.attemptCount = input.attemptCount;
  if (input.unparseable !== undefined) body.unparseable = input.unparseable;

  return JSON.stringify(body);
}

interface CreateSnsPublisherDeps {
  readonly client?: SNSClient;
}

/** Read the failure topic ARN from the CDK-injected env var. */
function readTopicArn(): string {
  const raw = process.env.FAILURE_TOPIC_ARN;
  if (raw === undefined || raw === '') {
    throw new Error(
      'FAILURE_TOPIC_ARN is not set: DLQ Notifier requires the CDK-injected FAILURE_TOPIC_ARN env var to address the SNS Failure Topic (design.md line 633 / 893, Req 7.1).',
    );
  }
  return raw;
}

/**
 * Module-scoped lazy default `SNSClient`. Reused across warm invocations.
 */
let defaultSnsClient: SNSClient | undefined;
function getDefaultSnsClient(): SNSClient {
  if (defaultSnsClient === undefined) {
    defaultSnsClient = new SNSClient({});
  }
  return defaultSnsClient;
}

/**
 * Construct an `SnsPublisher` bound to `process.env.FAILURE_TOPIC_ARN`.
 *
 * Side-effect free at construction time apart from reading the env var:
 * the SDK client is built lazily at first use.
 *
 * The returned publisher's `publish(input)`:
 *   1. builds the JSON body via `buildBodyJson` (explicit field
 *      selection — no payload / secret leak, see Implementation Note);
 *   2. issues a single `PublishCommand` with `TopicArn` from env,
 *      `Message` = the JSON body, and `MessageAttributes` carrying
 *      `eventType` and `correlationId` for SNS filter-policy support;
 *   3. throws when the SNS response lacks `MessageId` (deployment / SDK
 *      contract violation that should not be silently masked);
 *   4. returns `{ messageId }` on success.
 *
 * Errors propagate verbatim so the handler can convert them into a
 * Powertools throw → IN_PROGRESS deletion → next-cycle retry per design
 * line 884 (SNS at-least-once via STEP 2 retry).
 */
export function createSnsPublisher(deps: CreateSnsPublisherDeps = {}): SnsPublisher {
  const topicArn = readTopicArn();
  const sns = deps.client ?? getDefaultSnsClient();

  return {
    async publish(input: PublishMessageInput): Promise<PublishResult> {
      const messageBody = buildBodyJson(input);

      const result = await sns.send(
        new PublishCommand({
          TopicArn: topicArn,
          Message: messageBody,
          MessageAttributes: {
            eventType: { DataType: 'String', StringValue: input.eventType },
            correlationId: { DataType: 'String', StringValue: input.correlationId },
          },
        }),
      );

      if (result.MessageId === undefined || result.MessageId === '') {
        throw new Error(
          'SNS PublishCommand returned no MessageId; the FAILURE_TOPIC_ARN topic is required to be reachable and the SDK contract guarantees a MessageId on success (design.md line 633 / 904).',
        );
      }

      return { messageId: result.MessageId };
    },
  };
}
