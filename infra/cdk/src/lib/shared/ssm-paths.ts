/**
 * SSM Parameter Store パス命名関数。
 *
 * 環境ごとに `/event-router/{env}/...` 階層でパラメータを分離する命名規約
 * (requirements 10.5、10.9)を pure function 群として束ねる。
 *
 * SoT: design.md 1002-1043(SSM Parameter Store 棚卸し表)。
 *
 * 設計上の不変条件:
 * - `env` は空文字を許さない(運用上 `dev` / `staging` / `prod` が想定だが、
 *   ここでは値の妥当性検証はせず非空のみ強制し、ソフト依存に留める)
 * - 出力は必ず `/event-router/{env}/` で始まる
 *
 * 関連設計箇所:
 * - design.md L1002-1043: 棚卸し表
 * - design.md L211-223: File Structure Plan(`infra/cdk/lib/shared/ssm-paths.ts`)
 * - requirements.md Req 10.3 / 10.5 / 10.9
 */

/**
 * `/event-router/{env}` のルート文字列を返す内部ヘルパ。
 * 空文字 / 非文字列入力は明確なメッセージで弾く。
 */
function ssmRoot(env: string): string {
  if (typeof env !== 'string' || env.length === 0) {
    throw new Error(
      `SsmPaths: env must be a non-empty string (received ${JSON.stringify(env)}). ` +
        'Expected one of "dev" | "staging" | "prod" or a custom env identifier.',
    );
  }
  return `/event-router/${env}`;
}

/**
 * SSM Parameter Store パスビルダ群。
 *
 * 各メソッドは pure / decisive(副作用なし、AWS API を呼ばない)。
 * design.md L1002-1043 の表と一字一句一致させること(差分は requirements 10.5
 * の env 分離規約および IAM 最小権限 Resource フィールド束縛に直接影響する)。
 */
