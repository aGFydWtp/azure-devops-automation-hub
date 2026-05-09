# 運用ドキュメント (event-router-platform)

## 概要

本ドキュメントは Azure DevOps Service Hook → AWS イベントルータ基盤(`event-router-platform`)の **運用手順** を SRE / 運用者向けに集約する。

- 取り扱う内容: 初回 bootstrap、シークレットローテーション、buildspec 変更フロー、複数環境(dev / staging / prod)運用、外部仕様依存の四半期レビュー、観測性の入口。
- 取り扱わない内容: 障害発生時の対応(`docs/runbook.md` 参照)、worker 個別の運用(各 worker spec 配下のドキュメント参照)。
- 対応する仕様参照: `requirements.md` Req 1.7 / Req 3.5 / Req 7.4 / Req 10.4 / Req 10.6 / Req 10.9, `design.md` line 281-287 (bootstrap 順序), line 1025-1041 (SecureString 運用境界), line 1373-1396 (External Spec Dependencies)。

## 前提環境

- **AWS account / region**: 単一アカウント・単一リージョン構成 (Req 10.2)。dev / staging / prod ごとに別アカウント または別リージョンを推奨。
- **環境分離方針** (Req 10.5 / 10.9):
  - 同一 IaC (`infra/cdk/`) から `--context env=dev|staging|prod` で 3 環境を構成する。
  - SSM Parameter Store のパスは `/event-router/{env}/...` で完全に隔離される。
  - dedup レコード (DynamoDB)、SQS キュー、SNS Topic、S3 Archive Bucket は環境ごとに独立(`removalPolicy: RETAIN` 設定済、Req 10.8)。
- **必要権限**: 初回 bootstrap を実行する運用者は、対象 AWS アカウントで以下の API 呼び出し権限を持つこと。
  - `cloudformation:*` (CDK deploy)
  - `kms:CreateAlias`, `kms:CreateKey` (CDK が CMK を作成)
  - `ssm:PutParameter` + 対象 KMS CMK への `kms:Encrypt` (SecureString 投入)
  - `ssm:GetParameter` (疎通確認)
- **ツール**: AWS CLI v2 以降、Node.js 24 LTS、pnpm、`npx cdk` (devDependency 経由)。

## 初回 bootstrap (3 ステップ)

`event-router-platform` のデプロイは **「(1) CDK で AWS リソース作成 → (2) AWS CLI で SecureString 投入 → (3) 疎通テスト」の 3 ステップ順序を design 上で確定** している (`design.md` line 282-286)。CloudFormation / CDK は `AWS::SSM::Parameter` の `Type=SecureString` を作成できないため、機微値の登録は **Step 2 で必ず外部から実施** する (Req 10.4 / `design.md` line 281)。

### Step 1: CDK で全 4 stack を deploy

```bash
cd infra/cdk
pnpm tsc -b
npx cdk deploy --all --context env={env}
```

このステップで以下が作成される。

| Stack | 主な作成物 |
| --- | --- |
| `event-router-{env}-storage` | DynamoDB Idempotency Table, Dispatch Attempt Log Table |
| `event-router-{env}-archive` | S3 Archive Bucket (Object Lock COMPLIANCE), Bucket KMS Key |
| `event-router-{env}-queue` | SQS Main Queue / DLQ, SNS Failure Topic, Dispatcher / Notifier Lambda, EventBridge Scheduler (rate 1 min) |
| `event-router-{env}-webhook` | API Gateway HTTP API, Router Lambda, **KMS CMK `alias/event-router-{env}` (SecureString 用)**, IAM Grant |

この時点では **SecureString が未存在**のため、Service Hook の Test notification を送ると Router Lambda は `ParameterNotFound` で fail-fast し、HTTP 500 + 構造化ログ `error:secret-bootstrap-missing` を返す (`design.md` line 1224)。これは **bootstrap 未完を検知するための意図された挙動** であり、Step 2 完了で解消される。

### Step 2: AWS CLI で SecureString を投入

CDK は SecureString を作成しないため (`design.md` line 281)、以下の AWS CLI コマンドで Step 1 で作成された KMS CMK 配下に Service Hook 共有シークレットを登録する。

```bash
aws ssm put-parameter \
  --type SecureString \
  --key-id alias/event-router-{env} \
  --name /event-router/{env}/auth/shared-secret \
  --value '<service-hook-shared-secret>' \
  --region <region>
```

