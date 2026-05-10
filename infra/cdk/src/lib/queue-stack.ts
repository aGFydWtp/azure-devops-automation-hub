/**
 * QueueStack — SQS Main Queue / DLQ + Dispatcher Lambda + DLQ Notifier Lambda +
 * EventBridge Scheduler + SNS Failure Topic + CloudWatch DLQ Depth Alarm +
 * RouteValidator Custom Resource を束ねる CloudFormation Stack。
 *
 * Phase 5 の最終 Stack。Storage / Archive を上流依存として受け取り、Webhook 側へは
 * `mainQueue` を公開する(下流 Stack が IAM grant の対象として参照)。
 *
 * ## SoT
 * - design.md L213-217(File Structure Plan: `queue-stack.ts` の責務 =
 *   SQS Main Queue + DLQ + Dispatcher Lambda + DLQ Notifier Lambda +
 *   EventBridge Scheduler + SNS Failure Topic + DLQ Depth Alarm + IAM)
 * - design.md L740-787(Dispatcher Lambda — IAM + reserved concurrency=5 + batch contract)
 * - design.md L869-925(DLQ Notifier — archive-first 4 step, IAM, Scheduler rate(1 minute), SNS)
 * - design.md L980-1000(SQS Main / DLQ — retention 14d, VT 60s, maxReceiveCount=10)
 * - design.md L37(`logicalRouteId → projectName` SoT は CDK Route Registry。
 *   IAM Resource は `buildProjectArnsForEnv` で派生)
 * - design.md L894 / L1347(Notifier IAM に `s3:DeleteObject` を **付与しない** 二重防御)
 * - design.md L975(DLQ Notifier の Attempt Log アクセスは **GetItem のみ**)
 * - requirements.md Req 5.4(規定回数の再試行後 5xx で Service Hook に委譲)
 * - requirements.md Req 6.1(キューから取り出してジョブランナー起動 = Dispatcher)
 * - requirements.md Req 6.3(throttle/一過性エラーで可視性維持 + 規定回数再試行)
 * - requirements.md Req 6.4(規定回数の再試行後 DLQ 送出)
 * - requirements.md Req 7.1(DLQ 到着で SNS 発火)
 * - requirements.md Req 7.2(DLQ から最低限の情報取得可能)
 * - requirements.md Req 7.3(DLQ 滞留件数メトリクス)
 * - requirements.md Req 7.4(再投入手段 + メッセージ保全)
 * - requirements.md Req 9.2(非同期キューでバッファリング)
 * - requirements.md Req 9.3(クォータ復旧後に順次起動 = throttle 再 enqueue 契約)
 * - requirements.md Req 10.1(IaC 単一経路)
 * - requirements.md Req 10.7(Lambda に最小権限のみ)
 * - requirements.md Req 10.8(再デプロイで dedup 記録 / DLQ メッセージを破壊しない =
 *   SQS Main/DLQ は `RemovalPolicy.RETAIN`)
 *
 * ## スコープ境界(本 Stack が **作成しない** もの)
 * - DynamoDB Idempotency Table / Attempt Log Table → storage-stack(5.3)が所有
 * - S3 DLQ Archive Bucket / KMS CMK → archive-stack(5.4)が所有
 * - API Gateway HTTP API / Router Lambda / Router KMS → webhook-stack(5.5)が所有
 *
 * ## 不変条件
 * - SQS Main / DLQ の `removalPolicy` は **必ず RETAIN**(Req 10.8)
 * - Main / DLQ の `MessageRetentionPeriod` は **1209600 秒(14 日)**(design.md L987)
 * - Main の `VisibilityTimeout` は **60 秒**(design.md L988、Timing invariant 維持)
 * - RedrivePolicy `maxReceiveCount` は **10**(design.md L989)
 * - Dispatcher Lambda timeout=30s、reservedConcurrency=5、ARM_64
 *   (design.md L990-991、CodeBuild クォータ default 60 に対する margin 確保)
 * - Dispatcher SQS event source は `reportBatchItemFailures=true`、batchSize は
 *   CDK context `dispatcher.batchSize`(design.md L776、`infra/cdk/cdk.json`)から
 * - Dispatcher IAM `codebuild:StartBuild` Resource は **`*` 不可**、
 *   `buildProjectArnsForEnv(env, region, account)` から派生する固定 ARN 配列
 * - Dispatcher IAM `dynamodb:DeleteItem` は **付与しない**(Powertools が conditional update
 *   で管理。Router のみ DeleteItem を持つ)
 * - Notifier IAM `s3:DeleteObject` / `s3:DeleteObjectVersion` は **絶対に付与しない**
 *   (design.md L894 / L1347 — Bucket Policy 側でも全 principal Deny の二重防御)
 * - Notifier IAM Attempt Log Table は **`GetItem` のみ**(design.md L975)
 *
 * ## Bundling
 *
 * Dispatcher / Notifier は esbuild ローカルバンドル(`forceDockerBundling: false`)で
 * NodejsFunction が `lambda/dispatcher/src/handler.ts` / `lambda/dlq-notifier/src/handler.ts`
 * を bundle する。`@aws-sdk/*` は Lambda runtime 同梱版を使うため `externalModules` で除外。
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { Alarm, ComparisonOperator, TreatMissingData } from 'aws-cdk-lib/aws-cloudwatch';
import { SnsAction } from 'aws-cdk-lib/aws-cloudwatch-actions';
import type { ITable } from 'aws-cdk-lib/aws-dynamodb';
import {
  Effect,
  ManagedPolicy,
  PolicyStatement,
  Role,
  ServicePrincipal,
} from 'aws-cdk-lib/aws-iam';
import type { IKey } from 'aws-cdk-lib/aws-kms';
import { Architecture, type Function as LambdaFunction } from 'aws-cdk-lib/aws-lambda';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs';
import type { IBucket } from 'aws-cdk-lib/aws-s3';
import { Schedule, ScheduleExpression } from 'aws-cdk-lib/aws-scheduler';
import { LambdaInvoke } from 'aws-cdk-lib/aws-scheduler-targets';
import { type ITopic, Topic } from 'aws-cdk-lib/aws-sns';
import { type IQueue, Queue, QueueEncryption } from 'aws-cdk-lib/aws-sqs';
import { StringParameter } from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import {
  buildProjectArnsForEnv,
  type EnvironmentSlug,
  getProjectNamesForEnv,
  getRouteRegistry,
} from './route-registry.js';
import { RouteValidator } from './route-validator.js';
import { DISPATCHER_LAMBDA_DEFAULTS, NOTIFIER_LAMBDA_DEFAULTS } from './shared/runtime.js';
import { SsmPaths } from './shared/ssm-paths.js';

/**
 * QueueStack 構築時に必要な追加プロパティ。
 *
 * - `environmentSlug`: dev / staging / prod 固定。`EnvironmentSlug` 型で誤入力を排除
 * - `idempotencyTable`: storage-stack(5.3)が所有する DynamoDB Idempotency Table。
 *   Dispatcher / Notifier 双方が IAM grant のために参照
 * - `attemptLogTable`: storage-stack(5.3)が所有する DynamoDB Attempt Log Table。
 *   Dispatcher は PutItem/GetItem/UpdateItem、Notifier は **GetItem のみ**
 * - `archiveBucket`: archive-stack(5.4)が所有する S3 DLQ Archive Bucket。
 *   Notifier は PutObject + PutObjectRetention のみ(DeleteObject は付与しない)
 * - `archiveKmsKey`: archive-stack(5.4)が所有する KMS CMK。
 *   Notifier は Encrypt + GenerateDataKey のみ
 */
