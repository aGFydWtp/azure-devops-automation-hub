/**
 * ArchiveStack のユニットテスト。
 *
 * 検証範囲:
 * - S3 Archive Bucket(`event-router-{env}-dlq-archive`、Versioning 有効、
 *   ObjectLockEnabled=true、デフォルト retention=90d / Mode=COMPLIANCE)
 * - KMS CMK(archive 用、alias `alias/event-router-{env}-dlq-archive`、
 *   key rotation 有効、RemovalPolicy=Retain)
 * - SSE-KMS 暗号化(bucket key enabled で KMS API call 削減)
 * - PublicAccessBlockConfiguration(4 フィールドすべて true)
 * - enforceSSL: 非 HTTPS Deny が Bucket Policy に追加される
 * - Bucket Policy で `s3:DeleteObject` + `s3:DeleteObjectVersion` を全 principal Deny
 * - Lifecycle 3 ステージ:
 *   - 30d 後 GLACIER_IR(GLACIER_INSTANT_RETRIEVAL) へ
 *   - 180d 後 DEEP_ARCHIVE へ
 *   - 365d 後 Expire
 * - DeletionPolicy=Retain / UpdateReplacePolicy=Retain(Bucket / KMS Key 共)
 * - env 分離: dev / staging / prod の bucket 名 + KMS alias
 * - synth purity(AWS API / 認証情報非依存)
 *
 * Spec anchors:
 * - design.md L184(S3 Archive 概要表: バケット名、retention 90d、Lifecycle 3 ステージ、s3:DeleteObject 全拒否)
 * - design.md L217(File Structure Plan: archive-stack.ts の責務)
 * - design.md L539(Object Lock COMPLIANCE は root account でも DeleteObject 不可)
 * - design.md L905(archive cardinality = exactly-once at sqsMessageId level + 旧 version 保持)
 * - design.md L1305(`ObjectLockMode=COMPLIANCE` がセットされる仕様根拠)
 * - design.md L1319(archive 不変性 E2E)
 * - design.md L1347(IAM + Bucket Policy の二重ガード)
 * - requirements.md Req 7.1, 7.2, 7.4, 10.1, 10.7, 10.8
 *
 * Observable: `cdk synth` テンプレートに `ObjectLockEnabled: true`、`Mode: COMPLIANCE`、
 * `Days: 90`、Bucket Policy の `Deny s3:DeleteObject *`、Lifecycle 3 ステージが含まれる。
 */

import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { ArchiveStack } from './archive-stack.js';
import type { EnvironmentSlug } from './route-registry.js';

function makeStack(env: EnvironmentSlug = 'dev'): ArchiveStack {
  const app = new App();
  return new ArchiveStack(app, `event-router-${env}-archive`, {
    env: { account: '123456789012', region: 'us-east-1' },
    environmentSlug: env,
  });
}

describe('ArchiveStack — synth purity (design.md L1126-1130)', () => {
  it('synthesizes without AWS API access (no credentials needed)', () => {
    const orig = {
      AWS_PROFILE: process.env.AWS_PROFILE,
      AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID,
    };
    delete process.env.AWS_ACCESS_KEY_ID;
    process.env.AWS_PROFILE = 'invalid-test-profile-does-not-exist';
    try {
      expect(() => makeStack('dev')).not.toThrow();
      expect(() => Template.fromStack(makeStack('dev'))).not.toThrow();
    } finally {
      if (orig.AWS_PROFILE === undefined) delete process.env.AWS_PROFILE;
      else process.env.AWS_PROFILE = orig.AWS_PROFILE;
      if (orig.AWS_ACCESS_KEY_ID === undefined) delete process.env.AWS_ACCESS_KEY_ID;
      else process.env.AWS_ACCESS_KEY_ID = orig.AWS_ACCESS_KEY_ID;
    }
  });
});

