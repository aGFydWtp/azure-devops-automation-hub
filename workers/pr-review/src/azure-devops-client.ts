// Azure DevOps REST 7.1 client wrapper for the pr-review worker.
//
// Requirements covered: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 4.2, 7.5, 8.4
// Boundary: workers/pr-review/azure-devops-client (task 3.2)
//
// Spec anchors:
// - requirements.md Req 3.1 / 3.2: fetch PR title/description/branches +
//   `SOURCE_COMMIT`, fetch iteration changes for that commit.
// - requirements.md Req 3.3: post a single overall PR thread comment.
//   `postThread` is the ONLY state-mutation entry-point on this client.
// - requirements.md Req 3.4: the client interface MUST NOT expose
//   approve / reject / vote / complete / abandon / require-changes APIs.
//   We deliberately omit those methods from `AzureDevOpsClient`; the
//   test suite asserts this via `// @ts-expect-error` compile-time check.
// - requirements.md Req 3.5: 401 / 403 → log + non-zero exit + no retry.
//   `fetchWithRetry` throws `AzureClientError` with `category: 'auth'`
//   immediately on these statuses.
// - requirements.md Req 3.6: 5xx / network failure → exponential backoff
//   with finite retry cap. Initial 500ms, max 4s cap, max 4 retries.
// - requirements.md Req 3.7: other 4xx → log + non-zero exit + no retry.
//   We surface `AzureClientError` with `category: 'client-error'`.
// - requirements.md Req 4.2 / 7.5: transient retry behavior (5xx, 429)
//   shared with Claude path — same finite-retry, exp-backoff philosophy.
// - requirements.md Req 8.4: HTTP status + retry count logged via
//   `logger.stage('http-attempt', durationMs, { ... })` on each attempt.
//
// Design anchors:
// - design.md §AzureDevOpsClient: 6 methods, api-version=7.1 fixed, Basic
//   auth header `Authorization: Basic ${base64(':' + PAT)}`, response zod
//   parse, signal propagation, internal pagination loop for changes.
// - design.md §IterationChangesResult: `{ changeEntries, pagesFetched,
//   apiPageLimitReached, totalEntriesFetched }` with `MAX_CHANGES_PAGES = 3`
//   safety cap (Azure rate limit 200 TSTU / 5min + 5-minute deadline).
// - design.md §Iteration.sourceRefCommit: `GitCommitRef` object, NOT a
//   bare string. The zod schema in `azure-devops-types.ts` rejects
//   `sourceRefCommit: 'sha-string'`.
//
// Implementation notes:
// - `fetchFn` is injectable so tests using `undici.MockAgent` can pass
//   `undici.fetch` (which honors `setGlobalDispatcher`). Production uses
//   the global `fetch` which is Node 24's built-in (also undici, but a
//   separate global dispatcher).
// - All retry attempts log `logger.stage('http-attempt', ...)` with
//   `{ status, label, attempt }` so dashboards can plot retry pressure
//   per endpoint without parsing message strings (Req 8.4 / Req 8.5).
// - `AzureClientError` carries `status` (null for network errors) and a
//   `category` discriminant so callers can branch on permanent vs
//   transient vs parse failures without re-inspecting HTTP codes.
// - `getItem` is the only method that maps 404 → `null`; everywhere else
//   404 is a hard error (the PR / iteration must exist by contract).
// - Pagination uses `$top=2000&$skip=offset`. Loop breaks when (a)
//   `nextSkip` is undefined in the response, or (b) we've fetched
//   `MAX_CHANGES_PAGES` pages. Case (b) sets `apiPageLimitReached: true`
//   so the orchestrator can surface "diff was capped" to the reviewer.

import { z } from 'zod';
import {
  type CreateThreadRequest,
  type ItemContent,
  ItemContentSchema,
  type Iteration,
  type IterationChange,
  IterationChangeListResponseSchema,
  IterationSchema,
  type PullRequestSummary,
  PullRequestSummarySchema,
  type Thread,
  ThreadSchema,
} from './azure-devops-types.js';
import type { Logger } from './logger.js';

