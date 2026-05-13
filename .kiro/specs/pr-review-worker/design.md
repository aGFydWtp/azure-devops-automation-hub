# Design Document: pr-review-worker

## Overview

**Purpose**: 本 worker は Azure DevOps Pull Request 作成/更新イベントを契機に CodeBuild 上で起動し、PR メタ情報と diff を取得し、Anthropic Claude API に投入して生成したレビュー文を Azure DevOps PR の全体スレッドコメントとして 1 件投稿する。Phase 1 縦スライスとして、`event-router-platform`(API GW → Router → SQS → Dispatcher → CodeBuild の単方向パイプライン)が提供する FROZEN な入力契約をそのまま消費し、後段の責務を完結させる。

**Users**: Azure DevOps を利用するレビュアー / PR 作成者は PR 画面で投稿されたレビューコメントを観測し、運用者(SRE)は CloudWatch Logs と CodeBuild build 履歴で本 worker の挙動を観測する。基盤(`event-router-platform`)オーナーは本 worker が canonical SQS スキーマと CodeBuild 環境変数規約から外れないことを観測する。

**Impact**: 現在は `event-router-platform` の Phase 7.7 まで実装済で、dev 環境の Route Registry は `pr-review` エントリが一時コメントアウト中(`infra/cdk/src/lib/route-registry.ts:68-75`)。本 worker の deploy 完了が dev エントリ復帰と縦スライス E2E 検証の解除条件となる。新規に `workers/pr-review/` パッケージ、`buildspecs/pr-review.yml`、`infra/cdk/src/lib/pr-review-worker-stack.ts` を追加し、`pnpm-workspace.yaml` と `infra/cdk/src/bin/app.ts` を更新する。**加えて、汎用 `lambda/codebuild-failure-notifier/` パッケージと、基盤 `infra/cdk/src/lib/queue-stack.ts` への EventBridge ルール + Notifier Lambda 配線を hand-off 初版として実装する**(所有・拡張は基盤側責務、Phase 2 以降の worker 追加時は基盤側 maintainer が `project-name` 配列を拡張)。

### Goals

- `git.pullrequest.created` / `git.pullrequest.updated` イベントに対して、worker 起動から 5 分以内に PR 全体コメントを 1 件投稿する。
- レビュー本文に「変更概要要約」「潜在問題」「テスト評価」「既存パターン整合性」の 4 観点を含める(Req 1.3)。
- 上流契約(canonical event、env vars、3 層 idempotency)を逸脱せず、worker 内で dedup・Routing を再実装しない。
- シークレット(Azure DevOps PAT、Anthropic API key)を SSM SecureString から実行時取得し、CodeBuild 環境変数の plaintext 化を回避する。
- CodeBuild の `pr-review-runner-{env}` Project と buildspec を本 spec の CDK で所有し、`buildspecOverride` 経由の任意コード注入を構造的に拒絶する。
- 失敗時はプロセス非ゼロ終了させ、CodeBuild build を FAILED 状態にし、CloudWatch Logs に `CORRELATION_ID` 付き構造化ログを残す。

### Non-Goals

- PR の approve / reject / set vote / complete / abandon / require changes 系 API の呼び出し。
- ファイル単位 / 行単位コメント、既存コメントの編集・削除・解決操作。
- 複数モデル A/B、escalation ロジック、レビュー履歴 UI。
- WorkItem 系処理(Phase 2/3 の別 spec)。
- 共有 DynamoDB 処理結果ログテーブルの提供(基盤側で提供されていないため、CloudWatch Logs を一次観測点とする)。
- Azure DevOps Service Hook 設定の自動化(運用ドキュメント側責務)。
- Bot 起因 PR の自己ループ抑止(基盤の Service Hook 限定前提を継承)。

---

## Boundary Commitments

### This Spec Owns

- `workers/pr-review/` パッケージ全体: orchestrator、Azure DevOps クライアント、Claude reviewer、構造化ロガー、env validator、deadline guard、idempotency marker、diff builder、prompt builder、comment poster。
- `buildspecs/pr-review.yml`: CodeBuild Project に固定埋込される唯一の buildspec。
- `infra/cdk/src/lib/pr-review-worker-stack.ts`: `pr-review-runner-{env}` CodeBuild Project、IAM ロール(SSM SecureString パス参照 + KMS Decrypt + CloudWatch Logs 書込)、buildspec wire-up、worker stack 専用 KMS CMK。**EventBridge ルール / SNS publish 配線は本 stack には置かない**(基盤側に hand-off)。SSM SecureString パラメータ本体は CDK で作成しない(`webhook-stack.ts` の確立パターンに従う)。
- `infra/cdk/src/bin/app.ts` への `PrReviewWorkerStack` インスタンス化追加。
- `pnpm-workspace.yaml` への `workers/pr-review` および `lambda/codebuild-failure-notifier` の追加。
- `docs/pr-review-runbook.md`: PAT / Anthropic key の SSM SecureString 登録手順、**GitHub source credential PAT の SSM SecureString 登録 + `aws codebuild import-source-credentials` 手順**、dev 固定 PR ドライラン手順、失敗確認手順。
- `infra/cdk/src/lib/route-registry.ts` の dev エントリ復帰と、関連する `route-registry.test.ts` / `route-registry-drift.test.ts` の dev assertion 修正。
- `infra/cdk/src/lib/queue-stack.ts` 内の `[PHASE 7.7 TEMP]` 空配列ガードの dev 環境での再有効化(StartBuild policy が `pr-review-runner-dev` ARN に対して生成されることのテスト確認)。

### This Spec Implements as Basaba Hand-off (所有は基盤側に残る)

本 spec は Phase 1 の実装責務として以下を `event-router-platform` 配下に追加するが、**長期的な所有・拡張責務は基盤側 maintainer に属する**。Phase 2 以降の worker(WorkItem 等)が増えたときは基盤側で `project-name` 配列に Project 名を 1 行追加するだけで運用が拡張する汎用 enricher として実装する。

- `lambda/codebuild-failure-notifier/` パッケージ全体: CodeBuild state change event 受信 → `BatchGetBuildsCommand` で build env vars 取得 → `CORRELATION_ID` + PR メタデータ enrichment → SNS FailureTopic publish の汎用 enricher Lambda。`pr-review-worker` ドメインに依存しない命名と実装(env vars 配列の name→value 抽出のみ、`source: 'pr-review-worker'` 等の domain ラベルも env vars 由来で動的に組み立てる)。
- `infra/cdk/src/lib/queue-stack.ts` への以下の追加:
  - `CodebuildFailureNotifier` NodejsFunction construct(`lambda/codebuild-failure-notifier/` を bundle、ARM_64、timeout 10s、memory 128 MB)
  - EventBridge ルール: `eventPattern: { source: ['aws.codebuild'], detailType: ['CodeBuild Build State Change'], detail: { 'project-name': [<env 別 worker project 名配列>], 'build-status': ['FAILED', 'STOPPED', 'TIMED_OUT'] } }`、target は上記 Lambda
  - Phase 1 時点での `project-name` 配列内容: `['pr-review-runner-{env}']`(将来 worker 追加時は基盤側で配列拡張)
  - Lambda IAM: `codebuild:BatchGetBuilds` on 配列内全 Project ARN + `sns:Publish` は `this.failureTopic.grantPublish(notifierFunction)` 経由(基盤の internal Topic 参照なので cross-stack reference 不要)
  - Lambda env: `FAILURE_TOPIC_ARN: this.failureTopic.topicArn`(同 stack 内 ref)

### Out of Boundary

- Webhook 受信 / 共有シークレット認証 / payload 正規化 / dedup / SQS 投入 / Dispatcher の StartBuild 呼び出し(すべて `event-router-platform` 所有、`lambda/router/` / `lambda/dispatcher/` / `infra/cdk/src/lib/{webhook-stack,queue-stack,storage-stack,archive-stack}.ts` に閉じる)。
- `shared/src/canonical-event.ts` / `shared/src/env-var-contract.ts` / `shared/src/routing.ts` / `shared/src/azure-event-types.ts` のスキーマ拡張(本 worker は読み取りのみ)。
- DLQ Notifier、SNS Failure Topic、Dispatcher Attempt Log の管理(基盤側責務)。
- **`codebuild-failure-notifier` Lambda の長期所有・拡張責務**(本 spec は hand-off として初版を `event-router-platform` 配下に実装するが、Phase 2 以降の worker 追加対応(`project-name` 配列の拡張)・Lambda 内部ロジックの将来変更・基盤側 IAM 修正は基盤側 maintainer の責務)。
- 共有 DDB 処理結果ログテーブルの新規作成(基盤側で提供されないため、本 worker でも作らない)。
- Azure DevOps 側 Service Hook 登録の自動化。
- Phase 2 以降の WorkItem worker、ドキュメント生成 worker など他種別 worker。
- Azure DevOps API クライアントの `shared/` への昇格(WorkItem worker が登場し重複が確定するまで保留)。

### Allowed Dependencies

- **上流(read-only)**: `shared/src/env-var-contract.ts` の `PullRequestEnvVars` 型インポート、`shared/src/canonical-event.ts` の `CanonicalEvent` 型インポート(traceability 用、ランタイムでは使用しない)。
- **外部 SaaS**: Azure DevOps REST API(`https://dev.azure.com/{organization}/{project}/_apis/git/...`、`api-version=7.1`)、Anthropic Claude API(`@anthropic-ai/sdk`)。
- **AWS サービス**: worker 本体は SSM Parameter Store(SecureString GetParameter + KMS Decrypt、worker stack 専用 CMK)、CloudWatch Logs(stdout 経由)、CodeBuild(自身のホスト + GitHub source)のみ。EventBridge / SNS publish は本 worker stack から **行わず**、基盤側 `codebuild-failure-notifier`(本 spec で hand-off 実装)が CodeBuild state change を受けて SNS FailureTopic に publish する。Hand-off Lambda 自体は CodeBuild(`BatchGetBuilds`)、SNS(`Publish`)、CloudWatch Logs を使用。
- **GitHub**: CodeBuild source(`aGFydWtp/azure-devops-automation-hub` の `main` ブランチ、`cloneDepth: 1`)。GitHub PAT は SSM SecureString 経由で運用者が AWS account へ `import-source-credentials` 登録。
- **AWS SDK v3**: `@aws-sdk/client-ssm`(明示的 client、ワイルドカード禁止)。
- **NPM 新規依存**: `@anthropic-ai/sdk` ^0.95.x、`diff` ^7.x、worker package 内のみ。
- **既存 NPM 依存**: `zod` ^4.4.x、`vitest` ^3.0.x、Node 24 ネイティブ `fetch` / `undici.MockAgent`。
- **依存しない**: `lambda/router/` / `lambda/dispatcher/` / `lambda/dlq-notifier/` のいずれの実装にも直接 import で依存しない(構造的境界を維持)。Powertools Logger / Metrics は Lambda 文脈 API に依存するため利用しない。

### Revalidation Triggers

次の変更が起きた場合、本 spec の整合性を再検証する:

- `shared/src/canonical-event.ts` の `schemaVersion` 変更または `resource.kind="pull_request"` のフィールド形状変更。
- `shared/src/env-var-contract.ts` の `PullRequestEnvVars` フィールド追加・削除・型変更(特に `EVENT_TYPE` / `REPOSITORY_ID` / `PR_ID` / `SOURCE_COMMIT` / `CORRELATION_ID`)。
- `lambda/dispatcher/src/start-build.ts` の `StartBuild` 引数 3 フィールド契約(`projectName`、`environmentVariablesOverride`、`idempotencyToken`)からの逸脱。
- `infra/cdk/src/lib/route-registry.ts` の `logicalRouteId="pr-review"` 物理 project 名規約変更(`pr-review-runner-{env}` パターン)。
- Azure DevOps REST API の `api-version` バージョンアップに伴う breaking change(threads / iterations / items エンドポイント)。
- Anthropic Claude API のモデル退役通知(`claude-sonnet-4-6` の廃止予定告知時)。
- tech.md のシークレット管理方針(SSM SecureString → Secrets Manager 等への変更)。
- CodeBuild の組み込み環境変数 `CODEBUILD_START_TIME` のセマンティクス / 命名変更(Phase 1 deadline 起点として依存している)。
- GitHub リポジトリの owner / repo 名変更、または公開リポジトリ → 非公開化や branch 戦略変更(`main` → `trunk` 等)。

---

## Architecture

### Existing Architecture Analysis

`event-router-platform` は Phase 7.7 までデプロイ済で、本 worker の **入力契約と出力契約の両端が既に固定**されている:

- **入力契約**: Dispatcher が `StartBuild` で渡す `environmentVariablesOverride` が、`shared/src/env-var-contract.ts` の `PullRequestEnvVars` 型に従って PR 用環境変数(`EVENT_TYPE` / `AZURE_ORG` / `AZURE_PROJECT` / `CORRELATION_ID` / `REPOSITORY_ID` / `PR_ID` / `SOURCE_COMMIT` / `MERGE_COMMIT?`)を PLAINTEXT で注入する。
- **出力契約**: CodeBuild build の終了コード(0 / 非ゼロ)が成否を表現し、CloudWatch Logs(`aws/codebuild/pr-review-runner-{env}`)が一次観測点。基盤の DLQ Notifier は Dispatcher SQS DLQ メッセージにのみ反応するため、**CodeBuild build 失敗(FAILED / STOPPED / TIMED_OUT)は基盤側に置く `codebuild-failure-notifier` Lambda(本 spec が hand-off 実装)が EventBridge state change を受けて enrich し、既存 SNS FailureTopic に publish する**。基盤側の DLQ Notifier(SQS → SNS)と `codebuild-failure-notifier`(EventBridge → SNS)は同じ FailureTopic を共有することで運用者の SNS サブスクリプションを 1 箇所に集約できる。`source` フィールド(`'pr-review-worker'` / `'dlq-notifier'` 等)で 2 publisher を識別する。
- **凍結境界**: Router の `route-table.ts` で `git.pullrequest.created/updated → logicalRouteId="pr-review"` が登録済。物理 project 名は SSM `/event-router/{env}/routing/pr-review/project-name` で解決される。SSM `/event-router/{env}/notifications/failure-topic-arn`(基盤 `queue-stack.ts:218` で生成)は他の消費者向けに維持される。
- **`SOURCE_COMMIT` 取扱の責務分離**: 基盤(Dispatcher)は canonical event の `resource.sourceCommit` をそのまま `SOURCE_COMMIT` 環境変数に注入する。本 worker は Azure DevOps の `listIterations` 戻り値の中から `sourceRefCommit === SOURCE_COMMIT` を満たす iteration を選択して使い、一致しない場合は処理を始めずに非ゼロ終了する(Service Hook 遅延配送・force-push 等で iteration が消えたケースで「古い commit のメタ情報なのに最新 diff を Claude に渡す」事故を防ぐ)。基盤は iteration を選ばないため、この対応付けは本 worker の責務。
- **QueueStack への hand-off 変更**: 基盤の `infra/cdk/src/lib/queue-stack.ts` に **`CodebuildFailureNotifier` construct(EventBridge ルール + NodejsFunction + IAM grant)** を本 spec が hand-off として追加する。同 stack 内で `this.failureTopic.grantPublish(notifierFunction)` を直接呼べるため cross-stack reference は不要(`failureTopic` を public 化する必要もない)。Phase 2 以降は worker Project 名配列を 1 行拡張するだけ。これは `route-registry.ts:75` の dev エントリ復帰と同様、基盤が「downstream worker spec が完成した時点で実行する変更」として暗黙にハンドオフしていたサーフェス変更であり、所有・拡張責務は基盤側 maintainer に残る。
- **CDK Stack deploy 順序の固定(Critical)**: QueueStack には既存 `RouteValidator` Custom Resource(`queue-stack.ts:581`)が存在し、deploy 時に `BatchGetProjects` API で Route Registry に列挙された CodeBuild Project の **物理実在** を検証する。`route-registry.ts` の dev エントリ復帰後は `pr-review-runner-{env}` の存在が前提となるため、PrReviewWorkerStack が QueueStack より **先に** deploy されている必要がある。さらに本 spec で QueueStack に追加する `CodebuildFailureNotifier` の IAM policy も `pr-review-runner-{env}` Project ARN を hard-coded ARN として参照する(cross-stack `Fn::ImportValue` ではなく文字列構築のため自動依存推論は効かない)。これらの理由から、`bin/app.ts` で `queue.addDependency(prReviewWorker)` を **明示的に** 追加する(`storage` / `archive` への既存 `addDependency` パターン継承、`bin/app.ts:169-170` 確立済)。env(dev / staging / prod)ごとに Stack 対をペアで `addDependency` する。

