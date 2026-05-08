// Dispatch Attempt Log: reconciliation gate Read + status upsert.
//
// Requirements covered: 4.2, 4.4, 6.3, 6.4, 7.2, 9.4
// Boundary: lambda/dispatcher/attempt-log (task 3.3)
//
// Spec anchors:
// - design.md "Dispatcher attempt-log.ts" lines 827-867: Service Interface
//   (`AttemptStatus`, `AttemptLogEntry`, `AttemptLog`)、Implementation Notes
//   ("AWS SDK v3 `DynamoDBDocumentClient` を再利用…`UpdateItem` の
//   `ADD attemptCount` で attemptCount をインクリメント、
//   `SET firstReceivedAt = if_not_exists(firstReceivedAt, :now)` で初回時刻
//   を保存。`getStartedRecord` は `GetItem` の `ConsistentRead=true`")。
// - design.md line 861 (Invariants): 失敗→成功 / 成功→失敗 双方許容。
//   Attempt Log は最新の試行状況を反映する upsert。`recordStarted` は
//   `lastFailureReason` を REMOVE せず、`recordFailure` は `buildId` を
//   REMOVE しない(prior context を保持)。
// - design.md line 867: `recordStarted` 書き込み失敗時は
//   reportBatchItemFailures 経由で SQS retry に委ねるため、SDK 例外を握り
//   つぶさず素通しする。
// - design.md "DynamoDB Dispatch Attempt Log Table" lines 958-980:
//   PK = `correlationId`、属性 = `eventType` / `status` / `buildId` /
//   `lastFailureReason` / `lastAttemptAt` / `attemptCount` / `firstReceivedAt`
//   / `expiration`(TTL 属性)。TTL は SSM
//   `/event-router/{env}/idempotency/attempt-log-ttl-seconds`(初期 1209600 秒
//   = 14 日)。Dispatcher IAM = `PutItem` / `UpdateItem` / `GetItem`。
// - requirements.md 4.2 / 4.4: 同 dedup キーが未失効で既存ならキューに投入
//   せず、TTL 切れ後は再処理を許可。本モジュールは StartBuild の reconciliation
//   gate を提供し、CodeBuild idempotencyToken 5 分窓を超えた DDB 再配信でも
//   再起動を防止する第二層を担う。
// - requirements.md 6.3 / 6.4: ジョブランナー起動失敗時のリトライ + DLQ
//   送出に必要な `lastFailureReason` を蓄積する。
// - requirements.md 7.2: DLQ Notifier が `lastFailureReason` /
//   `lastAttemptAt` / `attemptCount` を SNS 通知に enrich できる Read 源。
// - requirements.md 9.4: バースト時の同 dedup キーへの大量重複到来を、
//   後続のジョブ起動を 1 回に抑えて吸収する。

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';

/**
 * Discriminator value persisted in the `status` attribute. Mirrors design.md
 * line 837 verbatim.
 */
export type AttemptStatus = 'started' | 'failed';

/**
 * Latest-attempt projection of an Attempt Log row. Field set is fixed by
 * design.md lines 839-848. Note `buildId` and `lastFailureReason` are
 * **independently optional** because design.md line 861 explicitly allows
 * 失敗→成功 / 成功→失敗 transitions; both fields can co-exist on a row whose
 * latest `status` is opposite of the field's primary use.
 */
export interface AttemptLogEntry {
  readonly correlationId: string;
  readonly eventType: string;
  readonly status: AttemptStatus;
  readonly buildId?: string;
  readonly lastFailureReason?: string;
  readonly lastAttemptAt: string;
  readonly attemptCount: number;
  readonly firstReceivedAt: string;
}

/**
 * Public surface of the Attempt Log. All methods are async and propagate
 * SDK exceptions verbatim — design.md line 867 requires the dispatcher
 * handler to surface failures via `reportBatchItemFailures` so SQS retry
 * can rebuild the reconciliation gate state.
 */
export interface AttemptLog {
  /**
   * Dispatcher reconciliation gate Read (design.md line 851/865).
   *
   * Strongly-consistent `GetItem` (`ConsistentRead=true`) is mandatory:
   * an Eventually Consistent read could miss a freshly-written
   * `status=started` record from a sibling Lambda's just-completed
   * StartBuild path, defeating exactly-once.
   *
   * @returns `{ buildId }` when the row exists with `status="started"` AND a
   *   non-empty `buildId` (StartBuild can be safely skipped). `null`
   *   otherwise — including the cases:
   *     - row does not exist (first receive),
   *     - row exists with `status="failed"` (失敗→成功 transition allowed),
   *     - row exists with `status="started"` but no/empty `buildId`
   *       (defensive — partial write, fall through to StartBuild and rely on
   *       CodeBuild's idempotencyToken inner safety net).
   */
  getStartedRecord(correlationId: string): Promise<{ buildId: string } | null>;

  /**
   * Upsert `status="started"` after `start-build.ts` returns a buildId.
   *
   * Order invariant (design.md line 862, "順序 invariant (Dispatcher 成功 path
   * 必須)"): `start-build.ts` 成功 → `recordStarted(buildId)` upsert →
   * Powertools Completed 書き込み の順。
   */
  recordStarted(correlationId: string, eventType: string, buildId: string): Promise<void>;

  /**
   * Upsert `status="failed"` with a reason string for DLQ Notifier
   * enrichment (Req 7.2). Does NOT clear `buildId` per design.md line 861
   * (成功→失敗 transition keeps prior buildId for diagnosis).
   */
  recordFailure(correlationId: string, eventType: string, reason: string): Promise<void>;
}

