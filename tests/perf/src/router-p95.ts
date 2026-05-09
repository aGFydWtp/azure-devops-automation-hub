// Local performance simulation: Router synchronous-pipeline p95 under
// 100 req/min × 5 minutes of synthetic load (task 7.6).
//
// Requirements covered: 5.2, 9.1
// Boundary: tests/perf (task 7.6)
//
// Goal — measured invariants (Observable from tasks.md task 7.6 bullet 1):
//   - p95 < 3 seconds across the run.
//   - Error rate ≤ 1% (Req 9.1 budget).
//
// Why this is a *local simulation*, not a live AWS load test:
//   - The Service Hook → API Gateway → Router → SQS round-trip is dominated
//     by network + AWS-managed-service latencies that cannot be reproduced
//     on a laptop. The Req 5.2 p95 budget is enforced end-to-end in
//     production via CloudWatch ServiceLatency dashboards.
//   - The piece this perf script CAN measure deterministically is the
//     Router's SYNCHRONOUS in-process pipeline (auth → schema → route →
//     dedup → enqueue) — i.e., the only segment whose latency is owned by
//     this codebase. We exercise the real handler with the same SDK mocks
//     the integration tests use, then time `process.hrtime.bigint()` per
//     invocation. If a future change adds a blocking SSM round-trip or
//     a sync sleep, p95 here trips well below the production-budget noise
//     floor and the script exits non-zero.
//
// Structure (mirrors lambda/router/src/handler.test.ts mocking strategy):
//   1. Install in-memory Powertools idempotency mock so the wrapped enqueue
//      returns deterministically without touching DDB.
//   2. Mock SSMClient via aws-sdk-client-mock so getSecureString /
//      getString resolve in-process.
//   3. Mock SQSClient via aws-sdk-client-mock so SendMessage resolves
//      in-process.
//   4. Run N requests with unique correlationIds (each takes the happy
//      dedup-miss path — we are measuring p95, not Powertools replay).
//   5. Record per-request latency via `process.hrtime.bigint()`.
//   6. Compute p50/p95/p99/max + error count and emit a single JSON line.
//
// CLI:
//   - `tsx router-p95.ts` runs the FULL 100 req/min × 5 min schedule
//     (~ 500 requests over 5 minutes of wall clock).
//   - The smoke test (perf-smoke.test.ts) calls runRouterP95Perf with
//     iterations=100 + pacingMs=0 + silent=true and asserts p95 < 3000.

