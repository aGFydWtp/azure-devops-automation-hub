# Azure DevOps Service Hooks の実務調査レポート

**エグゼクティブサマリ**

entity["software","Azure DevOps","DevOps platform"] の Service Hooks は、**イベント発生時に外部サービスへ通知や処理を橋渡しする“イベント配信基盤”**です。設計の要点は、**どのイベントを、どのフィルタで、どのコンシューマーへ、どの認証で送るか**を最初に分けて考えることです。 citeturn36view0turn11view0

実務上は、**人向け通知**なら entity["software","Microsoft Teams","collaboration software"] / entity["software","Slack","collaboration software"]、**機械連携**なら Webhook / entity["software","Azure Service Bus","cloud message broker"] を使い分けるのが定石です。特に Webhook・Slack・Service Bus・Storage などは「全イベント」を受けられますが、entity["software","Jenkins","automation server"] や Grafana などはイベントが限定されます。 citeturn36view0turn17view0

最大の落とし穴は設定そのものよりも**障害時の挙動**です。ペイロードは **2 MB を上限目安**とすべきで、一時的失敗は最大 **8 回再試行**、継続的失敗では **probation** に入り、新規イベントを取りこぼしたうえで最終的に **DisabledBySystem** になり得ます。 citeturn8view0

管理 API の認証は、現行ガイダンスでは **Microsoft Entra ID OAuth / サービス プリンシパル / マネージド ID が推奨**で、PAT は個人スクリプトや一時用途に限定するのが望ましいです。Webhook 側は **HTTPS 前提**で、必要に応じて Basic 認証、カスタム ヘッダー、IP 許可、最小ペイロード化を組み合わせます。 citeturn23view2turn22view1turn11view0turn17view0

## 概要と仕組み

Service Hooks の基本モデルは、**Publisher がイベントを定義し、Subscription がそれを購読し、Consumer が受信後のアクションを実行する**という三層構造です。Azure DevOps の公式概要でも、Publisher → Event → Subscription → Consumer/Action という流れで説明されています。GUI からの作成導線もプロジェクト単位の Service Hooks 画面にあり、少なくとも運用の起点は**プロジェクトスコープ**です。 citeturn36view0turn28view2

```mermaid
flowchart LR
    A[Azure DevOps Publisher] -->|Event| B[Subscription]
    B -->|publisherInputs でフィルタ| C[Consumer Action]
    C --> D[Teams / Slack / Webhook / Service Bus / Jenkins]
    D --> E[2xx / 4xx / 5xx 応答]
    E -->|成功| F[配信完了]
    E -->|一時的失敗| G[自動再試行]
    E -->|継続的失敗| H[On Probation / DisabledBySystem]
```

実際の Webhook ペイロードは、イベントによって詳細は異なるものの、共通的に `eventType`、`publisherId`、`message`、`detailedMessage`、`resource`、`resourceContainers`、`createdDate` といったフィールドを持ちます。さらにイベント例では `subscriptionId`、`notificationId`、イベント固有の `id` も含まれており、これらは後述する冪等性実装で重要です。 citeturn11view0turn15view0turn27view3

Webhook コンシューマーでは、**Resource details to send** により `All` / `Minimal` / `None` を選べます。`Minimal` や `None` はペイロードを小さくし、かつ受信側が改めて Azure DevOps API を呼ぶことで、通常の認可チェックを通したうえで詳細取得できるため、**性能・セキュリティの両面で有利**です。 citeturn11view0

認証は、**管理プレーン**と**配信プレーン**で分けて理解すると実務で迷いません。管理プレーンとは「サブスクリプションを作る・列挙する・診断を有効化する」ための Azure DevOps REST API 認証で、配信プレーンとは「Azure DevOps が外部サービスへ通知を送るとき」の相手先認証です。前者は Microsoft Entra ID が推奨で、PAT は代替手段です。後者はコンシューマーごとに異なり、Webhook は Basic 認証や HTTP ヘッダー、Slack は Incoming Webhook URL、Service Bus は SAS 文字列またはサービス接続、Jenkins は Basic 認証などを使います。Azure DevOps OAuth 2.0 は**新規アプリ登録を受け付けない非推奨**で、新規実装では Microsoft Entra ID OAuth を使うべきです。 citeturn23view2turn22view1turn22view2turn22view3turn17view0

