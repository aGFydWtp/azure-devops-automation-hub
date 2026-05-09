// S3 archive 起点の DLQ replay CLI.
//
// Requirements covered: 7.4
// Boundary: scripts/replay-archive (task 6.1)
//
// Spec anchors:
// - requirements.md Requirement 7 / AC 7.4: 「DLQ メッセージを運用者の操作で
//   再投入する手段を提供する(具体的手段は design で確定)」。本 CLI は
//   S3 Archive Bucket(Object Lock COMPLIANCE)から DLQ メッセージ JSON を
//   取得し、`body` フィールドのみを Main Queue に `SendMessage` で再投入する
//   公式運用ツール。S3 オブジェクトは Object Lock COMPLIANCE で削除されない
//   前提のため、本 CLI は `s3:DeleteObject` の呼出経路を提供しない(削除しない
//   コードパスのみ)。
// - design.md line 269 (`scripts/replay-archive.ts` row in File Structure
//   Plan): 「S3 Archive Bucket からメッセージを取得して Main Queue に再送する
//   補助 CLI(運用者が明示実行)。S3 オブジェクトは Object Lock 下で削除
//   されないため、再送後も調査記録として保持される」。
// - design.md line 540: archive object schema は
//   `{ sqsMessageId, receiptHandle, body, attributes, messageAttributes,
//   archivedAt, lastFailureReason, attemptCount, lastAttemptAt }`。
//   replay は **この構造から `body` のみを取り出して** Main Queue へ再送する
//   (関連 metadata、特に `messageAttributes.throttleAttempt` は **引き継がない**
//   — 引き継ぐと Dispatcher 側のスロットル試行カウンタが古い状態のまま
//   再投入後も加算され、`max-throttle-attempts` を即座に超えて DLQ に再返却
//   される構造的バグの原因になる)。
// - design.md line 546: 「運用者が S3 Archive Bucket からメッセージ JSON を
//   取得 → body を Main Queue に再送。S3 オブジェクトは Object Lock COMPLIANCE
//   で削除されないため、再送後も調査記録として保持される(notifier
//   idempotency 記録は TTL 14 日で自然失効、再送時は新 receiveCount=1 で
//   処理再開)」。
// - design.md line 905: archive object key shape は
//   `s3://event-router-{env}-dlq-archive/yyyy/MM/dd/{sqsMessageId}.json`。
//   本 CLI は `--date YYYY-MM-DD` + `<sqsMessageId>` 引数からこのパスを
//   再構築する(運用者は CloudWatch Logs / SNS 通知 から失敗日付を取得する想定)。
// - design.md line 917: 「DLQ から削除されたメッセージは S3 Archive Bucket
//   (Object Lock COMPLIANCE)に保存されているため、operator は S3 から body を
//   取り出して `replay-archive.ts` で Main Queue に再送可能」。
//
// IMPLEMENTATION NOTE — s3:DeleteObject is intentionally absent
//
//   Object Lock COMPLIANCE prevents deletion at the bucket level (root
//   account included; design.md line 539). For defense-in-depth this CLI
//   additionally does NOT import or reference the corresponding SDK
//   command symbol so that any accidental future call would fail at
//   type-check / grep time before reaching the bucket-level lock. The
//   CLI's surface area is intentionally limited to GetObject + SendMessage.

import { parseArgs } from 'node:util';
import { GetObjectCommand, type GetObjectCommandOutput, S3Client } from '@aws-sdk/client-s3';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';

/**
 * Strict YYYY-MM-DD date format. Single-digit months / days MUST be
 * zero-padded so the resulting key matches the archive's
 * `yyyy/MM/dd/{sqsMessageId}.json` shape (design.md line 905).
 */
const DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Maximum length of the body snippet returned in `ReplayResult` for
 * operator-facing logs. Keeps stdout readable while still letting the
 * operator confirm the right message was replayed.
 */
const BODY_SNIPPET_MAX_LEN = 200;

/**
 * Caller-facing input contract. All fields except `sqsMessageId` and
 * `date` are optional and fall back to env vars / defaults.
 */
export interface ReplayInput {
  /** SQS MessageId of the original DLQ message (== archive filename stem). */
  readonly sqsMessageId: string;
  /** Date the message was archived, in strict YYYY-MM-DD format. */
  readonly date: string;
  /** Override `DLQ_ARCHIVE_BUCKET_NAME` env. */
  readonly bucket?: string;
  /** Override `MAIN_QUEUE_URL` env. */
  readonly queueUrl?: string;
  /** When true, skips the SQS `SendMessage` call. */
  readonly dryRun?: boolean;
}

/**
 * Optional dependency-injection seam for unit tests. Production callers
 * (the CLI entrypoint) pass nothing and get default-region clients.
 */
export interface ReplayDeps {
  readonly s3Client?: S3Client;
  readonly sqsClient?: SQSClient;
}

