// Unit tests for `env-validator.ts` — parse CodeBuild env into
// `ValidatedWorkerInput` with strict missing/invalid field reporting.
//
// Requirements covered: 1.5, 2.1, 2.2, 2.3
// Boundary: workers/pr-review/env-validator (task 2.1)
//
// Spec anchors:
// - requirements.md Req 1.5: 5-minute deadline. `CODEBUILD_START_TIME` is
//   parsed here so the deadline calculation (task 2.3) can derive the cutoff
//   from a typed Unix-ms epoch rather than a free-form string.
// - requirements.md Req 2.1: `EVENT_TYPE`, `AZURE_ORG`, `AZURE_PROJECT`,
//   `CORRELATION_ID`, `REPOSITORY_ID`, `PR_ID`, `SOURCE_COMMIT` are required
//   inputs. Missing/empty → worker MUST NOT start processing.
// - requirements.md Req 2.2: On missing required env, log structured names
//   and exit non-zero before any Azure/Claude call. This module surfaces the
//   shape (`EnvValidationError`); the handler (task 2.5) does the logging.
// - requirements.md Req 2.3: `MERGE_COMMIT` is optional auxiliary diff info.

import { describe, expect, it } from 'vitest';
import type { ValidatedWorkerInput } from './env-validator.js';
import { EnvValidationError, parseWorkerEnv } from './env-validator.js';

// A minimal happy-path env. Every test starts from a clone of this so each
// scenario describes its deviation from a known-good baseline.
function makeValidEnv(): NodeJS.ProcessEnv {
  return {
    EVENT_TYPE: 'git.pullrequest.created',
    AZURE_ORG: 'contoso',
    AZURE_PROJECT: 'web-app',
    CORRELATION_ID: 'sub-abc:notif-123',
    REPOSITORY_ID: 'repo-uuid-1',
    PR_ID: '42',
    SOURCE_COMMIT: 'abc1234567890',
    CODEBUILD_START_TIME: '1715212800000',
  };
}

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

describe('parseWorkerEnv — happy path (Req 2.1, 2.3)', () => {
  it('returns a fully-typed ValidatedWorkerInput when every required field is present and MERGE_COMMIT is set', () => {
    const env = { ...makeValidEnv(), MERGE_COMMIT: 'deadbeef00' };

    const result = parseWorkerEnv(env);

    const expected: ValidatedWorkerInput = {
      eventType: 'git.pullrequest.created',
      azureOrg: 'contoso',
      azureProject: 'web-app',
      correlationId: 'sub-abc:notif-123',
      repositoryId: 'repo-uuid-1',
      pullRequestId: 42,
      sourceCommit: 'abc1234567890',
      codebuildStartTimeMs: 1715212800000,
      mergeCommit: 'deadbeef00',
    };
    expect(result).toEqual(expected);
  });

  it('accepts the other allowed EVENT_TYPE literal git.pullrequest.updated', () => {
    const env = { ...makeValidEnv(), EVENT_TYPE: 'git.pullrequest.updated' };

    const result = parseWorkerEnv(env);

    expect(result.eventType).toBe('git.pullrequest.updated');
  });

  it('does not mutate the input env object (immutability — Req 2.1 read-only contract)', () => {
    const env = { ...makeValidEnv(), MERGE_COMMIT: 'deadbeef00' };
    const snapshot = { ...env };

    parseWorkerEnv(env);

    expect(env).toEqual(snapshot);
  });
});

describe('parseWorkerEnv — MERGE_COMMIT optional (Req 2.3)', () => {
  it('returns mergeCommit: undefined when MERGE_COMMIT is not set', () => {
    const env = makeValidEnv();

    const result = parseWorkerEnv(env);

    expect(result.mergeCommit).toBeUndefined();
  });
});

