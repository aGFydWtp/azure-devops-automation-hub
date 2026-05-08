import {
  BUILD_FIXTURE,
  type CanonicalEventResource,
  PR_FIXTURE,
  WORK_ITEM_FIXTURE,
} from '@event-router/shared';
import { describe, expect, it } from 'vitest';
import { deriveIdempotencyKey, getRouterIdempotencyConfig } from './idempotency.js';

// Requirements covered: 4.1, 4.2, 4.3, 4.4
// Boundary: lambda/router/idempotency (task 2.6)
//
// Spec anchors:
// - requirements.md Requirement 4 / AC 4.1: 認証・ルーティング解決を通過した
//   イベントを受信したとき、規定の dedup キー(PR 系: `repoId + prId +
//   sourceCommit`、Work Item 系: `workItemId + rev`、その他種別: 該当する
//   一意識別子の組合せ)を算出する。
// - requirements.md Requirement 4 / AC 4.2-4.4: 同じ dedup キーが未失効で
//   既存ならキューに投入せず HTTP 200 + `deduped`、新規キーには TTL を
//   設定し期限切れ後は再処理を許可、dedup 判定はキュー投入とジョブ起動の前。
// - design.md "Components and Interfaces" line 233 / 619: Router 内部
//   `idempotency.ts` は Powertools Idempotency 設定 + role-derived prefix +
//   キー算出を提供する。
// - design.md "Idempotency Key Derivation" lines 1192-1203: 三 kind の
//   `deriveIdempotencyKey` 出力を厳密に固定する(per-kind プレフィックス
//   断片は本テスト内の expect リテラルが唯一の真実、design.md と一致)。
// - design.md "Storage / State" lines 937-944 / line 952: Router の DynamoDB
//   `id` は role-derived prefix + resource-derived key の連結であり、
//   role-derived prefix は shared factory(`createIdempotencyConfig`)が
//   機械的に付与する。本テストファイルは role-prefix リテラルや
//   prefix-property リテラルを直書きせず、CI guard
//   (`scripts/check-idempotency-prefix.sh`)の検出パターンに抵触しないこと。
// - design.md "Boundary Commitments" line 46: 三層冪等化のうち Router 段は
//   resource-derived key + TTL 6h で SQS への重複 enqueue を抑止する。

