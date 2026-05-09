/**
 * WebhookStack のユニットテスト。
 *
 * 検証範囲:
 * - API Gateway HTTP API(`event-router-{env}-webhook`、route `POST /webhooks/azure-devops`、
 *   AWS_PROXY 統合で Router Lambda へ Lambda Proxy invoke)
 * - Router Lambda(NodejsFunction、ARM_64、Node.js 24、memory/timeout = `ROUTER_LAMBDA_DEFAULTS`)
 * - KMS CMK(alias `alias/event-router-{env}`、key rotation 有効、`RemovalPolicy.RETAIN`)
 * - Router 実行 IAM Role への最小権限ポリシー:
 *   - `ssm:GetParameter` は **3 つの厳密な ARN のみ**(`*` 不可、Req 10.7)
 *   - `kms:Decrypt` は `routerKmsKey` のみ(他鍵不可)
 *   - DynamoDB Idempotency Table への `PutItem`/`GetItem`/`UpdateItem`/**`DeleteItem`**
 *     (DeleteItem は SQS enqueue 永続失敗時の IN_PROGRESS 削除に必要、design.md L711、L953)
 *   - SQS Main Queue への `SendMessage` のみ(`SendMessageBatch` 等は付与しない)
 *   - **`ssm:PutParameter` は付与しない**(Router は読むだけ、Req 10.7 / 10.4)
 * - synth purity(AWS API / 認証情報非依存)
 *
 * Spec anchors:
 * - design.md L213-217(File Structure: webhook-stack.ts の責務)
 * - design.md L657-728(Router Lambda — API contract、IAM)
 * - design.md L711(SQS enqueue 永続失敗時に Powertools が IN_PROGRESS を削除する経路)
 * - design.md L928-956(Idempotency Table:Router は PutItem/GetItem/UpdateItem/DeleteItem)
 * - requirements.md Req 1.1(共有シークレット認証)
 * - requirements.md Req 1.5(HTTPS only — API GW HTTP API はデフォルトで HTTPS のみ)
 * - requirements.md Req 1.7(共有シークレット値変更を SSM 更新だけで適用)
 * - requirements.md Req 5.1(dedup 通過後の SQS 投入で 200 応答)
 * - requirements.md Req 10.1(IaC 単一経路)
 * - requirements.md Req 10.4(機微値は `SecureString`、平文 `String` で保存しない
 *   — 本 Stack では `fromSecureStringParameterAttributes` で path 参照のみ。
 *   `String` 化された SecureString を新規作成しない)
 * - requirements.md Req 10.7(Lambda 関数に最小権限の SSM 読み取りのみ)
 *
 * Observable: `cdk synth` テンプレートに API GW HTTP API + Router Lambda + KMS Key が
 * 含まれ、Router IAM Policy の Allow 文に `ssm:PutParameter` が **存在しない** /
 * `dynamodb:DeleteItem` が **存在する** こと。
 */

