# Requirements Document

## Project Description (Input)

Azure DevOps を日常利用する開発チーム(レビュアー)は、Pull Request レビューが完全に手動依存しているため、(1) 観点の漏れ(命名・テスト不足・既存パターン違反など)、(2) レビュアー不在時の停滞、(3) 機械的にチェックできる項目が人手に流れることによる消耗を抱えている。Phase 1 縦スライスとして、`git.pullrequest.created` / `git.pullrequest.updated` イベントを契機に CodeBuild 上で worker を起動し、Azure DevOps API で PR 情報と diff を取得 → Claude API でレビューコメントを生成 → Azure DevOps API で PR 全体コメントとして 5 分以内に投稿する自動一次レビューを導入し、人間レビュアーの判断負荷を下げる。

本 spec は同時並行で進行している `event-router-platform`(API GW + Router Lambda + SQS + DLQ + Dispatcher Lambda + DynamoDB dedup + DLQ Notifier + SNS Failure Topic を所有)から、次の FROZEN な上流契約を受け取って消費する:

- **canonical SQS メッセージスキーマ**(`shared/src/canonical-event.ts`、`schemaVersion="1"`、`correlationId`、`traceId`、`eventType`、`organization`、`project`、`resource.kind="pull_request"` 配下の `repositoryId` / `pullRequestId` / `sourceCommit` / `mergeCommitId?`、`routing.logicalRouteId="pr-review"`)
- **CodeBuild 環境変数規約**(`shared/src/env-var-contract.ts`、PLAINTEXT で injected される `EVENT_TYPE` / `AZURE_ORG` / `AZURE_PROJECT` / `CORRELATION_ID` / `REPOSITORY_ID` / `PR_ID` / `SOURCE_COMMIT` / `MERGE_COMMIT?`)
- **3 層 idempotency**(Router 6h dedup + Dispatcher Powertools 14d + CodeBuild `idempotencyToken=correlationId` 5min)
- **失敗通知経路の責務分離**:
  - (a) **Dispatcher Lambda の SQS 処理失敗**(StartBuild API 呼出失敗、Dispatcher 内部例外、リトライ上限超過等)は基盤側責務: Dispatcher Attempt Log → SQS DLQ → DLQ Notifier(EventBridge Scheduler 駆動)→ SNS Failure Topic
  - (b) **CodeBuild build 自体の非ゼロ終了**(`FAILED` / `STOPPED` / `TIMED_OUT`)は基盤の DLQ Notifier 経路には乗らない(Dispatcher は StartBuild API 成功時点で SQS メッセージを ACK 済のため)。この補完経路は **基盤側に置く汎用 `codebuild-failure-notifier`**(EventBridge ルール + 小規模 Lambda + 基盤と同一の SNS Failure Topic publish)が所有する。Lambda は `BatchGetBuildsCommand` で build env vars を取得し `CORRELATION_ID` / PR メタデータを enrich してから publish する。本 worker spec は **Phase 1 の hand-off** として、この Lambda + EventBridge ルール + 関連 IAM の初版を `event-router-platform` 配下に実装・配線するが、所有・拡張は基盤側責務として残し、Phase 2 以降の worker(WorkItem 等)が追加されたときも基盤側で `project-name` フィルタを 1 行追加するだけで運用が拡張する汎用 enricher として実装する。両 publisher は `source` フィールドで識別可能にし、運用者は単一の SNS subscription で両経路の通知を受け取れる構造を維持する
- **論理ルート解決**(SSM `/event-router/{env}/routing/pr-review/project-name` で物理 CodeBuild Project 名を解決)

worker が所有するのは「`pr-review` 専用 CodeBuild Project(CDK 定義 + IAM + SSM PAT 参照)」「`buildspecs/pr-review.yml`(Project 定義に固定埋込)」「`workers/pr-review/` パッケージ(PR データ取得 → Claude 呼び出し → コメント投稿の純粋ロジック)」「Azure DevOps PAT と Claude API キーの SSM Parameter Store(SecureString)登録手順」「単体テスト + 固定 PR でのスモークドライラン手順」である。

