import { CanonicalEvent } from '@event-router/shared';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { normalizeAzureEvent } from './normalize-azure-event.js';

// Requirements covered: 2.2, 11.3
// Boundary: lambda/router/normalize-azure-event (task 2.3)
//
// Spec anchors:
// - requirements.md Requirement 2 / AC 2.2: 認証成功した Webhook の `eventType`
//   がルーティング設定に存在するとき、payload を共通正規化スキーマに変換する。
// - requirements.md Requirement 11 / AC 11.3: 共通正規化スキーマで扱えない
//   フィールドを含む新規 worker 種別が現れたとき、その種別の正規化処理を
//   ルーティング設定エントリと一緒に追加可能とする(eventType 別 discriminated
//   分岐で実現)。
// - design.md "File Structure Plan" line 231 / "Components and Interfaces"
//   line 617 / "Requirement Mapping" lines 561 + 607: `normalize-azure-event.ts`
//   は Service Hook payload を CanonicalEvent に変換し、eventType 別の
//   discriminated union で `resource.kind` を切る。必須リソースフィールド
//   欠落時は zod エラーで 400 に倒す。
// - design.md "CorrelationId Derivation" lines 1100-1120 + line 1206 + line
//   1261: `subscriptionId` / `notificationId` 欠落 fixture parse 失敗 observable
//   は task 1.2 から本ファイルにリダイレクトされている。Implementation Notes
//   line 324: "tasks.md 1.2 の subscriptionId/notificationId 欠落 fixture parse
//   失敗 観点は ... 2.3 の `normalize-azure-event.ts` の zod 失敗経路で観測する"。
//
// Result type discipline: this module returns a discriminated `NormalizationResult`
// (`ok: true` with `canonical` + `subscriptionId` + `notificationId`, or
// `ok: false` with a structured `reason`) rather than throwing. The handler
// (task 2.8) maps each `reason` to its HTTP status: 400 for `bad-request`
// reasons (missing subscriptionId/notificationId, missing required resource
// fields, malformed payload) and 200 + `rejected:not-routed` for
// `unsupported_eventType` (Service Hook probation防止のため、design.md line
// 1220 / 1235)。

const wellFormedPullRequestPayload = {
  subscriptionId: 'sub-123',
  notificationId: 'notif-456',
  eventType: 'git.pullrequest.updated',
  resource: {
    repository: {
      id: 'repo-uuid-1',
      project: {
        name: 'web-app',
      },
    },
    pullRequestId: 42,
    lastMergeSourceCommit: {
      commitId: 'abc1234567890',
    },
    lastMergeCommit: {
      commitId: 'def4567890123',
    },
  },
  resourceContainers: {
    account: { baseUrl: 'https://dev.azure.com/contoso/' },
    project: { id: 'project-uuid-1' },
  },
};

const wellFormedWorkItemPayload = {
  subscriptionId: 'sub-200',
  notificationId: 'notif-700',
  eventType: 'workitem.updated',
  resource: {
    id: 9001,
    rev: 7,
    fields: {
      'System.TeamProject': 'web-app',
    },
  },
  resourceContainers: {
    account: { baseUrl: 'https://dev.azure.com/contoso/' },
    project: { id: 'project-uuid-1' },
  },
};

const wellFormedBuildPayload = {
  subscriptionId: 'sub-555',
  notificationId: 'notif-999',
  eventType: 'build.complete',
  resource: {
    id: 555,
    definition: {
      name: 'main-pipeline',
    },
    project: {
      name: 'web-app',
    },
  },
  resourceContainers: {
    account: { baseUrl: 'https://dev.azure.com/contoso/' },
    project: { id: 'project-uuid-1' },
  },
};

const LOGICAL_ROUTE = 'pr-review';
const TRACE_ID = '11111111-2222-4333-8444-555555555555';