describe('parseWorkerEnv — missing required fields (Req 2.1, 2.2)', () => {
  for (const field of REQUIRED_FIELDS) {
    it(`reports ${field} in missingFields when it is undefined`, () => {
      const env: NodeJS.ProcessEnv = { ...makeValidEnv() };
      delete env[field];

      let caught: unknown;
      try {
        parseWorkerEnv(env);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(EnvValidationError);
      const err = caught as EnvValidationError;
      expect(err.missingFields).toContain(field);
    });

    it(`reports ${field} in missingFields when it is an empty string`, () => {
      const env: NodeJS.ProcessEnv = { ...makeValidEnv(), [field]: '' };

      let caught: unknown;
      try {
        parseWorkerEnv(env);
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(EnvValidationError);
      const err = caught as EnvValidationError;
      expect(err.missingFields).toContain(field);
    });
  }

  it('collects all missing fields in a single error rather than short-circuiting on the first', () => {
    const env: NodeJS.ProcessEnv = { ...makeValidEnv() };
    delete env.AZURE_ORG;
    delete env.PR_ID;
    delete env.CORRELATION_ID;

    let caught: unknown;
    try {
      parseWorkerEnv(env);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(EnvValidationError);
    const err = caught as EnvValidationError;
    expect(err.missingFields).toEqual(
      expect.arrayContaining(['AZURE_ORG', 'PR_ID', 'CORRELATION_ID']),
    );
  });
});

describe('parseWorkerEnv — invalid PR_ID (Req 2.1)', () => {
  it('reports PR_ID in invalidFields when value is non-numeric', () => {
    const env = { ...makeValidEnv(), PR_ID: 'abc' };

    let caught: unknown;
    try {
      parseWorkerEnv(env);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(EnvValidationError);
    const err = caught as EnvValidationError;
    expect(err.invalidFields.map((f) => f.name)).toContain('PR_ID');
  });

  it('reports PR_ID in invalidFields when value is a negative integer', () => {
    const env = { ...makeValidEnv(), PR_ID: '-5' };

    let caught: unknown;
    try {
      parseWorkerEnv(env);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(EnvValidationError);
    const err = caught as EnvValidationError;
    expect(err.invalidFields.map((f) => f.name)).toContain('PR_ID');
  });

  it('reports PR_ID in invalidFields when value is zero (positive integer required)', () => {
    const env = { ...makeValidEnv(), PR_ID: '0' };

    let caught: unknown;
    try {
      parseWorkerEnv(env);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(EnvValidationError);
    const err = caught as EnvValidationError;
    expect(err.invalidFields.map((f) => f.name)).toContain('PR_ID');
  });
});

describe('parseWorkerEnv — invalid CODEBUILD_START_TIME (Req 1.5)', () => {
  it('reports CODEBUILD_START_TIME in invalidFields when value is not a number', () => {
    const env = { ...makeValidEnv(), CODEBUILD_START_TIME: 'not-a-number' };

    let caught: unknown;
    try {
      parseWorkerEnv(env);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(EnvValidationError);
    const err = caught as EnvValidationError;
    expect(err.invalidFields.map((f) => f.name)).toContain('CODEBUILD_START_TIME');
  });

  it('reports CODEBUILD_START_TIME in invalidFields when value is a negative integer', () => {
    const env = { ...makeValidEnv(), CODEBUILD_START_TIME: '-1' };

    let caught: unknown;
    try {
      parseWorkerEnv(env);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(EnvValidationError);
    const err = caught as EnvValidationError;
    expect(err.invalidFields.map((f) => f.name)).toContain('CODEBUILD_START_TIME');
  });
});

describe('parseWorkerEnv — invalid EVENT_TYPE (Req 2.1)', () => {
  it('reports EVENT_TYPE in invalidFields when value is outside the literal union', () => {
    const env = { ...makeValidEnv(), EVENT_TYPE: 'git.pullrequest.merged' };

    let caught: unknown;
    try {
      parseWorkerEnv(env);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(EnvValidationError);
    const err = caught as EnvValidationError;
    expect(err.invalidFields.map((f) => f.name)).toContain('EVENT_TYPE');
  });
});

describe('EnvValidationError — error shape', () => {
  it('is an Error subclass exposing missingFields and invalidFields arrays', () => {
    const env: NodeJS.ProcessEnv = { ...makeValidEnv(), PR_ID: 'abc' };
    delete env.AZURE_ORG;

    let caught: unknown;
    try {
      parseWorkerEnv(env);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect(caught).toBeInstanceOf(EnvValidationError);
    const err = caught as EnvValidationError;
    expect(Array.isArray(err.missingFields)).toBe(true);
    expect(Array.isArray(err.invalidFields)).toBe(true);
    expect(err.missingFields).toContain('AZURE_ORG');
    expect(err.invalidFields.map((f) => f.name)).toContain('PR_ID');
    // Each invalidFields entry MUST carry a human-readable reason so the
    // structured-log call site (task 2.5) can surface why a value was
    // rejected, not just which field.
    for (const entry of err.invalidFields) {
      expect(typeof entry.name).toBe('string');
      expect(typeof entry.reason).toBe('string');
      expect(entry.reason.length).toBeGreaterThan(0);
    }
  });
});
