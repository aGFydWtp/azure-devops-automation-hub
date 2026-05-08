// Router Lambda Hono pipeline.
//
// Requirements covered: 1.1, 1.3, 1.4, 1.5, 1.8, 2.3, 4.2, 4.4, 5.1, 5.2,
// 5.4, 5.5, 8.1
// Boundary: lambda/router/handler (task 2.8)
//
// Spec anchors:
// - design.md "Components and Interfaces" line 615 + line 229: this file is
//   the Hono app + AWS Lambda adapter export for the Router Lambda.
// - design.md "Synchronous Path" lines 332-348 + line 687: status code map
//   {200 accepted / 200 deduped / 200 not-routed / 400 bad-request /
//   401 auth / 503+Retry-After transient / 500 bootstrap-missing /
//   500 unhandled}.
// - design.md "Error Handling" lines 1216-1225: classification table.
// - design.md "Implementation Notes" lines 708-712: handler is the staged
//   early-return pipeline (`auth → schema → route → dedup → enqueue`),
//   and Powertools `makeIdempotent` wraps **only** the dedup-check +
//   SQS-enqueue inner function (not the whole handler).
// - requirements.md 1.8: 認証成功した Webhook であっても、後続のルーティング
//   解決および dedup 判定を経るまでジョブ起動を実行しない (staged early
//   return).
// - requirements.md 8.1: 受信した Webhook の処理結果が ... 確定したとき、
//   結果分類 (`accepted` / `deduped` / `rejected:not-routed` /
//   `rejected:auth` / `rejected:bad-request`) を処理結果ログに記録する.
//   Every code path must end in exactly one `emitResult(...)` call.

import {
  IdempotencyAlreadyInProgressError,
  makeIdempotent,
} from '@aws-lambda-powertools/idempotency';
import { Logger } from '@aws-lambda-powertools/logger';
import type { CanonicalEvent, CanonicalEventResource } from '@event-router/shared';
import { Hono } from 'hono';
import { handle } from 'hono/aws-lambda';
import { createAuthVerifier } from './auth.js';
import { deriveCorrelationId, generateTraceId } from './correlation.js';
import { EnqueueTransientError, enqueue } from './enqueue.js';
import { deriveIdempotencyKey, getRouterIdempotencyConfig } from './idempotency.js';
import { normalizeAzureEvent } from './normalize-azure-event.js';
import { emitResult } from './result-log.js';
import { resolveRoute } from './route-table.js';
import { getSecureString, getString, isParameterNotFoundError } from './ssm.js';
import { getAuthSharedSecretPath, getMainQueueUrlPath } from './ssm-paths.js';
import type { RouterLogMetadata, RouterResourceIds } from './types.js';

// ─── Logger ─────────────────────────────────────────────────────────────
//
// A handler-level Logger for surrounding error/warn lines. Request-scoped
// fields are passed explicitly to each call instead of via appendKeys so warm
// Lambda invocations cannot leak stale trace/correlation state across requests.
const logger = new Logger({ serviceName: 'event-router' });

/** Test-only: clear all module-internal state between tests. */
export function _resetForTesting(): void {
  wrappedEnqueue = null;
}

// ─── Idempotency wrapping ───────────────────────────────────────────────
//
// Per design.md line 711, Powertools `makeIdempotent` wraps ONLY the inner
// "check dedup + enqueue to SQS" function — not the whole handler. The
// inner function takes a wrapper object whose `.idempotencyKey` field is
// the resource-derived key from `deriveIdempotencyKey`; Powertools hashes
// the function's first argument by default, so wrapping the key into a
// stable shape gives us a deterministic Powertools key for every Service
// Hook re-send of the same logical event.
//
// We do NOT spell the per-role prefix literal here — `getRouterIdempotencyConfig`
// returns a bundle whose `keyPrefix` is mechanically derived in the shared
// factory (per `scripts/check-idempotency-prefix.sh`).

interface IdempotentEnqueueInput {
  readonly idempotencyKey: string;
  readonly queueUrl: string;
  readonly serializedCanonical: string;
}

interface EnqueueOutcome {
  readonly outcome: 'enqueued' | 'deduped';
}

async function enqueueInner(input: IdempotentEnqueueInput): Promise<EnqueueOutcome> {
  await enqueue(input.queueUrl, input.serializedCanonical);
  return { outcome: 'enqueued' };
}

// `makeIdempotent` is bound lazily so test-time mocks of
// `getRouterIdempotencyConfig` are honoured (and so cold-start does not
// instantiate a real DDB client when we never call the handler — the
// bundle is only built when a request actually hits the dedup stage).
let wrappedEnqueue: ((input: IdempotentEnqueueInput) => Promise<EnqueueOutcome>) | null = null;

