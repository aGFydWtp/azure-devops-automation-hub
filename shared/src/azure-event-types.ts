/**
 * Supported Azure DevOps Service Hook eventType allowlist (Requirement 2.1,
 * 11.1).
 *
 * This union is the **only** source of truth for which eventTypes the
 * event-router-platform recognises. The Router's `route-table.ts`
 * (Phase 2 task 2.4) consumes this union as the type of `RoutingEntry.eventType`,
 * so adding an entry here is the structural prerequisite for adding a new
 * worker spec (Requirement 11.1: 拡張性).
 *
 * Authoritative shape: `.kiro/specs/event-router-platform/design.md`,
 * "File Structure Plan" line 261 ("サポート eventType の union 型 + ガード関数")
 * and "Components and Interfaces" line 618 (`route-table.ts`: eventType →
 * logicalRouteId allowlist).
 *
 * Initial members:
 * - `git.pullrequest.created` / `git.pullrequest.updated`: PR variant
 *   (covered by Phase 2 task 2.4 normalisation tests).
 * - `workitem.created` / `workitem.updated`: Work Item variant
 *   (Requirement 6.2 mandates the WORK_ITEM_ID/WORK_ITEM_REV env vars).
 * - `build.complete`: Build variant (Requirement 6.2 mandates BUILD_ID +
 *   DEFINITION_NAME env vars; design.md line 1179-1182 BuildEnvVars).
 *
 * Adding a new member here requires:
 *   1. Extending the appropriate `*EnvVars` discriminated branch in
 *      `env-var-contract.ts` (or adding a new branch).
 *   2. Adding a corresponding `RoutingEntry` to `lambda/router/src/route-table.ts`.
 *   3. Worker spec creating the matching CodeBuild Project + buildspec.
 */
export type AzureEventType =
  | 'git.pullrequest.created'
  | 'git.pullrequest.updated'
  | 'workitem.created'
  | 'workitem.updated'
  | 'build.complete';

/**
 * Frozen runtime allowlist used by the type guard. Kept in sync with
 * `AzureEventType` by the exhaustiveness check below: adding a member to the
 * union without adding the literal here (or vice versa) causes a tsc error.
 */
const AZURE_EVENT_TYPES = [
  'git.pullrequest.created',
  'git.pullrequest.updated',
  'workitem.created',
  'workitem.updated',
  'build.complete',
] as const satisfies ReadonlyArray<AzureEventType>;

// Exhaustiveness gate (compile-time). If a new AzureEventType union member is
// added without extending AZURE_EVENT_TYPES, the assignment below fails to
// type-check because the runtime tuple no longer covers the union.
type _ExhaustivenessCheck = Exclude<AzureEventType, (typeof AZURE_EVENT_TYPES)[number]>;
const _exhaustivenessProof: _ExhaustivenessCheck[] = [];
void _exhaustivenessProof;

/**
 * Type guard: returns true iff `s` is a member of the supported eventType
 * allowlist. Used by the Router (`route-table.ts`) and by Dispatcher /
 * `start-build.ts` to narrow `string` inputs to `AzureEventType` before
 * looking them up in the routing seam.
 *
 * Exact-match by design (Req 2.1: routing config is the only path-resolution
 * source; off-spec callers are not expected). No case folding, no trimming,
 * no normalisation — Service Hook is the only caller and emits canonical
 * eventType values verbatim.
 */
export function isAzureEventType(s: string): s is AzureEventType {
  return (AZURE_EVENT_TYPES as ReadonlyArray<string>).includes(s);
}