export interface QueueStackProps extends StackProps {
  readonly environmentSlug: EnvironmentSlug;
  readonly idempotencyTable: ITable;
  readonly attemptLogTable: ITable;
  readonly archiveBucket: IBucket;
  readonly archiveKmsKey: IKey;
}

/**
 * QueueStack — SQS + Dispatcher + Notifier + Scheduler + SNS + Alarm + IAM。
 *
 * 公開フィールドは下流 Stack(webhook-stack)が IAM grant や Lambda 環境変数注入の
 * ために参照する。SQS は `IQueue` 型で公開し、詳細実装(`Queue`)を隠蔽する。
 */
export class QueueStack extends Stack {
  /** Router → Dispatcher を仲介する SQS Main Queue。 */
  public readonly mainQueue: IQueue;
  /** Dispatcher の maxReceiveCount=10 超過で送出される Dead Letter Queue。 */
  public readonly dlq: IQueue;
  /** SQS event source で起動される Dispatcher Lambda(NodejsFunction)。 */
  public readonly dispatcherFunction: LambdaFunction;
  /** EventBridge Scheduler から rate(1 minute) で invoke される DLQ Notifier Lambda。 */
  public readonly notifierFunction: LambdaFunction;
  /** DLQ Depth Alarm から Publish される SNS Failure Topic。 */
  public readonly failureTopic: ITopic;
  /** Dispatcher Lambda 実行 IAM Role(最小権限を inline policy として束縛)。 */
  public readonly dispatcherRole: Role;
  /** Notifier Lambda 実行 IAM Role(最小権限を inline policy として束縛)。 */
  public readonly notifierRole: Role;

