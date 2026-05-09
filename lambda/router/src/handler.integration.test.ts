// Integration tests for the Router Hono pipeline (`handler.ts`) — covers the
// two cross-cutting observables that `handler.test.ts` does not assert:
//
//   (A) Determinism: a re-post with the SAME `subscriptionId:notificationId`
//       produces the SAME `correlationId` on the SQS message body. This is
//       the structural basis for the three-layer dedup contract.
//   (B) IN_PROGRESS deletion: when the Router's wrapped enqueue throws a
//       persistent SQS failure, real Powertools `makeIdempotent` issues
//       `DeleteItemCommand` against the Idempotency Table to clear the
//       IN_PROGRESS lock so the Service Hook re-send is correctly re-evaluated.
//
// The 8 HTTP outcomes (accepted / deduped / rejected:not-routed /
// rejected:auth(401) / rejected:bad-request(400) / transient-error(503 +
// `Retry-After: 30`) / bootstrap-missing(500 + `error:secret-bootstrap-missing`)
// / unhandled(500)) are already covered by `handler.test.ts` (12 cases at
// `lambda/router/src/handler.test.ts` lines 281-575). This file does NOT
// duplicate that coverage; it adds only the two cross-cutting observables.
//
// Requirements covered: 1.3, 1.4, 1.6, 1.7, 1.8, 2.3, 4.1, 4.2, 4.4, 5.1,
// 5.4, 8.1, 9.4, 10.4 (per task 7.1)
// Boundary: lambda/router/tests (task 7.1)
//
// Spec anchors:
// - design.md "Implementation Notes" line 711: "enqueue 永続失敗時は wrapped
//   関数が例外を throw し、Powertools 既定挙動 ... に従って IN_PROGRESS
//   レコードを削除 → Service Hook の自動再試行で正しく再評価される".
// - design.md "Synchronous Path" lines 332-348 + line 687: status code map.
// - design.md "Error Handling" lines 1216-1225: classification table.
// - design.md "Idempotency Key Derivation" lines 1192-1203: PR/WI/Build key.
// - requirements.md 4.1: dedup キー (resource-derived) を算出する.
// - requirements.md 4.2 / 4.4: 同 dedup キーは enqueue 前に判定 + HTTP 200.
// - requirements.md 9.4: 同一 dedup キーへのバースト → 後続ジョブ起動 1 回.
// - requirements.md 10.4: secret-bootstrap-missing は 500 dedicated 分類.
//
// Test design notes:
//  1. (A) — uses the same Powertools mock pattern as `handler.test.ts`
//     (in-memory completed-replay model). The first call enqueues; the
//     second call replays the responseHook (`{ outcome: 'deduped' }`).
//     We assert the SQS first-call body has a `correlationId` that equals
//     the deterministic `subscriptionId:notificationId` join, and that the
//     second response's `correlationId` matches the first.
//  2. (B) — does NOT mock `@aws-lambda-powertools/idempotency`. Instead we
//     mock `@aws-sdk/client-dynamodb` via `aws-sdk-client-mock` so the real
//     `DynamoDBPersistenceLayer` flows through but every DDB SDK call is
//     intercepted. PutItemCommand returns OK (lock acquired); SQS
//     SendMessageCommand fails persistently → `enqueue.ts` wraps in
//     `EnqueueTransientError` → handler returns 503 + `Retry-After: 30` →
//     before that, Powertools `IdempotencyHandler.getFunctionResult()`
//     (lib/esm/IdempotencyHandler.js line 102-113) calls
//     `#deleteInProgressRecord()` which sends `DeleteItemCommand` against
//     the Idempotency Table. That single DeleteItemCommand call is the
//     observable required by task 7.1.

import { DeleteItemCommand, DynamoDBClient, PutItemCommand } from '@aws-sdk/client-dynamodb';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ── Determinism test scope (file-level) ─────────────────────────────────
//
// For (A), reuse the same lightweight Powertools idempotency mock as
// `handler.test.ts` so the second call deterministically replays the
// `deduped` responseHook without exercising real DDB. We need the
// resource-derived `correlationId` on SQS, not the DDB persistence layer.
vi.mock('@aws-lambda-powertools/idempotency', async () => {
  const actual = await vi.importActual<typeof import('@aws-lambda-powertools/idempotency')>(
    '@aws-lambda-powertools/idempotency',
  );
  const completedKeys = new Set<string>();
  return {
    ...actual,
    __resetIdempotencyMock: () => {
      completedKeys.clear();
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
          throw new Error('missing idempotency key in test mock');
        }
        if (completedKeys.has(key)) {
          return (
            options.config?.responseHook?.({ outcome: 'enqueued' }, {}) ?? {
              outcome: 'deduped',
            }
          );
        }
        completedKeys.add(key);
        return fn(input);
      }) as Func,
  };
});

