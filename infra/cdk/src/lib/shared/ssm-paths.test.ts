import { describe, expect, it } from 'vitest';
import { SsmPaths } from './ssm-paths.js';

/**
 * SSM Parameter Store パス命名関数のユニットテスト。
 *
 * 検証範囲:
 * - design.md 1002-1043 の SSM パス棚卸し表との一字一句一致
 * - 環境分離規約 `/event-router/{env}/...`(requirements 10.5)
 * - 多環境再利用(dev / staging / prod)が同一関数で導出可能(requirements 10.9)
 */

const ENVIRONMENTS = ['dev', 'staging', 'prod'] as const;

describe('SsmPaths — Requirements 10.1, 10.2, 10.5, 10.9', () => {
  describe('authSharedSecret (design.md L1006)', () => {
    it('returns "/event-router/dev/auth/shared-secret"', () => {
      expect(SsmPaths.authSharedSecret('dev')).toBe('/event-router/dev/auth/shared-secret');
    });
    it('returns "/event-router/prod/auth/shared-secret"', () => {
      expect(SsmPaths.authSharedSecret('prod')).toBe('/event-router/prod/auth/shared-secret');
    });
  });

  describe('idempotency TTL paths (design.md L1007-1010)', () => {
    it('routerIdempotencyTtl', () => {
      expect(SsmPaths.routerIdempotencyTtl('dev')).toBe(
        '/event-router/dev/idempotency/router-ttl-seconds',
      );
    });
    it('dispatcherIdempotencyTtl', () => {
      expect(SsmPaths.dispatcherIdempotencyTtl('staging')).toBe(
        '/event-router/staging/idempotency/dispatcher-ttl-seconds',
      );
    });
    it('notifierIdempotencyTtl', () => {
      expect(SsmPaths.notifierIdempotencyTtl('prod')).toBe(
        '/event-router/prod/idempotency/notifier-ttl-seconds',
      );
    });
    it('attemptLogTtl', () => {
      expect(SsmPaths.attemptLogTtl('dev')).toBe(
        '/event-router/dev/idempotency/attempt-log-ttl-seconds',
      );
    });
  });

  describe('SQS / SNS self-reference paths (design.md L1011-1013)', () => {
    it('sqsMainQueueUrl', () => {
      expect(SsmPaths.sqsMainQueueUrl('dev')).toBe('/event-router/dev/sqs/main-queue-url');
    });
    it('sqsDlqUrl uses path "sqs/dlq-url" per design.md L1012', () => {
      expect(SsmPaths.sqsDlqUrl('dev')).toBe('/event-router/dev/sqs/dlq-url');
    });
    it('failureTopicArn uses path "notifications/failure-topic-arn" per design.md L1013', () => {
      expect(SsmPaths.failureTopicArn('dev')).toBe(
        '/event-router/dev/notifications/failure-topic-arn',
      );
    });
  });

  describe('Notifier paths (design.md L1014-1015)', () => {
    it('notifierReceiveMaxMessages', () => {
      expect(SsmPaths.notifierReceiveMaxMessages('dev')).toBe(
        '/event-router/dev/notifier/receive-max-messages',
      );
    });
    it('notifierReceiveVisibilityTimeoutSeconds', () => {
      expect(SsmPaths.notifierReceiveVisibilityTimeoutSeconds('dev')).toBe(
        '/event-router/dev/notifier/receive-visibility-timeout-seconds',
      );
    });
  });

  describe('DLQ archive / Dispatcher tunables (design.md L1016-1017)', () => {
    it('dlqArchiveLockRetentionDays', () => {
      expect(SsmPaths.dlqArchiveLockRetentionDays('dev')).toBe(
        '/event-router/dev/dlq-archive/lock-retention-days',
      );
    });
    it('dispatcherMaxThrottleAttempts', () => {
      expect(SsmPaths.dispatcherMaxThrottleAttempts('dev')).toBe(
        '/event-router/dev/dispatcher/max-throttle-attempts',
      );
    });
  });

  describe('pr-review worker secret paths (design.md L295, L650, L1002)', () => {
    // PR review worker 用 SSM SecureString パスの命名規約。
    // requirements 5.1 (Azure DevOps PAT) / 5.2 (Anthropic API Key) と
    // design.md L295(`prReviewPatPath` / `prReviewAnthropicKeyPath` 追加)、
    // L650(期待 SSM パス)、L1002(GitHub source credential PAT)を SoT とする。
    it('prReviewPatPath("dev") returns "/event-router/dev/workers/pr-review/azure-devops-pat"', () => {
      expect(SsmPaths.prReviewPatPath('dev')).toBe(
        '/event-router/dev/workers/pr-review/azure-devops-pat',
      );
    });
    it('prReviewPatPath("prod") returns "/event-router/prod/workers/pr-review/azure-devops-pat"', () => {
      expect(SsmPaths.prReviewPatPath('prod')).toBe(
        '/event-router/prod/workers/pr-review/azure-devops-pat',
      );
    });
    it('prReviewAnthropicKeyPath("dev") returns "/event-router/dev/workers/pr-review/anthropic-api-key"', () => {
      expect(SsmPaths.prReviewAnthropicKeyPath('dev')).toBe(
        '/event-router/dev/workers/pr-review/anthropic-api-key',
      );
    });
    it('prReviewAnthropicKeyPath("staging") returns "/event-router/staging/workers/pr-review/anthropic-api-key"', () => {
      expect(SsmPaths.prReviewAnthropicKeyPath('staging')).toBe(
        '/event-router/staging/workers/pr-review/anthropic-api-key',
      );
    });
    it('prReviewGithubSourceTokenPath("dev") returns "/event-router/dev/github/source-credential-token"', () => {
      expect(SsmPaths.prReviewGithubSourceTokenPath('dev')).toBe(
        '/event-router/dev/github/source-credential-token',
      );
    });
    it('prReviewGithubSourceTokenPath("prod") returns "/event-router/prod/github/source-credential-token"', () => {
      expect(SsmPaths.prReviewGithubSourceTokenPath('prod')).toBe(
        '/event-router/prod/github/source-credential-token',
      );
    });
    it('rejects empty env across all three pr-review helpers', () => {
      expect(() => SsmPaths.prReviewPatPath('')).toThrow(/env/);
      expect(() => SsmPaths.prReviewAnthropicKeyPath('')).toThrow(/env/);
      expect(() => SsmPaths.prReviewGithubSourceTokenPath('')).toThrow(/env/);
    });
  });

  describe('regression: existing helpers preserved (Task 1.2 boundary check)', () => {
    // 新規ヘルパ追加によって既存 consumer 向けのパスが変質していないことを担保する。
    it('failureTopicArn("dev") still returns "/event-router/dev/notifications/failure-topic-arn"', () => {
      expect(SsmPaths.failureTopicArn('dev')).toBe(
        '/event-router/dev/notifications/failure-topic-arn',
      );
    });
  });

  describe('routingProjectName (design.md L1018)', () => {
    it('returns full path with logicalRouteId interpolated', () => {
      expect(SsmPaths.routingProjectName('staging', 'pr-review')).toBe(
        '/event-router/staging/routing/pr-review/project-name',
      );
    });
    it('rejects empty logicalRouteId', () => {
      expect(() => SsmPaths.routingProjectName('dev', '')).toThrow(/logicalRouteId/);
    });
  });

  describe('environment partitioning (Requirements 10.5, 10.9)', () => {
    it('every path begins with "/event-router/{env}/" for each environment', () => {
      for (const env of ENVIRONMENTS) {
        const allPaths: string[] = [
          SsmPaths.authSharedSecret(env),
          SsmPaths.routerIdempotencyTtl(env),
          SsmPaths.dispatcherIdempotencyTtl(env),
          SsmPaths.notifierIdempotencyTtl(env),
          SsmPaths.attemptLogTtl(env),
          SsmPaths.sqsMainQueueUrl(env),
          SsmPaths.sqsDlqUrl(env),
          SsmPaths.failureTopicArn(env),
          SsmPaths.notifierReceiveMaxMessages(env),
          SsmPaths.notifierReceiveVisibilityTimeoutSeconds(env),
          SsmPaths.dlqArchiveLockRetentionDays(env),
          SsmPaths.dispatcherMaxThrottleAttempts(env),
          SsmPaths.routingProjectName(env, 'sample-route'),
        ];
        for (const p of allPaths) {
          expect(p.startsWith(`/event-router/${env}/`)).toBe(true);
        }
      }
    });

    it('rejects empty env with a clear message', () => {
      expect(() => SsmPaths.authSharedSecret('')).toThrow(/env/);
    });
  });
});
