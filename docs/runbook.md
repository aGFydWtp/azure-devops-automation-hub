# 障害対応 Runbook (event-router-platform)

## 概要

本ドキュメントは Azure DevOps Service Hook → AWS イベントルータ基盤(`event-router-platform`)の **障害発生時の対応手順** を SRE / 運用者向けに集約する。

- 取り扱う内容: DLQ replay 手順、失敗シナリオ別の対処、観測クエリ集、escalation flow。
- 取り扱わない内容: 通常運用 / 初回 bootstrap / シークレットローテーション(`docs/operations.md` 参照)。
- 対応する仕様参照: `requirements.md` Req 7.4, `design.md` line 287, line 540-546, line 1224-1233, line 1299-1335。

### 連絡 / 通知の前提

- **失敗通知は SNS Failure Topic 経由**: 本基盤は Failure Topic に発火するのみ (Req 7.5)。subscriber (メール / Slack / PagerDuty 等) は環境ごとに別途構成する。
- subscriber 設定の前提情報:
  - SNS message には `sqsMessageId` / `archiveS3Url` / `archiveS3VersionId` / `correlationId` / `lastFailureReason` / `lastAttemptAt` / `attemptCount` / `eventType` / リソース ID が含まれる (`design.md` line 540-542 / Req 7.2)。
  - SNS は STEP 2 失敗 → retry 経路で **at-least-once** 通知される。subscriber 側で `sqsMessageId` による dedup を実装すること (`design.md` line 287 / line 1232)。

## DLQ replay 手順 (Req 7.4)

DLQ に到達したメッセージは **archive-first(S3 → SNS → Completed → DLQ Delete)運用** によって S3 Archive Bucket(Object Lock COMPLIANCE)に **削除不能な形** で保全されている (`design.md` line 287 / line 540 / line 917)。再投入は本 Runbook + 補助 CLI (`scripts/src/replay-archive.ts`) で運用者が **明示的に実行** する。

### 前提条件

- AWS CLI v2 / Node.js 24 LTS / pnpm 利用可能。
- `s3:GetObject` (対象 archive bucket)、`sqs:SendMessage` (対象 Main Queue)、`kms:Decrypt` (archive bucket KMS) の権限を持つ IAM ロールでログイン済み。
- `sqsMessageId` と `archiveS3Url` を SNS Failure Topic 通知 / CloudWatch Logs から取得済み。

### Step 1: SNS 通知から replay 対象を特定する

SNS 通知メッセージ JSON から以下を抽出する。

| フィールド | 用途 |
| --- | --- |
| `sqsMessageId` | replay 対象の archive ファイル名 (= S3 key の stem) |
| `archiveS3Url` | `s3://event-router-{env}-dlq-archive/yyyy/MM/dd/{sqsMessageId}.json` 形式 (`design.md` line 905)。`yyyy/MM/dd` を `YYYY-MM-DD` に変換して CLI の `--date` に渡す。例: `s3://.../2026/05/09/{sqsMessageId}.json` → `--date 2026-05-09` |
| `correlationId` | CloudWatch Logs Insights で `dispatcher:failed` 等の最終失敗理由を引く検索キー |
| `lastFailureReason` | replay 前の根本原因解消の確認用 |

### Step 2: 根本原因の解消を確認する

**replay は症状再発を防止する根本原因が解消されてから実施する** (`design.md` line 1228-1229 で意図された運用境界)。下記「失敗シナリオ別の対処」を参照し、該当原因の復旧確認を済ませてから次へ進む。

### Step 3: dry-run で確認する

```bash
export DLQ_ARCHIVE_BUCKET_NAME=event-router-{env}-dlq-archive
export MAIN_QUEUE_URL=https://sqs.<region>.amazonaws.com/<account>/event-router-{env}-main

pnpm tsx scripts/src/replay-archive.ts \
  --date YYYY-MM-DD \
  --dry-run \
  <sqsMessageId>
```

