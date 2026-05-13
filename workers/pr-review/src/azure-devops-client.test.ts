// Unit tests for `azure-devops-client.ts` — fetch wrapper with retry,
// abort signal, zod parse, pagination loop.
//
// Requirements covered: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 4.2, 7.5, 8.4
// Boundary: workers/pr-review/azure-devops-client (task 3.2)
//
// Spec anchors:
// - Req 3.1: getPullRequest returns title / description / source / target /
//   lastMergeSourceCommit fields after zod parse.
// - Req 3.2: getIterationChanges returns the change list and obeys
//   `MAX_CHANGES_PAGES = 3` safety cap.
// - Req 3.3: postThread sends `{ comments: [...], status }` and parses the
//   response thread.
// - Req 3.4: AzureDevOpsClient interface does NOT expose approve / reject /
//   vote / complete / abandon / require-changes APIs (compile-time test).
// - Req 3.5: 401 / 403 throw immediately, no retry.
// - Req 3.6: 5xx + network errors exponential backoff, max 4 retries.
// - Req 3.7: other 4xx throw immediately, no retry.
// - Req 4.2 / 7.5: 429 honors `Retry-After`, max 3 retries.
// - Req 8.4: every HTTP attempt logged via logger.stage('http-attempt', ...).
//
// Test strategy notes:
// - `undici.MockAgent` intercepts at the dispatcher layer. Node 24's
//   built-in `globalThis.fetch` uses its OWN bundled undici and does NOT
//   honor `setGlobalDispatcher` from the userspace `undici` package. We
//   therefore inject `undici.fetch` via the `fetchFn` parameter, which
//   DOES honor the global dispatcher we set up here.
// - `undici.fetch`'s `Response` is the same WHATWG type as global fetch,
//   so the production code paths exercise identical surface.
// - Backoff sleeps go through `Promise<setTimeout>`. Tests that exercise
//   the retry budget use `vi.useFakeTimers` + manual tick advancement to
//   keep the suite under a second.

import {
  type Dispatcher,
  getGlobalDispatcher,
  MockAgent,
  setGlobalDispatcher,
  fetch as undiciFetch,
} from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AzureClientError,
  type AzureDevOpsClient,
  createAzureDevOpsClient,
  MAX_CHANGES_PAGES,
  type PullRequestKey,
} from './azure-devops-client.js';
import type { Logger } from './logger.js';

const PR_KEY: PullRequestKey = {
  organization: 'contoso',
  project: 'infra',
  repositoryId: 'repo-1',
  pullRequestId: 42,
};
const REPO_KEY = {
  organization: PR_KEY.organization,
  project: PR_KEY.project,
  repositoryId: PR_KEY.repositoryId,
} as const;

const BASE_URL = 'https://dev.azure.com';
const PR_PATH_PREFIX = `/${encodeURIComponent(PR_KEY.organization)}/${encodeURIComponent(PR_KEY.project)}/_apis/git/repositories/${encodeURIComponent(PR_KEY.repositoryId)}/pullRequests/${PR_KEY.pullRequestId}`;
const REPO_PATH_PREFIX = `/${encodeURIComponent(REPO_KEY.organization)}/${encodeURIComponent(REPO_KEY.project)}/_apis/git/repositories/${encodeURIComponent(REPO_KEY.repositoryId)}`;

/** Build a logger backed by `vi.fn()` mocks so we can assert on
 *  `logger.stage` calls without spying on stdout. */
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

let originalDispatcher: Dispatcher;
let mockAgent: MockAgent;

function buildClient(opts: { signal?: AbortSignal; logger?: Logger; pat?: string } = {}): {
  client: AzureDevOpsClient;
  logger: Logger;
  calls: ReturnType<typeof createTestLogger>['calls'];
} {
  const { logger, calls } = opts.logger
    ? { logger: opts.logger, calls: createTestLogger().calls }
    : createTestLogger();
  const client = createAzureDevOpsClient({
    pat: opts.pat ?? 'dummy-pat-value',
    signal: opts.signal,
    logger,
    // `undici.fetch` honors `setGlobalDispatcher`; Node's `globalThis.fetch`
    // does not (it uses its own bundled undici).
    fetchFn: undiciFetch as unknown as typeof fetch,
  });
  return { client, logger, calls };
}

