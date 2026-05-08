import { describe, expect, it } from 'vitest';
import { deriveCorrelationId, generateTraceId } from './correlation.js';

// Requirements: 1.4, 4.1
// Boundary: lambda/router/correlation (task 2.2)
//
// Spec anchors:
// - requirements.md Requirement 1 / AC 1.4: 受信した payload が JSON として
//   不正、または `eventType` を含む必須フィールドを欠いているとき HTTP 400。
//   correlation.ts の責務は subscriptionId/notificationId 欠落時に `undefined`
//   を返すことで、handler 側で `rejected:bad-request` 400 に変換させること。
// - requirements.md Requirement 4 / AC 4.1: 認証/ルーティング通過後に dedup
//   キーを算出する。`correlationId` はその決定論的根拠となる
//   (design.md "CorrelationId Derivation" lines 1100-1120 + Boundary
//   Commitments line 36).
// - design.md "Allowed Dependencies" line 79: `correlationId` の UUIDv4
//   フォールバック / payload 由来以外のソースからの導出を禁止する。
// - design.md line 670 / 1119: ログ・メトリクス用の `traceId`(UUIDv4)は
//   `correlationId` と並走するが、冪等キーには絶対に使わない(用途分離)。
//
// Observable redirect: shared/src/canonical-event.ts および canonical-event.test.ts
// の JSDoc が示す通り、tasks.md 1.2 の missing-subscriptionId/notificationId
// rejection observable はこのファイル(`deriveCorrelationId` の `undefined`
// 返却)と task 2.3(handler/normalize 側の 400 変換)で観測される。

describe('deriveCorrelationId (Requirements 1.4, 4.1)', () => {
  // ── Determinism: ":" join is the ONLY derivation ────────────────────
  it('joins subscriptionId and notificationId with a single ":" separator', () => {
    expect(deriveCorrelationId({ subscriptionId: 'sub-A', notificationId: 'notif-1' })).toBe(
      'sub-A:notif-1',
    );
  });

  it('returns the same value when called twice with identical inputs (determinism)', () => {
    const first = deriveCorrelationId({ subscriptionId: 'sub-A', notificationId: 'notif-1' });
    const second = deriveCorrelationId({ subscriptionId: 'sub-A', notificationId: 'notif-1' });
    expect(first).toBe('sub-A:notif-1');
    expect(second).toBe(first);
  });

  it('returns a different value when subscriptionId differs', () => {
    const a = deriveCorrelationId({ subscriptionId: 'sub-A', notificationId: 'notif-1' });
    const b = deriveCorrelationId({ subscriptionId: 'sub-B', notificationId: 'notif-1' });
    expect(a).not.toBe(b);
  });

  it('returns a different value when notificationId differs', () => {
    const a = deriveCorrelationId({ subscriptionId: 'sub-A', notificationId: 'notif-1' });
    const b = deriveCorrelationId({ subscriptionId: 'sub-A', notificationId: 'notif-2' });
    expect(a).not.toBe(b);
  });

  // ── Missing-input observable (handler converts to HTTP 400) ─────────
  it('returns undefined when subscriptionId is undefined', () => {
    expect(deriveCorrelationId({ notificationId: 'notif-1' })).toBeUndefined();
  });

  it('returns undefined when notificationId is undefined', () => {
    expect(deriveCorrelationId({ subscriptionId: 'sub-A' })).toBeUndefined();
  });

  it('returns undefined when subscriptionId is the empty string', () => {
    expect(deriveCorrelationId({ subscriptionId: '', notificationId: 'notif-1' })).toBeUndefined();
  });

  it('returns undefined when notificationId is the empty string', () => {
    expect(deriveCorrelationId({ subscriptionId: 'sub-A', notificationId: '' })).toBeUndefined();
  });

  it('returns undefined when both subscriptionId and notificationId are missing', () => {
    expect(deriveCorrelationId({})).toBeUndefined();
  });
});

describe('generateTraceId (design.md lines 670 / 1119 — log/metric correlation only)', () => {
  // RFC 4122 UUIDv4 pattern: 8-4-4(starts with 4)-4(starts with 8/9/a/b)-12 hex
  const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  it('returns a string matching the UUIDv4 pattern', () => {
    const traceId = generateTraceId();
    expect(traceId).toMatch(UUID_V4_REGEX);
  });

  it('returns a different value on consecutive calls (uniqueness)', () => {
    // UUIDv4 collision probability is ~2^-122 — well below any sane test budget.
    const a = generateTraceId();
    const b = generateTraceId();
    expect(a).not.toBe(b);
  });
});
