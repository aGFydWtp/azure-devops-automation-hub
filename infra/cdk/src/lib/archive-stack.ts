/**
 * ArchiveStack — DLQ から退避された失敗メッセージの不変保存用 S3 Bucket と
 * その SSE-KMS CMK を束ねる CloudFormation Stack。
 *
 * ## SoT
 * - design.md L184(コンポーネント表: DLQ archive store: バケット名
 *   `event-router-{env}-dlq-archive`、Object Lock retention=90d、Lifecycle:
 *   30 日後 Glacier IR、180 日後 Glacier Deep、365 日後 Expire、
 *   `s3:DeleteObject` は IAM で全 principal 拒否)
 * - design.md L217(File Structure Plan: `archive-stack.ts` =
 *   S3 DLQ Archive Bucket(Versioning + Object Lock COMPLIANCE retention=90d
 *   + KMS CMK + Lifecycle: 30d Glacier IR / 180d Glacier Deep / 365d Expire)
 *   + Bucket Policy(s3:DeleteObject 全拒否 / s3:PutObject は Notifier role のみ))
 * - design.md L539(不変保持要件は S3 Object Lock COMPLIANCE で担保。
 *   COMPLIANCE モードは root account でも DeleteObject 不可)
 * - design.md L905(archive cardinality = exactly-once at sqsMessageId level
 *   + 旧 version 保持の累計、Versioning が必須)
 * - design.md L1305(`ObjectLockMode=COMPLIANCE` がセットされる仕様)
 * - design.md L1319(archive 不変性 E2E: root account でも DeleteObject 不可)
 * - design.md L1347(IAM + Bucket Policy の二重ガード:
 *   Notifier IAM に s3:DeleteObject を付けず、Bucket Policy 側でも全 principal Deny)
 * - requirements.md Req 7.1(DLQ → 通知トピック発火、archive bucket は通知材料源)
 * - requirements.md Req 7.2(DLQ メッセージから情報取得可能、archive が永続調査源)
 * - requirements.md Req 7.4(DLQ 再投入手段 + メッセージは保全 = 不変保持)
 * - requirements.md Req 10.1(IaC 単一経路でのリソース作成)
 * - requirements.md Req 10.7(Notifier への最小権限付与の素地:
 *   本 Stack は bucketArn / keyArn を `IBucket` / `IKey` で公開し、
 *   queue-stack/5.6 がそれを `grantPut` 経由で最小付与する。
 *   `s3:DeleteObject` は Notifier IAM にも Bucket Policy にも与えない)
 * - requirements.md Req 10.8(再デプロイで DLQ メッセージを破壊しない =
 *   Bucket / KMS Key 共に `RemovalPolicy.RETAIN`)
 *
 * ## スコープ境界(本 Stack が **作成しない** もの)
 * - Notifier Lambda 用 IAM Role / Policy(queue-stack 5.6 の責務)
 * - SSM `dlq-archive/lock-retention-days` Parameter(storage-stack 5.3 が所有)
 * - SNS Failure Topic / DLQ / Main Queue(queue-stack 5.6 の責務)
 * - 本 Stack を bin/app.ts に wire する処理(task 5.5/5.6 の責務)
 *
 * ## 不変条件
 * - Bucket / KMS Key の `removalPolicy` は **必ず RETAIN**(Req 10.8)
 * - Object Lock は **作成時に有効化**(後付不可。バケット作成後の有効化は AWS API 上
 *   不可 = `objectLockEnabled: true` を最初から立てる)
 * - Default retention は **COMPLIANCE モード固定 90 日**(design.md L184, L1305)。
 *   GOVERNANCE は root account / 特権 IAM で BypassGovernanceRetention 可能なため
 *   不採用。
 * - Bucket Policy は `s3:DeleteObject` + `s3:DeleteObjectVersion` を **全 principal
 *   Deny**(design.md L1347、Object Lock COMPLIANCE と二重防御)。retention 切れ後の
 *   通常 DELETE 経路も明示的に閉じる。
 * - SSE は KMS-CMK(自管理キー)。Bucket Key 有効で KMS API 呼び出し回数を削減。
 * - Public access はすべて Block(`BlockPublicAccess.BLOCK_ALL`)。
 * - `enforceSSL: true` で非 HTTPS Deny を Bucket Policy に自動付加。
 *
 * ## Lifecycle 構成(design.md L184 の 3 ステージ)
 * - 30 日後: STANDARD → GLACIER_INSTANT_RETRIEVAL
 *   (素早い retrieval を保ったまま storage cost ~50% 削減)
 * - 180 日後: → DEEP_ARCHIVE(冷凍保管、retrieval 12-48h、storage cost 最低)
 * - 365 日後: Expire(オブジェクト削除)
 *
 * 注: Object Lock COMPLIANCE retention=90d があるため、retention 期間中
 * (PutObject から 90 日)は Lifecycle Expiration が動作しても削除されない
 * (S3 仕様: Object Lock retention 中はあらゆる削除より優先)。365d Expire は
 * retention 失効後にのみ実行される。
 */

import { Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { AnyPrincipal, Effect, PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { type IKey, Key } from 'aws-cdk-lib/aws-kms';
import {
  BlockPublicAccess,
  Bucket,
  BucketEncryption,
  type IBucket,
  type LifecycleRule,
  ObjectLockRetention,
  StorageClass,
} from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import type { EnvironmentSlug } from './route-registry.js';

/**
 * ArchiveStack 構築時に必要な追加プロパティ。
 *
 * `environmentSlug` は dev / staging / prod の 3 値固定(`EnvironmentSlug` 型で
 * TypeScript レベルで誤入力を排除)。Bucket 名と KMS alias の双方の派生元として使う。
 */
export interface ArchiveStackProps extends StackProps {
  readonly environmentSlug: EnvironmentSlug;
}

/**
 * ArchiveStack — DLQ Archive Bucket + 専用 KMS CMK。
 *
 * 公開フィールドは下流 Stack(queue-stack 5.6)が IAM grant や Lambda 環境変数
 * 注入のために参照する。`IBucket` / `IKey` 型で公開し、詳細実装(`Bucket` / `Key`)
 * を隠蔽する(downstream は `grantPut` / `grantEncrypt` のみ呼び、削除権限を
 * 構造的に取得不能にする)。
 */
export class ArchiveStack extends Stack {
  /** DLQ から退避されたメッセージ全文(JSON)を不変保存する S3 Bucket。 */
  public readonly archiveBucket: IBucket;
  /** Archive Bucket の SSE-KMS で利用する CMK(rotation 有効、RETAIN)。 */
  public readonly archiveKey: IKey;

  constructor(scope: Construct, id: string, props: ArchiveStackProps) {
    super(scope, id, props);

    const env = props.environmentSlug;

    // ─────────────────────────────────────────────────────────────────────
    // KMS CMK — Archive Bucket SSE 用(design.md L184, L628, Req 7.4, 10.8)
    //
    // - alias 命名: `alias/event-router-{env}-dlq-archive`(env 分離 SoT、Req 10.5)
    // - 自動鍵ローテーション有効(年次)
    // - RemovalPolicy.RETAIN(Req 10.8): cdk destroy / Stack 再生成でも鍵を失わない
    //   = archive bucket の暗号化データへのアクセス継続性を保証
    // ─────────────────────────────────────────────────────────────────────
    this.archiveKey = new Key(this, 'ArchiveKey', {
      alias: `alias/event-router-${env}-dlq-archive`,
      description: `KMS CMK for DLQ archive bucket (${env}) - design.md L184`,
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // ─────────────────────────────────────────────────────────────────────
    // Lifecycle Rules — design.md L184 の 3 ステージ
    //
    // 30d Glacier IR → 180d Deep Archive → 365d Expire
    //
    // Object Lock COMPLIANCE retention=90d との相互作用:
    //   - 30d 時点: GLACIER_IR への transition は Object Lock retention に
    //     干渉しない(storage class 変更のみ。retention は維持)
    //   - 90d 時点: Object Lock default retention 失効
    //   - 180d 時点: DEEP_ARCHIVE への transition(同上)
    //   - 365d 時点: Expire(retention 失効済のため削除可能。Bucket Policy の
    //     s3:DeleteObject Deny は **principal=*(認証済 API call)** に対する
    //     ものであり、Lifecycle Expiration は S3 service 自体が実行するため
    //     Bucket Policy の評価対象外 = Lifecycle Expire は動作する)
    // ─────────────────────────────────────────────────────────────────────
    const lifecycleRules: LifecycleRule[] = [
      {
        id: 'glacier-ir-after-30d',
        enabled: true,
        transitions: [
          {
            storageClass: StorageClass.GLACIER_INSTANT_RETRIEVAL,
            transitionAfter: Duration.days(30),
          },
        ],
      },
      {
        id: 'deep-archive-after-180d',
        enabled: true,
        transitions: [
          {
            storageClass: StorageClass.DEEP_ARCHIVE,
            transitionAfter: Duration.days(180),
          },
        ],
      },
      {
        id: 'expire-after-365d',
        enabled: true,
        expiration: Duration.days(365),
      },
    ];

    // ─────────────────────────────────────────────────────────────────────
    // S3 Archive Bucket — DLQ から退避された失敗メッセージの不変保存
    //
    // design.md L184 / L539 / L905 / L1305:
    //   - bucketName: `event-router-{env}-dlq-archive`(env 分離、Req 10.5)
    //   - versioned: true(Object Lock の前提条件 + 旧版保持で再投入時の調査記録)
    //   - objectLockEnabled: true(バケット作成時のみ有効化可能 = 不可逆)
    //   - objectLockDefaultRetention: COMPLIANCE 90d(root account でも削除不可)
    //   - encryption: KMS-CMK(自管理キー)+ bucketKeyEnabled で API call 削減
    //   - blockPublicAccess: BLOCK_ALL(4 フィールド全 true)
    //   - enforceSSL: true(非 HTTPS Deny を Bucket Policy に自動付加)
    //   - removalPolicy: RETAIN(Req 10.8、再デプロイで DLQ メッセージ破壊禁止)
    // ─────────────────────────────────────────────────────────────────────
    const bucket = new Bucket(this, 'ArchiveBucket', {
      bucketName: `event-router-${env}-dlq-archive`,
      versioned: true,
      objectLockEnabled: true,
      objectLockDefaultRetention: ObjectLockRetention.compliance(Duration.days(90)),
      encryption: BucketEncryption.KMS,
      encryptionKey: this.archiveKey,
      bucketKeyEnabled: true,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules,
    });

    // ─────────────────────────────────────────────────────────────────────
    // Bucket Policy: defense-in-depth — DENY s3:DeleteObject* for ALL principals
    //
    // design.md L184 / L1347:
    //   - Object Lock COMPLIANCE retention=90d は retention 期間中の削除を AWS 側で
    //     完全拒否する(root account でも不可)が、retention 失効後(91 日目以降〜
    //     365d Expire まで)は通常 DELETE が AWS 側では許可される。
    //   - その期間中も誤削除 / 悪意ある削除を防ぐため、Bucket Policy で全 principal
    //     に対し `s3:DeleteObject` + `s3:DeleteObjectVersion` を Deny する。
    //   - `Notifier IAM` 側にも DeleteObject 権限を付与しない(構造的閉鎖)。
    //
    // Lifecycle Expiration(365d)は S3 サービス自体が実行するため、本 Bucket Policy
    // の評価対象外で動作する(認証済 IAM principal の API call とは別経路)。
    // ─────────────────────────────────────────────────────────────────────
    bucket.addToResourcePolicy(
      new PolicyStatement({
        sid: 'DenyDeleteObjectAndVersionForAllPrincipals',
        effect: Effect.DENY,
        principals: [new AnyPrincipal()],
        actions: ['s3:DeleteObject', 's3:DeleteObjectVersion'],
        resources: [bucket.arnForObjects('*')],
      }),
    );

    this.archiveBucket = bucket;
  }
}
