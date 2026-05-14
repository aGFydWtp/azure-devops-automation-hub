// Orchestrator integration test — happy path.
//
// Requirements covered: 1.1, 1.2, 7.1, 8.2, 8.3, 9.1
//
// Spec anchors:
// - Req 1.1 / 1.2: created / updated PR events flow through env-validator →
//   secret-loader → preflight → PR metadata → iterations → changes → diff
//   build → Claude review → thread POST.
// - Req 7.1: success path returns 0 (no caught error).
// - Req 8.2: invocation_start log includes eventType / organization / project /
//   repositoryId / pullRequestId / sourceCommit.
// - Req 8.3: every stage emits a `logger.stage(name, durationMs, ...)` so the
//   per-stage timing dashboard works without parsing message strings. The
//   orchestrator-owned stage contract is:
//   invocation_start → env-validator → secret-load → preflight → pr-meta →
//   iterations → changes → items → diff-build → claude → post → success.
// - Req 9.1: this is an orchestrator-level integration test exercising the
//   wired `main()` with every adapter mocked at the public seam (the same
//   DI mechanism the real entry point uses).
//
// Test strategy:
// - Inject vi.fn-backed Azure client, Claude reviewer, and thread poster via
//   the orchestrator's `OrchestratorDeps` factories.
// - Mock SSM via aws-sdk-client-mock so secret-loader returns dummy strings.
// - Capture logger calls through a custom Logger whose methods all push into
//   one shared `calls` array (preserves invocation order across info / warn /
//   error / stage).
// - Assert that the captured stage / info call sequence matches the expected
//   orchestrator pipeline order.

import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AzureDevOpsClient, IterationChangesResult } from './azure-devops-client.js';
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
import { createPrThreadPoster } from './pr-thread-poster.js';

const SOURCE_COMMIT = 'sha-source-integration-001';
const TARGET_COMMIT = 'sha-target-integration-000';
const CORRELATION_ID = 'corr-integration-2026-001';

const PAT_PARAM_NAME = '/event-router/dev/workers/pr-review/azure-devops-pat';
const ANTHROPIC_PARAM_NAME = '/event-router/dev/workers/pr-review/anthropic-api-key';

const ssmMock = mockClient(SSMClient);

function validEnv(): NodeJS.ProcessEnv {
  return {
    EVENT_TYPE: 'git.pullrequest.created',
    AZURE_ORG: 'testorg',
    AZURE_PROJECT: 'testproj',
    CORRELATION_ID,
    REPOSITORY_ID: 'repo-uuid-001',
    PR_ID: '42',
    SOURCE_COMMIT,
    CODEBUILD_START_TIME: String(Date.now()),
    ENV: 'dev',
  };
}

/**
 * Capture every logger call (info / warn / error / stage) into a single
 * ordered array. Tests assert ordering by walking this array.
 */
type CapturedCall = {
  method: 'info' | 'warn' | 'error' | 'stage';
  message: string;
  fields: Record<string, unknown> | undefined;
};

function captureLogger(): { logger: Logger; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  const logger: Logger = {
    info(message, fields) {
      calls.push({ method: 'info', message, fields });
    },
    warn(message, fields) {
      calls.push({ method: 'warn', message, fields });
    },
    error(message, fields) {
      calls.push({ method: 'error', message, fields });
    },
    stage(name, durationMs, extra) {
      calls.push({
        method: 'stage',
        message: name,
        fields: { ...(extra ?? {}), durationMs },
      });
    },
  };
  return { logger, calls };
}

