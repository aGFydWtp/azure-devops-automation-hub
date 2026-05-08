// Unit tests for `throttle.ts` — Dispatcher 側 throttle/quota 枯渇の
// re-enqueue + DelaySeconds 指数バックオフ + RequeuedForThrottleSignal sentinel
//
// Requirements covered: 6.3, 9.3
// Boundary: lambda/dispatcher/throttle (task 3.5)
//
// Spec anchors:
// - design.md line 245 (File Structure Plan): `throttle.ts` は throttle
//   allowlist 判定(`Throttling/LimitExceeded/ServiceUnavailable/AccountLimitExceeded`)
//   + 再 enqueue + DelaySeconds 指数バックオフ計算 + `RequeuedForThrottleSignal`
//   sentinel 例外型(outer-handler が batch success に変換するための制御契約)。
// - design.md lines 399-466 (Throttle 再 enqueue の制御契約): sentinel 例外
//   `RequeuedForThrottleSignal(originalMessageId, newMessageId, throttleAttempt)`
//   を Powertools wrapped 関数内で throw、outer-handler が必ず catch、
//   分岐順序 `RequeuedForThrottleSignal → IdempotencyAlreadyInProgressError →
//   その他 = batchItemFailures` を厳守。
// - design.md line 484 (Async Path Key Decisions): `ThrottlingException`/
//   `LimitExceededException`/`ServiceUnavailableException`/
//   `AccountLimitExceededException` を terminal と区別して捕捉、`SQSClient.send(
//   new SendMessageCommand(...))` で同 Main Queue へ再 enqueue、message
//   attribute `throttleAttempt = N+1`、`DelaySeconds = min(60 * 2^N, 900)`、
//   SQS DelaySeconds 上限 900s でキャップ、`MAX_THROTTLE_ATTEMPTS=20`(SSM
//   `/event-router/{env}/dispatcher/max-throttle-attempts` で可変)。
// - design.md line 650 (Public API Surface): `dispatcher/throttle.ts` の責務 =
//   throttle allowlist 判定 + 再 enqueue + DelaySeconds 指数バックオフ計算
//   + MAX_THROTTLE_ATTEMPTS 監視 + `RequeuedForThrottleSignal` sentinel 例外型
//   export(outer-handler が型ベースで catch する制御契約の型基盤)。
// - design.md lines 994-1000 (SQS Main Queue throttle 処理): 再 enqueue ロジ
//   ック / `ChangeMessageVisibility` 不採用の理由 / `MAX_THROTTLE_ATTEMPTS=20`
//   初期値・SSM 可変 / Dispatcher Powertools Idempotency 整合 / Terminal 経路。
// - design.md lines 1291-1296 (test-list): 4 種 SDK error 名の throttle 経路
//   分岐 + 指数バックオフ段階検証(60/120/240/480/900/900) + MAX_THROTTLE_
//   ATTEMPTS 超過の terminal 切替 + sentinel catch 順序の gating test。
// - requirements.md 6.3: ジョブランナー起動がスロットルや一過性エラーで失敗
//   したとき、キューメッセージの可視性を維持して規定回数まで再試行する。
// - requirements.md 9.3: ジョブランナーの同時実行クォータに達したとき、
//   受信したイベントをキューで保持し、クォータ復旧後に順次起動する。

import { clearCaches } from '@aws-lambda-powertools/parameters';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetClientForTesting,
  getMaxThrottleAttempts,
  isRequeuedForThrottleSignal,
  isThrottleAllowlisted,
  MAX_THROTTLE_ATTEMPTS_CACHE_TTL_SECONDS,
  MAX_THROTTLE_ATTEMPTS_DEFAULT,
  RequeuedForThrottleSignal,
  readThrottleAttempt,
  sendMessageWithDelay,
} from './throttle.js';

const sqsMock = mockClient(SQSClient);
const ssmMock = mockClient(SSMClient);

const ENV = 'dev';

beforeEach(() => {
  sqsMock.reset();
  ssmMock.reset();
  clearCaches();
  _resetClientForTesting();
  process.env.ENVIRONMENT = ENV;
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.ENVIRONMENT;
  clearCaches();
});

// ────────────────────────────────────────────────────────────────────────────
// isThrottleAllowlisted (Req 6.3, 9.3 — design line 484/995)
// ────────────────────────────────────────────────────────────────────────────

