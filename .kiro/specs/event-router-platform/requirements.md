# Requirements Document

## Project Description (Input)

Azure DevOps の各種 Service Hook イベント(PR、Work Item、Build、Release)を AWS 側で安全・冪等に受け取り、イベント種別ごとに適切な処理ランナーへ振り分ける汎用イベント駆動基盤を構築する。

**Who has the problem**: Azure DevOps を利用する開発チーム、および本基盤の上に処理 worker を載せる開発者(`pr-review-worker` 以降の worker spec オーナー)。

**Current situation**: グリーンフィールド。`feature.md` に設計案、`.kiro/steering/`(product/tech/structure/roadmap)に方針があるのみで AWS リソース・コードは存在しない。各処理 worker が個別に Webhook 認証 / dedup / ルーティングを実装すると、(1) 認証ロジックの重複と漏れ、(2) dedup 不整合による多重実行、(3) buildspec 動的指定による任意コード実行リスクが発生する。

**What should change**: API Gateway → Router Lambda → SQS(+ DLQ) → Dispatcher Lambda → CodeBuild StartBuild の単方向パイプライン(Approach A)を CDK で構築する。Router Lambda が Webhook 認証(共有シークレット)/ payload 正規化 / DynamoDB ベースの dedup / `eventType → CodeBuild Project` ルーティング解決を担い、SQS を境界として非同期層と同期層を完全分離する。Dispatcher Lambda は SQS イベントソースから消費して `StartBuild` を発火するだけの単機能で、`projectName` と `environmentVariablesOverride` のみを渡し、**`buildspecOverride` は使用しない**。buildspec は各 CodeBuild Project の定義に IaC デプロイ時に固定する。dedup は AWS Lambda Powertools for TypeScript の Idempotency utility を採用。失敗は DLQ → SNS で通知。**環境変数および機微値(共有シークレット、PAT、設定値)は AWS Systems Manager Parameter Store(SSM Parameter Store)で一元管理する**。これにより各 worker spec は CodeBuild Project + buildspec + worker コードのみに集中できる。**呼び出し元は Azure DevOps Service Hook のみを想定する**。

**Constraints**: TypeScript strict / Node.js 24 / Hono >= 4.12.16(`hono/aws-lambda` アダプタ)/ AWS CDK v2 / AWS SDK JS v3 / Biome(lint + formatter)。buildspec の S3 参照は ARN 形式、CodeBuild と同一リージョン。負荷想定 <100 events/min。AWS 操作は aws-core skill 群と AWS MCP を優先利用。詳細は `.kiro/specs/event-router-platform/brief.md` と `.kiro/steering/` を参照。

## Introduction

本ドキュメントはイベントルータ基盤(以下「本基盤」)が満たすべき要件を、外部から観測可能な振る舞いとして定義する。本基盤は Azure DevOps Service Hook を起点に、認証 / 正規化 / 冪等化 / ルーティング解決 / buildspec の IaC 固定化 / 非同期化 / ジョブ実行ランナーの起動 / 失敗通知までを担う。

本基盤の利用者(観測者)は次の 3 種類である:

- **送信元**: Azure DevOps Service Hook(HTTP 応答コードを観測)。**本基盤の呼び出し元は Service Hook のみを想定し、それ以外の呼び出しを正規ユースケースとして扱わない**
- **Worker spec オーナー**: 後段の `pr-review-worker` ほか。本基盤から起動されるジョブの環境変数とメッセージスキーマを観測
- **運用者(SRE)**: 失敗通知、DLQ 滞留、メトリクス、処理結果ログを観測

ジョブ実行ランナーとして **AWS CodeBuild** を採用すること、および失敗用待機キューとして **DLQ** を備えることは roadmap.md / steering 側で確定済みの上位制約である。本要件書では、これらは設計選択ではなく前提として扱う。具体的な内部分割(Lambda の分離、キュー実装、dedup ストアの選定など)は design.md の責務とする。

## Boundary Context

