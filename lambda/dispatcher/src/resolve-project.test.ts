// Unit tests for `resolve-project.ts` — Dispatcher-side logicalRouteId →
// 実 CodeBuild Project 名 SSM 解決(Powertools Parameters cache=300s)
//
// Requirements covered: 2.1, 10.3, 10.5, 11.1
// Boundary: lambda/dispatcher/resolve-project (task 3.2)
//
// Spec anchors:
// - design.md line 244 / 646: Dispatcher 内部 `resolve-project.ts` は
//   `logicalRouteId → 実 CodeBuild Project 名` を SSM
//   `/event-router/{env}/routing/{logicalRouteId}/project-name` から
//   Powertools Parameters cache=300s で解決する。SSM 値の SoT は CDK
//   `infra/cdk/route-registry.ts`、SSM は deploy 派生キャッシュ。
// - design.md line 322 / 372 / 1127: Dispatcher 段の sequence は
//   `GetParameter routing/{logicalRouteId}/project-name (Powertools cache 300s)`。
// - design.md line 1018: SSM Path は `String` 型、CDK Route Registry が
//   single source of truth、deploy 時に SSM へ書き出し(手動編集禁止)。
//   未存在は SSM/IAM ドリフトのシグナルなので terminal 例外として扱い、
//   maxReceiveCount 越えで DLQ 経由で表面化させる。
// - requirements.md 2.1: コード同梱ルーティング設定が唯一の経路解決源。
//   `eventType → logicalRouteId` はコード固定、`logicalRouteId → 実
//   projectName` は SSM 経由(SoT は CDK)。
// - requirements.md 10.3: 環境変数および機微値を SSM Parameter Store で
//   一元管理。projectName は機微ではないが Req 10.3 の SSM 一元管理に
//   従う。
// - requirements.md 10.5: パラメータパスを `/event-router/{env}/...` で
//   環境ごとに分離する。
// - requirements.md 11.1: 新しい eventType と worker をルーティング設定
//   の追加だけで投入できる(Route Registry 配列追加のみで SSM Param /
//   IAM Resource / 実在検証の 3 派生が同期する)。

import { clearCaches } from '@aws-lambda-powertools/parameters';
import { GetParameterCommand, ParameterNotFound, SSMClient } from '@aws-sdk/client-ssm';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CACHE_TTL_SECONDS,
  isProjectNotResolvedError,
  resolveProjectName,
} from './resolve-project.js';

const ssmMock = mockClient(SSMClient);

const ENV = 'dev';

describe('resolveProjectName (Requirements 2.1, 10.3, 10.5, 11.1 — design lines 244/646/322/1018)', () => {
  beforeEach(() => {
    ssmMock.reset();
    // Clear Powertools default-provider cache so each test starts clean.
    // Powertools' module-scoped cache survives across tests within a process,
    // and we deliberately reuse the default provider in production
    // (design line 646 : Powertools Parameters cache=300s) so we must clear
    // here to avoid bleed between test cases.
    clearCaches();
    process.env.ENVIRONMENT = ENV;
    // Anchor system time so the Powertools ExpirableValue TTL math is
    // deterministic across the cache-hit / cache-miss tests below.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2025-01-01T00:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
    delete process.env.ENVIRONMENT;
    clearCaches();
  });

  // ── exposes the design-pinned cache TTL ─────────────────────────────────
  it('exposes a 300-second cache TTL (design line 646: Powertools Parameters cache=300s)', () => {
    expect(CACHE_TTL_SECONDS).toBe(300);
  });

  // ── happy path: returns the projectName for a known logicalRouteId ──────
  it('returns the SSM-resolved projectName for a known logicalRouteId and uses the per-env path shape', async () => {
    ssmMock.on(GetParameterCommand).resolves({
      Parameter: { Value: 'pr-review-project-dev' },
    });

    const projectName = await resolveProjectName('pr-review');

    expect(projectName).toBe('pr-review-project-dev');
    const calls = ssmMock.commandCalls(GetParameterCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args[0].input.Name).toBe(
      `/event-router/${ENV}/routing/pr-review/project-name`,
    );
  });

  // ── cache hit: SDK is invoked once for two calls within TTL ─────────────
  it('caches SSM results within the 300s TTL (Powertools Parameters cache=300s, design line 322)', async () => {
    ssmMock.on(GetParameterCommand).resolves({
      Parameter: { Value: 'pr-review-project-dev' },
    });

    const first = await resolveProjectName('pr-review');
    // Advance well within TTL — cache must hit.
    vi.advanceTimersByTime(60_000);
    const second = await resolveProjectName('pr-review');

    expect(first).toBe('pr-review-project-dev');
    expect(second).toBe('pr-review-project-dev');
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(1);
  });

  // ── cache miss after TTL: SDK is invoked again ──────────────────────────
  it('refetches from SSM after the 300s TTL has elapsed (cache invalidation observable via SDK call count)', async () => {
    ssmMock
      .on(GetParameterCommand)
      .resolvesOnce({ Parameter: { Value: 'pr-review-project-dev' } })
      .resolvesOnce({ Parameter: { Value: 'pr-review-project-dev-rotated' } });

    const first = await resolveProjectName('pr-review');
    // Advance past TTL (300s + 1s safety margin).
    vi.advanceTimersByTime(301_000);
    const second = await resolveProjectName('pr-review');

    expect(first).toBe('pr-review-project-dev');
    expect(second).toBe('pr-review-project-dev-rotated');
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(2);
  });

  // ── ParameterNotFound is treated as terminal (DLQ surface) ──────────────
  it('throws a terminal error when the SSM parameter is not found (design line 1018: SSM/IAM drift detection via DLQ)', async () => {
    ssmMock.on(GetParameterCommand).rejects(
      new ParameterNotFound({
        $metadata: {},
        message: 'Parameter not found',
      }),
    );

    await expect(resolveProjectName('unknown-route')).rejects.toThrow();

    // Confirm the typed predicate identifies this branch so the dispatcher
    // handler can route it to the terminal classification (NOT throttle
    // allowlist). We catch and rethrow via the predicate explicitly.
    let captured: unknown;
    try {
      await resolveProjectName('unknown-route');
    } catch (err) {
      captured = err;
    }
    expect(isProjectNotResolvedError(captured)).toBe(true);
  });

  // ── empty logicalRouteId is rejected at the boundary ────────────────────
  it('throws on empty logicalRouteId (input validation guards path construction)', async () => {
    await expect(resolveProjectName('')).rejects.toThrow(/logicalRouteId/i);
    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(0);
  });

  // ── ENVIRONMENT propagates into the SSM path (Req 10.5) ─────────────────
  it('builds the SSM path from process.env.ENVIRONMENT (Req 10.5: per-env path partitioning)', async () => {
    process.env.ENVIRONMENT = 'staging';
    ssmMock.on(GetParameterCommand).resolves({
      Parameter: { Value: 'pr-review-project-staging' },
    });

    const projectName = await resolveProjectName('pr-review');

    expect(projectName).toBe('pr-review-project-staging');
    const calls = ssmMock.commandCalls(GetParameterCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args[0].input.Name).toBe(
      '/event-router/staging/routing/pr-review/project-name',
    );
  });

  // ── isProjectNotResolvedError is defensive against non-Error inputs ─────
  it('isProjectNotResolvedError returns false for non-matching inputs', () => {
    expect(isProjectNotResolvedError(undefined)).toBe(false);
    expect(isProjectNotResolvedError(null)).toBe(false);
    expect(isProjectNotResolvedError('boom')).toBe(false);
    expect(isProjectNotResolvedError(new Error('unrelated'))).toBe(false);
  });
});
