# dev 環境 E2E 実行チェックリスト (event-router-platform)

## 概要

本ドキュメントは Task 7.7 で要求される **dev 環境への CDK deploy + Service Hook 経由 E2E** を、運用者が **deploy 当日にコピペ実行可能なコマンド集 + 観測点 + PASS / FAIL 判定基準** として定義する。

- 取り扱う内容: 完全空アカウントへの bootstrap、Service Hook 経由の正常系・異常系・障害注入経路の **観測可能な検証**。
- 取り扱わない内容: ローカル単体テスト (`pnpm vitest run` 配下、tasks 7.1-7.6 で網羅)、`pr-review-worker` 個別テスト (別 spec)。
- 対応する仕様参照: `requirements.md` Req 1.1 / 1.3 / 1.4 / 1.7 / 2.4 / 4.2 / 4.4 / 5.4 / 6.1 / 6.3 / 6.4 / 7.1 / 7.2 / 7.3 / 7.4 / 9.3 / 9.4 / 10.1 / 10.4 / 10.6 / 10.8 / 11.1。`design.md` line 1308-1337(E2E Tests)、line 1224-1233(Error Categories)、line 905(archive key shape)、line 539(Object Lock COMPLIANCE)、line 988-998(timing invariant / MAX_THROTTLE_ATTEMPTS)。
- 関連: `docs/operations.md`(初回 bootstrap Step 2 の AWS CLI コマンド本文 SoT)、`docs/runbook.md`(失敗時調査手順 / DLQ replay)、`scripts/src/replay-archive.ts`(replay CLI)。

## 前提と準備 (全シナリオ共通)

### 必須環境

- **AWS account**: dev 専用の **完全に空** のアカウント、または `event-router-{env}` プレフィックスが一切存在しない状態にした既存アカウント (Req 10.2 / 10.5)。`cdk destroy --all --context env=dev` 後に S3 Archive Bucket と DDB Table が `RETAIN` で残っている場合は手動削除して clean state にする。
- **AWS region**: 1 リージョン固定 (例: `ap-northeast-1`)。`AWS_REGION` 環境変数で固定する。
- **IAM 権限**: deploy 実行者は `cloudformation:*` / `kms:CreateKey` / `kms:CreateAlias` / `ssm:PutParameter` / `ssm:GetParameter` / `iam:CreateRole` / 各 stack で作る AWS リソース系の Create/Update 権限を保持する。AssumeRole 推奨。
- **Azure DevOps organization + project**: dev 専用の Organization と Project を 1 つ用意し、PR / Build / Work Item の Service Hook 設定先として使う。本番組織は使わない (誤通知防止)。
- **CodeBuild prerequisite**: `pr-review-runner-dev` Project は **本基盤 deploy 前に別途存在している必要がある**(`infra/cdk/src/lib/route-registry.ts` の dev エントリ、`pr-review-worker` spec が所有)。Custom Resource validator が `BatchGetProjects` で実在を検証する設計のため、未存在だとシナリオ A の deploy が失敗する。
  - 検証: `aws codebuild batch-get-projects --names pr-review-runner-dev --region "$AWS_REGION"`(`projectsNotFound` が空であること)。
  - **`pr-review-worker` spec が未完成 (= `pr-review-runner-dev` Project が未 deploy) の場合**: 本前提を満たせないので、まず **シナリオ Z (暫定 bootstrap)** を実行して platform を単独 deploy し、worker 完成後に復帰手順で route-registry を戻す。シナリオ Z 経由ではシナリオ A/D/E/F/I/G を実行可能、シナリオ B/C/D の CodeBuild 起動観測パートと H は worker 完成後の復帰時に実行する。
- **ローカル前提**: Node.js 24 LTS / pnpm / AWS CLI v2 / `npx cdk` (devDependency 経由)。

### 環境変数のセットアップ

```bash
export AWS_REGION=ap-northeast-1
export AWS_ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text)
export ENV=dev
export STACK_PREFIX=event-router-${ENV}
export ARCHIVE_BUCKET_NAME=${STACK_PREFIX}-dlq-archive
export MAIN_QUEUE_URL=$(aws sqs get-queue-url --queue-name ${STACK_PREFIX}-main --query QueueUrl --output text 2>/dev/null || echo "")
export DLQ_URL=$(aws sqs get-queue-url --queue-name ${STACK_PREFIX}-dlq --query QueueUrl --output text 2>/dev/null || echo "")
```

> 注: `MAIN_QUEUE_URL` / `DLQ_URL` はシナリオ A の deploy 完了後に再取得する。

### Lambda 関数名 / Log Group の discovery (シナリオ A deploy 完了後に必ず実施)

CDK app は `RouterFunction` / `DispatcherFunction` / `NotifierFunction` に **明示的な `functionName:` を設定していない** ため、CloudFormation が `event-router-dev-webhook-RouterFunctionABC123-RANDOM` の形式で auto-generate する。固定リテラルでは不安定なので、stack の論理 ID から物理 ID を必ず resolve してから使う。

```bash
# Discover Lambda function names (CDK auto-generated)
ROUTER_FUNCTION_NAME=$(aws cloudformation describe-stack-resources \
  --stack-name event-router-dev-webhook \
  --logical-resource-id RouterFunction \
  --query "StackResources[0].PhysicalResourceId" --output text)
DISPATCHER_FUNCTION_NAME=$(aws cloudformation describe-stack-resources \
  --stack-name event-router-dev-queue \
  --logical-resource-id DispatcherFunction \
  --query "StackResources[0].PhysicalResourceId" --output text)
NOTIFIER_FUNCTION_NAME=$(aws cloudformation describe-stack-resources \
  --stack-name event-router-dev-queue \
  --logical-resource-id NotifierFunction \
  --query "StackResources[0].PhysicalResourceId" --output text)

# Log Group は AWS Lambda 規約により /aws/lambda/<function-name>
ROUTER_LOG_GROUP="/aws/lambda/${ROUTER_FUNCTION_NAME}"
DISPATCHER_LOG_GROUP="/aws/lambda/${DISPATCHER_FUNCTION_NAME}"
NOTIFIER_LOG_GROUP="/aws/lambda/${NOTIFIER_FUNCTION_NAME}"

echo "ROUTER=$ROUTER_FUNCTION_NAME"
echo "DISPATCHER=$DISPATCHER_FUNCTION_NAME"
echo "NOTIFIER=$NOTIFIER_FUNCTION_NAME"
```

| Lambda | 関数名 (env var) | Log Group (env var) |
| --- | --- | --- |
| Router | `${ROUTER_FUNCTION_NAME}` | `${ROUTER_LOG_GROUP}` |
| Dispatcher | `${DISPATCHER_FUNCTION_NAME}` | `${DISPATCHER_LOG_GROUP}` |
| DLQ Notifier | `${NOTIFIER_FUNCTION_NAME}` | `${NOTIFIER_LOG_GROUP}` |

以降のシナリオは上記 env var を前提に書かれている。新しい shell session を開いた場合は本ブロックを再実行すること。

CloudWatch Metrics namespace: `EventRouter/dev` (Powertools EMF)。`RouterResult` / `DispatcherResult` の Dimensions は `docs/operations.md` 「観測性」セクションを参照。

### Service Hook 設定の前提

- Subscription type: `Pull request created` / `Pull request updated` / `Build completed` / `Work item updated` を最低 1 件ずつ作成。
- URL: API Gateway HTTP API の `POST /webhooks/azure-devops` エンドポイント (シナリオ A Step 1 完了後に取得)。
- Authentication: **Basic Auth**(user 名は `service-hook` 等任意、password が共有シークレット = SSM `/event-router/dev/auth/shared-secret` の値)。
- Resource details to send: `All`。

---

## シナリオ A: SecureString bootstrap 3 ステップ E2E

**対応 Req**: 1.1, 1.7, 10.1, 10.4, 10.6
**設計参照**: `design.md` L282-287(bootstrap 順序)、L1224(`error:secret-bootstrap-missing`)、L1038-1041(Powertools cache 30s)、`docs/operations.md`「初回 bootstrap (3 ステップ)」。

### 前提条件

- 完全空アカウント (`event-router-dev-*` stack / S3 bucket / SSM Parameter が一切存在しない状態)。
- `pr-review-runner-dev` CodeBuild Project が事前 deploy 済み。
- Azure DevOps の Service Hook subscription を 1 件作成済み (URL は Step 1 後に上書き)。

### 手順

**Step 1: CDK で全 4 stack を deploy**

```bash
cd infra/cdk
pnpm tsc -b
npx cdk deploy --all --context env=${ENV} --require-approval never
```

完了後、API Gateway HTTP API のエンドポイントを取得して Service Hook subscription の URL を更新する。CDK app は `WebhookEndpointUrl` などの `CfnOutput` を export しないため、`describe-stack-resources` で API Gateway HTTP API の物理 ID を取り出して URL を組み立てる。