dev 環境は現在 `pr-review-runner-dev` Project の不在により、Route Registry dev エントリが一時コメントアウトされ、`queue-stack.ts` には StartBuild policy の `[PHASE 7.7 TEMP]` 空配列ガードが入っている。本 spec の deploy が完了して初めてこれらが復帰可能になる。

### Architecture Pattern & Boundary Map

採用パターン: **逐次パイプライン(orchestrator + 純粋モジュール + 薄い adapter)**。Hexagonal lite で、外部システムごとに薄い adapter(`azure-devops-client.ts`、`claude-reviewer.ts`、`secret-loader.ts`)を置き、純粋ロジック(diff-builder、noise-filter、truncation、prompt-builder、comment-marker、env-validator)は HTTP/SDK 非依存にする。orchestrator(`index.ts`)が全体を組み立てる。

```mermaid
graph TB
    subgraph Platform [event-router-platform basaba]
        Dispatcher[Dispatcher Lambda]
        SSMRoute[SSM routing pr-review project-name]
        EventBridge[EventBridge CodeBuild state change rule]
        FailureNotifier[codebuild-failure-notifier Lambda]
        FailureTopic[SNS FailureTopic]
    end

    subgraph WorkerScope [pr-review-worker scope]
        CodeBuildProj[CodeBuild Project pr-review-runner]
        Buildspec[buildspecs pr-review.yml]
        Orchestrator[index.ts orchestrator]
        EnvVal[env-validator]
        SecretLoader[secret-loader]
        Logger[logger]
        DeadlineGuard[deadline guard]
        AzureClient[azure-devops-client]
        DiffBuilder[diff-builder]
        Truncation[truncation and noise-filter]
        PromptBuilder[prompt-builder]
        ClaudeReviewer[claude-reviewer]
        CommentMarker[comment-marker]
        ThreadPoster[pr-thread-poster]
    end

    subgraph External [external systems]
        AzureDevOps[Azure DevOps REST API]
        Anthropic[Anthropic Claude API]
        SSMSecure[SSM SecureString PAT and Anthropic key]
        CWLogs[CloudWatch Logs]
    end

    Dispatcher -->|StartBuild env vars| CodeBuildProj
    SSMRoute -.-> Dispatcher
    CodeBuildProj -->|state change FAILED STOPPED TIMED_OUT| EventBridge
    EventBridge -->|invoke target| FailureNotifier
    FailureNotifier -->|BatchGetBuilds enrich correlationId| FailureTopic
    CodeBuildProj --> Buildspec
    Buildspec --> Orchestrator
    Orchestrator --> EnvVal
    Orchestrator --> SecretLoader
    SecretLoader --> SSMSecure
    Orchestrator --> AzureClient
    AzureClient --> AzureDevOps
    AzureClient --> DiffBuilder
    DiffBuilder --> Truncation
    Truncation --> PromptBuilder
    PromptBuilder --> ClaudeReviewer
    ClaudeReviewer --> Anthropic
    ClaudeReviewer --> CommentMarker
    CommentMarker --> ThreadPoster
    ThreadPoster --> AzureDevOps
    Orchestrator -.->|every stage| Logger
    Logger -.-> CWLogs
    DeadlineGuard -.->|AbortSignal| AzureClient
    DeadlineGuard -.->|AbortSignal| ClaudeReviewer
    DeadlineGuard -.->|AbortSignal| ThreadPoster
```

**Note**: EventBridge ルール + `codebuild-failure-notifier` Lambda + SNS FailureTopic publish の 3 構成は **basaba 側に閉じる**(本 spec で hand-off として初版実装、所有・拡張は基盤側 maintainer)。worker stack 側は CodeBuild Project + buildspec + worker code + IAM/KMS のみで完結し、cross-stack reference 不要。

**Architecture Integration**:

- **Selected pattern**: 逐次パイプライン + Hexagonal lite。各 adapter は外部 API への接続のみ責任を持ち、純粋ロジックモジュールは I/O を持たない。理由: テスト容易性(adapter モック)、5 分制約下の deadline 伝播(`AbortSignal` を 1 つだけ持ち回る)、Phase 2 worker での shell 複製コスト最小化。
- **Basaba-side failure notification 引き上げ**: 失敗通知の EventBridge + Lambda + SNS publish を worker stack ではなく **basaba `queue-stack.ts` 内に置く**。理由: (1) FailureTopic は元々基盤所有で、cross-stack reference を省ける、(2) Phase 2 で WorkItem 系 worker が増えても基盤側の `project-name` 配列を 1 行拡張するだけで対応可能(各 worker spec が自前で notifier を持つ DRY 違反を回避)、(3) worker spec が「worker = CodeBuild Project + buildspec + worker code」の純粋責務に絞られる。本 spec は **hand-off 初版** として `lambda/codebuild-failure-notifier/` + `queue-stack.ts` の Notifier construct を実装するが、所有・拡張責務は基盤側 maintainer に残る。
- **SOURCE_COMMIT ↔ Iteration 対応の責務配置**: `AzureDevOpsClient.listIterations` は iteration 配列を薄く返すだけ、Orchestrator が `iterations.find(it => it.sourceRefCommit.commitId === input.sourceCommit)` で **基盤の env で渡された `SOURCE_COMMIT` に対応する iteration を選択** する(Azure DevOps REST 7.1 では `sourceRefCommit` / `targetRefCommit` は `GitCommitRef` オブジェクトで、commit SHA は `.commitId` フィールドに入る — REST 仕様 `learn.microsoft.com/.../pull-request-iterations/list?view=azure-devops-rest-7.1`)。一致しない場合は `stage: 'azure-api'` / `subStage: 'iteration-not-found'` で構造化ログを残して非ゼロ終了する(再試行しない、後続 push で iteration が新規追加されたケースは新しい CodeBuild build が独立して処理する)。選択した iteration の `targetRefCommit.commitId` を base、`sourceRefCommit.commitId` を target として `getItem` を呼ぶことで DiffBuilder の base/target 入力を生成する。これにより、Service Hook の遅延配送や基盤の idempotency window 内で source branch が更新されても、worker は **起動時に指定された commit に対応する diff だけ** を Claude に渡す。
- **段階的フィルタリング(API 爆発防止)**: `getIterationChanges` の戻り値 `IterationChange[]` を **`getItem` を呼ぶ前に** 段階で削減する:
  1. **Path-based NoiseFilter**: lockfile / generated / minified / binary 候補(拡張子マッチ)を `IterationChange` 段階で除外。各 change の `item.path` のみで判定し、ファイル本体取得は不要。
  2. **ファイル数 cap**: 残った変更が事前定義上限(例: 40 ファイル)を超える場合、サイズ順または変更タイプ順で上限まで切り詰め、超過分は `[N files skipped: PR too large]` として Truncation report に記録。
  3. **Binary candidate skip**: `IterationChange.item.gitObjectType !== 'blob'` または拡張子マッチ(`.png` / `.pdf` / `.zip` 等)は `getItem` をスキップして `binary: true` の `FileDiff` placeholder を生成。
  4. 上記 3 段階を通過したファイルだけが `getItem(base)` / `getItem(target)` を実行対象とする。
  - これにより 100 ファイル PR(うち 80 が lockfile + 5 が image)でも `getItem` は最大 30 回(15 ファイル × 2 side)に抑えられ、Azure rate limit(200 TSTU / 5min)と 5 分 deadline の両方を守る。
  - DiffBuilder は filter 後の `IterationChange[]` のみを受け取り、resolve 関数の呼出量も削減される。
- **Domain/feature boundaries**: 1 worker = 1 パッケージ = 1 CDK stack(structure.md 規約)。Azure DevOps クライアントは Phase 1 では worker private、Phase 2 で `shared/` に昇格判定。
- **Existing patterns preserved**: pnpm workspaces 単位の独立パッケージ、`@aws-sdk/client-*` 明示 import、Biome / vitest / TS strict、SSM パス `/event-router/{env}/...` 名前空間。
- **New components rationale**: CodeBuild ジョブは Lambda と異なるため Powertools Logger を流用できない(`process.stdout.write` ベースの軽量 JSON 1 行ロガーを worker 内に置く)。Azure DevOps クライアントは未存在のため新規作成。Claude SDK ラッパは retry/timeout/usage 統合制御のため必要。
- **Steering compliance**: tech.md の「TS strict、Biome、`any` 禁止、`@aws-sdk/*` ワイルドカード禁止、Secrets Manager 不使用、SSM Parameter Store 一元管理」を継承。structure.md の「同期層 / 非同期処理 / インフラ三分割」「1 worker 1 ディレクトリ」「先回り抽象禁止」を継承。

### Technology Stack

| Layer | Choice / Version | Role in Feature | Notes |
|-------|------------------|-----------------|-------|
| Backend / Services | TypeScript 5.7 strict / Node.js 24 | worker 実行ランタイム | tech.md 既定 |
| Backend / Services | `@anthropic-ai/sdk` ^0.95.x | Claude API 呼出、retry/timeout/usage | maxRetries=2、timeout=150000 ms に設定(5 分予算内で preflight + Azure fetch + comment post に時間を残す) |
| Backend / Services | Node 24 native `fetch` + `undici` | Azure DevOps REST 呼出 | `azure-devops-node-api` SDK 不採用(ギャップ既知) |
| Backend / Services | `diff` ^7.x | 取得した base / target ファイル内容から unified diff 組立 | `createPatch` を採用 |
| Backend / Services | `zod` ^4.4.x | env var / Azure response の境界バリデーション | shared と同バージョン |
| Data / Storage | SSM Parameter Store SecureString(値本体は CDK 管理外、AWS CLI で運用者が投入) | Azure DevOps PAT、Anthropic API key の保管 | Secrets Manager 不使用。CDK は `StringParameter.fromSecureStringParameterAttributes()` で path 参照と IAM/KMS grant のみ行う(`webhook-stack.ts:13-14` 確立パターン) |
| Data / Storage | KMS CMK `alias/event-router-{env}-pr-review-worker` | SecureString 値の暗号化鍵、worker stack で新規作成 | 運用者が `put-parameter --type SecureString --key-id <alias>` で投入時に指定 |
| Messaging / Events | CodeBuild Project `pr-review-runner-{env}` | Dispatcher からの起動受口 | buildspec は CDK で固定埋込、`buildspecOverride` 拒絶 |
| Source / Build input | GitHub `aGFydWtp/azure-devops-automation-hub` main branch, cloneDepth 1 | CodeBuild source、buildspec と worker code の取得元 | `import-source-credentials` で PAT 登録(SSM SecureString 経由) |
| Built-in env (CodeBuild) | `CODEBUILD_START_TIME`(Unix ms epoch) | 5 分 deadline 起点(Req 1.5「CodeBuild 起動から」) | EnvValidator で必須読込、DeadlineGuard.deadlineEpochMs に変換 |
| Messaging / Events | EventBridge ルール(CodeBuild state change FAILED/STOPPED/TIMED_OUT) | 失敗を SNS FailureTopic へ publish | 基盤の SQS DLQ → SNS フローと同じ Topic を共有 |
| Infrastructure / Runtime | AWS CDK v2 + `aws-cdk-lib >= 2.233` | `PrReviewWorkerStack` 定義 | `infra/cdk` 既存スタックパターン継承 |
| Infrastructure / Runtime | CodeBuild image: `aws/codebuild/standard:8.0`(x86_64、Ubuntu 24.04) | Node.js 24 ネイティブ動作 | ARM64 image の Node 24 対応確認は実装時に検証、未対応時は x86_64 固定 |
| Build / Bundle | `tsc -b`(既存 monorepo パターン) | TypeScript → `dist/index.js` ESM | `lambda/router` / `lambda/dispatcher` と同じ `"build": "tsc -b"` / `"main": "./dist/index.js"` / `"type": "module"` で統一(`package.json` ベリファイ済) |
| Build cache | CodeBuild local cache(`LocalCacheMode.CUSTOM` + `LocalCacheMode.SOURCE`)+ buildspec `cache.paths` | pnpm store / monorepo node_modules / 各 package の `dist` / `*.tsbuildinfo` を再起動間で再利用 | Req 1.5 の 5 分 SLA を cold build 経路に依存させない初期設計昇格(Codex 12 巡目 Critical Issue 1)。cold cache 初回は worker-start checkpoint 60s で抑止して `deadline-exceeded` で fail-fast、warm cache 2 回目以降は install + build ≤ 30s 目標(Migration S10 で実測検証) |
| Testing | `vitest` ^3.0.x | 単体テスト | 既存規約 |
| Testing | `aws-sdk-client-mock` ^4.x | SSM SDK モック | 既存規約 |
| Testing | `undici.MockAgent` | Azure DevOps / Anthropic HTTP モック | Node 24 ネイティブ親和、外部依存なし |

---

## File Structure Plan

### Directory Structure

```
workers/pr-review/                            # NEW pnpm workspace package
├── package.json                              # name: @event-router/pr-review-worker, type: module, main: ./dist/index.js, scripts.build: tsc -b
├── tsconfig.json                             # extends ../../tsconfig.base.json, outDir: dist, composite: true
├── README.md                                 # ops + dev hint (link to docs/pr-review-runbook.md)
└── src/
    ├── index.ts                              # orchestrator entrypoint, top-level try/catch, exit code
    ├── env-validator.ts                      # zod parse of PullRequestEnvVars from process.env
    ├── env-validator.test.ts
    ├── logger.ts                             # JSON line logger, correlationId always-on
    ├── logger.test.ts
    ├── deadline.ts                           # AbortController + manual checkpoint, 5min budget
    ├── deadline.test.ts
    ├── secret-loader.ts                      # SSM GetParameter --with-decryption (PAT + Anthropic key)
    ├── secret-loader.test.ts
    ├── azure-devops-client.ts                # fetch wrapper for 4 endpoints, retry + Retry-After
    ├── azure-devops-client.test.ts
    ├── azure-devops-types.ts                 # zod schemas for Azure responses (PR, iterations, threads)
    ├── diff-builder.ts                       # assemble unified diff from iteration changes + items via diff.createPatch
    ├── diff-builder.test.ts
    ├── noise-filter.ts                       # lockfile/binary/generated exclusion patterns
    ├── noise-filter.test.ts
    ├── truncation.ts                         # per-file line cap + global byte cap with truncated markers
    ├── truncation.test.ts
    ├── claude-reviewer.ts                    # @anthropic-ai/sdk wrapper, prompt caching enabled
    ├── claude-reviewer.test.ts
    ├── prompt-builder.ts                     # system + user message assembly, 4-perspective scaffold
    ├── prompt-builder.test.ts
    ├── comment-marker.ts                     # emit/detect CORRELATION_ID HTML comment marker
    ├── comment-marker.test.ts
    ├── pr-thread-poster.ts                   # preflight GET threads + POST threads, duplicate-suppress
    └── pr-thread-poster.test.ts

buildspecs/                                   # NEW top-level directory
└── pr-review.yml                             # Node 24 install + pnpm fetch + worker run

lambda/codebuild-failure-notifier/            # NEW pnpm workspace package (basaba 所有、本 spec が hand-off 初版実装)
├── package.json                              # @aws-sdk/client-codebuild, @aws-sdk/client-sns
├── tsconfig.json
└── src/
    ├── handler.ts                            # entry: EventBridge event → BatchGetBuilds → enrich → SNS publish (worker domain 非依存の汎用 enricher)
    ├── handler.test.ts
    ├── enrich.ts                             # pure: env vars array → enriched message shape with source/correlationId/PR meta
    └── enrich.test.ts

infra/cdk/src/lib/
├── pr-review-worker-stack.ts                 # NEW: CodeBuild Project (GitHub source fixed, buildspec from sourceFilename) + IAM (SecureString path 参照 + KMS Decrypt + Logs) + KMS CMK のみ (EventBridge / SNS publish 配線は持たない — basaba 側 queue-stack に hand-off)
├── shared/
│   └── ssm-paths.ts                          # MODIFY: add prReviewPatPath() + prReviewAnthropicKeyPath() helpers (path 生成のみ、CFN リソースは作らない)
├── route-registry.ts                         # MODIFY: uncomment dev pr-review entry (post dev deploy)
├── route-registry.test.ts                    # MODIFY: dev assertion → pr-review
├── route-registry-drift.test.ts              # MODIFY: dev assertion → pr-review
└── queue-stack.ts                            # MODIFY (basaba hand-off): (a) remove [PHASE 7.7 TEMP] dev empty-array guard, (b) add CodebuildFailureNotifier NodejsFunction (bundling lambda/codebuild-failure-notifier/), (c) add EventBridge rule for CodeBuild state change → Notifier Lambda target, (d) add Lambda IAM (codebuild:BatchGetBuilds on worker project ARNs + sns:Publish via this.failureTopic.grantPublish(notifierFunction))

infra/cdk/src/bin/
└── app.ts                                    # MODIFY: instantiate PrReviewWorkerStack per env (failureTopic prop は不要 — basaba 側で完結するため)

pnpm-workspace.yaml                           # MODIFY: append workers/pr-review and lambda/codebuild-failure-notifier

docs/
└── pr-review-runbook.md                      # NEW: PAT/key SSM 登録手順, dev 固定 PR dry-run, 失敗確認

(shared/src/  unchanged — 既存型を読むのみ)
```