### 認証とペイロードの実務整理

| 観点 | 実務ポイント | 根拠 |
|---|---|---|
| 管理 API 認証 | 新規アプリ/統合は Microsoft Entra ID OAuth を優先。サービス間はサービス プリンシパル/マネージド ID、個人スクリプトのみ PAT を許容。 | citeturn23view1turn23view2turn22view1turn22view3 |
| Azure CLI での一時操作 | `az account get-access-token --resource 499b84ac-1321-427f-aa17-267ca6975798` で Azure DevOps 用 Entra トークンを発行可能。トークン有効期間は 1 時間で 1 回限り作業向き。 | citeturn22view2 |
| Webhook 配信認証 | Webhook は Basic 認証と任意 HTTP ヘッダーを持てる。Basic 認証は HTTPS 必須。 | citeturn11view0turn17view0 |
| ペイロード制御 | `All` / `Minimal` / `None` を選択でき、Minimal/None はペイロード縮小と権限分離に有効。 | citeturn11view0 |
| 冪等性キー | 例示ペイロードには `subscriptionId`、`notificationId`、イベント `id` が含まれるため、重複排除キーに転用しやすい。 | citeturn15view0 |

## 種類とイベント対応

Azure DevOps の公式「利用可能なサービス」表には、Visual Studio App Center、AppVeyor、Azuqua、Azure App Service、Azure Service Bus、Azure Storage、Bamboo、Datadog、Grafana、Jenkins、Microsoft Teams、MyGet、Office 365、Slack、Trello、UserVoice、Webhook、Workplace messaging apps、Zapier、Zendesk などが載っています。一方、現行の「Service Hook Consumers」詳細ページで設定項目まで明示されているのは、Azure Service Bus、Azure Storage、Bamboo、Datadog、Grafana、Jenkins、Slack、Trello、Webhooks、Zendesk です。つまり、**公式一覧ページと、REST/consumer 詳細ページでは情報粒度が異なる**点に注意が必要です。 citeturn36view0turn17view0

### 主要コネクタ比較

| コネクタ | サポートイベント | アクション / 実装形態 | 主な制約・注意点 | 根拠 |
|---|---|---|---|---|
| entity["software","Microsoft Teams","collaboration software"] | 公式一覧では「すべて」。個別ドキュメントでは実務上の代表例として、作業項目更新、PR、コードコミット、ビルド、リリースのデプロイ/承認を前面に説明。 | Teams チャネルへ投稿。サブスクリプション管理は Teams 側。Boards / Pipelines / Repos アプリが中核。 | Azure DevOps 組織と Teams アカウントは**同一 Microsoft Entra テナント**である必要。Teams 内 Office 365 Connector は廃止方向。 | citeturn36view0turn20view0turn20view1turn20view3turn20view4turn20view5 |
| entity["software","Slack","collaboration software"] | すべて。 | Slack チャネルへ投稿。Incoming Webhook URL を使う。Azure Boards / Azure Pipelines / Azure Repos の各 Slack アプリも推奨。 | PR イベントは **Git プロジェクトのみ**。複数種類のイベントを同一チャンネルに出すには**イベント種別ごとに別サブスクリプション**を作る。 | citeturn16view6turn19view1turn19view2turn19view3turn19view4turn19view5turn19view6 |
| Webhook | すべて。 | 指定 URL へ HTTP POST。汎用 JSON 連携の本命。 | **公開 HTTPS エンドポイント**が前提。localhost と特殊 IP 範囲は不可。Basic 認証/HTTP ヘッダー可。 | citeturn16view7turn17view0turn11view0 |
| entity["software","Azure Functions","serverless compute platform"] | **専用 consumer としては現行一覧に見当たらず**、公式サンプルは Webhook で Function URL に POST する構成。 | Azure Function の HTTP エンドポイントを Webhook の宛先にする。 | 公式 PR サンプルでは `Pull request created` と `Pull request updated` を Function URL に送る。 | citeturn36view0turn24view1 |
| entity["software","Azure Service Bus","cloud message broker"] | すべて。 | Notification Hub 送信、Queue 送信、Topic 送信。 | 認証は SAS 接続文字列またはサービス接続。Queue/Topic は権限があれば自動作成。非 .NET 受信者には `bypassSerializer` を検討。 | citeturn17view0 |
| entity["software","Jenkins","automation server"] | `triggerGitBuild` は `git.push` / `git.pullrequest.merged`。`triggerGenericBuild` は Git push、PR merged、build complete、TFVC checkin、release deployment completed。 | Git ビルド起動 / Generic ビルド起動。 | Jenkins base URL と Basic 認証が必要。TFS/Azure DevOps Server plug-in 有無で統合レベルが変わる。 | citeturn16view5turn17view0 |
| Azure Storage | すべて。 | Queue Storage にメッセージ投入。 | TTL と visibility timeout に 7 日上限。キュー名は小文字のみ。 | citeturn17view0 |
| Bamboo | `git.push`、`build.complete`、`tfvc.checkin`。 | ビルドをキュー投入。 | Basic 認証前提。 | citeturn17view0 |
| entity["software","Grafana","observability platform"] | リリース デプロイ完了。 | アノテーション追加。 | リリース系イベント専用で汎用用途には向かない。 | citeturn17view0 |
| entity["software","Datadog","observability platform"] | すべて。 | Datadog イベント/メトリクス投稿。 | API キーとアカウント種別が必要。 | citeturn17view0 |
| entity["software","Trello","project management software"] | すべて。 | カード作成 / リスト作成。 | ボード・リスト・ラベル等のマッピングが必要。 | citeturn17view0 |
| Zendesk | `workitem.commented`。 | チケットへ private comment 作成。 | 非常に限定的。 | citeturn17view0 |