**コマンド要素の解説**:

- `--type SecureString` (必須): 平文 `String` 型での保存は Req 10.4 で禁止されている。
- `--key-id alias/event-router-{env}` (必須): Step 1 で CDK が作成した CMK エイリアス。Lambda 実行ロールはこの CMK のみへ `kms:Decrypt` を持つ最小権限であり、AWS managed key (`alias/aws/ssm`) を使うと復号できない。
- `--name /event-router/{env}/auth/shared-secret`: 環境分離 (Req 10.5)。
- `--value '<service-hook-shared-secret>'`: シェル履歴・CI ログに残らないよう、**入力経路に注意**(可能なら `--cli-input-json file://` 経由 + ファイル削除)。

> 値生成の指針: 32 byte ランダム文字列 (`openssl rand -base64 32`) 推奨。Service Hook 側設定で同値を Basic 認証パスワードとして登録する。

### Step 3: Service Hook Test notification で疎通確認

1. Azure DevOps プロジェクトの **Service Hooks > 該当サブスクリプション > Test** から Test event を送信する。
2. **期待結果**: HTTP 200 が返ること (Router の Powertools Parameters cache TTL は 30 秒 (`design.md` line 1038-1041) のため、Step 2 投入直後の 1 回目で 500 を観測する場合がある。30 秒 + α 待ってから再 Test)。
3. **失敗時の確認順**:
   - HTTP 500 + `error:secret-bootstrap-missing` が継続: SecureString が **目的の env パスに** 投入されているか `aws ssm get-parameter --name /event-router/{env}/auth/shared-secret --with-decryption` で確認。
   - HTTP 401: Service Hook 側の Basic 認証パスワードが SecureString 値と一致しているか確認。
   - HTTP 503: 一時的インフラ障害(SSM / DDB / SQS スロットルなど)。`Retry-After: 30` ヘッダ付きで Service Hook 側の自動再送 (8 回まで) に委ねる (`design.md` line 1212)。

## シークレットローテーション (Req 1.7)

シークレット値の変更は **コード変更を伴わず SSM Parameter Store のパラメータ更新だけで適用可能** とする (Req 1.7)。

### 通常ローテーション手順

```bash
aws ssm put-parameter \
  --type SecureString \
  --key-id alias/event-router-{env} \
  --name /event-router/{env}/auth/shared-secret \
  --value '<new-shared-secret>' \
  --overwrite \
  --region <region>
```

- **Lambda 再デプロイは不要**: Powertools Parameters の `cacheTtlSeconds=30` (`design.md` line 1038-1041) により、最大 30 秒以内に Router Lambda は新値を取得する。
- **Step 2 と同じコマンド**だが `--overwrite` フラグが必要(初回登録時は不要)。

### Gradual rotation (新旧併存) 手順

Service Hook の secret 変更と SSM の `put-parameter --overwrite` は **同時刻に切り替えられない**(Powertools cache TTL 30 秒 + Service Hook 側の反映タイムラグがある)。瞬断を避けたい場合は以下の手順で gradual rotation する。

1. 新シークレットを生成。
2. Service Hook の subscription を **複製** し、複製側に新シークレットを設定する(旧 subscription は当面残す)。
3. SSM SecureString を新シークレットで `--overwrite` 更新。
4. **30 秒以上待機** (Powertools cache TTL 経過)。
5. 新 subscription の Test notification で 200 確認。
6. 旧 subscription を削除。

### ローテーションログの監査

- ローテーション完了後、**24 時間** は CloudWatch Logs Insights で `error:secret-bootstrap-missing` / `rejected:auth` の発生数推移を監視する。
- 想定外の発生があれば、subscriber 側で旧シークレット参照が残っている可能性。

## buildspec 変更フロー (Req 3.5)

**重要 — 運用画面・API 経由での動的変更は提供しない。** これは Req 3.1-3.5 の構造的セキュリティ要件である(Webhook payload や任意 runtime 入力経由の buildspec 注入を、共有シークレット認証の侵害ケースも含めて構造的に不可能にするための設計選択)。

### 変更フロー

CodeBuild Project の buildspec を変更する正規の手順は **以下の 1 経路のみ** とする (Req 3.5、`design.md` line 568)。

1. **worker のソースリポジトリ上の buildspec ファイルを変更** する(該当 worker spec の責務)。
2. **CDK 再デプロイ** (`pnpm tsc -b && npx cdk deploy --all --context env={env}`) で CodeBuild Project の `source.buildSpec` を反映する。