import { App, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { AttributeType, BillingMode, Table } from 'aws-cdk-lib/aws-dynamodb';
import { Queue } from 'aws-cdk-lib/aws-sqs';
import { describe, expect, it } from 'vitest';
import type { EnvironmentSlug } from './route-registry.js';
import { WebhookStack } from './webhook-stack.js';

/**
 * Test scaffold: build a stub stack that exposes a Table and a Queue, then
 * pass them as cross-stack refs into WebhookStack. We intentionally use a
 * separate Stack so the WebhookStack template under test does NOT include
 * the dummy table/queue (cleaner snapshot).
 *
 * `aws:cdk:bundling-stacks: []` disables NodejsFunction esbuild bundling at
 * synth time. The webhook-stack snapshot tests assert IAM/Lambda/API GW
 * properties, not the actual bundled JS — and forcing real bundling in unit
 * tests creates a hard dependency on `pnpm exec esbuild` succeeding from the
 * workspace root (which fails in pnpm workspaces because esbuild is only a
 * direct dep of `infra/cdk`). Bundling itself is exercised by the explicit
 * `cdk synth` validation step (run from `infra/cdk/` cwd) in the task plan.
 *
 * SoT: aws-cdk-lib/cx-api/lib/app.ts — `BUNDLING_STACKS = "aws:cdk:bundling-stacks"`
 * (default `["**"]`; `[]` disables for all stacks).
 */
function makeStack(env: EnvironmentSlug = 'dev'): WebhookStack {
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
  const mainQueue = new Queue(upstream, 'MainQueue', {
    queueName: `event-router-${env}-main`,
  });
  return new WebhookStack(app, `event-router-${env}-webhook`, {
    env: { account: '123456789012', region: 'us-east-1' },
    environmentSlug: env,
    idempotencyTable,
    mainQueue,
  });
}

// ─────────────────────────────────────────────────────────────────────────
// synth purity
// ─────────────────────────────────────────────────────────────────────────

describe('WebhookStack — synth purity (design.md L1126-1130)', () => {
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
// API Gateway HTTP API + Route + Integration
// ─────────────────────────────────────────────────────────────────────────

describe('WebhookStack — API Gateway HTTP API (Req 1.1, 1.5, 5.1, design.md L685-687)', () => {
  it('emits exactly one HTTP API named event-router-{env}-webhook', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const apis = tpl.findResources('AWS::ApiGatewayV2::Api');
    expect(Object.keys(apis)).toHaveLength(1);
    tpl.hasResourceProperties('AWS::ApiGatewayV2::Api', {
      Name: 'event-router-dev-webhook',
      ProtocolType: 'HTTP',
    });
  });

  it('exposes route POST /webhooks/azure-devops', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties('AWS::ApiGatewayV2::Route', {
      RouteKey: 'POST /webhooks/azure-devops',
    });
  });

  it('integrates the route via AWS_PROXY (Lambda Proxy)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties('AWS::ApiGatewayV2::Integration', {
      IntegrationType: 'AWS_PROXY',
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Router Lambda — runtime / arch / memory / timeout
// ─────────────────────────────────────────────────────────────────────────

describe('WebhookStack — Router Lambda (design.md L657-712, runtime.ts ROUTER_LAMBDA_DEFAULTS)', () => {
  it('emits exactly one Lambda function (Router)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const fns = tpl.findResources('AWS::Lambda::Function');
    expect(Object.keys(fns)).toHaveLength(1);
  });

  it('Router Lambda runs on Node.js 24 (NODE_RUNTIME from runtime.ts)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties(
      'AWS::Lambda::Function',
      Match.objectLike({
        Runtime: 'nodejs24.x',
      }),
    );
  });

  it('Router Lambda runs on arm64 (Graviton2, runtime.ts LAMBDA_DEFAULT_ARCHITECTURE)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties(
      'AWS::Lambda::Function',
      Match.objectLike({
        Architectures: ['arm64'],
      }),
    );
  });

  it('Router Lambda has memorySize=512 and timeout=15s (ROUTER_LAMBDA_DEFAULTS)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties(
      'AWS::Lambda::Function',
      Match.objectLike({
        MemorySize: 512,
        Timeout: 15,
      }),
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────
// KMS CMK
// ─────────────────────────────────────────────────────────────────────────

describe('WebhookStack — KMS CMK (Req 10.4, alias/event-router-{env})', () => {
  it('emits exactly one KMS Key with rotation enabled', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const keys = tpl.findResources('AWS::KMS::Key');
    expect(Object.keys(keys)).toHaveLength(1);
    tpl.hasResourceProperties('AWS::KMS::Key', Match.objectLike({ EnableKeyRotation: true }));
  });

  it('KMS Key has DeletionPolicy=Retain and UpdateReplacePolicy=Retain (Req 10.8)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const keys = tpl.findResources('AWS::KMS::Key');
    const entries = Object.values(keys);
    expect(entries).toHaveLength(1);
    const [key] = entries;
    expect((key as Record<string, unknown>).DeletionPolicy).toBe('Retain');
    expect((key as Record<string, unknown>).UpdateReplacePolicy).toBe('Retain');
  });

  it('emits KMS Alias alias/event-router-dev', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties('AWS::KMS::Alias', {
      AliasName: 'alias/event-router-dev',
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Router IAM — least-privilege observable assertions
// ─────────────────────────────────────────────────────────────────────────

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

describe('WebhookStack — Router IAM least privilege (Req 10.7, design.md L711, L953)', () => {
  it('Router IAM policy includes dynamodb:DeleteItem on Idempotency Table (design.md L711, L953 — SQS enqueue 永続失敗で IN_PROGRESS を削除する経路)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties(
      'AWS::IAM::Policy',
      Match.objectLike({
        PolicyDocument: Match.objectLike({
          Statement: Match.arrayWith([
            Match.objectLike({
              Effect: 'Allow',
              Action: Match.arrayWith(['dynamodb:DeleteItem']),
            }),
          ]),
        }),
      }),
    );
  });

  it('Router IAM policy includes dynamodb:PutItem / GetItem / UpdateItem on Idempotency Table', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const allowed = collectAllowedActions(tpl);
    expect(allowed).toContain('dynamodb:PutItem');
    expect(allowed).toContain('dynamodb:GetItem');
    expect(allowed).toContain('dynamodb:UpdateItem');
  });

  it('Router IAM policy DOES NOT include ssm:PutParameter (Router only reads, Req 10.7)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const allowed = collectAllowedActions(tpl);
    expect(allowed).not.toContain('ssm:PutParameter');
  });

  it('Router IAM policy DOES NOT include ssm:DeleteParameter / ssm:PutParameters (broader write actions excluded)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const allowed = collectAllowedActions(tpl);
    expect(allowed).not.toContain('ssm:DeleteParameter');
    expect(allowed).not.toContain('ssm:PutParameters');
  });

  it('Router IAM policy includes ssm:GetParameter with NARROW Resource list (3 specific param ARNs, NOT *)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const policies = tpl.findResources('AWS::IAM::Policy');
    let foundNarrowSsmStmt = false;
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
        if (!actions.includes('ssm:GetParameter')) continue;
        // Resource must NOT be a literal '*'.
        // Acceptable shapes: array of param ARN strings (here we know they are
        // string literals because we hard-code them in webhook-stack.ts).
        const res = stmt.Resource;
        expect(res).not.toBe('*');
        if (Array.isArray(res)) {
          // Each entry must be one of the 3 Router-needed param ARNs.
          for (const arn of res) {
            expect(arn).toMatch(
              /^arn:aws:ssm:us-east-1:123456789012:parameter\/event-router\/dev\/(auth\/shared-secret|idempotency\/router-ttl-seconds|sqs\/main-queue-url)$/,
            );
          }
          // And we expect exactly 3 entries.
          expect(res).toHaveLength(3);
          foundNarrowSsmStmt = true;
        }
      }
    }
    expect(foundNarrowSsmStmt).toBe(true);
  });

  it('Router IAM policy includes kms:Decrypt with NARROW Resource (the Router KMS Key only — Resource is a Ref/GetAtt to it, not *)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const policies = tpl.findResources('AWS::IAM::Policy');
    let foundNarrowKmsStmt = false;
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
        if (!actions.includes('kms:Decrypt')) continue;
        expect(stmt.Resource).not.toBe('*');
        // Should be a CFN ref / GetAtt object, not a literal '*'.
        expect(typeof stmt.Resource).toBe('object');
        foundNarrowKmsStmt = true;
      }
    }
    expect(foundNarrowKmsStmt).toBe(true);
  });

  it('Router IAM policy includes sqs:SendMessage on the main queue', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const allowed = collectAllowedActions(tpl);
    // CDK's Queue.grantSendMessages adds both sqs:SendMessage and sqs:GetQueueAttributes
    // — the contract we care about (Req 5.1) is SendMessage being present.
    expect(allowed).toContain('sqs:SendMessage');
  });

  it('Router IAM policy does NOT grant sqs:DeleteMessage / ReceiveMessage (Router only sends)', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    const allowed = collectAllowedActions(tpl);
    expect(allowed).not.toContain('sqs:DeleteMessage');
    expect(allowed).not.toContain('sqs:ReceiveMessage');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Router Lambda environment / public field exposure
// ─────────────────────────────────────────────────────────────────────────

describe('WebhookStack — public field exposure & Lambda environment', () => {
  it('exposes httpApi, routerFunction, routerKmsKey, routerRole as public readonly fields', () => {
    const stack = makeStack('dev');
    expect(stack.httpApi).toBeDefined();
    expect(stack.routerFunction).toBeDefined();
    expect(stack.routerKmsKey).toBeDefined();
    expect(stack.routerRole).toBeDefined();
  });

  it('Router Lambda has ENVIRONMENT and ROUTER_IDEMPOTENCY_TABLE_NAME env vars', () => {
    const tpl = Template.fromStack(makeStack('dev'));
    tpl.hasResourceProperties(
      'AWS::Lambda::Function',
      Match.objectLike({
        Environment: Match.objectLike({
          Variables: Match.objectLike({
            ENVIRONMENT: 'dev',
          }),
        }),
      }),
    );
    // Tablename is a CFN cross-stack reference (Fn::ImportValue) — just assert
    // the variable key is present.
    const fns = tpl.findResources('AWS::Lambda::Function');
    const fnEntries = Object.values(fns);
    expect(fnEntries).toHaveLength(1);
    const fn = fnEntries[0] as {
      Properties: { Environment?: { Variables?: Record<string, unknown> } };
    };
    const envVars = fn.Properties.Environment?.Variables ?? {};
    expect(Object.keys(envVars)).toContain('ROUTER_IDEMPOTENCY_TABLE_NAME');
  });
});
