# Gap Analysis: pr-review-worker

実装方針を design 段階で確定するための、要件と既存コードベース間のギャップ分析。`event-router-platform` が Phase 7.7 まで実装済の brownfield 状況下で、worker が「何を新規作成し」「何を再利用し」「何を未確定として design に持ち越すか」を整理する。

## 0. 分析サマリ

- **本 worker は Phase 1 縦スライスの末端**。基盤(`event-router-platform`)が Router/SQS/Dispatcher/DLQ/SNS まで提供済で、上流契約(canonical SQS スキーマ、CodeBuild 環境変数規約、3 層 idempotency、Route Registry)は FROZEN。
- **新規作成が必要なディレクトリ**: `workers/pr-review/`(未存在)、`buildspecs/`(未存在)、対応する CDK 構成。`pnpm-workspace.yaml` も更新必要。
- **未導入の外部依存**: `@anthropic-ai/sdk`、Azure DevOps API クライアント(SDK か直接 fetch かは要決定)。AWS SDK v3 / Powertools / zod / vitest / `aws-sdk-client-mock` は既に揃っている。
- **基盤側からの明示的なハンドオフ**: `infra/cdk/src/lib/route-registry.ts:68-75` に「`pr-review-runner-dev` が `CREATE_COMPLETE` になったら dev エントリを復活させる」旨のコメント付き保留が入っている。本 spec の deploy 完了が dev エントリ復帰の条件。
- **design 段階に持ち越す主要決定**: (1) Azure DevOps の diff 取得経路、(2) SSM SecureString の注入方式(buildspec vs SDK)、(3) 二重コメント防御の実装手段、(4) diff 上限と切り詰め戦略、(5) Claude モデル選定とプロンプト戦略。

---

## 1. Current State Investigation(既存資産の棚卸し)

### 1.1 `shared/` で直接再利用可能な資産

| アセット | 場所 | pr-review-worker での使い方 |
|---|---|---|
| `CanonicalEvent` zod schema | `shared/src/canonical-event.ts` | SQS スキーマ参照のみ(worker は SQS を直接読まないため import 不要) |
| `PullRequestEnvVars` interface | `shared/src/env-var-contract.ts` | CodeBuild 起動環境変数の型として import、`process.env` ラッパで利用 |
| `AzureEventType` union + `isAzureEventType()` | `shared/src/azure-event-types.ts` | `git.pullrequest.created/updated` は既存。**拡張不要** |
| `PR_FIXTURE` / `fixedCorrelationId` | `shared/src/testing/fixtures.ts` | 単体テストでの canonical 入力 fixture として利用 |
| `RoutingEntry` 型 | `shared/src/routing.ts` | worker からは import 不要(route table は基盤側) |

### 1.2 上流基盤の凍結境界(touch 禁止)

| 場所 | 役割 | 凍結状態 |
|---|---|---|
| `lambda/router/src/route-table.ts` | `eventType → logicalRouteId` 写像 | `pr-review` は登録済 |
| `lambda/dispatcher/src/build-env-vars.ts` | `PullRequestEnvVars` から `environmentVariablesOverride` 構築 | PR 用変数は `EVENT_TYPE/AZURE_ORG/AZURE_PROJECT/CORRELATION_ID/REPOSITORY_ID/PR_ID/SOURCE_COMMIT/MERGE_COMMIT?` を出力済 |
| `lambda/dispatcher/src/start-build.ts` | `StartBuild` 呼び出し(3 フィールドのみ) | `buildspecOverride` 不使用が型レベルで担保済 |
| `infra/cdk/src/lib/route-registry.ts` | logical → physical project name 写像(env 別) | staging/prod は `pr-review-runner-{env}` 登録済。dev は **コメントアウト保留**(本 spec 完了で復帰) |
| `infra/cdk/src/lib/route-validator*.ts` | デプロイ時 CodeBuild Project 実在性検証 | staging/prod 含む CDK deploy 時に `pr-review-runner-{env}` の存在確認が走る |

### 1.3 プロジェクト規約(structure.md / tech.md に準拠する既存実装)

- **pnpm workspaces**: 現行パッケージは `shared`、`lambda/{router,dispatcher,dlq-notifier}`、`infra/cdk`、`scripts`、`tests/perf`。**`workers/pr-review` は追加が必要**(`pnpm-workspace.yaml` 更新)。
- **Lambda バンドル**: `NodejsFunction`(esbuild ローカル、ESM、`externalModules: ['@aws-sdk/*']`)。**worker は Lambda ではなく CodeBuild ジョブで動くため、このパターンは適用されない**。worker のバンドルは buildspec 内 `pnpm install` ベース(または `pnpm deploy --filter`)に置き換わる。
- **AWS SDK v3**: 明示的 client import(`@aws-sdk/client-ssm` 等)。`@aws-sdk/*` ワイルドカードは禁止(`scripts/check-idempotency-prefix.sh` 同様の文化)。
- **Biome**: 2-space、single-quote、semicolons、line-width=100。`noExplicitAny=error`。
- **TypeScript strict**: `noUncheckedIndexedAccess` 有効。
- **テスト**: `vitest` + `aws-sdk-client-mock`。`*.test.ts` を src 隣接配置。`vitest.config.ts` はリポジトリルート(`passWithNoTests: true`)。
- **Powertools**: `@aws-lambda-powertools/{logger,metrics,parameters,idempotency}@^2.31.0`。Logger は Lambda 用 API だが CodeBuild からも `process.stdout.write` で JSON 行を出せば CloudWatch Logs Insights クエリ可能(構造化ログの最小ライン)。

### 1.4 未整備リソース(本 spec で新規作成)

| 不足物 | 影響範囲 | 備考 |
|---|---|---|
| `workers/` ディレクトリ | 新規 | structure.md の規約に従い `workers/pr-review/` を作成 |
| `buildspecs/` ディレクトリ | 新規 | `buildspecs/pr-review.yml` を 1 ファイルだけ置く |
| `pnpm-workspace.yaml` のパッケージ追加 | 1 行追加 | `workers/pr-review` |
| `@anthropic-ai/sdk` 依存 | worker package | 0.95.2(2026-05 時点)、Node.js 20 LTS 以降 |
| Azure DevOps API クライアント | worker package(private) | 既存資産なし。SDK or 直接 fetch を design で選定 |
| CodeBuild Project の CDK 構成 | `infra/cdk/src/lib/` に追加 | 既存 stack には Lambda しか無い |
| Route Registry dev エントリ復帰 | `infra/cdk/src/lib/route-registry.ts:75` のコメントアウト解除 | `pr-review-runner-dev` の CREATE_COMPLETE が前提 |
| 運用ドキュメント | `docs/` | PAT/API キー SSM 登録手順、固定 PR ドライラン手順、失敗確認手順 |

---

## 2. Requirements Feasibility Analysis(要件→技術ニーズ→ギャップ)

### 2.1 Requirement-to-Asset Map

