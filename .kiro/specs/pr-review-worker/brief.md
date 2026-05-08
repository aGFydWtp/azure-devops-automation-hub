# Brief: pr-review-worker

## Problem

Azure DevOps の Pull Request レビューが手動依存で、(1) レビュー観点の漏れ(命名・テスト不足・既存パターン違反など)、(2) レビュアー不在時の停滞、(3) 一次フィルタとして機械的にチェックできる項目が人手に流れることによる消耗が発生している。Phase 1 として PR の自動一次レビューを導入し、人間レビュアーの判断負荷を下げたい。

## Current State

グリーンフィールド。`event-router-platform`(同時並行 spec)が SQS までの基盤を提供する前提で、PR レビュー処理本体は未実装。

## Desired Outcome

- `git.pullrequest.created` および `git.pullrequest.updated` で PR レビュー処理が CodeBuild 上で起動し、5 分以内に PR 全体コメントが投稿される
- コメント内容: 機械的に拾えるレビュー観点(変更概要要約、潜在問題、テスト追加の有無、既存パターンとの整合性)を Claude が出力した自然文
- 同一 PR の連続 push に対しては基盤側 dedup により最新コミットのみ評価される
- レビュー失敗時(Claude API エラー、Azure API エラー)は CodeBuild ログに残り、DLQ 経由で再送が試みられる
- 縦スライス完成により、基盤(`event-router-platform`)の実運用検証も同時に完了する

## Approach

CodeBuild ジョブとして worker を実行し、内部で以下を順に行う:

1. `EVENT_TYPE` / `REPOSITORY_ID` / `PR_ID` / `SOURCE_COMMIT` を環境変数から受け取る(基盤側規約)
2. Azure DevOps API で PR 情報と diff を取得(必要であれば repo を浅くクローン)
3. Claude API を呼び出し、レビューコメント本文を生成
4. Azure DevOps API で PR 全体コメントとして投稿
5. 結果を DynamoDB(基盤側ログテーブル)に書き込む

CodeBuild Project は本 worker 専用に CDK で定義し、IAM ロールは Azure Repos read + comment 権限と Secrets Manager(Azure PAT)read のみに絞る。buildspec は `buildspecs/pr-review.yml` に置き、Router 側 allowlist から S3 ARN で参照される。

## Scope

- **In**:
  - `pr-review` 専用 CodeBuild Project(CDK 定義、IAM ロール、Secrets 参照、タイムアウト・コンピュート設定)
  - `buildspecs/pr-review.yml`(allowlist 参照先)
  - `workers/pr-review/` パッケージ(`index.ts` / `clone-repo.ts` / `run-claude-review.ts` / `post-pr-comment.ts`)
  - Azure DevOps PAT の Secrets Manager 登録手順とエントリ
  - Claude API 呼び出し(モデル選択、プロンプト、レート制御)
  - PR 全体コメント投稿(1 PR 1 コメント、再投稿時は更新ではなく新規追加で可)
  - 単体テスト(Azure / Claude API はモック)+ スモーク用の固定 PR でのドライラン手順
- **Out**:
  - PR の approval / blocking / require changes の制御(コメント投稿のみ)
  - ファイル単位 / 行単位コメント(まずは全体コメント)
  - 複数モデル併用や A/B
  - WorkItem 系処理(Phase 2/3 の別 spec)
  - Webhook 受信、ルーティング、dedup、SQS、Dispatcher(`event-router-platform` が所有)

## Boundary Candidates

- **インフラ層**: CodeBuild Project + IAM(CDK)
- **buildspec 層**: 起動シーケンス(`npm ci` → worker エントリ実行)
- **worker コア**: PR データ取得 → Claude 呼び出し → コメント投稿の純粋ロジック
- **Azure DevOps API クライアント**: 認証、PR 情報取得、コメント投稿の薄いラッパー(将来 `shared/` 候補)
- **Claude API クライアント**: モデル指定、プロンプト組み立て、レスポンス取り出し

## Out of Boundary

- Router Lambda、SQS、Dispatcher Lambda、DynamoDB dedup テーブル(`event-router-platform` が所有)
- Azure DevOps 側の Service Hook 設定(運用ドキュメント側)
- Phase 2/3 の WorkItem 系処理
- Web UI、レビュー履歴閲覧

## Upstream / Downstream

- **Upstream**:
  - `event-router-platform` の SQS メッセージスキーマと CodeBuild 起動時の環境変数規約
  - Azure DevOps PR API
  - Claude API
- **Downstream**:
  - 直接の依存先なし(Phase 1 縦スライスの末端)
  - Phase 2/3 worker は本 spec のテンプレートとして利用される(Azure DevOps API クライアントの共通化判断は Phase 2 着手時に行う)

## Existing Spec Touchpoints

- **Extends**: なし(初回 spec)
- **Adjacent**: `event-router-platform` と並行作成。SQS メッセージスキーマと CodeBuild 起動環境変数の規約変更が起きたら本 spec の design / impl も追従する

## Constraints

- **Tech**: Node.js 24 / TypeScript strict / AWS SDK JS v3 / CDK v2 / Biome(lint + formatter)
- **負荷想定**: <30 PR events/min(基盤想定の一部)
- **タイムアウト**: 1 ジョブ 10 分以内(Claude API 呼び出し含む)
- **冪等性**: 基盤の dedup に依存する(worker 内では dedup を再実装しない)
- **Negotiable / design 段階で確定**: Claude モデル選定、プロンプト方針、レビュー対象 diff サイズの上限処理(超大 PR 時の打ち切り戦略)
- **AWS 操作**: aws-core skill 群と AWS MCP を優先利用
