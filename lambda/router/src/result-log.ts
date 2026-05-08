// Structured result-classification log + RouterResult EMF metric for the
// Router Lambda.
//
// Requirements covered: 1.6, 7.2, 8.1, 8.2, 8.3, 8.4, 10.6
// Boundary: lambda/router/result-log (task 2.5)
//
// Spec anchors:
// - design.md "Components and Interfaces" line 235 / 621: `result-log.ts`
//   provides "構造化結果ログ + redaction" for Router/Dispatcher/Notifier.
// - design.md line 671 + 705: Router pipeline must terminate by emitting
//   exactly ONE classification (`accepted` / `deduped` / `rejected:*`) via
//   `result-log.ts`.
// - design.md line 1247: `RouterResult` EMF metric carries Dimensions
//   `result_kind` and `event_type`.
// - design.md line 1212-1252 + Req 8.4 / 1.6: secrets must NEVER appear in
//   logs or metrics. Logger redaction is the structural defence; the
//   `RouterResult` metric is by design a Count-1 datapoint with only
//   enumerated dimension values, so the metric path has no payload to leak.
// - requirements.md 10.6: when SSM parameters change, the system must not
//   surface secret values in any operational artifact.
//
// Implementation strategy:
// 1. A module-scoped Powertools Logger configured with a `jsonReplacerFn`
//    that redacts the value of any object property whose key matches one
//    of `REDACTION_KEY_PATTERNS`. The Logger is the ONLY surface that
//    receives the structured result fields.
// 2. A module-scoped Powertools Metrics instance from which each call
//    spawns a `singleMetric()` so the call's `result_kind` / `event_type`
//    Dimensions are scoped to that one EMF blob and never leak across
//    calls. Metrics are emitted immediately (no buffering) so handlers
//    don't need to call `publishStoredMetrics()`.
// 3. A test-only `getMetricsForTest()` and `__resetForTest()` API capture
//    each `RouterResult` metric call without depending on the EMF stdout
//    serialisation, so result-log.test.ts can assert on dimension values
//    directly.

import { Logger } from '@aws-lambda-powertools/logger';
import { Metrics, MetricUnit } from '@aws-lambda-powertools/metrics';
import type { ResultKind, RouterResult } from './types.js';

/** Redacted-value placeholder. `***` is the conventional Powertools mask. */
export const REDACTED = '***REDACTED***';

/**
 * Field-name patterns whose values must be redacted before they leave
 * the Logger (Req 1.6 / 8.4). The list is exposed for transparency and
 * to allow downstream test gating.
 *
 * Patterns are case-insensitive substring matches against the property
 * name. They cover the common secret carriers Azure DevOps Service Hook
 * payloads + AWS SDK exception metadata may surface:
 *  - `password` (Basic-auth credential value);
 *  - `secret` (any *Secret*, *secretValue*, *clientSecret* field);
 *  - `token` (*token*, *apiToken*, *bearerToken*, *idempotencyToken*);
 *  - `authorization` (the literal HTTP header name).
 */
export const REDACTION_KEY_PATTERNS: ReadonlyArray<RegExp> = Object.freeze([
  /password/i,
  /secret/i,
  /token/i,
  /authorization/i,
]);

function shouldRedactKey(key: string): boolean {
  for (const pattern of REDACTION_KEY_PATTERNS) {
    if (pattern.test(key)) return true;
  }
  return false;
}

/**
 * `jsonReplacerFn` for the Powertools Logger. Powertools invokes this
 * during JSON serialisation of every emitted log message. We redact the
 * value of any property whose name matches a sensitive pattern; we leave
 * other values untouched so Powertools' default unserializable-value
 * handling continues to apply.
 */
function redactingJsonReplacer(key: string, value: unknown): unknown {
  // The top-level call has key === '' (the wrapper). Don't redact that
  // — it's the entire log object.
  if (key !== '' && shouldRedactKey(key)) {
    return REDACTED;
  }
  return value;
}

// ── Singleton Logger ──────────────────────────────────────────────────────
// Instantiated once per Lambda container so warm invocations reuse it.
// `serviceName` matches the Router service identifier used elsewhere in
// the platform.
const logger = new Logger({
  serviceName: 'event-router',
  jsonReplacerFn: redactingJsonReplacer,
});

// ── Singleton Metrics ─────────────────────────────────────────────────────
// One Metrics instance per Lambda container; `singleMetric()` is called
// per `emitResult` so each datapoint carries its own scoped dimension set
// (CloudWatch EMF emits the metric immediately with just those dimensions).
const metrics = new Metrics({
  namespace: 'EventRouter',
  serviceName: 'router',
});

// ── Test capture (module-private) ─────────────────────────────────────────
// Lightweight observation channel used only by `result-log.test.ts`. Real
// Powertools Metrics output (EMF JSON to stdout) is unaffected; this
// captures a structured projection of the same call so unit tests can
// assert on dimension values without parsing EMF blobs.

