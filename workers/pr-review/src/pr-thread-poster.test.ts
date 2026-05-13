// Unit tests for `pr-thread-poster.ts` — split preflight / post with
// defense-in-depth re-check for the pr-review worker.
//
// Requirements covered: 1.4, 3.3, 7.3, 8.5
// Boundary: workers/pr-review/pr-thread-poster (task 3.4)
//
// Spec anchors:
// - requirements.md Req 1.4: 1 起動につき 1 件の PR コメントスレッドのみを
//   POST し、既存コメントの編集 / 削除 / 解決操作を行わない。
// - requirements.md Req 3.3: PR コメントスレッドとして POST し、レスポンス
//   から取得した thread ID を構造化ログに記録する。
// - requirements.md Req 7.3: 同一 CORRELATION_ID で再起動された場合、新規
//   コメントが追加投稿されないように防御的に組む (preflight + post 直前の
//   再チェックの二段構え)。
// - requirements.md Req 8.5: thread ID / response size / scanned-thread 件数を
//   記録し、生 diff / PR body / secret は記録しない。
//
// Test strategy:
// - `azureClient` は `listThreads` と `postThread` の 2 メソッドだけを `vi.fn()`
//   でモック。他のメソッドは型上は存在するが本モジュールは呼ばないので部分
//   モックで十分 (cast 経由)。
// - logger は `vi.fn()` を 4 メソッド (info / warn / error / stage) 揃え、
//   呼び出し回数と引数を assert する。
// - Thread / Comment は zod 由来の型を満たす最小オブジェクトを用意。

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AzureDevOpsClient } from './azure-devops-client.js';
import type { CreateThreadRequest, Thread } from './azure-devops-types.js';
import { wrapWithMarker } from './comment-marker.js';
import type { Logger } from './logger.js';
import { createPrThreadPoster, type PrKey } from './pr-thread-poster.js';

const PR_KEY: PrKey = {
  organization: 'contoso',
  project: 'infra',
  repositoryId: 'repo-1',
  pullRequestId: 42,
};

const CORRELATION_ID = 'run-2024-001';
const REVIEW_TEXT = 'LGTM — ready to ship';

/** Build a thread whose `comments[0].content` carries the supplied marker. */
function threadWithMarker(threadId: number, correlationId: string): Thread {
  return {
    id: threadId,
    comments: [
      {
        id: 1,
        parentCommentId: 0,
        content: wrapWithMarker(`prior review (${threadId})`, correlationId),
        commentType: 1,
      },
    ],
    status: 1,
  };
}

/** Build a thread whose `comments[0]` has no marker — generic noise. */
function threadWithoutMarker(threadId: number): Thread {
  return {
    id: threadId,
    comments: [
      {
        id: threadId,
        parentCommentId: 0,
        content: 'plain comment with no marker',
        commentType: 1,
      },
    ],
    status: 1,
  };
}

function createTestLogger(): {
  logger: Logger;
  calls: {
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
    stage: ReturnType<typeof vi.fn>;
  };
} {
  const info = vi.fn();
  const warn = vi.fn();
  const error = vi.fn();
  const stage = vi.fn();
  return { logger: { info, warn, error, stage }, calls: { info, warn, error, stage } };
}

function createMockAzureClient(overrides?: {
  listThreads?: AzureDevOpsClient['listThreads'];
  postThread?: AzureDevOpsClient['postThread'];
}): {
  client: AzureDevOpsClient;
  listThreads: ReturnType<typeof vi.fn>;
  postThread: ReturnType<typeof vi.fn>;
} {
  const listThreads = vi.fn(overrides?.listThreads ?? (async () => [] as Thread[]));
  const postThread = vi.fn(
    overrides?.postThread ??
      (async (_key: PrKey, _body: CreateThreadRequest): Promise<Thread> => ({
        id: 999,
        comments: [],
        status: 1,
      })),
  );
  // The poster only touches these two methods. Cast through `unknown` to
  // satisfy `AzureDevOpsClient` without stubbing the other 4 methods.
  const client = { listThreads, postThread } as unknown as AzureDevOpsClient;
  return { client, listThreads, postThread };
}

describe('pr-thread-poster — (a) findExistingThreadForCorrelation detects marker → returns Thread', () => {
  it('returns the thread whose comments[0].content carries the correlation marker', async () => {
    const marked = threadWithMarker(7, CORRELATION_ID);
    const { client } = createMockAzureClient({
      listThreads: async () => [threadWithoutMarker(1), marked, threadWithoutMarker(2)],
    });
    const { logger } = createTestLogger();
    const poster = createPrThreadPoster({ azureClient: client, logger });

    const found = await poster.findExistingThreadForCorrelation({
      prKey: PR_KEY,
      correlationId: CORRELATION_ID,
    });

    expect(found).not.toBeNull();
    expect(found?.id).toBe(7);
  });
});