import { fileURLToPath } from 'node:url';
import { clearCaches } from '@aws-lambda-powertools/parameters';
import {
  DeleteItemCommand,
  DynamoDBClient,
  PutItemCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { mockClient } from 'aws-sdk-client-mock';

import { loadRouterApp } from './common.js';

export interface RouterPerfOptions {
  /** Total requests to issue. Default: 500 (= 100 req/min × 5 min). */
  readonly iterations?: number;
  /** Pacing between requests in ms. Default 600ms = 100/min. 0 = back-to-back. */
  readonly pacingMs?: number;
  /** Optional artificial latency injected into the SQS SendMessage stub. */
  readonly stubLatencyMs?: number;
  /** Suppress per-iteration progress + final-result stdout. */
  readonly silent?: boolean;
}

export interface RouterPerfResult {
  readonly count: number;
  readonly errors: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
  readonly minMs: number;
  readonly totalMs: number;
  readonly effectiveRpm: number;
}

const VALID_USER = 'svc-hook-user';
const VALID_PASS = 'correct-horse-battery';

function basicAuth(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`;
}

function buildPullRequestPayload(seq: number): unknown {
  // UNIQUE subscriptionId+notificationId per request → unique
  // resource-derived correlationId → dedup-miss happy path each time.
  return {
    eventType: 'git.pullrequest.created',
    subscriptionId: `perf-sub-${seq}`,
    notificationId: `perf-notif-${seq}`,
    publisherId: 'tfs',
    resource: {
      repository: {
        id: `perf-repo-${seq}`,
        project: { name: 'web-app' },
      },
      pullRequestId: 1000 + seq,
      lastMergeSourceCommit: { commitId: `perf-commit-${seq.toString(16).padStart(8, '0')}` },
    },
    resourceContainers: {
      account: { baseUrl: 'https://dev.azure.com/contoso/' },
    },
  };
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  // biome-ignore lint/style/noNonNullAssertion: sorted.length checked above.
  return sorted[idx]!;
}

async function sleep(ms: number): Promise<void> {
  if (ms <= 0) return;
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runRouterP95Perf(options: RouterPerfOptions = {}): Promise<RouterPerfResult> {
  const iterations = options.iterations ?? 500;
  const pacingMs = options.pacingMs ?? 600;
  const stubLatencyMs = options.stubLatencyMs ?? 0;
  const silent = options.silent ?? false;

  // CDK-injected env vars expected by the Router idempotency factory.
  process.env.ENVIRONMENT = process.env.ENVIRONMENT ?? 'perf';
  process.env.ROUTER_IDEMPOTENCY_TABLE_NAME =
    process.env.ROUTER_IDEMPOTENCY_TABLE_NAME ?? 'event-router-perf-idempotency';

  const sqsMock = mockClient(SQSClient);
  const ssmMock = mockClient(SSMClient);
  // Powertools persistence layer — every wrapped enqueue issues
  // PutItem (saveInProgress) → fn → UpdateItem (saveSuccess) OR
  // DeleteItem (saveError). All three are absorbed deterministically.
  const ddbRawMock = mockClient(DynamoDBClient);
  ddbRawMock.on(PutItemCommand).resolves({});
  ddbRawMock.on(UpdateItemCommand).resolves({});
  ddbRawMock.on(DeleteItemCommand).resolves({});

  ssmMock.on(GetParameterCommand).callsFake(async (input) => {
    const name = (input as { Name?: string }).Name ?? '';
    if (name.includes('shared-secret')) {
      return { Parameter: { Value: `${VALID_USER}:${VALID_PASS}`, Type: 'SecureString' } };
    }
    if (name.includes('queue') || name.includes('main/url')) {
      return { Parameter: { Value: 'https://sqs.perf.local/queue/main', Type: 'String' } };
    }
    return { Parameter: { Value: 'perf-stub-value', Type: 'String' } };
  });
  // Clear the Powertools Parameters in-memory cache so subsequent runs
  // in the same process get fresh values from the SSM mock above.
  clearCaches();

  if (stubLatencyMs > 0) {
    sqsMock.on(SendMessageCommand).callsFake(async () => {
      await sleep(stubLatencyMs);
      return { MessageId: `perf-mid-${Math.random()}` };
    });
  } else {
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'perf-mid' });
  }

  const router = await loadRouterApp();
  router._resetForTesting();
  router._resetEnqueueClient();

  const auth = basicAuth(VALID_USER, VALID_PASS);
  const latencies: number[] = [];
  let errors = 0;
  const wallStart = Date.now();

  for (let i = 0; i < iterations; i += 1) {
    const body = JSON.stringify(buildPullRequestPayload(i));
    const t0 = process.hrtime.bigint();
    try {
      const res = await router.app.request('http://perf.local/webhooks/azure-devops', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: auth,
        },
        body,
      });
      const t1 = process.hrtime.bigint();
      const ms = Number(t1 - t0) / 1e6;
      latencies.push(ms);
      if (res.status !== 200) {
        errors += 1;
      }
    } catch (err) {
      const t1 = process.hrtime.bigint();
      latencies.push(Number(t1 - t0) / 1e6);
      errors += 1;
      if (!silent) {
        // eslint-disable-next-line no-console
        console.error(`[router-p95] iteration ${i} threw:`, err);
      }
    }

    if (pacingMs > 0 && i < iterations - 1) {
      await sleep(pacingMs);
    }
  }

  const wallEnd = Date.now();
  const wallSeconds = Math.max(0.001, (wallEnd - wallStart) / 1000);

  const sorted = [...latencies].sort((a, b) => a - b);
  const result: RouterPerfResult = {
    count: latencies.length,
    errors,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: sorted[sorted.length - 1] ?? 0,
    minMs: sorted[0] ?? 0,
    totalMs: latencies.reduce((acc, v) => acc + v, 0),
    effectiveRpm: (latencies.length / wallSeconds) * 60,
  };

  if (!silent) {
    // Single-line JSON observable per task 7.6 bullet 1 ("p95" headline).
    // eslint-disable-next-line no-console
    console.log(
      JSON.stringify({
        scenario: 'router-p95',
        ok: result.errors === 0 && result.p95Ms < 3000,
        ...result,
      }),
    );
  }

  sqsMock.restore();
  ssmMock.restore();
  ddbRawMock.restore();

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
  runRouterP95Perf({})
    .then((result) => {
      const ok = result.errors === 0 && result.p95Ms < 3000;
      process.exit(ok ? 0 : 1);
    })
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error('[router-p95] fatal:', err);
      process.exit(1);
    });
}
