# Implementation Plan

## Phase 1. Foundation: Workspace, lint/format, shared types

- [ ] 1. ワークスペースと共通型の土台を整える
- [x] 1.1 pnpm workspaces + Biome + 共通 tsconfig + Node.js 24 ランタイム前提を確立する
  - リポジトリルートに `package.json`(`engines.packageManager` で pnpm を pin)、`pnpm-workspace.yaml`(packages: `infra/cdk`, `lambda/router`, `lambda/dispatcher`, `lambda/dlq-notifier`, `shared`, `scripts`)、`biome.json`(全 package 共通)、`tsconfig.base.json`(strict / Node.js 24 lib / ESM 設定)を配置する
  - 各 package の `package.json` と `tsconfig.json` をテンプレ化し、`shared` を path alias / project reference で参照可能にする
  - **Observable**: ルートで `pnpm biome check .` と `pnpm tsc -b` がエラーなしで通り、空 package が認識される
  - _Requirements: 10.1, 10.9_

- [x] 1.2 (P) CanonicalEvent zod スキーマと推論型を `shared` に実装する
  - `shared/src/canonical-event.ts` に PR / WorkItem / Build の `discriminatedUnion("kind", ...)` を含む `CanonicalEvent` zod スキーマと型を定義し、`schemaVersion: "1"` を必須にする
  - `correlationId` は `string().min(1)`、`traceId` は `string().uuid()`、`routing.logicalRouteId` は `string().min(1)` で固定
  - **Observable**: `shared` package 内のスキーマ単体テストで PR/WorkItem/Build の正常 fixture が parse 成功し、`subscriptionId`/`notificationId` 欠落 fixture は parse 失敗、`schemaVersion: "2"` の fixture は parse 失敗(後方互換破壊検知)
  - _Requirements: 2.2, 11.3, 11.4_
  - _Boundary: shared/canonical-event_

- [x] 1.3 (P) RoutingEntry / 環境変数契約 / Azure event types を `shared` に実装する
  - `shared/src/routing.ts` に `RoutingEntry`(`eventType` + `logicalRouteId` のみ、buildspec フィールド一切なし)を定義
  - `shared/src/env-var-contract.ts` に `BaseEnvVars` / `PullRequestEnvVars` / `WorkItemEnvVars` / `BuildEnvVars` の型ユニオンを定義
  - `shared/src/azure-event-types.ts` にサポート eventType の union 型 + ガード関数を定義
  - **Observable**: 型レベルテスト(`tsc --noEmit`)で `RoutingEntry` に `buildspec` を足そうとすると型エラー、`PullRequestEnvVars` に PR 用フィールドが必須化されている
  - _Requirements: 2.1, 6.2, 11.1, 11.3, 11.4_
  - _Boundary: shared/routing,env-var-contract,azure-event-types_

- [x] 1.4 (P) Powertools Idempotency 設定 factory と prefix 直書きの CI ガードを実装する
  - `shared/src/idempotency-config.ts` に `createIdempotencyConfig(role: "router" | "dispatcher" | "notifier")` factory を export し、`role` から `keyPrefix` を機械導出する。`keyPrefix` を引数に取る API は外部 export しない
  - `scripts/check-idempotency-prefix.sh` に `rg` ベースで factory 外の `keyPrefix:` リテラルおよび `'router|'` `'dispatcher|'` `'notifier|'` 直書きを検出する CI スクリプトを置く
  - **Observable**: factory 外で prefix を直書きした dummy ファイルを置いて `bash scripts/check-idempotency-prefix.sh` を実行すると非 0 で終了し、削除すると 0 で終了する
  - _Requirements: 4.1, 4.2, 4.3, 4.4, 9.4_
  - _Boundary: shared/idempotency-config, scripts/check-idempotency-prefix_

- [x] 1.5 (P) Worker spec 向け testing fixtures を `shared` に提供する
  - `shared/src/testing/fixtures.ts` に PR / WorkItem / Build の `CanonicalEvent` fixture と固定 `correlationId` helper を export する
  - 設計の defense-in-depth 注記(本基盤 contract は完結、fixtures は副作用保護検証用)を JSDoc で残す
  - **Observable**: 別 package(例: `lambda/dispatcher` の test)から `import` して PR fixture を取得し、`CanonicalEvent` zod schema の parse が通る
  - _Requirements: 11.4_
  - _Boundary: shared/testing/fixtures_

## Phase 2. Router Lambda implementation

- [ ] 2. Service Hook 受け口 Router Lambda を実装する
- [x] 2.1 (P) Basic 認証検証(定数時間比較)を実装する
  - `lambda/router/src/auth.ts` に `AuthVerifier.verify(authorizationHeader)` を実装し、ヘッダ欠落 / `Basic ` プレフィックス無 / base64 デコード失敗 / シークレット不一致を `ok: false` に倒す
  - `crypto.timingSafeEqual` でユーザー名 + パスワードを定数時間比較し、シークレット文字列を戻り値・例外メッセージに一切載せない
  - **Observable**: ユニットテストで正常ヘッダ → `ok: true`、6 種以上の不正ヘッダ(欠落/不正 prefix/不正 base64/ユーザー名違い/パスワード違い/長すぎ)が全て `ok: false` を返す
  - _Requirements: 1.1, 1.2, 1.3, 1.6_
  - _Boundary: lambda/router/auth_