describe('pr-thread-poster — (b) findExistingThreadForCorrelation no marker → null', () => {
  it('returns null when no thread carries the marker for this correlationId', async () => {
    const { client } = createMockAzureClient({
      listThreads: async () => [threadWithoutMarker(1), threadWithMarker(2, 'different-id')],
    });
    const { logger } = createTestLogger();
    const poster = createPrThreadPoster({ azureClient: client, logger });

    const found = await poster.findExistingThreadForCorrelation({
      prKey: PR_KEY,
      correlationId: CORRELATION_ID,
    });

    expect(found).toBeNull();
  });

  it('returns null when listThreads returns an empty array', async () => {
    const { client } = createMockAzureClient({ listThreads: async () => [] });
    const { logger } = createTestLogger();
    const poster = createPrThreadPoster({ azureClient: client, logger });

    const found = await poster.findExistingThreadForCorrelation({
      prKey: PR_KEY,
      correlationId: CORRELATION_ID,
    });

    expect(found).toBeNull();
  });

  it('skips threads that have an empty comments array', async () => {
    const emptyThread: Thread = { id: 5, comments: [], status: 1 };
    const { client } = createMockAzureClient({ listThreads: async () => [emptyThread] });
    const { logger } = createTestLogger();
    const poster = createPrThreadPoster({ azureClient: client, logger });

    const found = await poster.findExistingThreadForCorrelation({
      prKey: PR_KEY,
      correlationId: CORRELATION_ID,
    });

    expect(found).toBeNull();
  });
});

describe('pr-thread-poster — (c) post internal preflight detects → posted: false', () => {
  it('returns duplicate-suppressed without calling postThread when marker already exists', async () => {
    const marked = threadWithMarker(11, CORRELATION_ID);
    const { client, postThread } = createMockAzureClient({
      listThreads: async () => [marked],
    });
    const { logger } = createTestLogger();
    const poster = createPrThreadPoster({ azureClient: client, logger });

    const result = await poster.post({
      prKey: PR_KEY,
      reviewText: REVIEW_TEXT,
      correlationId: CORRELATION_ID,
    });

    expect(result).toEqual({
      posted: false,
      reason: 'duplicate-suppressed',
      existingThreadId: 11,
    });
    expect(postThread).not.toHaveBeenCalled();
  });
});

describe('pr-thread-poster — (d) post internal preflight clean → calls postThread with exact body', () => {
  it('POST body has parentCommentId: 0, commentType: 1, status: 1, content ends with marker', async () => {
    const created: Thread = {
      id: 555,
      comments: [
        {
          id: 9001,
          parentCommentId: 0,
          content: wrapWithMarker(REVIEW_TEXT, CORRELATION_ID),
          commentType: 1,
        },
      ],
      status: 1,
    };
    const { client, listThreads, postThread } = createMockAzureClient({
      listThreads: async () => [], // preflight clean
      postThread: async () => created,
    });
    const { logger } = createTestLogger();
    const poster = createPrThreadPoster({ azureClient: client, logger });

    const result = await poster.post({
      prKey: PR_KEY,
      reviewText: REVIEW_TEXT,
      correlationId: CORRELATION_ID,
    });

    expect(listThreads).toHaveBeenCalledTimes(1);
    expect(postThread).toHaveBeenCalledTimes(1);

    // Verify the exact POST body shape.
    const [calledPrKey, calledBody] = postThread.mock.calls[0] as [PrKey, CreateThreadRequest];
    expect(calledPrKey).toEqual(PR_KEY);
    expect(calledBody.status).toBe(1);
    expect(calledBody.comments).toHaveLength(1);
    expect(calledBody.comments[0]?.parentCommentId).toBe(0);
    expect(calledBody.comments[0]?.commentType).toBe(1);
    // Content must end with the marker (body first, marker last — Req 1.4 contract).
    expect(calledBody.comments[0]?.content.endsWith(`correlation-id=${CORRELATION_ID} -->`)).toBe(
      true,
    );
    // And contain the original review text.
    expect(calledBody.comments[0]?.content).toContain(REVIEW_TEXT);

    expect(result).toEqual({ posted: true, threadId: 555 });
  });
});

