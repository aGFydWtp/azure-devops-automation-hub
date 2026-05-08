// Integration tests for the Router Hono pipeline (`handler.ts`).
//
// Requirements covered: 1.1, 1.3, 1.4, 1.5, 1.8, 2.3, 4.2, 4.4, 5.1, 5.2, 5.4,
// 5.5, 8.1
// Boundary: lambda/router/handler (task 2.8)
//
// Behavioral binding:
//  - exactly 7 distinct HTTP outcomes (accepted / deduped / not-routed /
//    auth / bad-request / 503 / 500-bootstrap) plus the 500-unhandled
//    sanity case;
//  - each outcome triggers exactly one `emitResult` call with the matching
//    `kind`;
//  - 503 carries `Retry-After: 30`;
//  - 500-bootstrap returns `{error: "secret-bootstrap-missing"}`.
//
// Spec anchors:
// - design.md "Synchronous Path" line 332-348 + line 687: status code map
//   {200, 200-deduped, 200-not-routed, 400, 401, 503+Retry-After, 500}.
// - design.md "Error Handling" lines 1216-1225: classification table.
// - requirements.md 1.3 (401), 1.4 (400), 1.8 (staged early return), 2.3
//   (rejected:not-routed -> 200), 4.2 (deduped -> 200), 5.1/5.4 (200/503),
//   5.2 (3s budget; not asserted by integration test), 5.5 (no sync work
//   blocks on async), 8.1 (one classification per request).
//
// Test design notes:
// 1. We mock `./ssm.js` so that `getSecureString` returns a known
//    user:password pair (or throws ParameterNotFoundException) and
//    `getString` returns a fake queue URL. This decouples the test from
//    Powertools Parameters / AWS SDK SSM.
// 2. We mock Powertools `makeIdempotent` with an in-memory completed-replay
//    model. First-seen `idempotencyKey` calls the inner function; repeated keys
//    return the configured `responseHook` result (`{ outcome: "deduped" }`).
// 3. We use `aws-sdk-client-mock` for SQS so the happy path / 503 path
//    drive `enqueue.ts` end-to-end (the real module under test).
// 4. We spy on `emitResult` to verify the "exactly one classification per
//    request" invariant (Req 8.1, design line 671).

import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ── Mock setup (must precede `import { app } from "./handler.js"`) ───────

