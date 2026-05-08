// Router-side SQS SendMessage wrapper.
//
// Requirements covered: 5.1, 5.3, 5.4
// Boundary: lambda/router/enqueue (task 2.7)
//
// Spec anchors:
// - requirements.md Requirement 5 / AC 5.1: dedup を通過したイベントの正規化
//   結果がキューに投入されたとき、HTTP 200 を Service Hook 呼び出し元に
//   返却する(成功経路)。
// - requirements.md Requirement 5 / AC 5.3: キューへの投入が一過性で
//   失敗したときは規定回数まで自動的に再試行する。AWS SDK 既定の retry
//   strategy(指数バックオフ + 既定 maxAttempts=3)に委譲する。
// - requirements.md Requirement 5 / AC 5.4: 規定回数の再試行後もキュー投入
//   が失敗するときは HTTP 5xx を返却して Service Hook 側のリトライに委ねる。
//   本モジュールは持続失敗を {@link EnqueueTransientError} として throw し、
//   handler.ts が 503 + `Retry-After: 30` ヘッダに変換する。
// - design.md "Components and Interfaces" line 234: Router 内部 `enqueue.ts`
//   は SQS SendMessage ラッパーで、SDK 既定 retry の後で持続失敗した時は
//   専用例外を throw する(handler が 503 + Retry-After に変換)。
// - design.md "Synchronous Path" line 342: 「Enqueue NO retries exhausted →
//   503 + Retry-After + log enqueue-failed」分岐の終点。
// - design.md "Error Handling" line 347: 一時的インフラ障害(SQS / SSM / DDB
//   の SDK retry 後失敗)は HTTP 503 + `Retry-After` ヘッダで Service Hook
//   再送(`408/502/503/504`、最大 8 回)に委ねる。
// - design.md "Requirements Traceability" line 576: AC 5.4 は handler の
//   catch で「一時的失敗 → HTTP 503 + `Retry-After: 30`」に分岐する。
// - design.md "Public API Surface" line 620: `enqueue.ts` は SQS SendMessage
//   (リトライ・タイムアウト)を提供し、5.1/5.3/5.4 を担う。

import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';

/**
 * Persistent (post-retry) SQS enqueue failure.
 *
 * The SDK's built-in retry strategy(既定 maxAttempts=3、指数バックオフ)で
 * `SendMessageCommand` が回復しなかった場合、本モジュールは raw SDK 例外を
 * このエラーで wrap して throw する。handler は `instanceof
 * EnqueueTransientError` で識別し、HTTP 503 +
 * `Retry-After: ${retryAfterSeconds}` レスポンスに変換することで、
 * Service Hook 側の自動再送(`408/502/503/504` で最大 8 回)に処理を
 * 委譲する(design.md line 347 / 576)。
 *
 * `retryAfterSeconds` は design.md line 576 が固定する 30 秒。
 */
export class EnqueueTransientError extends Error {
  readonly retryAfterSeconds: number;

  constructor(cause?: unknown) {
    super('Failed to enqueue after SDK retries');
    this.name = 'EnqueueTransientError';
    this.retryAfterSeconds = 30;
    if (cause !== undefined) {
      // `Error.cause` is standard since ES2022 and is preserved by the
      // Node 24 runtime; we set it post-construction to keep the public
      // signature `cause?: unknown` (the Error options bag would force a
      // narrower union and lose JS-style cause chaining).
      this.cause = cause;
    }
  }
}

// Module-scoped lazy SQS client so warm Lambda invocations reuse one
// connection pool. Reset by tests via {@link _resetClientForTesting} so that
// `aws-sdk-client-mock`'s interceptor binds the freshly created instance
// per test (design.md "Idempotency" cache reset utilities follow the
// same pattern).
let sqsClient: SQSClient | null = null;

function getClient(): SQSClient {
  if (sqsClient === null) {
    // The empty constructor opts in to the default credential chain (IAM
    // role for Lambda) and the default retry strategy(`maxAttempts=3`,
    // 指数バックオフ)which is exactly the behavior Req 5.3 specifies.
    sqsClient = new SQSClient({});
  }
  return sqsClient;
}

/**
 * Send a single message body to the given SQS queue URL.
 *
 * Behavior contract:
 *   - Happy path (Req 5.1): SDK returns a `MessageId` → resolve with
 *     `{ messageId }`.
 *   - Transient failure (Req 5.3 + 5.4): SDK throws after exhausting its
 *     built-in retries, OR the response is missing `MessageId` → throw
 *     {@link EnqueueTransientError} so handler.ts can map to HTTP 503 +
 *     `Retry-After: 30`.
 *
 * @param queueUrl - Target SQS Main Queue URL (resolved by caller from env).
 * @param body     - Pre-serialized CanonicalEvent JSON string.
 */
export async function enqueue(queueUrl: string, body: string): Promise<{ messageId: string }> {
  try {
    const result = await getClient().send(
      new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageBody: body,
      }),
    );
    if (!result.MessageId) {
      // SQS contract guarantees MessageId on a successful 200; absence is
      // surfaced as a transient failure so the Service Hook re-sends.
      throw new EnqueueTransientError('SQS returned no MessageId');
    }
    return { messageId: result.MessageId };
  } catch (err) {
    if (err instanceof EnqueueTransientError) {
      // Already wrapped (e.g., the missing-MessageId branch above) —
      // re-throw without double-wrapping.
      throw err;
    }
    throw new EnqueueTransientError(err);
  }
}

/**
 * Test-only: clear the module-scoped SQS client so the next call to
 * {@link enqueue} constructs a fresh `SQSClient`. Required for
 * `aws-sdk-client-mock` to intercept the client created within each
 * test's lifecycle.
 *
 * Not part of the runtime contract — name prefixed with `_` to discourage
 * production callers.
 */
export function _resetClientForTesting(): void {
  sqsClient = null;
}
