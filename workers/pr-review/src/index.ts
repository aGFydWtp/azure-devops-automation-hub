// Orchestrator entry point for `@event-router/pr-review-worker`.
//
// Wires together the (already approved) building blocks:
//   env-validator → logger → deadline → secret-loader →
//   azure-devops-client → pr-thread-poster (preflight) → getPullRequest →
//   listIterations → getIterationChanges → noise-filter → diff-builder →
//   truncation → prompt-builder → claude-reviewer → pr-thread-poster (post).
//
// Boundary: workers/pr-review/src/index.ts (task 4.1).
//
// Requirements covered: 1.1, 1.2, 1.5, 1.6, 2.4, 2.5, 3.2, 7.1, 8.2, 8.3, 8.6
//
// Spec anchors:
// - requirements.md Req 1.1 / 1.2: created / updated event → fetch PR + diff →
//   Claude review → post a single PR comment thread.
// - requirements.md Req 1.5: 5-minute deadline. Deadline = CODEBUILD_START_TIME
//   + 300_000 ms. AbortSignal threaded through SSM / Azure / Claude calls;
//   `checkpoint('worker-start', 60_000)` is the first synchronous gate so we
//   bail out cleanly when the buildspec install/build phases already burned
//   most of the budget.
// - requirements.md Req 1.6: PAT / API key / build IDs MUST NOT appear in PR
//   comment bodies. The orchestrator never passes secret values to
//   `prThreadPoster.post`; the logger redaction in `logger.ts` is a second
//   line of defense.
// - requirements.md Req 2.4 / 2.5: no Webhook reception in this worker, no
//   independent dedup store. Idempotency is the marker-scan in
//   `pr-thread-poster` ONLY (preflight + post-recheck).
// - requirements.md Req 3.2: diff is read at `SOURCE_COMMIT`. The orchestrator
//   picks the iteration whose `sourceRefCommit.commitId === input.sourceCommit`
//   and threads the matched `iteration.sourceRefCommit.commitId` /
//   `iteration.targetRefCommit.commitId` into `buildFileDiffs`.
// - requirements.md Req 7.1: recoverable failures exit non-zero (CodeBuild
//   FAILED state). `main` returns 1 on any caught error; the top-level entry
//   point translates that to `process.exit(1)`.
// - requirements.md Req 8.2: invocation_start log includes eventType,
//   organization, project, repositoryId, pullRequestId, sourceCommit, and the
//   optional mergeCommitId.
// - requirements.md Req 8.3: every stage emits `logger.stage(name, durationMs,
//   { status })` so dashboards aggregate per-stage timing without parsing
//   message strings.
// - requirements.md Req 8.6: CloudWatch Logs is the primary observation point —
//   every log line goes through the JSON-line logger; no console.log.
//
// Design notes / rationale:
//
//  * Dependency injection via `OrchestratorDeps`. `main()` accepts a partial
//    deps object so unit tests can swap out: env, logger, SSM client, factory
//    functions for Azure / Claude / poster, and the env-name resolution. In
//    production the entry point calls `main()` with no args and every
//    dependency defaults to the real implementation.
//
//  * `main()` returns the intended `process.exit` code (0 | 1) rather than
//    calling `process.exit` directly. This keeps tests deterministic — they
//    can `expect(code).toBe(1)` without intercepting `process.exit`.
//
//  * `env-validator` and downstream Azure client/poster keys share the
//    `pullRequestId` contract, keeping the PR id field name stable through the
//    pipeline.
//
//  * SSM paths are hardcoded inline (not imported from `infra/cdk`) because
//    the worker tsconfig scopes to `./src/**` and pulling in a cross-package
//    import would entangle the worker build with the CDK package. The
//    canonical SoT for these paths lives in
//    `infra/cdk/src/lib/shared/ssm-paths.ts` (`SsmPaths.prReviewPatPath`,
//    `SsmPaths.prReviewAnthropicKeyPath`); any change there MUST be mirrored
//    here.
//
//  * The top-level entry point is gated by `import.meta.url === \`file://...\``
//    so importing this module from tests does NOT call `main()` as a side
//    effect of the import. This is the standard ESM "is this the entry
//    point?" idiom.

import { SSMClient } from '@aws-sdk/client-ssm';