### Modified Files

- `pnpm-workspace.yaml` — `workers/pr-review` および `lambda/codebuild-failure-notifier` の 2 パッケージを `packages:` 配列末尾に追加。
- `infra/cdk/src/bin/app.ts` — `PrReviewWorkerStack` を環境ごとに(dev / staging / prod)生成。コンストラクタ props は env 関連のみ(`failureTopic` 等の cross-stack 参照は不要、worker stack は通知配線を持たない)。**`QueueStack` インスタンス化後に `queue.addDependency(prReviewWorker)` を明示的に呼ぶ**(QueueStack の `RouteValidator` Custom Resource が `pr-review-runner-{env}` の物理実在を deploy 時に検証 + CodebuildFailureNotifier IAM が同 Project ARN を hard-coded で参照するため)。既存の `queue.addDependency(storage)` / `queue.addDependency(archive)` パターン(`bin/app.ts:169-170`)と同列で扱う。env ペア(`queueDev → prReviewWorkerDev`、`queueStaging → prReviewWorkerStaging`、`queueProd → prReviewWorkerProd`)を全て繋ぐ。
- `infra/cdk/src/lib/route-registry.ts` — `:75` のコメントアウト解除、dev エントリ復活。
- `infra/cdk/src/lib/route-registry.test.ts` / `route-registry-drift.test.ts` — dev assertion を `pr-review` 1 件に戻す。
- `infra/cdk/src/lib/queue-stack.ts` (basaba hand-off) — (a) `[PHASE 7.7 TEMP]` 空配列ガード撤去 + dev 復帰時に `pr-review-runner-dev` ARN policy が生成されるテスト追加、(b) **`CodebuildFailureNotifier` NodejsFunction を追加**(`lambda/codebuild-failure-notifier/src/handler.ts` を bundle、ARM_64、timeout 10s、memory 128 MB、env `FAILURE_TOPIC_ARN: this.failureTopic.topicArn`)、(c) **EventBridge ルール** を追加(`source: ['aws.codebuild']`、`detailType: ['CodeBuild Build State Change']`、`detail.project-name: ['pr-review-runner-{env}']`(Phase 2 で配列拡張)、`detail.build-status: ['FAILED','STOPPED','TIMED_OUT']`、target `LambdaFunction(notifierFunction)`)、(d) Lambda 実行ロールに `codebuild:BatchGetBuilds` on 該当 Project ARN を付与、(e) `this.failureTopic.grantPublish(notifierFunction)` で SNS publish 権限を grant(同 stack 内 ref なので cross-stack 不要)。
- `infra/cdk/src/lib/shared/ssm-paths.ts` — `prReviewPatPath(env)` と `prReviewAnthropicKeyPath(env)` の純関数ヘルパを追加(SSM パス命名規約は `/event-router/{env}/workers/pr-review/azure-devops-pat` と `/event-router/{env}/workers/pr-review/anthropic-api-key`)。
- `docs/e2e-dev-checklist.md` — シナリオ B/C/D/H の CodeBuild 起動観測ステップを「dev 復帰後に再有効化」と注記更新(更新内容は本 spec の出力に含む、ファイル本体への変更は最小)。

### Dependency Direction

```
shared/src/ (types only)
        ↓ (type import)
workers/pr-review/src/env-validator.ts
        ↓
workers/pr-review/src/index.ts (orchestrator)
        ↓ uses
workers/pr-review/src/{adapter,pure}.ts
        ↓ adapters call
external (Azure DevOps, Anthropic, SSM, stdout)
```

- 純粋モジュール(`diff-builder`、`noise-filter`、`truncation`、`prompt-builder`、`comment-marker`、`env-validator`)は I/O や AWS/HTTP に依存しない。
- adapter モジュール(`azure-devops-client`、`claude-reviewer`、`secret-loader`、`pr-thread-poster`)は外部に出る唯一の経路。
- `index.ts` のみが純粋モジュールと adapter を組み立てる。
- worker package から `lambda/*` / `infra/cdk/*` への import は **禁止**(構造境界)。
- CDK stack(`pr-review-worker-stack.ts`)は worker package のソース構造を知らない(buildspec 経由でのみ参照)。

---

## System Flows

### 正常系シーケンス

```mermaid
sequenceDiagram
    participant Disp as Dispatcher Lambda
    participant CB as CodeBuild Job
    participant Orc as Orchestrator
    participant SSM as SSM SecureString
    participant Azure as Azure DevOps API
    participant Claude as Anthropic API
    participant Logs as CloudWatch Logs

    Disp->>CB: StartBuild with env override
    CB->>Orc: spawn node worker
    Orc->>Logs: log invocation_start with correlationId
    Orc->>Orc: env-validator zod parse
    Orc->>SSM: GetParameter PAT and Anthropic key
    SSM-->>Orc: decrypted plaintext in memory
    Orc->>Orc: deadline guard start 5min
    Orc->>Azure: prThreadPoster.findExistingThreadForCorrelation (GET threads preflight)
    alt marker detected
        Orc->>Logs: log duplicate_suppressed existingThreadId
        Orc->>CB: exit 0 (skip Claude / iterations / changes)
    end
    Orc->>Azure: GET pullRequests pr_id
    Orc->>Azure: GET iterations
    Orc->>Azure: GET iterations changes
    Orc->>Azure: GET items per file base and target
    Orc->>Orc: diff-builder unified diff via diff package
    Orc->>Orc: noise-filter and truncation
    Orc->>Orc: prompt-builder system plus user
    Orc->>Claude: messages create with cache_control
    Claude-->>Orc: review text plus usage
    Orc->>Orc: comment-marker wrap correlationId
    Orc->>Azure: prThreadPoster.post (internal preflight defense-in-depth + POST threads)
    Azure-->>Orc: threadId
    Orc->>Logs: log success threadId usage tokens
    Orc->>CB: exit 0
```

### 失敗系フロー

```mermaid
flowchart TD
    Start[CodeBuild start] --> EnvParse{env zod parse}
    EnvParse -->|missing field| LogInVal[log stage input-validation]
    LogInVal --> Exit1[exit 1]
    EnvParse -->|ok| SecretFetch{SSM GetParameter}
    SecretFetch -->|AccessDenied or NotFound| LogInVal
    SecretFetch -->|ok| Preflight{GET threads marker}
    Preflight -->|marker found| LogDup[log duplicate-suppressed]
    LogDup --> Exit0[exit 0]
    Preflight -->|5xx after retries| LogAzureTrans[log stage azure-api transient]
    Preflight -->|401 or 403| LogAzureAuth[log stage azure-api auth]
    LogAzureAuth --> Exit1
    LogAzureTrans --> Exit1
    Preflight -->|ok| AzurePR{GET PR meta}
    AzurePR -->|401 or 403| LogAzureAuth
    AzurePR -->|other 4xx| LogAzure4xx[log stage azure-api client]
    LogAzure4xx --> Exit1
    AzurePR -->|5xx exhausted| LogAzureTrans
    AzurePR -->|ok| ListIter{listIterations}
    ListIter -->|5xx exhausted| LogAzureTrans
    ListIter -->|ok| MatchIter{iterations find sourceRefCommit equals SOURCE_COMMIT}
    MatchIter -->|not found| LogIterMissing[log stage azure-api subStage iteration-not-found]
    LogIterMissing --> Exit1
    MatchIter -->|found| ListChanges{getIterationChanges}
    ListChanges -->|5xx exhausted| LogAzureTrans
    ListChanges -->|ok| PathFilter{NoiseFilter and file cap on changes}
    PathFilter --> GetItems{getItem for kept files only}
    GetItems -->|5xx exhausted| LogAzureTrans
    GetItems -->|ok| ClaudeCall{Claude messages create}
    ClaudeCall -->|permanent 4xx auth| LogClaudePerm[log stage claude-api permanent]
    ClaudeCall -->|timeout or 5xx exhausted| LogClaudeTimeout[log stage claude-api timeout]
    LogClaudePerm --> Exit1
    LogClaudeTimeout --> Exit1
    ClaudeCall -->|ok| Post{POST threads}
    Post -->|4xx| LogPost[log stage comment-post]
    Post -->|5xx exhausted| LogPost
    LogPost --> Exit1
    Post -->|ok| LogOk[log success threadId]
    LogOk --> Exit0
    Deadline{deadline 5min} -.->|abort signal| AzurePR
    Deadline -.->|abort signal| ClaudeCall
    Deadline -.->|abort signal| Post
    Deadline -->|elapsed| LogDeadline[log stage deadline-exceeded]
    LogDeadline --> Exit1
```

**Key decisions encoded in flow**:

- `env-validator` と `secret-loader` のいずれの欠落も `input-validation` 段階として記録(Req 7.2 の段階ラベル網羅)。
- 二重コメント防御の `preflight` 段階は marker 検知時 exit 0(Req 7.3、人間レビュアーから見て「重複コメントが現れない」を保証)。
- `deadline 5min` は worker 全体予算で、AbortSignal を全 adapter に伝播(`AzureDevOpsClient` / `ClaudeReviewer` / `PrThreadPoster` のすべて)。
- 認証エラー(401/403)は再試行せず即非ゼロ終了(Req 3.5)。`5xx` は SDK の指数バックオフに乗せて有限回再試行(Req 3.6 / 4.3)。Anthropic SDK が 429 / 408 / 409 / 5xx を自動再試行。

---

## Requirements Traceability

| Req | Summary | Components | Interfaces | Flows |
|---|---|---|---|---|
| 1.1 | PR created で 5 分以内コメント投稿 | Orchestrator, AzureDevOpsClient, ClaudeReviewer, PrThreadPoster | Worker Orchestrator | 正常系シーケンス |
| 1.2 | PR updated で SOURCE_COMMIT 対象コメント投稿 | 同上 | 同上 | 同上 |
| 1.3 | レビュー 4 観点 | PromptBuilder, ClaudeReviewer | PromptBuilder.buildMessages | — |
| 1.4 | 1 起動 1 コメント | CommentMarker, PrThreadPoster | PrThreadPoster.post | 正常系シーケンス preflight |
| 1.5 | 5 分制約(worker 内 `DeadlineGuard` の絶対 deadline 5 分が本質的強制 + worker-start checkpoint の二重防御 + CodeBuild Project timeout 6 分は graceful cleanup 余裕の三層構成) | DeadlineGuard (CODEBUILD_START_TIME 基準 absolute deadline 5min), EnvValidator (CODEBUILD_START_TIME 必須化), ClaudeReviewer (timeout=150s), PrReviewWorkerStack (Project timeout 6min for graceful), Orchestrator (checkpoint worker-start 60s) | DeadlineGuard.signal, EnvValidator.parse, Orchestrator.bootstrap | 失敗系 deadline 経路 |
| 1.6 | コメント本文に秘密値混入禁止 | Logger, CommentFormatter, CommentMarker | Logger.redactKeys | — |
| 2.1 | 必須環境変数読取 | EnvValidator | EnvValidator.parse | 失敗系 env parse |
| 2.2 | 欠落時非ゼロ終了 | EnvValidator, Orchestrator | EnvValidator.parse | 失敗系 env parse |
| 2.3 | MERGE_COMMIT 任意利用 | EnvValidator, AzureDevOpsClient | EnvValidator output type | — |
| 2.4 | 入力源は CodeBuild env のみ | Orchestrator(設計制約) | — | アーキテクチャ図 |
| 2.5 | dedup 再実装禁止 | Orchestrator(設計制約) | — | アーキテクチャ図 |
| 2.6 | 基盤内部資源参照禁止 | Orchestrator(IAM 制約) | PrReviewWorkerStack IAM | — |
| 3.1 | PR メタ取得 | AzureDevOpsClient | AzureDevOpsClient.getPullRequest | 正常系 |
| 3.2 | diff 取得(SOURCE_COMMIT 対応 iteration を選択して base/target 解決) | Orchestrator(iteration find), AzureDevOpsClient, DiffBuilder | AzureDevOpsClient.{listIterations,getIterationChanges,getItem}, Iteration 型, DiffBuilder.build | 正常系 + iteration-not-found 経路 |
| 3.3 | コメント投稿 | PrThreadPoster | PrThreadPoster.post | 正常系 |
| 3.4 | 状態変更 API 禁止 | AzureDevOpsClient(設計制約) | AzureDevOpsClient 表面に該当メソッド非実装 | — |
| 3.5 | 401/403 非再試行 | AzureDevOpsClient | AzureDevOpsClient.fetchWithRetry | 失敗系 azure-api auth |
| 3.6 | 5xx 有限再試行 | AzureDevOpsClient | AzureDevOpsClient.fetchWithRetry | 失敗系 azure-api transient |
| 3.7 | その他 4xx 非再試行 | AzureDevOpsClient | AzureDevOpsClient.fetchWithRetry | 失敗系 azure-api client |
| 4.1 | Claude 4 観点生成 | ClaudeReviewer, PromptBuilder | ClaudeReviewer.review | 正常系 |
| 4.2 | diff 上限切詰 | NoiseFilter, Truncation | Truncation.apply | 正常系 |
| 4.3 | Claude 再試行可能エラー | ClaudeReviewer(SDK maxRetries=2) | ClaudeReviewer.review | 失敗系 |
| 4.4 | Claude 恒久エラー非再試行 | ClaudeReviewer(SDK 標準) | ClaudeReviewer.review | 失敗系 claude permanent |
| 4.5 | usage 記録 | ClaudeReviewer, Logger | ClaudeReviewer.review return | — |
| 4.6 | Claude キー SSM 取得 | SecretLoader | SecretLoader.loadAnthropicKey | 正常系 |
| 5.1 | PAT を SSM SecureString | SecretLoader | SecretLoader.loadAzurePat | — |
| 5.2 | Claude キー SSM SecureString | SecretLoader | 同上 | — |
| 5.3 | 秘密値ログ漏洩防止 | Logger(redactKeys allowlist) | Logger.info / error | — |
| 5.4 | IAM 最小権限 | PrReviewWorkerStack | CDK Policy | — |
| 5.5 | PAT スコープ最小化(運用ドキュメント) | docs/pr-review-runbook.md | — | — |
| 5.6 | SSM 値変更で再デプロイ不要 | SecretLoader(実行時取得) | SecretLoader.* | — |
| 6.1 | CodeBuild Project 命名 | PrReviewWorkerStack | CDK Project Construct | — |
| 6.2 | buildspecOverride 拒絶 | PrReviewWorkerStack, Buildspec(CDK 固定埋込) + Dispatcher(型ガード済) | — | — |
| 6.3 | ディレクトリ配置 | File Structure Plan | — | — |
| 6.4 | worker 単独再デプロイ | PrReviewWorkerStack(独立 stack) | — | — |
| 6.5 | route 整合維持 | route-registry.ts dev エントリ復帰 | — | Migration Strategy |
| 6.6 | CodeBuild timeout 整合 | PrReviewWorkerStack | CDK Project.timeout | — |
| 7.1 | 回復不能失敗で非ゼロ終了 | Orchestrator | top-level try/catch | 失敗系 |
| 7.2 | 失敗段階の構造化ログ + 基盤 SNS 通知経路接続 | Logger (worker side), CodebuildFailureNotifier (basaba hand-off: EventBridge rule → Lambda enrich → SNS FailureTopic), queue-stack.ts (hand-off additions) | Logger.error stage field, EventBridge rule, enrichBuildEnvVars, derivePublisherSource | 失敗系 |
| 7.3 | 二重コメント防御 | CommentMarker, PrThreadPoster | PrThreadPoster.post (preflight) | 正常系 preflight |
| 7.4 | 独自 dedup ストア禁止 | PrReviewWorkerStack(IAM 制約) | — | — |
| 7.5 | 1 起動内有限再試行 | AzureDevOpsClient, ClaudeReviewer | fetchWithRetry / SDK maxRetries | — |
| 8.1 | worker process logs 構造化 + buildspec phase JSON 境界 | Logger (worker process scope), buildspec phase echo (install/build/worker boundary) | Logger.*, buildspec yaml | — |
| 8.2 | 起動直後コンテキストログ | Orchestrator, Logger | Logger.info("invocation_start") | 正常系 |
| 8.3 | ステージ計測ログ | Logger | Logger.stage(name, duration_ms) | 正常系 |
| 8.4 | HTTP ステータス・再試行回数ログ | AzureDevOpsClient, ClaudeReviewer, Logger | Logger | — |
| 8.5 | threadId / usage 記録 + 生データ非記録 | PrThreadPoster, ClaudeReviewer, Logger | — | — |
| 8.6 | 共有 DDB 非依存 | Orchestrator(IAM 制約) | — | — |
| 9.1 | 単体テスト + モック | 各 *.test.ts | — | — |
| 9.2 | dev ドライラン手順 | docs/pr-review-runbook.md | — | — |
| 9.3 | CI ゲート | 既存 CI 継承 | — | — |
| 9.4 | 縮約テスト | Truncation, CommentFormatter | Truncation, prompt assert | — |
| 9.5 | テストで実値非要求 | secret-loader.test.ts, claude-reviewer.test.ts | — | — |