dry-run 時は SQS `SendMessage` を呼ばず、archive object の取得 + body 抽出 + body snippet (先頭 200 文字) のみ表示する。**期待結果**: `result: dry-run` と `bodySnippet` に CanonicalEvent JSON の先頭が表示されること。

### Step 4: 本番 replay 実行

dry-run で対象が正しいことを確認したら `--dry-run` を外して再実行する。

```bash
pnpm tsx scripts/src/replay-archive.ts \
  --date YYYY-MM-DD \
  <sqsMessageId>
```

**期待結果**: `result: replayed` + `newSqsMessageId` (Main Queue 上の新 MessageId) が出力されること。CLI は archive object から **`body` のみを抽出** し、`MessageAttributes` (特に `throttleAttempt`) を **意図的に伝播させない**(伝播すると Dispatcher 側の throttle 試行カウンタが古い状態のまま再投入後も加算され、`max-throttle-attempts` を即座に超えて DLQ に再返却される構造的バグの原因になる、`design.md` line 546 / `scripts/src/replay-archive.ts` line 17-30)。

### Step 5: 再処理の確認

- CloudWatch Logs (`/aws/lambda/event-router-{env}-dispatcher`) で同 `correlationId` の `dispatcher:started` ログを確認。
- `aws s3api list-object-versions --bucket event-router-{env}-dlq-archive --prefix yyyy/MM/dd/{sqsMessageId}.json` で S3 archive object が **削除されていない** ことを確認 (Object Lock COMPLIANCE による不変保証、`design.md` line 1321)。Notifier idempotency 記録は TTL 14 日で自然失効、再送時は新 `receiveCount=1` で処理再開する (`design.md` line 546)。

### CLI が提供しない経路 (意図的な制約)

- **S3 archive object の削除**: Object Lock COMPLIANCE はバケットレベルで `DeleteObject` を root account 含む全 principal で拒否する (`design.md` line 539)。CLI は `s3:DeleteObject` の呼出経路を提供しない(削除しないコードパスのみ、`scripts/src/replay-archive.ts` line 39-46 / IMPLEMENTATION NOTE)。
- **MessageAttributes 伝播**: `throttleAttempt` 等の attributes は引き継がない(意図的、Step 4 解説参照)。

## 失敗シナリオ別の対処

### シナリオ 1: STEP 1 失敗 (S3 PutObject 失敗)

**症状**:
- CloudWatch Logs で `dlq:archive-failed` を観測。
- DLQ メッセージが滞留(`ApproximateNumberOfMessagesVisible` が減らない)。
- SNS Failure Topic への通知は **発火しない**(STEP 1 失敗時は STEP 2 を呼ばない、`design.md` line 1231)。

**期待される自動挙動**:
- Powertools Idempotency が IN_PROGRESS レコードを削除(throw 既定動作、`design.md` line 1237)。
- `SNS Publish` は呼ばれず、DLQ `DeleteMessage` も呼ばれない(多重通知 0、`design.md` line 1302)。
- 次回 Scheduler 起動 (rate 1 min) で STEP 1 から **冪等再試行** される(同 key 上書き、Versioning で旧版保持)。

**対応**:
1. CloudWatch Logs Insights で `dlq:archive-failed` の発生時刻と原因を確認(下記「観測クエリ集」参照)。
2. **S3 health check**: `aws s3api head-bucket --bucket event-router-{env}-dlq-archive` で bucket アクセス可否を確認。
3. **KMS health check**: `aws kms describe-key --key-id alias/event-router-{env}-archive` で CMK 状態 (`Enabled`) を確認。
4. **IAM permission 確認**: DLQ Notifier Lambda 実行ロールに `s3:PutObject` (対象 bucket) + `kms:Encrypt` (対象 CMK) が付与されているか確認。
5. 復旧後、Scheduler の次回起動 (最大 1 分以内) で自動回復する。手動介入は不要。
6. **長時間継続** (15 分以上) する場合は escalation。

### シナリオ 2: KMS 障害 (CMK 利用不可)