/** Maximum number of `$top=2000` pages the client will fetch for a single
 *  `getIterationChanges` invocation. Phase 1 cap: 3 pages × 2000 = 6000
 *  change entries. Beyond this the result is marked
 *  `apiPageLimitReached: true` and the caller is responsible for
 *  surfacing the truncation. Tuned for Azure DevOps' 200 TSTU / 5min
 *  rate limit and the worker's 5-minute deadline budget. */
export const MAX_CHANGES_PAGES = 3;

/** Azure REST `$top` page size — fixed at the API maximum. */
const PAGE_SIZE = 2000;

/** Maximum retry attempts for transient 5xx / network failures.
 *  Initial 500ms, doubled on each retry, capped at 4s. */
const MAX_TRANSIENT_RETRIES = 4;

/** Maximum retry attempts for 429 rate-limit responses. The `Retry-After`
 *  header (in seconds) is honored; the retry count is independent of
 *  the 5xx budget so a noisy upstream cannot push us past either cap. */
const MAX_RATE_LIMIT_RETRIES = 3;

/** Exponential-backoff base in milliseconds. Attempt N waits
 *  `min(BACKOFF_BASE_MS * 2^N, BACKOFF_CAP_MS)`. */
const BACKOFF_BASE_MS = 500;
const BACKOFF_CAP_MS = 4_000;

/** Stable label for the api-version we pin against. Centralized as a
 *  constant so a future bump (re-validation trigger in design.md) is a
 *  single-line change. */
const API_VERSION = '7.1';

/** Discriminant tagging the failure mode without forcing the caller to
 *  re-inspect HTTP codes. */
export type AzureClientErrorCategory =
  | 'auth' // 401 / 403 — never retried, fail fast
  | 'client-error' // other 4xx (400, 404 except getItem, 422, ...) — fail fast
  | 'transient' // 5xx / 429 exhausted retry budget
  | 'parse-error' // response shape rejected by zod
  | 'iteration-not-found' // reserved for orchestrator-facing 404 semantics
  | 'network'; // fetch threw (TypeError) after retries exhausted

export class AzureClientError extends Error {
  public override readonly name = 'AzureClientError';
  constructor(
    message: string,
    public readonly status: number | null,
    public readonly category: AzureClientErrorCategory,
    public readonly retries: number = 0,
  ) {
    super(message);
  }
}

/** Result of `getIterationChanges` after pagination loop completes. */
export interface IterationChangesResult {
  readonly changeEntries: ReadonlyArray<IterationChange>;
  readonly pagesFetched: number;
  /** `true` ⇔ loop terminated because `MAX_CHANGES_PAGES` was hit, NOT
   *  because Azure stopped returning `nextSkip`. */
  readonly apiPageLimitReached: boolean;
  readonly totalEntriesFetched: number;
}

/** Identifies a single PR across the Azure DevOps coordinate system. */
export interface PullRequestKey {
  readonly organization: string;
  readonly project: string;
  readonly repositoryId: string;
  readonly pullRequestId: number;
}

/** Identifies a repository (no PR id) — used by `getItem` which addresses
 *  the repo + blob path + commit triple. */
export interface RepositoryKey {
  readonly organization: string;
  readonly project: string;
  readonly repositoryId: string;
}

/** The 6 supported Azure DevOps REST operations. Read-only PR queries +
 *  a single POST for thread creation. Approve / reject / vote / complete
 *  / abandon are STRUCTURALLY ABSENT (Req 3.4). */
export interface AzureDevOpsClient {
  getPullRequest(key: PullRequestKey): Promise<PullRequestSummary>;
  listIterations(key: PullRequestKey): Promise<Iteration[]>;
  getIterationChanges(key: PullRequestKey, iterationId: number): Promise<IterationChangesResult>;
  getItem(repoKey: RepositoryKey, path: string, commitId: string): Promise<ItemContent | null>;
  listThreads(key: PullRequestKey): Promise<Thread[]>;
  postThread(key: PullRequestKey, body: CreateThreadRequest): Promise<Thread>;
}

