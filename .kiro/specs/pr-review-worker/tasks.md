# Implementation Plan

本 plan は `.kiro/specs/pr-review-worker/design.md` で確定した境界に沿って、Phase 1 縦スライス(Azure DevOps PR レビュー自動コメント worker)+ basaba 側 hand-off(`codebuild-failure-notifier` Lambda の汎用化)の実装作業を Foundation → Core → Integration の順に分解する。各 sub-task は 1-3 時間で完了する独立した実行単位として記述し、観測可能な完了条件と `requirements.md` の数値 ID マッピングを必ず含める。`(P)` マーカーは同じ major task 内の先行サブタスクと並列実行可能なものに付ける。

**hand-off スコープ**: 本 spec は `lambda/codebuild-failure-notifier/` + `infra/cdk/src/lib/queue-stack.ts` への Notifier construct 追加を実装するが、所有・拡張責務は `event-router-platform`(basaba)maintainer に属する。Phase 2 以降の worker 追加時は基盤側で `project-name` 配列拡張 + `derivePublisherSource` マッピング更新を行う。

---

- [ ] 1. Foundation — workspace, packages, and shared CDK helpers
- [x] 1.1 Bootstrap workers/pr-review and lambda/codebuild-failure-notifier pnpm workspace packages
  - `pnpm-workspace.yaml` の `packages` 配列に `workers/pr-review` と `lambda/codebuild-failure-notifier` を追加
  - `workers/pr-review/package.json` を作成: `name: @event-router/pr-review-worker`、`type: module`、`main: ./dist/index.js`、`scripts.build: tsc -b`、`scripts.test: vitest run`、`scripts.check: biome check .`、`scripts.typecheck: tsc --noEmit -p .`、依存に `@aws-sdk/client-ssm`、`@anthropic-ai/sdk@^0.95.x`、`diff@^7.x`、`zod@^4.4.x`、devDependencies に `vitest@^3.0.x`、`aws-sdk-client-mock@^4.x`、`@types/diff`、`@types/node@^24`
  - `workers/pr-review/tsconfig.json` を作成: `extends: ../../tsconfig.base.json`、`outDir: dist`、`composite: true`、`include: ["src/**/*.ts"]`
  - `lambda/codebuild-failure-notifier/package.json` を作成: `name: @event-router/codebuild-failure-notifier`、`type: module`、`main: ./dist/handler.js`、`scripts.build: tsc -b`、依存に `@aws-sdk/client-codebuild`、`@aws-sdk/client-sns`、`zod`、devDependencies に `vitest`、`aws-sdk-client-mock`、`@types/aws-lambda`
  - `lambda/codebuild-failure-notifier/tsconfig.json` を作成(同一パターン)
  - 観測可能: `pnpm install` がエラーなく完了し、`pnpm -r --filter @event-router/pr-review-worker --filter @event-router/codebuild-failure-notifier build` が空 src でもパッケージ認識する。`pnpm -r ls --depth 0` で両パッケージが workspace 一覧に出る
  - _Requirements: 6.3, 9.3, 9.5_

- [x] 1.2 (P) Add SSM path helpers for PR review worker secrets in shared/ssm-paths.ts
  - `infra/cdk/src/lib/shared/ssm-paths.ts` の `SsmPaths` 名前空間に純関数ヘルパ `prReviewPatPath(env: string): string`(戻り値 `/event-router/${env}/workers/pr-review/azure-devops-pat`)、`prReviewAnthropicKeyPath(env: string): string`(戻り値 `/event-router/${env}/workers/pr-review/anthropic-api-key`)、`prReviewGithubSourceTokenPath(env: string): string`(戻り値 `/event-router/${env}/github/source-credential-token`)を追加
  - 既存の `failureTopicArn(env)`(`/event-router/${env}/notifications/failure-topic-arn`)は他の消費者向けに維持
  - 既存の `ssm-paths.test.ts` または相当の vitest スイートに、3 新規ヘルパが期待 path を返すアサーションを追加
  - 観測可能: `pnpm --filter @event-router/cdk test -- --run ssm-paths` で新規 3 関数のテストが green、`tsc --noEmit` で型エラーなし
  - _Requirements: 5.1, 5.2_
  - _Boundary: SsmPaths_

- [ ] 2. Worker pure modules — types, validators, utilities
- [x] 2.1 (P) env-validator: parse CodeBuild env into ValidatedWorkerInput
  - `workers/pr-review/src/env-validator.ts` に `parseWorkerEnv(env: NodeJS.ProcessEnv): ValidatedWorkerInput` を実装。zod schema で `EVENT_TYPE`(literal union `'git.pullrequest.created' | 'git.pullrequest.updated'`)、`AZURE_ORG`、`AZURE_PROJECT`、`CORRELATION_ID`、`REPOSITORY_ID`、`PR_ID`(string → positive integer に coerce)、`SOURCE_COMMIT`、`CODEBUILD_START_TIME`(string → positive integer Unix ms epoch に coerce)を必須として parse、`MERGE_COMMIT` は optional
  - 欠落 / 空文字 / 不正値時に `EnvValidationError` を throw し、`missingFields` と `invalidFields` フィールドで欠落・不正の詳細を保持
  - 入力 `env` オブジェクトを変更しない(immutability 保証)
  - `env-validator.test.ts` で(a) 全フィールド揃った happy path、(b) 各必須フィールド欠落で対応する `missingFields` が立つ、(c) `PR_ID` 非数値 / 負数で `invalidFields`、(d) `CODEBUILD_START_TIME` 非数値で `invalidFields`、(e) `MERGE_COMMIT` 未設定で `mergeCommit: undefined`、(f) `EVENT_TYPE` schema 外文字列で `invalidFields`、を網羅
  - 観測可能: `pnpm --filter @event-router/pr-review-worker test -- --run env-validator` が全テスト green、`parseWorkerEnv` export が公開
  - _Requirements: 1.5, 2.1, 2.2, 2.3_
  - _Boundary: EnvValidator_

- [x] 2.2 (P) logger: JSON-line structured logger with redaction
  - `workers/pr-review/src/logger.ts` に `createLogger({ correlationId, traceId?, baseFields? })` を実装。`info` / `warn` / `error` / `stage(name, durationMs, extra?)` の 4 メソッドを公開
  - 出力は `process.stdout.write(JSON.stringify(payload) + '\n')`(`console.*` は使わない)で 1 ログ 1 行、`{ level, message, correlationId, timestamp, ...fields }` 構造
  - `redactKeys` allowlist(`['azure_devops_pat', 'anthropic_api_key', 'authorization', 'pat', 'apiKey']`)に該当するフィールド値は `***REDACTED***` に置換
  - `logger.test.ts` で(a) JSON 1 行出力、(b) 全行に `correlationId` 含む、(c) redact キー置換、(d) `stage(name, durationMs)` 出力に `stage` + `durationMs` フィールド、(e) `timestamp` が ISO 8601
  - 観測可能: `vitest --run logger` 全テスト green、`process.stdout.write` がスパイされて JSON.parse 可能な 1 行が確認される
  - _Requirements: 1.6, 5.3, 8.1, 8.2, 8.3, 8.4, 8.5_
  - _Boundary: Logger_

- [x] 2.3 (P) deadline guard: AbortSignal + checkpoints with absolute epoch deadline
  - `workers/pr-review/src/deadline.ts` に `createDeadlineGuard({ deadlineEpochMs })` を実装。`AbortController` を内部で生成し `signal` を公開、`deadlineEpochMs - Date.now()` の `setTimeout` で abort 発火
  - `remainingMs(): number` は `Math.max(0, deadlineEpochMs - Date.now())` を返す
  - `checkpoint(stage: string, minRequiredMs?: number)` で残予算 < `minRequiredMs` なら `DeadlineExceededError` を即 throw(`stage`、`remainingMs` フィールド付き)
  - constructor で `deadlineEpochMs <= Date.now()` なら即 throw
  - `deadline.test.ts` で(a) 100ms setTimeout 経過で `signal.aborted === true`、(b) `checkpoint('test', 1000)` が remainingMs 不足で throw、(c) checkpoint 引数省略時は throw しない、(d) `remainingMs` 単調減少、(e) past epoch constructor で throw、を fake timer で網羅
  - 観測可能: `vitest --run deadline` 全テスト green
  - _Requirements: 1.5_
  - _Boundary: DeadlineGuard_

