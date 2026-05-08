import { BUILD_FIXTURE, CanonicalEvent, PR_FIXTURE, WORK_ITEM_FIXTURE } from '@event-router/shared';
import { describe, expect, it } from 'vitest';

// Cross-package consumability test for the worker-side defense-in-depth
// fixtures (Requirement 11.4 / design.md lines 47, 267, 652).
//
// This test does NOT exercise dispatcher domain code. It exists in this
// package solely to prove that a downstream consumer (a worker spec, modelled
// here by `lambda/dispatcher`) can import the fixtures via the public
// `@event-router/shared` entry point and parse them through the same
// CanonicalEvent zod schema the platform emits onto SQS.
//
// Failure here would indicate that the `shared/src/index.ts` re-export wiring
// is broken or that the fixture shape drifted out of CanonicalEvent — both of
// which would block worker specs from writing CORRELATION_ID-based
// defense-in-depth tests, even though the platform's own dedup contract
// (Req 4.2 / 4.4 / 9.4) remains complete on its own.

describe('cross-package fixture import + CanonicalEvent parse (Requirement 11.4)', () => {
  it('imports PR_FIXTURE from @event-router/shared and parses it', () => {
    const result = CanonicalEvent.safeParse(PR_FIXTURE);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.resource.kind).toBe('pull_request');
    }
  });

  it('imports WORK_ITEM_FIXTURE from @event-router/shared and parses it', () => {
    const result = CanonicalEvent.safeParse(WORK_ITEM_FIXTURE);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.resource.kind).toBe('work_item');
    }
  });

  it('imports BUILD_FIXTURE from @event-router/shared and parses it', () => {
    const result = CanonicalEvent.safeParse(BUILD_FIXTURE);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.resource.kind).toBe('build');
    }
  });
});