// `./ssm.js` is the only source of SSM reads inside `handler.ts`.
// We mock both `getSecureString` (auth secret) and `getString` (queue URL)
// + the `isParameterNotFoundError` predicate so tests can drive the
// bootstrap-missing branch deterministically.
vi.mock('./ssm.js', () => {
  // Per-test handles to override behavior.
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

// Replace Powertools `makeIdempotent` with an in-memory completed-replay model
// so tests verify the production contract: completed replay returns a stored
// response via `responseHook`, not an `IdempotencyItemAlreadyExistsError`.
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

// `./result-log.js` — spy on `emitResult` to count calls per request.
vi.mock('./result-log.js', async () => {
  const actual = await vi.importActual<typeof import('./result-log.js')>('./result-log.js');
  return {
    ...actual,
    emitResult: vi.fn(actual.emitResult),
  };
});

// Import after the mocks are registered.
const { app, _resetForTesting } = await import('./handler.js');
const { _resetClientForTesting } = await import('./enqueue.js');
const { emitResult } = await import('./result-log.js');
const idempotencyModule = await import('@aws-lambda-powertools/idempotency');
const ssmModule = await import('./ssm.js');
// Internal mock state handle (declared in the vi.mock factory above).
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
const resetIdempotencyMock = (
  idempotencyModule as unknown as { __resetIdempotencyMock: () => void }
).__resetIdempotencyMock;
let logWrites: string[] = [];

// ── Helpers ─────────────────────────────────────────────────────────────

/**
 * Build a Service Hook PR-created payload that, after auth + normalisation,
 * is well-formed: drives the happy / dedup / 503 paths.
 */
function buildPullRequestPayload(): unknown {
  return {
    eventType: 'git.pullrequest.created',
    subscriptionId: 'sub-abc',
    notificationId: 'notif-1',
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

/** Encode a Basic-auth header for `<user>:<password>`. */
function basicAuth(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`, 'utf8').toString('base64')}`;
}

function expectPullRequestLogMetadata(result: Record<string, unknown>): void {
  expect(result.traceId).toEqual(expect.any(String));
  expect(result.receivedAt).toEqual(expect.any(String));
  expect(Date.parse(result.receivedAt as string)).not.toBeNaN();
  expect(result.resourceIds).toMatchObject({
    repositoryId: 'repo-uuid-1',
    pullRequestId: 7,
    sourceCommit: 'commit-deadbeef',
  });
}

function findJsonLogLineByField(key: string, value: string): Record<string, unknown> {
  for (const raw of logWrites) {
    for (const line of raw.split(/\n/)) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (parsed[key] === value) return parsed;
      } catch {
        // ignore non-JSON lines
      }
    }
  }
  throw new Error(`log field ${key}=${value} not found. captured=${JSON.stringify(logWrites)}`);
}

/** The well-known correct user/password matching the mocked SSM SecureString. */
const VALID_USER = 'svc-hook-user';
const VALID_PASS = 'correct-horse-battery';

/** Make a POST request to the Hono app's webhook route. */
async function postWebhook(opts: {
  authHeader?: string;
  body?: unknown;
  rawBody?: string;
}): Promise<Response> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (opts.authHeader !== undefined) {
    headers.authorization = opts.authHeader;
  }
  const body =
    opts.rawBody !== undefined
      ? opts.rawBody
      : opts.body !== undefined
        ? JSON.stringify(opts.body)
        : undefined;
  return app.request('http://test.local/webhooks/azure-devops', {
    method: 'POST',
    headers,
    body,
  });
}

// ── Test lifecycle ─────────────────────────────────────────────────────

beforeEach(() => {
  // Reset all mocks + AWS clients + module-internal state.
  logWrites = [];
  sqsMock.reset();
  _resetClientForTesting();
  _resetForTesting();
  resetIdempotencyMock();
  vi.mocked(emitResult).mockClear();

  // CDK injects ENVIRONMENT in production; tests must do the same so
  // `ssm-paths.ts` can build /event-router/{env}/... paths (Req 10.5).
  // ssm-paths is fail-fast on missing ENVIRONMENT, so absence of this line
  // would surface as a 500 + `error:unhandled` rather than the per-test
  // outcome under verification.
  process.env.ENVIRONMENT = 'test';

  // Restore SSM defaults.
  ssmState.secureString = `${VALID_USER}:${VALID_PASS}`;
  ssmState.secureStringError = null;
  ssmState.stringValue = 'https://sqs.test.local/queue/main';
  ssmState.stringError = null;

  // Suppress logger noise for the test process.
  const capture = (...args: unknown[]) => {
    logWrites.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };
  vi.spyOn(console, 'log').mockImplementation(capture);
  vi.spyOn(console, 'info').mockImplementation(capture);
  vi.spyOn(console, 'warn').mockImplementation(capture);
  vi.spyOn(console, 'error').mockImplementation(capture);
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown): boolean => {
    logWrites.push(typeof chunk === 'string' ? chunk : String(chunk));
    return true;
  }) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ── Test cases ─────────────────────────────────────────────────────────

describe('POST /webhooks/azure-devops — accepted (Req 1.8, 5.1, 8.1)', () => {
  it('returns 200 + {accepted, correlationId} and emits exactly one accepted result', async () => {
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'm-1' });

    const res = await postWebhook({
      authHeader: basicAuth(VALID_USER, VALID_PASS),
      body: buildPullRequestPayload(),
    });

    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.accepted).toBe(true);
    expect(json.correlationId).toBe('sub-abc:notif-1');

    // Exactly one classification + the kind matches.
    const calls = vi.mocked(emitResult).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toMatchObject({
      kind: 'accepted',
      correlationId: 'sub-abc:notif-1',
    });
    expectPullRequestLogMetadata(calls[0]?.[0] as Record<string, unknown>);

    const sendInput = sqsMock.commandCalls(SendMessageCommand)[0]?.args[0].input;
    const messageBody = sendInput?.MessageBody;
    expect(typeof messageBody).toBe('string');
    const canonical = JSON.parse(messageBody as string) as Record<string, unknown>;
    expect(canonical.traceId).toBe((calls[0]?.[0] as Record<string, unknown>).traceId);
  });
});