| Requirement | 必要な技術 | 既存資産 | ギャップ分類 |
|---|---|---|---|
| Req 1.1-1.2 PR 取得+コメント投稿 | Azure DevOps PR REST API クライアント | なし | **Missing** |
| Req 1.3 4 観点を含むレビュー本文 | Claude API + プロンプト設計 | なし | **Missing**(プロンプト戦略は design) |
| Req 1.4 1 起動 1 コメント | Azure DevOps `POST threads` 呼出 + 二重投稿防御 | なし | **Missing**+**Unknown**(冪等性手段) |
| Req 1.5 5 分制約 | Anthropic SDK timeout + 全体タイムアウトガード | Anthropic SDK は内部 timeout サポート | **Constraint**(SDK 既定 10 分 → 縮める) |
| Req 1.6 PAT/API キー漏洩防止 | 構造化ログでの redaction | なし(Powertools Logger は redaction 機能あり) | **Missing**(コーディングルールで担保) |
| Req 2.1-2.2 必須環境変数読取 | 環境変数バリデーション(zod) | `PullRequestEnvVars` 型あり | **Extend**(`process.env` → zod parse 関数を worker 内に追加) |
| Req 2.3 `MERGE_COMMIT` 任意利用 | 同上 | `PullRequestEnvVars.mergeCommit?: string` | **Extend** |
| Req 2.4-2.6 入力源/dedup 境界 | 設計上の制約 | 制約は静的に書ける | **Constraint**(コードで他経路を作らないだけ) |
| Req 3.1-3.2 PR メタ+diff 取得 | Azure DevOps API クライアント | なし | **Missing**+**Unknown**(diff 取得経路) |
| Req 3.3 コメント投稿 | `POST /repositories/.../pullRequests/.../threads` | なし | **Missing** |
| Req 3.4 状態変更系 API 禁止 | コードレビュー + 型による制約 | なし | **Constraint** |
| Req 3.5-3.7 エラー区別 | HTTP ステータス分岐 | なし | **Missing** |
| Req 4.1 Claude 呼出 | `@anthropic-ai/sdk` | なし | **Missing** |
| Req 4.2 diff 上限切り詰め | 戦略未確定 | なし | **Unknown**(design.md で確定) |
| Req 4.3-4.4 再試行/恒久エラー区別 | Anthropic SDK `maxRetries` + エラー型分岐 | SDK 既定 `maxRetries=2`、429/5xx/timeout を自動再試行 | **Constraint**(設定のみ) |
| Req 4.5 トークン数記録 | SDK レスポンスから `usage` 取得 | なし | **Missing** |
| Req 4.6 API キー SSM 取得 | `@aws-sdk/client-ssm` + buildspec | SSM client は別パッケージで既使用 | **Extend** |
| Req 5.1-5.2 PAT/API キー SSM SecureString | tech.md 方針 | SSM パス設計あり(`shared/runtime.ts` 関連) | **Constraint**(Secrets Manager 禁止が既定) |
| Req 5.3 ログ redaction | 構造化ログのキー allowlist 設計 | なし | **Missing**(コーディングルール) |
| Req 5.4 IAM 最小化 | CDK 内 IAM policy 定義 | Lambda stack のパターンあり | **Extend** |
| Req 5.5 PAT スコープ最小化 | 運用ドキュメント | なし | **Missing**(docs) |
| Req 5.6 SSM 値更新で再デプロイ不要 | runtime fetch 設計 or buildspec 評価タイミング | buildspec の `env.parameter-store` は build 開始時に評価 | **Constraint** |
| Req 6.1 CodeBuild Project (`pr-review-runner-{env}`) | CDK Project 構築 | Lambda stack のみ | **Missing**(新 stack) |
| Req 6.2 `buildspecOverride` 拒絶 | Project に固定埋込 + Dispatcher 側で型ガード済 | Dispatcher 側型ガード OK | **Constraint** |
| Req 6.3 ディレクトリ配置 | `workers/pr-review/` + `buildspecs/pr-review.yml` | なし | **Missing** |
| Req 6.4 worker 単独再デプロイ | CDK stack 境界設計 | なし | **Missing**(stack 切り出し) |
| Req 6.5 route 整合維持 | route-registry dev エントリ復帰 | コメントアウト中 | **Missing**(復帰) |
| Req 6.6 timeout 整合 | CDK `Duration` 設定 | パターンあり(Lambda の `runtime.ts`) | **Extend** |
| Req 7.1 非ゼロ終了 | `process.exit(1)` / unhandled throw | なし | **Missing**(コーディング) |
| Req 7.2 失敗段階の構造化ログ | ログスキーマ設計 | なし | **Missing** |
| Req 7.3 二重コメント防御 | コメント本文への CORRELATION_ID marker + pre-flight 検索 | なし | **Unknown**(design 決定) |
| Req 7.4 独自 dedup ストア禁止 | 設計制約 | DDB 既存(idempotency table)だが worker は触らない | **Constraint** |
| Req 7.5 1 起動内の再試行有限化 | Anthropic SDK `maxRetries` + Azure fetch wrapper | SDK あり、Azure 用は実装必要 | **Missing**(Azure wrapper) |
| Req 8.1-8.5 構造化ログ + CORRELATION_ID | JSON 1 行ログ + log shape 設計 | なし(Powertools Logger は Lambda 想定) | **Missing**(軽量ロガーを worker 内に) |
| Req 8.6 共有 DDB に依存しない | CloudWatch Logs のみ | 設計制約 | **Constraint** |
| Req 9.1 単体テスト + モック | vitest + 適切な HTTP モック | vitest + `aws-sdk-client-mock` あり、Azure/Claude モックは未定 | **Missing** |
| Req 9.2 dev ドライラン手順 | docs/ | runbook のパターンあり | **Extend** |
| Req 9.3 CI ゲート(biome + tsc) | 既存 CI を継承 | あり | **Constraint** |
| Req 9.4 縮約のテスト | Req 4.2 結果のテスト網羅 | なし | **Missing**(design 後) |
| Req 9.5 シークレット実値非要求 | テスト方針 | あり | **Constraint** |

### 2.2 design 段階で確定すべき 6 つの主要 Unknown

1. **Azure DevOps の unified-diff 取得経路**(Req 3.2, Req 4.1)
   - REST API には「unified-diff blob を返すエンドポイント」が存在しない。少なくとも以下の組み合わせのいずれか:
     - (a) `GET .../pullRequests/{id}/iterations` → 最新 iteration の `sourceRefCommit` / `targetRefCommit` 取得 → `GET .../iterations/{n}/changes` で変更ファイル列挙 → 各ファイルを `GET .../items?versionDescriptor.version={commit}` で base / target 双方取得 → ローカルで `diff` パッケージなどで unified diff を組み立て
     - (b) `GET .../diffs/commits?baseVersion={base}&targetVersion={target}` で変更ファイル列挙 → (a) と同様に `items` でファイル本体取得 → ローカル diff
     - (c) Azure DevOps 上の `git` を浅くクローンし `git diff` を回す(brief.md に「必要であれば repo を浅くクローン」の記述あり)
   - design 段階で 1 PR 実物に対して三案を試し、最小コード+最小 API 呼び出しを選ぶ。
