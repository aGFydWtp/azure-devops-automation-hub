// Unit tests for `claude-reviewer.ts` — Anthropic SDK wrapper with retry,
// timeout, abort, and usage forwarding.
//
// Requirements covered: 1.5, 4.1, 4.3, 4.4, 4.5, 7.5, 8.4, 9.5
// Boundary: workers/pr-review/claude-reviewer (task 3.3)
//
// Spec anchors:
// - Req 4.1: Claude API でレビュー生成 (`claude-sonnet-4-6` モデル)。
// - Req 4.3: transient errors (408/409/429/5xx) → SDK 内蔵 exp backoff retry
//   (`maxRetries: 2`).
// - Req 4.4: permanent errors (401/403/400) → 即 throw、再試行なし。
// - Req 4.5: model name + input/output tokens を logger.stage で記録、
//   呼出側に `usage` を伝播する。
// - Req 7.5: 1 起動内有限再試行(SDK の `maxRetries: 2` がそれ)。
// - Req 8.4: 各 HTTP 試行の status / retry 回数を logger.stage で記録。
// - Req 9.5: dummy key で動作(`process.env.ANTHROPIC_API_KEY` を読まない)。
//
// Test strategy notes:
// - `undici.MockAgent` でネットワーク層をモック。Anthropic SDK は内部で
//   `globalThis.fetch` を使うが、ここでは `fetch` を constructor 経由で注入し、
//   `undici.fetch`(`setGlobalDispatcher(mockAgent)` を honor する)を渡す。
// - Anthropic SDK の自動 retry は内部的に `setTimeout` を使うため、retry を
//   待つテストでは `vi.useFakeTimers` + `advanceTimersByTimeAsync` で時計を
//   進める。テストが分単位で待つことはない。

import {
  type Dispatcher,
  getGlobalDispatcher,
  MockAgent,
  setGlobalDispatcher,
  fetch as undiciFetch,
} from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ClaudePermanentError,
  ClaudeTransientError,
  createClaudeReviewer,
} from './claude-reviewer.js';
import type { Logger } from './logger.js';

const API_HOST = 'https://api.anthropic.com';
const MESSAGES_PATH = '/v1/messages';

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

const SYSTEM_BLOCK = [
  {
    type: 'text' as const,
    text: 'You are a PR review assistant.',
    cache_control: { type: 'ephemeral' as const },
  },
];
const USER_MESSAGES = [
  {
    role: 'user' as const,
    content: 'Review this PR.',
  },
];

