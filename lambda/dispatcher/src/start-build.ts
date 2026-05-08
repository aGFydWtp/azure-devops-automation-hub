// CodeBuild StartBuild wrapper — restricted to 3 fields by design.
//
// Requirements covered: 3.1, 3.2, 3.3, 3.4, 4.2, 4.4, 6.1, 6.2, 9.4
// Boundary: lambda/dispatcher/start-build (task 3.4)
//
// Spec anchors:
// - design.md "start-build.ts" lines 788-826: Service Interface +
//   Implementation Notes. `StartBuild` 呼び出しを `projectName` +
//   `environmentVariablesOverride` + `idempotencyToken` の **3 フィールドのみ**
//   に限定する。`StartBuildCommandInput` には `buildspecOverride` /
//   `sourceVersion` / `artifactsOverride` 等を **絶対にセットしない**
//   (Invariants line 819 — 型ガードと統合テストで二重に保証)。
//   `idempotencyToken` を必須プロパティにすることで、付け忘れによる重複
//   起動リスクを **型レベルで防止** (Validation line 823)。SDK v3 の型
//   `StartBuildCommandInput` は Optional の上書きフィールドが多いため、
//   `StartBuildParams` という独自の最小型を間に挟むことで API 拡張を構造的
//   に閉じる(Risks line 824)。
// - design.md "Async Compute — Dispatcher" lines 740-787: Dispatcher 段は
//   `idempotencyToken=correlationId` で StartBuild を発火し、Lambda crash
//   後の API レベル exactly-once を CodeBuild API 5 分窓で得る(三層抑止の
//   API 層)。buildspec / source / artifact 等の上書きパラメータを
//   **絶対に渡さない**(line 754、`idempotencyToken` のみ許容)。
// - requirements.md 3.1: 各ジョブランナーの buildspec を IaC によるプロジェクト
//   定義時にのみ確定する。
// - requirements.md 3.2: `StartBuild` 呼び出し時に `buildspecOverride` を
//   含む buildspec 上書きパラメータを一切渡さない。
// - requirements.md 3.3: payload / Service Hook 任意フィールド / SSM 任意
//   パラメータ / その他のクライアント入力を buildspec 決定の入力源として一切
//   採用しない。
// - requirements.md 3.4: 上書きパラメータを `projectName` (IaC 固定値) と
//   `environmentVariablesOverride` (env vars のみ) に限定する。
// - requirements.md 4.2 / 4.4: dedup を後続のキュー投入およびジョブ起動の
//   前に行い、StartBuild 重複発火を抑止する(三層抑止の API 層が
//   `idempotencyToken=correlationId` で 5 分窓 exactly-once を提供)。
// - requirements.md 6.1: ルーティング解決結果が指すジョブランナーを起動する。
// - requirements.md 6.2: 規定の環境変数を渡す
//   (`environmentVariablesOverride` 経由)。
// - requirements.md 9.4: 同一 dedup キーへの大量重複到来を、後続のジョブ
//   起動を 1 回に抑えて吸収する。

import {
  CodeBuildClient,
  StartBuildCommand,
  type StartBuildCommandInput,
} from '@aws-sdk/client-codebuild';

/**
 * StartBuild parameter shape — **3 fields only**, by design.
 *
 * This is a fresh interface, deliberately NOT a `Pick<StartBuildCommandInput,
 * ...>` (which would still be excess-property-permissive at the call site
 * after a cast). The point is to refuse extra properties at the type system
 * level so a future maintainer cannot reintroduce buildspec / source /
 * artifact overrides "just for one case." See the negative type-level gates
 * in `start-build.types-test.ts`.
 *
 * Field set is pinned by design.md lines 800-808:
 *  - `projectName`: IaC-fixed CodeBuild Project name (resolved by
 *    `resolve-project.ts` from SSM, originally written by CDK from the Route
 *    Registry — design.md line 1018).
 *  - `environmentVariablesOverride`: PLAINTEXT env vars only. The
 *    `type: "PLAINTEXT"` literal is intentionally narrow — `"PARAMETER_STORE"`
 *    / `"SECRETS_MANAGER"` would let a webhook payload steer to attacker-
 *    controlled SSM/Secrets values, weakening Req 3.3.
 *  - `idempotencyToken`: REQUIRED. Forgetting it is a compile-time error;
 *    this is the type-level prevention of "重複起動リスク" called out in
 *    design.md line 823. Must be the deterministic `correlationId`
 *    (= `subscriptionId:notificationId`) — same value as the Powertools
 *    Idempotency key, so the three-layer suppression converges on a single
 *    identifier.
 */