- [x] 2.4 (P) noise-filter: IterationChange path filter with file cap
  - `workers/pr-review/src/noise-filter.ts` に `filterIterationChanges(changes: IterationChange[], opts?: { fileCap?: number }): IterationChangeFiltered` を実装(default `fileCap = 40`)
  - 除外パターン(ハードコード): `**/*.lock`、`**/pnpm-lock.yaml`、`**/package-lock.json`、`**/yarn.lock`、`**/*.min.*`、`**/node_modules/**`、`**/dist/**`、`**/build/**`、`**/*.snap`、`**/__snapshots__/**`、`**/*.png`、`**/*.jpg`、`**/*.jpeg`、`**/*.gif`、`**/*.pdf`、`**/*.svg`、`**/*.zip`
  - 戻り値 `{ kept, dropped: { path, reason: 'noise' | 'binary' | 'over-file-cap' }[] }`。noise / binary 候補は path 段階(`change.item.path` のみ)で除外、`getItem` 呼出前で完結
  - ファイル数 cap 超過時は変更タイプ順で先頭 N 件を keep、残りを `over-file-cap` で drop
  - `noise-filter.test.ts` で(a) lockfile / snap / image / minified が dropped、(b) 通常 ts / md ソースは kept、(c) `fileCap: 5` の入力 8 件で `kept.length === 5`、(d) `gitObjectType !== 'blob'` を binary 扱い
  - 観測可能: `vitest --run noise-filter` 全テスト green、純関数として side effect free
  - _Requirements: 4.2_
  - _Boundary: NoiseFilter_

- [x] 2.5 (P) truncation: per-file line cap + global byte cap + API page limit flag with TruncationReport
  - `workers/pr-review/src/truncation.ts` に `applyTruncation({ diffs, noiseFilterDropped, changesResult })` を実装。500 行超の `unifiedDiff` は冒頭 250 + `[... truncated N lines ...]` + 末尾 250 行、256 KB 超では `unifiedDiff` の大きい順に `[file truncated for global cap]` placeholder で置換
  - 戻り値 `{ diffs, report: TruncationReport }`。`TruncationReport` は `truncatedFiles`、`globallyDroppedFiles`、`noiseFilteredPaths`、`overFileCapPaths`、**`apiPageLimitReached`**、**`pagesFetched`**、**`totalEntriesFetched`**、`totalBytes` を統合保持
  - **`apiPageLimitReached` は `changesResult.apiPageLimitReached` を直接転記**(Azure getIterationChanges が `MAX_CHANGES_PAGES = 3` で loop 打切られた場合に true)。これにより上位の PromptBuilder / Logger / PR コメント本文に「API page 上限で changes を取り切れていない」事実が伝播する(Codex 11 巡目 Critical Issue 2 / Req 4.2 縮約事実明示)
  - 入力 `FileDiff[]` を変更しない(immutability)
  - `truncation.test.ts` で(a) 1000 行 diff が 501 行 + 縮約 marker、(b) 256 KB 超で globallyDroppedFiles、(c) `truncatedFiles[i].originalLines === 1000 && keptLines === 500`、(d) NoiseFilter dropped を `noiseFilteredPaths` に転記、(e) binary ファイルは行数カウント対象外、(f) `changesResult.apiPageLimitReached: true` が `report.apiPageLimitReached: true` として伝播、(g) `pagesFetched` / `totalEntriesFetched` も伝播
  - 観測可能: `vitest --run truncation` 全テスト green
  - _Requirements: 4.2, 9.4_
  - _Boundary: Truncation_

- [x] 2.6 (P) prompt-builder: system + user message assembly with cache_control and API page limit notice
  - `workers/pr-review/src/prompt-builder.ts` に `buildPrompt({ pr, diffs, truncationReport })` を実装。System に レビュアー役割 + 4 観点指示(変更概要要約 / 潜在問題 / テスト評価 / 既存パターン整合性)+ Markdown 出力指示 + `cache_control: { type: 'ephemeral' }` を末尾付与
  - User に PR title / description / branches / 変更ファイル一覧 / `FileDiff.unifiedDiff` / `TruncationReport` 縮約サマリ
  - **`truncationReport.apiPageLimitReached === true` の場合は User message 冒頭に明示文を必ず含める**: 例 `> [WARNING] Azure DevOps API の changes pagination 上限({pagesFetched} pages、約 {totalEntriesFetched} entries)に到達したため、PR の実 changes 件数より少ない可能性があります。本レビューはこの subset に対する一次レビューです。` この明示文は Claude プロンプトと最終的に PR コメント本文の双方に Claude 経由で残るよう設計(Codex 11 巡目 Critical Issue 2 / Req 4.2 縮約事実明示)
  - シークレット値(PAT / API key)が引数経路に到達しない型構造を保証
  - `prompt-builder.test.ts` で(a) System に 4 観点キーワード含む、(b) `cache_control.type === 'ephemeral'`、(c) User に PR title + branch + truncation summary、(d) 縮約報告(per-file truncated / global dropped)ある時に User に `[truncated files: N]` 相当の明示文(Req 9.4)、(e) `truncationReport.apiPageLimitReached: true` 入力で User message 冒頭に `[WARNING] Azure DevOps API` を含む明示文が含まれる、(f) `apiPageLimitReached: false` の場合は WARNING 文が含まれない
  - 観測可能: `vitest --run prompt-builder` 全テスト green
  - _Requirements: 1.3, 4.1, 4.2, 9.4_
  - _Boundary: PromptBuilder_

- [x] 2.7 (P) comment-marker: emit and detect CORRELATION_ID HTML comment marker
  - `workers/pr-review/src/comment-marker.ts` に `MARKER_PREFIX = '<!-- pr-review-worker:correlation-id='` const、`wrapWithMarker(body, correlationId): string`、`extractCorrelationIds(content): string[]` を実装
  - `comment-marker.test.ts` で(a) `wrapWithMarker` 出力が marker 末尾、(b) `extractCorrelationIds` 複数 marker 抽出、(c) marker 無し本文で空配列、(d) 不正形式 marker を抽出しない
  - 観測可能: `vitest --run comment-marker` 全テスト green
  - _Requirements: 1.4, 7.3_
  - _Boundary: CommentMarker_

- [x] 2.8 (P) azure-devops-types: zod schemas for Azure DevOps REST responses
  - `workers/pr-review/src/azure-devops-types.ts` に zod schema を定義: `GitCommitRef`(`{ commitId: string; url?: string }`、Azure REST 7.1 仕様型)、`PullRequestSummary`、`Iteration`(id / `sourceRefCommit: GitCommitRef` / `targetRefCommit: GitCommitRef` / `commonRefCommit?: GitCommitRef` / createdDate / hasMoreCommits?)、`IterationChangeListResponse`(`{ changeEntries: IterationChange[], nextSkip?: number, nextTop?: number }` — Azure pagination 用フィールド含む)、`IterationChange`(changeType / item.path / item.gitObjectType / originalPath?)、`ItemContent`、`Thread`、`Comment`、`CreateThreadRequest`
  - 各 schema に対応する TypeScript 型を `z.infer` で export、rename 制約(`changeType === 'rename'` 時 `originalPath` 必須)を schema レベルで実装
  - **`Iteration.sourceRefCommit` / `targetRefCommit` は文字列ではなく `GitCommitRef` オブジェクト**(Azure REST 7.1 仕様 `learn.microsoft.com/.../pull-request-iterations/list`)。これにより orchestrator は `iteration.sourceRefCommit.commitId === SOURCE_COMMIT` で照合する(Codex 11 巡目 Critical Issue 1)
  - `azure-devops-types.test.ts` で各 schema の valid / invalid サンプルを網羅: (a) rename 時 `originalPath` 欠落で parse 失敗、(b) `Iteration.sourceRefCommit` に bare string が来たら parse 失敗(`{ commitId }` オブジェクト必須)、(c) `Iteration.sourceRefCommit.commitId` 欠落で parse 失敗、(d) `IterationChangeListResponse` の `nextSkip` / `nextTop` が optional として受け入れられる
  - 観測可能: `vitest --run azure-devops-types` 全テスト green、`GitCommitRef` および `IterationChangeListResponse` 型が export
  - _Requirements: 3.1, 3.2_
  - _Boundary: AzureDevOpsTypes_

