/**
 * QueueStack のユニットテスト。
 *
 * 検証範囲:
 * - SQS Main Queue / DLQ:
 *   - 双方の `MessageRetentionPeriod = 1209600`(14d、design.md L987)
 *   - Main の `VisibilityTimeout = 60`(design.md L988)
 *   - RedrivePolicy `maxReceiveCount = 10`(design.md L989)
 *   - 双方の `DeletionPolicy=Retain` / `UpdateReplacePolicy=Retain`(Req 10.8、design.md L992)
 * - Dispatcher Lambda:
 *   - timeout=30s、Architectures=arm64、reservedConcurrentExecutions=5(design.md L990-991)
 *   - SQS Main Queue を Event Source として持ち、`reportBatchItemFailures=true`、
 *     batchSize は CDK context `dispatcher.batchSize` で制御(design.md L776)
 * - Notifier Lambda:
 *   - timeout=60s(NOTIFIER_LAMBDA_DEFAULTS、archive-first 4 ステップ予算)
 * - EventBridge Scheduler:
 *   - rate(1 minute) で Notifier を invoke(design.md L877, L902, L910)
 * - SNS Failure Topic + CloudWatch DLQ Depth Alarm:
 *   - threshold=5、evaluationPeriods=3、ComparisonOperator=GreaterThanOrEqualToThreshold
 *   - AlarmAction = SNS Topic ARN(design.md L1070-1080 観測対象 / Req 7.1, 7.3)
 * - Dispatcher IAM(最重要 Observable):
 *   - `codebuild:StartBuild` Resource は **固定 ARN 配列**(`*` 不可、Req 10.7)で
 *     `buildProjectArnsForEnv(env, region, account)` から派生(design.md L37, L762)
 *   - `sqs:SendMessage` は Main Queue ARN のみ(throttle 再 enqueue 用、design.md L758, L996)
 *   - `dynamodb:PutItem`/`GetItem`/`UpdateItem` を Idempotency Table と Attempt Log Table に
 *     付与(design.md L760-761, L974)。**`DeleteItem` は Dispatcher には付与しない**
 *     (Powertools が conditional update で管理、Router のみ DeleteItem を持つ)
 *   - `ssm:GetParameter` は env 配下の必要パスに narrow(`*` 不可)
 * - Notifier IAM(最重要 Observable):
 *   - `s3:DeleteObject` / `s3:DeleteObjectVersion` は **どの Allow ステートメントにも含まれない**
 *     (design.md L894, L1347、二重防御の構造的閉鎖)
 *   - `s3:PutObject` / `s3:PutObjectRetention` を archive bucket prefix `*` のみに付与
 *   - `kms:Encrypt` / `kms:GenerateDataKey` を archive KMS Key のみに付与
 *   - `sqs:ReceiveMessage` / `sqs:DeleteMessage` を DLQ のみに付与
 *   - `sns:Publish` を Failure Topic のみに付与
 *   - Idempotency Table への PutItem/GetItem/UpdateItem(Powertools)
 *   - Attempt Log Table は **GetItem のみ**(design.md L975 = Read-only enrich)
 * - synth purity(AWS API / 認証情報非依存)
 *
 * Spec anchors:
 * - design.md L213-217(File Structure: queue-stack.ts の責務)
 * - design.md L740-787(Dispatcher Lambda — IAM + reserved concurrency + batch contract)
 * - design.md L869-925(DLQ Notifier — IAM, Scheduler, SNS, archive)
 * - design.md L980-1000(SQS Main / DLQ — retention 14d, VT 60s, maxReceiveCount=10)
 * - design.md L1347(IAM + Bucket Policy の二重ガード:Notifier IAM に s3:DeleteObject 付与禁止)
 * - requirements.md Req 5.4, 6.1, 6.3, 6.4, 7.1, 7.2, 7.3, 7.4, 9.2, 9.3, 10.1, 10.7, 10.8
 *
 * Observable: `cdk synth` テンプレートで:
 *   - SQS の `MessageRetentionPeriod=1209600`
 *   - Dispatcher IAM の `codebuild:StartBuild` Resource が固定 ARN 配列(`*` でない)
 *   - Notifier IAM に `s3:DeleteObject`/`s3:DeleteObjectVersion` が含まれない
 */

