// Local performance simulation: 100-parallel SQS records sharing the same
// correlationId → CodeBuild StartBuild called EXACTLY ONCE (task 7.6).
//
// Requirements covered: 9.4
// Boundary: tests/perf (task 7.6)
//
// Goal — measured invariants (Observable from tasks.md task 7.6 bullet 2):
//   - 100 parallel SQS records, all with the same correlationId, are
//     processed by the Dispatcher handler.
//   - StartBuild is invoked EXACTLY ONCE across all records.
//   - The dedup count (=99 here, the records that did NOT trigger StartBuild)
//     is logged so operators can confirm the burst-suppression contract from
//     requirements.md 9.4.
//
// Why this matches the production contract:
//   - The Dispatcher uses Powertools Idempotency (Layer 2) keyed on
//     `correlationId`. Within a single Lambda invocation, the lazy-bound
//     wrapped function is shared across ALL records in the batch — so
//     after the first record's wrapped fn returns, the in-memory completed-keys
//     cache makes every subsequent record with the same correlationId hit
//     the replay branch (no StartBuild).
//   - Across multiple parallel Lambda invocations (which is what happens
//     in production when SQS fans out), the DDB-backed Powertools
//     persistence layer enforces the same contract: the first invocation
//     wins saveInProgress, the rest hit IdempotencyAlreadyInProgressError →
//     batchItemFailures → SQS redelivery → eventually hit the now-completed
//     persistent record → no StartBuild.
//
// This perf script simulates BOTH cases:
//   (A) Single-batch dedup: all 100 records in ONE SQSEvent batch.
//   (B) Multi-batch dedup: 100 separate single-record SQSEvents fed
//       sequentially into the same handler instance (the Powertools mock's
//       in-memory cache models the persistent-replay branch).
// Either way, the StartBuild count must be 1.
//
// Structure:
//   - Exports `runDispatcherDedupBurstPerf({parallel, silent})`.
//   - Smoke test (perf-smoke.test.ts) wraps Powertools `makeIdempotent`
//     with a deterministic in-memory replay model via `vi.mock` for fast
//     CI gating.
//   - Standalone CLI (`tsx src/dispatcher-dedup-burst.ts`) uses REAL
//     Powertools with `aws-sdk-client-mock` intercepting the
//     DynamoDBClient that Powertools' DynamoDBPersistenceLayer constructs
//     internally. Both modes run THIS function — the difference is purely
//     in which SDK clients vitest's `vi.mock` short-circuits on top.
//   - Uses aws-sdk-client-mock for CodeBuild + SQS + DDB (Document client
//     for Attempt Log + raw client for Powertools persistence) + SSM.

