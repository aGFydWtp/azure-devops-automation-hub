// Type-level negative tests for `RoutingEntry` (Requirement 2.1, 11.1).
//
// `RoutingEntry` is the worker-spec → event-router seam. It MUST contain
// only `eventType` (a member of the `AzureEventType` union) and
// `logicalRouteId` (string). It MUST NOT carry any buildspec / project-name /
// runtime override field — those are deliberately excluded so that
// Webhook-payload-driven buildspec injection is structurally impossible
// (Requirement 3.1-3.4 + design.md lines 1124-1131 / 1154 "buildspec 関連の
// フィールドが意図的に含まれない").
//
// This file uses `// @ts-expect-error` to negative-assert the type
// constraints. tsc passes when the expected errors are present and fails
// (loudly) if a future refactor weakens the type.
//
// File extension `.types-test.ts` — picked up by tsc (project glob
// `src/**/*.ts`) but NOT by vitest (`include: ['**/*.test.ts']`, which
// requires the `.test.ts` literal suffix). This is intentional: there is no
// runtime assertion here, only compile-time gates.

import type { RoutingEntry } from './routing.js';

// --- Positive control: a well-formed entry compiles cleanly. -----------------
const _validPrCreated: RoutingEntry = {
  eventType: 'git.pullrequest.created',
  logicalRouteId: 'pr-review',
};

const _validPrUpdated: RoutingEntry = {
  eventType: 'git.pullrequest.updated',
  logicalRouteId: 'pr-review',
};

const _validWorkItem: RoutingEntry = {
  eventType: 'workitem.created',
  logicalRouteId: 'work-item-triage',
};

const _validBuild: RoutingEntry = {
  eventType: 'build.complete',
  logicalRouteId: 'build-archiver',
};

// --- Negative gate 1: a `buildspec` field is rejected (Req 3.1-3.4). --------
// If a future refactor adds `buildspec` to RoutingEntry, this `@ts-expect-error`
// stops matching and tsc fails — which is the spec-binding behaviour we want.
// Excess-property checks are triggered by typed-fresh-object-literal assignment.
const _rejectsBuildspec: RoutingEntry = {
  eventType: 'git.pullrequest.created',
  logicalRouteId: 'pr-review',
  // @ts-expect-error — RoutingEntry must not accept a buildspec field. This is
  // the structural guarantee for Requirement 3.1-3.4 (no buildspec injection
  // path through the routing seam).
  buildspec: 'buildspec.yml',
};

// --- Negative gate 2: any other extraneous field is also rejected. ----------
const _rejectsProjectName: RoutingEntry = {
  eventType: 'git.pullrequest.created',
  logicalRouteId: 'pr-review',
  // @ts-expect-error — projectName is resolved at runtime by Dispatcher via
  // SSM (design.md lines 1126-1127). It MUST NOT live on RoutingEntry, or
  // worker spec would gain a path to overwrite the IaC source-of-truth.
  projectName: 'pr-review-project',
};

const _rejectsBuildspecOverride: RoutingEntry = {
  eventType: 'git.pullrequest.created',
  logicalRouteId: 'pr-review',
  // @ts-expect-error — `buildspecOverride` is the exact StartBuild parameter
  // banned by Requirement 3.2. RoutingEntry must not surface it.
  buildspecOverride: 'inline-buildspec',
};

// --- Negative gate 3: required fields cannot be omitted. --------------------
// @ts-expect-error — eventType is required.
const _rejectsMissingEventType: RoutingEntry = {
  logicalRouteId: 'pr-review',
};

// @ts-expect-error — logicalRouteId is required.
const _rejectsMissingLogicalRouteId: RoutingEntry = {
  eventType: 'git.pullrequest.created',
};

// --- Negative gate 4: eventType is constrained to the AzureEventType union. -
// (Req 2.1 + 11.1: routing config is the *only* path-resolution source; an
// arbitrary string would let an unsupported event slip into the Router's
// allowlist.)
const _rejectsUnknownEventType: RoutingEntry = {
  // @ts-expect-error — only AzureEventType members are accepted as eventType.
  eventType: 'release.deployment.completed',
  logicalRouteId: 'release-handler',
};

// --- Negative gate 5: readonly fields cannot be mutated post-construction. --
const _frozen: RoutingEntry = {
  eventType: 'git.pullrequest.created',
  logicalRouteId: 'pr-review',
};
// @ts-expect-error — RoutingEntry fields are readonly to prevent runtime
// mutation of the immutable routing seam (Req 2.4).
_frozen.eventType = 'git.pullrequest.updated';
// @ts-expect-error — readonly enforced for both fields.
_frozen.logicalRouteId = 'something-else';

// Reference suppressed-unused locals so noUnusedLocals (if ever enabled)
// would not red-herring this file. The values exist only for their
// type-checking side effects.
export type _RoutingTypeTestExports = [
  typeof _validPrCreated,
  typeof _validPrUpdated,
  typeof _validWorkItem,
  typeof _validBuild,
  typeof _rejectsBuildspec,
  typeof _rejectsProjectName,
  typeof _rejectsBuildspecOverride,
  typeof _rejectsMissingEventType,
  typeof _rejectsMissingLogicalRouteId,
  typeof _rejectsUnknownEventType,
  typeof _frozen,
];
