/**
 * StorageStack のユニットテスト。
 *
 * 検証範囲:
 * - DynamoDB Idempotency Table(共有、PK=`id`、TTL=`expiration`、PAY_PER_REQUEST、RETAIN)
 * - DynamoDB Dispatch Attempt Log Table(PK=`correlationId`、TTL=`expiration`、PAY_PER_REQUEST、RETAIN)
 * - 両 Table の `DeletionPolicy: Retain` + `UpdateReplacePolicy: Retain`(top-level)
 * - 8 件の SSM `String` parameter(値・パス完全一致)
 * - env 分離: dev / staging / prod の 3 環境で互いの paths が衝突しない
 * - synth purity(AWS API / 認証情報非依存)
 *
 * Spec anchors:
 * - design.md L928-980(DynamoDB Idempotency Table + Dispatch Attempt Log Table)
 * - design.md L1002-1044(SSM Parameter Store 棚卸し表)
 * - design.md L218(`storage-stack.ts` 責務)
 * - requirements.md Req 1.7, 4.3, 10.1, 10.3, 10.5, 10.8
 *
 * Observable: `cdk synth` テンプレートに 2 DynamoDB Table + 上記 SSM Parameter が
 * 含まれ、各 Table の TTL 属性が `expiration`、`DeletionPolicy: Retain` であること。
 */

import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import type { EnvironmentSlug } from './route-registry.js';
import { StorageStack } from './storage-stack.js';

function makeStack(env: EnvironmentSlug = 'dev'): StorageStack {
  const app = new App();
  return new StorageStack(app, `event-router-${env}-storage`, {
    env: { account: '123456789012', region: 'us-east-1' },
    environmentSlug: env,
  });
}

describe('StorageStack — synth purity (design.md L1130)', () => {
  it('synthesizes without AWS API access (no credentials needed)', () => {
    const orig = {
      AWS_PROFILE: process.env.AWS_PROFILE,
      AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID,
    };
    delete process.env.AWS_ACCESS_KEY_ID;
    process.env.AWS_PROFILE = 'invalid-test-profile-does-not-exist';
    try {
      expect(() => makeStack('dev')).not.toThrow();
      expect(() => Template.fromStack(makeStack('dev'))).not.toThrow();
    } finally {
      if (orig.AWS_PROFILE === undefined) delete process.env.AWS_PROFILE;
      else process.env.AWS_PROFILE = orig.AWS_PROFILE;
      if (orig.AWS_ACCESS_KEY_ID === undefined) delete process.env.AWS_ACCESS_KEY_ID;
      else process.env.AWS_ACCESS_KEY_ID = orig.AWS_ACCESS_KEY_ID;
    }
  });
});

describe('StorageStack — DynamoDB Idempotency Table (design.md L928-956, Req 4.3, 10.8)', () => {
  it('emits exactly one Idempotency Table with PK=id, TTL=expiration, PAY_PER_REQUEST', () => {
    const tpl = Template.fromStack(makeStack('dev'));

    tpl.hasResourceProperties(
      'AWS::DynamoDB::Table',
      Match.objectLike({
        TableName: 'event-router-dev-idempotency',
        KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
        AttributeDefinitions: Match.arrayWith([{ AttributeName: 'id', AttributeType: 'S' }]),
        TimeToLiveSpecification: { AttributeName: 'expiration', Enabled: true },
        BillingMode: 'PAY_PER_REQUEST',
      }),
    );
  });

  it('Idempotency Table has DeletionPolicy=Retain and UpdateReplacePolicy=Retain (Req 10.8)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const tables = tpl.findResources('AWS::DynamoDB::Table', {
      Properties: { TableName: 'event-router-dev-idempotency' },
    });
    const entries = Object.values(tables);
    expect(entries).toHaveLength(1);
    const [table] = entries;
    expect((table as Record<string, unknown>).DeletionPolicy).toBe('Retain');
    expect((table as Record<string, unknown>).UpdateReplacePolicy).toBe('Retain');
  });
});

