# Design Document

## Overview

**Purpose**: 本基盤(`event-router-platform`)は、Azure DevOps Service Hooks のイベントを AWS 側で安全・冪等に受信し、イベント種別ごとに対応する CodeBuild Project へ振り分ける汎用ルーティング基盤を提供する。各 worker spec は CodeBuild Project と buildspec と worker コードのみに集中でき、認証 / dedup / ルーティング / DLQ といった共通要件を再実装する必要がない。

**Users**: (1) 送信元 Service Hook(HTTP 応答コードを観測)、(2) Worker spec オーナー(env vars と SQS メッセージスキーマを観測)、(3) SRE / 運用者(失敗通知・DLQ・メトリクスを観測)の 3 者。

**Impact**: グリーンフィールド構築。本基盤の完成により Phase 1 の `pr-review-worker` は CodeBuild Project / buildspec / worker コードのみを実装すれば導通する。

### Goals

- Approach A(Lambda + SQS + Dispatcher)で同期層と非同期層を SQS 境界で完全分離
- 認証(Basic 認証 + 共有シークレット) / 決定論的 `correlationId` / 二段冪等化 / **eventType → logicalRouteId のコード同梱マップ + logicalRouteId → 実 projectName の SSM 解決** / **DLQ から S3 Archive Bucket への不変退避 + 通知後 DLQ 削除運用** + SNS 通知 を全て本基盤で集中実装
- buildspec を IaC でプロジェクト定義時に固定し、`StartBuild` 呼び出しでは `buildspecOverride` を一切渡さない構造的閉鎖
- StartBuild の重複発火を **Router 段 Powertools Idempotency(enqueue 抑止、TTL 初期 6 時間で Service Hook 再送窓を完全カバー)+ Dispatcher 段 Powertools Idempotency(SQS 再配信抑止、TTL 初期 14 日 = SQS `MessageRetentionPeriod` 上限と等価)+ CodeBuild `StartBuild` API の `idempotencyToken=correlationId`(Lambda crash 直後の API レベル exactly-once)** の三層で抑止。**Router TTL 6h + Dispatcher TTL 14d の組合せで Service Hook の `408/502/503/504` 8 回再送(間隔最大数十分)を含むすべての Service Hook 再送を本基盤側で確実に dedup**(Req 4.2/4.4/9.4 contract は本基盤で完結)。worker 側 `CORRELATION_ID` 利用は本基盤の保証が破綻した場合の Azure DevOps API 副作用(comment 二重投稿等)保護用 **defense-in-depth であり本 spec の前提条件ではない**
- p95 で認証から HTTP 応答まで 3 秒以内、ピーク 100 events/min をエラー率 1% 以下で吸収
- 単一 IaC 定義から dev / staging / prod を SSM Parameter Store のパス差分だけで構成可能

### Non-Goals

- 個別 worker(`pr-review-worker` 以降)の処理本体・CodeBuild Project 定義・buildspec の中身は所有しない
- Bot 起因イベント除外、自己起因ループ抑止(共有シークレット保有の Service Hook のみが呼び出し元という前提)
- Service Hook 以外の呼び出し元(任意 HTTP クライアントや AWS イベント源)への防御
- Azure DevOps 側 Service Hook サブスクリプション登録の自動化
- CloudWatch ダッシュボード本実装 / X-Ray・OpenTelemetry 等の高度な分散トレース
- SNS トピックの購読側構成(Slack / メール / PagerDuty)

## Boundary Commitments

### This Spec Owns

- **Webhook 入口**: API Gateway HTTP API、ルートパス、Service Hook 受信エンドポイント
- **認証**: Basic 認証パスワードによる共有シークレット検証
- **Payload 正規化**: Service Hook ペイロードを共通正規化スキーマ(`shared/canonical-event.ts`)へ変換するロジック
- **`correlationId` の決定論的算出**: Service Hook の `subscriptionId:notificationId` を必須入力源とし、Service Hook 再送に対しても同一値を保証(欠落時は `rejected:bad-request` で 400)。トレース用の UUIDv4 は別フィールド `traceId` として分離
- **ルーティング**: `eventType → logicalRouteId` の **コード同梱不変マップ**(`route-table.ts`)が経路解決の唯一の信頼源(Req 2.1 / 2.4)。**`logicalRouteId → 実 CodeBuild Project 名` は CDK の Route Registry(`infra/cdk/route-registry.ts`)を single source of truth とし、CDK deploy 時に SSM `/event-router/{env}/routing/{logicalRouteId}/project-name` へ書き出し**(Req 10.3 / 10.5)。Dispatcher は SSM から runtime 解決(Powertools Parameters cache=300s)。**Route Registry の同一配列から SSM Parameter リソース定義 / Dispatcher IAM の StartBuild Resource(全 Project ARN)/ deploy-time validator の 3 箇所を派生させ、ドリフトを構造的に排除**。SSM の手動編集は運用禁止
- **冪等化**: DynamoDB ベースの論理レベル dedup(Powertools Idempotency 利用)を **Router と Dispatcher の二段で適用**(Router=enqueue 抑止、Dispatcher=SQS 再配信に対する StartBuild 抑止、同一テーブルの key prefix で名前空間分離)。さらに **CodeBuild `StartBuild` API の `idempotencyToken=correlationId`(API 側 5 分窓の exactly-once)** を最終層として組合わせ、論理層 + API 層の三層で重複起動を抑止
- **Dispatch Attempt Log**: 別途 DDB テーブルを所有し、Dispatcher の StartBuild 試行ごとに `correlationId` をキーに `status`(`failed` / `started`)、`lastFailureReason`、`lastAttemptAt`、`attemptCount`、`buildId` を upsert。**目的は (a) Dispatcher の reconciliation gate**(Powertools wrapped 関数入口で `GetItem` し、`status=started` 時は StartBuild を呼ばず Completed 補修)+ **(b) DLQ Notifier が SNS 通知を enrich する失敗理由参照源**。CodeBuild idempotencyToken 5 分窓を超えた DDB 長期障害シナリオでも重複起動しないことを保証する重要レコード(TTL 14 日 = SQS retention 上限と等値)
- **非同期化**: SQS メインキュー + DLQ の構成
- **ジョブ起動**: Dispatcher Lambda(SQS event source → `StartBuild`)。CanonicalEvent の `routing.logicalRouteId` から SSM `/event-router/{env}/routing/{logicalRouteId}/project-name` を解決(Powertools Parameters cache=300s)し、解決済み `projectName` + `environmentVariablesOverride` + `idempotencyToken=correlationId` のみを `StartBuild` に渡す。Powertools Idempotency(SQS 再配信抑止)+ CodeBuild `idempotencyToken`(API 側 5 分窓の exactly-once)で重複発火を抑止。**Dispatcher IAM の StartBuild Resource は CDK で全 logicalRouteId 分の Project ARN にテンプレート束縛**(SSM 改竄に対する深層防御)
- **失敗通知(全件保証 + archive-first 順序)**: **EventBridge Scheduler(rate 1 minute)で起動する DLQ Notifier Lambda** が DLQ を `ReceiveMessage`(MaxMessages=10)で取得し、各メッセージについて **STEP 1: S3 Archive Bucket(`s3://event-router-{env}-dlq-archive/yyyy/MM/dd/{sqsMessageId}.json`、Object Lock COMPLIANCE retention=90d + Bucket Versioning + KMS 暗号化)へメッセージ全文を不変退避 → STEP 2: SNS Failure Topic に `sqsMessageId` / `archiveS3Url` / `archiveS3VersionId` 含む enrich Publish → STEP 3: Powertools Completed → STEP 4: DLQ `DeleteMessage`** の順で処理する。**順序を archive→notify とすることで、SNS Publish 成功後の archive 失敗による多重通知ループを構造的に排除**。MessageId 単位の DDB 冪等(`notifier|<sqsMessageId>` prefix)+ S3 同 key 冪等 PutObject で archive は exactly-once、SNS は STEP 2 失敗時の retry で at-least-once(subscriber dedup を `sqsMessageId` で支援)。購読(メール / Slack / PagerDuty)は所有しない
- **設計変更の理由**: 旧方式(DLQ に残す + `DeleteMessage` 呼ばない)は `ReceiveMessage(MaxMessages=10)` で DLQ が 10 件を超えた場合に 11 件目以降が Visibility 競合 / FIFO 不保証で**長時間または永続的に通知から漏れる構造的欠陥**を持つ。DLQ から削除 + S3 archive 不変保持に切り替えることで、(a) Notifier が毎回 10 件ずつ排出 → DLQ は新規失敗のみ滞留(全件処理保証)、(b) S3 archive で「調査・再投入のために保持」要件を満たす(Object Lock により誤削除耐性は DLQ より強い)、(c) DLQ 滞留 alarm が「未処理失敗 + Notifier 障害」の正しい指標になる
- **DLQ 滞留量監視**: CloudWatch Alarm(`ApproximateNumberOfMessagesVisible`)→ SNS Failure Topic。**新方式では DLQ は本来空に収束する**ため、滞留 = Notifier 自体の障害 or アーカイブ書き込み失敗の signal として機能(従来のトレンド監視より強いゲート)
- **DLQ 再投入手段**: 運用者は **S3 Archive Bucket** からメッセージ JSON を取得し、`scripts/replay-archive.ts` で Main Queue に再送する。S3 archive は再送後も保持(調査用、ライフサイクルポリシーで最終的に冷凍 → 自動失効)
- **本基盤側で完結する重複起動抑止 contract(Req 4.2/4.4/9.4)**: 本基盤は **Service Hook の通常運用範囲(`408/502/503/504` 8 回再送 / 間隔最大数十分)を含むすべての Service Hook 再送に対して** StartBuild が同一 `correlationId` で 1 回しか発火しないことを以下 3 層 + TTL 整合で保証する: (1) Router 段 Powertools Idempotency(resource-derived key、**TTL 初期 6 時間** = Service Hook 再送窓 + 安全マージン)で SQS への重複 enqueue を抑止、(2) Dispatcher 段 Powertools Idempotency(`correlationId` key、**TTL 初期 14 日 = SQS `MessageRetentionPeriod` 上限と等価**)で SQS 再配信および Router TTL 切れ後の Service Hook 再送を吸収、(3) CodeBuild `StartBuild` API の `idempotencyToken=correlationId`(API 側 5 分窓)で Lambda crash 直後の再試行を API レベルで exactly-once 化。**Dispatcher TTL を SQS MessageRetentionPeriod と一致させることで、SQS に滞留中のいかなるメッセージも Dispatcher 段で必ず dedup される(構造的保証)**。これにより Req 4.2 の「worker 側で dedup を再実装する必要をなくす」を本基盤側で完結させる
- **Worker 側 `CORRELATION_ID` 利用は defense-in-depth(本 spec の前提条件ではない)**: 本基盤からジョブ起動される worker は環境変数 `CORRELATION_ID` を受け取るが、これは **本基盤の重複起動抑止が万一破綻した場合の Azure DevOps API 副作用保護網**(comment 二重投稿、Work Item 二重更新の防止)としての defense-in-depth であり、**本基盤の Req 4.2/4.4/9.4 contract は worker 側実装に依存しない**。worker spec が `CORRELATION_ID` ベースの冪等処理を実装することは推奨だが、本基盤の正常動作の前提条件ではない。**handoff 補助として `shared/src/testing/fixtures.ts` に PR/WorkItem/Build canonical fixture + 固定 `correlationId` helper を提供**し、worker spec が defense-in-depth 実装をテストしやすくする(契約の実装は worker 側責務、fixtures 提供は基盤側責務)
- **観測性**: 処理結果ログとメトリクスのエクスポート、`CORRELATION_ID` / `traceId` 採番
- **設定パス命名規約**: SSM Parameter Store パス命名規約(`/event-router/{env}/...`)とパラメータ参照側 IAM
- **IaC**: 上記すべてを構築する CDK スタック群(`infra/cdk/`)。**ただし `SecureString` パラメータの作成は IaC では行わず、外部登録済みパラメータを path 参照 + IAM grant のみ実施する**(後述 Out of Boundary 参照)
- **SSM bootstrap 手順**: 機微値(共有シークレット、PAT 等)の初回登録・ローテーション・破棄手順を `docs/operations.md` に正式成果物として記載する。**初回デプロイは「(1) CDK で KMS CMK + Lambda + IAM grant 作成 → (2) 運用者が AWS CLI で SecureString put → (3) 疎通テスト」の 3 ステップ順序を design 上で確定**(運用ドキュメント側の手順抜けを防ぐ)
- **共通型定義**: `shared/` パッケージに canonical event schema、env var contract、routing entry の型を所有

### Out of Boundary

- **CodeBuild Project 定義**: 各 worker spec が CDK で所有
- **buildspec の中身**: 各 worker spec のソースリポジトリパスに置く
- **Worker コード**: 各 worker spec が `workers/<event>/` 配下で所有
- **Azure DevOps API 呼び出し**(コメント投稿、Work Item 更新など): worker 側責務
- **Claude API 呼び出し**: worker 側責務
- **Bot 検出 / 自己起因ループ抑止**: 要件 1 で out of scope と確定
- **SSM SecureString パラメータの IaC 作成**: CloudFormation / CDK は `AWS::SSM::Parameter` の `Type=SecureString` 作成を提供しないため、機微値(共有シークレット / PAT 等)は **`docs/operations.md` の手順に従い AWS CLI または専用 bootstrap スクリプトで事前登録**する。CDK は登録済みパラメータの path / ARN を参照し、Lambda 実行ロールへ最小権限の Read を付与するのみ
- **SSM の実値登録**: 値はリポジトリに含めず、SecureString は外部登録、`String` 型(非機微の設定値)も初期値の運用更新は CDK 管理外
- **SNS トピック購読の設定**: トピックの公開のみ保証

### Allowed Dependencies

- **AWS SDK v3**: `@aws-sdk/client-sqs`、`@aws-sdk/client-codebuild`、`@aws-sdk/client-sns`、`@aws-sdk/client-ssm`、`@aws-sdk/lib-dynamodb`、`@aws-sdk/client-scheduler`(EventBridge Scheduler)
- **AWS CDK v2**: `aws-cdk-lib >= 2.233`(`aws-scheduler-alpha` または L1 `CfnSchedule` を使用)
- **Hono**: `>= 4.12.16` + `hono/aws-lambda` アダプタ
- **AWS Lambda Powertools for TypeScript**: `Idempotency`、`Parameters`(SSM キャッシュ)、`Logger`、`Metrics`
- **zod**: payload バリデーション
- **Biome**: lint + format(リポジトリ全体共通の `biome.json`)
- 禁止:
  - `any` 型
  - `buildspecOverride` を含む `StartBuild` 上書きパラメータ全般(**ただし `idempotencyToken=correlationId` は許容**。これは API 側の冪等性保証用途であり、buildspec / source / artifact 等の任意コード実行に繋がるパラメータとは分離して扱う)
  - Webhook payload を経路解決の入力源として参照すること
  - Service Hook 以外の caller を想定した防御コード
  - **`correlationId` の UUIDv4 フォールバック / payload 由来以外のソースからの導出**(決定論性が崩れるため。`idempotencyToken` の決定論的根拠でもある)
  - **DLQ Notifier から SQS `DeleteMessage` を STEP 1 (S3 PutObject) + STEP 2 (SNS Publish) + STEP 3 (Powertools Completed) のいずれかの成功確認前に呼び出すこと**(archive-first 順序: S3 → SNS → Completed → DeleteMessage を Powertools `IdempotencyAlreadyInProgressError` 経由で構造的に保証。STEP 1 失敗時は SNS / DeleteMessage を呼ばず再試行に委ねる)
  - **DLQ Notifier に SQS event source mapping を設定すること**(EventBridge Scheduler 起動の polling 方式に固定)
  - **S3 Archive Bucket を Notifier 以外から `PutObject` / `DeleteObject` 可能にすること**(IAM で Bucket Policy + Object Lock COMPLIANCE で多重防御)

### Revalidation Triggers

以下の変更が発生した場合、worker spec(現在は `pr-review-worker`、将来 Phase 2/3 worker)とロードマップは整合性を再確認する必要がある。

- `shared/canonical-event.ts` の schema 変更(SQS メッセージ形が変わる)
- `shared/env-var-contract.ts` の変更(CodeBuild に渡す env vars の型が変わる)
- `route-table.ts` の `RoutingEntry` 型変更(worker 登録の入口形が変わる)。**現行は `eventType → logicalRouteId` のマップ。`logicalRouteId → projectName` の SoT は CDK `route-registry.ts`、SSM は deploy 派生**
- **SSM `/event-router/{env}/routing/{logicalRouteId}/project-name` パス命名規約の変更**(Dispatcher の SSM 解決ロジック、CDK IAM テンプレート、CDK Route Registry の 3 箇所が整合する必要 — Route Registry を SoT にしているため自動同期されるが、命名規約自体の変更は依然として横断的影響)
- SSM Parameter Store パス命名規約の変更(`/event-router/{env}/...`)
- 認証方式変更(Basic 認証以外への切替)
- 冪等性キー算出ロジック変更(`correlationId` 算出規則 / Router 段の resource-derived key / `idempotencyToken` 値)
- **Router/Dispatcher TTL 設定変更**(本基盤側の重複起動抑止 contract のため、Router TTL は Service Hook 再送窓を超えてはならず、**Dispatcher TTL は SQS `MessageRetentionPeriod` を下回ってはならない**)
- **Service Hook 再送仕様変更**(Microsoft 側で再送回数や間隔上限が変更された場合は Router TTL を再評価)
- **SQS `MessageRetentionPeriod` の引き下げ**(Dispatcher TTL との整合のため、retention 短縮時は Dispatcher TTL を同時に短縮)
- **Dispatch Attempt Log Table の schema 変更**(`status` enum や `lastFailureReason` のフィールド追加)
- **CodeBuild `StartBuild` API の `idempotencyToken` 仕様変更**(現状 5 分有効。AWS 側で延長・廃止された場合は再検討)

## Architecture

### Architecture Pattern & Boundary Map

```mermaid
graph LR
    ADO[Azure DevOps Service Hook]
    APIGW[API Gateway HTTP API]
    Router[Router Lambda]
    SSM[SSM Parameter Store]
    DDB[DynamoDB Idempotency Table]
    Log[DynamoDB Dispatch Attempt Log]
    Queue[SQS Main Queue]
    DLQ[SQS DLQ]
    Disp[Dispatcher Lambda]
    Sched[EventBridge Scheduler rate 1m]
    Notifier[DLQ Notifier Lambda]
    SNS[SNS Failure Topic]
    Alarm[CloudWatch DLQ Depth Alarm]
    CB[CodeBuild Projects]

    ADO -->|HTTPS POST + Basic auth| APIGW
    APIGW --> Router
    Router -->|verify shared secret| SSM
    Router -->|idempotency record router-prefix| DDB
    Router -->|enqueue canonical event| Queue
    Queue -->|event source mapping| Disp
    Disp -->|idempotency record dispatcher-prefix| DDB
    Disp -->|upsert started/failed reason| Log
    Disp -->|resolve logicalRouteId via SSM| SSM
    Disp -->|StartBuild resolvedProjectName + envVars + idempotencyToken=correlationId| CB
    Queue -. retries exhausted .-> DLQ
    Sched -->|invoke| Notifier
    Notifier -->|ReceiveMessage MaxMessages=10| DLQ
    Notifier -->|GetItem failure metadata by correlationId| Log
    Notifier -->|notification idempotency notifier-prefix| DDB
    Notifier -->|Publish enriched failure event| SNS
    Notifier -->|PutObject immutable archive ObjectLock COMPLIANCE| Archive
    Notifier -->|DeleteMessage after notify+archive both ok| DLQ
    DLQ -. depth alarm new failures or notifier broken .-> Alarm
    Alarm -->|Publish trend alert| SNS
    Archive[S3 DLQ Archive Bucket]

    subgraph EventRouterPlatform[event-router-platform owns]
        APIGW
        Router
        DDB
        Log
        Queue
        DLQ
        Disp
        Sched
        Notifier
        SNS
        Alarm
        Archive
    end

    subgraph WorkerSpecs[worker specs own]
        CB
    end
```

**Architecture Integration**:

- **Selected pattern**: イベント駆動型単方向パイプライン(Approach A: Lambda + SQS + Dispatcher)+ **EventBridge Scheduler 起動の archive-first DLQ Notifier**(順序: **S3 archive → SNS Publish → Powertools Completed → DLQ DeleteMessage**、不変保持は S3 Object Lock COMPLIANCE)。Service Hook の `408/502/503/504` で 8 回再試行 / 他 4xx で probation という配信側挙動を踏まえ、**Router は同期 200 を可能な限り早く返し、実処理は完全に SQS 境界の向こう側へ追い出す**設計
- **Domain boundaries**: 同期入口層(API GW + Router)/ 非同期境界(SQS + DLQ)/ 実行ディスパッチ層(Dispatcher)/ 失敗観測層(EventBridge Scheduler + DLQ Notifier + Dispatch Attempt Log + SNS + Alarm)を物理的に分離。CodeBuild は本基盤外
- **Existing patterns preserved**: steering の「同期層 / 非同期処理 / インフラ三分割」(`structure.md`)、aws-core skill の Lambda Idempotency / Parameters utility 利用パターン
- **New components rationale**:
  - Router と Dispatcher の分離は Service Hook 側のレスポンス時間制約(p95 3 秒)と CodeBuild 起動の retriability を異なる Lambda に閉じ込めるため
  - **Dispatch Attempt Log Table 新設の理由**: 2 用途を兼ねる。(a) **Dispatcher の reconciliation gate**: Powertools Completed 書き込みが DDB 長期障害(>5 分)で失敗した場合、CodeBuild `idempotencyToken` 5 分窓を超えた再配信で重複 build が起動しないよう、`status=started` + `buildId` を Powertools wrapped 関数の入口で確認して skip する。(b) **DLQ Notifier の SNS 通知 enrich**: `lastFailureReason` / `lastAttemptAt` / `attemptCount` を含めて Req 7.2 を満たす。Powertools Idempotency 単独では成功時 buildId と失敗履歴を独立 read できないため別テーブルが必要。**Dispatcher の Completed 書き込みより先に `recordStarted(buildId)` を upsert する順序 invariant** が reconciliation の前提
  - **EventBridge Scheduler + archive-first(S3→SNS→Completed→DLQ Delete) DLQ Notifier の理由**: 不変保持要件(Req 7.4)を **DLQ 内に残す方式** で実装すると `ReceiveMessage(MaxMessages=10)` 上限で 11 件目以降が長時間通知漏れになる構造的欠陥がある。**DLQ から削除して S3 Object Lock COMPLIANCE bucket に退避** すれば、(1) DLQ は空に収束 → 全件処理保証 + 滞留 alarm が正しい signal 化、(2) 不変保持は S3 のほうが root account でも DeleteObject 不可で DLQ より強い保証。Scheduler 経由の polling 方式は固定 cadence で archive-first(S3→SNS→Completed→DLQ Delete) 順序を Powertools Idempotency 内 atomic に管理しやすい
- **Steering compliance**: roadmap.md / tech.md に記載の制約(Approach A 確定、`buildspecOverride` 不使用、SSM Parameter Store 一元管理、Node.js 24)をすべて反映

### Technology Stack

