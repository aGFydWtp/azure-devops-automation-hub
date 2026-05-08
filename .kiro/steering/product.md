# Product Overview

Azure DevOps Service Hooks のイベントを起点に、AWS 上の CodeBuild ジョブとして自動化処理(PR レビュー、Work Item 分析、ドキュメント生成など)を実行する汎用イベント駆動基盤。Azure DevOps 側は変更せず、Webhook を AWS で受けて処理を委譲する形を取る。

## Core Capabilities

- **イベントルーティング**: Service Hook の各種イベント (`git.pullrequest.*`, `workitem.*`, `build.complete` 等) を種別ごとに分離して受信し、対応する処理に振り分ける
- **CodeBuild ベースの処理実行**: 重い・長時間・Claude を伴う処理を CodeBuild 側で実行し、Webhook 受信側を軽く保つ
- **イベント単位の責務分離**: 処理ごとに CodeBuild Project / IAM / Secrets / 環境変数を分けることを前提とし、PR 系処理と Work Item 系処理が同じロールを共有しない
- **冪等性保証**: イベントの重複配信(同一 PR への push 連発、再送など)を `dedupeKey` で除外
- **安全な buildspec 運用**: イベント payload から buildspec を動的指定させず、ルーター側 allowlist でのみ実行を許可する

## Target Use Cases

- **PR レビュー (Phase 1)**: PR 作成/更新で Claude にレビューさせ、PR 全体コメントとして投稿
- **Work Item triage (Phase 2)**: Work Item 作成時に内容を分析し、受け入れ条件・再現手順・担当領域・優先度などの不足をコメント
- **Work Item 状態遷移チェック (Phase 3)**: 「Ready for Dev」など特定遷移時に要件不足を検査
- **将来拡張**: ticket triage、docs generation、Build 完了起点の通知/タグ付け

## Value Proposition

- **段階導入が可能**: Phase 1 → Phase 2 → Phase 3 と processing を増やしても、共通基盤(ルーター・キュー・dedup)を作り直す必要がない
- **責務分離による安全性**: イベント種別ごとに CodeBuild Project と IAM が分かれているため、PR コメント権限と Boards 編集権限が混ざらない
- **障害分離**: SQS + DLQ + 個別の CodeBuild により、特定処理の失敗が他のイベント処理を止めない
- **運用観測性の前提組込**: 重複排除キー・処理結果の記録・失敗時通知を最初から組み込み、後付けの観測性追加コストを下げる

---
_詳細な機能リストではなく、このプロダクトがなぜ存在するかと何を担うかに焦点を絞る_
