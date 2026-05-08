// Unit tests for `ssm-paths.ts` — pure string construction of SSM paths.
//
// Requirements covered: 10.3, 10.4, 10.5
// Boundary: lambda/router/ssm-paths (task 2.8)
//
// Spec anchors:
// - requirements.md 10.5: parameter paths are partitioned per environment
//   (`/event-router/{env}/...`) so dev/staging/prod share the same IaC and
//   never cross-pollute. The Router must NOT silently fall back to `dev`
//   when `ENVIRONMENT` is missing — that would let a misconfigured prod
//   Lambda read dev's secret/queue.
// - design.md line 284 / 1011: fixed path shapes
//   `/event-router/{env}/auth/shared-secret` and
//   `/event-router/{env}/sqs/main-queue-url`.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getAuthSharedSecretPath, getMainQueueUrlPath } from './ssm-paths.js';

describe('ssm-paths.ts (Requirements 10.3, 10.5)', () => {
  const ORIGINAL_ENV = process.env.ENVIRONMENT;

  beforeEach(() => {
    delete process.env.ENVIRONMENT;
  });

  afterEach(() => {
    if (ORIGINAL_ENV === undefined) {
      delete process.env.ENVIRONMENT;
    } else {
      process.env.ENVIRONMENT = ORIGINAL_ENV;
    }
  });

  // ── env-driven path shapes ─────────────────────────────────────────────
  it('builds the auth shared-secret path under /event-router/{env}/auth/shared-secret', () => {
    process.env.ENVIRONMENT = 'staging';
    expect(getAuthSharedSecretPath()).toBe('/event-router/staging/auth/shared-secret');
  });

  it('builds the main queue URL path under /event-router/{env}/sqs/main-queue-url', () => {
    process.env.ENVIRONMENT = 'prod';
    expect(getMainQueueUrlPath()).toBe('/event-router/prod/sqs/main-queue-url');
  });

  it('uses the configured environment slug verbatim (no normalization)', () => {
    process.env.ENVIRONMENT = 'dev';
    expect(getAuthSharedSecretPath()).toBe('/event-router/dev/auth/shared-secret');
    expect(getMainQueueUrlPath()).toBe('/event-router/dev/sqs/main-queue-url');
  });

  // ── fatal on missing/empty ENVIRONMENT (Req 10.5 boundary) ─────────────
  it('throws when ENVIRONMENT is not set (Req 10.5: must not cross environments)', () => {
    expect(() => getAuthSharedSecretPath()).toThrow(/ENVIRONMENT is not set/);
    expect(() => getMainQueueUrlPath()).toThrow(/ENVIRONMENT is not set/);
  });

  it('throws when ENVIRONMENT is the empty string (no implicit dev fallback)', () => {
    process.env.ENVIRONMENT = '';
    expect(() => getAuthSharedSecretPath()).toThrow(/ENVIRONMENT is not set/);
    expect(() => getMainQueueUrlPath()).toThrow(/ENVIRONMENT is not set/);
  });
});