| Layer | Choice / Version | Role | Notes |
|---|---|---|---|
| Ingress | API Gateway HTTP API | HTTPS 受信、Lambda Proxy 統合 | REST API 不採用(検証は Lambda 内、シンプル/低レイテンシ) |
| Sync compute | AWS Lambda + Hono `>= 4.12.16` + `hono/aws-lambda` | Router(認証/正規化/dedup/投入) | Node.js 24、 strict TS、Biome |
| Async messaging | Amazon SQS Standard + DLQ | 同期層と非同期層の境界 | 単一キュー(<100 events/min 想定) |
| Async compute | AWS Lambda(Node.js 24) | Dispatcher(SQS event source → `StartBuild`) | バッチサイズは **CDK context(再デプロイ必須)** で管理。Powertools Idempotency(SQS 再配信抑止)+ CodeBuild `idempotencyToken=correlationId`(API 側 5 分窓 exactly-once)で StartBuild 重複を抑止。Dispatch Attempt Log は失敗理由記録専用 |
| DLQ notifier | AWS Lambda(Node.js 24) | **EventBridge Scheduler(rate 1 minute)で起動**、DLQ を `ReceiveMessage(MaxMessages=10)` で取得 → Dispatch Attempt Log enrich → **STEP 1: S3 Archive Bucket へ全文 PutObject(Object Lock COMPLIANCE)→ STEP 2: SNS Publish(`sqsMessageId` + `archiveS3Url` + `archiveS3VersionId` 含む)→ STEP 3: Powertools Completed → STEP 4: DLQ `DeleteMessage`** の順(archive-first)。**全件処理保証**(10 件超でも次回起動で順次排出、滞留はゼロに収束) | MessageId 単位の DDB 冪等(`notifier|<sqsMessageId>`)で多重 archive 抑止、SNS は STEP 2 失敗時の retry で at-least-once。IAM は DLQ Receive + Delete + DDB Idempotency/AttemptLog Read + SNS Publish + S3 PutObject(archive bucket prefix 限定)+ KMS Encrypt(archive key) |
| DLQ archive store | Amazon S3 + Object Lock(COMPLIANCE) + Versioning + KMS | DLQ から退避された失敗メッセージの不変保存(調査・再投入の永続記録) | バケット名は `event-router-{env}-dlq-archive`、Object Lock retention=90 日(SSM `dlq-archive/lock-retention-days` で運用変更可)、Lifecycle: 30 日後 Glacier IR、180 日後 Glacier Deep、365 日後 Expire。`s3:DeleteObject` は IAM で全 principal 拒否 |
| Idempotency store | Amazon DynamoDB(オンデマンド) | Powertools Idempotency 共有テーブル(Router / Dispatcher / Notifier を key prefix で名前空間分離) | TTL 有効、Router/Dispatcher/Notifier 別の TTL を SSM で個別設定可。**Item レベル IAM 制限は AWS の制約上不可のため、共有を許容する trade-off は後述 Storage / State の "IAM 分離の限界と判断" 参照** |
| Dispatch attempt log | Amazon DynamoDB(オンデマンド) | Dispatcher の試行ごとの `status` / `lastFailureReason` / `lastAttemptAt` / `attemptCount` / `buildId` を `correlationId` キーで保持 | TTL **14 日 = SQS retention 上限と等値**、**(a) Dispatcher reconciliation gate Read** + **(b) DLQ Notifier 通知 enrich Read** の 2 用途。Dispatcher 成功 path で `recordStarted(buildId)` を Powertools Completed 書き込みより前に upsert する順序 invariant が reconciliation の前提 |
| Schedule trigger | EventBridge Scheduler | DLQ Notifier Lambda を rate(1 minute) で invoke | archive-first(S3→SNS→Completed→DLQ Delete) スケジューラ、SQS event source mapping を意図的に使わない |
| Config / Secrets | SSM Parameter Store | 共有シークレット、Queue/Topic ARN、TTL 等 | `SecureString` で機微値、`String` で設定値。**`SecureString` は CDK で作成不可(`AWS::SSM::Parameter` 制約)のため `docs/operations.md` の bootstrap 手順で AWS CLI から外部登録**、CDK は path 参照と IAM grant のみ |
| Failure notification | Amazon SNS Topic | DLQ 到着で per-message に発火(DLQ Notifier Lambda 経由)、滞留量超過で CloudWatch Alarm からも発火、購読は対象外 | トピック ARN 公開のみ |
| Job runner | AWS CodeBuild | 各 worker spec が所有(本基盤外) | `buildspecOverride` 不使用 |
| IaC | AWS CDK v2 (`aws-cdk-lib >= 2.233`) | 全 AWS リソース定義 | TypeScript |
| Lambda toolkit | AWS Lambda Powertools for TypeScript | Idempotency / Parameters / Logger / Metrics | DynamoDB 条件書き込みを内部実装 |
| Validation | zod | Service Hook payload + 共通スキーマ検証 | `shared/` で schema を共有 |
| Lint/Format | Biome | 全 package で単一 `biome.json` | CI ゲートは `biome check` + `tsc --noEmit` |

詳細な選定理由・代替案は `research.md` を参照。

## File Structure Plan

### Directory Structure

```
.
├── biome.json                                # Biome 共通設定(全 package)
├── tsconfig.base.json                        # 共通 TS 設定
├── package.json                              # workspaces ルート
├── infra/
│   └── cdk/
│       ├── package.json
│       ├── tsconfig.json
│       ├── cdk.json
│       ├── bin/
│       │   └── app.ts                        # CDK app entrypoint(env からリージョン/アカウント解決)
│       └── lib/
│           ├── webhook-stack.ts              # API GW HTTP API + Router Lambda + IAM + KMS CMK(SecureString 用、bootstrap 順序の起点)
│           ├── queue-stack.ts                # SQS Main(retention=14d, VT=60s, maxReceiveCount=10)+ DLQ(retention=14d)+ Dispatcher Lambda(timeout=30s, Reserved Concurrency=5)+ DLQ Notifier Lambda + EventBridge Scheduler(rate 1m)+ SNS Topic + DLQ depth Alarm + Dispatcher IAM Policy(`StartBuild` Resource は `route-registry.ts` から派生)+ SSM `routing/{logicalRouteId}/project-name` Parameter(同 registry から派生)
│           ├── archive-stack.ts              # **S3 DLQ Archive Bucket**(Versioning + Object Lock COMPLIANCE retention=90d + KMS CMK + Lifecycle: 30d Glacier IR / 180d Glacier Deep / 365d Expire)+ Bucket Policy(s3:DeleteObject 全拒否 / s3:PutObject は Notifier role のみ)
│           ├── storage-stack.ts              # DynamoDB Idempotency Table(Router/Dispatcher/Notifier 共有)+ DynamoDB Dispatch Attempt Log Table + SSM `String` シェル(SecureString は管理外)
│           ├── route-registry.ts             # **logicalRouteId → 実 CodeBuild Project 名 の single source of truth**(env 別配列)。SSM Parameter / Dispatcher IAM Policy Resource / deploy-time validator の 3 箇所が同一配列から派生 — ドリフト構造的排除
│           ├── route-validator.ts            # **CloudFormation Custom Resource 定義のみ**(`route-registry` の各 entry の Project 実在検証用)。実検証は **deploy 時に Lambda-backed Custom Resource が `codebuild:DescribeProjects` を呼ぶ**(`cdk synth` は AWS API を呼ばない pure コード)。CDK Aspect / synth-time throw は使用しない
│           └── shared/
│               ├── runtime.ts                # Lambda 共通設定(Node.js 24、メモリ、タイムアウト基本値)
│               └── ssm-paths.ts              # /event-router/{env}/... のパス命名関数
├── lambda/
│   ├── router/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── handler.ts                    # Hono アプリ + AWS Lambda アダプタの export
│   │       ├── auth.ts                       # Basic 認証検証(定数時間比較、SSM 取得)
│   │       ├── normalize-azure-event.ts      # Service Hook payload → CanonicalEvent
│   │       ├── route-table.ts                # eventType → logicalRouteId のコード同梱マップ(不変)。実 projectName は Dispatcher が SSM 解決
│   │       ├── idempotency.ts                # Powertools Idempotency 設定 + キー算出(prefix `router|`)
│   │       ├── enqueue.ts                    # SQS SendMessage ラッパー
│   │       ├── result-log.ts                 # 処理結果分類ログ(`accepted`/`deduped`/`rejected:*`)
│   │       ├── ssm.ts                        # SSM Parameter キャッシュ取得(Powertools Parameters)
│   │       └── types.ts                      # ローカル型(HTTP レスポンス、エラー)
│   ├── dispatcher/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── handler.ts                    # SQS バッチハンドラ + 部分失敗報告(Powertools + idempotencyToken の三層抑止に委譲)
│   │       ├── idempotency.ts                # Powertools Idempotency 設定(prefix `dispatcher|`、key=correlationId、inProgressExpiresAfterSeconds=90)
│   │       ├── resolve-project.ts            # logicalRouteId → 実 CodeBuild Project 名を SSM から解決(Powertools Parameters cache=300s)
│   │       ├── throttle.ts                   # throttle allowlist 判定(Throttling/LimitExceeded/ServiceUnavailable/AccountLimitExceeded)+ 再 enqueue + DelaySeconds 指数バックオフ計算 + **`RequeuedForThrottleSignal` sentinel 例外型**(outer-handler が catch して batch success に変換するための制御契約)
│   │       ├── attempt-log.ts                # Dispatch Attempt Log の **GetItem(reconciliation gate)** + upsert(started/failed)— Dispatcher 自身の reconciliation gate Read + DLQ Notifier の enrich Read 源
│   │       └── start-build.ts                # CodeBuild StartBuild ラッパー(解決済み projectName + envVars + idempotencyToken=correlationId のみ、buildspecOverride 不使用を強制)
│   └── dlq-notifier/
│       ├── package.json
│       ├── tsconfig.json
│       └── src/
│           ├── handler.ts                    # EventBridge Scheduler 起動 → DLQ ReceiveMessage(MaxMessages=10)→ AttemptLog enrich → **STEP 1: S3 Archive PutObject(冪等)→ STEP 2: SNS Publish(at-least-once)→ STEP 3: Powertools Completed → STEP 4: DLQ DeleteMessage**(archive-first 順序、STEP 1 失敗で SNS 呼ばず多重通知 0、STEP 2 失敗で archive 既成功 + SNS retry で at-least-once)
│           ├── idempotency.ts                # MessageId 単位の Powertools Idempotency(prefix `notifier|`)
│           ├── attempt-log.ts                # Dispatch Attempt Log の Get(Read のみ)
│           ├── publish.ts                    # SNS PublishCommand ラッパー(enriched 失敗イベント)
│           └── archive.ts                    # S3 PutObject ラッパー(Object Lock retention 自動付与、`s3://event-router-{env}-dlq-archive/yyyy/MM/dd/{sqsMessageId}.json`)
├── shared/
│   ├── package.json
│   ├── tsconfig.json
│   └── src/
│       ├── azure-event-types.ts              # サポート eventType の union 型 + ガード関数
│       ├── canonical-event.ts                # CanonicalEvent zod schema + 推論型
│       ├── routing.ts                        # RoutingEntry 型(eventType → logicalRouteId のみ。実 projectName は SSM 管理)
│       ├── env-var-contract.ts               # CodeBuild に渡す環境変数キーの型
│       ├── idempotency-config.ts             # Powertools Idempotency 設定 factory(role → keyPrefix を機械的に導出。`keyPrefix` を引数として受け取る API は外部に出さない)
│       └── testing/
│           └── fixtures.ts                   # PR/WorkItem/Build の CanonicalEvent fixture + 固定 correlationId helper(worker spec が defense-in-depth 実装をテストする補助提供。本基盤の重複起動抑止 contract は本 spec で完結し、worker テストは副作用保護の検証用途)
├── scripts/
│   ├── replay-archive.ts                     # **S3 Archive Bucket からメッセージを取得して Main Queue に再送する補助 CLI**(運用者が明示実行)。S3 オブジェクトは Object Lock 下で削除されないため、再送後も調査記録として保持される
│   └── check-idempotency-prefix.sh           # CI: `shared/idempotency-config.ts` の factory 経由以外で `keyPrefix:` や `'router|'`/`'dispatcher|'`/`'notifier|'` リテラルが使われていないことを `rg` で検出
└── docs/
    ├── operations.md                         # Service Hook 設定手順、SSM ローテーション、DLQ 再投入
    └── runbook.md                            # 失敗シナリオ別の対処手順
```

### Key Notes

- `workers/<event-type>/` および `buildspecs/<event-type>.yml` は **本 spec の File Structure Plan に含まれない**(各 worker spec が所有)
- `lambda/router/` と `lambda/dispatcher/` と `lambda/dlq-notifier/` は別 package(別 tsconfig / 別 deploy artifact)。共有コードは `shared/` package 経由のみ
- ルーティング設定 (`route-table.ts`) は worker spec 追加のたびに修正される。本 spec は **`RoutingEntry` 型と初期エントリ(空または最初の worker 用 1 件)** を所有し、Phase 2/3 でエントリを追加するだけ
- `infra/cdk/lib/storage-stack.ts` で作成するのは **非機微の `String` シェル**(キュー URL、SNS Topic ARN、TTL など。空文字列または初期値で登録、運用で更新)のみ。**`SecureString`(共有シークレット、PAT 等)は CDK で作成しない**。`docs/operations.md` の bootstrap 手順(AWS CLI `aws ssm put-parameter --type SecureString`)で外部登録し、CDK 側は `StringParameter.fromSecureStringParameterAttributes()` 等で path 参照しつつ Lambda 実行ロールへ KMS 復号権限を含む最小権限の Read を付与する
- **初回デプロイの bootstrap 順序(design 側で確定)**:
  1. **CDK deploy 第 1 回**: KMS CMK(`alias/event-router-{env}`)+ DynamoDB(Idempotency / Attempt Log)+ SQS + SNS + Lambda + IAM grant 一式を作成。この時点では Router Lambda は SecureString 未存在のため認証失敗(疎通不可)
  2. **運用者が AWS CLI で SecureString put**: `aws ssm put-parameter --type SecureString --key-id alias/event-router-{env} --name /event-router/{env}/auth/shared-secret --value '<generated-secret>'`
  3. **疎通テスト**: Service Hook の Test notification で 200 応答確認
  Lambda 実装は **起動時 SecureString 取得失敗を fail-fast で構造化エラーログ出力**(`ssm.ts` で `ParameterNotFound` 例外時の専用ハンドリング)。
- **DLQ → archive-first → notify → delete 運用(全件保証 + at-least-once 通知)**: `lambda/dlq-notifier/` は **EventBridge Scheduler(rate 1 minute)で起動**し、DLQ を `ReceiveMessage(MaxMessages=10)` で取得 → Attempt Log enrich → **STEP 1: S3 Archive Bucket(Object Lock COMPLIANCE)へ全文 PutObject** → **STEP 2: SNS Publish(`sqsMessageId` + `archiveS3Url` + `archiveS3VersionId` 含む)** → STEP 3: Powertools Completed → STEP 4: DLQ `DeleteMessage` の順で処理する。Powertools Idempotency wrapped 関数として実装することで、(1) S3 archive は exactly-once(MessageId 単位 + S3 同 key 冪等 PutObject)、(2) STEP 2 失敗時の next retry は STEP 1 が冪等のため archive は安全に重複 PutObject(Versioning で旧版保持)、(3) DLQ DeleteMessage は STEP 1-3 全成功時にのみ呼出。SNS は STEP 2 失敗 → retry の経路で **at-least-once 通知**(subscriber は `sqsMessageId` で dedup 可能)。**SQS event source mapping を意図的に使わない**(rate 1 min Scheduler のほうが Backoff / 観測性 / 失敗時の再試行制御が単純)。**従来案の "DLQ から削除しない" 方式は MaxMessages=10 上限で 11 件目以降が長時間通知漏れになる構造的欠陥があり不採用**。再投入は `docs/operations.md` の Runbook + 補助 CLI(`scripts/replay-archive.ts`)で運用者が S3 から取り出して明示的に実行
- **Dispatch Attempt Log Table は 2 用途**: (a) **Dispatcher reconciliation gate**: Powertools wrapped 関数の入口で `GetItem`、`status=started` + `buildId` 存在で StartBuild skip + Completed 補修(CodeBuild idempotencyToken 5 分窓を超えた DDB 長期障害でも重複起動しない保証)。(b) **DLQ Notifier 失敗理由参照源**(Req 7.2)。順序 invariant: Dispatcher 成功 path では `recordStarted(buildId)` を Powertools Completed 書き込みより前に upsert

### Modified Files

該当なし(グリーンフィールド)。

## System Flows

### Happy Path: 新規 PR イベントが正常に CodeBuild 起動される

```mermaid
sequenceDiagram
    participant ADO as Azure DevOps Service Hook
    participant APIGW as API Gateway
    participant Router as Router Lambda
    participant SSM as SSM Parameter Store
    participant DDB as DynamoDB Idempotency
    participant SQS as SQS Main Queue
    participant Disp as Dispatcher Lambda
    participant CB as CodeBuild Project

    ADO->>APIGW: POST webhooks azure-devops + Basic auth
    APIGW->>Router: Lambda Proxy invoke
    Router->>SSM: Get shared secret (cached)
    Router->>Router: Verify Basic auth (constant time)
    Router->>Router: Validate payload (zod)
    Router->>Router: Resolve eventType in route-table
    Router->>DDB: PutItem with attribute_not_exists (Powertools)
    DDB-->>Router: New record stored
    Router->>Router: Normalize to CanonicalEvent
    Router->>SQS: SendMessage canonical
    SQS-->>Router: MessageId
    Router-->>ADO: 200 OK accepted
    SQS->>Disp: Event source invocation
    Disp->>SSM: GetParameter routing/{logicalRouteId}/project-name (Powertools cache 300s)
    SSM-->>Disp: resolvedProjectName
    Disp->>CB: StartBuild resolvedProjectName + envVars + idempotencyToken=correlationId
    CB-->>Disp: BuildId
```

### Error Path: 重複到来 / ルーティング外 / 認証失敗

```mermaid
flowchart TD
    Start[POST 受信] --> Auth{Basic 認証OK?}
    Auth -- NO --> R401[401 + log rejected:auth]
    Auth -- YES --> Schema{payload OK?}
    Schema -- NO --> R400[400 + log rejected:bad-request]
    Schema -- YES --> Route{eventType allowed?}
    Route -- NO --> R200a[200 + log rejected:not-routed]
    Route -- YES --> Dedup{重複?}
    Dedup -- YES --> R200b[200 + log deduped]
    Dedup -- NO --> Enqueue{SQS 投入OK?}
    Enqueue -- YES --> R200c[200 + log accepted]
    Enqueue -- NO retries exhausted --> R503[503 + Retry-After + log enqueue-failed]
```

**Key Decisions**:
- `rejected:not-routed` / `deduped` は必ず **200 で返す**(4xx を返すと Service Hook が probation に入る)
- 一時的インフラ障害(SQS / SSM / DynamoDB の SDK retry 後失敗、Powertools Idempotency throw)は **HTTP 503 + `Retry-After` ヘッダ**を返し、Service Hook の retry 対象コード(`408/502/503/504`、最大 8 回再送)に乗せて損失を防ぐ
- HTTP 500 は **Service Hook の probation 入りを許容してよい terminal 異常**(bootstrap 未完 = SecureString `ParameterNotFound`、コード bug 等の運用異常)に限定。500 を返した時点で運用通知 → 解消後に手動 replay の運用フロー

### Async Path: Dispatcher の Idempotent StartBuild(三層抑止 + Attempt Log reconciliation gate)

```mermaid
sequenceDiagram
    participant SQS as SQS Main Queue
    participant Disp as Dispatcher Lambda
    participant DDB as DynamoDB Idempotency Table
    participant Log as DynamoDB Dispatch Attempt Log
    participant CB as CodeBuild Project

    SQS->>Disp: Batch invocation
    Disp->>Disp: Validate CanonicalEvent (zod)
    Disp->>DDB: PutItem dispatcher prefix correlationId (Powertools, inProgressExpiresAfterSeconds=90)
    alt 新規(InProgress 記録成立)
        DDB-->>Disp: New record
        Disp->>Log: GetItem by correlationId (reconciliation gate)
        alt Attempt Log status=started + buildId 存在
            Log-->>Disp: { status: started, buildId }
            Note over Disp,CB: 前回 StartBuild は成功済(Powertools Completed 書き込み失敗で IN_PROGRESS が削除された past run)。<br/>**StartBuild は呼び直さず**、既知の buildId で Completed を補修して終了。<br/>5 分窓を超えた DDB 障害でも重複起動しない。
            Disp->>DDB: Update to Completed with existing buildId
            Disp-->>SQS: Delete message
        else Attempt Log 未起動 or status≠started
            Note over Disp,CB: Resolve logicalRouteId → projectName via SSM<br/>(Powertools Parameters cache=300s)
            Disp->>CB: StartBuild resolvedProjectName + envVars + idempotencyToken=correlationId
            CB-->>Disp: BuildId(同 token の 5 分内再呼出は同じ BuildId を返す)
            Disp->>Log: UpsertItem status=started, buildId, lastAttemptAt (**reconciliation gate に必須**)
            Disp->>DDB: Update to Completed with buildId (Powertools 公開 API のみ使用)
            Disp-->>SQS: Delete message
        end
    else SQS 再配信(Completed 存在)
        DDB-->>Disp: AlreadyCompleted
        Disp->>Disp: Skip StartBuild + log dispatcher:skipped
        Disp-->>SQS: Delete message
    else IN_PROGRESS 残置(前回 Lambda timeout / crash 直後の短期窓)
        DDB-->>Disp: AlreadyInProgressError
        Note over Disp,DDB: Powertools 状態は触らない。<br/>inProgressExpiresAfterSeconds=90s 経過で自動失効。<br/>Timing invariant: max(LambdaTimeout=30s, expiresAfter=90s) + VT=60s = 150s < 300s<br/>(CodeBuild idempotencyToken 5 分窓内に必ず再試行が完了)<br/>失効後は再配信時に Attempt Log gate で reconciliation
        Disp-->>SQS: batchItemFailures(visibility timeout 経過で再配信)
    else CodeBuild throttle / quota 枯渇
        Disp->>Log: UpsertItem status=failed, lastFailureReason=throttle, lastAttemptAt, attemptCount++
        Disp->>SQS: SendMessage (元 CanonicalEvent + attr throttleAttempt=N+1, DelaySeconds=min(60*2^N, 900))
        Note over Disp,DDB: throw RequeuedForThrottleSignal (sentinel) →<br/>Powertools が既定挙動で IN_PROGRESS を削除。<br/>**例外は idempotency wrapper の外側で outer-handler が catch** し、<br/>当該メッセージを batch success(=削除)に変換。<br/>新メッセージは delay 後に新 receiveCount=1 で再処理。
        Disp-->>SQS: 元メッセージ success(削除、batchItemFailures に含めない)
    else StartBuild terminal 失敗(auth / parameter mismatch / validation / throttle attempts 上限超過)
        Disp->>Log: UpsertItem status=failed, lastFailureReason=<error>, lastAttemptAt, attemptCount++
        Disp->>DDB: Powertools 既定で IN_PROGRESS 削除(throw により)
        Disp-->>SQS: batchItemFailures(maxReceiveCount=10 で DLQ)
    end
```

**Throttle 再 enqueue の制御契約(`RequeuedForThrottleSignal`、Issue 2 対応)**

```typescript
// lambda/dispatcher/throttle.ts
/**
 * 専用 sentinel 例外。Powertools idempotent wrapped 関数の内部で
 * SendMessage(再 enqueue)成功後に throw される。
 * outer-handler が必ずこの型を catch して batch success に変換する。
 */
export class RequeuedForThrottleSignal extends Error {
  readonly kind = "RequeuedForThrottle" as const;
  constructor(
    public readonly originalMessageId: string,
    public readonly newMessageId: string,
    public readonly throttleAttempt: number,
  ) {
    super(`requeued for throttle: attempt=${throttleAttempt}`);
  }
}
```

**制御フロー(Dispatcher handler.ts、layer order)**:

```typescript
// 擬似コード
async function dispatchEventInner(event: CanonicalEvent): Promise<void> {
  // ↑ Powertools `@idempotent` で wrap される最内層
  await attemptLogGate(event.correlationId);  // reconciliation gate
  try {
    const buildId = await startBuild(event);
    await recordStarted(event.correlationId, buildId);
    // → wrapped 関数の正常 return = Powertools が Completed 書き込み
  } catch (err) {
    if (isThrottleAllowlisted(err)) {
      const attempt = (event.throttleAttempt ?? 0) + 1;
      if (attempt > MAX_THROTTLE_ATTEMPTS) throw err;  // terminal 経路
      await recordFailure(event.correlationId, "throttle");
      const newMessageId = await sendMessageWithDelay(event, attempt);
      throw new RequeuedForThrottleSignal(event.sqsMessageId, newMessageId, attempt);
      // ↑ Powertools が IN_PROGRESS 削除 + sentinel を outer に伝播
    }
    await recordFailure(event.correlationId, errorReason(err));
    throw err;  // terminal 経路 → outer は batchItemFailures
  }
}