describe('pr-thread-poster — (e) listThreads / postThread failures throw upward', () => {
  it('propagates errors from listThreads inside post()', async () => {
    const boom = new Error('azure listThreads down');
    const { client } = createMockAzureClient({
      listThreads: async () => {
        throw boom;
      },
    });
    const { logger } = createTestLogger();
    const poster = createPrThreadPoster({ azureClient: client, logger });

    await expect(
      poster.post({ prKey: PR_KEY, reviewText: REVIEW_TEXT, correlationId: CORRELATION_ID }),
    ).rejects.toBe(boom);
  });

  it('propagates errors from listThreads inside findExistingThreadForCorrelation()', async () => {
    const boom = new Error('azure listThreads down (preflight)');
    const { client } = createMockAzureClient({
      listThreads: async () => {
        throw boom;
      },
    });
    const { logger } = createTestLogger();
    const poster = createPrThreadPoster({ azureClient: client, logger });

    await expect(
      poster.findExistingThreadForCorrelation({ prKey: PR_KEY, correlationId: CORRELATION_ID }),
    ).rejects.toBe(boom);
  });

  it('propagates errors from postThread (after a clean preflight)', async () => {
    const boom = new Error('azure postThread down');
    const { client } = createMockAzureClient({
      listThreads: async () => [],
      postThread: async () => {
        throw boom;
      },
    });
    const { logger } = createTestLogger();
    const poster = createPrThreadPoster({ azureClient: client, logger });

    await expect(
      poster.post({ prKey: PR_KEY, reviewText: REVIEW_TEXT, correlationId: CORRELATION_ID }),
    ).rejects.toBe(boom);
  });
});

describe('pr-thread-poster — (f) race: preflight null then post-recheck finds marker', () => {
  it('first listThreads (early preflight) returns null, second (post-recheck) finds marker → posted: false', async () => {
    let callCount = 0;
    const marked = threadWithMarker(77, CORRELATION_ID);
    const { client, listThreads, postThread } = createMockAzureClient({
      listThreads: async () => {
        callCount++;
        if (callCount === 1) {
          // Early preflight: clean. The Orchestrator would proceed under the
          // assumption that no prior post exists.
          return [];
        }
        // Second call (post-recheck): another process raced ahead and posted.
        return [marked];
      },
    });
    const { logger } = createTestLogger();
    const poster = createPrThreadPoster({ azureClient: client, logger });

    // 1) Early preflight from Orchestrator point-of-view.
    const early = await poster.findExistingThreadForCorrelation({
      prKey: PR_KEY,
      correlationId: CORRELATION_ID,
    });
    expect(early).toBeNull();

    // 2) Later, post() runs its own internal preflight which now sees the
    //    raced-in marker and suppresses the duplicate.
    const result = await poster.post({
      prKey: PR_KEY,
      reviewText: REVIEW_TEXT,
      correlationId: CORRELATION_ID,
    });

    expect(listThreads).toHaveBeenCalledTimes(2);
    expect(postThread).not.toHaveBeenCalled();
    expect(result).toEqual({
      posted: false,
      reason: 'duplicate-suppressed',
      existingThreadId: 77,
    });
  });
});

describe('pr-thread-poster — (g) preflight only inspects comments[0]', () => {
  it('ignores a marker that lives in comments[1] or comments[2]', async () => {
    // The marker is placed on a non-first comment. Per contract, the worker
    // only owns thread-opening comments, so a marker in a reply position is
    // unrelated and MUST NOT trigger duplicate-suppression.
    const reply: Thread = {
      id: 33,
      comments: [
        {
          id: 1,
          parentCommentId: 0,
          content: 'unrelated thread starter',
          commentType: 1,
        },
        {
          id: 2,
          parentCommentId: 1,
          content: wrapWithMarker('reply with our marker (should not count)', CORRELATION_ID),
          commentType: 1,
        },
        {
          id: 3,
          parentCommentId: 1,
          content: wrapWithMarker('another reply with marker', CORRELATION_ID),
          commentType: 1,
        },
      ],
      status: 1,
    };
    const { client, postThread } = createMockAzureClient({
      listThreads: async () => [reply],
    });
    const { logger } = createTestLogger();
    const poster = createPrThreadPoster({ azureClient: client, logger });

    const found = await poster.findExistingThreadForCorrelation({
      prKey: PR_KEY,
      correlationId: CORRELATION_ID,
    });
    expect(found).toBeNull();

    // post() should likewise proceed and call postThread.
    const result = await poster.post({
      prKey: PR_KEY,
      reviewText: REVIEW_TEXT,
      correlationId: CORRELATION_ID,
    });
    expect(postThread).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ posted: true });
  });
});

