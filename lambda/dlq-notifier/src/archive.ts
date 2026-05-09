// DLQ Notifier-side S3 Archive PutObject wrapper with Object Lock
// COMPLIANCE retention auto-attachment.
//
// Requirements covered: 7.1, 7.2, 7.4
// Boundary: lambda/dlq-notifier/archive (task 4.2)
//
// Spec anchors:
// - requirements.md Requirement 7 / AC 7.1: 任意のメッセージが DLQ に送出
//   されたとき、失敗通知トピックにイベントを発火する。Notifier の archive
//   ステップ(STEP 1)は SNS Publish に先立つ exactly-once 永続化レイヤで、
//   失敗時に SNS や DLQ DeleteMessage を呼ばないための構造ガード。
// - requirements.md Requirement 7 / AC 7.2: DLQ 各メッセージから eventType /
//   リソース ID / CORRELATION_ID / 最終失敗理由 / 最終試行時刻を取得可能に
//   する。本モジュールは DLQ メッセージ全文 JSON を archive object に保存
//   することで、後続の調査と replay の SoT を提供する。
// - requirements.md Requirement 7 / AC 7.4: 運用者の操作による DLQ メッセージ
//   再投入手段を提供する。Object Lock COMPLIANCE + KMS による改ざん不可
//   永続化が `scripts/replay-archive.ts` の入力源となる。
// - design.md "Components and Interfaces" line 629: `dlq-notifier/archive.ts`
//   は S3 PutObject ラッパー(retention=90d 自動付与、key=`yyyy/MM/dd/{sqsMessageId}.json`、
//   Content-Type=application/json、Server-Side Encryption=aws:kms)。
// - design.md "DLQ Notifier Lambda" lines 869-925: archive-first 順序
//   (S3→SNS→Completed→DLQ Delete)を Powertools Idempotency wrapped 関数内
//   atomic で構造的に保証。STEP 1 失敗時は Powertools throw → IN_PROGRESS
//   削除 → SNS Publish 呼ばれず → 次回 retry。S3 archive は同 key 冪等
//   PutObject + Versioning で旧版保持 → archive exactly-once at top-version。
//   `s3:DeleteObject` は IAM/Bucket Policy 双方で拒否(本モジュール側で
//   その call path を提供しないことが防御深さの第一層)。
// - design.md line 894: Outbound `S3 DLQ Archive Bucket — PutObject +
//   PutObjectRetention(s3:DeleteObject は IAM/Bucket Policy 双方で拒否)`。
// - design.md line 905: archive object key shape は
//   `s3://event-router-{env}-dlq-archive/yyyy/MM/dd/{sqsMessageId}.json`、
//   Object Lock COMPLIANCE retention=90d、SSM
//   `/event-router/{env}/dlq-archive/lock-retention-days` で運用変更可。
//   archive cardinality = exactly-once at sqsMessageId level + 旧 version
//   保持の累計。
//
// IMPLEMENTATION NOTE — s3:DeleteObject is intentionally absent
//
//   The IAM policy and Bucket Policy both deny the S3 delete-object API
//   for this role. We additionally do NOT import or reference the
//   corresponding SDK command symbol anywhere in this module so that any
//   accidental future call would fail at type-check / grep time before
//   reaching the IAM denial. This is a structural defense, not a runtime
//   check — the module's surface area is intentionally limited to
//   PutObject. The complementary unit test (`archive.test.ts`) regex-asserts
//   that this source file does not reference the deletion command.

import { getParameter } from '@aws-lambda-powertools/parameters/ssm';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';

/**
 * Default Object Lock retention applied when the SSM parameter
 * `/event-router/{env}/dlq-archive/lock-retention-days` is missing or
 * unparseable. Pinned to 90 days by design.md line 905.
 */
const DEFAULT_LOCK_RETENTION_DAYS = 90;

/**
 * Cache TTL for the SSM-resolved lock retention value, in seconds. The
 * value is operationally tunable per design.md line 905, but it changes
 * rarely; a 5-minute cache trades a small staleness window for greatly
 * reduced SSM call cost during steady-state archiving bursts.
 */
const LOCK_RETENTION_CACHE_TTL_SECONDS = 300;

const MILLIS_PER_DAY = 86_400_000;