---

## Components and Interfaces

### Worker Runtime Layer

| Component | Domain | Intent | Req Coverage | Key Dependencies (P0/P1) | Contracts |
|---|---|---|---|---|---|
| Orchestrator (`index.ts`) | Worker | 全モジュール組立 + 終了コード制御 | 1.1, 1.2, 2.x, 7.1, 8.2 | EnvValidator (P0), SecretLoader (P0), AzureDevOpsClient (P0), ClaudeReviewer (P0), PrThreadPoster (P0), Logger (P0), DeadlineGuard (P0) | Batch |
| EnvValidator | Worker pure | `process.env` を `PullRequestEnvVars` 型に zod parse | 2.1, 2.2, 2.3 | shared/src/env-var-contract.ts (P0, type-only) | Service |
| SecretLoader | Worker adapter | SSM SecureString から PAT と Anthropic キー取得 | 4.6, 5.1, 5.2, 5.6 | @aws-sdk/client-ssm (P0), DeadlineGuard (P1) | Service |
| Logger | Worker pure | JSON 1 行構造化ログ + correlationId + redaction | 1.6, 5.3, 7.2, 8.1-8.5 | なし | Service |
| DeadlineGuard | Worker pure | AbortController 5 分予算 + 残予算チェックポイント | 1.5 | なし | Service |
| AzureDevOpsClient | Worker adapter | fetch ベースで PR/iterations/changes/items/threads アクセス | 3.1-3.7, 7.5, 8.4 | undici.fetch (P0), Logger (P1), DeadlineGuard (P1) | Service |
| DiffBuilder | Worker pure | iteration changes + 各ファイル base/target → unified diff | 3.2 | `diff` package (P0), AzureDevOpsClient 出力型 (P0) | Service |
| NoiseFilter | Worker pure | ノイズパス除外(lockfile / binary / generated 等) | 4.2 | なし | Service |
| Truncation | Worker pure | ファイル単位行数上限 + 全体バイト上限 + `[truncated]` marker | 4.2, 9.4 | なし | Service |
| PromptBuilder | Worker pure | system + user メッセージ組立(4 観点 + cache_control) | 1.3, 4.1 | なし | Service |
| ClaudeReviewer | Worker adapter | `@anthropic-ai/sdk` ラッパ、retry/timeout/usage 統合 | 1.5, 4.1, 4.3-4.5 | @anthropic-ai/sdk (P0), Logger (P1), DeadlineGuard (P1) | Service |
| CommentMarker | Worker pure | `<!-- pr-review-worker:correlation-id=... -->` emit / detect | 1.4, 7.3 | なし | Service |
| PrThreadPoster | Worker adapter | preflight GET threads + 重複時 skip + POST threads | 1.4, 3.3, 7.3 | AzureDevOpsClient (P0), CommentMarker (P0), Logger (P1), DeadlineGuard (P1) | Service |

### Infrastructure Layer

| Component | Domain | Intent | Req Coverage | Key Dependencies (P0/P1) | Contracts |
|---|---|---|---|---|---|
| PrReviewWorkerStack | CDK | CodeBuild Project + IAM + KMS CMK + SecureString path 参照のみ(通知配線は持たない) | 5.4, 6.1, 6.2, 6.4, 6.5, 6.6, 7.4 | aws-cdk-lib (P0), shared/ssm-paths.ts (P0) | API (CFN) |
| `buildspecs/pr-review.yml` | Buildspec | Node 24 起動 + pnpm fetch + worker 実行 | 6.2, 6.3, 8.1 | — | Batch |
| Route Registry dev エントリ復帰 | CDK | logical→physical 写像復帰 | 6.5 | — | — |
| CodebuildFailureNotifier (basaba hand-off) | Lambda + CDK | EventBridge CodeBuild state change 受信 → BatchGetBuilds → CORRELATION_ID enrich → SNS publish | 7.2, 8.1, 8.2 | @aws-sdk/client-codebuild (P0), @aws-sdk/client-sns (P0), basaba queue-stack failureTopic (P0) | Service, Event |
| QueueStack hand-off additions (basaba) | CDK | CodebuildFailureNotifier construct + EventBridge rule + grantPublish 配線 | 7.2 | aws-cdk-lib (P0), lambda/codebuild-failure-notifier (P0) | API (CFN), Event |

### Worker Runtime — 詳細

#### Orchestrator (`workers/pr-review/src/index.ts`)

**Responsibilities & Constraints**

- 各モジュールを 1 度だけ組み立てる単一ファクトリ。
- 最上位 `try/catch` で全例外を `Logger.error` 経由でログし、`process.exit(1)` を呼ぶ。
- 成功時は `process.exit(0)`。
- worker 内で例外を握りつぶさない(adapter 内の retry を超えて leak した例外は致命とみなす)。
- **起動直後の deadline 検査**: env パース完了後、SSM secret 取得より前に `deadlineGuard.checkpoint('worker-start', 60_000)` を呼び、`CODEBUILD_START_TIME` 起点で残予算が 60 秒未満ならその時点で `stage: 'deadline-exceeded'` として非ゼロ終了する(install / build が cold start で 4 分以上消費したケースで、後段の Azure / Claude 呼出を始める前に止める防御線)。worker 内 `DeadlineGuard` の絶対 deadline 5 分 + CodeBuild Project timeout 6 分(graceful cleanup 1 分余裕)で、Req 1.5 を満たせない時間配分での外部 API 呼出を構造的に防ぐ。

**Dependencies**

- Inbound: CodeBuild プロセス起動 (`node dist/index.js` から呼ばれる) — purpose: entrypoint (P0)
- Outbound: 全モジュール — purpose: orchestration (P0)
- External: stdout (CloudWatch Logs に渡る) (P0)

**Contracts**: Batch

##### Batch / Job Contract

- **Trigger**: CodeBuild build start。環境変数は Dispatcher が `environmentVariablesOverride` で注入(`PullRequestEnvVars`)。
- **Input / validation**: `EnvValidator.parse(process.env)` → 失敗時 `input-validation` stage で exit(1)。
- **Output / destination**: Azure DevOps PR thread comment(成功時)+ CloudWatch Logs(全実行ログ)。
- **Idempotency & recovery**: 上流 3 層 idempotency(Router 6h、Dispatcher 14d、CodeBuild idempotencyToken 5min)に依拠。worker 内では `PrThreadPoster.post` の preflight `GET threads` + marker 検知で defense-in-depth。

#### EnvValidator (`env-validator.ts`)

**Responsibilities & Constraints**

- `process.env` を zod schema で parse し、必須フィールド欠落時に detailed なエラー(欠落フィールド名)を投げる。
- `MERGE_COMMIT` は optional(`PullRequestEnvVars.mergeCommit?: string`)。
- **`CODEBUILD_START_TIME` を必須環境変数として読み取り**、`number`(Unix millisecond epoch)に正規化する。CodeBuild の組み込み env なので Dispatcher の `environmentVariablesOverride` には含まれず、CodeBuild runtime が自動注入する。欠落 / 不正値時は `input-validation` stage で非ゼロ終了する(Phase 1 で「CodeBuild 起動から 5 分」の Req 1.5 を満たすため、この env が起点として絶対に必要)。
- 返り値は型 `ValidatedWorkerInput`(`PullRequestEnvVars` を継承)。

**Contracts**: Service

##### Service Interface

```typescript
export type ValidatedWorkerInput = {
  readonly eventType: 'git.pullrequest.created' | 'git.pullrequest.updated';
  readonly azureOrg: string;
  readonly azureProject: string;
  readonly correlationId: string;
  readonly repositoryId: string;
  readonly pullRequestId: number; // parsed from string
  readonly sourceCommit: string;
  readonly mergeCommit?: string;
  readonly codebuildStartTimeMs: number; // CODEBUILD_START_TIME (Unix ms epoch), built-in
};

export class EnvValidationError extends Error {
  readonly missingFields: readonly string[];
  readonly invalidFields: readonly { name: string; reason: string }[];
}

export function parseWorkerEnv(env: NodeJS.ProcessEnv): ValidatedWorkerInput;
```

- Preconditions: なし(任意の env を受け取る)
- Postconditions: 戻り値の各フィールドは non-empty、`pullRequestId` は正の整数
- Invariants: 入力 env オブジェクトを変更しない

#### Logger (`logger.ts`)

**Responsibilities & Constraints**

- **スコープ**: worker process(`node workers/pr-review/dist/index.js`)が出力する全 stdout ログ行を対象とする。buildspec の `install` / `build` phase が出力する `corepack` / `pnpm install` / `tsc -b` の生 stdout は対象外(これらは buildspec の `echo` で phase 境界の JSON 1 行のみ構造化観測点を提供する設計、Req 8.1 整合)。
- JSON 1 行 / 1 ログ。すべての行に `correlationId` を含める。
- `redactKeys` allowlist(`['azure_devops_pat', 'anthropic_api_key', 'authorization']` の値を `***REDACTED***` に置換)。
- ステージ計測のために `stage(name, durationMs, extra?)` ヘルパを提供。
- `console.*` は使わず `process.stdout.write(JSON.stringify(...) + '\n')` を直接呼ぶ(Lambda Powertools 非依存)。

**Contracts**: Service

##### Service Interface

```typescript
export type LogLevel = 'info' | 'warn' | 'error';
export type LogFields = Record<string, string | number | boolean | null | undefined>;

export interface Logger {
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  stage(name: string, durationMs: number, extra?: LogFields): void;
}

export function createLogger(opts: {
  correlationId: string;
  traceId?: string;
  baseFields?: LogFields;
}): Logger;
```

- Postconditions: 出力 JSON は常に `{ level, message, correlationId, timestamp, ...fields }` を含み、`fields` 内の redact 対象キーは `***REDACTED***` に置換される。

#### DeadlineGuard (`deadline.ts`)

**Responsibilities & Constraints**

- **CodeBuild 起動時刻**(`CODEBUILD_START_TIME` 環境変数、Unix millisecond epoch、AWS CodeBuild 組み込み)を起点に absolute deadline epoch を保持し、`signal: AbortSignal` を公開する。worker process 起動時刻ではない(buildspec の install / build phase で消費される時間も同じ 5 分予算に含めるため)。
- `deadlineEpochMs = parseInt(CODEBUILD_START_TIME, 10) + 300000`(Req 1.5: CodeBuild 起動から 5 分)。
- `remainingMs()` は `Math.max(0, deadlineEpochMs - Date.now())`。
- `checkpoint(stageName, minRequiredMs)` で残予算が `minRequiredMs` 未満なら `DeadlineExceededError` を即時 throw(後段呼び出し前に止める)。
- Anthropic SDK / Azure fetch / SSM client は同じ `signal` を受け取り、`deadlineEpochMs` 経過で自動 abort。
- buildspec の install + build phase(`pnpm install --frozen-lockfile` + `tsc -b`)は worker process 起動より前に消費されるため、Phase 1 のリリース基準は「CodeBuild 起動からの所要時間内訳: install + build ≤ 1.5 分、worker 起動 ≤ 0.5 分、Azure fetch + Claude + comment post ≤ 3 分」を目標とする(Migration Strategy で実測検証)。

**Contracts**: Service

##### Service Interface

```typescript
export class DeadlineExceededError extends Error {
  readonly stage: string;
  readonly remainingMs: number;
}

export interface DeadlineGuard {
  readonly signal: AbortSignal;
  readonly deadlineEpochMs: number;
  remainingMs(): number;
  checkpoint(stage: string, minRequiredMs?: number): void;
}

export function createDeadlineGuard(args: { deadlineEpochMs: number }): DeadlineGuard;
```

- Preconditions: `deadlineEpochMs > Date.now()`(過去の値が渡された場合は `DeadlineExceededError` を即 throw)
- Postconditions: `signal.aborted` は `Date.now() >= deadlineEpochMs` で `true`、`checkpoint` は残予算不足で throw

#### SecretLoader (`secret-loader.ts`)

**Responsibilities & Constraints**

- `@aws-sdk/client-ssm` の `GetParameterCommand` を `WithDecryption: true` で呼ぶ。SSM パラメータは `SecureString` 型であることを前提とする(`String` 型のフォールバックを実装しない、後述の運用契約参照)。
- 取得した値は関数戻り値経由でのみ受け渡し、`process.env` に書き戻さない(blast radius 縮小)。
- ロガーには SSM パラメータ名のみ記録(値は記録しない)。
- 期待 SSM パス: `/event-router/{env}/workers/pr-review/azure-devops-pat`、`/event-router/{env}/workers/pr-review/anthropic-api-key`。CDK ではパス名のみを `StringParameter.fromSecureStringParameterAttributes()` 経由で IAM 参照し、値本体は運用者が AWS CLI(`aws ssm put-parameter --type SecureString --key-id alias/event-router-{env}-pr-review-worker`)で投入する(`docs/operations.md` Step 2 と同じパターン)。

**Contracts**: Service

##### Service Interface

```typescript
export interface Secrets {
  readonly azureDevOpsPat: string;
  readonly anthropicApiKey: string;
}

export interface SecretLoader {
  load(): Promise<Secrets>;
}

export function createSecretLoader(opts: {
  ssmClient: SSMClient;
  patParameterName: string;
  anthropicKeyParameterName: string;
  signal: AbortSignal;
  logger: Logger;
}): SecretLoader;
```

- Preconditions: IAM role に該当パラメータの `ssm:GetParameter` と KMS CMK の `kms:Decrypt` 権限あり
- Postconditions: 戻り値の文字列は non-empty、`Secrets` オブジェクトは frozen
- Errors:
  - `AccessDenied` / `ParameterNotFound` → ログに stage=`input-validation` で記録、再 throw

**Implementation Notes**

- Integration: SSM パス名は CDK と一致(`infra/cdk/src/lib/shared/ssm-paths.ts:prReviewPatPath()` / `prReviewAnthropicKeyPath()`)。
- Validation: 取得値が空文字 / 空白のみの場合、`SecretNotConfiguredError` を投げる(本番運用での「パラメータ作ったが値が空」事故を検知)。
- Risks: SSM 値変更直後に CodeBuild が起動した場合、Dispatcher Lambda 側 SSM cache(300s)とは別系統なので即時反映される(Req 5.6 を満たす)。

#### AzureDevOpsClient (`azure-devops-client.ts`)

**Responsibilities & Constraints**

- Node 24 ネイティブ `fetch`(`undici` 同梱)で 4 種の Azure DevOps REST 呼出を提供:
  - `getPullRequest(orgProjectRepoPrId)`
  - `listIterations(orgProjectRepoPrId)` — 戻り値 `Iteration[]` は `id`(number)、`sourceRefCommit: GitCommitRef`、`targetRefCommit: GitCommitRef`、`commonRefCommit?: GitCommitRef` を公開する。`GitCommitRef = { commitId: string; url?: string }` の Azure REST 仕様型(`learn.microsoft.com/.../pull-request-iterations/list?view=azure-devops-rest-7.1` 準拠)。Orchestrator は `iterations.find(it => it.sourceRefCommit.commitId === SOURCE_COMMIT)` で **基盤の env var で渡された `SOURCE_COMMIT` に対応する iteration を一意に選択** する(後続 push 起因で Service Hook が古い `SOURCE_COMMIT` で再送されるケースでも、新規 iteration の最新 diff を誤って参照することを防ぐ)
  - `getIterationChanges(orgProjectRepoPrId, iterationId, options)` — 内部で `$top` / `$skip` ベースの **pagination loop** を実行。Azure REST 仕様(`learn.microsoft.com/.../pull-request-iteration-changes/get?view=azure-devops-rest-7.1`)では、レスポンスに `nextSkip` / `nextTop` が含まれる場合に追加 page が存在する。返り値は **全 page を平坦化した** `{ changeEntries: IterationChange[], pagesFetched: number, apiPageLimitReached: boolean, totalApproxCount: number }` 形。最大 page 数は `MAX_CHANGES_PAGES = 3`(`$top=2000` × 3 = 6000 件上限)を Phase 1 デフォルト定数として client 内に固定し、超過時は `apiPageLimitReached: true` を立てて loop を終了。これは Phase 1 で観測される実 PR の changes 件数を踏まえて再評価する(Open Question として残す)。Azure rate limit(200 TSTU / 5 min)と 5 分 deadline を考慮した安全側設定。
  - `getItem(orgProjectRepoPath, commit)`
  - `listThreads(orgProjectRepoPrId)`
  - `postThread(orgProjectRepoPrId, body)`