dedup・Routing・SQS・Dispatcher・DLQ・SNS 通知は基盤側責務として実装しない。基盤からは shared DynamoDB 処理結果ログテーブルは提供されないため、worker は CloudWatch Logs を一次観測点とする。PR の approval / blocking 制御、ファイル単位 / 行単位コメント、複数モデル A/B、WorkItem 系処理(Phase 2/3)、Service Hook 設定の自動化はスコープ外。Claude モデル選定・プロンプト方針・超大 PR の打ち切り戦略・worker 独自 DDB 結果テーブルの要否は design 段階で確定する。

シークレット管理は tech.md に従い AWS Systems Manager Parameter Store(SecureString、KMS 暗号化)で行い、Secrets Manager は使用しない。

## Introduction

本ドキュメントは `pr-review-worker`(以下「本 worker」)が満たすべき要件を、外部から観測可能な振る舞いとして定義する。本 worker は `event-router-platform` から起動される CodeBuild ジョブとして実行され、1 回の起動につき 1 つの PR に対して 1 件の全体コメントを投稿することを責務とする。

本 worker の利用者(観測者)は次の 3 種類である:

- **PR 作成者 / レビュアー**: Azure DevOps PR 画面上で投稿される自動レビューコメントを観測
- **基盤(`event-router-platform`)オーナー**: 本 worker が canonical メッセージスキーマと環境変数規約を逸脱せず、CodeBuild build 終了コードで成否を表現することを観測
- **運用者(SRE)**: CloudWatch Logs、CodeBuild build 履歴、基盤の DLQ → SNS Failure Topic 通知を観測

ジョブ実行ランナーとして AWS CodeBuild を採用すること、buildspec を IaC 固定にすること、シークレットを SSM Parameter Store SecureString で管理することは steering(`tech.md`、`structure.md`)で確定済みの上位制約である。本要件書ではこれらを設計選択ではなく前提として扱う。Claude モデル選定、プロンプト構造、diff 上限の打ち切り戦略、worker 独自データストアの要否は design.md の責務とする。

## Boundary Context

- **In scope(本 worker が所有する振る舞い)**:
  - `git.pullrequest.created` / `git.pullrequest.updated` の CodeBuild 起動を受けて、Azure DevOps PR に全体コメントを 1 件投稿する処理本体
  - `pr-review` 論理ルートに対応する CodeBuild Project(`pr-review-runner-{env}`)と buildspec の IaC 所有
  - Azure DevOps PR API への読み取り + コメント投稿呼び出し
  - Claude API へのレビュー生成呼び出し
  - Azure DevOps PAT と Claude API キーの SSM Parameter Store(SecureString)経由での取得
  - CodeBuild 非ゼロ終了による失敗表現(`process.exit(非ゼロ)` で CodeBuild build を `FAILED` 状態にする)
  - **基盤側 `codebuild-failure-notifier` の hand-off 初版実装**(EventBridge ルール + Lambda + IAM 配線を `event-router-platform` 配下に追加する作業を本 spec が行う。Phase 2 以降の worker が増えたときの拡張責務は基盤側 maintainer に戻る)
  - 単体テスト(Azure / Claude API モック)と固定 PR を用いたドライラン手順
- **Out of scope(本 worker が所有しない振る舞い)**:
  - Webhook 受信、共有シークレット認証、payload 正規化、dedup、SQS 投入、Dispatcher による StartBuild、SQS DLQ 監視と DLQ Notifier(SQS DLQ → SNS Publish フロー)、**`codebuild-failure-notifier` Lambda の所有・拡張**(すべて `event-router-platform` 所有。本 spec は Phase 1 hand-off として `codebuild-failure-notifier` の初版実装と配線を行うが、Lambda 本体・EventBridge ルール・IAM の長期 maintainership は基盤側に属する)
  - PR の approval / reject / set vote / complete / abandon 等の状態操作
  - ファイル単位 / 行単位コメント、既存コメントの編集 / 削除
  - 複数モデル併用 / A/B、レビュー履歴 UI
  - WorkItem 系処理(Phase 2/3 別 spec)
  - Azure DevOps 側の Service Hook 設定(運用ドキュメントの責務)
  - Bot 起因 PR の自己ループ抑止(基盤側 Service Hook 限定前提を継承)