beforeEach(() => {
  originalDispatcher = getGlobalDispatcher();
  mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
});

afterEach(async () => {
  await mockAgent.close();
  setGlobalDispatcher(originalDispatcher);
  vi.useRealTimers();
});

// ─────────────────────────────────────────────────────────────────────────────
// (a) each endpoint normal response parse
// ─────────────────────────────────────────────────────────────────────────────

describe('AzureDevOpsClient — happy path per endpoint (Req 3.1, 3.2, 3.3)', () => {
  it('getPullRequest parses PullRequestSummary from API response', async () => {
    const pool = mockAgent.get(BASE_URL);
    pool.intercept({ path: `${PR_PATH_PREFIX}?api-version=7.1`, method: 'GET' }).reply(200, {
      pullRequestId: 42,
      title: 'feat: add widget',
      description: 'introduces widget',
      sourceRefName: 'refs/heads/feature/widget',
      targetRefName: 'refs/heads/main',
      lastMergeSourceCommit: { commitId: 'abc123', url: 'https://example/commit' },
    });

    const { client } = buildClient();
    const pr = await client.getPullRequest(PR_KEY);

    expect(pr.pullRequestId).toBe(42);
    expect(pr.title).toBe('feat: add widget');
    expect(pr.description).toBe('introduces widget');
    expect(pr.sourceRefName).toBe('refs/heads/feature/widget');
    expect(pr.targetRefName).toBe('refs/heads/main');
    expect(pr.lastMergeSourceCommit?.commitId).toBe('abc123');
  });

  it('listIterations parses Iteration[] from { value: [...] } envelope', async () => {
    const pool = mockAgent.get(BASE_URL);
    pool
      .intercept({ path: `${PR_PATH_PREFIX}/iterations?api-version=7.1`, method: 'GET' })
      .reply(200, {
        value: [
          {
            id: 1,
            sourceRefCommit: { commitId: 'sha-1' },
            targetRefCommit: { commitId: 'sha-target-1' },
            commonRefCommit: { commitId: 'sha-common-1' },
            createdDate: '2024-01-01T00:00:00Z',
          },
          {
            id: 2,
            sourceRefCommit: { commitId: 'sha-2', url: 'https://example/2' },
            targetRefCommit: { commitId: 'sha-target-2' },
            createdDate: '2024-01-02T00:00:00Z',
            hasMoreCommits: false,
          },
        ],
      });

    const { client } = buildClient();
    const iters = await client.listIterations(PR_KEY);

    expect(iters).toHaveLength(2);
    expect(iters[0]?.id).toBe(1);
    expect(iters[0]?.sourceRefCommit.commitId).toBe('sha-1');
    expect(iters[1]?.sourceRefCommit.url).toBe('https://example/2');
  });

  it('getIterationChanges 1-page response → apiPageLimitReached: false, pagesFetched: 1', async () => {
    const pool = mockAgent.get(BASE_URL);
    pool
      .intercept({
        path: `${PR_PATH_PREFIX}/iterations/7/changes?$top=2000&$skip=0&api-version=7.1`,
        method: 'GET',
      })
      .reply(200, {
        changeEntries: [
          { changeType: 'edit', item: { path: '/src/a.ts' } },
          { changeType: 'add', item: { path: '/src/b.ts' } },
        ],
        // No nextSkip → loop terminates after this page.
      });

    const { client } = buildClient();
    const result = await client.getIterationChanges(PR_KEY, 7);

    expect(result.pagesFetched).toBe(1);
    expect(result.apiPageLimitReached).toBe(false);
    expect(result.totalEntriesFetched).toBe(2);
    expect(result.changeEntries).toHaveLength(2);
  });

  it('getItem parses ItemContent from a 200 response', async () => {
    const pool = mockAgent.get(BASE_URL);
    pool
      .intercept({
        path: `${REPO_PATH_PREFIX}/items?path=${encodeURIComponent('/src/a.ts')}&versionDescriptor.version=${encodeURIComponent('abc123')}&versionDescriptor.versionType=commit&includeContent=true&api-version=7.1`,
        method: 'GET',
      })
      .reply(200, {
        content: 'export const x = 1;\n',
        contentMetadata: { encoding: 65001, contentType: 'text/plain' },
      });

    const { client } = buildClient();
    const item = await client.getItem(REPO_KEY, '/src/a.ts', 'abc123');

    expect(item?.content).toBe('export const x = 1;\n');
    expect(item?.contentMetadata?.contentType).toBe('text/plain');
  });

  it('listThreads parses Thread[] from { value: [...] } envelope', async () => {
    const pool = mockAgent.get(BASE_URL);
    pool
      .intercept({ path: `${PR_PATH_PREFIX}/threads?api-version=7.1`, method: 'GET' })
      .reply(200, {
        value: [
          {
            id: 1001,
            status: 1,
            comments: [{ id: 1, content: 'hello', commentType: 1 }],
          },
        ],
      });

    const { client } = buildClient();
    const threads = await client.listThreads(PR_KEY);

    expect(threads).toHaveLength(1);
    expect(threads[0]?.id).toBe(1001);
    expect(threads[0]?.comments[0]?.content).toBe('hello');
  });

  it('postThread sends body and parses Thread from response', async () => {
    let receivedBody: string | undefined;
    const pool = mockAgent.get(BASE_URL);
    pool
      .intercept({ path: `${PR_PATH_PREFIX}/threads?api-version=7.1`, method: 'POST' })
      .reply((request) => {
        receivedBody = typeof request.body === 'string' ? request.body : '';
        return {
          statusCode: 200,
          data: {
            id: 2002,
            status: 1,
            comments: [{ id: 5, content: 'auto review', commentType: 1 }],
          },
        };
      });

    const { client } = buildClient();
    const thread = await client.postThread(PR_KEY, {
      comments: [{ parentCommentId: 0, content: 'auto review', commentType: 1 }],
      status: 1,
    });

    expect(thread.id).toBe(2002);
    expect(receivedBody).toBeDefined();
    const parsed = JSON.parse(receivedBody ?? '{}');
    expect(parsed.comments[0].content).toBe('auto review');
    expect(parsed.status).toBe(1);
  });

  it('attaches Basic auth header derived from PAT', async () => {
    let received: Headers | undefined;
    const pool = mockAgent.get(BASE_URL);
    pool.intercept({ path: `${PR_PATH_PREFIX}?api-version=7.1`, method: 'GET' }).reply((req) => {
      received = new Headers(req.headers as Record<string, string>);
      return {
        statusCode: 200,
        data: {
          pullRequestId: 42,
          title: 't',
          sourceRefName: 's',
          targetRefName: 't',
        },
      };
    });

    const { client } = buildClient({ pat: 'secret-pat' });
    await client.getPullRequest(PR_KEY);

    const expected = `Basic ${Buffer.from(':secret-pat').toString('base64')}`;
    expect(received?.get('authorization')).toBe(expected);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (b) 401/403 immediate throw
// ─────────────────────────────────────────────────────────────────────────────

describe('AzureDevOpsClient — auth failures throw immediately (Req 3.5)', () => {
  for (const status of [401, 403] as const) {
    it(`${status} → AzureClientError(category: 'auth') with no retry`, async () => {
      let calls = 0;
      const pool = mockAgent.get(BASE_URL);
      pool
        .intercept({ path: `${PR_PATH_PREFIX}?api-version=7.1`, method: 'GET' })
        .reply(() => {
          calls++;
          return { statusCode: status, data: { error: 'denied' } };
        })
        .persist();

      const { client, calls: logCalls } = buildClient();
      let thrown: unknown;
      try {
        await client.getPullRequest(PR_KEY);
      } catch (err) {
        thrown = err;
      }

      expect(thrown).toBeInstanceOf(AzureClientError);
      expect((thrown as AzureClientError).status).toBe(status);
      expect((thrown as AzureClientError).category).toBe('auth');
      expect(calls).toBe(1);
      // The single attempt was logged.
      expect(logCalls.stage).toHaveBeenCalled();
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// (c) 404 (getItem only) → null
// ─────────────────────────────────────────────────────────────────────────────

describe('AzureDevOpsClient — getItem 404 → null (design.md §AzureDevOpsClient)', () => {
  it('returns null when path does not exist at commit', async () => {
    const pool = mockAgent.get(BASE_URL);
    pool
      .intercept({
        path: `${REPO_PATH_PREFIX}/items?path=${encodeURIComponent('/deleted.ts')}&versionDescriptor.version=${encodeURIComponent('abc123')}&versionDescriptor.versionType=commit&includeContent=true&api-version=7.1`,
        method: 'GET',
      })
      .reply(404, { error: 'not found' });

    const { client } = buildClient();
    const item = await client.getItem(REPO_KEY, '/deleted.ts', 'abc123');

    expect(item).toBeNull();
  });

  it('non-getItem endpoints surface 404 as client-error', async () => {
    const pool = mockAgent.get(BASE_URL);
    pool
      .intercept({ path: `${PR_PATH_PREFIX}?api-version=7.1`, method: 'GET' })
      .reply(404, { error: 'pr missing' });

    const { client } = buildClient();
    await expect(client.getPullRequest(PR_KEY)).rejects.toMatchObject({
      name: 'AzureClientError',
      status: 404,
      category: 'client-error',
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (d) 5xx exponential backoff up to 4 retries
// ─────────────────────────────────────────────────────────────────────────────

describe('AzureDevOpsClient — 5xx exponential backoff (Req 3.6, 4.2, 7.5)', () => {
  it('retries 5xx up to 4 times then throws transient', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const pool = mockAgent.get(BASE_URL);
    pool
      .intercept({ path: `${PR_PATH_PREFIX}?api-version=7.1`, method: 'GET' })
      .reply(() => {
        calls++;
        return { statusCode: 500, data: { error: 'boom' } };
      })
      .persist();

    const { client, calls: logCalls } = buildClient();
    const promise = client.getPullRequest(PR_KEY).catch((err) => err);
    // Total backoff: 500 + 1000 + 2000 + 4000 = 7500ms.
    await vi.advanceTimersByTimeAsync(10_000);
    const err = await promise;

    expect(err).toBeInstanceOf(AzureClientError);
    expect((err as AzureClientError).status).toBe(500);
    expect((err as AzureClientError).category).toBe('transient');
    // 5 attempts total: initial + 4 retries.
    expect(calls).toBe(5);
    // Each attempt logged via stage('http-attempt', ...).
    const httpAttemptLogs = logCalls.stage.mock.calls.filter((c) => c[0] === 'http-attempt');
    expect(httpAttemptLogs).toHaveLength(5);
  });

  it('recovers on second attempt if upstream becomes healthy', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const pool = mockAgent.get(BASE_URL);
    pool
      .intercept({ path: `${PR_PATH_PREFIX}?api-version=7.1`, method: 'GET' })
      .reply(() => {
        calls++;
        if (calls === 1) {
          return { statusCode: 503, data: { error: 'temporarily unavailable' } };
        }
        return {
          statusCode: 200,
          data: { pullRequestId: 42, title: 't', sourceRefName: 's', targetRefName: 't' },
        };
      })
      .persist();

    const { client } = buildClient();
    const promise = client.getPullRequest(PR_KEY);
    await vi.advanceTimersByTimeAsync(2_000);
    const pr = await promise;

    expect(pr.pullRequestId).toBe(42);
    expect(calls).toBe(2);
  });

  it('network failure (TypeError from fetch) → exp backoff + 4 retry cap', async () => {
    vi.useFakeTimers();
    const fetchFn = vi.fn(() => Promise.reject(new TypeError('socket hang up')));
    const { logger, calls: logCalls } = createTestLogger();
    const client = createAzureDevOpsClient({
      pat: 'dummy',
      logger,
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const promise = client.getPullRequest(PR_KEY).catch((err) => err);
    await vi.advanceTimersByTimeAsync(10_000);
    const err = await promise;

    expect(err).toBeInstanceOf(AzureClientError);
    expect((err as AzureClientError).category).toBe('network');
    expect((err as AzureClientError).status).toBeNull();
    expect(fetchFn).toHaveBeenCalledTimes(5); // initial + 4 retries
    const httpAttemptLogs = logCalls.stage.mock.calls.filter((c) => c[0] === 'http-attempt');
    expect(httpAttemptLogs).toHaveLength(5);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (e) 429 Retry-After respected
// ─────────────────────────────────────────────────────────────────────────────

describe('AzureDevOpsClient — 429 honors Retry-After (Req 4.2, 7.5)', () => {
  it('waits the Retry-After seconds and retries up to 3 times', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const pool = mockAgent.get(BASE_URL);
    pool
      .intercept({ path: `${PR_PATH_PREFIX}?api-version=7.1`, method: 'GET' })
      .reply(() => {
        calls++;
        if (calls <= 2) {
          return {
            statusCode: 429,
            data: { error: 'rate limited' },
            responseOptions: { headers: { 'retry-after': '1' } },
          };
        }
        return {
          statusCode: 200,
          data: { pullRequestId: 42, title: 't', sourceRefName: 's', targetRefName: 't' },
        };
      })
      .persist();

    const { client } = buildClient();
    const promise = client.getPullRequest(PR_KEY);
    // Two 1-second waits before success.
    await vi.advanceTimersByTimeAsync(3_000);
    const pr = await promise;

    expect(pr.pullRequestId).toBe(42);
    expect(calls).toBe(3);
  });

  it('throws transient after exhausting 3 rate-limit retries', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const pool = mockAgent.get(BASE_URL);
    pool
      .intercept({ path: `${PR_PATH_PREFIX}?api-version=7.1`, method: 'GET' })
      .reply(() => {
        calls++;
        return {
          statusCode: 429,
          data: { error: 'rate limited' },
          responseOptions: { headers: { 'retry-after': '1' } },
        };
      })
      .persist();

    const { client } = buildClient();
    const promise = client.getPullRequest(PR_KEY).catch((err) => err);
    await vi.advanceTimersByTimeAsync(10_000);
    const err = await promise;

    expect(err).toBeInstanceOf(AzureClientError);
    expect((err as AzureClientError).status).toBe(429);
    expect((err as AzureClientError).category).toBe('transient');
    // initial + 3 retries = 4 attempts total
    expect(calls).toBe(4);
  });

  it('defaults to 1s wait when Retry-After header is absent', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const pool = mockAgent.get(BASE_URL);
    pool
      .intercept({ path: `${PR_PATH_PREFIX}?api-version=7.1`, method: 'GET' })
      .reply(() => {
        calls++;
        if (calls === 1) {
          return { statusCode: 429, data: { error: 'rate limited' } };
        }
        return {
          statusCode: 200,
          data: { pullRequestId: 42, title: 't', sourceRefName: 's', targetRefName: 't' },
        };
      })
      .persist();

    const { client } = buildClient();
    const promise = client.getPullRequest(PR_KEY);
    await vi.advanceTimersByTimeAsync(2_000);
    const pr = await promise;

    expect(pr.pullRequestId).toBe(42);
    expect(calls).toBe(2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (f) signal.aborted aborts fetch
// ─────────────────────────────────────────────────────────────────────────────

describe('AzureDevOpsClient — AbortSignal propagation (Req 7.5)', () => {
  it('rejects when the constructor signal is aborted before the call', async () => {
    const controller = new AbortController();
    controller.abort();

    const { client } = buildClient({ signal: controller.signal });
    await expect(client.getPullRequest(PR_KEY)).rejects.toMatchObject({
      name: 'AzureClientError',
      category: 'network',
    });
  });

  it('rejects with AzureClientError(category: network) when fetch is aborted mid-flight', async () => {
    // Force fetch to throw AbortError synchronously to assert the abort
    // path without timing dependence.
    const fetchFn = vi.fn(() => {
      const e = new Error('aborted');
      e.name = 'AbortError';
      return Promise.reject(e);
    });
    const { logger } = createTestLogger();
    const client = createAzureDevOpsClient({
      pat: 'dummy',
      logger,
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await expect(client.getPullRequest(PR_KEY)).rejects.toMatchObject({
      name: 'AzureClientError',
      category: 'network',
    });
    // Abort path must NOT retry.
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('forwards the signal to fetch options', async () => {
    const controller = new AbortController();
    const fetchFn = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({ pullRequestId: 1, title: 't', sourceRefName: 's', targetRefName: 't' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );
    const { logger } = createTestLogger();
    const client = createAzureDevOpsClient({
      pat: 'dummy',
      signal: controller.signal,
      logger,
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await client.getPullRequest(PR_KEY);

    const [, init] = fetchFn.mock.calls[0] ?? [];
    expect((init as RequestInit | undefined)?.signal).toBe(controller.signal);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (g) zod parse failure throws
// ─────────────────────────────────────────────────────────────────────────────

describe('AzureDevOpsClient — zod parse failures throw AzureClientError', () => {
  it('throws when getPullRequest response is missing required fields', async () => {
    const pool = mockAgent.get(BASE_URL);
    pool.intercept({ path: `${PR_PATH_PREFIX}?api-version=7.1`, method: 'GET' }).reply(200, {
      // missing pullRequestId, title, sourceRefName, targetRefName
      description: 'partial payload',
    });

    const { client } = buildClient();
    await expect(client.getPullRequest(PR_KEY)).rejects.toMatchObject({
      name: 'AzureClientError',
      category: 'parse-error',
    });
  });

  it('throws when getItem response has wrong shape', async () => {
    const pool = mockAgent.get(BASE_URL);
    pool
      .intercept({
        path: `${REPO_PATH_PREFIX}/items?path=${encodeURIComponent('/a.ts')}&versionDescriptor.version=${encodeURIComponent('abc')}&versionDescriptor.versionType=commit&includeContent=true&api-version=7.1`,
        method: 'GET',
      })
      .reply(200, { contentMetadata: { encoding: 65001 } }); // content missing

    const { client } = buildClient();
    await expect(client.getItem(REPO_KEY, '/a.ts', 'abc')).rejects.toMatchObject({
      name: 'AzureClientError',
      category: 'parse-error',
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (h) listIterations with bare-string sourceRefCommit → parse fails
// ─────────────────────────────────────────────────────────────────────────────

describe('AzureDevOpsClient — sourceRefCommit must be GitCommitRef object (design Critical Issue 1)', () => {
  it('parse fails when sourceRefCommit is a bare commit SHA string', async () => {
    const pool = mockAgent.get(BASE_URL);
    pool
      .intercept({ path: `${PR_PATH_PREFIX}/iterations?api-version=7.1`, method: 'GET' })
      .reply(200, {
        value: [
          {
            id: 1,
            // Wrong: bare string instead of `{ commitId: ... }` object.
            sourceRefCommit: 'bare-sha-string',
            targetRefCommit: { commitId: 'sha-target' },
            createdDate: '2024-01-01T00:00:00Z',
          },
        ],
      });

    const { client } = buildClient();
    await expect(client.listIterations(PR_KEY)).rejects.toMatchObject({
      name: 'AzureClientError',
      category: 'parse-error',
    });
  });

  it('parse fails when targetRefCommit is missing entirely', async () => {
    const pool = mockAgent.get(BASE_URL);
    pool
      .intercept({ path: `${PR_PATH_PREFIX}/iterations?api-version=7.1`, method: 'GET' })
      .reply(200, {
        value: [
          {
            id: 1,
            sourceRefCommit: { commitId: 'sha-1' },
            // missing targetRefCommit
            createdDate: '2024-01-01T00:00:00Z',
          },
        ],
      });

    const { client } = buildClient();
    await expect(client.listIterations(PR_KEY)).rejects.toMatchObject({
      category: 'parse-error',
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (i) getIterationChanges 3-page scenario → apiPageLimitReached
// ─────────────────────────────────────────────────────────────────────────────

describe('AzureDevOpsClient — getIterationChanges pagination loop (Req 3.2)', () => {
  it('MAX_CHANGES_PAGES constant is exposed and equals 3', () => {
    expect(MAX_CHANGES_PAGES).toBe(3);
  });

  it('3-page scenario: stops at MAX_CHANGES_PAGES with apiPageLimitReached=true, totalEntriesFetched=6000', async () => {
    const pool = mockAgent.get(BASE_URL);
    const makePage = (skipStart: number, nextSkip: number) => ({
      changeEntries: Array.from({ length: 2000 }, (_, i) => ({
        changeType: 'edit',
        item: { path: `/src/f${skipStart + i}.ts` },
      })),
      nextSkip,
      nextTop: 2000,
    });
    pool
      .intercept({
        path: `${PR_PATH_PREFIX}/iterations/7/changes?$top=2000&$skip=0&api-version=7.1`,
        method: 'GET',
      })
      .reply(200, makePage(0, 2000));
    pool
      .intercept({
        path: `${PR_PATH_PREFIX}/iterations/7/changes?$top=2000&$skip=2000&api-version=7.1`,
        method: 'GET',
      })
      .reply(200, makePage(2000, 4000));
    pool
      .intercept({
        path: `${PR_PATH_PREFIX}/iterations/7/changes?$top=2000&$skip=4000&api-version=7.1`,
        method: 'GET',
      })
      .reply(200, makePage(4000, 6000));

    const { client } = buildClient();
    const result = await client.getIterationChanges(PR_KEY, 7);

    expect(result.pagesFetched).toBe(3);
    expect(result.apiPageLimitReached).toBe(true);
    expect(result.totalEntriesFetched).toBe(6000);
    expect(result.changeEntries).toHaveLength(6000);
    // First and last entries reflect the page boundaries.
    expect(result.changeEntries[0]?.item.path).toBe('/src/f0.ts');
    expect(result.changeEntries[5999]?.item.path).toBe('/src/f5999.ts');
  });

  // ─────────────────────────────────────────────────────────────────────────
  // (j) 2-page scenario where nextSkip becomes undefined → loop ends + apiPageLimitReached: false
  // ─────────────────────────────────────────────────────────────────────────
  it('2-page scenario: loop ends naturally when nextSkip undefined, apiPageLimitReached=false', async () => {
    const pool = mockAgent.get(BASE_URL);
    pool
      .intercept({
        path: `${PR_PATH_PREFIX}/iterations/9/changes?$top=2000&$skip=0&api-version=7.1`,
        method: 'GET',
      })
      .reply(200, {
        changeEntries: Array.from({ length: 2000 }, (_, i) => ({
          changeType: 'edit',
          item: { path: `/src/x${i}.ts` },
        })),
        nextSkip: 2000,
      });
    pool
      .intercept({
        path: `${PR_PATH_PREFIX}/iterations/9/changes?$top=2000&$skip=2000&api-version=7.1`,
        method: 'GET',
      })
      .reply(200, {
        changeEntries: Array.from({ length: 250 }, (_, i) => ({
          changeType: 'edit',
          item: { path: `/src/y${i}.ts` },
        })),
        // nextSkip omitted → loop terminates.
      });

    const { client } = buildClient();
    const result = await client.getIterationChanges(PR_KEY, 9);

    expect(result.pagesFetched).toBe(2);
    expect(result.apiPageLimitReached).toBe(false);
    expect(result.totalEntriesFetched).toBe(2250);
    expect(result.changeEntries).toHaveLength(2250);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (k) HTTP status + retries logged to logger.stage (Req 8.4)
// ─────────────────────────────────────────────────────────────────────────────

describe('AzureDevOpsClient — observability (Req 8.4)', () => {
  it('logs status + label + attempt for each HTTP attempt', async () => {
    const pool = mockAgent.get(BASE_URL);
    pool
      .intercept({ path: `${PR_PATH_PREFIX}?api-version=7.1`, method: 'GET' })
      .reply(200, { pullRequestId: 1, title: 't', sourceRefName: 's', targetRefName: 't' });

    const { client, calls } = buildClient();
    await client.getPullRequest(PR_KEY);

    const httpAttemptCalls = calls.stage.mock.calls.filter((c) => c[0] === 'http-attempt');
    expect(httpAttemptCalls).toHaveLength(1);
    const [name, durationMs, fields] = httpAttemptCalls[0] ?? [];
    expect(name).toBe('http-attempt');
    expect(typeof durationMs).toBe('number');
    expect(fields).toMatchObject({
      status: 200,
      label: 'getPullRequest',
      attempt: 0,
    });
  });

  it('5xx retries log each attempt with its observed status', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const pool = mockAgent.get(BASE_URL);
    pool
      .intercept({ path: `${PR_PATH_PREFIX}?api-version=7.1`, method: 'GET' })
      .reply(() => {
        calls++;
        if (calls === 1) return { statusCode: 502, data: {} };
        if (calls === 2) return { statusCode: 503, data: {} };
        return {
          statusCode: 200,
          data: { pullRequestId: 1, title: 't', sourceRefName: 's', targetRefName: 't' },
        };
      })
      .persist();

    const { client, calls: logCalls } = buildClient();
    const promise = client.getPullRequest(PR_KEY);
    await vi.advanceTimersByTimeAsync(2_000);
    await promise;

    const httpAttemptCalls = logCalls.stage.mock.calls.filter((c) => c[0] === 'http-attempt');
    expect(httpAttemptCalls).toHaveLength(3);
    const statuses = httpAttemptCalls.map((c) => (c[2] as { status?: unknown })?.status);
    expect(statuses).toEqual([502, 503, 200]);
    const attempts = httpAttemptCalls.map((c) => (c[2] as { attempt?: unknown })?.attempt);
    expect(attempts).toEqual([0, 1, 2]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (l) state-mutation APIs absent from interface (compile-time check, Req 3.4)
// ─────────────────────────────────────────────────────────────────────────────

describe('AzureDevOpsClient — state-mutation APIs are NOT exposed (Req 3.4)', () => {
  it('approve / reject / setVote / complete / abandon / requireChanges are absent on the interface', () => {
    const { client } = buildClient();
    // Compile-time: each `@ts-expect-error` line must trigger an error.
    // Runtime: `undefined` access on a method-less interface is the only
    // sane assertion we can make without `any`.
    // @ts-expect-error: approve is not part of the AzureDevOpsClient surface (Req 3.4)
    expect(client.approve).toBeUndefined();
    // @ts-expect-error: reject is not part of the AzureDevOpsClient surface (Req 3.4)
    expect(client.reject).toBeUndefined();
    // @ts-expect-error: setVote is not part of the AzureDevOpsClient surface (Req 3.4)
    expect(client.setVote).toBeUndefined();
    // @ts-expect-error: complete is not part of the AzureDevOpsClient surface (Req 3.4)
    expect(client.complete).toBeUndefined();
    // @ts-expect-error: abandon is not part of the AzureDevOpsClient surface (Req 3.4)
    expect(client.abandon).toBeUndefined();
    // @ts-expect-error: requireChanges is not part of the AzureDevOpsClient surface (Req 3.4)
    expect(client.requireChanges).toBeUndefined();
  });

  it('only the 6 expected read+post methods are exposed', () => {
    const { client } = buildClient();
    const exposed = Object.keys(client).sort();
    expect(exposed).toEqual(
      [
        'getIterationChanges',
        'getItem',
        'getPullRequest',
        'listIterations',
        'listThreads',
        'postThread',
      ].sort(),
    );
  });
});