2. **SSM SecureString 注入方式**(Req 4.6, Req 5.1-5.2, Req 5.6)
   - (a) buildspec の `env.parameter-store` 宣言で開始時に env 注入(SDK コード不要、再デプロイなしの値更新可)
   - (b) worker 実行時に `@aws-sdk/client-ssm` で `GetParameter --with-decryption` (条件分岐や複数値の組合せが柔軟)
   - Req 5.6 を満たすため、いずれの方式でも値変更時に CDK 再デプロイは不要。**(a) を第一候補、(b) は将来複雑化したら**。
3. **二重コメント防御の実装**(Req 7.3)
   - (a) コメント本文に `<!-- correlation-id: {CORRELATION_ID} -->` 等のマーカーを埋め、投稿前に既存 thread を `GET .../threads` で確認、同一 marker があれば投稿スキップ
   - (b) 上流 idempotency に完全依拠し、worker は何もしない(Req 7.3 の「防御的に組む」を「実装責務なし」とする解釈)
   - 推奨: (a) の軽量実装(`GET threads` は安価、誤投稿の影響は人間に見える)
4. **diff 上限と切り詰め戦略**(Req 4.2, Req 9.4)
   - 業界標準パターン(Anthropic prompt-caching 互換):
     - ノイズファイル除外リスト(lockfile / generated / minified / binary)
     - ファイル単位上限(例: 500 行 or 4096 tokens、超過は `[... truncated N lines ...]` マーカー付き切詰)
     - PR 全体上限超過時の map-reduce(ファイル別要約 → 全体要約)
   - design で確定。MVP では「ノイズ除外 + ファイル単位上限」までで十分なケースが多い。
5. **Claude モデル選定**(Req 4.1)
   - `claude-sonnet-4-6`(コスト効率、ほとんどのレビューで十分)
   - `claude-opus-4-7`(複雑な PR で escalate、コスト高)
   - 推奨: Sonnet 4-6 デフォルト + 将来 escalation ロジック検討。Anthropic prompt caching を system prompt 部に適用するとコスト削減効果が大きい。
6. **Azure DevOps クライアントの依存選択**(Req 3.x 全般)
   - (a) 直接 `fetch`(Node 24 ネイティブ): 依存最小、3-4 エンドポイントのみで充分カバー可能
   - (b) `azure-devops-node-api`(週 1.2M DL の公式 SDK): 型あり、ただし `getRefs` のページネーション欠落など機能ギャップが報告されている
   - 推奨: (a)。worker が呼び出す API 数が少なく、SDK ギャップに巻き込まれるリスクを避ける。Phase 2 で WorkItem worker が同一クライアントを使うときに `shared/` へ昇格する判断を後回しできる(structure.md「2 箇所で同じものを書いた瞬間に切り出す」)。

### 2.3 Complexity Signals

- **複数の外部統合**: Azure DevOps REST + Claude API + AWS SSM/KMS → **中複雑度**
- **逐次ワークフロー**: env validate → PAT/Key fetch → PR 取得 → diff 取得 → Claude 呼出 → コメント投稿
- **NFR**: 5 分タイムアウト、3 層 idempotency 防御、構造化ログ、IAM 最小化 → **中**
- **IaC 追加**: CodeBuild Project + IAM + SSM パス + dev route 復帰 → **小〜中**
- **新規ワークスペースパッケージ**: monorepo 規約調整が必要 → **小**

---

## 3. Implementation Approach Options

### Option A: 既存 Lambda パターンを worker に流用(NOT VIABLE)

`NodejsFunction` ベースの esbuild ESM バンドルは Lambda 実行コンテキスト前提のため、CodeBuild ジョブで動く worker には適用できない。**この選択肢は不採用**。ディレクトリレイアウト規約のみ流用する形に縮約される。

### Option B: 純粋に新規作成

- `workers/pr-review/`(新 pnpm workspace package)
- `buildspecs/pr-review.yml`
- `infra/cdk/src/lib/pr-review-stack.ts`(新 stack、CodeBuild Project + IAM + SSM パスのみ)
- `@anthropic-ai/sdk` 依存追加
- Azure DevOps クライアントを worker 内 private 実装
- Route Registry dev エントリ復帰

**Trade-offs**:
- ✅ structure.md の「1 worker = 1 ディレクトリ = 1 package」と完全整合
- ✅ 既存 stack に影響を与えない(独立デプロイ可能、Req 6.4)
- ❌ 新規ファイル数が多い(workspace 設定変更を含む)
- ❌ Phase 2/3 worker が来たとき、`infra/cdk/src/lib/<worker>-stack.ts` が増殖する可能性

### Option C: Hybrid(推奨)

Option B の構成に以下を加える:
- **CDK stack 命名**: `pr-review-stack.ts`(本 spec 専用)とし、Phase 2 で同一の構造を別 stack で繰り返す。共通の CodeBuild Project ファクトリは「2 worker できた瞬間」に `shared/cdk/` 系へ抽出する判断を後回し(YAGNI)。
- **Azure DevOps クライアント配置**: 初期実装は `workers/pr-review/src/` の private。Phase 2(WorkItem worker)着手時に重複が確定したら `shared/` へ昇格する判定を入れる。
- **ロガー実装**: Powertools Logger は Lambda の context API に依存するため CodeBuild では使わず、**`workers/pr-review/src/logger.ts` に薄い JSON 1 行ロガーを書く**(構造化ログ要件 Req 8.x の最小実装)。

**Trade-offs**:
- ✅ Option B の利点を維持しつつ、共通化判断を「事例が 2 件揃ってから」に遅延
- ✅ Phase 1 リリース速度を優先(structure.md 哲学と整合)
- ❌ Phase 2 着手時にリファクタが必要(想定済)

### Option D: 既存 `lambda/dispatcher/` のテストパターン+ヘルパを `shared/` 経由で部分的に拝借

- 例: ログフィールド命名規約、`CORRELATION_ID` 伝播パターン、エラー分類列挙
- Trade-offs: 学習コストは下がるが、Lambda 文脈と worker 文脈の差(`context.awsRequestId` 等の有無)で誤用しやすい。**個別 import せず、規約として参照するに留める**。

### Option E: Azure DevOps クライアント実装方式

- E1: **直接 `fetch`**(推奨、Node 24 ネイティブ)
- E2: `azure-devops-node-api`(SDK ギャップが既知、依存追加コストあり)
- E3: 浅い `git clone` + ローカル `git diff`(brief.md に記述あり)。diff 完全性は最強だが、CodeBuild に PAT 経由の git clone セットアップが必要で「失敗点」が増える。

### Option F: Claude SDK の retry/timeout 設計

- F1: SDK の `maxRetries` を `3-5` に上げ、SDK の指数バックオフに任せる(推奨)
- F2: 自前で wrapper を書き、429/5xx/timeout を明示的に分類
- 推奨: F1。SDK 標準が要件を満たし、自前再実装はバグの源。

---

## 4. Effort & Risk

