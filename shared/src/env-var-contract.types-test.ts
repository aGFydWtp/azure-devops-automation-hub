// Type-level negative tests for the env-var contract (Requirement 6.2, 11.4).
//
// `BaseEnvVars` carries the four mandatory fields (`EVENT_TYPE`, `AZURE_ORG`,
// `AZURE_PROJECT`, `CORRELATION_ID`) defined by Requirement 6.2. The
// resource-discriminated extensions (`PullRequestEnvVars`, `WorkItemEnvVars`,
// `BuildEnvVars`) add the variant-specific keys also enumerated by
// Requirement 6.2 and design.md lines 1158-1185.
//
// This file uses `// @ts-expect-error` to confirm:
//   1. Omitting a variant-specific required field (e.g., `REPOSITORY_ID` on a
//      PullRequestEnvVars literal) is a tsc error.
//   2. Mixing keys across variants (e.g., a `WORK_ITEM_ID` on a Build literal)
//      is a tsc error.
//   3. The base mandatory fields cannot be omitted from any variant.
//
// File extension `.types-test.ts` — picked up by tsc but NOT by vitest, same
// rationale as `routing.types-test.ts`.

import type {
  BaseEnvVars,
  BuildEnvVars,
  EnvVarContract,
  PullRequestEnvVars,
  WorkItemEnvVars,
} from './env-var-contract.js';

// --- Positive controls: well-formed literals compile cleanly. ---------------

const _validBase: BaseEnvVars = {
  EVENT_TYPE: 'git.pullrequest.created',
  AZURE_ORG: 'contoso',
  AZURE_PROJECT: 'web-app',
  CORRELATION_ID: 'sub-123:notif-456',
};

const _validPr: PullRequestEnvVars = {
  EVENT_TYPE: 'git.pullrequest.created',
  AZURE_ORG: 'contoso',
  AZURE_PROJECT: 'web-app',
  CORRELATION_ID: 'sub-123:notif-456',
  REPOSITORY_ID: 'repo-uuid-1',
  PR_ID: '42',
  SOURCE_COMMIT: 'abc1234567890',
};

const _validPrWithOptional: PullRequestEnvVars = {
  EVENT_TYPE: 'git.pullrequest.created',
  AZURE_ORG: 'contoso',
  AZURE_PROJECT: 'web-app',
  CORRELATION_ID: 'sub-123:notif-456',
  REPOSITORY_ID: 'repo-uuid-1',
  PR_ID: '42',
  SOURCE_COMMIT: 'abc1234567890',
  // Optional per design.md line 1171.
  MERGE_COMMIT: 'merge-commit-sha',
};

const _validWorkItem: WorkItemEnvVars = {
  EVENT_TYPE: 'workitem.updated',
  AZURE_ORG: 'contoso',
  AZURE_PROJECT: 'web-app',
  CORRELATION_ID: 'sub-123:notif-456',
  WORK_ITEM_ID: '9001',
  WORK_ITEM_REV: '7',
};

const _validBuild: BuildEnvVars = {
  EVENT_TYPE: 'build.complete',
  AZURE_ORG: 'contoso',
  AZURE_PROJECT: 'web-app',
  CORRELATION_ID: 'sub-123:notif-456',
  BUILD_ID: '555',
  DEFINITION_NAME: 'main-pipeline',
};

// Union assignment is structurally allowed in any direction.
const _validUnionPr: EnvVarContract = _validPr;
const _validUnionWi: EnvVarContract = _validWorkItem;
const _validUnionBuild: EnvVarContract = _validBuild;

// --- Negative gate 1: PR variant requires REPOSITORY_ID, PR_ID, SOURCE_COMMIT.

// @ts-expect-error — REPOSITORY_ID is required on PullRequestEnvVars (Req 6.2).
const _missingRepoId: PullRequestEnvVars = {
  EVENT_TYPE: 'git.pullrequest.created',
  AZURE_ORG: 'contoso',
  AZURE_PROJECT: 'web-app',
  CORRELATION_ID: 'sub-123:notif-456',
  PR_ID: '42',
  SOURCE_COMMIT: 'abc1234567890',
};

// @ts-expect-error — PR_ID is required on PullRequestEnvVars.
const _missingPrId: PullRequestEnvVars = {
  EVENT_TYPE: 'git.pullrequest.created',
  AZURE_ORG: 'contoso',
  AZURE_PROJECT: 'web-app',
  CORRELATION_ID: 'sub-123:notif-456',
  REPOSITORY_ID: 'repo-uuid-1',
  SOURCE_COMMIT: 'abc1234567890',
};

// @ts-expect-error — SOURCE_COMMIT is required on PullRequestEnvVars.
const _missingSourceCommit: PullRequestEnvVars = {
  EVENT_TYPE: 'git.pullrequest.created',
  AZURE_ORG: 'contoso',
  AZURE_PROJECT: 'web-app',
  CORRELATION_ID: 'sub-123:notif-456',
  REPOSITORY_ID: 'repo-uuid-1',
  PR_ID: '42',
};

// --- Negative gate 2: WorkItem variant requires WORK_ITEM_ID + WORK_ITEM_REV.