- [x] 2.2 (P) 決定論的 correlationId 算出と traceId 採番を実装する
  - `lambda/router/src/correlation.ts` に `deriveCorrelationId({subscriptionId, notificationId})` を実装し、欠落時は `undefined` を返す(handler が 400 に変換)。`subscriptionId:notificationId` の `:` 結合のみ
  - `traceId` は別ユーティリティで UUIDv4 を採番し、ログ・メトリクスの相関 ID として `correlationId` と並走させる(冪等キーには使わない)
  - **Observable**: ユニットテストで同一 `subscriptionId:notificationId` を 2 回呼んで同一値を返すこと、片方欠落で `undefined` を返すことを確認
  - _Requirements: 1.4, 4.1_
  - _Boundary: lambda/router/correlation_

- [x] 2.3 (P) Service Hook payload → CanonicalEvent 正規化を実装する
  - `lambda/router/src/normalize-azure-event.ts` に zod schema 経由で payload を `CanonicalEvent` へ変換するロジックを実装する
  - `eventType` の discriminated union(PR / WorkItem / Build)で `resource.kind` を切り、必須リソースフィールド欠落時は zod エラーを 400 に倒す
  - **Observable**: ユニットテストで PR/WorkItem/Build の実 payload fixture が CanonicalEvent に正しく変換され、必須フィールド欠落の payload は zod 例外を出す
  - _Requirements: 2.2, 11.3_
  - _Boundary: lambda/router/normalize-azure-event_

- [x] 2.4 (P) eventType → logicalRouteId のコード同梱不変ルーティングテーブルを実装する
  - `lambda/router/src/route-table.ts` に `ROUTES: ReadonlyArray<RoutingEntry>` を `as const` で凍結し、`resolveRoute(eventType)` を実装する
  - 初期エントリは PR レビュー用(`git.pullrequest.created` / `git.pullrequest.updated` → `pr-review`)を最低 1 件入れ、buildspec 関連フィールドは型レベルで持たない
  - **Observable**: ユニットテストで既知 eventType が `RoutingEntry` を返し、未知 eventType は `undefined`、`ROUTES` への push/再代入が型エラーになる
  - _Requirements: 2.1, 2.3, 2.4, 11.1_
  - _Boundary: lambda/router/route-table_

- [x] 2.5 SSM 取得・結果ログ・メトリクス・型ユーティリティを実装する
  - `lambda/router/src/ssm.ts` に Powertools Parameters の cache 設定(初期 `cacheTtlSeconds=30`)込みで `getSecureString(path)` / `getString(path)` ラッパーを実装する
  - `lambda/router/src/result-log.ts` に `accepted` / `deduped` / `rejected:not-routed` / `rejected:auth` / `rejected:bad-request` の 1 つを必ず出力する構造化ログ関数を実装し、同時に **Powertools Metrics で `RouterResult` メトリクス(Dimensions: `result_kind`、`event_type`)を EMF 出力** する。Logger redaction 設定でシークレットの混入を排除
  - `lambda/router/src/types.ts` に Result 型(成功 / 各 rejected / transient error / terminal error)を定義する
  - **Observable**: ユニットテストで `result-log.ts` が必ず 1 分類のみログ出力 + `RouterResult` メトリクスが対応 Dimensions で発行されること、redaction 経由でシークレット文字列がログ・メトリクスに現れないこと
  - _Requirements: 1.6, 1.7, 8.1, 8.3, 8.4, 10.3, 10.6_

- [x] 2.6 Router 側 Powertools Idempotency と dedup キー算出を実装する
  - `lambda/router/src/idempotency.ts` に Phase 1 factory(`createIdempotencyConfig("router")`)経由で Powertools 設定を構築する。**factory 外で `keyPrefix:` を渡さない**
  - `deriveIdempotencyKey(canonical)` で PR / WorkItem / Build から resource-derived key(`pr|<eventType>|<repoId>|<prId>|<sourceCommit>` 等)を算出する
  - **Observable**: ユニットテストで PR/WorkItem/Build 各 kind から期待通りの key 文字列が返ること、`scripts/check-idempotency-prefix.sh` がこのモジュールを実行しても 0 で終了すること
  - _Requirements: 4.1, 4.2, 4.3, 4.4_
  - _Boundary: lambda/router/idempotency_

- [x] 2.7 SQS SendMessage ラッパー(retry / 503 経路の throw)を実装する
  - `lambda/router/src/enqueue.ts` に `SQSClient` を保持する関数を実装し、SDK 既定 retry の後で持続失敗した時は専用例外を throw して handler が 503 + `Retry-After: 30` に変換できるようにする
  - **Observable**: ユニットテストで SQS mock を `always-throw` に設定すると `enqueue` が transient 例外を投げ、Powertools wrapped 関数の throw 経路に乗ること
  - _Requirements: 5.1, 5.3, 5.4_
  - _Boundary: lambda/router/enqueue_

- [x] 2.8 Router handler.ts(Hono パイプライン)を組み上げる
  - `lambda/router/src/handler.ts` に `auth → 検証 → route 解決 → correlationId → normalize → Powertools wrapped(dedup + enqueue)→ result-log` の段階的早期リターンを実装し、`hono/aws-lambda` アダプタで export する
  - 一時障害 → **HTTP 503 + `Retry-After: 30`**、bootstrap 未完(`ParameterNotFound`)/未捕捉例外 → HTTP 500、`rejected:not-routed` / `deduped` → 200、`rejected:bad-request` → 400、`rejected:auth` → 401 を responder で分岐する
  - 成功時は `{ accepted: true, correlationId }` を返し、`traceId` を Powertools Logger contextual fields に伝播する
  - **Observable**: ローカル `aws-sdk-client-mock` で 7 経路(accepted / deduped / not-routed / auth / bad-request / 503 / 500)を流して期待ステータスコード + 期待ログ分類が出ること
  - _Requirements: 1.1, 1.3, 1.4, 1.5, 1.8, 2.3, 4.2, 4.4, 5.1, 5.2, 5.4, 5.5, 8.1_

