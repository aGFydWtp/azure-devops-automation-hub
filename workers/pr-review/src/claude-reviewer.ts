// ClaudeReviewer — `@anthropic-ai/sdk` ラッパで、PR レビュー本文を Anthropic
// Claude API から取得する worker 側 adapter。
//
// Requirements covered: 1.5, 4.1, 4.3, 4.4, 4.5, 7.5, 8.4, 9.5
// Boundary: workers/pr-review/claude-reviewer (task 3.3)
//
// Spec anchors:
// - Req 1.5: worker 全体 deadline 5 分の内訳 — Claude single-call は最大 2.5 分
//   (`timeout: 150_000`)。残予算が足りなければ Orchestrator 側の DeadlineGuard が
//   `AbortSignal` を発火し、ここでは `ClaudeTransientError` として上方伝播する。
// - Req 4.1: モデルは `claude-sonnet-4-6`(design.md 決定)。
// - Req 4.3: SDK が 408 / 409 / 429 / 5xx を自動再試行する。`maxRetries: 2` で
//   1 起動内 3 回(初回 + 2 再試行)上限。
// - Req 4.4: 401 / 403 / 400 は SDK が即 throw → `ClaudePermanentError` に wrap、
//   再試行はせず終了コード非ゼロで上位に伝播。
// - Req 4.5: 戻り値に `model` / `usage`(input/output/cache_read tokens)を含め、
//   logger.stage('claude-api', durationMs, { status, model, input_tokens, output_tokens })
//   で観測可能にする。
// - Req 7.5: cross-build retry store を持たない。SDK の `maxRetries: 2` のみが
//   有限再試行の根拠。
// - Req 8.4: HTTP status / retries / usage は単一の logger.stage に揃える。
// - Req 9.5: `apiKey` は constructor 引数のみで取り、`process.env.ANTHROPIC_API_KEY`
//   経由のフォールバックは禁止。テストでは `dummy-sk-ant-*` で動作確認できる。
//
// Design notes:
// - SDK は `apiKey` を渡されたら env 経路を取らない。明示的に `apiKey` を構築引数で
//   注入することで、テストでも本番でも env への暗黙依存が消える。
// - `fetch` は constructor で注入可能(default は `globalThis.fetch`)。これにより
//   `undici.MockAgent` + `setGlobalDispatcher` でネットワーク層を差し替えできる。
//   `undici.fetch` は global dispatcher を honor するため、テストではそれを渡す。
// - SDK は内部で AbortController を組み合わせて使う。caller が渡した `signal` は
//   `messages.create(..., { signal })` の RequestOptions に流して、SDK 側の
//   tieAbort 処理に乗せる。signal abort 時に SDK が投げる
//   `APIUserAbortError` / `APIConnectionTimeoutError` は `ClaudeTransientError`
//   に統一的に wrap し、Orchestrator の deadline 経路と整合させる。
// - エラー分類は status コードベース:
//     * 400 / 401 / 403          → permanent
//     * その他(SDK が retry 後に throw した APIError / APIConnectionError 等)→ transient
//   この境界は requirements.md Req 4.3 / 4.4 と一対一対応する。

import Anthropic, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
} from '@anthropic-ai/sdk';
import type { Logger } from './logger.js';

// ---------------------------------------------------------------------------
// Constants — single source of truth for the model, max_tokens, retries, timeout.
// ---------------------------------------------------------------------------

/** Model identifier (Req 4.1 / design.md ClaudeReviewer §Responsibilities). */
const MODEL = 'claude-sonnet-4-6';

/**
 * `max_tokens` cap on the Anthropic response. 4096 はレビュー本文として十分大きく、
 * Claude が冗長すぎる出力で response budget を浪費するのを防ぐ。design.md には
 * 明示値の指定はないが、PR コメント本文として Markdown 数百行を許容する余白として
 * 4096 を選んでいる。
 */
const MAX_TOKENS = 4096;

/** SDK 内蔵 retry の上限(Req 4.3 / 7.5)。 */
const SDK_MAX_RETRIES = 2;

/** Single-call timeout(Req 1.5 budget allocation: 2.5 分)。 */
const SDK_TIMEOUT_MS = 150_000;

// ---------------------------------------------------------------------------
// Error types — surfaced to Orchestrator for exit-code & retry decisions.
// ---------------------------------------------------------------------------

/**
 * 恒久エラー: 400 / 401 / 403。worker は再試行せず非ゼロ終了する。
 * `status` は元の HTTP status、`type` は Anthropic レスポンスの `error.type`
 * (例: `authentication_error`, `permission_error`, `invalid_request_error`)。
 */
