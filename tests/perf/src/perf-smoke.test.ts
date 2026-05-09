// Smoke gate for the three Performance / Load scripts (task 7.6).
//
// Requirements covered: 5.2, 9.1, 9.3, 9.4
// Boundary: tests/perf (task 7.6)
//
// Why a smoke test instead of running the full perf scripts in CI:
//   - Task 7.6 specifies 100 req/min × 5 min for the Router p95 measurement
//     and a 4 hour throttle window for the Dispatcher Quota simulation. Both
//     would be measured in real wall-clock time on AWS, but in CI we only
//     have local handler invocations against `aws-sdk-client-mock`. Running
//     them at full duration on a developer laptop is wasteful — the
//     Observable in tasks.md is "スクリプト実行ログで p95 / dedup count /
//     DLQ 滞留 0 が観測される", which is a *log-output* observable.
//   - The smoke test runs **scaled-down** versions of each script
//     (smaller iteration counts) so the same invariants are checked in
//     bounded test time. The full-sized scripts are still runnable via
//     `tsx src/router-p95.ts` etc. or via vitest with larger options.
//   - Each perf script exports a `runRouterP95Perf` / `runDispatcherDedupBurstPerf`
//     / `runDispatcherThrottle4hPerf` async function whose return shape is
//     the same for both scaled and full runs, so the assertions in this
//     file pin the invariants that the full-sized runs must also satisfy.
//
// Spec anchors:
// - requirements.md 5.2: 認証から HTTP 応答までの所要時間を p95 で 3 秒以内.
// - requirements.md 9.1: ピーク 100 events/min の到来時, エラー率 1% 以下.
// - requirements.md 9.3: ジョブランナーの同時実行クォータに達したとき,
//   キューで保持し、クォータ復旧後に順次起動する.
// - requirements.md 9.4: 同一 dedup キーへの大量重複到来 (バースト) を,
//   後続のジョブ起動を 1 回に抑えて吸収する.
//
// Mocking strategy:
//   - The smoke test wraps Powertools `makeIdempotent` with a deterministic
//     in-memory replay model (same pattern as
//     `lambda/dispatcher/src/handler.test.ts`). This keeps the smoke test
//     fast and free of DDB SDK round-trips for the Powertools wrapper.
//   - All other SDK boundaries (CodeBuild, SQS, SSM, DDB Document client,
//     raw DynamoDBClient for any uncovered Powertools branch) are
//     intercepted via `aws-sdk-client-mock` inside each `runXxxPerf`
//     scenario — those mocks are scenario-local.
//   - We additionally `vi.mock('./resolve-project.js', ...)` to force a
//     deterministic projectName, mirroring handler.integration.test.ts.

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ── Powertools idempotency mock (mirror of dispatcher/handler.test.ts) ──

vi.mock('@aws-lambda-powertools/idempotency', async () => {
  const actual = await vi.importActual<typeof import('@aws-lambda-powertools/idempotency')>(
    '@aws-lambda-powertools/idempotency',
  );
  // Per-key state. We expose `__resetIdempotencyMock` so the smoke test can
  // wipe completed-keys between scenarios (in particular before the
  // throttle-4h scenario which re-uses the same correlationId across
  // multiple deliveries).
  const completedKeys = new Map<string, unknown>();
  const inProgressKeys = new Set<string>();

  return {
    ...actual,
    __resetIdempotencyMock: () => {
      completedKeys.clear();
      inProgressKeys.clear();
    },
    __markInProgress: (key: string) => {
      inProgressKeys.add(key);
    },
    makeIdempotent: <Func extends (...args: unknown[]) => unknown>(
      fn: Func,
      options: {
        config?: {
          eventKeyJmesPath?: string;
          responseHook?: (response: unknown, record: unknown) => unknown;
        };
      },
    ): Func =>
      (async (input: Record<string, unknown>) => {
        const keyField = options.config?.eventKeyJmesPath ?? 'idempotencyKey';
        const key = input[keyField];
        if (typeof key !== 'string' || key.length === 0) {
          throw new Error('mock idempotency: missing key');
        }
        if (inProgressKeys.has(key)) {
          throw new actual.IdempotencyAlreadyInProgressError(`mock: in-progress for key=${key}`);
        }
        if (completedKeys.has(key)) {
          const cached = completedKeys.get(key);
          const responseHook = options.config?.responseHook;
          if (typeof responseHook === 'function') {
            return responseHook(cached ?? { outcome: 'enqueued' }, {});
          }
          return cached ?? { outcome: 'deduped' };
        }
        const result = await fn(input);
        completedKeys.set(key, result);
        return result;
      }) as Func,
  };
});