- **Adjacent expectations(近接 spec/外部系への期待と提供)**:
  - **本 worker が外部に期待**: 基盤が canonical SQS スキーマと CodeBuild 環境変数を契約どおりに PLAINTEXT で注入すること、同一 `pr|eventType|repositoryId|pullRequestId|sourceCommit` の重複起動を 3 層 idempotency で抑止済であること、基盤が `logicalRouteId="pr-review"` の物理プロジェクト名と FailureTopic ARN を SSM(`/event-router/{env}/routing/pr-review/project-name`、`/event-router/{env}/notifications/failure-topic-arn`)で公開すること、Azure DevOps が PAT に対し対象リポジトリの Code Read と Pull Request Threads Read & Write を許可していること、運用者が Azure DevOps PAT・Claude API キー・GitHub source 認証 PAT を当該環境の SSM SecureString パスへ事前に書き込んでいること、基盤側 `codebuild-failure-notifier`(本 spec が hand-off 実装)が `project-name=pr-review-runner-{env}` の CodeBuild state change イベントを enrich して SNS FailureTopic に publish する経路として deploy 済であること
  - **本 worker が外部に提供**: `pr-review-runner-{env}` という名前の CodeBuild Project が `pr-review` 論理ルート用にデプロイ済であること、CodeBuild build の終了コードでジョブの成否を表現すること、PR コメントに人間が読めるレビュー本文を残すこと、CloudWatch Logs に `CORRELATION_ID` を含む構造化失敗ログを残すこと、基盤側 `codebuild-failure-notifier` が拾うべき CodeBuild Project 名(`pr-review-runner-{env}`)を Route Registry 経由で公開すること
  - **共有 seam**: canonical メッセージスキーマと CodeBuild 環境変数規約は `event-router-platform` が所有し、本 worker は受け手として整合する。物理 CodeBuild Project 名(`pr-review-runner-{env}`)は worker が所有し、基盤の Route Registry が指す projectName と一致させる。SNS FailureTopic と `codebuild-failure-notifier` Lambda は基盤が所有する単一の通知 enrichment 経路、本 worker は通知される対象として接続する

## Requirements

### Requirement 1: PR レビューの自動コメント投稿

**Objective:** Azure DevOps を利用するレビュアーとして、PR を作成または更新したときに Claude が生成した一次レビューが PR コメントとして自動投稿されてほしい。なぜなら機械的に拾える観点漏れと一次対応の遅延を削減し、人間レビュアーの判断負荷を下げるため。

#### Acceptance Criteria

1. When CodeBuild が `EVENT_TYPE=git.pullrequest.created` で起動されたとき、the PR レビュー Worker shall 対象 PR の情報および `SOURCE_COMMIT` 時点の diff を Azure DevOps API から取得し、Claude API でレビュー本文を生成して当該 PR に全体コメントを 1 件投稿する
2. When CodeBuild が `EVENT_TYPE=git.pullrequest.updated` で起動されたとき、the PR レビュー Worker shall `SOURCE_COMMIT` を対象としてレビュー本文を生成し、当該 PR に全体コメントを 1 件投稿する
3. The PR レビュー Worker shall 投稿するレビューコメント本文に「変更概要の要約」「潜在的な問題点の指摘」「テスト追加・変更の有無の評価」「既存パターンとの整合性所見」の 4 観点を含める
4. The PR レビュー Worker shall 1 回の CodeBuild 起動につき 1 件の PR コメントスレッドのみ投稿し、既存コメントの編集・削除・解決操作を行わない
5. When CodeBuild 起動から 5 分が経過したとき、the PR レビュー Worker shall Azure DevOps API および Claude API への新規呼び出しを停止して非ゼロ終了する
6. The PR レビュー Worker shall PR コメント本文に Azure DevOps PAT、Claude API キー、CodeBuild の内部識別子(build ID、ARN)を含めない