| ワーク項目 | Effort | Risk | 根拠 |
|---|---|---|---|
| `workers/pr-review/` package skeleton + `pnpm-workspace.yaml` 更新 | S | Low | 既存パッケージのコピーで足りる |
| Azure DevOps クライアント(fetch ベース、4 エンドポイント) | S-M | Medium | unified diff 組み立てパスのみ要検証 |
| Claude API 呼び出し(`@anthropic-ai/sdk` 利用) | S | Low | SDK が標準的、retry 内蔵 |
| diff 切り詰め戦略(MVP: ノイズ除外+ファイル単位上限) | S | Medium | プロンプトとレビュー品質のチューニングは Phase 1 中に継続 |
| 二重コメント防御(コメント marker + pre-flight `GET threads`) | S | Medium | API 振る舞いの 1 度の検証で確定 |
| CDK CodeBuild Project + IAM + SSM パス + Route Registry dev 復帰 | M | Medium | 既存 stack パターンと整合させる必要、route-validator デプロイ時テスト含む |
| buildspec(Node 24 install + pnpm + worker 実行) | S | Low | AWS managed image `aws/codebuild/standard:8.0` で Node.js 24 ネイティブ |
| 単体テスト(env validate / Azure mock / Claude mock / 切り詰め / マーカー検知) | M | Low | `aws-sdk-client-mock` + `msw` か `nock` で HTTP モック |
| 運用ドキュメント(PAT/Claude SSM 登録、dev ドライラン、失敗確認手順) | S | Low | `docs/runbook.md` パターンに倣う |
| **合計** | **M(5-8 dev days)** | **Medium** | unified diff 経路と切り詰め戦略の検証が主リスク |

---

## 5. Recommendations for Design Phase

### 5.1 推奨アプローチ: **Option C (Hybrid) + E1 + F1**

- 新規 worker package(`workers/pr-review/`)+ 新 CDK stack(`pr-review-stack.ts`)+ 新 buildspec(`buildspecs/pr-review.yml`)
- Azure DevOps クライアントは `workers/pr-review/src/` に private 実装(直接 `fetch`)
- Claude SDK は `@anthropic-ai/sdk`、`maxRetries` 3-5 を設定して SDK のバックオフに乗る
- ロガーは worker 内に軽量 JSON 1 行ロガー(Powertools 非依存)
- Route Registry dev エントリは pr-review-worker の dev deploy 完了後に解除(`infra/cdk/src/lib/route-registry.ts:75` のコメント条件を満たして)

### 5.2 Design 段階で確定すべきキー決定

1. **unified-diff 取得経路**: (a)/(b)/(c) のうち、Phase 1 のレビュー品質要求と Azure DevOps API 呼び出し数の最小化を両立する案を 1 つ確定。実物 PR 1 件で 3 案を試す調査タスクが design に必要。
2. **SSM 注入方式**: buildspec `env.parameter-store` 宣言を第一候補に固定。
3. **二重コメント防御**: コメント本文の HTML コメントマーカー(`<!-- correlation-id: ... -->`)+ 投稿前 `GET threads` を確定し、worker 内のコメント投稿モジュールに閉じる。
4. **diff 切り詰めポリシー**: ノイズ除外パターン列挙 + ファイル単位上限(行数 or トークン)+ 全体上限到達時のフォールバック(map-reduce or 「too large to review」コメント)。MVP は上限到達時のフォールバックを「`[truncated]` マーカー付き全体要約のみ」とする選択肢を採用するか design で決める。
5. **Claude モデル選定とプロンプト構造**: `claude-sonnet-4-6` をデフォルトとし、system prompt に prompt caching を適用。Req 1.3 の 4 観点を構造化指示として渡す。
6. **CodeBuild Project 設定**: image `aws/codebuild/standard:8.0`(Ubuntu 24.04、Node.js 24)、x86_64、compute size `BUILD_GENERAL1_SMALL` で開始、timeout `Duration.minutes(6)`(Req 1.5 の 5 分制約は worker 内 `DeadlineGuard` で強制、Project timeout は graceful 終了処理の 1 分猶予として 6 分に置く。Codex 5 巡目 Critical Issue 1 で `Duration.minutes(5)` strict 案を再修正)。
7. **dev route 復帰のリリース順序**: pr-review CDK stack の dev deploy → `route-validator` の dev assertion を `pr-review` 1 件に戻す → route-registry dev エントリを uncomment → 全環境 cdk deploy。順序は design.md に明示。
8. **SSM パス名前空間**: tech.md の `/event-router/{env}/...` を継承し、本 worker 固有の secret は `/event-router/{env}/workers/pr-review/azure-devops-pat` および `.../anthropic-api-key` を提案。

### 5.3 Research Items を design に持ち越し

- 実物 PR 1 件に対する unified-diff 取得 3 案(iterations / diffs commits / 浅い clone)の比較検証
- Sonnet 4-6 でのレビュー出力品質と入力トークン量(現実的な diff サイズ)の試算
- AWS CodeBuild ARM_64 image `aws/codebuild/standard:8.0` における Node.js 24 起動コストとビルド時間の実測(コールドキャッシュ時)
- Anthropic prompt caching の system prompt 分割パターン(本プロジェクトのレビュー基準を caching すべきかどうか)
- Azure DevOps `POST threads` の `commentType: 1`(text)と `commentType: 2`(codeChange)の挙動差(MVP は text 一択でよいか)
- 単体テストでの HTTP モック選択: `msw`(node モード)vs `nock`(古典的)vs `undici.MockAgent`(Node 24 ネイティブ親和)
- worker 失敗時に CodeBuild build 終了コードが Dispatcher Attempt Log と DLQ Notifier に正しく流れるかの dev 環境スモーク(end-to-end は Phase 7.7 で基盤側検証済)

---

# Gap Analysis Addendum: pr-review-worker (2026-05-13 再検証)

## 0. 分析サマリ

- **要件は未承認のまま**。`spec.json` は `phase=requirements-generated`、`approvals.requirements.approved=false` のため、design 前の情報整理として扱う。
- **既存ギャップ分析の主要前提は現在の作業ツリーでも有効**。`workers/pr-review/`、`buildspecs/pr-review.yml`、worker 専用 CodeBuild Project CDK stack は未存在。
- **上流契約は実装済みで安定している**。`shared/src/canonical-event.ts`、`shared/src/env-var-contract.ts`、`lambda/dispatcher/src/build-env-vars.ts`、`lambda/dispatcher/src/start-build.ts` が PR worker への入力 seam を既に固定している。
- **dev 環境は暫定 bootstrap 状態**。`infra/cdk/src/lib/route-registry.ts` の dev `pr-review` entry はコメントアウトされ、`queue-stack.ts` も空 Route Registry 時に `codebuild:StartBuild` policy を生成しない一時ガードを持つ。
- **外部 API 調査の結論は補強された**。Azure DevOps は PR iteration changes / threads API を提供し、Anthropic TypeScript SDK は `usage`、`maxRetries`、`timeout` を提供する。CodeBuild `StartBuild` は `buildspecOverride` と `idempotencyToken` を同じ API surface に持つため、Dispatcher 側の 3-field seam 維持が引き続き重要。