export const SsmPaths = {
  /**
   * Service Hook 共有シークレット(`SecureString`)。
   * design.md L1006。CDK 管理外、bootstrap 手順で AWS CLI 登録。
   */
  authSharedSecret: (env: string): string => `${ssmRoot(env)}/auth/shared-secret`,

  /**
   * Router 側 dedup レコード TTL(秒)。初期 21600 = 6 時間。
   * design.md L1007。
   */
  routerIdempotencyTtl: (env: string): string => `${ssmRoot(env)}/idempotency/router-ttl-seconds`,

  /**
   * Dispatcher 側 dedup レコード TTL(秒)。初期 1209600 = 14 日。
   * design.md L1008。SQS `MessageRetentionPeriod` 上限と等価。
   */
  dispatcherIdempotencyTtl: (env: string): string =>
    `${ssmRoot(env)}/idempotency/dispatcher-ttl-seconds`,

  /**
   * Notifier 側 dedup レコード TTL(秒)。初期 1209600 = 14 日。
   * design.md L1009。
   */
  notifierIdempotencyTtl: (env: string): string =>
    `${ssmRoot(env)}/idempotency/notifier-ttl-seconds`,

  /**
   * Dispatch Attempt Log Table TTL(秒)。初期 1209600 = 14 日。
   * design.md L1010。
   */
  attemptLogTtl: (env: string): string => `${ssmRoot(env)}/idempotency/attempt-log-ttl-seconds`,

  /**
   * メインキュー URL。CDK で値登録(自参照)。
   * design.md L1011。
   */
  sqsMainQueueUrl: (env: string): string => `${ssmRoot(env)}/sqs/main-queue-url`,

  /**
   * DLQ URL。CDK で値登録(自参照)。
   * design.md L1012(注: パスは `sqs/dlq-url` であって `sqs/dlq-queue-url` ではない)。
   */
  sqsDlqUrl: (env: string): string => `${ssmRoot(env)}/sqs/dlq-url`,

  /**
   * 失敗通知 SNS Topic ARN。CDK で値登録(自参照)。
   * design.md L1013(注: パスは `notifications/failure-topic-arn` であって
   * `sns/failure-topic-arn` ではない)。
   */
  failureTopicArn: (env: string): string => `${ssmRoot(env)}/notifications/failure-topic-arn`,

  /**
   * Notifier 1 起動あたりの ReceiveMessage 件数(初期 10)。
   * design.md L1014。
   */
  notifierReceiveMaxMessages: (env: string): string =>
    `${ssmRoot(env)}/notifier/receive-max-messages`,

  /**
   * Notifier の VisibilityTimeout(秒)。初期 120 秒。
   * design.md L1015。
   */
  notifierReceiveVisibilityTimeoutSeconds: (env: string): string =>
    `${ssmRoot(env)}/notifier/receive-visibility-timeout-seconds`,

  /**
   * S3 Archive Bucket の Object Lock retention 日数(初期 90)。
   * design.md L1016。COMPLIANCE モードのため retention 短縮は不可、延長のみ可。
   */
  dlqArchiveLockRetentionDays: (env: string): string =>
    `${ssmRoot(env)}/dlq-archive/lock-retention-days`,

  /**
   * Dispatcher の throttle 再 enqueue 上限(初期 20)。
   * design.md L1017。
   */
  dispatcherMaxThrottleAttempts: (env: string): string =>
    `${ssmRoot(env)}/dispatcher/max-throttle-attempts`,

  /**
   * pr-review worker 用 Azure DevOps PAT(`SecureString`)。
   * design.md L295 / L650 / requirements 5.1。CDK 管理外、運用者が
   * `aws ssm put-parameter --type SecureString --key-id alias/event-router-{env}-pr-review-worker`
   * で投入する。CDK は IAM `ssm:GetParameter` の Resource フィールド束縛にのみ使用。
   */
  prReviewPatPath: (env: string): string => `${ssmRoot(env)}/workers/pr-review/azure-devops-pat`,

  /**
   * pr-review worker 用 Anthropic API Key(`SecureString`)。
   * design.md L295 / L650 / requirements 5.2。CDK 管理外、運用者が
   * `aws ssm put-parameter --type SecureString --key-id alias/event-router-{env}-pr-review-worker`
   * で投入する。CDK は IAM `ssm:GetParameter` の Resource フィールド束縛にのみ使用。
   */
  prReviewAnthropicKeyPath: (env: string): string =>
    `${ssmRoot(env)}/workers/pr-review/anthropic-api-key`,

  /**
   * CodeBuild GitHub source credential 用 PAT(`SecureString`)。
   * design.md L1002 / L1319。account/region 単位で 1 つ運用者が登録し、
   * `aws codebuild import-source-credentials --token <PAT> --server-type GITHUB --auth-type PERSONAL_ACCESS_TOKEN`
   * で CodeBuild に取り込む(CDK 管理外、runbook 手順で 1 回実行)。
   */
  prReviewGithubSourceTokenPath: (env: string): string =>
    `${ssmRoot(env)}/github/source-credential-token`,

  /**
   * `logicalRouteId → 実 CodeBuild Project 名` の SSM パス。
   * design.md L1018。CDK Route Registry が SoT、deploy 時に SSM へ書き出し
   * (requirements 10.3 / 10.5、Phase 5.2 / 5.3 で配線)。
   *
   * @throws logicalRouteId が空のとき(IAM Resource 束縛の整合性確保)。
   */
  routingProjectName: (env: string, logicalRouteId: string): string => {
    if (typeof logicalRouteId !== 'string' || logicalRouteId.length === 0) {
      throw new Error(
        `SsmPaths.routingProjectName: logicalRouteId must be a non-empty string ` +
          `(received ${JSON.stringify(logicalRouteId)}).`,
      );
    }
    return `${ssmRoot(env)}/routing/${logicalRouteId}/project-name`;
  },
} as const;

/**
 * SsmPaths 上の関数の引数型を流用したい呼び出し側のための export。
 * 利用例: `type EnvName = Parameters<typeof SsmPaths.authSharedSecret>[0];`
 */
export type SsmPathBuilders = typeof SsmPaths;