- すべて `api-version=7.1` 固定。
- Basic 認証ヘッダ: `Authorization: Basic ${base64(":" + PAT)}`。
- リトライ方針:
  - 401 / 403 / 422 / その他 4xx(400 含む) → 即 throw(`AzureAuthError` / `AzureClientError`)
  - 429 → `Retry-After` ヘッダ(秒)を尊重して待機、最大 3 回まで
  - 5xx / ネットワーク失敗 → 指数バックオフ(初期 500ms、最大 4 秒)、最大 4 回まで
- `signal` を fetch options に伝播(DeadlineGuard で abort)。
- レスポンスは zod schema で parse(`azure-devops-types.ts`)。

**Dependencies**

- Inbound: Orchestrator (P0)
- Outbound: undici.fetch (P0)
- External: Azure DevOps REST API (P0, Crucial)

**Contracts**: Service, API

##### Service Interface

```typescript
export type PullRequestKey = {
  readonly organization: string;
  readonly project: string;
  readonly repositoryId: string;
  readonly pullRequestId: number;
};

export type GitCommitRef = {
  readonly commitId: string; // commit SHA
  readonly url?: string;
};

export type Iteration = {
  readonly id: number;
  readonly sourceRefCommit: GitCommitRef; // この iteration が代表する PR source 側 commit ref (Azure REST 7.1 GitCommitRef shape)
  readonly targetRefCommit: GitCommitRef; // base 側 (target branch HEAD at iteration creation)
  readonly commonRefCommit?: GitCommitRef;
  readonly createdDate: string;
  readonly hasMoreCommits?: boolean;
};

export type IterationChangesResult = {
  readonly changeEntries: IterationChange[];
  readonly pagesFetched: number;
  readonly apiPageLimitReached: boolean; // true ⇔ MAX_CHANGES_PAGES に到達して loop 打切
  readonly totalEntriesFetched: number;
};

export interface AzureDevOpsClient {
  getPullRequest(key: PullRequestKey): Promise<PullRequestSummary>;
  listIterations(key: PullRequestKey): Promise<Iteration[]>;
  getIterationChanges(key: PullRequestKey, iterationId: number): Promise<IterationChangesResult>; // 内部で pagination loop
  getItem(args: { organization: string; project: string; repositoryId: string; path: string; commit: string }): Promise<ItemContent | null>;
  listThreads(key: PullRequestKey): Promise<Thread[]>;
  postThread(key: PullRequestKey, body: CreateThreadRequest): Promise<Thread>;
}

export class AzureAuthError extends Error { readonly status: 401 | 403; }
export class AzureClientError extends Error {
  readonly status: number;
  readonly category: 'rate-limit' | 'client' | 'transient' | 'iteration-not-found';
  readonly retries: number;
}
```

- Preconditions: PAT が有効、organization / project / repositoryId / pullRequestId が PR で実在
- Postconditions: 戻り値は zod parse 済の型安全な構造
- Invariants: クライアントは状態を持たない(各メソッドは idempotent な GET / 単発 POST)

##### API Contract

| Method | Endpoint(`/_apis/git/repositories/{repositoryId}/pullRequests/{pullRequestId}/...`) | Request | Response | Errors (retry policy) |
|---|---|---|---|---|
| GET | `?api-version=7.1` | none | PullRequest | 401/403 throw, 429 retry-after, 5xx exp backoff |
| GET | `/iterations?api-version=7.1` | none | { value: Iteration[] } | 同上 |
| GET | `/iterations/{n}/changes?api-version=7.1&$top=2000&$skip={skip}` | none | `{ changeEntries: IterationChange[], nextSkip?: number, nextTop?: number }` (Client は `nextSkip` 返却が続く限り loop し、`MAX_CHANGES_PAGES = 3` で打切。打切時は `apiPageLimitReached: true` を上位に返す) | 同上 |
| GET | `/items?path={path}&versionDescriptor.version={commit}&versionDescriptor.versionType=commit&includeContent=true&api-version=7.1`(repositoryId スコープ) | none | ItemContent or 404 | 401/403 throw, 404 null return, 5xx exp backoff |
| GET | `/threads?api-version=7.1` | none | { value: Thread[] } | 同上 |
| POST | `/threads?api-version=7.1` | `{ comments: [{ parentCommentId: 0, content: string, commentType: 1 }], status: 1 }` | Thread | 400 throw, 401/403 throw, 5xx exp backoff |

**Implementation Notes**

- Integration: PAT は constructor で受け取り、内部スコープで完結(`process.env` に書かない)。
- Validation: すべてのレスポンスを zod parse(`azure-devops-types.ts`)。型シャープ化のため `any` 禁止。
- Risks: `getItem` が 404 を返した場合、ファイル削除を意味するため `null` 返却で扱う(`DiffBuilder` 側で `/dev/null` 相当として扱う)。

#### DiffBuilder (`diff-builder.ts`)

**Responsibilities & Constraints**

- 入力: `IterationChange[]`(変更ファイル列挙)+ 変更単位の base/target `ItemContent | null` 解決関数ペア。
- 出力: ファイル別 unified diff 文字列の配列。
- `diff` パッケージの `createPatch(filename, oldStr, newStr)` を使用。
- **rename ハンドリング**: Azure DevOps の `IterationChange` は `changeType` が `'rename'` の場合に **`originalPath`(変更前)と `path`(変更後)を別フィールドで持つ**。base 側は `originalPath`、target 側は `path` に対して `getItem` を呼ぶ必要があるため、resolve 関数の入力を `path` 文字列ではなく `IterationChange` 全体にする(`resolveBase(change) → originalPath で getItem`、`resolveTarget(change) → path で getItem`)。これにより resolve 関数側で path 分岐の責務が閉じる。
- 出力 `FileDiff` は rename の場合 `path`(変更後)と `originalPath`(変更前)の両方を保持し、Prompt Builder が renamed from 表記をレビューコメントに反映できるようにする。
- バイナリ判定(`itemContent.encoding === 'base64'` または ファイル拡張子マッチ)はファイル単位で diff 省略(`[binary file changed]` placeholder)。

**Contracts**: Service

##### Service Interface

```typescript
export type FileDiff = {
  readonly path: string; // 変更後パス (add/edit/delete/rename 共通の主キー)
  readonly originalPath?: string; // rename の場合のみ設定、base 側 getItem に使用したパス
  readonly changeType: 'add' | 'edit' | 'delete' | 'rename';
  readonly unifiedDiff: string; // empty if binary
  readonly binary: boolean;
};

export type ResolveItemContent = (change: IterationChange) => Promise<ItemContent | null>;

export function buildFileDiffs(args: {
  changes: IterationChange[];
  resolveBase: ResolveItemContent; // rename では change.originalPath を、それ以外では change.path を解決
  resolveTarget: ResolveItemContent; // 常に change.path を解決
}): Promise<FileDiff[]>;
```

- Preconditions: `IterationChange.changeType === 'rename'` のとき `change.originalPath` が必ず設定されていること(Azure DevOps API の保証)
- Postconditions: 戻り値の `FileDiff` 配列順序は入力 `changes` 配列順序を保持
- Invariants: rename 以外では `FileDiff.originalPath` は `undefined`

#### NoiseFilter (`noise-filter.ts`)

**Responsibilities & Constraints**

- 除外パスパターン(glob ライト):`**/*.lock`、`**/pnpm-lock.yaml`、`**/package-lock.json`、`**/yarn.lock`、`**/*.min.*`、`**/node_modules/**`、`**/dist/**`、`**/build/**`、`**/*.snap`、`**/__snapshots__/**`、`**/*.png`、`**/*.jpg`、`**/*.pdf`、`**/*.svg` 等。
- Phase 1 ではパターン固定(設定外出ししない)。Phase 1 運用ログから精緻化を予定。
- **`IterationChange[]` の段階**(getItem 呼出前)で path に対して適用する。`getItem` で取得した `ItemContent` の中身に対しては適用しない(API 呼出を節約するため)。

**Contracts**: Service

##### Service Interface

```typescript
export type IterationChangeFiltered = {
  readonly kept: IterationChange[];
  readonly dropped: { path: string; reason: 'noise' | 'binary' | 'over-file-cap' }[];
};

// IterationChange を入力に取り、getItem 呼出前に適用される
export function filterIterationChanges(
  changes: IterationChange[],
  opts?: { fileCap?: number /* default 40 */ }
): IterationChangeFiltered;
```

#### Truncation (`truncation.ts`)

**Responsibilities & Constraints**

- `NoiseFilter` と `IterationChange[]` 段階のファイル数 cap で通過した残りファイル群に対して、`getItem` 後の `unifiedDiff` 文字列レベルで切詰を適用する。
- ファイル単位: 500 行を超える `unifiedDiff` は冒頭 250 行 + `[... truncated N lines ...]` + 末尾 250 行に切詰。
- 全体: prompt 全体のバイト数が 256KB を超える場合、サイズ順(大きい順)に追加 `unifiedDiff` を `[file truncated for global cap]` placeholder に置換。
- 切詰が発生したファイルパスとファイル単位カウント + `NoiseFilter` 段階で除外されたパス + ファイル数 cap で skip されたパス + **Azure API の changes pagination 上限到達フラグ** をすべて `TruncationReport` に統合して返り値に含め、ログとコメント本文に記録(Req 4.2 / Codex 11 巡目 Critical Issue 2)。

**Contracts**: Service

##### Service Interface

```typescript
export type TruncationReport = {
  readonly truncatedFiles: { path: string; originalLines: number; keptLines: number }[];
  readonly globallyDroppedFiles: string[];
  readonly noiseFilteredPaths: { path: string; reason: 'noise' | 'binary' }[]; // NoiseFilter で除外された分
  readonly overFileCapPaths: string[]; // ファイル数 cap で skip された分
  readonly apiPageLimitReached: boolean; // Azure getIterationChanges が MAX_CHANGES_PAGES で打切られた場合 true
  readonly pagesFetched: number;          // pagination 経由で実際に取得した page 数
  readonly totalEntriesFetched: number;   // 全 page 合計の change entries 件数
  readonly totalBytes: number;
};

export function applyTruncation(args: {
  diffs: FileDiff[];
  noiseFilterDropped: { path: string; reason: 'noise' | 'binary' | 'over-file-cap' }[];
  changesResult: { pagesFetched: number; apiPageLimitReached: boolean; totalEntriesFetched: number }; // AzureDevOpsClient.getIterationChanges 戻り値由来
}): { diffs: FileDiff[]; report: TruncationReport };
```

#### PromptBuilder (`prompt-builder.ts`)

**Responsibilities & Constraints**

- **System message**: レビューア役割定義 + 4 観点(変更要約 / 潜在問題 / テスト評価 / 既存パターン整合性)の指示 + 出力フォーマット指示(Markdown、コメント本文として PR に直接掲載される前提)+ Phase 1 では Claude prompt caching の `cache_control: { type: 'ephemeral' }` を system 末尾に付与してコスト抑制。
- **User message**: PR title / description、ターゲット/ソースブランチ、変更ファイル一覧、各ファイル別 unified diff、Truncation report(`apiPageLimitReached === true` の場合は **「Azure API page 上限(N pages)で changes 取得を打切。実 PR の変更件数より少ない可能性あり」を明示文として** Claude プロンプトと PR コメント本文の両方に必ず含める)。
- 入力に PAT や API キーは含めない(SecretLoader からの値は到達しない設計)。

**Contracts**: Service

##### Service Interface

```typescript
export type ClaudeMessageBlock = { role: 'user'; content: Array<{ type: 'text'; text: string }> };
export type ClaudeSystemBlock = Array<{ type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }>;

export function buildPrompt(args: {
  pr: PullRequestSummary;
  diffs: FileDiff[];
  truncationReport: TruncationReport;
}): { system: ClaudeSystemBlock; messages: ClaudeMessageBlock[] };
```

#### ClaudeReviewer (`claude-reviewer.ts`)

**Responsibilities & Constraints**

- `@anthropic-ai/sdk` の `Anthropic` クライアントを `apiKey` constructor 引数で初期化(`process.env.ANTHROPIC_API_KEY` 経路は使わない)。
- モデル: `claude-sonnet-4-6`(Req 4.1 / 設計決定)。
- `maxRetries: 2`、`timeout: 150000`(2.5 分)。budget allocation の根拠: worker 全体予算 5 分のうち、preflight + Azure fetch(PR meta + iterations + changes + items)+ comment post に最大 2 分、Claude single-call に最大 2.5 分、buffer 30 秒を確保する。
- `DeadlineGuard.checkpoint('claude-start', 150000)` を Claude 呼出直前に置き、残予算 2.5 分未満なら即 `deadline-exceeded` で打ち切る(後段の Azure コメント投稿に時間を返す)。
- SDK の自動再試行(408 / 409 / 429 / 5xx)に依拠(Req 4.3)。
- 恒久エラー(401 / 403 / 400 invalid input)は SDK が即 throw、worker は再試行しない(Req 4.4)。
- 戻り値: レビュー本文(string)+ `usage`(`input_tokens`、`output_tokens`、`cache_read_input_tokens?`)。

**Contracts**: Service

##### Service Interface

```typescript
export class ClaudePermanentError extends Error { readonly status: number; readonly type: string; }
export class ClaudeTransientError extends Error { readonly attempts: number; }

export interface ClaudeReviewer {
  review(args: {
    system: ClaudeSystemBlock;
    messages: ClaudeMessageBlock[];
    signal: AbortSignal;
  }): Promise<{ text: string; usage: { inputTokens: number; outputTokens: number; cacheReadInputTokens?: number }; model: string }>;
}

export function createClaudeReviewer(opts: { apiKey: string; logger: Logger }): ClaudeReviewer;
```

#### CommentMarker (`comment-marker.ts`)

**Responsibilities & Constraints**

- マーカーフォーマット: `<!-- pr-review-worker:correlation-id=${correlationId} -->`(HTML コメントなので PR 画面に表示されない、機械検出のみ)。
- `wrap(body, correlationId)` で本文末尾にマーカー追加。
- `extractCorrelationIds(threadContent: string)` で本文中に含まれる marker をすべて抽出。

**Contracts**: Service

##### Service Interface

```typescript
export const MARKER_PREFIX = '<!-- pr-review-worker:correlation-id=';

export function wrapWithMarker(body: string, correlationId: string): string;
export function extractCorrelationIds(content: string): string[];
```

#### PrThreadPoster (`pr-thread-poster.ts`)

**Responsibilities & Constraints**

- **2 つの public メソッドで「preflight check」と「post」を分離する**(Codex 11 巡目 Critical Issue 3 で確定): `findExistingThreadForCorrelation` は **Claude 呼出前の早期 preflight** に使い、`post` は Claude 戻り後の最終投稿に使う。
- `findExistingThreadForCorrelation({ prKey, correlationId })` は `AzureDevOpsClient.listThreads(prKey)` を呼び、各 thread の `comments[0].content` に同一 `correlationId` の marker(`MARKER_PREFIX + correlationId + ' -->'`)が存在するか調べ、見つかれば該当 `Thread` を返す。見つからなければ `null`。Orchestrator がこのメソッドを Claude 呼出 / iteration / changes 取得より前に呼んで、duplicate-suppressed なら早期 `exit 0` する設計(無駄な Claude コスト / Azure API 呼出を回避)。
- `post({ prKey, reviewText, correlationId })` は **defense-in-depth として内部でも再度 preflight を実行**: 同じ `findExistingThreadForCorrelation` ロジックを呼び、preflight 後に他経路で marker が立った race condition を吸収。重複検知時は `{ posted: false, reason: 'duplicate-suppressed', existingThreadId }`、未検知時は `wrapWithMarker(reviewText, correlationId)` 後に `azureClient.postThread(prKey, { comments: [{ parentCommentId: 0, content, commentType: 1 }], status: 1 })` を呼ぶ。
- 共通の preflight ロジックは module-private な `checkExistingMarker(azureClient, prKey, correlationId): Promise<Thread | null>` ヘルパに切り出し、両 public メソッドから呼ぶ(DRY)。

