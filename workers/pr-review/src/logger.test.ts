// Unit tests for `logger.ts` — JSON-line structured logger with redaction.
//
// Requirements covered: 1.6, 5.3, 8.1, 8.2, 8.3, 8.4, 8.5
// Boundary: workers/pr-review/logger (task 2.2)
//
// Spec anchors:
// - requirements.md Req 1.6 / Req 5.3: secrets (PAT, API key, authorization
//   headers) MUST never appear in worker logs. A field allowlist is replaced
//   with `***REDACTED***` before serialization.
// - requirements.md Req 8.1: every worker log line MUST be JSON, one line per
//   record (`process.stdout.write(JSON.stringify(payload) + '\n')`), and MUST
//   carry the `correlationId` so a CloudWatch Logs Insights query can correlate
//   all stages of a single PR review run.
// - requirements.md Req 8.2: startup log and subsequent records use the same
//   logger; `baseFields` lets the caller pre-bind eventType, organization,
//   project, repositoryId, pullRequestId, sourceCommit, mergeCommitId etc.
// - requirements.md Req 8.3: per-stage records carry `stage` + `durationMs`
//   structured fields so dashboards can aggregate stage timing without parsing
//   message strings.
// - requirements.md Req 8.4 / Req 8.5: HTTP status, retry count, response size,
//   token counts ride as plain `fields` — raw diff / PR body / secret values
//   are the caller's responsibility to not pass in, but the redaction
//   allowlist guards the 5 well-known secret keys regardless.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from './logger.js';

// ISO 8601 with millisecond precision and trailing `Z`, as `Date.prototype.toISOString` produces.
const ISO_8601_MS_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

// Capture every `process.stdout.write` call so each test can replay the exact
// strings the logger emitted. We assert one record per call below.
function captureStdout() {
  const writes: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    writes.push(typeof chunk === 'string' ? chunk : String(chunk));
    return true;
  });
  return { writes, spy };
}

let capture: ReturnType<typeof captureStdout>;

beforeEach(() => {
  capture = captureStdout();
});

afterEach(() => {
  capture.spy.mockRestore();
});

describe('createLogger — JSON-line output (Req 8.1)', () => {
  it('emits exactly one process.stdout.write call per log statement, terminated by \\n', () => {
    const logger = createLogger({ correlationId: 'corr-1' });

    logger.info('hello');

    expect(capture.writes).toHaveLength(1);
    const line = capture.writes[0];
    expect(line.endsWith('\n')).toBe(true);
    // Exactly one trailing newline — no embedded newlines inside the JSON.
    expect(line.split('\n').filter((s) => s.length > 0)).toHaveLength(1);
  });

  it('emits a JSON object that round-trips through JSON.parse', () => {
    const logger = createLogger({ correlationId: 'corr-1' });

    logger.info('hello', { foo: 'bar' });

    const parsed = JSON.parse(capture.writes[0]);
    expect(parsed.message).toBe('hello');
    expect(parsed.foo).toBe('bar');
  });

  it('does NOT use console.* — only process.stdout.write', () => {
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const logger = createLogger({ correlationId: 'corr-1' });
    logger.info('m1');
    logger.warn('m2');
    logger.error('m3');
    logger.stage('s1', 10);

    expect(consoleLog).not.toHaveBeenCalled();
    expect(consoleInfo).not.toHaveBeenCalled();
    expect(consoleWarn).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();

    consoleLog.mockRestore();
    consoleInfo.mockRestore();
    consoleWarn.mockRestore();
    consoleError.mockRestore();
  });
});

describe('createLogger — correlationId on every line (Req 8.1)', () => {
  it('includes correlationId on info/warn/error/stage records', () => {
    const logger = createLogger({ correlationId: 'corr-42' });

    logger.info('m1');
    logger.warn('m2');
    logger.error('m3');
    logger.stage('s1', 1);

    expect(capture.writes).toHaveLength(4);
    for (const line of capture.writes) {
      const parsed = JSON.parse(line);
      expect(parsed.correlationId).toBe('corr-42');
    }
  });

  it('records the correct level marker per method', () => {
    const logger = createLogger({ correlationId: 'corr-42' });

    logger.info('m1');
    logger.warn('m2');
    logger.error('m3');
    logger.stage('s1', 1);

    const levels = capture.writes.map((line) => JSON.parse(line).level);
    expect(levels[0]).toBe('info');
    expect(levels[1]).toBe('warn');
    expect(levels[2]).toBe('error');
    // stage is itself an info-level record.
    expect(levels[3]).toBe('info');
  });

  it('includes traceId when provided', () => {
    const logger = createLogger({ correlationId: 'corr-42', traceId: 'trace-xyz' });

    logger.info('m1');

    const parsed = JSON.parse(capture.writes[0]);
    expect(parsed.traceId).toBe('trace-xyz');
  });

  it('omits traceId entirely when not provided', () => {
    const logger = createLogger({ correlationId: 'corr-42' });

    logger.info('m1');

    const parsed = JSON.parse(capture.writes[0]);
    expect('traceId' in parsed).toBe(false);
  });

  it('merges baseFields into every record', () => {
    const logger = createLogger({
      correlationId: 'corr-42',
      baseFields: { eventType: 'git.pullrequest.created', prId: 7 },
    });

    logger.info('startup');
    logger.stage('claude-api', 1234);

    for (const line of capture.writes) {
      const parsed = JSON.parse(line);
      expect(parsed.eventType).toBe('git.pullrequest.created');
      expect(parsed.prId).toBe(7);
    }
  });

  it('per-call fields override baseFields on collision', () => {
    const logger = createLogger({
      correlationId: 'corr-42',
      baseFields: { stage: 'baseline' },
    });

    logger.info('m1', { stage: 'override' });

    const parsed = JSON.parse(capture.writes[0]);
    expect(parsed.stage).toBe('override');
  });
});

