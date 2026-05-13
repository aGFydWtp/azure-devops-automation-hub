// Parse the CodeBuild environment into a strongly-typed
// `ValidatedWorkerInput`. This module is the single ingress boundary for the
// pr-review worker: it pins the env-var contract the Dispatcher emits
// (see `lambda/dispatcher/src/build-env-vars.ts`) and guarantees that
// downstream modules (deadline guard task 2.3, Azure DevOps fetch tasks 3.x,
// Claude review task 4.x) operate on a fully-validated value rather than
// raw `process.env`.
//
// Requirements covered: 1.5, 2.1, 2.2, 2.3
// Boundary: workers/pr-review/env-validator (task 2.1)
//
// Spec anchors:
// - requirements.md Req 1.5: 5-minute deadline. `CODEBUILD_START_TIME` is
//   parsed here as a positive integer Unix ms epoch so the deadline guard
//   (task 2.3) consumes a typed number, not a string.
// - requirements.md Req 2.1: `EVENT_TYPE`, `AZURE_ORG`, `AZURE_PROJECT`,
//   `CORRELATION_ID`, `REPOSITORY_ID`, `PR_ID`, `SOURCE_COMMIT` are required
//   inputs. Worker MUST NOT start when any is missing.
// - requirements.md Req 2.2: On missing required env vars, log the field
//   names and exit non-zero before any Azure DevOps / Claude API call. The
//   handler (task 2.5) performs the structured log + non-zero exit; this
//   module surfaces the missing/invalid field detail via `EnvValidationError`.
// - requirements.md Req 2.3: `MERGE_COMMIT` is optional auxiliary diff info.
//
// Design notes:
// - We deliberately do NOT use `z.coerce.number()` for PR_ID /
//   CODEBUILD_START_TIME. `Number(...)` coercion accepts whitespace, the
//   empty string (→ 0), and decimals, none of which we want to silently
//   accept for these fields. Instead we accept a string, then validate that
//   it is a non-negative-prefixed positive integer via a `refine` step.
// - We collect ALL missing/invalid fields before throwing (no
//   short-circuit). The handler logs the full set in one structured event
//   so operators can fix every misconfiguration in a single
//   redeploy/restart cycle.
// - We never mutate the input `env` object. Every read is by indexed
//   access; no `delete env[...]` and no property assignment.

import { z } from 'zod';

/**
 * Final, fully-typed worker input. Numeric fields are real `number`s here —
 * downstream modules don't re-parse strings.
 */
export type ValidatedWorkerInput = {
  readonly eventType: 'git.pullrequest.created' | 'git.pullrequest.updated';
  readonly azureOrg: string;
  readonly azureProject: string;
  readonly correlationId: string;
  readonly repositoryId: string;
  /** Positive integer Azure DevOps PR id (1, 2, 3, ...). */
  readonly pullRequestId: number;
  readonly sourceCommit: string;
  /** Unix epoch milliseconds; positive integer. */
  readonly codebuildStartTimeMs: number;
  /** Optional Azure DevOps merge-commit hash (Req 2.3). */
  readonly mergeCommit?: string;
};

/**
 * Single invalid-field entry attached to `EnvValidationError`. The `reason`
 * is meant to be human-readable so the structured-log call site (task 2.5)
 * can surface *why* a value was rejected, not just which field.
 */
export type InvalidField = {
  readonly name: string;
  readonly reason: string;
};

/**
 * Thrown by `parseWorkerEnv` when one or more required env vars are missing
 * or any present value fails validation. Carries the full lists so the
 * handler (task 2.5) can emit a single structured log event covering every
 * misconfiguration at once.
 */
export class EnvValidationError extends Error {
  public readonly missingFields: readonly string[];
  public readonly invalidFields: readonly InvalidField[];

  constructor(missingFields: readonly string[], invalidFields: readonly InvalidField[]) {
    const parts: string[] = [];
    if (missingFields.length > 0) {
      parts.push(`missing=[${missingFields.join(',')}]`);
    }
    if (invalidFields.length > 0) {
      parts.push(`invalid=[${invalidFields.map((f) => f.name).join(',')}]`);
    }
    super(`Worker env validation failed: ${parts.join(' ')}`);
    this.name = 'EnvValidationError';
    this.missingFields = [...missingFields];
    this.invalidFields = [...invalidFields];
  }
}

