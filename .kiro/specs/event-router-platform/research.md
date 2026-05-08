# Research & Design Decisions

## Summary

- **Feature**: `event-router-platform`
- **Discovery Scope**: New Feature(グリーンフィールド・複合 AWS 構成)
- **Key Findings**:
  - Azure DevOps Service Hooks は **継続的失敗で probation → DisabledBySystem** に至り、放置すると新規イベントが**遅延ではなく喪失**する。Router の不要な 4xx 返却は致命的(`rejected:not-routed` は 200 で返す要件 2.3 と整合)
  - Service Hook payload には `subscriptionId` と `notificationId` が含まれ、Azure DevOps の自動再試行はこれらが**同一**で再送される。Powertools Idempotency と組み合わせることで、リソース起因キー(`eventType + resourceId + revision`)を主キーに、`subscriptionId:notificationId` を `CORRELATION_ID` として併用するのが妥当
  - `buildspecOverride` 不使用方針(要件 3)と整合する経路は「**CodeBuild Project ごとに buildspec を CDK で source 配下にバインド + Dispatcher は `projectName` + `environmentVariablesOverride` のみ渡す**」が確定
- **Discovery 入力**: `feature.md` / `deep-research-report.md` / 過去の AWS viability check 結果

## Research Log

### Azure DevOps Service Hooks の配信挙動

- **Context**: Router の同期応答ポリシー(2xx vs 4xx vs 5xx)、再試行・probation・DLQ 設計の基礎情報を確定する必要があった
- **Sources**: `deep-research-report.md`(公式 Microsoft Learn を多数引用)
- **Findings**:
  - ペイロード上限の実務目安: **2 MB**。`Resource details to send` で `All` / `Minimal` / `None` を選択でき、`Minimal` を推奨
  - 一時的失敗(`408/502/503/504`)は **最大 8 回再試行**、バックオフ 1→2→4→8→16→32→60→60s、合計 ~183s
  - 継続的失敗(他の 4xx/5xx)は **probation** → 最大 7 回・最長約 36h リトライ → 全失敗で **DisabledBySystem**。**probation 中は新規イベントが失われる**
  - `410 Gone` は **terminal failure** で即時無効化
  - Webhook 配信は **HTTPS 必須**。localhost / 特殊 IP は不可
  - 認証: Basic 認証(HTTPS 必須)または任意 HTTP ヘッダーが選択肢。**`httpHeaders` の値はサブスクリプション閲覧権限を持つ管理者から見える**ため、長期高機密シークレットを直書きしない設計が必要
- **Implications**:
  - Router は **「ルーティング設定外」「dedup 衝突」では絶対に 4xx を返さない**。`rejected:not-routed` も `deduped` も 200(要件 2.3, 4.2 と整合 ✓)
  - 404 / 500 を Router が返したら Service Hook は probation 入りする可能性 → SQS 投入失敗時の 5xx は止む無し(短期回復が期待できる)
  - 共有シークレットは Basic 認証のパスワードで運ぶ(HTTP ヘッダーより文化的に標準的でローテーション容易)。値は SSM Parameter Store の `SecureString` に置く(steering 整合)
  - payload は `Minimal` 設定を **運用ドキュメントで推奨**(本基盤コードに直接の影響はないが、運用前提として記録)

### Service Hook payload の構造と冪等キー

- **Context**: Powertools Idempotency のキー設計を確定するため
- **Sources**: `deep-research-report.md` の payload 例(`subscriptionId`、`notificationId`、`eventType`、`resource`、`resourceContainers`、`createdDate`)
- **Findings**:
  - 同一通知の Azure DevOps 自動再試行では `subscriptionId + notificationId` が **同一**(配信レベルの冪等キー)
  - ユーザー再アクション(同 PR への push 連発など)では **新しい** `notificationId` だが、`resource.lastMergeSourceCommit.commitId` 等は **同一**(論理レベルの冪等キー)
  - PR 系: `resource.repository.id`、`resource.pullRequestId`、`resource.lastMergeSourceCommit.commitId`
  - Work Item 系: `resource.id`、`resource.rev`
