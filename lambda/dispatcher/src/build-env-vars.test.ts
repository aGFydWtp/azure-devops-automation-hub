// Unit tests for `build-env-vars.ts` — derive CodeBuild
// `environmentVariablesOverride` from `CanonicalEvent` per Req 6.2 / 11.4
// contract.
//
// Requirements covered: 3.4, 6.2, 11.4
// Boundary: lambda/dispatcher/build-env-vars (task 3.6 helper)
//
// Spec anchors:
// - design.md "Environment Variable Contract" lines 1156-1188:
//   `BaseEnvVars` (`EVENT_TYPE`, `CORRELATION_ID`, `AZURE_ORG`,
//   `AZURE_PROJECT`) plus variant-specific extension. Discriminator on
//   `CanonicalEvent.resource.kind` selects `PullRequestEnvVars` /
//   `WorkItemEnvVars` / `BuildEnvVars`.
// - design.md line 1187: `start-build.ts` constructs one of these variants
//   from CanonicalEvent. (Task 3.6 isolates the construction into this
//   helper module so the dispatcher handler can call it cleanly.)
// - requirements.md 3.4: 上書きパラメータを `projectName` (IaC 固定値) と
//   `environmentVariablesOverride` (env vars のみ) に限定する。
// - requirements.md 6.2: 起動するジョブに対し、最低限以下の環境変数を渡す:
//   `EVENT_TYPE`, `AZURE_ORG`, `AZURE_PROJECT`, `CORRELATION_ID`、および
//   payload に応じたリソース ID。
// - requirements.md 11.4: 既存の `eventType` への Worker 追加・差し替えで、
//   共通メッセージスキーマや環境変数規約の後方互換を破壊しない (this
//   test pins the per-variant key set so any future drift surfaces here).

import type { CanonicalEvent } from '@event-router/shared';
import { describe, expect, it } from 'vitest';

import { buildEnvironmentVariablesOverride } from './build-env-vars.js';

// Helper: collect emitted env var names into a set for set-equality assertions.
function namesOf(
  override: ReadonlyArray<{ readonly name: string; readonly value: string; readonly type: string }>,
): ReadonlySet<string> {
  return new Set(override.map((v) => v.name));
}

// Helper: project to a `Record<name, value>` for value-equality assertions.
function asRecord(
  override: ReadonlyArray<{ readonly name: string; readonly value: string; readonly type: string }>,
): Record<string, string> {
  return Object.fromEntries(override.map((v) => [v.name, v.value]));
}

// Common scaffolding for canonical events. We deliberately re-build the event
// object inline per test rather than reusing a fixture mutator, so the test
// reads as the authoritative shape pin.
const BASE = {
  schemaVersion: '1' as const,
  correlationId: 'sub-abc:notif-123',
  traceId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
  organization: 'contoso',
  project: 'web-app',
  receivedAt: '2026-05-09T00:00:00.000Z',
};

describe('buildEnvironmentVariablesOverride — pull_request variant (Req 6.2 / design 1167-1172)', () => {
  it('emits exactly { EVENT_TYPE, AZURE_ORG, AZURE_PROJECT, CORRELATION_ID, REPOSITORY_ID, PR_ID, SOURCE_COMMIT } when mergeCommitId is absent', () => {
    const event: CanonicalEvent = {
      ...BASE,
      eventType: 'git.pullrequest.updated',
      routing: { logicalRouteId: 'pr-review' },
      resource: {
        kind: 'pull_request',
        repositoryId: 'repo-uuid-1',
        pullRequestId: 42,
        sourceCommit: 'abc1234',
      },
    };

    const override = buildEnvironmentVariablesOverride(event);
    expect(namesOf(override)).toEqual(
      new Set([
        'EVENT_TYPE',
        'AZURE_ORG',
        'AZURE_PROJECT',
        'CORRELATION_ID',
        'REPOSITORY_ID',
        'PR_ID',
        'SOURCE_COMMIT',
      ]),
    );
    expect(asRecord(override)).toEqual({
      EVENT_TYPE: 'git.pullrequest.updated',
      AZURE_ORG: 'contoso',
      AZURE_PROJECT: 'web-app',
      CORRELATION_ID: 'sub-abc:notif-123',
      REPOSITORY_ID: 'repo-uuid-1',
      PR_ID: '42', // numeric resource id MUST be stringified (design.md line 22)
      SOURCE_COMMIT: 'abc1234',
    });
  });

  it('adds MERGE_COMMIT only when mergeCommitId is present (design 1171: optional)', () => {
    const event: CanonicalEvent = {
      ...BASE,
      eventType: 'git.pullrequest.merged',
      routing: { logicalRouteId: 'pr-review' },
      resource: {
        kind: 'pull_request',
        repositoryId: 'repo-uuid-1',
        pullRequestId: 7,
        sourceCommit: 'src-commit',
        mergeCommitId: 'merge-commit-xyz',
      },
    };

    const override = buildEnvironmentVariablesOverride(event);
    expect(namesOf(override)).toContain('MERGE_COMMIT');
    expect(asRecord(override).MERGE_COMMIT).toBe('merge-commit-xyz');
  });

  it('uses type: "PLAINTEXT" exclusively for every emitted env var (Req 3.3 / design 1163)', () => {
    const event: CanonicalEvent = {
      ...BASE,
      eventType: 'git.pullrequest.created',
      routing: { logicalRouteId: 'pr-review' },
      resource: {
        kind: 'pull_request',
        repositoryId: 'r',
        pullRequestId: 1,
        sourceCommit: 's',
      },
    };
    const override = buildEnvironmentVariablesOverride(event);
    for (const v of override) expect(v.type).toBe('PLAINTEXT');
  });
});