import {
  AzureClientError,
  type AzureDevOpsClient,
  createAzureDevOpsClient,
} from './azure-devops-client.js';
import {
  ClaudePermanentError,
  type ClaudeReviewer,
  ClaudeTransientError,
  createClaudeReviewer,
} from './claude-reviewer.js';
import { createDeadlineGuard, DeadlineExceededError } from './deadline.js';
import { buildFileDiffs } from './diff-builder.js';
import { EnvValidationError, parseWorkerEnv } from './env-validator.js';
import { createLogger, type Logger } from './logger.js';
import { filterIterationChanges } from './noise-filter.js';
import { createPrThreadPoster, type PrKey, type PrThreadPoster } from './pr-thread-poster.js';
import { buildPrompt } from './prompt-builder.js';
import { createSecretLoader, SecretNotConfiguredError } from './secret-loader.js';
import { applyTruncation } from './truncation.js';

/**
 * Hardcoded SSM SecureString paths for this worker. The canonical builders
 * live in `infra/cdk/src/lib/shared/ssm-paths.ts`:
 *   - `SsmPaths.prReviewPatPath(env)`          → `/event-router/{env}/workers/pr-review/azure-devops-pat`
 *   - `SsmPaths.prReviewAnthropicKeyPath(env)` → `/event-router/{env}/workers/pr-review/anthropic-api-key`
 * Mirrored here (rather than imported) because the worker tsconfig scopes to
 * `./src/**` and would otherwise pull the entire CDK package into the worker
 * build. ANY change in `ssm-paths.ts` MUST be applied here too.
 */
function prReviewPatPath(envName: string): string {
  return `/event-router/${envName}/workers/pr-review/azure-devops-pat`;
}
function prReviewAnthropicKeyPath(envName: string): string {
  return `/event-router/${envName}/workers/pr-review/anthropic-api-key`;
}

/**
 * Injection seam for unit tests. In production every field is omitted and
 * the orchestrator falls through to real implementations. Tests supply only
 * what they need to mock.
 */
export interface OrchestratorDeps {
  /** Replaces `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Logger override — when omitted a JSON-line logger is built bound to
   *  `correlationId` from the validated env. */
  logger?: Logger;
  /** SSM client override — when omitted a real `SSMClient` is constructed
   *  with default region/credentials. */
  ssmClient?: SSMClient;
  /** Factory for the Azure DevOps client (lets tests inject mocks). */
  createAzureClient?: (deps: {
    pat: string;
    logger: Logger;
    signal: AbortSignal;
  }) => AzureDevOpsClient;
  /** Factory for the Claude reviewer (lets tests inject mocks). */
  createClaudeClient?: (deps: { apiKey: string; logger: Logger }) => ClaudeReviewer;
  /** Factory for the PR thread poster (lets tests inject mocks). */
  createThreadPoster?: (deps: { azureClient: AzureDevOpsClient; logger: Logger }) => PrThreadPoster;
  /** Env name used to format SSM SecureString paths. Defaults to
   *  `env.ENV` then `'dev'`. */
  envName?: string;
}

/**
 * Orchestrator entry. Returns the intended process exit code: `0` on success
 * or duplicate suppression, `1` on any caught failure. The caller (the
 * top-level `if (import.meta.url ...)` block) is responsible for translating
 * the return value into `process.exit`.
 */