## Phase 3. Dispatcher Lambda implementation

- [ ] 3. SQS → CodeBuild StartBuild の Dispatcher Lambda を実装する
- [x] 3.1 (P) Dispatcher 側 Powertools Idempotency 設定を実装する
  - `lambda/dispatcher/src/idempotency.ts` に `createIdempotencyConfig("dispatcher")` 経由で `inProgressExpiresAfterSeconds=90`、TTL 元 SSM 参照(初期 14d)、`useLocalCache` を設定する
  - key は `correlationId` 一本(prefix は factory 内部で `dispatcher|`)
  - **Observable**: ユニットテストで Powertools `makeIdempotent` ラップ後の Powertools エラー型が型整合し、`keyPrefix` 直書きが含まれていない(CI スクリプトで gating)
  - _Requirements: 4.2, 4.3, 4.4, 9.4_
  - _Boundary: lambda/dispatcher/idempotency_

- [x] 3.2 (P) logicalRouteId → 実 projectName の SSM 解決(キャッシュ付)を実装する
  - `lambda/dispatcher/src/resolve-project.ts` に Powertools Parameters(`cacheTtlSeconds=300`)で `/event-router/{env}/routing/{logicalRouteId}/project-name` を取得する関数を実装する
  - SSM から取得した文字列を `projectName` として返し、未存在は terminal 例外として throw(SSM/IAM ドリフトの検出 = DLQ 経由で表面化)
  - **Observable**: ユニットテストで SSM mock の値を変えてキャッシュ TTL 内なら同値、キャッシュ TTL 経過後に再取得されることを SDK call count で確認
  - _Requirements: 2.1, 10.3, 10.5, 11.1_
  - _Boundary: lambda/dispatcher/resolve-project_

- [x] 3.3 (P) Dispatch Attempt Log の reconciliation gate Read + upsert を実装する
  - `lambda/dispatcher/src/attempt-log.ts` に `getStartedRecord(correlationId)`(`GetItem` + `ConsistentRead=true`)、`recordStarted(correlationId, eventType, buildId)`、`recordFailure(correlationId, eventType, reason)` を実装する
  - `UpdateItem` で `ADD attemptCount :one` + `SET firstReceivedAt = if_not_exists(firstReceivedAt, :now)` + `SET expiration = :ttl` を発行する
  - **Observable**: ユニットテストで `getStartedRecord` が `ConsistentRead=true` を含む `GetItemCommand` を送ること、`recordStarted` が `status=started` + `buildId` を upsert すること、初回 attempt で `firstReceivedAt` が今、再 attempt で旧値が保たれることを SDK mock で確認
  - _Requirements: 4.2, 4.4, 6.3, 6.4, 7.2, 9.4_
  - _Boundary: lambda/dispatcher/attempt-log_

- [x] 3.4 (P) StartBuild ラッパー(3 フィールド限定 + idempotencyToken)を実装する
  - `lambda/dispatcher/src/start-build.ts` に独自最小型 `StartBuildParams`(`projectName` / `environmentVariablesOverride` / `idempotencyToken` のみ)を定義し、`StartBuildCommandInput` への展開もこの 3 フィールドのみセットする
  - `idempotencyToken` を必須プロパティにして、付け忘れによる重複起動リスクを型レベルで防ぐ
  - **Observable**: スナップショットテストで `StartBuildCommandInput` mock の入力に `buildspecOverride` / `sourceVersion` / `artifactsOverride` が含まれていないこと + `idempotencyToken === correlationId` を assert(IaC 固定 buildspec への上書き経路が型レベルで存在しないことの構造的検証)
  - _Requirements: 3.1, 3.2, 3.3, 3.4, 4.2, 4.4, 6.1, 6.2, 9.4_
  - _Boundary: lambda/dispatcher/start-build_

- [x] 3.5 (P) Throttle allowlist + 再 enqueue + RequeuedForThrottleSignal sentinel を実装する
  - `lambda/dispatcher/src/throttle.ts` に `RequeuedForThrottleSignal extends Error`(`originalMessageId` / `newMessageId` / `throttleAttempt` を保持)を export する
  - `isThrottleAllowlisted(err)` で `ThrottlingException` / `LimitExceededException` / `ServiceUnavailableException` / `AccountLimitExceededException` を判定する
  - `sendMessageWithDelay(event, attempt)` で `SQSClient.send(SendMessageCommand)` を呼び、`DelaySeconds = min(60 * 2^N, 900)`、message attribute `throttleAttempt = N+1` を付与する
  - `MAX_THROTTLE_ATTEMPTS` は SSM `/event-router/{env}/dispatcher/max-throttle-attempts`(初期 20)から取得
  - **Observable**: ユニットテストで 4 種の AWS SDK error 名が allowlist にヒットし、それ以外(`InvalidInputException` 等)は false を返す。`sendMessageWithDelay` の SendMessage 入力で attempt=0 → DelaySeconds=60、attempt=4 → 900(キャップ)が確認できる
  - _Requirements: 6.3, 9.3_
  - _Boundary: lambda/dispatcher/throttle_