```bash
WEBHOOK_API_ID=$(aws cloudformation describe-stack-resources \
  --stack-name event-router-dev-webhook \
  --logical-resource-id WebhookApi \
  --query "StackResources[0].PhysicalResourceId" --output text)
WEBHOOK_URL="https://${WEBHOOK_API_ID}.execute-api.${AWS_REGION}.amazonaws.com/webhooks/azure-devops"
echo "$WEBHOOK_URL"
# → https://<api-id>.execute-api.<region>.amazonaws.com/webhooks/azure-devops

# 代替: apigatewayv2 API から ApiEndpoint を直接取得して route を append
# WEBHOOK_BASE=$(aws apigatewayv2 get-api --api-id "$WEBHOOK_API_ID" --query 'ApiEndpoint' --output text)
# WEBHOOK_URL="${WEBHOOK_BASE}/webhooks/azure-devops"
```

`MAIN_QUEUE_URL` / `DLQ_URL` を再取得 (前提セクションの `export` を再実行)。

**Step 2: SecureString 未存在で Service Hook test → HTTP 500 を観測**

Azure DevOps の Service Hook subscription 画面から **Test** ボタンを押す。

**Step 3: AWS CLI で SecureString 投入**

```bash
aws ssm put-parameter \
  --type SecureString \
  --key-id alias/event-router-${ENV} \
  --name /event-router/${ENV}/auth/shared-secret \
  --value "$(openssl rand -base64 32)" \
  --region "$AWS_REGION"
```

> 注: `--value` の文字列は Service Hook subscription の Basic 認証 password と同値にすること。シェル履歴に残らないよう、可能なら `--cli-input-json file://secret.json` 経由でファイルを読み、終了後 `shred -u secret.json` で削除する。

**Step 4: 30 秒以上待機後、Service Hook test → HTTP 200 を観測**

```bash
sleep 35  # Powertools Parameters cache TTL=30s + 安全マージン
```

Azure DevOps の Service Hook subscription 画面から **Test** を再度押す。

### 期待される観測点

| 観測対象 | コマンド / 場所 | Step 2 (SecureString 未存在) | Step 4 (SecureString 投入後) |
| --- | --- | --- | --- |
| Service Hook 履歴 | Azure DevOps Service Hooks > Subscriptions > History | HTTP 500 | HTTP 200 |
| Router Log Group | `aws logs filter-log-events --log-group-name ${ROUTER_LOG_GROUP} --filter-pattern '"error:secret-bootstrap-missing"'` | 1 件以上の `error:secret-bootstrap-missing` 構造化ログ | 0 件(新規発生なし) |
| Router Log Group (accepted) | `aws logs filter-log-events --log-group-name ${ROUTER_LOG_GROUP} --filter-pattern '"accepted"'` | 0 件 | 1 件以上の `accepted` 構造化ログ + `correlationId` |
| Response body (Step 4) | Service Hook 履歴の Response Details | n/a | `{"accepted": true, "correlationId": "..."}` |

### PASS / FAIL 判定

- **PASS**: Step 2 で HTTP 500 + `error:secret-bootstrap-missing` 観測、Step 4 で 30 秒以内 (cache TTL) に HTTP 200 + `{accepted: true, correlationId}` 観測。
- **FAIL**: Step 2 で 500 以外の応答、または Step 4 で 60 秒待っても 200 が観測できない。FAIL 時は `docs/runbook.md` 「シナリオ 5: bootstrap 未完」 / 「シナリオ 2: KMS 障害」を参照。

---

## シナリオ B: 同一 PR 連続 push の重複起動抑止

**対応 Req**: 4.2, 4.4, 9.4
**設計参照**: `design.md` L780(Router 段 dedup `pr|<eventType>|<repoId>|<prId>|<sourceCommit>`)、L1239(三層抑止)。

### 前提条件

- シナリオ A 完了済み (HTTP 200 が返る状態)。
- Azure DevOps の任意 PR を 1 件用意 (新規作成または既存)。

### 手順

**Step 1: CodeBuild の現在 build 件数を記録**

```bash
aws codebuild list-builds-for-project \
  --project-name pr-review-runner-dev \
  --region "$AWS_REGION" \
  --query 'length(ids)' \
  --output text > /tmp/build-count-before.txt
cat /tmp/build-count-before.txt
```

**Step 2: 同一 PR の `Pull request updated` イベントを 2 回連続で発火**

Azure DevOps PR ページで以下のいずれかを実施し、**同 sourceCommit を保つ操作** を 2 回行う(本基盤の Router dedup キーは `pr|<eventType>|<repoId>|<prId>|<sourceCommit>` のため、新規 commit を push すると `sourceCommit` が変わって別キー扱いになる点に注意)。

- 推奨: Azure DevOps API で同一 Service Hook を強制 replay する。
  ```bash
  # Azure DevOps API: PUT replay
  # 詳細は Azure DevOps の "Service hooks > Subscriptions > Test" ボタンで Test event を送信し、
  # 同一 (subscriptionId, notificationId) ペアになるよう **Test を 2 回連続実行** することで擬似的に再現する。
  ```
- もしくは PR の reviewers 追加 / コメント追加(`Pull request updated` を発火するが `sourceCommit` 不変)を 2 回行う。

**Step 3: 30 秒待機して Dispatcher 処理完了を待つ**

```bash
sleep 30
```

**Step 4: CodeBuild の起動件数を再取得**

```bash
aws codebuild list-builds-for-project \
  --project-name pr-review-runner-dev \
  --region "$AWS_REGION" \
  --query 'length(ids)' \
  --output text > /tmp/build-count-after.txt
diff /tmp/build-count-before.txt /tmp/build-count-after.txt || true
```

### 期待される観測点

| 観測対象 | 期待値 |
| --- | --- |
| CodeBuild 件数増分 | **+1**(2 回 push しても 1 build のみ起動) |
| Router Log: 1 回目 | `accepted` + `correlationId=A` |
| Router Log: 2 回目 | `deduped` + 同 `correlationId=A`(Router 段 dedup hit) |
| Dispatcher Log | `dispatcher:started` × 1 件のみ + `idempotencyToken=A` |
| Service Hook 履歴 | 2 回とも HTTP 200(2 回目は `deduped`) |

CloudWatch Logs Insights クエリ:

```
fields @timestamp, correlationId, @message
| filter @message like /accepted/ or @message like /deduped/
| sort @timestamp asc
| limit 20
```

### PASS / FAIL 判定

- **PASS**: CodeBuild 件数増分が `+1`、Router Log で `accepted` 1 件 + `deduped` 1 件 (同 `correlationId`)、Dispatcher Log で `dispatcher:started` 1 件のみ。
- **FAIL**: CodeBuild 件数増分が `+2` 以上、または Router で `deduped` が観測できない (= dedup キー不一致 = `sourceCommit` が変わっている / Idempotency Table アクセス失敗)。

---

## シナリオ C: Service Hook 自動再送 全ケース重複抑止

**対応 Req**: 4.2, 4.4, 9.3, 9.4, 5.4
**設計参照**: `design.md` L1212(`408/502/503/504` retry 8 回 / 間隔最大数十分)、L1239(三層抑止 + timing invariant)、L1227(IN_PROGRESS 自然失効)。

### 前提条件

- シナリオ A / B 完了済み。
- IAM 一時剥奪用に、Router Lambda 実行ロールから SQS `SendMessage` 権限を一時的に外せる準備。

### 手順

短/中/長/極長の 4 区間で Service Hook 再送を発生させ、**全ケースで build 起動 1 回** を確認する。

**短間隔 (~30 秒、503 経路)**:

```bash
# Step 1: Router Lambda 実行ロールから SQS SendMessage 権限を一時的に剥奪
ROUTER_ROLE_NAME=$(aws cloudformation describe-stack-resources \
  --stack-name ${STACK_PREFIX}-webhook \
  --query "StackResources[?ResourceType=='AWS::IAM::Role' && contains(LogicalResourceId, 'Router')].PhysicalResourceId" \
  --output text)
# 既存の SendMessage 許可 inline policy を退避してから一時的に削除する
# (環境ごとに policy 名が異なるため、CloudFormation テンプレートで確認の上手動操作)

# Step 2: Service Hook test → 503 + Retry-After: 30 を観測
# Step 3: 即座に Router Role を復旧 (Service Hook の自動再送を 30 秒以内に成功させる)
# Step 4: Service Hook 履歴で 503 → 200 を観測
```

**中間隔 (~5 分、500 経路は使わない: 500 は probation 入りリスクあり)**:

503 + Retry-After: 30 で Service Hook 側が自動再送 → IAM 復旧後の再送で accepted。CloudWatch で再送試行が 1〜3 回観測されること。

**長間隔 (~30 分、Service Hook の retry 後半窓)**:

IAM 剥奪を 25 分継続 → IAM 復旧 → Service Hook の最終再送(8 回目近辺)で 200。

**極長間隔 (Service Hook retry 窓 ~30 分超)**:

IAM 剥奪を 45 分以上継続 → Service Hook が probation または retry 打ち切り。**復旧後の手動 replay** は本シナリオの対象外。Router 段 dedup TTL 6 時間内 + Dispatcher TTL 14 日内のため、同一 sourceCommit で再 push しても build 重複起動は発生しないことを確認。

### 期待される観測点

| 区間 | 観測対象 | 期待値 |
| --- | --- | --- |
| 全区間共通 | CodeBuild 件数増分 | **+1**(全ケースで 1 回のみ) |
| 全区間共通 | Service Hook 履歴 | 503 → ... → 200 (probation に入っていない) |
| 全区間共通 | Router Log | `error:enqueue-failed-transient` 数件 + 最終的に `accepted` 1 件 |
| 全区間共通 | Dispatcher Log | `dispatcher:started` 1 件のみ (もしくは `dispatcher:skipped` で同 `correlationId` の Powertools Completed cache hit) |

CloudWatch Logs Insights クエリ:

```
fields @timestamp, @message
| filter @message like /error:enqueue-failed-transient/ or @message like /accepted/ or @message like /dispatcher:started/
| sort @timestamp asc
```

### PASS / FAIL 判定

- **PASS**: 全 4 区間で CodeBuild 件数増分 `+1`、Service Hook の probation 入りなし。
- **FAIL**: いずれかの区間で CodeBuild 件数 `+2` 以上、または Service Hook が probation 入り (subscription の `disabled` ステータス)。FAIL 時は `docs/runbook.md` 「シナリオ 2: KMS 障害」 / 「シナリオ 6: in-progress-deferred 連発」を参照。

---

## シナリオ D: DLQ archive-first 全件保証 (25 件 / 3 周期)

**対応 Req**: 7.1, 7.2, 7.3
**設計参照**: `design.md` L42(DLQ Notifier archive-first 4 STEP)、L287(順序確定)、L1318(25 件 3 周期 E2E)、L905(archive key shape `yyyy/MM/dd/{sqsMessageId}.json`)。

### 前提条件

- シナリオ A 完了済み。
- DLQ が空 (`aws sqs get-queue-attributes --queue-url $DLQ_URL --attribute-names ApproximateNumberOfMessages` = 0)。
- S3 Archive Bucket が空 (`aws s3 ls s3://${ARCHIVE_BUCKET_NAME}/` で前日以前のデータがあれば認識しておく)。

### 手順

**Step 1: Dispatcher を強制失敗状態にする**

```bash
# Dispatcher 実行ロールから codebuild:StartBuild 権限を一時的に外す
# (Dispatcher が startBuild で AccessDenied を terminal 扱い → batchItemFailures → maxReceiveCount=10 で DLQ 行き)
DISPATCHER_ROLE_NAME=$(aws cloudformation describe-stack-resources \
  --stack-name ${STACK_PREFIX}-queue \
  --query "StackResources[?ResourceType=='AWS::IAM::Role' && contains(LogicalResourceId, 'Dispatcher')].PhysicalResourceId" \
  --output text)
# StartBuild 用の inline policy を一時的に削除 (CloudFormation 管理対象外の手動変更)
```

**Step 2: 25 件の異なる PR Service Hook event を投入**

Azure DevOps で 25 件の異なる PR を作成、または同一 PR で `sourceCommit` を 25 回変えながら push する。あるいは API 経由で 25 件の Service Hook test event を送信。

```bash
# 投入完了後、Main Queue から DLQ への到達を観測 (maxReceiveCount=10 のため、各メッセージは
# 10 回 receive されてから DLQ 行き = 約 10 分後)
sleep 600
```

**Step 3: DLQ 滞留件数の確認**

```bash
aws sqs get-queue-attributes \
  --queue-url "$DLQ_URL" \
  --attribute-names ApproximateNumberOfMessages
# → 25
```

**Step 4: Notifier の rate(1 minute) Scheduler が 3 周期で全件処理することを観測**

```bash
# 1 周期目 (1 分後)
sleep 60
aws sqs get-queue-attributes --queue-url "$DLQ_URL" --attribute-names ApproximateNumberOfMessages
# → 15 (10 件削除)

# 2 周期目 (2 分後)
sleep 60
aws sqs get-queue-attributes --queue-url "$DLQ_URL" --attribute-names ApproximateNumberOfMessages
# → 5 (合計 20 件削除)

# 3 周期目 (3 分後)
sleep 60
aws sqs get-queue-attributes --queue-url "$DLQ_URL" --attribute-names ApproximateNumberOfMessages
# → 0 (全件削除)
```

**Step 5: S3 Archive Bucket に 25 件存在することを確認**

```bash
TODAY=$(date -u +%Y/%m/%d)
aws s3 ls "s3://${ARCHIVE_BUCKET_NAME}/${TODAY}/" --recursive | wc -l
# → 25
```

**Step 6: Versioning が有効で旧版が保持されていることを確認**

```bash
# 同 sqsMessageId に対して Notifier が 2 回 PutObject した場合 (STEP 2 失敗 → STEP 1 再実行)、
# 旧版が NoncurrentVersion として保持されている
SAMPLE_KEY=$(aws s3api list-objects-v2 \
  --bucket "$ARCHIVE_BUCKET_NAME" \
  --prefix "${TODAY}/" \
  --max-items 1 \
  --query 'Contents[0].Key' \
  --output text)
aws s3api list-object-versions \
  --bucket "$ARCHIVE_BUCKET_NAME" \
  --prefix "$SAMPLE_KEY"
# → Versions 配列が 1 件以上、DeleteMarkers 配列は空
```

**Step 7: SNS Failure Topic に 25 件 (at-least-once で 25 件以上) Publish されたことを確認**

```bash
# CloudWatch Metrics で SNS NumberOfMessagesPublished を確認
aws cloudwatch get-metric-statistics \
  --namespace AWS/SNS \
  --metric-name NumberOfMessagesPublished \
  --dimensions Name=TopicName,Value=${STACK_PREFIX}-failure \
  --start-time "$(date -u -v -10M +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -d '10 minutes ago' +%Y-%m-%dT%H:%M:%SZ)" \
  --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --period 60 \
  --statistics Sum
# → Sum >= 25
```

**Step 8: 復旧** — Dispatcher 実行ロールに StartBuild 権限を戻す。

### 期待される観測点

| 観測対象 | 期待値 |
| --- | --- |
| DLQ `ApproximateNumberOfMessages` (3 周期後) | **0** |
| S3 Archive 件数 (本日 prefix) | **25** |
| `s3api list-object-versions` の DeleteMarkers | **空** (Object Lock COMPLIANCE で削除されない) |
| SNS `NumberOfMessagesPublished` Sum (10 分窓) | **>= 25** (at-least-once 通知) |
| Notifier Log: `dlq:archived-and-notified` | **>= 25** 件 |
| Notifier Log: `dlq:archive-failed` | 0 件 (S3 PutObject 失敗なし) |

### PASS / FAIL 判定

- **PASS**: 上記 6 観測点すべてが期待値どおり。
- **FAIL**: 3 周期後も DLQ に滞留 (>0)、または S3 archive 件数が 25 未満、または SNS Publish が 25 未満。FAIL 時は `docs/runbook.md` 「シナリオ 1: STEP 1 失敗 (S3 PutObject 失敗)」 / 「シナリオ 3: Notifier Reserved Concurrency=0 設定」を参照。

---

## シナリオ E: DLQ archive 不変性 (COMPLIANCE retention)

**対応 Req**: 7.4, 10.8
**設計参照**: `design.md` L539(Object Lock COMPLIANCE は root 不可)、L1319(archive 不変性 E2E)。

### 前提条件

- シナリオ D 完了済み (S3 Archive Bucket に少なくとも 1 件の archive object が存在)。
- root account credentials を一時的に取得可能 (本番アカウントでは推奨しないが dev では可)。

### 手順

**Step 1: 削除対象 archive object の key と versionId を取得**

```bash
TODAY=$(date -u +%Y/%m/%d)
TARGET_KEY=$(aws s3api list-objects-v2 \
  --bucket "$ARCHIVE_BUCKET_NAME" \
  --prefix "${TODAY}/" \
  --max-items 1 \
  --query 'Contents[0].Key' \
  --output text)
TARGET_VERSION=$(aws s3api list-object-versions \
  --bucket "$ARCHIVE_BUCKET_NAME" \
  --prefix "$TARGET_KEY" \
  --query 'Versions[0].VersionId' \
  --output text)
echo "Key=$TARGET_KEY VersionId=$TARGET_VERSION"
```