describe('pr-thread-poster — (h) logger.stage records thread ID + scanned count', () => {
  let testLogger: ReturnType<typeof createTestLogger>;

  beforeEach(() => {
    testLogger = createTestLogger();
  });

  it('preflight stage records threadsScanned and markerDetectedThreadId (hit)', async () => {
    const marked = threadWithMarker(101, CORRELATION_ID);
    const { client } = createMockAzureClient({
      listThreads: async () => [threadWithoutMarker(1), marked],
    });
    const poster = createPrThreadPoster({ azureClient: client, logger: testLogger.logger });

    await poster.findExistingThreadForCorrelation({
      prKey: PR_KEY,
      correlationId: CORRELATION_ID,
    });

    expect(testLogger.calls.stage).toHaveBeenCalledTimes(1);
    const [stageName, durationMs, extra] = testLogger.calls.stage.mock.calls[0] as [
      string,
      number,
      Record<string, unknown>,
    ];
    expect(stageName).toBe('pr-thread.preflight');
    expect(typeof durationMs).toBe('number');
    expect(extra).toMatchObject({
      threadsScanned: 2,
      markerDetectedThreadId: 101,
    });
  });

  it('preflight stage records threadsScanned and markerDetectedThreadId: null (miss)', async () => {
    const { client } = createMockAzureClient({
      listThreads: async () => [threadWithoutMarker(1)],
    });
    const poster = createPrThreadPoster({ azureClient: client, logger: testLogger.logger });

    await poster.findExistingThreadForCorrelation({
      prKey: PR_KEY,
      correlationId: CORRELATION_ID,
    });

    expect(testLogger.calls.stage).toHaveBeenCalledTimes(1);
    const [, , extra] = testLogger.calls.stage.mock.calls[0] as [
      string,
      number,
      Record<string, unknown>,
    ];
    expect(extra).toMatchObject({
      threadsScanned: 1,
      markerDetectedThreadId: null,
    });
  });

  it('post() emits both post-recheck and pr-thread.post stages with thread ID', async () => {
    const created: Thread = {
      id: 4242,
      comments: [
        {
          id: 1,
          parentCommentId: 0,
          content: wrapWithMarker(REVIEW_TEXT, CORRELATION_ID),
          commentType: 1,
        },
      ],
      status: 1,
    };
    const { client } = createMockAzureClient({
      listThreads: async () => [],
      postThread: async () => created,
    });
    const poster = createPrThreadPoster({ azureClient: client, logger: testLogger.logger });

    await poster.post({
      prKey: PR_KEY,
      reviewText: REVIEW_TEXT,
      correlationId: CORRELATION_ID,
    });

    // Two stages: the internal preflight and the post itself.
    const stageNames = testLogger.calls.stage.mock.calls.map((c) => c[0]);
    expect(stageNames).toContain('pr-thread.post-recheck');
    expect(stageNames).toContain('pr-thread.post');

    const postStageCall = testLogger.calls.stage.mock.calls.find(
      (c) => c[0] === 'pr-thread.post',
    ) as [string, number, Record<string, unknown>];
    expect(postStageCall[2]).toMatchObject({ threadId: 4242 });

    const recheckStageCall = testLogger.calls.stage.mock.calls.find(
      (c) => c[0] === 'pr-thread.post-recheck',
    ) as [string, number, Record<string, unknown>];
    expect(recheckStageCall[2]).toMatchObject({
      threadsScanned: 0,
      markerDetectedThreadId: null,
    });
  });

  it('post() logs duplicate-suppressed flag on info when marker re-discovered', async () => {
    const marked = threadWithMarker(99, CORRELATION_ID);
    const { client } = createMockAzureClient({
      listThreads: async () => [marked],
    });
    const poster = createPrThreadPoster({ azureClient: client, logger: testLogger.logger });

    await poster.post({
      prKey: PR_KEY,
      reviewText: REVIEW_TEXT,
      correlationId: CORRELATION_ID,
    });

    // The info log should carry the duplicateSuppressed flag (Req 8.5) plus
    // the resolved existing thread ID — but NOT the review body.
    expect(testLogger.calls.info).toHaveBeenCalled();
    const [, infoFields] = testLogger.calls.info.mock.calls[0] as [string, Record<string, unknown>];
    expect(infoFields).toMatchObject({
      correlationId: CORRELATION_ID,
      existingThreadId: 99,
      duplicateSuppressed: true,
    });
    // No raw body field
    expect(infoFields).not.toHaveProperty('reviewText');
    expect(infoFields).not.toHaveProperty('content');
  });
});