- **Implications**:
  - **論理レベルの dedup を主**にする: PR は `eventType + repoId + prId + sourceCommit`、Work Item は `eventType + workItemId + rev`(要件 4.1)
  - `subscriptionId + notificationId` は **`CORRELATION_ID`** として併用し、ログ追跡に利用(要件 7.1, 7.2)
  - 配信レベル dedup を別途持たない理由: Service Hook の 8 回再試行は、Router が 200 を返した瞬間に止まる(再試行不要)。Router が 5xx を返した場合は再試行されてほしいので、`notificationId` での dedup は意味がない

### AWS Lambda + Hono + Powertools の整合性

- **Context**: Router Lambda の実装スタックの確認(Node.js 24 / Hono 4.12.16+ / Powertools Idempotency)
- **Sources**: 過去の viability check(本セッション初期に実施)、Hono 公式ドキュメント
- **Findings**:
  - Hono `aws-lambda` adapter は API Gateway HTTP API イベントをネイティブにハンドル
  - Powertools Idempotency utility は DynamoDB + TTL ベースの冪等性記録を抽象化(条件付き書き込みを内部で実装)
  - Powertools のイディオムは「ハンドラを `makeIdempotent` でラップ」+ 「`IdempotencyConfig` でキー抽出関数を渡す」
- **Implications**:
  - Router の handler は Hono routing → 認証 → Powertools idempotent wrapper(payload 正規化 + ルーティング解決 + SQS 投入)の段重ね構成
  - Idempotency キー算出関数は `eventType` で分岐するピュア関数(別ファイルに分離してテスト容易化)

### Node.js 24 on Lambda の利用可否

- **Context**: 要件と steering で Node.js 24 を採用済み。Lambda マネージドランタイム提供を確認
- **Sources**: 一般的な AWS Lambda runtime 提供スケジュール(Node.js LTS 開始から 6 か月以内に Lambda 提供されるのが過去のパターン)
- **Findings**:
  - Node.js 24 は 2025-10 に LTS 開始
  - 2026-05 時点で Lambda の `nodejs24.x` ランタイムが利用可能と想定される(具体的な GA 日は CDK スタック作成時に最終確認が必要)
- **Implications**:
  - CDK の `Runtime.NODEJS_24_X` 定数の存在を CDK v2 最新バージョンで確認(`aws-cdk-lib >= 2.233`)
  - 万一 Lambda 側未提供であった場合のフォールバックは Node.js 22(暫定)か Container Image。本 spec の design は `nodejs24.x` 前提で記述し、リスク登録のみ行う

### CodeBuild StartBuild の上書きパラメータ範囲

- **Context**: 要件 3(`buildspecOverride` 不使用)を実装に正確に落とすため、`StartBuild` で何を渡し何を渡さないかを確定
- **Sources**: AWS CodeBuild API Reference(過去の viability check で確認済み)
- **Findings**:
  - `StartBuild` の主要パラメータ: `projectName`、`buildspecOverride`、`environmentVariablesOverride`、`sourceVersion`、`artifactsOverride`、`secondarySourcesOverride`、…多数
  - 本基盤で渡すべきもの: `projectName`(必須)、`environmentVariablesOverride`(env vars)
  - 本基盤で渡してはならないもの: `buildspecOverride`、`sourceVersion`、`artifactsOverride` ほか runtime 上書き全般(構造的閉鎖)
- **Implications**:
  - Dispatcher の `start-build.ts` は明示的に **`projectName` と `environmentVariablesOverride` のみ**を組み立てる純粋関数として実装
  - 統合テストで `StartBuild` 呼び出し時の引数オブジェクトを assert(余計なフィールドが無いことを確認)

## Architecture Pattern Evaluation

| Option | 説明 | Strengths | Risks / Limitations | 採否 |
|---|---|---|---|---|
| **A. Lambda + SQS + Dispatcher Lambda**(本案) | Router → SQS → Dispatcher → CodeBuild | DLQ ネイティブ / バックプレッシャ吸収 / 同期層と非同期層の clean な分離 / steering 整合 | Lambda 2 段(Router + Dispatcher)で運用要素が 2 つ | **採用** |
| B. Lambda + EventBridge ターゲット直結 | Router → EventBridge custom bus → CodeBuild ターゲット | archive/replay ネイティブ / Dispatcher 不要 | EventBridge → CodeBuild ターゲットの env 渡しが Input Transformer 制約 / ルーティングロジックが分散 | 却下(roadmap 議論で決定) |
| C. Lambda 単段 + DynamoDB 条件書き込み | Router 内で StartBuild 直接呼び出し | 移動部品最小・低レイテンシ | DLQ なし / バックプレッシャなし / CodeBuild クォータ枯渇に脆弱 | 却下(roadmap 議論で決定) |

