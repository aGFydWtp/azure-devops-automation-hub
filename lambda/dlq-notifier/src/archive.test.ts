// Unit tests for `archive.ts` — DLQ Notifier S3 Archive PutObject wrapper.
//
// Requirements covered: 7.1, 7.2, 7.4
// Boundary: lambda/dlq-notifier/archive (task 4.2)
//
// Spec anchors:
// - requirements.md Requirement 7 / AC 7.1: 任意のメッセージが DLQ に送出
//   されたとき、失敗通知トピックにイベントを発火する。Notifier の archive
//   ステップ(STEP 1)は SNS Publish に先立つ exactly-once 永続化レイヤ。
// - requirements.md Requirement 7 / AC 7.2: DLQ に滞留する各メッセージから
//   eventType / リソース ID / CORRELATION_ID / 最終失敗理由 / 最終試行時刻
//   を取得可能とする。archive object は DLQ メッセージ全文 JSON を保持し、
//   後続の調査と replay の SoT になる。
// - requirements.md Requirement 7 / AC 7.4: DLQ メッセージを運用者の操作で
//   再投入する手段を提供する。archive object は Object Lock COMPLIANCE +
//   KMS で改ざん不可な replay 源となる(`scripts/replay-archive.ts`)。
// - design.md "Components and Interfaces" line 629: `dlq-notifier/archive.ts`
//   は S3 PutObject ラッパー(retention=90d 自動付与、key=`yyyy/MM/dd/{sqsMessageId}.json`、
//   Content-Type=application/json、Server-Side Encryption=aws:kms)。
// - design.md "DLQ Notifier Lambda" lines 869-925: archive-first 順序
//   (S3→SNS→Completed→DLQ Delete)を Powertools Idempotency wrapped 関数内
//   atomic で構造的に保証。STEP 1: S3 Archive PutObject(Object Lock)→
//   STEP 2: SNS Publish。S3 archive 完了前に SNS Publish や DLQ DeleteMessage
//   を呼ばない。同 key 冪等 PutObject + Versioning で旧版保持 → archive
//   exactly-once at top-version。`s3:DeleteObject` は IAM/Bucket Policy 双方
//   で拒否。
// - design.md line 905: archive object key は
//   `s3://event-router-{env}-dlq-archive/yyyy/MM/dd/{sqsMessageId}.json`、
//   Object Lock COMPLIANCE retention=90d、SSM `/event-router/{env}/dlq-archive/lock-retention-days`
//   で運用変更可。

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { clearCaches } from '@aws-lambda-powertools/parameters';
import {
  DeleteObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ServiceException,
} from '@aws-sdk/client-s3';
import { GetParameterCommand, ParameterNotFound, SSMClient } from '@aws-sdk/client-ssm';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createArchiveClient } from './archive.js';

const s3Mock = mockClient(S3Client);
const ssmMock = mockClient(SSMClient);

const BUCKET = 'event-router-dev-dlq-archive';
const KMS_KEY_ID = 'arn:aws:kms:us-east-1:123456789012:key/abcd-1234';
const ENV = 'dev';
const RETENTION_PARAM_PATH = `/event-router/${ENV}/dlq-archive/lock-retention-days`;
const FROZEN_NOW = new Date('2026-05-09T15:30:00Z');
const FROZEN_NOW_FACTORY = () => FROZEN_NOW;

function setRequiredEnv(): void {
  process.env.ENVIRONMENT = ENV;
  process.env.DLQ_ARCHIVE_BUCKET_NAME = BUCKET;
  process.env.DLQ_ARCHIVE_KMS_KEY_ID = KMS_KEY_ID;
}

function clearRequiredEnv(): void {
  delete process.env.ENVIRONMENT;
  delete process.env.DLQ_ARCHIVE_BUCKET_NAME;
  delete process.env.DLQ_ARCHIVE_KMS_KEY_ID;
}