**Step 2: 通常 IAM ロールで delete-object を試行 → AccessDenied (Bucket Policy)**

```bash
# 現在の AssumeRole 状態のまま実行
aws s3api delete-object \
  --bucket "$ARCHIVE_BUCKET_NAME" \
  --key "$TARGET_KEY" 2>&1 | tee /tmp/delete-attempt-iam.log
# 期待: An error occurred (AccessDenied) when calling the DeleteObject operation
```

**Step 3: VersionId 指定の delete-object を試行 → COMPLIANCE retention reject**

```bash
aws s3api delete-object \
  --bucket "$ARCHIVE_BUCKET_NAME" \
  --key "$TARGET_KEY" \
  --version-id "$TARGET_VERSION" 2>&1 | tee /tmp/delete-attempt-version.log
# 期待: An error occurred (AccessDenied) — IAM denial OR Object Lock COMPLIANCE retention
```

**Step 4: root account credentials で同 delete-object を試行 → COMPLIANCE で reject**

```bash
# AWS CLI の profile を root credentials に切り替えて実行
AWS_PROFILE=root-dev aws s3api delete-object \
  --bucket "$ARCHIVE_BUCKET_NAME" \
  --key "$TARGET_KEY" \
  --version-id "$TARGET_VERSION" 2>&1 | tee /tmp/delete-attempt-root.log
# 期待: An error occurred (AccessDenied) when calling the DeleteObject operation:
#       Access Denied because object protected by object lock.
```

**Step 5: bypass-governance-retention 試行 → COMPLIANCE モードでは bypass 不可**

```bash
AWS_PROFILE=root-dev aws s3api delete-object \
  --bucket "$ARCHIVE_BUCKET_NAME" \
  --key "$TARGET_KEY" \
  --version-id "$TARGET_VERSION" \
  --bypass-governance-retention 2>&1 | tee /tmp/delete-attempt-bypass.log
# 期待: COMPLIANCE retention は bypass 不可のため拒否される
```

**Step 6: archive object が引き続き存在することを確認**

```bash
aws s3api head-object \
  --bucket "$ARCHIVE_BUCKET_NAME" \
  --key "$TARGET_KEY" \
  --version-id "$TARGET_VERSION"
# 期待: HTTP 200 + Metadata
```

### 期待される観測点

| Step | 期待される errorCode |
| --- | --- |
| Step 2 (IAM、versionless) | `AccessDenied` (Bucket Policy `Deny s3:DeleteObject`) |
| Step 3 (IAM、version 指定) | `AccessDenied` (同上 / または Object Lock) |
| Step 4 (root、versionless / version 指定) | `AccessDenied` + 「Access Denied because object protected by object lock」 |
| Step 5 (root、bypass-governance-retention) | `AccessDenied` (COMPLIANCE は bypass 不可) |
| Step 6 (head-object 確認) | HTTP 200 (削除されていない) |

### PASS / FAIL 判定

- **PASS**: Step 2-5 のすべてで `AccessDenied`、Step 6 で head-object 成功。
- **FAIL**: いずれかの Step で削除が成功した (= Object Lock 設定不備 / Bucket Policy 不備)。**重大なコンプライアンス違反として即座に escalation**。設計修正と再 deploy を要する。

---

## シナリオ F: 503 + Retry-After 経路の Service Hook 再送

**対応 Req**: 5.4
**設計参照**: `design.md` L1212(`408/502/503/504` retry に `Retry-After: 30` で乗せる)、L1223(`error:enqueue-failed-transient`)、L1276(IN_PROGRESS 削除確認)、L1323(503 + Retry-After E2E)。

### 前提条件

- シナリオ A 完了済み。
- DDB Idempotency Table または SQS に対する一時的 IAM 剥奪手段。

### 手順

**Step 1: Router Lambda 実行ロールから DDB Idempotency Table 用 IAM 権限を一時的に剥奪**

```bash
# Router の DDB UpdateItem 権限を inline policy から削除
# (Powertools Idempotency が PutItem / UpdateItem で AccessDenied → SDK retry 後も持続的失敗 → 503)
```

**Step 2: Service Hook test → HTTP 503 + Retry-After: 30 を観測**

Azure DevOps Service Hooks > Subscriptions > Test を実行。

```bash
# Service Hook 履歴の Response Headers で Retry-After: 30 を確認
# Router CloudWatch Log で error:enqueue-failed-transient を確認
aws logs filter-log-events \
  --log-group-name ${ROUTER_LOG_GROUP} \
  --filter-pattern '"error:enqueue-failed-transient"' \
  --start-time $(($(date +%s) * 1000 - 600000))
```

**Step 3: DDB に IN_PROGRESS が残っていないことを確認**

```bash
# Router 段 dedup の DDB に Powertools が PutItem で IN_PROGRESS を書く前段で SDK retry 後失敗していれば
# IN_PROGRESS は存在しない。万一書かれた場合も Powertools は throw 時に DeleteItem で IN_PROGRESS を削除する。
# (注) Powertools が使う key prefix は shared/src/idempotency-config.ts factory に閉じる SoT のため、
# 本検証では prefix リテラルを直書きせず、status=INPROGRESS の有無のみで判定する。
IDEMPOTENCY_TABLE=${STACK_PREFIX}-idempotency
aws dynamodb scan \
  --table-name "$IDEMPOTENCY_TABLE" \
  --filter-expression "#s = :v" \
  --expression-attribute-names '{"#s":"status"}' \
  --expression-attribute-values '{":v":{"S":"INPROGRESS"}}' \
  --query 'length(Items)' \
  --output text
# 期待: 0
```

**Step 4: IAM 復旧**

```bash
# Router の DDB inline policy を元に戻す
```

**Step 5: 30 秒後に Service Hook の自動再送が accepted されることを確認**

```bash
sleep 35
# Service Hook 履歴で 503 → 200 の遷移を確認
# Router CloudWatch Log で accepted を確認
aws logs filter-log-events \
  --log-group-name ${ROUTER_LOG_GROUP} \
  --filter-pattern '"accepted"' \
  --start-time $(($(date +%s) * 1000 - 60000))
```

**Step 6: probation 入りしていないことを確認**

Azure DevOps Service Hooks > Subscriptions の **Status** が `Enabled` であること (probation 入り = `Disabled` になっていない)。

### 期待される観測点

| 観測対象 | 期待値 |
| --- | --- |
| Step 2: HTTP 応答 | **503** + `Retry-After: 30` ヘッダ |
| Step 2: Router Log | `error:enqueue-failed-transient` |
| Step 3: DDB IN_PROGRESS | **空** (Powertools の throw 経路で削除済み) |
| Step 5: HTTP 応答 (再送) | **200** + `accepted` Log |
| Step 6: Service Hook Status | **Enabled** (probation なし) |

### PASS / FAIL 判定

- **PASS**: 503 + Retry-After 観測 → IAM 復旧 → 自動再送で accepted、probation 入りなし。
- **FAIL**: 500 が返却された (= Powertools throw 経路で 503 に変換できていない)、もしくは probation 入り。FAIL 時は `lambda/router/src/handler.ts` の error responder 分岐を確認。

---

## シナリオ G: 不存在 Project の deploy 失敗 (Custom Resource validator)

**対応 Req**: 2.4, 11.1
**設計参照**: `design.md` L1126-1130(SoT 同期保証 / `cdk synth` pure)、`infra/cdk/src/lib/route-validator-handler.ts`(`BatchGetProjects` での実在検証)、L1326(deploy 失敗 E2E)。

### 前提条件

- シナリオ A 完了済み (前回の正しい状態を保持)。
- 試験用 git ブランチを切る (`git checkout -b e2e-bogus-project`)。

### 手順

**Step 1: 前回 deploy 状態のスナップショット取得**

```bash
# SSM Parameter (route-name の一覧) のスナップショット
aws ssm get-parameters-by-path \
  --path /event-router/${ENV}/routing/ \
  --recursive \
  --query 'Parameters[].Name' \
  --output json > /tmp/ssm-routing-before.json

# Dispatcher IAM Policy のスナップショット
DISPATCHER_ROLE_NAME=$(aws cloudformation describe-stack-resources \
  --stack-name ${STACK_PREFIX}-queue \
  --query "StackResources[?ResourceType=='AWS::IAM::Role' && contains(LogicalResourceId, 'Dispatcher')].PhysicalResourceId" \
  --output text)
aws iam list-role-policies --role-name "$DISPATCHER_ROLE_NAME" > /tmp/iam-roles-before.json
```

**Step 2: `route-registry.ts` に存在しない CodeBuild project 名を追加**

`infra/cdk/src/lib/route-registry.ts` の `dev` エントリに以下を追記:

```typescript
Object.freeze({ logicalRouteId: 'bogus-route', projectName: 'bogus-runner-dev' }),
```

**Step 3: `cdk synth` が pure に成功することを確認**

