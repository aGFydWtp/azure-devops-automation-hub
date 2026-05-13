// PR thread poster — splits preflight (read-only marker scan) from post
// (final write with defense-in-depth re-check) for the pr-review worker.
//
// Requirements covered: 1.4, 3.3, 7.3, 8.5
// Boundary: workers/pr-review/pr-thread-poster (task 3.4)
//
// Spec anchors:
// - requirements.md Req 1.4: 1 起動につき 1 件の PR コメントスレッドのみを
//   POST し、既存コメントの編集 / 削除 / 解決操作を行わない。本モジュールは
//   `postThread` の呼び出し直前に再度マーカーを確認することで、レース条件下
//   でも重複投稿を防ぐ。
// - requirements.md Req 3.3: PR コメントスレッドとして POST し、レスポンス
//   から取得した thread ID を構造化ログ (`pr-thread.post` stage) に記録する。
// - requirements.md Req 7.3: 同一 CORRELATION_ID で再起動された場合、新規
//   コメントが追加投稿されないように防御的に二段構え:
//     (1) Orchestrator は Claude / iterations / changes 取得前に
//         `findExistingThreadForCorrelation` で早期 short-circuit。
//     (2) `post` は内部で再度 marker scan を行い、最後の最後で重複検出すれば
//         `posted: false` を返して `postThread` を呼ばない。
// - requirements.md Req 8.5: 構造化ログには thread ID / scanned-thread 件数 /
//   duplicate-suppressed フラグのみを記録し、生 diff / レビュー本文 / PR body /
//   secret は記録しない。
//
// Design notes:
// - 2 つの public メソッド (`findExistingThreadForCorrelation`, `post`) は
//   module-private な `checkExistingMarker` で同一 preflight ロジックを共有
//   (DRY)。stage 名引数で preflight / post-recheck を区別する。
// - `comments[0].content` のみを検査する。Azure DevOps の thread モデルでは
//   thread を所有するコメントは `comments[0]` (parent コメント) に紐づく。
//   `comments[1+]` の返信に同一 marker が紛れ込んでも、それは別の自動化や
//   ユーザによる引用であって本ワーカーが投稿した親 thread ではない。
// - 依存性は `AzureDevOpsClient` の `listThreads` / `postThread` 2 メソッドと
//   `comment-marker` の `wrapWithMarker` / `extractCorrelationIds` のみ。
//   noise-filter, diff-builder, env-validator など他モジュールには触らない。

import type { AzureDevOpsClient } from './azure-devops-client.js';
import type { CreateThreadRequest, Thread } from './azure-devops-types.js';
import { extractCorrelationIds, wrapWithMarker } from './comment-marker.js';
import type { Logger } from './logger.js';

/** Identifies a single PR across the Azure DevOps coordinate system. Mirrors
 *  `PullRequestKey` from `azure-devops-client.ts` but is re-declared here as
 *  the local public type for poster consumers — keeps the import surface of
 *  downstream code (orchestrator) minimal. */
export type PrKey = {
  organization: string;
  project: string;
  repositoryId: string;
  pullRequestId: number;
};

/** Discriminated-union result of `post()`. `posted: true` means a NEW thread
 *  was created (carries the freshly-assigned `threadId`). `posted: false`
 *  with `reason: 'duplicate-suppressed'` means the defense-in-depth re-check
 *  found a pre-existing marker, so no POST was issued; the resolved
 *  `existingThreadId` is surfaced for log correlation. */
export type PostResult =
  | { posted: true; threadId: number }
  | { posted: false; reason: 'duplicate-suppressed'; existingThreadId: number };

export interface PrThreadPoster {
  /** Read-only scan for a thread whose first comment carries the marker for
   *  the supplied `correlationId`. Returns the `Thread` on hit, `null` on
   *  miss. Used by the orchestrator as an early short-circuit before any
   *  expensive Claude / iteration-changes calls.
   *
   *  Does NOT post anything. Safe to call multiple times. */
  findExistingThreadForCorrelation(args: {
    prKey: PrKey;
    correlationId: string;
  }): Promise<Thread | null>;

  /** Post a new PR review thread containing `reviewText` (with the marker
   *  appended) — UNLESS an internal defense-in-depth re-check discovers that
   *  a thread for the same `correlationId` already exists, in which case the
   *  POST is suppressed and the caller learns the existing thread ID. */
  post(args: { prKey: PrKey; reviewText: string; correlationId: string }): Promise<PostResult>;
}