- **In scope(本基盤が所有する振る舞い)**:
  - Service Hook の HTTPS 受信と共有シークレットによる認証
  - payload 正規化と共通メッセージスキーマ
  - `eventType → ジョブランナー(CodeBuild Project)識別子` のルーティング解決
  - buildspec を IaC によるジョブランナー定義に固定し、`StartBuild` 時の上書きを行わない
  - dedup キーによる多重配信抑止
  - 非同期キューを介した同期層と非同期層の分離
  - ジョブ実行ランナーの起動と環境変数の引き渡し
  - DLQ への失敗送出と失敗通知
  - 処理結果ログとメトリクスのエクスポート
  - 全 AWS リソースの IaC 化と再現可能なデプロイ
- **Out of scope(本基盤が所有しない振る舞い)**:
  - 個別 worker の処理本体(レビュー生成、Work Item 分析など)
  - ジョブ実行ランナーの **プロジェクト本体定義 / buildspec の中身**(各 worker spec が所有)
  - Azure DevOps API の呼び出し(コメント投稿、Work Item 更新は worker 側)
  - Claude API 呼び出し
  - Azure DevOps 側の Service Hook 登録手順自動化(運用ドキュメントの責務)
  - Bot 起因イベントの除外、自己起因ループ抑止(共有シークレットを保持する Service Hook のみが呼び出し元である前提のため、本基盤の責務外)
  - Service Hook 以外の呼び出し元(任意の HTTP クライアント、他の AWS イベント源)への防御的振る舞い
  - 観測ダッシュボード本実装、X-Ray / OTel 等の高度な分散トレース
- **Adjacent expectations(近接 spec/外部系への期待と提供)**:
  - **本基盤が外部に期待**: Azure DevOps が Service Hook を HTTPS で送出すること、Service Hook 設定で共有シークレットが正しく設定されていること、各 worker spec が「自身の `eventType` と CodeBuild プロジェクト識別子」の組をルーティング設定エントリとして提供すること、worker 側の CodeBuild プロジェクト本体(buildspec 参照を含む)は worker spec が CDK で作成しデプロイ済みであること
  - **本基盤が外部に提供**: 共通メッセージスキーマ、ジョブ起動時の環境変数規約、dedup の保証、失敗通知トピックの公開、DLQ メッセージの再投入手段
  - **共有 seam**: メッセージスキーマと環境変数規約。これらは本 spec が所有し、worker spec は受け手として整合させる

## Requirements

### Requirement 1: Webhook 受信と共有シークレット認証

**Objective:** Azure DevOps 管理者として、外部から不正な Webhook を持ち込まれず、共有シークレットを保持する正規の Service Hook のみを受け入れたい。なぜなら本基盤が任意のジョブ起動の入口になることを防ぐため。

#### Acceptance Criteria

1. When Azure DevOps Service Hook が HTTPS POST を本基盤エンドポイントに送ったとき、the イベントルータ基盤 shall 共有シークレットによって送信元を検証する
2. The イベントルータ基盤 shall 共有シークレットを Azure DevOps Service Hook 設定の HTTP ヘッダ または Basic 認証パスワードとして受け取り、サーバ側に保存された期待値と定数時間比較で照合する(具体的なヘッダ名・配送形式は design で確定)
3. If 共有シークレットの検証に失敗したとき、the イベントルータ基盤 shall HTTP 401 を返却し、後続の正規化・dedup・キュー投入・ジョブ起動を一切実行しない
4. If 受信した payload が JSON として不正、または `eventType` を含む必須フィールドを欠いているとき、the イベントルータ基盤 shall HTTP 400 を返却して処理を打ち切る
5. The イベントルータ基盤 shall HTTPS 以外のプロトコルでの受信を受け付けない
6. The イベントルータ基盤 shall 共有シークレットの実値を、コードリポジトリ・処理結果ログ・メトリクスのいずれにも一切含めない
7. The イベントルータ基盤 shall 共有シークレットの値変更を、コード変更を伴わず SSM Parameter Store のパラメータ更新だけで適用可能とする
8. The イベントルータ基盤 shall 認証成功した Webhook であっても、後続のルーティング解決および dedup 判定を経るまでジョブ起動を実行しない

### Requirement 2: イベント種別ルーティングと正規化

