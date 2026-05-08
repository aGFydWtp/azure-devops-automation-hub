import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { CanonicalEvent } from '../canonical-event.js';
import {
  BUILD_FIXTURE,
  fixedCorrelationId,
  fixedTraceId,
  PR_FIXTURE,
  WORK_ITEM_FIXTURE,
} from './fixtures.js';

// Tests for `shared/src/testing/fixtures.ts` — the worker-side
// defense-in-depth handoff helpers (Requirement 11.4 / design.md lines 47,
// 267, 652).
//
// The platform's dedup contract (Req 4.2 / 4.4 / 9.4) is fully owned by Router
// 6h + Dispatcher 14d + StartBuild idempotencyToken 5min. These fixtures are a
// **handoff aid** so worker specs can write tests that assert their
// `CORRELATION_ID`-based defense-in-depth logic against a stable, parse-valid
// CanonicalEvent shape — they are NOT a precondition of platform correctness.

describe('PR_FIXTURE / WORK_ITEM_FIXTURE / BUILD_FIXTURE parse via CanonicalEvent (Requirement 11.4)', () => {
  it('PR_FIXTURE parses successfully and yields resource.kind === "pull_request"', () => {
    const result = CanonicalEvent.safeParse(PR_FIXTURE);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.resource.kind).toBe('pull_request');
      expect(result.data.eventType).toBe('git.pullrequest.updated');
      expect(result.data.routing.logicalRouteId).toBe('pr-review');
    }
  });

  it('WORK_ITEM_FIXTURE parses successfully and yields resource.kind === "work_item"', () => {
    const result = CanonicalEvent.safeParse(WORK_ITEM_FIXTURE);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.resource.kind).toBe('work_item');
      expect(result.data.eventType).toBe('workitem.updated');
    }
  });

  it('BUILD_FIXTURE parses successfully and yields resource.kind === "build"', () => {
    const result = CanonicalEvent.safeParse(BUILD_FIXTURE);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.resource.kind).toBe('build');
      expect(result.data.eventType).toBe('build.complete');
    }
  });
});

describe('fixedCorrelationId(seed) — deterministic correlation-id helper', () => {
  it('returns the same value for the same seed across calls (deterministic)', () => {
    const a = fixedCorrelationId('worker-test-1');
    const b = fixedCorrelationId('worker-test-1');
    expect(a).toBe(b);
  });

  it('returns different values for different seeds', () => {
    const a = fixedCorrelationId('worker-test-1');
    const b = fixedCorrelationId('worker-test-2');
    expect(a).not.toBe(b);
  });

  it('returns a non-empty string', () => {
    const value = fixedCorrelationId('any-seed');
    expect(typeof value).toBe('string');
    expect(value.length).toBeGreaterThan(0);
  });
});

describe('fixedTraceId(seed) — deterministic UUIDv4 helper', () => {
  const uuidSchema = z.string().uuid();

  it('returns the same value for the same seed across calls (deterministic)', () => {
    const a = fixedTraceId('trace-seed-1');
    const b = fixedTraceId('trace-seed-1');
    expect(a).toBe(b);
  });

  it('returns different values for different seeds', () => {
    const a = fixedTraceId('trace-seed-1');
    const b = fixedTraceId('trace-seed-2');
    expect(a).not.toBe(b);
  });

  it('returns a value that passes z.string().uuid()', () => {
    const value = fixedTraceId('trace-seed-1');
    expect(uuidSchema.safeParse(value).success).toBe(true);
  });
});
