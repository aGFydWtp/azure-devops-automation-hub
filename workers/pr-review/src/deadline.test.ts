// Unit tests for `deadline.ts` — AbortSignal-based deadline guard with manual checkpoints.
//
// Requirements covered: 1.5
// Boundary: workers/pr-review/deadline (task 2.3)
//
// Spec anchors:
// - requirements.md Req 1.5: worker MUST stop initiating new Azure/Claude calls
//   after 5 minutes from CodeBuild start. DeadlineGuard exposes (a) an
//   AbortSignal that fires at the absolute epoch deadline so in-flight HTTP
//   calls cancel, and (b) `checkpoint(stage, minRequiredMs)` so synchronous
//   pre-call sites can refuse to start work that would not fit in the remaining
//   budget.
// - design.md DeadlineGuard section: constructor preconditions —
//   `deadlineEpochMs > Date.now()`; past values throw immediately.
// - design.md DeadlineGuard section: `remainingMs() = Math.max(0,
//   deadlineEpochMs - Date.now())` — clamped at 0, never negative, monotonically
//   non-increasing as wall clock advances.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDeadlineGuard, DeadlineExceededError } from './deadline.js';

// A fixed, arbitrary wall-clock anchor for fake timers. Any value works; the
// tests only care about *relative* movement of `Date.now()` versus
// `deadlineEpochMs`.
const T0 = 1_700_000_000_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(() => {
  // ALWAYS restore real timers so leaked timers don't bleed into the next file.
  vi.useRealTimers();
});

describe('createDeadlineGuard — AbortSignal fires at deadline (Req 1.5)', () => {
  it('(a) sets signal.aborted = true once the deadline elapses', () => {
    const guard = createDeadlineGuard({ deadlineEpochMs: T0 + 100 });

    expect(guard.signal.aborted).toBe(false);

    vi.advanceTimersByTime(100);

    expect(guard.signal.aborted).toBe(true);

    guard.dispose();
  });

  it('signal stays unaborted while there is budget remaining', () => {
    const guard = createDeadlineGuard({ deadlineEpochMs: T0 + 1000 });

    vi.advanceTimersByTime(500);

    expect(guard.signal.aborted).toBe(false);

    guard.dispose();
  });

  it('exposes deadlineEpochMs unchanged for orchestration code', () => {
    const deadlineEpochMs = T0 + 300_000;
    const guard = createDeadlineGuard({ deadlineEpochMs });

    expect(guard.deadlineEpochMs).toBe(deadlineEpochMs);

    guard.dispose();
  });
});