**Objective:** Worker spec オーナーとして、自分の `eventType` が確実に対応するジョブランナーへ到達することを保証してほしい。運用者として、ルーティング設定にない `eventType` が届いた場合の振る舞いが明確で予測可能であってほしい。

#### Acceptance Criteria

1. The イベントルータ基盤 shall コードに同梱された **ルーティング設定**(`eventType → ジョブランナー(CodeBuild Project)識別子` の写像)を保持し、これを唯一の経路解決源とする
2. When 認証成功した Webhook の `eventType` がルーティング設定に存在するとき、the イベントルータ基盤 shall その payload を共通正規化スキーマ(`eventType`、`organization`、`project`、リソース ID 群、相関 ID、受信時刻を含む)に変換する
3. If `eventType` がルーティング設定に存在しないとき、the イベントルータ基盤 shall HTTP 200 を返却し、処理結果ログに `rejected:not-routed` として記録し、ジョブ起動を行わない
4. The イベントルータ基盤 shall ルーティング設定を、Webhook payload を含む任意のクライアント入力から一切上書きされない不変な参照源として扱う

### Requirement 3: buildspec の IaC 固定化(`buildspecOverride` 不使用)

**Objective:** セキュリティ運用者として、Webhook payload や任意の runtime 入力を経路にした buildspec 注入(任意コード実行)を、共有シークレット認証の侵害ケースも含めて構造的に不可能にしたい。

#### Acceptance Criteria

1. The イベントルータ基盤 shall 各ジョブランナー(CodeBuild Project)の buildspec を IaC によるプロジェクト定義時にのみ確定する
2. The イベントルータ基盤 shall ジョブランナー起動時(`StartBuild` 呼び出し時)に `buildspecOverride` を含む buildspec 上書きパラメータを一切渡さない
3. The イベントルータ基盤 shall Webhook payload、Service Hook の任意フィールド、SSM Parameter Store の任意パラメータ、その他のクライアント入力を buildspec 決定の入力源として一切採用しない
4. The イベントルータ基盤 shall ジョブランナー起動時の上書きパラメータを、`projectName`(IaC 固定値)と `environmentVariablesOverride`(env vars のみ)に限定する
5. When ジョブランナーの buildspec を変更する必要があるとき、the イベントルータ基盤 shall worker のソースリポジトリ上の buildspec ファイル変更と CDK 再デプロイによってのみ反映する(運用画面・API 経由での動的変更を提供しない)

### Requirement 4: 重複排除(冪等性)

**Objective:** Worker 開発者として、同一 PR への連続 push などで同じイベントが多重配信されても、自分の処理が 1 回だけ起動されることを保証してほしい。

#### Acceptance Criteria

1. When 認証・ルーティング解決を通過したイベントを受信したとき、the イベントルータ基盤 shall 規定の dedup キー(PR 系: `repoId + prId + sourceCommit`、Work Item 系: `workItemId + rev`、その他種別: 該当する一意識別子の組合せ)を算出する
2. If 同じ dedup キーが未失効の状態で既に記録されているとき、the イベントルータ基盤 shall そのイベントをキューに投入せず、HTTP 200 を返却し、処理結果ログに `deduped` として記録する
3. When 新規の dedup キーで処理が始まるとき、the イベントルータ基盤 shall その記録に有効期限(TTL)を設定し、期限切れ後は同一キーの再処理を許可する
4. The イベントルータ基盤 shall dedup の判定を後続のキュー投入およびジョブ起動の前に行い、worker 側で dedup を再実装する必要をなくす

### Requirement 5: 非同期キューイングと応答時間

**Objective:** Service Hook 送信元として、本基盤の内部処理時間に左右されず、迅速に同期応答を受け取りたい。

#### Acceptance Criteria