```bash
cd infra/cdk
pnpm tsc -b
AWS_PROFILE=invalid npx cdk synth --context env=${ENV} > /dev/null
echo "synth exit code: $?"
# 期待: 0 (synth は AWS API 非依存 = pure)
```

**Step 4: `cdk deploy` 実行 → Custom Resource が `BatchGetProjects` で reject**

```bash
npx cdk deploy --all --context env=${ENV} --require-approval never 2>&1 | tee /tmp/cdk-deploy-bogus.log
echo "deploy exit code: $?"
# 期待: 非 0 (deploy 失敗)
```

**Step 5: CloudFormation Events で Custom Resource の失敗を確認**

RouteValidator Custom Resource は `infra/cdk/src/lib/queue-stack.ts:572` で構築されているため、`-queue` stack の events を取得する(`-storage` stack ではない点に注意)。

```bash
aws cloudformation describe-stack-events \
  --stack-name ${STACK_PREFIX}-queue \
  --query "StackEvents[?ResourceStatus=='CREATE_FAILED' || ResourceStatus=='UPDATE_FAILED'].{Resource:LogicalResourceId, Status:ResourceStatus, Reason:ResourceStatusReason}" \
  --output table
# 期待: RouteValidator (Custom Resource) の Reason に
#       "BatchGetProjects: project bogus-runner-dev not found" 相当
```

**Step 6: CFN rollback で SSM/IAM が更新前状態を維持していることを確認**

```bash
# SSM Parameter スナップショット比較
aws ssm get-parameters-by-path \
  --path /event-router/${ENV}/routing/ \
  --recursive \
  --query 'Parameters[].Name' \
  --output json > /tmp/ssm-routing-after.json
diff /tmp/ssm-routing-before.json /tmp/ssm-routing-after.json
# 期待: 差分なし

# Dispatcher IAM スナップショット比較
aws iam list-role-policies --role-name "$DISPATCHER_ROLE_NAME" > /tmp/iam-roles-after.json
diff /tmp/iam-roles-before.json /tmp/iam-roles-after.json
# 期待: 差分なし
```

**Step 7: route-registry.ts を元に戻して再 deploy**

```bash
git checkout infra/cdk/src/lib/route-registry.ts
cd infra/cdk
pnpm tsc -b
npx cdk deploy --all --context env=${ENV} --require-approval never
git checkout main
git branch -D e2e-bogus-project
```

### 期待される観測点

| Step | 期待値 |
| --- | --- |
| Step 3 (synth) | exit code 0 (AWS API 非依存) |
| Step 4 (deploy) | 非 0 exit code |
| Step 5 (CFN events) | RouteValidator Custom Resource が `CREATE_FAILED` / `UPDATE_FAILED` |
| Step 6 (SSM/IAM 差分) | **両方とも差分なし** (rollback 完了) |

### PASS / FAIL 判定

- **PASS**: synth は成功、deploy は Custom Resource で失敗、rollback で SSM/IAM が前状態維持。
- **FAIL**: synth が失敗 (= synth pure 違反)、または deploy が成功してしまう (= validator が機能していない)、または rollback 後に SSM/IAM が新規 entry を持つ (= drift)。FAIL 時は `infra/cdk/src/lib/route-validator-handler.ts` の `onCreate` / `onUpdate` の reject ロジックを確認。

---

## シナリオ H: IN_PROGRESS 自然失効リカバリ + Attempt Log reconciliation gate

**対応 Req**: 4.2, 4.4, 6.3, 6.4, 9.3, 9.4
**設計参照**: `design.md` L988(timing invariant `150s < 300s`)、L1227(IN_PROGRESS 残置の自動失効)、L1327(IN_PROGRESS 自然失効 E2E)、L1328(Attempt Log reconciliation gate E2E)。

### 前提条件

- シナリオ A 完了済み。
- Dispatcher Lambda の timeout 設定を一時的に短縮できる権限。

### 手順 (Part 1: IN_PROGRESS 自然失効リカバリ)

> **タイミング narrative**: Lambda timeout=5s で kill すると、SQS 再配信は VT=60s 経過後 (t≈60s) に発生する。一方 Powertools Idempotency の `inProgressExpiresAfterSeconds=90s` は **PutItem 時刻からのカウント** なので、t≈60s の再配信時点では IN_PROGRESS は **まだ valid** で `IdempotencyAlreadyInProgressError` が発生する(= `dispatcher:in-progress-deferred` の発火経路)。再配信 2 回目 (t≈120s) では IN_PROGRESS は **境界付近** にあり、依然として valid な可能性がある(t=90s での 失効 + Powertools の cache 挙動次第)。再配信 3 回目以降 (t≈180s+) では確実に失効しているため StartBuild が発火する。**つまり `dispatcher:in-progress-deferred` は 1〜2 件発生してから `dispatcher:started` に至るのが期待される正常経路** (timing invariant `max(LambdaTimeout=30s, expires=90s) + VT=60s = 150s < 300s` で CodeBuild idempotencyToken 5 分窓内に必ず収束)。

**Step 1: Dispatcher Lambda timeout を一時的に短縮 (例: 5 秒)**

```bash
# DISPATCHER_FUNCTION_NAME は前提セクションの discovery preamble で resolve 済み
aws lambda update-function-configuration \
  --function-name "$DISPATCHER_FUNCTION_NAME" \
  --timeout 5
```

**Step 2: Service Hook test で 1 件投入 → Lambda が timeout で kill される**

```bash
# Azure DevOps Service Hook test を 1 回押す
# CloudWatch Logs で Task timed out after 5.00 seconds を観測
sleep 30
aws logs filter-log-events \
  --log-group-name ${DISPATCHER_LOG_GROUP} \
  --filter-pattern '"Task timed out"' \
  --start-time $(($(date +%s) * 1000 - 60000))
```

**Step 3: SQS の VT=60s 経過後の再配信 1〜2 回目 → IN_PROGRESS 検出 → batchItemFailures**

```bash
# t≈60s で 1 回目の再配信、t≈120s で 2 回目 — どちらも IN_PROGRESS が
# 失効境界付近 / valid な可能性があるため `dispatcher:in-progress-deferred`
# が観測される(narrative 参照)。
sleep 90  # t=30s から 90s 待機 → t≈120s 付近まで観測
aws logs filter-log-events \
  --log-group-name ${DISPATCHER_LOG_GROUP} \
  --filter-pattern '"dispatcher:in-progress-deferred"' \
  --start-time $(($(date +%s) * 1000 - 180000))
# 期待: dispatcher:in-progress-deferred 1〜2 件
```

**Step 4: timeout を元に戻す (例: 30 秒)**

```bash
aws lambda update-function-configuration \
  --function-name "$DISPATCHER_FUNCTION_NAME" \
  --timeout 30
```

**Step 5: IN_PROGRESS 自然失効後の再配信 → StartBuild → CodeBuild 1 件のみ**

`dispatcher:started` が観測されるまで poll loop で待機する(`inProgressExpiresAfterSeconds=90s` 失効 + 次回再配信のタイミング次第で変動するため、固定 sleep でなく観測駆動で待つ)。

```bash
# poll loop: dispatcher:started を最大 5 分間 (300s) 待つ
START_AT_MS=$(($(date +%s) * 1000))
DEADLINE=$(($(date +%s) + 300))
while [ "$(date +%s)" -lt "$DEADLINE" ]; do
  HITS=$(aws logs filter-log-events \
    --log-group-name "${DISPATCHER_LOG_GROUP}" \
    --filter-pattern '"dispatcher:started"' \
    --start-time "$START_AT_MS" \
    --query 'length(events)' --output text)
  if [ "$HITS" -ge 1 ]; then
    echo "dispatcher:started observed after $(( $(date +%s) - (START_AT_MS / 1000) ))s"
    break
  fi
  sleep 15
done
# 期待: dispatcher:started 1 件 (correlationId は Step 2 と同一)、観測タイミングは t≈120〜240s

# CodeBuild Builds API で起動件数を確認
aws codebuild list-builds-for-project \
  --project-name pr-review-runner-dev \
  --max-items 5 \
  --query 'ids[0]' \
  --output text
# 期待: 直近 build が 1 件のみ (CodeBuild idempotencyToken=correlationId 5 分窓内)
```

### 手順 (Part 2: Attempt Log reconciliation gate, 5 分窓超え DDB 障害)

**Step 1: Dispatcher を `start-build.ts` 成功直後 + `attempt-log.recordStarted` 成功直後 + Powertools Completed 書き込み前で kill**

実装上、Lambda timeout を `recordStarted` 完了直後に当たる窓 (例: 25 秒) で起こす。Service Hook test 投入直後に手動で `aws lambda update-function-configuration --timeout 1` するのが簡単。

**Step 2: DDB Idempotency Table へのアクセスを 7 分間擬似障害にする**

