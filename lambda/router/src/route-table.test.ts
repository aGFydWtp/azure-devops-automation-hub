import { describe, expect, it } from 'vitest';
import { ROUTES, resolveRoute } from './route-table.js';

// Requirements: 2.1, 2.3, 2.4, 11.1
// Design: design.md lines 232 (route-table.ts file plan), 561-563 (Req 2.1/2.4
//         traceability), 605 (Req 11.1), 618 (Components and Interfaces row),
//         1140-1152 (route-table.ts code-bundled immutable map).
// Boundary: lambda/router/route-table (task 2.4)
//
// `eventType → logicalRouteId` is the single source of path resolution
// (Req 2.1). The map is code-resident and immutable (Req 2.4): payload-driven
// overrides are structurally impossible. Unknown eventTypes resolve to
// `undefined` so the Router can return HTTP 200 + `rejected:not-routed`
// (Req 2.3 — handled in the Router glue, this seam only reports the lookup).
// New `eventType`s are added by extending `ROUTES` (Req 11.1: 拡張性).

describe('ROUTES (initial routing table)', () => {
  it('contains exactly the two PR-review seed entries (Req 2.1, 11.1)', () => {
    // Initial entries per task 2.4 description: PR review only.
    // Other eventTypes (workitem.*, build.complete) are added by their
    // respective worker specs in later phases (design.md line 280: this
    // spec owns the type + initial seed; phase 2/3 worker specs extend).
    expect(ROUTES.length).toBe(2);
  });

  it('maps git.pullrequest.created → pr-review (Req 2.1)', () => {
    const entry = ROUTES.find((r) => r.eventType === 'git.pullrequest.created');
    expect(entry).toEqual({
      eventType: 'git.pullrequest.created',
      logicalRouteId: 'pr-review',
    });
  });

  it('maps git.pullrequest.updated → pr-review (Req 2.1)', () => {
    const entry = ROUTES.find((r) => r.eventType === 'git.pullrequest.updated');
    expect(entry).toEqual({
      eventType: 'git.pullrequest.updated',
      logicalRouteId: 'pr-review',
    });
  });

  it('exposes only {eventType, logicalRouteId} on each entry (Req 3.1-3.4 / 11.1)', () => {
    // Structural buildspec-injection prevention: the routing seam must NOT
    // carry buildspec / projectName / buildspecOverride fields. Worker spec
    // owners cannot smuggle a buildspec hint through the routing table.
    // (design.md lines 1124-1131, 1154 "buildspec 関連のフィールドが意図的に
    // 含まれない".)
    for (const entry of ROUTES) {
      const keys = Object.keys(entry).sort();
      expect(keys).toEqual(['eventType', 'logicalRouteId']);
    }
  });
});

describe('resolveRoute(eventType)', () => {
  it('returns the matching RoutingEntry for git.pullrequest.created (Req 2.1)', () => {
    const entry = resolveRoute('git.pullrequest.created');
    expect(entry).toEqual({
      eventType: 'git.pullrequest.created',
      logicalRouteId: 'pr-review',
    });
  });

  it('returns the matching RoutingEntry for git.pullrequest.updated (Req 2.1)', () => {
    const entry = resolveRoute('git.pullrequest.updated');
    expect(entry).toEqual({
      eventType: 'git.pullrequest.updated',
      logicalRouteId: 'pr-review',
    });
  });

  it('returns undefined for an Azure DevOps eventType not yet seeded (Req 2.3)', () => {
    // `workitem.created` is part of the AzureEventType allowlist
    // (azure-event-types.ts), but no RoutingEntry exists for it yet. The
    // Router will translate this `undefined` into HTTP 200 +
    // `rejected:not-routed` (Req 2.3) — see design.md line 1220.
    expect(resolveRoute('workitem.created')).toBeUndefined();
  });

  it('returns undefined for a wholly unknown eventType (Req 2.3)', () => {
    expect(resolveRoute('release.deployment.completed')).toBeUndefined();
    expect(resolveRoute('totally.made.up')).toBeUndefined();
    expect(resolveRoute('')).toBeUndefined();
  });

  it('matches eventType exactly — no case folding, no trimming (Req 2.1)', () => {
    // The Router's allowlist (Req 2.1) is the *only* path-resolution source.
    // Case-insensitive or trimmed lookups would silently broaden the
    // allowlist beyond the canonical eventType values emitted by Service
    // Hook (the only legitimate caller per the Boundary Context).
    expect(resolveRoute('GIT.PULLREQUEST.CREATED')).toBeUndefined();
    expect(resolveRoute(' git.pullrequest.created')).toBeUndefined();
    expect(resolveRoute('git.pullrequest.created ')).toBeUndefined();
  });
});