interface CapturedMetric {
  readonly name: string;
  readonly unit: string;
  readonly value: number;
  readonly dimensions: Readonly<Record<string, string>>;
}

let capturedMetricsForTest: CapturedMetric[] = [];

/**
 * Reset the in-memory metric capture buffer. Tests call this in
 * `beforeEach` to isolate assertions.
 */
export function __resetForTest(): void {
  capturedMetricsForTest = [];
}

/**
 * Return a snapshot of `RouterResult` metric calls observed in this
 * process since the last `__resetForTest()`. Test-only API.
 */
export function getMetricsForTest(): ReadonlyArray<CapturedMetric> {
  return [...capturedMetricsForTest];
}

// ── Public surface: emitResult ────────────────────────────────────────────

/**
 * Sanitise an `event_type` value for use as a CloudWatch EMF dimension.
 *
 * EMF dimensions must be non-empty strings; the `accepted` / `deduped` /
 * `rejected:not-routed` variants always carry one (Router has the raw
 * `eventType` literal in hand). The auth/bad-request variants may not have
 * an `eventType` yet, in which case we use the literal `unknown` so the
 * metric still carries the dimension and CloudWatch can group it.
 */
function deriveEventTypeDimension(result: RouterResult): string {
  if ('eventType' in result && typeof result.eventType === 'string' && result.eventType !== '') {
    return result.eventType;
  }
  return 'unknown';
}

/**
 * Map the discriminator `kind` to the public `result_kind` Dimension
 * value. We deliberately reuse the literal kind string — no aliasing —
 * so log + metric stay in lock-step with the discriminated union.
 *
 * `transient-error` and `terminal-error` are NOT among the accepted
 * `result_kind` values (design line 1247 + 671: error variants are
 * surfaced separately by the handler's HTTP responder branch). They map
 * to a dedicated `error` value so callers that accidentally route an
 * error result through this function still get a valid metric, but the
 * supported flow is the five `ResultKind` literals.
 */
function deriveResultKind(result: RouterResult): string {
  switch (result.kind) {
    case 'accepted':
    case 'deduped':
    case 'rejected:not-routed':
    case 'rejected:auth':
    case 'rejected:bad-request':
      return result.kind satisfies ResultKind;
    case 'transient-error':
    case 'terminal-error':
      return result.kind;
  }
}

/**
 * Build the structured log payload. Variant-conditional fields keep the
 * log shape predictable per kind without leaking secrets via free-form
 * extras. `rest` deliberately propagates any *unknown* fields the caller
 * may have attached so the Logger redaction layer (the `jsonReplacerFn`)
 * is the single point of trust for sensitive-key suppression — defence in
 * depth against future caller bugs.
 */
function buildLogFields(result: RouterResult): Record<string, unknown> {
  const base: Record<string, unknown> = {
    result_kind: deriveResultKind(result),
  };
  // Spread the entire result object; `jsonReplacerFn` will redact any
  // sensitive-keyed values regardless of which variant introduced them.
  // The `kind` discriminator is already projected to `result_kind`, so we
  // strip it from the spread to avoid duplication.
  for (const [k, v] of Object.entries(result)) {
    if (k === 'kind') continue;
    base[k] = v;
  }
  return base;
}

/**
 * Emit exactly one structured log line + one `RouterResult` EMF metric
 * for the Router pipeline outcome `result`.
 *
 * Contract (design line 671 + 1247, Req 8.1 / 8.3):
 *  - one log entry tagged `result_kind: <kind>` containing the variant's
 *    structured fields with secret-bearing values redacted;
 *  - one `RouterResult` Count=1 metric with Dimensions `result_kind` and
 *    `event_type` (auth/bad-request variants without an `eventType` use
 *    `event_type=unknown`).
 *
 * The function is synchronous; it must NEVER throw on a redaction or
 * metric path because doing so would prevent the log from being emitted
 * at all (a worse outcome than emitting a redacted-but-recorded result).
 */
export function emitResult(result: RouterResult): void {
  const resultKind = deriveResultKind(result);
  const eventType = deriveEventTypeDimension(result);

  // ── 1. Log line ─────────────────────────────────────────────────────
  const fields = buildLogFields(result);
  logger.info('router.result', fields);

  // ── 2. EMF metric (single, scoped dimensions) ───────────────────────
  // `singleMetric()` returns a fresh Metrics instance with no carried-
  // over dimensions; addMetric on it auto-publishes immediately.
  try {
    const single = metrics.singleMetric();
    single.addDimension('result_kind', resultKind);
    single.addDimension('event_type', eventType);
    single.addMetric('RouterResult', MetricUnit.Count, 1);
  } catch {
    // Metrics emission must never crash the Router pipeline. The log
    // line above is the authoritative observability surface.
  }

  // ── 3. Test-only capture ────────────────────────────────────────────
  capturedMetricsForTest.push({
    name: 'RouterResult',
    unit: 'Count',
    value: 1,
    dimensions: Object.freeze({
      result_kind: resultKind,
      event_type: eventType,
    }),
  });
}
