import type { AzureEventType } from './azure-event-types.js';

/**
 * RoutingEntry — the worker-spec ↔ event-router-platform seam (Req 2.1, 11.1).
 *
 * Authoritative shape: `.kiro/specs/event-router-platform/design.md`
 * "Routing Entry Type" (lines 1133-1152) and "Boundary Commitments" line 37.
 *
 * - `eventType` is constrained to the {@link AzureEventType} allowlist.
 *   This makes the Router's path-resolution input strongly typed (Req 2.1:
 *   ルーティング設定が唯一の経路解決源 / Req 11.1: 拡張性).
 * - `logicalRouteId` is the immutable, code-resident map key. The mapping
 *   from `logicalRouteId` to the actual CodeBuild Project name lives in CDK
 *   `infra/cdk/route-registry.ts` and is materialised into SSM at deploy
 *   time. Dispatcher resolves `projectName` from SSM at runtime; Webhook
 *   payload is **never** part of that resolution (Req 3.3).
 * - Both fields are `readonly`. Mutation post-construction is not permitted —
 *   the routing seam is immutable from any client perspective (Req 2.4).
 *
 * **Structural buildspec-injection prevention (Req 3.1-3.4)**: this type
 * deliberately omits any buildspec-related field, project-name field, or
 * StartBuild override. The `routing.types-test.ts` companion file pins this
 * with `// @ts-expect-error` annotations: a future refactor that adds a
 * `buildspec`, `projectName`, or `buildspecOverride` field will fail tsc
 * (the expected error stops matching).
 */
export type RoutingEntry = Readonly<{
  /** Azure DevOps Service Hook eventType (allowlisted union). */
  eventType: AzureEventType;
  /** Code-resident logical route ID (e.g., `"pr-review"`). */
  logicalRouteId: string;
}>;
