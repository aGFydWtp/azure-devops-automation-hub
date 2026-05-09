/**
 * WebhookStack — API Gateway HTTP API + Router Lambda + KMS CMK + Router IAM Role を
 * 束ねる CloudFormation Stack。
 *
 * ## SoT
 * - design.md L213-217(File Structure Plan: `webhook-stack.ts` =
 *   API GW HTTP API + Router Lambda + IAM + KMS CMK(SecureString 用、bootstrap 順序の起点))
 * - design.md L657-712(Router Lambda — API contract / Service Interface / Implementation Notes)
 * - design.md L685-687(API contract: `POST /webhooks/azure-devops`、200/400/401/503/500)
 * - design.md L711(SQS enqueue 永続失敗で Powertools が IN_PROGRESS を削除する経路 →
 *   Router IAM に `dynamodb:DeleteItem` が必要)
 * - design.md L928-956(Idempotency Table:Router は `PutItem`/`GetItem`/`UpdateItem`/`DeleteItem`)
 * - design.md L281(`SecureString` は CDK で作成しない。
 *   `StringParameter.fromSecureStringParameterAttributes()` で path 参照のみ)
 * - requirements.md Req 1.1(共有シークレット認証で送信元検証)
 * - requirements.md Req 1.5(HTTPS 以外を受け付けない — API GW HTTP API は仕様上 HTTPS のみ)
 * - requirements.md Req 1.7(共有シークレット値変更を SSM 更新だけで適用)
 * - requirements.md Req 5.1(dedup 通過後の SQS 投入で 200 応答)
 * - requirements.md Req 10.1(IaC 単一経路)
 * - requirements.md Req 10.4(機微値は SecureString。本 Stack では新規 `String` 化された
 *   SecureString を作らず、`fromSecureStringParameterAttributes` で参照のみ行う)
 * - requirements.md Req 10.7(Lambda 関数に最小権限の SSM 読み取りのみ)
 *
 * ## スコープ境界(本 Stack が **作成しない** もの)
 *
 * - DynamoDB Idempotency Table → storage-stack(task 5.3)が所有。本 Stack は `ITable`
 *   を **コンストラクタ props で受け取る**(cross-stack reference は CDK が自動で解決)
 * - SQS Main Queue → queue-stack(task 5.6)が所有。本 Stack は `IQueue` を props 経由で受け取る
 * - SecureString `auth/shared-secret` → 運用者が `aws ssm put-parameter` で外部登録
 *   (design.md L281-286 の bootstrap 手順)
 * - Route Registry / Dispatcher Lambda / DLQ / SNS Topic → queue-stack の責務
 * - 本 Stack を bin/app.ts に wire する処理 → task 5.6 で他 Stack と一緒に配線
 *   (本タスクは webhook-stack 単体の synth-pure 実装に範囲を限定)
 *
 * ## 不変条件
 *
 * - KMS CMK の `removalPolicy` は **必ず RETAIN**(Req 10.8、再デプロイで暗号化済み
 *   SecureString を読み出せなくなる事故を防ぐ)
 * - Router IAM Policy には `ssm:PutParameter` を **絶対に含めない**(Router は読むだけ)
 * - Router IAM Policy の `ssm:GetParameter` Resource は **3 つの厳密な ARN のみ**
 *   (`*` 不可。Req 10.7 の最小権限契約)
 * - Router IAM Policy の `kms:Decrypt` Resource は **本 Stack の Router KMS Key のみ**
 *   (`*` や他鍵不可。SecureString 復号化に必要十分)
 * - Router IAM Policy の DDB 操作は **`PutItem`/`GetItem`/`UpdateItem`/`DeleteItem` の 4 種
 *   全部**(`DeleteItem` は SQS enqueue 永続失敗で Powertools が IN_PROGRESS を削除する
 *   経路に必須。design.md L711, L953)
 * - Router IAM Policy の SQS 操作は `SendMessage` のみ(`ReceiveMessage`/`DeleteMessage` は
 *   Dispatcher の責務、不要)
 * - SecureString は CDK で新規作成しない。`fromSecureStringParameterAttributes` で
 *   path 参照のみ(Req 10.4)
 *
 * ## Bundling
 *
 * Router Lambda は esbuild ローカルバンドル(`forceDockerBundling: false`)で
 * NodejsFunction が `lambda/router/src/handler.ts` をバンドルする。`@aws-sdk/*` は
 * Lambda runtime 同梱版を使うため `externalModules` で除外する。
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { HttpApi, HttpMethod } from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import type { ITable } from 'aws-cdk-lib/aws-dynamodb';
import {
  Effect,
  ManagedPolicy,
  PolicyStatement,
  Role,
  ServicePrincipal,
} from 'aws-cdk-lib/aws-iam';
import { Key } from 'aws-cdk-lib/aws-kms';
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs';
import type { IQueue } from 'aws-cdk-lib/aws-sqs';
import { StringParameter } from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import type { EnvironmentSlug } from './route-registry.js';
import { ROUTER_LAMBDA_DEFAULTS } from './shared/runtime.js';
import { SsmPaths } from './shared/ssm-paths.js';

/**
 * WebhookStack 構築時に必要な追加プロパティ。
 *
 * - `environmentSlug`: dev / staging / prod 固定。`EnvironmentSlug` 型で誤入力を排除
 * - `idempotencyTable`: storage-stack(5.3)が所有する DynamoDB Idempotency Table。
 *   IAM grant のために `ITable` 経由で参照する
 * - `mainQueue`: queue-stack(5.6)が所有する SQS Main Queue。`IQueue` 経由で参照する
 */