function getWrappedEnqueue(): (input: IdempotentEnqueueInput) => Promise<EnqueueOutcome> {
  if (wrappedEnqueue !== null) return wrappedEnqueue;
  // Spread the entire bundle so the per-role prefix flows through
  // mechanically — this module never spells the prefix property name in a
  // way the CI guard (`scripts/check-idempotency-prefix.sh`) would flag.
  const bundle = getRouterIdempotencyConfig();
  wrappedEnqueue = makeIdempotent(enqueueInner, { ...bundle });
  return wrappedEnqueue;
}

// ─── Hono app ───────────────────────────────────────────────────────────

export const app = new Hono();

app.post('/webhooks/azure-devops', async (c) => {
  // Generate one per-request trace ID up front. It is then threaded through
  // handler logs, result logs, and the CanonicalEvent payload.
  const traceId = generateTraceId();
  const ingressReceivedAt = new Date().toISOString();

  // ── 1. Bootstrap check: SSM SecureString (auth.shared-secret) ───────
  let secret: string;
  try {
    secret = await getSecureString(getAuthSharedSecretPath());
  } catch (err) {
    if (isParameterNotFoundError(err)) {
      // design.md line 286 / 1224: bootstrap not completed → HTTP 500 +
      // dedicated `error:secret-bootstrap-missing` log line. Service Hook
      // probation is acceptable here because the operator must finish the
      // bootstrap manually before retry has any chance of succeeding.
      logger.error('error:secret-bootstrap-missing', { traceId });
      emitResult({
        kind: 'terminal-error',
        traceId,
        receivedAt: ingressReceivedAt,
        cause: 'secret-bootstrap-missing',
      });
      return c.json({ error: 'secret-bootstrap-missing' }, 500);
    }
    // design.md line 1225: any other SSM error is unhandled.
    logger.error('error:unhandled', { traceId, cause: stringifyError(err) });
    emitResult({
      kind: 'terminal-error',
      traceId,
      receivedAt: ingressReceivedAt,
      cause: stringifyError(err),
    });
    return c.json({ error: 'internal' }, 500);
  }

  const colonIdx = secret.indexOf(':');
  if (colonIdx <= 0 || colonIdx === secret.length - 1) {
    // SecureString shape contract violation — treat as terminal/unhandled.
    logger.error('error:unhandled', { traceId, cause: 'secret-shape-invalid' });
    emitResult({
      kind: 'terminal-error',
      traceId,
      receivedAt: ingressReceivedAt,
      cause: 'secret-shape-invalid',
    });
    return c.json({ error: 'internal' }, 500);
  }
  const expectedUsername = secret.slice(0, colonIdx);
  const expectedPassword = secret.slice(colonIdx + 1);

  // ── 2. Auth (constant-time) ─────────────────────────────────────────
  // Per design line 1218 + Req 1.3: any auth failure is HTTP 401 +
  // `rejected:auth`. The verifier never reveals the expected secret.
  const verifier = createAuthVerifier({ username: expectedUsername, password: expectedPassword });
  const authResult = verifier.verify(c.req.header('authorization'));
  if (!authResult.ok) {
    emitResult({
      kind: 'rejected:auth',
      traceId,
      receivedAt: ingressReceivedAt,
      failureReason: authResult.reason,
    });
    return c.json({ error: 'unauthorized' }, 401);
  }

  // ── 3. Parse JSON body ──────────────────────────────────────────────
  // Req 1.4: payload が JSON として不正 ... 400 を返却.
  let rawPayload: unknown;
  try {
    rawPayload = await c.req.json();
  } catch {
    emitResult({
      kind: 'rejected:bad-request',
      traceId,
      receivedAt: ingressReceivedAt,
      failureReason: 'invalid_json',
    });
    return c.json({ error: 'bad request', reason: 'invalid_json' }, 400);
  }

  // ── 4. Route resolve (eventType lookup) ─────────────────────────────
  // Req 2.3 / design.md "Error Path" line 337: unknown eventType → HTTP 200
  // + `rejected:not-routed`. We deliberately resolve the route BEFORE
  // running the full normalize step so that an unrecognised eventType
  // never spends zod cycles on resource-shape validation. This matches
  // the staged-early-return invariant (Req 1.8).
  const eventTypeRaw = isPlainObject(rawPayload) ? rawPayload.eventType : undefined;
  if (typeof eventTypeRaw !== 'string' || eventTypeRaw === '') {
    emitResult({
      kind: 'rejected:bad-request',
      traceId,
      receivedAt: ingressReceivedAt,
      failureReason: 'missing_eventType',
      resourceIds: extractRawResourceIds(rawPayload),
    });
    return c.json({ error: 'bad request', reason: 'missing_eventType' }, 400);
  }
  const route = resolveRoute(eventTypeRaw);
  if (route === undefined) {
    emitResult({
      kind: 'rejected:not-routed',
      eventType: eventTypeRaw,
      ...buildRawLogMetadata(rawPayload, ingressReceivedAt, traceId),
    });
    return c.json({ rejected: 'not-routed' }, 200);
  }

  // ── 5. Normalize → CanonicalEvent (correlationId derivation included) ─
  const normResult = normalizeAzureEvent(rawPayload, route.logicalRouteId, traceId);
  if (!normResult.ok) {
    if (normResult.reason === 'unsupported_eventType') {
      // Defence in depth: route-table allowlist already filtered, but
      // the normaliser also screens with `isAzureEventType`.
      emitResult({
        kind: 'rejected:not-routed',
        eventType: eventTypeRaw,
        ...buildRawLogMetadata(rawPayload, ingressReceivedAt, traceId),
      });
      return c.json({ rejected: 'not-routed' }, 200);
    }
    emitResult({
      kind: 'rejected:bad-request',
      eventType: eventTypeRaw,
      ...buildRawLogMetadata(rawPayload, ingressReceivedAt, traceId),
      failureReason: normResult.reason,
    });
    return c.json({ error: 'bad request', reason: normResult.reason }, 400);
  }
  const canonical = normResult.canonical;
  const canonicalLogMetadata = buildCanonicalLogMetadata(canonical);

  // ── 6. Idempotency-wrapped enqueue ──────────────────────────────────
  // The wrapped function performs (a) Powertools dedup record write +
  // (b) SQS SendMessage. On completed replay, the Router idempotency config's
  // responseHook returns `{ outcome: "deduped" }` so we can emit the required
  // `deduped` classification without relying on Powertools throwing.
  const idempotencyKey = deriveIdempotencyKey(canonical);
  let queueUrl: string;
  try {
    queueUrl = await getString(getMainQueueUrlPath());
  } catch (err) {
    // SSM read failure mid-pipeline — treat as transient infra error per
    // design line 1223 (SSM/DDB/SQS persistent failure → 503 + Retry-After).
    logger.error('error:enqueue-failed-transient', {
      traceId,
      correlationId: canonical.correlationId,
      cause: stringifyError(err),
    });
    emitResult({
      kind: 'transient-error',
      eventType: canonical.eventType,
      correlationId: canonical.correlationId,
      ...canonicalLogMetadata,
      cause: stringifyError(err),
    });
    c.header('Retry-After', '30');
    return c.json({ error: 'transient', retryAfter: 30 }, 503);
  }

  try {
    const enqueueResult = await getWrappedEnqueue()({
      idempotencyKey,
      queueUrl,
      serializedCanonical: JSON.stringify(canonical),
    });
    if (enqueueResult.outcome === 'deduped') {
      emitResult({
        kind: 'deduped',
        eventType: canonical.eventType,
        correlationId: canonical.correlationId,
        ...canonicalLogMetadata,
      });
      return c.json({ deduped: true, correlationId: canonical.correlationId }, 200);
    }
    emitResult({
      kind: 'accepted',
      eventType: canonical.eventType,
      correlationId: canonical.correlationId,
      ...canonicalLogMetadata,
    });
    return c.json({ accepted: true, correlationId: canonical.correlationId }, 200);
  } catch (err) {
    if (err instanceof IdempotencyAlreadyInProgressError) {
      logger.warn('router:idempotency-in-progress', {
        traceId,
        correlationId: canonical.correlationId,
        cause: stringifyError(err),
      });
      emitResult({
        kind: 'transient-error',
        eventType: canonical.eventType,
        correlationId: canonical.correlationId,
        ...canonicalLogMetadata,
        cause: stringifyError(err),
      });
      c.header('Retry-After', '30');
      return c.json({ error: 'transient', retryAfter: 30 }, 503);
    }
    if (err instanceof EnqueueTransientError) {
      logger.error('error:enqueue-failed-transient', {
        traceId,
        correlationId: canonical.correlationId,
        cause: stringifyError(err.cause),
      });
      emitResult({
        kind: 'transient-error',
        eventType: canonical.eventType,
        correlationId: canonical.correlationId,
        ...canonicalLogMetadata,
        cause: stringifyError(err.cause),
      });
      c.header('Retry-After', String(err.retryAfterSeconds));
      return c.json({ error: 'transient', retryAfter: err.retryAfterSeconds }, 503);
    }
    // Anything else: unhandled (design line 1225).
    logger.error('error:unhandled', {
      traceId,
      correlationId: canonical.correlationId,
      cause: stringifyError(err),
    });
    emitResult({
      kind: 'terminal-error',
      eventType: canonical.eventType,
      correlationId: canonical.correlationId,
      ...canonicalLogMetadata,
      cause: stringifyError(err),
    });
    return c.json({ error: 'internal' }, 500);
  }
});