/**
 * Successful replay outcome. `newSqsMessageId` is `undefined` when
 * `dryRun` is set so the caller can distinguish "would have sent" from
 * "did send".
 */
export interface ReplayResult {
  readonly s3Key: string;
  readonly bodySnippet: string;
  readonly newSqsMessageId?: string;
}

/**
 * Subset of the archive object schema that this CLI requires
 * (design.md line 540). Other fields (`receiptHandle`, `attributes`,
 * `messageAttributes`, `archivedAt`, `lastFailureReason`, `attemptCount`,
 * `lastAttemptAt`) are intentionally NOT consumed: the replay contract
 * is "fresh send of original body, no carried-forward state" so the
 * Dispatcher's throttle counter resets and the new SendMessage gets
 * `receiveCount=1` (design.md line 546).
 */
interface ArchiveObject {
  readonly body: string;
}

/**
 * Read a required env var, throwing a clear error mentioning both the
 * env var name AND the equivalent CLI flag so an operator without env
 * pre-set knows the override path.
 */
function readRequired(envName: string, flagName: string, override?: string): string {
  if (override !== undefined && override !== '') return override;
  const raw = process.env[envName];
  if (raw === undefined || raw === '') {
    throw new Error(
      `${envName} is not set: pass --${flagName} or export ${envName} before running replay-archive.`,
    );
  }
  return raw;
}

/**
 * Convert `2026-05-09` into `2026/05/09`. Throws when the input does
 * not match the strict YYYY-MM-DD regex (single-digit month/day or any
 * non-numeric content rejected) so misformatted dates fail loudly
 * rather than silently producing a key that S3 cannot find.
 */
function dateToKeyPrefix(date: string): string {
  const match = DATE_REGEX.exec(date);
  if (match === null) {
    throw new Error(
      `--date must be strict YYYY-MM-DD format (got "${date}"). Single-digit month or day MUST be zero-padded.`,
    );
  }
  const [, yyyy, mm, dd] = match;
  return `${yyyy}/${mm}/${dd}`;
}

/**
 * Parse the archive object JSON and assert it carries a string `body`
 * field. The archive was written by `lambda/dlq-notifier/src/archive.ts`
 * and follows the schema pinned in design.md line 540.
 */
function parseArchiveObject(jsonText: string, key: string): ArchiveObject {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (cause) {
    throw new Error(`Failed to parse archive JSON at ${key}: ${(cause as Error).message}`);
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new Error(`Archive object at ${key} is not a JSON object.`);
  }
  const body = (parsed as { body?: unknown }).body;
  if (typeof body !== 'string') {
    throw new Error(
      `Archive object at ${key} has no string \`body\` field (design.md line 540 schema).`,
    );
  }
  return { body };
}

/**
 * Read S3 GetObject Body (Readable) into a UTF-8 string via the SDK v3
 * `transformToString` helper. Errors when the response carries no Body
 * (the DLQ archive bucket should never return a 200 with empty Body,
 * but the SDK type allows it so we guard explicitly).
 */
async function readBodyAsString(
  body: { transformToString: () => Promise<string> } | undefined,
  key: string,
): Promise<string> {
  if (body === undefined) {
    throw new Error(`S3 GetObject for ${key} returned no Body.`);
  }
  return await body.transformToString();
}

/**
 * Execute the replay flow:
 *   1. Validate inputs and resolve bucket / queue URL.
 *   2. Build the S3 key as `yyyy/MM/dd/{sqsMessageId}.json`.
 *   3. `GetObjectCommand` against the archive bucket.
 *   4. Parse archive JSON and extract `body` (the original Main Queue
 *      message body — verbatim CanonicalEvent JSON string).
 *   5. `SendMessageCommand` to the Main Queue with the original body
 *      ONLY — NO `MessageAttributes`. This is the Observable for
 *      task 6.1: the Dispatcher's throttle counter (carried in
 *      `messageAttributes.throttleAttempt`) MUST NOT be propagated to
 *      the re-enqueued message; otherwise replay would re-enter DLQ
 *      after one throttle event.
 *
 * Throws on:
 *   - Invalid date format (caught before any AWS call).
 *   - Missing bucket / queue config (caught before any AWS call).
 *   - S3 GetObject errors (e.g., NoSuchKey) — propagated with the
 *     resolved key in the message for operator triage.
 *   - Archive schema violations (missing `body` field).
 *
 * The function never issues an S3 delete-object call; bucket-level
 * Object Lock COMPLIANCE denies deletion (design.md line 539) and the
 * module deliberately does not import or reference that command symbol
 * (defense in depth — see top-of-file IMPLEMENTATION NOTE).
 */