**Contracts**: Service

##### Service Interface

```typescript
export type PostResult =
  | { posted: true; threadId: number }
  | { posted: false; reason: 'duplicate-suppressed'; existingThreadId: number };

export interface PrThreadPoster {
  /** Claude 呼出前の早期 preflight。重複時は existing Thread を返し、Orchestrator は exit 0 する。
   *  Azure 401/403/5xx 等の透過 throw は通常の AzureClient 経路で行う。 */
  findExistingThreadForCorrelation(args: {
    prKey: PullRequestKey;
    correlationId: string;
  }): Promise<Thread | null>;

  /** Claude 戻り後の最終投稿。内部で再度 preflight を実行(defense-in-depth)。 */
  post(args: {
    prKey: PullRequestKey;
    reviewText: string;
    correlationId: string;
  }): Promise<PostResult>;
}

export function createPrThreadPoster(opts: { azureClient: AzureDevOpsClient; logger: Logger }): PrThreadPoster;
```

**Implementation Notes**

- Integration: `findExistingThreadForCorrelation` と `post` 内部の preflight は同一の `azureClient.listThreads` を呼ぶ(`$top` 上限がない、デフォルト全件)。Azure DevOps のレスポンスサイズは 1 PR 数百スレッド程度想定で許容。同一 build 内で 2 回呼ばれる(早期 + post 直前)が、5 分 deadline 内に収まるオーダー(数 100ms × 2)。
- Validation: preflight で取得した thread 本文を 1 ファイル全体スキャンせず、各 thread の最初のコメント `content` のみ調べる(`Thread.comments[0].content`)。誤検出を避けるため `MARKER_PREFIX` で先頭一致+正規表現で末尾の `-->` まで抽出。
- Logger 記録: 両 method 共に preflight thread 件数 / marker 検出 thread ID / duplicate-suppressed フラグを `logger.stage('preflight', ...)` / `logger.stage('post', ...)` で記録(Req 8.5)。
- Risks: 万一 marker が壊れて検出に失敗すると二重投稿が起きるが、Req 7.3「基盤 idempotency 抑止を前提に...」の defense-in-depth 層なので致命ではない(発生時は構造化ログで観測可能)。`post` 内部の二度目の preflight は 2 build 並行起動時の race window 抑止に効く(基盤 idempotency でほぼ防げるが残余リスクへの保険)。

### Infrastructure Layer — 詳細

#### PrReviewWorkerStack (`infra/cdk/src/lib/pr-review-worker-stack.ts`)

**Responsibilities & Constraints**

- CodeBuild Project `pr-review-runner-{env}` を作成(物理名は Route Registry エントリと完全一致)。
- **Source**: GitHub source 1 つに固定。`codebuild.Source.gitHub({ owner: 'aGFydWtp', repo: 'azure-devops-automation-hub', branchOrRef: 'main', cloneDepth: 1, reportBuildStatus: false })`。`reportBuildStatus: false` で GitHub Checks 経由のフィードバックは行わない(Azure DevOps PR コメントが唯一のフィードバック経路)。S3 / CodeCommit / NO_SOURCE は採用しない。
- **GitHub source credential**: AWS リージョン単位で 1 つの GitHub PAT(read-only on this repo)を SSM SecureString `/event-router/{env}/github/source-credential-token` に運用者が `aws ssm put-parameter --type SecureString --key-id alias/event-router-{env}-pr-review-worker` で投入し、`aws codebuild import-source-credentials --token <PAT 値> --server-type GITHUB --auth-type PERSONAL_ACCESS_TOKEN` で CodeBuild に登録する(account / region scope の AWS API、CDK ではなく runbook で 1 回実行)。`docs/pr-review-runbook.md` に手順記載。
- buildspec は CodeBuild Project に **CDK synth 時に inline 埋込**: `buildSpec: codebuild.BuildSpec.fromObjectToYaml(yaml.parse(fs.readFileSync(path.join(__dirname, '../../../../buildspecs/pr-review.yml'), 'utf-8')))`(`yaml` パッケージは aws-cdk-lib に同梱、または `js-yaml`)。**`fromSourceFilename` は採用しない**(下記 Re-deploy boundary 参照)。`buildspecs/pr-review.yml` ファイル自体は可読性 + Phase 2 で他 worker spec から同パターンを参照しやすい目的で repo に置くが、実行されるのは synth 時の repo state(`cdk deploy` が走るときのコミット)に固定された内容。Webhook payload や Dispatcher 経由での override は構造的に不可能(Dispatcher 側型ガード済 + CDK inline 埋込で main HEAD ファイル変更も無視される、Req 6.2)。
- **Re-deploy boundary(Req 6.4 と整合)**: 反映経路は 2 段階に明示分離する(Codex 12 巡目 Critical Issue 2 で確定):
  - **(a) main HEAD 追従経路**: `workers/pr-review/src/**`、`workers/pr-review/package.json`、`pnpm-lock.yaml` の変更は GitHub main マージで CodeBuild の次回起動から反映(`cloneDepth: 1` + `branchOrRef: 'main'` + `cache.paths` で worker code + dependency の即時反映を担保)。CDK 再デプロイ不要、merge gate(Req 9.3 の CI 通過)で品質担保
  - **(b) CDK deploy 必須経路**: buildspec の内容 / Project config / IAM / 環境変数規約 / `cache.paths` の構成変更は `PrReviewWorkerStack` の CDK 再デプロイで反映。buildspec を `BuildSpec.fromObjectToYaml(yaml.parse(readFileSync(...)))` で synth 時に inline 埋込することで、`buildspecs/pr-review.yml` の main マージ単独では CodeBuild Project の buildspec は変わらず、`cdk deploy PrReviewWorkerStack-{env}` を経由しないと実行経路に入らない。これにより Req 6.2「buildspec を IaC 固定埋込」+ Req 6.4「本 worker 自身の CDK 再デプロイで反映」の両方を構造的に担保する
  - `sourceVersion` を特定 SHA に pin する選択肢は採用しない(monorepo 全体で複数 worker を運用する Phase 2 以降で SHA 管理コストが過大になるため)。main branch 運用 + buildspec CDK inline 埋込 + branch protection を Phase 1 の最終形とする
- **SSM SecureString パラメータ本体は CDK で作成しない**(`webhook-stack.ts:13-14` の確立パターンに従う)。CDK は `StringParameter.fromSecureStringParameterAttributes()` でパス参照のみを行い、値の投入は運用者が AWS CLI で別途実施する(`docs/pr-review-runbook.md` に手順、`docs/operations.md` Step 2 と同パターン)。`String` 型のシェルも作らない(Req 5.1-5.2 と整合、`String` 経由で平文化される運用経路を構造的に排除)。
- IAM ロール: CloudWatch Logs 書込 + 該当 SSM SecureString パラメータ 2 件 ARN(`/event-router/{env}/workers/pr-review/azure-devops-pat`、`/event-router/{env}/workers/pr-review/anthropic-api-key`)の `GetParameter` + worker stack KMS CMK の `Decrypt` のみ。Boards 編集 / 他 worker SSM / 基盤 Router/Dispatcher/DLQ 関連 ARN は **明示的に Deny ではなく単に未付与**(最小権限)。GitHub source の認証は CodeBuild service-level credential を AWS が直接利用するため、IAM ロールに GitHub アクセス権限は付かない(`docs/pr-review-runbook.md` の `import-source-credentials` 手順で account scope に登録される)。
- KMS CMK は本 worker 専用に新規 1 つ作成(`alias/event-router-{env}-pr-review-worker`)。SecureString 投入時に運用者が `--key-id` で指定。
- **本 stack は EventBridge ルール / SNS publish / Notifier Lambda を持たない**: 失敗通知の enrichment 配線は **basaba `queue-stack.ts` に hand-off** されている(下記 `CodebuildFailureNotifier (Basaba Hand-off)` セクション参照)。worker stack 側は CodeBuild Project + IAM + KMS のみで完結し、cross-stack reference も props も不要。
- **CodeBuild Project の build timeout = 6 分(`Duration.minutes(6)`)**。Req 1.5「CodeBuild 起動から 5 分」は **worker レベルの絶対 deadline(`CODEBUILD_START_TIME + 300000ms`)で本質的に強制**し、CodeBuild Project timeout は worker の graceful 終了処理(`stage: 'deadline-exceeded'` ログ flush、AbortSignal propagation、stdout buffer drain)の **猶予 1 分** を確保する位置付け。worker が 5 分時点で AbortController を fire → 構造化ログ出力 → 非ゼロ終了 → CodeBuild が `FAILED` 状態に遷移する、までの間に CodeBuild の SIGKILL が飛ばないようにする(AWS docs: `TIMED_OUT` は SIGTERM → 一定時間後 SIGKILL の段階的シグナル)。5 分後の Azure / Claude 新規呼び出しは worker 内 `DeadlineGuard` の AbortSignal で禁止されるため、`Duration.minutes(6)` は Req 1.5 の意味的境界(「5 分後に新規 API 呼出を止める」)を破らない。
- **`TIMED_OUT` 事例の意味**: もし worker の graceful 終了処理自体が 1 分を超えてしまった場合、CodeBuild は `TIMED_OUT` で強制終了する。`TIMED_OUT` は `FAILED` と並んで basaba 側 EventBridge ルールが拾い `CodebuildFailureNotifier` 経由で SNS FailureTopic に publish するため、運用者には通知される(ただし構造化ログが部分的な可能性あり、CloudWatch Logs Insights で確認)。
- CodeBuild compute type: `BUILD_GENERAL1_SMALL`(MVP)、image: `aws/codebuild/standard:8.0`、environment_type: `LINUX_CONTAINER`(x86_64)。ARM_64 切替は Phase 1 運用後に Service Quotas / コスト比較して判断(Phase 1 では x86_64 固定で確実な Node 24 ネイティブ動作を取る)。

**Contracts**: API (CFN)

#### CodebuildFailureNotifier (Basaba Hand-off)

本 spec が `event-router-platform` 配下に実装する hand-off コンポーネント。実装は本 spec の責務だが、**所有・拡張は基盤側 maintainer に帰属する**。Phase 2 以降の worker(WorkItem 系 / ドキュメント生成系)が追加されたときの拡張(`project-name` 配列追加、Project ARN 追加)は基盤側 maintainer が行う。

**配置**:

- Lambda code: `lambda/codebuild-failure-notifier/src/{handler,enrich}.ts`(本 spec で実装)
- CDK construct: `infra/cdk/src/lib/queue-stack.ts` 内に追加(本 spec で hand-off 実装)

**Responsibilities & Constraints**

- **入力**: EventBridge CodeBuild state change event(`{ source: 'aws.codebuild', detailType: 'CodeBuild Build State Change', detail: { build-id, project-name, build-status, ... } }`)
- **処理**:
  1. `@aws-sdk/client-codebuild` の `BatchGetBuildsCommand` を `detail.build-id` で呼び、build 詳細を取得
  2. `build.environment.environmentVariables` 配列から `CORRELATION_ID` / `AZURE_ORG` / `AZURE_PROJECT` / `REPOSITORY_ID` / `PR_ID` / `SOURCE_COMMIT` / `EVENT_TYPE` を抽出(`enrich.ts` の純関数)
  3. `build.projectName` の prefix(`pr-review-runner-` / 将来の `workitem-runner-` 等)から `source` ラベルを動的に組み立てる(`source: 'pr-review-worker'` 等)。ラベル決定ロジックも `enrich.ts` 内に閉じる
  4. SNS publish: `{ source, env, correlationId, eventType, organization, project, repositoryId, pullRequestId, sourceCommit, projectName, buildId, buildStatus, buildArn, currentPhase, startTime, endTime, cloudWatchLogsUrl }` を JSON message として `this.failureTopic.publish` 経由で送信
- **Fallback**: `BatchGetBuilds` が空配列 / build not found を返した場合、`source: '<projectName-derived> (enrichment-fallback)'` + `correlationId: 'unknown'` で best-effort publish(運用者に enrichment 失敗を伝える、致命扱いしない)
- **`source` ラベル決定**: `enrich.ts` 内の `derivePublisherSource(projectName: string): string` で `pr-review-runner-*` → `'pr-review-worker'`、その他 → `'codebuild-failure-notifier (unknown-worker)'` を返す。新 worker 追加時は basaba 側でこのマッピング 1 行を追加すれば運用が拡張する
- **SNS publish 失敗**: Lambda が exception を throw して EventBridge retry に乗せる(EventBridge は最大 24 時間 retry)
- **IAM**: `codebuild:BatchGetBuilds` on 該当 Project ARN 配列 + `sns:Publish` は CDK の `this.failureTopic.grantPublish(notifierFunction)` 経由で付与(同 stack 内 ref、cross-stack reference 不要)
- **Lambda runtime**: NodejsFunction(esbuild bundle)、`ARM_64`、`timeout: Duration.seconds(10)`、`memorySize: 128`、`environment: { FAILURE_TOPIC_ARN: this.failureTopic.topicArn }`
- **CORRELATION_ID 経路の保証**: 運用者は単一 SNS 通知から CloudWatch Logs Insights クエリ(`fields @message | filter correlationId='xxx'`)に直接 jump できる。これにより Req 7.2 / 8.1 / 8.2 / 8.6 が SNS 通知側でも追跡可能(基盤 DLQ Notifier の通知形式と整合)

**Contracts**: Service, Event

##### Service Interface (`lambda/codebuild-failure-notifier/src/enrich.ts`)

```typescript
export type EnrichedFields = {
  readonly source: string; // 'pr-review-worker' / 'pr-review-worker (enrichment-fallback)' / etc.
  readonly correlationId: string; // 'unknown' fallback
  readonly eventType: string;
  readonly organization: string;
  readonly project: string;
  readonly repositoryId: string;
  readonly pullRequestId: string;
  readonly sourceCommit: string;
  readonly enrichmentMode: 'full' | 'fallback';
};

export function enrichBuildEnvVars(
  envVars: ReadonlyArray<{ name: string; value: string; type?: string }>,
  projectName: string
): EnrichedFields;

export function derivePublisherSource(projectName: string): string;
```

##### Event Contract

| Trigger | Source pattern | Filter | Target | Retry |
|---|---|---|---|---|
| CodeBuild state change | `aws.codebuild` | `detail.project-name ∈ [<worker projects>]` AND `detail.build-status ∈ ['FAILED','STOPPED','TIMED_OUT']` | `CodebuildFailureNotifier` Lambda | EventBridge 最大 24h retry |

**Phase 1 `project-name` 配列内容**: `['pr-review-runner-{env}']`(env ∈ {dev, staging, prod})。Phase 2 以降は基盤側 maintainer が追加 worker Project 名を 1 行追加。

**Implementation Notes**

- Integration: `queue-stack.ts` 内で `this.failureTopic` を参照(同 stack の既存 SNS Topic)。`failureTopic` を `public readonly` 化する必要はない。
- Validation: `enrich.test.ts` で env vars 配列の様々な shape(欠落 / 重複 / 空)をテスト、`handler.test.ts` で `aws-sdk-client-mock` 経由で BatchGetBuilds + SNS publish の挙動を網羅。
- Risks: Phase 2 で worker が追加されたとき、basaba 側 maintainer が `project-name` 配列および `derivePublisherSource` のマッピングを更新し忘れると新 worker の通知が enrichment-fallback になる(致命的ではないが運用観察対象)。基盤側 maintainer の checklist に「新 worker 追加時 queue-stack.ts の Notifier 配列を更新」を含めることで対応。

#### `buildspecs/pr-review.yml`