describe('ArchiveStack — KMS CMK (design.md L184, L628, Req 7.4, 10.8)', () => {
  it('emits exactly one KMS Key with rotation enabled', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const keys = tpl.findResources('AWS::KMS::Key');
    expect(Object.keys(keys)).toHaveLength(1);
    tpl.hasResourceProperties(
      'AWS::KMS::Key',
      Match.objectLike({
        EnableKeyRotation: true,
      }),
    );
  });

  it('KMS Key has DeletionPolicy=Retain and UpdateReplacePolicy=Retain (Req 10.8)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const keys = tpl.findResources('AWS::KMS::Key');
    const entries = Object.values(keys);
    expect(entries).toHaveLength(1);
    const [key] = entries;
    expect((key as Record<string, unknown>).DeletionPolicy).toBe('Retain');
    expect((key as Record<string, unknown>).UpdateReplacePolicy).toBe('Retain');
  });

  it('emits a KMS Alias `alias/event-router-dev-dlq-archive` for the archive key', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties('AWS::KMS::Alias', {
      AliasName: 'alias/event-router-dev-dlq-archive',
    });
  });
});

describe('ArchiveStack — S3 Bucket core properties (design.md L184, Req 7.4, 10.8)', () => {
  it('emits exactly one S3 Bucket', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const buckets = tpl.findResources('AWS::S3::Bucket');
    expect(Object.keys(buckets)).toHaveLength(1);
  });

  it('bucket name matches `event-router-dev-dlq-archive` (env-partitioned)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties(
      'AWS::S3::Bucket',
      Match.objectLike({
        BucketName: 'event-router-dev-dlq-archive',
      }),
    );
  });

  it('bucket has Versioning=Enabled (design.md L184, Object Lock requires versioning)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties(
      'AWS::S3::Bucket',
      Match.objectLike({
        VersioningConfiguration: { Status: 'Enabled' },
      }),
    );
  });

  it('bucket has DeletionPolicy=Retain and UpdateReplacePolicy=Retain (Req 10.8)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const buckets = tpl.findResources('AWS::S3::Bucket');
    const entries = Object.values(buckets);
    expect(entries).toHaveLength(1);
    const [bucket] = entries;
    expect((bucket as Record<string, unknown>).DeletionPolicy).toBe('Retain');
    expect((bucket as Record<string, unknown>).UpdateReplacePolicy).toBe('Retain');
  });

  it('bucket blocks all public access (4 fields all true)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties(
      'AWS::S3::Bucket',
      Match.objectLike({
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
      }),
    );
  });

  it('bucket uses SSE-KMS encryption with the archive KMS key + bucket key enabled', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties(
      'AWS::S3::Bucket',
      Match.objectLike({
        BucketEncryption: {
          ServerSideEncryptionConfiguration: Match.arrayWith([
            Match.objectLike({
              BucketKeyEnabled: true,
              ServerSideEncryptionByDefault: Match.objectLike({
                SSEAlgorithm: 'aws:kms',
                // KMSMasterKeyID is a CFN ref token to the KMS Key — assert presence only.
                KMSMasterKeyID: Match.anyValue(),
              }),
            }),
          ]),
        },
      }),
    );
  });
});

describe('ArchiveStack — Object Lock COMPLIANCE 90d (design.md L184, L539, L1305, Req 7.4)', () => {
  it('bucket has ObjectLockEnabled=true at creation (irreversible)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties(
      'AWS::S3::Bucket',
      Match.objectLike({
        ObjectLockEnabled: true,
      }),
    );
  });

  it('bucket has default retention Mode=COMPLIANCE Days=90', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties(
      'AWS::S3::Bucket',
      Match.objectLike({
        ObjectLockConfiguration: {
          ObjectLockEnabled: 'Enabled',
          Rule: {
            DefaultRetention: {
              Mode: 'COMPLIANCE',
              Days: 90,
            },
          },
        },
      }),
    );
  });
});

