import { describe, expect, it } from 'vitest';
import { type CodeBuildEnvVar, derivePublisherSource, enrichBuildEnvVars } from './enrich.js';

describe('enrichBuildEnvVars', () => {
  const fullEnvVars: CodeBuildEnvVar[] = [
    { name: 'CORRELATION_ID', value: 'corr-123' },
    { name: 'EVENT_TYPE', value: 'git.pullrequest.created' },
    { name: 'AZURE_ORG', value: 'my-org' },
    { name: 'AZURE_PROJECT', value: 'my-project' },
    { name: 'REPOSITORY_ID', value: 'repo-uuid-1' },
    { name: 'PR_ID', value: '42' },
    { name: 'SOURCE_COMMIT', value: 'abc123def' },
  ];

  it('(a) returns enrichmentMode "full" when all 7 required fields are present', () => {
    const result = enrichBuildEnvVars(fullEnvVars, 'pr-review-runner-dev');
    expect(result).toEqual({
      correlationId: 'corr-123',
      eventType: 'git.pullrequest.created',
      organization: 'my-org',
      project: 'my-project',
      repositoryId: 'repo-uuid-1',
      pullRequestId: '42',
      sourceCommit: 'abc123def',
      enrichmentMode: 'full',
    });
  });

  it('(b) marks correlationId "unknown" and enrichmentMode "fallback" when CORRELATION_ID is missing', () => {
    const envVars = fullEnvVars.filter((ev) => ev.name !== 'CORRELATION_ID');
    const result = enrichBuildEnvVars(envVars, 'pr-review-runner-dev');
    expect(result.correlationId).toBe('unknown');
    expect(result.enrichmentMode).toBe('fallback');
    // Other fields should still be enriched
    expect(result.eventType).toBe('git.pullrequest.created');
    expect(result.organization).toBe('my-org');
  });

  it('(c) adopts the first value when duplicate envVar names are present', () => {
    const dupEnvVars: CodeBuildEnvVar[] = [
      { name: 'CORRELATION_ID', value: 'first-value' },
      { name: 'CORRELATION_ID', value: 'second-value' },
      { name: 'EVENT_TYPE', value: 'git.pullrequest.created' },
      { name: 'AZURE_ORG', value: 'my-org' },
      { name: 'AZURE_PROJECT', value: 'my-project' },
      { name: 'REPOSITORY_ID', value: 'repo-uuid-1' },
      { name: 'PR_ID', value: '42' },
      { name: 'SOURCE_COMMIT', value: 'abc123def' },
    ];
    const result = enrichBuildEnvVars(dupEnvVars, 'pr-review-runner-dev');
    expect(result.correlationId).toBe('first-value');
    expect(result.enrichmentMode).toBe('full');
  });

  it('(d) returns all 7 fields "unknown" and enrichmentMode "fallback" when envVars is empty', () => {
    const result = enrichBuildEnvVars([], 'pr-review-runner-dev');
    expect(result).toEqual({
      correlationId: 'unknown',
      eventType: 'unknown',
      organization: 'unknown',
      project: 'unknown',
      repositoryId: 'unknown',
      pullRequestId: 'unknown',
      sourceCommit: 'unknown',
      enrichmentMode: 'fallback',
    });
  });

  it('does not mutate the input envVars array', () => {
    const input: CodeBuildEnvVar[] = [...fullEnvVars];
    const snapshot = JSON.stringify(input);
    enrichBuildEnvVars(input, 'pr-review-runner-dev');
    expect(JSON.stringify(input)).toBe(snapshot);
  });
});

describe('derivePublisherSource', () => {
  it('(e) maps "pr-review-runner-dev" to "pr-review-worker"', () => {
    expect(derivePublisherSource('pr-review-runner-dev')).toBe('pr-review-worker');
  });

  it('(f) maps unknown project to "codebuild-failure-notifier (unknown-worker)"', () => {
    expect(derivePublisherSource('unknown-runner-dev')).toBe(
      'codebuild-failure-notifier (unknown-worker)',
    );
  });

  it('(g) maps "pr-review-runner-prod" to "pr-review-worker" (env suffix independent)', () => {
    expect(derivePublisherSource('pr-review-runner-prod')).toBe('pr-review-worker');
  });
});