### Requirement 2: 基盤(event-router-platform)からの入力契約

**Objective:** 基盤オーナーおよび本 worker 開発者として、本 worker が基盤の canonical な入力契約のみに依存して動作してほしい。なぜなら基盤の SQS や Routing 実装の改修が本 worker を破壊せず、worker 側で dedup や Routing を再実装する責務を持たない構造を維持するため。

#### Acceptance Criteria

1. The PR レビュー Worker shall 起動時に CodeBuild 環境変数として注入される `EVENT_TYPE`、`AZURE_ORG`、`AZURE_PROJECT`、`CORRELATION_ID`、`REPOSITORY_ID`、`PR_ID`、`SOURCE_COMMIT` を必須入力として読み取り、欠落時には処理を開始しない
2. If 必須環境変数のいずれかが欠落しているとき、the PR レビュー Worker shall 欠落項目名を構造化ログに記録し非ゼロ終了して、Azure DevOps API および Claude API への呼び出しを開始しない
3. Where `MERGE_COMMIT` 環境変数が設定されているとき、the PR レビュー Worker shall 当該値を補助情報として diff 取得に利用してよい
4. The PR レビュー Worker shall Webhook payload、任意 HTTP 受信、Azure DevOps からの逆呼び出しといった経路からは入力を受け取らず、入力源を CodeBuild 環境変数のみに限定する
5. The PR レビュー Worker shall 同一 `CORRELATION_ID` の重複起動抑止を独自に行わず、基盤の 3 層 idempotency(Router 6h dedup、Dispatcher 14d、CodeBuild `idempotencyToken` 5min)に依拠する
6. The PR レビュー Worker shall 基盤の DLQ メッセージ、SQS メッセージ ID、Dispatcher Attempt Log、Router dedup テーブルといった基盤内部資源を直接参照しない

### Requirement 3: Azure DevOps PR API 連携

**Objective:** PR レビュー処理として、Azure DevOps PR API を介して PR メタ情報と diff を取得し、PR 画面に全体コメントを残したい。なぜなら人間レビュアーが見る場所にレビュー結果を残し、書き込み権限を最小に保つ必要があるため。

#### Acceptance Criteria

1. The PR レビュー Worker shall `AZURE_ORG`、`AZURE_PROJECT`、`REPOSITORY_ID`、`PR_ID` を用いて当該 Pull Request のタイトル、説明、ソースブランチ、ターゲットブランチ、`SOURCE_COMMIT` を取得する
2. The PR レビュー Worker shall `SOURCE_COMMIT` 時点におけるファイル変更差分(追加・変更・削除のパスと内容)を取得する
3. When レビュー本文の生成が成功したとき、the PR レビュー Worker shall 当該 PR に全体コメント(スレッドコメント)として投稿し、Azure DevOps API のレスポンスから取得したコメントスレッド識別子を構造化ログに記録する
4. The PR レビュー Worker shall Azure DevOps の approve / reject / set vote / complete / abandon / require changes 系の API を呼び出さない
5. If Azure DevOps API が `401` または `403` を返したとき、the PR レビュー Worker shall 認証起因失敗として構造化ログに記録し、再試行せず非ゼロ終了する
6. If Azure DevOps API が `5xx` または接続失敗を返したとき、the PR レビュー Worker shall 指数バックオフ付きで有限回再試行し、上限到達時には非ゼロ終了する
7. If Azure DevOps API が `4xx`(401 / 403 を除く)を返したとき、the PR レビュー Worker shall 失敗事由を構造化ログに記録し、再試行せず非ゼロ終了する