/**
 * Default TTL applied to the `expiration` attribute, in seconds.
 *
 * design.md line 944 / 972 pins **14 days = SQS `MessageRetentionPeriod` 上限**
 * as the initial value. Operationally tunable via the
 * `DISPATCH_ATTEMPT_LOG_TTL_SECONDS` env var (CDK injects from SSM).
 *
 * 1209600 = 14 * 24 * 60 * 60.
 */
const DEFAULT_TTL_SECONDS = 1209600;

/** Read the table name from the CDK-injected env var, with a clear failure message. */
function readTableName(): string {
  const raw = process.env.DISPATCH_ATTEMPT_LOG_TABLE_NAME;
  if (raw === undefined || raw === '') {
    throw new Error(
      'DISPATCH_ATTEMPT_LOG_TABLE_NAME is not set: Dispatcher Lambda requires the CDK-injected DISPATCH_ATTEMPT_LOG_TABLE_NAME env var to address the Dispatch Attempt Log Table (design.md line 968 / Req 6.4 / 7.2).',
    );
  }
  return raw;
}

/**
 * Read the TTL seconds from the CDK-injected env var, falling back to the
 * design-pinned 14-day default. A non-numeric or non-positive override is
 * rejected with a clear error rather than silently masked, because a 0 / NaN
 * value would set `expiration` to `now`, immediately TTL-evicting every row.
 */
function readTtlSeconds(): number {
  const raw = process.env.DISPATCH_ATTEMPT_LOG_TTL_SECONDS;
  if (raw === undefined || raw === '') {
    return DEFAULT_TTL_SECONDS;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(
      `DISPATCH_ATTEMPT_LOG_TTL_SECONDS must be a positive number; received "${raw}".`,
    );
  }
  return Math.floor(parsed);
}

/**
 * Module-scoped lazy default DocumentClient. Constructed once per Lambda
 * container so warm invocations reuse the connection (design.md line 865:
 * "AWS SDK v3 `DynamoDBDocumentClient` を再利用").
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
 * `DynamoDBDocumentClient` and a frozen clock; production passes neither.
 */
export interface AttemptLogDeps {
  readonly client?: DynamoDBDocumentClient;
  readonly nowIso?: () => string;
}

/**
 * Construct an `AttemptLog` against the configured DynamoDB table.
 *
 * Side-effect free at construction time apart from reading the env vars
 * (`DISPATCH_ATTEMPT_LOG_TABLE_NAME`, `DISPATCH_ATTEMPT_LOG_TTL_SECONDS`):
 * the SDK client is built lazily at first use, mirroring the rest of the
 * Lambda's cold-start strategy.
 */
export function createAttemptLog(deps: AttemptLogDeps = {}): AttemptLog {
  const tableName = readTableName();
  const ttlSeconds = readTtlSeconds();
  const nowIso = deps.nowIso ?? (() => new Date().toISOString());
  const client = deps.client ?? getDefaultDocClient();

  /**
   * Compute the TTL `expiration` attribute as **epoch seconds**, per the
   * DDB TTL contract. We use `Date.now()` (real wall clock) rather than
   * the injected `nowIso` source so a test with frozen `Date.now()`
   * (`vi.useFakeTimers`) computes the same value the production code
   * would at that instant.
   */
  function computeExpirationEpoch(): number {
    return Math.floor(Date.now() / 1000) + ttlSeconds;
  }

  return {
    async getStartedRecord(correlationId) {
      // Strongly-consistent read is required by design.md line 865 — see
      // the AttemptLog.getStartedRecord JSDoc above for the reconciliation
      // rationale.
      const out = await client.send(
        new GetCommand({
          TableName: tableName,
          Key: { correlationId },
          ConsistentRead: true,
        }),
      );

      const item = out.Item;
      if (item === undefined) return null;
      if (item.status !== 'started') return null;
      const buildId = item.buildId;
      if (typeof buildId !== 'string' || buildId === '') return null;

      return { buildId };
    },

    async recordStarted(correlationId, eventType, buildId) {
      // design.md line 970: `ADD attemptCount :one` +
      // `SET firstReceivedAt = if_not_exists(firstReceivedAt, :now)`.
      // `status` is a DDB reserved word — use the `#s` ExpressionAttributeNames
      // alias.
      // We deliberately do NOT clear `lastFailureReason` (Invariant line 861).
      const now = nowIso();
      await client.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { correlationId },
          UpdateExpression: [
            'ADD attemptCount :one',
            'SET #s = :started, eventType = :et, buildId = :bid, lastAttemptAt = :now,',
            ' firstReceivedAt = if_not_exists(firstReceivedAt, :now), expiration = :exp',
          ].join(' '),
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: {
            ':one': 1,
            ':started': 'started',
            ':et': eventType,
            ':bid': buildId,
            ':now': now,
            ':exp': computeExpirationEpoch(),
          },
        }),
      );
    },

    async recordFailure(correlationId, eventType, reason) {
      // design.md line 970: same upsert shape as recordStarted but with
      // `:status = "failed"` and `lastFailureReason = :reason`.
      // We deliberately do NOT clear `buildId` (Invariant line 861:
      // 成功→失敗 path keeps prior buildId for DLQ Notifier enrichment).
      const now = nowIso();
      await client.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { correlationId },
          UpdateExpression: [
            'ADD attemptCount :one',
            'SET #s = :failed, eventType = :et, lastFailureReason = :reason,',
            ' lastAttemptAt = :now,',
            ' firstReceivedAt = if_not_exists(firstReceivedAt, :now), expiration = :exp',
          ].join(' '),
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: {
            ':one': 1,
            ':failed': 'failed',
            ':et': eventType,
            ':reason': reason,
            ':now': now,
            ':exp': computeExpirationEpoch(),
          },
        }),
      );
    },
  };
}