### 現行イベントカタログ

Service Hooks の現行イベントは、少なくとも次のカテゴリで公式に整理されています。特に **Pipelines 系イベントが増えている** ため、古い記憶で「Build complete / Git push / Work item updated くらい」と捉えると設計を誤ります。 citeturn15view0turn30view0turn31view0

| カテゴリ | 現行イベント名の要約 | 根拠 |
|---|---|---|
| Build / Release | Build completed、Release abandoned、Release created、Release deployment approval completed/pending、Release deployment completed/started | citeturn15view0turn14view4 |
| Pipelines | Check updated、Elastic agent pool resized、Manual intervention pending、Project-level agent pool created/updated、Run state changed、Stage state changed、Stage approval pending/completed、Job state changed | citeturn15view0turn29view4turn29view5turn29view6turn30view0turn31view0turn29view7 |
| Code | TFVC checkin、Git push、PR created、PR merge attempted、PR updated、PR comment、Repo created/deleted/forked/renamed/status changed | citeturn15view0turn14view1turn14view7 |
| Service connections | Service connection created / updated | citeturn15view0turn14view5 |
| Work items | Work item created / deleted / restored / updated / commented | citeturn15view0turn14view8turn14view3 |
| Advanced security | Alert created / state changed / updated | citeturn15view0 |

## 設定手順

### GUI での設定

Service Hooks の標準手順は、**プロジェクト設定 → Service hooks → Create subscription → サービス選択 → イベント/フィルタ選択 → アクション設定 → Test → Finish** です。これは概要ページでも、Webhook 個別ページでも同じ流れで説明されています。 citeturn36view0turn11view0

一方で権限は少し注意が必要です。概要 FAQ では、サブスクリプション作成に必要なのは **View Subscriptions / Edit Subscriptions** で、既定では**プロジェクト管理者**のみが持つとされています。他方、Webhook 個別ページでは前提条件として **Project Collection Administrators** または組織所有者が記載されています。したがって、**一般プロジェクト管理者に委譲された環境と、組織レベル権限を必要とする運用ルールが残る環境があり得る**ため、導入前に対象組織で実地確認すべきです。委譲自体は Security API や Azure CLI で可能です。 citeturn28view4turn12view0turn12view2turn11view0

実務での GUI 設定順は次のとおりです。  
まず、**対象コネクタを決める前にイベントと受信パターンを決める**のが重要です。人へ見せる通知なら Teams/Slack、後段で変換や多重配信が必要なら Webhook または Service Bus を選びます。次に、トリガー画面でイベントとフィルタを絞ります。例えば Build 完了なら `definitionName` と `buildStatus`、Work item updated なら `areaPath` / `changedFields` / `workItemType` / `linksChanged` / `tag` を使えます。最後に Action 画面で URL や接続文字列、認証情報、Resource details to send を設定し、**Test を必ず実行**します。 citeturn11view0turn9view1turn14view3turn15view0turn27view2