describe('createDeadlineGuard — checkpoint(stage, minRequiredMs) (Req 1.5)', () => {
  it('(b) throws DeadlineExceededError when remainingMs < minRequiredMs', () => {
    const guard = createDeadlineGuard({ deadlineEpochMs: T0 + 500 });

    // remaining is 500ms — asking for 1000ms must throw.
    expect(() => guard.checkpoint('test', 1000)).toThrow(DeadlineExceededError);

    guard.dispose();
  });

  it('thrown DeadlineExceededError carries stage and remainingMs fields', () => {
    const guard = createDeadlineGuard({ deadlineEpochMs: T0 + 500 });

    try {
      guard.checkpoint('claude-api', 1000);
      throw new Error('checkpoint should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(DeadlineExceededError);
      const e = err as DeadlineExceededError;
      expect(e.stage).toBe('claude-api');
      expect(e.remainingMs).toBe(500);
    }

    guard.dispose();
  });

  it('(c) does NOT throw when minRequiredMs is omitted, regardless of remaining budget', () => {
    const guard = createDeadlineGuard({ deadlineEpochMs: T0 + 500 });

    // remaining is 500ms but no minimum was requested — must not throw.
    expect(() => guard.checkpoint('test')).not.toThrow();

    // Even with almost no budget left, omitted minRequiredMs is a no-op.
    vi.advanceTimersByTime(499);
    expect(() => guard.checkpoint('test')).not.toThrow();

    guard.dispose();
  });

  it('does NOT throw when remainingMs >= minRequiredMs (boundary equality)', () => {
    const guard = createDeadlineGuard({ deadlineEpochMs: T0 + 1000 });

    // remaining = 1000, requested = 1000 → equal, must not throw.
    expect(() => guard.checkpoint('test', 1000)).not.toThrow();

    guard.dispose();
  });

  it('throws after time advances past the budget threshold', () => {
    const guard = createDeadlineGuard({ deadlineEpochMs: T0 + 2000 });

    // At t=0, remaining=2000, requested=1500 → ok.
    expect(() => guard.checkpoint('stage-1', 1500)).not.toThrow();

    // Advance 600ms → remaining=1400, requested=1500 → must throw.
    vi.advanceTimersByTime(600);
    expect(() => guard.checkpoint('stage-2', 1500)).toThrow(DeadlineExceededError);

    guard.dispose();
  });
});

describe('createDeadlineGuard — remainingMs() semantics (Req 1.5)', () => {
  it('(d) decreases monotonically as wall clock advances', () => {
    const guard = createDeadlineGuard({ deadlineEpochMs: T0 + 1000 });

    const r0 = guard.remainingMs();
    vi.advanceTimersByTime(50);
    const r1 = guard.remainingMs();
    vi.advanceTimersByTime(50);
    const r2 = guard.remainingMs();

    expect(r1).toBeLessThan(r0);
    expect(r2).toBeLessThan(r1);

    guard.dispose();
  });

  it('returns the exact remaining budget at construction', () => {
    const guard = createDeadlineGuard({ deadlineEpochMs: T0 + 1234 });

    expect(guard.remainingMs()).toBe(1234);

    guard.dispose();
  });

  it('clamps at 0 — never returns negative values once the deadline has elapsed', () => {
    const guard = createDeadlineGuard({ deadlineEpochMs: T0 + 100 });

    vi.advanceTimersByTime(500); // 400ms past deadline

    expect(guard.remainingMs()).toBe(0);

    guard.dispose();
  });
});

describe('createDeadlineGuard — past-epoch constructor (Req 1.5)', () => {
  it('(e) throws DeadlineExceededError when deadlineEpochMs is strictly in the past', () => {
    expect(() => createDeadlineGuard({ deadlineEpochMs: T0 - 1 })).toThrow(DeadlineExceededError);
  });

  it('throws DeadlineExceededError when deadlineEpochMs equals Date.now()', () => {
    // Precondition documented as `deadlineEpochMs > Date.now()` — equality
    // means no budget at all, so it must also throw.
    expect(() => createDeadlineGuard({ deadlineEpochMs: T0 })).toThrow(DeadlineExceededError);
  });

  it('past-epoch error carries a stage label and remainingMs=0', () => {
    try {
      createDeadlineGuard({ deadlineEpochMs: T0 - 50 });
      throw new Error('constructor should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(DeadlineExceededError);
      const e = err as DeadlineExceededError;
      // stage is informative (any non-empty string is fine), remainingMs is 0.
      expect(typeof e.stage).toBe('string');
      expect(e.stage.length).toBeGreaterThan(0);
      expect(e.remainingMs).toBe(0);
    }
  });
});

describe('createDeadlineGuard — dispose() (resource hygiene)', () => {
  it('dispose() before deadline prevents the abort from firing later', () => {
    const guard = createDeadlineGuard({ deadlineEpochMs: T0 + 100 });

    guard.dispose();

    vi.advanceTimersByTime(500);

    // Timer was cleared by dispose() — signal must remain unaborted.
    expect(guard.signal.aborted).toBe(false);
  });

  it('dispose() is idempotent', () => {
    const guard = createDeadlineGuard({ deadlineEpochMs: T0 + 100 });

    expect(() => {
      guard.dispose();
      guard.dispose();
    }).not.toThrow();
  });
});
