import { describe, expect, it } from 'vitest';
import { CanonicalEvent } from './canonical-event.js';

// Well-formed fixtures for each resource discriminator. These represent the SQS
// message body shape that Router emits and Dispatcher consumes (design.md
// "Data Models" → "Canonical Event Schema", lines 1074-1093).
//
// Observable redirect: the missing-subscriptionId/notificationId parse-fail
// observable from tasks.md task 1.2 is implemented in Router task 2.2
// (`correlation.test.ts` for `deriveCorrelationId` undefined return) and
// Router task 2.3 (`normalize-azure-event.test.ts` for the zod-fail / HTTP
// 400 path). The raw subscriptionId/notificationId are Router-input-plane
// fields and are NOT retained on CanonicalEvent — only the joined
// `correlationId` flows downstream (design.md line 1206 / 1261).

const baseFields = {
  schemaVersion: '1' as const,
  correlationId: 'sub-123:notif-456',
  traceId: '550e8400-e29b-41d4-a716-446655440000',
  organization: 'contoso',
  project: 'web-app',
  receivedAt: '2026-05-08T12:34:56.000Z',
  routing: {
    logicalRouteId: 'pr-review',
  },
};

const validPullRequestFixture = {
  ...baseFields,
  eventType: 'git.pullrequest.created',
  resource: {
    kind: 'pull_request' as const,
    repositoryId: 'repo-uuid-1',
    pullRequestId: 42,
    sourceCommit: 'abc1234567890',
  },
};

const validWorkItemFixture = {
  ...baseFields,
  eventType: 'workitem.updated',
  resource: {
    kind: 'work_item' as const,
    workItemId: 9001,
    revision: 7,
  },
};

const validBuildFixture = {
  ...baseFields,
  eventType: 'build.complete',
  resource: {
    kind: 'build' as const,
    buildId: 555,
    definitionName: 'main-pipeline',
  },
};

describe('CanonicalEvent zod schema (Requirement 2.2 / 11.3 / 11.4)', () => {
  describe('happy paths — well-formed fixtures parse successfully', () => {
    it('parses a well-formed PullRequest fixture', () => {
      const result = CanonicalEvent.safeParse(validPullRequestFixture);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.resource.kind).toBe('pull_request');
        expect(result.data.schemaVersion).toBe('1');
      }
    });

    it('parses a well-formed WorkItem fixture', () => {
      const result = CanonicalEvent.safeParse(validWorkItemFixture);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.resource.kind).toBe('work_item');
      }
    });

    it('parses a well-formed Build fixture', () => {
      const result = CanonicalEvent.safeParse(validBuildFixture);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.resource.kind).toBe('build');
      }
    });
  });

  describe('schemaVersion versioning (Requirement 11.4 — backward-compat break detection)', () => {
    it('rejects a fixture with schemaVersion: "2" (forward-compat breakage)', () => {
      const fixture = { ...validPullRequestFixture, schemaVersion: '2' };
      const result = CanonicalEvent.safeParse(fixture);
      expect(result.success).toBe(false);
    });

    it('rejects a fixture missing schemaVersion entirely', () => {
      const { schemaVersion: _omit, ...rest } = validPullRequestFixture;
      const result = CanonicalEvent.safeParse(rest);
      expect(result.success).toBe(false);
    });
  });

  describe('discriminated union on resource.kind (Requirement 11.3)', () => {
    it('rejects an unknown resource.kind discriminator', () => {
      const fixture = {
        ...validPullRequestFixture,
        resource: {
          kind: 'release',
          someField: 'whatever',
        },
      };
      const result = CanonicalEvent.safeParse(fixture);
      expect(result.success).toBe(false);
    });

    it('rejects a PullRequest variant missing required pullRequestId', () => {
      const fixture = {
        ...validPullRequestFixture,
        resource: {
          kind: 'pull_request' as const,
          repositoryId: 'repo-uuid-1',
          sourceCommit: 'abc1234567890',
        },
      };
      const result = CanonicalEvent.safeParse(fixture);
      expect(result.success).toBe(false);
    });

    it('rejects a WorkItem variant missing required revision', () => {
      const fixture = {
        ...validWorkItemFixture,
        resource: {
          kind: 'work_item' as const,
          workItemId: 9001,
        },
      };
      const result = CanonicalEvent.safeParse(fixture);
      expect(result.success).toBe(false);
    });

    it('rejects a Build variant missing required definitionName', () => {
      const fixture = {
        ...validBuildFixture,
        resource: {
          kind: 'build' as const,
          buildId: 555,
        },
      };
      const result = CanonicalEvent.safeParse(fixture);
      expect(result.success).toBe(false);
    });
  });

  describe('correlationId / traceId / routing.logicalRouteId fixed validation', () => {
    it('rejects an empty correlationId', () => {
      const fixture = { ...validPullRequestFixture, correlationId: '' };
      const result = CanonicalEvent.safeParse(fixture);
      expect(result.success).toBe(false);
    });

    it('rejects a non-UUID traceId', () => {
      const fixture = { ...validPullRequestFixture, traceId: 'not-a-uuid' };
      const result = CanonicalEvent.safeParse(fixture);
      expect(result.success).toBe(false);
    });

    it('rejects an empty routing.logicalRouteId', () => {
      const fixture = {
        ...validPullRequestFixture,
        routing: { logicalRouteId: '' },
      };
      const result = CanonicalEvent.safeParse(fixture);
      expect(result.success).toBe(false);
    });
  });
});
