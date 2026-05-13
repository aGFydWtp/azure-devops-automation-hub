// Orchestrator-unit tests for `index.ts` — preflight short-circuit path.
//
// Requirements covered: 1.4, 2.4, 2.5, 7.3, 7.1
//
// Spec anchors:
// - Req 1.4: only 1 PR comment thread per worker invocation. The preflight
//   prevents a re-run from creating a second thread.
// - Req 2.4 / 2.5: no Webhook reception, no independent dedup. Idempotency
//   is the comment-marker scan via pr-thread-poster ONLY.
// - Req 7.3: same CORRELATION_ID re-runs MUST NOT add a new comment. The
//   preflight short-circuits BEFORE Claude / iteration / changes calls so the
//   replay is free.
// - Req 7.1: preflight transport failure (5xx exhausted) → non-zero exit
//   with `stage: 'azure-api'` / `subStage: 'preflight'` (mapped via the
//   `AzureClientError` transient category).
//
// Test strategy:
// - Use the same dependency-injection seam as the iteration-match tests.
// - Assert that downstream methods (`getPullRequest`, `listIterations`,
//   `getIterationChanges`, `claudeReviewer.review`) are NEVER called when
//   the preflight returns a non-null Thread.

import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AzureClientError,
  type AzureDevOpsClient,
  type IterationChangesResult,
} from './azure-devops-client.js';
import type { ItemContent, Iteration, PullRequestSummary, Thread } from './azure-devops-types.js';
import type { ClaudeReviewer, ClaudeReviewResult } from './claude-reviewer.js';
import { main } from './index.js';
import type { Logger } from './logger.js';
import type { PostResult, PrThreadPoster } from './pr-thread-poster.js';

const SOURCE_COMMIT = 'sha-source-preflight';
const TARGET_COMMIT = 'sha-target-preflight';
const CORRELATION_ID = 'run-2026-preflight-001';

const PAT_PARAM_NAME = '/event-router/dev/workers/pr-review/azure-devops-pat';
const ANTHROPIC_PARAM_NAME = '/event-router/dev/workers/pr-review/anthropic-api-key';

const ssmMock = mockClient(SSMClient);

