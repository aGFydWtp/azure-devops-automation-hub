// DLQ Notifier-side Read-only Dispatch Attempt Log GetItem wrapper.
//
// Requirements covered: 7.1, 7.2
// Boundary: lambda/dlq-notifier/attempt-log (task 4.3)
//
// Spec anchors:
// - design.md "Components and Interfaces" line 632:
//   `dlq-notifier/attempt-log.ts` は Notifier 内部 / Dispatch Attempt Log の
//   Read のみ(`correlationId` で GetItem)/ Req 7.2.
// - design.md "DLQ Notifier Lambda" lines 869-925, 特に line 879:
//   "各メッセージから `correlationId` を抽出し、**Dispatch Attempt Log を
//    GetItem で参照**して `lastFailureReason` / `lastAttemptAt` /
//    `attemptCount` を取得し SNS message + S3 archive object の両方に含める"。
//   line 881: "Attempt Log にエントリが無い場合は
//   `lastFailureReason: "unknown"` で Publish + archive"(本モジュールは
//   `null` を返し、その fallback 判断は呼び出し側に委ねる)。
//   line 892: Notifier IAM は Attempt Log Table に対して `GetItem` のみ。
// - design.md "DynamoDB Dispatch Attempt Log Table" lines 958-980:
//   PK = `correlationId`、属性 = `eventType` / `status` / `buildId` /
//   `lastFailureReason` / `lastAttemptAt` / `attemptCount` /
//   `firstReceivedAt` / `expiration`。
// - requirements.md 7.1: 任意のメッセージが DLQ に送出されたとき、失敗
//   通知トピックにイベントを発火する。Read-only enrich は SNS message に
//   `lastFailureReason` / `lastAttemptAt` / `attemptCount` を含めるための
//   情報源。
// - requirements.md 7.2: DLQ 各メッセージから eventType / リソース ID /
//   CORRELATION_ID / 最終失敗理由 / 最終試行時刻を取得可能にする。
//
// IMPLEMENTATION NOTE — write surface intentionally absent
//
//   Notifier IAM is granted `dynamodb:GetItem` only (design line 892). This
//   module enforces that in a second structural layer by **not exporting
//   any write helper** and **not importing the DDB write command symbols**
//   from `@aws-sdk/lib-dynamodb`. Any accidental future regression that
//   tries to introduce a write call would have to add a command import
//   first, failing both code-review and the `attempt-log.test.ts`
//   source-text grep guard before reaching IAM.
//
//   `ConsistentRead=true` is *deliberately not set* here either — unlike
//   the dispatcher's reconciliation gate (design line 865), the Notifier
//   only enriches a notification body and does not make idempotency
//   decisions off the read result, so the eventually-consistent default is
//   acceptable and slightly cheaper.

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';

/**
 * Discriminator status persisted in the `status` attribute by the
 * dispatcher's write path. Mirror of `AttemptStatus` in
 * `lambda/dispatcher/src/attempt-log.ts` so we can publish the latest
 * known state in the notification body.
 */
export type AttemptLogReadStatus = 'started' | 'failed';

/**
 * Read-only projection of an Attempt Log row. All fields except
 * `correlationId` are optional because:
 *   - the table may legitimately be missing optional attributes
 *     (`buildId` only set after StartBuild succeeded, `lastFailureReason`
 *     only set after a failure);
 *   - a legacy row written by an older Lambda version may have wrong-
 *     typed attributes that this reader defensively drops rather than
 *     coerces.
 *
 * Field set is fixed by design.md line 968.
 */
export interface AttemptLogReadEntry {
  readonly correlationId: string;
  readonly eventType?: string;
  readonly status?: AttemptLogReadStatus;
  readonly buildId?: string;
  readonly lastFailureReason?: string;
  readonly lastAttemptAt?: string;
  readonly attemptCount?: number;
  readonly firstReceivedAt?: string;
}

/**
 * Public surface of the Notifier-side Attempt Log reader. Read-only by
 * design (Notifier IAM has `GetItem` only — see top-of-file note).
 * `null` is returned when no row exists for the given `correlationId`,
 * letting the caller apply the design line 881 fallback
 * (`lastFailureReason: "unknown"`).
 */
export interface AttemptLogReader {
  readByCorrelationId(correlationId: string): Promise<AttemptLogReadEntry | null>;
}

/** Read the table name from the CDK-injected env var. */
function readTableName(): string {
  const raw = process.env.DISPATCH_ATTEMPT_LOG_TABLE_NAME;
  if (raw === undefined || raw === '') {
    throw new Error(
      'DISPATCH_ATTEMPT_LOG_TABLE_NAME is not set: DLQ Notifier requires the CDK-injected DISPATCH_ATTEMPT_LOG_TABLE_NAME env var to read Dispatch Attempt Log entries (design.md line 632 / 879 / 892, Req 7.2).',
    );
  }
  return raw;
}