export class ClaudePermanentError extends Error {
  public readonly status: number;
  public readonly type: string;
  public override readonly cause: unknown;

  constructor(message: string, status: number, type: string, cause?: unknown) {
    super(message);
    this.name = 'ClaudePermanentError';
    this.status = status;
    this.type = type;
    this.cause = cause;
  }
}

/**
 * Transient エラー: timeout / abort / 408 / 409 / 429 / 5xx を SDK が exhaust
 * した後の最終 throw。Orchestrator は再試行せず exit 非ゼロで終了する
 * (Req 7.5: cross-build retry store を持たない)。
 */
export class ClaudeTransientError extends Error {
  public readonly status: number | null;
  public override readonly cause: unknown;

  constructor(message: string, status: number | null, cause?: unknown) {
    super(message);
    this.name = 'ClaudeTransientError';
    this.status = status;
    this.cause = cause;
  }
}

// ---------------------------------------------------------------------------
// Public input / output shapes — match what PromptBuilder produces.
// ---------------------------------------------------------------------------

/** One ephemeral-cached system block, identical to `PromptOutput['system'][number]`. */
export interface ClaudeSystemBlock {
  readonly type: 'text';
  readonly text: string;
  readonly cache_control?: { readonly type: 'ephemeral' };
}

/** One user message, identical to `PromptOutput['messages'][number]`. */
export interface ClaudeUserMessage {
  readonly role: 'user';
  readonly content: string;
}

/** Successful review return. `usage` mirrors Anthropic's `Usage` shape. */
export interface ClaudeReviewResult {
  readonly text: string;
  readonly usage: {
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly cache_creation_input_tokens?: number;
    readonly cache_read_input_tokens?: number;
  };
  readonly model: string;
}

/** Input bag for `review()`. `signal` allows the Orchestrator's DeadlineGuard
 *  to cancel an in-flight Claude call when the global 5-minute budget tips. */
export interface ClaudeReviewInput {
  readonly system: ReadonlyArray<ClaudeSystemBlock>;
  readonly messages: ReadonlyArray<ClaudeUserMessage>;
  readonly signal?: AbortSignal;
}

/** The minimal external surface. State-mutating APIs (caching, streaming,
 *  batches) are deliberately NOT exposed. */
export interface ClaudeReviewer {
  review(input: ClaudeReviewInput): Promise<ClaudeReviewResult>;
}