// ---------- Field-level schemas ----------
//
// Each required field is a non-empty string. Empty strings count as
// "missing" per Req 2.1 ("欠落") — an env var set to "" provides no usable
// value and would otherwise propagate downstream as a silent failure.
const NonEmptyString = z.string().min(1);

const EventTypeSchema = z.enum(['git.pullrequest.created', 'git.pullrequest.updated']);

/**
 * Validate a stringified positive integer.
 *
 * Rejects: empty string, non-digit characters, decimal points, leading `+`,
 * negative numbers, and zero.
 *
 * Accepts: an optional run of digits with no leading zeros for multi-digit
 * values (e.g., "1", "42", "1000"). A single "0" is rejected because the
 * field contract requires a *positive* integer.
 */
const PositiveIntegerStringSchema = z
  .string()
  .min(1)
  .refine((value) => /^[1-9]\d*$/.test(value), {
    message: 'must be a positive integer (digits only, > 0)',
  })
  .transform((value) => Number.parseInt(value, 10));

// ---------- Schema map ----------
//
// We parse field-by-field rather than via a single `z.object` so we can
// distinguish "missing" (undefined/empty) from "invalid" (present but bad
// value). A monolithic schema would collapse both into "issues" and force a
// post-hoc walk of the issues tree.

/** Required env-var keys in stable order — used for deterministic test diffs and log output. */
const REQUIRED_FIELDS = [
  'EVENT_TYPE',
  'AZURE_ORG',
  'AZURE_PROJECT',
  'CORRELATION_ID',
  'REPOSITORY_ID',
  'PR_ID',
  'SOURCE_COMMIT',
  'CODEBUILD_START_TIME',
] as const;

/**
 * Parse `process.env`-shaped input into a `ValidatedWorkerInput`.
 *
 * Behavior:
 * - All required fields must be present and non-empty; otherwise an
 *   `EnvValidationError` is thrown with the full `missingFields` list.
 * - Present-but-bad values populate `invalidFields` rather than
 *   `missingFields`. The error carries both sets so a single throw covers
 *   every misconfiguration.
 * - `MERGE_COMMIT` is optional (Req 2.3). Undefined and empty-string are
 *   both treated as "not set" → `mergeCommit: undefined` on the output.
 * - The input `env` object is never mutated.
 */