### Requirement 4: Claude API によるレビュー生成

**Objective:** 自動レビュー設計者として、PR の内容を Claude API に投入し再現性のあるレビュー文を得たい。なぜなら大規模 diff やレート超過で worker が破綻せず、観点が安定したレビューを返すため。

#### Acceptance Criteria

1. The PR レビュー Worker shall PR メタ情報および diff を入力として Claude API を呼び出し、Requirement 1.3 で定義した 4 観点を含む自然文レビューを生成する
2. When 取得した diff のサイズが design.md で確定する上限を超過するとき、the PR レビュー Worker shall design で確定された打ち切り戦略に従って入力を縮約し、その縮約事実をレビューコメント本文と構造化ログの両方に明示する
3. If Claude API が再試行可能なエラー(タイムアウト、`5xx`、レートリミット相当)を返したとき、the PR レビュー Worker shall 指数バックオフ付きで有限回再試行する
4. If Claude API が恒久的エラー(認証エラー、入力検証エラー、契約上拒否)を返したとき、the PR レビュー Worker shall 再試行せず非ゼロ終了する
5. The PR レビュー Worker shall Claude API レスポンスのモデル名、入力トークン数、出力トークン数を構造化ログに記録する
6. The PR レビュー Worker shall Claude API キーを SSM Parameter Store SecureString から実行時に取得し、buildspec のプレーン値、CodeBuild 環境変数の PLAINTEXT、PR コメント本文のいずれにも保持しない

### Requirement 5: シークレットと最小権限

**Objective:** 運用者として、Azure DevOps PAT と Claude API キーが安全に管理され、本 worker のみが最小権限で読めるようにしたい。なぜなら万一の侵害が他 worker(WorkItem 系など将来 spec)や Azure DevOps Boards 編集権へ波及しないため。

#### Acceptance Criteria

1. The PR レビュー Worker shall Azure DevOps PAT を SSM Parameter Store の SecureString(KMS 暗号化)から実行時に取得し、Secrets Manager および平文の SSM `String` 型を利用しない
2. The PR レビュー Worker shall Claude API キーを SSM Parameter Store の SecureString(KMS 暗号化)から実行時に取得し、Secrets Manager および平文の SSM `String` 型を利用しない
3. The PR レビュー Worker shall Azure DevOps PAT および Claude API キーを CloudWatch Logs、PR コメント本文、CodeBuild build 出力、エラーメッセージのいずれにも記録しない
4. The PR レビュー Worker shall 自身の CodeBuild Project IAM ロールに、PAT および Claude API キー用 SSM パラメータの `GetParameter`、対応する KMS キーの `Decrypt`、および CloudWatch Logs への書き込み権限のみを付与し、Azure DevOps Boards 編集、他 worker 用 SSM パス、基盤の Router/Dispatcher/DLQ 関連リソースへのアクセスを禁止する
5. The PR レビュー Worker shall 運用ドキュメントにおいて、Azure DevOps PAT のスコープを「Code: Read」および「Pull Request Threads: Read & Write」相当に最小化することを記載する
6. The PR レビュー Worker shall SSM SecureString パラメータの値変更時に、コード変更や CDK 再デプロイを伴わず worker の次回起動から新しい値が反映される運用を可能にする

### Requirement 6: CodeBuild Project と buildspec の所有

**Objective:** Phase 1 縦スライス担当として、`pr-review` 用 CodeBuild Project と buildspec を本 worker spec が IaC で所有したい。なぜなら基盤 Route Registry が指す物理プロジェクト名と整合し、Webhook payload 経由の buildspec 注入経路を構造的に閉じるため。

#### Acceptance Criteria

