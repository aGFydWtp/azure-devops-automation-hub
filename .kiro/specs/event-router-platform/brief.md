# Brief: event-router-platform

## Problem

Azure DevOps の各種 Service Hook イベント(PR、Work Item、Build、Release)を AWS 側で安全・冪等に受け取り、イベント種別ごとに適切な処理ランナーへ振り分ける共通基盤が存在しない。各処理 worker が個別に Webhook を受けて認証・dedup・allowlist を実装すると、(1) 認証ロジックの重複と漏れ、(2) dedup 不整合による多重実行、(3) buildspec 動的指定による任意コード実行リスクが発生する。呼び出し元は Azure DevOps Service Hook のみを想定する(Bot 起因イベントの除外などは過剰な防御として実装しない)。

## Current State

グリーンフィールド。`feature.md` に設計案、`.kiro/steering/` に方針(Approach A 確定、Node.js 24 / Hono 4.12.16+ / CDK v2 / Biome)があるのみで、AWS リソースもコードも存在しない。

## Desired Outcome

- Azure DevOps Service Hook が AWS の HTTP エンドポイントへ POST されると、Router Lambda が以下を実行する(呼び出し元は Service Hook のみを想定):
  1. 共有シークレット検証
  2. payload を共通スキーマへ正規化
  3. `dedupeKey` で DynamoDB に冪等記録(衝突時は 200 OK で no-op)
  4. ルーティング設定で `eventType → CodeBuild Project 識別子` を解決(buildspec はプロジェクト定義に IaC 固定、Router/Dispatcher は buildspec 参照を保持しない)
  5. SQS にエンキュー
- Dispatcher Lambda は `StartBuild` を `projectName` + `environmentVariablesOverride` のみで呼び出し、**`buildspecOverride` は使用しない**
- SQS の DLQ が用意され、Dispatcher Lambda が SQS イベントソースから消費して `CodeBuild.StartBuild` を実行する
- 同時実行は CodeBuild 側のクォータと SQS バッチサイズで抑制される
- 処理結果(成功 / 失敗 / dedup 弾かれ)が DynamoDB に記録される
- 失敗時に DLQ → 通知(SNS or EventBridge)が発火する
- これらが CDK で記述・デプロイされる

## Approach

**Approach A: Lambda + SQS + Dispatcher Lambda**(roadmap.md に詳細)

- Router Lambda: Hono + `hono/aws-lambda` で実装。認証→正規化→dedup→allowlist→SQS 投入の薄い同期処理
- Dispatcher Lambda: SQS イベントソースで起動、`StartBuild` を呼ぶだけの単機能
- dedup: AWS Lambda Powertools for TypeScript の Idempotency utility(DynamoDB + TTL)
- ルーティング設定: `route-table.ts` にコード同梱の固定マップ(`eventType → projectName`)。Webhook payload を含む外部入力を経路解決の入力源として信頼しない。buildspec はマップに含めず、各 worker spec が CDK で CodeBuild Project に固定する
- IaC: CDK v2 で `WebhookStack`(API GW + Router + SQS + DLQ + Dispatcher)+ `StorageStack`(DynamoDB + Secrets 参照)を分離

## Scope

- **In**:
  - API Gateway(HTTP API)エンドポイント
  - Router Lambda(認証 / 正規化 / dedup / allowlist / SQS 投入)
  - SQS + DLQ
  - Dispatcher Lambda(SQS → CodeBuild StartBuild)
  - DynamoDB(dedup テーブル + 処理結果ログテーブル)
  - SSM Parameter Store 参照規約(共有シークレット・PAT・設定値の格納先 / パス命名 / `SecureString` 強制 / IAM 最小権限を含む。値の中身は基盤側コードでは扱わず、worker 側 IAM が必要なパスのみ読み取る前提)
  - 失敗通知の SNS トピック(購読は別途)
  - CDK スタック群と統合テスト(`aws-sdk-client-mock` ベース)
  - 基盤側のスモークテスト(モック worker で疎通確認)
- **Out**:
  - 個別 worker の実処理(PR レビュー、WorkItem 分析など)
  - CodeBuild Project 自体の定義(各 worker spec が所有)
  - buildspec の中身(各 worker spec が所有)
  - Azure DevOps 側 Service Hook 登録手順の自動化(運用ドキュメントに留める)
  - 監視ダッシュボード、CloudWatch アラーム本実装(最低限の DLQ アラームのみ)

## Boundary Candidates

- **Webhook ingress**: API GW + Router Lambda(認証と payload 受信)
- **正規化と dedup**: Router 内部の純粋ロジック(payload 形 → 共通スキーマ、`dedupeKey` 算出)
- **ルーティング決定**: `route-table.ts` のルーティング設定 + 解決関数(buildspec ソース限定の信頼境界)
- **非同期境界**: SQS スキーマと DLQ
- **CodeBuild 起動**: Dispatcher Lambda(StartBuild 呼び出しと環境変数組み立て)

## Out of Boundary

- 個別 worker の実装、buildspec ファイルの中身、CodeBuild Project の作成(各 worker spec が所有)
- Azure DevOps API の呼び出しコード(コメント投稿、Work Item 更新は worker 側責務)
- Claude API の呼び出し(全部 worker 側)
- 観測性ツールの導入(X-Ray / OTel / ダッシュボードは別判断)

## Upstream / Downstream

- **Upstream**:
  - Azure DevOps Service Hooks(設定は手動)
  - AWS アカウント(単一アカウント / 単一リージョン)
- **Downstream**:
  - `pr-review-worker`(Phase 1)
  - `workitem-triage-worker`(Phase 2、未着手)
  - `workitem-update-analyzer`(Phase 3、未着手)

## Existing Spec Touchpoints

- **Extends**: なし(初回 spec)
- **Adjacent**: `pr-review-worker` が同時に作られる。共有 seams は SQS メッセージスキーマと CodeBuild 起動時の環境変数規約。これらは本 spec が定義し、worker 側が消費する関係

## Constraints

- **Tech**: Node.js 24 / Hono >= 4.12.16(CVE 修正済み)/ AWS CDK v2(`aws-cdk-lib >= 2.233`) / AWS SDK JS v3 / TypeScript strict / Biome(lint + formatter)
- **buildspec 参照**: S3 ARN 形式(`arn:aws:s3:::bucket/path/buildspec.yml`)、CodeBuild と同一リージョン
- **認証方式**: 共有シークレット固定。具体的なヘッダ名 / 配送形式(HTTP ヘッダ or Basic 認証パスワード)は design で確定
- **負荷想定**: <100 events/min。SQS バッチサイズと Dispatcher 並列度はこのレンジで設計
- **AWS 操作**: aws-core skill 群と AWS MCP を優先利用(steering tech.md より)