export function parseWorkerEnv(env: NodeJS.ProcessEnv): ValidatedWorkerInput {
  const missingFields: string[] = [];
  const invalidFields: InvalidField[] = [];

  // Phase 1: classify each required field as missing vs present.
  // We read values into a local map; the input `env` is never written to.
  const presentValues: Partial<Record<(typeof REQUIRED_FIELDS)[number], string>> = {};
  for (const field of REQUIRED_FIELDS) {
    const raw = env[field];
    if (raw === undefined || raw === '') {
      missingFields.push(field);
    } else {
      presentValues[field] = raw;
    }
  }

  // Phase 2: validate the present-but-possibly-invalid values. Fields that
  // were classified as missing are intentionally skipped here so an empty
  // PR_ID is reported once (as missing) rather than twice (missing +
  // invalid).
  const eventTypeRaw = presentValues.EVENT_TYPE;
  let eventType: ValidatedWorkerInput['eventType'] | undefined;
  if (eventTypeRaw !== undefined) {
    const parsed = EventTypeSchema.safeParse(eventTypeRaw);
    if (parsed.success) {
      eventType = parsed.data;
    } else {
      invalidFields.push({
        name: 'EVENT_TYPE',
        reason: `must be one of 'git.pullrequest.created' | 'git.pullrequest.updated' (got ${JSON.stringify(eventTypeRaw)})`,
      });
    }
  }

  const azureOrgRaw = presentValues.AZURE_ORG;
  let azureOrg: string | undefined;
  if (azureOrgRaw !== undefined) {
    const parsed = NonEmptyString.safeParse(azureOrgRaw);
    if (parsed.success) {
      azureOrg = parsed.data;
    } else {
      invalidFields.push({ name: 'AZURE_ORG', reason: 'must be a non-empty string' });
    }
  }

  const azureProjectRaw = presentValues.AZURE_PROJECT;
  let azureProject: string | undefined;
  if (azureProjectRaw !== undefined) {
    const parsed = NonEmptyString.safeParse(azureProjectRaw);
    if (parsed.success) {
      azureProject = parsed.data;
    } else {
      invalidFields.push({ name: 'AZURE_PROJECT', reason: 'must be a non-empty string' });
    }
  }

  const correlationIdRaw = presentValues.CORRELATION_ID;
  let correlationId: string | undefined;
  if (correlationIdRaw !== undefined) {
    const parsed = NonEmptyString.safeParse(correlationIdRaw);
    if (parsed.success) {
      correlationId = parsed.data;
    } else {
      invalidFields.push({ name: 'CORRELATION_ID', reason: 'must be a non-empty string' });
    }
  }

  const repositoryIdRaw = presentValues.REPOSITORY_ID;
  let repositoryId: string | undefined;
  if (repositoryIdRaw !== undefined) {
    const parsed = NonEmptyString.safeParse(repositoryIdRaw);
    if (parsed.success) {
      repositoryId = parsed.data;
    } else {
      invalidFields.push({ name: 'REPOSITORY_ID', reason: 'must be a non-empty string' });
    }
  }

  const sourceCommitRaw = presentValues.SOURCE_COMMIT;
  let sourceCommit: string | undefined;
  if (sourceCommitRaw !== undefined) {
    const parsed = NonEmptyString.safeParse(sourceCommitRaw);
    if (parsed.success) {
      sourceCommit = parsed.data;
    } else {
      invalidFields.push({ name: 'SOURCE_COMMIT', reason: 'must be a non-empty string' });
    }
  }

  const prIdRaw = presentValues.PR_ID;
  let prId: number | undefined;
  if (prIdRaw !== undefined) {
    const parsed = PositiveIntegerStringSchema.safeParse(prIdRaw);
    if (parsed.success) {
      prId = parsed.data;
    } else {
      invalidFields.push({
        name: 'PR_ID',
        reason: `must be a positive integer (got ${JSON.stringify(prIdRaw)})`,
      });
    }
  }

  const startTimeRaw = presentValues.CODEBUILD_START_TIME;
  let codebuildStartTimeMs: number | undefined;
  if (startTimeRaw !== undefined) {
    const parsed = PositiveIntegerStringSchema.safeParse(startTimeRaw);
    if (parsed.success) {
      codebuildStartTimeMs = parsed.data;
    } else {
      invalidFields.push({
        name: 'CODEBUILD_START_TIME',
        reason: `must be a positive integer Unix ms epoch (got ${JSON.stringify(startTimeRaw)})`,
      });
    }
  }

  // MERGE_COMMIT (optional, Req 2.3). We treat both undefined and empty
  // string as "not set" — an empty string is never a usable commit sha.
  const mergeCommitRaw = env.MERGE_COMMIT;
  const mergeCommit =
    mergeCommitRaw === undefined || mergeCommitRaw === '' ? undefined : mergeCommitRaw;

  if (missingFields.length > 0 || invalidFields.length > 0) {
    throw new EnvValidationError(missingFields, invalidFields);
  }

  // All required fields are validated at this point. The type assertions
  // are safe because every `undefined` branch above would have pushed onto
  // missingFields/invalidFields and forced the throw.
  return {
    eventType: eventType as ValidatedWorkerInput['eventType'],
    azureOrg: azureOrg as string,
    azureProject: azureProject as string,
    correlationId: correlationId as string,
    repositoryId: repositoryId as string,
    pullRequestId: prId as number,
    sourceCommit: sourceCommit as string,
    codebuildStartTimeMs: codebuildStartTimeMs as number,
    mergeCommit,
  };
}