- [x] 2.9 diff-builder: build rename-aware unified diffs from IterationChange + base/target items
  - `workers/pr-review/src/diff-builder.ts` に `buildFileDiffs({ changes, resolveBase, resolveTarget })` を実装。`resolveBase` / `resolveTarget` は `(change: IterationChange) => Promise<ItemContent | null>` 型、rename 時は `change.originalPath`(base 側)と `change.path`(target 側)に分岐
  - `diff` パッケージの `createPatch(filename, oldContent, newContent)` で unified diff 組立、戻り値 `FileDiff[]` に `path` / `originalPath?` / `changeType` / `unifiedDiff` / `binary` を格納
  - バイナリ判定で `binary: true` + 空 `unifiedDiff` placeholder
  - 戻り値順序は入力 `changes` 配列順序を保持
  - `diff-builder.test.ts` で(a) `add` / `edit` / `delete` / `rename` / `binary` の 5 ケース、(b) rename ケースで `resolveBase(change)` が `originalPath` 経由、(c) `null` 戻り値で空文字列 fallback、(d) `originalPath` は rename 時のみ設定、(e) 空 diff の空 unifiedDiff
  - 観測可能: `vitest --run diff-builder` 全テスト green、resolve 関数を vi.fn でモックして引数アサーション可能
  - _Requirements: 3.2_
  - _Boundary: DiffBuilder_

- [ ] 3. Worker adapter modules — external system clients
- [x] 3.1 (P) secret-loader: SSM SecureString load with KMS decrypt
  - `workers/pr-review/src/secret-loader.ts` に `createSecretLoader({ ssmClient, patParameterName, anthropicKeyParameterName, signal, logger })` を実装。`GetParameterCommand` を `WithDecryption: true` で 2 回呼び `Secrets { azureDevOpsPat, anthropicApiKey }` を返す
  - 値を `process.env` に書き戻さない、戻り値オブジェクトは `Object.freeze`
  - 空文字 / 空白のみで `SecretNotConfiguredError` throw、`AccessDenied` / `ParameterNotFound` は再 throw、logger には parameter 名のみ記録
  - `secret-loader.test.ts` で `aws-sdk-client-mock` を用いて(a) `WithDecryption: true` 引数で 2 回呼出、(b) `Parameter.Value` が `Secrets` に伝わる、(c) `AccessDenied` で error 再 throw、(d) 空値で `SecretNotConfiguredError`、(e) ログに値が含まれない、(f) `process.env` 非変更、(g) ダミー値で動作(Req 9.5)
  - 観測可能: `vitest --run secret-loader` 全テスト green
  - _Requirements: 4.6, 5.1, 5.2, 5.3, 5.6, 9.5_
  - _Boundary: SecretLoader_

- [x] 3.2 (P) azure-devops-client: fetch wrapper with retry, abort signal, zod parse, pagination loop
  - `workers/pr-review/src/azure-devops-client.ts` に `AzureDevOpsClient` interface を実装。Node 24 ネイティブ `fetch` で 6 メソッド `getPullRequest` / `listIterations` / `getIterationChanges` / `getItem` / `listThreads` / `postThread` を提供。Basic 認証ヘッダ、`api-version=7.1` 固定
  - `fetchWithRetry` ヘルパに集約: 401/403 即 throw、その他 4xx 即 throw、429 は `Retry-After` 尊重 + 最大 3 回、5xx / network failure 指数バックオフ(初期 500ms、最大 4 秒)+ 最大 4 回
  - **`getIterationChanges` は内部で pagination loop**: 初回は `$top=2000&$skip=0` で取得、レスポンスの `nextSkip` が undefined になるか `MAX_CHANGES_PAGES = 3`(定数として client module 内で固定)に到達するまで `$skip` を進めて繰り返し呼び出し。各 page を結合した `IterationChangesResult { changeEntries, pagesFetched, apiPageLimitReached, totalEntriesFetched }` を返す。MAX 到達時は `apiPageLimitReached: true`(Codex 11 巡目 Critical Issue 2、Azure REST 7.1 仕様 `learn.microsoft.com/.../pull-request-iteration-changes/get`)
  - **`listIterations` のレスポンス schema は `Iteration.sourceRefCommit: GitCommitRef`(`{ commitId: string; url?: string }`)** で parse(Azure REST 7.1 仕様、bare string ではない、Codex 11 巡目 Critical Issue 1)
  - `signal: AbortSignal` を fetch options に伝播、zod parse で型サニタイズ、`getItem` 404 のみ `null` 返却、状態変更系 API は interface 表面に実装しない
  - `azure-devops-client.test.ts` で `undici.MockAgent` を用いて: (a) 各エンドポイントの正常レスポンス parse、(b) 401/403 即 throw、(c) 404 (getItem) `null` 返却、(d) 5xx exp backoff + 4 回上限、(e) 429 `Retry-After` 尊重、(f) `signal.aborted` で fetch abort、(g) zod parse 失敗で throw、(h) **`listIterations` レスポンスで `sourceRefCommit` が bare string の場合に parse 失敗(`{ commitId }` オブジェクト必須)**、(i) **`getIterationChanges` が 3 page の MockAgent シナリオ(1st: nextSkip=2000、2nd: nextSkip=4000、3rd: nextSkip=6000)で `MAX_CHANGES_PAGES = 3` で打切られ `apiPageLimitReached: true` + `pagesFetched: 3` + `totalEntriesFetched: 6000`**、(j) 2 page で nextSkip が undefined になるシナリオで loop 終了 + `apiPageLimitReached: false`、(k) HTTP status と retries が logger.stage に記録、(l) 状態変更系 API がコンパイル時に interface に無い
  - 観測可能: `vitest --run azure-devops-client` 全テスト green、pagination loop の MockAgent intercept 回数が page 数と一致
  - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 4.2, 7.5, 8.4_
  - _Boundary: AzureDevOpsClient_

- [x] 3.3 (P) claude-reviewer: Anthropic SDK wrapper with retry / timeout / usage
  - `workers/pr-review/src/claude-reviewer.ts` に `createClaudeReviewer({ apiKey, logger })` を実装。`Anthropic` クライアントを constructor の `apiKey` 引数で初期化(`process.env.ANTHROPIC_API_KEY` 経路は使わない)、`maxRetries: 2`、`timeout: 150_000`
  - `review({ system, messages, signal })` で `messages.create({ model: 'claude-sonnet-4-6', system, messages, signal, max_tokens })` を呼び、戻り値 `{ text, usage, model }` を返す
  - 408/409/429/5xx は SDK 自動再試行、401/403/400 は SDK 即 throw → `ClaudePermanentError` に wrap、timeout / abort は `ClaudeTransientError` に wrap
  - logger.stage で HTTP status / retries / usage を記録
  - `claude-reviewer.test.ts` で `undici.MockAgent` を用いて(a) `messages.create` 引数に `system.cache_control` 含む、(b) `maxRetries: 2`、`timeout: 150_000` が SDK 構築時に伝わる、(c) 429 → 200 で 1 回再試行成功、(d) 401 で `ClaudePermanentError`、(e) abort で `ClaudeTransientError`、(f) `usage` 戻り値伝播、(g) ダミー key で動作(Req 9.5)
  - 観測可能: `vitest --run claude-reviewer` 全テスト green
  - _Requirements: 1.5, 4.1, 4.3, 4.4, 4.5, 7.5, 8.4, 9.5_
  - _Boundary: ClaudeReviewer_

