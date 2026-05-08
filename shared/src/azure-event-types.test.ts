import { describe, expect, it } from 'vitest';
import { isAzureEventType } from './azure-event-types.js';

// Vitest guard tests for `isAzureEventType` (Requirement 2.1, 11.1).
// The supported eventType union is the immutable allowlist consumed by the
// Router's `route-table.ts` (design.md "Components and Interfaces" line 618 +
// "File Structure Plan" line 261). This test only exercises the runtime
// guard; the union shape itself is locked in by `azure-event-types.types-test.ts`.

describe('isAzureEventType (Requirement 2.1, 11.1)', () => {
  describe('returns true for known supported eventTypes', () => {
    it('accepts git.pullrequest.created', () => {
      expect(isAzureEventType('git.pullrequest.created')).toBe(true);
    });

    it('accepts git.pullrequest.updated', () => {
      expect(isAzureEventType('git.pullrequest.updated')).toBe(true);
    });

    it('accepts workitem.created', () => {
      expect(isAzureEventType('workitem.created')).toBe(true);
    });

    it('accepts workitem.updated', () => {
      expect(isAzureEventType('workitem.updated')).toBe(true);
    });

    it('accepts build.complete', () => {
      expect(isAzureEventType('build.complete')).toBe(true);
    });
  });

  describe('returns false for unknown / off-spec eventTypes', () => {
    it('rejects an empty string', () => {
      expect(isAzureEventType('')).toBe(false);
    });

    it('rejects an unsupported eventType', () => {
      expect(isAzureEventType('release.deployment.completed')).toBe(false);
    });

    it('rejects a near-miss casing variant', () => {
      // Discriminator is exact-match by design (Req 2.1: ルーティング設定が
      // 唯一の経路解決源 + コード固定 immutable map). No case folding.
      expect(isAzureEventType('Git.PullRequest.Created')).toBe(false);
    });

    it('rejects an unrelated arbitrary string', () => {
      expect(isAzureEventType('not.an.event')).toBe(false);
    });
  });

  it('narrows the type when used as a type guard', () => {
    // Compile-time intent: when `isAzureEventType(s)` is true, `s` is the
    // `AzureEventType` union. The presence of this assertion is the runtime
    // proof that the guard's predicate type wires through.
    const candidate: string = 'git.pullrequest.created';
    if (isAzureEventType(candidate)) {
      // Inside this branch, candidate is `AzureEventType` (compile-time check
      // is the test — at runtime we just confirm the value equality).
      expect(candidate).toBe('git.pullrequest.created');
    } else {
      throw new Error('expected guard to narrow on a supported eventType');
    }
  });
});
