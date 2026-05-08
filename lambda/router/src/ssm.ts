// SSM Parameter Store wrappers for the Router Lambda.
//
// Requirements covered: 1.7, 10.3, 10.6
// Boundary: lambda/router/ssm (task 2.5)
//
// Spec anchors:
// - design.md "Components and Interfaces" line 236: `ssm.ts` provides
//   "SSM Parameter キャッシュ取得(Powertools Parameters)" and is the single
//   point of SSM access for the Router Lambda.
// - design.md "Implementation Notes" line 712: SSM 取得遅延 → Powertools
//   Parameters の `cacheGracePeriodInSeconds` を 30 秒程度に設定
//   (initial cache TTL = 30s; tunable per call via the optional
//   `cacheTtlSeconds` argument once dispatcher resolution lands at 300s).
// - design.md line 286: 起動時 SecureString 取得失敗を fail-fast で構造化
//   エラーログ出力(`ssm.ts` で `ParameterNotFound` 例外時の専用ハンドリング).
//   The `isParameterNotFoundError` predicate exists for the handler error
//   branch (task 2.8) to convert this to HTTP 500 + `error:secret-bootstrap-missing`.
// - requirements.md 1.7: secret rotation must work via SSM update only.
//   Combined with the cache TTL, the Router picks up rotated secrets within
//   ~30 seconds without redeploy.
// - requirements.md 10.3 / 10.6: env vars + secrets are stored in SSM;
//   parameter values flow through Powertools' caching layer (no raw
//   `@aws-sdk/client-ssm` clients are constructed in this module).

import { getParameter } from '@aws-lambda-powertools/parameters/ssm';

/**
 * Default in-memory cache TTL applied to every Router-side SSM lookup.
 *
 * Rationale (design.md line 712 + 1324):
 *  - 30 seconds is the upper bound on how long a rotated SecureString may
 *    remain stale, satisfying Req 1.7 (`コード変更を伴わず SSM Parameter
 *    Store のパラメータ更新だけで適用可能`).
 *  - 30 seconds is also the lower bound on Lambda warm-invocation cache
 *    reuse — short enough for fast rotation propagation, long enough to
 *    keep p95 latency well under Req 5.2's 3-second budget under bursty
 *    `<100 events/min` traffic.
 *
 * Callers may override per-call via the `cacheTtlSeconds` option (e.g. the
 * dispatcher-side `resolve-project.ts` lookup cap = 300 seconds, design line
 * 322 / 646), but the Router-internal happy path always uses this default.
 */
export const DEFAULT_CACHE_TTL_SECONDS = 30;

/** Optional knobs accepted by `getSecureString` / `getString`. */
export interface SsmGetOptions {
  /**
   * Override the default cache TTL (in seconds). Defaults to
   * `DEFAULT_CACHE_TTL_SECONDS` (30s) per the Router-internal policy.
   */
  cacheTtlSeconds?: number;
}

/**
 * Read an SSM `SecureString` parameter (KMS-decrypted) with the
 * Router-side cache policy.
 *
 * Wraps Powertools `getParameter` with `decrypt: true`. Per Req 10.4 the
 * shared-secret Parameter is stored as `SecureString`; passing
 * `decrypt: false` would return the encrypted blob and silently break
 * authentication.
 *
 * @param path - Fully-qualified SSM parameter path (e.g.
 *   `/event-router/dev/auth/shared-secret`). Must be the SSM-canonical
 *   path; we do NOT do any environment substitution here.
 * @param options - Optional per-call overrides (cache TTL).
 * @returns The decrypted parameter value.
 * @throws when the parameter is missing (the underlying SDK throws
 *   `ParameterNotFound`) or when the value is `undefined` for any other
 *   reason. Callers should branch on `isParameterNotFoundError(err)` to
 *   detect bootstrap-not-completed (design.md line 286).
 */
export async function getSecureString(path: string, options?: SsmGetOptions): Promise<string> {
  const value = await getParameter(path, {
    decrypt: true,
    maxAge: options?.cacheTtlSeconds ?? DEFAULT_CACHE_TTL_SECONDS,
  });
  if (value === undefined) {
    // Powertools returns `undefined` only when the parameter is present
    // but has no value, which should not happen for SecureString in the
    // Router runtime. Treat it as the same fail-fast as ParameterNotFound.
    throw new Error(`SSM parameter ${path} returned no value`);
  }
  return value;
}

/**
 * Read an SSM `String` parameter (no KMS decryption) with the Router-side
 * cache policy.
 *
 * Wraps Powertools `getParameter` with `decrypt: false`. Used for
 * non-sensitive shells (queue URLs, table names, etc.) per design.md line
 * 281 ("`infra/cdk/lib/storage-stack.ts` で作成するのは **非機微の `String`
 * シェル**").
 */
export async function getString(path: string, options?: SsmGetOptions): Promise<string> {
  const value = await getParameter(path, {
    decrypt: false,
    maxAge: options?.cacheTtlSeconds ?? DEFAULT_CACHE_TTL_SECONDS,
  });
  if (value === undefined) {
    throw new Error(`SSM parameter ${path} returned no value`);
  }
  return value;
}

/**
 * Detect the AWS SDK `ParameterNotFound` error shape so the Router
 * handler (task 2.8) can branch to HTTP 500 + structured
 * `error:secret-bootstrap-missing` log (design.md line 286 + 1324).
 *
 * The AWS SDK for JS v3 surfaces SSM `ParameterNotFound` as an `Error`
 * subclass whose `name` is `"ParameterNotFound"`. Older SDK shapes also
 * use `"ParameterNotFoundException"`. We accept either and refuse to
 * structurally type-narrow non-Error inputs (a defensive habit for
 * `catch (err: unknown)` callsites).
 *
 * Note: we do NOT import the SDK error class directly here — that would
 * pull `@aws-sdk/client-ssm` into the Router runtime even when Powertools
 * resolves it lazily. Name-based detection keeps the cold-start
 * dependency surface minimal.
 */
export function isParameterNotFoundError(err: unknown): boolean {
  if (err === null || err === undefined) return false;
  if (typeof err !== 'object') return false;
  if (!('name' in err)) return false;
  const candidate = (err as { name: unknown }).name;
  return candidate === 'ParameterNotFound' || candidate === 'ParameterNotFoundException';
}