- [x] 3.4 pr-thread-poster: split findExistingThreadForCorrelation (preflight) and post (final + defensive recheck)
  - `workers/pr-review/src/pr-thread-poster.ts` に `createPrThreadPoster({ azureClient, logger })` を実装。**2 つの public メソッドを公開**(Codex 11 巡目 Critical Issue 3):
    - `findExistingThreadForCorrelation({ prKey, correlationId }): Promise<Thread | null>` — `azureClient.listThreads(prKey)` を呼び各 thread の `comments[0].content` を `extractCorrelationIds` で検査、marker 検出時に該当 `Thread` を返却、未検出で `null`。Claude / iterations / changes 取得前の早期 preflight で Orchestrator が利用
    - `post({ prKey, reviewText, correlationId }): Promise<PostResult>` — 内部で **再度 `findExistingThreadForCorrelation` ロジックを呼んで defense-in-depth** で重複確認、検出時 `{ posted: false, reason: 'duplicate-suppressed', existingThreadId }`、未検出時 `wrapWithMarker(reviewText, correlationId)` 後 `azureClient.postThread(prKey, { comments: [{ parentCommentId: 0, content, commentType: 1 }], status: 1 })` を呼び `{ posted: true, threadId }` を返す
  - module-private な `checkExistingMarker(azureClient, prKey, correlationId)` ヘルパに preflight ロジックを集約し両 public メソッドから共有(DRY)
  - logger に thread 件数 / marker 検出 thread ID / duplicate-suppressed フラグを記録(本文 / 生 diff は記録しない、Req 8.5)
  - `pr-thread-poster.test.ts` で(a) `findExistingThreadForCorrelation` marker 検出で `Thread` 返却、(b) marker 無しで `null`、(c) `post` 内部 preflight 検出で `posted: false`、(d) `post` 内部 preflight 未検出で `postThread` 呼出 + POST body shape 正確(`parentCommentId: 0`、`commentType: 1`、`status: 1`、`content` 末尾に marker)、(e) `post` の `listThreads` / `postThread` 失敗が上位 throw、(f) `findExistingThreadForCorrelation` と `post` 内部 preflight が **異なるタイミングで** 別 thread を返す race scenario(早期 preflight は null、post 直前で marker が立つ → `posted: false`)、(g) preflight は `comments[0].content` のみ検査(`comments[1+]` 無視)、(h) logger.stage に thread ID + 件数記録
  - 観測可能: `vitest --run pr-thread-poster` 全テスト green、2 public メソッドが両方 export
  - _Requirements: 1.4, 3.3, 7.3, 8.5_

- [ ] 4. Orchestrator and integration tests
- [x] 4.1 index.ts orchestrator wiring with iteration-match logic
  - `workers/pr-review/src/index.ts` を実装。トップレベルで `try { await main() } catch { logger.error; process.exit(1) }` + 正常時 `process.exit(0)`
  - フロー: (1) `parseWorkerEnv(process.env)`、(2) `createLogger`、(3) `invocation_start` ログ(Req 8.2)、(4) `deadlineEpochMs = codebuildStartTimeMs + 300_000` + `createDeadlineGuard`、(5) `checkpoint('worker-start', 60_000)`、(6) `createSecretLoader.load()`、(7) AzureDevOpsClient を PAT で初期化、(8) **`prThreadPoster.findExistingThreadForCorrelation({ prKey, correlationId })` で preflight**(返り値 non-null なら `duplicate_suppressed` ログ → exit 0、Claude 呼出前に早期抑止)、(9) `getPullRequest`、(10) `listIterations` → **`find(it => it.sourceRefCommit.commitId === input.sourceCommit)`**(`GitCommitRef.commitId` で照合、Azure REST 7.1 型準拠)、一致無しで `AzureClientError(category: 'iteration-not-found')` + `stage: 'azure-api'` / `subStage: 'iteration-not-found'`、(11) `getIterationChanges` を pagination loop で呼び出し全 page 取得(下記参照)、(12) `filterIterationChanges`、(13) `getItem` × 2 で `buildFileDiffs`(base は `iteration.targetRefCommit.commitId`、target は `iteration.sourceRefCommit.commitId` を使用)、(14) `applyTruncation`、(15) `buildPrompt`、(16) `claudeReviewer.review({ signal })`、(17) `prThreadPoster.post({ prKey, reviewText, correlationId })`(内部で defense-in-depth として再度 preflight)、(18) `success` ログに `threadId` + usage
  - 各 stage で `logger.stage(name, durationMs, { status })` を呼ぶ(Req 8.3)、dedup ストア / 独自 idempotency を持たない(Req 2.4 / 2.5)
  - `index.iteration-match.test.ts` で orchestrator-unit テスト: (a) `sourceRefCommit.commitId === SOURCE_COMMIT` 一致 iteration が DiffBuilder 引数に伝わる、(b) 一致無しで `iteration-not-found` ログ + 非ゼロ終了、(c) 複数 iteration 中で正しい 1 件選択、(d) iteration の bare-string `sourceRefCommit` が来た場合は schema parse 段階で throw(`azure-devops-client.ts` の zod parse で reject)
  - `index.preflight.test.ts` で preflight-unit テスト: (a) `findExistingThreadForCorrelation` 非 null で Claude / iteration / changes 呼出が **発生しない** で exit 0、(b) null 戻り値で通常パスが進行、(c) preflight 自体の 5xx 上限到達で `stage: 'azure-api'` / `subStage: 'preflight'` で非ゼロ終了
  - 観測可能: `vitest --run index.iteration-match` 全テスト green、`tsc -b` で `dist/index.js` 生成、`node dist/index.js` を仮想 env で起動可能
  - _Requirements: 1.1, 1.2, 1.5, 1.6, 2.4, 2.5, 3.2, 7.1, 8.2, 8.3, 8.6_

- [x] 4.2 Orchestrator integration tests for happy path and per-stage failures
  - `index.integration.test.ts`: 全モジュール vi.fn インジェクションで正常パスの Promise resolve + ログ順序 `invocation_start → stage(env-validator) → stage(secret-load) → stage(preflight) → stage(pr-meta) → stage(iterations) → stage(changes) → stage(items) → stage(diff-build) → stage(claude) → stage(post) → success`(preflight は `prThreadPoster.findExistingThreadForCorrelation` 呼出を指す)
  - `index.failure-paths.integration.test.ts`: 各 stage 別失敗注入で `stage` フィールドが期待値: (a) env-validator → `input-validation`、(b) secret-load → `input-validation`、(c) preflight `findExistingThreadForCorrelation` 401 → `azure-api` / `subStage: 'preflight'`、(d) iteration-not-found → `azure-api` / `subStage: 'iteration-not-found'`、(e) Claude 401 → `claude-api`、(f) thread POST 5xx 上限 → `comment-post`、(g) deadline 超過 → `deadline-exceeded`、(h) **早期 preflight marker 検知**(`findExistingThreadForCorrelation` 戻り値 non-null)→ `duplicate-suppressed exit 0`、**かつ `claudeReviewer.review` / `azureClient.getPullRequest` / `getIterationChanges` のいずれも呼ばれない(vi.fn の `toHaveBeenCalledTimes(0)` 検証)**、(i) **post 直前 preflight race**(早期 preflight null → Claude 成功 → post 内部 preflight が non-null)→ `post` が `{ posted: false, reason: 'duplicate-suppressed', existingThreadId }` を返却 + `success_duplicate` ログ + exit 0
  - 観測可能: `vitest --run index.integration` 両ファイルが green、各 failure path で構造化ログ `stage` が一致、preflight 早期抑止時の Claude 呼出ゼロが mock からアサーション可能
  - _Requirements: 1.1, 1.2, 1.4, 7.1, 7.2, 7.3, 7.5, 9.1_