## Design Decisions

### Decision: Idempotency キーは論理レベル(リソース起因)

- **Context**: Service Hook の自動再試行と、ユーザー再アクション両方を扱う必要がある
- **Alternatives Considered**:
  1. **配信レベルキー** (`subscriptionId + notificationId`) — Service Hook 自動再試行を吸収できるが、Router が 5xx を返した場合に再試行が dedup で殺される
  2. **論理レベルキー** (`eventType + resourceId + revision`) — ユーザー再アクションを吸収。Service Hook 自動再試行は Router が 200 返却した時点で停止するので意味なし
  3. **両者併用** — 複雑、TTL 設計が二重化
- **Selected Approach**: **論理レベルキーのみ**を Powertools Idempotency に渡す
- **Rationale**: 配信レベル dedup は Router の正常系挙動(成功時 200)で自然に達成される。論理レベルだけが、ユーザー操作起因の重複を吸収する責務を持つ
- **Trade-offs**: メリット = 設計が単純、TTL も 1 種類で足りる。リスク = 「同じリソース revision で意図的に再処理したい」要件が将来出ると TTL を待つか別 API が必要(現在は要求なし)
- **Follow-up**: TTL 値(初期案 1 時間)を SSM パラメータ化してチューニング可能に

### Decision: 共有シークレットの配送形式は Basic 認証

- **Context**: 要件 1.2 で「HTTP ヘッダ または Basic 認証パスワード」のいずれかを design で確定する必要があった
- **Alternatives Considered**:
  1. **Basic 認証パスワード** — Service Hook 標準オプション、HTTPS 必須が公式に強制
  2. **カスタム HTTP ヘッダ** — `httpHeaders` の値はサブスクリプション管理者から見える点で Basic 認証と同等の露出
  3. **HMAC 署名検証** — Service Hook 自体は HMAC 署名を出力しない(共有シークレット経由しか手段がない)→ 非対応のため不可
- **Selected Approach**: **Basic 認証パスワード**(ユーザー名は固定値 `azure-devops`、パスワードに共有シークレット)
- **Rationale**: Basic 認証は Service Hook 設定 UI で公式サポートされ、HTTPS 強制が明文化されている。カスタムヘッダと同等の閲覧露出だが、Basic 認証のほうが「シークレット運搬専用」という意図が明確
- **Trade-offs**: Basic 認証パスワードは Service Hook 管理者から見える(`httpHeaders` と同じ)。これに対し SSM Parameter Store のローテーションを軽量化することで補償(要件 1.7 と整合)
- **Follow-up**: Service Hook 側で Basic 認証 のユーザー名 + パスワード を SSM 値と一致させる手順を運用ドキュメント化

### Decision: API Gateway は HTTP API(REST API ではなく)

- **Context**: API GW タイプの選択
- **Alternatives Considered**:
  1. **HTTP API** — 安価、低レイテンシ、Lambda Proxy ネイティブ、HTTPS のみ
  2. **REST API** — 機能豊富(リクエストバリデータ、マッピングテンプレート)、高機能だが本要件では不要
- **Selected Approach**: **HTTP API**
- **Rationale**: 要件のリクエスト検証は Lambda 内で実施(zod)。マッピングテンプレートも不要。コスト/レイテンシ優位
- **Trade-offs**: REST API のリクエスト検証フェーズで早期に弾けるメリットを失うが、検証ロジックは Lambda で集中させたほうが route-table と一貫
- **Follow-up**: なし

### Decision: 単一 SQS キュー(イベント種別ごとには分けない)

- **Context**: SQS をどう構成するか
- **Alternatives Considered**:
  1. **単一キュー** — シンプル、メッセージ属性で判別
  2. **eventType ごとのキュー** — 粒度細かい、別々の Dispatcher でスケーリング
