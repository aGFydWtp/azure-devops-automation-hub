# Project Structure

## Organization Philosophy

**「同期層 / 非同期処理 / インフラ」の三分割 + 「処理種別ごとの worker 分離」**。共通基盤(Router、CDK スタック、buildspec の allowlist)は中央で管理し、イベント種別固有の処理はそれぞれ独立した worker ディレクトリに閉じる。worker 同士は直接依存しない。

このプロジェクトは pnpm workspaces ベースのモノレポを想定する(各 worker / lambda が個別の package を持つ。`pnpm-workspace.yaml` がパッケージリストの SoT)。

## Directory Patterns

### Infrastructure (`infra/cdk/`)
**Purpose**: AWS リソース定義(API GW、Lambda、SQS、CodeBuild Project、DynamoDB、IAM)を CDK で記述する。
**Pattern**: スタックは責務単位で分割する。
- `webhook-stack.ts` — API GW + Router Lambda + SQS + DLQ
- `codebuild-stack.ts` — イベント種別ごとの CodeBuild Project と IAM ロール
- `storage-stack.ts` — DynamoDB(dedupe / 処理結果)、Secrets Manager 参照

### Router Lambda (`lambda/router/`)
**Purpose**: Service Hook を受けて、認証・正規化・dedup・allowlist 解決・CodeBuild 起動を行う薄い同期処理。
**Pattern**: 1 ハンドラ = 1 ファイル。副作用と純粋ロジックを分ける。
- `src/handler.ts` — エントリポイント(Hono ベース)
- `src/normalize-azure-event.ts` — Service Hook payload の正規化
- `src/route-table.ts` — `eventType → { projectName, buildspec }` の allowlist
- `src/start-codebuild.ts` — 起動の薄いラッパー

### Buildspecs (`buildspecs/`)
**Purpose**: CodeBuild が読み取る buildspec の **唯一の正本置き場**。Router Lambda の allowlist が指す先と一致させる。
**Pattern**: ファイル名はイベント種別と 1:1 対応。
- `pr-review.yml` / `workitem-created.yml` / `workitem-updated.yml` / ...

### Workers (`workers/<event-type>/`)
**Purpose**: CodeBuild から呼び出される、イベント種別固有の実処理。
**Pattern**: 1 worker = 1 ディレクトリ = 1 package。worker 間の直接 import は禁止。
- `workers/pr-review/src/` — PR レビュー実処理(Claude 呼び出し、PR コメント投稿)
- `workers/workitem-created/src/` — Work Item 内容分析と不足項目コメント

### Shared (`shared/`) — 必要になってから作る
**Purpose**: 複数 worker / lambda で共有される **境界の確定した** ユーティリティ(Azure DevOps API クライアント、型定義、共通ロガー)。
**Pattern**: 「2 箇所で同じものを書いた瞬間」に切り出す。先回り抽象は禁止。

### Specs (`.kiro/specs/`)
Kiro spec の保管先。`brief.md` / `requirements.md` / `design.md` / `tasks.md` が標準セット。

## Naming Conventions

- **Files**: `kebab-case.ts`(例: `normalize-azure-event.ts`)
- **Directories**: `kebab-case`(例: `workers/pr-review/`)
- **TypeScript symbols**:
  - 関数 / 変数: `camelCase`
  - 型 / クラス / インターフェース: `PascalCase`
  - 定数(モジュール定数): `UPPER_SNAKE_CASE`
- **CDK スタック / コンストラクト**: `PascalCase`(例: `WebhookStack`, `RouterFunction`)
- **CodeBuild Project 名**: `kebab-case` で `<event-domain>-<role>` 形式(例: `pr-review-runner`, `workitem-triage-runner`)
- **イベント種別キー**: Service Hook の eventType をそのまま採用(例: `git.pullrequest.created`)。独自エイリアスを作らない

## Import Organization

```typescript
// 1. Node 標準 / AWS SDK
import { SQSClient } from '@aws-sdk/client-sqs'

// 2. 外部ライブラリ
import { Hono } from 'hono'

// 3. shared パッケージ(あれば)
import type { AzureEvent } from '@org/shared/types'

// 4. 同パッケージ内の相対 import
import { normalizeAzureEvent } from './normalize-azure-event'
```

**Path Aliases**: 各 package の `tsconfig.json` で `@/` をその package の `src/` に向ける。worker 間で共通の alias は持たせない(境界を曖昧にしないため)。

## Code Organization Principles

### 依存方向
`infra` → `lambda` / `workers`(infra は他を参照しない)。
`workers/*` 同士は **直接依存しない**。共有は `shared/` 経由のみ。
`buildspecs/*` は worker のエントリポイントを呼ぶだけ。worker のコードを buildspec に埋め込まない。

### 1 worker 1 責務
worker ディレクトリは「ある 1 つのイベント種別への応答」だけを担う。複数の eventType を 1 worker で扱わない(分岐肥大化を避ける)。

### Allowlist が信頼境界
Router Lambda の `route-table.ts` が、外部から到着するイベントを「実行してよい処理」へ写す唯一の経路。ここに無いものは絶対に起動されない。テストは route-table に集中投資する。

### Spec と worker の対応
`.kiro/specs/<feature>` は概ね 1 spec = 1 worker、または 1 spec = 共通基盤(infra + router) の粒度を想定する。

---
_新しいコードがこのパターンに従う限り、本ファイルは更新不要であるべき_