describe('archive (Requirements 7.1, 7.2, 7.4 — design lines 629, 869-925, 905)', () => {
  beforeEach(() => {
    s3Mock.reset();
    ssmMock.reset();
    clearCaches();
    setRequiredEnv();
  });
  afterEach(() => {
    clearCaches();
    clearRequiredEnv();
  });

  // ── Happy path: PutObject is called with all required fields and the ──
  // ── frozen-clock retention math lands at exactly now+90d. ─────────────
  it('issues PutObjectCommand with COMPLIANCE retention=now+90d, KMS SSE, JSON body, and yyyy/MM/dd/{id}.json key', async () => {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: '90' } });
    s3Mock.on(PutObjectCommand).resolves({ VersionId: 'v-1' });

    const fullDlqMessage = {
      sqsMessageId: 'msg-abc',
      eventType: 'git.pullrequest.created',
      payload: { foo: 'bar' },
    } as const;

    const client = createArchiveClient({ nowDate: FROZEN_NOW_FACTORY });
    const result = await client.archive({
      sqsMessageId: 'msg-abc',
      fullDlqMessage,
    });

    const calls = s3Mock.commandCalls(PutObjectCommand);
    expect(calls).toHaveLength(1);
    const input = calls[0]?.args[0].input;
    expect(input?.Bucket).toBe(BUCKET);
    expect(input?.Key).toBe('2026/05/09/msg-abc.json');
    expect(input?.ContentType).toBe('application/json');
    expect(input?.ServerSideEncryption).toBe('aws:kms');
    expect(input?.SSEKMSKeyId).toBe(KMS_KEY_ID);
    expect(input?.ObjectLockMode).toBe('COMPLIANCE');
    expect(input?.ObjectLockRetainUntilDate).toBeInstanceOf(Date);
    // 90d * 86400s * 1000ms = 7_776_000_000 ms after frozen-now.
    const retainUntil = input?.ObjectLockRetainUntilDate as Date;
    expect(retainUntil.getTime()).toBe(FROZEN_NOW.getTime() + 90 * 86_400_000);
    // 2026-05-09T15:30:00Z + 90d = 2026-08-07T15:30:00Z
    expect(retainUntil.toISOString()).toBe('2026-08-07T15:30:00.000Z');
    // Body must be the full DLQ message JSON-stringified.
    expect(input?.Body).toBe(JSON.stringify(fullDlqMessage));

    // Result shape — version propagated, archiveS3Url is canonical.
    expect(result).toEqual({
      bucket: BUCKET,
      key: '2026/05/09/msg-abc.json',
      versionId: 'v-1',
      archiveS3Url: `s3://${BUCKET}/2026/05/09/msg-abc.json`,
    });
  });

  // ── SSM-driven custom retention (design line 905: SSM-tunable lock-retention-days)
  it('uses SSM-provided retention days when /event-router/{env}/dlq-archive/lock-retention-days is set', async () => {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: '180' } });
    s3Mock.on(PutObjectCommand).resolves({ VersionId: 'v-2' });

    const client = createArchiveClient({ nowDate: FROZEN_NOW_FACTORY });
    await client.archive({
      sqsMessageId: 'msg-custom-ret',
      fullDlqMessage: { sqsMessageId: 'msg-custom-ret' },
    });

    const calls = s3Mock.commandCalls(PutObjectCommand);
    expect(calls).toHaveLength(1);
    const retainUntil = calls[0]?.args[0].input.ObjectLockRetainUntilDate as Date;
    expect(retainUntil.getTime()).toBe(FROZEN_NOW.getTime() + 180 * 86_400_000);

    // Confirm the SSM call targeted the documented per-env path.
    const ssmCalls = ssmMock.commandCalls(GetParameterCommand);
    expect(ssmCalls).toHaveLength(1);
    expect(ssmCalls[0]?.args[0].input.Name).toBe(RETENTION_PARAM_PATH);
  });

  // ── ParameterNotFound → fall back to default 90d (design line 905) ──
  it('falls back to default 90d retention when the SSM parameter does not exist', async () => {
    ssmMock.on(GetParameterCommand).rejects(
      new ParameterNotFound({
        $metadata: {},
        message: 'Parameter not found',
      }),
    );
    s3Mock.on(PutObjectCommand).resolves({ VersionId: 'v-3' });

    const client = createArchiveClient({ nowDate: FROZEN_NOW_FACTORY });
    await client.archive({
      sqsMessageId: 'msg-default-ret',
      fullDlqMessage: { sqsMessageId: 'msg-default-ret' },
    });

    const retainUntil = s3Mock.commandCalls(PutObjectCommand)[0]?.args[0].input
      .ObjectLockRetainUntilDate as Date;
    expect(retainUntil.getTime()).toBe(FROZEN_NOW.getTime() + 90 * 86_400_000);
  });

  // ── Empty / non-numeric SSM value → default 90d (defensive parsing) ──
  it('falls back to default 90d retention when the SSM value is empty or non-numeric', async () => {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: 'not-a-number' } });
    s3Mock.on(PutObjectCommand).resolves({ VersionId: 'v-4' });

    const client = createArchiveClient({ nowDate: FROZEN_NOW_FACTORY });
    await client.archive({
      sqsMessageId: 'msg-bad-ret',
      fullDlqMessage: { sqsMessageId: 'msg-bad-ret' },
    });

    const retainUntil = s3Mock.commandCalls(PutObjectCommand)[0]?.args[0].input
      .ObjectLockRetainUntilDate as Date;
    expect(retainUntil.getTime()).toBe(FROZEN_NOW.getTime() + 90 * 86_400_000);
  });

  // ── archiveS3Url shape and VersionId propagation ──────────────────────
  it('returns archiveS3Url shaped s3://{bucket}/{key} and propagates VersionId from S3', async () => {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: '90' } });
    s3Mock.on(PutObjectCommand).resolves({ VersionId: 'abc-def-version' });

    const client = createArchiveClient({ nowDate: FROZEN_NOW_FACTORY });
    const result = await client.archive({
      sqsMessageId: 'msg-vid',
      fullDlqMessage: { sqsMessageId: 'msg-vid' },
    });

    expect(result.archiveS3Url).toBe(`s3://${BUCKET}/2026/05/09/msg-vid.json`);
    expect(result.versionId).toBe('abc-def-version');
    expect(result.bucket).toBe(BUCKET);
    expect(result.key).toBe('2026/05/09/msg-vid.json');
  });

  // ── Missing VersionId is an error (Versioning is required by design) ─
  it('throws when S3 returns no VersionId (Versioning is required by design line 905/914)', async () => {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: '90' } });
    s3Mock.on(PutObjectCommand).resolves({ VersionId: undefined });

    const client = createArchiveClient({ nowDate: FROZEN_NOW_FACTORY });
    await expect(
      client.archive({
        sqsMessageId: 'msg-no-version',
        fullDlqMessage: { sqsMessageId: 'msg-no-version' },
      }),
    ).rejects.toThrow(/VersionId/);
  });

  // ── Missing env vars produce clear failures ──────────────────────────
  it('throws with a clear error mentioning DLQ_ARCHIVE_BUCKET_NAME when the bucket env var is unset', async () => {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: '90' } });
    s3Mock.on(PutObjectCommand).resolves({ VersionId: 'v-1' });
    delete process.env.DLQ_ARCHIVE_BUCKET_NAME;

    const client = createArchiveClient({ nowDate: FROZEN_NOW_FACTORY });
    await expect(
      client.archive({
        sqsMessageId: 'msg-no-bucket',
        fullDlqMessage: { sqsMessageId: 'msg-no-bucket' },
      }),
    ).rejects.toThrow(/DLQ_ARCHIVE_BUCKET_NAME/);
  });

  it('throws with a clear error mentioning DLQ_ARCHIVE_KMS_KEY_ID when the KMS env var is unset', async () => {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: '90' } });
    s3Mock.on(PutObjectCommand).resolves({ VersionId: 'v-1' });
    delete process.env.DLQ_ARCHIVE_KMS_KEY_ID;

    const client = createArchiveClient({ nowDate: FROZEN_NOW_FACTORY });
    await expect(
      client.archive({
        sqsMessageId: 'msg-no-kms',
        fullDlqMessage: { sqsMessageId: 'msg-no-kms' },
      }),
    ).rejects.toThrow(/DLQ_ARCHIVE_KMS_KEY_ID/);
  });

  // ── DOES NOT call DeleteObject (IAM denies it; defense in depth) ─────
  it('NEVER issues DeleteObjectCommand for any archive flow (design line 894: s3:DeleteObject denied)', async () => {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: '90' } });
    s3Mock.on(PutObjectCommand).resolves({ VersionId: 'v-1' });

    const client = createArchiveClient({ nowDate: FROZEN_NOW_FACTORY });
    await client.archive({
      sqsMessageId: 'msg-no-delete',
      fullDlqMessage: { sqsMessageId: 'msg-no-delete' },
    });

    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(0);
  });

  it("source file does not import or reference DeleteObjectCommand (defense-in-depth: 's3:DeleteObject' is denied)", () => {
    // A code-level grep complement to the runtime check above. The IAM
    // and Bucket Policy already deny DeleteObject (design line 894), but
    // the code MUST also not contain the call so that any accidental
    // future regression fails type-check + grep before reaching IAM.
    const sourcePath = fileURLToPath(new URL('./archive.ts', import.meta.url));
    const source = readFileSync(sourcePath, 'utf8');
    expect(source).not.toMatch(/DeleteObjectCommand/);
  });

  // ── Determinism: same nowDate + same input → same retention ──────────
  it('is deterministic on retention given the same nowDate and same input', async () => {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: '90' } });
    s3Mock.on(PutObjectCommand).resolves({ VersionId: 'v-1' });

    const client = createArchiveClient({ nowDate: FROZEN_NOW_FACTORY });
    await client.archive({
      sqsMessageId: 'msg-det-1',
      fullDlqMessage: { sqsMessageId: 'msg-det-1' },
    });
    await client.archive({
      sqsMessageId: 'msg-det-2',
      fullDlqMessage: { sqsMessageId: 'msg-det-2' },
    });

    const calls = s3Mock.commandCalls(PutObjectCommand);
    expect(calls).toHaveLength(2);
    const r1 = calls[0]?.args[0].input.ObjectLockRetainUntilDate as Date;
    const r2 = calls[1]?.args[0].input.ObjectLockRetainUntilDate as Date;
    expect(r1.getTime()).toBe(r2.getTime());
  });

  // ── UTC date components (cross-region consistency) ───────────────────
  it('uses UTC date components for the key path regardless of host timezone', async () => {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: '90' } });
    s3Mock.on(PutObjectCommand).resolves({ VersionId: 'v-1' });

    // 00:30 UTC on 2026-01-01 — in any negative-UTC-offset zone the local
    // date would still be 2025-12-31, but UTC components MUST yield 2026/01/01.
    const earlyUtc = new Date('2026-01-01T00:30:00Z');
    const client = createArchiveClient({ nowDate: () => earlyUtc });
    await client.archive({
      sqsMessageId: 'msg-utc',
      fullDlqMessage: { sqsMessageId: 'msg-utc' },
    });

    const input = s3Mock.commandCalls(PutObjectCommand)[0]?.args[0].input;
    expect(input?.Key).toBe('2026/01/01/msg-utc.json');
  });

  // ── Single-digit month and day are zero-padded ───────────────────────
  it('zero-pads single-digit month and day in the key (yyyy/MM/dd format)', async () => {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: '90' } });
    s3Mock.on(PutObjectCommand).resolves({ VersionId: 'v-1' });

    // 2026-03-04 → must serialize as "2026/03/04/...".
    const client = createArchiveClient({
      nowDate: () => new Date('2026-03-04T08:00:00Z'),
    });
    await client.archive({
      sqsMessageId: 'msg-pad',
      fullDlqMessage: { sqsMessageId: 'msg-pad' },
    });

    const input = s3Mock.commandCalls(PutObjectCommand)[0]?.args[0].input;
    expect(input?.Key).toBe('2026/03/04/msg-pad.json');
  });

  // ── DI: an injected S3Client is used end-to-end ─────────────────────
  it('uses an injected S3Client when provided (DI seam for handler composition)', async () => {
    const localClient = new S3Client({ region: 'us-east-1' });
    const localMock = mockClient(localClient);
    localMock.on(PutObjectCommand).resolves({ VersionId: 'inj-1' });
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: '90' } });

    const archiveClient = createArchiveClient({
      client: localClient,
      nowDate: FROZEN_NOW_FACTORY,
    });
    const result = await archiveClient.archive({
      sqsMessageId: 'msg-di',
      fullDlqMessage: { sqsMessageId: 'msg-di' },
    });

    expect(result.versionId).toBe('inj-1');
    expect(localMock.commandCalls(PutObjectCommand)).toHaveLength(1);
    // The default singleton must NOT have been used.
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  // ── S3 SDK error propagates verbatim (handler converts to retry) ────
  it('propagates S3 SDK errors verbatim so the Powertools idempotency wrapper sees the failure', async () => {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: '90' } });
    const sdkError = Object.assign(new Error('boom'), {
      name: 'InternalError',
    }) as unknown as S3ServiceException;
    s3Mock.on(PutObjectCommand).rejects(sdkError);

    const client = createArchiveClient({ nowDate: FROZEN_NOW_FACTORY });
    await expect(
      client.archive({
        sqsMessageId: 'msg-err',
        fullDlqMessage: { sqsMessageId: 'msg-err' },
      }),
    ).rejects.toThrow(/boom/);
  });
});