describe('StorageStack — DynamoDB Dispatch Attempt Log Table (design.md L958-977, Req 10.8)', () => {
  it('emits exactly one Attempt Log Table with PK=correlationId, TTL=expiration, PAY_PER_REQUEST', () => {
    const tpl = Template.fromStack(makeStack('dev'));

    tpl.hasResourceProperties(
      'AWS::DynamoDB::Table',
      Match.objectLike({
        TableName: 'event-router-dev-attempt-log',
        KeySchema: [{ AttributeName: 'correlationId', KeyType: 'HASH' }],
        AttributeDefinitions: Match.arrayWith([
          { AttributeName: 'correlationId', AttributeType: 'S' },
        ]),
        TimeToLiveSpecification: { AttributeName: 'expiration', Enabled: true },
        BillingMode: 'PAY_PER_REQUEST',
      }),
    );
  });

  it('Attempt Log Table has DeletionPolicy=Retain and UpdateReplacePolicy=Retain (Req 10.8)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const tables = tpl.findResources('AWS::DynamoDB::Table', {
      Properties: { TableName: 'event-router-dev-attempt-log' },
    });
    const entries = Object.values(tables);
    expect(entries).toHaveLength(1);
    const [table] = entries;
    expect((table as Record<string, unknown>).DeletionPolicy).toBe('Retain');
    expect((table as Record<string, unknown>).UpdateReplacePolicy).toBe('Retain');
  });

  it('emits exactly 2 DynamoDB Tables in total (Idempotency + AttemptLog)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const tables = tpl.findResources('AWS::DynamoDB::Table');
    expect(Object.keys(tables)).toHaveLength(2);
  });
});

describe('StorageStack — SSM String parameters (design.md L1007-1017, Req 10.3, 10.5)', () => {
  it('creates router-ttl-seconds=21600 (design.md L1007, 6h)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/event-router/dev/idempotency/router-ttl-seconds',
      Type: 'String',
      Value: '21600',
    });
  });

  it('creates dispatcher-ttl-seconds=1209600 (design.md L1008, 14d, SQS retention 上限と等価)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/event-router/dev/idempotency/dispatcher-ttl-seconds',
      Type: 'String',
      Value: '1209600',
    });
  });

  it('creates notifier-ttl-seconds=1209600 (design.md L1009, 14d)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/event-router/dev/idempotency/notifier-ttl-seconds',
      Type: 'String',
      Value: '1209600',
    });
  });

  it('creates attempt-log-ttl-seconds=1209600 (design.md L1010, 14d)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/event-router/dev/idempotency/attempt-log-ttl-seconds',
      Type: 'String',
      Value: '1209600',
    });
  });

  it('creates max-throttle-attempts=20 (design.md L1017, MAX_THROTTLE_ATTEMPTS)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/event-router/dev/dispatcher/max-throttle-attempts',
      Type: 'String',
      Value: '20',
    });
  });

  it('creates notifier/receive-max-messages=10 (design.md L1014)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/event-router/dev/notifier/receive-max-messages',
      Type: 'String',
      Value: '10',
    });
  });

  it('creates notifier/receive-visibility-timeout-seconds=120 (design.md L1015)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/event-router/dev/notifier/receive-visibility-timeout-seconds',
      Type: 'String',
      Value: '120',
    });
  });

  it('creates dlq-archive/lock-retention-days=90 (design.md L1016)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/event-router/dev/dlq-archive/lock-retention-days',
      Type: 'String',
      Value: '90',
    });
  });

  it('creates exactly 8 SSM Parameters (no SecureString shells per design.md L1006)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const params = tpl.findResources('AWS::SSM::Parameter');
    expect(Object.keys(params)).toHaveLength(8);
  });

  it('all SSM parameters are Type=String (no SecureString — bootstrap separate per design.md L1006-1008)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const params = tpl.findResources('AWS::SSM::Parameter');
    for (const [, resource] of Object.entries(params)) {
      const props = (resource as { Properties: { Type: string } }).Properties;
      expect(props.Type).toBe('String');
    }
  });
});

