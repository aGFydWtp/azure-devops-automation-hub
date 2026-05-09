/**
 * StorageStack — DynamoDB(Idempotency / Attempt Log)+ SSM `String` シェルを束ねる
 * CloudFormation Stack。
 *
 * ## SoT
 * - design.md L218(`storage-stack.ts` = DynamoDB Idempotency Table(Router/Dispatcher/Notifier 共有)
 *   + DynamoDB Dispatch Attempt Log Table + SSM `String` シェル(SecureString は管理外))
 * - design.md L928-956(Idempotency Table: schema, key prefix 戦略, TTL, RETAIN)
 * - design.md L958-977(Attempt Log Table: PK=correlationId, IAM 役割分離, RETAIN)
 * - design.md L1002-1043(SSM Parameter Store 棚卸し表)
 * - requirements.md Req 1.7(共有シークレット値変更を SSM 更新だけで適用)
 *   — SSM パスを CDK で空シェルとして用意し、bootstrap 順序の起点を作る
 * - requirements.md Req 4.3(dedup 記録 TTL)
 * - requirements.md Req 10.1(IaC 単一経路でのリソース作成)
 * - requirements.md Req 10.3(SSM Parameter Store 一元管理)
 * - requirements.md Req 10.5(`/event-router/{env}/...` 階層分離)
 * - requirements.md Req 10.8(再デプロイで dedup 記録 / DLQ メッセージを破壊しない
 *   = 本 Stack の DDB は `RemovalPolicy.RETAIN`)
 *
 * ## スコープ境界(本 Stack が **作成しない** もの)
 *
 * 設計表(design.md L1011-1013)には次の SSM `String` パラメータも列挙されている:
 *   - `/event-router/{env}/sqs/main-queue-url` …… queue-stack(task 5.6)が所有
 *   - `/event-router/{env}/sqs/dlq-url`         …… queue-stack(task 5.6)が所有
 *   - `/event-router/{env}/notifications/failure-topic-arn` …… queue-stack(task 5.6)が所有
 *
 * これらは「自参照」(自スタック内で生成した SQS / SNS の ARN/URL を `stringValue` に束縛する)
 * パラメータであり、リソースを所有するスタックが同 Stack 内で `StringParameter` を一緒に
 * 作るのが正しい責務分割(Stack 間の cross-stack reference を避ける)。
 *
 * `storage-stack` は **値が事前に決定する設定値シェル**(initial value 確定の TTL や上限
 * カウント)のみを作成し、**他スタックが所有するリソースの ARN/URL シェル**は作成しない。
 * これにより storage-stack のデプロイは queue-stack / webhook-stack のデプロイと依存関係を
 * 持たず(初回 deploy 時 storage が先行可能)、bootstrap 順序が単純になる。
 *
 * `SecureString`(`/event-router/{env}/auth/shared-secret`、design.md L1006)は CFN 仕様上
 * `AWS::SSM::Parameter` で `Type=SecureString` を生成不可なため、本 Stack でも作成しない。
 * 運用者が `docs/operations.md` の bootstrap 手順で `aws ssm put-parameter` 経由で登録する
 * (design.md L1027-1041 の 3 ステップ)。
 *
 * ## 不変条件
 *
 * - DDB Table の `removalPolicy` は **必ず RETAIN**(Req 10.8 / design.md L943, L971)。
 *   `cdk destroy` してもユーザデータ(dedup 記録 / 試行ログ)を失わない。
 * - DDB Table の TTL 属性名は **必ず `expiration`**(Powertools Idempotency 既定)。
 *   ハードコードを避けるため定数化。
 * - SSM `parameterName` は `SsmPaths.*` 経由でのみ算出(env 分離規約 Req 10.5 を侵食しない)。
 */

import { RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { AttributeType, BillingMode, type ITable, Table } from 'aws-cdk-lib/aws-dynamodb';
import { type IStringParameter, StringParameter } from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import type { EnvironmentSlug } from './route-registry.js';
import { SsmPaths } from './shared/ssm-paths.js';

/**
 * DynamoDB の TTL 属性名(Powertools Idempotency 既定)。
 * Idempotency / AttemptLog 双方で同じ属性名を使うため定数化。
 *
 * design.md L936(Idempotency Table: TTL 属性 = `expiration`)
 * design.md L968(AttemptLog Table: 属性 `expiration`(TTL 属性))
 */
const TTL_ATTRIBUTE_NAME = 'expiration' as const;

/**
 * StorageStack 構築時に必要な追加プロパティ。
 *
 * `environmentSlug` は dev / staging / prod の 3 値固定(`EnvironmentSlug` 型で
 * TypeScript レベルで誤入力を排除)。SSM パス命名と DDB テーブル名 prefix の双方の
 * 派生元として使う。
 */
export interface StorageStackProps extends StackProps {
  readonly environmentSlug: EnvironmentSlug;
}

/**
 * StorageStack — DynamoDB Idempotency / Attempt Log Table + SSM String シェル。
 *
 * 公開フィールドは下流 Stack(queue-stack / webhook-stack)が IAM grant や
 * Lambda 環境変数注入のために参照する。`ITable` / `IStringParameter` 型で公開し、
 * 詳細実装(`Table` / `StringParameter`)を隠蔽する。
 */
export class StorageStack extends Stack {
  /** Router / Dispatcher / Notifier 共有の dedup レコード保存テーブル。 */
  public readonly idempotencyTable: ITable;
  /** Dispatcher の試行履歴 + DLQ Notifier の通知 enrich 用 Read 源テーブル。 */
  public readonly attemptLogTable: ITable;

  /** Router 側 dedup TTL(秒)。初期 21600 = 6h(design.md L1007)。 */
  public readonly routerTtlParam: IStringParameter;
  /** Dispatcher 側 dedup TTL(秒)。初期 1209600 = 14d(design.md L1008、SQS retention 上限と等価)。 */
  public readonly dispatcherTtlParam: IStringParameter;
  /** Notifier 側 dedup TTL(秒)。初期 1209600 = 14d(design.md L1009)。 */
  public readonly notifierTtlParam: IStringParameter;
  /** Attempt Log Table TTL(秒)。初期 1209600 = 14d(design.md L1010)。 */
  public readonly attemptLogTtlParam: IStringParameter;
  /** Dispatcher の throttle 再 enqueue 上限。初期 20(design.md L1017, L998)。 */
  public readonly maxThrottleAttemptsParam: IStringParameter;
  /** Notifier 1 起動あたりの ReceiveMessage 件数。初期 10(design.md L1014)。 */
  public readonly notifierReceiveMaxMessagesParam: IStringParameter;
  /** Notifier の VisibilityTimeout(秒)。初期 120(design.md L1015、archive-first 4 ステップ予算)。 */
  public readonly notifierReceiveVisibilityTimeoutSecondsParam: IStringParameter;
  /** S3 Archive Bucket Object Lock retention 日数。初期 90(design.md L1016)。 */
  public readonly dlqArchiveLockRetentionDaysParam: IStringParameter;

  constructor(scope: Construct, id: string, props: StorageStackProps) {
    super(scope, id, props);

    const env = props.environmentSlug;

    // ─────────────────────────────────────────────────────────────────────
    // DynamoDB Idempotency Table — Router / Dispatcher / Notifier 共有
    //
    // design.md L928-956:
    //   - PK = `id`(Powertools Idempotency 既定)
    //   - TTL 属性 = `expiration`、状態属性 = `status`、結果属性 = `data`(動的属性)
    //   - key prefix 戦略で 3 主体を名前空間分離(`router|` / `dispatcher|` / `notifier|`)
    //   - On-demand キャパシティ
    //   - RemovalPolicy = RETAIN(Req 10.8、再デプロイで破壊しない)
    //
    // 注: `keyPrefix` は本 Stack では宣言しない(`shared/src/idempotency-config.ts` の
    // factory が runtime に role から導出。design.md L952、`scripts/check-idempotency-prefix.sh`
    // で factory 外露出を CI gate)。
    // ─────────────────────────────────────────────────────────────────────
    this.idempotencyTable = new Table(this, 'IdempotencyTable', {
      tableName: `event-router-${env}-idempotency`,
      partitionKey: { name: 'id', type: AttributeType.STRING },
      timeToLiveAttribute: TTL_ATTRIBUTE_NAME,
      billingMode: BillingMode.PAY_PER_REQUEST,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // ─────────────────────────────────────────────────────────────────────
    // DynamoDB Dispatch Attempt Log Table — Dispatcher 試行ログ
    //
    // design.md L958-977:
    //   - PK = `correlationId`(Service Hook の `subscriptionId:notificationId`)
    //   - 属性 `eventType` / `status` / `buildId` / `lastFailureReason` /
    //     `lastAttemptAt` / `attemptCount` / `firstReceivedAt` / `expiration`(TTL)
    //   - 用途:(a) Dispatcher reconciliation gate
    //          (b) DLQ Notifier の SNS 通知 enrich Read 源
    //   - On-demand キャパシティ
    //   - RemovalPolicy = RETAIN(Req 10.8)
    // ─────────────────────────────────────────────────────────────────────
    this.attemptLogTable = new Table(this, 'AttemptLogTable', {
      tableName: `event-router-${env}-attempt-log`,
      partitionKey: { name: 'correlationId', type: AttributeType.STRING },
      timeToLiveAttribute: TTL_ATTRIBUTE_NAME,
      billingMode: BillingMode.PAY_PER_REQUEST,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // ─────────────────────────────────────────────────────────────────────
    // SSM `String` shells — 設定値が事前確定するパラメータ群。
    //
    // 値は design.md L1007-1017 の表に従って初期値固定。運用変更は AWS CLI
    // (`aws ssm put-parameter --overwrite`)で値だけ更新するワークフロー(Req 1.7、10.3)。
    //
    // SecureString(L1006: `auth/shared-secret`)と自参照型 String(L1011-1013:
    // `sqs/main-queue-url`、`sqs/dlq-url`、`notifications/failure-topic-arn`)は
    // 本 Stack のスコープ外(クラス JSDoc 参照)。
    // ─────────────────────────────────────────────────────────────────────

    this.routerTtlParam = new StringParameter(this, 'RouterTtlParam', {
      parameterName: SsmPaths.routerIdempotencyTtl(env),
      stringValue: '21600',
      description:
        'Router-side Powertools Idempotency TTL (seconds). Initial 6h covers Service Hook 408/502/503/504 retry window with margin.',
    });

    this.dispatcherTtlParam = new StringParameter(this, 'DispatcherTtlParam', {
      parameterName: SsmPaths.dispatcherIdempotencyTtl(env),
      stringValue: '1209600',
      description:
        'Dispatcher-side Powertools Idempotency TTL (seconds). Initial 14d = SQS MessageRetentionPeriod max (Req 4.2/4.4/9.4 contract: must NOT go below).',
    });

    this.notifierTtlParam = new StringParameter(this, 'NotifierTtlParam', {
      parameterName: SsmPaths.notifierIdempotencyTtl(env),
      stringValue: '1209600',
      description:
        'Notifier-side Powertools Idempotency TTL (seconds). Initial 14d, dedups multi-fire DLQ Receive bursts.',
    });

    this.attemptLogTtlParam = new StringParameter(this, 'AttemptLogTtlParam', {
      parameterName: SsmPaths.attemptLogTtl(env),
      stringValue: '1209600',
      description:
        'Dispatch Attempt Log Table TTL (seconds). Initial 14d, aligned with SQS MessageRetentionPeriod.',
    });

    this.maxThrottleAttemptsParam = new StringParameter(this, 'MaxThrottleAttemptsParam', {
      parameterName: SsmPaths.dispatcherMaxThrottleAttempts(env),
      stringValue: '20',
      description:
        'Dispatcher throttle re-enqueue ceiling. Above this count, message is treated as terminal and accumulates toward maxReceiveCount=10 -> DLQ.',
    });

    this.notifierReceiveMaxMessagesParam = new StringParameter(
      this,
      'NotifierReceiveMaxMessagesParam',
      {
        parameterName: SsmPaths.notifierReceiveMaxMessages(env),
        stringValue: '10',
        description:
          'Notifier ReceiveMessage MaxNumberOfMessages per invocation. Initial 10 (SQS API max).',
      },
    );

    this.notifierReceiveVisibilityTimeoutSecondsParam = new StringParameter(
      this,
      'NotifierReceiveVisibilityTimeoutSecondsParam',
      {
        parameterName: SsmPaths.notifierReceiveVisibilityTimeoutSeconds(env),
        stringValue: '120',
        description:
          'Notifier per-message VisibilityTimeout (seconds). Initial 120s covers archive-first 4-step S3->SNS->Completed->DeleteMessage budget.',
      },
    );

    this.dlqArchiveLockRetentionDaysParam = new StringParameter(
      this,
      'DlqArchiveLockRetentionDaysParam',
      {
        parameterName: SsmPaths.dlqArchiveLockRetentionDays(env),
        stringValue: '90',
        description:
          'S3 DLQ Archive Object Lock retention (days). Initial 90. COMPLIANCE mode: shortening forbidden, extension only.',
      },
    );
  }
}