### 提供されない経路 (構造的に不可能)

以下はいずれも **動的変更経路として提供しない**(運用画面・API 経由不可)。

- Webhook payload 経由の buildspec 上書き → Router 段で `buildspecOverride` 等の上書きパラメータを **一切渡さない** (`StartBuildParams` 独自最小型で型レベルに排除、Req 3.2 / 3.4)。
- SSM Parameter Store 経由の buildspec 値設定 → SSM 値は projectName 取得のみに使い、buildspec 系パスは設計上存在しない (Req 3.3)。
- AWS Console / AWS CLI の `start-build --buildspec-override` を運用ツールとして提供 → 運用者ロールには CodeBuild の buildspec 上書きを許可する IAM Policy を割り当てない(Dispatcher Lambda の IAM Role は Route Registry の Project ARN に Resource 束縛されており `StartBuild` のみ許可)。

### 緊急時の例外

- **想定**: buildspec の重大バグで全ジョブが失敗するなど、CDK 再デプロイを待てないインシデント。
- **対応**: 該当 CodeBuild Project の Reserved Concurrency を一時的に `0` に下げる(`aws codebuild update-project ... --concurrent-build-limit 0`)、または Dispatcher Lambda の reservedConcurrency を `0` に下げて受信を停止する。**buildspec 自体の動的変更は行わない**。
- 復旧後は通常の変更フロー(repo 修正 + CDK 再デプロイ)で対処する。

## multi-env 運用 (Req 10.9)

- 同一 IaC (`infra/cdk/`) から `--context env=dev|staging|prod` で 3 環境作成可能 (Req 10.9)。
- SSM パスは `/event-router/{env}/...` で完全分離 (Req 10.5)。
- 各環境ごとに **Step 2 の SecureString bootstrap が必要** (環境ごとに別 KMS CMK + 別 SecureString)。
- dedup 記録 (DynamoDB) / DLQ メッセージ / S3 Archive は `removalPolicy: RETAIN` で stack 削除に追従しない (Req 10.8)。誤って `cdk destroy` した場合も、再作成後に同じ環境のデータを参照できる。
- 環境共通の運用パラメータ (`/event-router/{env}/idempotency/router-ttl-seconds` 等) は CDK が空シェルで登録 → 運用で `aws ssm put-parameter --overwrite` で値更新する。値変更は Powertools Parameters cache TTL (30 秒) で順次反映 (Req 10.6)。

## SSM パラメータ更新時の参照側挙動 (Req 10.6)

参照側コンポーネントの再起動 / 再デプロイ要否は以下のとおり (`design.md` line 1038-1041 / Req 10.6)。

| パラメータ種別 | 更新時の挙動 | 参照側の対応 |
| --- | --- | --- |
| Lambda runtime が読む SSM (例: `auth/shared-secret`, `idempotency/*-ttl-seconds`, `dispatcher/max-throttle-attempts`, `notifier/*`) | Powertools Parameters cache TTL 30 秒以内に新値を取得 | **再起動・再デプロイ不要**。30 秒待機のみ。 |
| SQS event source mapping の `BatchSize` | EventSourceMapping resource property のため、Lambda runtime での SSM 読込では反映されない | **CDK 再デプロイ必須**。緊急時は `aws lambda update-event-source-mapping --uuid <esm-id> --batch-size <N>` で runtime 上書き可だが、CDK 上の値とドリフトする (`design.md` line 1020-1023)。 |
| `routing/{logicalRouteId}/project-name` | CDK Route Registry が SoT。**手動編集禁止** (`design.md` line 1018) | 変更は Route Registry のソース修正 + CDK 再デプロイ。 |
| S3 Object Lock retention 日数 (`dlq-archive/lock-retention-days`) | COMPLIANCE モードのため **短縮不可、延長のみ可** (`design.md` line 1016) | 値更新後、新規 PutObject 分のみに適用。既存 archive object の retention は変更されない。 |

## External Spec Dependencies (四半期レビュー)

本基盤の保証は Azure DevOps Service Hook と AWS の **外部仕様** に部分的に依存する (`design.md` line 1373-1396)。**四半期レビュー** で確認日と変更有無を更新し、差分なしでも確認日を更新して点検履歴を残す。