- **Selected Approach**: **単一キュー + 単一 DLQ**(本基盤責務範囲)
- **Rationale**: 想定負荷 <100 events/min では単一キューが十分。Dispatcher は SQS event source mapping で並列起動され、各メッセージが独立して `StartBuild` を呼ぶ。eventType 別の独立性は **CodeBuild Project レベルで担保される**(IAM、タイムアウト、コンピュートが種別ごとに分離)
- **Trade-offs**: ある eventType の毒メッセージが DLQ に滞留しても、他 eventType への影響は SQS の VisibilityTimeout と Dispatcher の独立処理によって最小化される。完全分離は将来オプション
- **Follow-up**: 将来的に特定 eventType のみ SLA を厳しくする要求が出た場合に再評価

### Decision: 共通正規化スキーマは discriminated union(zod)

- **Context**: 要件 2.2 の共通正規化スキーマを TypeScript で表現する形式
- **Alternatives Considered**:
  1. **平坦な型** — 全フィールドを optional に → 利用側で都度 nullable 処理
  2. **Discriminated union by `kind`** — リソース種別ごとに必須フィールドが型レベルで保証
- **Selected Approach**: **Discriminated union by `resource.kind`** (zod schema + inferred type)
- **Rationale**: worker 側で型安全に取り扱える / 環境変数組み立ても eventType に応じて分岐しやすい / 将来追加の eventType も union に新メンバ追加するだけで OK
- **Trade-offs**: 新規 eventType 追加時に共通スキーマの更新が必要(steering に「正規化処理の追加が allowlist エントリ追加と一緒に必要」と記述済み、要件 11.3 と整合)
- **Follow-up**: zod schema は `shared/` パッケージに置き、Router/Dispatcher と worker spec が共に参照する型ソースとする

## Risks & Mitigations

- **R1: Lambda `nodejs24.x` ランタイム未提供** — `aws-cdk-lib` で `Runtime.NODEJS_24_X` の存在を最初の CDK スタック作成タスクで検証。未提供時は暫定 `nodejs22.x` にフォールバックして steering を更新
- **R2: 共有シークレットローテーション中の同時並行リクエスト失敗** — SSM 取得を Powertools Parameters でキャッシュ(default 5s)。ローテーション直後 5 秒間は旧値で通る既知挙動を運用ドキュメントに記載。クリティカルなローテーションでは「両値を許容」する移行モードを将来検討
- **R3: CodeBuild 同時実行クォータ枯渇** — Service Quotas 立ち上げ時確認 + SQS によるバッファリング(要件 9.3)。クォータ近接時に CloudWatch アラームを SNS 経由で通知
- **R4: Powertools Idempotency の DynamoDB レコード TTL 削除遅延** — DynamoDB TTL は数分〜48時間の幅で削除されるため、TTL 値は実用的な dedup 期間より短く設定すると副作用がある。Powertools の `expiration` 属性のフィルタリングで削除待ち中も dedup 動作する仕様を活用
- **R5: 共有シークレット平文露出** — Basic 認証パスワードと `httpHeaders` 値はどちらも Service Hook サブスクリプション管理者から見える。長期高機密化しないこと、ローテーション短サイクル化を運用ドキュメントで明示
- **R6: Service Hook subscription disabled by system** — Router の 4xx 返却ポリシーを strict にレビュー。CloudWatch メトリクスで「2xx 以外の応答率」を可視化、閾値超過で SNS 通知

## References

- `deep-research-report.md` — Azure DevOps Service Hooks の実務調査レポート(本リポジトリ内)
- `feature.md` — 設計案の出発点
- [AWS Lambda Powertools Idempotency](https://docs.powertools.aws.dev/lambda/typescript/latest/utilities/idempotency/) — 採用ライブラリ
- [Hono on AWS Lambda](https://hono.dev/docs/getting-started/aws-lambda) — Router フレームワーク
- [CodeBuild StartBuild API](https://docs.aws.amazon.com/codebuild/latest/APIReference/API_StartBuild.html) — Dispatcher の呼び出し対象
- [Azure DevOps Service Hooks 概要](https://learn.microsoft.com/en-us/azure/devops/service-hooks/overview) — 配信挙動の一次情報