export interface PrThreadPosterDeps {
  azureClient: AzureDevOpsClient;
  logger: Pick<Logger, 'info' | 'warn' | 'error' | 'stage'>;
}

/** Module-private helper: scan `listThreads(prKey)` for the first thread
 *  whose `comments[0].content` contains the `correlationId` marker.
 *
 *  Shared by both public methods so the preflight rule lives in exactly one
 *  place (DRY). The `label` argument feeds into the `logger.stage` name so
 *  callers can distinguish the early preflight from the post-time recheck in
 *  dashboards / CloudWatch queries.
 *
 *  Only `comments[0]` is inspected — markers on `comments[1+]` are deliberately
 *  ignored (replies are not thread owners; treating reply-level markers as a
 *  hit would over-suppress real review threads).
 *
 *  Logging contract (Req 8.5):
 *  - On both hit and miss, emits a single `logger.stage(label, durationMs, {
 *      threadsScanned, markerDetectedThreadId })` record.
 *  - `markerDetectedThreadId` is the matched thread's ID on hit, or `null` on
 *    miss. Never includes the comment content / body. */
async function checkExistingMarker(
  azureClient: AzureDevOpsClient,
  prKey: PrKey,
  correlationId: string,
  logger: Pick<Logger, 'stage'>,
  label: string,
): Promise<Thread | null> {
  const startedAt = Date.now();
  const threads = await azureClient.listThreads(prKey);
  for (const thread of threads) {
    // Skip threads with no comments — defensive: Azure should never return
    // an empty comments array for a real thread, but the schema permits it.
    if (thread.comments.length === 0) continue;
    const firstComment = thread.comments[0];
    if (!firstComment) continue; // narrowing under noUncheckedIndexedAccess
    const ids = extractCorrelationIds(firstComment.content);
    if (ids.includes(correlationId)) {
      logger.stage(label, Date.now() - startedAt, {
        threadsScanned: threads.length,
        markerDetectedThreadId: thread.id,
      });
      return thread;
    }
  }
  logger.stage(label, Date.now() - startedAt, {
    threadsScanned: threads.length,
    markerDetectedThreadId: null,
  });
  return null;
}

/** Factory — produces a `PrThreadPoster` bound to a specific Azure client +
 *  logger. The factory pattern (over a class) keeps the returned object a
 *  plain literal so it composes naturally with the orchestrator's pure-
 *  dispatcher style. */
export function createPrThreadPoster(deps: PrThreadPosterDeps): PrThreadPoster {
  const { azureClient, logger } = deps;

  return {
    async findExistingThreadForCorrelation({ prKey, correlationId }) {
      return checkExistingMarker(azureClient, prKey, correlationId, logger, 'pr-thread.preflight');
    },

    async post({ prKey, reviewText, correlationId }) {
      // (1) Defense-in-depth re-check. Even if the orchestrator's early
      //     preflight returned null, another instance of the worker (or a
      //     manual replay) could have raced in between then and now. We
      //     re-scan immediately before issuing the POST.
      const existing = await checkExistingMarker(
        azureClient,
        prKey,
        correlationId,
        logger,
        'pr-thread.post-recheck',
      );
      if (existing !== null) {
        // Surface the suppression as a structured info log so dashboards can
        // count races without parsing message strings. NOTE: we deliberately
        // do NOT include `reviewText` or `content` in the fields — Req 8.5
        // bans logging review body / raw diff.
        logger.info('Duplicate marker detected — skipping post', {
          correlationId,
          existingThreadId: existing.id,
          duplicateSuppressed: true,
        });
        return { posted: false, reason: 'duplicate-suppressed', existingThreadId: existing.id };
      }

      // (2) Build the POST body. Marker is appended to the review text so
      //     the next run's preflight (or post-recheck) can identify the
      //     thread as ours.
      const contentWithMarker = wrapWithMarker(reviewText, correlationId);
      const body: CreateThreadRequest = {
        comments: [
          {
            parentCommentId: 0, // thread-opening comment
            content: contentWithMarker,
            commentType: 1, // 1 = Text (Azure DevOps `CommentType.text`)
          },
        ],
        status: 1, // 1 = Active (Azure DevOps `CommentThreadStatus.active`)
      };

      const startedAt = Date.now();
      const thread = await azureClient.postThread(prKey, body);
      logger.stage('pr-thread.post', Date.now() - startedAt, { threadId: thread.id });
      return { posted: true, threadId: thread.id };
    },
  };
}