### REST API での設定

REST API で実装するときは、**いきなり `POST /subscriptions` せず、先に discovery API を叩く**のが安全です。具体的には、Consumer 一覧、Consumer Action 一覧、Publisher の EventType 一覧、必要なら dynamic input values をたどってから subscription create に進みます。これにより、GUI のドロップダウンで見えている ID・入力値・制約をコード化できます。 citeturn9view2turn9view3turn33view0turn33view1turn33view2

| 用途 | エンドポイント | 実務での使い道 | 根拠 |
|---|---|---|---|
| Consumer 一覧 | `GET /_apis/hooks/consumers?api-version=7.1` | 使える連携先の列挙 | citeturn9view2 |
| Consumer Action 一覧 | `GET /_apis/hooks/consumers/{consumerId}/actions?api-version=7.1` | その consumer が持つ action と supported events の確認 | citeturn9view3 |
| Publisher EventType 一覧 | `GET /_apis/hooks/publishers/{publisherId}/eventtypes?api-version=7.1` | event id、friendly name、filter input の確認 | citeturn33view0turn33view2 |
| Dynamic input 値 | `POST /_apis/hooks/publishers/{publisherId}/inputValuesQuery?api-version=7.1` | リポジトリ、定義名などの候補値解決 | citeturn33view1 |
| Subscription 作成 | `POST /_apis/hooks/subscriptions?api-version=7.1` | 本番サブスクリプションの作成 | citeturn9view0 |
| テスト通知 | `POST /_apis/hooks/testnotifications?api-version=7.1` | 設定検証 | citeturn27view2 |
| 配信履歴検索 | `POST /_apis/hooks/notificationsquery?api-version=7.1` | Request/Response を含む履歴検索 | citeturn27view1 |
| 診断設定 | `GET/PUT /_apis/notification/subscriptions/{id}/diagnostics?api-version=7.1` | delivery/evaluation tracing の有効化 | citeturn27view4turn27view5 |

以下は、**Entra トークンを Azure CLI で取得し、Webhook サブスクリプションを作る最小例**です。トークン取得方法と `POST /subscriptions` の body 形式は公式ドキュメントに沿っています。 citeturn22view2turn9view0

```bash
# Azure DevOps 用 Entra トークンの取得
az login
TOKEN=$(az account get-access-token \
  --resource 499b84ac-1321-427f-aa17-267ca6975798 \
  --query accessToken -o tsv)

ORG="your-org"
PROJECT_ID="00000000-0000-0000-0000-000000000000"

curl -sS -X POST \
  "https://dev.azure.com/${ORG}/_apis/hooks/subscriptions?api-version=7.1" \
  -H "Authorization: Bearer ${TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "publisherId": "tfs",
    "eventType": "build.complete",
    "resourceVersion": "1.0-preview.1",
    "consumerId": "webHooks",
    "consumerActionId": "httpRequest",
    "publisherInputs": {
      "projectId": "'"${PROJECT_ID}"'",
      "definitionName": "MyWebSite CI",
      "buildStatus": "Failed"
    },
    "consumerInputs": {
      "url": "https://example.com/azure-devops/hooks/build-complete",
      "basicAuthCredentials": "user:password",
      "resourceDetailsToSend": "minimal",
      "messagesToSend": "text",
      "detailedMessagesToSend": "none"
    }
  }'
```

以下は、**Azure Service Bus Queue** へ送るサンプル body です。認証は SAS 接続文字列でも、Service Connection ベースでも構成できます。Queue/Topic 名は許可があれば自動作成されます。 citeturn17view0

```json
{
  "publisherId": "tfs",
  "eventType": "workitem.updated",
  "resourceVersion": "1.0",
  "consumerId": "azureServiceBus",
  "consumerActionId": "serviceBusQueueSend",
  "publisherInputs": {
    "projectId": "00000000-0000-0000-0000-000000000000",
    "areaPath": "Fabrikam\\Core",
    "workItemType": "Bug"
  },
  "consumerInputs": {
    "connectionString": "Endpoint=sb://example.servicebus.windows.net/;SharedAccessKeyName=send;SharedAccessKey=***",
    "queueName": "ado-workitem-updated",
    "bypassSerializer": "true",
    "resourceDetailsToSend": "minimal",
    "messagesToSend": "text",
    "detailedMessagesToSend": "none"
  }
}
```