- [x] 3.6 Dispatcher handler(Powertools wrapped + outer-handler の sentinel catch)を組み上げる
  - `lambda/dispatcher/src/handler.ts` に `dispatchEventInner(event)` を Powertools `@idempotent` で wrap し、入口で `attemptLogGate(correlationId)` を呼んで `status=started` + `buildId` 検出時は StartBuild を呼ばず Powertools Completed を補修して return する
  - 通常経路: `resolveProjectName` → `startBuild` → `recordStarted(buildId)` → 正常 return(Powertools が Completed 書き込み)。**順序: `recordStarted` を Completed の前**
  - throttle 経路: allowlist ヒット時に `recordFailure(throttle)` → `sendMessageWithDelay` → `RequeuedForThrottleSignal` を throw(Powertools が IN_PROGRESS 削除)
  - terminal 経路: allowlist 外 / `MAX_THROTTLE_ATTEMPTS` 超過 → `recordFailure` → 通常 throw → outer-handler が `batchItemFailures` に積む
  - outer-handler の catch 順序を **`RequeuedForThrottleSignal` → `IdempotencyAlreadyInProgressError` → terminal err** に固定し、sentinel は元 messageId を batchItemFailures に含めない、`AlreadyInProgress` と terminal は含める
  - 各経路で Powertools Logger に `dispatcher:started`(成功)/ `dispatcher:reconciled-skip-startbuild` / `dispatcher:skipped` / `dispatcher:in-progress-deferred` / `dispatcher:throttled-requeued` / `dispatcher:failed` のいずれかを `correlationId` 付きで出力し、**Powertools Metrics で `DispatcherResult`(Dimensions: `outcome`、`event_type`)を EMF 発行**する
  - **Observable**: 統合テストで sentinel throw 時に元メッセージが batchItemFailures に含まれていない / `AlreadyInProgress` で含まれる / terminal で含まれることを assert + `start-build` の SDK call sequence が `recordStarted → Completed` の順 + 各経路で対応する `DispatcherResult` メトリクスが発行されること
  - _Requirements: 3.2, 3.3, 3.4, 4.2, 4.3, 4.4, 6.1, 6.2, 6.3, 6.4, 8.2, 8.3, 9.3, 9.4_

## Phase 4. DLQ Notifier Lambda implementation

- [x] 4. archive-first DLQ Notifier Lambda を実装する
- [x] 4.1 (P) Notifier 側 Powertools Idempotency(MessageId 単位)を実装する
  - `lambda/dlq-notifier/src/idempotency.ts` に `createIdempotencyConfig("notifier")` 経由で Powertools 設定を構築する
  - key は `sqsMessageId` 単位(prefix は factory 内部で `notifier|`)、TTL 14 日(SSM `/event-router/{env}/idempotency/notifier-ttl-seconds`)
  - **Observable**: ユニットテストで Powertools wrap 後に `keyPrefix` 直書きが含まれず、`scripts/check-idempotency-prefix.sh` が 0 で終了する
  - _Requirements: 7.1_
  - _Boundary: lambda/dlq-notifier/idempotency_

- [x] 4.2 (P) S3 Archive PutObject ラッパー(Object Lock retention 自動付与)を実装する
  - `lambda/dlq-notifier/src/archive.ts` に `archive(message)` を実装し、`PutObjectCommand` で key=`yyyy/MM/dd/{sqsMessageId}.json`、`Body=<DLQ メッセージ全文 JSON>`、`ContentType=application/json`、`ServerSideEncryption=aws:kms`、`ObjectLockMode=COMPLIANCE`、`ObjectLockRetainUntilDate=now+90d`(SSM `/event-router/{env}/dlq-archive/lock-retention-days` で可変)をセットする
  - `s3:DeleteObject` を呼ばないコードパスのみ提供
  - **Observable**: ユニットテストで `PutObjectCommand` の入力に `ObjectLockMode=COMPLIANCE` と `ObjectLockRetainUntilDate=now+90d` がセットされ、key が `yyyy/MM/dd/{sqsMessageId}.json` 形式で生成されることを SDK mock で assert
  - _Requirements: 7.1, 7.2, 7.4_
  - _Boundary: lambda/dlq-notifier/archive_

- [x] 4.3 (P) Attempt Log Read 専用ラッパーと SNS Publish ラッパーを実装する
  - `lambda/dlq-notifier/src/attempt-log.ts` に `correlationId` で `GetItem` のみ行う Read 関数を実装する(Write 関数は export しない)
  - `lambda/dlq-notifier/src/publish.ts` に SNS `PublishCommand` ラッパーを実装し、message body に `eventType` / `correlationId` / `sqsMessageId` / `enqueuedAt` / `firstReceivedAt` / `lastFailureReason` / `lastAttemptAt` / `attemptCount` / `archiveS3Url` / `archiveS3VersionId` / `unparseable?: boolean` のみ含める(payload 本体・シークレットは含めない)
  - **Observable**: ユニットテストで `attempt-log` モジュールに `Update` / `Put` が export されていない、SNS Publish の mock に payload 本体が含まれず archiveS3Url / archiveS3VersionId が含まれることを assert
  - _Requirements: 7.1, 7.2_
  - _Boundary: lambda/dlq-notifier/attempt-log,publish_

- [x] 4.4 Notifier handler の archive-first 4 ステップ順序を実装する
  - `lambda/dlq-notifier/src/handler.ts` に EventBridge Scheduler 起動 → DLQ `ReceiveMessage(MaxMessages=10, VisibilityTimeout=120s)` → 各メッセージを Powertools wrapped 関数内で **STEP 1: S3 PutObject → STEP 2: SNS Publish → STEP 3: Powertools Completed → STEP 4: DLQ DeleteMessage** の順に処理する
  - STEP 1 失敗: Powertools throw 既定で IN_PROGRESS 削除 → SNS Publish 呼ばず → DLQ DeleteMessage 呼ばず(多重通知 0)
  - STEP 2 失敗: Powertools throw 既定で IN_PROGRESS 削除 → DLQ DeleteMessage 呼ばず、次回 Scheduler 起動で STEP 1 を冪等再実行 + STEP 2 再 Publish(SNS at-least-once)
  - 既処理(`AlreadyCompleted`)時は DLQ DeleteMessage のみ実行して残留掃除する
  - 解釈失敗(zod 失敗)は握りつぶさず `unparseable: true` で archive + Publish
  - **Observable**: 統合テストで SDK mock の call sequence が STEP 1 → STEP 2 → Completed → STEP 4 の順で、STEP 1 を always-throw にすると SNS と DLQ Delete が呼ばれないこと、STEP 2 を 1 回目 throw → 2 回目成功にすると同 sqsMessageId に対する SNS Publish が 2 回発生すること
  - _Requirements: 7.1, 7.2, 7.4_