  constructor(scope: Construct, id: string, props: QueueStackProps) {
    super(scope, id, props);

    const env = props.environmentSlug;
    const region = this.region;
    const account = this.account;

    // ─────────────────────────────────────────────────────────────────────
    // 1. DLQ first(Main Queue's RedrivePolicy needs DLQ ARN)
    //
    // design.md L987 / L992:
    //   - retentionPeriod = 1209600 秒(14 日、SQS 上限)
    //   - encryption = SQS_MANAGED(AWS 管理キー、API call コスト無し)
    //   - removalPolicy = RETAIN(Req 10.8、再デプロイで滞留メッセージ破壊禁止)
    // ─────────────────────────────────────────────────────────────────────
    const dlq = new Queue(this, 'DeadLetterQueue', {
      queueName: `event-router-${env}-dlq`,
      retentionPeriod: Duration.seconds(1209600),
      encryption: QueueEncryption.SQS_MANAGED,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    this.dlq = dlq;

    // ─────────────────────────────────────────────────────────────────────
    // 2. Main Queue with redrive
    //
    // design.md L987-989 / L992:
    //   - retentionPeriod = 1209600 秒(14 日)
    //   - visibilityTimeout = 60 秒(Dispatcher Lambda timeout 30s + 30s margin、
    //     Timing invariant `max(LambdaTimeout=30s, inProgressExpiresAfterSeconds=90s)
    //     + VT=60s = 150s < 300s = CodeBuild idempotencyToken 5 分窓` を構造的に保つ)
    //   - maxReceiveCount = 10(Terminal エラー累積で DLQ 行き)
    //   - encryption = SQS_MANAGED
    //   - removalPolicy = RETAIN(Req 10.8)
    // ─────────────────────────────────────────────────────────────────────
    const mainQueue = new Queue(this, 'MainQueue', {
      queueName: `event-router-${env}-main`,
      retentionPeriod: Duration.seconds(1209600),
      visibilityTimeout: Duration.seconds(60),
      deadLetterQueue: { maxReceiveCount: 10, queue: dlq },
      encryption: QueueEncryption.SQS_MANAGED,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    this.mainQueue = mainQueue;

    // ─────────────────────────────────────────────────────────────────────
    // 3. SNS Failure Topic
    //
    // Req 7.1: DLQ 到着で SNS 発火(購読は基盤責務外、Req 7.5)。
    // CloudWatch DLQ Depth Alarm + Notifier Lambda の双方が Publish する。
    // ─────────────────────────────────────────────────────────────────────
    const failureTopic = new Topic(this, 'FailureTopic', {
      topicName: `event-router-${env}-failure`,
      displayName: `Event Router failure notifications (${env})`,
    });
    this.failureTopic = failureTopic;

    // ─────────────────────────────────────────────────────────────────────
    // 3.5. Runtime SSM Parameters owned by QueueStack
    //
    // design.md L37 / L1011-L1018:
    //   Route Registry は SSM Parameter / Dispatcher IAM / deploy-time validator
    //   の 3 派生を同一配列から生成する。QueueStack は Main/DLQ/SNS の
    //   実リソースを所有しているため、自参照値も同 Stack 内で書き出す。
    // ─────────────────────────────────────────────────────────────────────
    new StringParameter(this, 'MainQueueUrlParam', {
      parameterName: SsmPaths.sqsMainQueueUrl(env),
      stringValue: mainQueue.queueUrl,
      description: 'Main SQS Queue URL for Router enqueue and Dispatcher throttle re-enqueue.',
    });

    new StringParameter(this, 'DlqUrlParam', {
      parameterName: SsmPaths.sqsDlqUrl(env),
      stringValue: dlq.queueUrl,
      description: 'DLQ URL for the EventBridge-scheduled DLQ Notifier polling loop.',
    });

    new StringParameter(this, 'FailureTopicArnParam', {
      parameterName: SsmPaths.failureTopicArn(env),
      stringValue: failureTopic.topicArn,
      description: 'SNS Failure Topic ARN for DLQ Notifier publish and alarm notification.',
    });

    for (const entry of getRouteRegistry(env)) {
      new StringParameter(this, `RouteProjectNameParam${toPascalCase(entry.logicalRouteId)}`, {
        parameterName: SsmPaths.routingProjectName(env, entry.logicalRouteId),
        stringValue: entry.projectName,
        description:
          `Route Registry projection: logicalRouteId=${entry.logicalRouteId} ` +
          `resolves to CodeBuild projectName=${entry.projectName}.`,
      });
    }

    // ─────────────────────────────────────────────────────────────────────
    // 4. Dispatcher Lambda 実行 IAM Role(明示定義 + inline 最小権限束縛)
    //
    // design.md L740-787, L974, L37, L996:
    //   - codebuild:StartBuild on EXACT project ARNs from buildProjectArnsForEnv
    //   - sqs:SendMessage on mainQueue.queueArn(throttle 再 enqueue、design.md L996)
    //   - ssm:GetParameter on env 配下の必要パスのみ(narrow Resource、Req 10.7)
    //   - DDB Idempotency Table: PutItem/GetItem/UpdateItem
    //     (DeleteItem は **付与しない** = Powertools conditional update + IN_PROGRESS
    //      自然失効 + RequeuedForThrottleSignal 経路で十分。Router のみ DeleteItem を持つ)
    //   - DDB Attempt Log Table: GetItem/PutItem/UpdateItem(design.md L974、reconciliation gate)
    //   - AWSLambdaBasicExecutionRole(CloudWatch Logs)+ AWSLambdaSQSQueueExecutionRole
    //     (SQS event source mapping の自動 ReceiveMessage / DeleteMessage 権限)
    // ─────────────────────────────────────────────────────────────────────
    this.dispatcherRole = new Role(this, 'DispatcherRole', {
      assumedBy: new ServicePrincipal('lambda.amazonaws.com'),
      description: `Dispatcher Lambda execution role (${env}) - design.md L740-787`,
      managedPolicies: [
        ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
        ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaSQSQueueExecutionRole'),
      ],
    });

    // codebuild:StartBuild — 固定 ARN 配列(`*` 不可、Req 10.7、design.md L37, L762)
    //
    // [PHASE 7.7 TEMP] route-registry が env 別に空配列のとき、CFN は
    // `Resource: []` を含む IAM Statement を reject する(`MalformedPolicyDocument`)。
    // dev は pr-review-worker deploy 完了まで空運用するため、空配列のときは
    // Statement 自体を生成しない。復帰時はこの if ガードを撤去して常に
    // addToPolicy(...) を呼ぶ形に revert する。関連: docs/e2e-dev-checklist.md
    // シナリオ Z / route-registry.ts の [PHASE 7.7 TEMP] コメント。
    const codebuildProjectArns = [...buildProjectArnsForEnv(env, region, account)];
    if (codebuildProjectArns.length > 0) {
      this.dispatcherRole.addToPolicy(
        new PolicyStatement({
          sid: 'DispatcherStartBuildOnRegistryProjects',
          effect: Effect.ALLOW,
          actions: ['codebuild:StartBuild'],
          resources: codebuildProjectArns,
        }),
      );
    }

    // sqs:SendMessage on Main Queue(throttle 再 enqueue 用、design.md L758, L996)
    this.dispatcherRole.addToPolicy(
      new PolicyStatement({
        sid: 'DispatcherSqsSendMessageMainQueue',
        effect: Effect.ALLOW,
        actions: ['sqs:SendMessage'],
        resources: [mainQueue.queueArn],
      }),
    );

    // ssm:GetParameter — narrow Resource list(env 配下のみ。`*` 不可、Req 10.7)
    //   - dispatcher-ttl-seconds       … Dispatcher 段 dedup TTL
    //   - max-throttle-attempts        … throttle 再 enqueue 上限(初期 20)
    //   - main-queue-url               … 再 enqueue 用 SQS URL
    //   - routing/{logicalRouteId}/project-name … logicalRouteId → projectName 解決
    const dispatcherSsmArns = [
      SsmPaths.dispatcherIdempotencyTtl(env),
      SsmPaths.dispatcherMaxThrottleAttempts(env),
      SsmPaths.sqsMainQueueUrl(env),
      ...getRouteRegistry(env).map((entry) =>
        SsmPaths.routingProjectName(env, entry.logicalRouteId),
      ),
    ].map((paramName) => `arn:aws:ssm:${region}:${account}:parameter${paramName}`);
    this.dispatcherRole.addToPolicy(
      new PolicyStatement({
        sid: 'DispatcherSsmReadOnly',
        effect: Effect.ALLOW,
        actions: ['ssm:GetParameter'],
        resources: dispatcherSsmArns,
      }),
    );

    // DDB Idempotency Table: PutItem/GetItem/UpdateItem(NOT DeleteItem、design.md L948)
    this.dispatcherRole.addToPolicy(
      new PolicyStatement({
        sid: 'DispatcherIdempotencyTableAccess',
        effect: Effect.ALLOW,
        actions: ['dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:UpdateItem'],
        resources: [props.idempotencyTable.tableArn],
      }),
    );

    // DDB Attempt Log Table: PutItem/GetItem/UpdateItem(design.md L974)
    this.dispatcherRole.addToPolicy(
      new PolicyStatement({
        sid: 'DispatcherAttemptLogTableAccess',
        effect: Effect.ALLOW,
        actions: ['dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:UpdateItem'],
        resources: [props.attemptLogTable.tableArn],
      }),
    );

    // ─────────────────────────────────────────────────────────────────────
    // 5. Dispatcher Lambda(NodejsFunction、esbuild local bundle)
    //
    // design.md L740-787, L990-991:
    //   - runtime: NODE_RUNTIME(Node.js 24)
    //   - architecture: ARM_64
    //   - timeout: 30s(DISPATCHER_LAMBDA_DEFAULTS)
    //   - memorySize: 512 MiB
    //   - reservedConcurrency: 5(CodeBuild クォータ default 60 に margin 確保、
    //                            Dispatcher 暴走による二重消費を防ぐガード)
    //   - role: 上で定義した最小権限 dispatcherRole
    //   - SQS event source: batchSize=CDK context `dispatcher.batchSize`、
    //                        reportBatchItemFailures=true(部分失敗サポート)
    // ─────────────────────────────────────────────────────────────────────
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const dispatcherEntry = path.resolve(__dirname, '../../../../lambda/dispatcher/src/handler.ts');

    this.dispatcherFunction = new NodejsFunction(this, 'DispatcherFunction', {
      runtime: DISPATCHER_LAMBDA_DEFAULTS.runtime,
      architecture: Architecture.ARM_64,
      memorySize: DISPATCHER_LAMBDA_DEFAULTS.memorySize,
      timeout: DISPATCHER_LAMBDA_DEFAULTS.timeout,
      tracing: DISPATCHER_LAMBDA_DEFAULTS.tracing,
      role: this.dispatcherRole,
      reservedConcurrentExecutions: 5,
      entry: dispatcherEntry,
      handler: 'handler',
      bundling: {
        format: OutputFormat.ESM,
        target: 'node22',
        externalModules: ['@aws-sdk/*'],
        forceDockerBundling: false,
      },
      environment: {
        ENVIRONMENT: env,
        DISPATCHER_IDEMPOTENCY_TABLE_NAME: props.idempotencyTable.tableName,
        DISPATCH_ATTEMPT_LOG_TABLE_NAME: props.attemptLogTable.tableName,
        MAIN_QUEUE_URL: mainQueue.queueUrl,
        IDEMPOTENCY_ROLE: 'dispatcher',
      },
    });

    // SQS event source mapping: batchSize は CDK context で制御(design.md L776)。
    // 値は `infra/cdk/cdk.json` の `dispatcher.batchSize` から読む(default 5)。
    const dispatcherBatchSizeCtx = this.node.tryGetContext('dispatcher.batchSize');
    const dispatcherBatchSize =
      typeof dispatcherBatchSizeCtx === 'number' && dispatcherBatchSizeCtx > 0
        ? dispatcherBatchSizeCtx
        : 5;
    this.dispatcherFunction.addEventSource(
      new SqsEventSource(mainQueue, {
        batchSize: dispatcherBatchSize,
        reportBatchItemFailures: true,
        enabled: true,
      }),
    );

    // ─────────────────────────────────────────────────────────────────────
    // 6. Notifier Lambda 実行 IAM Role(明示定義 + inline 最小権限束縛)
    //
    // design.md L869-925, L894, L975, L1347:
    //   - sqs:ReceiveMessage / sqs:DeleteMessage on dlq.queueArn
    //   - DDB Idempotency Table: PutItem/GetItem/UpdateItem(Powertools)
    //   - DDB Attempt Log Table: **GetItem ONLY**(design.md L975、Read-only enrich)
    //   - sns:Publish on failureTopic.topicArn
    //   - s3:PutObject + s3:PutObjectRetention on archiveBucket prefix `*` のみ
    //     (`s3:DeleteObject` / `s3:DeleteObjectVersion` は **絶対に付与しない**、
    //      design.md L894 / L1347 — Bucket Policy 側でも全 principal Deny の二重防御)
    //   - kms:Encrypt + kms:GenerateDataKey on archiveKmsKey.keyArn のみ
    //   - AWSLambdaBasicExecutionRole(CloudWatch Logs)
    // ─────────────────────────────────────────────────────────────────────
    this.notifierRole = new Role(this, 'NotifierRole', {
      assumedBy: new ServicePrincipal('lambda.amazonaws.com'),
      description: `DLQ Notifier Lambda execution role (${env}) - design.md L869-925`,
      managedPolicies: [
        ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });

    // SQS DLQ: ReceiveMessage + DeleteMessage(design.md L890)
    this.notifierRole.addToPolicy(
      new PolicyStatement({
        sid: 'NotifierSqsDlqAccess',
        effect: Effect.ALLOW,
        actions: ['sqs:ReceiveMessage', 'sqs:DeleteMessage'],
        resources: [dlq.queueArn],
      }),
    );

    // DDB Idempotency Table: PutItem/GetItem/UpdateItem(Powertools)
    this.notifierRole.addToPolicy(
      new PolicyStatement({
        sid: 'NotifierIdempotencyTableAccess',
        effect: Effect.ALLOW,
        actions: ['dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:UpdateItem'],
        resources: [props.idempotencyTable.tableArn],
      }),
    );

    // DDB Attempt Log Table: **GetItem ONLY**(design.md L975)
    this.notifierRole.addToPolicy(
      new PolicyStatement({
        sid: 'NotifierAttemptLogReadOnly',
        effect: Effect.ALLOW,
        actions: ['dynamodb:GetItem'],
        resources: [props.attemptLogTable.tableArn],
      }),
    );

    // SNS: Publish on Failure Topic
    this.notifierRole.addToPolicy(
      new PolicyStatement({
        sid: 'NotifierSnsPublish',
        effect: Effect.ALLOW,
        actions: ['sns:Publish'],
        resources: [failureTopic.topicArn],
      }),
    );

    // S3 Archive Bucket: PutObject + PutObjectRetention のみ
    //   - `s3:DeleteObject` / `s3:DeleteObjectVersion` は **絶対に付与しない**
    //     (design.md L894 / L1347、Bucket Policy 側で全 principal Deny の二重防御)
    //   - Resource は `${bucketArn}/*`(prefix `*` = bucket 配下のすべてのオブジェクト)
    this.notifierRole.addToPolicy(
      new PolicyStatement({
        sid: 'NotifierS3ArchivePut',
        effect: Effect.ALLOW,
        actions: ['s3:PutObject', 's3:PutObjectRetention'],
        resources: [props.archiveBucket.arnForObjects('*')],
      }),
    );

    // KMS: Encrypt + GenerateDataKey(SSE-KMS で archive object を暗号化するため)
    this.notifierRole.addToPolicy(
      new PolicyStatement({
        sid: 'NotifierKmsEncrypt',
        effect: Effect.ALLOW,
        actions: ['kms:Encrypt', 'kms:GenerateDataKey'],
        resources: [props.archiveKmsKey.keyArn],
      }),
    );

    // ssm:GetParameter on env 配下のみ(narrow、Req 10.7)
    //   - notifier-ttl-seconds                       … Notifier 段 dedup TTL
    //   - dlq-url                                    … DLQ URL
    //   - failure-topic-arn                          … SNS Topic ARN
    //   - notifier/receive-max-messages              … 1 起動あたりの ReceiveMessage 件数
    //   - notifier/receive-visibility-timeout-seconds … per-message VisibilityTimeout
    //   - dlq-archive/lock-retention-days            … Object Lock retention 日数
    //   - attempt-log-ttl-seconds                    … Attempt Log GetItem は read-only だが
    //                                                  TTL 検査用に参照する場合に備え許可
    const notifierSsmArns = [
      SsmPaths.notifierIdempotencyTtl(env),
      SsmPaths.sqsDlqUrl(env),
      SsmPaths.failureTopicArn(env),
      SsmPaths.notifierReceiveMaxMessages(env),
      SsmPaths.notifierReceiveVisibilityTimeoutSeconds(env),
      SsmPaths.dlqArchiveLockRetentionDays(env),
      SsmPaths.attemptLogTtl(env),
    ].map((paramName) => `arn:aws:ssm:${region}:${account}:parameter${paramName}`);
    this.notifierRole.addToPolicy(
      new PolicyStatement({
        sid: 'NotifierSsmReadOnly',
        effect: Effect.ALLOW,
        actions: ['ssm:GetParameter'],
        resources: notifierSsmArns,
      }),
    );

    // ─────────────────────────────────────────────────────────────────────
    // 7. Notifier Lambda(NodejsFunction、esbuild local bundle)
    //
    // design.md L869-925:
    //   - runtime: NODE_RUNTIME(Node.js 24)
    //   - architecture: ARM_64
    //   - timeout: 60s(NOTIFIER_LAMBDA_DEFAULTS、archive-first 4 ステップ予算)
    //   - memorySize: 512 MiB
    //   - role: 上で定義した最小権限 notifierRole
    // ─────────────────────────────────────────────────────────────────────
    const notifierEntry = path.resolve(__dirname, '../../../../lambda/dlq-notifier/src/handler.ts');

    this.notifierFunction = new NodejsFunction(this, 'NotifierFunction', {
      runtime: NOTIFIER_LAMBDA_DEFAULTS.runtime,
      architecture: Architecture.ARM_64,
      memorySize: NOTIFIER_LAMBDA_DEFAULTS.memorySize,
      timeout: NOTIFIER_LAMBDA_DEFAULTS.timeout,
      tracing: NOTIFIER_LAMBDA_DEFAULTS.tracing,
      role: this.notifierRole,
      entry: notifierEntry,
      handler: 'handler',
      bundling: {
        format: OutputFormat.ESM,
        target: 'node22',
        externalModules: ['@aws-sdk/*'],
        forceDockerBundling: false,
      },
      environment: {
        ENVIRONMENT: env,
        NOTIFIER_IDEMPOTENCY_TABLE_NAME: props.idempotencyTable.tableName,
        DISPATCH_ATTEMPT_LOG_TABLE_NAME: props.attemptLogTable.tableName,
        DLQ_QUEUE_URL: dlq.queueUrl,
        FAILURE_TOPIC_ARN: failureTopic.topicArn,
        DLQ_ARCHIVE_BUCKET_NAME: props.archiveBucket.bucketName,
        DLQ_ARCHIVE_KMS_KEY_ID: props.archiveKmsKey.keyId,
        IDEMPOTENCY_ROLE: 'notifier',
      },
    });

    // ─────────────────────────────────────────────────────────────────────
    // 8. EventBridge Scheduler — rate(1 minute) で Notifier を invoke
    //
    // design.md L877, L902, L910:
    //   - schedule: rate(1 minute)
    //   - target: Notifier Lambda(LambdaInvoke)
    //   - Scheduler が IAM Role を内部生成し、Notifier への lambda:InvokeFunction
    //     権限を自動付与する(`LambdaInvoke#addTargetActionToRole`)
    // ─────────────────────────────────────────────────────────────────────
    new Schedule(this, 'NotifierSchedule', {
      schedule: ScheduleExpression.rate(Duration.minutes(1)),
      target: new LambdaInvoke(this.notifierFunction),
      scheduleName: `event-router-${env}-dlq-notifier`,
      description: `EventBridge Scheduler invoking DLQ Notifier every 1 minute (${env}) - design.md L877`,
    });

    // ─────────────────────────────────────────────────────────────────────
    // 9. CloudWatch DLQ Depth Alarm(Req 7.1, 7.3)
    //
    // - metric: SQS DLQ ApproximateNumberOfMessagesVisible(period 1 minute)
    // - threshold: 5、evaluationPeriods: 3(3 連続 period で >= 5)
    // - comparisonOperator: GreaterThanOrEqualToThreshold
    // - treatMissingData: NOT_BREACHING(metric 欠落時は alarm を発火しない)
    // - alarmActions: SNS Failure Topic に通知
    // ─────────────────────────────────────────────────────────────────────
    const dlqDepthAlarm = new Alarm(this, 'DlqDepthAlarm', {
      alarmName: `event-router-${env}-dlq-depth`,
      alarmDescription: `DLQ depth >= 5 for 3 consecutive periods (${env}) - Req 7.1, 7.3`,
      metric: dlq.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(1) }),
      threshold: 5,
      evaluationPeriods: 3,
      comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    });
    dlqDepthAlarm.addAlarmAction(new SnsAction(failureTopic));

    // ─────────────────────────────────────────────────────────────────────
    // 10. RouteValidator(Custom Resource、design.md L297-340)
    //
    // Route Registry の各 entry の CodeBuild Project が target account に
    // 実在することを deploy 時に Lambda-backed Custom Resource Provider 経由で
    // 検証する。Dispatcher の IAM Resource 束縛と同じ配列を使うため、本 Stack 内で
    // インスタンス化するのが正しい責務分割(SoT 同期保証、design.md L37)。
    // ─────────────────────────────────────────────────────────────────────
    new RouteValidator(this, 'RouteValidator', {
      env,
      // BatchGetProjects API は ARN ではなく projectName を期待するため、
      // route-registry の projectNames(短い名前)を直接渡す。
      projectNames: getProjectNamesForEnv(env),
    });
  }
}

function toPascalCase(value: string): string {
  const converted = value
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part.length > 0)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join('');
  return converted.length > 0 ? converted : 'Route';
}