/** Constructor dependencies for `createAzureDevOpsClient`. */
export interface AzureClientDeps {
  readonly pat: string;
  readonly signal?: AbortSignal;
  readonly logger: Pick<Logger, 'info' | 'warn' | 'error' | 'stage'>;
  /** Optional fetch override for tests. Defaults to the global `fetch`.
   *  When tests pass `undici.fetch`, `setGlobalDispatcher(mockAgent)` is
   *  honored. */
  readonly fetchFn?: typeof fetch;
}

/** Build the static `Authorization: Basic ...` header value. Azure DevOps
 *  expects `:<PAT>` as the username:password pair (empty username). */
function basicAuthHeader(pat: string): string {
  return `Basic ${Buffer.from(`:${pat}`).toString('base64')}`;
}

/** Sleep helper that respects an `AbortSignal`. Used for both
 *  exponential-backoff sleeps and `Retry-After` waits. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Parse the `Retry-After` header. The Azure API emits an integer
 *  seconds value here; we treat invalid / missing as 1s default to
 *  guarantee forward progress. HTTP-date form is not produced by Azure
 *  for this endpoint, so we do not parse it. */
function parseRetryAfter(header: string | null): number {
  if (!header) return 1_000;
  const seconds = Number.parseInt(header, 10);
  if (!Number.isFinite(seconds) || seconds <= 0) return 1_000;
  return seconds * 1_000;
}

/** Compute the backoff for retry attempt N (0-indexed). */
function backoffMs(attempt: number): number {
  return Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_CAP_MS);
}

/** Detect fetch network failures. Node's built-in fetch and `undici.fetch`
 *  both throw `TypeError` for low-level network errors (DNS, ECONNRESET,
 *  TLS, etc). `AbortError` (DOMException) is propagated unchanged so the
 *  caller can distinguish deadline-driven cancellation from a network
 *  blip. */
function isNetworkError(err: unknown): boolean {
  if (err instanceof TypeError) return true;
  // `undici` wraps errors with `cause` chains; the outer is still a TypeError.
  return false;
}

function isAbortError(err: unknown): boolean {
  if (err instanceof Error && err.name === 'AbortError') return true;
  // DOMException name === 'AbortError' on Node's web platform globals.
  if (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name?: unknown }).name === 'AbortError'
  ) {
    return true;
  }
  return false;
}

/** Internal fetch wrapper. Centralizes retry policy, auth header
 *  injection, signal propagation, and per-attempt logging. Returns the
 *  raw `Response` on a 2xx (or 404 for `allow404=true`). Throws
 *  `AzureClientError` on any other terminal outcome. */
