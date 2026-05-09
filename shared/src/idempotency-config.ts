// Powertools Idempotency configuration factory.
//
// Implements the `keyPrefix` mechanical-derivation policy required by
// requirements 4.1, 4.2, 4.3, 4.4, 9.4 and the design "Storage / State"
// section ("DynamoDB Idempotency Table — Router / Dispatcher / Notifier 共有",
// design.md lines 928-956). The three downstream Lambdas share a single
// DynamoDB Idempotency Table; isolation is enforced by a `keyPrefix`
// namespace per role:
//
//   router     -> "router|"      (TTL ~6h,   per design line 944)
//   dispatcher -> "dispatcher|"  (TTL ~14d,  per design line 944)
//   notifier   -> "notifier|"    (TTL ~14d,  per design line 944)
//
// Public surface (intentional minimum):
//   - createIdempotencyConfig(role)                    — the only factory
//   - type IdempotencyRole                              — discriminator
//   - type IdempotencyConfigBundle                      — return shape
//
// We do NOT export anything that takes a caller-controlled `keyPrefix`. This
// is enforced at three layers:
//   (1) Type-level: this module exposes no API with a `keyPrefix` parameter.
//   (2) CI: `scripts/check-idempotency-prefix.sh` greps the repo for
//       factory-external `keyPrefix:` literals or `'router|'` /
//       `'dispatcher|'` / `'notifier|'` literal strings (design line 952).
//   (3) Self-assertion at Lambda boot (downstream tasks 2.6 / 3.1 / 4.1).

import { IdempotencyConfig } from '@aws-lambda-powertools/idempotency';
import { DynamoDBPersistenceLayer } from '@aws-lambda-powertools/idempotency/dynamodb';
import type { BasePersistenceLayer } from '@aws-lambda-powertools/idempotency/persistence';

/**
 * The three roles that share the DynamoDB Idempotency Table. The role is the
 * sole input; the `keyPrefix` is mechanically derived (see ROLE_PREFIX). No
 * other code path may set `keyPrefix` directly.
 */
export type IdempotencyRole = 'router' | 'dispatcher' | 'notifier';

/**
 * Mechanical role -> keyPrefix mapping. This object is the single source of
 * truth for the `router|` / `dispatcher|` / `notifier|` literal strings in
 * the entire repository. The CI script
 * `scripts/check-idempotency-prefix.sh` excludes this file (and its test) and
 * fails the build if any other file contains these literals.
 */
const ROLE_PREFIX: Readonly<Record<IdempotencyRole, string>> = Object.freeze({
  router: 'router|',
  dispatcher: 'dispatcher|',
  notifier: 'notifier|',
});

/**
 * Per-role environment variable keys.
 *
 * Each Lambda runtime is expected to receive its table name and TTL via
 * environment variables (CDK injects them from SSM-managed values; design
 * lines 1007-1009). The factory consumes these so downstream tasks do not
 * have to re-implement env var parsing.
 */
const ROLE_ENV: Readonly<
  Record<IdempotencyRole, { tableNameEnv: string; ttlEnv: string; defaultTtlSeconds: number }>
> = Object.freeze({
  router: {
    tableNameEnv: 'ROUTER_IDEMPOTENCY_TABLE_NAME',
    ttlEnv: 'ROUTER_IDEMPOTENCY_TTL_SECONDS',
    // design line 944: Router 初期 21600 秒 = 6 時間
    defaultTtlSeconds: 21600,
  },
  dispatcher: {
    tableNameEnv: 'DISPATCHER_IDEMPOTENCY_TABLE_NAME',
    ttlEnv: 'DISPATCHER_IDEMPOTENCY_TTL_SECONDS',
    // design line 944: Dispatcher 初期 1209600 秒 = 14 日
    defaultTtlSeconds: 1209600,
  },
  notifier: {
    tableNameEnv: 'NOTIFIER_IDEMPOTENCY_TABLE_NAME',
    ttlEnv: 'NOTIFIER_IDEMPOTENCY_TTL_SECONDS',
    // design line 944: Notifier 初期 1209600 秒
    defaultTtlSeconds: 1209600,
  },
});

/**
 * Default DynamoDB Idempotency Table name used when no env var is provided.
 * Pre-deploy code paths (unit tests, type-check) must not crash on missing
 * env vars; the real value is injected at deploy time by CDK.
 */
const DEFAULT_TABLE_NAME = 'event-router-idempotency';

/**
 * The bundle returned by `createIdempotencyConfig`. Spread directly into
 * Powertools `makeIdempotent(fn, bundle)` or pass each field individually.
 *
 * NOTE: `keyPrefix` is included in the bundle so that downstream call sites
 * never have to type the literal string themselves. The factory is the
 * sole point at which a prefix becomes a literal.
 */
export interface IdempotencyConfigBundle {
  readonly persistenceStore: BasePersistenceLayer;
  readonly config: IdempotencyConfig;
  readonly keyPrefix: string;
}

type IdempotencyConfigConstructorOptions = NonNullable<
  ConstructorParameters<typeof IdempotencyConfig>[0]
>;

export type IdempotencyConfigOverrides = Omit<
  IdempotencyConfigConstructorOptions,
  'expiresAfterSeconds'
>;

function readTtlSeconds(role: IdempotencyRole): number {
  const env = ROLE_ENV[role];
  const raw = process.env[env.ttlEnv];
  if (raw === undefined || raw === '') {
    return env.defaultTtlSeconds;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return env.defaultTtlSeconds;
  }
  return parsed;
}

function readTableName(role: IdempotencyRole): string {
  const env = ROLE_ENV[role];
  const raw = process.env[env.tableNameEnv];
  if (raw === undefined || raw === '') {
    return DEFAULT_TABLE_NAME;
  }
  return raw;
}

/**
 * Build a Powertools Idempotency configuration bundle for the given role.
 *
 * This is the ONLY supported way to configure Powertools Idempotency in
 * this repo. The role mechanically determines the `keyPrefix`, blocking
 * mis-configuration at the type level (the function takes no `keyPrefix`
 * parameter and exposes none on its return type).
 *
 * @param role - The Lambda role wiring this config: `'router'`, `'dispatcher'`, or `'notifier'`.
 * @returns Bundle to be passed/spread into Powertools `makeIdempotent`.
 */
export function createIdempotencyConfig(
  role: IdempotencyRole,
  configOverrides: IdempotencyConfigOverrides = {},
): IdempotencyConfigBundle {
  const keyPrefix = ROLE_PREFIX[role];
  const expiresAfterSeconds = readTtlSeconds(role);
  const tableName = readTableName(role);

  const persistenceStore = new DynamoDBPersistenceLayer({ tableName });
  const config = new IdempotencyConfig({ ...configOverrides, expiresAfterSeconds });

  return Object.freeze({
    persistenceStore,
    config,
    keyPrefix,
  });
}