export async function main(deps: OrchestratorDeps = {}): Promise<number> {
  // `logger` is hoisted so the catch block can use it. Until `parseWorkerEnv`
  // succeeds we don't have a correlationId, so we lazily construct an
  // "unknown" logger in the catch path if needed.
  let logger: Logger | undefined;
  // Hoist the deadline guard so the success / failure paths can both call
  // `dispose()` without re-evaluating which branch ran.
  let deadlineDispose: (() => void) | undefined;
  // Tracks the orchestrator-defined "where am I" pointer for failure logs.
  // The catch block prefers this when the thrown error's category is too
  // generic to derive the subStage from (e.g., a transient `AzureClientError`
  // from the preflight call should log `subStage: 'preflight'`, NOT
  // `subStage: 'transient'`).
  let currentSubStage: string | undefined;

  try {
    // ---- (1) Env validation ------------------------------------------------
    const env = deps.env ?? process.env;
    const envValidationStartedAt = Date.now();
    const input = parseWorkerEnv(env);

    // ---- (2) Logger --------------------------------------------------------
    logger = deps.logger ?? createLogger({ correlationId: input.correlationId });

    // ---- (3) invocation_start log (Req 8.2) -------------------------------
    logger.info('invocation_start', {
      eventType: input.eventType,
      organization: input.azureOrg,
      project: input.azureProject,
      repositoryId: input.repositoryId,
      pullRequestId: input.pullRequestId,
      sourceCommit: input.sourceCommit,
      ...(input.mergeCommit !== undefined ? { mergeCommitId: input.mergeCommit } : {}),
    });
    logger.stage('env-validator', Date.now() - envValidationStartedAt, { status: 'ok' });

    // ---- (4) Deadline guard (Req 1.5) -------------------------------------
    const deadlineEpochMs = input.codebuildStartTimeMs + 300_000;
    const deadline = createDeadlineGuard({ deadlineEpochMs });
    deadlineDispose = deadline.dispose;

    // ---- (5) Worker-start checkpoint -------------------------------------
    // Cheap synchronous gate: if the buildspec install/build phases consumed
    // most of the budget already, refuse to start before issuing any network
    // call.
    deadline.checkpoint('worker-start', 60_000);

    // ---- (6) Secret loader (SSM SecureString) ----------------------------
    const envName = deps.envName ?? env.ENV ?? 'dev';
    const ssmClient = deps.ssmClient ?? new SSMClient({});
    const secretLoader = createSecretLoader({
      ssmClient,
      patParameterName: prReviewPatPath(envName),
      anthropicKeyParameterName: prReviewAnthropicKeyPath(envName),
      signal: deadline.signal,
      logger,
    });
    const secretLoadStartedAt = Date.now();
    const secrets = await secretLoader.load();
    logger.stage('secret-load', Date.now() - secretLoadStartedAt, { status: 'ok' });

    // ---- (7) Azure DevOps client init ------------------------------------
    // PAT is forwarded as constructor arg, never logged, never written to
    // `process.env`.
    const azureClient = (deps.createAzureClient ?? createAzureDevOpsClient)({
      pat: secrets.azureDevOpsPat,
      logger,
      signal: deadline.signal,
    });

    const prKey: PrKey = {
      organization: input.azureOrg,
      project: input.azureProject,
      repositoryId: input.repositoryId,
      pullRequestId: input.pullRequestId,
    };

    // Build the Claude reviewer + thread poster eagerly so they share the
    // same Azure client + signal.
    const claudeReviewer = (deps.createClaudeClient ?? createClaudeReviewer)({
      apiKey: secrets.anthropicApiKey,
      logger,
    });
    const threadPoster = (deps.createThreadPoster ?? createPrThreadPoster)({
      azureClient,
      logger,
    });

    // ---- (8) Preflight: short-circuit if a marker already exists ----------
    // Req 2.4 / 2.5 + 7.3: idempotency is the marker-scan only. We MUST do
    // this BEFORE any Claude / iteration / changes / diff call so a replay
    // doesn't burn budget regenerating the review.
    currentSubStage = 'preflight';
    const preflightStartedAt = Date.now();
    const existing = await threadPoster.findExistingThreadForCorrelation({
      prKey,
      correlationId: input.correlationId,
    });
    logger.stage('preflight', Date.now() - preflightStartedAt, {
      status: existing === null ? 'miss' : 'duplicate',
      ...(existing !== null ? { threadId: existing.id } : {}),
    });
    if (existing !== null) {
      logger.info('duplicate_suppressed', {
        threadId: existing.id,
        correlationId: input.correlationId,
        durationMs: Date.now() - preflightStartedAt,
      });
      deadline.dispose();
      return 0;
    }

    // ---- (9) Get PR metadata ----------------------------------------------
    currentSubStage = 'pr-meta';
    const prStartedAt = Date.now();
    const pr = await azureClient.getPullRequest(prKey);
    logger.stage('pr-meta', Date.now() - prStartedAt, { status: 'ok' });

    // ---- (10) List iterations + match by sourceCommit ---------------------
    // `Iteration.sourceRefCommit` is a `GitCommitRef` object (azure-devops-types
    // schema). Bare-string `sourceRefCommit` values throw at the zod-parse
    // stage inside `listIterations`, surfacing as `AzureClientError(category:
    // 'parse-error')`.
    currentSubStage = 'iterations';
    const iterationsStartedAt = Date.now();
    const iterations = await azureClient.listIterations(prKey);
    logger.stage('iterations', Date.now() - iterationsStartedAt, {
      status: 'ok',
      iterationCount: iterations.length,
    });

    const iteration = iterations.find((it) => it.sourceRefCommit.commitId === input.sourceCommit);
    if (iteration === undefined) {
      // Req 3.2: SOURCE_COMMIT must match one iteration. No match → terminal
      // error (no retry — the commit either really doesn't exist on the PR
      // yet, or there's a contract mismatch with the upstream dispatcher).
      throw new AzureClientError(
        `No iteration found for sourceCommit=${input.sourceCommit} on PR ${prKey.pullRequestId} (iterations=${iterations.length})`,
        null,
        'iteration-not-found',
      );
    }

    // ---- (11) Get iteration changes (paginated internally) ---------------
    currentSubStage = 'changes';
    const changesStartedAt = Date.now();
    const changesResult = await azureClient.getIterationChanges(prKey, iteration.id);
    logger.stage('changes', Date.now() - changesStartedAt, {
      status: 'ok',
      pagesFetched: changesResult.pagesFetched,
      totalEntriesFetched: changesResult.totalEntriesFetched,
      apiPageLimitReached: changesResult.apiPageLimitReached,
    });

    // ---- (12) Noise filter (path-stage exclusion + file cap) -------------
    const filtered = filterIterationChanges([...changesResult.changeEntries]);

    // ---- (13) Build per-file diffs (resolver-driven, parallel) -----------
    // `iteration.targetRefCommit.commitId` is the BASE side (the merge-base /
    // pre-update state of the target branch). `iteration.sourceRefCommit
    // .commitId` is the TARGET side (the new commit we're reviewing).
    const repoKey = {
      organization: input.azureOrg,
      project: input.azureProject,
      repositoryId: input.repositoryId,
    };
    currentSubStage = 'items';
    const buildDiffStartedAt = Date.now();
    const fileDiffs = await buildFileDiffs({
      // The noise-filter return type is the wider `IterationChangeLike`; cast
      // to the canonical `IterationChange` shape — they are structurally
      // compatible (same `item.path` / `changeType` / `originalPath` fields).
      changes: filtered.kept as Parameters<typeof buildFileDiffs>[0]['changes'],
      resolveBase: async (change) =>
        azureClient.getItem(
          repoKey,
          change.originalPath ?? change.item.path,
          iteration.targetRefCommit.commitId,
        ),
      resolveTarget: async (change) =>
        azureClient.getItem(repoKey, change.item.path, iteration.sourceRefCommit.commitId),
    });
    logger.stage('items', Date.now() - buildDiffStartedAt, {
      status: 'ok',
      requestedChanges: filtered.kept.length,
    });
    logger.stage('diff-build', 0, {
      status: 'ok',
      diffCount: fileDiffs.length,
    });

    // ---- (14) Truncation (per-file line cap + global byte cap) -----------
    const truncated = applyTruncation({
      diffs: fileDiffs,
      noiseFilterDropped: filtered.dropped,
      changesResult,
    });

    // ---- (15) Build prompt (Anthropic system + user messages) ------------
    const prompt = buildPrompt({
      pr: {
        title: pr.title,
        ...(pr.description !== undefined ? { description: pr.description } : {}),
        sourceBranch: pr.sourceRefName,
        targetBranch: pr.targetRefName,
      },
      diffs: truncated.diffs,
      truncationReport: truncated.report,
    });

    // ---- (16) Claude review ----------------------------------------------
    // Pre-call deadline gate: refuse to start a 2.5min Claude call if the
    // remaining budget is below 30s (the call will be aborted mid-flight
    // otherwise, wasting both Claude tokens and budget).
    deadline.checkpoint('claude-call', 30_000);
    currentSubStage = 'claude-call';
    const claudeStartedAt = Date.now();
    const review = await claudeReviewer.review({
      system: prompt.system,
      messages: prompt.messages,
      signal: deadline.signal,
    });
    logger.stage('claude', Date.now() - claudeStartedAt, {
      status: 'ok',
      model: review.model,
      usage: review.usage,
    });

    // ---- (17) Post thread (with defense-in-depth preflight inside) -------
    deadline.checkpoint('post-thread', 10_000);
    currentSubStage = 'comment-post';
    const postStartedAt = Date.now();
    const postResult = await threadPoster.post({
      prKey,
      reviewText: review.text,
      correlationId: input.correlationId,
    });
    logger.stage('post', Date.now() - postStartedAt, {
      status: postResult.posted ? 'posted' : 'duplicate-suppressed',
      ...(postResult.posted
        ? { threadId: postResult.threadId }
        : { existingThreadId: postResult.existingThreadId }),
    });

    // ---- (18) Success log -------------------------------------------------
    if (postResult.posted) {
      logger.info('success', {
        threadId: postResult.threadId,
        model: review.model,
        usage: review.usage,
      });
    } else {
      // Defense-in-depth race detected at post time. Treat as success — the
      // PR already has our review, no need to fail the CodeBuild.
      logger.info('success_duplicate', {
        existingThreadId: postResult.existingThreadId,
        correlationId: input.correlationId,
      });
    }

    deadline.dispose();
    return 0;
  } catch (err) {
    // ---- Failure classification (single error log per failure path) -----
    // We MUST always log SOMETHING here so CloudWatch shows the failure
    // (Req 8.6). If the env validation step failed before we built a logger,
    // construct a fallback bound to a synthetic correlationId so the line
    // still lands in CloudWatch.
    const failLogger = logger ?? createLogger({ correlationId: 'unknown' });

    const message = err instanceof Error ? err.message : String(err);
    const stack = err instanceof Error ? err.stack : undefined;
    const errorName = err instanceof Error ? err.name : 'Unknown';

    // Stage classification: maps each known error class onto the
    // observability stages the design doc defines.
    let stage: string = 'internal';
    let subStage: string | undefined;

    if (err instanceof EnvValidationError) {
      stage = 'input-validation';
    } else if (err instanceof SecretNotConfiguredError) {
      stage = 'input-validation';
      subStage = 'secret-not-configured';
    } else if (err instanceof DeadlineExceededError) {
      stage = 'deadline-exceeded';
      subStage = err.stage;
    } else if (err instanceof AzureClientError) {
      // `iteration-not-found` / `parse-error` carry definite semantics that
      // override any orchestrator-stage tag. Otherwise, when the failure
      // landed during the post-thread step, surface the top-level stage as
      // `'comment-post'` so dashboards can distinguish read-side Azure
      // failures (`stage: 'azure-api'`) from write-side comment failures
      // (`stage: 'comment-post'`). For any other Azure transport failure
      // (auth / client-error / transient / network) the top-level stage
      // stays `'azure-api'` and `currentSubStage` (set immediately before
      // the offending call) becomes the subStage so dashboards see WHICH
      // orchestrator step the transport call belonged to (preflight vs
      // get-pull-request vs list-iterations vs ...).
      if (err.category === 'iteration-not-found') {
        stage = 'azure-api';
        subStage = 'iteration-not-found';
      } else if (err.category === 'parse-error') {
        stage = 'azure-api';
        subStage = 'parse-error';
      } else if (currentSubStage === 'comment-post') {
        stage = 'comment-post';
        subStage = err.category;
      } else if (currentSubStage !== undefined) {
        stage = 'azure-api';
        subStage = currentSubStage;
      } else {
        stage = 'azure-api';
        if (err.category === 'auth') {
          subStage = 'auth';
        } else if (err.category === 'client-error') {
          subStage = 'client-error';
        } else if (err.category === 'transient') {
          subStage = 'transient';
        } else if (err.category === 'network') {
          subStage = 'network';
        }
      }
    } else if (err instanceof ClaudePermanentError) {
      stage = 'claude-api';
      subStage = 'permanent';
    } else if (err instanceof ClaudeTransientError) {
      stage = 'claude-api';
      subStage = 'transient';
    } else if (
      typeof err === 'object' &&
      err !== null &&
      'name' in err &&
      (err as { name?: unknown }).name === 'AzureClientError'
    ) {
      // Fallback for structurally-tagged Azure errors that bypassed
      // `instanceof` (e.g., re-thrown from a different module instance).
      stage = 'azure-api';
    }

    failLogger.error('failure', {
      stage,
      ...(subStage !== undefined ? { subStage } : {}),
      message,
      errorName,
      ...(stack !== undefined ? { stack } : {}),
    });

    if (deadlineDispose !== undefined) {
      try {
        deadlineDispose();
      } catch {
        // dispose() is documented as idempotent / never-throws; the
        // try/catch here is a paranoid backstop so a logger-already-logged
        // failure can't be masked by a teardown crash.
      }
    }

    return 1;
  }
}

// ---------------------------------------------------------------------------
// Top-level entry point.
//
// Only runs when this file is executed directly (e.g. `node dist/index.js`).
// When the module is imported (by unit tests), `import.meta.url` points to
// the test runner's loader for THIS file, not to `process.argv[1]`, so the
// `main()` call is skipped. This is the canonical ESM "is this file the
// CLI entry?" idiom.
// ---------------------------------------------------------------------------
const entryPath = process.argv[1];
if (entryPath !== undefined && import.meta.url === `file://${entryPath}`) {
  main().then((code) => {
    process.exit(code);
  });
}