- [ ] 5. Codebuild Failure Notifier Lambda (basaba hand-off)
  - Lambda は **`event-router-platform`(basaba)所有** の汎用 enricher。本 spec で初版実装するが、Phase 2 以降の worker 追加対応は基盤側 maintainer 責務。
- [x] 5.1 enrich.ts pure function with derivePublisherSource mapping
  - `lambda/codebuild-failure-notifier/src/enrich.ts` に純関数 2 つを実装:
    - `enrichBuildEnvVars(envVars, projectName): EnrichedFields` — env vars 配列から `CORRELATION_ID` / `EVENT_TYPE` / `AZURE_ORG` / `AZURE_PROJECT` / `REPOSITORY_ID` / `PR_ID` / `SOURCE_COMMIT` を抽出、欠落フィールドは `'unknown'` fallback、戻り値に `enrichmentMode: 'full' | 'fallback'` 含む
    - `derivePublisherSource(projectName): string` — `pr-review-runner-*` → `'pr-review-worker'`、その他 → `'codebuild-failure-notifier (unknown-worker)'`(Phase 2 で新 worker が追加されたとき basaba maintainer がここに 1 行 mapping 追加)
  - 入力 envVars 配列を変更しない、両関数とも純粋(side effect free)
  - `enrich.test.ts` で(a) `enrichBuildEnvVars`: 全フィールド揃った envVars で `enrichmentMode === 'full'`、(b) `CORRELATION_ID` 欠落で `'unknown'` + `'fallback'`、(c) 重複 envVar 名で先頭値採用、(d) 空配列で全フィールド `'unknown'`、(e) `derivePublisherSource('pr-review-runner-dev')` → `'pr-review-worker'`、(f) `derivePublisherSource('unknown-runner-dev')` → `'codebuild-failure-notifier (unknown-worker)'`、(g) `derivePublisherSource('pr-review-runner-prod')` も同じ `'pr-review-worker'`(env suffix 非依存)
  - 観測可能: `vitest --run enrich` 全テスト green、両関数が export
  - _Requirements: 7.2, 8.2_

- [x] 5.2 handler.ts: EventBridge event → BatchGetBuilds → enrich → SNS publish
  - `lambda/codebuild-failure-notifier/src/handler.ts` に Lambda handler を実装。EventBridge event の `detail.build-id` を取り `BatchGetBuildsCommand` で build を取得、`build.environment.environmentVariables` を `enrichBuildEnvVars` に渡す
  - `derivePublisherSource(build.projectName)` で `source` ラベルを動的組立
  - 取得失敗 / build not found で `source: '<derived> (enrichment-fallback)'` + `correlationId: 'unknown'` で best-effort publish(致命扱いしない)
  - SNS publish payload: `{ source, env, correlationId, eventType, organization, project, repositoryId, pullRequestId, sourceCommit, projectName, buildId, buildStatus, buildArn, currentPhase, startTime, endTime, cloudWatchLogsUrl }`、TopicArn は `process.env.FAILURE_TOPIC_ARN`
  - `cloudWatchLogsUrl` は build.logs.deepLink を採用(無ければ build group/stream から組立)
  - SNS Publish 失敗で Lambda exception → EventBridge retry
  - `handler.test.ts` で `aws-sdk-client-mock` を用いて(a) EventBridge event 受領で `BatchGetBuildsCommand` が build-id で呼出、(b) `source: 'pr-review-worker'` + `correlationId: 'test-001'` で SNS Publish、(c) `BatchGetBuilds` 空配列 / not found で `source: 'pr-review-worker (enrichment-fallback)'` + `correlationId: 'unknown'`、(d) SNS Publish 失敗で Lambda exception throw
  - 観測可能: `vitest --run handler` 全テスト green、SNS PublishCommand の Message JSON が `correlationId` + `source` を含むことが mock からアサーション可能
  - _Requirements: 7.2, 8.1, 8.2_

- [x] 6. Write buildspecs/pr-review.yml with cache.paths for warm install/build
  - Repository ルートに `buildspecs/pr-review.yml` を作成(`version: 0.2`、`phases` + `cache` セクション)
  - `install` phase: `runtime-versions.nodejs: 24`、commands に install 開始 JSON echo → `corepack enable` → `corepack prepare pnpm@<pinned> --activate` → `export PNPM_STORE_PATH="/root/.local/share/pnpm/store"` → `pnpm config set store-dir "$PNPM_STORE_PATH"` → `pnpm install --frozen-lockfile --filter @event-router/pr-review-worker...` → install 終了 JSON echo
  - `build` phase: commands に build 開始 JSON echo → `pnpm --filter @event-router/pr-review-worker... build`(tsc -b incremental)→ build 終了 JSON echo → worker 起動 JSON echo → `node workers/pr-review/dist/index.js`
  - **`cache.paths` セクション(Codex 12 巡目 Critical Issue 1)**:
    - `/root/.local/share/pnpm/store/**/*`(pnpm content-addressed store、install 高速化の主要源)
    - `node_modules/**/*` + `workers/pr-review/node_modules/**/*`(pnpm hoisted node_modules)
    - `workers/pr-review/dist/**/*` + `workers/pr-review/*.tsbuildinfo` + `workers/pr-review/tsconfig.tsbuildinfo`(tsc incremental)
    - `shared/dist/**/*` + `shared/*.tsbuildinfo` + `shared/tsconfig.tsbuildinfo`(shared package が type-only import される場合の incremental cache)
  - `env.parameter-store` / `env.secrets-manager` / `artifacts` セクション無し
  - 観測可能: `yamllint buildspecs/pr-review.yml` が pass、`cache.paths` セクション全パスが正しく列挙される、worker code / dependency が `cache.paths` を経由して warm install で 30 秒以内に install + build を完了できる構造
  - _Requirements: 1.5, 6.2, 6.3, 8.1_

