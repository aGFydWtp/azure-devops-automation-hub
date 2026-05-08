import type { RoutingEntry } from '@event-router/shared';

/**
 * Code-bundled, immutable `eventType → logicalRouteId` map (Req 2.1, 2.4, 11.1).
 *
 * Authoritative spec sections:
 *   - requirements.md 2.1 (routing config is the only path-resolution source),
 *     2.3 (unknown eventType ⇒ HTTP 200 + `rejected:not-routed`),
 *     2.4 (routing config is not overridable from any client input),
 *     3.1-3.4 (no buildspec injection path),
 *     11.1 (拡張性: new eventTypes are added by extending this array).
 *   - design.md lines 232 (file plan), 561-563 (Req 2.1 / 2.4 traceability),
 *     618 (Components and Interfaces row), 1140-1152 (`as const` pattern),
 *     1124-1131 (`logicalRouteId → projectName` lives in CDK Route Registry /
 *     SSM, NOT here), 1154 (buildspec fields intentionally absent).
 *
 * Why `as const satisfies ReadonlyArray<RoutingEntry>`:
 *   - `as const` freezes the array as a readonly tuple of literal entries;
 *     `.push()`, `.pop()`, `.splice()`, etc. are absent from the type.
 *     This is what gives us the structural guarantee for Req 2.4 that no
 *     client (Webhook payload, runtime caller, future code path) can mutate
 *     the routing seam.
 *   - `satisfies ReadonlyArray<RoutingEntry>` enforces each entry's shape
 *     against the worker-spec seam type (`RoutingEntry` from `@event-router/
 *     shared`) WITHOUT widening the literal tuple type. Excess properties
 *     (e.g., `buildspec`, `projectName`) are rejected at this declaration
 *     site, structurally preventing buildspec injection (Req 3.1-3.4).
 *   - `export const` (not `let` / `var`) makes the binding non-reassignable.
 *
 * Initial entries (task 2.4 description):
 *   - `git.pullrequest.created` → `pr-review`
 *   - `git.pullrequest.updated` → `pr-review`
 * Other Azure eventTypes (`workitem.*`, `build.complete`) are part of the
 * `AzureEventType` allowlist but have no route here yet — they will be
 * added by their respective worker specs in later phases (design.md
 * line 280: this spec owns the type + initial seed; worker specs extend).
 */
export const ROUTES = [
  { eventType: 'git.pullrequest.created', logicalRouteId: 'pr-review' },
  { eventType: 'git.pullrequest.updated', logicalRouteId: 'pr-review' },
] as const satisfies ReadonlyArray<RoutingEntry>;

/**
 * Resolves an inbound `eventType` to its `RoutingEntry`, or returns
 * `undefined` if the eventType is not registered (Req 2.1, 2.3).
 *
 * Exact-match lookup by design (Req 2.1: routing config is the only
 * path-resolution source; off-spec callers are not expected per the
 * Boundary Context). No case folding, no trimming — Service Hook is the
 * only legitimate caller and emits canonical eventType values verbatim.
 *
 * The Router glue translates `undefined` into HTTP 200 +
 * `rejected:not-routed` (design.md line 1220). This function only reports
 * the lookup result — it does not perform the HTTP-side classification.
 */
export function resolveRoute(eventType: string): RoutingEntry | undefined {
  return ROUTES.find((r) => r.eventType === eventType);
}