/**
 * Input contract for `ArchiveClient.archive`. The caller (handler) is
 * responsible for parsing the inbound SQS DLQ message and providing both
 * the `sqsMessageId` (used as the per-day key suffix) and the
 * `fullDlqMessage` payload (serialized verbatim into the archive body).
 *
 * The handler MUST pass the complete DLQ message — original body,
 * receipt metadata, parsed event summary, and attempt-log enrichment —
 * so the archive object is the SoT for any later replay or investigation
 * (Req 7.2 / 7.4, design line 905).
 */
export interface DlqMessageInput {
  readonly sqsMessageId: string;
  readonly fullDlqMessage: unknown;
}

/**
 * Successful archive outcome. The handler weaves these fields into the
 * downstream SNS Publish payload (`archiveS3Url` / `archiveS3VersionId`,
 * design line 880 / 904) so subscribers can locate the immutable archive
 * object directly.
 */
export interface ArchiveResult {
  readonly bucket: string;
  readonly key: string;
  readonly versionId: string;
  readonly archiveS3Url: string;
}

/**
 * The Notifier-internal archive client surface. The module exposes a
 * factory rather than a free function so the handler can compose a single
 * shared instance per Lambda execution, while tests inject deterministic
 * `nowDate` and a mocked S3Client without resorting to module-level state.
 */
export interface ArchiveClient {
  archive(input: DlqMessageInput): Promise<ArchiveResult>;
}

interface CreateArchiveClientDeps {
  readonly client?: S3Client;
  readonly nowDate?: () => Date;
}

/**
 * Read a required environment variable, throwing a clear error mentioning
 * the variable name. Used for `DLQ_ARCHIVE_BUCKET_NAME` /
 * `DLQ_ARCHIVE_KMS_KEY_ID` which are CDK-injected per design line 894 /
 * 905; their absence is a structural deployment bug, never an
 * environmental drift to be silently tolerated.
 */
function readRequiredEnv(name: string): string {
  const raw = process.env[name];
  if (raw === undefined || raw === '') {
    throw new Error(
      `${name} is not set: DLQ Notifier archive requires CDK-injected ${name} (design.md line 894/905).`,
    );
  }
  return raw;
}

/**
 * Read the deployment env slug used to build the SSM parameter path. The
 * shape mirrors `lambda/dispatcher/src/resolve-project.ts` for
 * consistency across the platform's per-env path partitioning (Req 10.5).
 */
function readEnvSlug(): string {
  const raw = process.env.ENVIRONMENT;
  if (raw === undefined || raw === '') {
    throw new Error(
      'ENVIRONMENT is not set: DLQ Notifier archive requires CDK-injected ENVIRONMENT to build /event-router/{env}/... SSM paths (Req 10.5).',
    );
  }
  return raw;
}

function buildLockRetentionParamPath(): string {
  return `/event-router/${readEnvSlug()}/dlq-archive/lock-retention-days`;
}

/**
 * Resolve the Object Lock retention (in days) from SSM, falling back to
 * the design-pinned default of 90 when the parameter is missing, empty,
 * or non-numeric. Operational drift on this parameter MUST NOT break the
 * archive path (would otherwise turn every DLQ message into a permanent
 * notifier failure during an unrelated SSM outage), so any SDK / parser
 * failure degrades to default rather than throwing — same risk-tolerance
 * pattern as `lambda/dispatcher/src/throttle.ts:getMaxThrottleAttempts`.
 */
async function resolveLockRetentionDays(): Promise<number> {
  let raw: string | undefined;
  try {
    raw = await getParameter(buildLockRetentionParamPath(), {
      maxAge: LOCK_RETENTION_CACHE_TTL_SECONDS,
    });
  } catch {
    return DEFAULT_LOCK_RETENTION_DAYS;
  }

  if (raw === undefined || raw === null) return DEFAULT_LOCK_RETENTION_DAYS;
  const trimmed = raw.trim();
  if (trimmed === '') return DEFAULT_LOCK_RETENTION_DAYS;

  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_LOCK_RETENTION_DAYS;
  return parsed;
}

/**
 * Format a Date as `yyyy/MM/dd` using UTC components. Single-digit month
 * and day are zero-padded so keys sort correctly under S3's
 * lexicographic ordering and match the `yyyy/MM/dd/{sqsMessageId}.json`
 * shape pinned by design.md line 905.
 */