| 項目 | 値 | 出典 / 確認日 | 設計への影響 | 次回レビュー |
| --- | --- | --- | --- | --- |
| Powertools Idempotency | `@aws-lambda-powertools/idempotency ^2.31.0` | <https://docs.powertools.aws.dev/lambda/typescript/> / 2026-05-08 | dedup 三層抑止の実装基盤 | 2026 Q3 |
| AWS CDK | `aws-cdk-lib ^2.253.x` | <https://docs.aws.amazon.com/cdk/api/v2/> / 2026-05-08 | IaC の唯一の生成元 (Req 10.1) | 2026 Q3 |
| Hono (Router) | `hono ^4.12.16` | <https://hono.dev/> (CVE 追従) / 2026-05-08 | Router HTTP ハンドリング | 2026 Q3 |
| Node.js | 24 LTS | <https://nodejs.org/en/about/previous-releases> / 2026-05-08 | Lambda runtime バージョン (LTS 維持) | 2027-04 (24 EOL) |
| Service Hook retry 対象コードと回数 | `408/502/503/504` で最大 8 回再送、間隔最大数十分 | Microsoft Learn `azure/devops/service-hooks/troubleshoot` / 2026-05-08 | Router TTL **6h** / Dispatcher TTL **14d** / HTTP 503+`Retry-After` の retry 経路 / HTTP 500 は probation 許容 | 2026 Q3 (四半期) |
| Service Hook 再送窓 | 8 retries, ~30 min max | Microsoft Learn / 2026-05-08 | Router TTL 6h は 8 回再送窓 + 安全マージン | 2026 Q4 |
| Service Hook probation 入り条件 | 持続的失敗で配信停止 | 同上 / 2026-05-08 | HTTP 500 / 4xx は probation 考慮(500 は terminal 異常のみ、4xx は `rejected:not-routed` / `deduped` を 200 に変換) | 2026 Q3 |
| CodeBuild `idempotencyToken` 有効期間 | 5 分間 | AWS CodeBuild API リファレンス `StartBuild` / 2026-05-08 | Timing invariant `max(LambdaTimeout=30s, expires=90s) + VT=60s = 150s < 300s` の 300s 上限 | 2026 Q3 |
| CodeBuild throttle / quota エラー名 | `ThrottlingException` / `LimitExceededException` / `ServiceUnavailableException` / `AccountLimitExceededException` | AWS CodeBuild API リファレンス / 2026-05-08 | Dispatcher の throttle allowlist 構成。新エラー名追加は terminal 経路で DLQ 落ちするため検出可能 | 月次(`dispatcher:failed` の `lastFailureReason` 週次レビュー) |
| SQS DelaySeconds 上限 | 900 秒 (15 min) | AWS SQS API リファレンス / 2026-05-08 | Dispatcher 再 enqueue の `DelaySeconds = min(60*2^N, 900)` のキャップ | 半期 |
| SQS MessageRetentionPeriod 上限 | 14 日 | 同上 / 2026-05-08 | Dispatcher TTL = 14d を SQS retention と等値に固定 | 半期 |
| S3 Object Lock COMPLIANCE | root account でも `DeleteObject` 不可、retention 期間中は変更不可 | AWS S3 API リファレンス / 2026-05-08 | DLQ Archive Bucket の不変保証 (Req 7.4) | 半期 |

### 変更検知時の対応フロー (`design.md` line 1387-1391)

1. **影響評価**: 上表「設計への影響」欄から、変更が及ぶ設計判断を特定。
2. **revalidation**: `/kiro-validate-design event-router-platform` を再実行し、影響箇所の妥当性を再評価。
3. **設計修正 or 設定値変更**: コード固定値 (Lambda timeout 等) の変更は CDK 再デプロイ。SSM 化された値 (TTL 等) は `aws ssm put-parameter --overwrite` で対応(Lambda 側は Powertools Parameters cache TTL=30 秒で順次反映)。
4. **Runbook 更新**: 本ドキュメント / `docs/runbook.md` の該当セクションを更新。

### レビュー記録

- 上表は四半期レビュー時に **確認日と変更有無を更新**(差分なしでも確認日を更新)。
- レビュー結果を Issue tracker に記録(変更あり / なし、対応有無)。
- Router TTL / Dispatcher TTL は SSM 値変更時に CloudTrail → CloudWatch Logs Insights クエリ + 月次 Audit でドリフト検知。

## 観測性 (Req 8.1, 8.3)

詳細は `design.md` line 1243-1251 を参照。