1. When dedup を通過したイベントの正規化結果がキューに投入されたとき、the イベントルータ基盤 shall HTTP 200 を Service Hook 呼び出し元に返却する
2. The イベントルータ基盤 shall 認証から HTTP 応答までの所要時間を、p95 で 3 秒以内に収める
3. If キューへの投入が一過性で失敗したとき、the イベントルータ基盤 shall 規定回数まで自動的に再試行する
4. If 規定回数の再試行後もキューへの投入が失敗するとき、the イベントルータ基盤 shall HTTP 5xx を返却して Service Hook 側のリトライに委ねる
5. The イベントルータ基盤 shall ジョブの実処理(ジョブランナーでの実行)を同期応答の前に完了させない

### Requirement 6: ジョブ実行ランナーの起動

**Objective:** Worker spec オーナーとして、自分のジョブがルーティング解決結果に従って正しく起動され、規定の環境変数を受け取れることを保証してほしい。

#### Acceptance Criteria

1. When キューから正規化済みイベントを取り出したとき、the イベントルータ基盤 shall ルーティング解決結果が指すジョブランナーを起動する
2. The イベントルータ基盤 shall 起動するジョブに対し、最低限以下の環境変数を渡す: `EVENT_TYPE`, `AZURE_ORG`, `AZURE_PROJECT`, `CORRELATION_ID`、および payload に応じたリソース ID(PR 系: `REPOSITORY_ID`, `PR_ID`, `SOURCE_COMMIT`、Work Item 系: `WORK_ITEM_ID`, `WORK_ITEM_REV`)
3. If ジョブランナーの起動操作がスロットルや一過性エラーで失敗したとき、the イベントルータ基盤 shall キューメッセージの可視性を維持して規定回数まで再試行する
4. If 規定回数の再試行後もジョブ起動が失敗するとき、the イベントルータ基盤 shall そのメッセージを DLQ に送出する
5. The イベントルータ基盤 shall 各 `eventType` のジョブランナー実体(IAM ロール、タイムアウト、コンピュート、Secrets スコープ)を独立に紐付けることを許容する(具体的紐付けは design で確定)

### Requirement 7: DLQ と失敗通知

**Objective:** SRE/運用者として、本基盤を通る処理の失敗を漏らさず検知し、調査と再投入を行えるようにしたい。

#### Acceptance Criteria

1. When 任意のメッセージが DLQ に送出されたとき、the イベントルータ基盤 shall 失敗通知用の通知トピックにイベントを発火する
2. The イベントルータ基盤 shall DLQ に滞留する各メッセージから、最低限以下の情報を取得可能とする: `eventType`、リソース ID、`CORRELATION_ID`、最終失敗理由、最終試行時刻
3. While DLQ にメッセージが滞留しているとき、the イベントルータ基盤 shall 滞留件数のメトリクスを継続的にエクスポートする
4. The イベントルータ基盤 shall DLQ メッセージを運用者の操作で再投入する手段を提供する(具体的手段は design で確定)
5. The イベントルータ基盤 shall 失敗通知トピックの購読(メール、Slack 連携、PagerDuty 等)を本基盤の責務外とし、トピックの公開のみを保証する

### Requirement 8: 処理結果の観測性

**Objective:** 運用者として、各イベントが「成功 / dedup 弾き / ルーティング設定外で破棄 / 認証拒否 / 不正 payload / 失敗」のどれに分類されたかを後から追跡できるようにしたい。

#### Acceptance Criteria

1. When 受信した Webhook の処理結果が認証・ルーティング解決・dedup の各段階で確定したとき、the イベントルータ基盤 shall 以下を処理結果ログに記録する: 結果分類(`accepted`、`deduped`、`rejected:not-routed`、`rejected:auth`、`rejected:bad-request`)、`eventType`、リソース ID、受信時刻、`CORRELATION_ID`
2. When ジョブ起動が成功または失敗したとき、the イベントルータ基盤 shall その結末を同一の `CORRELATION_ID` で処理結果ログに追記する
3. The イベントルータ基盤 shall 受信件数 / dedup 件数 / 起動成功件数 / 起動失敗件数 / DLQ 滞留件数のメトリクスをエクスポートする
4. The イベントルータ基盤 shall シークレット(共有シークレット、PAT 値、payload 内のトークン等)を処理結果ログとメトリクスに一切含めない

### Requirement 9: 性能とスケール

