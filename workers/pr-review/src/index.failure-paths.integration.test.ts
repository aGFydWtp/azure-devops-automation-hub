// Orchestrator integration test — failure paths.
//
// Requirements covered: 1.1, 1.2, 1.4, 7.1, 7.2, 7.3, 7.5, 9.1
//
// Spec anchors:
// - Req 1.4: only 1 PR thread per worker invocation. Two test cases assert
//   the duplicate-suppression paths (early preflight hit + post-time race).
// - Req 7.1 / 7.2 / 7.5: every recoverable failure path returns 1 and emits
//   a single structured `failure` error log with the correct `stage`
//   classification (input-validation / azure-api / claude-api / comment-post /
//   deadline-exceeded).
// - Req 7.3: same CORRELATION_ID re-run MUST NOT post a duplicate comment.
//   The (h) early-preflight test asserts the orchestrator short-circuits
//   before any Claude / iteration / changes call; the (i) post-race test
//   asserts the defense-in-depth recheck inside `threadPoster.post` catches
//   a race that lands between the early preflight and the POST.
// - Req 9.1: orchestrator-level integration coverage with the public DI seam.
//
// Test layout:
//   (a) env-validator      → input-validation
//   (b) secret-load        → input-validation
//   (c) preflight 401      → azure-api / subStage: 'preflight'
//   (d) iteration-not-found → azure-api / subStage: 'iteration-not-found'
//   (e) Claude 401         → claude-api
//   (f) thread POST 5xx    → comment-post
//   (g) deadline exceeded  → deadline-exceeded
//   (h) early preflight marker hit → exit 0, downstream calls never fire
//   (i) post-time race     → exit 0, success_duplicate log

import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AzureClientError,
  type AzureDevOpsClient,
  type IterationChangesResult,
} from './azure-devops-client.js';
import type { ItemContent, Iteration, PullRequestSummary, Thread } from './azure-devops-types.js';
import {
  ClaudePermanentError,
  type ClaudeReviewer,
  type ClaudeReviewResult,
} from './claude-reviewer.js';
import { main } from './index.js';
import type { Logger } from './logger.js';
import { createPrThreadPoster, type PostResult, type PrThreadPoster } from './pr-thread-poster.js';

const SOURCE_COMMIT = 'sha-source-fail-001';
const TARGET_COMMIT = 'sha-target-fail-000';
const CORRELATION_ID = 'corr-fail-2026-001';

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
    title: 'feat: failure path test',
    sourceRefName: 'refs/heads/feature',
    targetRefName: 'refs/heads/main',
  };
}

