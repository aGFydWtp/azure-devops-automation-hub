# Technology Stack

## Architecture

イベント駆動型の単方向パイプライン(Approach A: Lambda + SQS + Dispatcher)。Webhook を受ける薄い同期層と、実処理を担う非同期 CodeBuild 層を明確に分離する。

```
Azure DevOps Service Hook
  → API Gateway (HTTP API)
  → Router Lambda     (認証 / 正規化 / dedup / allowlist / SQS 投入)
  → SQS (+ DLQ)
  → Dispatcher Lambda (SQS event source)  → CodeBuild StartBuild
  → CodeBuild Project (種別ごと)
  → Azure DevOps API への結果反映 (PR comment / Work Item update)
```

**設計原則**: 同期層は軽く、責務はルーティングのみ。Claude 呼び出しや重い解析は CodeBuild 側で完結させる。SQS が同期層と非同期層の唯一の境界。

## Core Technologies

- **Language**: TypeScript (strict)
- **Runtime**: **Node.js 24**(Lambda・CodeBuild 双方)。Node.js 20 は 2026-04-30 EOL 済、22 は LTS だが本プロジェクトは新 LTS の 24 を採用
- **Cloud**: AWS のみ。マルチクラウド対応は対象外
- **IaC**: AWS CDK v2 (`aws-cdk-lib >= 2.233`)
- **API Framework (Router Lambda)**: **Hono >= 4.12.16**(`hono/aws-lambda` アダプタ)。Dependabot / Renovate で追従。`serveStatic`/`toSSG`/`ipRestriction`/JSX/`setCookie` は本サービスでは使用しない(過去 CVE の影響面の縮小目的)
- **参考**: `https://hono.dev/llms.txt`

## Key AWS Services

- **API Gateway** — Service Hook の HTTPS 受け口
- **Lambda** — Router、Build Dispatcher
- **SQS** — 非同期化と DLQ。バックプレッシャ吸収
- **CodeBuild** — 実処理ランナー。Project は処理種別ごとに分けるのが既定方針
- **DynamoDB** — `dedupeKey` 記録、処理結果ログ
- **Systems Manager Parameter Store (SSM)** — 環境変数 / 機微値の一元管理。機微値は `SecureString` 型(KMS 暗号化)、設定値は `String` 型。パラメータパスは `/event-router/{env}/...` で環境分離。Secrets Manager は本プロジェクトでは使わない
- **EventBridge / SNS** — 失敗時通知や将来の拡張ハブ(導入は後フェーズで判断)

## Key Technical Decisions

### CodeBuild Project の分割方針(確定: 分ける)
イベント種別ごとに CodeBuild Project を分ける。理由は IAM・Secrets・タイムアウト・Compute を処理単位で分離できるため。**共通 Runner + `buildspecOverride` 切り替え方式は採用しない**(下記 buildspec の IaC 固定化と一体の決定)。

### buildspec の IaC 固定化(`buildspecOverride` 不使用)
各 CodeBuild Project の buildspec は **CDK でプロジェクト定義時に固定**する(典型: worker のソースリポジトリ内 `buildspecs/<event>.yml` を Project の `source.buildSpec` として wire、または CDK インライン)。Router/Dispatcher 側のルーティング設定は `eventType → projectName` のみを保持し、buildspec への参照を持たない。Dispatcher Lambda は `StartBuild` を `projectName` + `environmentVariablesOverride` のみで呼び出し、`buildspecOverride` を一切渡さない。これにより Webhook payload や任意 runtime 入力経由での buildspec 注入経路を構造的に閉じる。buildspec の変更は worker のソースリポジトリ更新 + CDK 再デプロイのみで行う。

### 重複排除キー
PR: `repoId + prId + sourceCommit` / Work Item: `workItemId + rev` を `dedupeKey` として DynamoDB に記録し、重複は CodeBuild 起動前に弾く。実装は **AWS Lambda Powertools for TypeScript の Idempotency utility**(DynamoDB + TTL ベース)を第一候補とし、独自実装は最後の手段。

### MCP / Skill の活用 (CLAUDE.md より)
AWS 関連の作業では `aws-core` skill 群と AWS MCP を優先利用する。生 SDK 例より skill 内の検証済みパターンを採用する。

## Development Standards

### Type Safety
- TypeScript strict mode
- `any` 禁止。外部 payload は zod などで境界バリデーション
- AWS SDK は v3 (`@aws-sdk/client-*`) を使用

### Code Quality
- **Biome** を lint + formatter として採用(ESLint + Prettier は使わない)。リポジトリルートに単一の `biome.json` を置き、全 package で共有する
- import 整列・未使用変数検出・スタイル整形は Biome に統一。CI の必須ゲートは `biome check`(lint + format 検証)+ `tsc --noEmit`
- 1 worker = 1 ディレクトリの境界を尊重し、worker 間のコード共有は最小限の `shared/` パッケージ経由のみ
- パッケージマネージャは **pnpm**(`pnpm-workspace.yaml` を SoT)。`engines.packageManager` で pnpm を pin して再現性を確保する

### Testing
- Router Lambda: ユニットテスト必須(認証 / dedup / allowlist 分岐)
- Worker: スモークテスト + Azure DevOps API モック
- 統合テストは LocalStack または `aws-sdk-client-mock` で実施
- カバレッジ目標は MVP では未設定。Phase 1 完了時に再評価

## Development Environment

### Required Tools
- Node.js 24
- AWS CDK CLI v2
- AWS CLI v2(プロファイル前提)
- esbuild(Lambda バンドル)
- Biome(lint + formatter)

### Common Commands
```bash
# Dev (router lambda local): npm run dev:router
# Build all:                  npm run build
# CDK deploy:                 npx cdk deploy --all
# Test:                       npm test
# Lint + format check (CI):   npx biome check .
# Format write:               npx biome format --write .
# Lint fix:                   npx biome lint --write .
```

## 未確定 / 後続フェーズで決定

- EventBridge を主軸ハブに置き換えるか(現状は SQS 主軸の Approach A 確定。archive/replay 要件が出たら EventBridge への移行を検討)
- 監視: CloudWatch Logs + メトリクスで足りるか、X-Ray / OTel まで入れるか
- 認証方式: **共有シークレットで確定**。配送形式(独自 HTTP ヘッダ / Basic 認証パスワード)は spec design で確定
- CodeBuild 同時実行クォータ: 立ち上げ時に Service Quotas で実値を確認し、必要に応じて引き上げ申請

---
_「全依存」ではなく開発判断に効く規約と方針を記録する_