```yaml
# 構造のみ、実装は task で確定
version: 0.2
phases:
  install:
    runtime-versions:
      nodejs: 24
    commands:
      - 'echo "{\"phase\":\"install\",\"event\":\"start\",\"correlationId\":\"${CORRELATION_ID}\",\"codebuildStartTimeMs\":\"${CODEBUILD_START_TIME}\"}"'
      - corepack enable
      - corepack prepare pnpm@<pinned> --activate
      # pnpm store path を環境変数で固定して cache.paths と一致させる
      - export PNPM_STORE_PATH="/root/.local/share/pnpm/store"
      - pnpm config set store-dir "$PNPM_STORE_PATH"
      - pnpm install --frozen-lockfile --filter @event-router/pr-review-worker...
      - 'echo "{\"phase\":\"install\",\"event\":\"end\",\"correlationId\":\"${CORRELATION_ID}\"}"'
  build:
    commands:
      - 'echo "{\"phase\":\"build\",\"event\":\"start\",\"correlationId\":\"${CORRELATION_ID}\"}"'
      - pnpm --filter @event-router/pr-review-worker... build  # tsc -b で dist/ 出力(incremental + cache 有効)
      - 'echo "{\"phase\":\"build\",\"event\":\"end\",\"correlationId\":\"${CORRELATION_ID}\"}"'
      - 'echo "{\"phase\":\"worker\",\"event\":\"start\",\"correlationId\":\"${CORRELATION_ID}\"}"'
      - node workers/pr-review/dist/index.js                    # 以降は worker process の JSON ロガーが出力
cache:
  paths:
    # pnpm content-addressed store(install 高速化の主要源)
    - '/root/.local/share/pnpm/store/**/*'
    # pnpm workspace hoisted node_modules(monorepo root + worker package)
    - 'node_modules/**/*'
    - 'workers/pr-review/node_modules/**/*'
    # tsc -b の incremental build cache + 出力(2 回目以降は no-op に近づく)
    - 'workers/pr-review/dist/**/*'
    - 'workers/pr-review/tsconfig.tsbuildinfo'
    - 'workers/pr-review/*.tsbuildinfo'
    # shared package(本 worker から type-only import される)も同様に cache
    - 'shared/dist/**/*'
    - 'shared/tsconfig.tsbuildinfo'
    - 'shared/*.tsbuildinfo'
```

- **CodeBuild 起動から 5 分予算の配分**: **warm cache 経路を前提**(install + build ≤ 30 秒、worker 起動 + Azure fetch + Claude + comment post ≤ 約 4 分のうち `Anthropic SDK timeout` 2.5 分 / Azure 全段 1 分 / buffer 30 秒)。cold cache 初回(初回 deploy 直後または cache invalidation 後)では install + build が 60-90 秒を消費しうるため、worker 内 `DeadlineGuard` の絶対 5 分 deadline + worker 起動直後の `checkpoint('worker-start', 60_000)` で fail-fast し、`stage: 'deadline-exceeded'` で非ゼロ終了する(残予算 < 60 秒で Azure / Claude を一切呼ばない)。これは cold cache 初回 build を「失敗としては記録するが、warm cache に移行する次回起動で復旧する」運用とする設計上の trade-off(Codex 12 巡目 Critical Issue 1 で確定)。CodeBuild Project timeout 6 分は graceful cleanup 用の 1 分余裕(`stage: 'deadline-exceeded'` 構造化ログ flush を担保)。
- **DeadlineGuard との接続**: worker は起動直後に `process.env.CODEBUILD_START_TIME`(CodeBuild 組み込み)を読み取り、`deadlineEpochMs = parseInt(CODEBUILD_START_TIME, 10) + 300000` で絶対 deadline を計算する。env パース完了直後に `deadlineGuard.checkpoint('worker-start', 60_000)` を呼び、残予算が 60 秒未満なら Azure / Claude 呼出を一切始めずに即非ゼロ終了する(install/build cold start で予算を食いつぶされたケースの最終防衛線)。buildspec に追加の epoch 計算は不要(CodeBuild が自動注入する組み込み env を使う)。
- `env.parameter-store` / `env.secrets-manager` を **使わない**(Option G(b) runtime fetch を採用、blast radius 縮小)。worker が `@aws-sdk/client-ssm` で `WithDecryption: true` 取得する。
- ビルド経路は既存 monorepo パターンと統一: `lambda/router` / `lambda/dispatcher` と同じ `"type": "module"` / `"main": "./dist/handler.js"`(本 worker は `./dist/index.js`)/ `"build": "tsc -b"`(`package.json` ベリファイ済)。`node ./src/*.ts` 形式の直接 TS 実行は採用しない(`tsconfig.base.json` の NodeNext + composite + outDir 規約と整合させるため)。
- **`cache.paths` セクションは初期設計に含める**(Codex 12 巡目 Critical Issue 1 で確定、warm path で install + build ≤ 30 秒を担保する Phase 1 必須要件)。`artifacts` セクションは不要(成果物は PR コメント、副次的にログのみ)。CDK 側で `cache: codebuild.Cache.local(codebuild.LocalCacheMode.CUSTOM, codebuild.LocalCacheMode.SOURCE)` を Project に設定して buildspec の `cache.paths` を honor させる。
- **構造化ログのスコープ(Req 8.1 整合)**: `install` / `build` phase が出力する `corepack` / `pnpm install` / `tsc -b` の生 stdout は CodeBuild 組み込みログ(非構造化)で、本 worker の JSON ロガーは関与しない。`install` / `build` / `worker` の各 phase 開始 / 終了境界のみ buildspec から `echo` で `{ phase, event: start | end, correlationId, ... }` の JSON 1 行を出力し、CloudWatch Logs Insights クエリで CORRELATION_ID 単位の所要時間集計を可能にする。`node workers/pr-review/dist/index.js` 以降は worker process の JSON ロガーが構造化ログを stdout に出す。

#### Route Registry dev エントリ復帰

- `infra/cdk/src/lib/route-registry.ts:75` のコメントアウトを解除し、`Object.freeze({ logicalRouteId: 'pr-review', projectName: 'pr-review-runner-dev' })` を有効化する。
- `route-registry.test.ts` / `route-registry-drift.test.ts` の dev assertion を `pr-review` 1 件に戻す。
- `queue-stack.ts` の `[PHASE 7.7 TEMP]` 空配列ガードは、復帰後は通常パスで `pr-review-runner-dev` ARN policy が生成される。テストで該当 ARN policy 生成を確認する。

---

## Data Models

worker はステートを持たず、永続化は **Azure DevOps PR thread**(コメント)と **CloudWatch Logs** にのみ書く。基盤の DynamoDB(dedup table、attempt log)には触らない。

### Logical Data Model — Azure DevOps Thread

worker が作成/読込する thread の論理構造(Azure DevOps API レスポンス由来):

```typescript
type Thread = {
  id: number;                // Azure DevOps が採番
  comments: Comment[];        // 配列、最初の Comment が本文
  status: 1;                  // 1 = active(MVP では active 固定)
  threadContext: null;        // PR-level overall comment は null(file-pinned ではない)
};

type Comment = {
  id: number;
  parentCommentId: 0;         // 新規スレッドは 0
  content: string;            // worker は CommentMarker.wrapWithMarker(reviewText, correlationId) を投入
  commentType: 1;             // 1 = text(text-only Markdown 本文)
  author: { id: string; displayName: string };
  publishedDate: string;
};
```

### Data Contracts & Integration

- **入力契約(Dispatcher → worker)**: `shared/src/env-var-contract.ts` の `PullRequestEnvVars` に従う。本 worker はこの型 schema を SoT として継承する。
- **出力契約(worker → Azure DevOps API)**: `POST /threads` 最小ボディは `{ comments: [{ parentCommentId: 0, content: string, commentType: 1 }], status: 1 }`。`content` は `CommentMarker.wrapWithMarker(reviewText, correlationId)`。
- **観測性契約(worker → CloudWatch Logs)**: 全ログは JSON line 形式、必須フィールド `{ level, timestamp, message, correlationId }`、ステージごとに `{ stage, durationMs, status }` を加える。秘密値は `***REDACTED***` 置換。

---

## Error Handling

### Error Strategy

エラー分類は失敗系フロー図と Req 7.1-7.5 に対応する。型は worker 内で discriminated union として表現する:

```typescript
type WorkerError =
  | { stage: 'input-validation'; cause: EnvValidationError | SecretAccessError }
  | { stage: 'azure-api'; subStage: 'preflight' | 'pr' | 'iterations' | 'iteration-not-found' | 'changes' | 'items' | 'threads-list' | 'thread-post'; cause: AzureAuthError | AzureClientError }
  | { stage: 'claude-api'; cause: ClaudePermanentError | ClaudeTransientError }
  | { stage: 'comment-post'; cause: AzureAuthError | AzureClientError }
  | { stage: 'deadline-exceeded'; cause: DeadlineExceededError }
  | { stage: 'internal'; cause: Error };
```

### Error Categories and Responses

- **User Errors(本 worker のコンテキストでは「入力契約違反」)**: 必須 env 欠落 / 不正値 → `stage: 'input-validation'`、即非ゼロ終了。再試行しても直らない。
- **Auth Errors**: Azure 401/403、Claude 401(invalid API key)→ 該当 stage、即非ゼロ終了。SSM パラメータ修復が必要なので運用者の介入待ち。
- **Transient Errors**: Azure 5xx / Claude 5xx / timeout → SDK / fetch wrapper の指数バックオフ + 有限再試行。上限到達で非ゼロ終了し、上流の Service Hook 8 回再送に委ねる(基盤側の Router 503 流路と整合)。
- **Permanent Client Errors**: Azure 4xx(401/403 を除く) / Claude 400 invalid → 該当 stage、即非ゼロ終了。
- **Deadline**: 5 分超過 → AbortSignal で全 adapter を停止、`stage: 'deadline-exceeded'` で非ゼロ終了。

### Monitoring

- 全ログは `aws/codebuild/pr-review-runner-{env}` Log Group に集約。
- CloudWatch Logs Insights クエリ例:

```text
fields @timestamp, correlationId, stage, status, durationMs, message
| filter level == "error"
| sort @timestamp desc
| limit 100
```

- メトリクス: 当面は CodeBuild の組み込みメトリクス(SUCCEEDED_COUNT、FAILED_COUNT、DURATION)のみ。Phase 1 後半で CloudWatch Logs Metric Filter による自前メトリクス(stage 別失敗カウント等)追加を検討。
- **失敗通知**: basaba `queue-stack.ts` 内の EventBridge ルール(本 spec で hand-off 実装)が CodeBuild `BuildStatus` ∈ `{FAILED, STOPPED, TIMED_OUT}` を検知し、`CodebuildFailureNotifier` Lambda(本 spec で hand-off 実装、所有は基盤)が `BatchGetBuildsCommand` で build env vars を取得して `CORRELATION_ID` + PR メタを enrich、基盤 SNS FailureTopic に `{ source: 'pr-review-worker', env, correlationId, eventType, organization, project, repositoryId, pullRequestId, sourceCommit, projectName, buildId, buildStatus, buildArn, currentPhase, startTime, endTime, cloudWatchLogsUrl }` を publish。運用者が既存サブスクリプション(SQS DLQ 通知と同じ Topic)から受信できる。Phase 2 以降の worker は基盤側で `project-name` 配列を拡張するだけで同じ通知経路に乗る。

---

## Testing Strategy

### Unit Tests

要件由来のテストアイテム(`*.test.ts` を src 隣接配置):

1. `env-validator.test.ts` — 必須フィールド欠落時のエラー型(Req 2.1, 2.2)、`MERGE_COMMIT` optional(Req 2.3)、`PR_ID` 非数値時のエラー、空文字許容しない。
2. `secret-loader.test.ts` — SSM `aws-sdk-client-mock` で `GetParameterCommand` をモック、`WithDecryption: true` 引数の検証、AccessDenied / ParameterNotFound でのエラー伝播(Req 5.1-5.2, 5.6)、ログに値が含まれないこと(Req 5.3)、`process.env` に書き戻されないこと(Req 5.3)。
3. `azure-devops-client.test.ts` — `undici.MockAgent` で各エンドポイントをモック、401/403 即 throw(Req 3.5)、5xx 指数バックオフで有限再試行(Req 3.6 / 7.5)、429 `Retry-After` 尊重、404 を `getItem` 用に `null` で扱う、レスポンス zod parse の失敗で throw、`signal.aborted` での fetch abort、`listIterations` の戻り値が `Iteration[]` 型(`sourceRefCommit` / `targetRefCommit` 必須)で parse される。
3a. `index.iteration-match.test.ts`(orchestrator 単位) — `listIterations` 戻り値の中から `SOURCE_COMMIT` 一致 iteration が選択され、その `targetRefCommit` / `sourceRefCommit` が DiffBuilder の base/target 入力に伝わること、一致 iteration が無い場合は `AzureClientError(category: 'iteration-not-found')` を throw して `stage: 'azure-api'` / `subStage: 'iteration-not-found'` でログを残し非ゼロ終了すること(Req 1.1 / 1.2 / 3.2)。
4. `diff-builder.test.ts` — 追加 / 変更 / 削除 / **rename(`change.originalPath !== change.path` で `resolveBase` が `originalPath` から、`resolveTarget` が `path` から取得される)** / バイナリの各ケースで `createPatch` 入力が正しい、空 diff(空文字ファイル変更)を空 unifiedDiff として扱う、`FileDiff.originalPath` は rename 時のみ設定される。
5. `noise-filter.test.ts` — lockfile / snap / image / minified が除外される、通常ソースは残る。
6. `truncation.test.ts` — 500 行超ファイルが冒頭 250 + 末尾 250 + truncated marker で構成される、256KB 超で全体カット時に該当ファイルが placeholder 化、`truncatedFiles` レポート内容(Req 4.2 / 9.4)。
7. `claude-reviewer.test.ts` — Anthropic SDK を `undici.MockAgent` で偽装し、`messages.create` に `system` の `cache_control` が含まれる、`maxRetries: 2` が SDK 構築時に伝わる、429/5xx で SDK 内蔵 retry が走り成功する、401 で `ClaudePermanentError`、deadline 経過で SDK の abort 経路、`usage` が返り値に含まれる(Req 4.3-4.5)。
8. `comment-marker.test.ts` — `wrapWithMarker` 出力が `MARKER_PREFIX + correlationId + ' -->'` で終わる、`extractCorrelationIds` が 1 文中の複数 marker を全部拾う(将来再投稿対策)。
9. `pr-thread-poster.test.ts` — preflight で同一 correlationId marker を持つ既存スレッドがあれば `posted: false`(Req 7.3、Req 1.4)、無ければ `postThread` を呼ぶ、POST body が `{ comments: [{ parentCommentId: 0, content, commentType: 1 }], status: 1 }`、`content` に marker が含まれる。
10. `deadline.test.ts` — `budgetMs` 経過で `signal.aborted === true`、`checkpoint(name, minRequiredMs)` で残予算不足時に `DeadlineExceededError` を throw(Req 1.5)。
11. `logger.test.ts` — JSON 1 行出力、全行に `correlationId` 含む、redact キーが `***REDACTED***` 化、`stage(name, durationMs)` で `{ stage, durationMs }` フィールド出力(Req 8.x)。

### Integration Tests

worker レベルの integration test は MVP 範囲外(完全な end-to-end は固定 PR ドライランで検証)。ただし以下は組合せテストとして書く価値あり:

1. `index.integration.test.ts` — orchestrator にすべてのモジュールをモック注入し、正常パス(env→secret→preflight→PR→diff→Claude→post)で `exit(0)` 相当の Promise resolve(Req 1.1 / 1.2)。
2. `index.failure-paths.integration.test.ts` — 各 stage のエラーが正しく `stage` ラベル付き構造化ログを伴って propagate し、worker が exit code 1 相当を返す(Req 7.1 / 7.2)。

### E2E / Dry-Run Tests

CDK / buildspec / 実 AWS の検証は CI ではなく手動ドライランで行う:

