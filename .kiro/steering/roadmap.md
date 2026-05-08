# Roadmap

## Overview

Azure DevOps Service Hooks のイベントを起点に、AWS 上の CodeBuild 経由で自動化処理(PR レビュー、WorkItem 分析など)を実行する汎用イベント駆動基盤を、段階的に構築する。Phase 1 では PR レビュー縦スライスを通し、Phase 2/3 で WorkItem 系処理を追加して基盤を再利用する。

## Approach Decision

- **Chosen**: **Approach A — Lambda + SQS + Dispatcher**
  - Service Hook → API GW → Router Lambda → SQS(+ DLQ)→ Dispatcher Lambda → CodeBuild StartBuild
  - 同期層(認証 / 正規化 / dedup / allowlist)と非同期層(CodeBuild 起動と実処理)を SQS 境界で完全分離
- **Why**:
  - feature.md の「汎用基盤として入れておきたいもの」(SQS / DLQ / 同時実行制御 / 失敗時通知)を素直に満たせる
  - steering の「同期層 / 非同期処理 / インフラ三分割」哲学(structure.md)とそのまま整合
  - `event-router-platform` の責務を「Router 〜 SQS 投入まで」に切れ、各 worker spec が「CodeBuild Project + buildspec + worker コード」だけに集中できる
  - 後で EventBridge 主軸に移行する場合も SQS をバスに差し替える単方向移行で済む
- **Rejected alternatives**:
  - **EventBridge 主軸 + ターゲット直結**: 拡張性は高いが、ルーティングロジックがコードと EventBridge ルールに分散して allowlist が単一信頼点でなくなる。archive/replay 要件が出てから移行する選択肢として残す
  - **Lambda 単段 + DynamoDB 条件書き込み**: 最小構成だが DLQ もバックプレッシャもなく、CodeBuild クォータ枯渇で詰まる。汎用基盤の設計としては機能不足

## Scope

- **In(プロジェクト全体)**:
  - Phase 1(本ロードマップで spec 化): Webhook 受口 + ルーティング基盤 + PR レビュー縦スライス
  - Phase 2/3(将来 spec 化): WorkItem triage、WorkItem 状態遷移チェック
  - 共通要件: Webhook 認証(共有シークレット)/ dedup / allowlist / DLQ / 同時実行制御 / 処理結果記録 / 失敗時通知
  - 呼び出し元: Azure DevOps Service Hook のみを想定。Bot 起因イベントの除外や任意 HTTP クライアント防御は対象外
- **Out**:
  - Azure DevOps 側の Service Hook 設定自動化(手動セットアップを前提にする)
  - マルチクラウド / マルチリージョン展開
  - 管理 UI、ダッシュボード(Phase 4 以降の判断)
  - PR の approval / blocking 制御(コメント投稿に留める)

## Constraints

- **技術スタック**: TypeScript / Node.js 24 / Hono >= 4.12.16 / AWS CDK v2 / AWS SDK JS v3 / Biome(lint + formatter)。詳細は steering tech.md 参照
- **デプロイ単位**: 単一 AWS アカウント / 単一リージョンを前提
- **負荷想定**: <100 events/min(SQS による吸収で十分)
- **CodeBuild Project 分割方針**: イベント種別ごとに分ける(IAM/Secrets/タイムアウトの分離目的)
- **buildspec allowlist**: Router Lambda の `route-table.ts` をルーティング判断の単一信頼点とする

## Boundary Strategy

- **Why this split**:
  - `event-router-platform` は「どのイベントが来てもまず通る共通基盤」で、worker 追加と独立に進化させたい部分
  - `pr-review-worker` は「PR レビューという縦スライスを最後まで通す」スコープで、基盤の動作確認も兼ねる
  - 2 spec 構成にすることで、基盤側のリリースを worker 完成前に検証できる(モックワーカーで疎通確認可能)
- **Shared seams to watch**:
  - **SQS メッセージスキーマ**: Router 側で確定した正規化済みイベント形式を、worker 側が消費する。スキーマは `shared/` に型として置き、Router と Dispatcher の両方が依存する
  - **CodeBuild 起動の環境変数規約**: `EVENT_TYPE`、`AZURE_ORG`、`AZURE_PROJECT`、リソース ID 群の命名は基盤側で定義し、worker 側はそれを消費する
  - **DynamoDB dedup テーブル**: 基盤が所有し worker は触らない。worker 側は dedup を再実装しない

## Specs (dependency order)

- [ ] event-router-platform -- API GW + Router Lambda + SQS + DLQ + Dispatcher Lambda + DynamoDB(dedup)+ Webhook 認証 + allowlist + CDK 基盤一式. Dependencies: none
- [ ] pr-review-worker -- PR 作成/更新で Claude を呼び CodeBuild 上でレビューを実行、PR 全体コメントとして投稿する縦スライス. Dependencies: event-router-platform

## Future Phases (not yet spec'd)

Phase 1 が安定運用に入った段階で以下を spec 化する。それまでは roadmap に記録のみ。

- **Phase 2: workitem-triage-worker** -- `workitem.created` を受け取り、受け入れ条件 / 再現手順 / 担当領域 / 優先度の不足を分析して Work Item にコメントする
- **Phase 3: workitem-update-analyzer** -- `workitem.updated` の特定状態遷移(例: Ready for Dev)時に要件不足を検査してコメントする