export interface StartBuildParams {
  readonly projectName: string;
  readonly environmentVariablesOverride: ReadonlyArray<{
    readonly name: string;
    readonly value: string;
    readonly type: 'PLAINTEXT';
  }>;
  /**
   * Required `correlationId` (= `subscriptionId:notificationId`) — passed
   * verbatim as the CodeBuild API `idempotencyToken` (5-minute API-level
   * exactly-once window per design.md line 782 / 480).
   */
  readonly idempotencyToken: string;
}

// --- Compile-time guards: forbidden override fields are NOT in the seam. ----
// These conditional types resolve to `never` if the forbidden field ever
// appears on `StartBuildParams`, and to `true` otherwise. The constants below
// then *consume* the type, so `tsc -b` fails loudly the moment a future
// refactor reintroduces a banned field. This is the mechanical companion to
// the runtime / negative type tests, satisfying design.md line 819's "型
// ガードと統合テストで二重に保証" mandate — the runtime layer plus this
// compile-time layer plus `start-build.types-test.ts`'s call-site negatives.
type _NoBuildspecOverride = StartBuildParams extends { buildspecOverride: unknown } ? never : true;
type _NoSourceVersion = StartBuildParams extends { sourceVersion: unknown } ? never : true;
type _NoArtifactsOverride = StartBuildParams extends { artifactsOverride: unknown } ? never : true;
type _NoSecondarySourcesVersionOverride = StartBuildParams extends {
  secondarySourcesVersionOverride: unknown;
}
  ? never
  : true;
type _NoImageOverride = StartBuildParams extends { imageOverride: unknown } ? never : true;
type _NoComputeTypeOverride = StartBuildParams extends { computeTypeOverride: unknown }
  ? never
  : true;
type _NoEnvironmentTypeOverride = StartBuildParams extends {
  environmentTypeOverride: unknown;
}
  ? never
  : true;

// `tsc` only enforces the conditional types if their values are referenced;
// declaring + assigning `true` to each is what wires the gate into the build.
// If any of these flips to `never`, the literal-`true` initializer fails to
// type-check (`Type 'true' is not assignable to type 'never'`).
const _typeGuardNoBuildspecOverride: _NoBuildspecOverride = true;
const _typeGuardNoSourceVersion: _NoSourceVersion = true;
const _typeGuardNoArtifactsOverride: _NoArtifactsOverride = true;
const _typeGuardNoSecondarySourcesVersionOverride: _NoSecondarySourcesVersionOverride = true;
const _typeGuardNoImageOverride: _NoImageOverride = true;
const _typeGuardNoComputeTypeOverride: _NoComputeTypeOverride = true;
const _typeGuardNoEnvironmentTypeOverride: _NoEnvironmentTypeOverride = true;

// Reference the constants once so `noUnusedLocals` / lint don't drop them
// under future tsconfig tightening. `void` is the canonical pattern for "I
// declared this purely for its type-checking side effects".
void _typeGuardNoBuildspecOverride;
void _typeGuardNoSourceVersion;
void _typeGuardNoArtifactsOverride;
void _typeGuardNoSecondarySourcesVersionOverride;
void _typeGuardNoImageOverride;
void _typeGuardNoComputeTypeOverride;
void _typeGuardNoEnvironmentTypeOverride;

/**
 * Public surface of the StartBuild wrapper.
 *
 * Methods are async and propagate SDK exceptions verbatim — design.md line
 * 818 makes this explicit (failures cause the SQS message to retry; the
 * throttle allowlist + re-enqueue path lives in task 3.5 / `handler.ts`,
 * NOT here).
 */
