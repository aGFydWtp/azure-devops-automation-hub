// Type-level negative tests for `StartBuildParams` (Requirements 3.1-3.4,
// 4.2, 4.4, 6.1, 6.2, 9.4).
//
// The StartBuild seam MUST be structurally closed: callers cannot pass
// `buildspecOverride`, `sourceVersion`, `artifactsOverride`, or any of the
// other CodeBuild override fields, AND `idempotencyToken` MUST be a required
// property (forgetting it is a compile-time error). This file fails to
// type-check (loudly) the moment a future refactor weakens either guarantee.
//
// File extension `.types-test.ts` — picked up by `tsc -b` via the dispatcher
// project glob `src/**/*.ts` but NOT by vitest (`include: ['**/*.test.ts']`,
// which requires the `.test.ts` literal suffix). This is intentional: there
// is no runtime assertion here, only compile-time gates. The pattern mirrors
// `lambda/router/src/route-table.types-test.ts`.
//
// Authoritative spec sections:
//   - requirements.md 3.1-3.4 (buildspec の IaC 固定化、`buildspecOverride`
//     不使用、payload / 任意入力を buildspec 入力源に採用しない、上書きは
//     `projectName` + `environmentVariablesOverride` に限定)
//   - requirements.md 4.2 / 4.4 / 9.4 (`idempotencyToken` 必須化で
//     付け忘れによる重複起動リスクを型レベルで防止)
//   - design.md lines 788-826 (`start-build.ts` Service Interface +
//     Implementation Notes、特に Validation 行 823: "`idempotencyToken` を
//     必須プロパティにすることで、付け忘れによる重複起動リスクを **型レベルで
//     防止**")
//   - design.md line 819 (Invariants: `StartBuildCommandInput` に
//     `buildspecOverride`、`sourceVersion`、`artifactsOverride` 等を
//     **絶対にセットしない**)

import type { StartBuildParams } from './start-build.js';

// --- Negative gate 1: idempotencyToken is required (design line 823). ------
// Omitting `idempotencyToken` from a `StartBuildParams` literal must be a
// compile-time error. This is the "付け忘れによる重複起動リスクを型レベルで
// 防止" invariant: a caller cannot "forget" the idempotency token because the
// type refuses to construct without it.
function _idempotencyTokenIsRequired(): void {
  // @ts-expect-error — Property 'idempotencyToken' is missing in type
  // '{ projectName: string; environmentVariablesOverride: [] }' but required
  // in type 'StartBuildParams'.
  const _missing: StartBuildParams = {
    projectName: 'pr-review-project-dev',
    environmentVariablesOverride: [],
  };
  void _missing;
}
void _idempotencyTokenIsRequired;

// --- Negative gate 2: buildspecOverride is rejected (Req 3.2). -------------
// The fresh interface `StartBuildParams` (NOT `Pick<StartBuildCommandInput,
// ...>`) refuses excess properties. Adding `buildspecOverride` to a literal
// must fail with TS2353 (Object literal may only specify known properties).
function _rejectsBuildspecOverride(): void {
  const _bad: StartBuildParams = {
    projectName: 'pr-review-project-dev',
    environmentVariablesOverride: [],
    idempotencyToken: 'sub:notif',
    // @ts-expect-error — `buildspecOverride` is the StartBuild parameter
    // banned by Req 3.2; StartBuildParams must not surface it. Webhook-
    // payload-driven buildspec injection (任意コード実行) is structurally
    // impossible through the dispatcher seam.
    buildspecOverride: 'inline-buildspec',
  };
  void _bad;
}
void _rejectsBuildspecOverride;

// --- Negative gate 3: sourceVersion is rejected (Req 3.3). -----------------
// `sourceVersion` lets a caller redirect the build to an attacker-chosen git
// ref. Banning it here pins Req 3.3 ("payload / SSM 任意 / 任意入力を
// buildspec 決定の入力源として一切採用しない") at the dispatcher boundary.
function _rejectsSourceVersion(): void {
  const _bad: StartBuildParams = {
    projectName: 'pr-review-project-dev',
    environmentVariablesOverride: [],
    idempotencyToken: 'sub:notif',
    // @ts-expect-error — `sourceVersion` would let webhook payload steer the
    // build to an arbitrary commit; banned by Req 3.3.
    sourceVersion: 'refs/heads/attacker-controlled',
  };
  void _bad;
}
void _rejectsSourceVersion;

