// Type-level negative tests for `ROUTES` (Requirement 2.1, 2.4, 3.1-3.4, 11.1).
//
// The routing seam MUST be structurally immutable: clients cannot push,
// reassign, or augment entries with buildspec-adjacent fields. tsc passes
// when the expected errors are present and fails (loudly) if a future
// refactor weakens the constraints.
//
// File extension `.types-test.ts` — picked up by tsc (project glob
// `src/**/*.ts`) but NOT by vitest (`include: ['**/*.test.ts']`, which
// requires the `.test.ts` literal suffix). This is intentional: there is no
// runtime assertion here, only compile-time gates.
//
// Authoritative spec sections:
//   - requirements.md 2.1, 2.4, 3.1-3.4, 11.1
//   - design.md lines 561-563 (Req 2.1/2.4 traceability), 1140-1152
//     (`as const` immutable map), 1124-1131, 1154 (no buildspec field)

import type { RoutingEntry } from '@event-router/shared';
import { ROUTES } from './route-table.js';

// --- Negative gate 1: ROUTES is a readonly tuple — no `.push()` (Req 2.4). --
// `as const satisfies ReadonlyArray<RoutingEntry>` makes ROUTES a readonly
// tuple of literal entries. `push` is not a member of `readonly T[]`, so this
// must fail to type-check.
function _attemptPush(): void {
  // @ts-expect-error — Property 'push' does not exist on a readonly tuple.
  ROUTES.push({ eventType: 'git.pullrequest.created', logicalRouteId: 'pr-review' });
}
void _attemptPush;

// --- Negative gate 2: ROUTES is a readonly tuple type (Req 2.4). ------------
// `export const ROUTES = [...] as const` — `const` (binding) +
// `as const` (type) jointly forbid reassignment and mutation. Direct
// reassignment of an `import { ROUTES }` binding is also rejected by
// biome's `lint/suspicious/noImportAssign` rule, so we cannot demonstrate
// it inline without a lint violation. Instead, we pin the readonly-tuple
// nature of the *type* — assigning ROUTES to a mutable `RoutingEntry[]`
// must fail. This proves that ROUTES cannot be reassigned to anything
// that re-introduces mutation, which is the underlying invariant.
function _readonlyTupleProof(): void {
  // @ts-expect-error — ROUTES is `readonly RoutingEntry[]`, not assignable
  // to a mutable `RoutingEntry[]`. Any callsite that "broke const" by
  // copying ROUTES into a mutable handle would fail here.
  const _mutable: RoutingEntry[] = ROUTES;
  void _mutable;
}
void _readonlyTupleProof;

// --- Negative gate 3: tuple element fields are readonly (Req 2.4). ----------
function _attemptElementMutation(): void {
  const first = ROUTES[0];
  if (first === undefined) return;
  // @ts-expect-error — RoutingEntry fields are readonly; mutation is rejected.
  first.eventType = 'git.pullrequest.updated';
  // @ts-expect-error — readonly is enforced for both fields.
  first.logicalRouteId = 'something-else';
}
void _attemptElementMutation;

// --- Negative gate 4: cannot pop from a readonly tuple (Req 2.4). -----------
function _attemptPop(): void {
  // @ts-expect-error — Property 'pop' does not exist on a readonly tuple.
  ROUTES.pop();
  // @ts-expect-error — Property 'shift' does not exist on a readonly tuple.
  ROUTES.shift();
  // @ts-expect-error — Property 'splice' does not exist on a readonly tuple.
  ROUTES.splice(0, 1);
}
void _attemptPop;

// --- Negative gate 5: buildspec-adjacent fields are rejected (Req 3.1-3.4). -
// The `satisfies ReadonlyArray<RoutingEntry>` constraint at the ROUTES
// declaration site rejects excess properties. We re-pin the structural
// guarantee here at the type level — adding `buildspec` / `projectName` /
// `buildspecOverride` to a hypothetical entry literal must fail to satisfy
// `RoutingEntry`. (RoutingEntry omits these by design per design.md line
// 1154 "buildspec 関連のフィールドが意図的に含まれない".)
const _rejectsBuildspec: RoutingEntry = {
  eventType: 'git.pullrequest.created',
  logicalRouteId: 'pr-review',
  // @ts-expect-error — RoutingEntry must not accept a buildspec field.
  // Webhook-payload-driven buildspec injection is structurally impossible
  // through the routing seam (Req 3.1-3.4).
  buildspec: 'buildspec.yml',
};
void _rejectsBuildspec;

const _rejectsProjectName: RoutingEntry = {
  eventType: 'git.pullrequest.created',
  logicalRouteId: 'pr-review',
  // @ts-expect-error — projectName lives in CDK Route Registry / SSM at
  // runtime (design.md lines 1126-1127). It MUST NOT live on RoutingEntry.
  projectName: 'pr-review-project',
};
void _rejectsProjectName;

const _rejectsBuildspecOverride: RoutingEntry = {
  eventType: 'git.pullrequest.created',
  logicalRouteId: 'pr-review',
  // @ts-expect-error — `buildspecOverride` is the StartBuild parameter
  // banned by Req 3.2; RoutingEntry must not surface it.
  buildspecOverride: 'inline-buildspec',
};
void _rejectsBuildspecOverride;

// --- Positive control: well-formed lookups type-check. ----------------------
// `ROUTES.find(...)` should return `RoutingEntry | undefined` (the readonly
// tuple element type widens to RoutingEntry at the call site, narrowed by
// the predicate to RoutingEntry | undefined).
const _lookup: RoutingEntry | undefined = ROUTES.find(
  (r) => r.eventType === 'git.pullrequest.created',
);
void _lookup;

// Reference suppressed-unused locals so this file remains a coherent
// compile-time spec (the values exist only for their type-checking side
// effects).
export type _RouteTableTypeTestExports = [
  typeof _rejectsBuildspec,
  typeof _rejectsProjectName,
  typeof _rejectsBuildspecOverride,
  typeof _lookup,
];