**症状**:
- Router で HTTP 500 + `error:secret-bootstrap-missing` ログ多発(SecureString 復号失敗が `ParameterNotFound` に類似した経路で観測される場合あり)。
- Service Hook 側で `408/502/503/504` リトライ対象外の 500 が連続 → probation リスク。
- CloudWatch アラーム `event-router-{env}-router-500-rate` が発火。

**期待される自動挙動**:
- 一過性 KMS 障害 (`KMSThrottlingException` 等) は SDK retry で吸収される可能性がある。
- Router が HTTP 500 を返し続ける場合、Service Hook の `408/502/503/504` retry 対象外のため自動再送による吸収は期待せず、持続すると probation 入りする可能性がある (`design.md` line 1212)。

**対応**:
1. **CMK 状態確認**: `aws kms describe-key --key-id alias/event-router-{env}` で `KeyState` が `Enabled` であることを確認。`PendingDeletion` / `Disabled` は即時復旧操作。
2. **Key Policy 確認**: Router Lambda 実行ロールに `kms:Decrypt` 権限が付与されているか確認(誤って Key Policy を削除した場合)。
3. **Region status 確認**: AWS Service Health Dashboard で対象 region の KMS 障害有無を確認。
4. 復旧後、Powertools Parameters cache TTL (30 秒) 以内に Router Lambda が新規取得を試みる。30 秒待機後に Service Hook Test notification で疎通確認。
5. probation 入りした場合は Azure DevOps の Service Hook subscription を **手動で再有効化** + 蓄積した未処理イベントを発行元(PR / Build イベント発生元)で再トリガー。

### シナリオ 3: Notifier Reserved Concurrency=0 設定 (緊急時の停止)

**用途**:
- DLQ Notifier の障害連鎖が他システムへ影響している場合の **緊急停止** スイッチ。
- S3 Archive Bucket への一時的書き込み停止、または下流 SNS subscriber の点検時。

**操作**:
```bash
aws lambda put-function-concurrency \
  --function-name event-router-{env}-dlq-notifier \
  --reserved-concurrent-executions 0
```

**挙動**:
- 全 DLQ メッセージは **保留**(SQS から削除されない)。
- SNS 通知も停止。
- EventBridge Scheduler の起動はキャンセルされる(throttle として記録される)。
- DLQ メッセージは SQS `MessageRetentionPeriod=14d` の範囲で保持される。

**復旧**:
```bash
aws lambda delete-function-concurrency \
  --function-name event-router-{env}-dlq-notifier
```

復旧時に concurrency を戻すと、Scheduler の次回起動 (rate 1 min) で滞留 DLQ を **MaxMessages=10 / 1 起動** で順次消化する (`design.md` line 543)。<100 events/min 想定では 100 件滞留で 10 分以内に消化される。

### シナリオ 4: CodeBuild クォータ枯渇

**症状**:
- CloudWatch Logs (`/aws/lambda/event-router-{env}-dispatcher`) で `dispatcher:throttled-requeued` が多発。
- Main Queue の `ApproximateNumberOfMessagesDelayed` が増加(再 enqueue による DelaySeconds 設定)。
- DLQ には到達しない(throttle allowlist で吸収)、または `MAX_THROTTLE_ATTEMPTS` 超過時のみ DLQ 行き。

**期待される自動挙動** (`design.md` line 1228 / line 1335):
- Throttle allowlist (`ThrottlingException` / `LimitExceededException` / `ServiceUnavailableException` / `AccountLimitExceededException`) を Dispatcher が捕捉。
- 同 Main Queue へ `SendMessage` で再 enqueue (`DelaySeconds = min(60*2^N, 900)`、message attribute `throttleAttempt`)。
- `RequeuedForThrottleSignal` throw → outer-handler が sentinel を専用 catch → 元メッセージは batch success として扱う。
- 累積で最大 `60 + 120 + 240 + 480 + 900*16 = 約 4 時間以上` 吸収可能 (MAX_THROTTLE_ATTEMPTS=20)。

