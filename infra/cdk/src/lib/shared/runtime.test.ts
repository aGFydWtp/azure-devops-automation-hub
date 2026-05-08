import { Architecture, Runtime, Tracing } from 'aws-cdk-lib/aws-lambda';
import { describe, expect, it } from 'vitest';
import {
  DISPATCHER_LAMBDA_DEFAULTS,
  LAMBDA_DEFAULT_ARCHITECTURE,
  LAMBDA_DEFAULTS,
  NODE_RUNTIME,
  NOTIFIER_LAMBDA_DEFAULTS,
  ROUTER_LAMBDA_DEFAULTS,
} from './runtime.js';

/**
 * Lambda 共通設定のユニットテスト。
 *
 * 検証範囲:
 * - design.md 222(`shared/runtime.ts` の責務 = Node.js 24・メモリ・タイムアウト基本値)
 * - tech.md / requirements 10.1(IaC 単一定義から派生する Lambda 共通設定)
 * - Router Lambda timeout 15s(design.md 776 / queue-stack 説明 timeout=30s 区別)
 */

describe('NODE_RUNTIME — design.md "Node.js 24"', () => {
  it('uses NODEJS_24_X', () => {
    expect(NODE_RUNTIME).toBe(Runtime.NODEJS_24_X);
    expect(NODE_RUNTIME.name).toBe('nodejs24.x');
  });
});

describe('LAMBDA_DEFAULT_ARCHITECTURE', () => {
  it('uses ARM_64 (Graviton, lowest cost / latency in Lambda)', () => {
    expect(LAMBDA_DEFAULT_ARCHITECTURE).toBe(Architecture.ARM_64);
  });
});

describe('LAMBDA_DEFAULTS', () => {
  it('defaults to memorySize 512 MiB', () => {
    expect(LAMBDA_DEFAULTS.memorySize).toBe(512);
  });
  it('defaults to timeout 30 seconds', () => {
    expect(LAMBDA_DEFAULTS.timeout.toSeconds()).toBe(30);
  });
  it('uses NODE_RUNTIME', () => {
    expect(LAMBDA_DEFAULTS.runtime).toBe(NODE_RUNTIME);
  });
  it('uses ARM_64 architecture', () => {
    expect(LAMBDA_DEFAULTS.architecture).toBe(Architecture.ARM_64);
  });
  it('disables X-Ray tracing (out of scope per design.md)', () => {
    expect(LAMBDA_DEFAULTS.tracing).toBe(Tracing.DISABLED);
  });
});

describe('Per-role Lambda overrides (design.md "queue-stack" timeout invariants)', () => {
  it('ROUTER_LAMBDA_DEFAULTS.timeout = 15 seconds', () => {
    expect(ROUTER_LAMBDA_DEFAULTS.timeout.toSeconds()).toBe(15);
  });
  it('DISPATCHER_LAMBDA_DEFAULTS.timeout = 30 seconds (design.md L216)', () => {
    expect(DISPATCHER_LAMBDA_DEFAULTS.timeout.toSeconds()).toBe(30);
  });
  it('NOTIFIER_LAMBDA_DEFAULTS.timeout = 60 seconds', () => {
    expect(NOTIFIER_LAMBDA_DEFAULTS.timeout.toSeconds()).toBe(60);
  });
  it('all per-role defaults inherit memorySize 512', () => {
    expect(ROUTER_LAMBDA_DEFAULTS.memorySize).toBe(512);
    expect(DISPATCHER_LAMBDA_DEFAULTS.memorySize).toBe(512);
    expect(NOTIFIER_LAMBDA_DEFAULTS.memorySize).toBe(512);
  });
  it('all per-role defaults use NODEJS_24_X runtime', () => {
    expect(ROUTER_LAMBDA_DEFAULTS.runtime).toBe(Runtime.NODEJS_24_X);
    expect(DISPATCHER_LAMBDA_DEFAULTS.runtime).toBe(Runtime.NODEJS_24_X);
    expect(NOTIFIER_LAMBDA_DEFAULTS.runtime).toBe(Runtime.NODEJS_24_X);
  });
});