describe('isThrottleAllowlisted (Req 6.3, 9.3 — design line 484/995, throttle allowlist 4 種)', () => {
  it.each([
    'ThrottlingException',
    'LimitExceededException',
    'ServiceUnavailableException',
    'AccountLimitExceededException',
  ])('returns true for AWS SDK error name "%s" (plain Error.name match)', (name) => {
    const err = Object.assign(new Error('quota'), { name });
    expect(isThrottleAllowlisted(err)).toBe(true);
  });

  it('returns true for an instance whose constructor sets `name` (class-shaped error)', () => {
    class ThrottlingException extends Error {
      override readonly name = 'ThrottlingException';
    }
    expect(isThrottleAllowlisted(new ThrottlingException('rate limit'))).toBe(true);
  });

  it.each([
    'InvalidInputException',
    'ResourceNotFoundException',
    'ParameterNotFound',
    'ParameterNotFoundException',
    'AccessDeniedException',
    'UnknownError',
  ])('returns false for non-throttle AWS error name "%s"', (name) => {
    const err = Object.assign(new Error('non-throttle'), { name });
    expect(isThrottleAllowlisted(err)).toBe(false);
  });

  it('returns false for plain Error / non-error inputs (defensive)', () => {
    expect(isThrottleAllowlisted(new Error('plain'))).toBe(false);
    expect(isThrottleAllowlisted(undefined)).toBe(false);
    expect(isThrottleAllowlisted(null)).toBe(false);
    expect(isThrottleAllowlisted('ThrottlingException')).toBe(false);
    expect(isThrottleAllowlisted(42)).toBe(false);
    expect(isThrottleAllowlisted({})).toBe(false);
  });

  it('unwraps Powertools-wrapped errors via err.cause.name (defensive unwrap)', () => {
    // Powertools 2.x wraps SDK errors as GetParameterError / similar with
    // the original error available on `.cause`. Mirror the unwrap pattern in
    // resolve-project.ts:isSsmParameterNotFound so the throttle path detects
    // wrapped throttle errors too.
    const wrapped = Object.assign(new Error('powertools wrap'), {
      name: 'GetParameterError',
      cause: Object.assign(new Error('underlying'), { name: 'ThrottlingException' }),
    });
    expect(isThrottleAllowlisted(wrapped)).toBe(true);
  });

  it('unwraps via err.__type (CloudFormation / older SDK shape)', () => {
    // AWS SDK historically used `__type` on the wire (`#Throttling` etc).
    // We accept the bare type name on `__type` as a defensive secondary path.
    const err = { __type: 'ThrottlingException', message: 'slow down' } as unknown;
    expect(isThrottleAllowlisted(err)).toBe(true);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// sendMessageWithDelay (Req 6.3, 9.3 — design line 484/996/1292)
// ────────────────────────────────────────────────────────────────────────────

describe('sendMessageWithDelay (Req 6.3, 9.3 — design line 484/996, exponential backoff with cap)', () => {
  const QUEUE = 'https://sqs.test/queue/main';
  const ORIG_ID = 'orig-msg-1';
  const BODY = JSON.stringify({ correlationId: 'sub:notif', eventType: 'pr.created' });

  it.each([
    [0, 60, 1],
    [1, 120, 2],
    [2, 240, 3],
    [3, 480, 4],
    [4, 900, 5], // cap kicks in (60*2^4=960 → 900)
    [5, 900, 6],
    [10, 900, 11], // still capped after many attempts
  ])('attempt=%i → DelaySeconds=%i, throttleAttempt attribute=%i (design line 996: min(60*2^N, 900))', async (attempt, expectedDelay, expectedAttribute) => {
    sqsMock.on(SendMessageCommand).resolves({ MessageId: `new-${attempt}` });

    const result = await sendMessageWithDelay({
      queueUrl: QUEUE,
      messageBody: BODY,
      originalMessageId: ORIG_ID,
      currentAttempt: attempt,
    });

    expect(result.delaySeconds).toBe(expectedDelay);
    expect(result.newThrottleAttempt).toBe(expectedAttribute);
    expect(result.newMessageId).toBe(`new-${attempt}`);

    const calls = sqsMock.commandCalls(SendMessageCommand);
    expect(calls).toHaveLength(1);
    const input = calls[0]?.args[0]?.input;
    expect(input?.QueueUrl).toBe(QUEUE);
    expect(input?.DelaySeconds).toBe(expectedDelay);
    expect(input?.MessageAttributes?.throttleAttempt).toEqual({
      DataType: 'Number',
      StringValue: String(expectedAttribute),
    });
  });

  it('passes the input messageBody verbatim (no re-serialization)', async () => {
    sqsMock.on(SendMessageCommand).resolves({ MessageId: 'new-id' });

    await sendMessageWithDelay({
      queueUrl: QUEUE,
      messageBody: BODY,
      originalMessageId: ORIG_ID,
      currentAttempt: 0,
    });

    const calls = sqsMock.commandCalls(SendMessageCommand);
    expect(calls[0]?.args[0]?.input?.MessageBody).toBe(BODY);
  });

  it('throws when SQS responds without a MessageId (clear error message)', async () => {
    sqsMock.on(SendMessageCommand).resolves({});

    await expect(
      sendMessageWithDelay({
        queueUrl: QUEUE,
        messageBody: BODY,
        originalMessageId: ORIG_ID,
        currentAttempt: 0,
      }),
    ).rejects.toThrow(/MessageId/i);
  });

  it('lets SDK errors propagate verbatim (so caller can decide retry / terminal)', async () => {
    const underlying = Object.assign(new Error('sqs unavailable'), {
      name: 'ServiceUnavailableException',
    });
    sqsMock.on(SendMessageCommand).rejects(underlying);

    await expect(
      sendMessageWithDelay({
        queueUrl: QUEUE,
        messageBody: BODY,
        originalMessageId: ORIG_ID,
        currentAttempt: 0,
      }),
    ).rejects.toBe(underlying);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// getMaxThrottleAttempts (Req 6.3, 9.3 — design line 998: SSM 可変、初期 20)
// ────────────────────────────────────────────────────────────────────────────

describe('getMaxThrottleAttempts (Req 6.3, 9.3 — design line 998, SSM 可変・初期 20)', () => {
  it('exposes a default of 20 (design line 998: 初期 MAX_THROTTLE_ATTEMPTS=20)', () => {
    expect(MAX_THROTTLE_ATTEMPTS_DEFAULT).toBe(20);
  });

  it('exposes a 300-second cache TTL for the SSM lookup (mirror resolve-project.ts CACHE_TTL_SECONDS)', () => {
    expect(MAX_THROTTLE_ATTEMPTS_CACHE_TTL_SECONDS).toBe(300);
  });

  it('returns the SSM value when present and valid (e.g. operator override to 25)', async () => {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: '25' } });

    const v = await getMaxThrottleAttempts();
    expect(v).toBe(25);

    const calls = ssmMock.commandCalls(GetParameterCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args[0]?.input?.Name).toBe(
      `/event-router/${ENV}/dispatcher/max-throttle-attempts`,
    );
  });

  it('falls back to default when SSM returns an empty parameter value', async () => {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: undefined } });
    expect(await getMaxThrottleAttempts()).toBe(MAX_THROTTLE_ATTEMPTS_DEFAULT);
  });

  it.each([
    '-1',
    '0',
    'abc',
    '',
    '  ',
    'NaN',
  ])('falls back to default when SSM returns an invalid value "%s" (no fail-fast on operational drift)', async (raw) => {
    ssmMock.on(GetParameterCommand).resolves({ Parameter: { Value: raw } });
    expect(await getMaxThrottleAttempts()).toBe(MAX_THROTTLE_ATTEMPTS_DEFAULT);
  });

  it('falls back to default on SSM ParameterNotFound (operational drift tolerance)', async () => {
    // We deliberately do not import ParameterNotFound from @aws-sdk/client-ssm
    // here — defensive matching by name is the contract (mirror
    // resolve-project.ts), so a structural error is sufficient.
    const notFound = Object.assign(new Error('not found'), { name: 'ParameterNotFound' });
    ssmMock.on(GetParameterCommand).rejects(notFound);
    expect(await getMaxThrottleAttempts()).toBe(MAX_THROTTLE_ATTEMPTS_DEFAULT);
  });

  it('falls back to default on SSM ThrottlingException (do NOT break the throttle path)', async () => {
    const throttled = Object.assign(new Error('slow down'), { name: 'ThrottlingException' });
    ssmMock.on(GetParameterCommand).rejects(throttled);
    expect(await getMaxThrottleAttempts()).toBe(MAX_THROTTLE_ATTEMPTS_DEFAULT);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// RequeuedForThrottleSignal sentinel (design lines 399-417, control-contract type)
// ────────────────────────────────────────────────────────────────────────────

describe('RequeuedForThrottleSignal (design lines 399-417 — sentinel type)', () => {
  it('is throwable and instanceof checks succeed in-module', () => {
    let captured: unknown;
    try {
      throw new RequeuedForThrottleSignal({
        originalMessageId: 'orig-1',
        newMessageId: 'new-1',
        throttleAttempt: 3,
      });
    } catch (err) {
      captured = err;
    }
    expect(captured).toBeInstanceOf(RequeuedForThrottleSignal);
    expect(captured).toBeInstanceOf(Error);
  });

  it('preserves the three control-contract fields on the instance', () => {
    const sig = new RequeuedForThrottleSignal({
      originalMessageId: 'orig-2',
      newMessageId: 'new-2',
      throttleAttempt: 5,
    });
    expect(sig.originalMessageId).toBe('orig-2');
    expect(sig.newMessageId).toBe('new-2');
    expect(sig.throttleAttempt).toBe(5);
    expect(sig.name).toBe('RequeuedForThrottleSignal');
  });

  it('isRequeuedForThrottleSignal predicate matches via Symbol.for brand even without instanceof', () => {
    // Simulate a duplicate-module scenario by constructing a plain object
    // with the same registered brand symbol — instanceof would fail across
    // module-graph instances but the brand-keyed predicate must still
    // return true (mirror ProjectNotResolvedError brand-symbol pattern).
    const brand = Symbol.for('@event-router/dispatcher.RequeuedForThrottleSignal');
    const fake = { [brand]: true } as unknown;
    expect(isRequeuedForThrottleSignal(fake)).toBe(true);
  });

  it('isRequeuedForThrottleSignal returns true for a real instance', () => {
    const sig = new RequeuedForThrottleSignal({
      originalMessageId: 'o',
      newMessageId: 'n',
      throttleAttempt: 1,
    });
    expect(isRequeuedForThrottleSignal(sig)).toBe(true);
  });

  it('isRequeuedForThrottleSignal returns false for unrelated values', () => {
    expect(isRequeuedForThrottleSignal(undefined)).toBe(false);
    expect(isRequeuedForThrottleSignal(null)).toBe(false);
    expect(isRequeuedForThrottleSignal(new Error('unrelated'))).toBe(false);
    expect(isRequeuedForThrottleSignal('RequeuedForThrottleSignal')).toBe(false);
    expect(isRequeuedForThrottleSignal({})).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// readThrottleAttempt helper (consumed by handler/3.6 to read inbound attempt)
// ────────────────────────────────────────────────────────────────────────────

describe('readThrottleAttempt (helper for handler.ts to read inbound throttleAttempt attribute)', () => {
  it('returns 0 when the attribute is absent (first delivery)', () => {
    expect(readThrottleAttempt({})).toBe(0);
  });

  it('returns 0 when messageAttributes is undefined (defensive)', () => {
    expect(readThrottleAttempt(undefined)).toBe(0);
  });

  it('returns the numeric attribute value when present (Number type)', () => {
    const attrs = {
      throttleAttempt: { dataType: 'Number', stringValue: '5' },
    };
    expect(readThrottleAttempt(attrs)).toBe(5);
  });

  it('returns 0 for a non-numeric stringValue (operational defensive default)', () => {
    const attrs = {
      throttleAttempt: { dataType: 'Number', stringValue: 'abc' },
    };
    expect(readThrottleAttempt(attrs)).toBe(0);
  });

  it('returns 0 when stringValue is missing entirely', () => {
    const attrs = {
      throttleAttempt: { dataType: 'Number' },
    };
    expect(readThrottleAttempt(attrs)).toBe(0);
  });

  it('ignores unrelated message attributes', () => {
    const attrs = {
      otherAttr: { dataType: 'String', stringValue: 'noise' },
    };
    expect(readThrottleAttempt(attrs)).toBe(0);
  });
});
