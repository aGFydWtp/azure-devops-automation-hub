/**
 * Route Registry SoT のユニットテスト。
 *
 * 検証範囲:
 * - `logicalRouteId → projectName` の env 別配列が single source of truth として
 *   不変(`Object.isFrozen`)であること(Req 2.4 ルーティング不変性)
 * - `getRouteRegistry` / `getProjectNamesForEnv` / `buildProjectArn` /
 *   `buildProjectArnsForEnv` の純関数振る舞い(synth purity 維持の前提)
 * - 不正 env での明確なエラー(任意 env を許容しない)
 *
 * Spec anchors:
 * - design.md L37(`logicalRouteId → 実 CodeBuild Project 名` の SoT を CDK
 *   `route-registry.ts` に置き、SSM Parameter / Dispatcher IAM /
 *   deploy-time validator の 3 派生をドリフト構造排除する)
 * - design.md L219(File Structure: `route-registry.ts` の責務)
 * - design.md L647(コンポーネント表: `infra/cdk/route-registry.ts`)
 * - design.md L1126-1130(Source-of-truth 同期保証)
 * - requirements.md Req 2.1, 2.4, 10.1, 11.1
 */

import { describe, expect, it } from 'vitest';
import {
  buildProjectArn,
  buildProjectArnsForEnv,
  type EnvironmentSlug,
  getProjectNamesForEnv,
  getRouteRegistry,
  ROUTE_REGISTRY,
} from './route-registry.js';

describe('ROUTE_REGISTRY — immutability (Req 2.4)', () => {
  it('is frozen at the top level', () => {
    expect(Object.isFrozen(ROUTE_REGISTRY)).toBe(true);
  });

  it('each env array is frozen (cannot push new entries at runtime)', () => {
    expect(Object.isFrozen(ROUTE_REGISTRY.dev)).toBe(true);
    expect(Object.isFrozen(ROUTE_REGISTRY.staging)).toBe(true);
    expect(Object.isFrozen(ROUTE_REGISTRY.prod)).toBe(true);
  });

  it('each entry is frozen (cannot mutate logicalRouteId / projectName)', () => {
    for (const env of ['dev', 'staging', 'prod'] as const) {
      for (const entry of ROUTE_REGISTRY[env]) {
        expect(Object.isFrozen(entry)).toBe(true);
      }
    }
  });

  it('refuses runtime mutation of an env array (push throws in strict mode)', () => {
    // sloppy-mode push silently fails; strict-mode push throws. ESM is strict.
    expect(() => {
      // biome-ignore lint/suspicious/noExplicitAny: testing immutability at runtime
      (ROUTE_REGISTRY.dev as any).push({ logicalRouteId: 'x', projectName: 'y' });
    }).toThrow();
  });
});

describe('ROUTE_REGISTRY — Phase 1 entries (design.md product.md, brief)', () => {
  it('contains pr-review for dev', () => {
    // [PHASE 7.7 TEMP] dev は pr-review-worker deploy 完了まで空運用。
    // 復帰時は元の `[{ logicalRouteId: 'pr-review', projectName: 'pr-review-runner-dev' }]`
    // assertion に戻す。関連: docs/e2e-dev-checklist.md シナリオ Z。
    expect(ROUTE_REGISTRY.dev).toEqual([]);
  });

  it('contains pr-review for staging', () => {
    expect(ROUTE_REGISTRY.staging).toEqual([
      { logicalRouteId: 'pr-review', projectName: 'pr-review-runner-staging' },
    ]);
  });

  it('contains pr-review for prod', () => {
    expect(ROUTE_REGISTRY.prod).toEqual([
      { logicalRouteId: 'pr-review', projectName: 'pr-review-runner-prod' },
    ]);
  });
});

describe('getRouteRegistry — env routing (Req 10.1, 11.1)', () => {
  it('returns the dev array', () => {
    // [PHASE 7.7 TEMP] dev 空運用中。docs/e2e-dev-checklist.md シナリオ Z 参照。
    const entries = getRouteRegistry('dev');
    expect(entries).toEqual([]);
  });

  it('returns the staging array', () => {
    const entries = getRouteRegistry('staging');
    expect(entries.length).toBeGreaterThan(0);
    expect(entries[0]?.projectName).toBe('pr-review-runner-staging');
  });

  it('returns the prod array', () => {
    const entries = getRouteRegistry('prod');
    expect(entries.length).toBeGreaterThan(0);
    expect(entries[0]?.projectName).toBe('pr-review-runner-prod');
  });

  it('throws for an unknown env (defensive — type-level should already reject this)', () => {
    expect(() => getRouteRegistry('nonexistent' as EnvironmentSlug)).toThrow(
      /No route registry entries for environment/,
    );
  });
});

describe('getProjectNamesForEnv — derivation source for IAM/SSM (Req 2.1, 2.4)', () => {
  it('returns project name array for dev', () => {
    // [PHASE 7.7 TEMP] dev 空運用中。docs/e2e-dev-checklist.md シナリオ Z 参照。
    expect(getProjectNamesForEnv('dev')).toEqual([]);
  });

  it('returns project name array for staging', () => {
    expect(getProjectNamesForEnv('staging')).toEqual(['pr-review-runner-staging']);
  });

  it('returns project name array for prod', () => {
    expect(getProjectNamesForEnv('prod')).toEqual(['pr-review-runner-prod']);
  });
});

describe('buildProjectArn — pure ARN constructor (Req 10.1)', () => {
  it('builds a CodeBuild project ARN from region/account/projectName', () => {
    const arn = buildProjectArn('us-east-1', '123456789012', 'pr-review-runner-dev');
    expect(arn).toBe('arn:aws:codebuild:us-east-1:123456789012:project/pr-review-runner-dev');
  });

  it('handles ap-northeast-1 region correctly', () => {
    const arn = buildProjectArn('ap-northeast-1', '999999999999', 'foo');
    expect(arn).toBe('arn:aws:codebuild:ap-northeast-1:999999999999:project/foo');
  });
});

describe('buildProjectArnsForEnv — IAM Resource list derivation (design.md L1130)', () => {
  it('returns ARN array for dev', () => {
    // [PHASE 7.7 TEMP] dev 空運用中。docs/e2e-dev-checklist.md シナリオ Z 参照。
    const arns = buildProjectArnsForEnv('dev', 'us-east-1', '123456789012');
    expect(arns).toEqual([]);
  });

  it('returns ARN array for staging with custom region', () => {
    const arns = buildProjectArnsForEnv('staging', 'eu-west-1', '111111111111');
    expect(arns).toEqual([
      'arn:aws:codebuild:eu-west-1:111111111111:project/pr-review-runner-staging',
    ]);
  });

  it('preserves order corresponding to ROUTE_REGISTRY entries', () => {
    // Snapshot-style: derived array length must match registry length
    const arns = buildProjectArnsForEnv('prod', 'us-east-1', '123456789012');
    expect(arns).toHaveLength(ROUTE_REGISTRY.prod.length);
  });
});