## Phase 5. CDK Infrastructure

- [ ] 5. AWS リソース一式を CDK v2 で構築する
- [x] 5.1 CDK app entrypoint と共通ユーティリティを置く
  - `infra/cdk/cdk.json` に `dispatcher.batchSize` の context、`infra/cdk/bin/app.ts` に env(account / region)解決ロジックを置く
  - `infra/cdk/lib/shared/runtime.ts` に Lambda 共通設定(Node.js 24、メモリ、タイムアウト基本値)、`infra/cdk/lib/shared/ssm-paths.ts` に `/event-router/{env}/...` のパス命名関数を実装する
  - **Observable**: 空 stack を返す状態で `cdk synth --context env=dev` が CloudFormation テンプレートを出力し、`AWS_PROFILE=invalid` でも synth が成功する(AWS API 非依存の pure 動作確認)
  - _Requirements: 10.1, 10.2, 10.5, 10.9_

- [x] 5.2 Route Registry SoT と CloudFormation Custom Resource を実装する
  - `infra/cdk/lib/route-registry.ts` に `logicalRouteId → projectName` の env 別配列を single source of truth として定義する
  - `infra/cdk/lib/route-validator.ts` に CloudFormation Custom Resource(`AwsCustomResource` ではなく `Provider` 経由の Lambda-backed)定義を置く。CDK Aspect / synth-time throw は使わない
  - `infra/cdk/lib/route-validator-handler.ts` に provider 実装(`onCreate` / `onUpdate` で `DescribeProjects`、不存在/AccessDenied で reject、`onDelete` は no-op)を実装する
  - **Observable**: `cdk synth` が AWS API 非依存で完了し、Custom Resource ハンドラの単体テストで mock の `DescribeProjects` 不存在応答が ResourceHandlerError 模擬で reject される
  - _Requirements: 2.1, 2.4, 10.1, 11.1_
  - _Boundary: infra/cdk/route-registry,route-validator,route-validator-handler_

- [x] 5.3 (P) Storage Stack(DynamoDB Idempotency / Attempt Log + SSM String シェル)を実装する
  - `infra/cdk/lib/storage-stack.ts` に DynamoDB Idempotency Table(共有、`expiration` TTL、`removalPolicy: RETAIN`)+ Dispatch Attempt Log Table(`correlationId` PK、`expiration` TTL、`RETAIN`)を作成する
  - SSM `String` シェル(`router-ttl-seconds=21600` / `dispatcher-ttl-seconds=1209600` / `notifier-ttl-seconds=1209600` / `attempt-log-ttl-seconds=1209600` / `max-throttle-attempts=20` / `notifier/receive-max-messages=10` / `notifier/receive-visibility-timeout-seconds=120` / `dlq-archive/lock-retention-days=90` / SQS / SNS の各 ARN)を作成する
  - **Observable**: `cdk synth` テンプレートに 2 DynamoDB Table + 上記 SSM Parameter が含まれ、各 Table の TTL 属性が `expiration`、`DeletionPolicy: Retain` であることを snapshot test で assert
  - _Requirements: 1.7, 4.3, 10.1, 10.3, 10.5, 10.8_
  - _Boundary: infra/cdk/storage-stack_

- [x] 5.4 (P) Archive Stack(S3 Object Lock COMPLIANCE + KMS + Lifecycle)を実装する
  - `infra/cdk/lib/archive-stack.ts` に S3 Bucket(`event-router-{env}-dlq-archive`、Versioning 有効、Object Lock 有効、デフォルト retention=90d COMPLIANCE)を作成する
  - KMS CMK(archive 用)、Bucket Policy で **`s3:DeleteObject` を全 principal Deny**、Lifecycle(30d Glacier IR / 180d Glacier Deep / 365d Expire)を設定する
  - **Observable**: `cdk synth` テンプレートに `ObjectLockEnabled: true`、`Mode: COMPLIANCE`、`Days: 90`、Bucket Policy の `Deny s3:DeleteObject *`、Lifecycle 3 ステージが含まれることを snapshot test で assert
  - _Requirements: 7.1, 7.2, 7.4, 10.1, 10.7, 10.8_
  - _Boundary: infra/cdk/archive-stack_

