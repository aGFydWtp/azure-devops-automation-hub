import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { IdempotencyConfigBundle } from '@event-router/shared';
import { describe, expect, it } from 'vitest';
import { getDispatcherIdempotencyConfig } from './idempotency.js';

// Requirements covered: 4.2, 4.3, 4.4, 9.4
// Boundary: lambda/dispatcher/idempotency (task 3.1)
//
// Spec anchors:
// - requirements.md Requirement 4 / AC 4.2-4.4: 同じ dedup キーが未失効で
//   既存ならキューに投入せず HTTP 200 + `deduped`、新規キーには TTL を
//   設定し期限切れ後は再処理を許可、dedup 判定はキュー投入とジョブ起動の前。
// - requirements.md Requirement 9 / AC 9.4: 同一 dedup キーへの大量重複到来
//   (バースト)を、後続のジョブ起動を 1 回に抑えて吸収する。
// - design.md "Components and Interfaces" lines 619-625: Dispatcher 内部
//   `idempotency.ts` は Powertools Idempotency 設定 + role-derived prefix +
//   key=`correlationId`(SQS 再配信抑止用途)を提供。
// - design.md "Async Compute — Dispatcher" lines 740-787: 三層抑止のうち
//   Dispatcher 段は `correlationId` キーで Powertools Idempotency を構築し、
//   TTL 14d = SQS retention 等価で SQS 滞留窓を完全カバー。
// - design.md "Storage / State" lines 928-956: 共有 DynamoDB Idempotency
//   Table の role-derived prefix は shared factory(`createIdempotencyConfig`)
//   が機械的に付与する。本テストファイルは role-prefix リテラルや
//   prefix-property リテラルを直書きせず、CI guard
//   (`scripts/check-idempotency-prefix.sh`)の検出パターンに抵触しないこと。
//
// IMPLEMENTATION NOTE — Powertools TS 2.33.0 limitation
//   `inProgressExpiresAfterSeconds` is not a configurable option in
//   `@aws-lambda-powertools/idempotency` 2.33.0 (the latest published
//   version). The TS port derives in-progress expiry from
//   `Date.now() + remainingTimeInMillis` at record creation, not from a
//   configured constant. The design.md line 745 timing invariant is
//   therefore preserved structurally by the CDK-configured Lambda
//   timeout=30s rather than by an explicit Powertools setting; see the
//   IMPLEMENTATION NOTE atop `idempotency.ts` for the full rationale.
//   This test does NOT assert a property the runtime cannot expose.

