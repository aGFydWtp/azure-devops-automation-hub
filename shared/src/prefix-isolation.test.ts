// Integration test: DynamoDB Idempotency Table — single-table prefix isolation.
//
// Requirements covered: 4.1, 4.2, 4.3, 4.4, 9.4
// Boundary: shared/idempotency-tests (task 7.4)
//
// Spec anchors:
// - design.md lines 928-956 (DynamoDB Idempotency Table — Router / Dispatcher /
//   Notifier 共有 / IAM trade-off / 多層防御)
// - design.md line 938-940 (key prefix scheme):
//     Router:     id = "<router-prefix><resource-derived-key>"
//     Dispatcher: id = "<dispatcher-prefix><correlationId>"
//     Notifier:   id = "<notifier-prefix><sqsMessageId>"
// - design.md line 947-948: IAM の `dynamodb:LeadingKeys` は本用途では不可。
//   prefix isolation の保証は (1) factory による mechanical derive と
//   (2) Powertools が組み立てる id がそのまま PK になる挙動の組合せに依存。
// - design.md line 954: 「prefix 衝突の統合テスト: 同一 DDB テーブルに
//   `router|...`、`dispatcher|...`、`notifier|...` の 3 種を投入し、互いの
//   GetItem に干渉しないことを `aws-sdk-client-mock` で検証」
//
// Observable (task 7.4):
//   1. 3 役割の `keyPrefix` は互いに distinct (factory が機械導出する)。
//   2. 同一 DDB テーブル(in-memory shared state)に各 role の prefix で
//      Put した item は、自 prefix の Get でだけ visible。他 role の prefix
//      で Get すると別レコードとして扱われ、互いに干渉しない。
//
// 注意: 本テストファイル自体は CI guard `scripts/check-idempotency-prefix.sh`
// の exclusion リストに **含まれていない**。したがって禁止パターン(直書き
// 文字列リテラルおよび object property 形式の prefix 設定)を一切書かない。
// すべての prefix は `createIdempotencyConfig(role).keyPrefix` から派生させる。

import {
  DynamoDBClient,
  GetItemCommand,
  type GetItemCommandInput,
  PutItemCommand,
  type PutItemCommandInput,
} from '@aws-sdk/client-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createIdempotencyConfig } from './idempotency-config.js';

const ddbMock = mockClient(DynamoDBClient);

// In-memory shared table backing the mock — emulates a single physical
// DynamoDB Idempotency Table that all three Lambdas write into. The map key
// is the raw `id` attribute string (PK), exactly as Powertools v2 composes it
// (`<keyPrefix><dedup-key>`). This shape mirrors the production "single
// table, prefix-namespaced" design (design.md line 928).
let sharedTable: Map<string, Record<string, unknown>>;

function attachSharedTableHandlers(): void {
  ddbMock.on(PutItemCommand).callsFake((input: PutItemCommandInput) => {
    const item = input.Item ?? {};
    const id = item.id?.S;
    if (typeof id !== 'string') {
      throw new Error('PutItem: missing id.S — test invariant violated');
    }
    sharedTable.set(id, item);
    return {};
  });

  ddbMock.on(GetItemCommand).callsFake((input: GetItemCommandInput) => {
    const id = input.Key?.id?.S;
    if (typeof id !== 'string') return {};
    const item = sharedTable.get(id);
    return item ? { Item: item } : {};
  });
}

beforeEach(() => {
  ddbMock.reset();
  sharedTable = new Map();
  attachSharedTableHandlers();
});

afterEach(() => {
  ddbMock.reset();
});

