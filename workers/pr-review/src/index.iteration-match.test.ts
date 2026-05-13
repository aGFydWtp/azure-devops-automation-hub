// Orchestrator-unit tests for `index.ts` — iteration-match path.
//
// Requirements covered: 1.1, 1.2, 3.2, 7.1, 8.3
//
// Spec anchors:
// - Req 3.2: SOURCE_COMMIT diff. Orchestrator selects the iteration whose
//   `sourceRefCommit.commitId === input.sourceCommit` and threads the matched
//   iteration's commit IDs into `buildFileDiffs` (via `azureClient.getItem`).
// - Req 7.1: when no iteration matches, the worker exits non-zero (return 1)
//   and logs `stage: 'azure-api'` / `subStage: 'iteration-not-found'`.
// - Req 8.3: every stage emits a `logger.stage(name, durationMs, ...)`
//   record. We don't pin every stage here (the dedicated stage tests live in
//   each module's own test file); we only assert orchestrator-owned stages
//   surface correctly.
// - Iteration parse: bare-string `sourceRefCommit` (e.g. `'sha-abc'`) is
//   rejected at the `azure-devops-types` zod schema layer — the mock Azure
//   client throws an `AzureClientError(category: 'parse-error')` which the
//   orchestrator surfaces as a non-zero exit + `stage: 'azure-api'` log.
//
// Test strategy:
//   - `main()` accepts injectable factories (`createAzureClient` /
//     `createClaudeClient` / `createThreadPoster`) so we never touch a real
//     SSM / Azure / Anthropic endpoint.
//   - SSM is mocked via `aws-sdk-client-mock` so `secret-loader.load()` returns
//     a frozen `Secrets` bundle with dummy strings (Req 9.5).
//   - We supply a complete `process.env` shape so `parseWorkerEnv` succeeds.
//   - Iterations are returned with full `GitCommitRef` shapes
//     (`sourceRefCommit: { commitId: ... }`) — the bare-string case is
//     exercised by simulating the zod parse failure that the real azure
//     client would emit.

import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AzureClientError,
  type AzureDevOpsClient,
  type IterationChangesResult,
} from './azure-devops-client.js';
import type {
  ItemContent,
  Iteration,
  IterationChange,
  PullRequestSummary,
  Thread,
} from './azure-devops-types.js';
import type { ClaudeReviewer, ClaudeReviewResult } from './claude-reviewer.js';
import { main } from './index.js';
import type { Logger } from './logger.js';
import type { PostResult, PrThreadPoster } from './pr-thread-poster.js';

const SOURCE_COMMIT = 'sha-source-001';
const TARGET_COMMIT = 'sha-target-000';
const OTHER_COMMIT = 'sha-different-002';

const PAT_PARAM_NAME = '/event-router/dev/workers/pr-review/azure-devops-pat';
const ANTHROPIC_PARAM_NAME = '/event-router/dev/workers/pr-review/anthropic-api-key';

const ssmMock = mockClient(SSMClient);