/** Successful Anthropic `messages.create` response body. */
function successBody(): Record<string, unknown> {
  return {
    id: 'msg_test_1',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-4-6',
    content: [{ type: 'text', text: 'review body' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 100, output_tokens: 200 },
  };
}

/** Response headers the Anthropic SDK requires to parse the body as JSON. */
const JSON_HEADERS = { 'content-type': 'application/json' };

let originalDispatcher: Dispatcher;
let mockAgent: MockAgent;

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
// (a) system.cache_control reaches the wire
// ─────────────────────────────────────────────────────────────────────────────

describe('ClaudeReviewer — wire format (Req 4.1)', () => {
  it('POSTs `system` with `cache_control: { type: "ephemeral" }` to /v1/messages', async () => {
    let receivedBody: string | undefined;
    const pool = mockAgent.get(API_HOST);
    pool.intercept({ path: MESSAGES_PATH, method: 'POST' }).reply((req) => {
      receivedBody = typeof req.body === 'string' ? req.body : '';
      return { statusCode: 200, data: successBody(), responseOptions: { headers: JSON_HEADERS } };
    });

    const { logger } = createTestLogger();
    const reviewer = createClaudeReviewer({
      apiKey: 'dummy-sk-ant-test-a',
      logger,
      fetch: undiciFetch as unknown as typeof fetch,
    });

    await reviewer.review({ system: SYSTEM_BLOCK, messages: USER_MESSAGES });

    expect(receivedBody).toBeDefined();
    const parsed = JSON.parse(receivedBody ?? '{}');
    expect(parsed.model).toBe('claude-sonnet-4-6');
    expect(Array.isArray(parsed.system)).toBe(true);
    expect(parsed.system[0]).toMatchObject({
      type: 'text',
      cache_control: { type: 'ephemeral' },
    });
    expect(parsed.messages[0]).toMatchObject({ role: 'user' });
  });

  it('sends max_tokens on the request body', async () => {
    let receivedBody: string | undefined;
    const pool = mockAgent.get(API_HOST);
    pool.intercept({ path: MESSAGES_PATH, method: 'POST' }).reply((req) => {
      receivedBody = typeof req.body === 'string' ? req.body : '';
      return { statusCode: 200, data: successBody(), responseOptions: { headers: JSON_HEADERS } };
    });

    const { logger } = createTestLogger();
    const reviewer = createClaudeReviewer({
      apiKey: 'dummy-sk-ant-test-b',
      logger,
      fetch: undiciFetch as unknown as typeof fetch,
    });

    await reviewer.review({ system: SYSTEM_BLOCK, messages: USER_MESSAGES });

    const parsed = JSON.parse(receivedBody ?? '{}');
    expect(typeof parsed.max_tokens).toBe('number');
    expect(parsed.max_tokens).toBeGreaterThan(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (b) maxRetries: 2 + timeout: 150_000 propagate to SDK construction
// ─────────────────────────────────────────────────────────────────────────────

describe('ClaudeReviewer — SDK retry / timeout configuration (Req 4.3, 7.5)', () => {
  it('5xx-only loop terminates after 1 initial + 2 retries = 3 attempts (maxRetries: 2)', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const pool = mockAgent.get(API_HOST);
    pool
      .intercept({ path: MESSAGES_PATH, method: 'POST' })
      .reply(() => {
        calls++;
        return {
          statusCode: 500,
          data: { error: { type: 'api_error', message: 'boom' } },
          responseOptions: { headers: JSON_HEADERS },
        };
      })
      .persist();

    const { logger } = createTestLogger();
    const reviewer = createClaudeReviewer({
      apiKey: 'dummy-sk-ant-test-c',
      logger,
      fetch: undiciFetch as unknown as typeof fetch,
    });

    const promise = reviewer
      .review({ system: SYSTEM_BLOCK, messages: USER_MESSAGES })
      .catch((err) => err);
    // SDK uses exponential backoff (~500ms base, jittered). Generous advance.
    await vi.advanceTimersByTimeAsync(60_000);
    const err = await promise;

    expect(err).toBeInstanceOf(ClaudeTransientError);
    // Initial + 2 retries = 3 total attempts (Req 4.3 / 7.5).
    expect(calls).toBe(3);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (c) 429 then 200 → SDK auto-retries, final success returns text
// ─────────────────────────────────────────────────────────────────────────────

describe('ClaudeReviewer — transient retry success (Req 4.3)', () => {
  it('429 followed by 200 → SDK retries once, returns text from final response', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const pool = mockAgent.get(API_HOST);
    pool
      .intercept({ path: MESSAGES_PATH, method: 'POST' })
      .reply(() => {
        calls++;
        if (calls === 1) {
          return {
            statusCode: 429,
            data: { error: { type: 'rate_limit_error', message: 'slow down' } },
            responseOptions: { headers: { ...JSON_HEADERS, 'retry-after': '0' } },
          };
        }
        return { statusCode: 200, data: successBody(), responseOptions: { headers: JSON_HEADERS } };
      })
      .persist();

    const { logger } = createTestLogger();
    const reviewer = createClaudeReviewer({
      apiKey: 'dummy-sk-ant-test-d',
      logger,
      fetch: undiciFetch as unknown as typeof fetch,
    });

    const promise = reviewer.review({ system: SYSTEM_BLOCK, messages: USER_MESSAGES });
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await promise;

    expect(result.text).toBe('review body');
    expect(calls).toBe(2);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (d) 401 → ClaudePermanentError, no retry
// ─────────────────────────────────────────────────────────────────────────────

describe('ClaudeReviewer — permanent error mapping (Req 4.4)', () => {
  it('401 throws ClaudePermanentError and does NOT retry', async () => {
    let calls = 0;
    const pool = mockAgent.get(API_HOST);
    pool
      .intercept({ path: MESSAGES_PATH, method: 'POST' })
      .reply(() => {
        calls++;
        return {
          statusCode: 401,
          data: { error: { type: 'authentication_error', message: 'invalid key' } },
          responseOptions: { headers: JSON_HEADERS },
        };
      })
      .persist();

    const { logger } = createTestLogger();
    const reviewer = createClaudeReviewer({
      apiKey: 'dummy-sk-ant-test-e',
      logger,
      fetch: undiciFetch as unknown as typeof fetch,
    });

    let thrown: unknown;
    try {
      await reviewer.review({ system: SYSTEM_BLOCK, messages: USER_MESSAGES });
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(ClaudePermanentError);
    expect((thrown as ClaudePermanentError).status).toBe(401);
    expect(calls).toBe(1);
  });

  it('403 throws ClaudePermanentError and does NOT retry', async () => {
    let calls = 0;
    const pool = mockAgent.get(API_HOST);
    pool
      .intercept({ path: MESSAGES_PATH, method: 'POST' })
      .reply(() => {
        calls++;
        return {
          statusCode: 403,
          data: { error: { type: 'permission_error', message: 'forbidden' } },
          responseOptions: { headers: JSON_HEADERS },
        };
      })
      .persist();

    const { logger } = createTestLogger();
    const reviewer = createClaudeReviewer({
      apiKey: 'dummy-sk-ant-test-f',
      logger,
      fetch: undiciFetch as unknown as typeof fetch,
    });

    await expect(
      reviewer.review({ system: SYSTEM_BLOCK, messages: USER_MESSAGES }),
    ).rejects.toBeInstanceOf(ClaudePermanentError);
    expect(calls).toBe(1);
  });

  it('400 throws ClaudePermanentError and does NOT retry', async () => {
    let calls = 0;
    const pool = mockAgent.get(API_HOST);
    pool
      .intercept({ path: MESSAGES_PATH, method: 'POST' })
      .reply(() => {
        calls++;
        return {
          statusCode: 400,
          data: { error: { type: 'invalid_request_error', message: 'bad input' } },
          responseOptions: { headers: JSON_HEADERS },
        };
      })
      .persist();

    const { logger } = createTestLogger();
    const reviewer = createClaudeReviewer({
      apiKey: 'dummy-sk-ant-test-g',
      logger,
      fetch: undiciFetch as unknown as typeof fetch,
    });

    await expect(
      reviewer.review({ system: SYSTEM_BLOCK, messages: USER_MESSAGES }),
    ).rejects.toBeInstanceOf(ClaudePermanentError);
    expect(calls).toBe(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (e) AbortSignal → ClaudeTransientError
// ─────────────────────────────────────────────────────────────────────────────

describe('ClaudeReviewer — abort propagates to transient error (Req 7.5)', () => {
  it('aborted signal before request → ClaudeTransientError', async () => {
    // The mock would respond, but the controller aborts before fetch even sends.
    const pool = mockAgent.get(API_HOST);
    pool
      .intercept({ path: MESSAGES_PATH, method: 'POST' })
      .reply(200, successBody(), { headers: JSON_HEADERS })
      .persist();

    const controller = new AbortController();
    controller.abort();

    const { logger } = createTestLogger();
    const reviewer = createClaudeReviewer({
      apiKey: 'dummy-sk-ant-test-h',
      logger,
      fetch: undiciFetch as unknown as typeof fetch,
    });

    await expect(
      reviewer.review({
        system: SYSTEM_BLOCK,
        messages: USER_MESSAGES,
        signal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(ClaudeTransientError);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (f) usage propagation
// ─────────────────────────────────────────────────────────────────────────────

describe('ClaudeReviewer — usage forwarded to caller (Req 4.5)', () => {
  it('returns usage.input_tokens / output_tokens from the SDK response', async () => {
    const pool = mockAgent.get(API_HOST);
    pool.intercept({ path: MESSAGES_PATH, method: 'POST' }).reply(
      200,
      {
        id: 'msg_usage',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: 'response' }],
        stop_reason: 'end_turn',
        usage: {
          input_tokens: 1234,
          output_tokens: 567,
          cache_read_input_tokens: 800,
        },
      },
      { headers: JSON_HEADERS },
    );

    const { logger } = createTestLogger();
    const reviewer = createClaudeReviewer({
      apiKey: 'dummy-sk-ant-test-i',
      logger,
      fetch: undiciFetch as unknown as typeof fetch,
    });

    const result = await reviewer.review({ system: SYSTEM_BLOCK, messages: USER_MESSAGES });
    expect(result.usage.input_tokens).toBe(1234);
    expect(result.usage.output_tokens).toBe(567);
    expect(result.usage.cache_read_input_tokens).toBe(800);
    expect(result.model).toBe('claude-sonnet-4-6');
    expect(result.text).toBe('response');
  });

  it('logs status / model / token counts to logger.stage("claude-api", ...)', async () => {
    const pool = mockAgent.get(API_HOST);
    pool
      .intercept({ path: MESSAGES_PATH, method: 'POST' })
      .reply(200, successBody(), { headers: JSON_HEADERS });

    const { logger, calls } = createTestLogger();
    const reviewer = createClaudeReviewer({
      apiKey: 'dummy-sk-ant-test-j',
      logger,
      fetch: undiciFetch as unknown as typeof fetch,
    });

    await reviewer.review({ system: SYSTEM_BLOCK, messages: USER_MESSAGES });

    const claudeApiLogs = calls.stage.mock.calls.filter((c) => c[0] === 'claude-api');
    expect(claudeApiLogs).toHaveLength(1);
    const [name, durationMs, fields] = claudeApiLogs[0] ?? [];
    expect(name).toBe('claude-api');
    expect(typeof durationMs).toBe('number');
    expect(fields).toMatchObject({
      status: 200,
      model: 'claude-sonnet-4-6',
      input_tokens: 100,
      output_tokens: 200,
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// (g) Dummy key works (no env lookup)
// ─────────────────────────────────────────────────────────────────────────────

describe('ClaudeReviewer — dummy key works without env (Req 9.5)', () => {
  it('does NOT read process.env.ANTHROPIC_API_KEY; uses constructor-provided apiKey', async () => {
    const originalEnv = process.env.ANTHROPIC_API_KEY;
    // Clear the env to prove the SDK does not fall back to it.
    delete process.env.ANTHROPIC_API_KEY;

    try {
      let receivedAuth: string | undefined;
      const pool = mockAgent.get(API_HOST);
      pool.intercept({ path: MESSAGES_PATH, method: 'POST' }).reply((req) => {
        const headers = new Headers(req.headers as Record<string, string>);
        receivedAuth = headers.get('x-api-key') ?? undefined;
        return { statusCode: 200, data: successBody(), responseOptions: { headers: JSON_HEADERS } };
      });

      const { logger } = createTestLogger();
      const reviewer = createClaudeReviewer({
        apiKey: 'dummy-sk-ant-not-an-env-key',
        logger,
        fetch: undiciFetch as unknown as typeof fetch,
      });

      const result = await reviewer.review({
        system: SYSTEM_BLOCK,
        messages: USER_MESSAGES,
      });
      expect(result.text).toBe('review body');
      // The Anthropic SDK ships API keys via the `x-api-key` header.
      expect(receivedAuth).toBe('dummy-sk-ant-not-an-env-key');
    } finally {
      if (originalEnv !== undefined) {
        process.env.ANTHROPIC_API_KEY = originalEnv;
      }
    }
  });
});
