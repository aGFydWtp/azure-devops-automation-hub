import { z } from 'zod';

/**
 * Canonical Event Schema for the SQS message body that flows from the Router
 * Lambda to the Dispatcher Lambda.
 *
 * Authoritative shape: see `.kiro/specs/event-router-platform/design.md`,
 * section "Data Models" → "Canonical Event Schema" (lines 1074-1093).
 *
 * Versioning contract (Requirement 11.4): `schemaVersion` is fixed to the
 * literal `"1"` and only ever incremented when a backward-incompatible change
 * is intended. Workers assert `schemaVersion === "1"` at parse time; an
 * incoming message with `schemaVersion: "2"` is rejected so that a forward-
 * incompatible deploy is detected as parse failure rather than silently mis-
 * processed.
 *
 * Determinism contract (design.md "CorrelationId Derivation" lines 1100-1120
 * and line 1206): `correlationId` is the deterministic join
 * `subscriptionId:notificationId` computed at Router ingress. The Service Hook
 * `subscriptionId` and `notificationId` are **Router-input-plane fields** that
 * are consumed by `lambda/router/src/correlation.ts` (task 2.2) and validated
 * by `lambda/router/src/normalize-azure-event.ts` (task 2.3). They are
 * **NOT retained on CanonicalEvent**: only the joined `correlationId` flows
 * downstream onto the SQS message (per design.md line 1206 — "Service Hook の
 * `subscriptionId + notificationId` は別途 `correlationId` として保持").
 */

const PullRequestResource = z.object({
  kind: z.literal('pull_request'),
  repositoryId: z.string(),
  pullRequestId: z.number().int(),
  sourceCommit: z.string(),
  mergeCommitId: z.string().optional(),
});

const WorkItemResource = z.object({
  kind: z.literal('work_item'),
  workItemId: z.number().int(),
  revision: z.number().int(),
});

const BuildResource = z.object({
  kind: z.literal('build'),
  buildId: z.number().int(),
  definitionName: z.string(),
});

export const CanonicalEvent = z.object({
  schemaVersion: z.literal('1'),
  /**
   * Deterministic `${subscriptionId}:${notificationId}` joined at Router
   * ingress. Re-sent Service Hooks share the same value (design.md decision,
   * lines 1115-1120). The raw subscriptionId/notificationId are NOT kept on
   * CanonicalEvent — only this joined form is forwarded downstream.
   *
   * Observable redirect: the missing-subscriptionId/notificationId
   * parse-fail observable from tasks.md task 1.2 is implemented in Router
   * task 2.2 (`correlation.test.ts` for `deriveCorrelationId` undefined
   * return) and Router task 2.3 (`normalize-azure-event.test.ts` for the
   * zod-fail / HTTP 400 path). See design.md line 1206 / 1261.
   */
  correlationId: z.string().min(1),
  // UUIDv4 minted per Lambda invocation, used only for log/metric correlation.
  // Never reused as an idempotency key.
  traceId: z.string().uuid(),
  eventType: z.string(),
  organization: z.string(),
  project: z.string(),
  receivedAt: z.string().datetime(),
  routing: z.object({
    // logicalRouteId is the immutable code-resident map key. Dispatcher
    // resolves the actual CodeBuild project name from SSM at runtime.
    logicalRouteId: z.string().min(1),
  }),
  resource: z.discriminatedUnion('kind', [PullRequestResource, WorkItemResource, BuildResource]),
});

export type CanonicalEvent = z.infer<typeof CanonicalEvent>;
export type CanonicalEventResource = CanonicalEvent['resource'];