1. The PR レビュー Worker shall AWS CDK によって `pr-review-runner-{env}`(`env` ∈ {`dev`, `staging`, `prod`})という名前の CodeBuild Project を定義し、基盤 Route Registry が `logicalRouteId="pr-review"` に対して同一プロジェクト名を解決可能な状態を保つ
2. The PR レビュー Worker shall buildspec を CodeBuild Project 定義に固定して埋め込み、Dispatcher からの `buildspecOverride` および webhook payload 由来の任意 buildspec 指定を一切受け付けない
3. The PR レビュー Worker shall worker のソースコードを `workers/pr-review/` 配下に、buildspec を `buildspecs/pr-review.yml` 1 箇所に配置する(`.kiro/steering/structure.md` の三分割規約に従う)
4. The PR レビュー Worker shall 基盤の Router / Dispatcher / Route Registry / 他 worker stack を変更せずに本 worker の更新を反映可能にする。反映経路は次の 2 段階に明示的に分離する: (a) **worker code(`workers/pr-review/src/**`)および依存(`workers/pr-review/package.json` / `pnpm-lock.yaml`)の変更** は GitHub main ブランチへのマージで CodeBuild の次回起動から反映される(CDK 再デプロイ不要、main HEAD 追従)、(b) **buildspec の内容 / CodeBuild Project 構成 / IAM / 環境変数規約 / `cache.paths` 等のインフラ構成変更** は本 worker stack(`PrReviewWorkerStack`)の CDK 再デプロイで反映され、再デプロイなしには CodeBuild 実行経路に入らない。buildspec ファイル(`buildspecs/pr-review.yml`)は CDK 内でファイル内容を読み込み `BuildSpec.fromObjectToYaml` で CFN テンプレートに inline 埋込されるため、ファイルの main マージ単独では CodeBuild Project の buildspec は変わらない
5. While 基盤 Route Registry に `logicalRouteId="pr-review"` のエントリが存在するとき、the PR レビュー Worker shall 該当環境に対応する物理 CodeBuild Project をデプロイ済の状態に保つ
6. The PR レビュー Worker shall CodeBuild Project のビルドタイムアウトを、Requirement 1.5 の 5 分制約と整合する形(5 分以内に処理完了 + 余裕)で設定する

### Requirement 7: 失敗ハンドリングと冪等性

**Objective:** 運用者および PR 作成者として、worker 失敗が基盤の DLQ → SNS Failure Topic 通知へ正しく流れ、同一 PR に重複コメントが現れないようにしたい。なぜなら失敗検知が運用に届かないと滞留に気づけず、二重コメントは利用者の信頼を損ねるため。

#### Acceptance Criteria

1. If worker 処理が回復不能な失敗(必須環境変数欠落、Azure / Claude API の認証エラー、再試行上限到達、本 worker 内部例外)に達したとき、the PR レビュー Worker shall プロセスを非ゼロ終了させ、CodeBuild build を `FAILED` 状態にする
2. When CodeBuild build が `FAILED` / `STOPPED` / `TIMED_OUT` で終了したとき、the PR レビュー Worker shall (a) 失敗段階(`input-validation` / `azure-api` / `claude-api` / `comment-post` / `deadline-exceeded` / `internal`)を含む構造化ログを CloudWatch Logs に残し、(b) **基盤側の `codebuild-failure-notifier` Lambda**(本 spec が hand-off として `event-router-platform` 配下に初版実装、所有・拡張は基盤側)が EventBridge state change イベントを受けて `BatchGetBuildsCommand` で build env vars を取得し `CORRELATION_ID` と PR メタデータを enrich して、基盤と同一の SNS FailureTopic に publish することで運用者に通知される構造を維持する。基盤の DLQ Notifier(Dispatcher SQS DLQ 由来)とは別 publisher だが同一 Topic を共有する。Phase 2 以降の worker 追加時は基盤側 maintainer が `project-name` フィルタ配列に新 Project 名を 1 行追加するだけで運用が拡張する
3. The PR レビュー Worker shall 同一 `CORRELATION_ID` の再起動に対して、基盤 idempotency 抑止を前提としつつ、もし再実行が発生しても新規の PR コメント追加投稿が発生しないように本 worker 内のコメント投稿経路を防御的に組む
4. The PR レビュー Worker shall 同一 `CORRELATION_ID` の再起動を本 worker 単独で抑止する独自 dedup テーブルや状態ストアを実装しない
5. If 再試行可能なエラー(Azure 5xx、Claude タイムアウト等)が発生したとき、the PR レビュー Worker shall 1 回の起動内で有限回(上限は design で確定)指数バックオフ付き再試行し、CodeBuild 起動ごとの新規再試行ストアを保持しない