describe('ArchiveStack — Lifecycle 3 stages (design.md L184, Req 7.4)', () => {
  it('has Lifecycle rule transitioning to GLACIER_IR after 30 days', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties(
      'AWS::S3::Bucket',
      Match.objectLike({
        LifecycleConfiguration: {
          Rules: Match.arrayWith([
            Match.objectLike({
              Status: 'Enabled',
              Transitions: Match.arrayWith([
                Match.objectLike({
                  StorageClass: 'GLACIER_IR',
                  TransitionInDays: 30,
                }),
              ]),
            }),
          ]),
        },
      }),
    );
  });

  it('has Lifecycle rule transitioning to DEEP_ARCHIVE after 180 days', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties(
      'AWS::S3::Bucket',
      Match.objectLike({
        LifecycleConfiguration: {
          Rules: Match.arrayWith([
            Match.objectLike({
              Status: 'Enabled',
              Transitions: Match.arrayWith([
                Match.objectLike({
                  StorageClass: 'DEEP_ARCHIVE',
                  TransitionInDays: 180,
                }),
              ]),
            }),
          ]),
        },
      }),
    );
  });

  it('has Lifecycle rule expiring objects after 365 days', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties(
      'AWS::S3::Bucket',
      Match.objectLike({
        LifecycleConfiguration: {
          Rules: Match.arrayWith([
            Match.objectLike({
              Status: 'Enabled',
              ExpirationInDays: 365,
            }),
          ]),
        },
      }),
    );
  });

  it('Lifecycle has exactly 3 rules (no more, no less)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const buckets = tpl.findResources('AWS::S3::Bucket');
    const [bucket] = Object.values(buckets);
    const props = (bucket as { Properties: { LifecycleConfiguration?: { Rules: unknown[] } } })
      .Properties;
    expect(props.LifecycleConfiguration).toBeDefined();
    expect(props.LifecycleConfiguration?.Rules).toHaveLength(3);
  });
});

describe('ArchiveStack — Bucket Policy DENY s3:DeleteObject (design.md L184, L1347, Req 7.4)', () => {
  it('Bucket Policy denies s3:DeleteObject + s3:DeleteObjectVersion for ALL principals (defense-in-depth)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Deny',
            Action: Match.arrayWith(['s3:DeleteObject', 's3:DeleteObjectVersion']),
            Principal: { AWS: '*' },
          }),
        ]),
      },
    });
  });

  it('Bucket Policy denies non-HTTPS access (enforceSSL)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    // CDK's `enforceSSL` adds a Deny statement for `aws:SecureTransport: false`.
    tpl.hasResourceProperties('AWS::S3::BucketPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: 'Deny',
            Condition: Match.objectLike({
              Bool: { 'aws:SecureTransport': 'false' },
            }),
          }),
        ]),
      },
    });
  });
});

describe('ArchiveStack — public field exposure (downstream stack wiring, queue-stack 5.6)', () => {
  it('exposes archiveBucket and archiveKey as public readonly fields', () => {
    const stack = makeStack('dev');
    expect(stack.archiveBucket).toBeDefined();
    expect(stack.archiveKey).toBeDefined();
    // bucketArn / keyArn are CFN tokens at synth time — assert the fields are
    // readable handles (compile-time contract for downstream IAM grant).
    expect(stack.archiveBucket.bucketArn).toBeDefined();
    expect(stack.archiveKey.keyArn).toBeDefined();
  });
});

describe('ArchiveStack — env partitioning (Requirements 10.5, 10.9)', () => {
  it('staging env produces `event-router-staging-dlq-archive` bucket + KMS alias', () => {
    const tpl = Template.fromStack(makeStack('staging'));
    tpl.hasResourceProperties(
      'AWS::S3::Bucket',
      Match.objectLike({ BucketName: 'event-router-staging-dlq-archive' }),
    );
    tpl.hasResourceProperties('AWS::KMS::Alias', {
      AliasName: 'alias/event-router-staging-dlq-archive',
    });
  });

  it('prod env produces `event-router-prod-dlq-archive` bucket + KMS alias', () => {
    const tpl = Template.fromStack(makeStack('prod'));
    tpl.hasResourceProperties(
      'AWS::S3::Bucket',
      Match.objectLike({ BucketName: 'event-router-prod-dlq-archive' }),
    );
    tpl.hasResourceProperties('AWS::KMS::Alias', {
      AliasName: 'alias/event-router-prod-dlq-archive',
    });
  });
});
