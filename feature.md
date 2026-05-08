# Azure DevOps のイベントをトリガーに CodeBuild を起動する汎用基盤案
イメージはこうです。

```text
Azure DevOps Service Hooks
  ├─ PR 作成/更新
  ├─ Work Item 作成/更新
  ├─ Build 完了
  └─ Release など
        ↓
API Gateway
        ↓
Router Lambda
        ↓
SQS / EventBridge
        ↓
CodeBuild
  ├─ pr-review.buildspec.yml
  ├─ workitem-created.buildspec.yml
  ├─ ticket-triage.buildspec.yml
  └─ docs-generation.buildspec.yml
```

Azure DevOps の Service Hooks は、Azure DevOps プロジェクト内のイベント発生時に外部サービスへ通知する仕組みです。PR 系イベントだけでなく、Work Item created などのイベントも用意されています。([Microsoft Learn][1])

## 作り方は大きく3パターンあります

### 1. イベント種別ごとに CodeBuild Project を分ける

一番わかりやすく、本番運用しやすいです。

```text
git.pullrequest.created
  → claude-pr-review-codebuild

workitem.created
  → workitem-triage-codebuild

workitem.updated
  → workitem-update-analysis-codebuild
```

メリットは、IAM ロール、タイムアウト、Compute、環境変数、Secrets を処理ごとに分離できることです。

たとえば PR レビューには Azure Repos read/comment 権限が必要ですが、Work Item 作成時の処理には Boards API の権限が必要になるかもしれません。処理単位で CodeBuild Project を分けると、権限分離がきれいです。

### 2. 1つの CodeBuild Project で `buildspecOverride` を切り替える

これも可能です。CodeBuild の `StartBuild` は、ビルド開始時に一部設定をその実行だけ上書きできます。AWS 公式にも、`buildspecOverride` で buildspec を実行ごとに上書きできると説明されています。([AWS Documentation][2])

たとえば Lambda からこう起動します。

```ts
await codebuild.startBuild({
  projectName: "azure-devops-automation-runner",
  buildspecOverride: "s3://my-buildspecs/pr-review.buildspec.yml",
  environmentVariablesOverride: [
    { name: "EVENT_TYPE", value: "git.pullrequest.created", type: "PLAINTEXT" },
    { name: "PR_ID", value: "123", type: "PLAINTEXT" },
    { name: "REPOSITORY_ID", value: "xxx", type: "PLAINTEXT" },
    { name: "SOURCE_COMMIT", value: "abc123", type: "PLAINTEXT" },
  ],
});
```

`buildspecOverride` は、inline buildspec、ソース内の別 buildspec パス、または同一リージョンの S3 パスを指定できます。([AWS Documentation][3])

ただし、これは便利な反面、**buildspec を動的に自由指定させない**方がよいです。Webhook payload の値をそのまま `buildspecOverride` に使うのは危険です。

必ず Lambda 側で allowlist にします。

```ts
const routes = {
  "git.pullrequest.created": {
    projectName: "azure-devops-automation-runner",
    buildspec: "s3://my-buildspecs/pr-review.yml",
  },
  "git.pullrequest.updated": {
    projectName: "azure-devops-automation-runner",
    buildspec: "s3://my-buildspecs/pr-review.yml",
  },
  "workitem.created": {
    projectName: "azure-devops-automation-runner",
    buildspec: "s3://my-buildspecs/workitem-created.yml",
  },
} as const;
```

### 3. 1つの buildspec で `ACTION` によって処理を分岐する

一番シンプルですが、処理が増えると肥大化します。

```yaml
version: 0.2

phases:
  build:
    commands:
      - |
        case "$ACTION" in
          "pr-review")
            node scripts/pr-review.js
            ;;
          "workitem-created")
            node scripts/workitem-created.js
            ;;
          *)
            echo "Unknown ACTION: $ACTION"
            exit 1
            ;;
        esac
```

PoC にはよいですが、汎用基盤にするなら 1 の方がよいです。

## 汎用基盤として入れておきたいもの

最低限このあたりは最初から入れるのがおすすめです。

```text
1. Webhook認証
2. イベント種別 allowlist
3. 重複排除
4. SQSによる非同期化
5. DLQ
6. CodeBuildの同時実行制御
7. 処理結果の記録
8. Bot起因イベントの除外
9. buildspecのallowlist化
10. 失敗時の通知
```

特に重複排除は重要です。

```text
dedupeKey =
  organization + project + eventType + resourceId + revision/commit
```

PR なら、

```text
repoId + prId + sourceCommit
```

Work Item なら、

```text
workItemId + rev
```

のようなキーで DynamoDB に記録するとよいです。

## ディレクトリ構成イメージ

AWS 側のリポジトリはこんな感じにすると管理しやすいです。

```text
azure-devops-automation/
  infra/
    cdk/
      lib/
        webhook-stack.ts
        codebuild-stack.ts

  lambda/
    router/
      src/
        handler.ts
        normalize-azure-event.ts
        route-table.ts
        start-codebuild.ts

  buildspecs/
    pr-review.yml
    workitem-created.yml
    workitem-updated.yml
    ticket-triage.yml

  workers/
    pr-review/
      src/
        index.ts
        clone-repo.ts
        run-claude-review.ts
        post-pr-comment.ts

    workitem-created/
      src/
        index.ts
        analyze-workitem.ts
        add-workitem-comment.ts
```

## 最初の現実的なスコープ

いきなり汎用化しすぎるより、まずはこの3つくらいがよさそうです。

```text
Phase 1:
- git.pullrequest.created / updated
- PRレビュー
- PR全体コメント投稿

Phase 2:
- workitem.created
- Work Item の内容を分析して不足項目をコメント
- 例: 受け入れ条件、再現手順、担当領域、優先度の不足チェック

Phase 3:
- workitem.updated
- 特定ステータス変更時にチェック
- 例: Ready for Dev になったら要件不足を検査
```

## 結論

可能です。
設計としては、**Service Hook を受ける Lambda をイベントルーターにして、イベント種別ごとに CodeBuild Project または buildspec を切り替える**形がよいです。

最初は安全性と見通し重視で、

```text
PR系イベント → pr-review用 CodeBuild Project
WorkItem系イベント → workitem用 CodeBuild Project
```

のように **CodeBuild Project を分ける**のがおすすめです。

その後、処理が増えてきたら、共通 Runner + `buildspecOverride` に寄せるか、逆に権限分離のために Project を増やすかを選ぶのがよいと思います。

[1]: https://learn.microsoft.com/en-us/azure/devops/service-hooks/overview?view=azure-devops&utm_source=chatgpt.com "Integrate with Service Hooks - Azure DevOps"
[2]: https://docs.aws.amazon.com/codebuild/latest/APIReference/API_StartBuild.html?utm_source=chatgpt.com "StartBuild - AWS CodeBuild"
[3]: https://docs.aws.amazon.com/codebuild/latest/userguide/run-build-cli.html?utm_source=chatgpt.com "Run a build (AWS CLI) - AWS CodeBuild"