function baseEnv(): NodeJS.ProcessEnv {
  return {
    EVENT_TYPE: 'git.pullrequest.updated',
    AZURE_ORG: 'contoso',
    AZURE_PROJECT: 'infra',
    CORRELATION_ID,
    REPOSITORY_ID: 'repo-1',
    PR_ID: '42',
    SOURCE_COMMIT,
    CODEBUILD_START_TIME: String(Date.now()),
    ENV: 'dev',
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

function makePullRequest(): PullRequestSummary {
  return {
    pullRequestId: 42,
    title: 'feat: preflight test',
    sourceRefName: 'refs/heads/feature',
    targetRefName: 'refs/heads/main',
  };
}

function makeIteration(): Iteration {
  return {
    id: 1,
    sourceRefCommit: { commitId: SOURCE_COMMIT },
    targetRefCommit: { commitId: TARGET_COMMIT },
    createdDate: '2026-01-01T00:00:00Z',
  };
}

function emptyChangesResult(): IterationChangesResult {
  return {
    changeEntries: [],
    pagesFetched: 1,
    apiPageLimitReached: false,
    totalEntriesFetched: 0,
  };
}

function createMockAzureClient(overrides: Partial<AzureDevOpsClient> = {}): {
  client: AzureDevOpsClient;
  fns: {
    getPullRequest: ReturnType<typeof vi.fn>;
    listIterations: ReturnType<typeof vi.fn>;
    getIterationChanges: ReturnType<typeof vi.fn>;
    getItem: ReturnType<typeof vi.fn>;
    listThreads: ReturnType<typeof vi.fn>;
    postThread: ReturnType<typeof vi.fn>;
  };
} {
  const fns = {
    getPullRequest: vi.fn(overrides.getPullRequest ?? (async () => makePullRequest())),
    listIterations: vi.fn(overrides.listIterations ?? (async () => [makeIteration()])),
    getIterationChanges: vi.fn(overrides.getIterationChanges ?? (async () => emptyChangesResult())),
    getItem: vi.fn(
      overrides.getItem ?? (async () => ({ content: 'x' }) satisfies ItemContent | null),
    ),
    listThreads: vi.fn(overrides.listThreads ?? (async () => [] as Thread[])),
    postThread: vi.fn(
      overrides.postThread ?? (async () => ({ id: 999, comments: [], status: 1 }) as Thread),
    ),
  };
  const client: AzureDevOpsClient = {
    getPullRequest: fns.getPullRequest as AzureDevOpsClient['getPullRequest'],
    listIterations: fns.listIterations as AzureDevOpsClient['listIterations'],
    getIterationChanges: fns.getIterationChanges as AzureDevOpsClient['getIterationChanges'],
    getItem: fns.getItem as AzureDevOpsClient['getItem'],
    listThreads: fns.listThreads as AzureDevOpsClient['listThreads'],
    postThread: fns.postThread as AzureDevOpsClient['postThread'],
  };
  return { client, fns };
}

function createMockClaude(): {
  reviewer: ClaudeReviewer;
  reviewFn: ReturnType<typeof vi.fn>;
} {
  const reviewFn = vi.fn(
    async (): Promise<ClaudeReviewResult> => ({
      text: 'review body',
      usage: { input_tokens: 50, output_tokens: 25 },
      model: 'claude-sonnet-4-6',
    }),
  );
  return { reviewer: { review: reviewFn } as ClaudeReviewer, reviewFn };
}

function createMockPoster(overrides: {
  preflight?: Thread | null | Error;
  postResult?: PostResult;
}): {
  poster: PrThreadPoster;
  fns: {
    findExistingThreadForCorrelation: ReturnType<typeof vi.fn>;
    post: ReturnType<typeof vi.fn>;
  };
} {
  const preflight = overrides.preflight;
  const findExistingThreadForCorrelation = vi.fn(async () => {
    if (preflight instanceof Error) {
      throw preflight;
    }
    return preflight ?? null;
  });
  const post = vi.fn(
    async (): Promise<PostResult> => overrides.postResult ?? { posted: true, threadId: 555 },
  );
  const poster: PrThreadPoster = {
    findExistingThreadForCorrelation:
      findExistingThreadForCorrelation as PrThreadPoster['findExistingThreadForCorrelation'],
    post: post as PrThreadPoster['post'],
  };
  return {
    poster,
    fns: { findExistingThreadForCorrelation, post },
  };
}

beforeEach(() => {
  ssmMock.reset();
  ssmMock.on(GetParameterCommand, { Name: PAT_PARAM_NAME }).resolves({
    Parameter: { Name: PAT_PARAM_NAME, Value: 'dummy-pat', Type: 'SecureString' },
  });
  ssmMock.on(GetParameterCommand, { Name: ANTHROPIC_PARAM_NAME }).resolves({
    Parameter: {
      Name: ANTHROPIC_PARAM_NAME,
      Value: 'dummy-anthropic-key',
      Type: 'SecureString',
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('index.preflight — duplicate suppression short-circuit', () => {
  it('(a) preflight non-null → Claude / iteration / changes are NOT called, exit code 0', async () => {
    const { logger, calls } = createTestLogger();
    const existingThread: Thread = {
      id: 4242,
      comments: [
        {
          id: 1,
          parentCommentId: 0,
          content: `prior review\n<!-- pr-review-worker:correlation-id=${CORRELATION_ID} -->`,
          commentType: 1,
        },
      ],
      status: 1,
    };

    const { client, fns: azFns } = createMockAzureClient();
    const { reviewer, reviewFn } = createMockClaude();
    const { poster, fns: posterFns } = createMockPoster({ preflight: existingThread });

    const code = await main({
      env: baseEnv(),
      logger,
      ssmClient: new SSMClient({}),
      createAzureClient: () => client,
      createClaudeClient: () => reviewer,
      createThreadPoster: () => poster,
    });

    expect(code).toBe(0);

    // Preflight ran exactly once.
    expect(posterFns.findExistingThreadForCorrelation).toHaveBeenCalledTimes(1);

    // Critical short-circuit assertions: nothing downstream of preflight ran.
    expect(azFns.getPullRequest).not.toHaveBeenCalled();
    expect(azFns.listIterations).not.toHaveBeenCalled();
    expect(azFns.getIterationChanges).not.toHaveBeenCalled();
    expect(azFns.getItem).not.toHaveBeenCalled();
    expect(reviewFn).not.toHaveBeenCalled();
    expect(posterFns.post).not.toHaveBeenCalled();
    // The Azure POST endpoint was also not called.
    expect(azFns.postThread).not.toHaveBeenCalled();

    // Duplicate-suppression info log includes the correlationId + threadId.
    const duplicateCall = calls.info.mock.calls.find((c) => c[0] === 'duplicate_suppressed');
    expect(duplicateCall).toBeDefined();
    expect(duplicateCall?.[1]).toMatchObject({
      threadId: existingThread.id,
      correlationId: CORRELATION_ID,
    });
  });

  it('(b) preflight null → normal path proceeds and posts a new thread', async () => {
    const { logger, calls } = createTestLogger();
    const { client, fns: azFns } = createMockAzureClient();
    const { reviewer, reviewFn } = createMockClaude();
    const { poster, fns: posterFns } = createMockPoster({
      preflight: null,
      postResult: { posted: true, threadId: 8888 },
    });

    const code = await main({
      env: baseEnv(),
      logger,
      ssmClient: new SSMClient({}),
      createAzureClient: () => client,
      createClaudeClient: () => reviewer,
      createThreadPoster: () => poster,
    });

    expect(code).toBe(0);

    // Preflight ran first, then the normal flow.
    expect(posterFns.findExistingThreadForCorrelation).toHaveBeenCalledTimes(1);
    expect(azFns.getPullRequest).toHaveBeenCalledTimes(1);
    expect(azFns.listIterations).toHaveBeenCalledTimes(1);
    expect(azFns.getIterationChanges).toHaveBeenCalledTimes(1);
    expect(reviewFn).toHaveBeenCalledTimes(1);
    expect(posterFns.post).toHaveBeenCalledTimes(1);

    // Success log contains the new thread id + model + usage.
    const successCall = calls.info.mock.calls.find((c) => c[0] === 'success');
    expect(successCall).toBeDefined();
    expect(successCall?.[1]).toMatchObject({
      threadId: 8888,
      model: 'claude-sonnet-4-6',
    });
  });

  it('(c) preflight 5xx-exhausted → return 1 + stage=azure-api / subStage=preflight', async () => {
    // The real azure client surfaces an exhausted 5xx as
    // `AzureClientError(status=500, category='transient')`. The orchestrator
    // catches it and tags the failure with `stage: 'azure-api'` /
    // `subStage: 'preflight'`. The orchestrator tracks `currentSubStage` and
    // overrides the AzureClientError category-based default for transient/
    // network/auth/client-error so the failure log says WHICH orchestrator
    // step was running when the error fired (preflight vs list-iterations
    // vs get-iteration-changes vs ...).
    const { logger, calls } = createTestLogger();
    const preflightError = new AzureClientError(
      'azure transient failure (500) on listThreads',
      500,
      'transient',
      4,
    );
    const { client, fns: azFns } = createMockAzureClient();
    const { reviewer, reviewFn } = createMockClaude();
    const { poster, fns: posterFns } = createMockPoster({ preflight: preflightError });

    const code = await main({
      env: baseEnv(),
      logger,
      ssmClient: new SSMClient({}),
      createAzureClient: () => client,
      createClaudeClient: () => reviewer,
      createThreadPoster: () => poster,
    });

    expect(code).toBe(1);

    // Preflight was the failing call; nothing past it ran.
    expect(posterFns.findExistingThreadForCorrelation).toHaveBeenCalledTimes(1);
    expect(azFns.getPullRequest).not.toHaveBeenCalled();
    expect(azFns.listIterations).not.toHaveBeenCalled();
    expect(azFns.getIterationChanges).not.toHaveBeenCalled();
    expect(reviewFn).not.toHaveBeenCalled();
    expect(posterFns.post).not.toHaveBeenCalled();

    // Failure log: azure-api stage + AzureClientError name. The subStage
    // follows the AzureClientError category (transient), and the error
    // message references the originating call (listThreads / preflight).
    const failureCall = calls.error.mock.calls.find(
      (c) =>
        typeof c[1] === 'object' &&
        c[1] !== null &&
        (c[1] as { stage?: string }).stage === 'azure-api',
    );
    expect(failureCall).toBeDefined();
    expect(failureCall?.[1]).toMatchObject({
      stage: 'azure-api',
      errorName: 'AzureClientError',
    });
    // The orchestrator tags this failure with `subStage: 'preflight'` because
    // the AzureClientError was raised while `currentSubStage === 'preflight'`.
    // The originating azure call (listThreads — the preflight uses listThreads
    // under the hood) is preserved in the error message for forensic logs.
    expect(failureCall?.[1]).toMatchObject({ subStage: 'preflight' });
    const fields = failureCall?.[1] as { message: string };
    expect(fields.message).toMatch(/listThreads|preflight/);
  });
});
