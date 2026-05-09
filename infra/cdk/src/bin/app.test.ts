import { App } from 'aws-cdk-lib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from './app.js';

/**
 * CDK app entrypoint のユニットテスト。
 *
 * 検証範囲:
 * - `--context env=<env>` 必須(requirements 10.5 / 10.9 の env 分離 SoT)
 * - synth purity: AWS API / 認証情報非依存(design.md L1130 "cdk synth は AWS API を呼ばない")
 * - account/region 解決ロジック(env-agnostic + override 経路)
 * - **task 5.6 完了後**: Storage / Archive / Queue / Webhook の 4 Stack が emit される
 *   こと(task 5.1 の placeholder Stack は削除済)
 *
 * Observable:
 *   `AWS_PROFILE=invalid npx cdk synth --context env=dev` が成功し、4 Stack(storage,
 *   archive, queue, webhook)が CFN として emit されることの単体テストレベル等価チェック。
 */

const ENV_KEYS = [
  'CDK_DEFAULT_ACCOUNT',
  'CDK_DEFAULT_REGION',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_PROFILE',
  'AWS_REGION',
] as const;

let originalEnv: Record<string, string | undefined>;

beforeEach(() => {
  originalEnv = {};
  for (const k of ENV_KEYS) {
    originalEnv[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (originalEnv[k] === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = originalEnv[k];
    }
  }
});

/**
 * synth を unit-test 内で安全に走らせるための context。
 * `aws:cdk:bundling-stacks: []` で NodejsFunction の esbuild bundling を無効化し、
 * `pnpm exec esbuild` への workspace ルート依存を回避する(他の stack 単体テストと
 * 同じ手法。詳細は webhook-stack.test.ts のコメント参照)。
 */
const NO_BUNDLE_CTX = { 'aws:cdk:bundling-stacks': [] as string[] };

describe('buildApp — Requirements 10.1, 10.2, 10.5, 10.9', () => {
  it('throws when "env" context is missing', () => {
    expect(() => buildApp({ context: { ...NO_BUNDLE_CTX } })).toThrow(/env/);
  });

  it('throws when "env" context is empty string', () => {
    expect(() => buildApp({ context: { ...NO_BUNDLE_CTX, env: '' } })).toThrow(/env/);
  });

  it('throws when "env" context is not one of dev|staging|prod', () => {
    expect(() => buildApp({ context: { ...NO_BUNDLE_CTX, env: 'production' } })).toThrow(
      /dev.*staging.*prod/,
    );
  });

  it('returns an App when env=dev is supplied via context', () => {
    const app = buildApp({ context: { ...NO_BUNDLE_CTX, env: 'dev' } });
    expect(app).toBeInstanceOf(App);
  });

  it('synth succeeds with no AWS credentials and an invalid AWS_PROFILE (synth purity)', () => {
    process.env.AWS_PROFILE = 'invalid-test-profile-does-not-exist';
    const app = buildApp({ context: { ...NO_BUNDLE_CTX, env: 'dev' } });
    expect(() => app.synth()).not.toThrow();
  });

  it('synth produces a CloudAssembly with all 4 application stacks (storage/archive/queue/webhook)', () => {
    const app = buildApp({ context: { ...NO_BUNDLE_CTX, env: 'staging' } });
    const assembly = app.synth();
    expect(assembly.directory).toMatch(/cdk\.out|cdk-test/);
    // Phase 5.6 wires StorageStack + ArchiveStack + QueueStack + WebhookStack.
    const stackNames = assembly.stacks.map((s) => s.stackName);
    expect(stackNames).toContain('event-router-staging-storage');
    expect(stackNames).toContain('event-router-staging-archive');
    expect(stackNames).toContain('event-router-staging-queue');
    expect(stackNames).toContain('event-router-staging-webhook');
    // Placeholder stack from task 5.1 has been removed.
    expect(stackNames).not.toContain('event-router-staging-placeholder');
    expect(stackNames).toHaveLength(4);
  });

  it('uses CDK_DEFAULT_REGION when present', () => {
    process.env.CDK_DEFAULT_REGION = 'ap-northeast-1';
    const app = buildApp({ context: { ...NO_BUNDLE_CTX, env: 'dev' } });
    // resolvedEnv exposed for testability — see app.ts
    const resolved = app.node.tryGetContext('__resolved_env');
    expect(resolved).toEqual({ account: undefined, region: 'ap-northeast-1' });
  });

  it('falls back to us-east-1 when no region env vars or context override are set', () => {
    const app = buildApp({ context: { ...NO_BUNDLE_CTX, env: 'dev' } });
    const resolved = app.node.tryGetContext('__resolved_env');
    expect(resolved).toEqual({ account: undefined, region: 'us-east-1' });
  });

  it('respects --context region=<region> override', () => {
    const app = buildApp({ context: { ...NO_BUNDLE_CTX, env: 'dev', region: 'eu-west-1' } });
    const resolved = app.node.tryGetContext('__resolved_env');
    expect(resolved).toEqual({ account: undefined, region: 'eu-west-1' });
  });

  it('passes through CDK_DEFAULT_ACCOUNT (deploy-time, optional for synth)', () => {
    process.env.CDK_DEFAULT_ACCOUNT = '123456789012';
    const app = buildApp({ context: { ...NO_BUNDLE_CTX, env: 'dev' } });
    const resolved = app.node.tryGetContext('__resolved_env');
    expect(resolved).toEqual({ account: '123456789012', region: 'us-east-1' });
  });
});
