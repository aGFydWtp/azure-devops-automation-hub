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
 *
 * Observable:
 *   `AWS_PROFILE=invalid npx cdk synth --context env=dev` が成功する
 *   ことの単体テストレベル等価チェックを buildApp() で行う。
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

describe('buildApp — Requirements 10.1, 10.2, 10.5, 10.9', () => {
  it('throws when "env" context is missing', () => {
    expect(() => buildApp({ context: {} })).toThrow(/env/);
  });

  it('throws when "env" context is empty string', () => {
    expect(() => buildApp({ context: { env: '' } })).toThrow(/env/);
  });

  it('returns an App when env=dev is supplied via context', () => {
    const app = buildApp({ context: { env: 'dev' } });
    expect(app).toBeInstanceOf(App);
  });

  it('synth succeeds with no AWS credentials and an invalid AWS_PROFILE (synth purity)', () => {
    process.env.AWS_PROFILE = 'invalid-test-profile-does-not-exist';
    const app = buildApp({ context: { env: 'dev' } });
    expect(() => app.synth()).not.toThrow();
  });

  it('synth produces a CloudAssembly with the placeholder stack (Observable: emits a CFN template)', () => {
    const app = buildApp({ context: { env: 'staging' } });
    const assembly = app.synth();
    expect(assembly.directory).toMatch(/cdk\.out|cdk-test/);
    // task 5.1 ships exactly one empty placeholder stack named "event-router-{env}-placeholder";
    // Phase 5.2-5.6 replace it with webhook/queue/storage/archive stacks.
    expect(assembly.stacks).toHaveLength(1);
    expect(assembly.stacks[0]?.stackName).toBe('event-router-staging-placeholder');
  });

  it('uses CDK_DEFAULT_REGION when present', () => {
    process.env.CDK_DEFAULT_REGION = 'ap-northeast-1';
    const app = buildApp({ context: { env: 'dev' } });
    // resolvedEnv exposed for testability — see app.ts
    const resolved = app.node.tryGetContext('__resolved_env');
    expect(resolved).toEqual({ account: undefined, region: 'ap-northeast-1' });
  });

  it('falls back to us-east-1 when no region env vars or context override are set', () => {
    const app = buildApp({ context: { env: 'dev' } });
    const resolved = app.node.tryGetContext('__resolved_env');
    expect(resolved).toEqual({ account: undefined, region: 'us-east-1' });
  });

  it('respects --context region=<region> override', () => {
    const app = buildApp({ context: { env: 'dev', region: 'eu-west-1' } });
    const resolved = app.node.tryGetContext('__resolved_env');
    expect(resolved).toEqual({ account: undefined, region: 'eu-west-1' });
  });

  it('passes through CDK_DEFAULT_ACCOUNT (deploy-time, optional for synth)', () => {
    process.env.CDK_DEFAULT_ACCOUNT = '123456789012';
    const app = buildApp({ context: { env: 'dev' } });
    const resolved = app.node.tryGetContext('__resolved_env');
    expect(resolved).toEqual({ account: '123456789012', region: 'us-east-1' });
  });
});