function formatUtcDatePartition(date: Date): string {
  const yyyy = String(date.getUTCFullYear()).padStart(4, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  return `${yyyy}/${mm}/${dd}`;
}

/**
 * Build the S3 object key from the partition date and the DLQ message id.
 * Per design.md line 905 the key shape is exact:
 * `yyyy/MM/dd/{sqsMessageId}.json`.
 */
function buildKey(now: Date, sqsMessageId: string): string {
  return `${formatUtcDatePartition(now)}/${sqsMessageId}.json`;
}

/**
 * Compute the Object Lock retain-until Date as `now + retentionDays`.
 * The S3 SDK marshals the Date instance to an ISO8601 timestamp on the
 * wire, satisfying the S3 API contract.
 */
function computeRetainUntil(now: Date, retentionDays: number): Date {
  return new Date(now.getTime() + retentionDays * MILLIS_PER_DAY);
}

/**
 * Construct an `ArchiveClient` for the DLQ Notifier Lambda.
 *
 * @param deps - Optional dependency injection seam. Tests inject a
 *   mocked `S3Client` and a frozen `nowDate` to make retention math and
 *   key partitioning deterministic. In production the handler omits
 *   `deps`, getting a default-region `S3Client` and `Date.now()`-backed
 *   clock.
 *
 * @returns An `ArchiveClient` whose `archive(input)` method:
 *   1. Resolves the Object Lock retention days from SSM (cached, default 90).
 *   2. Computes the per-call `now` and `retainUntil` date.
 *   3. Builds the S3 key as `yyyy/MM/dd/{sqsMessageId}.json` (UTC).
 *   4. Issues a single `PutObjectCommand` with `ObjectLockMode=COMPLIANCE`,
 *      `ObjectLockRetainUntilDate=retainUntil`, `ServerSideEncryption=aws:kms`
 *      using the CDK-injected `SSEKMSKeyId`, and the full enriched DLQ
 *      message JSON as the body with `ContentType=application/json`.
 *   5. Returns the `ArchiveResult` carrying `bucket` / `key` / `versionId`
 *      / `archiveS3Url`. Throws when the S3 response lacks `VersionId`,
 *      since Versioning is required by design.md line 905 / 914.
 *
 * The function never issues an S3 delete-object call; the IAM policy
 * and Bucket Policy both deny `s3:DeleteObject` (design line 894) and the
 * module deliberately does not import or reference that command symbol,
 * so any accidental future regression fails at type-check / grep time
 * before reaching IAM.
 */
export function createArchiveClient(deps: CreateArchiveClientDeps = {}): ArchiveClient {
  const s3 = deps.client ?? new S3Client({});
  const nowDate = deps.nowDate ?? (() => new Date());

  return {
    async archive(input: DlqMessageInput): Promise<ArchiveResult> {
      // Read env vars per call so missing-config errors surface at the
      // archive site (where the handler can choose to convert to a
      // Powertools throw → IN_PROGRESS deletion → next-cycle retry).
      // Reading at construction time would couple the failure to the
      // top-of-file module init, which is harder to instrument.
      const bucket = readRequiredEnv('DLQ_ARCHIVE_BUCKET_NAME');
      const kmsKeyId = readRequiredEnv('DLQ_ARCHIVE_KMS_KEY_ID');

      const retentionDays = await resolveLockRetentionDays();
      const now = nowDate();
      const retainUntil = computeRetainUntil(now, retentionDays);
      const key = buildKey(now, input.sqsMessageId);
      const body = JSON.stringify(input.fullDlqMessage);

      const result = await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: 'application/json',
          ServerSideEncryption: 'aws:kms',
          SSEKMSKeyId: kmsKeyId,
          ObjectLockMode: 'COMPLIANCE',
          ObjectLockRetainUntilDate: retainUntil,
        }),
      );

      if (result.VersionId === undefined || result.VersionId === '') {
        throw new Error(
          `S3 PutObject for ${key} did not return a VersionId; the DLQ Archive Bucket is required to have Versioning enabled (design.md line 905/914).`,
        );
      }

      return {
        bucket,
        key,
        versionId: result.VersionId,
        archiveS3Url: `s3://${bucket}/${key}`,
      };
    },
  };
}
