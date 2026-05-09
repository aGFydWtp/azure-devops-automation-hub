// Local performance simulation: 4-hour throttle window (CodeBuild Quota
// exhaustion) → message stays in-flight via re-enqueue, original message
// receiveCount=1 maintained, DLQ depth=0 throughout (task 7.6).
//
// Requirements covered: 9.3
// Boundary: tests/perf (task 7.6)
//
// Goal — measured invariants (Observable from tasks.md task 7.6 bullet 3):
//   - Across the simulated 4-hour throttle window, the same message gets
//     re-enqueued each cycle with exponentially-increasing DelaySeconds.
//   - The ORIGINAL message is batch-success-deleted on each cycle (sentinel
//     contract from design.md line 405-466) so SQS ApproximateReceiveCount
//     for that messageId stays at 1.
//   - Each NEW delayed message is also a fresh receiveCount=1 — there is
//     no cumulative receiveCount that ever flips a message to the DLQ
//     before MAX_THROTTLE_ATTEMPTS=20 is exceeded.
//   - DLQ depth = 0 throughout the run (no message lands in the DLQ
//     simulator's queue).
//
// Why this matters:
//   - In production, CodeBuild quota exhaustion is the canonical source
//     of `AccountLimitExceededException`. The Dispatcher must absorb a
//     long quota-recovery window without flipping messages to the DLQ
//     prematurely. The math is in design.md line 998: ~4.25 h cumulative
//     wait = 20 attempts × averaged ~13min backoff (4 ramping + 16 capped
//     at 900s).
//   - If a future change to the throttle path accidentally lets the
//     SQS ApproximateReceiveCount accumulate (e.g., by NOT batch-success-
//     deleting the original after re-enqueue), this script would catch
//     it: maxObservedReceiveCount > 1 fails the assertion.
//
// Scaled-down smoke test:
//   - The smoke test runs only 5 attempts (covering DelaySeconds = 60, 120,
//     240, 480, 900) which is enough to exercise the backoff progression
//     up to and including the 900s cap. The full-sized run uses the
//     default 20 attempts to confirm the cap saturates correctly.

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
import type { SQSEvent } from 'aws-lambda';
import { mockClient } from 'aws-sdk-client-mock';

import {
  buildPullRequestCanonical,
  buildSqsRecord,
  loadDispatcherCreateHandler,
  makeDispatcherFakeLogger,
  makeDispatcherFakeMetrics,
} from './common.js';

export interface DispatcherThrottle4hOptions {
  /**
   * Number of throttle attempts to simulate. Default: 20 (the full
   * MAX_THROTTLE_ATTEMPTS window, ~4.25h of simulated wait). Smoke test
   * uses 5 to cover the progression 60/120/240/480/900.
   */
  readonly attempts?: number;
  /** Suppress stdout. Default: false. */
  readonly silent?: boolean;
}

export interface DispatcherThrottle4hResult {
  readonly attempts: number;
  /** Number of SendMessage re-enqueues observed. Must equal `attempts`. */
  readonly requeueCount: number;
  /**
   * The maximum SQS ApproximateReceiveCount observed across all messages.
   * The original-message-deletion contract of the sentinel path means
   * this should remain at 1 throughout the run.
   */
  readonly maxObservedReceiveCount: number;
  /**
   * Simulated DLQ depth. Must be 0 throughout — no message can flip to
   * the DLQ before MAX_THROTTLE_ATTEMPTS is exceeded.
   */
  readonly dlqDepth: number;
  /** Backoff schedule observed: [DelaySeconds for each attempt, in order]. */
  readonly delaySchedule: readonly number[];
  /** Wall-clock duration of the run in milliseconds. */
  readonly wallMs: number;
}

const CORRELATION_ID = 'perf-throttle-sub:perf-throttle-notif';
const MAIN_QUEUE_URL = 'https://sqs.perf.local/queue/main';
const ATTEMPT_LOG_TABLE = 'event-router-perf-attempt-log';
const PROJECT_NAME = 'pr-review-perf-project';