describe('POST /webhooks/azure-devops — deduped (Req 4.2, 4.4, 8.1)', () => {
  it('returns 200 + {deduped, correlationId}, emits deduped, and does not enqueue twice', async () => {
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'm-1' });

    const first = await postWebhook({
      authHeader: basicAuth(VALID_USER, VALID_PASS),
      body: buildPullRequestPayload(),
    });
    expect(first.status).toBe(200);

    const res = await postWebhook({
      authHeader: basicAuth(VALID_USER, VALID_PASS),
      body: buildPullRequestPayload(),
    });

    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.deduped).toBe(true);
    expect(json.correlationId).toBe('sub-abc:notif-1');

    const calls = vi.mocked(emitResult).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0]?.[0]).toMatchObject({ kind: 'accepted', correlationId: 'sub-abc:notif-1' });
    expect(calls[1]?.[0]).toMatchObject({ kind: 'deduped', correlationId: 'sub-abc:notif-1' });
    expectPullRequestLogMetadata(calls[1]?.[0] as Record<string, unknown>);
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(1);
  });
});

describe('POST /webhooks/azure-devops — rejected:not-routed (Req 2.3, 8.1)', () => {
  it('returns 200 + {rejected: "not-routed"} and emits rejected:not-routed', async () => {
    // `route-table.ts` only knows `git.pullrequest.created` and
    // `git.pullrequest.updated`. Pick something definitely outside.
    const payload = {
      ...(buildPullRequestPayload() as Record<string, unknown>),
      eventType: 'workitem.deleted', // not in ROUTES
    };

    const res = await postWebhook({
      authHeader: basicAuth(VALID_USER, VALID_PASS),
      body: payload,
    });

    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.rejected).toBe('not-routed');

    const calls = vi.mocked(emitResult).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toMatchObject({
      kind: 'rejected:not-routed',
      eventType: 'workitem.deleted',
      correlationId: 'sub-abc:notif-1',
    });
    expectPullRequestLogMetadata(calls[0]?.[0] as Record<string, unknown>);
    // No SendMessage on the not-routed path.
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });
});

describe('POST /webhooks/azure-devops — rejected:auth (Req 1.3, 8.1)', () => {
  it('returns 401 on missing Authorization header and emits rejected:auth', async () => {
    const res = await postWebhook({
      // no authHeader
      body: buildPullRequestPayload(),
    });

    expect(res.status).toBe(401);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.error).toBe('unauthorized');

    const calls = vi.mocked(emitResult).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toMatchObject({
      kind: 'rejected:auth',
      traceId: expect.any(String),
      receivedAt: expect.any(String),
    });
    expect(sqsMock.commandCalls(SendMessageCommand)).toHaveLength(0);
  });

  it('returns 401 on wrong password and emits rejected:auth', async () => {
    const res = await postWebhook({
      authHeader: basicAuth(VALID_USER, 'wrong-password'),
      body: buildPullRequestPayload(),
    });

    expect(res.status).toBe(401);
    const calls = vi.mocked(emitResult).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toMatchObject({
      kind: 'rejected:auth',
      traceId: expect.any(String),
      receivedAt: expect.any(String),
    });
  });
});

describe('POST /webhooks/azure-devops — rejected:bad-request (Req 1.4, 8.1)', () => {
  it('returns 400 on invalid JSON body and emits rejected:bad-request', async () => {
    const res = await postWebhook({
      authHeader: basicAuth(VALID_USER, VALID_PASS),
      rawBody: '{not-json',
    });

    expect(res.status).toBe(400);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.error).toBe('bad request');

    const calls = vi.mocked(emitResult).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toMatchObject({
      kind: 'rejected:bad-request',
      traceId: expect.any(String),
      receivedAt: expect.any(String),
    });
  });

  it('returns 400 on missing subscriptionId and emits rejected:bad-request', async () => {
    const payload = buildPullRequestPayload() as Record<string, unknown>;
    delete payload.subscriptionId;

    const res = await postWebhook({
      authHeader: basicAuth(VALID_USER, VALID_PASS),
      body: payload,
    });

    expect(res.status).toBe(400);
    const calls = vi.mocked(emitResult).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toMatchObject({
      kind: 'rejected:bad-request',
      eventType: 'git.pullrequest.created',
      traceId: expect.any(String),
      receivedAt: expect.any(String),
      resourceIds: {
        repositoryId: 'repo-uuid-1',
        pullRequestId: 7,
        sourceCommit: 'commit-deadbeef',
      },
    });
  });
});