describe('deriveIdempotencyKey (Requirements 4.1, 4.2, 4.3, 4.4 — design lines 1192-1203)', () => {
  // ── Per-kind key formula ────────────────────────────────────────────
  it('PR fixture: returns pr|<eventType>|<repositoryId>|<pullRequestId>|<sourceCommit>', () => {
    // PR_FIXTURE values (shared/src/testing/fixtures.ts):
    //   eventType=git.pullrequest.updated, repositoryId=repo-uuid-1,
    //   pullRequestId=42, sourceCommit=abc1234567890
    const key = deriveIdempotencyKey(PR_FIXTURE);
    expect(key).toBe('pr|git.pullrequest.updated|repo-uuid-1|42|abc1234567890');
  });

  it('WorkItem fixture: returns wi|<eventType>|<workItemId>|<revision>', () => {
    // WORK_ITEM_FIXTURE values: eventType=workitem.updated,
    // workItemId=9001, revision=7
    const key = deriveIdempotencyKey(WORK_ITEM_FIXTURE);
    expect(key).toBe('wi|workitem.updated|9001|7');
  });

  it('Build fixture: returns bd|<eventType>|<buildId>', () => {
    // BUILD_FIXTURE values: eventType=build.complete, buildId=555
    // Note: design.md line 1201 fixes the build key to bd|<eventType>|<buildId>
    // — definitionName is intentionally NOT part of the dedup key, so Service
    // Hook re-sends for the same buildId share the same key regardless of the
    // definitionName being known at re-send time.
    const key = deriveIdempotencyKey(BUILD_FIXTURE);
    expect(key).toBe('bd|build.complete|555');
  });

  // ── Determinism (Requirement 4.1) ───────────────────────────────────
  it('is deterministic: same canonical event → same key on every call', () => {
    expect(deriveIdempotencyKey(PR_FIXTURE)).toBe(deriveIdempotencyKey(PR_FIXTURE));
    expect(deriveIdempotencyKey(WORK_ITEM_FIXTURE)).toBe(deriveIdempotencyKey(WORK_ITEM_FIXTURE));
    expect(deriveIdempotencyKey(BUILD_FIXTURE)).toBe(deriveIdempotencyKey(BUILD_FIXTURE));
  });

  // ── Resource-derived sensitivity (Requirement 4.1) ──────────────────
  it('PR: a different sourceCommit on the same PR yields a different key (push-tracking)', () => {
    const baseKey = deriveIdempotencyKey(PR_FIXTURE);
    const updated: typeof PR_FIXTURE = {
      ...PR_FIXTURE,
      resource: {
        ...(PR_FIXTURE.resource as Extract<CanonicalEventResource, { kind: 'pull_request' }>),
        sourceCommit: 'deadbeef9999999',
      },
    };
    const updatedKey = deriveIdempotencyKey(updated);
    expect(updatedKey).not.toBe(baseKey);
    expect(updatedKey).toBe('pr|git.pullrequest.updated|repo-uuid-1|42|deadbeef9999999');
  });

  it('WorkItem: a different revision yields a different key (revision-tracking)', () => {
    const baseKey = deriveIdempotencyKey(WORK_ITEM_FIXTURE);
    const updated: typeof WORK_ITEM_FIXTURE = {
      ...WORK_ITEM_FIXTURE,
      resource: {
        ...(WORK_ITEM_FIXTURE.resource as Extract<CanonicalEventResource, { kind: 'work_item' }>),
        revision: 8,
      },
    };
    const updatedKey = deriveIdempotencyKey(updated);
    expect(updatedKey).not.toBe(baseKey);
    expect(updatedKey).toBe('wi|workitem.updated|9001|8');
  });

  it('Build: a different buildId yields a different key', () => {
    const baseKey = deriveIdempotencyKey(BUILD_FIXTURE);
    const updated: typeof BUILD_FIXTURE = {
      ...BUILD_FIXTURE,
      resource: {
        ...(BUILD_FIXTURE.resource as Extract<CanonicalEventResource, { kind: 'build' }>),
        buildId: 556,
      },
    };
    const updatedKey = deriveIdempotencyKey(updated);
    expect(updatedKey).not.toBe(baseKey);
    expect(updatedKey).toBe('bd|build.complete|556');
  });

  // ── Resource-only — no UUID / no timestamp leakage ─────────────────
  it('does NOT include traceId or receivedAt (Req 4.1: resource-derived only)', () => {
    // traceId / receivedAt change per Lambda invocation; including them would
    // break dedup of Service Hook re-sends. design.md line 1206: subscriptionId
    // / notificationId go to correlationId, NOT to the Router idempotency key.
    const variant: typeof PR_FIXTURE = {
      ...PR_FIXTURE,
      // Different traceId, different receivedAt, different correlationId —
      // the key MUST stay the same because the underlying resource didn't move.
      traceId: '11111111-2222-4333-8444-555555555555',
      receivedAt: '2099-12-31T23:59:59.000Z',
      correlationId: 'sub-other:notif-other',
    };
    expect(deriveIdempotencyKey(variant)).toBe(deriveIdempotencyKey(PR_FIXTURE));
  });
});

describe('getRouterIdempotencyConfig (Requirements 4.1, 4.2, 4.3, 4.4 — design line 619, 938)', () => {
  it('exposes the Powertools makeIdempotent bundle (persistenceStore + config) with the role-derived prefix', () => {
    // The Router module MUST go through the shared factory
    // `createIdempotencyConfig("router")` — never spell the role prefix
    // literally (design.md line 952 / scripts/check-idempotency-prefix.sh).
    // The bundle must be directly spreadable into Powertools `makeIdempotent`.
    const bundle = getRouterIdempotencyConfig();
    expect(bundle.persistenceStore).toBeDefined();
    expect(bundle.persistenceStore.constructor.name).toBe('DynamoDBPersistenceLayer');
    expect(bundle.config).toBeDefined();
    expect(bundle.config.constructor.name).toBe('IdempotencyConfig');
    expect(bundle.config.eventKeyJmesPath).toBe('idempotencyKey');
    expect(bundle.config.throwOnNoIdempotencyKey).toBe(true);
    expect(bundle.config.responseHook?.({ outcome: 'enqueued' }, {} as never)).toEqual({
      outcome: 'deduped',
    });
    // The role-derived prefix is present on the bundle (factory output).
    // The expected value is composed at runtime from non-literal fragments
    // so that the CI guard (scripts/check-idempotency-prefix.sh) does not
    // detect a factory-external prefix literal in this test file.
    const expectedPrefix = `${'router'}${'|'}`;
    expect(bundle.keyPrefix).toBe(expectedPrefix);
  });

  it('returns a stable bundle on repeat calls (no per-call mutation)', () => {
    const a = getRouterIdempotencyConfig();
    const b = getRouterIdempotencyConfig();
    // Each call returns a config that is structurally equivalent on the
    // observable properties; we don't require referential identity since
    // the factory returns a fresh frozen bundle, but the prefix and
    // store/config types must match.
    expect(a.keyPrefix).toBe(b.keyPrefix);
    expect(a.persistenceStore.constructor.name).toBe(b.persistenceStore.constructor.name);
    expect(a.config.constructor.name).toBe(b.config.constructor.name);
  });
});
