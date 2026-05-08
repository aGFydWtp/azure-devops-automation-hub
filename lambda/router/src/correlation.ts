// Deterministic correlationId derivation + per-invocation traceId generation
// for the Router Lambda.
//
// Requirements covered: 1.4, 4.1
// Boundary: lambda/router/correlation (task 2.2)
//
// Spec anchors:
// - design.md "Boundary Commitments" line 36: `correlationId` is derived
//   exclusively from `subscriptionId:notificationId`; missing inputs yield
//   `rejected:bad-request` 400.
// - design.md "CorrelationId Derivation" lines 1100-1120: the only allowed
//   derivation is the literal `${subscriptionId}:${notificationId}` join.
// - design.md "Allowed Dependencies" line 79: UUIDv4 fallback / any
//   non-payload-derived source for `correlationId` is FORBIDDEN — the
//   determinism is the structural foundation of three-layer dedup
//   (Router Powertools / Dispatcher Powertools / CodeBuild idempotencyToken).
// - design.md line 670 / 1119: `traceId` is a separate UUIDv4 used only to
//   correlate logs and metrics with the in-flight invocation. It MUST NOT
//   be reused as an idempotency key.
// - requirements.md Requirement 1 / AC 1.4: payload that omits required
//   fields yields HTTP 400. The handler converts a `undefined` return from
//   `deriveCorrelationId` into `rejected:bad-request`.
// - requirements.md Requirement 4 / AC 4.1: dedup key derivation runs after
//   auth + routing pass; `correlationId` is the deterministic root of that
//   computation (Router resource-derived key in task 2.6, Dispatcher uses
//   `correlationId` directly in task 3.1).

import { randomUUID } from 'node:crypto';

/**
 * Service Hook payload fragment relevant to correlationId derivation.
 *
 * Both fields are optional at the type level so that callers can pass through
 * raw JSON shapes (potentially missing fields). At runtime, missing or empty
 * values must collapse to `undefined` so the Router handler returns HTTP 400
 * (Requirement 1.4).
 */
export interface CorrelationIdInput {
  /** Service Hook subscription identifier (`publisherInputs.subscriptionId`). */
  subscriptionId?: string;
  /** Service Hook notification identifier (`notificationId`). */
  notificationId?: string;
}

/**
 * Compute the deterministic correlationId for a Service Hook delivery.
 *
 * Returns the literal `${subscriptionId}:${notificationId}` join when both
 * inputs are present and non-empty. Returns `undefined` when either field is
 * missing or empty so the Router handler can short-circuit to a
 * `rejected:bad-request` HTTP 400 response (Requirement 1.4).
 *
 * The `:` join is the ONLY permitted derivation. Hashing, UUIDv4 fallback,
 * prefixing, or any other transformation is forbidden by design.md
 * "Allowed Dependencies" line 79 because the determinism property — Service
 * Hook re-deliveries of the same `subscriptionId + notificationId` produce
 * the same `correlationId` — is the structural basis for the three-layer
 * dedup contract (Req 4.2 / 4.4 / 9.4).
 *
 * Calling this function twice with identical inputs always returns the same
 * value (pure function, no I/O, no time-based seeds).
 */
export function deriveCorrelationId(input: CorrelationIdInput): string | undefined {
  const { subscriptionId, notificationId } = input;
  if (subscriptionId === undefined || subscriptionId === '') {
    return undefined;
  }
  if (notificationId === undefined || notificationId === '') {
    return undefined;
  }
  return `${subscriptionId}:${notificationId}`;
}

/**
 * Mint a fresh UUIDv4 for log / metric correlation within a single Lambda
 * invocation.
 *
 * The returned value runs in parallel with `correlationId` on every log line
 * and metric emission so that an operator can pivot from a raw CloudWatch
 * trace back to the Service Hook delivery (design.md line 670 / 1119).
 *
 * This value MUST NEVER be used as an idempotency key. The Router stage uses
 * a resource-derived key (task 2.6); the Dispatcher stage uses
 * `correlationId` directly (task 3.1); the CodeBuild `StartBuild` API call
 * uses `idempotencyToken=correlationId`. Reusing `traceId` as an idempotency
 * key would make every retry distinct and trigger duplicate StartBuild —
 * which is exactly the failure mode the deterministic `correlationId`
 * prevents.
 */
export function generateTraceId(): string {
  return randomUUID();
}