describe('POST /webhooks/azure-devops — transient infra error (Req 5.4, 8.1, design 1223)', () => {
  it('returns 503 + Retry-After: 30 on persistent SQS failure, emits transient-error', async () => {
    sqsMock.on(SendMessageCommand).rejects(new Error('SQS unavailable'));

    const res = await postWebhook({
      authHeader: basicAuth(VALID_USER, VALID_PASS),
      body: buildPullRequestPayload(),
    });

    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('30');

    const calls = vi.mocked(emitResult).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toMatchObject({
      kind: 'transient-error',
      correlationId: 'sub-abc:notif-1',
    });
    expectPullRequestLogMetadata(calls[0]?.[0] as Record<string, unknown>);
  });
});

describe('POST /webhooks/azure-devops — bootstrap not completed (Req 10.4, design 1224)', () => {
  it('returns 500 + {error: "secret-bootstrap-missing"} when SSM throws ParameterNotFoundException', async () => {
    const err = new Error('Parameter does not exist') as Error & { name: string };
    err.name = 'ParameterNotFoundException';
    ssmState.secureStringError = err;

    const res = await postWebhook({
      authHeader: basicAuth(VALID_USER, VALID_PASS),
      body: buildPullRequestPayload(),
    });

    expect(res.status).toBe(500);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.error).toBe('secret-bootstrap-missing');

    const calls = vi.mocked(emitResult).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toMatchObject({
      kind: 'terminal-error',
      traceId: expect.any(String),
      receivedAt: expect.any(String),
    });
  });

  it('does not leak a previous request correlationId into pre-payload bootstrap logs', async () => {
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'm-1' });

    const first = await postWebhook({
      authHeader: basicAuth(VALID_USER, VALID_PASS),
      body: buildPullRequestPayload(),
    });
    expect(first.status).toBe(200);

    logWrites = [];
    vi.mocked(emitResult).mockClear();
    const err = new Error('Parameter does not exist') as Error & { name: string };
    err.name = 'ParameterNotFoundException';
    ssmState.secureStringError = err;

    const second = await postWebhook({
      authHeader: basicAuth(VALID_USER, VALID_PASS),
      body: buildPullRequestPayload(),
    });
    expect(second.status).toBe(500);

    const errorLine = findJsonLogLineByField('cause', 'secret-bootstrap-missing');
    expect(errorLine.traceId).toEqual(expect.any(String));
    expect(errorLine).not.toHaveProperty('correlationId');
  });
});

describe('POST /webhooks/azure-devops — unhandled exception (design 1225)', () => {
  it('returns 500 + {error: "internal"} on unexpected SSM error other than ParameterNotFound', async () => {
    const err = new Error('boom') as Error & { name: string };
    err.name = 'AccessDeniedException';
    ssmState.secureStringError = err;

    const res = await postWebhook({
      authHeader: basicAuth(VALID_USER, VALID_PASS),
      body: buildPullRequestPayload(),
    });

    expect(res.status).toBe(500);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.error).toBe('internal');

    const calls = vi.mocked(emitResult).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toMatchObject({
      kind: 'terminal-error',
      traceId: expect.any(String),
      receivedAt: expect.any(String),
    });
  });

  it('returns 500 + {error: "internal"} when ENVIRONMENT is not set (Req 10.5: must not silently cross environments)', async () => {
    // Misconfigured Lambda: CDK forgot to inject ENVIRONMENT. The path
    // builder in ssm-paths.ts must throw rather than fall back to a
    // default that would let the handler read another environment's secret.
    delete process.env.ENVIRONMENT;

    const res = await postWebhook({
      authHeader: basicAuth(VALID_USER, VALID_PASS),
      body: buildPullRequestPayload(),
    });

    expect(res.status).toBe(500);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.error).toBe('internal');

    const calls = vi.mocked(emitResult).mock.calls;
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[0]).toMatchObject({
      kind: 'terminal-error',
      traceId: expect.any(String),
      receivedAt: expect.any(String),
    });
  });
});