// outer-handler(SQS batch handler)
export async function handler(event: SQSEvent) {
  const itemFailures: SQSBatchItemFailure[] = [];
  for (const record of event.Records) {
    try {
      await dispatchEventInner(parse(record));  // Powertools idempotent
    } catch (err) {
      if (err instanceof RequeuedForThrottleSignal) {
        // 元メッセージは batch success(=削除)。新メッセージは別途 delay enqueue 済
        logger.info("dispatcher:throttled-requeued", { ... });
        continue;
      }
      if (err instanceof IdempotencyAlreadyInProgressError) {
        itemFailures.push({ itemIdentifier: record.messageId });  // 短期窓再試行
        continue;
      }
      // terminal: SQS retry → maxReceiveCount=10 で DLQ
      itemFailures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures: itemFailures };
}
```

**契約(invariant)**:
- `RequeuedForThrottleSignal` は **Powertools wrapped 関数の内部から throw** され、**outer-handler が必ず catch** する。catch 位置を間違えると元メッセージが batchItemFailures に含まれて二重経路化するリスクがあるため、outer-handler にこの型を専用に処理する分岐を **必須** とする
- SendMessage(新 delayed message)→ throw の順を厳守。SendMessage 失敗時は `throw err`(再試行に委ねる、新メッセージは作られない)
- `recordFailure(throttle)` は SendMessage より前に実行(SendMessage 後の失敗で記録が抜けないように、Attempt Log は楽観的でよい — `lastFailureReason=throttle` が即時反映される必要はない)
- outer-handler の分岐順序: **`RequeuedForThrottleSignal` → `IdempotencyAlreadyInProgressError` → その他 = batchItemFailures**(分岐順を間違えると short-circuit が崩れる)

**Key Decisions**:
- **四層の重複起動抑止(本基盤側で完結、Req 4.2/4.4/9.4 contract)**:
  1. **Router 段 Powertools Idempotency**(resource-derived key、**TTL 初期 6 時間**)で SQS への重複 enqueue を抑止。Service Hook 8 回再送(間隔最大数十分)の最大窓 + 安全マージンを内包
  2. **Dispatcher 段 Powertools Idempotency**(`correlationId` key、**TTL 初期 14 日 = SQS `MessageRetentionPeriod` 上限と等価**)で SQS at-least-once 再配信および Router TTL 切れ後の Service Hook 再送を吸収。**SQS に滞留中のいかなるメッセージも、対応する Dispatcher idempotency レコードが必ず生存している**ことを TTL 整合で構造的に保証
  3. **Dispatch Attempt Log reconciliation gate**(`correlationId` key、**TTL 14 日 = Dispatcher Powertools と等値**)。Dispatcher が新規処理に入った時点で **Powertools wrapped 関数の最初の処理として** Attempt Log を `GetItem` で参照し、`status=started` + `buildId` が存在すれば「前回 StartBuild は成功 → Powertools Completed 書き込みで失敗 → IN_PROGRESS 削除 → 5 分窓を超えて再配信」という障害シナリオを検知し、**StartBuild を呼び直さず既知の buildId で Powertools Completed を補修して終了**。**これにより CodeBuild idempotencyToken 5 分窓を超えた DDB 障害でも重複 build が起動しない**(層 4 として上位層の保証外領域をカバー)
  4. **CodeBuild `StartBuild` API の `idempotencyToken=correlationId`**(API 側 5 分有効)で、Lambda crash 直後の再配信に対する API レベル exactly-once を提供。Powertools 状態とは独立した API レベル防御。**5 分窓内のリカバリは層 3 を発動させずこの層が吸収**(GetItem 1 回省略の通常経路)
- **層 3(Attempt Log gate)が必要な理由 = 障害境界の閉鎖**: 層 4(CodeBuild API 5 分窓)+ Timing invariant 150s で「Lambda crash 後の short window 自然失効リカバリ」は閉じる。しかし **DDB Idempotency Table の長時間障害(>5 分)** 中に StartBuild が成功していたケースは層 4 では救えない(CodeBuild 側で同 token の memory 期限切れ)。Attempt Log は Dispatcher 自身が成功 path で必ず upsert する持続レコード(TTL 14 日)であり、Dispatcher の再処理時に確認することで 5 分窓を超えた reconciliation が成立する
- **CodeBuild `idempotencyToken` の仕様**: 5 分間有効。同 token で異なるパラメータを送ると `parameter mismatch error` を返す。本基盤では `correlationId`(`subscriptionId:notificationId`)を token として使用し、SQS メッセージから決定論的に導出される `projectName` + `environmentVariablesOverride` のみが入力なので、同 correlationId でパラメータが変わるケースは構造的に発生しない
- **IN_PROGRESS 残置は Powertools 公開 API + timing invariant + Attempt Log gate で完結**: Powertools `IdempotencyAlreadyInProgressError` を捕捉したら **DDB レコードを直接操作せず、`batchItemFailures` で SQS 再試行に委ねる**。短期窓(<5min)は **Timing invariant: `max(LambdaTimeout, inProgressExpiresAfterSeconds) + VisibilityTimeout < 240s`**(CodeBuild idempotencyToken 5 分 = 300s に対し 60s 安全マージン)を構造的に保ち(初期値 Lambda timeout=30s / inProgressExpiresAfterSeconds=90s / VT=60s で合成最大 150s)、CodeBuild API 側 idempotencyToken が同一 BuildId を返す。長期窓(>5min、DDB 長期障害)は層 3 の Attempt Log reconciliation gate が StartBuild を呼ばず Completed を補修。**手動の Force-Update Completed や DDB 直接更新は禁止**
- **CodeBuild throttle / quota 枯渇の専用ハンドリング(Req 9.3 保証、再 enqueue + DelaySeconds 方式 + `RequeuedForThrottleSignal` 制御契約)**: Dispatcher は `ThrottlingException` / `LimitExceededException` / `ServiceUnavailableException` / **`AccountLimitExceededException`**(CodeBuild のアカウントクォータ枯渇エラー)を **terminal エラーと区別して捕捉**し、対象メッセージを `SQSClient.send(new SendMessageCommand(...))` で **同 Main Queue へ再 enqueue**(同 CanonicalEvent body + message attribute `throttleAttempt = N+1`、`DelaySeconds = min(60 * 2^N, 900)` の指数バックオフ、SQS DelaySeconds 上限 900s でキャップ)した直後に **`RequeuedForThrottleSignal` を Powertools wrapped 関数内から throw**。Powertools 既定挙動で IN_PROGRESS が削除され、**outer SQS batch handler がこの sentinel を専用に catch して元メッセージを batch success(=削除)に変換**する(`batchItemFailures` には含めない)。**`ChangeMessageVisibility` 方式は採用しない理由**: 受信回数(`ApproximateReceiveCount`)が消費され `maxReceiveCount=10` に到達して DLQ 落ちする問題があるため、再 enqueue で `receiveCount=1` の新メッセージとして扱う。`MAX_THROTTLE_ATTEMPTS=20`(SSM 可変)で **累積最大 ~4 時間以上のクォータ復旧待ち** を確保(60+120+240+480+900*16 ≈ 4.25h)。`MAX_THROTTLE_ATTEMPTS` を超えたら terminal 扱いに切り替え(`RequeuedForThrottleSignal` を throw せず通常 throw → outer は batchItemFailures)→ maxReceiveCount=10 で DLQ 行き
- **Worker 側 `CORRELATION_ID` 利用は defense-in-depth(本 contract の前提条件ではない)**: Router 6h + Dispatcher 14d + API 5min の三層で本基盤の重複起動抑止は完結する。worker 側の `CORRELATION_ID` 利用は本基盤の保証が万一破綻した場合の Azure DevOps API 副作用(comment / Work Item 更新)保護用 defense-in-depth であり、本基盤の Req 4.2/4.4/9.4 contract に依存させない
- Dispatch Attempt Log の TTL は 14 日(**Dispatcher の reconciliation gate Read 源** + DLQ 通知 enrich + 運用調査の 3 用途、SQS retention 上限と等値で保つ)
- Attempt Log は **(a) Dispatcher の reconciliation gate**(`status=started` で StartBuild 重複呼出を防ぐ)と **(b) DLQ Notifier の SNS 通知 enrich Read 源**(失敗理由 `lastFailureReason` を SNS message + S3 archive に含めて Req 7.2 を満たす)の 2 用途を担う。Dispatcher 成功 path では **必ず `recordStarted(buildId)` を Powertools Completed 書き込みより前に実行** することで、後続の Completed 失敗を Attempt Log で吸収可能にする(順序 invariant)

### DLQ Path: archive-first → notify → delete(全件保証 + at-least-once 通知)

```mermaid
sequenceDiagram
    participant Sched as EventBridge Scheduler rate 1m
    participant Notifier as DLQ Notifier Lambda
    participant DLQ as SQS DLQ
    participant Log as DynamoDB Dispatch Attempt Log
    participant DDB as DynamoDB Idempotency Table
    participant S3 as S3 DLQ Archive Bucket (Object Lock COMPLIANCE)
    participant SNS as SNS Failure Topic
    participant Logs as CloudWatch Logs

    Sched->>Notifier: Invoke (every 1 minute)
    Notifier->>DLQ: ReceiveMessage (MaxMessages=10, VisibilityTimeout=120s)
    DLQ-->>Notifier: Up to 10 messages
    loop for each message (Powertools-wrapped)
        Notifier->>Notifier: Parse CanonicalEvent (best-effort)
        Notifier->>DDB: PutItem notifier|<sqsMessageId> (Powertools, IN_PROGRESS)
        alt 新規(未処理)
            DDB-->>Notifier: New record claimed
            Notifier->>Log: GetItem by correlationId
            Log-->>Notifier: lastFailureReason, lastAttemptAt, attemptCount
            Notifier->>S3: **STEP 1: PutObject yyyy/MM/dd/{sqsMessageId}.json (Object Lock retention=90d、冪等 = 同 key 上書き、Versioning で旧版保持)**
            S3-->>Notifier: VersionId
            Notifier->>SNS: **STEP 2: Publish enriched failure event** (含む: sqsMessageId, archiveS3Url, archiveS3VersionId, correlationId, lastFailureReason — subscriber dedup 可能)
            SNS-->>Notifier: SNS MessageId
            Notifier->>DDB: STEP 3: Powertools Completed (archive+notify both ok)
            Notifier->>DLQ: STEP 4: DeleteMessage (after STEP 1-3 全成功)
            Notifier->>Logs: Structured log dlq:archived-and-notified
        else 既処理(Powertools AlreadyCompleted)
            DDB-->>Notifier: Already done
            Note over Notifier,DLQ: 既に archive+notify 済 → 残留 DLQ は<br/>VT 切れ後の多重 receive 等。<br/>DeleteMessage で掃除。
            Notifier->>DLQ: DeleteMessage (cleanup)
            Notifier->>Logs: Structured log dlq:already-archived-deleted
        else STEP 1 失敗(S3 PutObject / KMS Encrypt 障害)
            Notifier->>Logs: Error log dlq:archive-failed
            Note over Notifier,DDB: Powertools throw 既定で IN_PROGRESS 削除。<br/>**SNS Publish は呼ばれない**(重複通知 0)→ <br/>VT=120s 経過で次回 Scheduler 起動時に STEP 1 から再試行。
        else STEP 2 失敗(SNS Publish 障害、STEP 1 は成功済)
            Notifier->>Logs: Error log dlq:notify-failed-after-archive
            Note over Notifier,DDB: Powertools throw 既定で IN_PROGRESS 削除。<br/>S3 archive は既に存在(同 key の冪等 PutObject、Versioning で旧版保持)。<br/>次回 Scheduler 起動で STEP 1 を冪等再実行 + SNS Publish 再試行<br/>= **SNS は at-least-once**(重複通知発生し得る、subscriber 側で sqsMessageId / archiveS3VersionId で dedup)。
        end
    end
```

**Key Decisions**:
- **archive-first → notify → delete の順序保証(Issue 2 対応)**: STEP 1(S3 archive)を先に実行することで、SNS Publish 成功後の archive 失敗で IN_PROGRESS が削除されて再 Publish される多重通知ループを構造的に排除。**SNS Publish 失敗 → archive は成功済 → 再試行で archive は同 key 冪等上書き(Versioning で旧版保持)+ SNS 再 Publish** の経路では SNS は **at-least-once 通知** となるが、archive と DLQ DeleteMessage は冪等
- **SNS 通知は at-least-once と明示**(Req 7.1): subscriber(Slack / Email / PagerDuty)側での dedup を支援するため、SNS message に **`sqsMessageId`(DLQ メッセージ一意 ID)+ `archiveS3Url`(`s3://event-router-{env}-dlq-archive/yyyy/MM/dd/{sqsMessageId}.json`)+ `archiveS3VersionId`** を必ず含める。subscriber は `sqsMessageId` をキーに自前 dedup を実装可能(運用で必要であれば。本基盤は exactly-once 通知を保証しない代わりに被通知側ノイズを `sqsMessageId` を見れば identify できる構造で吸収)
- **archive-first で全件処理保証**: 各 invoke で MaxMessages=10 を取り出し、STEP 1-4 を Powertools 単一冪等トランザクション内で実行。DLQ 滞留は新規失敗 + STEP 1 失敗継続のみに収束(従来の "削除しない" 方式が抱えていた "11 件目以降が長時間通知漏れ" 問題を構造的に解消、Req 7.1 の "任意のメッセージが DLQ に送出されたとき通知" を満たす)
- **VisibilityTimeout=120s / Scheduler rate=1m の根拠**: STEP 1-4 の 4 ステップが Lambda 実行内で完了する必要があるため、VT を 120s に拡大(処理予算 + ネットワーク再試行余地)。Scheduler rate 1m に対して VT > rate となるが、Powertools 冪等で多重 ReceiveMessage は no-op 化(`AlreadyCompleted` で DeleteMessage 掃除のみ)
- **不変保持要件は S3 Object Lock COMPLIANCE で担保**: バケット作成時に Object Lock を有効化、PutObject 毎にデフォルト retention 90 日を強制(運用変更は SSM `dlq-archive/lock-retention-days`)。**COMPLIANCE モードは root account でも DeleteObject 不可**(Req 7.4 "メッセージは保全" を DLQ より強い保証で満たす)。Bucket Versioning + Bucket Policy で `s3:DeleteObject` を全 principal 拒否、追加防御として Notifier の IAM にも DeleteObject を付与しない
- **archive object schema**: 1 オブジェクト = 1 DLQ メッセージ全文(JSON: `{ sqsMessageId, receiptHandle, body, attributes, messageAttributes, archivedAt, lastFailureReason, attemptCount, lastAttemptAt }`)。`replay-archive.ts` はこの構造から body のみを取り出して Main Queue へ再送。SNS の `snsMessageId` は archive object に含めない(STEP 2 失敗時の at-least-once 経路で複数の SNS MessageId が後続再試行で生成され得るため、対応関係を archive 側で固定すると整合が取れなくなる)
- **多重 archive 抑止**は MessageId 単位の Powertools Idempotency(`notifier|<sqsMessageId>`、TTL 14 日)+ S3 同 key 冪等 PutObject で構造的に保証。S3 Versioning で旧版が残るため監査痕跡は失われない
- **失敗メタデータ enrich**: `Dispatch Attempt Log` を `correlationId` で照会し、`lastFailureReason` / `lastAttemptAt` / `attemptCount` を SNS message + S3 archive object の両方に含める(Req 7.2)。Attempt Log にエントリが無い場合(Dispatcher がそもそも起動失敗した等)は `unknown` として Publish + archive
- **Notifier 1 起動あたりの処理上限**: MaxMessages=10 × Lambda 実行時間内 1 ループのみ(Lambda 内で複数回 ReceiveMessage しない)。Scheduler rate=1m とあわせて 600 msg/h の処理スループット。<100 events/min 想定では DLQ 滞留 100 件でも 10 分以内に消化
- **EventBridge Scheduler を使う理由**: rate 1 min の固定スケジュールで Notifier を起動するシンプルな polling モデル。`SendMessageWithDelay` 等の Backoff 制御が不要になり、Powertools Idempotency と組み合わせて archive-first(S3→SNS→Completed→DLQ Delete) 順序を `IdempotencyAlreadyInProgressError` 経由で構造的に保証できる
- **DLQ 滞留 alarm の意味の再定義**(Req 7.3): 新方式では DLQ は本来空に収束するため、滞留 = (a) Notifier Lambda 自体の障害、(b) S3 archive PutObject 失敗の継続、(c) 大量失敗の発生 のいずれかを示す **強い signal**。閾値: `ApproximateNumberOfMessagesVisible >= 5` を 3 期間連続で alarm
- **DLQ 再投入手段**: `docs/operations.md` の Runbook + 補助 CLI(`scripts/replay-archive.ts`)で、運用者が **S3 Archive Bucket からメッセージ JSON を取得** → body を Main Queue に再送。S3 オブジェクトは Object Lock COMPLIANCE で削除されないため、再送後も調査記録として保持される(notifier idempotency 記録は TTL 14 日で自然失効、再送時は新 receiveCount=1 で処理再開)

## Requirements Traceability

| Requirement | Summary | Components | Interfaces | Flows |
|---|---|---|---|---|
| 1.1 | HTTPS POST 受信時に共有シークレット検証 | API Gateway, Router Lambda, `auth.ts`, SSM | Basic 認証ヘッダ | Happy Path / Error Path |
| 1.2 | 共有シークレットを Basic 認証パスワードとして照合(定数時間比較) | `auth.ts` | `verifyBasicAuth(headers, expectedSecret)` | Error Path Auth |
| 1.3 | 認証失敗時に 401 を返却 | `auth.ts`, `handler.ts` | HTTP 401 | Error Path |
| 1.4 | payload 不正時に 400 を返却 | `handler.ts`, zod | HTTP 400 | Error Path |
| 1.5 | HTTPS 以外を受け付けない | API Gateway HTTP API | プロトコル制約 | — |
| 1.6 | 共有シークレット値を一切ログに含めない | `auth.ts`, `result-log.ts`, Logger 設定 | redaction | — |
| 1.7 | コード変更なしで SSM 値更新だけでローテーション可能 | `ssm.ts`(Powertools Parameters cache TTL) | SSM パス参照 | — |
| 1.8 | 認証成功でも後続の routing/dedup を経るまで起動しない | `handler.ts` パイプライン順序 | 段階的検証 | Error Path |
| 2.1 | コード同梱ルーティング設定が唯一の経路解決源(eventType → logicalRouteId はコード固定、logicalRouteId → 実 projectName は CDK Route Registry が source of truth、SSM は deploy 派生) | `route-table.ts`(eventType → logicalRouteId), `RoutingEntry` 型, `resolve-project.ts`(SSM 経由 logicalRouteId → projectName), `infra/cdk/route-registry.ts`(logicalRouteId → projectName SoT)+ `route-validator.ts`(deploy-time `DescribeProjects` 検証)+ CDK IAM / SSM Parameter テンプレート(同一配列から派生) | `resolveRoute(eventType): logicalRouteId`、`resolveProjectName(logicalRouteId): projectName`(SSM cache、SoT は CDK) | Happy Path Route |
| 2.2 | 認証成功 + ルーティング有時に CanonicalEvent へ正規化 | `normalize-azure-event.ts`, `canonical-event.ts` | `normalize(payload, route): CanonicalEvent` | Happy Path |
| 2.3 | ルーティング外は 200 + `rejected:not-routed` ログ | `handler.ts`, `result-log.ts` | HTTP 200 | Error Path |
| 2.4 | ルーティング設定は payload 等から上書き不可 | `route-table.ts` の eventType → logicalRouteId マップを `as const` で凍結 + SSM `/event-router/{env}/routing/*/project-name` は **CDK Route Registry を SoT として deploy 派生**(payload からも手動 CLI からも到達不能、運用は IaC 経由のみ)+ Dispatcher IAM の StartBuild Resource を Route Registry から全 Project ARN に束縛(SSM 改竄に対する深層防御)+ deploy-time validator(`DescribeProjects` 実在検証) | 静的不変 + IAM Resource 束縛 + IaC 単一経路 | — |
| 3.1 | 各 CodeBuild Project の buildspec は IaC のみで確定 | (Out of boundary: 各 worker spec の CDK) | CDK Project の `source.buildSpec` | — |
| 3.2 | `StartBuild` 時に `buildspecOverride` を一切渡さない | `start-build.ts` | `StartBuildInput` の型制約 | Happy Path Disp |
| 3.3 | payload / SSM 任意 / 任意入力を buildspec の入力源にしない | `start-build.ts`(StartBuildParams 独自最小型で `buildspecOverride`/`sourceVersion` 等を排除), `route-table.ts`(payload 由来の eventType のみで logicalRouteId を解決), `resolve-project.ts`(SSM 値は projectName のみ取得し buildspec 系には触れない) | 静的閉鎖 + IAM Resource 束縛 | — |
| 3.4 | 上書きは `projectName` + `environmentVariablesOverride` に限定 | `start-build.ts` の引数型 | 限定インターフェース | — |
| 3.5 | buildspec 変更は repo + CDK 再デプロイのみ | (運用) docs/operations.md | — | — |
| 4.1 | 認証/ルーティング通過後に dedup キー算出 | Router `idempotency.ts`, Dispatcher `idempotency.ts` | `deriveKey(canonical): string`(Router=resource ベース、Dispatcher=`correlationId`) | Happy Path Dedup / Async Path |
| 4.2 | 重複時はキューに入れず 200 + `deduped` ログ + StartBuild は三層抑止(Router dedup + Dispatcher Powertools + CodeBuild `idempotencyToken`)で 1 回に収束 | Router Powertools Idempotency, Dispatcher Powertools Idempotency, CodeBuild `StartBuild` の `idempotencyToken=correlationId`(5 分窓 API exactly-once), `result-log.ts` | `IdempotencyAlreadyInProgressError`, `IdempotencyItemAlreadyExistsError`, `StartBuildCommandInput.idempotencyToken` | Error Path Dedup / Async Path |
| 4.3 | 新規 dedup レコードは TTL 付き、期限切れで再処理可 | DynamoDB Idempotency Table TTL(Router/Dispatcher/Notifier 別 prefix・別 TTL)、Dispatch Attempt Log TTL=14d | DDB TTL、`/event-router/{env}/idempotency/router-ttl-seconds` `/dispatcher-ttl-seconds` `/notifier-ttl-seconds` `/attempt-log-ttl-seconds` | — |
| 4.4 | dedup 判定はキュー投入とジョブ起動の前 + 三層抑止 + TTL 整合(Router 6h、Dispatcher 14d = SQS retention)で **本基盤側で完結**。Service Hook 8 回再送窓を全カバー | Router `handler.ts` 順序 + `makeIdempotent` ラップ(TTL 6h)、Dispatcher `handler.ts` の `makeIdempotent`(TTL 14d)+ `StartBuild idempotencyToken` | 段階的検証 + 三層冪等性 + TTL 整合(SQS retention 等価) | Happy Path / Async Path |
| 5.1 | dedup 通過 → SQS 投入 → 200 返却 | `enqueue.ts`, `handler.ts` | HTTP 200 | Happy Path |
| 5.2 | 認証から HTTP 応答 p95 3 秒以内 | Router Lambda 全体、SSM/DDB キャッシュ戦略 | 性能目標 | — |
| 5.3 | キュー投入の一過性失敗を規定回再試行 | `enqueue.ts`(SDK retry strategy) | AWS SDK retries | — |
| 5.4 | 一時的インフラ失敗時に Service Hook 再試行に委ねる | `handler.ts` の catch(分岐: 一時的失敗 → **HTTP 503 + `Retry-After: 30`**、bootstrap 未完 / 未捕捉例外 → HTTP 500 で probation 許容) | Service Hook の retry 対象コード合わせ(`408/502/503/504`)| Error Path |
| 5.5 | 実処理を同期応答前に完了させない | パイプライン設計(SQS 境界) | 非同期化 | Happy Path |
| 6.1 | キュー取り出し時に解決済みプロジェクトを起動 | Dispatcher `handler.ts`, `start-build.ts`, Dispatcher `idempotency.ts` | SQS event source mapping、idempotent StartBuild | Happy Path / Async Path |
| 6.2 | 規定 env vars を渡す | `start-build.ts`, `env-var-contract.ts` | `EnvironmentVariablesOverride` | — |
| 6.3 | 起動失敗(スロットル等)はキュー再試行 + 三層抑止で重複起動防止 | Dispatcher `handler.ts`(`reportBatchItemFailures`)+ Powertools Idempotency + CodeBuild `idempotencyToken` | SQS retry、再試行時は同 `idempotencyToken=correlationId` による API 側 5 分窓 exactly-once | Async Path |
| 6.4 | 規定回試行後の失敗で DLQ へ送出 + 失敗理由を Attempt Log に upsert | SQS Redrive Policy + Dispatcher `attempt-log.ts`(`status=failed` upsert) | DLQ + Dispatch Attempt Log の lastFailureReason | Error Path Disp / DLQ Path |
| 6.5 | eventType ごとに IAM/timeout/compute/Secrets 独立 | (Out of boundary: 各 worker spec の Project 定義) | CDK Project | — |
| 7.1 | DLQ 到着で SNS トピックに発火(**全件保証 + at-least-once 通知**) | `queue-stack.ts`(EventBridge Scheduler rate 1m → DLQ Notifier → ReceiveMessage MaxMessages=10 → **STEP 1: S3 PutObject → STEP 2: SNS Publish → STEP 3: Powertools Completed → STEP 4: DLQ DeleteMessage**)、`archive-stack.ts`、`lambda/dlq-notifier/` | EventBridge Scheduler invoke → SQS `ReceiveMessage` → S3 `PutObjectCommand` → SNS `PublishCommand` → SQS `DeleteMessageCommand` | DLQ Path |
| 7.2 | DLQ メッセージから eventType / リソース ID / `CORRELATION_ID` / **lastFailureReason / lastAttemptAt** / attemptCount 取得可 | DLQ Notifier Lambda、CanonicalEvent 構造、**Dispatch Attempt Log Table**、**S3 Archive Bucket(調査時の永続参照源)** | DLQ message body + Dispatch Attempt Log GetItem + S3 Archive GetObject | DLQ Path |
| 7.3 | DLQ 滞留件数メトリクスを継続エクスポート + Alarm | CloudWatch Metrics(SQS 標準)+ CloudWatch Alarm → SNS Failure Topic。新方式では DLQ は空に収束するため、滞留 = Notifier 障害 / archive 失敗 / 大量失敗の signal | `ApproximateNumberOfMessagesVisible >= 5 for 3 periods` | — |
| 7.4 | DLQ 再投入手段の提供 + メッセージは保全(不変保持) | **S3 Archive Bucket(Object Lock COMPLIANCE retention=90d、Versioning、KMS 暗号化、s3:DeleteObject 全 principal 拒否)** + DLQ Notifier の archive-first(S3→SNS→Completed→DLQ Delete) 運用 + `docs/operations.md` の正式 Runbook + 補助 CLI(`scripts/replay-archive.ts`、archive から取得して Main Queue 再送) | S3 Object Lock + AWS CLI/コンソール手順 + `scripts/replay-archive.ts` | DLQ Path |
| 7.5 | SNS 購読(メール / Slack 等)は責務外 | Out of boundary | — | — |
| 8.1 | 結果分類ログ(`accepted`、`deduped`、`rejected:*`)を `CORRELATION_ID` 付きで残す | `result-log.ts`, Powertools Logger | 構造化ログ | Happy / Error |
| 8.2 | ジョブ起動成否を同一 `CORRELATION_ID` で追記 | Dispatcher `handler.ts`, Logger | 構造化ログ | Happy Path |
| 8.3 | 受信/dedup/起動成功/起動失敗/DLQ 滞留メトリクス出力 | Powertools Metrics, CloudWatch | EMF | — |
| 8.4 | シークレットをログ/メトリクスに含めない | Logger redaction、`auth.ts` の値返却禁止 | 静的設計 | — |
| 9.1 | 100 events/min 時にエラー率 1% 以下 | Lambda 同時実行設定 + Reserved Concurrency | キャパシティ | — |
| 9.2 | 上限超過時は SQS でバッファし応答時間劣化を最小化 | SQS event source mapping | バックプレッシャ | — |
| 9.3 | CodeBuild クォータ達成時は SQS で保持し復旧後再開 | Dispatcher の throttle allowlist(`ThrottlingException`/`LimitExceededException`/`ServiceUnavailableException`/**`AccountLimitExceededException`**)+ **再 enqueue + DelaySeconds + `RequeuedForThrottleSignal` 制御契約**(`SendMessageCommand` で `DelaySeconds=min(60*2^N, 900)`、message attribute `throttleAttempt` → sentinel throw → outer-handler catch で元メッセージ batch success)+ `MAX_THROTTLE_ATTEMPTS=20`(SSM 可変)+ SQS `MessageRetentionPeriod=14d` + Dispatcher `Reserved Concurrency=5` | `SendMessageCommand` 経由の再 enqueue + sentinel 専用 catch、message attribute による throttle 累積追跡 | Async Path throttle/quota 分岐 |
| 9.4 | 同一 dedup キーの大量重複到来を **三層抑止**(Router 6h + Dispatcher 14d = SQS retention + CodeBuild `idempotencyToken` 5min)で 1 回に収束。本基盤側で Service Hook 再送窓を完全カバー | Router Powertools Idempotency(TTL 6h)+ Dispatcher Powertools Idempotency(TTL 14d)+ CodeBuild `StartBuild idempotencyToken=correlationId` | DDB 条件書き込み(2 段、TTL 整合で SQS 滞留窓を完全カバー)+ CodeBuild API 5 分窓 exactly-once | Error Path Dedup / Async Path |
| 10.1 | 全 AWS リソースを IaC のみで作成可能(SecureString は除外) | CDK 3 stacks + `docs/operations.md` の SecureString bootstrap 手順 | CloudFormation + AWS CLI(SecureString のみ) | — |
| 10.2 | 単一アカウント・単一リージョン構成 | CDK app の env 設計 | — | — |
| 10.3 | 環境変数 + 機微値を SSM で一元管理、コードに含めない | `storage-stack.ts`(`String` シェル)、`ssm-paths.ts`, `ssm.ts`, `docs/operations.md`(SecureString) | SSM パス | — |
| 10.4 | 機微値は `SecureString`(KMS 暗号化)、`String` 不可 | `docs/operations.md` の bootstrap 手順 + CDK 側で path 参照のみ(SecureString 作成は CFN 制約のため CDK 管理外) | AWS CLI `aws ssm put-parameter --type SecureString --key-id ...` | — |
| 10.5 | パス階層 `/event-router/{env}/...` で環境分離 | `ssm-paths.ts`, CDK env | パス命名 | — |
| 10.6 | 値更新時の参照側再起動・再デプロイ要否を運用者に明示 | `docs/operations.md`(Powertools Parameters の `cacheTtlSeconds` 明記)、SecureString ローテーション手順 | docs | — |
| 10.7 | Lambda / ジョブランナーには必要パスのみ最小権限 + KMS 復号 | CDK の IAM Policy 各 Stack(SecureString 参照側に KMS Decrypt 追加) | IAM + KMS Key Policy | — |
| 10.8 | 再デプロイで dedup 記録 / DLQ メッセージを破壊しない | `removalPolicy: RETAIN`、SSM SecureString は CDK 管理外なので削除されない | CDK CFN 設定 | — |
| 10.9 | 複数環境を同一 IaC + パス差分で構成可能 | CDK app の env パラメータ化 + 環境ごとの SecureString bootstrap | CDK Stage + 運用 Runbook | — |
| 11.1 | 新規 eventType 追加で既存ルートに影響なし | `route-table.ts` への eventType → logicalRouteId 追記 + **CDK Route Registry**(`infra/cdk/route-registry.ts`)に新 logicalRouteId → projectName 1 行追加(SSM Parameter / IAM Resource / deploy-time validator が同時派生)+ `cdk deploy` | TypeScript 型整合 + Route Registry 単一配列 + 自動派生 | — |
| 11.2 | eventType ごとの IAM/timeout/compute/Secrets 独立紐付け許容 | 本基盤は logicalRouteId だけを保持(実 projectName は SSM)。各 worker spec が CodeBuild Project 本体を所有し IAM/timeout/compute/Secrets を独立に定義 | (worker spec の Project 定義) | — |
| 11.3 | 共通正規化スキーマで扱えない時は正規化処理を一緒に追加可能 | `normalize-azure-event.ts` の eventType 別分岐 | discriminated union | — |
| 11.4 | 既存 eventType の Worker 追加・差し替えで後方互換破壊なし | 共通スキーマと env var contract のバージョン管理(`schemaVersion: "1"`)。**重複起動抑止 contract は本基盤側で完結**しているため worker 差し替え時の dedup 整合確認は不要 | schema version | — |

## Components and Interfaces

| Component | Layer | Intent | Req | Key Dependencies (P0/P1) | Contracts |
|---|---|---|---|---|---|
| API Gateway HTTP API | Ingress | HTTPS 受信 + Lambda Proxy | 1.1, 1.5 | Router Lambda(P0) | API |
| Router Lambda | Sync compute | 認証 → 検証 → ルーティング → dedup → 投入 | 1, 2, 4, 5 | SSM(P0), DynamoDB(P0), SQS(P0) | Service, API |
| `auth.ts` | Router 内部 | Basic 認証検証(定数時間) | 1.1, 1.2, 1.3, 1.6 | SSM(P0) | Service |
| `normalize-azure-event.ts` | Router 内部 | Service Hook payload → CanonicalEvent | 2.2, 11.3 | zod(P1) | Service |
| `route-table.ts` | Router 内部 | **eventType → logicalRouteId** 解決(allowlist、コード固定不変。実 projectName は SSM 解決) | 2.1, 2.4, 11.1 | — | Service |
| Router `idempotency.ts` | Router 内部 | Powertools Idempotency 設定 + key prefix `router\|` + キー算出 | 4.1, 4.2, 4.3, 4.4, 9.4 | DynamoDB(P0), Powertools(P0) | Service, State |
| `enqueue.ts` | Router 内部 | SQS SendMessage(リトライ・タイムアウト) | 5.1, 5.3, 5.4 | SQS(P0) | Service |
| `result-log.ts` | Router/Dispatcher/Notifier 共通 | 構造化結果ログ + redaction | 7.2, 8.1, 8.2, 8.4 | Powertools Logger(P0) | Service |
| `ssm.ts` | Router 内部 | SSM Parameter キャッシュ取得 | 1.7, 10.3 | Powertools Parameters(P0) | Service |
| Dispatcher Lambda | Async compute | SQS バッチ取り出し → 三層抑止の StartBuild(Powertools + CodeBuild idempotencyToken) | 3.2, 3.3, 3.4, 4.2, 4.3, 4.4, 6, 9.4 | SQS(P0), CodeBuild(P0), DynamoDB(P0), Powertools(P0) | Event, Batch, State |
| Dispatcher `idempotency.ts` | Dispatcher 内部 | Powertools Idempotency 設定 + key prefix `dispatcher\|` + key=`correlationId`(SQS 再配信抑止用途) | 4.2, 4.4, 6.3, 9.4 | DynamoDB(P0), Powertools(P0) | Service, State |
| Dispatcher `attempt-log.ts` | Dispatcher 内部 | Dispatch Attempt Log の **GetItem(Dispatcher 自身の reconciliation gate Read)** + upsert(started/failed)。`status=started` + `buildId` 存在検出で StartBuild 再呼出を回避し Completed 補修。DLQ Notifier の enrich Read 源も兼ねる | 4.2, 4.4, 6.3, 6.4, 7.2, 9.4 | DynamoDB(P0) | Service, State |
| `start-build.ts` | Dispatcher 内部 | StartBuild 呼び出し(`projectName` + `environmentVariablesOverride` + `idempotencyToken=correlationId` のみ) | 3.2, 3.3, 3.4, 6.1, 6.2 | CodeBuild(P0) | Service |
| DLQ Notifier Lambda | Async compute | EventBridge Scheduler 起動 → ReceiveMessage(MaxMessages=10)→ Attempt Log enrich → **STEP 1: S3 Archive PutObject(Object Lock)→ STEP 2: SNS Publish → STEP 3: Powertools Completed → STEP 4: DLQ DeleteMessage**(archive-first 順序、Powertools 内 atomic) | 7.1, 7.2, 7.4 | EventBridge Scheduler(P0), SQS DLQ(P0), DynamoDB(P0), S3 Archive(P0), SNS(P0), KMS(P0) | Event, Batch, State |
| S3 DLQ Archive Bucket | Storage | DLQ から退避された失敗メッセージの不変保存(Object Lock COMPLIANCE + Versioning + KMS、Lifecycle で長期保存・冷凍化) | 7.2, 7.4, 10.8 | KMS CMK(P0) | Storage |
| `dlq-notifier/archive.ts` | DLQ Notifier 内部 | S3 PutObject ラッパー(retention=90d 自動付与、key=`yyyy/MM/dd/{sqsMessageId}.json`、Content-Type=application/json、Server-Side Encryption=aws:kms) | 7.1, 7.2, 7.4 | S3(P0), KMS(P0) | Service |
| `dlq-notifier/handler.ts` | Notifier 内部 | DLQ ReceiveMessage(MaxMessages=10)+ ペイロード解釈 + Attempt Log 参照 + **STEP 1: S3 archive PutObject → STEP 2: SNS Publish → STEP 3: Powertools Completed → STEP 4: DLQ DeleteMessage**(archive-first、Powertools Idempotency wrapped) | 7.1, 7.2, 7.4 | Powertools Logger(P0), S3(P0), KMS(P0) | Service |
| `dlq-notifier/idempotency.ts` | Notifier 内部 | Powertools Idempotency 設定 + key prefix `notifier\|` + key=`sqsMessageId` | 7.1 | DynamoDB(P0), Powertools(P0) | Service, State |
| `dlq-notifier/attempt-log.ts` | Notifier 内部 | Dispatch Attempt Log の Read のみ(`correlationId` で GetItem) | 7.2 | DynamoDB(P0) | Service |
| `dlq-notifier/publish.ts` | Notifier 内部 | SNS `PublishCommand` ラッパー(enriched failure event) | 7.1, 7.2 | SNS(P0) | Service |
| EventBridge Scheduler | Trigger | DLQ Notifier を rate(1 minute) で invoke | 7.1 | Lambda(P0) | Event |
| SQS Main Queue | Messaging | 同期/非同期境界。retention=14d / VT=60s / maxReceiveCount=10、Dispatcher が throttle 時に **同 Queue へ再 enqueue + DelaySeconds**(message attribute `throttleAttempt`)で receiveCount を浪費せずクォータ復旧待ち | 5.1, 5.5, 6.3, 6.4, 9.2, 9.3 | DLQ(P0), Dispatcher(P0) | Event |
| SQS DLQ | Messaging | 規定回失敗で送出 + Notifier の archive 対象(SNS+S3 archive 後に DeleteMessage、本来空に収束)。retention=14d は archive 失敗継続時の保険 | 6.4, 7.1, 7.2, 7.4 | SQS Main(P0), DLQ Notifier(P0) | Event |
| DynamoDB Idempotency Table(共有) | Storage | Router/Dispatcher/Notifier の dedup レコードを key prefix で名前空間分離 | 4, 7.1 | — | State |
| DynamoDB Dispatch Attempt Log Table | Storage | `correlationId` キーで `status` / `lastFailureReason` / `lastAttemptAt` / `attemptCount` / `buildId` を保持(**DLQ Notifier の SNS enrich 用 Read 源専用**) | 6.4, 7.2 | — | State |
| SNS Failure Topic | Notification | per-message enriched 通知(Notifier 経由)+ DLQ 滞留 Alarm 通知 | 7.1, 7.2, 7.3, 7.5 | DLQ Notifier(P0), CloudWatch Alarm(P0) | Event |
| CloudWatch DLQ Depth Alarm | Observability | 滞留量しきい値超過で SNS に通知 | 7.3 | SQS DLQ(P0), SNS(P0) | Event |
| SSM Parameter Store(本基盤側パス、`String` シェル) | Config | キュー URL / Topic ARN / TTL 等の非機微設定値 | 1.7, 10.3, 10.5 | — | State |
| SSM Parameter Store(本基盤側パス、`SecureString` 外部登録) | Config | 共有シークレット、PAT 等の機微値 | 1.6, 1.7, 10.3, 10.4, 10.6, 10.7 | KMS(P0)、`docs/operations.md` の bootstrap | State |
| `shared/canonical-event.ts` | Shared types | SQS メッセージスキーマ + 型 | 2.2, 11.3, 11.4 | zod(P0) | Event |
| `shared/env-var-contract.ts` | Shared types | CodeBuild env var 規約 | 6.2, 11.4 | — | Service |
| `shared/routing.ts` | Shared types | RoutingEntry 型(`eventType → logicalRouteId`、実 projectName は SSM 管理外参照) | 2.1, 11.1 | — | Service |
| `dispatcher/resolve-project.ts` | Dispatcher 内部 | **logicalRouteId → 実 CodeBuild Project 名** を SSM `/event-router/{env}/routing/{logicalRouteId}/project-name` から解決(Powertools Parameters cache=300s)。SSM 値の SoT は CDK `route-registry.ts`、SSM は deploy 派生キャッシュ | 2.1, 10.3, 10.5, 11.1 | SSM(P0), Powertools(P0) | Service |
| `infra/cdk/route-registry.ts` | CDK 内部 | **logicalRouteId → 実 CodeBuild Project 名 SoT**。同一配列から SSM Parameter / Dispatcher IAM Policy `StartBuild` Resource / deploy-time validator の 3 派生 | 2.1, 2.4, 10.3, 11.1 | CDK(P0) | Infra |
| `infra/cdk/route-validator.ts` | **CloudFormation Custom Resource 定義** | route-registry の各 entry の Project 実在を **deploy 時に Lambda-backed Custom Resource が `codebuild:DescribeProjects` で検証**(AccessDenied/不存在は CFN ResourceHandlerError として deploy を失敗させる)。**`cdk synth` は AWS API を呼ばない pure**(再現可能 IaC / オフライン CI を維持)| 2.4, 11.1 | CodeBuild(P0) | Infra |
| Custom Resource Lambda(`infra/cdk/route-validator-handler.ts`) | Async compute(deploy-time のみ) | Custom Resource provider の実装。`onCreate` / `onUpdate` で Route Registry から渡された projectName 配列を `DescribeProjects` で検証、不存在/AccessDenied で reject。`onDelete` は no-op(検証用、副作用なし) | 2.4, 11.1 | CodeBuild(P0) | Service |
| `dispatcher/throttle.ts` | Dispatcher 内部 | throttle allowlist 判定 + 再 enqueue + DelaySeconds 指数バックオフ計算 + MAX_THROTTLE_ATTEMPTS 監視 + **`RequeuedForThrottleSignal` sentinel 例外型 export**(outer-handler が型ベースで catch する制御契約の型基盤) | 6.3, 9.3 | SQS(P0) | Service |
| `shared/idempotency-config.ts` | Shared utility | Powertools Idempotency 設定 factory(`role` から `keyPrefix` を機械導出、`keyPrefix` 引数 API は非 export) | 4, 9.4 | Powertools(P0) | Service |
| `shared/testing/fixtures.ts` | Shared testing | worker 側 defense-in-depth テスト補助の canonical fixture + 固定 `correlationId` helper(本基盤 contract は本 spec で完結、fixtures は副作用保護検証用) | 11.4 | — | Service |
| `scripts/check-idempotency-prefix.sh` | Tooling | CI: factory 外での `keyPrefix` / prefix リテラル直書きを `rg` で検出する PR ゲート | 4 (mitigation) | — | Service |
| `scripts/replay-archive.ts` | Tooling | **S3 Archive Bucket からメッセージ取得 + body 抽出 + Main Queue 再投入** を行う運用 CLI(S3 オブジェクトは Object Lock 下で削除されないため再送後も保持される) | 7.4 | S3(P0) | Service |
| CDK Stacks(`webhook-stack.ts`, `queue-stack.ts`, `storage-stack.ts`) | Infra | AWS リソース定義(SecureString 除く) | 10.1-10.9 | aws-cdk-lib(P0) | Infra |

### Sync Compute

#### Router Lambda

| Field | Detail |
|---|---|
| Intent | Service Hook 同期受け口。認証 → スキーマ検証 → ルーティング解決 → dedup → SQS 投入を順に実施 |
| Requirements | 1.1, 1.3, 1.4, 1.5, 1.8, 2.1-2.4, 4.1-4.4, 5.1-5.5, 9.1, 9.4 |

**Responsibilities & Constraints**
- 単一 POST エンドポイントを持つ Hono アプリ。Lambda Proxy ペイロードを処理
- 認証 → 検証 → ルーティング → 正規化 → dedup → 投入 の **段階的かつ早期リターン**
- **`correlationId` は `subscriptionId:notificationId` を必須入力源として決定論的に算出**。Service Hook の payload 構造上どちらも常に提供されることが前提(再送時も同一値)。欠落したら `rejected:bad-request` で 400 を返却(Service Hook 専用前提のため off-spec caller として扱う)。**UUIDv4 フォールバックは禁止**(Dispatcher 段冪等性の決定論的根拠が崩れるため)
- 加えて `traceId`(UUIDv4 / Lambda 内採番)を **ログ・メトリクスの相関 ID として `correlationId` と並走**。冪等キーには絶対に使わない(用途分離)
- 段階終了時に `result-log.ts` で結果分類を出力(必ず `accepted` / `deduped` / `rejected:*` のいずれか 1 つ)
- いかなる成功系・dedup系・ルーティング外でも 4xx を返さない(Service Hook の probation 防止)。例外は **`subscriptionId:notificationId` 欠落の `bad-request` のみ**(Service Hook の正規 payload では起こり得ないため probation 影響は限定的)

**Dependencies**
- Inbound: API Gateway HTTP API — Lambda Proxy 起動 (P0)
- Outbound: SSM Parameter Store — 共有シークレット取得 (P0)
- Outbound: DynamoDB Idempotency Table — dedup レコード書き込み (P0)
- Outbound: SQS Main Queue — 正規化済みイベント投入 (P0)
- External: Powertools(Idempotency / Parameters / Logger / Metrics) (P0)

**Contracts**: Service [x] / API [x] / Event [ ] / Batch [ ] / State [ ]

##### API Contract

| Method | Endpoint | Request | Response | Errors |
|---|---|---|---|---|
| POST | `/webhooks/azure-devops` | `Authorization: Basic <base64(user:secret)>`, `application/json` Service Hook payload | 200 `{accepted: true, correlationId}` | 400(payload 不正)/ 401(認証失敗)/ **503 + `Retry-After: 30`(SSM/DDB/SQS 一時的障害、Service Hook の自動再送に委ねる)/ 500(bootstrap 未完 等の terminal 異常、probation 許容)** |

> Note: `rejected:not-routed` および `deduped` は本 API では **200 + `accepted: false, reason: "..."`** で返す。Service Hook の probation 防止のため。

##### Service Interface

```typescript
type RouterResult =
  | { kind: "accepted"; correlationId: string }
  | { kind: "deduped"; correlationId: string }
  | { kind: "rejected"; reason: "not-routed" | "auth" | "bad-request"; correlationId: string };

interface RouterPipeline {
  handle(input: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2>;
}
```

- Preconditions: `Authorization: Basic` ヘッダ、`Content-Type: application/json`
- Postconditions: 必ず 1 つの結果分類が `result-log.ts` 経由で出力されている
- Invariants: シークレット値は引数渡し以外でログ・例外・メトリクスに現れない

**Implementation Notes**
- Integration: handler は最上位で Powertools `injectLambdaContext` を適用し、`CORRELATION_ID` をログ contextual fields に伝播
- Validation: 全段階の前置条件(`auth → schema → route → dedup → enqueue`)を関数ごとに分離し、各段階の戻り値が Result 型(成功 / 拒否)
- Idempotency 範囲: Powertools `makeIdempotent` は **dedup チェック + SQS enqueue を含む内部関数のみ**を包む(handler 全体ではない)。enqueue 永続失敗時は wrapped 関数が例外を throw し、Powertools 既定挙動(`THROW_ON_NO_IDEMPOTENCY_KEY` 系の設定でなく、in-progress レコードを expiration まで放置せず削除する)に従って IN_PROGRESS レコードを削除 → Service Hook の自動再試行で正しく再評価される(silent loss を構造的に回避)
- Risks: SSM 取得遅延 → Powertools Parameters の `cacheGracePeriodInSeconds` を 30 秒程度に設定して許容

#### auth.ts

| Field | Detail |
|---|---|
| Intent | Basic 認証パスワードと SSM 上の期待値を定数時間比較 |
| Requirements | 1.1, 1.2, 1.3, 1.6 |

**Service Interface**

```typescript
interface AuthVerifier {
  verify(authorizationHeader: string | undefined): Promise<AuthResult>;
}

type AuthResult = { ok: true } | { ok: false };
```

- Preconditions: 引数の `Authorization` ヘッダはユーザー入力(信頼しない)
- Postconditions: `ok: true` を返した時点でシークレットは検証済み
- Invariants: 期待値文字列を関数の戻り値・例外メッセージ・ログに出さない

**Implementation Notes**
- Integration: SSM 取得は `ssm.ts` に委譲(キャッシュ済み)
- Validation: ヘッダ未提供 / `Basic ` プレフィックス欠落 / base64 デコード失敗 → すべて `ok: false`
- Risks: 文字列比較で `===` を使うとタイミング攻撃に弱い → `crypto.timingSafeEqual` を使用

### Async Compute

#### Dispatcher Lambda

| Field | Detail |
|---|---|
| Intent | SQS から CanonicalEvent を取り出し、`logicalRouteId` を SSM 解決して `projectName` を取得、`environmentVariablesOverride` + `idempotencyToken=correlationId` で **三層抑止の** `StartBuild` を発火。throttle/quota 時は再 enqueue + DelaySeconds で receiveCount を浪費せずクォータ復旧待ち |
| Requirements | 3.2, 3.3, 3.4, 4.2, 4.3, 4.4, 6.1, 6.2, 6.3, 6.4, 9.4 |

**Responsibilities & Constraints**
- SQS イベントソースマッピングで起動。`reportBatchItemFailures` を使い部分失敗をサポート
- 1 メッセージにつき **三層の重複抑止(本基盤側で Req 4.2/4.4/9.4 完結)**: (a) Router 段 dedup(TTL 6h、Service Hook 再送窓を enqueue 段で吸収)、(b) Dispatcher 段 Powertools Idempotency(`correlationId` key、TTL 14d = SQS retention 等価で SQS 滞留窓を完全カバー)、(c) CodeBuild `idempotencyToken=correlationId`(Lambda crash 直後の API レベル exactly-once)
- **Powertools 公開 API + timing invariant で完結する状態管理**: `IdempotencyAlreadyInProgressError` 時は **DDB を直接操作せず** `batchItemFailures` で SQS 再試行に委ねる。**Timing invariant**: `max(LambdaTimeout=30s, inProgressExpiresAfterSeconds=90s) + VisibilityTimeout=60s = 150s < 300s`(CodeBuild idempotencyToken 5 分窓に 60s 安全マージン)を構造的に保つことで、Lambda crash 後の自然失効リカバリが必ず CodeBuild API 側冪等窓内に収まる。**手動 Force-Update は禁止**
- **CodeBuild throttle / quota 枯渇は再 enqueue + DelaySeconds + `RequeuedForThrottleSignal` 制御契約(Req 9.3 保証)**: `ThrottlingException` / `LimitExceededException` / `ServiceUnavailableException` / **`AccountLimitExceededException`** を Powertools wrapped 関数内で捕捉したら、**同 Main Queue へ `SendMessageCommand` で再 enqueue**(同 CanonicalEvent body + message attribute `throttleAttempt = N+1`、`DelaySeconds = min(60 * 2^N, 900)`)→ 直後に `RequeuedForThrottleSignal` を throw → Powertools が IN_PROGRESS 削除 → **outer SQS batch handler が sentinel を専用に catch して元メッセージを batch success 扱いに変換**(batchItemFailures に含めない)。再 enqueue した新メッセージは receiveCount=1 から開始するため maxReceiveCount を浪費せずクォータ復旧待ちが可能。`MAX_THROTTLE_ATTEMPTS=20`(SSM 可変)を超えたら sentinel を throw せず通常 throw → outer は batchItemFailures → maxReceiveCount=10 で DLQ。terminal エラー(parameter mismatch、auth、validation、不明エラー)は sentinel 経路に乗らず、通常の receive count 蓄積で `maxReceiveCount=10` 到達時に DLQ
- buildspec / source / artifact 等の上書きパラメータを **絶対に渡さない**(`idempotencyToken` のみ許容)

**Dependencies**
- Inbound: SQS Main Queue (P0)
- Outbound: SQS Main Queue `SendMessage`(P0、throttle 時の再 enqueue + DelaySeconds 用)
- Outbound: SSM Parameter Store(P0、`/event-router/{env}/routing/{logicalRouteId}/project-name` の logicalRouteId → projectName 解決 + `/dispatcher/max-throttle-attempts`)
- Outbound: DynamoDB Idempotency Table(`dispatcher|<correlationId>` レコード)(P0)
- Outbound: DynamoDB Dispatch Attempt Log Table(`correlationId` キー、started/failed upsert)(P0)
- Outbound: CodeBuild(各 worker spec が所有する Project)(P0、IAM Resource は CDK で全 logicalRouteId 分の ARN テンプレート束縛)
- Outbound: SQS DLQ(再試行枯渇時、SQS 機能で自動)(P0)
- External: Powertools(Idempotency / Parameters / Logger / Metrics)(P0)

**Contracts**: Service [x] / API [ ] / Event [x] / Batch [x] / State [x]

##### Event Contract

- Subscribed events: SQS メッセージ(本体は `shared/canonical-event.ts` の `CanonicalEvent`)
- Ordering: 順序保証なし(Standard SQS)。worker は 1 メッセージで完結する処理を期待
- Delivery: at-least-once(Dispatcher 自身の Powertools Idempotency で StartBuild の重複発火を抑止)

##### Batch Contract

- Trigger: SQS event source mapping。**バッチサイズは CDK context(`infra/cdk/cdk.json` の `dispatcher.batchSize`)で管理し、変更は CDK 再デプロイ必須**。SQS event source mapping の `BatchSize` は EventSourceMapping resource property のため、SSM 経由の runtime 変更は不可
- Input validation: メッセージは `CanonicalEvent` zod schema で検証(失敗時はそのメッセージのみ批処分 = `batchItemFailures` で報告し、再試行 → DLQ ルートに乗せる)
- Output: CodeBuild StartBuild の `BuildId` を CloudWatch Logs に記録、SNS 等への通知はしない
- Idempotency & recovery(三層抑止 + throttle/quota 専用処理):
  - **Router 段 dedup**: resource-derived key(`pr|<eventType>|<repoId>|<prId>|<sourceCommit>` 等、**TTL 初期 6 時間** = Service Hook 再送窓 + 安全マージン)で **enqueue を抑止**(SQS への重複投入をブロック)
  - **Dispatcher 段 Powertools Idempotency**: 同一 SQS メッセージの **StartBuild 重複呼出を抑止**(`correlationId` をキーに DDB Completed レコードを参照)。SQS at-least-once 再配信、Router TTL 切れ後の Service Hook 再送、SQS retention 内の任意の遅延配信をすべて吸収。`inProgressExpiresAfterSeconds=90` で Lambda crash 後の stale IN_PROGRESS を自動失効、**手動 DDB 更新は行わない**
  - **CodeBuild `StartBuild` API の `idempotencyToken=correlationId`**: 5 分間有効。Lambda crash 後の SQS 再配信(Powertools が新規扱いになるレアケース)で API レベル exactly-once を提供
  - Dispatcher 側 idempotency record TTL は SSM `/event-router/{env}/idempotency/dispatcher-ttl-seconds`(**初期 1209600 秒 = 14 日 = SQS `MessageRetentionPeriod` 上限と等価**)で管理。**SQS に滞留中のいかなるメッセージも対応する Dispatcher idempotency レコードが必ず生存していること**を TTL 整合で構造的に保証(Req 4.2/4.4/9.4 contract の核)
  - Dispatch Attempt Log Table TTL は SSM `/event-router/{env}/idempotency/attempt-log-ttl-seconds`(初期 1209600 秒 = 14 日)。SQS の `MessageRetentionPeriod` 上限と整合
  - **CodeBuild throttle / quota 枯渇(Req 9.3、再 enqueue + DelaySeconds + `RequeuedForThrottleSignal` 契約)**: throttle allowlist(`ThrottlingException` / `LimitExceededException` / `ServiceUnavailableException` / **`AccountLimitExceededException`**)を Powertools wrapped 関数内で捕捉 → 同 Main Queue に `SendMessageCommand` で再 enqueue(message attribute `throttleAttempt`、`DelaySeconds=min(60*2^N, 900)`)→ `RequeuedForThrottleSignal` throw → Powertools IN_PROGRESS 削除 → outer-handler が sentinel を catch して元メッセージを batch success(SQS 削除)に変換。新メッセージは receiveCount=1 で再処理し新規 idempotency record を取得。`MAX_THROTTLE_ATTEMPTS=20` 超過で sentinel を throw せず通常 throw → outer は batchItemFailures → maxReceiveCount=10 で DLQ
  - **本基盤側で Req 4.2/4.4/9.4 を完結**: Service Hook の通常運用範囲(8 回再送 / 間隔最大数十分)を含むすべての Service Hook 再送に対し、Router 6h + Dispatcher 14d の TTL 整合で本基盤側 dedup を保証する。worker 側 `CORRELATION_ID` 利用は **defense-in-depth であり、本 contract の前提条件ではない**

#### start-build.ts

| Field | Detail |
|---|---|
| Intent | `StartBuild` 呼び出しを `projectName` + `environmentVariablesOverride` + `idempotencyToken` の 3 フィールドのみに限定 |
| Requirements | 3.2, 3.3, 3.4, 6.1, 6.2, 4.2, 4.4, 9.4 |

**Service Interface**

```typescript
import type { StartBuildCommandInput } from "@aws-sdk/client-codebuild";

interface StartBuildParams {
  projectName: string;
  environmentVariablesOverride: ReadonlyArray<{
    name: string;
    value: string;
    type: "PLAINTEXT";
  }>;
  idempotencyToken: string; // correlationId(=subscriptionId:notificationId)を必須
}

interface BuildStarter {
  start(params: StartBuildParams): Promise<{ buildId: string }>;
}

// 内部実装で StartBuildCommandInput に投げる際、明示的に上記 3 フィールドのみセット
```

- Preconditions: `projectName` は `route-table.ts` 経由で確定済み(クライアント入力ではない)。`idempotencyToken` は Router で決定論的に算出された `correlationId`
- Postconditions: 戻り値が `buildId` を持つ。同じ `idempotencyToken` で 5 分以内に再呼出された場合、CodeBuild API は同じ `buildId` を返す。失敗時は例外を throw して SQS が再試行
- Invariants: `StartBuildCommandInput` に `buildspecOverride`、`sourceVersion`、`artifactsOverride` 等を **絶対にセットしない**(型ガードと統合テストで二重に保証)。`idempotencyToken` は `buildspec / source / artifact 注入リスク` とは無関係(API 側の冪等性パラメータのみ)で、Allowed Dependencies の禁止リストから除外

**Implementation Notes**
- Integration: AWS SDK v3 の `CodeBuildClient` を再利用(Lambda 起動間でコネクション再利用)
- Validation: 型 `StartBuildParams` が `Record<string, unknown>` を許容しないことで誤注入を防止。`idempotencyToken` を必須プロパティにすることで、付け忘れによる重複起動リスクを **型レベルで防止**
- Risks: SDK v3 の型 `StartBuildCommandInput` は Optional の上書きフィールドが多い。`StartBuildParams` という独自の最小型を間に挟むことで API 拡張を構造的に閉じる
- Risks: 同 `idempotencyToken` で異なるパラメータ送信時に CodeBuild API が `parameter mismatch error` を返す。本基盤では `correlationId` から `projectName` / `environmentVariablesOverride` を決定論的に導出するため発生し得ないが、運用コードで誤って envVars を変えると顕在化する。型と統合テストで防御

#### Dispatcher attempt-log.ts

| Field | Detail |
|---|---|
| Intent | Dispatch Attempt Log Table への **GetItem(Dispatcher 自身の reconciliation gate Read)** + upsert(`status=started` / `status=failed`)。2 用途: (a) Dispatcher 自身の reconciliation gate(`status=started` 検出で StartBuild 重複呼出を回避)+ (b) DLQ Notifier の SNS 通知 enrich 用 Read 源 |
| Requirements | 6.4, 7.2 |

**Service Interface**

```typescript
type AttemptStatus = "started" | "failed";

interface AttemptLogEntry {
  readonly correlationId: string;
  readonly eventType: string;
  readonly status: AttemptStatus;
  readonly buildId?: string;            // status === "started" のとき必須
  readonly lastFailureReason?: string;  // status === "failed" のとき必須
  readonly lastAttemptAt: string;       // ISO8601
  readonly attemptCount: number;
  readonly firstReceivedAt: string;     // ISO8601、初回 upsert で確定
}

interface AttemptLog {
  /** Dispatcher reconciliation gate Read。status=started + buildId 存在で StartBuild skip */
  getStartedRecord(correlationId: string): Promise<{ buildId: string } | null>;
  recordStarted(correlationId: string, eventType: string, buildId: string): Promise<void>;
  recordFailure(correlationId: string, eventType: string, reason: string): Promise<void>;
  // 注: DLQ Notifier も同テーブルを GetItem で参照する(`lastFailureReason` enrich)。両方のクライアントが同 Table を読み書きする
}
```

- Preconditions: `correlationId` は Router で決定論的に算出済み(`subscriptionId:notificationId`)
- Postconditions: `recordStarted` 成功で `status=started` + `buildId` が永続化される(**Dispatcher の reconciliation gate 入力**)。`recordFailure` で `lastFailureReason` が **DLQ Notifier の enrich Read 源** として上書き保存される
- Invariants: 失敗→成功は許容、成功→失敗は許容(再試行で StartBuild が一度成功し、その後の試行で失敗するケースもあり得る — Attempt Log は最新の試行状況を反映する)
- **順序 invariant(Dispatcher 成功 path 必須)**: `start-build.ts` 成功 → `recordStarted(buildId)` upsert → Powertools Completed 書き込み の順。Completed が失敗しても Attempt Log には `status=started` が残るため、再配信時の `getStartedRecord` で reconciliation 可能

**Implementation Notes**
- Integration: AWS SDK v3 `DynamoDBDocumentClient` を再利用。`UpdateItem` の `ADD attemptCount` で attemptCount をインクリメント、`SET firstReceivedAt = if_not_exists(firstReceivedAt, :now)` で初回時刻を保存。`getStartedRecord` は `GetItem` の `ConsistentRead=true`(reconciliation の正確性のため、Eventually Consistent では Completed 書き込み直前のレコードを見逃す可能性がある)
- Validation: `recordStarted` の前に `start-build.ts` が成功していることを Dispatcher `handler.ts` の制御フローで保証
- Risks: `recordStarted` 書き込み失敗時 → **`reportBatchItemFailures` で報告して SQS retry に委ねる**(reconciliation gate の前提が崩れるため、StartBuild 既成功でも SQS retry で CodeBuild idempotencyToken を頼る短期窓に依存する。CodeBuild API 5 分窓内なら同 BuildId を返すため二重起動はしない)

#### DLQ Notifier Lambda

| Field | Detail |
|---|---|
| Intent | EventBridge Scheduler(rate 1 minute)起動の **archive-first → notify → delete** DLQ Notifier。S3 Object Lock archive で exactly-once 保管 + SNS at-least-once 通知 + DLQ DeleteMessage 全件保証 + Dispatch Attempt Log enrich |
| Requirements | 7.1, 7.2, 7.4 |

**Responsibilities & Constraints**
- EventBridge Scheduler から定期 invoke(rate 1 minute)。1 起動につき DLQ から最大 10 メッセージを `ReceiveMessage` で取得
- 各メッセージは **Powertools Idempotency wrapped 関数内で** **STEP 1: S3 Archive PutObject** → **STEP 2: SNS Publish** → STEP 3: Powertools Completed → STEP 4: DLQ DeleteMessage の順に処理(MessageId 単位 `notifier|<sqsMessageId>`、TTL 14 日)
- 各メッセージから `correlationId` を抽出し、**Dispatch Attempt Log を GetItem で参照**して `lastFailureReason` / `lastAttemptAt` / `attemptCount` を取得し SNS message + S3 archive object の両方に含める
- DLQ メッセージ本体(payload)や シークレットを SNS message に含めない。最低限の `eventType` / `correlationId` / `sqsMessageId` / `firstReceivedAt` / `enqueuedAt` / `lastFailureReason` / `lastAttemptAt` / `attemptCount` / **`archiveS3Url` / `archiveS3VersionId`** のみ。**S3 archive object には DLQ メッセージ全文を含める**(調査 + replay 用、Object Lock + KMS で保全)
- Attempt Log にエントリが無い場合は `lastFailureReason: "unknown"` で Publish + archive
- 失敗経路:
  - **STEP 1 失敗(S3 PutObject)**: Powertools throw → IN_PROGRESS 削除 → SNS Publish 呼ばれず → 次回 retry。**多重通知 0**
  - **STEP 2 失敗(SNS Publish、STEP 1 既成功)**: Powertools throw → IN_PROGRESS 削除 → 次回 retry で STEP 1 を冪等 PutObject(同 key 上書き、Versioning で旧版保持)+ STEP 2 再 Publish → **SNS at-least-once**
- **通知の冪等性 = at-least-once**(設計上の確約)。subscriber は SNS message の `sqsMessageId` で自前 dedup 可能(運用必要時)
- **S3 archive 完了前に SNS Publish や DLQ DeleteMessage を呼ばない**(順序保証は Powertools 内 atomic + コード制御フローで構造的に保証)

**Dependencies**
- Inbound: EventBridge Scheduler(P0、rate 1 minute invoke)
- Outbound: SQS DLQ(P0、`ReceiveMessage` + `DeleteMessage`)
- Outbound: DynamoDB Idempotency Table(`notifier|<sqsMessageId>` レコード)(P0)
- Outbound: DynamoDB Dispatch Attempt Log Table(`correlationId` で GetItem、Read のみ)(P0)
- Outbound: SNS Failure Topic — `Publish`(P0)
- Outbound: **S3 DLQ Archive Bucket — `PutObject` + `PutObjectRetention`(`s3:DeleteObject` は IAM/Bucket Policy 双方で拒否)(P0)**
- Outbound: **KMS CMK(archive bucket 用、`Encrypt` / `GenerateDataKey`)(P0)**
- External: Powertools(Idempotency / Logger)(P0)

**Contracts**: Service [x] / API [ ] / Event [x] / Batch [x] / State [x]

##### Event Contract

- Trigger: EventBridge Scheduler(rate 1 minute)
- Subscribed messages: SQS DLQ メッセージ(本体は CanonicalEvent、破損許容)
- Published events: SNS message(JSON 構造、`eventType` / `correlationId` / `sqsMessageId` / `enqueuedAt` / `firstReceivedAt` / `lastFailureReason` / `lastAttemptAt` / `attemptCount` / `unparseable?: boolean` / `archiveS3Url` / `archiveS3VersionId`)。**通知 cardinality = at-least-once**(STEP 2 失敗時の retry で同 sqsMessageId に対して複数 Publish が発生し得る、subscriber dedup を `sqsMessageId` で支援)
- Persisted artifacts: S3 archive object(`s3://event-router-{env}-dlq-archive/yyyy/MM/dd/{sqsMessageId}.json`、Object Lock COMPLIANCE retention=90d、同 key 冪等 PutObject、Versioning で旧版保持)。**archive cardinality = exactly-once at sqsMessageId level + 旧 version 保持の累計**
- Ordering: 順序保証なし

##### Batch Contract

- Trigger: EventBridge Scheduler の rate(1 minute) 起動
- Input: 1 起動につき `ReceiveMessage` で最大 10 メッセージ受信(`MaxNumberOfMessages=10`、`VisibilityTimeout=120`、`AttributeNames=All`、`MessageAttributeNames=All`)。VT=120s は SNS+S3+DDB+DLQ Delete の 4 ステップ完了予算。Powertools 冪等で多重 receive は no-op
- Output: 各メッセージにつき STEP 1(S3 PutObject)+ STEP 2(SNS Publish)+ STEP 4(DLQ DeleteMessage)を 0 or 1+ 回(idempotency 判定で 0 = 既処理、その場合は DLQ 残留掃除のため DeleteMessage のみ実行。STEP 2 失敗時の retry 経路で SNS は 1+ 回となる)
- Idempotency & recovery:
  - 同一 `sqsMessageId` の archive は MessageId 単位の Powertools Idempotency + S3 同 key 冪等 PutObject で **archive exactly-once at top-version**(旧版は Versioning で保持)
  - 同一 `sqsMessageId` の SNS Publish は **at-least-once**(STEP 2 失敗時の retry で再 Publish され得る、subscriber dedup を `sqsMessageId` で支援)
  - いずれかのステップ失敗時は Powertools の throw 既定挙動で IN_PROGRESS が削除される → DLQ DeleteMessage が呼ばれず次回 Scheduler 起動で再試行
  - **DLQ から削除されたメッセージは S3 Archive Bucket(Object Lock COMPLIANCE)に保存**されているため、operator は S3 から body を取り出して `replay-archive.ts` で Main Queue に再送可能
  - Notification idempotency record TTL は SSM `/event-router/{env}/idempotency/notifier-ttl-seconds`(初期 1209600 秒 = 14 日)。SQS DLQ の `MessageRetentionPeriod` 上限と整合

**Implementation Notes**
- Integration: AWS SDK v3 の `SNSClient` / `SQSClient` / `DynamoDBDocumentClient` を再利用
- Validation: payload 解釈失敗(zod 失敗)を握りつぶさず、`unparseable: true` フラグ付きで Publish
- Risks: SNS スロットリング → SDK 既定 retry。Powertools throw 既定挙動で IN_PROGRESS 削除 → 次回再試行で吸収
- Risks: Scheduler 起動レイテンシによる通知遅延(最大 1 分 + Lambda コールドスタート)。要件 7.1 は「DLQ 到着で SNS に発火」を「速やか」とは規定していないため許容

### Storage / State

#### DynamoDB Idempotency Table(Router / Dispatcher / Notifier 共有)

| Field | Detail |
|---|---|
| Intent | Powertools Idempotency が使う dedup レコード保存。Router / Dispatcher / Notifier の 3 者が **同一テーブルを key prefix で名前空間分離して共用** |
| Requirements | 4.1-4.4, 6.3, 7.1, 9.4 |

**State Management**
- Schema: PK = `id`(Powertools 既定)、TTL 属性 = `expiration`、状態属性 = `status`、結果属性 = `data`
- Key prefix 戦略:
  - Router: `id = router|<resource-derived-key>`(例 `router|pr|git.pullrequest.created|repoId|prId|sourceCommit`)
  - Dispatcher: `id = dispatcher|<correlationId>`
  - Notifier: `id = notifier|<sqsMessageId>`(DLQ メッセージごとの通知冪等)
- Persistence: オンデマンドキャパシティ
- Concurrency: Powertools が conditional `PutItem` で管理(複数 Lambda 同時起動でも 1 件のみ in-progress に進む)
- Removal Policy: `RETAIN`(再デプロイで破壊しない、要件 10.8)
- TTL: 利用主体ごとに個別設定(**Router 初期 21600 秒 = 6 時間** / **Dispatcher 初期 1209600 秒 = 14 日 = SQS `MessageRetentionPeriod` 上限と等価** / Notifier 初期 1209600 秒)。SSM パラメータで運用変更可。**Dispatcher TTL = SQS `MessageRetentionPeriod` の整合は Req 4.2/4.4/9.4 contract のため必須(下回らないこと)**

**IAM 分離の限界と判断(trade-off の正当化)**:
- AWS DynamoDB の `dynamodb:LeadingKeys` 条件は IAM 主体の Identity ID をパーティションキーに含める fine-grained access control 用であり、**任意 prefix(`router|`/`dispatcher|`/`notifier|`)による Item レベル制限はサポートされない**
- そのため Router / Dispatcher / Notifier の各 Lambda は **互いの prefix のレコードを技術的に上書き可能**(IAM では `PutItem` `GetItem` `UpdateItem` `DeleteItem` をテーブル全体に対して付与)
- **代替案 A(別テーブル分離)を採用しなかった理由**: 3 テーブルに分離すると CDK / 運用コストが 3 倍化、Powertools Idempotency の設定が 3 系統になり、SSM の TTL パスも増える。ピーク 100 events/min の負荷想定では単一テーブルのスループットで十分余裕があり、運用簡素化の利益が IAM 分離の利益を上回ると判断
- **trade-off の境界条件**: 3 つの Lambda はすべて本 spec(event-router-platform)が所有し、**信頼境界内(同一 spec 配下)** にある。各 Lambda のコード/設定は同一 PR レビューを通過する。worker spec(別 spec)からの DDB アクセスは存在しない
- **緩和策(多層防御)**:
  1. **共通 factory による `keyPrefix` 強制導出**: `shared/src/idempotency-config.ts` に `createIdempotencyConfig(role: "router" | "dispatcher" | "notifier")` を実装し、`role` から `keyPrefix` を機械的に導出する。**factory のみを export し、`keyPrefix` を引数として受け取る API は外部に出さない**(型レベルで直接指定経路を閉じる)。各 Lambda は `process.env.IDEMPOTENCY_ROLE` を環境変数で受け取り、factory を経由してのみ Powertools `makeIdempotent` を構築する。**factory 外で `keyPrefix:` リテラルや `'router|'` / `'dispatcher|'` / `'notifier|'` の prefix 文字列リテラルが使われていないことを CI の grep スクリプト(`scripts/check-idempotency-prefix.sh`、`rg` ベース)で検出**して PR ゲートに組み込む(Biome は現状 ESLint 同等の任意 custom rule を実用レベルで提供しないため不採用。将来 ESLint / ast-grep / tsquery への移行は再検討候補)。これにより設定ミスによる prefix 混入を構造的に防止
  2. **Lambda 起動時の prefix self-assertion**: 各 Lambda の handler 初期化時に `assert(role === expected)` を実行し、誤った env vars を素早く failure に倒す
  3. **prefix 衝突の統合テスト**: 同一 DDB テーブルに `router|...`、`dispatcher|...`、`notifier|...` の 3 種を投入し、互いの GetItem に干渉しないことを `aws-sdk-client-mock` で検証
  4. **CloudTrail で各 Lambda 実行ロールの DDB 操作を監査可能化**(誤書き込みの事後検知)
  5. 将来 worker spec が DDB を直接参照する要件が出た場合は本 trade-off を再検討(Revalidation Triggers に追加済み)

#### DynamoDB Dispatch Attempt Log Table

| Field | Detail |
|---|---|
| Intent | Dispatcher の試行ごとの `status` / `lastFailureReason` / `lastAttemptAt` / `attemptCount` / `buildId` を `correlationId` キーで保持。**2 用途**: (a) **Dispatcher reconciliation gate**(`status=started` + `buildId` で StartBuild 重複呼出を防ぎ、CodeBuild idempotencyToken 5 分窓を超えた DDB 障害でも exactly-once を保証)+ (b) DLQ Notifier の SNS 通知 enrich 用 Read 源 |
| Requirements | 6.4, 7.2 |

**State Management**
- Schema:
  - PK = `correlationId`(Service Hook の `subscriptionId:notificationId`)
  - 属性: `eventType`(string)、`status`(`started` / `failed`)、`buildId`(string、optional)、`lastFailureReason`(string、optional)、`lastAttemptAt`(ISO8601 string)、`attemptCount`(number)、`firstReceivedAt`(ISO8601 string、初回 upsert で確定)、`expiration`(TTL 属性)
- Persistence: オンデマンドキャパシティ
- Concurrency: `UpdateItem` の `ADD attemptCount :one` + `SET firstReceivedAt = if_not_exists(firstReceivedAt, :now)` で楽観的更新。最新の試行状況を反映する upsert(成功 → 失敗、失敗 → 成功 ともに許容)
- Removal Policy: `RETAIN`(要件 10.8)
- TTL: SSM `/event-router/{env}/idempotency/attempt-log-ttl-seconds`(初期 1209600 秒 = 14 日)。SQS の `MessageRetentionPeriod` 上限と整合
- IAM:
  - Dispatcher Lambda: `PutItem` / `UpdateItem` / **`GetItem`**(全 Item 対象。`GetItem` は Dispatcher 自身の reconciliation gate で必要)
  - DLQ Notifier Lambda: **`GetItem` のみ**(Read 限定で最小権限)
  - Router Lambda: アクセス権限を持たない
- 容量見積: `correlationId` あたり数 KB × 100 events/min × 14 日 = ~20 MB / month のオーダ。オンデマンドで十分

#### SQS Main Queue / DLQ(明示的構成、Req 9.3 / 4.2 / 4.4 / 9.4 整合)

| Field | Detail |
|---|---|
| Intent | 同期/非同期境界 + DLQ への失敗集約(本来空に収束、archive は S3 Object Lock 側で保全)。**throttle/quota 復旧待ちと terminal 失敗の双方を retention 14 日 × visibility 指数バックオフでカバーし、Req 9.3 の「クォータ復旧後に順次起動」を保証** |
| Requirements | 5.1, 5.5, 6.3, 6.4, 7.1, 9.2, 9.3 |

**Configuration**
- **MessageRetentionPeriod (Main / DLQ 共通)**: **1209600 秒 = 14 日(SQS 上限)**。Dispatcher Idempotency Table TTL と等価で、TTL 整合により SQS 滞留中のいかなるメッセージも Dispatcher 段で必ず dedup される(Req 4.2/4.4/9.4 contract の核)
- **VisibilityTimeout (Main)**: **60 秒**(Dispatcher Lambda timeout 30 秒 + 30 秒安全マージン)。**Timing invariant `max(LambdaTimeout=30s, inProgressExpiresAfterSeconds=90s) + VT=60s = 150s < 300s = CodeBuild idempotencyToken 5 分窓`** を構造的に保ち、IN_PROGRESS 残置からの自然失効リカバリが必ず CodeBuild API 側冪等窓内に収まる
- **maxReceiveCount (Redrive Policy)**: **10**。Terminal エラー(auth、parameter mismatch、validation、不明エラー、throttle attempts 上限超過 等)の累積で DLQ 行き。**Throttle/quota は `ChangeMessageVisibility` ではなく後述の「再 enqueue + DelaySeconds」方式で処理**するため、quota 枯渇で maxReceiveCount を浪費しない
- **Dispatcher Lambda Timeout**: **30 秒**(StartBuild API は通常 1-2 秒で完了するため十分。timing invariant 維持のため 5 分窓に対し margin 確保)
- **Dispatcher Reserved Concurrency**: **初期 5**(CodeBuild 同時実行クォータ default 60 に対する margin 確保)。Dispatcher の暴走で CodeBuild クォータを使い切る二重消費を防ぐガード。クォータ引き上げ申請後は段階的に 10 → 20 と引き上げる運用
- **Removal Policy**: `RETAIN`(Req 10.8、再デプロイで滞留メッセージ破壊を回避)

**Throttle / Quota 枯渇の処理(再 enqueue + DelaySeconds 方式、Req 9.3 保証)**
- **Throttle allowlist**: `ThrottlingException`、`LimitExceededException`、`ServiceUnavailableException`、**`AccountLimitExceededException`**(CodeBuild のアカウント同時実行クォータ枯渇エラー、Codex 指摘で追加)の AWS SDK error name を照合
- **再 enqueue ロジック**: throttle 検出時、**`SQSClient.send(new SendMessageCommand(...))` で同 Main Queue に同 CanonicalEvent body を再投入**。message attribute に `throttleAttempt = N+1` を付与、`DelaySeconds = min(60 * 2^N, 900)`(SQS DelaySeconds 上限 900 秒でキャップ)。元メッセージは batch 内 success として扱い SQS が削除する
- **`ChangeMessageVisibility` 不採用の理由**: visibility 拡張は次回受信タイミングを遅らせるだけで `ApproximateReceiveCount` の消費を止めない。`maxReceiveCount=10` で長時間クォータ枯渇時に DLQ 落ちする問題があるため、再 enqueue で receiveCount を毎回 1 にリセットする方式を採用
- **MAX_THROTTLE_ATTEMPTS = 20**(初期、SSM `/event-router/{env}/dispatcher/max-throttle-attempts` で可変)。20 回を超えたら terminal 扱いで `batchItemFailures` を返し maxReceiveCount=10 で DLQ。20 回 × 平均 ~13 分 backoff(指数キャップ後 16 回が 900s 連続)≈ 累積 4 時間超のクォータ復旧待ちを許容
- **Dispatcher Powertools Idempotency 整合**: 再 enqueue した新メッセージが処理される時、対応する Dispatcher Idempotency record(`correlationId` キー、TTL 14d)が生存していれば throttle 直前の Powertools throw で IN_PROGRESS は削除されているため新規扱いで再 StartBuild。同一 idempotencyToken を使うので CodeBuild API 側でも 5 分窓内なら exactly-once
- **Terminal 経路**: throttle allowlist 以外の例外 → batchItemFailures で受信回数加算 → maxReceiveCount=10 で DLQ。判別ミス時は保守的に terminal 扱い(無限ループ回避)

#### SSM Parameter Store(本基盤側パス)

| Path | Type | 管理主体 | 用途 |
|---|---|---|---|
| `/event-router/{env}/auth/shared-secret` | **SecureString** | **`docs/operations.md` の bootstrap 手順で AWS CLI 登録**(CDK 管理外) | Service Hook 共有シークレット |
| `/event-router/{env}/idempotency/router-ttl-seconds` | String | CDK で空シェル登録 + 運用更新 | Router 側 dedup レコード TTL(**初期 21600 = 6 時間**。Service Hook `408/502/503/504` 8 回再送窓 + 安全マージン) |
| `/event-router/{env}/idempotency/dispatcher-ttl-seconds` | String | CDK で空シェル登録 + 運用更新 | Dispatcher 側 dedup レコード TTL(**初期 1209600 = 14 日**。SQS `MessageRetentionPeriod` 上限と等価。Req 4.2/4.4/9.4 contract のため整合必須・下回り禁止) |
| `/event-router/{env}/idempotency/notifier-ttl-seconds` | String | CDK で空シェル登録 + 運用更新 | Notifier 側 dedup レコード TTL(初期 1209600 = 14 日) |
| `/event-router/{env}/idempotency/attempt-log-ttl-seconds` | String | CDK で空シェル登録 + 運用更新 | Dispatch Attempt Log Table TTL(初期 1209600 = 14 日) |
| `/event-router/{env}/sqs/main-queue-url` | String | CDK で値登録(自参照) | メインキュー URL |
| `/event-router/{env}/sqs/dlq-url` | String | CDK で値登録(自参照) | DLQ URL |
| `/event-router/{env}/notifications/failure-topic-arn` | String | CDK で値登録(自参照) | 失敗通知 SNS Topic ARN |
| `/event-router/{env}/notifier/receive-max-messages` | String | CDK で空シェル登録 + 運用更新 | Notifier 1 起動あたりの ReceiveMessage 件数(初期 10) |
| `/event-router/{env}/notifier/receive-visibility-timeout-seconds` | String | CDK で空シェル登録 + 運用更新 | Notifier の VisibilityTimeout(初期 **120 秒**、archive-first 4 ステップ S3→SNS→Completed→DeleteMessage の完了予算)。Powertools 冪等で多重 Receive は no-op 化されるため Scheduler rate=60s より長くて問題ない |
| `/event-router/{env}/dlq-archive/lock-retention-days` | String | CDK で値登録 + 運用変更可 | S3 Archive Bucket の Object Lock retention 日数(初期 90)。COMPLIANCE モードのため retention 短縮は不可、延長のみ可 |
| `/event-router/{env}/dispatcher/max-throttle-attempts` | String | CDK で空シェル登録 + 運用更新 | Dispatcher の throttle 再 enqueue 上限(初期 20。超過で terminal 扱い → maxReceiveCount=10 で DLQ) |
| `/event-router/{env}/routing/{logicalRouteId}/project-name` | String | **CDK Route Registry(`infra/cdk/route-registry.ts`)が single source of truth、deploy 時に SSM へ書き出し**(手動編集禁止) | logicalRouteId → 実 CodeBuild Project 名(Req 10.3 の SSM 一元管理。logicalRouteId 自体はコード固定で Req 2.1/2.4 を満たす)。Route Registry の同一配列から ① この SSM Parameter、② Dispatcher IAM の `StartBuild` Resource、③ deploy-time validator(`DescribeProjects` 実在検証)を派生させ、SSM/IAM ドリフトを構造的に排除 |

**SQS event source mapping `BatchSize` を SSM に置かない理由**:
- SQS event source mapping の `BatchSize` は EventSourceMapping resource の property で、Lambda 関数の runtime 設定ではない。Lambda が実行時に SSM を読んでも反映されないため、`/event-router/{env}/dispatcher/batch-size` のような SSM 化は技術的に不可能
- 本基盤では BatchSize を **CDK context(`infra/cdk/cdk.json` の `dispatcher.batchSize`)** で管理し、変更は **CDK 再デプロイ必須** として `docs/operations.md` に明記する
- 緊急時の runtime 変更が必要な場合は AWS CLI `aws lambda update-event-source-mapping --uuid <esm-id> --batch-size <N>` を運用 Runbook に補助手段として記載(CDK 上の値とドリフトする点を明示警告)

**SecureString の運用境界 + bootstrap 順序**:
- CloudFormation / CDK の `AWS::SSM::Parameter` は `Type=SecureString` を作成できないため、機微値(共有シークレット、PAT 等)は CDK で扱わない
- **初回デプロイ手順(design 上で 3 ステップに固定)**:
  1. **CDK deploy 第 1 回**: `webhook-stack` が KMS CMK(`alias/event-router-{env}`)を作成。並行して `storage-stack` の DDB(Idempotency / Attempt Log)、`queue-stack` の SQS / SNS / Lambda / EventBridge Scheduler / IAM grant を作成。この時点で Router Lambda は `ParameterNotFound` で fail-fast(疎通不可、5xx)
  2. **運用者が AWS CLI で SecureString put**:
     ```
     aws ssm put-parameter \
       --name /event-router/{env}/auth/shared-secret \
       --type SecureString \
       --key-id alias/event-router-{env} \
       --value "<generated-secret>" \
       --overwrite
     ```
  3. **疎通テスト**: Service Hook の Test notification → 200 応答確認。Router Lambda が SSM キャッシュを次回取得するまで最大 30 秒(`cacheTtlSeconds`)を許容
- CDK は `StringParameter.fromSecureStringParameterAttributes()` で path 参照のみ。Lambda 実行ロールには `ssm:GetParameter` + `kms:Decrypt`(対象 KMS Key の Resource 限定)を最小権限で付与
- 値削除はスタック削除に追従しない(運用上は望ましい挙動 = アカウント単位の機微情報を CFN ライフサイクルに巻き込まない)
- **ローテーション運用**: 同一手順(`--overwrite`)で値を更新。Router Lambda は `cacheTtlSeconds`(30 秒)以内に新値を取得。Service Hook 側の旧シークレットを併存させた gradual rotation 手順も `docs/operations.md` に記載

> Worker 個別パス(`/event-router/{env}/workers/<worker>/...`)は **各 worker spec が所有**(本 spec は命名規約のみ)。

## Data Models

### Canonical Event Schema(SQS メッセージ)

`shared/canonical-event.ts` で zod schema として定義し、TypeScript 型を推論する。

```typescript
import { z } from "zod";

const PullRequestResource = z.object({
  kind: z.literal("pull_request"),
  repositoryId: z.string(),
  pullRequestId: z.number().int(),
  sourceCommit: z.string(),
  mergeCommitId: z.string().optional(),
});

const WorkItemResource = z.object({
  kind: z.literal("work_item"),
  workItemId: z.number().int(),
  revision: z.number().int(),
});

const BuildResource = z.object({
  kind: z.literal("build"),
  buildId: z.number().int(),
  definitionName: z.string(),
});

export const CanonicalEvent = z.object({
  schemaVersion: z.literal("1"),
  correlationId: z.string().min(1),  // subscriptionId:notificationId(決定論的、再送で同一値)
  traceId: z.string().uuid(),        // ログ・メトリクス相関用、Lambda 起動ごとに採番
  eventType: z.string(),
  organization: z.string(),
  project: z.string(),
  receivedAt: z.string().datetime(),
  routing: z.object({
    // logicalRouteId はコード固定マッピング(eventType → logicalRouteId)由来。
    // **実 CodeBuild Project 名は Dispatcher が SSM から解決**(/event-router/{env}/routing/{logicalRouteId}/project-name)。
    // Webhook payload や CanonicalEvent から実 project name を直接決定しないことで Req 2.4 / 3.3 / 10.3 を同時に満たす。
    logicalRouteId: z.string().min(1),
  }),
  resource: z.discriminatedUnion("kind", [
    PullRequestResource,
    WorkItemResource,
    BuildResource,
  ]),
});

export type CanonicalEvent = z.infer<typeof CanonicalEvent>;
```

**Versioning**: `schemaVersion: "1"` を必須にし、後方互換性が破壊される変更時のみインクリメント。worker 側は `schemaVersion === "1"` を assert して読む(要件 11.4)。

### CorrelationId Derivation(決定論)

```typescript
// lambda/router/src/correlation.ts
export function deriveCorrelationId(payload: {
  subscriptionId?: string;
  notificationId?: string | number;
}): string | undefined {
  if (!payload.subscriptionId || payload.notificationId === undefined) {
    return undefined; // → handler.ts 側で rejected:bad-request 400
  }
  return `${payload.subscriptionId}:${payload.notificationId}`;
}
```

**設計判断(my Issue 1 対応)**:
- Service Hook の payload には `subscriptionId` と `notificationId` が **常に提供される**(Azure DevOps Service Hook の仕様)。Service Hook 専用前提(Req 1.1)のため両者は必須として扱う
- **Service Hook 再送(`408/502/503/504` 時の 8 回自動再試行)では同一 `subscriptionId` + `notificationId` が再送される**ため、`correlationId` も再送間で同一値となり、Dispatcher 段冪等キーの決定論的根拠となる
- **UUIDv4 フォールバックは禁止**(Service Hook 再送に対して毎回別 correlationId が割り振られると、Router 段 TTL 切れ後の再送で Dispatcher が "未処理" と判定し CodeBuild 二重起動を招く構造的バグになるため)
- ログ・メトリクス用の trace ID が必要な場合は **`traceId`(UUIDv4)を別フィールドで採番**。冪等キーには絶対に流用しない(用途分離)
- `subscriptionId` / `notificationId` 欠落時は **off-spec caller** として扱い `rejected:bad-request` で 400 を返却(Service Hook 正規 payload では発生し得ない)

### Routing Entry Type(eventType → logicalRouteId はコード、logicalRouteId → projectName は SSM)

**設計判断(Codex Issue 3 対応 / Req 2.1 / 2.4 / 10.3 / 11.1 整合)**:
- **eventType → logicalRouteId**(論理ルート ID)は **コード同梱の不変マップ**(Req 2.1: 唯一の経路解決源 / Req 2.4: payload から上書き不可)
- **logicalRouteId → projectName(実 CodeBuild Project 名)** は **CDK の Route Registry(`infra/cdk/route-registry.ts`)を single source of truth** とし、CDK deploy 時に SSM へ書き出す(Req 10.3: ジョブ起動先プロジェクト名を SSM 一元管理 / Req 10.5: 環境別パス分離)。**SSM 値の手動編集は運用禁止**。SSM は Dispatcher の runtime キャッシュ層であり、編集権は IaC のみ
- Dispatcher は CanonicalEvent から `logicalRouteId` を読み、SSM から実 projectName を解決して StartBuild する(Powertools Parameters でキャッシュ、cacheTtlSeconds=300)
- Webhook payload は実 projectName 決定の入力源にならないため Req 3.3 を満たす
- Dispatcher の IAM Policy は `codebuild:StartBuild` の Resource を **CDK で Route Registry の全 logicalRouteId 分の Project ARN にテンプレート展開**して束縛するため、SSM 値が改竄されても許可されていない Project は起動できない(深層防御)
- **Source-of-truth 同期保証**: CDK Route Registry → ① SSM `/event-router/{env}/routing/{logicalRouteId}/project-name` の `AWS::SSM::Parameter` リソース定義、② Dispatcher IAM Policy の `StartBuild` Resource(全 Project ARN)、③ **CloudFormation Custom Resource(Lambda-backed)による deploy-time 実在検証**(Route Registry の各 entry の `projectName` が `codebuild:DescribeProjects` で実在することを **deploy 時に検証**、不存在/AccessDenied は ResourceHandlerError で deploy 失敗)— の 3 箇所を **同一配列から派生**させる。**`cdk synth` は AWS API を呼ばず pure に保つ**(synth に AWS 権限不要 = 再現可能な IaC / オフライン CI を維持)。CDK Aspect / synth-time throw は使用しない。これにより「SSM 上は valid だが IAM で AccessDenied」「SSM 値だけ変更した結果 IAM 不一致」のドリフトが構造的に発生しない
- **運用フロー(SSM 値変更時)**: ①Route Registry を更新 → ②`cdk diff` で IAM Policy / SSM Parameter の差分確認 → ③`cdk deploy` で SSM 値 + IAM Policy を**同一スタック内で原子的に更新**。手動 `aws ssm put-parameter` での更新は Runbook で禁止し、ドリフトを `aws ssm get-parameters-by-path` + Route Registry 比較スクリプト(CI 定期実行)で検出

```typescript
// shared/routing.ts
export interface RoutingEntry {
  readonly eventType: string;          // 例: "git.pullrequest.created"
  readonly logicalRouteId: string;     // 例: "pr-review"(SSM パスの key と一致)
}

// lambda/router/src/route-table.ts(コード同梱、不変)
import type { RoutingEntry } from "@org/shared/routing";

export const ROUTES: ReadonlyArray<RoutingEntry> = [
  { eventType: "git.pullrequest.created", logicalRouteId: "pr-review" },
  { eventType: "git.pullrequest.updated", logicalRouteId: "pr-review" },
  // 将来 worker spec が追加するエントリ
] as const;

export function resolveRoute(eventType: string): RoutingEntry | undefined {
  return ROUTES.find((r) => r.eventType === eventType);
}
```

> `RoutingEntry` には buildspec 関連のフィールドが **意図的に含まれない**(要件 3.1-3.4 を構造的に保証)。

### Environment Variable Contract

```typescript
// shared/env-var-contract.ts
export interface BaseEnvVars {
  EVENT_TYPE: string;
  CORRELATION_ID: string;
  AZURE_ORG: string;
  AZURE_PROJECT: string;
}

export interface PullRequestEnvVars extends BaseEnvVars {
  REPOSITORY_ID: string;
  PR_ID: string;
  SOURCE_COMMIT: string;
  MERGE_COMMIT?: string;
}

export interface WorkItemEnvVars extends BaseEnvVars {
  WORK_ITEM_ID: string;
  WORK_ITEM_REV: string;
}

export interface BuildEnvVars extends BaseEnvVars {
  BUILD_ID: string;
  DEFINITION_NAME: string;
}

export type CodeBuildEnvVars = PullRequestEnvVars | WorkItemEnvVars | BuildEnvVars;
```

`start-build.ts` は `CanonicalEvent` の `resource.kind` で discriminated union を切り、対応する型の env vars を構築する。

### Idempotency Key Derivation

```typescript
// lambda/router/src/idempotency.ts(抜粋)
export function deriveIdempotencyKey(canonical: CanonicalEvent): string {
  const r = canonical.resource;
  switch (r.kind) {
    case "pull_request":
      return `pr|${canonical.eventType}|${r.repositoryId}|${r.pullRequestId}|${r.sourceCommit}`;
    case "work_item":
      return `wi|${canonical.eventType}|${r.workItemId}|${r.revision}`;
    case "build":
      return `bd|${canonical.eventType}|${r.buildId}`;
  }
}
```

> Service Hook の `subscriptionId + notificationId` は別途 `correlationId` として保持(`research.md` の Decision 参照)。

## Error Handling

### Error Strategy

すべての例外は **Result 型 + Powertools Logger のエラーログ + 適切な HTTP コード**で処理。Service Hook へ返す 5xx は **Azure DevOps の retry 対象コード合わせ**で運用する: 一時的インフラ障害(SQS / SSM / DynamoDB の SDK retry 後失敗、Powertools Idempotency throw)は **HTTP 503 + `Retry-After: 30`** を返して Service Hook の `408/502/503/504` 自動再送(最大 8 回、間隔最大数十分)に乗せ、新規イベントの取りこぼしを防ぐ。HTTP 500 は **bootstrap 未完(SecureString `ParameterNotFound`)や非想定 bug のような terminal 異常** に限定し、Service Hook の probation 入り(500 連発で配信停止される挙動)を運用上許容する代わりに即時通知 + 手動 replay 運用に乗せる。

### Error Categories and Responses

| カテゴリ | 例 | 応答 | ログ分類 |
|---|---|---|---|
| 認証失敗 | Basic ヘッダ欠落、シークレット不一致 | HTTP 401 | `rejected:auth` |
| 不正 payload(必須フィールド欠落含む) | JSON parse 失敗、`subscriptionId`/`notificationId` 欠落、必須フィールド欠落 | HTTP 400 | `rejected:bad-request` |
| ルーティング外 | `eventType` が `route-table.ts` に無い | **HTTP 200** | `rejected:not-routed` |
| dedup 衝突 | 同 dedup キーが TTL 内に存在 | **HTTP 200** | `deduped` |
| 一時的失敗(Router 内 SDK retry 中) | SSM / DynamoDB / SQS のスロットルや 503 | SDK retry → 成功で 200 | `accepted` |
| 一時的失敗(Router、retry 後も継続) | SDK retry 後も SQS / DDB / SSM 持続的失敗、Powertools wrapped 関数の throw → IN_PROGRESS レコード削除 | **HTTP 503 + `Retry-After: 30`**(Service Hook の `408/502/503/504` retry 対象に合わせて再送に委ねる) | `error:enqueue-failed-transient` |
| 起動時 SecureString 未存在 | `ParameterNotFound`(bootstrap 未完) | HTTP 500(probation 許容、即時運用通知 + 手動 replay) | `error:secret-bootstrap-missing` |
| Router 内非想定例外 | コード bug / 未捕捉例外 | HTTP 500(probation 許容) | `error:unhandled` |
| Dispatcher 重複(Powertools 1 段) | 同 `correlationId` の Completed レコードヒット | StartBuild スキップ + メッセージ削除 | `dispatcher:skipped` |
| Dispatcher IN_PROGRESS 残置 | `IdempotencyAlreadyInProgressError`(前回 Lambda crash で残置)| **DDB を直接操作せず** `batchItemFailures` で SQS 再試行に委ねる。`inProgressExpiresAfterSeconds=90` 経過で Powertools が自動失効 → 次回再配信(t≈120s で Lambda 再起動)は新規扱い → StartBuild が同 idempotencyToken で発火 → **timing invariant `max(LambdaTimeout=30s, expires=90s) + VT=60s = 150s < 300s`** により CodeBuild API 側 5 分窓内に必ず収まり同一 BuildId に収束 | `dispatcher:in-progress-deferred` |
| Dispatcher CodeBuild throttle/quota | `ThrottlingException` / `LimitExceededException` / `ServiceUnavailableException` / `AccountLimitExceededException`(クォータ枯渇)| Attempt Log に `status=failed` + lastFailureReason=throttle 上書き → 同 Main Queue へ `SendMessage` で再 enqueue(`DelaySeconds=min(60*2^N, 900)`、message attribute `throttleAttempt`)→ **`RequeuedForThrottleSignal` throw**(Powertools wrapped 関数内)→ Powertools が IN_PROGRESS 削除 → **outer-handler が sentinel を専用 catch して元メッセージを batch success に変換**(batchItemFailures に含めない)。`MAX_THROTTLE_ATTEMPTS=20` 超過で sentinel ではなく通常 throw → batchItemFailures → DLQ | `dispatcher:throttled-requeued` |
| Dispatcher terminal 失敗 | StartBuild エラー(認証、`parameter mismatch error`、validation、不明エラー等の非 throttle 系)| Attempt Log に `status=failed` + lastFailureReason 上書き → Powertools throw 既定で IN_PROGRESS 削除 → `batchItemFailures` で SQS 再試行 → maxReceiveCount=10 で DLQ | `dispatcher:failed` |
| DLQ Notifier 通知済(archive 済) | 同一 `sqsMessageId` の Powertools Completed ヒット | S3 PutObject + SNS Publish スキップ → DLQ `DeleteMessage`(掃除のため呼ぶ。archive は既に S3 にあるので保全継続) | `dlq:already-archived-deleted` |
| **DLQ archive 失敗(STEP 1)** | S3 PutObject エラー / KMS Encrypt 障害 / Object Lock retention conflict | Powertools throw 既定で IN_PROGRESS 削除 → **SNS Publish は呼ばれない**(多重通知 0)→ DLQ DeleteMessage も呼ばれない → 次回 Scheduler 起動で STEP 1 から再試行(同 key 冪等 PutObject、Versioning で旧版保持)| `dlq:archive-failed` |
| DLQ 通知失敗(STEP 2) | SNS Publish スロットル / 障害(STEP 1 は既成功) | Powertools throw 既定で IN_PROGRESS 削除 → DLQ DeleteMessage 呼ばれない → 次回 Scheduler 起動で STEP 1 を冪等再実行(S3 同 key 上書き、Versioning で旧版保持)+ STEP 2 再 Publish → **SNS は at-least-once**(subscriber は `sqsMessageId` で dedup)| `dlq:notify-failed-after-archive` |
| DLQ Attempt Log 未取得 | Notifier が AttemptLog GetItem で空応答 | `lastFailureReason: "unknown"` で S3 archive + SNS Publish 続行(archive-first 順序を維持)| `dlq:notified-with-unknown-reason` |

> **「ルーティング外」と「dedup 衝突」を 200 で返すのは、Service Hook の probation 入りを防ぐため意図的**(`research.md` の配信挙動セクション参照)。
>
> **Powertools Idempotency の状態遷移**: wrapped 関数が **例外 throw した場合** は Powertools の既定挙動により IN_PROGRESS レコードが削除される(`dynamodb:DeleteItem` 権限が必須。Router の enqueue 失敗、Dispatcher の StartBuild 失敗、Notifier の SNS Publish 失敗いずれも該当)。一方、wrapped 関数が **成功 + Completed 書き込み前に Lambda crash / timeout した場合** は IN_PROGRESS が TTL まで残置され、Dispatcher では `IdempotencyAlreadyInProgressError` を捕捉して **同じ `idempotencyToken=correlationId` で StartBuild を再呼出**することで API 側の 5 分窓 exactly-once に乗せる。
>
> **三層抑止が成立する範囲(本基盤側で完結、Req 4.2/4.4/9.4 contract)**: (1) Router 段 dedup TTL = **6 時間** までの同一 resource 連投を enqueue 段で吸収、(2) Dispatcher 段 Powertools = **TTL 14 日 = SQS `MessageRetentionPeriod` 上限と等価** で SQS 滞留中の任意のメッセージを `correlationId` で dedup、(3) CodeBuild `idempotencyToken` = 5 分窓内の API レベル exactly-once + **timing invariant `max(LambdaTimeout=30s, inProgressExpiresAfterSeconds=90s) + VT=60s = 150s < 300s`** で Lambda crash 後の自然失効リカバリが必ず 5 分窓内に収まる。**(1) + (2) の TTL 整合と (3) の timing invariant により、Service Hook の `408/502/503/504` 8 回再送(間隔最大数十分)+ Lambda crash 後の自動リカバリを含むすべてのケースで本基盤側で 1 回の StartBuild に収束する**。
>
> **Worker 側 `CORRELATION_ID` 利用は defense-in-depth(本 spec の前提条件ではない)**: 本基盤の Req 4.2/4.4/9.4 contract は上記 3 層 + TTL 整合で完結しており、worker 側に dedup 再実装を要求しない。worker が `CORRELATION_ID` を利用するのは **本基盤の保証が万一破綻した場合の Azure DevOps API 副作用(comment 二重投稿、Work Item 二重更新)保護用 defense-in-depth** であり、本 spec の正常動作の前提条件ではない。`shared/src/testing/fixtures.ts` の canonical fixture は worker spec が defense-in-depth 実装をテストする補助提供である。

### Monitoring

- 構造化ログ(Powertools Logger) → CloudWatch Logs
- メトリクス(Powertools Metrics、EMF 形式) → CloudWatch Metrics
  - `RouterResult` (Dimensions: `result_kind`, `event_type`)
  - `DispatcherResult` (Dimensions: `outcome`, `event_type`)
  - SQS / DLQ メトリクスは CloudWatch 標準で取得
- DLQ 滞留件数の CloudWatch アラーム → SNS Failure Topic 経由通知(具体閾値は運用ドキュメント)
- Router の `503 応答率` / `500 応答率` メトリクスを別 dimension で分離 → **500 応答率は Service Hook probation リスクの直接指標**(SLO アラート対象)、503 応答率は一時障害の通常監視指標。Service Hook 側の retry 対象コード合わせの設計判断と整合

## Testing Strategy

要件の各 AC を**観測可能なテスト項目**に対応付ける。

### Unit Tests

- `auth.ts`: タイミング攻撃耐性(`timingSafeEqual` の使用)、ヘッダ不正の網羅(欠落、`Basic` プレフィックス無、不正 base64、ユーザー名違い、長すぎるパスワード)→ Req 1.1, 1.2, 1.3, 1.6
- `correlation.ts`: `subscriptionId:notificationId` 結合の決定論性、欠落時の `undefined` 返却 → Req 1.4, 4.1
- `normalize-azure-event.ts`: 各 eventType の payload を CanonicalEvent に変換、リソースフィールド欠落時の zod エラー、`subscriptionId`/`notificationId` 欠落で 400 → Req 2.2, 11.3
- `route-table.ts`: 既知/未知 eventType の解決、`as const` 凍結検証 → Req 2.1, 2.3, 2.4, 11.1
- `idempotency.ts`(Router): dedup キー算出が PR/WorkItem/Build で正しく分岐 → Req 4.1
- `attempt-log.ts`(Dispatcher): `recordStarted` / `recordFailure` の `UpdateItem` 文(`ADD attemptCount :one`、`SET firstReceivedAt = if_not_exists(...)`)、最新試行を反映する upsert 動作 → Req 6.4, 7.2
- `start-build.ts`: `StartBuildCommandInput` に **`projectName` / `environmentVariablesOverride` / `idempotencyToken` の 3 フィールドのみ** がセットされ、`buildspecOverride` 等が含まれないこと(snapshot test) + `idempotencyToken === correlationId` の検証 → Req 3.2, 3.3, 3.4, 4.2, 4.4, 9.4
- `dlq-notifier/handler.ts`: AttemptLog 取得失敗時に `lastFailureReason: "unknown"` で Publish 続行 → Req 7.2

### Integration Tests(`aws-sdk-client-mock` 使用)

- Router happy path: 認証 OK + dedup miss + SQS 投入 → 200 `accepted` + `correlationId === "<sub>:<notif>"` を確認 → Req 1, 4, 5
- Router correlationId 決定論: 同 `subscriptionId:notificationId` の re-post で同一 correlationId が SQS message に乗ること → Req 4.1, 4.4, 9.4
- Router dedup hit: Powertools Idempotency をモックして 2 回目を `deduped` → 200 → Req 4.2
- Router auth failure: 不正 Basic header → 401 → Req 1.3
- Router unknown eventType: `route-table.ts` に無い eventType → 200 `rejected:not-routed` → Req 2.3
- Router payload error: zod 失敗、`subscriptionId`/`notificationId` 欠落 → 400 `rejected:bad-request` → Req 1.4
- Router SQS 永続失敗 + IN_PROGRESS 削除確認: SQS mock を always-throw → **HTTP 503 + `Retry-After: 30` ヘッダ**(Service Hook の retry 対象に合わせる)+ DDB に IN_PROGRESS が残っていない → Req 5.4
- Router bootstrap 未完: SSM mock で `ParameterNotFound` を返す → **HTTP 500**(probation 許容、terminal 異常分岐)+ `error:secret-bootstrap-missing` ログ → Req 10.4
- **HTTP コード分岐の網羅検証**: 一時的失敗(SQS/DDB/SSM throttle 持続)= 503、bootstrap 未完 = 500、未捕捉例外 = 500 の 3 経路が responder で正しく分岐することを mock で assert → Req 5.4
- **CDK Route Registry → SSM/IAM 派生整合**: snapshot test で `route-registry.ts` の同一配列から SSM Parameter のキー集合と Dispatcher IAM Policy の `StartBuild` Resource ARN 集合が完全一致することを assert(片方更新でもう片方を忘れる人為ドリフトを構造的に検出)→ Req 2.1, 2.4, 11.1
- **deploy-time validator Custom Resource ハンドラ(`route-validator-handler.ts`)単体テスト**: route-registry の各 entry の Project を `DescribeProjects` mock で検証、不存在 → reject(ResourceHandlerError 模擬)、AccessDenied → reject、`onDelete` は no-op で resolve → Req 2.4, 11.1
- **`cdk synth` の純粋性検証**: AWS 認証情報を空にした環境(`AWS_PROFILE=invalid`)で `cdk synth` を実行し、エラーなく CloudFormation テンプレートが出力されることを assert(synth が AWS API を呼んでいないことの gating test、再現可能 IaC / オフライン CI の保証)→ Req 10.1
- DDB prefix 衝突検証: 同一 DDB テーブルに `router|...`、`dispatcher|...`、`notifier|...` の 3 種を投入し、いずれも互いの GetItem に干渉しないこと → 共有 DDB IAM trade-off の test ガード(設計判断 trade-off 緩和策)
- Dispatcher: SQS バッチ受信 → `start-build.ts` 引数(`projectName` / `environmentVariablesOverride` / `idempotencyToken`)の正確性検証 + `attempt-log.recordStarted` が呼ばれること → Req 3.2, 3.4, 6.1, 6.2
- Dispatcher Powertools 冪等性: 同一 `correlationId` を持つメッセージを 2 回流す → 1 回目 StartBuild 実行、2 回目はスキップ + `dispatcher:skipped` ログ → Req 4.2, 4.4, 6.3, 9.4
- **CodeBuild `idempotencyToken` 検証**: `start-build.ts` の `StartBuildCommandInput` mock を観測 → `idempotencyToken === correlationId` が必ずセットされていること、同一 `correlationId` で 2 回呼出した場合に CodeBuild mock が同じ `BuildId` を返すこと(API 側挙動の simulation)→ Req 4.2, 4.4, 9.4
- **IN_PROGRESS 残置 → 自然失効ベースのリカバリ**: 1 回目で `IdempotencyAlreadyInProgressError` を強制発生(Powertools mock で IN_PROGRESS 残置)→ Dispatcher が **DDB を直接操作せず** `batchItemFailures` を返却することを assert(`UpdateItemCommand` / `PutItemCommand` が呼ばれていないことを SDK mock で確認)→ `dispatcher:in-progress-deferred` ログ → `inProgressExpiresAfterSeconds=90` 経過後の SQS 再配信で Powertools が新規として処理 → StartBuild が同 idempotencyToken で発火 → Req 4.4, 6.3
- **Attempt Log reconciliation gate(StartBuild 成功 → Completed 失敗 → 5 分超え再配信)**: Attempt Log に `status=started, buildId=BLD-X` を事前投入した状態で Dispatcher を起動 → `getStartedRecord` の戻り値で reconciliation 経路に分岐 → **`StartBuild` が呼ばれていないこと**(CodeBuild SDK mock の StartBuildCommand call count = 0)+ Powertools `Completed` が `buildId=BLD-X` で書き込まれること + `dispatcher:reconciled-skip-startbuild` ログを assert → SQS メッセージが正常 delete されること → Req 4.2, 4.4, 6.3, 9.4
- **Attempt Log gate の ConsistentRead**: `getStartedRecord` 内部で `GetItemCommand` の `ConsistentRead=true` がセットされていることを SDK mock の input snapshot で assert(eventually consistent では Completed 直前のレコードを見逃すリスクがある)→ Req 4.2, 4.4
- **順序 invariant(recordStarted → Powertools Completed)**: Dispatcher 成功 path で `start-build.ts` 成功直後の SDK call sequence が `attempt-log.recordStarted` → `Powertools.Completed` の順になっていることを mock spy で assert(逆順だと Completed 失敗時に Attempt Log が空のまま IN_PROGRESS だけ削除され reconciliation 不能になる)→ Req 4.2, 4.4, 6.3
- **DDB 長期障害 + 5 分超えシナリオ**: 1 回目で StartBuild 成功 → recordStarted 成功 → Powertools Completed を 7 分間 throw(DDB throttle 模擬)→ IN_PROGRESS 削除 → 7 分後の SQS 再配信(VT=60s × 7 ≒ 7 分滞留)→ 新規扱いで Dispatcher 起動 → Attempt Log gate で `status=started` 検出 → StartBuild 呼ばず Completed 補修 → CodeBuild に同 BuildId 送信なし(call count=1 を維持)+ Completed が最終的に書かれていることを assert → Req 4.2, 4.4, 9.4
- **CodeBuild throttle/quota 再 enqueue 検証**: Dispatcher mock で `AccountLimitExceededException` を発生 → `SendMessageCommand` が同 Main Queue に発行され、`DelaySeconds=60`、message attribute `throttleAttempt=1` がセットされること、元メッセージは batch success(batchItemFailures に含まれない)であることを assert → Req 9.3, 6.3
- **指数バックオフの段階検証**: throttleAttempt=0,1,2,3,4,5 でそれぞれ DelaySeconds=60, 120, 240, 480, 900, 900(キャップ)が SendMessage に渡されることを段階 mock で確認 → Req 9.3
- **MAX_THROTTLE_ATTEMPTS 超過の terminal 切替**: throttleAttempt=20 のメッセージが throttle で再失敗した時、再 enqueue ではなく `batchItemFailures` を返却して maxReceiveCount=10 で DLQ 行きになる経路を確認 → `dispatcher:throttle-attempts-exhausted` ログ → Req 6.4, 9.3
- **Throttle allowlist と terminal の判別 + sentinel 制御契約**: `ThrottlingException`/`LimitExceededException`/`ServiceUnavailableException`/**`AccountLimitExceededException`** は throttle 経路(再 enqueue + `RequeuedForThrottleSignal` throw)、それ以外(`InvalidInputException`、auth 失敗、zod 失敗、unknown error)は terminal 経路(batchItemFailures)に分岐することを mock で検証 → `SendMessage` が throttle 経路でのみ呼ばれ、terminal 経路では呼ばれないことを assert + **outer-handler が `RequeuedForThrottleSignal` instanceof で catch し元メッセージを batchItemFailures に含めず、`IdempotencyAlreadyInProgressError` および terminal err は batchItemFailures に含める** ことを assert(catch 順序の gating test)→ Req 6.3, 9.3
- **outer-handler の sentinel catch 順序検証**: outer-handler に渡す例外を `RequeuedForThrottleSignal` / `IdempotencyAlreadyInProgressError` / `InvalidInputException`(terminal)の 3 種で順次テスト → 各経路で itemFailures 配列の構成が想定通りになることを assert(分岐順を間違えると short-circuit が崩れる回帰テスト)→ Req 6.3, 9.3
- **throttle 後の元メッセージ削除検証**: `SendMessage` mock 成功 + `RequeuedForThrottleSignal` throw → outer-handler が **元メッセージの messageId を batchItemFailures に含めていないこと**(SQS が削除する経路に乗ること)を assert → 二重経路防止の gating → Req 6.3, 9.3
- **`AccountLimitExceededException` の取扱い検証**: CodeBuild の実エラー名 `AccountLimitExceededException`(アカウント同時実行クォータ枯渇)が allowlist にあり throttle 経路に分岐することを assert → Req 9.3
- Dispatcher: StartBuild 永続失敗 → Attempt Log に `lastFailureReason` 上書き → Powertools throw により IN_PROGRESS 削除(`DeleteItem` 権限テスト含む)→ batch item failure 報告 → SQS retry → DLQ 到達 → Req 6.4, 7.2
- **DLQ Notifier archive-first 正常系**: DLQ メッセージ投入 → Scheduler invoke → ReceiveMessage 確認 → **STEP 1: S3 PutObject(retention=90d, ObjectLockMode=COMPLIANCE)→ STEP 2: SNS Publish(`sqsMessageId` + `archiveS3Url` + `archiveS3VersionId` 含む)→ STEP 3: DDB Completed → STEP 4: DLQ DeleteMessage** が **この順序で** 呼ばれていることを SDK mock の call sequence で assert + `dlq:archived-and-notified` ログ → Req 7.1, 7.2, 7.4
- DLQ Notifier enrich: Attempt Log 事前投入(`lastFailureReason="throttle"` 等)→ Notifier 起動 → SNS Publish payload + S3 archive object payload 両方に `lastFailureReason` / `lastAttemptAt` / `attemptCount` が含まれることを assert → Req 7.2
- DLQ Notifier 多重 archive 抑止: 同一 `sqsMessageId` を 2 回 receive → S3 PutObject + SNS Publish は 1 回ずつ → 2 回目は Powertools `AlreadyCompleted` で DLQ DeleteMessage のみ実行 + `dlq:already-archived-deleted` ログ → Req 7.1, 7.2
- **STEP 1 失敗で多重通知 0**: S3 PutObject mock を throw に設定 → **SNS Publish が呼ばれていないこと** を SDK mock で assert + Powertools が IN_PROGRESS を削除 + DLQ DeleteMessage が呼ばれていないこと → 次回 Scheduler 起動で STEP 1 から再試行 → `dlq:archive-failed` → `dlq:archived-and-notified` ログ遷移 → Req 7.1
- **STEP 2 失敗で SNS at-least-once + archive 冪等性**: S3 PutObject 成功 / SNS Publish mock を 1 回目だけ throw、2 回目以降成功 → S3 archive 完了 / SNS Publish は 1 回失敗 / DLQ DeleteMessage 呼ばれず / IN_PROGRESS 削除 → 次回 retry で **S3 PutObject が同 key で再 PutObject(冪等、Versioning で旧版保持)+ SNS Publish 再試行成功 + DLQ DeleteMessage** → 同 sqsMessageId に対し SNS Publish が **2 回** 発生していることを SDK mock の call count で assert + 両 Publish に `sqsMessageId` が含まれていることを assert(設計上の at-least-once 確約のテスト)→ Req 7.1
- **S3 archive 全件保証**: DLQ に 25 件投入 → Scheduler 1 回目 invoke で 10 件 archive + delete、2 回目で 10 件、3 回目で 5 件 → 合計 25 件分の S3 オブジェクトが存在し、DLQ が空になることを assert → Req 7.1
- **S3 Object Lock retention 自動付与**: archive.ts mock で PutObject の入力に `ObjectLockRetainUntilDate` が現在時刻+90日、`ObjectLockMode=COMPLIANCE` がセットされていることを assert → Req 7.4
- DLQ Notifier 破損ペイロード: zod 失敗 → `unparseable=true` で archive + Publish → Req 7.2

### E2E Tests(deployed dev 環境)

- Service Hook の `Test notification` 機能で実 PR-style payload を送信 → CodeBuild ビルドが起動するまでの全経路 → Req 1-6 を実通信で
- 同一 PR への連続 push 模擬(同 sourceCommit を 2 回送信) → CodeBuild は 1 回しか起動しない → Req 4.2, 9.4
- Service Hook 自動再送シミュレーション(短間隔): 同一 `subscriptionId:notificationId` を 1 分間隔で 2 回送信 → Dispatcher の Powertools Idempotency で dedup → CodeBuild は 1 回のみ → Req 4.4, 9.4
- Service Hook 自動再送シミュレーション(中間隔・5 分以内): Router TTL 切れ前 + Dispatcher Idempotency も TTL 内 → 既存テストで吸収
- Service Hook 自動再送シミュレーション(長間隔・Router TTL 6h 切れ後、Dispatcher TTL 14d 内): Router TTL 切れた状況で Dispatcher の Idempotency Table エントリは生存 → 同 `correlationId` で dedup → CodeBuild は 1 回のみ → Req 4.4, 9.4
- Service Hook 自動再送シミュレーション(極長間隔・SQS retention 上限近辺): SQS に 13 日滞留したメッセージを Dispatcher が処理した時、対応する Dispatcher Idempotency record が TTL 14d で生存していることを確認(**TTL 整合 = SQS retention の構造的保証**)→ Req 4.4, 9.4
- **CodeBuild `idempotencyToken` 5 分窓 E2E**: Dispatcher の DDB Idempotency record を強制削除した状態で同一 `correlationId` を 4 分後に再投入 → CodeBuild API は同 token を見て同じ build を返す → CloudWatch で BuildId 一致を確認 → Req 4.2, 4.4, 9.4
- 不正シークレット → 401、Service Hook 履歴で probation 入りしないことを確認 → Req 1.3, 7
- **DLQ archive-first(S3→SNS→Completed→DLQ Delete) 全件保証 E2E**: 故意に Dispatcher を 25 件分連続失敗させ DLQ にメッセージを送出 → 1 分間隔の Scheduler 起動を 3 周期(=3 分)観測 → 1 周期目 SNS 通知 10 件 + S3 archive 10 オブジェクト + DLQ から 10 件削除、2 周期目 10 件、3 周期目 5 件 → DLQ が空 (`ApproximateNumberOfMessagesVisible == 0`)、S3 archive bucket に 25 オブジェクト全数存在を assert → Req 7.1, 7.2
- **DLQ archive 不変性 E2E**: 既 archive 済オブジェクトに対して `aws s3api delete-object` を試行 → AccessDenied(IAM)+ Bucket Policy 違反、続いて `aws s3api delete-object` を root account 試行 → Object Lock COMPLIANCE retention により拒否されることを確認 → Req 7.4
- **archive 失敗時の再試行 E2E**: KMS Key を一時的に Disabled にして S3 PutObject(STEP 1)を強制失敗 → 1 周期目 `dlq:archive-failed` ログ + **SNS Publish が呼ばれていないこと**(多重通知 0)+ DLQ DeleteMessage が呼ばれない + メッセージは DLQ に残存することを確認 → KMS Key Enable → 次周期で STEP 1 から再試行(S3 同 key 上書き、Versioning 旧版保持)+ STEP 2 SNS Publish 成功 + STEP 3 Completed + STEP 4 DLQ DeleteMessage 完了を確認 → Req 7.1
- **S3 archive 起点の replay E2E**: `scripts/replay-archive.ts <sqsMessageId>` で archive 取得 → body 抽出 → Main Queue へ `SendMessage` → Dispatcher が再処理 → CodeBuild 起動 → S3 archive object は再送後も保持されていることを `aws s3api list-object-versions` で確認 → Req 7.4
- **DLQ 滞留 alarm の意味の動作確認**: Notifier Lambda を Reserved Concurrency=0 で停止 → DLQ にメッセージ滞留 → 5 件 × 3 期間連続で `ApproximateNumberOfMessagesVisible >= 5` Alarm 発火 + SNS 通知 → Notifier 復旧で DLQ 空に収束 + Alarm OK 状態 → Req 7.3
- **503 + Retry-After による Service Hook 再送経路 E2E**: 一時的インフラ障害模擬(例: Dispatcher は触らず Router の SQS 投入 IAM を一時的に外す)→ Router が **503 + `Retry-After: 30`** を返却 → Service Hook 履歴で再送が発生し、IAM 復旧後に accepted となること、probation に入っていないことを Service Hook 側 UI で確認 → Req 5.4
- **SSM SecureString bootstrap 3 ステップ E2E**: 完全に空のアカウント・リージョンで:(1) CDK deploy(SecureString 未存在)→ Service Hook 送信して **HTTP 500 + `error:secret-bootstrap-missing`** ログを確認(probation 許容の terminal 異常)、(2) AWS CLI で SecureString put、(3) Service Hook テスト送信 → 認証成功(キャッシュ TTL 30 秒待ちあり)→ Req 10.4, 10.6
- **Route Registry SoT デプロイ検証 E2E**: `route-registry.ts` に存在しない logicalRouteId を CanonicalEvent に乗せて(改竄シナリオ)Dispatcher に渡す → SSM 解決失敗 → terminal 経路 → DLQ 行きを確認(SSM/IAM はこの logicalRouteId を持っていない)→ Req 2.4
- **不存在 Project の deploy 失敗 E2E**: `route-registry.ts` に存在しない CodeBuild Project 名を入れた状態で `cdk synth` がエラーなく成功(synth は pure)→ `cdk deploy` で **Custom Resource Lambda が実行され `DescribeProjects` で不存在検出 → ResourceHandlerError → deploy 失敗**、CloudFormation rollback で SSM/IAM が更新前状態に維持されることを stack events で確認 → Req 2.4, 11.1
- **IN_PROGRESS 残置からの自然失効リカバリ E2E**: 故意に Dispatcher を Lambda timeout で kill(`StartBuild` 直後 + Powertools Completed 書き込み前)→ SQS 再配信(VT=60s)で `IdempotencyAlreadyInProgressError` 検出 → batchItemFailures 返却 → 次回再配信で IN_PROGRESS が natural expiry(90s)済 → 新規扱いで StartBuild → CodeBuild が同じ BuildId を返す(t≈120s で再呼出、< 300s 5 分窓)→ CloudWatch で 1 build しか起動していないことを確認 + DDB Completed が最終的に書かれていることを確認 → Req 4.4, 6.3, 9.4
- **Attempt Log reconciliation gate E2E(5 分窓超え DDB 障害)**: 故意に Dispatcher を `start-build.ts` + `attempt-log.recordStarted` 成功直後で kill(Powertools Completed 書き込み前)→ DDB を 7 分間擬似障害(IAM 一時剥奪)→ SQS 再配信(VT=60s × 7 ≒ 7 分滞留 = CodeBuild idempotencyToken 5 分窓超え)→ DDB 復旧後の Dispatcher 再起動で Attempt Log gate が `status=started, buildId=BLD-X` を検出 → StartBuild 呼ばずに Completed 補修 → CodeBuild Builds API で `BLD-X` の起動が **1 回のみ** であることを確認(7 分超えても 2 回目の build が起動していない)→ Req 4.2, 4.4, 9.4
- **Powertools `DeleteItem` 権限検証**: Router の SQS 投入を強制失敗させて `error:enqueue-failed` 経路に流す → Powertools が IN_PROGRESS レコードを `DeleteItem` で削除 → DDB Idempotency Table の対応エントリが消えていることを `aws dynamodb get-item` で確認 → Service Hook 再送で正常受理 → Req 5.4, 1.4(IAM の DeleteItem 不足を検出する gating test)

### Performance / Load

- p95 レスポンスタイム: 認証 → 200 までを X-Ray なしで測定。100 リクエスト/分 を 5 分間連続投入し、p95 < 3 秒を確認 → Req 5.2, 9.1
- バーストテスト: 同 dedup キーを 100 並行で送信 → CodeBuild 起動が 1 回のみ → Req 9.4
- CodeBuild クォータ枯渇 E2E(Req 9.3「キュー保持」検証): ダミー Project の同時実行を埋めて Dispatcher を流す → CloudWatch Logs で `dispatcher:throttled-requeued` 多発を観測 + Main Queue にメッセージが再 enqueue されて `ApproximateNumberOfMessagesDelayed` が増えることを確認 → クォータ復旧後に消化 + `dispatcher:started` 確定 → **DLQ には到達していないこと**を `aws sqs get-queue-attributes ApproximateNumberOfMessagesVisible` で確認 → Req 9.3, 6.3
- 長時間クォータ枯渇耐性: Dispatcher を 4 時間 throttle に固定 → 再 enqueue が指数バックオフで継続し各メッセージ receiveCount=1 を保つこと(maxReceiveCount=10 を浪費しない)→ クォータ回復後に正常消化、DLQ 落ち 0 件を確認 → Req 9.3
- `AccountLimitExceededException` 経路 E2E: 実 CodeBuild のアカウント同時実行クォータを Service Quotas で意図的に低く設定 → Dispatcher で `AccountLimitExceededException` が発生し再 enqueue 経路に乗ることを CloudWatch Logs で確認 → Req 9.3

## Security Considerations

ベースライン(steering)以外の本 spec 固有事項のみ記載。

- **Basic 認証パスワード露出**: Service Hook サブスクリプション管理者から見えるため、SSM 短サイクルローテーション運用を `docs/operations.md` に記載。Lambda 側は SSM 値変更を 30 秒以内にキャッチアップ
- **buildspec 注入の構造的閉鎖**: `start-build.ts` は `projectName` + `environmentVariablesOverride` のみ受け付ける独自型を経由(API 拡張に対する long-term 防御)
- **payload 全保存禁止**: 処理結果ログには eventType / リソース ID / `correlationId` / `traceId` のみ。payload 本体は記録しない(個人情報・トークンの混入リスク回避、要件 8.4)
- **DLQ メッセージの SNS 露出制限**: DLQ Notifier の SNS Publish には DLQ メッセージ本体(payload)を含めず、`eventType` / `correlationId` / `sqsMessageId` / `lastFailureReason` 等の最小メタデータのみ。Failure Topic の subscriber が外部システム(Slack 等)である可能性に配慮
- **DLQ 不変保持の構造的閉鎖**: 不変保持要件は **S3 Archive Bucket(Object Lock COMPLIANCE retention=90d、root account でも DeleteObject 不可)** で達成。DLQ Notifier の IAM Policy には DLQ `DeleteMessage` を付与する(archive 後の正常削除に必要)が、**S3 archive bucket には `s3:DeleteObject` を付与しない**(コードバグでも archive を破壊できない構造)。さらに Bucket Policy で全 principal に対し `s3:DeleteObject` を Deny する二重ガード
- **HTTP API のレート制限**: API GW HTTP API のスロットリングは default 値で開始、必要に応じてアカウント単位で調整(運用)
- **Worker 側 `CORRELATION_ID` defense-in-depth のセキュリティ的意味**: `CORRELATION_ID` は Service Hook の `subscriptionId:notificationId` であり、攻撃者が共有シークレットを保持していない限り任意値の偽造はできない(認証段で 401)。worker 側の `CORRELATION_ID` ベース処理は **本基盤 contract が万一破綻した場合の Azure DevOps API 副作用保護用 defense-in-depth** であり、認証境界の代替でも本基盤 dedup contract の補完でもない(本基盤 contract は Router 6h + Dispatcher 14d で完結)
- **SSM SecureString の権限境界**:
  - **作成・更新権限**: 運用者(人間)に限定。CI / CDK には付与しない(機微値が CFN テンプレートやデプロイログに混入しないため)
  - **参照権限**: Router Lambda 実行ロールに `ssm:GetParameter`(`/event-router/{env}/auth/shared-secret`)+ `kms:Decrypt`(対応する KMS Key Resource 限定)を最小権限で付与
  - **KMS Key**: 環境ごとに `alias/event-router-{env}` の Customer Managed Key を CDK で作成(Key Policy で Lambda 実行ロールのみ Decrypt 許可)
- **IAM 最小権限**:
  - Router Lambda: SSM `/event-router/{env}/auth/shared-secret`(SecureString)+ KMS Decrypt、SSM `/event-router/{env}/idempotency/router-ttl-seconds` `/event-router/{env}/sqs/main-queue-url` の Read、DynamoDB(共有 Idempotency Table)`PutItem` `GetItem` `UpdateItem` **`DeleteItem`**(Powertools が例外時に IN_PROGRESS レコード削除を行うため必須。**Item レベル制限不可は trade-off として Storage / State セクションで正当化**)、SQS `SendMessage`(メインキューのみ)
  - Dispatcher Lambda: SSM `/event-router/{env}/idempotency/dispatcher-ttl-seconds` `/event-router/{env}/idempotency/attempt-log-ttl-seconds` `/event-router/{env}/dispatcher/max-throttle-attempts` `/event-router/{env}/routing/*/project-name`(SecureString 不要の String 型)の Read、DynamoDB(共有 Idempotency Table)`PutItem` `GetItem` `UpdateItem` **`DeleteItem`**(Powertools 必須)、DynamoDB Dispatch Attempt Log Table `PutItem` `UpdateItem` **`GetItem`**(reconciliation gate のため Dispatcher 自身の Read が必須)、CodeBuild `StartBuild`(本基盤が許可した projectName のみ。具体的 Resource ARN は CDK でテンプレート化し IAM Policy の Resource フィールドで束縛)、SQS `ReceiveMessage` `DeleteMessage` **`SendMessage`**(throttle/quota 専用ハンドリングの再 enqueue で使用、Req 9.3。Resource は Main Queue ARN のみ、DLQ への SendMessage は付与しない) `GetQueueAttributes`(メインキューのみ)。**`/dispatcher/batch-size` SSM パラメータは廃止**(BatchSize は CDK context 管理)
  - DLQ Notifier Lambda: SSM `/event-router/{env}/idempotency/notifier-ttl-seconds` `/event-router/{env}/notifier/receive-max-messages` `/event-router/{env}/notifier/receive-visibility-timeout-seconds` `/event-router/{env}/dlq-archive/lock-retention-days` の Read、SQS `ReceiveMessage` **`DeleteMessage`** `GetQueueAttributes`(DLQ ARN のみ。DLQ DeleteMessage は archive 完了後の通常運用で必要)、DynamoDB(共有 Idempotency Table)`PutItem` `GetItem` `UpdateItem` **`DeleteItem`**(Powertools 必須)、DynamoDB Dispatch Attempt Log Table **`GetItem` のみ**(Read 限定)、SNS `Publish`(Failure Topic ARN のみ)、**S3 `PutObject` `PutObjectRetention`**(`event-router-{env}-dlq-archive` Bucket ARN + prefix `*` のみ。**`s3:DeleteObject` `s3:DeleteObjectVersion` は付与しない**)、KMS `Encrypt` `GenerateDataKey`(archive bucket 用 KMS Key Resource 限定)。Bucket Policy 側で `s3:DeleteObject` を全 principal Deny として二重防御
  - EventBridge Scheduler: Lambda `InvokeFunction`(DLQ Notifier ARN のみ)
  - CloudWatch DLQ Depth Alarm: `cloudwatch.amazonaws.com` から SNS `Publish`(Failure Topic) を Topic Policy で許可

## Performance & Scalability

- **Router p95 < 3 秒**: SSM Parameter は Powertools Parameters でキャッシュ(default 5 秒、`cacheTtlSeconds` 30 秒に拡張)、DynamoDB は Idempotency utility 内部の `PutItem` 1 回のみ、SQS `SendMessage` 1 回のみ → コールドスタート除き 200ms 以内目標
- **Dispatcher の追加コスト**: Powertools Idempotency で DDB `PutItem`/`GetItem`/`UpdateItem` 1-2 件、Attempt Log への `recordStarted` で `UpdateItem` 1 件、CodeBuild `StartBuild`(`idempotencyToken` 付き)1 件。100 events/min の想定では DDB スロットリングは発生しない
- **DLQ Notifier の追加コスト(Architecture セクションより、ここでは未来用途)**: archive-first 4 ステップで 1 メッセージあたり S3 PutObject + SNS Publish + DDB ops + DLQ DeleteMessage の追加コスト。<100 events/min の DLQ 落ち想定 (~数件/日) では月 1 USD 未満
- **コールドスタート対策**: Router Lambda は **Provisioned Concurrency 0 で開始**(MVP 段階の初期値)。100 events/min ≒ 1.67/sec の steady-state では Lambda の warm 再利用で p95 < 3 秒に収まる見込み。CloudWatch メトリクス(p95 / cold start 率)を監視し、要件 5.2 の 3 秒違反兆候が観測されたら **段階的に PC=1 → PC=2 と引き上げる**運用ガード。Dispatcher / DLQ Notifier は突発負荷時のみ動作するため PC=0 のまま
- **同時実行**: Router は API GW から最大 1000 並列(default)。Reserved Concurrency を 100 程度に設定して暴走を抑え、SSM/DDB 側のスロットリングを回避。**Dispatcher Reserved Concurrency = 5(初期、CodeBuild 同時実行クォータ default 60 に対し margin 確保)**。クォータ復旧時の急消化は SQS visibility ベースで自然に律速されるため Reserved=5 でも詰まらない。クォータ引き上げ申請後は段階的に Reserved を 10 → 20 と引き上げる運用ガード。DLQ Notifier は Scheduler 経由なので並列度 1 で十分
- **SQS バッチ**: Dispatcher のバッチサイズは初期 1。CodeBuild API のスロットリング閾値を考慮して将来増やす場合は **CDK context(`infra/cdk/cdk.json` の `dispatcher.batchSize`)で値変更 → CDK 再デプロイ** が正規の運用フロー(SQS event source mapping の `BatchSize` は EventSourceMapping resource property で SSM runtime 変更不可)。緊急時は AWS CLI `aws lambda update-event-source-mapping --uuid <esm-id> --batch-size <N>` を Runbook 補助手段として記載(CDK ドリフトに注意)
- **DLQ 通知レイテンシ**: EventBridge Scheduler の rate(1 minute) + Lambda コールドスタートで **DLQ 到達から最大 ~90 秒**で SNS Publish。要件 7.1 は通知レイテンシを規定していないため許容。即時性が必要になった場合は Scheduler の頻度を `rate(30 seconds)` に短縮可能
- **DLQ depth alarm**: 新方式では DLQ は本来空に収束するため、`ApproximateNumberOfMessagesVisible >= 5` を 3 期間連続で alarm(Notifier 障害 / archive 失敗 / 大量失敗の signal)
- **DLQ Notifier の追加コスト**: 1 分ごとの Scheduler 起動 + 最大 10 メッセージ取得 + AttemptLog GetItem(per message)+ Powertools Idempotency PutItem(per message)+ S3 PutObject(per message)+ SNS Publish(per message)+ DLQ DeleteMessage(per message)の archive-first 順序。DLQ が空のときも 1 分ごとに `ReceiveMessage` 1 回(メッセージ 0 件で Lambda 即終了)。S3 archive は 1 オブジェクト ~数 KB × 月 数百 件 ≪ 1 USD コスト

## External Spec Dependencies & Periodic Review

本基盤の保証(Req 4.2 / 4.4 / 9.4 の dedup contract、Req 5.4 の retry 経路、Req 7.x の DLQ 運用)は、Azure DevOps Service Hook と AWS CodeBuild の **外部仕様** に部分的に依存する。仕様変更で contract が崩れるリスクを運用化するため、本セクションで依存項目を集中管理する。

| 依存項目 | 出典 / 確認日 | 設計への影響 | 再確認手順 | レビュー頻度 |
|---|---|---|---|---|
| Service Hook の retry 対象コードと回数 | Microsoft Learn `azure/devops/service-hooks/troubleshoot` / 確認日 **2026-05-08** / 仕様: `408/502/503/504` で最大 8 回再送、間隔最大数十分、その他 4xx は probation | Router TTL **6h** / Dispatcher TTL **14d**(SQS retention と同値)/ HTTP 503+`Retry-After` の retry 経路 / HTTP 500 は probation 許容 | 四半期ごとに Microsoft Learn URL を再 fetch し、retry 対象コード集合 / 最大回数 / 最大間隔の数値が変わっていないか確認。変更時は Router TTL と HTTP コード分岐の見直しが必要 | **四半期(3 ヶ月)** |
| Service Hook サブスクリプションごとの probation 入り条件 | 同上 / 確認日 **2026-05-08** / 仕様: 持続的失敗で配信停止 | HTTP 500 / 4xx を返す経路は probation を考慮(500 は terminal 異常のみ、4xx は `rejected:not-routed` / `deduped` を 200 に変換) | 同上の URL を確認 | **四半期** |
| CodeBuild `idempotencyToken` の有効期間 | AWS CodeBuild API リファレンス `StartBuild` / 確認日 **2026-05-08** / 仕様: 5 分間 | Timing invariant `max(LambdaTimeout=30s, inProgressExpiresAfterSeconds=90s) + VT=60s = 150s < 300s` の **300s 上限**。Lambda crash 後の自然失効リカバリが必ずこの窓内に収まる | AWS CodeBuild API ドキュメントを確認。仕様変更時は LambdaTimeout / inProgressExpiresAfterSeconds / VT の再計算 | **四半期** |
| CodeBuild の throttle / quota エラー名(`AccountLimitExceededException` 等) | AWS CodeBuild API リファレンス / 確認日 **2026-05-08** | Dispatcher の throttle allowlist 構成。新エラー名追加時は terminal 経路に流れて DLQ 落ちするため検出可能 | API リファレンス + 実エラーパターン CloudWatch Insights クエリで `dispatcher:failed` の `lastFailureReason` を週次レビュー | **月次** |
| SQS DelaySeconds 上限(900s = 15 min) | AWS SQS API リファレンス / 確認日 **2026-05-08** | Dispatcher 再 enqueue の `DelaySeconds = min(60*2^N, 900)` のキャップ | API リファレンス確認、変更時は MAX_THROTTLE_ATTEMPTS の累積カバレッジ再計算 | **半期** |
| SQS MessageRetentionPeriod 上限(14 日) | 同上 / 確認日 **2026-05-08** | Dispatcher TTL = 14d を SQS retention と等値に固定する設計 | 同上 | **半期** |
| S3 Object Lock COMPLIANCE モードの仕様 | AWS S3 API リファレンス / 確認日 **2026-05-08** / 仕様: COMPLIANCE は root account でも DeleteObject 不可、retention 期間中は変更不可 | DLQ Archive Bucket の不変保証(Req 7.4) | API リファレンス確認、変更時は Bucket Policy + Object Lock 設定の見直し | **半期** |

**変更検知時の対応フロー**:
1. **影響評価**: 上表の "設計への影響" 欄から、変更が及ぶ設計判断を特定
2. **revalidation**: `/kiro-validate-design event-router-platform` を再実行し、影響箇所の妥当性を再評価
3. **設計修正 or 設定値変更**: コード固定値(Lambda timeout 等)の変更は CDK 再デプロイ。SSM 化された値(TTL 等)は SSM `put-parameter` で対応(Lambda 側は Powertools Parameters cache TTL=300s で順次反映)
4. **Runbook 更新**: `docs/operations.md` の該当セクションを更新

**運用化**:
- 上表は `docs/operations.md` の「External Spec Dependencies」セクションに転載し、四半期レビュー時に **確認日と変更有無を更新**(差分なしでも確認日を更新して点検履歴を残す)
- レビュー結果を Issue tracker に記録(変更あり / なし、対応有無)
- Router TTL / Dispatcher TTL は SSM 値変更時に CloudTrail → CloudWatch Logs Insights クエリ + 月次 Audit でドリフト検知

## Migration Strategy

該当なし(グリーンフィールド)。