- [ ] 7. PrReviewWorkerStack CDK (worker-side only, no notifier wiring)
- [ ] 7.1 CodeBuild Project + minimal IAM role + worker stack KMS CMK + inline buildspec + local cache
  - `infra/cdk/src/lib/pr-review-worker-stack.ts` に `PrReviewWorkerStack extends Stack` を新規作成。constructor props は env 関連のみ(`failureTopic` 等の cross-stack reference は **不要** — 通知配線は basaba 側に hand-off)
  - KMS CMK を新規作成(`alias/event-router-{env}-pr-review-worker`、自動 rotation 推奨)
  - **buildspec を CDK synth 時に inline 埋込**(Codex 12 巡目 Critical Issue 2): `import { readFileSync } from 'node:fs'` + `import { parse as parseYaml } from 'yaml'` で `buildspecs/pr-review.yml` を read し、`codebuild.BuildSpec.fromObjectToYaml(parseYaml(readFileSync(buildspecPath, 'utf-8')))` で CFN テンプレートに inline 文字列として埋め込む。`fromSourceFilename` は **採用しない**(main HEAD のファイル変更が CDK deploy なしで実行経路に入るのを構造的に防ぐため)
  - **CodeBuild local cache の Project レベル設定**(Codex 12 巡目 Critical Issue 1): `cache: codebuild.Cache.local(codebuild.LocalCacheMode.CUSTOM, codebuild.LocalCacheMode.SOURCE)` を Project props に追加。`LocalCacheMode.CUSTOM` で buildspec の `cache.paths` を honor、`LocalCacheMode.SOURCE` で git の partial clone cache を有効化
  - CodeBuild Project `pr-review-runner-{env}` を作成: source は `codebuild.Source.gitHub({ owner: 'aGFydWtp', repo: 'azure-devops-automation-hub', branchOrRef: 'main', cloneDepth: 1, reportBuildStatus: false })`、compute `BUILD_GENERAL1_SMALL`、image `aws/codebuild/standard:8.0`、environment type `LINUX_CONTAINER`、`timeout: Duration.minutes(6)`(graceful cleanup 1 分余裕)
  - IAM role: (a) `ssm:GetParameter` on PAT + Anthropic key の 2 ARN、(b) KMS CMK の `kms:Decrypt`、(c) CloudWatch Logs `Create*` / `Put*`。Boards / 他 worker SSM / Router / Dispatcher / DLQ / DDB ARN は未付与
  - SSM SecureString パラメータ本体は CDK で作成しない(`fromSecureStringParameterAttributes()` のパス参照 + IAM grant のみ)
  - **本 stack に EventBridge ルール / Notifier Lambda / SNS publish 配線を持たない**(basaba 側 queue-stack に hand-off)
  - 観測可能: `pnpm --filter @event-router/cdk synth` がゼロ警告、CFN に `pr-review-runner-{env}` Project(`Source.BuildSpec` が inline YAML 文字列として埋込済 + `Cache.Modes: [LOCAL_CUSTOM_CACHE, LOCAL_SOURCE_CACHE]` + `Cache.Type: LOCAL`)+ KMS Alias + IAM Policy のみ。Lambda / EventBridge / SNS 関連 4 リソースは本 stack に **含まれない** ことを確認
  - _Requirements: 1.5, 2.6, 5.1, 5.2, 5.4, 6.1, 6.2, 6.4, 6.6, 7.4_

- [ ] 7.2 CDK synth test for pr-review-worker-stack (inline buildspec + local cache assertions)
  - `infra/cdk/src/lib/pr-review-worker-stack.test.ts` を作成。`Template.fromStack(stack)` で assertion 群: (a) CodeBuild Project `pr-review-runner-dev` 存在、(b) IAM Policy の `ssm:GetParameter` resource ARN が 2 件(PAT + Anthropic key)のみ、(c) IAM Policy の `kms:Decrypt` resource が 1 KMS CMK のみ、(d) IAM Policy に Boards 編集 / DDB / Router / Dispatcher ARN を含まない、(e) **EventBridge Rule リソースが本 stack に存在しないこと**、(f) **NodejsFunction リソースが本 stack に存在しないこと**、(g) **`AWS::SNS::TopicPolicy` リソースが本 stack に存在しないこと**、(h) `Duration.minutes(6)` の Project timeout、(i) KMS CMK alias `alias/event-router-dev-pr-review-worker`、(j) **`Project.Source.BuildSpec` が inline YAML 文字列として埋込まれている**(`buildspecs/pr-review.yml` の `phases.install.commands` に含まれる `corepack enable` などのキーワードが文字列として CFN に存在し、`Type: NO_SOURCE` ではなく source filename 参照でもないことを確認)、(k) **`Project.Cache.Type === 'LOCAL'` + `Project.Cache.Modes` に `LOCAL_CUSTOM_CACHE` と `LOCAL_SOURCE_CACHE` の両方が含まれる**(Codex 12 巡目 Critical Issue 1 の cache 設定が CFN に反映されている確認)、(l) SSM SecureString パラメータ本体 CFN リソース不存在
  - **inline buildspec 内容の synth-time read assertion**: テスト内で `readFileSync('buildspecs/pr-review.yml', 'utf-8')` の内容が CFN テンプレートに含まれる文字列に subset として現れることを確認(buildspec の `cache.paths` が CFN inline buildspec の中に正しく転記されている)
  - 観測可能: `pnpm --filter @event-router/cdk test -- --run pr-review-worker-stack` が green、stack independence(cross-stack ref 不在)+ inline buildspec + cache configuration が assertion で保証される
  - _Requirements: 1.5, 5.4, 6.1, 6.2, 6.4, 7.4_

- [ ] 8. Basaba hand-off: add CodebuildFailureNotifier to queue-stack.ts
  - Phase 1 hand-off として `event-router-platform` 配下の `queue-stack.ts` に Notifier 配線を追加する。Lambda code(Task 5)が完成してから配線する。
- [ ] 8.1 Add CodebuildFailureNotifier NodejsFunction + EventBridge rule + IAM grant to queue-stack.ts
  - `infra/cdk/src/lib/queue-stack.ts` に以下を追加:
    - `CodebuildFailureNotifier` NodejsFunction: entry `lambda/codebuild-failure-notifier/src/handler.ts`、runtime `NODEJS_22_X`、architecture `ARM_64`、`timeout: Duration.seconds(10)`、`memorySize: 128`、`environment: { FAILURE_TOPIC_ARN: this.failureTopic.topicArn }`
    - EventBridge ルール `CodebuildFailureRule`: `eventPattern: { source: ['aws.codebuild'], detailType: ['CodeBuild Build State Change'], detail: { 'project-name': ['pr-review-runner-{env}'], 'build-status': ['FAILED','STOPPED','TIMED_OUT'] } }`、target `new targets.LambdaFunction(notifierFunction)`
    - Notifier Lambda の execution role に: (a) `codebuild:BatchGetBuilds` on `pr-review-runner-{env}` Project ARN、(b) `this.failureTopic.grantPublish(notifierFunction)` 呼出(同 stack 内 ref、cross-stack 不要)
  - **`project-name` 配列の保守 comment** を queue-stack.ts 内に記載: 「Phase 2 以降の worker 追加時はここに `'<worker-name>-runner-{env}'` を追加。`lambda/codebuild-failure-notifier/src/enrich.ts` の `derivePublisherSource` も合わせて更新」
  - 観測可能: `cdk synth` 出力 CFN に NodejsFunction + EventBridge Rule + `AWS::SNS::TopicPolicy`(Lambda role への `sns:Publish` 許可)+ `AWS::Lambda::Permission`(events からの InvokeFunction)の 4 リソースが queue-stack に追加される
  - _Requirements: 7.2_
  - _Boundary: QueueStack (basaba hand-off)_

- [ ] 8.2 CDK synth test for queue-stack additions
  - `infra/cdk/src/lib/queue-stack.test.ts`(または相当)に Notifier 関連 assertion を追加: (a) `CodebuildFailureNotifier` NodejsFunction 存在 + `FAILURE_TOPIC_ARN` env var に Topic ARN ref、(b) EventBridge Rule の `eventPattern.source: ['aws.codebuild']`、`detailType: ['CodeBuild Build State Change']`、`detail.project-name: ['pr-review-runner-dev']`、`detail.build-status: ['FAILED','STOPPED','TIMED_OUT']`、(c) Rule target が Lambda、(d) Lambda execution role に `codebuild:BatchGetBuilds` on `pr-review-runner-dev` Project ARN(hard-coded ARN 文字列、`Fn::ImportValue` ではない)、(e) `AWS::SNS::TopicPolicy` が Lambda role principal への `sns:Publish` を許可、(f) `AWS::Lambda::Permission` が `events.amazonaws.com` + `aws:SourceArn = rule.ruleArn` を含む、(g) 既存 DLQ Notifier 関連リソースが影響を受けない(snapshot 既存項目維持)、(h) **Lambda IAM の Project ARN 参照は QueueStack 単体 synth では完結する**(cross-stack `Fn::ImportValue` を作らない)ことを assertion(これにより stack 間自動依存推論が走らず `bin/app.ts` の明示 `addDependency` が deploy 順序の唯一の保証になる前提を文書化)
  - 観測可能: `pnpm --filter @event-router/cdk test -- --run queue-stack` が green、Notifier 追加分の全 4 リソース(Lambda + Rule + TopicPolicy + Permission)が assertion 済
  - _Requirements: 7.2_
  - _Boundary: QueueStack (basaba hand-off)_

