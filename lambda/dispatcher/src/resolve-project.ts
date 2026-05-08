// Dispatcher-side `logicalRouteId → 実 CodeBuild Project 名` SSM 解決
// (Powertools Parameters cache=300s).
//
// Requirements covered: 2.1, 10.3, 10.5, 11.1
// Boundary: lambda/dispatcher/resolve-project (task 3.2)
//
// Spec anchors:
// - design.md "File Structure Plan" line 244: Dispatcher パッケージ内
//   `resolve-project.ts` は `logicalRouteId → 実 CodeBuild Project 名` を
//   SSM から解決する(Powertools Parameters cache=300s)。
// - design.md "Components and Interfaces" line 646: 同モジュールの責務は
//   `logicalRouteId → 実 CodeBuild Project 名` を SSM
//   `/event-router/{env}/routing/{logicalRouteId}/project-name` から解決
//   すること。SSM 値の SoT は CDK `infra/cdk/route-registry.ts`、SSM は
//   deploy 派生キャッシュ。Dispatcher は本モジュール経由でのみ projectName
//   を取得する(Req 2.1 唯一性)。
// - design.md line 322 / 372: Dispatcher の sequence 上で
//   `GetParameter routing/{logicalRouteId}/project-name (Powertools cache 300s)`
//   が明示されている。
// - design.md line 1018: SSM Path 命名規約は
//   `/event-router/{env}/routing/{logicalRouteId}/project-name` の `String`
//   型。CDK Route Registry が SoT、deploy 時に SSM へ書き出し(手動編集
//   禁止)。SSM/IAM ドリフトは構造的に排除されるため、未存在=構造的
//   ドリフトのシグナル → terminal 例外として throw して maxReceiveCount
//   越えで DLQ 経由で表面化させる(throttle allowlist には含めない)。
// - requirements.md 2.1: コード同梱ルーティング設定が唯一の経路解決源
//   (eventType → logicalRouteId はコード固定、logicalRouteId → 実
//   projectName は SSM 経由 SoT は CDK)。
// - requirements.md 10.3: 環境変数および機微値を SSM Parameter Store で
//   一元管理する。projectName は機微ではないが Req 10.3 の SSM 一元管理
//   ルールに従い SSM Parameter Store に集約する。
// - requirements.md 10.5: パラメータパスを `/event-router/{env}/...` で
//   環境ごとに分離する(dev / staging / prod は同一 IaC + 異なる env)。
// - requirements.md 11.1: 新しい eventType と worker をルーティング設定
//   の追加だけで投入できる(本モジュールは logicalRouteId を string で
//   受けるため、新 logicalRouteId を Route Registry へ追加して deploy
//   するだけで自動的に解決可能)。

import { getParameter } from '@aws-lambda-powertools/parameters/ssm';

/**
 * Cache TTL applied to every projectName lookup, in seconds.
 *
 * Pinned to 300 seconds by design.md line 646 / 322 / 1127. Rationale:
 *  - The SSM value is a CDK deploy-time derivative of the Route Registry
 *    SoT (design line 1018), so the upper bound on staleness is the
 *    deploy frequency — 300 seconds is comfortably below typical CD
 *    cadence and well above per-invocation cost.
 *  - 300 seconds matches the spec invariant; changing this value here
 *    without updating design.md / `docs/operations.md` would create a
 *    cross-component drift (the operations runbook tells operators how
 *    long after deploy a Route Registry change becomes effective).
 */
export const CACHE_TTL_SECONDS = 300;

/**
 * Brand symbol used to tag `ProjectNotResolvedError` instances. Declared
 * before the class so the class field initializer can reference it; the
 * `Symbol.for(...)` registry-keyed form keeps the brand stable across
 * duplicate module-graph instances (e.g. vitest hot reloads, transitive
 * bundler `__esModule` shims) so the predicate keeps working there.
 */
const PROJECT_NOT_RESOLVED_BRAND: unique symbol = Symbol.for(
  '@event-router/dispatcher.ProjectNotResolvedError',
);

/**
 * Symbol-tagged error class used to signal that a `logicalRouteId` could
 * not be resolved to a CodeBuild project name. Thrown for:
 *  - SDK `ParameterNotFound` (the SSM parameter does not exist) — i.e.
 *    structural drift between Route Registry / SSM / IAM. Per design line
 *    1018 the registry derives all three so this branch should be
 *    impossible in steady state; surfacing it via DLQ is intentional.
 *  - Powertools returning `undefined` (parameter exists but has no
 *    value) — same fail-fast semantics.
 *  - Empty/blank `logicalRouteId` input — defensive guard before the
 *    SSM round-trip.
 *
 * The dispatcher handler MUST NOT include this error in the throttle
 * allowlist; it is a terminal classification (design line 646).
 */
export class ProjectNotResolvedError extends Error {
  public readonly [PROJECT_NOT_RESOLVED_BRAND] = true;