**Objective:** プロジェクト全体で想定する負荷帯(Phase 1: 100 events/min 以下、PR 系: 30 events/min 以下)に余裕を持って耐える。

#### Acceptance Criteria

1. The イベントルータ基盤 shall ピーク 100 events/min の到来時、認証から HTTP 応答までのエラー率を 1% 以下に維持する
2. While 受信レートが想定上限を超過しているとき、the イベントルータ基盤 shall 非同期キューによるバッファリングで同期応答時間の劣化を最小限に抑える
3. If ジョブランナーの同時実行クォータに達したとき、the イベントルータ基盤 shall 受信したイベントをキューで保持し、クォータ復旧後に順次起動する
4. The イベントルータ基盤 shall 同一 dedup キーへの大量重複到来(バースト)を、後続のジョブ起動を 1 回に抑えて吸収する

### Requirement 10: デプロイと環境制約

**Objective:** インフラオーナーとして、IaC で再現可能にデプロイ・破棄でき、設定値とシークレットの管理面が一元化され、変更履歴がコードで追える状態にしたい。

#### Acceptance Criteria

1. The イベントルータ基盤 shall すべての AWS リソース(API ゲートウェイ、ジョブ起動用関数、キュー、DLQ、dedup ストア、通知トピック)をリポジトリ内の IaC 定義のみから作成可能とする
2. The イベントルータ基盤 shall 単一 AWS アカウント・単一リージョン構成でデプロイ可能とする
3. The イベントルータ基盤 shall 環境変数および機微値(Webhook 共有シークレット、Azure DevOps PAT、ルーティング設定が参照する外部エンドポイント、ジョブ起動先プロジェクト名・buildspec 参照などの設定値)を **AWS Systems Manager Parameter Store(以下 SSM Parameter Store)** で一元管理し、コードリポジトリに値を含めない
4. The イベントルータ基盤 shall 機微値(共有シークレット、PAT 等)を SSM Parameter Store の `SecureString` 型(KMS 暗号化)で保存し、平文 `String` 型での保存を許容しない
5. The イベントルータ基盤 shall SSM Parameter Store のパラメータパスを環境ごとに分離する(例: `/event-router/{env}/...` の階層命名で dev / staging / prod を分ける)
6. When SSM Parameter Store 上のパラメータ値が更新されたとき、the イベントルータ基盤 shall 値の参照側コンポーネントの再起動・再デプロイの要否を運用者に明示する(具体的伝達方法は design で確定)
7. The イベントルータ基盤 shall ジョブ起動用関数およびジョブランナーに対し、必要な SSM Parameter Store パスへの読み取り権限のみを最小権限で付与する
8. When 既存環境に対し IaC 定義を変更して再デプロイしたとき、the イベントルータ基盤 shall 既存の dedup 記録および DLQ メッセージを破壊しない
9. The イベントルータ基盤 shall 開発・ステージング・本番に相当する複数環境を、同一 IaC から SSM Parameter Store のパス差分だけで構成可能とする

### Requirement 11: 拡張性(Worker 追加への対応)

**Objective:** Worker spec オーナーとして、新しいイベント種別と worker をルーティング設定の追加だけで投入できるようにしたい。

#### Acceptance Criteria

1. When 新しい `eventType` と対応するジョブランナー(CodeBuild Project)識別子がルーティング設定に追加され、対応するジョブランナー(buildspec を含むプロジェクト定義)が IaC 経由でデプロイ済みとなった上で再デプロイされたとき、the イベントルータ基盤 shall 既存ルートに影響を与えずその種別を受け付け、対応するジョブを起動する
2. The イベントルータ基盤 shall 各 `eventType` に対し、ジョブランナーの IAM ロール・タイムアウト・コンピュート・Secrets スコープを独立に割り当てることを許容する
3. Where 新規 worker 種別の Webhook payload に共通正規化スキーマで取り扱えないフィールドが含まれるとき、the イベントルータ基盤 shall その種別の正規化処理をルーティング設定エントリと一緒に追加可能とする
4. The イベントルータ基盤 shall 既存の `eventType` への Worker 追加・差し替えで、共通メッセージスキーマや環境変数規約の後方互換を破壊しない