```bash
# Dispatcher の DDB IAM 権限を一時剥奪
sleep 420  # 7 分
# IAM 権限を復旧
```

**Step 3: SQS 再配信が 7 分中に 6 回発生 (VT=60s × 7) → 全部 batchItemFailures**

```bash
aws logs filter-log-events \
  --log-group-name ${DISPATCHER_LOG_GROUP} \
  --filter-pattern '"dispatcher:failed"' \
  --start-time $(($(date +%s) * 1000 - 600000))
# 期待: 7 件前後の dispatcher:failed (DDB 失敗起因)
```

**Step 4: DDB 復旧後の再配信 → Attempt Log gate が `status=started, buildId=BLD-X` を検出**

```bash
sleep 60
aws logs filter-log-events \
  --log-group-name ${DISPATCHER_LOG_GROUP} \
  --filter-pattern '"dispatcher:reconciled-skip-startbuild"' \
  --start-time $(($(date +%s) * 1000 - 60000))
# 期待: dispatcher:reconciled-skip-startbuild 1 件 + buildId=BLD-X
```

**Step 5: CodeBuild Builds API で 1 件のみ起動を確認**

```bash
ATTEMPT_LOG_TABLE=${STACK_PREFIX}-attempt-log
CORRELATION_ID="<Part 2 Step 1 の correlationId>"
aws dynamodb get-item \
  --table-name "$ATTEMPT_LOG_TABLE" \
  --key "{\"correlationId\":{\"S\":\"$CORRELATION_ID\"}}" \
  --query 'Item.buildId.S' \
  --output text
# → BLD-X

aws codebuild batch-get-builds --ids BLD-X --query 'builds[0].buildStatus'
# 期待: 1 件のみ存在、buildStatus は IN_PROGRESS / SUCCEEDED / FAILED のいずれか
```

### 期待される観測点

| Part | 観測対象 | 期待値 |
| --- | --- | --- |
| Part 1 | `dispatcher:in-progress-deferred` | 1-2 件 |
| Part 1 | `dispatcher:started` | 1 件 (自然失効後) |
| Part 1 | CodeBuild Builds 件数 | **1** |
| Part 2 | `dispatcher:failed` (DDB 障害中) | 6-7 件 |
| Part 2 | `dispatcher:reconciled-skip-startbuild` | **1 件** |
| Part 2 | CodeBuild Builds 件数 | **1** (BLD-X が再起動されない) |

### PASS / FAIL 判定

- **PASS**: Part 1 / Part 2 ともに CodeBuild 件数が 1 (重複起動なし)、対応する構造化ログが観測される。
- **FAIL**: CodeBuild 件数 >= 2 (= timing invariant 違反 / reconciliation gate 失敗)。FAIL 時は `lambda/dispatcher/src/handler.ts` の `attemptLogGate` ロジック、および `inProgressExpiresAfterSeconds=90` + VT=60s + Lambda timeout=30s の整合を確認。

---

## シナリオ I: replay-archive CLI E2E

**対応 Req**: 7.4
**設計参照**: `design.md` L546(replay 後も S3 archive object 保持)、L905(archive key shape)、L1321(replay E2E)、`scripts/src/replay-archive.ts`、`docs/runbook.md` 「DLQ replay 手順」。

### 前提条件

- シナリオ D 完了済み (S3 Archive Bucket に少なくとも 1 件存在)。
- `MAIN_QUEUE_URL` / `ARCHIVE_BUCKET_NAME` が export 済み。
- 対象 archive object の `sqsMessageId` を取得済み (SNS Failure Topic 通知 / CloudWatch Logs の `dlq:archived-and-notified` から取得)。

### 手順

**Step 1: replay 対象の特定**

```bash
TODAY=$(date -u +%Y/%m/%d)
TARGET_KEY=$(aws s3api list-objects-v2 \
  --bucket "$ARCHIVE_BUCKET_NAME" \
  --prefix "${TODAY}/" \
  --max-items 1 \
  --query 'Contents[0].Key' \
  --output text)
TARGET_SQS_ID=$(basename "$TARGET_KEY" .json)
TARGET_DATE=$(date -u +%Y-%m-%d)
echo "sqsMessageId=$TARGET_SQS_ID date=$TARGET_DATE"

# replay 前の S3 archive object version 数を記録
aws s3api list-object-versions \
  --bucket "$ARCHIVE_BUCKET_NAME" \
  --prefix "$TARGET_KEY" \
  --query 'length(Versions[])' \
  --output text > /tmp/version-count-before.txt
```

**Step 2: dry-run で対象確認**

```bash
export DLQ_ARCHIVE_BUCKET_NAME="$ARCHIVE_BUCKET_NAME"
pnpm tsx scripts/src/replay-archive.ts \
  --date "$TARGET_DATE" \
  --dry-run \
  "$TARGET_SQS_ID"
# 期待: result: dry-run + bodySnippet に CanonicalEvent JSON 先頭
```

**Step 3: 本番 replay**

```bash
pnpm tsx scripts/src/replay-archive.ts \
  --date "$TARGET_DATE" \
  "$TARGET_SQS_ID"
# 期待: result: replayed + newSqsMessageId
```

**Step 4: Dispatcher が再処理して CodeBuild が再起動することを確認**

```bash
sleep 30
# Dispatcher Log で再処理の dispatcher:started を確認
aws logs filter-log-events \
  --log-group-name ${DISPATCHER_LOG_GROUP} \
  --filter-pattern '"dispatcher:started"' \
  --start-time $(($(date +%s) * 1000 - 60000))

# CodeBuild の最新 build 件数増分を確認
aws codebuild list-builds-for-project \
  --project-name pr-review-runner-dev \
  --max-items 5 \
  --query 'ids' \
  --output table
```

**Step 5: S3 archive object が引き続き存在することを確認**

```bash
aws s3api list-object-versions \
  --bucket "$ARCHIVE_BUCKET_NAME" \
  --prefix "$TARGET_KEY" \
  --query 'length(Versions[])' \
  --output text > /tmp/version-count-after.txt
diff /tmp/version-count-before.txt /tmp/version-count-after.txt
# 期待: 差分なし (replay は archive object を削除しない)

# DeleteMarker が存在しないことを確認
aws s3api list-object-versions \
  --bucket "$ARCHIVE_BUCKET_NAME" \
  --prefix "$TARGET_KEY" \
  --query 'DeleteMarkers'
# 期待: null または空配列
```

**Step 6: replay されたメッセージの `messageAttributes` が引き継がれていないことを確認**

```bash
# Dispatcher Log に throttleAttempt が含まれていないことを確認
aws logs filter-log-events \
  --log-group-name ${DISPATCHER_LOG_GROUP} \
  --filter-pattern '"throttleAttempt"' \
  --start-time $(($(date +%s) * 1000 - 60000))
# 期待: 0 件 (replay-archive.ts は MessageAttributes を伝播させない)
```

### 期待される観測点

| 観測対象 | 期待値 |
| --- | --- |
| Step 2 (dry-run) | `result: dry-run` + bodySnippet 表示 |
| Step 3 (replayed) | `result: replayed` + `newSqsMessageId` |
| Step 4 (Dispatcher) | `dispatcher:started` 1 件 (新 correlationId は元 archive と同一) |
| Step 4 (CodeBuild) | 新 build が 1 件起動 |
| Step 5 (S3 versions) | replay 前後で version 数差分なし、DeleteMarker なし |
| Step 6 (throttleAttempt) | 0 件 (`messageAttributes` 非伝播) |

### PASS / FAIL 判定

- **PASS**: replay 後に CodeBuild 起動 + S3 archive object 保持 + `throttleAttempt` 非伝播。
- **FAIL**: archive object が削除された (= Object Lock 違反)、もしくは `throttleAttempt` が伝播された (= `replay-archive.ts` 実装バグ)、もしくは CodeBuild が起動しない (= Dispatcher 経路の障害)。FAIL 時は `scripts/src/replay-archive.ts` の `SendMessageCommand` 引数を確認 (`MessageAttributes` を含めていないこと)。

---

## PASS 判定一覧

全シナリオ完了後、以下の table を埋めて report する。

| シナリオ | 概要 | 結果 | 確認者 / 日時 | 備考 |
| --- | --- | --- | --- | --- |
| A | SecureString bootstrap 3 ステップ | PASS / FAIL | | |
| B | 同一 PR 連続 push 重複起動抑止 | PASS / FAIL | | |
| C | Service Hook 自動再送 全ケース重複抑止 | PASS / FAIL | | |
| D | DLQ archive-first 全件保証 (25 件 / 3 周期) | PASS / FAIL | | |
| E | DLQ archive 不変性 (COMPLIANCE retention) | PASS / FAIL | | |
| F | 503 + Retry-After Service Hook 再送 | PASS / FAIL | | |
| G | 不存在 Project の deploy 失敗 (Custom Resource validator) | PASS / FAIL | | |
| H | IN_PROGRESS 自然失効 + reconciliation gate | PASS / FAIL | | |
| I | replay-archive CLI E2E | PASS / FAIL | | |