describe('StorageStack — env partitioning (Requirements 10.5, 10.9)', () => {
  it('staging env produces /event-router/staging/... paths', () => {
    const tpl = Template.fromStack(makeStack('staging'));
    const params = tpl.findResources('AWS::SSM::Parameter');
    for (const [, resource] of Object.entries(params)) {
      const props = (resource as { Properties: { Name: string } }).Properties;
      expect(props.Name.startsWith('/event-router/staging/')).toBe(true);
    }
    // Table names also env-partitioned.
    tpl.hasResourceProperties(
      'AWS::DynamoDB::Table',
      Match.objectLike({ TableName: 'event-router-staging-idempotency' }),
    );
    tpl.hasResourceProperties(
      'AWS::DynamoDB::Table',
      Match.objectLike({ TableName: 'event-router-staging-attempt-log' }),
    );
  });

  it('prod env produces /event-router/prod/... paths and prod-prefixed table names', () => {
    const tpl = Template.fromStack(makeStack('prod'));
    const params = tpl.findResources('AWS::SSM::Parameter');
    for (const [, resource] of Object.entries(params)) {
      const props = (resource as { Properties: { Name: string } }).Properties;
      expect(props.Name.startsWith('/event-router/prod/')).toBe(true);
    }
    tpl.hasResourceProperties(
      'AWS::DynamoDB::Table',
      Match.objectLike({ TableName: 'event-router-prod-idempotency' }),
    );
    tpl.hasResourceProperties(
      'AWS::DynamoDB::Table',
      Match.objectLike({ TableName: 'event-router-prod-attempt-log' }),
    );
  });

  it('dev / staging / prod env paths do not cross-talk (set disjoint)', () => {
    const devParams = Object.values(
      Template.fromStack(makeStack('dev')).findResources('AWS::SSM::Parameter'),
    ).map((r) => (r as { Properties: { Name: string } }).Properties.Name);
    const stagingParams = Object.values(
      Template.fromStack(makeStack('staging')).findResources('AWS::SSM::Parameter'),
    ).map((r) => (r as { Properties: { Name: string } }).Properties.Name);
    const prodParams = Object.values(
      Template.fromStack(makeStack('prod')).findResources('AWS::SSM::Parameter'),
    ).map((r) => (r as { Properties: { Name: string } }).Properties.Name);

    // No overlap between env-specific paths.
    for (const p of devParams) expect(stagingParams).not.toContain(p);
    for (const p of devParams) expect(prodParams).not.toContain(p);
    for (const p of stagingParams) expect(prodParams).not.toContain(p);
  });
});

describe('StorageStack — public field exposure (downstream stack wiring)', () => {
  it('exposes idempotencyTable and attemptLogTable as public readonly fields', () => {
    const stack = makeStack('dev');
    expect(stack.idempotencyTable).toBeDefined();
    expect(stack.attemptLogTable).toBeDefined();
    expect(stack.idempotencyTable.tableName).toBeDefined();
    expect(stack.attemptLogTable.tableName).toBeDefined();
  });

  it('exposes all 8 SSM parameters as public readonly fields', () => {
    const stack = makeStack('dev');
    expect(stack.routerTtlParam).toBeDefined();
    expect(stack.dispatcherTtlParam).toBeDefined();
    expect(stack.notifierTtlParam).toBeDefined();
    expect(stack.attemptLogTtlParam).toBeDefined();
    expect(stack.maxThrottleAttemptsParam).toBeDefined();
    expect(stack.notifierReceiveMaxMessagesParam).toBeDefined();
    expect(stack.notifierReceiveVisibilityTimeoutSecondsParam).toBeDefined();
    expect(stack.dlqArchiveLockRetentionDaysParam).toBeDefined();
  });

  it('exposed parameter names match SsmPaths.* in synthesized template (design.md L1007-1017)', () => {
    // Note: At synth time, `StringParameter.parameterName` is a CFN token (lazy
    // resolution). To assert the resolved names, snapshot the template's
    // `Properties.Name` for each public field's underlying CFN resource and
    // collect them into a set for comparison. The test verifies both public
    // field exposure (no compile-time error on access) and the eventual
    // resolved Name shape.
    const stack = makeStack('dev');
    // Touch every public field to ensure they are accessible (compile-time
    // contract). Use the field tokens themselves as IStringParameter handles.
    const publicHandles = [
      stack.routerTtlParam,
      stack.dispatcherTtlParam,
      stack.notifierTtlParam,
      stack.attemptLogTtlParam,
      stack.maxThrottleAttemptsParam,
      stack.notifierReceiveMaxMessagesParam,
      stack.notifierReceiveVisibilityTimeoutSecondsParam,
      stack.dlqArchiveLockRetentionDaysParam,
    ];
    expect(publicHandles).toHaveLength(8);
    for (const h of publicHandles) {
      expect(h).toBeDefined();
    }

    // Resolved names live in the CFN template Properties.Name.
    const tpl = Template.fromStack(stack);
    const params = tpl.findResources('AWS::SSM::Parameter');
    const names = Object.values(params).map(
      (r) => (r as { Properties: { Name: string } }).Properties.Name,
    );
    expect(names.sort()).toEqual(
      [
        '/event-router/dev/dispatcher/max-throttle-attempts',
        '/event-router/dev/dlq-archive/lock-retention-days',
        '/event-router/dev/idempotency/attempt-log-ttl-seconds',
        '/event-router/dev/idempotency/dispatcher-ttl-seconds',
        '/event-router/dev/idempotency/notifier-ttl-seconds',
        '/event-router/dev/idempotency/router-ttl-seconds',
        '/event-router/dev/notifier/receive-max-messages',
        '/event-router/dev/notifier/receive-visibility-timeout-seconds',
      ].sort(),
    );
  });
});