- [ ] 9. Integration — bin/app.ts wiring, route-registry restoration, PHASE 7.7 guard removal
- [ ] 9.1 Instantiate PrReviewWorkerStack per env in bin/app.ts with explicit queue.addDependency wiring
  - `infra/cdk/src/bin/app.ts` に `new PrReviewWorkerStack(app, 'event-router-{env}-prReviewWorker', { env: stackEnv, environmentSlug: env, ...envProps })` を dev / staging / prod の 3 環境で生成。命名規約は既存 stack(`event-router-{env}-storage` 等)に合わせる
  - **failureTopic prop は渡さない**(worker stack は通知配線を持たないため不要)
  - **`queue.addDependency(prReviewWorker)` を必須で呼ぶ**(各 env ペアで `queue.addDependency(prReviewWorkerDev)` 等を `bin/app.ts:169-170` の `queue.addDependency(storage)` / `queue.addDependency(archive)` パターンと同列に追加)。理由: QueueStack の RouteValidator Custom Resource(`queue-stack.ts:581`)が deploy 時に `BatchGetProjects` で `pr-review-runner-{env}` の物理実在を検証する + Task 8.1 で追加した CodebuildFailureNotifier の IAM が同 Project ARN を hard-coded で参照する。`addDependency` 不在では cdk deploy が同時走行で RouteValidator 失敗 → QueueStack update を破壊する(Codex 10 巡目 Critical Issue 1)
  - PrReviewWorkerStack の instantiation は QueueStack より前(コード上の position も `queue` 変数定義より前)に置き、`addDependency` 呼び出し位置と読み順で deploy 順序を視覚的に確認できるようにする
  - `bin/app.test.ts` 相当に dependency assertion を追加: `queue.dependencies` 配列が `prReviewWorker` を含むこと、各 env で同様
  - 観測可能: `cdk synth --context env=dev --all` で `event-router-dev-prReviewWorker` が出力され、`cdk synth --tree` または `cdk deploy --no-execute` の plan で **prReviewWorker → queue** の順で deploy graph が並ぶ。`cdk diff` で新規 stack 検出、QueueStack 既存リソースに不要な差分が出ない
  - _Requirements: 6.4, 6.5_

- [ ] 9.2 (P) Uncomment dev pr-review entry in route-registry.ts and update gate tests
  - `infra/cdk/src/lib/route-registry.ts:68-75` 付近のコメントアウトを解除し dev エントリ `Object.freeze({ logicalRouteId: 'pr-review', projectName: 'pr-review-runner-dev' })` を有効化
  - `route-registry.test.ts` の dev assertion を `[{ logicalRouteId: 'pr-review', projectName: 'pr-review-runner-dev' }]` 1 件に戻す
  - `route-registry-drift.test.ts` の dev drift gate が `pr-review-runner-dev` を要求するように更新
  - 観測可能: `pnpm --filter @event-router/cdk test -- --run route-registry route-registry-drift` が green、`cdk synth` で SSM `/event-router/dev/routing/pr-review/project-name` に `pr-review-runner-dev` が含まれる
  - _Requirements: 6.5_
  - _Boundary: RouteRegistry_

- [ ] 9.3 (P) Remove [PHASE 7.7 TEMP] empty-array guard in queue-stack.ts
  - `infra/cdk/src/lib/queue-stack.ts` の `[PHASE 7.7 TEMP]` 空配列ガード(StartBuild policy resource を dev で空にする bypass)を削除し、通常パスで `pr-review-runner-dev` Project ARN が StartBuild allow resource に含まれるようにする
  - 関連テストに「dev 環境で Dispatcher IAM Policy が `pr-review-runner-dev` Project ARN を含む」assertion を追加 / 復元
  - 観測可能: `pnpm --filter @event-router/cdk test -- --run queue-stack` が green、`cdk synth` で Dispatcher Lambda role に `codebuild:StartBuild` resource として `pr-review-runner-dev` ARN が含まれる
  - _Requirements: 6.5_
  - _Boundary: QueueStack (Dispatcher policy section)_

- [ ] 10. Author operational runbook for pr-review-worker
  - `docs/pr-review-runbook.md` を新規作成し、以下の 6 セクションを含める: (1) SSM SecureString seeding 手順 — `aws ssm put-parameter --name /event-router/{env}/workers/pr-review/azure-devops-pat --type SecureString --key-id alias/event-router-{env}-pr-review-worker --value <PAT>` および Anthropic key、Azure DevOps PAT スコープ最小化(Code: Read + Pull Request Threads: Read & Write、Req 5.5)
  - (2) GitHub source credential 1 回限り設定手順 — SSM `/event-router/{env}/github/source-credential-token` 投入 + `aws codebuild import-source-credentials --token <PAT> --server-type GITHUB --auth-type PERSONAL_ACCESS_TOKEN`(region scope)
  - (3) dev 固定 PR 手動ドライラン手順 — `aws codebuild start-build --project-name pr-review-runner-dev --environment-variables-override ...` の全環境変数を列挙、期待される PR コメント本文の検証ポイント(4 観点 + marker 末尾)
  - (4) 失敗時観測手順 — CloudWatch Logs Insights クエリ例、basaba 側 `CodebuildFailureNotifier` 経由の SNS FailureTopic サブスクリプション設定確認、Notifier Lambda の `correlationId` enrich を確認する end-to-end 手順(test-dryrun event で SNS message に `source: 'pr-review-worker'` + `correlationId: 'test-dryrun-001'` + PR メタが含まれることを確認)
  - (5) **Re-deploy boundary(Req 6.4 整合の運用ガイド、Codex 12 巡目 Critical Issue 2)**: (a) **main HEAD 追従経路で反映可能な変更** — `workers/pr-review/src/**` の worker code、`workers/pr-review/package.json` / `pnpm-lock.yaml` の依存。これらは main マージで CodeBuild 次回起動から反映、CDK deploy 不要(branch protection + CI ゲート Req 9.3 で品質担保)。(b) **本 worker stack の CDK 再デプロイが必要な変更** — `buildspecs/pr-review.yml` の内容、`infra/cdk/src/lib/pr-review-worker-stack.ts` の Project config / IAM / KMS、`cache.paths` の構成、CodeBuild image / runtime バージョン / compute type。これらは `cdk deploy PrReviewWorkerStack-{env}` を経由しないと CodeBuild 実行経路に入らない構造になっている(buildspec は CDK synth 時 inline 埋込のため)。具体的に CDK redeploy が必要なケースの例(buildspec phase 追加、新規 cache.path 追加、IAM 拡張)を 3 ケース以上列挙
  - (6) **deadline / timing 観測手順(cold/warm cache、Codex 12 巡目 Critical Issue 1)**: `install_complete` / `build_complete` / `worker_start` / `azure_fetch_complete` / `claude_complete` / `comment_post_complete` の各ログ行と `CODEBUILD_START_TIME` 起点経過 ms の CloudWatch Logs Insights 集計クエリ。**cold cache(deploy 直後の 1 回目)と warm cache(2 回目以降)を別 query で計測する手順** — warm cache で install ≤ 15 秒 + tsc -b ≤ 5 秒 を確認、cold cache で worker-start checkpoint trip + `stage: 'deadline-exceeded'` で fail-fast されることを確認、`aws codebuild batch-get-builds` で `cache.modes` 設定が `LOCAL_CUSTOM_CACHE` を含むことを確認
  - 観測可能: `docs/pr-review-runbook.md` が repo に存在し 6 セクション全てを含む、各セクションが具体的 CLI コマンドと SSM パス / Project 名を含む、re-deploy boundary セクションが 2 反映経路を明示
  - _Requirements: 1.5, 5.5, 6.4, 9.2_

## Implementation Notes

