import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { IdempotencyConfigBundle } from '@event-router/shared';
import { createIdempotencyConfig } from '@event-router/shared';
import { describe, expect, it } from 'vitest';
import { getNotifierIdempotencyConfig } from './idempotency.js';

// Requirements covered: 7.1
// Boundary: lambda/dlq-notifier/idempotency (task 4.1)
//
// Spec anchors:
// - requirements.md Requirement 7 / AC 7.1: 任意のメッセージが DLQ に送出
//   されたとき、失敗通知用の通知トピックにイベントを発火する。Notifier は
//   この発火経路を担当し、archive-first 順序の冪等性ゲートとして機能する。
// - design.md "Components and Interfaces" line 631: `dlq-notifier/idempotency.ts`
//   は Powertools Idempotency 設定 + key prefix `notifier|` + key=`sqsMessageId`
//   を提供する(MessageId 単位の DLQ メッセージ通知冪等)。
// - design.md "DLQ Notifier Lambda" lines 869-925: archive-first 順序
//   (S3→SNS→Completed→DLQ Delete)を Powertools Idempotency wrapped 関数内
//   atomic で構造的に保証。MessageId 単位 `notifier|<sqsMessageId>`、TTL 14d。
//   失敗時は Powertools throw で IN_PROGRESS 削除 → 次回 retry。
// - design.md "Storage / State" lines 928-956: 共有 DynamoDB Idempotency
//   Table、Notifier の id shape は `notifier|<sqsMessageId>`、初期 TTL
//   1209600 秒 = 14 日 = SQS `MessageRetentionPeriod` 上限と整合。
//   role-derived prefix は shared factory(`createIdempotencyConfig`)が
//   機械的に付与する。本テストファイルは role-prefix リテラルや
//   prefix-property リテラルを直書きせず、CI guard
//   (`scripts/check-idempotency-prefix.sh`)の検出パターンに抵触しないこと。