// `./ssm.js` mock (same shape as handler.test.ts) so SSM resolution is
// deterministic and not coupled to Powertools Parameters / SDK SSM.
vi.mock('./ssm.js', () => {
  const state = {
    secureString: 'svc-hook-user:correct-horse-battery',
    secureStringError: null as Error | null,
    stringValue: 'https://sqs.test.local/queue/main',
    stringError: null as Error | null,
  };
  return {
    __state: state,
    getSecureString: vi.fn(async (_path: string) => {
      if (state.secureStringError !== null) throw state.secureStringError;
      return state.secureString;
    }),
    getString: vi.fn(async (_path: string) => {
      if (state.stringError !== null) throw state.stringError;
      return state.stringValue;
    }),
    isParameterNotFoundError: (err: unknown): boolean => {
      if (err === null || err === undefined || typeof err !== 'object') return false;
      if (!('name' in err)) return false;
      const name = (err as { name: unknown }).name;
      return name === 'ParameterNotFound' || name === 'ParameterNotFoundException';
    },
  };
});

vi.mock('./result-log.js', async () => {
  const actual = await vi.importActual<typeof import('./result-log.js')>('./result-log.js');
  return {
    ...actual,
    emitResult: vi.fn(actual.emitResult),
  };
});

// Imports after mocks are registered.
const { app, _resetForTesting } = await import('./handler.js');
const { _resetClientForTesting } = await import('./enqueue.js');
const { emitResult } = await import('./result-log.js');
const idempotencyModule = await import('@aws-lambda-powertools/idempotency');
const ssmModule = await import('./ssm.js');
const ssmState = (
  ssmModule as unknown as {
    __state: {
      secureString: string;
      secureStringError: Error | null;
      stringValue: string;
      stringError: Error | null;
    };
  }
).__state;

const sqsMock = mockClient(SQSClient);
const ddbMock = mockClient(DynamoDBClient);
const resetIdempotencyMock = (
  idempotencyModule as unknown as { __resetIdempotencyMock: () => void }
).__resetIdempotencyMock;

// ── Helpers ─────────────────────────────────────────────────────────────

const VALID_USER = 'svc-hook-user';
const VALID_PASS = 'correct-horse-battery';