/** Constructor dependencies. `fetch` is overridable for unit-test injection. */
export interface ClaudeReviewerDeps {
  readonly apiKey: string;
  readonly logger: Pick<Logger, 'info' | 'warn' | 'error' | 'stage'>;
  readonly fetch?: typeof fetch;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Build a ClaudeReviewer instance. The Anthropic client is constructed eagerly
 * so configuration (apiKey / retries / timeout / fetch) is captured once at
 * boot — subsequent `review()` calls reuse it without re-allocating.
 */
export function createClaudeReviewer(deps: ClaudeReviewerDeps): ClaudeReviewer {
  // The SDK accepts `apiKey` directly; passing it here means the SDK will NOT
  // fall through to `process.env.ANTHROPIC_API_KEY` (Req 9.5).
  // `maxRetries: 2` (Req 4.3 / 7.5) and `timeout: 150_000` (Req 1.5) are the
  // hard-coded values the spec mandates.
  const client = new Anthropic({
    apiKey: deps.apiKey,
    maxRetries: SDK_MAX_RETRIES,
    timeout: SDK_TIMEOUT_MS,
    // `fetch` is forwarded only when explicitly injected. When omitted we let
    // the SDK use its own default (`globalThis.fetch`) so we don't accidentally
    // bypass any Node-version-specific fetch behavior.
    ...(deps.fetch !== undefined
      ? { fetch: deps.fetch as unknown as typeof globalThis.fetch }
      : {}),
  });

  return {
    async review({ system, messages, signal }) {
      const startedAt = Date.now();

      try {
        // The SDK's RequestOptions takes `signal` for per-call cancellation,
        // which is exactly the Orchestrator's DeadlineGuard contract.
        const response = await client.messages.create(
          {
            model: MODEL,
            max_tokens: MAX_TOKENS,
            // Spread the readonly arrays into mutable copies for the SDK type.
            system: [...system],
            messages: [...messages],
          },
          signal !== undefined ? { signal } : undefined,
        );

        // Concatenate every text-type content block into a single string. The
        // SDK can in principle return tool_use / thinking blocks, but for this
        // worker's prompt (no tools, no thinking config) we expect text-only.
        // Any non-text block is silently skipped — the model returning one is
        // a contract violation we treat as "no extra text contribution".
        const text = response.content
          .filter((block) => block.type === 'text')
          .map((block) => (block.type === 'text' ? block.text : ''))
          .join('\n');

        const usage = {
          input_tokens: response.usage.input_tokens,
          output_tokens: response.usage.output_tokens,
          ...(response.usage.cache_creation_input_tokens !== undefined &&
          response.usage.cache_creation_input_tokens !== null
            ? { cache_creation_input_tokens: response.usage.cache_creation_input_tokens }
            : {}),
          ...(response.usage.cache_read_input_tokens !== undefined &&
          response.usage.cache_read_input_tokens !== null
            ? { cache_read_input_tokens: response.usage.cache_read_input_tokens }
            : {}),
        } as const;

        // Single stage log per call, in the same shape as azure-devops-client's
        // `http-attempt` records, so dashboards can pivot on `stage` uniformly.
        deps.logger.stage('claude-api', Date.now() - startedAt, {
          status: 200,
          model: response.model,
          input_tokens: usage.input_tokens,
          output_tokens: usage.output_tokens,
          ...(usage.cache_read_input_tokens !== undefined
            ? { cache_read_input_tokens: usage.cache_read_input_tokens }
            : {}),
        });

        return { text, usage, model: response.model };
      } catch (err) {
        // ---------------------------------------------------------------
        // Error classification (Req 4.3 / 4.4 / 7.5)
        // ---------------------------------------------------------------
        // The SDK throws:
        //   * `APIError` (with `.status`) once it has exhausted retries for
        //     non-2xx responses.
        //   * `APIConnectionTimeoutError` / `APIConnectionError` for
        //     network-layer failures.
        //   * `APIUserAbortError` when the caller-provided AbortSignal fires
        //     (DeadlineGuard).
        // Permanent: 400 / 401 / 403 — never retry, exit non-zero.
        // Transient: anything else (timeout / abort / 408 / 409 / 429 / 5xx
        // after retries) — Orchestrator surfaces as a transient failure.
        const durationMs = Date.now() - startedAt;

        // Abort / timeout — bucket as transient regardless of subclass details.
        if (err instanceof APIUserAbortError || err instanceof APIConnectionTimeoutError) {
          deps.logger.stage('claude-api', durationMs, {
            status: null,
            error: 'transient',
            kind: err instanceof APIUserAbortError ? 'abort' : 'timeout',
          });
          throw new ClaudeTransientError(
            err instanceof APIUserAbortError
              ? 'Claude API call aborted by deadline / caller signal'
              : 'Claude API call timed out',
            null,
            err,
          );
        }

        if (err instanceof APIError) {
          const status = typeof err.status === 'number' ? err.status : null;
          // `error.type` on the Anthropic response body, e.g. `authentication_error`.
          const errorType = err.type ?? '';

          if (status === 400 || status === 401 || status === 403) {
            deps.logger.stage('claude-api', durationMs, {
              status,
              error: 'permanent',
              error_type: errorType,
            });
            throw new ClaudePermanentError(
              `Claude API permanent error (status ${status})`,
              status,
              errorType,
              err,
            );
          }

          // Everything else after SDK exhausted retries is transient:
          // 408 / 409 / 429 / 5xx and any unexpected status.
          deps.logger.stage('claude-api', durationMs, {
            status,
            error: 'transient',
            error_type: errorType,
          });
          throw new ClaudeTransientError(
            `Claude API transient error (status ${status ?? 'unknown'})`,
            status,
            err,
          );
        }

        // APIConnectionError (network) — transient.
        if (err instanceof APIConnectionError) {
          deps.logger.stage('claude-api', durationMs, {
            status: null,
            error: 'transient',
            kind: 'network',
          });
          throw new ClaudeTransientError('Claude API network error', null, err);
        }

        // Genuinely unexpected error (non-Anthropic origin). Surface as
        // transient — non-zero exit is correct; retrying lies with humans.
        deps.logger.stage('claude-api', durationMs, {
          status: null,
          error: 'transient',
          kind: 'unknown',
        });
        throw new ClaudeTransientError(
          `Claude API unexpected error: ${(err as Error)?.message ?? 'unknown'}`,
          null,
          err,
        );
      }
    },
  };
}