describe('DynamoDB Idempotency Table — single-table prefix isolation (Req 4.1, 4.2, 4.3, 4.4, 9.4)', () => {
  it('the 3 role keyPrefixes are mutually distinct and non-empty (factory mechanical derive)', () => {
    const router = createIdempotencyConfig('router');
    const dispatcher = createIdempotencyConfig('dispatcher');
    const notifier = createIdempotencyConfig('notifier');

    expect(router.keyPrefix.length).toBeGreaterThan(0);
    expect(dispatcher.keyPrefix.length).toBeGreaterThan(0);
    expect(notifier.keyPrefix.length).toBeGreaterThan(0);

    expect(router.keyPrefix).not.toBe(dispatcher.keyPrefix);
    expect(router.keyPrefix).not.toBe(notifier.keyPrefix);
    expect(dispatcher.keyPrefix).not.toBe(notifier.keyPrefix);
  });

  it('a role keyPrefix is not a prefix of another role keyPrefix (no accidental namespace nesting)', () => {
    // Even if all role prefixes start with the role name, none must be a
    // textual prefix of another (e.g. `router|` ⊄ `routerX|`). This rules
    // out a class of false-positive collisions where Powertools' string
    // concatenation produces ids accidentally readable from another role.
    const r = createIdempotencyConfig('router').keyPrefix;
    const d = createIdempotencyConfig('dispatcher').keyPrefix;
    const n = createIdempotencyConfig('notifier').keyPrefix;
    const all = [r, d, n];
    for (const a of all) {
      for (const b of all) {
        if (a === b) continue;
        expect(a.startsWith(b)).toBe(false);
      }
    }
  });

  it('GetItem against the shared table (raw map model) returns ONLY the requesting role`s prefix items', () => {
    // Model: each role composes id = `${role.keyPrefix}${dedupKey}` exactly
    // as Powertools v2's BasePersistenceLayer does. This test does not depend
    // on Powertools internals — it asserts the structural property that
    // distinct prefixes ⇒ distinct PKs ⇒ no cross-role read.
    const router = createIdempotencyConfig('router');
    const dispatcher = createIdempotencyConfig('dispatcher');
    const notifier = createIdempotencyConfig('notifier');

    // Per design.md lines 938-940, each role uses its own dedup-key family.
    // We deliberately pick dedup-keys that, if prefixes were dropped,
    // would still be distinct, AND a cross-role lookup with the other role's
    // prefix prepended must yield "miss".
    const routerDedup = 'pr|git.pullrequest.created|repo1|pr1|sha1';
    const dispatcherDedup = 'corr-1';
    const notifierDedup = 'sqs-msg-1';

    const routerId = `${router.keyPrefix}${routerDedup}`;
    const dispatcherId = `${dispatcher.keyPrefix}${dispatcherDedup}`;
    const notifierId = `${notifier.keyPrefix}${notifierDedup}`;

    sharedTable.set(routerId, { id: { S: routerId }, who: { S: 'router' } });
    sharedTable.set(dispatcherId, { id: { S: dispatcherId }, who: { S: 'dispatcher' } });
    sharedTable.set(notifierId, { id: { S: notifierId }, who: { S: 'notifier' } });

    expect(sharedTable.size).toBe(3);

    // Each role reads its own item.
    expect(sharedTable.get(routerId)?.who).toEqual({ S: 'router' });
    expect(sharedTable.get(dispatcherId)?.who).toEqual({ S: 'dispatcher' });
    expect(sharedTable.get(notifierId)?.who).toEqual({ S: 'notifier' });

    // Cross-role lookups MUST NOT hit. If Router tried to read a
    // dispatcher dedup key under its own prefix, the row simply does not
    // exist — that is the entire isolation guarantee in this design.
    expect(sharedTable.get(`${router.keyPrefix}${dispatcherDedup}`)).toBeUndefined();
    expect(sharedTable.get(`${router.keyPrefix}${notifierDedup}`)).toBeUndefined();
    expect(sharedTable.get(`${dispatcher.keyPrefix}${routerDedup}`)).toBeUndefined();
    expect(sharedTable.get(`${dispatcher.keyPrefix}${notifierDedup}`)).toBeUndefined();
    expect(sharedTable.get(`${notifier.keyPrefix}${routerDedup}`)).toBeUndefined();
    expect(sharedTable.get(`${notifier.keyPrefix}${dispatcherDedup}`)).toBeUndefined();
  });

  it('aws-sdk-client-mock with shared in-memory state: PutItem/GetItem honour prefix isolation across roles', async () => {
    // SDK-level sanity: drive the actual `DynamoDBClient` API through
    // `aws-sdk-client-mock` and verify that the prefix-namespaced ids the
    // factory exposes are the only ids observable to a given role.
    const client = new DynamoDBClient({ region: 'us-east-1' });
    const router = createIdempotencyConfig('router');
    const dispatcher = createIdempotencyConfig('dispatcher');
    const notifier = createIdempotencyConfig('notifier');

    const routerId = `${router.keyPrefix}router-only`;
    const dispatcherId = `${dispatcher.keyPrefix}dispatcher-only`;
    const notifierId = `${notifier.keyPrefix}notifier-only`;

    // Each role writes its row.
    await client.send(
      new PutItemCommand({
        TableName: 'event-router-idempotency',
        Item: {
          id: { S: routerId },
          status: { S: 'COMPLETED' },
          owner: { S: 'router' },
        },
      }),
    );
    await client.send(
      new PutItemCommand({
        TableName: 'event-router-idempotency',
        Item: {
          id: { S: dispatcherId },
          status: { S: 'COMPLETED' },
          owner: { S: 'dispatcher' },
        },
      }),
    );
    await client.send(
      new PutItemCommand({
        TableName: 'event-router-idempotency',
        Item: {
          id: { S: notifierId },
          status: { S: 'COMPLETED' },
          owner: { S: 'notifier' },
        },
      }),
    );

    expect(sharedTable.size).toBe(3);

    // Each role reads its own row back successfully.
    const routerRead = await client.send(
      new GetItemCommand({ TableName: 'event-router-idempotency', Key: { id: { S: routerId } } }),
    );
    expect(routerRead.Item?.owner).toEqual({ S: 'router' });

    const dispatcherRead = await client.send(
      new GetItemCommand({
        TableName: 'event-router-idempotency',
        Key: { id: { S: dispatcherId } },
      }),
    );
    expect(dispatcherRead.Item?.owner).toEqual({ S: 'dispatcher' });

    const notifierRead = await client.send(
      new GetItemCommand({
        TableName: 'event-router-idempotency',
        Key: { id: { S: notifierId } },
      }),
    );
    expect(notifierRead.Item?.owner).toEqual({ S: 'notifier' });

    // Cross-role reads with the wrong prefix must miss — even though the
    // dedup-key portion appears in another role's row, prepending a
    // different prefix produces a fresh PK and the table answers "no item".
    const wrongPrefixForRouterDedup = await client.send(
      new GetItemCommand({
        TableName: 'event-router-idempotency',
        Key: { id: { S: `${dispatcher.keyPrefix}router-only` } },
      }),
    );
    expect(wrongPrefixForRouterDedup.Item).toBeUndefined();

    const wrongPrefixForDispatcherDedup = await client.send(
      new GetItemCommand({
        TableName: 'event-router-idempotency',
        Key: { id: { S: `${notifier.keyPrefix}dispatcher-only` } },
      }),
    );
    expect(wrongPrefixForDispatcherDedup.Item).toBeUndefined();

    const wrongPrefixForNotifierDedup = await client.send(
      new GetItemCommand({
        TableName: 'event-router-idempotency',
        Key: { id: { S: `${router.keyPrefix}notifier-only` } },
      }),
    );
    expect(wrongPrefixForNotifierDedup.Item).toBeUndefined();
  });

  it('a deliberate dedup-key collision across roles still produces 3 distinct rows in the shared table', async () => {
    // Edge case: even if two unrelated roles independently generate the
    // exact same dedup-key string ("X"), the prefix-namespaced PKs make the
    // rows fully distinct. This is the structural guarantee that survives
    // even a pathological dedup-key collision (Req 4.4, 9.4).
    const client = new DynamoDBClient({ region: 'us-east-1' });
    const router = createIdempotencyConfig('router');
    const dispatcher = createIdempotencyConfig('dispatcher');
    const notifier = createIdempotencyConfig('notifier');

    const sameDedupKey = 'X';

    await client.send(
      new PutItemCommand({
        TableName: 'event-router-idempotency',
        Item: {
          id: { S: `${router.keyPrefix}${sameDedupKey}` },
          owner: { S: 'router' },
        },
      }),
    );
    await client.send(
      new PutItemCommand({
        TableName: 'event-router-idempotency',
        Item: {
          id: { S: `${dispatcher.keyPrefix}${sameDedupKey}` },
          owner: { S: 'dispatcher' },
        },
      }),
    );
    await client.send(
      new PutItemCommand({
        TableName: 'event-router-idempotency',
        Item: {
          id: { S: `${notifier.keyPrefix}${sameDedupKey}` },
          owner: { S: 'notifier' },
        },
      }),
    );

    // 3 separate rows in the single shared table (= no PK collision).
    expect(sharedTable.size).toBe(3);

    const r = await client.send(
      new GetItemCommand({
        TableName: 'event-router-idempotency',
        Key: { id: { S: `${router.keyPrefix}${sameDedupKey}` } },
      }),
    );
    const d = await client.send(
      new GetItemCommand({
        TableName: 'event-router-idempotency',
        Key: { id: { S: `${dispatcher.keyPrefix}${sameDedupKey}` } },
      }),
    );
    const n = await client.send(
      new GetItemCommand({
        TableName: 'event-router-idempotency',
        Key: { id: { S: `${notifier.keyPrefix}${sameDedupKey}` } },
      }),
    );

    expect(r.Item?.owner).toEqual({ S: 'router' });
    expect(d.Item?.owner).toEqual({ S: 'dispatcher' });
    expect(n.Item?.owner).toEqual({ S: 'notifier' });
  });
});