### Requirement 8: 観測性と運用ログ

**Objective:** 運用者として、本 worker のすべての起動・成功・失敗を `CORRELATION_ID` 単位で追跡したい。なぜならジョブ単位で発生事象を追えないと、基盤の DLQ 通知だけでは根本原因にたどり着けないため。

#### Acceptance Criteria

1. The PR レビュー Worker shall **worker プロセスが出力するすべてのログ行** を構造化(JSON ライン等の機械可読フォーマット)で出力し、`CORRELATION_ID` を全行に含める。buildspec の `install` / `build` phase が出力する CodeBuild 組み込み標準ログ(`corepack` / `pnpm install` / `tsc -b` などの非構造化 stdout)は本要件の対象外とし、phase の開始 / 終了境界のみ buildspec から JSON 1 行を CORRELATION_ID 付きで `echo` して構造化観察点を提供する
2. The PR レビュー Worker shall 起動直後に `eventType`、`organization`、`project`、`repositoryId`、`pullRequestId`、`sourceCommit`、`mergeCommitId?` を構造化ログに記録する
3. The PR レビュー Worker shall 主要ステージ(入力検証、PAT 取得、Azure PR 取得、Azure diff 取得、Claude 呼び出し、PR コメント投稿)それぞれについて、開始・終了・所要時間・成否を構造化ログに記録する
4. The PR レビュー Worker shall Azure DevOps API および Claude API への HTTP ステータスコードと再試行回数を構造化ログに記録する
5. The PR レビュー Worker shall PR コメントスレッド ID、Azure DevOps API レスポンスサイズ、Claude のモデル名・入力トークン数・出力トークン数を構造化ログに記録し、PR 本文・diff の生データやシークレット値は記録しない
6. The PR レビュー Worker shall 基盤側 DynamoDB 処理結果ログテーブルの提供を前提とせず、CloudWatch Logs を一次観測点として利用する

### Requirement 9: テストとリリース品質ゲート

**Objective:** Phase 1 リリース担当者として、固定 PR を用いたドライランで Azure DevOps コメントが実際に投稿されることを確認したい。なぜなら基盤と worker を結合した縦スライスの動作を本番運用前に検証する必要があるため。

#### Acceptance Criteria

1. The PR レビュー Worker shall worker の純粋ロジック(入力検証、PR データ取得、Claude 呼び出し、コメント投稿)に対する単体テストを提供し、Azure DevOps API と Claude API はモックで置換可能とする
2. The PR レビュー Worker shall dev 環境向けに「固定 PR への手動 CodeBuild StartBuild 実行手順」「期待される PR コメント内容の検証ポイント」「失敗時の CloudWatch Logs および SNS Failure Topic 確認ポイント」を運用ドキュメントとして提供する
3. While CI(`biome check` および `tsc --noEmit` を含む)が失敗しているとき、the リリースパイプライン shall 本 worker の上位環境(staging / prod)へのデプロイをブロックする
4. The PR レビュー Worker shall design.md で確定される超大 PR 打ち切り戦略について、「縮約フラグの発火条件を満たすケース」と「Requirement 4.2 の縮約事実明示が単体テストで検証されること」を単体テストで網羅する
5. The PR レビュー Worker shall 単体テストが Azure DevOps PAT および Claude API キーを実値で要求しないこと(モックまたはダミー値で動作すること)を保証する