**対応**:
1. **クォータ引上げ申請**: AWS Service Quotas で対象 region の `CodeBuild concurrent build limit` の引上げを申請。
2. **緊急時の流量抑制**: Dispatcher Lambda の reservedConcurrency を一時的に下げる(例: `5` → `2`)。
   ```bash
   aws lambda put-function-concurrency \
     --function-name event-router-{env}-dispatcher \
     --reserved-concurrent-executions 2
   ```
3. **MAX_THROTTLE_ATTEMPTS 確認**: SSM `/event-router/{env}/dispatcher/max-throttle-attempts` の値を `aws ssm get-parameter` で確認。初期 20 (`design.md` line 1017)。クォータ復旧見込みが立つまで一時的に値を増やす場合は `aws ssm put-parameter --overwrite`。Powertools Parameters cache TTL 30 秒で反映。
4. **DLQ 行きの確認**: `MAX_THROTTLE_ATTEMPTS` 超過分はシナリオ通り DLQ に到達。SNS Failure Topic 通知から sqsMessageId を取得し、クォータ復旧後に「DLQ replay 手順」で再投入。

### シナリオ 5: bootstrap 未完 (SecureString 未投入で deploy)

**症状**:
- `cdk deploy` 直後 / 新規環境構築直後 / SecureString を誤って削除した直後。
- Router で HTTP 500 + 構造化ログ `error:secret-bootstrap-missing` を返す (`design.md` line 1224 / line 1277)。
- Service Hook Test notification は失敗 (HTTP 500)。

**期待される自動挙動**:
- Router Lambda は `ParameterNotFound` で fail-fast(`ssm.ts` の専用ハンドリング、`design.md` line 286)。
- HTTP 500 を返すため Service Hook 側は probation 許容(500 連発で配信停止される挙動を運用上許容、`design.md` line 1212 / line 1224)。

**対応**:
1. `docs/operations.md` の **「初回 bootstrap (3 ステップ)」 → Step 2** に従い SecureString を投入する。
   ```bash
   aws ssm put-parameter \
     --type SecureString \
     --key-id alias/event-router-{env} \
     --name /event-router/{env}/auth/shared-secret \
     --value '<service-hook-shared-secret>' \
     --region <region>
   ```
2. **30 秒待機** (Powertools Parameters cache TTL)。
3. Service Hook Test notification で 200 確認。
4. probation 入りした場合は Azure DevOps の Service Hook subscription を **手動で再有効化** する。

### シナリオ 6: Dispatcher `dispatcher:in-progress-deferred` 連発

**症状**:
- CloudWatch Logs で `dispatcher:in-progress-deferred` が短時間に多発。
- StartBuild の発火タイミングが想定より遅延(VT=60s + inProgressExpiresAfterSeconds=90s 待ち)。

**期待される自動挙動** (`design.md` line 1227 / line 1286):
- `IdempotencyAlreadyInProgressError` を捕捉。**DDB を直接操作せず** `batchItemFailures` で SQS 再試行に委ねる。
- `inProgressExpiresAfterSeconds=90` 経過で Powertools が自動失効 → 次回再配信 (t≈120s) で新規扱い。
- StartBuild が同 `idempotencyToken=correlationId` で発火 → CodeBuild API 側 5 分窓 exactly-once により同一 BuildId に収束。
- Timing invariant `max(LambdaTimeout=30s, expires=90s) + VT=60s = 150s < 300s` で必ず 5 分窓内に収まる。

**対応**:
1. **正常な範囲**: Lambda crash / timeout が散発的に発生する正常運用範囲では、本ログは観測される。Reconciliation gate により StartBuild 重複起動は防がれる(Lambda crash 後の安全側に倒れる設計)。
2. **異常な範囲** (短時間に多発): Idempotency Table の長時間障害が疑われる。
   - **DDB Idempotency Table 状態確認**: `aws dynamodb describe-table --table-name event-router-{env}-idempotency` で `TableStatus=ACTIVE` を確認。
   - **DDB throttle 確認**: CloudWatch Metrics で `WriteThrottleEvents` / `ReadThrottleEvents` を確認。On-demand 容量モードでもバースト超過時は throttle される。
   - **CMK 状態確認**: Idempotency Table の暗号化に使う CMK が `Enabled` であること。
