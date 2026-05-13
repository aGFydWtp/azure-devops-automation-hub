// DeadlineGuard — absolute-epoch deadline propagated via AbortSignal +
// synchronous pre-call checkpoints.
//
// Requirements: 1.5
//
// The PR-review worker has a hard 5 minute budget measured from
// `CODEBUILD_START_TIME` (not from worker process start — the buildspec's
// install/build phases consume the same budget). This module owns the single
// source of truth for that deadline:
//
//   1. `signal: AbortSignal` is wired into the Anthropic SDK, Azure DevOps
//      fetch calls, and the SSM client. A `setTimeout` scheduled at
//      `deadlineEpochMs - Date.now()` fires `AbortController.abort()`, which
//      cancels every in-flight HTTP request listening on this signal.
//
//   2. `checkpoint(stage, minRequiredMs)` is the synchronous pre-call gate.
//      Before initiating an expensive operation (e.g. a 150s Claude call), the
//      orchestrator asks "do I still have at least N ms?" and bails out early
//      with `DeadlineExceededError` rather than letting the call burn budget
//      only to be aborted mid-flight.
//
//   3. The constructor refuses past or zero-budget deadlines outright. There
//      is no "soft" mode — a guard whose deadline has already elapsed is a
//      programmer error and the worker must exit non-zero immediately.

/**
 * Thrown when the worker's wall-clock budget is (or would be) exhausted.
 *
 * Carries the calling `stage` label and the `remainingMs` snapshot so the
 * structured logger can emit a `stage: 'deadline-exceeded'` record with the
 * exact deficit, matching Req 1.5's observability contract.
 */
export class DeadlineExceededError extends Error {
  readonly stage: string;
  readonly remainingMs: number;

  constructor(stage: string, remainingMs: number, message?: string) {
    super(message ?? `Deadline exceeded at stage="${stage}" (remainingMs=${remainingMs})`);
    this.name = 'DeadlineExceededError';
    this.stage = stage;
    this.remainingMs = remainingMs;
  }
}

/**
 * Public surface of the deadline guard. The `signal` is the integration point
 * for adapters (Anthropic SDK, fetch, SSM client). `checkpoint` is the
 * integration point for the orchestrator's stage boundaries.
 */
export interface DeadlineGuard {
  readonly signal: AbortSignal;
  readonly deadlineEpochMs: number;
  remainingMs(): number;
  checkpoint(stage: string, minRequiredMs?: number): void;
  /**
   * Clear the internal abort timer. Idempotent. Call this on the success path
   * to avoid leaking a pending `setTimeout` after the orchestrator finishes
   * (also keeps unit tests from leaking timers across files).
   */
  dispose(): void;
}

export interface CreateDeadlineGuardOptions {
  readonly deadlineEpochMs: number;
}

export function createDeadlineGuard(opts: CreateDeadlineGuardOptions): DeadlineGuard {
  const { deadlineEpochMs } = opts;
  const initialRemaining = deadlineEpochMs - Date.now();

  // Precondition (design.md DeadlineGuard): deadlineEpochMs > Date.now().
  // Equality (zero budget) also throws — there is no meaningful work that
  // completes in 0ms.
  if (initialRemaining <= 0) {
    throw new DeadlineExceededError(
      'deadline-guard-init',
      0,
      `createDeadlineGuard: deadlineEpochMs=${deadlineEpochMs} is not in the future (now=${Date.now()})`,
    );
  }

  const controller = new AbortController();

  // Schedule the abort exactly at the deadline. `setTimeout` accepts the
  // computed delay directly; we don't need to poll. Adapters listening on
  // `controller.signal` will see `aborted === true` once this fires.
  let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => {
    controller.abort();
  }, initialRemaining);

  // `Timeout.unref()` would let the Node process exit while this timer is
  // pending — useful in long-running daemons but undesirable here. The worker
  // is a short-lived batch job; we want the timer to keep the loop alive only
  // until the orchestrator either finishes (and calls dispose()) or the
  // deadline fires (and aborts in-flight work).

  return {
    signal: controller.signal,
    deadlineEpochMs,

    remainingMs(): number {
      return Math.max(0, deadlineEpochMs - Date.now());
    },

    checkpoint(stage: string, minRequiredMs?: number): void {
      if (minRequiredMs === undefined) {
        // No budget requirement requested — observability-only checkpoint
        // (callers may still want to log the stage transition without
        // gating). Never throws.
        return;
      }
      const remaining = Math.max(0, deadlineEpochMs - Date.now());
      if (remaining < minRequiredMs) {
        throw new DeadlineExceededError(stage, remaining);
      }
    },

    dispose(): void {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}