export interface WebhookStackProps extends StackProps {
  readonly environmentSlug: EnvironmentSlug;
  readonly idempotencyTable: ITable;
  readonly mainQueue: IQueue;
}

/**
 * WebhookStack — API GW HTTP API + Router Lambda + KMS CMK + Router IAM Role。
 *
 * 公開フィールドは下流(task 5.6 の bin/app.ts wire や運用 Runbook の参照)が
 * 利用する。詳細実装(`Key` / `NodejsFunction` / `Role`)を直接 export することで、
 * 必要に応じて grant API や addEnvironment を呼び出せるようにする。
 */
export class WebhookStack extends Stack {
  /** Service Hook の HTTPS POST を受け付ける API Gateway HTTP API。 */
  public readonly httpApi: HttpApi;
  /** Router Lambda(NodejsFunction、Node.js 24、ARM_64、esbuild local bundle)。 */
  public readonly routerFunction: NodejsFunction;
  /** SecureString 復号化用 KMS CMK(`alias/event-router-{env}`)。 */
  public readonly routerKmsKey: Key;
  /** Router Lambda 実行 IAM Role(最小権限を inline policy として束縛)。 */
  public readonly routerRole: Role;

  constructor(scope: Construct, id: string, props: WebhookStackProps) {
    super(scope, id, props);

    const env = props.environmentSlug;

    // ─────────────────────────────────────────────────────────────────────
    // KMS CMK — SecureString(`auth/shared-secret`)復号化用
    //
    // design.md L281-286 / Req 10.4:
    //   - alias `alias/event-router-{env}`(env 分離 SoT、Req 10.5)
    //   - 自動鍵ローテーション有効(年次)
    //   - RemovalPolicy.RETAIN(Req 10.8)
    //
    // SecureString 自体は CDK で作成しない。運用者が `aws ssm put-parameter
    // --type SecureString --key-id alias/event-router-{env}` で外部登録し、
    // CDK 側は path 参照と KMS Decrypt 権限の付与にとどめる。
    // ─────────────────────────────────────────────────────────────────────
    this.routerKmsKey = new Key(this, 'RouterKmsKey', {
      alias: `alias/event-router-${env}`,
      description: `KMS CMK for Router SecureString decryption (${env}) - design.md L281`,
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // ─────────────────────────────────────────────────────────────────────
    // Router 実行 IAM Role
    //
    // 明示的に Role を定義し、`AWSLambdaBasicExecutionRole`(CloudWatch Logs 書き込み)
    // のみ AWS 管理ポリシーで付与する。それ以外は inline PolicyStatement で個別に
    // 最小権限を束縛して CFN テンプレート出力を厳密に制御する(snapshot test の
    // 対象になる)。
    // ─────────────────────────────────────────────────────────────────────
    this.routerRole = new Role(this, 'RouterRole', {
      assumedBy: new ServicePrincipal('lambda.amazonaws.com'),
      description: `Router Lambda execution role (${env}) - design.md L674-679`,
      managedPolicies: [
        ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });

    // ─────────────────────────────────────────────────────────────────────
    // Inline policy: ssm:GetParameter on EXACT 3 param ARNs
    //
    // Req 10.7(最小権限の SSM 読み取りのみ)/ design.md L676(SSM 共有シークレット取得):
    //   1. `auth/shared-secret`            — SecureString、Basic 認証期待値
    //   2. `idempotency/router-ttl-seconds` — Router 段 dedup TTL(秒)
    //   3. `sqs/main-queue-url`            — SQS SendMessage 先 URL
    //
    // Resource は `*` ではなく **厳密な ARN リスト**(snapshot test で
    // arrayWith / regex マッチで検証)。
    // ─────────────────────────────────────────────────────────────────────
    const region = this.region;
    const account = this.account;
    const ssmGetParameterArns = [
      SsmPaths.authSharedSecret(env),
      SsmPaths.routerIdempotencyTtl(env),
      SsmPaths.sqsMainQueueUrl(env),
    ].map((paramName) => `arn:aws:ssm:${region}:${account}:parameter${paramName}`);

    this.routerRole.addToPolicy(
      new PolicyStatement({
        sid: 'RouterSsmReadOnly',
        effect: Effect.ALLOW,
        actions: ['ssm:GetParameter'],
        resources: ssmGetParameterArns,
      }),
    );

    // ─────────────────────────────────────────────────────────────────────
    // Inline policy: kms:Decrypt on the Router KMS Key only
    //
    // Req 10.7 + design.md L281: SecureString 復号化のための最小権限。
    // Resource は本 Stack の `routerKmsKey.keyArn`(CFN Ref/GetAtt)のみ。
    // ─────────────────────────────────────────────────────────────────────
    this.routerRole.addToPolicy(
      new PolicyStatement({
        sid: 'RouterKmsDecrypt',
        effect: Effect.ALLOW,
        actions: ['kms:Decrypt'],
        resources: [this.routerKmsKey.keyArn],
      }),
    );

    // ─────────────────────────────────────────────────────────────────────
    // Inline policy: DynamoDB Idempotency Table — PutItem/GetItem/UpdateItem/DeleteItem
    //
    // design.md L711, L928-956:
    //   - PutItem  : Powertools Idempotency 新規 dedup 記録(conditional put)
    //   - GetItem  : 既存 dedup 状態の参照
    //   - UpdateItem: Completed 遷移
    //   - DeleteItem: SQS enqueue 永続失敗で IN_PROGRESS を削除し
    //                  Service Hook 自動再試行で正しく再評価させる経路
    //                  (design.md L711、L953。silent loss を構造的に回避)
    // ─────────────────────────────────────────────────────────────────────
    this.routerRole.addToPolicy(
      new PolicyStatement({
        sid: 'RouterIdempotencyTableAccess',
        effect: Effect.ALLOW,
        actions: [
          'dynamodb:PutItem',
          'dynamodb:GetItem',
          'dynamodb:UpdateItem',
          'dynamodb:DeleteItem',
        ],
        resources: [props.idempotencyTable.tableArn],
      }),
    );

    // ─────────────────────────────────────────────────────────────────────
    // Inline policy: SQS Main Queue — SendMessage only
    //
    // Req 5.1 / design.md L678(SQS Main Queue へ正規化済みイベント投入)。
    // Router は **送信のみ**。`ReceiveMessage` / `DeleteMessage` は Dispatcher の
    // 責務(別 Lambda の IAM Role で別 Stack が付与する)。
    // ─────────────────────────────────────────────────────────────────────
    this.routerRole.addToPolicy(
      new PolicyStatement({
        sid: 'RouterSqsSendMessage',
        effect: Effect.ALLOW,
        actions: ['sqs:SendMessage'],
        resources: [props.mainQueue.queueArn],
      }),
    );

    // ─────────────────────────────────────────────────────────────────────
    // SecureString reference (path-only, no AWS API at synth)
    //
    // Req 10.4 / design.md L281: SecureString は CDK で新規作成しない。
    // `fromSecureStringParameterAttributes` は CFN リソースを生成せず、path を
    // 持つ `IStringParameter` ハンドルだけ返す(synth purity 維持)。
    //
    // 実際の値取得は Lambda runtime で Powertools Parameters が SSM API を呼ぶ
    // 経路で完結するため、本ハンドルはドキュメンテーション用途であり、
    // 将来 grant 系 API を呼び出す際の参照点として確保しておく。
    // ─────────────────────────────────────────────────────────────────────
    StringParameter.fromSecureStringParameterAttributes(this, 'SharedSecretRef', {
      parameterName: SsmPaths.authSharedSecret(env),
    });

    // ─────────────────────────────────────────────────────────────────────
    // Router Lambda(NodejsFunction、esbuild local bundle)
    //
    // - runtime: NODE_RUNTIME(Node.js 24、runtime.ts)
    // - architecture: ARM_64(LAMBDA_DEFAULT_ARCHITECTURE、runtime.ts)
    // - memorySize / timeout: ROUTER_LAMBDA_DEFAULTS(512 MiB / 15s、runtime.ts L53)
    // - role: 上で定義した最小権限 routerRole(自動 grant 経路を使わず明示束縛)
    // - entry: lambda/router/src/handler.ts(絶対パスで指定。__dirname は
    //          `import.meta.url` から再構成 — ESM コンテキスト)
    // - handler: 'handler'(`export const handler = ...` を仮定)
    // - bundling.format: ESM(workspace 共通の `"type": "module"` 設定と整合)
    // - bundling.target: 'node22'(esbuild の 22 以下が最新サポート対象。
    //                            runtime 24 で実行しても upcompat される)
    // - bundling.externalModules: ['@aws-sdk/*'](Lambda runtime base image 同梱版を使う)
    // - bundling.forceDockerBundling: false(local esbuild を使う = synth purity 維持)
    // ─────────────────────────────────────────────────────────────────────
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    // From infra/cdk/src/lib/ → ../../../../lambda/router/src/handler.ts
    const routerEntry = path.resolve(__dirname, '../../../../lambda/router/src/handler.ts');

    this.routerFunction = new NodejsFunction(this, 'RouterFunction', {
      runtime: ROUTER_LAMBDA_DEFAULTS.runtime,
      architecture: ROUTER_LAMBDA_DEFAULTS.architecture,
      memorySize: ROUTER_LAMBDA_DEFAULTS.memorySize,
      timeout: ROUTER_LAMBDA_DEFAULTS.timeout,
      tracing: ROUTER_LAMBDA_DEFAULTS.tracing,
      role: this.routerRole,
      entry: routerEntry,
      handler: 'handler',
      bundling: {
        format: OutputFormat.ESM,
        target: 'node22',
        externalModules: ['@aws-sdk/*'],
        forceDockerBundling: false,
      },
      environment: {
        ENVIRONMENT: env,
        ROUTER_IDEMPOTENCY_TABLE_NAME: props.idempotencyTable.tableName,
      },
    });

    // ─────────────────────────────────────────────────────────────────────
    // API Gateway HTTP API + POST /webhooks/azure-devops route
    //
    // design.md L685-687(API contract):
    //   POST /webhooks/azure-devops
    //   Authorization: Basic <base64(user:secret)>
    //   Content-Type: application/json
    //
    // HTTP API は仕様上 HTTPS のみ受け付ける(Req 1.5)。Lambda Proxy 統合
    // (`AWS_PROXY` IntegrationType)で Router Lambda へ転送する。
    // ─────────────────────────────────────────────────────────────────────
    this.httpApi = new HttpApi(this, 'WebhookApi', {
      apiName: `event-router-${env}-webhook`,
      description: `Azure DevOps Service Hook receiver for ${env} (design.md L685)`,
    });

    this.httpApi.addRoutes({
      path: '/webhooks/azure-devops',
      methods: [HttpMethod.POST],
      integration: new HttpLambdaIntegration('RouterIntegration', this.routerFunction),
    });
  }
}