テスト通知は GUI の **Test** ボタンでも送れますが、自動化では testnotifications API が便利です。新規作成時や更新直後の smoke test に組み込むと、URL ミスや接続情報ミスを即座に検知できます。 citeturn27view2turn36view0

```bash
curl -sS -X POST \
  "https://dev.azure.com/${ORG}/_apis/hooks/testnotifications?api-version=7.1" \
  -H "Authorization: Bearer ${TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "publisherId": "tfs",
    "eventType": "build.complete",
    "consumerId": "webHooks",
    "consumerActionId": "httpRequest",
    "publisherInputs": {
      "projectId": "'"${PROJECT_ID}"'",
      "buildStatus": "Failed"
    },
    "consumerInputs": {
      "url": "https://example.com/azure-devops/hooks/build-complete"
    }
  }'
```

### 権限委譲のサンプル

ServiceHooks セキュリティ名前空間では、`ViewSubscriptions`、`EditSubscriptions`、`DeleteSubscriptions`、`PublishEvents` が定義されています。Azure CLI で権限を付与する場合、`--allow-bit 1` が View、`2` が Edit です。したがって、**閲覧だけを委譲する運用**と、**作成・更新まで許す運用**を分けられます。 citeturn12view2turn12view3turn12view4

```bash
# ServiceHooks namespace の確認
az devops security permission namespace show \
  --id 00000000-0000-0000-0000-000000000000

# 例: グループへ View Subscriptions を付与
az devops security permission update \
  --namespace-id 00000000-0000-0000-0000-000000000000 \
  --subject <group-or-user-descriptor> \
  --token PublisherSecurity/00000000-0000-0000-0000-000000000000 \
  --allow-bit 1
```

## 制限と注意点

Service Hooks で運用障害になりやすいのは、**ペイロード肥大化、相手先の 4xx/5xx、スロットリング誤処理、権限とスコープの誤解**です。特に継続的失敗で probation に入ると、単に遅延するのではなく**新規イベントを失う**ので、監視を付けない構成は危険です。 citeturn8view0

| 項目 | 公式仕様・挙動 | 実務上の含意 | 根拠 |
|---|---|---|---|
| ペイロードサイズ | ベストプラクティス上限は **2 MB**。大きいほど性能と信頼性が低下。 | `All` を常用せず、Minimal/None を既定化。 | citeturn8view0turn11view0 |
| 一時的失敗 | `408/502/503/504` は一時的失敗。最大 **8 回再試行**、バックオフは 1→2→4→8→16→32→60→60 秒、合計約 183 秒。 | 受信側は短時間の不安定であれば回復可能。即時 ACK + 非同期処理が有利。 | citeturn8view0 |
| 継続的失敗 | それ以外の HTTP エラーは継続的失敗。**Probation** 中は新規イベントが失われ、最大 7 回、最長約 36 時間で再試行。全失敗で `DisabledBySystem`。 | 4xx を放置すると“遅れる”のではなく“落ちる”。 | citeturn8view0turn9view6 |
| ターミナル失敗 | `410 Gone` は terminal failure で即時無効化。 | 廃止 URL / 取り下げ endpoint は recreate 前提。 | citeturn8view0 |
| 無効化状態 | `enabled` / `onProbation` / `disabledByUser` / `disabledBySystem` / `disabledByInactiveIdentity`。 | 作成者の失効や権限喪失でも止まる。 | citeturn9view6turn8view0 |
| Webhook 宛先 | 公開 HTTPS endpoint が前提。localhost と特殊 IP 範囲は不可。VNet 背後なら Azure DevOps IP 許可が必要。 | Private endpoint 直結より、公開受け口 + IP 制御/FW のほうが実装しやすい。 | citeturn11view0 |
| 秘密情報の扱い | `httpHeaders` の値は、サービス フック サブスクリプションへアクセス可能な人なら見える。 | 高機密シークレットを平文ヘッダーへ置かない。 | citeturn17view0 |
| Teams 制約 | Teams と Azure DevOps は同一 Entra tenant の必要。Teams 内 Office 365 Connector は廃止方向。 | 新規設計は Teams app / Workflows を前提にする。 | citeturn20view1turn20view2 |
| プロジェクト/権限 | View/Edit 権限があると、その**プロジェクト内の全サブスクリプションと通知履歴**を見られる。権限のないリソース対象のサブスクリプションはトリガーされない。 | 権限委譲は“作成できる”だけでなく“他人の履歴が見える”ことまで含めて設計する。 | citeturn28view0turn28view4 |
| レート制限 | Service Hooks 専用の明示的な配信レート数値は docs で確認しにくい一方、Azure DevOps 全体には消費制限があり、API クライアントには `Retry-After` や `X-RateLimit-*` が返る。 | 管理 API や callback 取得 API を多用する受信側は、Azure DevOps API のスロットリングを前提に実装する。 | citeturn35view3turn35view4turn35view5 |