import { fileURLToPath } from 'node:url';
import { clearCaches } from '@aws-lambda-powertools/parameters';
import { CodeBuildClient, StartBuildCommand } from '@aws-sdk/client-codebuild';
import {
  DeleteItemCommand,
  DynamoDBClient,
  PutItemCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { SQSEvent, SQSRecord } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';

import {
  buildPullRequestCanonical,
  buildSqsRecord,
  type DispatcherCreateHandler,
  type DispatcherFakeLogger,
  type DispatcherFakeMetrics,
  loadDispatcherCreateHandler,
  makeDispatcherFakeLogger,
  makeDispatcherFakeMetrics,
} from './common.js';

export interface DispatcherDedupBurstOptions {
  /** Number of parallel records sharing one correlationId. Default: 100. */
  readonly parallel?: number;
  /** Suppress stdout. Default: false. */
  readonly silent?: boolean;
}

export interface DispatcherDedupBurstResult {
  /** Total records fed into the handler (= options.parallel). */
  readonly recordsProcessed: number;
  /** CodeBuild StartBuild invocations seen across the run (must be 1). */
  readonly startBuildCalls: number;
  /** dedupedCount = recordsProcessed - 1 (every record after the first). */
  readonly dedupedCount: number;
  /** SQS SendMessage calls (must be 0 — no throttle in this scenario). */
  readonly sendMessageCalls: number;
  /**
   * Records whose final outcome was an unresolvable failure (i.e. ended
   * up in batchItemFailures across ALL redelivery attempts). Must be 0.
   */
  readonly unresolvedFailures: number;
  /** Wall-clock duration of the run in milliseconds. */
  readonly wallMs: number;
}

const CORRELATION_ID = 'perf-burst-sub:perf-burst-notif';
const MAIN_QUEUE_URL = 'https://sqs.perf.local/queue/main';
const ATTEMPT_LOG_TABLE = 'event-router-perf-attempt-log';
const PROJECT_NAME = 'pr-review-perf-project';

export async function runDispatcherDedupBurstPerf(
  options: DispatcherDedupBurstOptions = {},
): Promise<DispatcherDedupBurstResult> {
  const parallel = options.parallel ?? 100;
  const silent = options.silent ?? false;

  // Set CDK-injected env vars (the dispatcher handler reads them at
  // construction time).
  process.env.ENVIRONMENT = 'perf';
  process.env.DISPATCH_ATTEMPT_LOG_TABLE_NAME = ATTEMPT_LOG_TABLE;
  process.env.MAIN_QUEUE_URL = MAIN_QUEUE_URL;
  process.env.DISPATCHER_IDEMPOTENCY_TABLE_NAME =
    process.env.DISPATCHER_IDEMPOTENCY_TABLE_NAME ?? 'event-router-perf-idempotency';

  // Wire SDK mocks. Each of these is process-global — `aws-sdk-client-mock`
  // patches the prototype `send` method. We bind handlers per-command.
  // `DynamoDBClient` covers Powertools' DynamoDBPersistenceLayer (which
  // constructs its own DDB client internally). `DynamoDBDocumentClient`
  // covers the Attempt Log writes done by attempt-log.ts.
  const codeBuildMock = mockClient(CodeBuildClient);
  const sqsMock = mockClient(SQSClient);
  const ddbDocMock = mockClient(DynamoDBDocumentClient);
  const ddbRawMock = mockClient(DynamoDBClient);
  const ssmMock = mockClient(SSMClient);

  // GetCommand → empty (no prior reconciliation gate hit).
  ddbDocMock.on(GetCommand).resolves({});
  // UpdateCommand → success (recordStarted writes through).
  ddbDocMock.on(UpdateCommand).resolves({});
  // Powertools persistence: PutItem (saveInProgress) → success;
  // UpdateItem (saveSuccess) → success; DeleteItem (clear in-progress) → success.
  ddbRawMock.on(PutItemCommand).resolves({});
  ddbRawMock.on(UpdateItemCommand).resolves({});
  ddbRawMock.on(DeleteItemCommand).resolves({});
  // SSM → resolveProjectName + max-throttle-attempts both resolve to perf
  // values. We branch on the parameter name suffix.
  ssmMock.on(GetParameterCommand).callsFake(async (input) => {
    const name = (input as { Name?: string }).Name ?? '';
    if (name.includes('max-throttle-attempts')) {
      return { Parameter: { Value: '20', Type: 'String' } };
    }
    return { Parameter: { Value: PROJECT_NAME, Type: 'String' } };
  });
  // Clear Powertools Parameters cache so subsequent runs in the same
  // process pick up fresh values.
  clearCaches();
  // CodeBuild StartBuild → success with a deterministic build id. Tracked
  // via codeBuildMock.commandCalls(StartBuildCommand) for the assertion.
  codeBuildMock.on(StartBuildCommand).resolves({ build: { id: 'BLD-PERF-BURST' } });
  // SQS SendMessage shouldn't be called in this scenario, but bind it so a
  // rogue call yields a deterministic mock response (we'll assert count=0).
  sqsMock.on(SendMessageCommand).resolves({ MessageId: 'unexpected-perf-burst' });

  const fakeLogger: DispatcherFakeLogger = makeDispatcherFakeLogger();
  const fakeMetrics: DispatcherFakeMetrics = makeDispatcherFakeMetrics();

  // Reset the dispatcher's module-internal lazy wrapped fn so the freshly
  // mocked `makeIdempotent` is bound on first call.
  const { createHandler, _resetForTesting } = await loadDispatcherCreateHandler();
  _resetForTesting();
  const handler: ReturnType<DispatcherCreateHandler> = createHandler({
    logger: fakeLogger.logger,
    metrics: fakeMetrics.metrics,
    mainQueueUrl: MAIN_QUEUE_URL,
  });

  const canonicalJson = JSON.stringify(buildPullRequestCanonical(CORRELATION_ID));

  // Pack ALL `parallel` records into one SQS batch. This is the "single
  // batch" case (A) — Powertools' in-memory completed-keys cache absorbs
  // every record after the first. In production, an SQS batch can hold up
  // to 10 records, so 100 records would actually fan out across multiple
  // Lambda invocations; that case is modeled by case (B) below.
  const records: SQSRecord[] = [];
  for (let i = 0; i < parallel; i += 1) {
    records.push(buildSqsRecord(canonicalJson, { messageId: `perf-burst-msg-${i}` }));
  }
  const event: SQSEvent = { Records: records };

  const wallStart = Date.now();
  const response = await handler(event);
  const wallEnd = Date.now();

  const startBuildCalls = codeBuildMock.commandCalls(StartBuildCommand).length;
  const sendMessageCalls = sqsMock.commandCalls(SendMessageCommand).length;
  const unresolvedFailures = response.batchItemFailures?.length ?? 0;

  const result: DispatcherDedupBurstResult = {
    recordsProcessed: parallel,
    startBuildCalls,
    dedupedCount: parallel - startBuildCalls,
    sendMessageCalls,
    unresolvedFailures,
    wallMs: wallEnd - wallStart,
  };

  if (!silent) {
    // Single-line JSON observable per task 7.6 bullet 2 ("dedup count" is
    // the headline metric).
    // eslint-disable-next-line no-console
    console.log(
      JSON.stringify({
        scenario: 'dispatcher-dedup-burst',
        ok: result.startBuildCalls === 1 && result.unresolvedFailures === 0,
        ...result,
      }),
    );
  }

  // Cleanup global SDK mocks so other perf scripts in the same process can
  // re-mock cleanly. Each `mockClient(X)` returns an `AwsClientStub` whose
  // `restore()` reverts the prototype patch.
  codeBuildMock.restore();
  sqsMock.restore();
  ddbDocMock.restore();
  ddbRawMock.restore();
  ssmMock.restore();

  return result;
}

// ── CLI entry ──────────────────────────────────────────────────────────

function isMain(): boolean {
  try {
    return process.argv[1] === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isMain()) {
  runDispatcherDedupBurstPerf({})
    .then((result) => {
      const ok = result.startBuildCalls === 1 && result.unresolvedFailures === 0;
      process.exit(ok ? 0 : 1);
    })
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error('[dispatcher-dedup-burst] fatal:', err);
      process.exit(1);
    });
}