// @ts-expect-error — WORK_ITEM_ID is required on WorkItemEnvVars (Req 6.2).
const _missingWorkItemId: WorkItemEnvVars = {
  EVENT_TYPE: 'workitem.updated',
  AZURE_ORG: 'contoso',
  AZURE_PROJECT: 'web-app',
  CORRELATION_ID: 'sub-123:notif-456',
  WORK_ITEM_REV: '7',
};

// @ts-expect-error — WORK_ITEM_REV is required on WorkItemEnvVars.
const _missingWorkItemRev: WorkItemEnvVars = {
  EVENT_TYPE: 'workitem.updated',
  AZURE_ORG: 'contoso',
  AZURE_PROJECT: 'web-app',
  CORRELATION_ID: 'sub-123:notif-456',
  WORK_ITEM_ID: '9001',
};

// --- Negative gate 3: Build variant requires BUILD_ID + DEFINITION_NAME. ----

// @ts-expect-error — BUILD_ID is required on BuildEnvVars.
const _missingBuildId: BuildEnvVars = {
  EVENT_TYPE: 'build.complete',
  AZURE_ORG: 'contoso',
  AZURE_PROJECT: 'web-app',
  CORRELATION_ID: 'sub-123:notif-456',
  DEFINITION_NAME: 'main-pipeline',
};

// @ts-expect-error — DEFINITION_NAME is required on BuildEnvVars.
const _missingDefinitionName: BuildEnvVars = {
  EVENT_TYPE: 'build.complete',
  AZURE_ORG: 'contoso',
  AZURE_PROJECT: 'web-app',
  CORRELATION_ID: 'sub-123:notif-456',
  BUILD_ID: '555',
};

// --- Negative gate 4: base mandatory fields cannot be omitted. --------------

// @ts-expect-error — EVENT_TYPE is part of BaseEnvVars and is mandatory across
// all variants (Req 6.2).
const _missingEventType: PullRequestEnvVars = {
  AZURE_ORG: 'contoso',
  AZURE_PROJECT: 'web-app',
  CORRELATION_ID: 'sub-123:notif-456',
  REPOSITORY_ID: 'repo-uuid-1',
  PR_ID: '42',
  SOURCE_COMMIT: 'abc1234567890',
};

// @ts-expect-error — CORRELATION_ID is mandatory.
const _missingCorrelationId: WorkItemEnvVars = {
  EVENT_TYPE: 'workitem.updated',
  AZURE_ORG: 'contoso',
  AZURE_PROJECT: 'web-app',
  WORK_ITEM_ID: '9001',
  WORK_ITEM_REV: '7',
};

// --- Negative gate 5: variant keys are not interchangeable. -----------------
// (variant-key mixing detected by typed-fresh-object-literal excess check.)

const _wiKeyOnBuild: BuildEnvVars = {
  EVENT_TYPE: 'build.complete',
  AZURE_ORG: 'contoso',
  AZURE_PROJECT: 'web-app',
  CORRELATION_ID: 'sub-123:notif-456',
  BUILD_ID: '555',
  DEFINITION_NAME: 'main-pipeline',
  // @ts-expect-error — `WORK_ITEM_ID` is excess on a BuildEnvVars literal.
  WORK_ITEM_ID: '9001',
};

const _prKeyOnWorkItem: WorkItemEnvVars = {
  EVENT_TYPE: 'workitem.updated',
  AZURE_ORG: 'contoso',
  AZURE_PROJECT: 'web-app',
  CORRELATION_ID: 'sub-123:notif-456',
  WORK_ITEM_ID: '9001',
  WORK_ITEM_REV: '7',
  // @ts-expect-error — `REPOSITORY_ID` is excess on a WorkItemEnvVars literal.
  REPOSITORY_ID: 'repo-uuid-1',
};

// --- Negative gate 6: env var values must be strings (CodeBuild API). -------

const _numericPrId: PullRequestEnvVars = {
  EVENT_TYPE: 'git.pullrequest.created',
  AZURE_ORG: 'contoso',
  AZURE_PROJECT: 'web-app',
  CORRELATION_ID: 'sub-123:notif-456',
  REPOSITORY_ID: 'repo-uuid-1',
  // @ts-expect-error — env var values are strings (CodeBuild
  // `environmentVariablesOverride` value field is a string).
  PR_ID: 42,
  SOURCE_COMMIT: 'abc1234567890',
};

// Reference all locals so noUnusedLocals would not red-herring this file. The
// values exist only for their type-checking side effects.
export type _EnvVarContractTypeTestExports = [
  typeof _validBase,
  typeof _validPr,
  typeof _validPrWithOptional,
  typeof _validWorkItem,
  typeof _validBuild,
  typeof _validUnionPr,
  typeof _validUnionWi,
  typeof _validUnionBuild,
  typeof _missingRepoId,
  typeof _missingPrId,
  typeof _missingSourceCommit,
  typeof _missingWorkItemId,
  typeof _missingWorkItemRev,
  typeof _missingBuildId,
  typeof _missingDefinitionName,
  typeof _missingEventType,
  typeof _missingCorrelationId,
  typeof _wiKeyOnBuild,
  typeof _prKeyOnWorkItem,
  typeof _numericPrId,
];