describe('buildEnvironmentVariablesOverride — work_item variant (Req 6.2 / design 1174-1177)', () => {
  it('emits exactly { EVENT_TYPE, AZURE_ORG, AZURE_PROJECT, CORRELATION_ID, WORK_ITEM_ID, WORK_ITEM_REV }', () => {
    const event: CanonicalEvent = {
      ...BASE,
      eventType: 'workitem.updated',
      routing: { logicalRouteId: 'work-item-classifier' },
      resource: {
        kind: 'work_item',
        workItemId: 9001,
        revision: 7,
      },
    };
    const override = buildEnvironmentVariablesOverride(event);
    expect(namesOf(override)).toEqual(
      new Set([
        'EVENT_TYPE',
        'AZURE_ORG',
        'AZURE_PROJECT',
        'CORRELATION_ID',
        'WORK_ITEM_ID',
        'WORK_ITEM_REV',
      ]),
    );
    expect(asRecord(override)).toEqual({
      EVENT_TYPE: 'workitem.updated',
      AZURE_ORG: 'contoso',
      AZURE_PROJECT: 'web-app',
      CORRELATION_ID: 'sub-abc:notif-123',
      WORK_ITEM_ID: '9001',
      WORK_ITEM_REV: '7',
    });
  });
});

describe('buildEnvironmentVariablesOverride — build variant (design 1179-1182)', () => {
  it('emits exactly { EVENT_TYPE, AZURE_ORG, AZURE_PROJECT, CORRELATION_ID, BUILD_ID, DEFINITION_NAME }', () => {
    const event: CanonicalEvent = {
      ...BASE,
      eventType: 'build.complete',
      routing: { logicalRouteId: 'build-summary' },
      resource: {
        kind: 'build',
        buildId: 555,
        definitionName: 'main-pipeline',
      },
    };
    const override = buildEnvironmentVariablesOverride(event);
    expect(namesOf(override)).toEqual(
      new Set([
        'EVENT_TYPE',
        'AZURE_ORG',
        'AZURE_PROJECT',
        'CORRELATION_ID',
        'BUILD_ID',
        'DEFINITION_NAME',
      ]),
    );
    expect(asRecord(override)).toEqual({
      EVENT_TYPE: 'build.complete',
      AZURE_ORG: 'contoso',
      AZURE_PROJECT: 'web-app',
      CORRELATION_ID: 'sub-abc:notif-123',
      BUILD_ID: '555',
      DEFINITION_NAME: 'main-pipeline',
    });
  });
});

describe('buildEnvironmentVariablesOverride — no extra keys / immutability (Req 11.4)', () => {
  it('returns a fresh array (no shared instance across calls)', () => {
    const event: CanonicalEvent = {
      ...BASE,
      eventType: 'git.pullrequest.updated',
      routing: { logicalRouteId: 'pr-review' },
      resource: {
        kind: 'pull_request',
        repositoryId: 'r',
        pullRequestId: 1,
        sourceCommit: 's',
      },
    };
    const a = buildEnvironmentVariablesOverride(event);
    const b = buildEnvironmentVariablesOverride(event);
    expect(a).not.toBe(b); // independent allocations
    expect(a).toEqual(b); // same content
  });
});
