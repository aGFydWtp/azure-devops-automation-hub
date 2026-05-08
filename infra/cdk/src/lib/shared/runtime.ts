import { Duration } from 'aws-cdk-lib';
import { Architecture, Runtime, Tracing } from 'aws-cdk-lib/aws-lambda';

/**
 * Lambda 共通 runtime 設定。
 *
 * SoT: design.md L222(`shared/runtime.ts` の責務 = Node.js 24・メモリ・タイムアウト基本値)
 * および steering tech.md(Runtime: Node.js 24 / IaC: AWS CDK v2 (`aws-cdk-lib >= 2.233`))。
 *
 * 設計方針:
 * - 全 Lambda は Node.js 24(2026 年現在の新 LTS。tech.md 参照)
 * - 全 Lambda は ARM_64(Graviton2)— コスト / レイテンシで x86_64 を上回る
 * - X-Ray は本基盤の MVP 範囲外(out of scope。`Tracing.DISABLED`)
 *
 * 関連設計箇所:
 * - design.md L216 — queue-stack 内 Dispatcher Lambda timeout=30s
 * - design.md L222-223 — `runtime.ts` / `ssm-paths.ts` の責務分割
 * - requirements.md Req 10.1
 */

/**
 * 全 Lambda 共通の runtime バージョン。
 * Node.js 24(steering tech.md で確定済み)。
 */
export const NODE_RUNTIME: Runtime = Runtime.NODEJS_24_X;

/**
 * 全 Lambda 共通の CPU アーキテクチャ。ARM_64(Graviton2)。
 */
export const LAMBDA_DEFAULT_ARCHITECTURE: Architecture = Architecture.ARM_64;

/**
 * Lambda 共通の規定値(memory / timeout / tracing)。
 *
 * ロール別 Lambda は本デフォルトをスプレッドし、必要なフィールドのみ
 * 上書きする(`ROUTER_LAMBDA_DEFAULTS` 等)。
 */
export const LAMBDA_DEFAULTS = {
  runtime: NODE_RUNTIME,
  architecture: LAMBDA_DEFAULT_ARCHITECTURE,
  /** 既定メモリ 512 MiB(Powertools + AWS SDK v3 + zod の cold start に十分な余裕)。 */
  memorySize: 512,
  /** 既定タイムアウト 30 秒(Dispatcher / Queue 系の上位互換)。 */
  timeout: Duration.seconds(30),
  /** X-Ray は MVP では無効。観測は CloudWatch Logs + Metrics で完結。 */
  tracing: Tracing.DISABLED,
} as const;

/**
 * Router Lambda 用デフォルト。timeout=15s(API Gateway Webhook 同期応答制約)。
 * Phase 5.5(webhook-stack)で `NodejsFunction` の props にスプレッドする。
 */
export const ROUTER_LAMBDA_DEFAULTS = {
  ...LAMBDA_DEFAULTS,
  timeout: Duration.seconds(15),
} as const;

/**
 * Dispatcher Lambda 用デフォルト。timeout=30s(design.md L216 と整合)。
 * Phase 5.6(queue-stack)で wire する。
 */
export const DISPATCHER_LAMBDA_DEFAULTS = {
  ...LAMBDA_DEFAULTS,
  timeout: Duration.seconds(30),
} as const;

/**
 * DLQ Notifier Lambda 用デフォルト。timeout=60s(archive-first 4 ステップの完了予算)。
 * Phase 5.6(queue-stack)で wire する。
 */
export const NOTIFIER_LAMBDA_DEFAULTS = {
  ...LAMBDA_DEFAULTS,
  timeout: Duration.seconds(60),
} as const;