全シナリオが **PASS** になることが Task 7.7 完了条件 (Req 1.1, 1.3, 1.4, 1.7, 2.4, 4.2, 4.4, 5.4, 6.1, 6.3, 6.4, 7.1, 7.2, 7.3, 7.4, 9.3, 9.4, 10.1, 10.4, 10.6, 10.8, 11.1)。

## FAIL 時の調査手順

各シナリオの FAIL 判定セクションで参照したドキュメント以外に、共通の調査手順を以下にまとめる。

### 共通: CloudWatch Logs Insights で `correlationId` 横断追跡

```
fields @timestamp, @logStream, @message
| filter correlationId = "<対象 correlationId>"
| sort @timestamp asc
```

3 Lambda (Router / Dispatcher / Notifier) のログを `correlationId` で横断検索すれば、どの段階で失敗したかが特定できる。

### 共通: SNS Failure Topic 通知の確認

DLQ 到達系 (シナリオ D / I) では SNS message に `sqsMessageId` / `archiveS3Url` / `archiveS3VersionId` / `lastFailureReason` が含まれる。subscriber (環境ごとに別途構成) のメッセージアーカイブから該当 `correlationId` を取得し、`docs/runbook.md` 「失敗シナリオ別の対処」を参照。

### シナリオ別 diagnostic クエリ

| シナリオ | 主要観測クエリ / コマンド | 参照 runbook セクション |
| --- | --- | --- |
| A | `aws ssm get-parameter --name /event-router/dev/auth/shared-secret --with-decryption` | runbook シナリオ 5 (bootstrap 未完) |
| B | Router Log で `accepted` / `deduped` を `correlationId` で横断検索 | runbook シナリオ 6 (in-progress-deferred 連発) |
| C | Service Hook 履歴の Response Status / Headers + Router Log で `error:enqueue-failed-transient` | runbook シナリオ 2 (KMS 障害) |
| D | Notifier Log で `dlq:archive-failed` / `dlq:notify-failed-after-archive` + S3 list-object-versions + SQS get-queue-attributes | runbook シナリオ 1 (STEP 1 失敗) / 3 (Notifier Reserved Concurrency=0) |
| E | `aws s3api get-object-lock-configuration --bucket "$ARCHIVE_BUCKET_NAME"` で Mode / Days を確認 + Bucket Policy 確認 | (新規 escalation) |
| F | DDB Idempotency Table の `INPROGRESS` 残留 scan + Router Log で `error:enqueue-failed-transient` | runbook シナリオ 6 |
| G | CFN events で Custom Resource ステータス + RouteValidator Lambda Log | (新規 escalation) |
| H | DDB Attempt Log table の `correlationId` で `getStartedRecord` 結果確認 + CodeBuild idempotencyToken 5 分窓 | runbook シナリオ 6 |
| I | `pnpm tsx scripts/src/replay-archive.ts` を `--dry-run` で確認 + S3 head-object | runbook 「DLQ replay 手順」 |

### Escalation flow

`docs/runbook.md` 「Escalation flow」を参照し、各環境ごとの SRE / オーナー責任で具体化された runbook の連絡先・SLO に従う。

## シナリオ Z: pr-review-worker 未完成時の暫定 bootstrap (registry 一時空)

**対応 Req**: 1.1 / 1.7 / 2.4 (一時的に緩和) / 5.4 / 7.1 / 7.2 / 7.4 / 10.1 / 10.4 / 10.6 / 10.8 / 11.1
**設計参照**: design.md L50 Adjacent expectations / Req 11.1 (デプロイ済みとなった上で) / `infra/cdk/src/lib/route-validator-handler.ts:99-144` (BatchGetProjects 検証 + missing project rejection)

### 適用条件

- `.kiro/specs/pr-review-worker/` の spec が brief 段階 (design / tasks / 実装 未着手) で、`pr-review-runner-dev` CodeBuild Project が dev account に未作成
- `RouteValidator` Custom Resource が `CREATE_FAILED` で deploy が止まっている (これはシナリオ G の自然発生 = 設計通りの防御)
- platform 単独で観測可能なシナリオ (A / D / E / F / G / I) を今すぐ完走したい

### 観測戦略

| シナリオ | シナリオ Z 下での実行可否 | 備考 |
| --- | --- | --- |
| A | 完全実行可 | bootstrap 3 step + Service Hook 200 |
| B | **不可** (CodeBuild 起動部) | worker 完成後の復帰時に実行 |
| C | **不可** (CodeBuild 起動部) | worker 完成後の復帰時に実行 |
| D | **挙動変化あり** で実行可 | Dispatcher は registry 空のため `resolveProjectName` で `ProjectNotResolvedError` (terminal) → 直接 DLQ 行き。S3 archive 25 件 + DLQ 空 + SNS Publish 25 回は同じ shape で観測可能。CodeBuild 起動 0 回は worker 完成後の復帰時に観測 |
| E | 実行可 (D の archive を起点に IAM/root delete-object 拒否) | 完全に同じ |
| F | 完全実行可 (DDB 一時障害シミュレーション) | 同じ |
| G | **既に発火済み** (今回の `CREATE_FAILED` がそれ) | CFN events に CREATE_FAILED + RouteValidator reject — 別途記録する |
| H | StartBuild 観測部のみ不可。`dispatcher:in-progress-deferred` は観測可能 | CodeBuild 起動部は worker 完成後 |
| I | D の archive を起点に replay-archive CLI 実行可 | 同じ |

### Step 1: 失敗 stack の rollback 解消

```bash
export AWS_PROFILE=487854277464  # ← 自分の dev account
export AWS_REGION=ap-northeast-1

# storage / archive は CREATE_COMPLETE 済み (RETAIN policy で再 deploy 安全)。確認のみ。
for s in storage archive; do
  aws cloudformation describe-stacks --stack-name event-router-dev-${s} \
    --query 'Stacks[0].StackStatus' --output text
done

# webhook が deploy 試行されていれば先に削除 (queue 失敗で多くは存在しない想定)
aws cloudformation delete-stack --stack-name event-router-dev-webhook 2>/dev/null || true
aws cloudformation wait stack-delete-complete --stack-name event-router-dev-webhook 2>/dev/null || true

# queue stack を削除 (ROLLBACK_COMPLETE のため update 不可、削除して再 deploy)
aws cloudformation delete-stack --stack-name event-router-dev-queue
aws cloudformation wait stack-delete-complete --stack-name event-router-dev-queue
```

### Step 2: TEMP コード修正 (4 ファイル)

**注意**: 以下の修正は **すべて `// [PHASE 7.7 TEMP]` コメント付きで一時的なもの**。pr-review-worker spec 完成 + Project deploy 完了時に "復帰手順" で revert する。

#### 2-a. `infra/cdk/src/lib/route-registry.ts` (dev を空配列に)

L66-77 の `dev:` 配列を以下に置換:

```typescript
// [PHASE 7.7 TEMP] pr-review-worker spec が deploy 完了するまで dev は空運用。
// 復帰条件: pr-review-runner-dev CodeBuild Project が CREATE_COMPLETE になったら
// 下記コメント行を有効化し、route-registry.test.ts と route-registry-drift.test.ts
// の dev assertion を pr-review 1 件に戻す + queue-stack.ts の codebuildProjectArns
// ガードも revert する。関連: design.md L50 Adjacent expectations / Req 11.1 /
// docs/e2e-dev-checklist.md シナリオ Z。
dev: Object.freeze([
  // Object.freeze({ logicalRouteId: 'pr-review', projectName: 'pr-review-runner-dev' }),
]) as ReadonlyArray<RouteRegistryEntry>,
```

staging / prod は変更しない。

#### 2-b. `infra/cdk/src/lib/route-registry.test.ts` (dev assertions を空配列前提に)

3 箇所の `expect(...)` を `[]` 前提に変更し、それぞれに `// [PHASE 7.7 TEMP]` コメントを付ける:

- L60-64 `it('contains pr-review for dev', ...)` → `expect(ROUTE_REGISTRY.dev).toEqual([])`
- L80-83 `it('returns the dev array', ...)` → `expect(entries).toEqual([])`
- L105-106 `it('returns project name array for dev', ...)` → `expect(getProjectNamesForEnv('dev')).toEqual([])`
- L131-134 `it('returns ARN array for dev', ...)` → `expect(arns).toEqual([])`

#### 2-c. `infra/cdk/src/lib/route-registry-drift.test.ts` (dev sanity を緩和)