describe('createLogger — secret redaction (Req 1.6, Req 5.3)', () => {
  // The 5 allowlist keys taken directly from the task spec. Case-sensitive
  // match: callers are expected to use these exact key names.
  const REDACT_KEYS = [
    'azure_devops_pat',
    'anthropic_api_key',
    'authorization',
    'pat',
    'apiKey',
  ] as const;

  for (const key of REDACT_KEYS) {
    it(`replaces the value of \`${key}\` with ***REDACTED*** when passed in per-call fields`, () => {
      const logger = createLogger({ correlationId: 'corr-1' });

      logger.info('http-call', { [key]: 'real-secret-value' });

      const parsed = JSON.parse(capture.writes[0]);
      expect(parsed[key]).toBe('***REDACTED***');
    });

    it(`replaces the value of \`${key}\` with ***REDACTED*** when bound via baseFields`, () => {
      const logger = createLogger({
        correlationId: 'corr-1',
        baseFields: { [key]: 'real-secret-value' },
      });

      logger.info('startup');

      const parsed = JSON.parse(capture.writes[0]);
      expect(parsed[key]).toBe('***REDACTED***');
    });
  }

  it('leaves non-allowlist keys untouched', () => {
    const logger = createLogger({ correlationId: 'corr-1' });

    logger.info('http-call', { status: 200, retryCount: 2, tokenCount: 1500 });

    const parsed = JSON.parse(capture.writes[0]);
    expect(parsed.status).toBe(200);
    expect(parsed.retryCount).toBe(2);
    expect(parsed.tokenCount).toBe(1500);
  });

  it('redacts on stage() records as well', () => {
    const logger = createLogger({ correlationId: 'corr-1' });

    logger.stage('claude-api', 1234, { apiKey: 'real-secret-value' });

    const parsed = JSON.parse(capture.writes[0]);
    expect(parsed.apiKey).toBe('***REDACTED***');
  });
});

describe('createLogger — stage(name, durationMs) shape (Req 8.3)', () => {
  it('emits a record with stage + durationMs structured fields', () => {
    const logger = createLogger({ correlationId: 'corr-1' });

    logger.stage('fetch-diff', 250);

    const parsed = JSON.parse(capture.writes[0]);
    expect(parsed.stage).toBe('fetch-diff');
    expect(parsed.durationMs).toBe(250);
  });

  it('includes correlationId, timestamp, level on stage records', () => {
    const logger = createLogger({ correlationId: 'corr-1' });

    logger.stage('fetch-diff', 250);

    const parsed = JSON.parse(capture.writes[0]);
    expect(parsed.correlationId).toBe('corr-1');
    expect(parsed.level).toBe('info');
    expect(typeof parsed.timestamp).toBe('string');
    expect(parsed.timestamp).toMatch(ISO_8601_MS_UTC);
  });

  it('merges the extra fields object', () => {
    const logger = createLogger({ correlationId: 'corr-1' });

    logger.stage('claude-api', 1234, { status: 200, tokenCount: 1500 });

    const parsed = JSON.parse(capture.writes[0]);
    expect(parsed.stage).toBe('claude-api');
    expect(parsed.durationMs).toBe(1234);
    expect(parsed.status).toBe(200);
    expect(parsed.tokenCount).toBe(1500);
  });
});

describe('createLogger — timestamp is ISO 8601 (Req 8.1)', () => {
  it('writes an ISO 8601 UTC timestamp with millisecond precision on every record', () => {
    const logger = createLogger({ correlationId: 'corr-1' });

    logger.info('m1');
    logger.warn('m2');
    logger.error('m3');
    logger.stage('s1', 1);

    for (const line of capture.writes) {
      const parsed = JSON.parse(line);
      expect(parsed.timestamp).toMatch(ISO_8601_MS_UTC);
      // Sanity: the value round-trips through Date.
      expect(Number.isNaN(Date.parse(parsed.timestamp))).toBe(false);
    }
  });
});