1. `docs/pr-review-runbook.md` — dev 環境固定 PR への手動 `aws codebuild start-build --project-name pr-review-runner-dev --environment-variables-override ...` の手順、期待される PR コメント内容、CloudWatch Logs Insights クエリ例、SNS Failure Topic 観測手順(Req 9.2)。
2. `infra/cdk/src/lib/pr-review-worker-stack.test.ts` — CDK synth スナップショット(CodeBuild Project 命名 `pr-review-runner-{env}`、IAM policy 内容、SSM パラメータパス、KMS CMK 関連付け、**EventBridge ルール / Notifier Lambda / SNS publish の構成が本 stack に存在しないこと**)を assertion(Req 5.4 / 6.1 / 6.2 / 6.6 / 7.4)。本 stack には failureTopic 等の cross-stack reference が無いことも確認(Stack independence)。
2a. `infra/cdk/src/lib/queue-stack.test.ts`(basaba 側、本 spec で追加) — `CodebuildFailureNotifier` 追加分の synth スナップショット: (i) `CodebuildFailureNotifier` NodejsFunction が存在 + `FAILURE_TOPIC_ARN` env var に Topic ARN ref、(ii) EventBridge Rule の `eventPattern` が `source: ['aws.codebuild']` / `detailType: ['CodeBuild Build State Change']` / `detail.project-name: ['pr-review-runner-{env}']` / `detail.build-status: ['FAILED','STOPPED','TIMED_OUT']`、(iii) Rule target が Lambda、(iv) Lambda 実行ロールに `codebuild:BatchGetBuilds` on `pr-review-runner-{env}` Project ARN、(v) `failureTopic.grantPublish(notifierFunction)` 由来の Topic resource policy が Lambda role principal への `sns:Publish` 許可付き、(vi) `AWS::Lambda::Permission`(events からの InvokeFunction)が auto-add される。
2b. `lambda/codebuild-failure-notifier/src/handler.test.ts` — `@aws-sdk/client-codebuild` を `aws-sdk-client-mock` でモック、EventBridge event(build-id + project-name 含む)受領 → `BatchGetBuildsCommand` 呼出 → env vars から `CORRELATION_ID` / PR メタ抽出 → `derivePublisherSource(projectName)` で `source: 'pr-review-worker'` を組立 → SNS publish payload が `{ source, correlationId, ..., cloudWatchLogsUrl }` 形を満たすことを検証。`BatchGetBuilds` が空配列 / build not found の場合は best-effort で `correlationId: 'unknown'` + `source: 'pr-review-worker (enrichment-fallback)'` で publish して非致命扱い。SNS Publish 失敗時は Lambda exception で EventBridge retry に乗せる。
2c. `lambda/codebuild-failure-notifier/src/enrich.test.ts` — env vars 配列(`{ name, value, type }` 形)から `CORRELATION_ID` / `EVENT_TYPE` / `AZURE_ORG` / `AZURE_PROJECT` / `REPOSITORY_ID` / `PR_ID` / `SOURCE_COMMIT` を抽出する pure function、欠落フィールドの `'unknown'` fallback、`derivePublisherSource('pr-review-runner-dev')` → `'pr-review-worker'`、`derivePublisherSource('unknown-runner-dev')` → `'codebuild-failure-notifier (unknown-worker)'`(Req 7.2 / 8.1 / 8.2)。
3. `infra/cdk/src/lib/route-registry.test.ts` 修正 — dev エントリ復帰後 `pr-review` 1 件(Req 6.5)。
4. `infra/cdk/src/lib/route-registry-drift.test.ts` 修正 — drift gate が dev で `pr-review-runner-dev` を要求(Req 6.5)。

### Performance / Load

Phase 1 では <30 PR events/min の負荷想定なので、専用 perf テストは不要(`tests/perf/` は基盤の負荷検証のみで使用)。SDK 標準の retry と CodeBuild の同時実行クォータでバックプレッシャは吸収される。

---

## Security Considerations

- **シークレット管理**: PAT と Anthropic API key は SSM SecureString(KMS CMK 暗号化)で worker stack に閉じた key で暗号化する。runtime fetch により `process.env` に書き戻さず、Logger の redactKeys で値漏洩を防ぐ(Req 5.1-5.3、Req 1.6)。
- **IAM 最小権限**: CodeBuild Project ロールは `ssm:GetParameter`(該当 2 パラメータ ARN のみ)+ `kms:Decrypt`(該当 CMK のみ)+ `logs:Create*` / `logs:Put*`(該当 Log Group のみ)。Azure DevOps 側スコープ(Code Read + Pull Request Threads Read & Write)は運用ドキュメントで強制(Req 5.4 / 5.5)。
- **buildspec injection 防御**: `buildspec.yml` は CDK で Project 定義に固定埋込、Dispatcher 側で `buildspecOverride` を型ガード済(Req 6.2、基盤側 `lambda/dispatcher/src/start-build.ts`)。worker payload や CodeBuild 環境変数経由での任意コード注入経路は構造的に存在しない。
- **Approve/Reject API 非アクセス**: `AzureDevOpsClient` の表面メソッドに該当エンドポイントを実装しない(Req 3.4)。PAT スコープも Code Read + Threads R/W のみで approve/abandon は技術的に不可能。
- **PR コメント本文**: marker と Claude 出力のみを含み、PAT / API key / build ID / 内部 ARN を含めない(Req 1.6)。Logger の redactKeys allowlist で誤投入を防ぐ。
- **再生性**: SSM SecureString の値を Git に commit しない(運用者が AWS CLI で個別投入)。runbook 手順を docs/pr-review-runbook.md で提供。

---

## Migration Strategy

dev 環境の `pr-review-runner-dev` 不在による暫定 bootstrap 状態を解除する段階的リリース:

```mermaid
flowchart TD
    Start[start phase 1 vertical slice release] --> S1[task pr-review-worker stack + worker package + codebuild-failure-notifier hand-off implementation]
    S1 --> S2[cdk synth and unit tests green]
    S2 --> S2a[wire queue.addDependency prReviewWorker in bin/app.ts for all envs]
    S2a --> S2b[verify cdk synth dependency graph shows prReviewWorker as queue prerequisite]
    S2b --> S3[deploy PrReviewWorkerStack to dev FIRST]
    S3 --> S4{pr-review-runner-dev CREATE_COMPLETE before any queue update}
    S4 -->|no| Rollback1[debug and re-deploy]
    Rollback1 --> S3
    S4 -->|yes| S5[uncomment route-registry dev entry]
    S5 --> S6[fix route-registry tests and drift gate tests]
    S6 --> S7[remove phase 7.7 temp guard in queue-stack]
    S7 --> S7b[add CodebuildFailureNotifier construct + EventBridge rule to queue-stack basaba hand-off]
    S7b --> S8[cdk deploy all to dev - queue redeploys with RouteValidator validating real pr-review-runner-dev existence and Notifier IAM granting BatchGetBuilds]
    S8 --> S8a[seed SSM SecureString GitHub source credential PAT]
    S8a --> S8b[run aws codebuild import-source-credentials once per region]
    S8b --> S9[seed SSM SecureString Azure PAT and Anthropic key]
    S9 --> S9a[verify basaba CodebuildFailureNotifier wired to FailureTopic by manual fail-build]
    S9a --> S10[manual dry-run on fixed PR per runbook, measure CODEBUILD_START_TIME based install build worker timings]
    S10 --> S11{comment posted in 5min}
    S11 -->|no| Rollback2[diagnose stage logs and re-run]
    Rollback2 --> S10
    S11 -->|yes| S12[promote to staging and prod via existing pipeline ordering preserved]
```

**Stack deploy 順序の固定**: `bin/app.ts` の `queue.addDependency(prReviewWorker)` により、`cdk deploy --all` は CFN dependency graph に従って **PrReviewWorkerStack を Queue より前に** 走らせる。これにより:

1. `pr-review-runner-{env}` Project が先に CREATE_COMPLETE
2. その後 QueueStack 更新 → `RouteValidator` Custom Resource が `BatchGetProjects` で Project 実在を検証(`route-registry.ts` dev エントリ復帰で list に追加された Project 名を deploy 時に確認)
3. 同時に `CodebuildFailureNotifier` の IAM policy(`pr-review-runner-{env}` Project ARN を hard-coded で参照)も IAM 整合の取れた状態で CREATE
4. `PHASE 7.7 TEMP` guard 撤去で Dispatcher StartBuild policy も `pr-review-runner-{env}` ARN を allow

`addDependency` 不在で同時 deploy された場合、RouteValidator が `pr-review-runner-{env}` 不在を検出して QueueStack update を失敗させる(Codex 10 巡目 Critical Issue 1 で特定された深刻な不安定性)。

**Rollback triggers**:

- `pr-review-runner-dev` CREATE failure → CFN ロールバック、route-registry dev エントリは復帰せず。
- dev ドライランで 5 分以内にコメントが現れない → CloudWatch Logs Insights で stage を特定、worker code を修正して再 deploy。route-registry の復帰は dry-run 成功後まで延期可能。
- staging / prod 昇格時のレビュー品質問題 → モデル選定 / プロンプトの調整は worker package 単独再デプロイで対応(`pnpm-workspace.yaml` / CDK 変更不要)。

**Validation checkpoints**:

- S2: `pnpm test` 全パス、`biome check` クリーン、`pnpm cdk synth` ゼロ警告、`workers/pr-review/dist/index.js` が `pnpm --filter @event-router/pr-review-worker build` で生成される。
- S2b: `cdk synth --context env=dev` の出力 CFN dependency graph(`cdk synth --tree` または各 stack の `Metadata.aws:cdk:path` 確認、または `cdk deploy --no-execute` の dry-run plan)で `event-router-dev-prReviewWorker` が `event-router-dev-queue` の prerequisite として現れること(`addDependency` 反映)。`bin/app.test.ts` に `Template.fromStack(queue).hasResource('AWS::CloudFormation::Stack', {})` 相当の dependency assertion を追加(同パターンの既存 `bin/app.test.ts` の `storage` / `archive` 依存テストに `prReviewWorker` を 1 行追加)。
- S4: CFN CREATE_COMPLETE、CodeBuild Project + EventBridge ルール + KMS CMK が AWS Console / API で確認可能。worker stack の SSM SecureString は **CDK では作成されない**(`aws ssm get-parameter` で 404 を確認、S8a / S9 で投入)。
- S6: route-registry の dev assertion が green、drift gate test pass。
- S8a: `aws ssm get-parameter --name /event-router/dev/github/source-credential-token --with-decryption` で GitHub PAT が取得できる。
- S8b: `aws codebuild list-source-credentials` で GitHub 認証が region scope に登録されていることを確認。
- S9: `aws ssm get-parameter --name /event-router/dev/workers/pr-review/azure-devops-pat --with-decryption` で値が取得できる(SecureString 型かつ worker stack KMS CMK で暗号化されている)。
- S9a: (1) `aws sns get-topic-attributes` で FailureTopic の resource policy に **CodebuildFailureNotifier Lambda execution role principal** への `sns:Publish` 許可文(`this.failureTopic.grantPublish(notifierFunction)` 由来、queue-stack 内同 stack ref)が CDK deploy 時に追加されていることを確認、(2) `aws lambda get-policy --function-name <CodebuildFailureNotifier 関数名>` で notifier Lambda の resource policy に `events.amazonaws.com` ServicePrincipal + `aws:SourceArn = rule.ruleArn` 条件の `lambda:InvokeFunction` 許可が追加されていることを確認、(3) 故意に `aws codebuild start-build --project-name pr-review-runner-dev --environment-variables-override 'name=CORRELATION_ID,value=test-dryrun-001,...'` を不正な PAT 経路で打って FAILED させ、SNS FailureTopic 経由で受信した通知メッセージに **`source: 'pr-review-worker'`** + **`correlationId: 'test-dryrun-001'`** + PR メタ(`repositoryId` / `pullRequestId` / `sourceCommit`)+ `cloudWatchLogsUrl` が含まれていることを確認(basaba CodebuildFailureNotifier Lambda の enrich + `derivePublisherSource` が機能していることの end-to-end 検証)、(4) graceful timeout 検証として、worker 内で人為的に 5 分超過させた dry-run で `stage: 'deadline-exceeded'` 構造化ログが CloudWatch に flush され CodeBuild は `FAILED` で終わる(`TIMED_OUT` ではない)ことを確認。
- S10: PR thread に marker 付きコメントが投稿される、CloudWatch Logs に `stage=success` 行あり、Claude `usage` 値が記録される。**timing 観測 (cold cache vs warm cache の 2 段階)**: `CODEBUILD_START_TIME` 起点で `install_complete` / `build_complete` / `worker_start` / `azure_fetch_complete` / `claude_complete` / `comment_post_complete` の各ログ行に経過 ms を記録する:
  - **Cold cache 初回(deploy 直後の 1 回目)**: install + build が 60-120 秒で完了することを確認。worker-start checkpoint で残予算 ≥ 60 秒を満たしていれば成功、満たさない場合は `stage: 'deadline-exceeded'` で fail-fast し warm cache に移行する次回起動を待つ運用とする(設計上の trade-off、Codex 12 巡目 Critical Issue 1 で確定)
  - **Warm cache 2 回目以降**: install ≤ 15 秒 + tsc -b incremental ≤ 5 秒 = 合計 ≤ 30 秒で完了することを 30 件以上の連続 build で計測。worker 起動直後 deadline check 残予算 ≥ 4 分 30 秒を満たすこと、Azure fetch + Claude + comment post ≤ 約 4 分 + buffer ≥ 30 秒の予算配分が実測で守られていること
  - **CodeBuild cache の有効性**: `aws codebuild batch-get-builds` のレスポンスから `cache: { type: 'LOCAL', modes: ['LOCAL_CUSTOM_CACHE', 'LOCAL_SOURCE_CACHE'] }` が記録され、warm 起動で `phases[install].duration` が 15 秒未満になっていることを 1 回計測する。warm cache であっても install > 30 秒で観察される個体があれば、Open Question として cache strategy(S3 cache への切替、prebuilt artifact パターン採用等)を re-open する。

---

## Supporting References

- 詳細な discovery と外部 API 調査ノートは `.kiro/specs/pr-review-worker/research.md` を参照(本 design.md の決定根拠はすべて main 本文に集約済、参照は背景補完用)。
- 基盤側 contract: `shared/src/canonical-event.ts`、`shared/src/env-var-contract.ts`、`lambda/dispatcher/src/{build-env-vars,start-build}.ts`、`infra/cdk/src/lib/route-registry.ts`。
- Azure DevOps REST docs(api-version=7.1): Pull Requests / Pull Request Iterations / Pull Request Iteration Changes / Pull Request Threads / Diffs / Items。
- Anthropic TypeScript SDK: `@anthropic-ai/sdk` ^0.95.x、`messages.create` API、prompt caching `cache_control: { type: 'ephemeral' }`。

## Open Questions / Risks(design 確定後の追跡項目)

これらは design.md の決定を変更しない範囲で、Phase 1 リリース過程で観察 / 検証して解決する:

1. **diff 取得の代替経路**: `iterations + changes + items` で unified diff を組み立てる Phase 1 方針が、巨大バイナリや subtree rename を含む実 PR で破綻した場合、`GET /diffs/commits` 経路(Option 2)または浅い `git clone`(Option 3)へ切替判断する。dev ドライラン段階で 2-3 件の実 PR で検証する。
2. **Claude prompt caching の有効性**: system prompt を caching した場合のコスト削減率を Phase 1 運用ログ(`cache_read_input_tokens`)で計測し、cache 失効頻度が高ければ system 構造を見直す。
3. **CodeBuild ARM_64 image での Node 24 対応**: x86_64 `aws/codebuild/standard:8.0` を MVP で採用するが、ARM_64 イメージ(`aws/codebuild/amazonlinux-aarch64-standard:3.0` 等)で Node 24 が利用可能になったらコスト削減のため切替検討。
4. **`POST /threads` レスポンス shape**: `comments[0].id` を `threadId` として記録する想定だが、Azure DevOps の実 API レスポンスで `id` vs `threadId` フィールドの位置を dev 検証で確定する。
5. **MAX_CHANGES_PAGES = 3 の妥当性**: Phase 1 では `getIterationChanges` の pagination 上限を 3 page(`$top=2000` × 3 = 最大 6000 entries)で打切る初期設定。Migration S10 で `apiPageLimitReached: true` が発火する PR の頻度を計測し、>5% で出現するなら(a) 上限を 5 page に拡張、(b) `nextSkip` 専用の budget を追加、または(c) Open Question #1 の代替経路(`/diffs/commits`)へ切替を判断する。
6. **EventBridge → SNS 通知の文言フォーマット**: 基盤 DLQ Notifier の SNS メッセージ shape(`{ eventType, correlationId, sqsMessageId, lastFailureReason, ... }`)と `codebuild-failure-notifier` Lambda の SNS メッセージ shape を **共通サブスクライバ側でパース可能**にするためのフィールド命名を dev 検証で確定する(基盤側のメッセージ仕様変更は本 spec の責務ではないが、両 publisher の `source` フィールドで識別できるようにする)。
7. **SecureString CMK のローテーション運用**: KMS CMK `alias/event-router-{env}-pr-review-worker` の自動ローテーションを有効にするか(annual rotation の場合 KMS コストが微増、再暗号化コストはほぼ無視可能)を Phase 1 リリース時に決定する。デフォルトは有効推奨だが、運用ドキュメント次第。

**解決済(初期設計に昇格)**:

- ~~**CodeBuild install / build 時間の予算超過リスク**~~ → Tech Stack の CodeBuild local cache + buildspec `cache.paths` 初期設計昇格で解決(Codex 12 巡目 Critical Issue 1)。warm cache 経路で install + build ≤ 30 秒を担保、cold cache 初回は worker-start checkpoint 60s で fail-fast。
- ~~**CodeBuild GitHub source clone 時間**~~ → 同上、`cache.paths` + `cloneDepth: 1` + warm cache 経路で吸収。
- ~~**Re-deploy boundary 解釈の曖昧さ**~~ → Req 6.4 を 2 段階(main HEAD 追従経路 / CDK deploy 必須経路)に明示化 + buildspec の CDK inline 埋込で解決(Codex 12 巡目 Critical Issue 2)。