// ─── Helpers ────────────────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function buildCanonicalLogMetadata(canonical: CanonicalEvent): RouterLogMetadata {
  return {
    traceId: canonical.traceId,
    receivedAt: canonical.receivedAt,
    resourceIds: extractCanonicalResourceIds(canonical.resource),
  };
}

function extractCanonicalResourceIds(resource: CanonicalEventResource): RouterResourceIds {
  switch (resource.kind) {
    case 'pull_request':
      return {
        repositoryId: resource.repositoryId,
        pullRequestId: resource.pullRequestId,
        sourceCommit: resource.sourceCommit,
      };
    case 'work_item':
      return {
        workItemId: resource.workItemId,
        revision: resource.revision,
      };
    case 'build':
      return {
        buildId: resource.buildId,
        definitionName: resource.definitionName,
      };
  }
}

function buildRawLogMetadata(
  rawPayload: unknown,
  receivedAt: string,
  traceId: string,
): RouterLogMetadata {
  const metadata: RouterLogMetadata = { traceId, receivedAt };
  const correlationId = deriveRawCorrelationId(rawPayload);
  const resourceIds = extractRawResourceIds(rawPayload);
  return {
    ...metadata,
    ...(correlationId !== undefined ? { correlationId } : {}),
    ...(resourceIds !== undefined ? { resourceIds } : {}),
  };
}