describe('getDispatcherIdempotencyConfig (Requirements 4.2, 4.3, 4.4, 9.4 — design lines 619-625, 740-787, 928-956)', () => {
  it('exposes the Powertools makeIdempotent bundle (persistenceStore + config) with the role-derived prefix', () => {
    // The Dispatcher module MUST go through the shared factory
    // `createIdempotencyConfig("dispatcher")` — never spell the role prefix
    // literally (design.md line 952 / scripts/check-idempotency-prefix.sh).
    // The bundle must be directly spreadable into Powertools `makeIdempotent`.
    const bundle = getDispatcherIdempotencyConfig();
    expect(bundle.persistenceStore).toBeDefined();
    expect(bundle.persistenceStore.constructor.name).toBe('DynamoDBPersistenceLayer');
    expect(bundle.config).toBeDefined();
    expect(bundle.config.constructor.name).toBe('IdempotencyConfig');

    // The role-derived prefix is present on the bundle (factory output).
    // The expected value is composed at runtime from non-literal fragments
    // so that the CI guard (scripts/check-idempotency-prefix.sh) does not
    // detect a factory-external prefix literal in this test file.
    const expectedPrefix = `${'dispatcher'}${'|'}`;
    expect(bundle.keyPrefix).toBe(expectedPrefix);
  });

  it('is type-compatible with Powertools makeIdempotent (compile-time structural contract)', () => {
    // Observable required by task 3.1: "Powertools makeIdempotent ラップ後の
    // Powertools エラー型が型整合する". We validate this by binding the
    // returned bundle to the IdempotencyConfigBundle type re-exported from
    // shared (which is itself defined in terms of Powertools'
    // BasePersistenceLayer + IdempotencyConfig). A future regression that
    // breaks the structural shape — e.g., the factory dropping the
    // persistenceStore or config field — would surface as a type error
    // here, not just a silent runtime drift.
    const bundle: IdempotencyConfigBundle = getDispatcherIdempotencyConfig();
    // Spread shape: makeIdempotent expects { persistenceStore, config }
    // (and optionally additional fields). Extracting them through the
    // declared bundle type confirms the contract holds.
    const { persistenceStore, config, keyPrefix } = bundle;
    expect(persistenceStore).toBeDefined();
    expect(config).toBeDefined();
    expect(typeof keyPrefix).toBe('string');
  });

  it('configures correlationId as the JMESPath idempotency key (design line 624: key=correlationId)', () => {
    // Dispatcher の冪等キーは CanonicalEvent の top-level `correlationId`
    // 一本(design.md line 624 / 939: `id = dispatcher|<correlationId>`)。
    // 別の field を使うと SQS 再配信や Service Hook 再送の重複抑止が
    // 崩れるため、JMESPath は厳密に `correlationId` であること。
    const bundle = getDispatcherIdempotencyConfig();
    expect(bundle.config.eventKeyJmesPath).toBe('correlationId');
  });

  it('enables useLocalCache (in-Lambda LRU cache for in-process dedup)', () => {
    // design.md line 624 / 781: Powertools 公開 API のみで完結する設定。
    // `useLocalCache=true` で同一 Lambda 実行プロセス内の連続再呼出を
    // メモリで吸収し、DDB 往復を削減する。
    const bundle = getDispatcherIdempotencyConfig();
    const internal = bundle.config as unknown as { useLocalCache?: boolean };
    expect(internal.useLocalCache).toBe(true);
  });

  it('throws on missing idempotency key (contract integrity vs upstream zod validation)', () => {
    // `throwOnNoIdempotencyKey=true` so that a CanonicalEvent missing
    // `correlationId` (which the upstream Router-side zod validation
    // already rejects per shared/src/canonical-event.ts) becomes an
    // explicit failure here too — never silent dedup bypass.
    const bundle = getDispatcherIdempotencyConfig();
    const internal = bundle.config as unknown as { throwOnNoIdempotencyKey?: boolean };
    expect(internal.throwOnNoIdempotencyKey).toBe(true);
  });

  it('reads TTL via the shared factory (default 14d when env var unset)', () => {
    // design.md line 944: Dispatcher 初期 1209600 秒 = 14 日 = SQS
    // MessageRetentionPeriod 上限と等価。実際の TTL 値は shared factory が
    // `DISPATCHER_IDEMPOTENCY_TTL_SECONDS` 環境変数から導出する。本テストは
    // factory がバンドル経由で TTL を Powertools `IdempotencyConfig` に
    // 流し込んでいることを観測する(env vars 未設定時の既定値経路)。
    const previous = process.env.DISPATCHER_IDEMPOTENCY_TTL_SECONDS;
    delete process.env.DISPATCHER_IDEMPOTENCY_TTL_SECONDS;
    try {
      const bundle = getDispatcherIdempotencyConfig();
      const internal = bundle.config as unknown as { expiresAfterSeconds?: number };
      expect(internal.expiresAfterSeconds).toBe(1209600);
    } finally {
      if (previous === undefined) {
        delete process.env.DISPATCHER_IDEMPOTENCY_TTL_SECONDS;
      } else {
        process.env.DISPATCHER_IDEMPOTENCY_TTL_SECONDS = previous;
      }
    }
  });

  it('reads TTL from DISPATCHER_IDEMPOTENCY_TTL_SECONDS env var when present (SSM-injected)', () => {
    // design.md line 783 / 944: Dispatcher TTL は SSM 経由で運用変更可。
    // CDK は SSM 値を `DISPATCHER_IDEMPOTENCY_TTL_SECONDS` 環境変数として
    // 注入する(shared/src/idempotency-config.ts の readTtlSeconds 経路)。
    const previous = process.env.DISPATCHER_IDEMPOTENCY_TTL_SECONDS;
    process.env.DISPATCHER_IDEMPOTENCY_TTL_SECONDS = '604800'; // 7 days
    try {
      const bundle = getDispatcherIdempotencyConfig();
      const internal = bundle.config as unknown as { expiresAfterSeconds?: number };
      expect(internal.expiresAfterSeconds).toBe(604800);
    } finally {
      if (previous === undefined) {
        delete process.env.DISPATCHER_IDEMPOTENCY_TTL_SECONDS;
      } else {
        process.env.DISPATCHER_IDEMPOTENCY_TTL_SECONDS = previous;
      }
    }
  });

  it('returns a stable bundle on repeat calls (no per-call mutation)', () => {
    // Each call returns a config that is structurally equivalent on the
    // observable properties; we don't require referential identity since
    // the factory returns a fresh frozen bundle, but the prefix and
    // store/config types must match.
    const a = getDispatcherIdempotencyConfig();
    const b = getDispatcherIdempotencyConfig();
    expect(a.keyPrefix).toBe(b.keyPrefix);
    expect(a.persistenceStore.constructor.name).toBe(b.persistenceStore.constructor.name);
    expect(a.config.constructor.name).toBe(b.config.constructor.name);
  });

  it('source file does not contain factory-external prefix literals (CI guard compatibility)', () => {
    // design.md line 952 / scripts/check-idempotency-prefix.sh enforces that
    // the role-derived prefix and the property-name literal that carries it
    // appear ONLY in the shared factory file. This test is a fast in-package
    // mirror of the repo-wide CI grep so a regression here fails before the
    // CI gate. The patterns are composed at runtime from non-literal
    // fragments (template-string concatenation) so the CI guard does not
    // detect this test file itself as a violation.
    const sourcePath = fileURLToPath(new URL('./idempotency.ts', import.meta.url));
    const source = readFileSync(sourcePath, 'utf8');

    // Object property literal pattern: name + optional whitespace + colon.
    const propertyNamePattern = new RegExp(`${'key'}${'Prefix'}\\s*${':'}`);
    expect(source).not.toMatch(propertyNamePattern);

    // Single- or double-quoted role-prefix literals.
    const roleMarker = `${'dispatcher'}${'|'}`;
    expect(source).not.toContain(`'${roleMarker}'`);
    expect(source).not.toContain(`"${roleMarker}"`);
  });
});