function baseEnv(): NodeJS.ProcessEnv {
  return {
    EVENT_TYPE: 'git.pullrequest.created',
    AZURE_ORG: 'contoso',
    AZURE_PROJECT: 'infra',
    CORRELATION_ID: 'run-2026-001',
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

function makeIteration(
  id: number,
  sourceCommitId: string,
  targetCommitId: string = TARGET_COMMIT,
): Iteration {
  return {
    id,
    sourceRefCommit: { commitId: sourceCommitId },
    targetRefCommit: { commitId: targetCommitId },
    createdDate: '2026-01-01T00:00:00Z',
  };
}

function makePullRequest(): PullRequestSummary {
  return {
    pullRequestId: 42,
    title: 'feat: add foo',
    description: 'PR body',
    sourceRefName: 'refs/heads/feature',
    targetRefName: 'refs/heads/main',
  };
}

function makeChange(path: string): IterationChange {
  return {
    changeType: 'edit',
    item: { path, gitObjectType: 'blob' },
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

/**
 * Build a partial AzureDevOpsClient stub with every method as a `vi.fn`. The
 * caller overrides only what the test needs; the defaults satisfy the
 * orchestrator's happy path.
 */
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
    listIterations: vi.fn(overrides.listIterations ?? (async () => [] as Iteration[])),
    getIterationChanges: vi.fn(overrides.getIterationChanges ?? (async () => emptyChangesResult())),
    getItem: vi.fn(
      overrides.getItem ?? (async () => ({ content: 'hello' }) satisfies ItemContent | null),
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

function createMockClaude(text = 'LGTM — looks good.'): {
  reviewer: ClaudeReviewer;
  reviewFn: ReturnType<typeof vi.fn>;
} {
  const reviewFn = vi.fn(
    async (): Promise<ClaudeReviewResult> => ({
      text,
      usage: { input_tokens: 100, output_tokens: 50 },
      model: 'claude-sonnet-4-6',
    }),
  );
  return { reviewer: { review: reviewFn } as ClaudeReviewer, reviewFn };
}

function createMockPoster(overrides?: { preflight?: Thread | null; postResult?: PostResult }): {
  poster: PrThreadPoster;
  fns: {
    findExistingThreadForCorrelation: ReturnType<typeof vi.fn>;
    post: ReturnType<typeof vi.fn>;
  };
} {
  const fns = {
    findExistingThreadForCorrelation: vi.fn(async () => overrides?.preflight ?? null),
    post: vi.fn(
      async (): Promise<PostResult> => overrides?.postResult ?? { posted: true, threadId: 1234 },
    ),
  };
  const poster: PrThreadPoster = {
    findExistingThreadForCorrelation:
      fns.findExistingThreadForCorrelation as PrThreadPoster['findExistingThreadForCorrelation'],
    post: fns.post as PrThreadPoster['post'],
  };
  return { poster, fns };
}

beforeEach(() => {
  ssmMock.reset();
  ssmMock.on(GetParameterCommand, { Name: PAT_PARAM_NAME }).resolves({
    Parameter: { Name: PAT_PARAM_NAME, Value: 'dummy-pat-value', Type: 'SecureString' },
  });
  ssmMock.on(GetParameterCommand, { Name: ANTHROPIC_PARAM_NAME }).resolves({
    Parameter: {
      Name: ANTHROPIC_PARAM_NAME,
      Value: 'dummy-anthropic-key-value',
      Type: 'SecureString',
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('index.iteration-match — orchestrator wiring on SOURCE_COMMIT', () => {
  it('(a) matched iteration commit IDs flow into resolveBase/resolveTarget via getItem', async () => {
    const { logger } = createTestLogger();
    const { client, fns } = createMockAzureClient({
      listIterations: async () => [
        makeIteration(1, 'sha-iter1-source', 'sha-iter1-target'),
        makeIteration(2, SOURCE_COMMIT, TARGET_COMMIT),
        makeIteration(3, 'sha-iter3-source', 'sha-iter3-target'),
      ],
      getIterationChanges: async () => ({
        changeEntries: [makeChange('src/file.ts')],
        pagesFetched: 1,
        apiPageLimitReached: false,
        totalEntriesFetched: 1,
      }),
      getItem: async (_repoKey, _path, commitId) => ({ content: `content-at-${commitId}` }),
    });
    const { reviewer } = createMockClaude();
    const { poster } = createMockPoster();
    const ssmClient = new SSMClient({});

    const code = await main({
      env: baseEnv(),
      logger,
      ssmClient,
      createAzureClient: () => client,
      createClaudeClient: () => reviewer,
      createThreadPoster: () => poster,
    });

    expect(code).toBe(0);

    // `getItem` should have been called twice for the one change: once for the
    // base side (targetRefCommit.commitId = TARGET_COMMIT) and once for the
    // target side (sourceRefCommit.commitId = SOURCE_COMMIT). Both commit IDs
    // come from iteration #2 — the one whose sourceRefCommit matched SOURCE_COMMIT.
    expect(fns.getItem).toHaveBeenCalledTimes(2);
    const commitIds = fns.getItem.mock.calls.map((c) => c[2]);
    expect(commitIds).toContain(SOURCE_COMMIT);
    expect(commitIds).toContain(TARGET_COMMIT);
    // Iteration #1's and #3's commit IDs must NOT appear.
    expect(commitIds).not.toContain('sha-iter1-source');
    expect(commitIds).not.toContain('sha-iter1-target');
    expect(commitIds).not.toContain('sha-iter3-source');
    expect(commitIds).not.toContain('sha-iter3-target');

    // getIterationChanges was called with iteration #2's id specifically.
    expect(fns.getIterationChanges).toHaveBeenCalledTimes(1);
    const changesCallArgs = fns.getIterationChanges.mock.calls[0];
    expect(changesCallArgs?.[1]).toBe(2);
  });

  it('(b) no matching iteration → return 1 + iteration-not-found failure log', async () => {
    const { logger, calls } = createTestLogger();
    const { client, fns } = createMockAzureClient({
      listIterations: async () => [
        makeIteration(1, 'sha-other-1'),
        makeIteration(2, 'sha-other-2'),
      ],
    });
    const { reviewer, reviewFn } = createMockClaude();
    const { poster } = createMockPoster();
    const ssmClient = new SSMClient({});

    const code = await main({
      env: baseEnv(),
      logger,
      ssmClient,
      createAzureClient: () => client,
      createClaudeClient: () => reviewer,
      createThreadPoster: () => poster,
    });

    expect(code).toBe(1);

    // No iteration changes / diffs / claude / postThread when the iteration
    // lookup fails.
    expect(fns.getIterationChanges).not.toHaveBeenCalled();
    expect(fns.getItem).not.toHaveBeenCalled();
    expect(reviewFn).not.toHaveBeenCalled();
    expect(fns.postThread).not.toHaveBeenCalled();

    // Failure log: stage = azure-api, subStage = iteration-not-found.
    const errorCalls = calls.error.mock.calls;
    expect(errorCalls.length).toBeGreaterThanOrEqual(1);
    const failureCall = errorCalls.find(
      (c) =>
        typeof c[1] === 'object' &&
        c[1] !== null &&
        (c[1] as { stage?: string }).stage === 'azure-api' &&
        (c[1] as { subStage?: string }).subStage === 'iteration-not-found',
    );
    expect(failureCall).toBeDefined();
    expect(failureCall?.[1]).toMatchObject({
      stage: 'azure-api',
      subStage: 'iteration-not-found',
      errorName: 'AzureClientError',
    });
  });

  it('(c) picks the single matching iteration when multiple iterations are present', async () => {
    const { logger } = createTestLogger();
    const matchingIterationId = 7;
    const { client, fns } = createMockAzureClient({
      listIterations: async () => [
        makeIteration(5, OTHER_COMMIT, 'sha-target-5'),
        makeIteration(6, 'sha-source-6', 'sha-target-6'),
        makeIteration(matchingIterationId, SOURCE_COMMIT, 'sha-target-7'),
        makeIteration(8, 'sha-source-8', 'sha-target-8'),
      ],
      getIterationChanges: async () => emptyChangesResult(),
    });
    const { reviewer } = createMockClaude();
    const { poster } = createMockPoster();
    const ssmClient = new SSMClient({});

    const code = await main({
      env: baseEnv(),
      logger,
      ssmClient,
      createAzureClient: () => client,
      createClaudeClient: () => reviewer,
      createThreadPoster: () => poster,
    });

    expect(code).toBe(0);

    // The single matched iteration's id (7) is passed to getIterationChanges.
    expect(fns.getIterationChanges).toHaveBeenCalledTimes(1);
    expect(fns.getIterationChanges.mock.calls[0]?.[1]).toBe(matchingIterationId);
  });

  it('(d) bare-string sourceRefCommit → orchestrator surfaces parse-error from azure client', async () => {
    // This case simulates what happens if Azure REST returned an iteration
    // whose `sourceRefCommit` was a bare commit-sha string instead of a
    // `GitCommitRef` object. The real `azure-devops-client.listIterations`
    // would reject this at the zod parse step with
    // `AzureClientError(category: 'parse-error')`. We simulate the same
    // throw here and assert the orchestrator surfaces it as a non-zero exit
    // with `stage: 'azure-api'`.
    const { logger, calls } = createTestLogger();
    const { client, fns } = createMockAzureClient({
      listIterations: async () => {
        throw new AzureClientError(
          'azure response schema mismatch on listIterations: sourceRefCommit must be GitCommitRef object',
          200,
          'parse-error',
        );
      },
    });
    const { reviewer, reviewFn } = createMockClaude();
    const { poster } = createMockPoster();
    const ssmClient = new SSMClient({});

    const code = await main({
      env: baseEnv(),
      logger,
      ssmClient,
      createAzureClient: () => client,
      createClaudeClient: () => reviewer,
      createThreadPoster: () => poster,
    });

    expect(code).toBe(1);

    // Nothing downstream of listIterations should have run.
    expect(fns.getIterationChanges).not.toHaveBeenCalled();
    expect(fns.getItem).not.toHaveBeenCalled();
    expect(reviewFn).not.toHaveBeenCalled();
    expect(fns.postThread).not.toHaveBeenCalled();

    const failureCall = calls.error.mock.calls.find(
      (c) =>
        typeof c[1] === 'object' &&
        c[1] !== null &&
        (c[1] as { stage?: string }).stage === 'azure-api',
    );
    expect(failureCall).toBeDefined();
    expect(failureCall?.[1]).toMatchObject({
      stage: 'azure-api',
      subStage: 'parse-error',
      errorName: 'AzureClientError',
    });
  });
});
