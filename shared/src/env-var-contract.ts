/**
 * CodeBuild environment variable contract (Requirement 6.2, 11.4).
 *
 * Authoritative shape: `.kiro/specs/event-router-platform/design.md`
 * "Environment Variable Contract" (lines 1156-1188).
 *
 * Dispatcher (`lambda/dispatcher/src/start-build.ts`, Phase 4 task) constructs
 * one of these variants from the SQS-delivered `CanonicalEvent` and passes
 * the resulting key/value pairs as `environmentVariablesOverride` to
 * CodeBuild `StartBuild`. The `resource.kind` discriminator on
 * `CanonicalEvent` selects which variant is built.
 *
 * **Backward-compat contract (Req 11.4)**: existing variant fields must not
 * be removed or renamed without bumping the worker-side handshake. New
 * optional fields are additive; new required fields require a coordinated
 * worker-spec rollout.
 *
 * **No `any`** — every field is `string` (CodeBuild
 * `EnvironmentVariable.value` is a string per AWS SDK type). Numeric
 * resource IDs (e.g., PR `pullRequestId`, Work Item `workItemId`) are
 * stringified by the Dispatcher when building env vars.
 */

/**
 * Mandatory env vars set on every CodeBuild invocation regardless of variant
 * (Req 6.2: `EVENT_TYPE`, `AZURE_ORG`, `AZURE_PROJECT`, `CORRELATION_ID`).
 */
export interface BaseEnvVars {
  EVENT_TYPE: string;
  AZURE_ORG: string;
  AZURE_PROJECT: string;
  CORRELATION_ID: string;
}

/**
 * PR variant env vars (Req 6.2: `REPOSITORY_ID`, `PR_ID`, `SOURCE_COMMIT`
 * are required; `MERGE_COMMIT` is optional per design.md line 1171).
 *
 * Built from the `pull_request` discriminator branch of CanonicalEvent.resource.
 */
export interface PullRequestEnvVars extends BaseEnvVars {
  REPOSITORY_ID: string;
  PR_ID: string;
  SOURCE_COMMIT: string;
  MERGE_COMMIT?: string;
}

/**
 * Work Item variant env vars (Req 6.2: `WORK_ITEM_ID` + `WORK_ITEM_REV`).
 *
 * Built from the `work_item` discriminator branch of CanonicalEvent.resource.
 */
export interface WorkItemEnvVars extends BaseEnvVars {
  WORK_ITEM_ID: string;
  WORK_ITEM_REV: string;
}

/**
 * Build variant env vars (design.md line 1179-1182: `BUILD_ID` +
 * `DEFINITION_NAME`, derivable from CanonicalEvent.resource).
 *
 * Built from the `build` discriminator branch of CanonicalEvent.resource.
 */
export interface BuildEnvVars extends BaseEnvVars {
  BUILD_ID: string;
  DEFINITION_NAME: string;
}

/**
 * Discriminator-shaped union of all variant env-var shapes
 * (design.md line 1184: `CodeBuildEnvVars`). The Dispatcher's
 * `start-build.ts` branches on `CanonicalEvent.resource.kind` and emits
 * exactly one of these variants.
 *
 * Exported under both names — `EnvVarContract` matches the task wording in
 * `tasks.md` task 1.3, `CodeBuildEnvVars` matches the design.md identifier.
 */
export type EnvVarContract = PullRequestEnvVars | WorkItemEnvVars | BuildEnvVars;

/**
 * Alias matching design.md line 1184 (`CodeBuildEnvVars`). Provided for
 * spec-reference symmetry; new code should prefer `EnvVarContract`.
 */
export type CodeBuildEnvVars = EnvVarContract;