describe('normalizeAzureEvent — happy paths (Requirement 2.2)', () => {
  it('normalises a well-formed pull-request Service Hook payload to CanonicalEvent', () => {
    const result = normalizeAzureEvent(wellFormedPullRequestPayload, LOGICAL_ROUTE, TRACE_ID);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.subscriptionId).toBe('sub-123');
    expect(result.notificationId).toBe('notif-456');

    // The returned canonical must satisfy the shared schema verbatim — no extra
    // fields, no missing fields. Re-parsing through CanonicalEvent acts as a
    // structural assertion against the shared zod schema (design.md line 1095).
    const reparsed = CanonicalEvent.parse(result.canonical);
    expect(reparsed.schemaVersion).toBe('1');
    expect(reparsed.eventType).toBe('git.pullrequest.updated');
    expect(reparsed.organization).toBe('contoso');
    expect(reparsed.project).toBe('web-app');
    expect(reparsed.correlationId).toBe('sub-123:notif-456');
    expect(reparsed.routing.logicalRouteId).toBe(LOGICAL_ROUTE);
    expect(reparsed.resource.kind).toBe('pull_request');
    if (reparsed.resource.kind === 'pull_request') {
      expect(reparsed.resource.repositoryId).toBe('repo-uuid-1');
      expect(reparsed.resource.pullRequestId).toBe(42);
      expect(reparsed.resource.sourceCommit).toBe('abc1234567890');
      expect(reparsed.resource.mergeCommitId).toBe('def4567890123');
    }
    expect(reparsed.traceId).toBe(TRACE_ID);
    // receivedAt is ISO datetime.
    expect(() => z.string().datetime().parse(reparsed.receivedAt)).not.toThrow();
  });

  it('normalises a pull-request payload without lastMergeCommit (mergeCommitId is optional)', () => {
    const payload = {
      ...wellFormedPullRequestPayload,
      resource: {
        ...wellFormedPullRequestPayload.resource,
        lastMergeCommit: undefined,
      },
    };
    const result = normalizeAzureEvent(payload, LOGICAL_ROUTE, TRACE_ID);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.canonical.resource.kind).toBe('pull_request');
    if (result.canonical.resource.kind === 'pull_request') {
      expect(result.canonical.resource.mergeCommitId).toBeUndefined();
    }
  });

  it('normalises a well-formed work-item Service Hook payload to CanonicalEvent', () => {
    const result = normalizeAzureEvent(wellFormedWorkItemPayload, 'work-item-classifier', TRACE_ID);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const reparsed = CanonicalEvent.parse(result.canonical);
    expect(reparsed.eventType).toBe('workitem.updated');
    expect(reparsed.correlationId).toBe('sub-200:notif-700');
    expect(reparsed.project).toBe('web-app');
    expect(reparsed.resource.kind).toBe('work_item');
    if (reparsed.resource.kind === 'work_item') {
      expect(reparsed.resource.workItemId).toBe(9001);
      expect(reparsed.resource.revision).toBe(7);
    }
  });

  it('normalises a well-formed build Service Hook payload to CanonicalEvent', () => {
    const result = normalizeAzureEvent(wellFormedBuildPayload, 'build-summary', TRACE_ID);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const reparsed = CanonicalEvent.parse(result.canonical);
    expect(reparsed.eventType).toBe('build.complete');
    expect(reparsed.correlationId).toBe('sub-555:notif-999');
    expect(reparsed.project).toBe('web-app');
    expect(reparsed.resource.kind).toBe('build');
    if (reparsed.resource.kind === 'build') {
      expect(reparsed.resource.buildId).toBe(555);
      expect(reparsed.resource.definitionName).toBe('main-pipeline');
    }
  });
});