## 1. Current State Investigation 追加結果

### 1.1 現在も未存在の実装資産

| 不足物 | 現状 | ギャップ |
|---|---|---|
| `workers/pr-review/` | `rg --files` 上で未存在 | **Missing** |
| `buildspecs/pr-review.yml` | `buildspecs/` ディレクトリ自体が未存在 | **Missing** |
| `workers/pr-review/package.json` | `pnpm-workspace.yaml` に worker package 未登録 | **Missing** |
| worker 専用 CodeBuild CDK stack | `infra/cdk/src/lib/*` に CodeBuild Project 作成 stack なし | **Missing** |
| `@anthropic-ai/sdk` | root / package workspace 依存に未登録 | **Missing** |
| Azure DevOps API client | 既存 package に該当実装なし | **Missing** |
| worker runbook | platform E2E docs はあるが worker 固有の固定 PR dry-run 手順は未作成 | **Missing** |

### 1.2 既に利用可能な上流 seam

| 既存資産 | 現在の確認結果 | worker 側の利用方針 |
|---|---|---|
| `shared/src/canonical-event.ts` | `schemaVersion='1'`、`routing.logicalRouteId`、`resource.kind='pull_request'` と `repositoryId/pullRequestId/sourceCommit/mergeCommitId?` が zod schema 化済み | worker は直接 SQS を読まないため参照中心。契約の SoT として design traceability に使う |
| `shared/src/env-var-contract.ts` | `PullRequestEnvVars` が `EVENT_TYPE/AZURE_ORG/AZURE_PROJECT/CORRELATION_ID/REPOSITORY_ID/PR_ID/SOURCE_COMMIT/MERGE_COMMIT?` を定義済み | worker の `process.env` parser の型参照に使える |
| `lambda/router/src/route-table.ts` | `git.pullrequest.created/updated -> pr-review` 登録済み。buildspec/projectName は含めない形で固定 | worker 側変更不要 |
| `lambda/dispatcher/src/build-env-vars.ts` | PR resource から CodeBuild PLAINTEXT env override を構築済み | worker はこの env 名だけを信頼する |
| `lambda/dispatcher/src/start-build.ts` | `projectName`、`environmentVariablesOverride`、`idempotencyToken` の 3 fields のみに限定。`buildspecOverride` 等を型・実装で排除 | worker 側は buildspec 固定 project を提供すればよい |
| `lambda/dispatcher/src/resolve-project.ts` | `/event-router/{env}/routing/{logicalRouteId}/project-name` を SSM から 300s cache で解決 | worker deploy 後に Route Registry / SSM / IAM を復帰させる必要あり |

### 1.3 dev bootstrap 復帰に必要な変更

`docs/e2e-dev-checklist.md` と `route-registry.ts` のコメントから、worker 完成後の復帰作業は design / tasks に明示すべきである。

1. `pr-review-runner-dev` CodeBuild Project を worker stack で先に deploy。
2. `infra/cdk/src/lib/route-registry.ts` の dev entry を復活。
3. `infra/cdk/src/lib/route-registry.test.ts` と `route-registry-drift.test.ts` の dev assertion を `pr-review` 1 件に戻す。
4. `infra/cdk/src/lib/queue-stack.ts` の `[PHASE 7.7 TEMP]` 空配列ガードを撤去するか、少なくとも dev entry 復帰時に固定 ARN policy が生成されることをテストで確認する。
5. `docs/e2e-dev-checklist.md` のシナリオ B/C/D/H の CodeBuild 起動観測を復帰後に実行。

## 2. Requirements Feasibility Analysis 追加

| Requirement | 追加確認 | ギャップ分類 |
|---|---|---|
| Req 1 / 3 PR 情報・diff・コメント投稿 | Microsoft Learn で PR iterations / iteration changes / threads API を確認。PR 全体コメントは threads API で実現可能。ただし unified diff 生成は API 単体ではまだ要設計 | **Missing + Unknown** |
| Req 2 入力契約 | Dispatcher env var contract は既に実装済み。worker は `process.env` の zod parse と欠落ログだけを実装すればよい | **Extend** |
| Req 4 Claude API | Anthropic TypeScript SDK は response `usage`、`maxRetries`、`timeout` を公式 docs で確認。5 分制約のため SDK default timeout 10 分以上を必ず override する必要がある | **Missing + Constraint** |
| Req 5 secrets / IAM | platform 側 `StorageStack` は SecureString を CFN 管理しない方針。worker stack でも SecureString 値そのものは作らず、parameter name と IAM/KMS decrypt 権限だけを所有する方針が整合的 | **Constraint** |
| Req 6 CodeBuild Project | platform CDK app は Storage/Archive/Queue/Webhook の 4 stack のみ。worker stack 追加と `buildApp()` wiring が必要 | **Missing** |
| Req 7 二重コメント防御 | 上流の 3 層 idempotency はあるが、worker 失敗・手動再実行・5 分窓外再試行に対する PR 表示面の重複防御は未実装 | **Missing** |
| Req 8 観測性 | platform Lambda は構造化ログが厚いが、CodeBuild worker 用 logger は未存在。`CORRELATION_ID` を全ログ行に含める軽量 logger が必要 | **Missing** |
| Req 9 テスト | `vitest` と `aws-sdk-client-mock` は既存。Azure/Claude HTTP client は直接 `fetch` 採用なら `undici.MockAgent` を第一候補にできる | **Extend + Missing** |

## 3. Implementation Approach Options 追加評価

### Option B: worker 専用 package + worker 専用 stack

引き続き viable。既存 platform が「worker は別 spec が所有する」という形で dev Route Registry を一時的に外しているため、worker stack を platform stack に過度に混ぜない方が責務境界に合う。

### Option C: Hybrid(推奨を維持)

既存分析の推奨を維持する。特に以下は現在のコードベースと整合する。

- Azure DevOps client は初期実装では `workers/pr-review/src/azure-devops-client.ts` に閉じる。
- Claude client は `workers/pr-review/src/claude-reviewer.ts` に閉じる。
- JSON line logger は `workers/pr-review/src/logger.ts` に閉じる。
- CodeBuild Project construct は `infra/cdk/src/lib/pr-review-worker-stack.ts` として新規作成し、将来 worker が 2 件になった時点で共通 construct 抽出を検討する。
- `shared/` への新規抽出は最小限に留める。現時点で共有すべきものは env var 型参照だけで十分。

### Option G: buildspec `env.parameter-store` vs worker runtime SSM fetch

再評価すると、Req 5.3 の「CodeBuild build 出力」漏洩リスクと Req 8 の redaction 制御を考慮し、**worker runtime SSM fetch を第一候補に寄せる価値がある**。

- buildspec `env.parameter-store`: 実装は単純。ただし secret が process env として長く残り、誤ログ・環境 dump・child process 継承の blast radius が大きい。
- runtime SSM fetch: `@aws-sdk/client-ssm` と `kms:Decrypt` が必要だが、取得後に request header 作成へ閉じ込められ、logger の allowlist と合わせて制御しやすい。