function basicAuth(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`;
}

function buildPullRequestPayload(
  overrides: { subscriptionId?: string; notificationId?: string } = {},
): unknown {
  return {
    eventType: 'git.pullrequest.created',
    subscriptionId: overrides.subscriptionId ?? 'sub-abc',
    notificationId: overrides.notificationId ?? 'notif-1',
    publisherId: 'tfs',
    resource: {
      repository: {
        id: 'repo-uuid-1',
        project: { name: 'web-app' },
      },
      pullRequestId: 7,
      lastMergeSourceCommit: { commitId: 'commit-deadbeef' },
    },
    resourceContainers: {
      account: { baseUrl: 'https://dev.azure.com/contoso/' },
    },
  };
}

async function postWebhook(opts: { authHeader?: string; body?: unknown }): Promise<Response> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (opts.authHeader !== undefined) {
    headers.authorization = opts.authHeader;
  }
  return app.request('http://test.local/webhooks/azure-devops', {
    method: 'POST',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
}

// ── Test lifecycle ─────────────────────────────────────────────────────

beforeEach(() => {
  sqsMock.reset();
  ddbMock.reset();
  _resetClientForTesting();
  _resetForTesting();
  resetIdempotencyMock();
  vi.mocked(emitResult).mockClear();

  process.env.ENVIRONMENT = 'test';

  ssmState.secureString = `${VALID_USER}:${VALID_PASS}`;
  ssmState.secureStringError = null;
  ssmState.stringValue = 'https://sqs.test.local/queue/main';
  ssmState.stringError = null;

  // Suppress logger noise (same pattern as handler.test.ts).
  const swallow = (..._args: unknown[]) => {};
  vi.spyOn(console, 'log').mockImplementation(swallow);
  vi.spyOn(console, 'info').mockImplementation(swallow);
  vi.spyOn(console, 'warn').mockImplementation(swallow);
  vi.spyOn(console, 'error').mockImplementation(swallow);
  vi.spyOn(process.stdout, 'write').mockImplementation(
    ((_chunk: unknown): boolean => true) as never,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── Cross-cutting (A): correlationId determinism on SQS message body ────
//
// requirements.md 4.1 + design.md line 1192-1203 + correlation.ts spec
// anchors line 51-58: `correlationId = subscriptionId:notificationId` is
// pure (no UUID, no time, no hash). A re-post with the same pair must
// produce the same `correlationId` — observable on the SQS first-call
// MessageBody and on the second-call HTTP response body.

describe('correlationId determinism (Req 4.1, 4.2, 4.4, 9.4, design 1192-1203)', () => {
  it('first-call SQS MessageBody.correlationId equals subscriptionId+notificationId join and second-call response body carries the same value', async () => {
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'm-1' });

    // First post — exercises real `enqueue.ts`; SQS captures the canonical
    // body; the response surfaces `correlationId` via Hono.
    const first = await postWebhook({
      authHeader: basicAuth(VALID_USER, VALID_PASS),
      body: buildPullRequestPayload({ subscriptionId: 'sub-xyz', notificationId: 'notif-77' }),
    });
    expect(first.status).toBe(200);
    const firstJson = (await first.json()) as Record<string, unknown>;
    expect(firstJson.accepted).toBe(true);
    expect(firstJson.correlationId).toBe('sub-xyz:notif-77');

    // SQS first-call MessageBody MUST carry the deterministic correlationId.
    const sendCalls = sqsMock.commandCalls(SendMessageCommand);
    expect(sendCalls).toHaveLength(1);
    const firstBody = sendCalls[0]?.args[0].input.MessageBody;
    expect(typeof firstBody).toBe('string');
    const canonical = JSON.parse(firstBody as string) as Record<string, unknown>;
    expect(canonical.correlationId).toBe('sub-xyz:notif-77');

    // Second post — same subscriptionId+notificationId pair → same
    // resource-derived idempotency key → Powertools `responseHook` returns
    // `{ outcome: 'deduped' }` → handler emits `deduped` and HTTP 200.
    // No second SendMessage is issued.
    const second = await postWebhook({
      authHeader: basicAuth(VALID_USER, VALID_PASS),
      body: buildPullRequestPayload({ subscriptionId: 'sub-xyz', notificationId: 'notif-77' }),
    });
    expect(second.status).toBe(200);
    const secondJson = (await second.json()) as Record<string, unknown>;
    expect(secondJson.deduped).toBe(true);
    // The deduped response carries the same correlationId — proving the
    // determinism property survives the dedup branch.
    expect(secondJson.correlationId).toBe(firstJson.correlationId);

    // No additional SQS SendMessage for the deduped re-post (Req 4.2/4.4).
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(1);

    // emitResult was called twice: accepted then deduped, both with the
    // same correlationId.
    const calls = vi.mocked(emitResult).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0]?.[0]).toMatchObject({ kind: 'accepted', correlationId: 'sub-xyz:notif-77' });
    expect(calls[1]?.[0]).toMatchObject({ kind: 'deduped', correlationId: 'sub-xyz:notif-77' });
  });
});

// ── Cross-cutting (B): IN_PROGRESS deletion on SQS persistent failure ───
//
// design.md line 711 + Powertools IdempotencyHandler.js line 102-113:
// when the wrapped function (`enqueueInner` → `enqueue` → SQS SendMessage)
// throws after SDK retries, Powertools must call
// `_persistenceStore._deleteRecord()` to clear the IN_PROGRESS lock so the
// Service Hook re-send (`408/502/503/504`) is correctly re-evaluated.
// `DynamoDBPersistenceLayer._deleteRecord` (lib/esm/persistence/
// DynamoDBPersistenceLayer.js line 80-85) sends `DeleteItemCommand` against
// the Idempotency Table — that command call is the observable.
//
// This test deliberately does NOT mock `@aws-lambda-powertools/idempotency`
// (the file-level mock above is reset by isolating the test in its own
// describe block — but vi.mock is file-scoped, so we need a different
// strategy: we spawn a subworker via `vi.doMock`. Vitest's documented way
// to run a single test against the real module is `vi.unmock` / dynamic
// `vi.resetModules` + `await import()`. We use that pattern here.)

describe('IN_PROGRESS DeleteItemCommand on SQS persistent failure (Req 5.4, design 711)', () => {
  // The file-level `vi.mock('@aws-lambda-powertools/idempotency', ...)`
  // applies to all imports in this file. To exercise REAL Powertools
  // `makeIdempotent` for this single observable, we (1) `vi.doUnmock` it,
  // (2) `vi.resetModules`, (3) re-import `handler.js` so it picks up the
  // un-mocked Powertools and the real `DynamoDBPersistenceLayer`. The
  // DynamoDBClient is intercepted by `aws-sdk-client-mock` via `ddbMock`
  // (the persistence layer constructs its own internal DynamoDBClient,
  // which the mock interceptor binds globally per the `aws-sdk-client-mock`
  // contract).

  it('issues DeleteItemCommand against the Idempotency Table when SQS SendMessage fails persistently and returns 503 + Retry-After: 30', async () => {
    // Step 1 — unmock Powertools idempotency for this test only.
    vi.doUnmock('@aws-lambda-powertools/idempotency');
    vi.resetModules();

    // Re-mock `./ssm.js` and `./result-log.js` for the freshly reset
    // module graph, with the SAME state object so beforeEach's reset
    // semantics still apply via the shared closure.
    vi.doMock('./ssm.js', () => ({
      getSecureString: async (_path: string) => `${VALID_USER}:${VALID_PASS}`,
      getString: async (_path: string) => 'https://sqs.test.local/queue/main',
      isParameterNotFoundError: (err: unknown): boolean => {
        if (err === null || err === undefined || typeof err !== 'object') return false;
        if (!('name' in err)) return false;
        const name = (err as { name: unknown }).name;
        return name === 'ParameterNotFound' || name === 'ParameterNotFoundException';
      },
    }));

    // Provide minimum env vars so the Router idempotency factory builds a
    // real DynamoDBPersistenceLayer with a deterministic table name. Any
    // string suffices because all DDB calls are intercepted.
    process.env.ROUTER_IDEMPOTENCY_TABLE_NAME = 'event-router-test-idempotency';

    // PutItemCommand (saveInProgress) succeeds — IN_PROGRESS lock acquired.
    ddbMock.on(PutItemCommand).resolves({});
    // DeleteItemCommand — capture for assertion.
    ddbMock.on(DeleteItemCommand).resolves({});

    // SQS SendMessage fails persistently. The router's `enqueue.ts` wraps
    // the raw SDK error in `EnqueueTransientError` after the SDK's default
    // retry strategy exhausts, and the handler maps that to 503.
    sqsMock
      .on(SendMessageCommand)
      .rejects(new Error('SQS unavailable (simulated persistent failure)'));

    // Re-import handler with the unmocked Powertools.
    const { app: realApp, _resetForTesting: resetReal } = await import('./handler.js');
    const { _resetClientForTesting: resetEnqueue } = await import('./enqueue.js');
    resetReal();
    resetEnqueue();

    const res = await realApp.request('http://test.local/webhooks/azure-devops', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: basicAuth(VALID_USER, VALID_PASS),
      },
      body: JSON.stringify(buildPullRequestPayload()),
    });

    // 503 + Retry-After: 30 — design.md line 1223 / Req 5.4.
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('30');

    // Powertools acquired the IN_PROGRESS lock first ...
    const putCalls = ddbMock.commandCalls(PutItemCommand);
    expect(putCalls.length).toBeGreaterThanOrEqual(1);
    expect(putCalls[0]?.args[0].input.TableName).toBe('event-router-test-idempotency');

    // ... and then issued DeleteItemCommand to clear the lock when the
    // wrapped enqueue threw. THIS is the task-7.1 cross-cutting observable.
    const deleteCalls = ddbMock.commandCalls(DeleteItemCommand);
    expect(deleteCalls.length).toBeGreaterThanOrEqual(1);
    expect(deleteCalls[0]?.args[0].input.TableName).toBe('event-router-test-idempotency');
    // The deletion targets the same idempotency key as the put (round-trip).
    const putKey = putCalls[0]?.args[0].input.Item?.id;
    const deleteKey = deleteCalls[0]?.args[0].input.Key?.id;
    expect(deleteKey).toEqual(putKey);

    // Cleanup — re-enable the file-level mock for any subsequent tests in
    // unrelated runs (vitest test isolation makes this defensive).
    vi.doMock('@aws-lambda-powertools/idempotency', async () => {
      const actual = await vi.importActual<typeof import('@aws-lambda-powertools/idempotency')>(
        '@aws-lambda-powertools/idempotency',
      );
      return actual;
    });
    delete process.env.ROUTER_IDEMPOTENCY_TABLE_NAME;
  });
});