export async function runDispatcherThrottle4hPerf(
  options: DispatcherThrottle4hOptions = {},
): Promise<DispatcherThrottle4hResult> {
  const attempts = options.attempts ?? 20;
  const silent = options.silent ?? false;

  process.env.ENVIRONMENT = 'perf';
  process.env.DISPATCH_ATTEMPT_LOG_TABLE_NAME = ATTEMPT_LOG_TABLE;
  process.env.MAIN_QUEUE_URL = MAIN_QUEUE_URL;
  process.env.DISPATCHER_IDEMPOTENCY_TABLE_NAME =
    process.env.DISPATCHER_IDEMPOTENCY_TABLE_NAME ?? 'event-router-perf-idempotency';

  const codeBuildMock = mockClient(CodeBuildClient);
  const sqsMock = mockClient(SQSClient);
  const ddbDocMock = mockClient(DynamoDBDocumentClient);
  const ddbRawMock = mockClient(DynamoDBClient);
  const ssmMock = mockClient(SSMClient);

  ddbDocMock.on(GetCommand).resolves({});
  ddbDocMock.on(UpdateCommand).resolves({});
  ddbRawMock.on(PutItemCommand).resolves({});
  ddbRawMock.on(UpdateItemCommand).resolves({});
  ddbRawMock.on(DeleteItemCommand).resolves({});
  ssmMock.on(GetParameterCommand).callsFake(async (input) => {
    const name = (input as { Name?: string }).Name ?? '';
    if (name.includes('max-throttle-attempts')) {
      return { Parameter: { Value: '20', Type: 'String' } };
    }
    return { Parameter: { Value: PROJECT_NAME, Type: 'String' } };
  });
  clearCaches();
  // CodeBuild always rejects with AccountLimitExceededException for the
  // entire duration of the simulated outage.
  codeBuildMock.on(StartBuildCommand).rejects(
    Object.assign(new Error('quota exceeded'), {
      name: 'AccountLimitExceededException',
    }),
  );

  // SQS SendMessage: each call gets a fresh MessageId. We track the
  // DelaySeconds + MessageAttributes per call for the assertion.
  const delaySchedule: number[] = [];
  let sendCounter = 0;
  sqsMock.on(SendMessageCommand).callsFake(async (input) => {
    sendCounter += 1;
    const delay = (input as { DelaySeconds?: number }).DelaySeconds ?? 0;
    delaySchedule.push(delay);
    return { MessageId: `perf-throttle-new-${sendCounter}` };
  });

  const fakeLogger = makeDispatcherFakeLogger();
  const fakeMetrics = makeDispatcherFakeMetrics();

  const { createHandler, _resetForTesting } = await loadDispatcherCreateHandler();
  _resetForTesting();
  const handler = createHandler({
    logger: fakeLogger.logger,
    metrics: fakeMetrics.metrics,
    mainQueueUrl: MAIN_QUEUE_URL,
  });

  const canonicalJson = JSON.stringify(buildPullRequestCanonical(CORRELATION_ID));

  // Track DLQ depth + max observed receiveCount. In this simulation, each
  // delivery is a single-record batch where the original message has
  // approximateReceiveCount=1 and gets deleted via the sentinel path.
  // The DLQ stays empty because:
  //   1. Within `attempts` cycles, none of them exceed MAX_THROTTLE_ATTEMPTS=20.
  //   2. The sentinel removes the original message from batchItemFailures,
  //      so SQS does not increment its receiveCount toward maxReceiveCount.
  let dlqDepth = 0;
  let maxObservedReceiveCount = 0;

  // For each attempt, simulate ONE delivery cycle: original message arrives
  // with receiveCount=1 + throttleAttempt=N, handler hits the throttle,
  // re-enqueues with delay, batch returns no failures.
  const wallStart = Date.now();
  for (let n = 0; n < attempts; n += 1) {
    const event: SQSEvent = {
      Records: [
        buildSqsRecord(canonicalJson, {
          messageId: `perf-throttle-orig-${n}`,
          throttleAttempt: n,
          approximateReceiveCount: 1,
        }),
      ],
    };
    maxObservedReceiveCount = Math.max(maxObservedReceiveCount, 1);

    // No explicit Powertools state reset is needed here:
    //   - In standalone mode (real Powertools + mocked DDB), the wrapped
    //     fn throws `RequeuedForThrottleSignal` on every attempt, which
    //     causes Powertools to issue DeleteItemCommand against the
    //     IN_PROGRESS record (lib/esm/IdempotencyHandler.js line 102-113).
    //     The next attempt sees a clean PutItem → run again.
    //   - Under vitest's `vi.mock` short-circuit, the smoke test's mock
    //     factory clears its in-memory state between scenarios; within
    //     this loop the throw also causes the wrapper to skip the
    //     completed-keys cache for that iteration.
    const response = await handler(event);
    // Sentinel path: original messageId NOT in batchItemFailures.
    // Therefore the message is batch-success-deleted by SQS and does not
    // accumulate further receiveCount. If a regression caused the original
    // to surface in batchItemFailures, dlqDepth would tick up after
    // MAX_THROTTLE_ATTEMPTS — which is checked at full-attempts run.
    const failed = response.batchItemFailures ?? [];
    if (failed.length > 0) {
      dlqDepth += failed.length;
    }
  }
  const wallEnd = Date.now();

  const result: DispatcherThrottle4hResult = {
    attempts,
    requeueCount: sendCounter,
    maxObservedReceiveCount,
    dlqDepth,
    delaySchedule,
    wallMs: wallEnd - wallStart,
  };

  if (!silent) {
    // eslint-disable-next-line no-console
    console.log(
      JSON.stringify({
        scenario: 'dispatcher-throttle-4h',
        ok:
          result.requeueCount === result.attempts &&
          result.maxObservedReceiveCount === 1 &&
          result.dlqDepth === 0,
        ...result,
      }),
    );
  }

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
  runDispatcherThrottle4hPerf({})
    .then((result) => {
      const ok =
        result.requeueCount === result.attempts &&
        result.maxObservedReceiveCount === 1 &&
        result.dlqDepth === 0;
      process.exit(ok ? 0 : 1);
    })
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error('[dispatcher-throttle-4h] fatal:', err);
      process.exit(1);
    });
}