design では、`SecureString` 値そのものは CDK で作成せず、SSM parameter path と IAM/KMS decrypt 権限だけを worker stack が管理する案を比較する。

## 4. External Dependency Research 追加

### Azure DevOps REST API

- PR iteration changes は `GET .../pullRequests/{pullRequestId}/iterations/{iterationId}/changes?api-version=7.1` で取得でき、`$top` 最大 2000、`$skip` ページング、`$compareTo` 指定を持つ。
- PR threads は list / get / create / update 操作を持ち、全体コメント投稿は `POST .../pullRequests/{pullRequestId}/threads?api-version=7.1` で実現可能。
- PR metadata は Pull Requests API の get 系で取得可能。
- 参照:
  - https://learn.microsoft.com/en-us/rest/api/azure/devops/git/pull-request-iteration-changes/get?view=azure-devops-rest-7.1
  - https://learn.microsoft.com/en-us/rest/api/azure/devops/git/pull-request-iterations/list?view=azure-devops-rest-7.1
  - https://learn.microsoft.com/en-us/rest/api/azure/devops/git/pull-request-threads?view=azure-devops-rest-7.1
  - https://learn.microsoft.com/en-us/rest/api/azure/devops/git/pull-request-threads/create?view=azure-devops-rest-7.1
  - https://learn.microsoft.com/en-us/rest/api/azure/devops/git/pull-requests?view=azure-devops-rest-7.1

### Anthropic TypeScript SDK

- SDK は response object に `usage` を持つため、Req 4.5 の input/output token logging は実装可能。
- retry は default 2 回で、connection error、408、409、429、5xx が対象。`maxRetries` で client/request 単位に調整できる。
- timeout は default 10 分以上になり得るため、Req 1.5 の 5 分制約では client/request timeout を worker 全体 deadline より短く設定する必要がある。
- 参照: https://platform.claude.com/docs/en/api/sdks/typescript

### AWS CodeBuild StartBuild

- `StartBuild` は `buildspecOverride`、`sourceVersion`、`environmentVariablesOverride`、`idempotencyToken` など多数の override を同一 API に持つ。
- `idempotencyToken` は 5 分有効。同じ token で parameter を変えると mismatch error になる。
- AWS docs は `buildspecOverride` が実行コマンドを変え得るため信頼できる buildspec location / condition key を促している。現行 Dispatcher の 3-field wrapper はこのリスクに対する正しい防御である。
- 参照: https://docs.aws.amazon.com/codebuild/latest/APIReference/API_StartBuild.html

## 5. Effort & Risk 更新

| 項目 | Effort | Risk | 更新理由 |
|---|---|---|---|
| worker package / buildspec skeleton | S | Low | 未存在だが monorepo pattern は明確 |
| worker stack + app wiring + IAM/KMS/SSM path | M | Medium | platform stack との依存順序と dev bootstrap 復帰が絡む |
| Azure DevOps metadata / threads client | S-M | Medium | API は明確だが PAT scope と 401/403 分岐の検証が必要 |
| Azure DevOps diff assembly | M | Medium-High | iteration changes だけではレビュー用 unified diff 生成戦略が未確定 |
| Claude review generation | S-M | Medium | SDK は揃うが 5 分 deadline、モデル、prompt、token 上限の調整が必要 |
| duplicate comment defense | S | Medium | marker + thread list で実装可能だが Azure response shape の実 PR 検証が必要 |
| worker structured logger | S | Low | Lambda logger を流用せず JSON line を実装するだけ |
| unit tests / dry-run docs | M | Low-Medium | HTTP mock 方針と固定 PR smoke 手順の具体化が必要 |

総合は **M-L(6-10 dev days) / Risk Medium**。主リスクは diff assembly と CodeBuild/IAM 復帰順序であり、基盤側 Router/Dispatcher の再設計リスクは低い。

## 6. Design Phase への推奨事項

1. **Option C を採用候補として設計する**: worker package、buildspec、worker stack は新規。共通化は Phase 2 以降に遅延。
2. **diff 取得は design で小さな実 PR 検証タスクを置く**: iterations + changes + items による API 構成と、浅い clone + `git diff` のどちらが 5 分制約に合うかを比較する。
3. **secret 取得方式を明示比較する**: buildspec `env.parameter-store` と runtime SSM fetch を Req 5.3 / Req 5.6 / blast radius の観点で比較し、runtime fetch を第一候補に置く。
4. **worker 内 deadline manager を設計に入れる**: CodeBuild timeout とは別に、worker 起動から 5 分未満で Azure/Claude の新規呼び出しを止める `AbortController` / deadline check が必要。
5. **二重コメント防御を設計に入れる**: `<!-- pr-review-worker correlation-id: ... -->` のような不可視 marker と `GET threads` pre-flight をテスト対象にする。
6. **dev bootstrap 復帰を tasks に分解する**: CodeBuild Project deploy、Route Registry dev entry 復帰、queue-stack temporary guard の扱い、E2E シナリオ B/C/D/H 再実行を個別 task にする。

---

# Design Synthesis Outcomes (2026-05-12 design 確定)

`design.md` を生成するにあたって 3 つの synthesis レンズ(Generalization / Build-vs-Adopt / Simplification)を適用し、以下の決定で実装スコープを確定した。詳細根拠は `design.md` 本文に集約済み。本セクションは `design.md` を読まずに「なぜそうなったか」を後追いできるための追補。

## 1. Generalization の結論

- worker shell(env-validator、secret-loader、logger、deadline-guard、idempotency marker、HTTP retry wrapper)は Phase 2/3 worker でも繰り返し必要になるが、**Phase 1 では `workers/pr-review/src/` 内 private** に閉じる。`structure.md` の「2 箇所で書いた瞬間に shared/ へ切り出す」哲学に従い、WorkItem worker が同一構造を要求した時点(Phase 2)で `shared/` 昇格を判断する。
- Azure DevOps クライアントは PR 系 4 エンドポイントに絞った worker-private 実装。Phase 2 で WorkItem 系エンドポイントを足す際に共通化を再評価。
- CDK CodeBuild Project Construct を共通ファクトリ化しない(Worker 2 件目で着手)。Phase 1 はあえて重複を許容してリリース速度を優先。

## 2. Build-vs-Adopt の結論

- **Adopt**:
  - `@anthropic-ai/sdk` ^0.95.x — 408/409/429/5xx の自動指数バックオフ、`usage` フィールド、`maxRetries` / `timeout` 公式 API、prompt caching `cache_control` を備える。
  - `diff` ^7.x — `createPatch(filename, oldStr, newStr)` で unified diff 生成。実績豊富(週 ~30M DL)。
  - `zod` ^4.4.x — 既存 monorepo と同 version、env / Azure response の境界 parse。
  - `@aws-sdk/client-ssm` — 既存 monorepo 採用済、SecretLoader の `GetParameterCommand` で利用。
  - `undici.MockAgent` — Node 24 ネイティブ、追加依存ゼロで Azure / Anthropic HTTP モックに利用。