async function fetchWithRetry(
  url: string,
  init: RequestInit,
  label: string,
  deps: { fetchFn: typeof fetch; logger: AzureClientDeps['logger']; signal?: AbortSignal },
  options: { allow404?: boolean } = {},
): Promise<Response> {
  const { fetchFn, logger, signal } = deps;
  const allow404 = options.allow404 ?? false;

  let transientAttempts = 0;
  let rateLimitAttempts = 0;
  let lastError: AzureClientError | null = null;

  // Attempt loop. We use unbounded `for` and break/throw inside; the two
  // counters above enforce per-category caps so we cannot loop forever.
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) {
      throw new AzureClientError(
        `aborted before ${label}`,
        null,
        'network',
        transientAttempts + rateLimitAttempts,
      );
    }

    const startedAt = Date.now();
    let response: Response;
    try {
      response = await fetchFn(url, { ...init, signal });
    } catch (err) {
      if (isAbortError(err)) {
        // Surface abort distinctly so the orchestrator can map it to
        // `deadline-exceeded` log stage rather than a generic network
        // failure.
        const e = new AzureClientError(
          `aborted during ${label}`,
          null,
          'network',
          transientAttempts + rateLimitAttempts,
        );
        throw e;
      }
      if (!isNetworkError(err)) {
        // Unexpected throw shape — surface verbatim wrapped in our error
        // class so callers don't need a third branch.
        throw new AzureClientError(
          `unexpected error during ${label}: ${(err as Error).message ?? String(err)}`,
          null,
          'network',
          transientAttempts + rateLimitAttempts,
        );
      }
      const durationMs = Date.now() - startedAt;
      lastError = new AzureClientError(
        `network failure on ${label}: ${(err as Error).message}`,
        null,
        'network',
        transientAttempts,
      );
      logger.stage('http-attempt', durationMs, {
        status: null,
        label,
        attempt,
        retryCategory: 'network',
      });
      if (transientAttempts >= MAX_TRANSIENT_RETRIES) {
        throw lastError;
      }
      transientAttempts++;
      await sleep(backoffMs(attempt), signal);
      continue;
    }

    const durationMs = Date.now() - startedAt;
    logger.stage('http-attempt', durationMs, {
      status: response.status,
      label,
      attempt,
    });

    const status = response.status;

    // Success — 2xx.
    if (status >= 200 && status < 300) {
      return response;
    }

    // Allowed 404 for `getItem`. We return the response so the caller
    // can resolve to `null` without re-fetching.
    if (status === 404 && allow404) {
      return response;
    }

    // 401 / 403 — fail fast (Req 3.5). No retry.
    if (status === 401 || status === 403) {
      throw new AzureClientError(
        `azure auth failure (${status}) on ${label}`,
        status,
        'auth',
        transientAttempts + rateLimitAttempts,
      );
    }

    // 429 — honor Retry-After (Req 7.5).
    if (status === 429) {
      if (rateLimitAttempts >= MAX_RATE_LIMIT_RETRIES) {
        throw new AzureClientError(
          `azure rate limit exhausted (${status}) on ${label}`,
          status,
          'transient',
          rateLimitAttempts,
        );
      }
      const waitMs = parseRetryAfter(response.headers.get('retry-after'));
      rateLimitAttempts++;
      await sleep(waitMs, signal);
      continue;
    }

    // Other 4xx — fail fast (Req 3.7).
    if (status >= 400 && status < 500) {
      throw new AzureClientError(
        `azure client error (${status}) on ${label}`,
        status,
        'client-error',
        transientAttempts + rateLimitAttempts,
      );
    }

    // 5xx — exponential backoff (Req 3.6).
    if (status >= 500 && status < 600) {
      if (transientAttempts >= MAX_TRANSIENT_RETRIES) {
        throw new AzureClientError(
          `azure transient failure (${status}) on ${label}`,
          status,
          'transient',
          transientAttempts,
        );
      }
      transientAttempts++;
      await sleep(backoffMs(attempt), signal);
      continue;
    }

    // Any other status (1xx, 3xx redirects fetch normally follows) is
    // unexpected — surface verbatim.
    throw new AzureClientError(
      `azure unexpected status (${status}) on ${label}`,
      status,
      'client-error',
      transientAttempts + rateLimitAttempts,
    );
  }
}

/** Safe JSON parse + zod parse. Wraps parse failures in
 *  `AzureClientError(category: 'parse-error')` so callers don't have to
 *  inspect zod's error shape. */
async function parseResponse<T>(
  response: Response,
  schema: z.ZodType<T>,
  label: string,
): Promise<T> {
  let raw: unknown;
  try {
    raw = await response.json();
  } catch (err) {
    throw new AzureClientError(
      `failed to read JSON body for ${label}: ${(err as Error).message}`,
      response.status,
      'parse-error',
    );
  }
  const result = schema.safeParse(raw);
  if (!result.success) {
    throw new AzureClientError(
      `azure response schema mismatch on ${label}: ${result.error.message}`,
      response.status,
      'parse-error',
    );
  }
  return result.data;
}

/** Azure REST returns list endpoints as `{ value: T[], count?: number }`.
 *  Build a one-off schema rather than caching for clarity. */
function listSchema<T extends z.ZodTypeAny>(itemSchema: T): z.ZodObject<{ value: z.ZodArray<T> }> {
  return z.object({ value: z.array(itemSchema) });
}

/** URL builder for the PR collection root. Centralized so a typo on the
 *  `_apis/git/repositories/...` path can't happen in 6 different places. */