import { App, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { AttributeType, BillingMode, Table } from 'aws-cdk-lib/aws-dynamodb';
import { Key } from 'aws-cdk-lib/aws-kms';
import { Bucket } from 'aws-cdk-lib/aws-s3';
import { describe, expect, it } from 'vitest';
import { QueueStack } from './queue-stack.js';
import { type EnvironmentSlug, getRouteRegistry } from './route-registry.js';

/**
 * Test scaffold: build a stub upstream stack that exposes the cross-stack
 * resources QueueStack needs (Idempotency Table, Attempt Log Table, S3 archive
 * bucket, KMS archive key). We pass them to QueueStack as cross-stack refs so
 * the QueueStack template under test does NOT include the dummy resources
 * (cleaner snapshot).
 *
 * `aws:cdk:bundling-stacks: []` disables NodejsFunction esbuild bundling at
 * synth time. We assert IAM/Lambda/SQS properties, not bundled JS — and forcing
 * real bundling in unit tests creates a dependency on `pnpm exec esbuild` from
 * the workspace root, which fails in pnpm workspaces (esbuild is only a direct
 * dep of `infra/cdk`). Bundling itself is exercised by the explicit
 * `cdk synth` validation step (run from `infra/cdk/` cwd).
 *
 * SoT: aws-cdk-lib/cx-api/lib/app.ts — `BUNDLING_STACKS = "aws:cdk:bundling-stacks"`
 * (default `["**"]`; `[]` disables for all stacks).
 */
function makeStack(env: EnvironmentSlug = 'dev'): QueueStack {
  const app = new App({
    context: { 'aws:cdk:bundling-stacks': [] },
  });
  const upstream = new Stack(app, `event-router-${env}-upstream`, {
    env: { account: '123456789012', region: 'us-east-1' },
  });
  const idempotencyTable = new Table(upstream, 'IdempotencyTable', {
    tableName: `event-router-${env}-idempotency`,
    partitionKey: { name: 'id', type: AttributeType.STRING },
    billingMode: BillingMode.PAY_PER_REQUEST,
  });
  const attemptLogTable = new Table(upstream, 'AttemptLogTable', {
    tableName: `event-router-${env}-attempt-log`,
    partitionKey: { name: 'correlationId', type: AttributeType.STRING },
    billingMode: BillingMode.PAY_PER_REQUEST,
  });
  const archiveKey = new Key(upstream, 'ArchiveKey', {
    alias: `alias/event-router-${env}-dlq-archive`,
  });
  const archiveBucket = new Bucket(upstream, 'ArchiveBucket', {
    bucketName: `event-router-${env}-dlq-archive`,
  });
  return new QueueStack(app, `event-router-${env}-queue`, {
    env: { account: '123456789012', region: 'us-east-1' },
    environmentSlug: env,
    idempotencyTable,
    attemptLogTable,
    archiveBucket,
    archiveKmsKey: archiveKey,
  });
}

/**
 * Helper: collect every Allow-Statement Action across every IAM Policy in the
 * synthesized template (handles both string and string-array Action shapes).
 */
function collectAllowedActions(tpl: Template): string[] {
  const policies = tpl.findResources('AWS::IAM::Policy');
  const actions: string[] = [];
  for (const policy of Object.values(policies)) {
    const props = (policy as { Properties?: { PolicyDocument?: { Statement?: unknown[] } } })
      .Properties;
    const statements = props?.PolicyDocument?.Statement ?? [];
    for (const stmtUnknown of statements) {
      const stmt = stmtUnknown as { Effect?: string; Action?: string | string[] };
      if (stmt.Effect !== 'Allow') continue;
      const action = stmt.Action;
      if (Array.isArray(action)) actions.push(...action);
      else if (typeof action === 'string') actions.push(action);
    }
  }
  return actions;
}

/**
 * Helper: find an IAM Policy Document attached to a Role by `roleLogicalIdSubstring`.
 * Returns the first matching policy's Statement array, or undefined.
 */
function findPolicyStatementsByRoleSubstring(
  tpl: Template,
  roleLogicalIdSubstring: string,
): Array<{ Effect?: string; Action?: string | string[]; Resource?: unknown; Sid?: string }> {
  const policies = tpl.findResources('AWS::IAM::Policy');
  const collected: Array<{
    Effect?: string;
    Action?: string | string[];
    Resource?: unknown;
    Sid?: string;
  }> = [];
  for (const [logicalId, policy] of Object.entries(policies)) {
    if (!logicalId.toLowerCase().includes(roleLogicalIdSubstring.toLowerCase())) continue;
    const stmts = ((policy as { Properties?: { PolicyDocument?: { Statement?: unknown[] } } })
      .Properties?.PolicyDocument?.Statement ?? []) as Array<{
      Effect?: string;
      Action?: string | string[];
      Resource?: unknown;
      Sid?: string;
    }>;
    collected.push(...stmts);
  }
  return collected;
}

// ─────────────────────────────────────────────────────────────────────────
// synth purity
// ─────────────────────────────────────────────────────────────────────────

describe('QueueStack — synth purity (design.md L1126-1130)', () => {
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

// ─────────────────────────────────────────────────────────────────────────
// SQS Main Queue + DLQ (design.md L980-1000, Req 9.3, 10.8)
// ─────────────────────────────────────────────────────────────────────────

describe('QueueStack — SQS Main Queue & DLQ (design.md L987-992, Req 9.3, 10.8)', () => {
  it('emits exactly two SQS Queues (Main + DLQ)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const queues = tpl.findResources('AWS::SQS::Queue');
    expect(Object.keys(queues)).toHaveLength(2);
  });

  it('DLQ has MessageRetentionPeriod=1209600s (14d, SQS upper bound)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties(
      'AWS::SQS::Queue',
      Match.objectLike({
        QueueName: 'event-router-dev-dlq',
        MessageRetentionPeriod: 1209600,
      }),
    );
  });

  it('Main Queue has MessageRetentionPeriod=1209600s + VisibilityTimeout=60s', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties(
      'AWS::SQS::Queue',
      Match.objectLike({
        QueueName: 'event-router-dev-main',
        MessageRetentionPeriod: 1209600,
        VisibilityTimeout: 60,
      }),
    );
  });

  it('Main Queue has RedrivePolicy with maxReceiveCount=10 pointing at DLQ', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties(
      'AWS::SQS::Queue',
      Match.objectLike({
        QueueName: 'event-router-dev-main',
        RedrivePolicy: Match.objectLike({
          maxReceiveCount: 10,
        }),
      }),
    );
  });

  it('Both queues have DeletionPolicy=Retain and UpdateReplacePolicy=Retain (Req 10.8)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const queues = tpl.findResources('AWS::SQS::Queue');
    expect(Object.values(queues).length).toBeGreaterThan(0);
    for (const queue of Object.values(queues)) {
      const q = queue as Record<string, unknown>;
      expect(q.DeletionPolicy).toBe('Retain');
      expect(q.UpdateReplacePolicy).toBe('Retain');
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Dispatcher Lambda (design.md L740-787, Req 6.1, 6.3, 9.2, 9.3)
// ─────────────────────────────────────────────────────────────────────────

describe('QueueStack — Dispatcher Lambda (design.md L740-787, Req 6.1, 9.2)', () => {
  it('Dispatcher Lambda has timeout=30s, arm64, memorySize=512, reservedConcurrentExecutions=5', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties(
      'AWS::Lambda::Function',
      Match.objectLike({
        Runtime: 'nodejs24.x',
        Architectures: ['arm64'],
        MemorySize: 512,
        Timeout: 30,
        ReservedConcurrentExecutions: 5,
      }),
    );
  });

  it('Dispatcher Lambda is wired to the Main Queue via EventSourceMapping with reportBatchItemFailures=ReportBatchItemFailures', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    // CDK encodes reportBatchItemFailures as FunctionResponseTypes: ['ReportBatchItemFailures']
    tpl.hasResourceProperties(
      'AWS::Lambda::EventSourceMapping',
      Match.objectLike({
        FunctionResponseTypes: ['ReportBatchItemFailures'],
      }),
    );
  });

  it('Dispatcher Lambda EventSourceMapping uses BatchSize from CDK context (dispatcher.batchSize=5 default in cdk.json)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    // Default BatchSize from cdk.json is 5; override mechanism is exercised in real cdk synth.
    tpl.hasResourceProperties(
      'AWS::Lambda::EventSourceMapping',
      Match.objectLike({
        BatchSize: 5,
      }),
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────
// DLQ Notifier Lambda + EventBridge Scheduler
// ─────────────────────────────────────────────────────────────────────────

describe('QueueStack — DLQ Notifier Lambda & Scheduler (design.md L869-925, Req 7.1)', () => {
  it('Notifier Lambda has timeout=60s', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    // The Dispatcher has Timeout=30, the Notifier has Timeout=60.
    // Find every Lambda Function resource in the template, look for one with Timeout=60.
    const fns = tpl.findResources('AWS::Lambda::Function');
    const timeouts: number[] = [];
    for (const fn of Object.values(fns)) {
      const props = (fn as { Properties?: { Timeout?: number } }).Properties;
      if (typeof props?.Timeout === 'number') timeouts.push(props.Timeout);
    }
    expect(timeouts).toContain(60);
    expect(timeouts).toContain(30);
  });

  it('emits at least two Lambda Functions (Dispatcher + Notifier; RouteValidator adds Validator + Provider framework Lambdas)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const fns = tpl.findResources('AWS::Lambda::Function');
    // Dispatcher + Notifier are the 2 application Lambdas. RouteValidator's
    // Provider-pattern adds the validator Lambda + a CDK-managed framework
    // Lambda, so the total is 4 in this stack.
    expect(Object.keys(fns).length).toBeGreaterThanOrEqual(2);
    // Find Lambdas with timeouts matching Dispatcher (30s) and Notifier (60s) —
    // both must exist.
    const timeouts: number[] = [];
    for (const fn of Object.values(fns)) {
      const props = (fn as { Properties?: { Timeout?: number } }).Properties;
      if (typeof props?.Timeout === 'number') timeouts.push(props.Timeout);
    }
    expect(timeouts).toContain(30);
    expect(timeouts).toContain(60);
  });

  it('emits an EventBridge Scheduler Schedule with rate(1 minute)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties(
      'AWS::Scheduler::Schedule',
      Match.objectLike({
        ScheduleExpression: 'rate(1 minute)',
      }),
    );
  });

  it('EventBridge Scheduler targets the Notifier Lambda Arn', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    // Target.Arn on the Schedule resource is the Notifier Lambda function ARN.
    const schedules = tpl.findResources('AWS::Scheduler::Schedule');
    const entries = Object.values(schedules);
    expect(entries.length).toBeGreaterThan(0);
    for (const sched of entries) {
      const target = (sched as { Properties?: { Target?: { Arn?: unknown; RoleArn?: unknown } } })
        .Properties?.Target;
      expect(target).toBeDefined();
      // Target.Arn is a CFN Ref/GetAtt to a Lambda function — must be an object.
      expect(typeof target?.Arn === 'object' || typeof target?.Arn === 'string').toBe(true);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────
// SNS Failure Topic + CloudWatch DLQ Depth Alarm
// ─────────────────────────────────────────────────────────────────────────

describe('QueueStack — SNS Failure Topic & DLQ Depth Alarm (Req 7.1, 7.3)', () => {
  it('emits exactly one SNS Topic (Failure Topic)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const topics = tpl.findResources('AWS::SNS::Topic');
    expect(Object.keys(topics)).toHaveLength(1);
    tpl.hasResourceProperties(
      'AWS::SNS::Topic',
      Match.objectLike({
        TopicName: 'event-router-dev-failure',
      }),
    );
  });

  it('emits a CloudWatch Alarm on DLQ ApproximateNumberOfMessagesVisible: threshold=5, evaluationPeriods=3', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties(
      'AWS::CloudWatch::Alarm',
      Match.objectLike({
        MetricName: 'ApproximateNumberOfMessagesVisible',
        Namespace: 'AWS/SQS',
        Threshold: 5,
        EvaluationPeriods: 3,
        ComparisonOperator: 'GreaterThanOrEqualToThreshold',
      }),
    );
  });

  it('CloudWatch Alarm has AlarmActions wired to the SNS Failure Topic', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const alarms = tpl.findResources('AWS::CloudWatch::Alarm');
    expect(Object.values(alarms).length).toBeGreaterThan(0);
    let foundAction = false;
    for (const alarm of Object.values(alarms)) {
      const props = (alarm as { Properties?: { AlarmActions?: unknown[] } }).Properties;
      if (Array.isArray(props?.AlarmActions) && props.AlarmActions.length > 0) {
        foundAction = true;
      }
    }
    expect(foundAction).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Runtime SSM Parameters (design.md L37, L1011-L1018)
// ─────────────────────────────────────────────────────────────────────────

describe('QueueStack — runtime SSM parameters (Route Registry / queue / topic projections)', () => {
  it('writes Main Queue URL, DLQ URL, and Failure Topic ARN parameters', () => {
    const tpl = Template.fromStack(makeStack('dev'));

    tpl.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/event-router/dev/sqs/main-queue-url',
      Type: 'String',
    });
    tpl.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/event-router/dev/sqs/dlq-url',
      Type: 'String',
    });
    tpl.hasResourceProperties('AWS::SSM::Parameter', {
      Name: '/event-router/dev/notifications/failure-topic-arn',
      Type: 'String',
    });
  });

  it('projects every Route Registry entry to routing/{logicalRouteId}/project-name SSM parameters', () => {
    const env: EnvironmentSlug = 'dev';
    const tpl = Template.fromStack(makeStack(env));

    for (const entry of getRouteRegistry(env)) {
      tpl.hasResourceProperties('AWS::SSM::Parameter', {
        Name: `/event-router/${env}/routing/${entry.logicalRouteId}/project-name`,
        Type: 'String',
        Value: entry.projectName,
      });
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Dispatcher IAM (least-privilege Observable)
// ─────────────────────────────────────────────────────────────────────────

describe('QueueStack — Dispatcher IAM least privilege (Req 10.7, design.md L37, L740-787)', () => {
  // [PHASE 7.7 TEMP] dev は registry 空運用のため、staging で固定 ARN 配列の
  // 観測を行う(staging は引き続き pr-review エントリ 1 件)。dev は Statement
  // 自体が生成されないことを別途 assert する。復帰時は dev に戻す。
  // 関連: docs/e2e-dev-checklist.md シナリオ Z。
  it('Dispatcher IAM `codebuild:StartBuild` Resource is a fixed ARN list (NOT wildcard *) derived from buildProjectArnsForEnv', () => {
    const tpl = Template.fromStack(makeStack('staging'));
    const policies = tpl.findResources('AWS::IAM::Policy');
    let foundFixedArnStmt = false;
    for (const policy of Object.values(policies)) {
      const stmts = ((policy as { Properties?: { PolicyDocument?: { Statement?: unknown[] } } })
        .Properties?.PolicyDocument?.Statement ?? []) as Array<{
        Effect?: string;
        Action?: string | string[];
        Resource?: unknown;
      }>;
      for (const stmt of stmts) {
        if (stmt.Effect !== 'Allow') continue;
        const actions = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
        if (!actions.includes('codebuild:StartBuild')) continue;
        // Resource MUST NOT be a literal '*'.
        expect(stmt.Resource).not.toBe('*');
        // CDK emits a string when there is 1 resource and an array when >= 2.
        // Either shape is acceptable; what matters is the **value(s)** match the
        // ARN(s) derived from buildProjectArnsForEnv (literal, non-wildcard).
        const arnRegex =
          /^arn:aws:codebuild:us-east-1:123456789012:project\/pr-review-runner-staging$/;
        if (typeof stmt.Resource === 'string') {
          expect(stmt.Resource).toMatch(arnRegex);
        } else {
          expect(Array.isArray(stmt.Resource)).toBe(true);
          const res = stmt.Resource as unknown[];
          expect(res.length).toBeGreaterThanOrEqual(1);
          for (const arn of res) {
            expect(arn).toMatch(arnRegex);
          }
        }
        foundFixedArnStmt = true;
      }
    }
    expect(foundFixedArnStmt).toBe(true);
  });

  // [PHASE 7.7 TEMP] dev で registry が空のとき、codebuild:StartBuild Statement
  // 自体が生成されないことを構造的に保証する(空配列 Resource を持つ Statement
  // は CFN MalformedPolicyDocument を引き起こすため、queue-stack.ts の if ガード
  // で Statement 自体を skip している)。復帰時はこの test を削除して
  // staging-based test を dev に戻すこと。
  it('Dispatcher IAM omits codebuild:StartBuild Statement entirely when route-registry is empty for the env (PHASE 7.7 TEMP)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const policies = tpl.findResources('AWS::IAM::Policy');
    let foundStartBuildStmt = false;
    for (const policy of Object.values(policies)) {
      const stmts = ((policy as { Properties?: { PolicyDocument?: { Statement?: unknown[] } } })
        .Properties?.PolicyDocument?.Statement ?? []) as Array<{
        Effect?: string;
        Action?: string | string[];
      }>;
      for (const stmt of stmts) {
        if (stmt.Effect !== 'Allow') continue;
        const actions = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
        if (actions.includes('codebuild:StartBuild')) {
          foundStartBuildStmt = true;
        }
      }
    }
    expect(foundStartBuildStmt).toBe(false);
  });

  it('Dispatcher IAM does NOT include dynamodb:DeleteItem (Powertools handles via conditional update; only Router has DeleteItem)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    // Look up the Dispatcher role policy specifically. Note: both Dispatcher and Notifier
    // have DDB Idempotency Table access (PutItem/GetItem/UpdateItem), so we must scope
    // by role logical id (DispatcherRole).
    const stmts = findPolicyStatementsByRoleSubstring(tpl, 'DispatcherRole');
    const dispatcherActions: string[] = [];
    for (const stmt of stmts) {
      if (stmt.Effect !== 'Allow') continue;
      const actions = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
      dispatcherActions.push(...(actions.filter((a) => typeof a === 'string') as string[]));
    }
    expect(dispatcherActions).not.toContain('dynamodb:DeleteItem');
  });

  it('Dispatcher IAM includes dynamodb:PutItem/GetItem/UpdateItem (Idempotency + Attempt Log)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const stmts = findPolicyStatementsByRoleSubstring(tpl, 'DispatcherRole');
    const dispatcherActions: string[] = [];
    for (const stmt of stmts) {
      if (stmt.Effect !== 'Allow') continue;
      const actions = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
      dispatcherActions.push(...(actions.filter((a) => typeof a === 'string') as string[]));
    }
    expect(dispatcherActions).toContain('dynamodb:PutItem');
    expect(dispatcherActions).toContain('dynamodb:GetItem');
    expect(dispatcherActions).toContain('dynamodb:UpdateItem');
  });

  it('Dispatcher IAM includes sqs:SendMessage on Main Queue (throttle re-enqueue, design.md L996)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const stmts = findPolicyStatementsByRoleSubstring(tpl, 'DispatcherRole');
    const dispatcherActions: string[] = [];
    for (const stmt of stmts) {
      if (stmt.Effect !== 'Allow') continue;
      const actions = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
      dispatcherActions.push(...(actions.filter((a) => typeof a === 'string') as string[]));
    }
    expect(dispatcherActions).toContain('sqs:SendMessage');
  });

  it('Dispatcher IAM ssm:GetParameter Resource is NOT wildcard "*"', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const stmts = findPolicyStatementsByRoleSubstring(tpl, 'DispatcherRole');
    let foundSsmStmt = false;
    for (const stmt of stmts) {
      if (stmt.Effect !== 'Allow') continue;
      const actions = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
      if (!actions.includes('ssm:GetParameter')) continue;
      foundSsmStmt = true;
      expect(stmt.Resource).not.toBe('*');
    }
    expect(foundSsmStmt).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Notifier IAM (least-privilege Observable + s3:DeleteObject ABSENCE)
// ─────────────────────────────────────────────────────────────────────────

describe('QueueStack — Notifier IAM least privilege (Req 10.7, design.md L894, L1347)', () => {
  it('Notifier IAM does NOT include s3:DeleteObject in any Allow statement (design.md L894, L1347)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const allowed = collectAllowedActions(tpl);
    expect(allowed).not.toContain('s3:DeleteObject');
    expect(allowed).not.toContain('s3:DeleteObjectVersion');
  });

  it('Notifier IAM includes s3:PutObject and s3:PutObjectRetention on archive bucket prefix only', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const stmts = findPolicyStatementsByRoleSubstring(tpl, 'NotifierRole');
    const notifierActions: string[] = [];
    for (const stmt of stmts) {
      if (stmt.Effect !== 'Allow') continue;
      const actions = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
      notifierActions.push(...(actions.filter((a) => typeof a === 'string') as string[]));
    }
    expect(notifierActions).toContain('s3:PutObject');
    expect(notifierActions).toContain('s3:PutObjectRetention');
  });

  it('Notifier IAM includes kms:Encrypt and kms:GenerateDataKey on archive KMS Key', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const stmts = findPolicyStatementsByRoleSubstring(tpl, 'NotifierRole');
    const notifierActions: string[] = [];
    for (const stmt of stmts) {
      if (stmt.Effect !== 'Allow') continue;
      const actions = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
      notifierActions.push(...(actions.filter((a) => typeof a === 'string') as string[]));
    }
    expect(notifierActions).toContain('kms:Encrypt');
    expect(notifierActions).toContain('kms:GenerateDataKey');
  });

  it('Notifier IAM includes sqs:ReceiveMessage and sqs:DeleteMessage on DLQ', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const stmts = findPolicyStatementsByRoleSubstring(tpl, 'NotifierRole');
    const notifierActions: string[] = [];
    for (const stmt of stmts) {
      if (stmt.Effect !== 'Allow') continue;
      const actions = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
      notifierActions.push(...(actions.filter((a) => typeof a === 'string') as string[]));
    }
    expect(notifierActions).toContain('sqs:ReceiveMessage');
    expect(notifierActions).toContain('sqs:DeleteMessage');
  });

  it('Notifier IAM includes sns:Publish (Failure Topic)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const stmts = findPolicyStatementsByRoleSubstring(tpl, 'NotifierRole');
    const notifierActions: string[] = [];
    for (const stmt of stmts) {
      if (stmt.Effect !== 'Allow') continue;
      const actions = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
      notifierActions.push(...(actions.filter((a) => typeof a === 'string') as string[]));
    }
    expect(notifierActions).toContain('sns:Publish');
  });

  it('Notifier IAM Attempt Log Table access is GetItem ONLY (design.md L975 read-only enrich)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const stmts = findPolicyStatementsByRoleSubstring(tpl, 'NotifierRole');
    // Find the statement explicitly scoped to the Attempt Log Table. The notifier
    // Attempt Log statement only contains GetItem; all DDB write actions
    // (PutItem/UpdateItem/DeleteItem) on the attempt log are forbidden.
    let foundAttemptLogReadOnly = false;
    for (const stmt of stmts) {
      if (stmt.Effect !== 'Allow') continue;
      if (stmt.Sid !== 'NotifierAttemptLogReadOnly') continue;
      const actions = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
      // Only GetItem is allowed.
      expect(actions).toEqual(['dynamodb:GetItem']);
      foundAttemptLogReadOnly = true;
    }
    expect(foundAttemptLogReadOnly).toBe(true);
  });

  it('Notifier IAM Idempotency Table includes PutItem/GetItem/UpdateItem (Powertools)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const stmts = findPolicyStatementsByRoleSubstring(tpl, 'NotifierRole');
    let foundIdemAccess = false;
    for (const stmt of stmts) {
      if (stmt.Effect !== 'Allow') continue;
      if (stmt.Sid !== 'NotifierIdempotencyTableAccess') continue;
      const actions = Array.isArray(stmt.Action) ? stmt.Action : [stmt.Action];
      expect(actions).toContain('dynamodb:PutItem');
      expect(actions).toContain('dynamodb:GetItem');
      expect(actions).toContain('dynamodb:UpdateItem');
      foundIdemAccess = true;
    }
    expect(foundIdemAccess).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Public field exposure
// ─────────────────────────────────────────────────────────────────────────

describe('QueueStack — public field exposure', () => {
  it('exposes mainQueue, dlq, dispatcherFunction, notifierFunction, failureTopic, dispatcherRole, notifierRole as public fields', () => {
    const stack = makeStack('dev');
    expect(stack.mainQueue).toBeDefined();
    expect(stack.dlq).toBeDefined();
    expect(stack.dispatcherFunction).toBeDefined();
    expect(stack.notifierFunction).toBeDefined();
    expect(stack.failureTopic).toBeDefined();
    expect(stack.dispatcherRole).toBeDefined();
    expect(stack.notifierRole).toBeDefined();
  });
});