// ── Resolve-project mock (mirror of handler.integration.test.ts) ────────

vi.mock('../../../lambda/dispatcher/src/resolve-project.js', async () => {
  const actual = await vi.importActual<
    typeof import('../../../lambda/dispatcher/src/resolve-project.js')
  >('../../../lambda/dispatcher/src/resolve-project.js');
  return {
    ...actual,
    resolveProjectName: vi.fn(async () => 'pr-review-perf-project'),
  };
});

// ── Imports after mocks ─────────────────────────────────────────────────

const idempotencyModule = await import('@aws-lambda-powertools/idempotency');
const idempotencyMockApi = idempotencyModule as unknown as {
  __resetIdempotencyMock: () => void;
  __markInProgress: (key: string) => void;
};

const { runDispatcherDedupBurstPerf } = await import('./dispatcher-dedup-burst.js');
const { runDispatcherThrottle4hPerf } = await import('./dispatcher-throttle-4h.js');
const { runRouterP95Perf } = await import('./router-p95.js');

beforeEach(() => {
  idempotencyMockApi.__resetIdempotencyMock();
});

afterEach(() => {
  idempotencyMockApi.__resetIdempotencyMock();
});

afterAll(() => {
  vi.restoreAllMocks();
});

describe('perf smoke — Router p95 (Req 5.2 / 9.1)', () => {
  it('100 sequential requests against the Router handler stay under p95 < 3s with 0 errors', async () => {
    const result = await runRouterP95Perf({
      iterations: 100,
      // tight stub latency budget so this test executes in under a few
      // seconds in CI; the full-sized run uses 100 req/min cadence.
      stubLatencyMs: 0,
      pacingMs: 0,
      // silence stdout in the smoke run; the full-sized CLI invocation
      // still emits log lines for operator inspection.
      silent: true,
    });

    expect(result.count).toBe(100);
    expect(result.errors).toBe(0);
    // The 3-second budget is the requirements.md 5.2 contract; the smoke
    // test asserts the same threshold against the scaled-down run so a
    // future regression in the synchronous handler pipeline (e.g. an
    // accidental sync sleep, a blocking SSM round-trip) trips the gate
    // here before it ships.
    expect(result.p95Ms).toBeLessThan(3000);
    expect(result.p99Ms).toBeLessThan(3000);
  });
});

describe('perf smoke — Dispatcher dedup burst (Req 9.4)', () => {
  it('50 parallel SQS records sharing the same correlationId trigger StartBuild EXACTLY ONCE', async () => {
    const result = await runDispatcherDedupBurstPerf({
      parallel: 50,
      silent: true,
    });

    expect(result.recordsProcessed).toBe(50);
    // The Powertools idempotency layer (Layer 2) must absorb the burst:
    // only the first record wins the wrapped-fn lottery; the remaining 49
    // hit the completed-replay branch (or in-progress-deferred + redelivery
    // path). Either way, **CodeBuild StartBuild is called exactly once**.
    expect(result.startBuildCalls).toBe(1);
    // No record should end up in batchItemFailures permanently — the
    // sentinel/in-progress paths are absorbed by the SQS partial-batch
    // contract on the next redelivery (which the perf script simulates).
    expect(result.unresolvedFailures).toBe(0);
  });
});

describe('perf smoke — Dispatcher throttle 4h simulation (Req 9.3)', () => {
  it('5 consecutive throttle attempts (subset of the full 20-attempt 4h window) maintain receiveCount=1 + DLQ depth = 0', async () => {
    const result = await runDispatcherThrottle4hPerf({
      attempts: 5,
      silent: true,
    });

    // Each attempt re-enqueues a NEW message via SendMessage; the original
    // is removed from the batch via the sentinel path → SQS ApproximateReceiveCount
    // for the *original* message stays at 1 (it is batch-success-deleted).
    // The new delayed message has its own messageId + receiveCount=1.
    expect(result.maxObservedReceiveCount).toBe(1);
    // DLQ depth must remain 0 throughout — a throttle event must NEVER
    // bleed into the DLQ until MAX_THROTTLE_ATTEMPTS is exceeded.
    expect(result.dlqDepth).toBe(0);
    // Each attempt must have re-enqueued via SendMessage (not been swallowed).
    expect(result.requeueCount).toBe(5);
    // Backoff progression: 60, 120, 240, 480, 900 (capped) — matches
    // throttle.ts:computeDelaySeconds (design.md line 996).
    expect(result.delaySchedule).toEqual([60, 120, 240, 480, 900]);
  });
});