3. DDB 復旧後、Lambda は自動的に再開する(retry に乗る)。

## 観測クエリ集

CloudWatch Logs Insights で利用するクエリ例。

### Dispatcher の throttle 多発を観測

```
fields @timestamp, correlationId, throttleAttempt, lastFailureReason
| filter @message like /dispatcher:throttled-requeued/
| stats count() by bin(5m)
| sort @timestamp desc
```

### `dispatcher:failed` の最終失敗理由を抽出 (External Spec Dependencies の月次レビュー用)

```
fields @timestamp, correlationId, lastFailureReason
| filter @message like /dispatcher:failed/
| stats count() by lastFailureReason
| sort count desc
```

新エラー名が `lastFailureReason` 欄に登場している場合は、`docs/operations.md` の External Spec Dependencies 表を更新し、CodeBuild throttle allowlist の追加を検討する。

### `dlq:archived-and-notified` から sqsMessageId を抽出 (replay 候補リスト)

```
fields @timestamp, sqsMessageId, archiveS3Url, correlationId, lastFailureReason
| filter @message like /dlq:archived-and-notified/
| sort @timestamp desc
| limit 50
```

### `error:secret-bootstrap-missing` の発生監視 (bootstrap 未完検知)

```
fields @timestamp, correlationId
| filter @message like /error:secret-bootstrap-missing/
| stats count() by bin(1m)
```

bootstrap 完了後にも本ログが発生する場合は、Powertools Parameters cache TTL 30 秒経過後の挙動を確認する。

### S3 archive object の version 履歴確認 (replay 後の保全確認)

```bash
aws s3api list-object-versions \
  --bucket event-router-{env}-dlq-archive \
  --prefix yyyy/MM/dd/{sqsMessageId}.json
```

DeleteMarker が存在しないことを確認(Object Lock COMPLIANCE で削除されない、`design.md` line 1321)。

## Escalation flow

> 以下は **プレースホルダ** であり、各環境ごとに具体化する必要がある。

| トリガー | 一次対応 | Escalation 先 | SLO |
| --- | --- | --- | --- |
| `event-router-{env}-router-500-rate` 持続発火 (5 分以上) | bootstrap 未完 / KMS 障害シナリオを確認 | (環境ごとに具体化) | (環境ごとに具体化) |
| `event-router-{env}-dlq-depth >= 5 for 3 periods` | DLQ Notifier ログを確認 (シナリオ 1 / 3) | (環境ごとに具体化) | (環境ごとに具体化) |
| `dispatcher:failed` 急増 | CodeBuild クォータ確認 (シナリオ 4)、root cause 特定 | (環境ごとに具体化) | (環境ごとに具体化) |
| Azure DevOps Service Hook probation 入り | Azure DevOps 側で subscription 再有効化、原因シナリオ別対処 | (環境ごとに具体化) | (環境ごとに具体化) |

各環境の SRE / オーナーは本表を **環境ごとの runbook** に展開し、連絡先・SLO・on-call ローテーションを記載すること。

## 関連ドキュメント

- `docs/operations.md`: 通常運用 / 初回 bootstrap / シークレットローテーション / buildspec 変更フロー / External Spec Dependencies。
- `scripts/src/replay-archive.ts`: DLQ replay の補助 CLI(本 Runbook で利用)。
- `.kiro/specs/event-router-platform/requirements.md`: 要件定義。
- `.kiro/specs/event-router-platform/design.md`: 設計詳細(line 287 archive-first 運用 / line 540-546 archive schema / line 1224-1233 Error Categories / line 1299-1335 E2E test scenarios)。