function prRoot(key: PullRequestKey): string {
  const { organization, project, repositoryId, pullRequestId } = key;
  return `https://dev.azure.com/${encodeURIComponent(organization)}/${encodeURIComponent(project)}/_apis/git/repositories/${encodeURIComponent(repositoryId)}/pullRequests/${pullRequestId}`;
}

/** URL builder for the repository root (`getItem` only). */
function repoRoot(key: RepositoryKey): string {
  const { organization, project, repositoryId } = key;
  return `https://dev.azure.com/${encodeURIComponent(organization)}/${encodeURIComponent(project)}/_apis/git/repositories/${encodeURIComponent(repositoryId)}`;
}

export function createAzureDevOpsClient(deps: AzureClientDeps): AzureDevOpsClient {
  const { pat, signal, logger } = deps;
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const authHeader = basicAuthHeader(pat);

  const baseHeaders: Record<string, string> = {
    Authorization: authHeader,
    Accept: 'application/json',
  };

  async function get<T>(url: string, schema: z.ZodType<T>, label: string): Promise<T> {
    const response = await fetchWithRetry(url, { method: 'GET', headers: baseHeaders }, label, {
      fetchFn,
      logger,
      signal,
    });
    return parseResponse(response, schema, label);
  }

  return {
    async getPullRequest(key) {
      const url = `${prRoot(key)}?api-version=${API_VERSION}`;
      return get(url, PullRequestSummarySchema, 'getPullRequest');
    },

    async listIterations(key) {
      const url = `${prRoot(key)}/iterations?api-version=${API_VERSION}`;
      const result = await get(url, listSchema(IterationSchema), 'listIterations');
      return result.value;
    },

    async getIterationChanges(key, iterationId) {
      const aggregated: IterationChange[] = [];
      let skip = 0;
      let pagesFetched = 0;
      let apiPageLimitReached = false;

      while (pagesFetched < MAX_CHANGES_PAGES) {
        const url = `${prRoot(key)}/iterations/${iterationId}/changes?$top=${PAGE_SIZE}&$skip=${skip}&api-version=${API_VERSION}`;
        const page = await get(url, IterationChangeListResponseSchema, 'getIterationChanges');
        aggregated.push(...page.changeEntries);
        pagesFetched++;
        if (page.nextSkip === undefined) {
          // Final page — Azure stopped returning a continuation cursor.
          return {
            changeEntries: aggregated,
            pagesFetched,
            apiPageLimitReached: false,
            totalEntriesFetched: aggregated.length,
          };
        }
        skip = page.nextSkip;
        if (pagesFetched >= MAX_CHANGES_PAGES) {
          // Hit the safety cap; Azure has more pages but we stop.
          apiPageLimitReached = true;
          break;
        }
      }

      return {
        changeEntries: aggregated,
        pagesFetched,
        apiPageLimitReached,
        totalEntriesFetched: aggregated.length,
      };
    },

    async getItem(repoKey, path, commitId) {
      const url = `${repoRoot(repoKey)}/items?path=${encodeURIComponent(path)}&versionDescriptor.version=${encodeURIComponent(commitId)}&versionDescriptor.versionType=commit&includeContent=true&api-version=${API_VERSION}`;
      const response = await fetchWithRetry(
        url,
        { method: 'GET', headers: baseHeaders },
        'getItem',
        { fetchFn, logger, signal },
        { allow404: true },
      );
      if (response.status === 404) {
        // Drain the body so the underlying socket can be reused.
        try {
          await response.text();
        } catch {
          // Best-effort drain; ignore.
        }
        return null;
      }
      return parseResponse(response, ItemContentSchema, 'getItem');
    },

    async listThreads(key) {
      const url = `${prRoot(key)}/threads?api-version=${API_VERSION}`;
      const result = await get(url, listSchema(ThreadSchema), 'listThreads');
      return result.value;
    },

    async postThread(key, body) {
      const url = `${prRoot(key)}/threads?api-version=${API_VERSION}`;
      const response = await fetchWithRetry(
        url,
        {
          method: 'POST',
          headers: {
            ...baseHeaders,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
        },
        'postThread',
        { fetchFn, logger, signal },
      );
      return parseResponse(response, ThreadSchema, 'postThread');
    },
  };
}