function makePullRequest(): PullRequestSummary {
  return {
    pullRequestId: 42,
    title: 'feat: integration happy path',
    description: 'integration test PR body',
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

function makeChange(path: string): IterationChange {
  return {
    changeType: 'edit',
    item: { path, gitObjectType: 'blob' },
  };
}

function makeChangesResult(entries: IterationChange[]): IterationChangesResult {
  return {
    changeEntries: entries,
    pagesFetched: 1,
    apiPageLimitReached: false,
    totalEntriesFetched: entries.length,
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
    getIterationChanges: vi.fn(
      overrides.getIterationChanges ?? (async () => makeChangesResult([makeChange('src/foo.ts')])),
    ),
    getItem: vi.fn(
      overrides.getItem ??
        (async (_repoKey, _path, commitId) =>
          ({ content: `content-at-${commitId}` }) satisfies ItemContent | null),
    ),
    listThreads: vi.fn(overrides.listThreads ?? (async () => [] as Thread[])),
    postThread: vi.fn(
      overrides.postThread ?? (async () => ({ id: 12345, comments: [], status: 1 }) as Thread),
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
      text: 'review body — looks good overall.',
      usage: { input_tokens: 100, output_tokens: 200 },
      model: 'claude-sonnet-4-6',
    }),
  );
  return { reviewer: { review: reviewFn } as ClaudeReviewer, reviewFn };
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

describe('index.integration — happy path', () => {
  it('resolves with exit code 0 and emits the full stage / log sequence in order', async () => {
    const { logger, calls } = captureLogger();
    const { client, fns: azFns } = createMockAzureClient();
    const { reviewer, reviewFn } = createMockClaude();
    // Real thread poster: exercises the read-only preflight + post path so
    // the orchestrator's stage ordering against the public poster surface is
    // realistic (not a single-method stub).
    const threadPoster = createPrThreadPoster({ azureClient: client, logger });

    const code = await main({
      env: validEnv(),
      logger,
      ssmClient: new SSMClient({}),
      createAzureClient: () => client,
      createClaudeClient: () => reviewer,
      createThreadPoster: () => threadPoster,
    });

    expect(code).toBe(0);

    // ----- (1) invocation_start log carries Req 8.2 fields -----
    const invocationStart = calls.find((c) => c.message === 'invocation_start');
    expect(invocationStart).toBeDefined();
    expect(invocationStart?.method).toBe('info');
    expect(invocationStart?.fields).toMatchObject({
      eventType: 'git.pullrequest.created',
      organization: 'testorg',
      project: 'testproj',
      repositoryId: 'repo-uuid-001',
      pullRequestId: 42,
      sourceCommit: SOURCE_COMMIT,
    });

    // ----- (2) Mock invocation counts: every adapter ran exactly once -----
    expect(azFns.getPullRequest).toHaveBeenCalledTimes(1);
    expect(azFns.listIterations).toHaveBeenCalledTimes(1);
    expect(azFns.getIterationChanges).toHaveBeenCalledTimes(1);
    expect(reviewFn).toHaveBeenCalledTimes(1);
    expect(azFns.postThread).toHaveBeenCalledTimes(1);
    // listThreads is called twice when the real poster runs: once for the
    // orchestrator preflight, once for the post-time defense-in-depth recheck.
    expect(azFns.listThreads).toHaveBeenCalledTimes(2);

    // ----- (3) Stage ordering check -----
    // The orchestrator emits a known set of stage names. We assert that the
    // expected ones appear in the right order in the captured call stream.
    // We intentionally allow extra stage events (e.g. http-attempt from a
    // real azure client) — those aren't emitted here because the client is
    // mocked, but the assertion is order-preserving without being strict.
    const stageMessages = calls.filter((c) => c.method === 'stage').map((c) => c.message);
    const expectedStageOrder = [
      'env-validator',
      'secret-load',
      'preflight',
      'pr-meta',
      'iterations',
      'changes',
      'items',
      'diff-build',
      'claude',
      'post',
    ];
    // Find each expected stage in the captured list in increasing index order.
    let cursor = -1;
    for (const expected of expectedStageOrder) {
      const idx = stageMessages.indexOf(expected, cursor + 1);
      expect(
        idx,
        `expected stage "${expected}" to appear after index ${cursor} in [${stageMessages.join(', ')}]`,
      ).toBeGreaterThan(cursor);
      cursor = idx;
    }

    // ----- (4) The orchestrator emits its own claude stage record -----
    // The mocked Claude reviewer does not log adapter-owned `claude-api`
    // records, so this assertion proves the orchestrator contract itself
    // still exposes `stage: 'claude'`.
    const claudeStage = calls.find((c) => c.method === 'stage' && c.message === 'claude');
    expect(claudeStage?.fields).toMatchObject({
      status: 'ok',
      model: 'claude-sonnet-4-6',
    });

    // ----- (5) Final success log -----
    const successLog = calls.find((c) => c.message === 'success');
    expect(successLog).toBeDefined();
    expect(successLog?.method).toBe('info');
    expect(successLog?.fields).toMatchObject({
      threadId: 12345,
      model: 'claude-sonnet-4-6',
    });

    // ----- (6) No error / warn calls in the happy path -----
    const errorCalls = calls.filter((c) => c.method === 'error');
    expect(errorCalls).toEqual([]);

    // ----- (7) invocation_start precedes every stage record -----
    const invocationIdx = calls.findIndex((c) => c.message === 'invocation_start');
    const firstStageIdx = calls.findIndex((c) => c.method === 'stage');
    expect(invocationIdx).toBeGreaterThanOrEqual(0);
    expect(firstStageIdx).toBeGreaterThan(invocationIdx);

    // ----- (8) success log comes after the orchestrator post stage -----
    const successIdx = calls.findIndex((c) => c.message === 'success');
    const postStageIdx = calls.findIndex((c) => c.method === 'stage' && c.message === 'post');
    expect(postStageIdx).toBeGreaterThan(-1);
    expect(successIdx).toBeGreaterThan(postStageIdx);
  });

  it('handles git.pullrequest.updated event type the same way as created', async () => {
    const { logger, calls } = captureLogger();
    const { client } = createMockAzureClient();
    const { reviewer } = createMockClaude();
    const threadPoster = createPrThreadPoster({ azureClient: client, logger });
    const env = { ...validEnv(), EVENT_TYPE: 'git.pullrequest.updated' };

    const code = await main({
      env,
      logger,
      ssmClient: new SSMClient({}),
      createAzureClient: () => client,
      createClaudeClient: () => reviewer,
      createThreadPoster: () => threadPoster,
    });

    expect(code).toBe(0);
    const invocationStart = calls.find((c) => c.message === 'invocation_start');
    expect(invocationStart?.fields).toMatchObject({
      eventType: 'git.pullrequest.updated',
    });
    const successLog = calls.find((c) => c.message === 'success');
    expect(successLog).toBeDefined();
  });
});