### CloudWatch Logs Group

| Lambda | Logs Group |
| --- | --- |
| Router | `/aws/lambda/event-router-{env}-router` |
| Dispatcher | `/aws/lambda/event-router-{env}-dispatcher` |
| DLQ Notifier | `/aws/lambda/event-router-{env}-dlq-notifier` |

すべて Powertools Logger による構造化 JSON ログ。`correlationId` で各イベントを 3 Lambda 横断追跡できる。

### CloudWatch Metrics namespace

- **Powertools Metrics (EMF) namespace**: `EventRouter/{env}` (固定)。
  - `RouterResult` (Dimensions: `result_kind` ∈ {`accepted`, `deduped`, `rejected:auth`, `rejected:bad-request`, `rejected:not-routed`, `error:enqueue-failed-transient`, `error:secret-bootstrap-missing`, `error:unhandled`}, `event_type`)
  - `DispatcherResult` (Dimensions: `outcome` ∈ {`started`, `skipped`, `reconciled-skip-startbuild`, `in-progress-deferred`, `throttled-requeued`, `failed`}, `event_type`)
- **AWS 標準 Metrics**: SQS / DLQ / Lambda / CodeBuild の標準メトリクスは AWS namespace 既定。

### CloudWatch Alarm

| アラーム名 | 条件 | 通知先 |
| --- | --- | --- |
| `event-router-{env}-dlq-depth` | `ApproximateNumberOfMessagesVisible >= 5 for 3 periods (5min)` | SNS Failure Topic |
| `event-router-{env}-router-500-rate` | Router HTTP 500 応答率(Service Hook probation リスクの直接指標) | SNS Failure Topic |
| `event-router-{env}-router-503-rate` | Router HTTP 503 応答率(一時障害の通常監視指標) | SNS Failure Topic |

DLQ Failure Topic の subscriber(メール / Slack / PagerDuty 等)は本基盤の責務外 (Req 7.5)。各環境ごとに subscriber を別途構成する。

### 主要構造化ログ分類

| ログ分類 | 発生箇所 | 意味 |
| --- | --- | --- |
| `accepted` | Router | 認証 OK + dedup miss + SQS 投入 → 200 |
| `deduped` | Router | dedup hit → 200 |
| `rejected:not-routed` | Router | route 外 eventType → 200 |
| `rejected:auth` | Router | 認証失敗 → 401 |
| `rejected:bad-request` | Router | payload 不正 → 400 |
| `error:secret-bootstrap-missing` | Router | SecureString 未存在 → 500(probation 許容) |
| `error:enqueue-failed-transient` | Router | SDK retry 後も持続的失敗 → 503 + `Retry-After: 30` |
| `dispatcher:started` | Dispatcher | StartBuild 成功 |
| `dispatcher:skipped` | Dispatcher | Powertools Completed ヒット → StartBuild スキップ |
| `dispatcher:in-progress-deferred` | Dispatcher | IN_PROGRESS 残置 → `batchItemFailures` で SQS 再試行 |
| `dispatcher:throttled-requeued` | Dispatcher | CodeBuild throttle / quota → 同 Main Queue 再 enqueue |
| `dispatcher:failed` | Dispatcher | terminal 失敗 → `batchItemFailures` で SQS 再試行 → maxReceiveCount=10 で DLQ |
| `dlq:archived-and-notified` | DLQ Notifier | S3 archive + SNS Publish + DLQ DeleteMessage 全成功 |
| `dlq:archive-failed` | DLQ Notifier | STEP 1 失敗(SNS は呼ばれない) |
| `dlq:notify-failed-after-archive` | DLQ Notifier | STEP 2 失敗(STEP 1 は成功、次回 Scheduler で冪等再試行) |
| `dlq:already-archived-deleted` | DLQ Notifier | 同一 `sqsMessageId` の Powertools Completed ヒット → S3/SNS スキップ + DLQ DeleteMessage |

## 関連ドキュメント

- `docs/runbook.md`: 障害対応 / DLQ replay 手順 / 失敗シナリオ別対処。
- `.kiro/specs/event-router-platform/requirements.md`: 要件定義 (Req 1.7 / 3.5 / 7.4 / 10.4 / 10.6 / 10.9 等)。
- `.kiro/specs/event-router-platform/design.md`: 設計詳細 (line 281-287 bootstrap, line 1025-1041 SecureString 運用境界, line 1373-1396 External Spec Dependencies)。