export interface BuildStarter {
  /**
   * Invoke `StartBuild` with the 3-field-only seam.
   *
   * @returns `{ buildId }` — the CodeBuild-assigned build id. Same
   *   `idempotencyToken` within 5 minutes returns the same `buildId` per
   *   design.md line 818 / 782 (CodeBuild API exactly-once window).
   * @throws when CodeBuild responds without a `build.id` (malformed SDK
   *   response — should not happen in practice, but failing loudly is
   *   safer than returning an empty string).
   * @throws SDK errors verbatim (`ThrottlingException`,
   *   `LimitExceededException`, `InvalidInputException` etc.). The
   *   dispatcher handler classifies these via the throttle allowlist
   *   (task 3.5).
   */
  start(params: StartBuildParams): Promise<{ buildId: string }>;
}

/**
 * Module-level lazy `CodeBuildClient`. Constructed on first use so cold-start
 * cost is paid only when the dispatcher actually dispatches (some Lambda
 * invocations may be drained by Powertools Idempotency / Attempt Log gates
 * before reaching this wrapper). Reused across invocations within the same
 * Lambda execution environment per design.md line 822 ("AWS SDK v3 の
 * `CodeBuildClient` を再利用 — Lambda 起動間でコネクション再利用").
 */
let _defaultClient: CodeBuildClient | undefined;

function getDefaultClient(): CodeBuildClient {
  if (_defaultClient === undefined) {
    _defaultClient = new CodeBuildClient({});
  }
  return _defaultClient;
}

/**
 * Dependency-injection options for `createBuildStarter`. The `client` field
 * is intended for tests (`aws-sdk-client-mock`'s `mockClient` returns a
 * `CodeBuildClient`-shaped fake). Production callers omit options entirely.
 */
export interface CreateBuildStarterOptions {
  readonly client?: CodeBuildClient;
}

/**
 * Construct a `BuildStarter` wired to a CodeBuild client.
 *
 * Production code calls `createBuildStarter()` with no arguments, getting
 * the lazy default client. Tests pass `{ client: mockClient(CodeBuildClient) }`
 * to inject the `aws-sdk-client-mock` interceptor.
 */
export function createBuildStarter(options: CreateBuildStarterOptions = {}): BuildStarter {
  const client = options.client ?? getDefaultClient();

  return {
    async start(params: StartBuildParams): Promise<{ buildId: string }> {
      // Build `StartBuildCommandInput` by EXPLICIT property assignment, NOT
      // `...params`. This is the runtime counterpart to the type-level
      // guard: even if a future refactor accidentally widens
      // `StartBuildParams`, the spread would leak the new field into the
      // SDK input. By naming exactly 3 fields here, we close that window.
      // (design.md line 819: "`StartBuildCommandInput` に
      // `buildspecOverride`、`sourceVersion`、`artifactsOverride` 等を
      // **絶対にセットしない**".)
      const input: StartBuildCommandInput = {
        projectName: params.projectName,
        // Defensive copy: callers may mutate their array after the call (or
        // share it across invocations). Spreading produces a fresh array so
        // the SDK input is decoupled from the caller's lifecycle. Element
        // objects are themselves treated as immutable (PLAINTEXT { name,
        // value, type } — no mutation paths in production callers), so a
        // shallow copy is sufficient.
        environmentVariablesOverride: [...params.environmentVariablesOverride],
        idempotencyToken: params.idempotencyToken,
      };

      const result = await client.send(new StartBuildCommand(input));
      const buildId = result.build?.id;
      if (buildId === undefined || buildId === '') {
        // CodeBuild's normal response always includes `build.id`; an empty
        // value indicates a malformed response (or a future SDK type
        // change). Surfacing an Error here lets the dispatcher's
        // batchItemFailures path retry the message — better than silently
        // returning a bogus buildId that the Attempt Log would record as
        // "started" without a real build.
        throw new Error(
          'CodeBuild StartBuild returned no build.id (malformed SDK response — message will retry via batchItemFailures).',
        );
      }
      return { buildId };
    },
  };
}

/**
 * Test-only hook to reset the module-scoped lazy client. Vitest's per-test
 * `mockClient(CodeBuildClient).reset()` works against the *aws-sdk-client-mock*
 * interceptor regardless of which client instance the wrapper holds, so this
 * helper is provided for symmetry with `enqueue.ts`'s `_resetClientForTesting`
 * pattern rather than as a strict necessity. It exists primarily so a future
 * test that asserts cold-client construction can force a re-init.
 */
export function _resetClientForTesting(): void {
  _defaultClient = undefined;
}