/**
 * Module-scoped lazy default DocumentClient. Constructed once per Lambda
 * container so warm invocations reuse the connection (mirrors the
 * dispatcher pattern at design.md line 865).
 */
let defaultDocClient: DynamoDBDocumentClient | undefined;
function getDefaultDocClient(): DynamoDBDocumentClient {
  if (defaultDocClient === undefined) {
    defaultDocClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  }
  return defaultDocClient;
}

/**
 * Optional dependency-injection ports. Tests inject a mocked
 * `DynamoDBDocumentClient`; production passes nothing.
 */
export interface AttemptLogReaderDeps {
  readonly client?: DynamoDBDocumentClient;
}

/**
 * Defensive picker — extracts a value of the expected type from a raw
 * DynamoDB Item, dropping wrong-typed values rather than coercing or
 * throwing. Operationally important because a DLQ notification path must
 * not crash on a malformed legacy row (would otherwise prevent any
 * notification from going out for a real production failure).
 */
function pickString(item: Record<string, unknown>, key: string): string | undefined {
  const v = item[key];
  return typeof v === 'string' ? v : undefined;
}

function pickNumber(item: Record<string, unknown>, key: string): number | undefined {
  const v = item[key];
  return typeof v === 'number' ? v : undefined;
}

function pickStatus(item: Record<string, unknown>): AttemptLogReadStatus | undefined {
  const v = item.status;
  return v === 'started' || v === 'failed' ? v : undefined;
}

/**
 * Construct a Read-only Attempt Log accessor for the DLQ Notifier.
 *
 * Side-effect free at construction time apart from reading
 * `DISPATCH_ATTEMPT_LOG_TABLE_NAME`: the SDK client is built lazily at
 * first use, mirroring the rest of the Lambda's cold-start strategy.
 *
 * The returned reader's `readByCorrelationId`:
 *   1. issues `GetCommand` with `Key={correlationId}` (no `ConsistentRead`,
 *      see top-of-file note);
 *   2. returns `null` when the response has no `Item` (table miss → caller
 *      uses the `lastFailureReason: "unknown"` fallback per design line 881);
 *   3. returns a defensively-projected `AttemptLogReadEntry` otherwise,
 *      with malformed or wrong-typed attributes silently omitted so the
 *      notification path stays operational on legacy rows.
 *   4. propagates any SDK exception verbatim (caller decides whether to
 *      throw via Powertools and rely on next-cycle retry).
 */
export function createAttemptLogReader(deps: AttemptLogReaderDeps = {}): AttemptLogReader {
  const tableName = readTableName();
  const client = deps.client ?? getDefaultDocClient();

  return {
    async readByCorrelationId(correlationId) {
      const out = await client.send(
        new GetCommand({
          TableName: tableName,
          Key: { correlationId },
          // `ConsistentRead` deliberately omitted — see top-of-file note.
        }),
      );

      const item = out.Item;
      if (item === undefined) return null;

      // Defensive projection: every optional field is dropped when the
      // attribute is absent or the wrong type, so a corrupted legacy row
      // can still produce a partial enrichment.
      const entry: {
        correlationId: string;
        eventType?: string;
        status?: AttemptLogReadStatus;
        buildId?: string;
        lastFailureReason?: string;
        lastAttemptAt?: string;
        attemptCount?: number;
        firstReceivedAt?: string;
      } = { correlationId };

      const eventType = pickString(item, 'eventType');
      if (eventType !== undefined) entry.eventType = eventType;

      const status = pickStatus(item);
      if (status !== undefined) entry.status = status;

      const buildId = pickString(item, 'buildId');
      if (buildId !== undefined) entry.buildId = buildId;

      const lastFailureReason = pickString(item, 'lastFailureReason');
      if (lastFailureReason !== undefined) entry.lastFailureReason = lastFailureReason;

      const lastAttemptAt = pickString(item, 'lastAttemptAt');
      if (lastAttemptAt !== undefined) entry.lastAttemptAt = lastAttemptAt;

      const attemptCount = pickNumber(item, 'attemptCount');
      if (attemptCount !== undefined) entry.attemptCount = attemptCount;

      const firstReceivedAt = pickString(item, 'firstReceivedAt');
      if (firstReceivedAt !== undefined) entry.firstReceivedAt = firstReceivedAt;

      return entry;
    },
  };
}