L220 の `expect(getRouteRegistry('dev').length).toBeGreaterThan(0)` を `toBeGreaterThanOrEqual(0)` に緩和。staging / prod の `> 0` は維持。`// [PHASE 7.7 TEMP]` コメント付与。

#### 2-d. `infra/cdk/src/lib/queue-stack.ts` (空 IAM ガード追加)

L258-266 の `codebuild:StartBuild` `addToPolicy` を `if (codebuildProjectArns.length > 0)` でガード:

```typescript
// [PHASE 7.7 TEMP] route-registry が env 別に空配列のとき、CFN は
// `Resource: []` を含む IAM Statement を reject する(`MalformedPolicyDocument`)。
// dev は pr-review-worker deploy 完了まで空運用するため、空配列のときは
// Statement 自体を生成しない。復帰時はこの if ガードを撤去して常に
// addToPolicy(...) を呼ぶ形に revert する。
const codebuildProjectArns = [...buildProjectArnsForEnv(env, region, account)];
if (codebuildProjectArns.length > 0) {
  this.dispatcherRole.addToPolicy(
    new PolicyStatement({
      sid: 'DispatcherStartBuildOnRegistryProjects',
      effect: Effect.ALLOW,
      actions: ['codebuild:StartBuild'],
      resources: codebuildProjectArns,
    }),
  );
}
```

#### 2-e. `infra/cdk/src/lib/queue-stack.test.ts` (test も連動修正)

`describe('QueueStack — Dispatcher IAM least privilege ...')` 内の `it('Dispatcher IAM \`codebuild:StartBuild\` Resource is a fixed ARN list ...')` を `staging` env で実行するよう変更し、別途 `it('Dispatcher IAM omits codebuild:StartBuild Statement entirely when route-registry is empty for the env (PHASE 7.7 TEMP)')` を追加して dev で Statement 自体が生成されないことを assert する。

#### 2-f. 検証

```bash
cd /Users/haruki/Documents/azure-devops-automation-hub
pnpm tsc -b
pnpm vitest run infra/cdk/src/lib/route-registry.test.ts \
                infra/cdk/src/lib/route-registry-drift.test.ts \
                infra/cdk/src/lib/queue-stack.test.ts \
                infra/cdk/src/bin/app.test.ts
pnpm biome check infra/cdk/src/lib/route-registry.ts \
                 infra/cdk/src/lib/queue-stack.ts
bash scripts/check-idempotency-prefix.sh
```

全 pass を確認。

### Step 3: synth purity + 空 IAM patch effective 確認

```bash
cd infra/cdk

# AWS_PROFILE=invalid で synth 動作 (AWS API 非依存)
AWS_PROFILE=invalid npx cdk synth --context env=dev --output cdk.out.validate > /dev/null
echo "synth exit: $?"  # 期待: 0

# 空 IAM Resource patch が effective か確認 (codebuild:StartBuild が dev template に存在しないこと)
grep -l "codebuild:StartBuild" cdk.out.validate/*.template.json && \
  echo "WARN: Statement 残存 — patch 失敗" || \
  echo "OK: Statement is correctly omitted (registry empty)"

rm -rf cdk.out.validate

# diff
AWS_PROFILE=487854277464 npx cdk diff --all --context env=dev
```

### Step 4: deploy

```bash
cd infra/cdk
AWS_PROFILE=487854277464 npx cdk deploy --all --context env=dev --require-approval never

# 全 4 stack CREATE_COMPLETE 確認
for s in storage archive queue webhook; do
  aws cloudformation describe-stacks --stack-name event-router-dev-${s} \
    --query 'Stacks[0].StackStatus' --output text
done
```

### Step 5: SecureString 投入 + Service Hook test

```bash
aws ssm put-parameter \
  --type SecureString \
  --key-id alias/event-router-dev \
  --name /event-router/dev/auth/shared-secret \
  --value "$(openssl rand -base64 32)" \
  --region ap-northeast-1

# Webhook URL の取得 (前提と準備セクションの discovery preamble 経由)
WEBHOOK_API_ID=$(aws cloudformation describe-stack-resources \
  --stack-name event-router-dev-webhook \
  --logical-resource-id WebhookApi \
  --query "StackResources[0].PhysicalResourceId" --output text)
WEBHOOK_URL="https://${WEBHOOK_API_ID}.execute-api.${AWS_REGION}.amazonaws.com/webhooks/azure-devops"
echo "Webhook URL: ${WEBHOOK_URL}"
```

シナリオ A の Step 4 以降に従い Service Hook test → HTTP 200 + `accepted: true` を確認。

### Step 6: 実行可能なシナリオを実行

A / D / E / F / G / I を順次実行 (上記「観測戦略」表参照)。各シナリオで PASS / FAIL を記録。

### シナリオ Z 復帰手順 (pr-review-worker 完成 + CodeBuild Project deploy 完了後に実行)

#### Step 1: TEMP 修正の検出

```bash
cd /Users/haruki/Documents/azure-devops-automation-hub
git grep -n "PHASE 7.7 TEMP"
```

修正箇所がすべてリストされる。これを基に手動 revert または `git revert <暫定コミット>`。

#### Step 2: revert + 検証

```bash
# 4 ファイル (route-registry.ts / route-registry.test.ts / route-registry-drift.test.ts / queue-stack.ts / queue-stack.test.ts) の TEMP 修正を撤去
# (route-registry.ts dev 配列を pr-review エントリ 1 件に戻す、test も dev=空 → dev=pr-review に戻す等)

pnpm tsc -b
pnpm vitest run infra/cdk/src/lib/
pnpm biome check infra/cdk/src/

# Cleanup gate
git grep -n "PHASE 7.7 TEMP" || echo "TEMP コメント残存なし — revert 完了"
```

#### Step 3: 再 deploy

```bash
cd infra/cdk

# diff で SSM Parameter `/event-router/dev/routing/pr-review/project-name` 追加 +
# Dispatcher IAM Resource に ARN 追加 + RouteValidator Custom Resource Property 更新
# が出ることを確認
AWS_PROFILE=487854277464 npx cdk diff --all --context env=dev

# deploy
AWS_PROFILE=487854277464 npx cdk deploy --all --context env=dev --require-approval never
```

#### Step 4: 残シナリオ実行

シナリオ B / C / D の CodeBuild 起動観測パート + H を実行 (前述の e2e-dev-checklist.md 各シナリオに従う)。

### Risk と緩和

- **Req 2.4 (registry SoT 不変) を一時的に緩和**: git history で「PHASE 7.7 TEMP」期間を追跡可能にし、復帰の cleanup gate (`git grep "PHASE 7.7 TEMP"`) を運用 SOP に組み込む
- **TEMP コメント残存リスク**: 復帰 Step 1 / Step 2 で grep が 0 件であることを必ず確認。CI に組み込む場合は別途 phase で
- **空 IAM ガード忘れ**: queue-stack.ts の `if (codebuildProjectArns.length > 0)` を撤去せずに registry を戻すと、空配列のときに CFN reject が起きる。Step 2 では「if ガード自体を撤去 + 常に addToPolicy 呼ぶ」が正しい revert
- **シナリオ D の挙動変化**: registry 空時の Dispatcher は `ProjectNotResolvedError` で terminal → DLQ 行き。観測 shape は同じだが、worker 完成後の復帰時に「StartBuild 起動 + 25 件処理」を別途実行する必要がある

## 関連ドキュメント

- `docs/operations.md`: 通常運用 / 初回 bootstrap (Step 2 の AWS CLI コマンド SoT) / シークレットローテーション / 観測性。
- `docs/runbook.md`: 障害対応 / DLQ replay 手順 / 失敗シナリオ別対処 / 観測クエリ集。
- `scripts/src/replay-archive.ts`: シナリオ I で使用する replay CLI(`docs/runbook.md` 経由で正式運用ツール)。
- `infra/cdk/src/lib/route-registry.ts`: シナリオ G で一時編集する Route Registry SoT。シナリオ Z で恒久編集する。
- `infra/cdk/src/lib/route-validator-handler.ts`: シナリオ G で動作する `BatchGetProjects` での実在検証ハンドラ。
- `.kiro/specs/event-router-platform/requirements.md`: 要件定義 (Req 1.1 / 1.3 / 1.4 / 1.7 / 2.4 / 4.2 / 4.4 / 5.4 / 6.1 / 6.3 / 6.4 / 7.1 / 7.2 / 7.3 / 7.4 / 9.3 / 9.4 / 10.1 / 10.4 / 10.6 / 10.8 / 11.1)。
- `.kiro/specs/event-router-platform/design.md`: 設計詳細 (line 1308-1337 E2E Tests / line 1224-1233 Error Categories / line 905 archive key shape / line 539 Object Lock COMPLIANCE / line 988-998 timing invariant)。
- `.kiro/specs/pr-review-worker/brief.md`: シナリオ Z の前提となる worker spec (本書執筆時点では brief のみ)。