- **Build**(worker package 内 ~250 LoC 想定):
  - Azure DevOps REST クライアント(4 メソッド、`api-version=7.1` 固定、Basic 認証、`Retry-After` 尊重、5xx 指数バックオフ、zod parse)。
  - JSON 1 行 Logger(`process.stdout.write` ベース、`correlationId` 必須、redactKeys allowlist)。Powertools Logger は Lambda context 依存のため流用不可。
  - DeadlineGuard(`AbortController` + `checkpoint()` 手動チェック、5 分予算)。
  - CommentMarker(`<!-- pr-review-worker:correlation-id=... -->` HTML コメント emit / detect)。
  - PromptBuilder(system + user メッセージ組立、4 観点指示、`cache_control: { type: 'ephemeral' }` 付与)。
  - DiffBuilder + NoiseFilter + Truncation(純粋関数の小モジュール群)。

## 3. Simplification の結論

- **diff 取得経路は 1 つに固定**: `iterations + iteration changes + items` 経路を採用。`GET /diffs/commits` 経路と「浅い `git clone`」経路は Phase 1 では実装しない。実 PR で破綻したら Open Question #2 として切替判断する。
- **secret 注入経路は 1 つに固定**: worker runtime SSM fetch のみ。buildspec `env.parameter-store` 経路は採用しない(blast radius 縮小、redact 制御の容易性、`process.env` 経由の child process 継承回避)。
- **Claude モデルは 1 つに固定**: `claude-sonnet-4-6`。escalation ロジック(opus-4-7 への切替)は Phase 1 リリース後の運用ログを見て判断。
- **truncation 戦略は MVP 1 セット**: noise file 除外 + ファイル単位 500 行上限(冒頭 250 + 末尾 250 + `[truncated]` marker)+ 全体 256KB 上限超過時 placeholder 化。map-reduce(per-file 要約 → 全体要約)は Phase 1 では作らない。
- **CDK stack は 1 つに固定**: `pr-review-worker-stack.ts` 単独。共通 CodeBuild Construct のファクトリ化は Phase 2 worker 出現後に検討。
- **再試行戦略は SDK 標準に乗る**: Anthropic SDK の `maxRetries: 4` に依拠し、worker 側で自前 wrapper を書かない。Azure DevOps クライアントのみ自前で `Retry-After` 尊重 + 指数バックオフを実装(SDK 不採用のため)。

## 4. Design に固定した数値・命名

