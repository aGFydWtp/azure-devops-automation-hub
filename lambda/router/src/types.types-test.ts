// Type-level tests for `RouterResult` (Requirements 1.6, 8.1).
//
// Boundary: lambda/router/types (task 2.5)
//
// File extension `.types-test.ts` — picked up by `tsc -b` (project glob
// `src/**/*.ts`) but NOT by vitest (`include: ['**/*.test.ts']`, which
// requires the `.test.ts` literal suffix). Compile-time gates only; no
// runtime assertions.
//
// These gates pin the discriminated-union shape so that:
//  - the `kind` discriminator only admits the seven literal values from
//    types.ts (Req 8.1: the five terminal classifications + transient /
//    terminal error);
//  - variant-specific fields (e.g. `failureReason` on auth/bad-request,
//    `correlationId` on accepted/deduped) cannot be read on variants that
//    do not declare them. This catches an entire class of result-log /
//    handler bugs at compile time rather than at runtime.

import type { ResultKind, RouterResult } from './types.js';

// --- Negative gate 1: unknown kind values are rejected. ------------------
// The `kind` discriminator is a closed literal union; making up a new
// classification (e.g. mistyping `'accepted'` as `'accepted-new'`) must
// fail to type-check.
function _attemptUnknownKind(): void {
  const _r: RouterResult = {
    // @ts-expect-error — 'accepted-new' is not a member of RouterResult['kind'].
    kind: 'accepted-new',
    eventType: 'git.pullrequest.created',
    correlationId: 'sub:notif',
  };
  void _r;
}
void _attemptUnknownKind;

// --- Negative gate 2: variant-specific fields are not accessible on the
// wrong variant. -----------------------------------------------------------
// `failureReason` lives only on `rejected:auth` / `rejected:bad-request`.
// Reading it on the `accepted` variant must fail to compile, so a future
// refactor that quietly adds a free-form message field to the success path
// (a Req 1.6 / 8.4 secret-leak risk) cannot land silently.
function _attemptFailureReasonOnAccepted(r: RouterResult): void {
  if (r.kind === 'accepted') {
    // @ts-expect-error — Property 'failureReason' does not exist on the
    // 'accepted' variant of RouterResult.
    const reason: string | undefined = r.failureReason;
    void reason;
  }
}
void _attemptFailureReasonOnAccepted;

// --- Negative gate 3: `cause` is restricted to the error variants. -------
// Same structural defence: the success and rejection variants must not
// carry a free-form `cause` string that could end up in a Logger /Metrics
// payload via a careless spread.
function _attemptCauseOnDeduped(r: RouterResult): void {
  if (r.kind === 'deduped') {
    // @ts-expect-error — Property 'cause' does not exist on the 'deduped'
    // variant.
    const c: string | undefined = r.cause;
    void c;
  }
}
void _attemptCauseOnDeduped;

// --- Negative gate 4: `correlationId` cannot be widened to absent on the
// success path. ----------------------------------------------------------
// The `accepted` and `deduped` variants declare `correlationId: string`
// (required, non-optional). Assigning a literal that omits it must fail.
function _attemptAcceptedWithoutCorrelationId(): void {
  // @ts-expect-error — Property 'correlationId' is missing.
  const _r: RouterResult = {
    kind: 'accepted',
    eventType: 'git.pullrequest.created',
  };
  void _r;
}
void _attemptAcceptedWithoutCorrelationId;

// --- Negative gate 5: the public `ResultKind` alias is a strict subset of
// `RouterResult['kind']`. -------------------------------------------------
// `ResultKind` covers only the five terminal classifications that the
// `RouterResult` EMF metric Dimension `result_kind` accepts (design line
// 1247). Including the error kinds in `ResultKind` must fail to type-check.
function _resultKindIsSubset(): void {
  // @ts-expect-error — 'transient-error' is not a ResultKind.
  const _bad1: ResultKind = 'transient-error';
  // @ts-expect-error — 'terminal-error' is not a ResultKind.
  const _bad2: ResultKind = 'terminal-error';
  void _bad1;
  void _bad2;
}
void _resultKindIsSubset;

// --- Positive control: `ResultKind` admits each of the five terminal
// classifications. -------------------------------------------------------
const _accepted: ResultKind = 'accepted';
const _deduped: ResultKind = 'deduped';
const _notRouted: ResultKind = 'rejected:not-routed';
const _authRejected: ResultKind = 'rejected:auth';
const _badRequest: ResultKind = 'rejected:bad-request';

// Reference suppressed-unused locals so this file remains a coherent
// compile-time spec.
export type _RouterResultTypeTestExports = [
  typeof _accepted,
  typeof _deduped,
  typeof _notRouted,
  typeof _authRejected,
  typeof _badRequest,
];