- **Task 2 RED/READY_FOR_REVIEW evidence**:
  - STATUS: READY_FOR_REVIEW
  - TASK: `pr-review-worker` task 2 (`2.1`-`2.9`)
  - BASELINE: `34a9844 feat(pr-review-worker): task 1.2 SSM path helpers for PR review secrets`
  - RED_PHASE_OUTPUT:
    - Command: `git ls-tree -r --name-only 34a9844 workers/pr-review/src`
    - Output:
      ```text
      workers/pr-review/src/index.ts
      ```
    - Command: `git cat-file -e 34a9844:workers/pr-review/src/env-validator.ts`
    - Output:
      ```text
      fatal: path 'workers/pr-review/src/env-validator.ts' exists on disk, but not in '34a9844'
      ```
    - Baseline file evidence: `34a9844` の `workers/pr-review/src/` は `index.ts` のみで、task 2 の対象 test/source files は未実装。よって task 2 の acceptance tests は実装前 baseline では対象モジュール未存在により成立しない。
  - GREEN_PHASE_OUTPUT:
    - Command: `pnpm --filter @event-router/pr-review-worker test`
    - Result: PASS, 17 test files / 276 tests
    - Command: `pnpm --filter @event-router/pr-review-worker typecheck`
    - Result: PASS
    - Command: `pnpm --filter @event-router/pr-review-worker check`
    - Result: PASS
  - Review remediation: `5981a6f fix(pr-review-worker): align task 2 review contracts` で `ValidatedWorkerInput.pullRequestId` / `invalidFields[].name`、binary blob 判定、NoiseFilter の変更タイプ順 cap を design/task contract に追随。
  - Review remediation 2: `gitObjectType` 欠落時も `gitObjectType !== 'blob'` 契約どおり binary 扱いに統一し、`noise-filter.test.ts` / `diff-builder.test.ts` に missing `gitObjectType` ケースを追加。

- **Task 3 RED/READY_FOR_REVIEW evidence**:
  - STATUS: READY_FOR_REVIEW
  - TASK: `pr-review-worker` task 3 (`3.1`-`3.4`)
  - BASELINE: `3a23287 feat(pr-review-worker): task 2.9 diff-builder with rename-aware createPatch`
  - RED_PHASE_OUTPUT:
    - Command: `git ls-tree -r --name-only 3a23287 workers/pr-review/src`
    - Output excerpt:
      ```text
      workers/pr-review/src/azure-devops-types.test.ts
      workers/pr-review/src/azure-devops-types.ts
      workers/pr-review/src/comment-marker.test.ts
      workers/pr-review/src/comment-marker.ts
      workers/pr-review/src/deadline.test.ts
      workers/pr-review/src/deadline.ts
      workers/pr-review/src/diff-builder.test.ts
      workers/pr-review/src/diff-builder.ts
      workers/pr-review/src/env-validator.test.ts
      workers/pr-review/src/env-validator.ts
      workers/pr-review/src/index.ts
      workers/pr-review/src/logger.test.ts
      workers/pr-review/src/logger.ts
      workers/pr-review/src/noise-filter.test.ts
      workers/pr-review/src/noise-filter.ts
      workers/pr-review/src/prompt-builder.test.ts
      workers/pr-review/src/prompt-builder.ts
      workers/pr-review/src/truncation.test.ts
      workers/pr-review/src/truncation.ts
      ```
    - Command: `git cat-file -e 3a23287:workers/pr-review/src/secret-loader.ts`
    - Output:
      ```text
      fatal: path 'workers/pr-review/src/secret-loader.ts' exists on disk, but not in '3a23287'
      ```
    - Command: `git cat-file -e 3a23287:workers/pr-review/src/azure-devops-client.ts`
    - Output:
      ```text
      fatal: path 'workers/pr-review/src/azure-devops-client.ts' exists on disk, but not in '3a23287'
      ```
    - Command: `git cat-file -e 3a23287:workers/pr-review/src/claude-reviewer.ts`
    - Output:
      ```text
      fatal: path 'workers/pr-review/src/claude-reviewer.ts' exists on disk, but not in '3a23287'
      ```
    - Command: `git cat-file -e 3a23287:workers/pr-review/src/pr-thread-poster.ts`
    - Output:
      ```text
      fatal: path 'workers/pr-review/src/pr-thread-poster.ts' exists on disk, but not in '3a23287'
      ```
    - Baseline file evidence: `3a23287` では task 3 adapter modules(`secret-loader` / `azure-devops-client` / `claude-reviewer` / `pr-thread-poster`)と対応 test files が未実装。よって task 3 の acceptance tests は実装前 baseline では対象モジュール未存在により成立しない。
  - GREEN_PHASE_OUTPUT:
    - Command: `pnpm --filter @event-router/pr-review-worker exec vitest run src/secret-loader.test.ts src/azure-devops-client.test.ts src/claude-reviewer.test.ts src/pr-thread-poster.test.ts`
    - Result: PASS, 4 test files / 70 tests
    - Command: `pnpm --filter @event-router/pr-review-worker typecheck`
    - Result: PASS
    - Command: `pnpm --filter @event-router/pr-review-worker check`
    - Result: PASS

- **Task 4 RED/READY_FOR_REVIEW evidence**:
  - STATUS: READY_FOR_REVIEW
  - TASK: `pr-review-worker` task 4 (`4.1`-`4.2`)
  - BASELINE_TASK_4_1: `33b8497 feat(pr-review-worker): task 3.4 pr-thread-poster with preflight + defense-in-depth`
  - BASELINE_TASK_4_2: `c8d0982 feat(pr-review-worker): task 4.1 orchestrator wiring with stage tracking`
  - RED_PHASE_OUTPUT:
    - Command: `git cat-file -e 33b8497:workers/pr-review/src/index.iteration-match.test.ts`
    - Output:
      ```text
      fatal: path 'workers/pr-review/src/index.iteration-match.test.ts' exists on disk, but not in '33b8497'
      ```
    - Command: `git cat-file -e 33b8497:workers/pr-review/src/index.preflight.test.ts`
    - Output:
      ```text
      fatal: path 'workers/pr-review/src/index.preflight.test.ts' exists on disk, but not in '33b8497'
      ```
    - Command: `git cat-file -e c8d0982:workers/pr-review/src/index.integration.test.ts`
    - Output:
      ```text
      fatal: path 'workers/pr-review/src/index.integration.test.ts' exists on disk, but not in 'c8d0982'
      ```
    - Command: `git cat-file -e c8d0982:workers/pr-review/src/index.failure-paths.integration.test.ts`
    - Output:
      ```text
      fatal: path 'workers/pr-review/src/index.failure-paths.integration.test.ts' exists on disk, but not in 'c8d0982'
      ```
    - Baseline file evidence: task 4.1 baseline では `index.iteration-match.test.ts` / `index.preflight.test.ts` が未実装、task 4.2 baseline では `index.integration.test.ts` / `index.failure-paths.integration.test.ts` が未実装。よって task 4 の acceptance tests は実装前 baseline では対象テスト未存在により成立しない。
  - GREEN_PHASE_OUTPUT:
    - Command: `pnpm --filter @event-router/pr-review-worker test -- --run index.iteration-match index.preflight index.integration index.failure-paths`
    - Result: PASS, 17 test files / 278 tests
    - Command: `pnpm --filter @event-router/pr-review-worker typecheck`
    - Result: PASS
    - Command: `pnpm --filter @event-router/pr-review-worker check`
    - Result: PASS
  - Review remediation: `index.ts` に orchestrator-owned stage contract(`env-validator` / `secret-load` / `preflight` / `pr-meta` / `iterations` / `changes` / `items` / `diff-build` / `claude` / `post`)を追加し、`index.integration.test.ts` を Task 4.2 の期待順序に戻した。これにより mock Claude reviewer 経路でも `stage: 'claude'` の欠落を検出できる。