// --- Negative gate 4: artifactsOverride is rejected (Req 3.4). -------------
// Req 3.4 limits StartBuild overrides to `projectName` +
// `environmentVariablesOverride`. `artifactsOverride` is one of the most
// security-sensitive override fields (it can redirect build output to an
// attacker-chosen S3 bucket).
function _rejectsArtifactsOverride(): void {
  const _bad: StartBuildParams = {
    projectName: 'pr-review-project-dev',
    environmentVariablesOverride: [],
    idempotencyToken: 'sub:notif',
    // @ts-expect-error — `artifactsOverride` is banned by Req 3.4 (overrides
    // limited to projectName + environmentVariablesOverride).
    artifactsOverride: { type: 'S3', location: 'attacker-bucket' },
  };
  void _bad;
}
void _rejectsArtifactsOverride;

// --- Negative gate 5: secondarySourcesVersionOverride is rejected. ---------
// Same family as `sourceVersion`; banning the "secondary" form prevents a
// loophole where a caller sets the secondary source ref instead of the
// primary one.
function _rejectsSecondarySourcesVersionOverride(): void {
  const _bad: StartBuildParams = {
    projectName: 'pr-review-project-dev',
    environmentVariablesOverride: [],
    idempotencyToken: 'sub:notif',
    // @ts-expect-error — `secondarySourcesVersionOverride` is the multi-
    // source variant of `sourceVersion`; same Req 3.3/3.4 rationale.
    secondarySourcesVersionOverride: [{ sourceIdentifier: 'X', sourceVersion: 'Y' }],
  };
  void _bad;
}
void _rejectsSecondarySourcesVersionOverride;

// --- Negative gate 6: imageOverride is rejected. ---------------------------
// `imageOverride` lets a caller swap the container image and is therefore an
// arbitrary-code-execution vector equivalent to `buildspecOverride`.
function _rejectsImageOverride(): void {
  const _bad: StartBuildParams = {
    projectName: 'pr-review-project-dev',
    environmentVariablesOverride: [],
    idempotencyToken: 'sub:notif',
    // @ts-expect-error — `imageOverride` would let a caller swap the build
    // container image (任意コード実行 vector). Banned by Req 3.4.
    imageOverride: 'attacker/image:latest',
  };
  void _bad;
}
void _rejectsImageOverride;

// --- Negative gate 7: computeTypeOverride is rejected. ---------------------
// `computeTypeOverride` is a Req 3.4 violation (overrides not in the allowed
// set). Pinning it here gives test coverage for "additional override fields
// banned by the spirit of 3.4" beyond the literal three named in the
// task brief.
function _rejectsComputeTypeOverride(): void {
  const _bad: StartBuildParams = {
    projectName: 'pr-review-project-dev',
    environmentVariablesOverride: [],
    idempotencyToken: 'sub:notif',
    // @ts-expect-error — `computeTypeOverride` is outside the Req 3.4
    // allowed set (projectName + environmentVariablesOverride).
    computeTypeOverride: 'BUILD_GENERAL1_LARGE',
  };
  void _bad;
}
void _rejectsComputeTypeOverride;

// --- Positive control: well-formed params type-check. ----------------------
// A literal with exactly the 3 allowed fields must satisfy `StartBuildParams`.
const _wellFormed: StartBuildParams = {
  projectName: 'pr-review-project-dev',
  environmentVariablesOverride: [
    { name: 'EVENT_TYPE', value: 'git.pullrequest.updated', type: 'PLAINTEXT' },
  ],
  idempotencyToken: 'sub-abc:notif-123',
};
void _wellFormed;

// --- Positive control: environmentVariablesOverride.type is a literal. -----
// The `type: "PLAINTEXT"` field is a string literal type, NOT a generic
// `string`. This pins it: `type: "PARAMETER_STORE"` (which is a valid
// CodeBuild env var type but would point at attacker-controlled SSM values)
// must fail to satisfy the param shape.
function _rejectsParameterStoreEnvVarType(): void {
  const _bad: StartBuildParams = {
    projectName: 'pr-review-project-dev',
    environmentVariablesOverride: [
      // @ts-expect-error — `type` is the string literal `"PLAINTEXT"`, not
      // the broader CodeBuild `EnvironmentVariableType`. Forbidding
      // `"PARAMETER_STORE"` and `"SECRETS_MANAGER"` here prevents a future
      // refactor from widening the seam to attacker-controlled SSM/Secrets
      // dereferences (Req 3.3 reasoning extended to env var types).
      { name: 'X', value: 'Y', type: 'PARAMETER_STORE' },
    ],
    idempotencyToken: 'sub:notif',
  };
  void _bad;
}
void _rejectsParameterStoreEnvVarType;

// Reference suppressed-unused locals so this file remains a coherent
// compile-time spec (the values exist only for their type-checking side
// effects).
export type _StartBuildParamsTypeTestExports = [typeof _wellFormed];
