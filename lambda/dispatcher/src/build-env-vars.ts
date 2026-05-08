// Derive CodeBuild `environmentVariablesOverride` from `CanonicalEvent`.
//
// Requirements covered: 3.4, 6.2, 11.4
// Boundary: lambda/dispatcher/build-env-vars (task 3.6 helper)
//
// Spec anchors:
// - design.md "Environment Variable Contract" lines 1156-1188:
//   `BaseEnvVars` = { EVENT_TYPE, CORRELATION_ID, AZURE_ORG, AZURE_PROJECT };
//   variant union over `CanonicalEvent.resource.kind`:
//     - `pull_request` → REPOSITORY_ID + PR_ID + SOURCE_COMMIT (+ MERGE_COMMIT?)
//     - `work_item`    → WORK_ITEM_ID + WORK_ITEM_REV
//     - `build`        → BUILD_ID + DEFINITION_NAME
// - design.md line 1187: `start-build.ts` constructs one of these variants
//   from CanonicalEvent. (Task 3.6 isolates the construction into this
//   helper module so the dispatcher handler can call it cleanly without
//   widening start-build's surface.)
// - requirements.md 3.4: 上書きパラメータを `projectName` (IaC 固定値) と
//   `environmentVariablesOverride` (env vars のみ) に限定する。
// - requirements.md 6.2: 起動するジョブに対し、最低限以下の環境変数を渡す:
//   `EVENT_TYPE`, `AZURE_ORG`, `AZURE_PROJECT`, `CORRELATION_ID`、および
//   payload に応じたリソース ID。
// - requirements.md 11.4: 既存の `eventType` への Worker 追加・差し替えで、
//   共通メッセージスキーマや環境変数規約の後方互換を破壊しない (the test
//   file pins per-variant key sets so any drift surfaces as a test failure).

import type { CanonicalEvent } from '@event-router/shared';

/**
 * Single env-var entry shape — the SDK-shape `EnvironmentVariable` element
 * passed to CodeBuild `StartBuild`'s `environmentVariablesOverride`.
 *
 * The `type` literal is pinned to `"PLAINTEXT"` exclusively. Allowing
 * `"PARAMETER_STORE"` / `"SECRETS_MANAGER"` here would let webhook payloads
 * steer the worker to attacker-controlled SSM/Secrets values, weakening
 * Req 3.3 (no payload-driven configuration). The same pin lives on
 * `start-build.ts:StartBuildParams` (design.md line 805).
 */
export interface OverrideEntry {
  readonly name: string;
  readonly value: string;
  readonly type: 'PLAINTEXT';
}

/**
 * Build the SDK-shape `environmentVariablesOverride` array for the given
 * canonical event.
 *
 * The output ordering is deterministic — base vars first, then variant-
 * specific vars in the order they appear in the design.md spec text — so
 * `start-build.ts` produces a stable input for `aws-sdk-client-mock`
 * inspection in tests. Numeric resource ids (`pullRequestId`, `workItemId`,
 * `revision`, `buildId`) are stringified at this boundary, per the
 * `BaseEnvVars`/variant interfaces in `shared/env-var-contract.ts` (every
 * field is `string`).
 *
 * Returns a fresh array on every call (no shared instance) so a downstream
 * caller mutating the result cannot bleed across invocations.
 */
export function buildEnvironmentVariablesOverride(event: CanonicalEvent): OverrideEntry[] {
  // Base vars are common to every variant (design.md line 1160-1165).
  const base: OverrideEntry[] = [
    { name: 'EVENT_TYPE', value: event.eventType, type: 'PLAINTEXT' },
    { name: 'AZURE_ORG', value: event.organization, type: 'PLAINTEXT' },
    { name: 'AZURE_PROJECT', value: event.project, type: 'PLAINTEXT' },
    { name: 'CORRELATION_ID', value: event.correlationId, type: 'PLAINTEXT' },
  ];

  // Variant-specific vars are appended in design.md spec text order. The
  // discriminated union on `resource.kind` is exhaustively covered; an
  // unknown kind would be a Router-side parse error before the message
  // reaches this helper.
  const r = event.resource;
  switch (r.kind) {
    case 'pull_request': {
      const variant: OverrideEntry[] = [
        { name: 'REPOSITORY_ID', value: r.repositoryId, type: 'PLAINTEXT' },
        { name: 'PR_ID', value: String(r.pullRequestId), type: 'PLAINTEXT' },
        { name: 'SOURCE_COMMIT', value: r.sourceCommit, type: 'PLAINTEXT' },
      ];
      // MERGE_COMMIT is conditional per design.md line 1171 — only when
      // the canonical event has it (i.e., post-merge events).
      if (r.mergeCommitId !== undefined) {
        variant.push({ name: 'MERGE_COMMIT', value: r.mergeCommitId, type: 'PLAINTEXT' });
      }
      return [...base, ...variant];
    }
    case 'work_item': {
      return [
        ...base,
        { name: 'WORK_ITEM_ID', value: String(r.workItemId), type: 'PLAINTEXT' },
        { name: 'WORK_ITEM_REV', value: String(r.revision), type: 'PLAINTEXT' },
      ];
    }
    case 'build': {
      return [
        ...base,
        { name: 'BUILD_ID', value: String(r.buildId), type: 'PLAINTEXT' },
        { name: 'DEFINITION_NAME', value: r.definitionName, type: 'PLAINTEXT' },
      ];
    }
  }
}
