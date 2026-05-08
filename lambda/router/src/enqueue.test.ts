import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { _resetClientForTesting, EnqueueTransientError, enqueue } from './enqueue.js';

// Requirements covered: 5.1, 5.3, 5.4
// Boundary: lambda/router/enqueue (task 2.7)
//
// Spec anchors:
// - requirements.md Requirement 5 / AC 5.1: dedup を通過したイベントの正規化
//   結果がキューに投入されたとき、HTTP 200 を Service Hook 呼び出し元に
//   返却する(本モジュールは投入の成功経路を担う)。
// - requirements.md Requirement 5 / AC 5.3: キューへの投入が一過性で
//   失敗したときは規定回数まで自動的に再試行する(SDK 既定の retry strategy
//   を利用)。
// - requirements.md Requirement 5 / AC 5.4: 規定回数の再試行後もキュー投入が
//   失敗するときは HTTP 5xx を返却して Service Hook 側のリトライに委ねる
//   (本モジュールは "持続失敗 → 専用 transient 例外を throw" の境界を担い、
//   handler 側がこれを 503 + `Retry-After: 30` ヘッダに変換する)。
// - design.md "Components and Interfaces" line 234: Router 内部 `enqueue.ts`
//   は SQS SendMessage ラッパーで、SDK 既定 retry の後で持続失敗した時は
//   専用例外を throw する(handler が 503 + Retry-After に変換)。
// - design.md "Synchronous Path" line 342: SQS 投入が retries exhausted で
//   失敗したフローは「503 + Retry-After + log enqueue-failed」に分岐する。
// - design.md "Error Handling" line 347: 一時的インフラ障害(SQS / SSM / DDB
//   の SDK retry 後失敗、Powertools Idempotency throw)は HTTP 503 +
//   `Retry-After` ヘッダを返し Service Hook の retry 対象コード(`408/502/
//   503/504`、最大 8 回再送)に乗せる。
// - design.md "Requirements Traceability" line 576: AC 5.4 は
//   `enqueue.ts` + `handler.ts` の catch で「一時的失敗 → HTTP 503 +
//   `Retry-After: 30`」に分岐する。
// - design.md "Public API Surface" line 620: `enqueue.ts` は SQS
//   SendMessage(リトライ・タイムアウト)を提供し、5.1/5.3/5.4 を担う。

const sqsMock = mockClient(SQSClient);

beforeEach(() => {
  sqsMock.reset();
  // Reset module-scoped lazy client so the mock interceptor binds the
  // freshly-created `SQSClient` instance for each test (idempotency.ts
  // pattern: see existing Powertools cache reset utilities).
  _resetClientForTesting();
});

describe('enqueue (Requirement 5.1 — happy path)', () => {
  it('returns {messageId} when SQS responds with a MessageId', async () => {
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'abc-123' });

    const result = await enqueue('https://sqs.test/queue', '{"foo":"bar"}');

    expect(result).toEqual({ messageId: 'abc-123' });
  });

  it('passes the body through verbatim to SQS SendMessageCommand', async () => {
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'm-1' });
    const body = JSON.stringify({ eventType: 'workitem.updated', traceId: 't-1' });

    await enqueue('https://sqs.test/queue', body);

    const calls = sqsMock.commandCalls(SendMessageCommand);
    expect(calls).toHaveLength(1);
    const input = calls[0]?.args[0]?.input;
    expect(input?.QueueUrl).toBe('https://sqs.test/queue');
    expect(input?.MessageBody).toBe(body);
  });
});

describe('enqueue (Requirements 5.3, 5.4 — persistent failure path)', () => {
  it('always-throw: throws EnqueueTransientError when SDK retries exhaust', async () => {
    // aws-sdk-client-mock returns the rejection on every send invocation,
    // simulating the state in which SDK built-in retries are exhausted and
    // the underlying SDK propagates a final exception.
    const underlying = new Error('network unreachable');
    sqsMock.on(SendMessageCommand).rejects(underlying);

    await expect(enqueue('https://sqs.test/queue', '{}')).rejects.toBeInstanceOf(
      EnqueueTransientError,
    );
  });

  it('attaches the underlying SDK error as `cause` for diagnosis', async () => {
    const underlying = new Error('ServiceUnavailable');
    sqsMock.on(SendMessageCommand).rejects(underlying);

    await expect(async () => enqueue('https://sqs.test/queue', '{}')).rejects.toMatchObject({
      cause: underlying,
    });
  });

  it('exposes retryAfterSeconds=30 so handler can set the Retry-After header', async () => {
    sqsMock.on(SendMessageCommand).rejects(new Error('boom'));

    let caught: unknown;
    try {
      await enqueue('https://sqs.test/queue', '{}');
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(EnqueueTransientError);
    // The runtime narrowing here is what handler.ts will do (instanceof
    // check → read retryAfterSeconds → set Retry-After header → 503).
    if (caught instanceof EnqueueTransientError) {
      expect(caught.retryAfterSeconds).toBe(30);
    }
  });

  it('missing MessageId in successful response is treated as transient failure', async () => {
    sqsMock.on(SendMessageCommand).resolves({});

    await expect(enqueue('https://sqs.test/queue', '{}')).rejects.toBeInstanceOf(
      EnqueueTransientError,
    );
  });
});

describe('EnqueueTransientError shape', () => {
  it('has name "EnqueueTransientError" so handler can `instanceof` and log discriminate', () => {
    const err = new EnqueueTransientError(new Error('inner'));
    expect(err.name).toBe('EnqueueTransientError');
    expect(err).toBeInstanceOf(Error);
  });

  it('defaults retryAfterSeconds to 30 (design.md line 576: Retry-After: 30)', () => {
    const err = new EnqueueTransientError();
    expect(err.retryAfterSeconds).toBe(30);
  });
});