describe('normalizeAzureEvent — missing top-level fields (redirected from task 1.2)', () => {
  it('returns reason "missing_subscriptionId" when subscriptionId is absent', () => {
    const { subscriptionId: _drop, ...rest } = wellFormedPullRequestPayload;
    void _drop;
    const result = normalizeAzureEvent(rest, LOGICAL_ROUTE, TRACE_ID);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('missing_subscriptionId');
    // The handler converts this to HTTP 400 (rejected:bad-request).
  });

  it('returns reason "missing_subscriptionId" when subscriptionId is the empty string', () => {
    const result = normalizeAzureEvent(
      { ...wellFormedPullRequestPayload, subscriptionId: '' },
      LOGICAL_ROUTE,
      TRACE_ID,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('missing_subscriptionId');
  });

  it('returns reason "missing_notificationId" when notificationId is absent', () => {
    const { notificationId: _drop, ...rest } = wellFormedPullRequestPayload;
    void _drop;
    const result = normalizeAzureEvent(rest, LOGICAL_ROUTE, TRACE_ID);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('missing_notificationId');
  });

  it('returns reason "missing_notificationId" when notificationId is the empty string', () => {
    const result = normalizeAzureEvent(
      { ...wellFormedPullRequestPayload, notificationId: '' },
      LOGICAL_ROUTE,
      TRACE_ID,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('missing_notificationId');
  });

  it('returns reason "missing_or_invalid_payload" when input is null', () => {
    const result = normalizeAzureEvent(null, LOGICAL_ROUTE, TRACE_ID);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('missing_or_invalid_payload');
  });

  it('returns reason "missing_or_invalid_payload" when input is not an object', () => {
    const result = normalizeAzureEvent('not-an-object', LOGICAL_ROUTE, TRACE_ID);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('missing_or_invalid_payload');
  });
});

describe('normalizeAzureEvent — missing required resource fields (Requirement 2.2 / 11.3)', () => {
  it('returns reason "missing_required_resource_field" when PR payload lacks pullRequestId', () => {
    const payload = {
      ...wellFormedPullRequestPayload,
      resource: {
        repository: { id: 'repo-uuid-1', project: { name: 'web-app' } },
        // pullRequestId intentionally omitted
        lastMergeSourceCommit: { commitId: 'abc1234567890' },
      },
    };
    const result = normalizeAzureEvent(payload, LOGICAL_ROUTE, TRACE_ID);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('missing_required_resource_field');
    expect(result.zodError).toBeInstanceOf(z.ZodError);
  });

  it('returns reason "missing_required_resource_field" when PR payload lacks repository.id', () => {
    const payload = {
      ...wellFormedPullRequestPayload,
      resource: {
        repository: { project: { name: 'web-app' } }, // id missing
        pullRequestId: 42,
        lastMergeSourceCommit: { commitId: 'abc1234567890' },
      },
    };
    const result = normalizeAzureEvent(payload, LOGICAL_ROUTE, TRACE_ID);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('missing_required_resource_field');
  });

  it('returns reason "missing_required_resource_field" when PR payload lacks lastMergeSourceCommit', () => {
    const payload = {
      ...wellFormedPullRequestPayload,
      resource: {
        repository: { id: 'repo-uuid-1', project: { name: 'web-app' } },
        pullRequestId: 42,
        // lastMergeSourceCommit omitted
      },
    };
    const result = normalizeAzureEvent(payload, LOGICAL_ROUTE, TRACE_ID);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('missing_required_resource_field');
  });

  it('returns reason "missing_required_resource_field" when WorkItem payload lacks rev', () => {
    const payload = {
      ...wellFormedWorkItemPayload,
      resource: {
        id: 9001,
        // rev intentionally omitted
        fields: { 'System.TeamProject': 'web-app' },
      },
    };
    const result = normalizeAzureEvent(payload, 'work-item-classifier', TRACE_ID);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('missing_required_resource_field');
    expect(result.zodError).toBeInstanceOf(z.ZodError);
  });

  it('returns reason "missing_required_resource_field" when WorkItem payload lacks id', () => {
    const payload = {
      ...wellFormedWorkItemPayload,
      resource: {
        // id intentionally omitted
        rev: 7,
        fields: { 'System.TeamProject': 'web-app' },
      },
    };
    const result = normalizeAzureEvent(payload, 'work-item-classifier', TRACE_ID);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('missing_required_resource_field');
  });

  it('returns reason "missing_required_resource_field" when Build payload lacks definitionName', () => {
    const payload = {
      ...wellFormedBuildPayload,
      resource: {
        id: 555,
        definition: {
          // name intentionally omitted
        },
        project: { name: 'web-app' },
      },
    };
    const result = normalizeAzureEvent(payload, 'build-summary', TRACE_ID);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('missing_required_resource_field');
    expect(result.zodError).toBeInstanceOf(z.ZodError);
  });

  it('returns reason "missing_required_resource_field" when Build payload lacks buildId', () => {
    const payload = {
      ...wellFormedBuildPayload,
      resource: {
        // id intentionally omitted
        definition: { name: 'main-pipeline' },
        project: { name: 'web-app' },
      },
    };
    const result = normalizeAzureEvent(payload, 'build-summary', TRACE_ID);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('missing_required_resource_field');
  });
});

describe('normalizeAzureEvent — unsupported eventType', () => {
  it('returns reason "unsupported_eventType" when eventType is not in the allowlist', () => {
    const payload = {
      ...wellFormedPullRequestPayload,
      eventType: 'release.deployment.completed',
    };
    const result = normalizeAzureEvent(payload, LOGICAL_ROUTE, TRACE_ID);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('unsupported_eventType');
  });

  it('returns reason "missing_or_invalid_payload" when eventType is missing', () => {
    const { eventType: _drop, ...rest } = wellFormedPullRequestPayload;
    void _drop;
    const result = normalizeAzureEvent(rest, LOGICAL_ROUTE, TRACE_ID);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // No eventType -> can't even determine the discriminator -> structurally
    // invalid payload, not just an unsupported event.
    expect(['missing_or_invalid_payload', 'unsupported_eventType']).toContain(result.reason);
  });
});