function deriveRawCorrelationId(rawPayload: unknown): string | undefined {
  if (!isPlainObject(rawPayload)) return undefined;
  const subscriptionId =
    typeof rawPayload.subscriptionId === 'string' && rawPayload.subscriptionId.length > 0
      ? rawPayload.subscriptionId
      : undefined;
  const notificationId =
    typeof rawPayload.notificationId === 'string' && rawPayload.notificationId.length > 0
      ? rawPayload.notificationId
      : typeof rawPayload.notificationId === 'number' && Number.isFinite(rawPayload.notificationId)
        ? String(rawPayload.notificationId)
        : undefined;
  return deriveCorrelationId({ subscriptionId, notificationId });
}

function extractRawResourceIds(rawPayload: unknown): RouterResourceIds | undefined {
  if (!isPlainObject(rawPayload) || !isPlainObject(rawPayload.resource)) return undefined;
  const resource = rawPayload.resource;
  const ids: Record<string, string | number> = {};

  if (isPlainObject(resource.repository) && isStringOrNumber(resource.repository.id)) {
    ids.repositoryId = resource.repository.id;
  }
  if (isStringOrNumber(resource.pullRequestId)) {
    ids.pullRequestId = resource.pullRequestId;
  }
  if (
    isPlainObject(resource.lastMergeSourceCommit) &&
    isStringOrNumber(resource.lastMergeSourceCommit.commitId)
  ) {
    ids.sourceCommit = resource.lastMergeSourceCommit.commitId;
  }
  if (isStringOrNumber(resource.id)) {
    ids.resourceId = resource.id;
  }
  if (isStringOrNumber(resource.rev)) {
    ids.revision = resource.rev;
  }
  if (isPlainObject(resource.definition) && isStringOrNumber(resource.definition.name)) {
    ids.definitionName = resource.definition.name;
  }

  return Object.keys(ids).length > 0 ? ids : undefined;
}

function isStringOrNumber(value: unknown): value is string | number {
  return typeof value === 'string' || typeof value === 'number';
}

/**
 * Reduce an unknown thrown value to a short, redaction-safe string for
 * structured logging. Critically: never embeds raw SDK request/response
 * metadata that may contain sensitive fields. The Logger's `jsonReplacerFn`
 * (in `result-log.ts`) provides defence-in-depth, but error fields here
 * are kept terse to bound the surface.
 */
function stringifyError(err: unknown): string {
  if (err === undefined || err === null) return 'unknown';
  if (err instanceof Error) {
    return `${err.name}: ${err.message}`;
  }
  return String(err);
}

// ─── AWS Lambda entry point ─────────────────────────────────────────────

/**
 * AWS Lambda Proxy handler exposed via the `hono/aws-lambda` adapter.
 * CDK wires API Gateway HTTP API to this Lambda; the adapter translates
 * APIGW v2 events into Web `Request` / `Response` for the Hono app.
 */
export const handler = handle(app);