## トラブルシューティングとログ取得

GUI では、Service Hooks ページに**過去 7 日間のアクティビティ**が集約表示され、各サブスクリプションの状態が **enabled / disabled / restricted(on probation)** として見えます。さらに **History** から、各イベントの**完全な request / response / event payload** を確認できます。まずはここを見るのが最短です。 citeturn8view0

REST API では、`notificationsquery` が要になります。この API は、通知履歴をクエリし、イベント・コンシューマーサービスへの要求・コンシューマーからの応答に関する詳細を返します。`includeDetails=true` を使えば、概要だけでなく詳細履歴を取れます。加えて、個別通知の `Notification` / `Notification Details` には、`status`、`result`、`errorMessage`、`errorDetail`、`consumerInputs`、`eventType`、`resourceVersion` などが定義されています。 citeturn27view1turn27view3

診断をより詳細に追いたい場合は、Service Hooks の本体 API ではなく、**Notification 診断 API** の `GET/PUT /_apis/notification/subscriptions/{subscriptionId}/diagnostics` を使います。ここでは `deliveryResults`、`deliveryTracing`、`evaluationTracing` を有効化でき、`startDate` / `endDate` / `maxTracedEntries` なども返ります。必要スコープは `vso.notification_write` と `vso.notification_diagnostics` です。 citeturn27view4turn27view5

### 失敗時の診断手順

層を分けて診断すると早いです。  
まず **Test notification** を送り、Azure DevOps 側から相手先までの経路が通るかを見ます。次に GUI/REST の履歴で **HTTP status code** を確認します。`408/502/503/504` なら相手先一時障害、`410` ならエンドポイント廃止、その他の `4xx/5xx` は継続的失敗として扱われます。相手先ログと照合し、URL・認証・フィルタ・証明書・Firewall を順に切り分けます。Probation に入っている場合は、修正後に成功応答が返れば有効状態へ戻ります。 citeturn8view0turn27view2turn27view1

### 配信履歴取得のサンプル

`notificationsquery` は、**特定サブスクリプションの最近 N 件の履歴**を取得したいときに便利です。ドキュメント上、`associatedSubscriptions`、`includeDetails`、`maxCreatedDate`、`maxResults` を request body に指定できます。 citeturn27view0turn27view1

```bash
curl -sS -X POST \
  "https://dev.azure.com/${ORG}/_apis/hooks/notificationsquery?api-version=7.1" \
  -H "Authorization: Bearer ${TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "associatedSubscriptions": [
      { "id": "11111111-2222-3333-4444-555555555555" }
    ],
    "includeDetails": true,
    "maxResults": 20
  }'
```

### 診断トレース有効化のサンプル

配信そのものが怪しい場合は `deliveryTracing`、フィルタ条件にイベントが当たっていない疑いがある場合は `evaluationTracing` を使うと効率的です。これらは恒常運用ではなく、**障害解析時に一時的に ON** にするのが実務向きです。 citeturn27view4turn27view5

```bash
curl -sS -X PUT \
  "https://dev.azure.com/${ORG}/_apis/notification/subscriptions/${SUBSCRIPTION_ID}/diagnostics?api-version=7.1" \
  -H "Authorization: Bearer ${TOKEN}" \
  -H "Content-Type: application/json" \
  -d '{
    "deliveryTracing": { "enabled": true },
    "evaluationTracing": { "enabled": true }
  }'
```

## ベストプラクティスと運用推奨