| 項目 | 値 | 根拠 |
|---|---|---|
| worker 全体 deadline | 5 分(300000 ms) | Req 1.5 |
| Anthropic SDK `timeout` | 2.5 分(150000 ms) | 5 分予算配分: Claude single-call ≤ 2.5 分 + Azure fetch and post ≤ 2 分 + buffer 30s。kiro-validate-design Critical Issue 1 で 240000 から修正(per-request timeout × retries の worst case が deadline を超え、Azure 5xx retry budget を圧迫するため) |
| Anthropic SDK `maxRetries` | 2 | SDK 既定値。`maxRetries=4` では Claude が遅延応答した場合に Azure コメント投稿に時間を残せないリスクが高いため減らした |
| Azure DevOps `api-version` | 7.1 | 2026 時点 GA |
| Azure DevOps client `maxRetries` 5xx | 4 | 初期 500 ms、最大 4 秒の指数バックオフ |
| Azure DevOps client `maxRetries` 429 | 3 | `Retry-After` ヘッダ尊重 |
| Claude モデル | `claude-sonnet-4-6` | Phase 1 デフォルト |
| diff ファイル単位上限 | 500 行(冒頭 250 + 末尾 250) | 経験則、Phase 1 で運用調整 |
| diff 全体上限 | 256 KB(prompt 全体バイト数) | Sonnet 4-6 入力 token 数の経済的上限想定 |
| CodeBuild Project 名 | `pr-review-runner-{env}` | Route Registry エントリと一致(`infra/cdk/src/lib/route-registry.ts:75-81`) |
| CodeBuild build timeout | 6 分(`Duration.minutes(6)`) | Codex 5 巡目 Critical Issue 1 で 5 分 strict から再修正。Req 1.5「CodeBuild 起動から 5 分」は worker 内 `DeadlineGuard`(`CODEBUILD_START_TIME + 300000ms` 絶対 deadline)で本質的に強制、CodeBuild Project timeout 6 分は graceful 終了処理(`stage: 'deadline-exceeded'` ログ flush、AbortSignal propagation、stdout drain)の **1 分猶予** に位置付け。`TIMED_OUT` も `FAILED` と並んで EventBridge ルールで SNS FailureTopic に publish。worker 起動直後の `DeadlineGuard.checkpoint('worker-start', 60_000)` で残予算 60 秒未満なら Azure / Claude 呼出前に非ゼロ終了する二重防御 |
| FailureTopic 参照方法 | Cross-stack reference(`PrReviewWorkerStack` props に `failureTopic: sns.Topic`)+ QueueStack の `public readonly failureTopic` 追加 | Codex 5 巡目 Critical Issue 2 で確定。imported `Topic.fromTopicArn()` は `addToResourcePolicy()` / `grantPublish()` が silent failure を起こすため不採用。同一 CDK app 内で QueueStack の Topic construct を props として受け取り、SSM `SsmPaths.failureTopicArn(env)` 公開は他消費者向けに残す |
| EventBridge → SNS publish 権限付与 | `events.Rule.addTarget(new targets.SnsTopic(props.failureTopic, { message: events.RuleTargetInput.fromObject({...}) }))` | Codex 6 巡目 Critical Issue 1 で `grantPublish(rule)` 案を破棄(`events.Rule` は `IGrantable` 非実装、compile error)。`aws-events-targets.SnsTopic` の `bind()` が CDK 標準動作で `AWS::SNS::TopicPolicy`(`events.amazonaws.com` ServicePrincipal + `aws:SourceArn = rule.ruleArn` 条件)を自動生成。`pr-review-worker-stack.test.ts` で synth に当該 TopicPolicy が含まれることを assertion |
| CDK app entry path | `infra/cdk/src/bin/app.ts`(`infra/cdk/bin/app.ts` ではない) | Codex 6 巡目 Critical Issue 2 で実リポ確認、`infra/cdk/src/bin/` が正パス。design.md / research.md 内の `infra/cdk/bin/app.ts` 表記 5 箇所を `infra/cdk/src/bin/app.ts` に統一 |
| 段階的フィルタリング(API 爆発防止) | (a) IterationChange path-based NoiseFilter → (b) ファイル数 cap(40)→ (c) binary candidate skip → (d) `getItem` を kept files のみに実行 | Codex 7 巡目 Critical Issue 1 で確定。100 ファイル PR(lockfile 80 + image 5)でも `getItem` 呼出を最大 30 回(15 files × 2 sides)に抑制、Azure rate limit と 5 分 deadline を両立。NoiseFilter interface を `filterIterationChanges(changes, opts)` に変更し `IterationChange` 段階で path 判定する責務に縮小 |
| 失敗通知の CORRELATION_ID enrichment | EventBridge → WorkerFailureNotifier Lambda → SNS FailureTopic(`@aws-sdk/client-codebuild` の `BatchGetBuildsCommand` で env vars を取得して CORRELATION_ID / PR メタを enrich) | Codex 7 巡目 Critical Issue 2 で確定。EventBridge → SNS 直結だと CodeBuild state change event に `CORRELATION_ID` が含まれず運用者が単一通知から CloudWatch Logs まで追跡できない。`lambda/pr-review-failure-notifier/` package を新規追加、IAM は `codebuild:BatchGetBuilds` on project ARN + `sns:Publish` on failureTopic のみ |
| 構造化ログのスコープ | worker process(`node dist/index.js`)の stdout のみ JSON 1 行構造化。`install` / `build` phase の生 stdout は CodeBuild 組み込みログ(非構造化)で対象外、phase 境界のみ buildspec から `echo` で JSON 1 行を CORRELATION_ID 付き出力 | Codex 7 巡目 Critical Issue 3 で確定。requirements.md Req 8.1 wording を「worker プロセスが出力するすべてのログ行」に明確化、buildspec の `install_start` / `install_end` / `build_start` / `build_end` / `worker_start` の 5 境界点で構造化観察 |
| SOURCE_COMMIT iteration マッチング | Orchestrator が `listIterations` の戻り値から `iterations.find(it => it.sourceRefCommit === input.sourceCommit)` で一意選択、一致なしは `AzureClientError(category: 'iteration-not-found')` で非ゼロ終了 | Codex 4 巡目 Critical Issue 1 で確定。Service Hook 遅延配送や source branch update で「古い `SOURCE_COMMIT` だが iteration 一致なし」となるケースで、新規 iteration の最新 diff を誤って Claude に渡す事故を防ぐ。`AzureDevOpsClient.listIterations` の戻り型 `Iteration` に `sourceRefCommit` / `targetRefCommit` を必須フィールドとして公開 |
| CodeBuild image | `aws/codebuild/standard:8.0`(x86_64) | Node.js 24 ネイティブ、ARM_64 は Phase 1 後半検討 |
| Compute type | `BUILD_GENERAL1_SMALL` | MVP、コスト最小 |
| SSM パス PAT | `/event-router/{env}/workers/pr-review/azure-devops-pat` | platform 既存名前空間継承。**CDK では作成せず**、運用者が `aws ssm put-parameter --type SecureString --key-id alias/event-router-{env}-pr-review-worker` で投入(`webhook-stack.ts:13-14` の確立パターンに従う) |
| SSM パス Anthropic key | `/event-router/{env}/workers/pr-review/anthropic-api-key` | 同上 |
| KMS CMK alias | `alias/event-router-{env}-pr-review-worker` | worker stack で新規作成 |
| コメント marker | `<!-- pr-review-worker:correlation-id=${correlationId} -->` | 二重コメント検出に必要、HTML コメントで PR 画面非表示 |
| Azure thread POST body | `{ comments: [{ parentCommentId: 0, content, commentType: 1 }], status: 1 }` | PR-level overall thread、text 型、active |
| ビルドパターン | `pnpm --filter @event-router/pr-review-worker build`(tsc -b → `workers/pr-review/dist/index.js`)→ `node ./dist/index.js` | 既存 monorepo パターン(`lambda/router/package.json`、`lambda/dispatcher/package.json` ベリファイ済)。`node ./src/*.ts` 形式は採用しない(NodeNext + composite 構成と整合させるため、Codex Critical Issue 3) |
| 失敗通知経路 | PrReviewWorkerStack の EventBridge ルール → 基盤 SNS FailureTopic publish | CodeBuild `BuildStatus` ∈ {FAILED, STOPPED, TIMED_OUT} を Topic 共有で通知(Codex Critical Issue 1)。`/event-router/{env}/notifications/failure-topic-arn` SSM パスを ARN 参照 |
| SecureString 取扱 | CDK は値本体を作らず、`StringParameter.fromSecureStringParameterAttributes()` で path 参照 + IAM/KMS Decrypt grant のみ | `String` 型シェル経由で平文化される運用経路を構造的に排除(Codex Critical Issue 2、`webhook-stack.ts:13-14` 整合) |
| 5 分 deadline 起点 | `CODEBUILD_START_TIME`(Unix ms epoch、CodeBuild 組み込み)を絶対時刻基準とする | Req 1.5「CodeBuild 起動から 5 分」を厳密に満たす。buildspec の install / build phase 時間も予算内に含まれる(Codex 2 巡目 Critical Issue 1)。`DeadlineGuard` interface を `createDeadlineGuard({ deadlineEpochMs })` に変更、`EnvValidator` で `CODEBUILD_START_TIME` を必須読込 |
| CodeBuild Source | GitHub `aGFydWtp/azure-devops-automation-hub` の `main` branch、`cloneDepth: 1`、`reportBuildStatus: false` | S3 / CodeCommit / NO_SOURCE は採用しない。buildspec は `BuildSpec.fromSourceFilename('buildspecs/pr-review.yml')`。worker code / buildspec 変更は main merge で反映(CDK 再デプロイ不要)、Req 6.4「再デプロイで反映 **できる**」を満たす(Codex 2 巡目 Critical Issue 2) |
| GitHub source credential | SSM SecureString `/event-router/{env}/github/source-credential-token` に運用者が PAT 投入 → `aws codebuild import-source-credentials --token <値> --server-type GITHUB --auth-type PERSONAL_ACCESS_TOKEN` で AWS account / region に 1 回登録 | tech.md の SSM SecureString 一元管理規約と整合、Secrets Manager 不使用 |
| install / build 予算配分 | install ≤ 60 秒、tsc -b ≤ 30 秒、worker 内処理 ≤ 約 3.5 分、buffer 30 秒 | 5 分の `CODEBUILD_START_TIME` 起点予算配分。Migration S10 で実測検証(95 パーセンタイル超過時は pnpm store cache 導入を Phase 1 後半で判断) |
| SSM FailureTopic path | `/event-router/{env}/notifications/failure-topic-arn`(`infra/cdk/src/lib/shared/ssm-paths.ts:91` の `SsmPaths.failureTopicArn(env)` helper 経由で参照) | 既存 SoT は `notifications/...`(ssm-paths.ts コメント L88-89 にも「`sns/failure-topic-arn` ではない」と明記)。3 巡目 Codex Critical Issue 1 で初期記述 `sns/...` の誤りを訂正、worker stack 内では path を直書きせず helper 経由で参照する規約を確立 |
| DiffBuilder interface | `resolveBase(change: IterationChange)` / `resolveTarget(change: IterationChange)`、`FileDiff.originalPath?: string` を rename 時のみ設定 | Codex 3 巡目 Critical Issue 3 で確定。`change.changeType === 'rename'` のとき base 側 `originalPath` / target 側 `path` を分岐する責務を resolve 関数側に閉じる。tasks 段階に持ち越さない |