- [x] 5.5 Webhook Stack(API GW + Router Lambda + KMS CMK + IAM)を実装する
  - `infra/cdk/lib/webhook-stack.ts` に API Gateway HTTP API(`POST /webhooks/azure-devops`)+ Router Lambda(esbuild バンドル、Node.js 24)+ KMS CMK(`alias/event-router-{env}`、Key Policy で Router 実行ロールのみ Decrypt 許可)を作成する
  - Router 実行ロールに最小権限を付与する(`ssm:GetParameter` の対象パス限定 + `kms:Decrypt`(対象 Key 限定)+ DynamoDB Idempotency Table の `PutItem`/`GetItem`/`UpdateItem`/**`DeleteItem`** + SQS Main Queue の `SendMessage`)
  - SecureString は CDK で作成しない(`fromSecureStringParameterAttributes` で path 参照のみ)
  - **Observable**: `cdk synth` テンプレートで API GW HTTP API + Router Lambda + KMS Key が定義され、Router IAM Policy に `ssm:PutParameter` が含まれない / `dynamodb:DeleteItem` が含まれることを snapshot test で assert
  - _Requirements: 1.1, 1.5, 1.7, 5.1, 10.1, 10.4, 10.7_

- [x] 5.6 Queue Stack(SQS + Dispatcher + Notifier + Scheduler + SNS + Alarm + IAM)を実装する
  - `infra/cdk/lib/queue-stack.ts` に SQS Main Queue(`MessageRetentionPeriod=1209600` / `VisibilityTimeout=60` / RedrivePolicy で `maxReceiveCount=10`)+ DLQ(`MessageRetentionPeriod=1209600`)を作成する
  - Dispatcher Lambda(`timeout=30s`、`reservedConcurrency=5`、SQS event source、`reportBatchItemFailures=true`、`batchSize=cdk context`)+ DLQ Notifier Lambda(EventBridge Scheduler `rate(1 minute)` で起動)を作成する
  - SNS Failure Topic + CloudWatch DLQ Depth Alarm(`ApproximateNumberOfMessagesVisible >= 5 for 3 periods` → SNS)を作成する
  - Dispatcher IAM(`StartBuild` Resource は `route-registry` の全 Project ARN にテンプレート束縛 + `SendMessage` Main Queue のみ + Attempt Log `GetItem`/`PutItem`/`UpdateItem`)
  - Notifier IAM(SQS DLQ `ReceiveMessage`/`DeleteMessage` + Idempotency Table 一式 + Attempt Log `GetItem` のみ + SNS `Publish` + S3 `PutObject`/`PutObjectRetention`(archive bucket prefix `*` のみ、**`DeleteObject`/`DeleteObjectVersion` 付与なし**)+ KMS `Encrypt`/`GenerateDataKey`)
  - **Observable**: `cdk synth` テンプレートで Dispatcher IAM の `codebuild:StartBuild` Resource が固定 ARN 配列、Notifier IAM に `s3:DeleteObject` が含まれない、SQS の `MessageRetentionPeriod=1209600` を snapshot test で assert
  - _Requirements: 5.4, 6.1, 6.3, 6.4, 7.1, 7.2, 7.3, 7.4, 9.2, 9.3, 10.1, 10.7, 10.8_

## Phase 6. Operational tooling and docs

- [ ] 6. 運用 CLI と運用ドキュメントを揃える
- [x] 6.1 (P) S3 archive 起点の replay CLI を実装する
  - `scripts/replay-archive.ts` に `<sqsMessageId>` を引数に取り、archive bucket から `yyyy/MM/dd/{sqsMessageId}.json` を取得 → body 抽出 → Main Queue に `SendMessage` で再送する CLI を実装する
  - S3 オブジェクトは Object Lock COMPLIANCE で削除されない前提で、再送後も保持(削除しないコードパスのみ)
  - **Observable**: 単体テストで mock の `GetObjectCommand` 結果から body を抽出し、`SendMessageCommand` に元 body と元 message attribute(`throttleAttempt` などを **引き継がない**)で投入されることを assert
  - _Requirements: 7.4_
  - _Boundary: scripts/replay-archive_

- [x] 6.2 (P) 運用ドキュメント(operations.md / runbook.md)を執筆する
  - `docs/operations.md` に **SecureString 3 ステップ bootstrap 手順**(CDK deploy → AWS CLI `put-parameter` → Service Hook test) + ローテーション手順 + External Spec Dependencies 表(四半期レビュー)を記載する
  - **buildspec 変更フロー**(worker のソースリポジトリ上の buildspec ファイル変更 + CDK 再デプロイのみ。運用画面・API 経由の動的変更を提供しない旨を明記)を `docs/operations.md` に追加する
  - `docs/runbook.md` に DLQ replay 手順(`scripts/replay-archive.ts` 経由)+ 失敗シナリオ別の対処(STEP 1 失敗、KMS 障害、Notifier Reserved Concurrency=0、CodeBuild クォータ枯渇、bootstrap 未完)を記載する
  - **Observable**: docs を生 Markdown としてレビュー可能。bootstrap 手順に AWS CLI コマンド(`aws ssm put-parameter --type SecureString --key-id alias/event-router-{env} --name /event-router/{env}/auth/shared-secret`)が記述されている、buildspec 変更フローに「運用 API 経由不可」が明記されている
  - _Requirements: 1.7, 3.5, 7.4, 10.4, 10.6, 10.9_
  - _Boundary: docs/operations,docs/runbook_

## Phase 7. Validation: integration and E2E tests

- [ ] 7. 統合テストと E2E テストで設計契約を観測可能に検証する
- [x] 7.1 (P) Router 統合テスト(全 HTTP 経路 + correlationId 決定論)を実装する
  - `aws-sdk-client-mock` で SSM/DDB/SQS をモックし、accepted / deduped / not-routed / auth(401)/ bad-request(400)/ 一時障害(503 + `Retry-After: 30`)/ bootstrap 未完(500 + `error:secret-bootstrap-missing`)/ unhandled(500)の経路を網羅する
  - 同 `subscriptionId:notificationId` の re-post で同 `correlationId` が SQS message に乗ること、Router SQS 永続失敗時に IN_PROGRESS が削除されていることを assert
  - **Observable**: ユニット/統合テスト一式で 8 経路の status code とログ分類、IN_PROGRESS 削除の `DeleteItemCommand` が確認される
  - _Requirements: 1.3, 1.4, 1.6, 1.7, 1.8, 2.3, 4.1, 4.2, 4.4, 5.1, 5.4, 8.1, 9.4, 10.4_
  - _Boundary: lambda/router/tests_
  - _Depends: 2.8_

- [x] 7.2 (P) Dispatcher 統合テスト(三層抑止 + reconciliation gate + sentinel)を実装する
  - 同 `correlationId` を 2 回流す → 1 回目 StartBuild、2 回目 `dispatcher:skipped`、`StartBuildCommandInput` に `idempotencyToken === correlationId` がセット
  - `IdempotencyAlreadyInProgressError` 強制発生 → batchItemFailures + DDB の `UpdateItem`/`PutItem` が呼ばれない(timing invariant 経路)
  - Attempt Log に `status=started, buildId=BLD-X` 事前投入 → `getStartedRecord` が `ConsistentRead=true` で読み、StartBuild 呼ばず Completed を `buildId=BLD-X` で補修
  - DDB を 7 分擬似障害にして 5 分窓超え再配信 → 2 回目で reconciliation gate 経由で StartBuild 呼ばれず CodeBuild call count=1 を維持
  - throttle 経路で `AccountLimitExceededException` → `SendMessageCommand` に `DelaySeconds=60` + `throttleAttempt=1` + `RequeuedForThrottleSignal` throw → outer-handler が元 messageId を batchItemFailures に**含めない**
  - 指数バックオフ段階(0→60, 1→120, 2→240, 3→480, 4→900, 5→900 キャップ)を網羅 + `MAX_THROTTLE_ATTEMPTS=20` 超過で terminal 切替 → DLQ
  - outer-handler の catch 順序(`RequeuedForThrottleSignal` → `IdempotencyAlreadyInProgressError` → terminal)を 3 例外で gating
  - 順序 invariant: 成功 path で `recordStarted → Powertools Completed` の SDK call sequence
  - **Observable**: 上記すべてが SDK mock の call sequence / count / input snapshot で assert され、テストランで pass
  - _Requirements: 3.2, 3.3, 3.4, 4.2, 4.3, 4.4, 6.1, 6.2, 6.3, 6.4, 9.3, 9.4_
  - _Boundary: lambda/dispatcher/tests_
  - _Depends: 3.6_

- [ ] 7.3 (P) DLQ Notifier 統合テスト(archive-first + at-least-once SNS + 全件保証)を実装する
  - 正常系: SDK mock の call sequence が STEP 1: S3 PutObject(`ObjectLockMode=COMPLIANCE`、`ObjectLockRetainUntilDate=now+90d`)→ STEP 2: SNS Publish(`sqsMessageId` + `archiveS3Url` + `archiveS3VersionId` 含む)→ STEP 3: Completed → STEP 4: DLQ DeleteMessage の順
  - STEP 1 失敗(S3 throw)→ SNS Publish と DLQ DeleteMessage が呼ばれない(多重通知 0)
  - STEP 2 失敗(1 回目)→ 同 sqsMessageId に対し SNS Publish が 2 回発生(at-least-once)+ DLQ DeleteMessage は 1 回(retry 後)
  - 同 sqsMessageId 多重 receive → S3 PutObject + SNS Publish は 1 回ずつ + 2 回目は `dlq:already-archived-deleted` で DLQ Delete のみ
  - 25 件 DLQ 投入 → 1 起動で 10 件処理(全件保証の繰り返し動作模擬)、3 周期で 25 件分の S3 オブジェクトと DLQ 空が成立
  - Attempt Log 未取得 → `lastFailureReason: "unknown"` で archive + Publish 続行
  - **Observable**: 上記の SDK call count / sequence / 入力スナップショットがテストで assert
  - _Requirements: 7.1, 7.2, 7.4_
  - _Boundary: lambda/dlq-notifier/tests_
  - _Depends: 4.4_

- [ ] 7.4 (P) DDB prefix 衝突 + factory ガード統合テストを実装する
  - 単一 DDB Idempotency Table に `router|...` / `dispatcher|...` / `notifier|...` の 3 種を投入し、互いの `GetItem` に干渉しないことを `aws-sdk-client-mock` で確認
  - `scripts/check-idempotency-prefix.sh` を CI 実行(prefix 直書き dummy ファイル / 削除後)で 0 / 非 0 を gating
  - **Observable**: 衝突なしテストが pass、CI スクリプト gating の 2 状態が確認される
  - _Requirements: 4.1, 4.2, 4.3, 4.4, 9.4_
  - _Boundary: shared/idempotency-tests, scripts_

- [ ] 7.5 (P) CDK Route Registry / synth 純粋性 / Custom Resource ハンドラのテストを実装する
  - Snapshot test で `route-registry.ts` の同一配列から SSM Parameter のキー集合と Dispatcher IAM の `StartBuild` Resource ARN 集合が完全一致することを assert(片方更新で gating)
  - `cdk synth` を `AWS_PROFILE=invalid` で実行してエラーなく完了することを CI で gating(synth 純粋性 = AWS API 非依存)
  - Custom Resource ハンドラ(`route-validator-handler.ts`)の単体テストで `DescribeProjects` mock の不存在 / AccessDenied / 全実在で `onCreate` / `onUpdate` の reject / resolve を確認、`onDelete` は no-op
  - **Observable**: 上記 3 種テストが pass し、`route-registry` の差分が SSM/IAM の差分とドリフト不可能であることが構造的に保証される
  - _Requirements: 2.1, 2.4, 10.1, 11.1_
  - _Boundary: infra/cdk/tests_
  - _Depends: 5.2, 5.3, 5.6_

- [ ] 7.6 (P) Performance / Load テストを実装する
  - p95 < 3 秒を 100 req/min × 5 分連投で測定する負荷スクリプト(`tests/perf/router-p95.ts` 等)
  - 同 dedup キー 100 並列で CodeBuild 起動が 1 回のみ
  - 4 時間 throttle 固定(CodeBuild Quota 模擬)で receiveCount=1 維持 + DLQ 落ち 0
  - **Observable**: スクリプト実行ログで p95 / dedup count / DLQ 滞留 0 が観測される
  - _Requirements: 5.2, 9.1, 9.3, 9.4_
  - _Boundary: tests/perf_

- [ ] 7.7 dev 環境への CDK deploy + Service Hook 経由 E2E を実施する
  - 完全空アカウントに `cdk deploy --all --context env=dev` → SecureString 未存在で **HTTP 500 + `error:secret-bootstrap-missing`** を Service Hook で確認 → AWS CLI `put-parameter` → 30 秒以内に Service Hook test で 200(bootstrap 3 ステップ)
  - 同一 PR への連続 push(同 sourceCommit を 2 回)→ CodeBuild 起動 1 回のみ
  - Service Hook 自動再送(短/中/長/極長間隔)→ 全ケースで CodeBuild 起動 1 回のみ
  - DLQ archive-first 全件保証 E2E: 25 件失敗を起こして 3 周期で全件 archive + DLQ 空、Versioning 旧版保持
  - DLQ archive 不変性: `aws s3api delete-object` を IAM / root account 双方で試行 → COMPLIANCE retention により拒否
  - 503 + Retry-After 経路の Service Hook 再送 → IAM 復旧後に accepted、probation 入りなし
  - 不存在 Project の deploy 失敗(`route-registry.ts` に存在しない CodeBuild project 名を入れて `cdk deploy` → Custom Resource が DescribeProjects で reject → CFN rollback で SSM/IAM が更新前状態を維持)
  - IN_PROGRESS 残置からの自然失効リカバリ + Attempt Log reconciliation gate 5 分窓超え DDB 障害 E2E
  - `scripts/replay-archive.ts` で archive 起点の replay → CodeBuild 再起動 + S3 archive object は保持
  - **Observable**: CloudWatch Logs / Metrics / Service Hook 履歴 / S3 list-object-versions / CodeBuild Builds API で各観測点が確認できる
  - _Requirements: 1.1, 1.3, 1.4, 1.7, 2.4, 4.2, 4.4, 5.4, 6.1, 6.3, 6.4, 7.1, 7.2, 7.3, 7.4, 9.3, 9.4, 10.1, 10.4, 10.6, 10.8, 11.1_
  - _Depends: 5.5, 5.6, 7.1, 7.2, 7.3_

## Implementation Notes

- **1.2 → 2.2 / 2.3 observable redirect**: tasks.md 1.2 の "subscriptionId/notificationId 欠落 fixture parse 失敗" 観点は shared CanonicalEvent には載らない(design.md L1206/L1261)。Router task 2.2 の `correlation.ts` deriveCorrelationId が undefined を返す経路、2.3 の `normalize-azure-event.ts` の zod 失敗経路で観測する。
- **pnpm 確定**: ユーザー指示により `pnpm-workspace.yaml` を SoT とする。`engines.packageManager` で pnpm を pin。`workspaces` フィールドは package.json に置かない。
- **Node ローカル v22 警告**: dev 環境が Node v22 なので `pnpm install` 時に engines warn が出る。Lambda runtime / CI は Node 24 で行う前提。コード上の問題ではない。
- **2.1 シグネチャシャープニング**: `AuthVerifier.verify(header)` は同期(design.md L725 の `Promise<AuthResult>` ではなく `AuthResult` を直接返す)。secret は constructor 注入で I/O 不要。`AuthResult = {ok:true} | {ok:false, reason: AuthFailureReason}` で reason は `missing_header | bad_prefix | bad_base64 | bad_format | auth_failed | too_long`。username/password mismatch は `auth_failed` に統合し credential enumeration を構造的に防ぐ。design.md L725/728 を maintainer がこの形に追従更新。Router handler (2.8) はこの reason を `rejected:auth` / `rejected:bad-request` の result_kind 分岐に使う。
- **3.1 Powertools TS 2.33.0 gap**: design.md L752/L781/L988/L1239 が前提とする `inProgressExpiresAfterSeconds=90` は `@aws-lambda-powertools/idempotency@2.33.0` の `IdempotencyConfigOptions` に未公開(`node_modules/.../types/IdempotencyOptions.d.ts` で確認)。Powertools TS は `BasePersistenceLayer.saveInProgress` で `Date.now() + remainingTimeInMillis` から in-progress 失効を導出するため、`LambdaTimeout=30s` を CDK で固定すれば timing invariant `max(LambdaTimeout, in-progress) + VT < 300s` は `30 + 60 = 90s < 300s` でより厳しく成立(design の 150s 上限に余裕)。Powertools TS 上流が option を追加した場合、shared factory の `IdempotencyConfigOverrides = Omit<IdempotencyConfigOptions, 'expiresAfterSeconds'>` がコード変更なしに受理する形に設計済み。
- **3.6 dispatcher:skipped 観測経路の Powertools 制約**: tasks.md L145 / design.md L381-382 が要求する `dispatcher:skipped` ログは Powertools `IdempotencyAlreadyCompleted` パスで本来発火すべきだが、Powertools TS は AlreadyCompleted 検出を public API で expose しない(wrapped function を invoke せず cached response を即返却する内部短絡)。handler は `:reconciled-skip-startbuild` / `:started` / `:in-progress-deferred` / `:throttled-requeued` / `:failed` の 5 経路をカバーする。SQS 再配信に対する Powertools cache hit は外部観測上 silent return として現れ、対応する `DispatcherResult` メトリクスの欠落で監視可能。Powertools TS が introspection seam を提供したら本ログを追加する。