  constructor(message: string) {
    super(message);
    this.name = 'ProjectNotResolvedError';
  }
}

/**
 * Type predicate the dispatcher handler can use to branch on this
 * terminal error class without importing the SDK error type. The brand
 * symbol is `Symbol.for(...)`-keyed so duplicate module instances still
 * agree on the brand.
 */
export function isProjectNotResolvedError(err: unknown): err is ProjectNotResolvedError {
  if (err === null || err === undefined) return false;
  if (typeof err !== 'object') return false;
  return (err as { [PROJECT_NOT_RESOLVED_BRAND]?: unknown })[PROJECT_NOT_RESOLVED_BRAND] === true;
}

/**
 * Detect the AWS SDK `ParameterNotFound` error shape without taking a
 * hard dependency on the SDK error class at the type level. We use
 * structural detection (`name === 'ParameterNotFound'` /
 * `'ParameterNotFoundException'`) — same approach as
 * `lambda/router/src/ssm.ts`'s `isParameterNotFoundError` — to keep the
 * cold-start surface minimal.
 *
 * Powertools `BaseProvider.get()` re-wraps the underlying SDK error as
 * `GetParameterError` with the original error attached on `.cause`
 * (Powertools 2.x behavior). We unwrap one level so callers don't have
 * to know about that boxing.
 */
function isSsmParameterNotFound(err: unknown): boolean {
  if (err === null || err === undefined) return false;
  if (typeof err !== 'object') return false;
  const candidate = (err as { name?: unknown }).name;
  if (candidate === 'ParameterNotFound' || candidate === 'ParameterNotFoundException') {
    return true;
  }
  // Powertools wraps SDK errors in GetParameterError with the original
  // error available as `.cause`.
  const cause = (err as { cause?: unknown }).cause;
  if (cause !== undefined && cause !== null && typeof cause === 'object') {
    const causeName = (cause as { name?: unknown }).name;
    return causeName === 'ParameterNotFound' || causeName === 'ParameterNotFoundException';
  }
  return false;
}

/** Read the environment slug used to build the SSM parameter path. */
function readEnv(): string {
  const raw = process.env.ENVIRONMENT;
  if (raw === undefined || raw === '') {
    throw new Error(
      'ENVIRONMENT is not set: Dispatcher Lambda requires CDK-injected ENVIRONMENT to build /event-router/{env}/... SSM paths (Req 10.5).',
    );
  }
  return raw;
}

/**
 * Build the SSM parameter path for a logical route id.
 *
 * Path shape pinned by design line 1018:
 * `/event-router/{env}/routing/{logicalRouteId}/project-name`. The
 * `logicalRouteId` is a coded identifier from the shared route table
 * (Req 2.1 — `route-table.ts` is the SoT for `eventType → logicalRouteId`).
 */
function buildPath(logicalRouteId: string): string {
  return `/event-router/${readEnv()}/routing/${logicalRouteId}/project-name`;
}

/**
 * Resolve a `logicalRouteId` to its real CodeBuild project name via SSM
 * Parameter Store, with a 300-second in-memory cache (Powertools
 * Parameters).
 *
 * @param logicalRouteId - Coded logical route id from the shared
 *   `route-table.ts` (e.g. `"pr-review"`). Must be non-empty.
 * @returns The CodeBuild project name to pass to `StartBuild`'s
 *   `projectName` field.
 * @throws {ProjectNotResolvedError} when the SSM parameter does not
 *   exist, returns no value, or when the input is empty. The dispatcher
 *   handler treats this as terminal (NOT throttle-allowlisted) so that
 *   structural drift between Route Registry / SSM / IAM surfaces via DLQ
 *   per design.md line 1018 / 1130.
 */
export async function resolveProjectName(logicalRouteId: string): Promise<string> {
  if (logicalRouteId === '') {
    throw new ProjectNotResolvedError('logicalRouteId must be a non-empty string');
  }

  const path = buildPath(logicalRouteId);

  let value: string | undefined;
  try {
    value = await getParameter(path, { maxAge: CACHE_TTL_SECONDS });
  } catch (err) {
    if (isSsmParameterNotFound(err)) {
      throw new ProjectNotResolvedError(
        `SSM parameter ${path} not found: logicalRouteId="${logicalRouteId}" is not registered in the Route Registry (design line 1018: SSM/IAM drift detection via DLQ).`,
      );
    }
    // Other SDK errors (ThrottlingException, ServiceUnavailable, ...)
    // propagate verbatim so the dispatcher's throttle allowlist (task
    // 3.5) can re-enqueue with backoff.
    throw err;
  }

  if (value === undefined) {
    throw new ProjectNotResolvedError(
      `SSM parameter ${path} returned no value: logicalRouteId="${logicalRouteId}" exists but is empty.`,
    );
  }

  return value;
}