function makeIteration(sourceCommitId: string = SOURCE_COMMIT): Iteration {
  return {
    id: 1,
    sourceRefCommit: { commitId: sourceCommitId },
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

function createMockClaude(overrides?: { reviewImpl?: () => Promise<ClaudeReviewResult> }): {
  reviewer: ClaudeReviewer;
  reviewFn: ReturnType<typeof vi.fn>;
} {
  const reviewFn = vi.fn(
    overrides?.reviewImpl ??
      (async (): Promise<ClaudeReviewResult> => ({
        text: 'review body',
        usage: { input_tokens: 50, output_tokens: 25 },
        model: 'claude-sonnet-4-6',
      })),
  );
  return { reviewer: { review: reviewFn } as ClaudeReviewer, reviewFn };
}

/**
 * Build a Poster stub when a test wants to inject a synthetic preflight /
 * post failure WITHOUT going through `createPrThreadPoster`'s real internal
 * preflight. Used for scenario (c) and (f).
 */
function createStubPoster(overrides: {
  preflight?: () => Promise<Thread | null>;
  post?: () => Promise<PostResult>;
}): {
  poster: PrThreadPoster;
  fns: {
    findExistingThreadForCorrelation: ReturnType<typeof vi.fn>;
    post: ReturnType<typeof vi.fn>;
  };
} {
  const fns = {
    findExistingThreadForCorrelation: vi.fn(overrides.preflight ?? (async () => null)),
    post: vi.fn(overrides.post ?? (async () => ({ posted: true, threadId: 1234 }) as PostResult)),
  };
  const poster: PrThreadPoster = {
    findExistingThreadForCorrelation:
      fns.findExistingThreadForCorrelation as PrThreadPoster['findExistingThreadForCorrelation'],
    post: fns.post as PrThreadPoster['post'],
  };
  return { poster, fns };
}

function findFailureCall(calls: CapturedCall[]): CapturedCall | undefined {
  return calls.find((c) => c.method === 'error' && c.message === 'failure');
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

describe('index.failure-paths — per-stage failure classification', () => {
  // -------------------------------------------------------------------------
  // (a) env-validator → stage: 'input-validation'
  // -------------------------------------------------------------------------
  it('(a) env-validator failure → exit 1 + stage="input-validation"', async () => {
    // NOTE: The orchestrator only adopts `deps.logger` AFTER `parseWorkerEnv`
    // succeeds (see index.ts: `logger = deps.logger ?? createLogger(...)` runs
    // AFTER `parseWorkerEnv(env)`). When env validation fails we therefore have
    // to capture the failure log from `process.stdout` directly — that's where
    // the fallback `createLogger({ correlationId: 'unknown' })` writes.
    const { logger, calls } = captureLogger();
    const { client } = createMockAzureClient();
    const { reviewer } = createMockClaude();
    // Missing PR_ID → parseWorkerEnv throws EnvValidationError.
    const env = { ...validEnv() };
    delete env.PR_ID;

    const stdoutLines: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    // Replace write directly — vi.spyOn on process.stdout has shown flaky
    // behavior on Node 24 where the mock implementation isn't always invoked.
    // A direct property override is simpler and unambiguous.
    process.stdout.write = ((chunk: unknown): boolean => {
      if (typeof chunk === 'string') {
        stdoutLines.push(chunk);
      } else if (chunk instanceof Uint8Array) {
        stdoutLines.push(Buffer.from(chunk).toString('utf8'));
      }
      return true;
    }) as typeof process.stdout.write;

    const threadPoster = createPrThreadPoster({ azureClient: client, logger });
    let code: number;
    try {
      code = await main({
        env,
        logger,
        ssmClient: new SSMClient({}),
        createAzureClient: () => client,
        createClaudeClient: () => reviewer,
        createThreadPoster: () => threadPoster,
      });
    } finally {
      process.stdout.write = originalWrite;
    }

    expect(code).toBe(1);
    // The injected logger may or may not see this failure (it doesn't, because
    // env validation runs before the logger is adopted). Either the captured
    // logger array OR the stdout fallback line MUST contain the failure record
    // with `stage: 'input-validation'`.
    const failureFromInjected = findFailureCall(calls);
    // The logger's payload spreads user fields after the positional `message`
    // arg, so a `failLogger.error('failure', { message: errMsg, stage, ... })`
    // call produces `{ level: 'error', message: errMsg, stage, ... }` —
    // i.e. the `message` field is the original error message, NOT the
    // literal 'failure'. We therefore key off `level === 'error'` and
    // `stage === 'input-validation'`.
    const failureFromStdout = stdoutLines
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return undefined;
        }
      })
      .find(
        (parsed) =>
          parsed !== undefined &&
          parsed.level === 'error' &&
          (parsed as { stage?: unknown }).stage === 'input-validation',
      );
    expect(failureFromInjected ?? failureFromStdout).toBeDefined();
    const failureFields =
      failureFromInjected?.fields ?? (failureFromStdout as Record<string, unknown> | undefined);
    expect(failureFields).toMatchObject({
      stage: 'input-validation',
      errorName: 'EnvValidationError',
    });
  });

  // -------------------------------------------------------------------------
  // (b) secret-load → stage: 'input-validation'
  // -------------------------------------------------------------------------
  it('(b) secret-load empty SSM value → exit 1 + stage="input-validation"', async () => {
    const { logger, calls } = captureLogger();
    const { client } = createMockAzureClient();
    const { reviewer } = createMockClaude();
    const threadPoster = createPrThreadPoster({ azureClient: client, logger });

    // Overwrite the PAT param mock with an empty Value, simulating an
    // operator who created the parameter but left it blank.
    ssmMock.reset();
    ssmMock.on(GetParameterCommand, { Name: PAT_PARAM_NAME }).resolves({
      Parameter: { Name: PAT_PARAM_NAME, Value: '', Type: 'SecureString' },
    });
    ssmMock.on(GetParameterCommand, { Name: ANTHROPIC_PARAM_NAME }).resolves({
      Parameter: { Name: ANTHROPIC_PARAM_NAME, Value: 'dummy-key', Type: 'SecureString' },
    });

    const code = await main({
      env: validEnv(),
      logger,
      ssmClient: new SSMClient({}),
      createAzureClient: () => client,
      createClaudeClient: () => reviewer,
      createThreadPoster: () => threadPoster,
    });

    expect(code).toBe(1);
    const failure = findFailureCall(calls);
    expect(failure).toBeDefined();
    expect(failure?.fields).toMatchObject({
      stage: 'input-validation',
      errorName: 'SecretNotConfiguredError',
    });
  });

  // -------------------------------------------------------------------------
  // (c) preflight 401 → stage: 'azure-api', subStage: 'preflight'
  // -------------------------------------------------------------------------
  it('(c) preflight 401 → exit 1 + stage="azure-api" + subStage="preflight"', async () => {
    const { logger, calls } = captureLogger();
    const { client, fns: azFns } = createMockAzureClient();
    const { reviewer, reviewFn } = createMockClaude();
    // Stub poster that synthesizes a 401 from the preflight call. The
    // orchestrator tags the failure with `subStage: 'preflight'` because
    // `currentSubStage === 'preflight'` when the error was raised.
    const authError = new AzureClientError('azure auth failure (401) on listThreads', 401, 'auth');
    const { poster, fns: posterFns } = createStubPoster({
      preflight: async () => {
        throw authError;
      },
    });

    const code = await main({
      env: validEnv(),
      logger,
      ssmClient: new SSMClient({}),
      createAzureClient: () => client,
      createClaudeClient: () => reviewer,
      createThreadPoster: () => poster,
    });

    expect(code).toBe(1);
    expect(posterFns.findExistingThreadForCorrelation).toHaveBeenCalledTimes(1);
    // Nothing past the preflight should have run.
    expect(azFns.getPullRequest).not.toHaveBeenCalled();
    expect(azFns.listIterations).not.toHaveBeenCalled();
    expect(reviewFn).not.toHaveBeenCalled();
    expect(posterFns.post).not.toHaveBeenCalled();

    const failure = findFailureCall(calls);
    expect(failure).toBeDefined();
    expect(failure?.fields).toMatchObject({
      stage: 'azure-api',
      subStage: 'preflight',
      errorName: 'AzureClientError',
    });
  });

  // -------------------------------------------------------------------------
  // (d) iteration-not-found → stage: 'azure-api', subStage: 'iteration-not-found'
  // -------------------------------------------------------------------------
  it('(d) iteration-not-found → exit 1 + subStage="iteration-not-found"', async () => {
    const { logger, calls } = captureLogger();
    const { client, fns: azFns } = createMockAzureClient({
      listIterations: async () => [
        makeIteration('sha-other-commit-1'),
        makeIteration('sha-other-commit-2'),
      ],
    });
    const { reviewer, reviewFn } = createMockClaude();
    const threadPoster = createPrThreadPoster({ azureClient: client, logger });

    const code = await main({
      env: validEnv(),
      logger,
      ssmClient: new SSMClient({}),
      createAzureClient: () => client,
      createClaudeClient: () => reviewer,
      createThreadPoster: () => threadPoster,
    });

    expect(code).toBe(1);
    // listIterations was called, but nothing past iteration matching ran.
    expect(azFns.getPullRequest).toHaveBeenCalledTimes(1);
    expect(azFns.listIterations).toHaveBeenCalledTimes(1);
    expect(azFns.getIterationChanges).not.toHaveBeenCalled();
    expect(azFns.getItem).not.toHaveBeenCalled();
    expect(reviewFn).not.toHaveBeenCalled();
    expect(azFns.postThread).not.toHaveBeenCalled();

    const failure = findFailureCall(calls);
    expect(failure).toBeDefined();
    expect(failure?.fields).toMatchObject({
      stage: 'azure-api',
      subStage: 'iteration-not-found',
      errorName: 'AzureClientError',
    });
  });

  // -------------------------------------------------------------------------
  // (e) Claude 401 → stage: 'claude-api'
  // -------------------------------------------------------------------------
  it('(e) Claude 401 → exit 1 + stage="claude-api"', async () => {
    const { logger, calls } = captureLogger();
    const { client, fns: azFns } = createMockAzureClient();
    const claudeError = new ClaudePermanentError(
      'Claude API permanent error (status 401)',
      401,
      'authentication_error',
    );
    const { reviewer, reviewFn } = createMockClaude({
      reviewImpl: async () => {
        throw claudeError;
      },
    });
    const threadPoster = createPrThreadPoster({ azureClient: client, logger });

    const code = await main({
      env: validEnv(),
      logger,
      ssmClient: new SSMClient({}),
      createAzureClient: () => client,
      createClaudeClient: () => reviewer,
      createThreadPoster: () => threadPoster,
    });

    expect(code).toBe(1);
    expect(reviewFn).toHaveBeenCalledTimes(1);
    // No post should have occurred when the review call failed.
    expect(azFns.postThread).not.toHaveBeenCalled();

    const failure = findFailureCall(calls);
    expect(failure).toBeDefined();
    expect(failure?.fields).toMatchObject({
      stage: 'claude-api',
      errorName: 'ClaudePermanentError',
    });
  });

  // -------------------------------------------------------------------------
  // (f) thread POST 5xx exhausted → stage: 'comment-post'
  // -------------------------------------------------------------------------
  it('(f) thread POST 5xx exhausted → exit 1 + stage="comment-post"', async () => {
    const { logger, calls } = captureLogger();
    const { client, fns: azFns } = createMockAzureClient();
    const { reviewer, reviewFn } = createMockClaude();
    // Stub the poster so the post step throws a transient AzureClientError —
    // the same shape `azureClient.postThread` would throw after exhausting
    // 5xx retries. The orchestrator sets `currentSubStage = 'comment-post'`
    // right before invoking `threadPoster.post`, which causes the failure
    // log to surface `stage: 'comment-post'`.
    const postError = new AzureClientError(
      'azure transient failure (500) on postThread',
      500,
      'transient',
      4,
    );
    const { poster, fns: posterFns } = createStubPoster({
      preflight: async () => null,
      post: async () => {
        throw postError;
      },
    });

    const code = await main({
      env: validEnv(),
      logger,
      ssmClient: new SSMClient({}),
      createAzureClient: () => client,
      createClaudeClient: () => reviewer,
      createThreadPoster: () => poster,
    });

    expect(code).toBe(1);
    expect(reviewFn).toHaveBeenCalledTimes(1);
    expect(posterFns.post).toHaveBeenCalledTimes(1);
    expect(azFns.postThread).not.toHaveBeenCalled();

    const failure = findFailureCall(calls);
    expect(failure).toBeDefined();
    expect(failure?.fields).toMatchObject({
      stage: 'comment-post',
      errorName: 'AzureClientError',
    });
  });

  // -------------------------------------------------------------------------
  // (g) deadline exceeded → stage: 'deadline-exceeded'
  // -------------------------------------------------------------------------
  it('(g) deadline exceeded → exit 1 + stage="deadline-exceeded"', async () => {
    const { logger, calls } = captureLogger();
    const { client } = createMockAzureClient();
    const { reviewer } = createMockClaude();
    const threadPoster = createPrThreadPoster({ azureClient: client, logger });
    // CODEBUILD_START_TIME = 10 minutes ago → deadlineEpochMs is in the past →
    // createDeadlineGuard throws DeadlineExceededError immediately.
    const env = {
      ...validEnv(),
      CODEBUILD_START_TIME: String(Date.now() - 600_000),
    };

    const code = await main({
      env,
      logger,
      ssmClient: new SSMClient({}),
      createAzureClient: () => client,
      createClaudeClient: () => reviewer,
      createThreadPoster: () => threadPoster,
    });

    expect(code).toBe(1);
    const failure = findFailureCall(calls);
    expect(failure).toBeDefined();
    expect(failure?.fields).toMatchObject({
      stage: 'deadline-exceeded',
      errorName: 'DeadlineExceededError',
    });
  });

  // -------------------------------------------------------------------------
  // (h) early preflight marker hit → exit 0, downstream calls never fire
  // -------------------------------------------------------------------------
  it('(h) early preflight marker hit → exit 0, no downstream calls', async () => {
    const { logger, calls } = captureLogger();
    // Real azureClient stub returning a thread that carries the marker for
    // OUR correlationId. Real poster runs the marker scan and returns a
    // non-null Thread → orchestrator short-circuits.
    const existingThread: Thread = {
      id: 7777,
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
    const { client, fns: azFns } = createMockAzureClient({
      listThreads: async () => [existingThread],
    });
    const { reviewer, reviewFn } = createMockClaude();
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
    // Task 4.2 strict requirement: NONE of these downstream adapters may
    // be invoked when the preflight short-circuit fires. We assert
    // `toHaveBeenCalledTimes(0)` rather than `not.toHaveBeenCalled()` for
    // belt-and-braces clarity per the task spec.
    expect(reviewFn).toHaveBeenCalledTimes(0);
    expect(azFns.getPullRequest).toHaveBeenCalledTimes(0);
    expect(azFns.getIterationChanges).toHaveBeenCalledTimes(0);
    // No postThread call either.
    expect(azFns.postThread).toHaveBeenCalledTimes(0);
    // listThreads was called once (the preflight) — no post-time recheck.
    expect(azFns.listThreads).toHaveBeenCalledTimes(1);

    // Duplicate-suppression info log carries threadId + correlationId.
    const duplicate = calls.find((c) => c.message === 'duplicate_suppressed');
    expect(duplicate).toBeDefined();
    expect(duplicate?.fields).toMatchObject({
      threadId: existingThread.id,
      correlationId: CORRELATION_ID,
    });
    // No failure log on the success-by-suppression path.
    expect(findFailureCall(calls)).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // (i) post-time preflight race → exit 0 + success_duplicate log
  // -------------------------------------------------------------------------
  it('(i) post-time preflight race → exit 0, success_duplicate log, postThread NOT called', async () => {
    const { logger, calls } = captureLogger();
    // Two consecutive listThreads calls return different values:
    //   1st (early preflight)  → []          → orchestrator proceeds
    //   2nd (post-time recheck inside threadPoster.post) → thread with marker
    // Claude succeeds in between, so the orchestrator does generate review
    // text, but the post-time recheck catches the race and returns
    // `{ posted: false, reason: 'duplicate-suppressed', existingThreadId }`.
    const raceThread: Thread = {
      id: 8888,
      comments: [
        {
          id: 99,
          parentCommentId: 0,
          content: `racing reviewer\n<!-- pr-review-worker:correlation-id=${CORRELATION_ID} -->`,
          commentType: 1,
        },
      ],
      status: 1,
    };
    const listThreadsFn = vi
      .fn<() => Promise<Thread[]>>()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([raceThread]);
    const { client, fns: azFns } = createMockAzureClient({
      listThreads: listThreadsFn as AzureDevOpsClient['listThreads'],
    });
    const { reviewer, reviewFn } = createMockClaude();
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
    // Claude DID run (early preflight was negative).
    expect(reviewFn).toHaveBeenCalledTimes(1);
    // listThreads ran twice (once for each preflight).
    expect(azFns.listThreads).toHaveBeenCalledTimes(2);
    // postThread was NOT called — the post-time race detection suppressed it.
    expect(azFns.postThread).toHaveBeenCalledTimes(0);

    // The success_duplicate info log carries existingThreadId + correlationId.
    const successDup = calls.find((c) => c.message === 'success_duplicate');
    expect(successDup).toBeDefined();
    expect(successDup?.fields).toMatchObject({
      existingThreadId: raceThread.id,
      correlationId: CORRELATION_ID,
    });
    // No regular `success` log on this path.
    expect(calls.find((c) => c.message === 'success')).toBeUndefined();
    // No failure log either.
    expect(findFailureCall(calls)).toBeUndefined();
  });
});
