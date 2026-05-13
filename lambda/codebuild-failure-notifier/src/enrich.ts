// Pure enrichment helpers for the codebuild-failure-notifier (basaba hand-off Lambda).
//
// `enrichBuildEnvVars` extracts the 7 required correlation fields from the
// CodeBuild build's environment variables and reports whether all of them were
// present (`'full'`) or any were missing (`'fallback'`). Missing fields are
// replaced with the literal string `'unknown'` so downstream SNS publishers
// always have a populated payload.
//
// `derivePublisherSource` maps a CodeBuild project name to the logical
// publisher source string that downstream consumers use to attribute the
// failure. Phase 2 maintainers add new worker mappings here.

/** CodeBuild EnvironmentVariable wire shape. */
export interface CodeBuildEnvVar {
  readonly name: string;
  readonly value: string;
  readonly type?: string;
}

/** Enriched correlation fields extracted from CodeBuild env vars. */
export interface EnrichedFields {
  readonly correlationId: string;
  readonly eventType: string;
  readonly organization: string; // from AZURE_ORG
  readonly project: string; // from AZURE_PROJECT
  readonly repositoryId: string;
  readonly pullRequestId: string; // string, not number, for SNS publish
  readonly sourceCommit: string;
  readonly enrichmentMode: 'full' | 'fallback';
}

const REQUIRED_FIELDS = [
  'CORRELATION_ID',
  'EVENT_TYPE',
  'AZURE_ORG',
  'AZURE_PROJECT',
  'REPOSITORY_ID',
  'PR_ID',
  'SOURCE_COMMIT',
] as const;

/**
 * Build an enriched fields object from a CodeBuild env var array.
 *
 * - Pure: does not mutate the input array.
 * - Duplicate env var names: the first occurrence wins.
 * - Missing fields are replaced with `'unknown'`.
 * - `enrichmentMode` is `'full'` only when every required field is present
 *   with a non-empty value; otherwise `'fallback'`.
 *
 * @param envVars CodeBuild env var array (treated as read-only).
 * @param _projectName Reserved for future use; not currently consumed.
 */
export function enrichBuildEnvVars(
  envVars: readonly CodeBuildEnvVar[],
  _projectName: string,
): EnrichedFields {
  const map = new Map<string, string>();
  for (const ev of envVars) {
    if (!map.has(ev.name)) {
      map.set(ev.name, ev.value);
    }
  }

  const extract = (name: string): string => map.get(name) ?? 'unknown';

  const allPresent = REQUIRED_FIELDS.every((f) => {
    const v = map.get(f);
    return v !== undefined && v !== '';
  });

  return {
    correlationId: extract('CORRELATION_ID'),
    eventType: extract('EVENT_TYPE'),
    organization: extract('AZURE_ORG'),
    project: extract('AZURE_PROJECT'),
    repositoryId: extract('REPOSITORY_ID'),
    pullRequestId: extract('PR_ID'),
    sourceCommit: extract('SOURCE_COMMIT'),
    enrichmentMode: allPresent ? 'full' : 'fallback',
  };
}

/**
 * Map a CodeBuild project name to the logical publisher source.
 *
 * - `pr-review-runner-*` (any env suffix) → `'pr-review-worker'`
 * - anything else → `'codebuild-failure-notifier (unknown-worker)'`
 *
 * Phase 2: when a new worker is added, append a new mapping here.
 */
export function derivePublisherSource(projectName: string): string {
  if (projectName.startsWith('pr-review-runner-')) {
    return 'pr-review-worker';
  }
  // Phase 2: add new worker mappings here.
  return 'codebuild-failure-notifier (unknown-worker)';
}