export async function replayArchive(
  input: ReplayInput,
  deps: ReplayDeps = {},
): Promise<ReplayResult> {
  // ── 1. Validate inputs and resolve config (env or override) ──
  const keyPrefix = dateToKeyPrefix(input.date);
  const bucket = readRequired('DLQ_ARCHIVE_BUCKET_NAME', 'bucket', input.bucket);
  const queueUrl = readRequired('MAIN_QUEUE_URL', 'queue-url', input.queueUrl);

  // ── 2. Build the S3 key (design.md line 905) ──
  const s3Key = `${keyPrefix}/${input.sqsMessageId}.json`;

  // ── 3. GetObject from the archive bucket ──
  const s3 = deps.s3Client ?? new S3Client({});
  let getResult: GetObjectCommandOutput;
  try {
    getResult = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: s3Key }));
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`S3 GetObject failed for s3://${bucket}/${s3Key}: ${message}`);
  }

  // ── 4. Parse archive JSON, extract `body` (design.md line 540) ──
  const bodyStream = getResult.Body as { transformToString: () => Promise<string> } | undefined;
  const archiveJsonText = await readBodyAsString(bodyStream, s3Key);
  const archive = parseArchiveObject(archiveJsonText, s3Key);

  const bodySnippet =
    archive.body.length > BODY_SNIPPET_MAX_LEN
      ? `${archive.body.slice(0, BODY_SNIPPET_MAX_LEN)}…`
      : archive.body;

  // ── 5. Dry-run short-circuit BEFORE creating the SQS client ──
  if (input.dryRun === true) {
    return { s3Key, bodySnippet };
  }

  // ── 6. SendMessage to Main Queue — body ONLY, no MessageAttributes ──
  // OBSERVABLE (task 6.1): MessageAttributes is intentionally OMITTED.
  // The original message attributes (especially `throttleAttempt`) MUST
  // NOT be carried forward; the replay is a fresh send so the Dispatcher's
  // throttle counter resets to 0 (design.md line 546 — "新 receiveCount=1
  // で処理再開").
  const sqs = deps.sqsClient ?? new SQSClient({});
  const sendResult = await sqs.send(
    new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageBody: archive.body,
    }),
  );

  return {
    s3Key,
    bodySnippet,
    newSqsMessageId: sendResult.MessageId,
  };
}

/**
 * Print CLI usage. Kept inline (not extracted) so the help text travels
 * with the file an operator inspects when the bin entry is opaque.
 */
function printUsage(): void {
  console.log(`
USAGE:
  pnpm tsx scripts/src/replay-archive.ts --date YYYY-MM-DD <sqsMessageId>

OPTIONS:
  --date YYYY-MM-DD     date the message was archived (required, strict format)
  --bucket NAME         override DLQ_ARCHIVE_BUCKET_NAME env
  --queue-url URL       override MAIN_QUEUE_URL env
  --dry-run             print what would be sent, do not send to SQS
  --help                show this help

ENV:
  DLQ_ARCHIVE_BUCKET_NAME   archive bucket name (S3 Object Lock COMPLIANCE)
  MAIN_QUEUE_URL            target Main Queue URL

NOTES:
  - The S3 archive object is read via GetObject only; this CLI does NOT delete it.
    Object Lock COMPLIANCE on the bucket denies DeleteObject anyway (design line 539).
  - Original messageAttributes (incl. throttleAttempt) are NOT propagated.
    The re-enqueued message gets a fresh receiveCount and a fresh throttle counter.
  `);
}

/**
 * CLI entrypoint. Exported so callers (e.g., a future bin script) can
 * invoke with custom argv; the default invocation at the bottom of this
 * file passes `process.argv.slice(2)`.
 */
export async function main(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      date: { type: 'string' },
      bucket: { type: 'string' },
      'queue-url': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });

  if (values.help === true) {
    printUsage();
    return;
  }

  if (values.date === undefined || values.date === '') {
    printUsage();
    throw new Error('--date YYYY-MM-DD is required.');
  }

  if (positionals.length !== 1) {
    printUsage();
    throw new Error('Exactly one positional <sqsMessageId> argument is required.');
  }

  const sqsMessageId = positionals[0];
  // parseArgs guarantees positionals[0] is a string when length === 1;
  // narrow defensively for strict TS.
  if (sqsMessageId === undefined || sqsMessageId === '') {
    throw new Error('<sqsMessageId> must not be empty.');
  }

  const result = await replayArchive({
    sqsMessageId,
    date: values.date,
    bucket: values.bucket,
    queueUrl: values['queue-url'],
    dryRun: values['dry-run'] === true,
  });

  console.log(
    JSON.stringify(
      {
        result: result.newSqsMessageId === undefined ? 'dry-run' : 'replayed',
        s3Key: result.s3Key,
        bodySnippet: result.bodySnippet,
        newSqsMessageId: result.newSqsMessageId,
      },
      null,
      2,
    ),
  );
}

// Auto-execute when invoked directly (e.g., `pnpm tsx scripts/src/replay-archive.ts ...`).
// The `import.meta.url` check ensures the file can also be imported as a
// module by tests without triggering CLI execution.
const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