**第一に、Service Hooks を“処理本体”ではなく“トリガー”として扱う**のが安全です。受信側では、POST を受けたらすぐ 2xx を返し、後段の Queue / Service Bus / durable function / worker に非同期転送する構成が向きます。Azure Service Bus や Azure Storage Queue の consumer が “全イベント” を受けられるのは、この設計と相性が良いからです。人向け通知は Teams/Slack、機械連携や複数下流への分岐は Webhook/Service Bus に寄せると運用が安定します。 citeturn17view0turn36view0

**第二に、冪等性を必ず入れる**べきです。イベント例には `subscriptionId`、`notificationId`、イベント `id` があり、再試行や運用時の重送対策にそのまま使えます。受信側 DB や KV ストアに `subscriptionId + notificationId` をキーとして保存し、既処理なら no-op にするのが単純で強いです。これは一時障害時の自動再試行ポリシーとも整合します。 citeturn15view0turn8view0

**第三に、フィルタはできるだけ Azure DevOps 側で絞る**べきです。Build 完了なら `definitionName` と `buildStatus`、Work item updated なら `areaPath` / `changedFields` / `workItemType` / `tag`、Pipeline run state changed なら `pipelineId` / `runStateId` / `runResultId` など、イベントごとに公式の filter input が定義されています。受信側で捨てるより、**配信前に絞るほうがスパイクとノイズが減る**ため、可用性にも効きます。 citeturn9view1turn14view3turn30view0turn31view0

**第四に、ペイロードは `Minimal` か `None` を既定値として検討**してください。これは単なるサイズ最適化ではなく、**過剰データの外部露出を抑え、必要なときだけ Azure DevOps API へコールバックして正規権限で詳細取得する**ための設計です。とくに個人情報やレビュー情報を含み得る PR / Work Item / Identity 系イベントでは有効です。 citeturn11view0turn8view0

**第五に、Webhook の秘密情報は“見える範囲”を意識して配置**してください。公式 consumer docs では、`httpHeaders` の値はサービス フック サブスクリプションにアクセスできる人なら見えると明記されています。そのため、高機密な長期シークレットをヘッダー直書きするより、**HTTPS + endpoint 側の key rotation + IP 許可 + 低権限 credential** の組み合わせがよいです。なお、Webhook page は Basic 認証に HTTPS を必須としています。 citeturn17view0turn11view0

**第六に、Teams と Slack は“通知先”であって“統合のハブ”ではない**と割り切るのが現実的です。Slack では複数イベントを出したいならイベント種別ごとにサブスクリプションを分けますし、Teams は同一 Entra tenant 制約や Connector 廃止文脈もあります。双方向操作や長寿命ワークフローまでやるなら、Teams/Slack へ直接寄せるよりも、まず Service Bus / Webhook / Function に集約してから各チャネルへ配るほうが保守しやすいです。 citeturn19view4turn20view1turn20view2turn24view1

## 参考資料と優先する情報源

本件は公式ドキュメントの網羅性が高く、**実装仕様・再試行・診断・イベント定義はほぼ Microsoft Learn / REST API reference で裏取り可能**です。実務ではまず以下を一次情報として固定し、足りない場合だけ補助的に marketplace 説明やブログ、サンプル実装を参照するのが安全です。 citeturn18search1turn18search6turn18search0turn10search5

- urlサービス フック概要turn18search1
- urlサービス フック イベント一覧turn18search6
- urlService Hook Consumers 詳細turn18search0
- urlWebhook 設定ガイドturn10search1
- urlTeams 連携ガイドturn18search4
- urlSlack 連携ガイドturn19view0
- urlサービス フック サブスクリプション作成 APIturn10search5
- urlConsumers / Actions REST APIturn18search7
- urlNotifications Query REST APIturn25search3
- urlDiagnostics Update REST APIturn25search7
- url認証ガイダンスturn13search6
- urlAzure CLI で Entra トークンを発行するturn21search0
- urlレートと使用量の制限turn34search4

補助ソースとして有用なのは、**Azure Functions を Webhook 受信先として使う公式サンプル**です。Azure Functions を専用 consumer としてではなく、Webhook 宛先として使う実務設計を確認するのに向いています。 citeturn24view1

- urlAzure Functions を使った PR ステータス連携サンプルturn10search4