describe('getNotifierIdempotencyConfig (Requirement 7.1 — design lines 631, 869-925, 928-956)', () => {
  it('exposes the Powertools makeIdempotent bundle (persistenceStore + config) with the role-derived prefix', () => {
    // The Notifier module MUST go through the shared factory
    // `createIdempotencyConfig("notifier")` — never spell the role prefix
    // literally (design.md line 952 / scripts/check-idempotency-prefix.sh).
    // The bundle must be directly spreadable into Powertools `makeIdempotent`.
    const bundle = getNotifierIdempotencyConfig();
    expect(bundle.persistenceStore).toBeDefined();
    expect(bundle.persistenceStore.constructor.name).toBe('DynamoDBPersistenceLayer');
    expect(bundle.config).toBeDefined();
    expect(bundle.config.constructor.name).toBe('IdempotencyConfig');

    // The role-derived prefix is present on the bundle (factory output).
    // The expected value is composed at runtime by invoking the shared
    // factory directly so that the CI guard
    // (scripts/check-idempotency-prefix.sh) does not detect a factory-external
    // prefix literal in this test file. This verifies the Notifier wrapper
    // and the factory return identical prefix values for the same role.
    const factoryBundle = createIdempotencyConfig('notifier');
    expect(bundle.keyPrefix).toBe(factoryBundle.keyPrefix);
  });

  it('is type-compatible with Powertools makeIdempotent (compile-time structural contract)', () => {
    // Observable required by task 4.1: "Powertools wrap 後に keyPrefix 直書きが
    // 含まれず...". We validate the type-level contract by binding the returned
    // bundle to the IdempotencyConfigBundle type re-exported from shared
    // (which is itself defined in terms of Powertools'
    // BasePersistenceLayer + IdempotencyConfig). A future regression that
    // breaks the structural shape — e.g., the factory dropping the
    // persistenceStore or config field — would surface as a type error
    // here, not just a silent runtime drift.
    const bundle: IdempotencyConfigBundle = getNotifierIdempotencyConfig();
    // Spread shape: makeIdempotent expects { persistenceStore, config }
    // (and optionally additional fields). Extracting them through the
    // declared bundle type confirms the contract holds.
    const { persistenceStore, config, keyPrefix } = bundle;
    expect(persistenceStore).toBeDefined();
    expect(config).toBeDefined();
    expect(typeof keyPrefix).toBe('string');
  });

  it('configures sqsMessageId as the JMESPath idempotency key (design line 631 / 940: key=sqsMessageId)', () => {
    // Notifier の冪等キーは DLQ メッセージの `sqsMessageId`(design.md
    // line 631 / 940: `id = notifier|<sqsMessageId>`)。MessageId 単位で
    // 多重 archive / 多重 SNS Publish を抑止するための唯一の dedup キー。
    // 別の field を使うと archive-first 順序の atomic 保証が崩れる。
    const bundle = getNotifierIdempotencyConfig();
    expect(bundle.config.eventKeyJmesPath).toBe('sqsMessageId');
  });

  it('enables useLocalCache (in-Lambda LRU cache for in-process dedup)', () => {
    // Powertools 公開 API のみで完結する設定。`useLocalCache=true` で同一
    // Lambda 実行プロセス内の連続再呼出(同一 batch 内の重複 receive)を
    // メモリで吸収し、DDB 往復を削減する。
    const bundle = getNotifierIdempotencyConfig();
    const internal = bundle.config as unknown as { useLocalCache?: boolean };
    expect(internal.useLocalCache).toBe(true);
  });

  it('throws on missing idempotency key (defensive contract integrity)', () => {
    // `throwOnNoIdempotencyKey=true` so that a DLQ payload missing
    // `sqsMessageId` (which the SQS receive path is contractually required
    // to provide) becomes an explicit failure here too — never silent
    // dedup bypass that could lead to multi-archive / multi-notify.
    const bundle = getNotifierIdempotencyConfig();
    const internal = bundle.config as unknown as { throwOnNoIdempotencyKey?: boolean };
    expect(internal.throwOnNoIdempotencyKey).toBe(true);
  });

  it('reads TTL via the shared factory (default 14d when env var unset)', () => {
    // design.md line 944: Notifier 初期 1209600 秒 = 14 日 = SQS
    // MessageRetentionPeriod 上限と整合。実際の TTL 値は shared factory が
    // `NOTIFIER_IDEMPOTENCY_TTL_SECONDS` 環境変数から導出する。本テストは
    // factory がバンドル経由で TTL を Powertools `IdempotencyConfig` に
    // 流し込んでいることを観測する(env vars 未設定時の既定値経路)。
    const previous = process.env.NOTIFIER_IDEMPOTENCY_TTL_SECONDS;
    delete process.env.NOTIFIER_IDEMPOTENCY_TTL_SECONDS;
    try {
      const bundle = getNotifierIdempotencyConfig();
      const internal = bundle.config as unknown as { expiresAfterSeconds?: number };
      expect(internal.expiresAfterSeconds).toBe(1209600);
    } finally {
      if (previous === undefined) {
        delete process.env.NOTIFIER_IDEMPOTENCY_TTL_SECONDS;
      } else {
        process.env.NOTIFIER_IDEMPOTENCY_TTL_SECONDS = previous;
      }
    }
  });

  it('reads TTL from NOTIFIER_IDEMPOTENCY_TTL_SECONDS env var when present (SSM-injected)', () => {
    // design.md line 918 / 944: Notifier TTL は SSM
    // `/event-router/{env}/idempotency/notifier-ttl-seconds` 経由で運用変更可。
    // CDK は SSM 値を `NOTIFIER_IDEMPOTENCY_TTL_SECONDS` 環境変数として
    // 注入する(shared/src/idempotency-config.ts の readTtlSeconds 経路)。
    const previous = process.env.NOTIFIER_IDEMPOTENCY_TTL_SECONDS;
    process.env.NOTIFIER_IDEMPOTENCY_TTL_SECONDS = '604800'; // 7 days
    try {
      const bundle = getNotifierIdempotencyConfig();
      const internal = bundle.config as unknown as { expiresAfterSeconds?: number };
      expect(internal.expiresAfterSeconds).toBe(604800);
    } finally {
      if (previous === undefined) {
        delete process.env.NOTIFIER_IDEMPOTENCY_TTL_SECONDS;
      } else {
        process.env.NOTIFIER_IDEMPOTENCY_TTL_SECONDS = previous;
      }
    }
  });

  it('returns a stable bundle on repeat calls (no per-call mutation)', () => {
    // Each call returns a config that is structurally equivalent on the
    // observable properties; we don't require referential identity since
    // the factory returns a fresh frozen bundle, but the prefix and
    // store/config types must match.
    const a = getNotifierIdempotencyConfig();
    const b = getNotifierIdempotencyConfig();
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
    const roleMarker = `${'notifier'}${'|'}`;
    expect(source).not.toContain(`'${roleMarker}'`);
    expect(source).not.toContain(`"${roleMarker}"`);
  });
});
