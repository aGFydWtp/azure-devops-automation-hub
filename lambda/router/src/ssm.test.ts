// Unit tests for `ssm.ts` — Powertools Parameters wrappers.
//
// Requirements: 1.7, 10.3, 10.6
// Boundary: lambda/router/ssm (task 2.5)

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock the Powertools Parameters/SSM module. The wrapper under test must
// delegate to `getParameter` from `@aws-lambda-powertools/parameters/ssm`
// (no raw `@aws-sdk/client-ssm` clients allowed, per task 2.5 constraints).
vi.mock('@aws-lambda-powertools/parameters/ssm', () => ({
  getParameter: vi.fn(),
}));

// Imports after vi.mock so the mock is in place before the wrapper resolves
// the dependency.
import { getParameter } from '@aws-lambda-powertools/parameters/ssm';
import {
  DEFAULT_CACHE_TTL_SECONDS,
  getSecureString,
  getString,
  isParameterNotFoundError,
} from './ssm.js';

const mockedGetParameter = vi.mocked(getParameter);

describe('ssm.ts wrappers (Requirements 1.7, 10.3, 10.6)', () => {
  beforeEach(() => {
    mockedGetParameter.mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // ── default cache TTL is 30 seconds ─────────────────────────────────────
  it('exposes a 30-second default cache TTL (design line 712: cacheGracePeriodInSeconds ~30s)', () => {
    expect(DEFAULT_CACHE_TTL_SECONDS).toBe(30);
  });

  // ── getSecureString happy path ──────────────────────────────────────────
  it('getSecureString delegates to Powertools getParameter with decrypt: true and default maxAge=30', async () => {
    mockedGetParameter.mockResolvedValueOnce('the-decrypted-value');

    const value = await getSecureString('/event-router/dev/auth/shared-secret');

    expect(value).toBe('the-decrypted-value');
    expect(mockedGetParameter).toHaveBeenCalledTimes(1);
    expect(mockedGetParameter).toHaveBeenCalledWith('/event-router/dev/auth/shared-secret', {
      decrypt: true,
      maxAge: 30,
    });
  });

  // ── getString happy path ────────────────────────────────────────────────
  it('getString delegates to Powertools getParameter with decrypt: false and default maxAge=30', async () => {
    mockedGetParameter.mockResolvedValueOnce('the-string-value');

    const value = await getString('/event-router/dev/queue/url');

    expect(value).toBe('the-string-value');
    expect(mockedGetParameter).toHaveBeenCalledTimes(1);
    expect(mockedGetParameter).toHaveBeenCalledWith('/event-router/dev/queue/url', {
      decrypt: false,
      maxAge: 30,
    });
  });

  // ── custom cacheTtlSeconds is forwarded as maxAge ───────────────────────
  it('getSecureString forwards cacheTtlSeconds option as maxAge when provided', async () => {
    mockedGetParameter.mockResolvedValueOnce('rotated-secret');

    await getSecureString('/event-router/dev/auth/shared-secret', { cacheTtlSeconds: 5 });

    expect(mockedGetParameter).toHaveBeenCalledWith('/event-router/dev/auth/shared-secret', {
      decrypt: true,
      maxAge: 5,
    });
  });

  it('getString forwards cacheTtlSeconds option as maxAge when provided', async () => {
    mockedGetParameter.mockResolvedValueOnce('queue-url');

    await getString('/event-router/dev/queue/url', { cacheTtlSeconds: 120 });

    expect(mockedGetParameter).toHaveBeenCalledWith('/event-router/dev/queue/url', {
      decrypt: false,
      maxAge: 120,
    });
  });

  // ── undefined parameter -> error (Powertools returns undefined when the
  // SSM parameter is missing AND decrypt:false; with decrypt:true SDK
  // throws ParameterNotFound) ─────────────────────────────────────────────
  it('getSecureString throws when Powertools returns undefined (parameter has no value)', async () => {
    mockedGetParameter.mockResolvedValueOnce(undefined);

    await expect(getSecureString('/event-router/dev/auth/shared-secret')).rejects.toThrow(
      /parameter/i,
    );
  });

  // ── ParameterNotFound is detectable for the bootstrap-missing branch
  // (design line 286 + 1278 + 1324: handler returns HTTP 500 + error
  // log `error:secret-bootstrap-missing` when SecureString is missing). ───
  it('isParameterNotFoundError returns true for SDK-style ParameterNotFound errors', () => {
    const err = Object.assign(new Error('Parameter not found'), {
      name: 'ParameterNotFound',
    });
    expect(isParameterNotFoundError(err)).toBe(true);
  });

  it('isParameterNotFoundError returns true for ParameterNotFoundException variants', () => {
    const err = Object.assign(new Error('Not found'), {
      name: 'ParameterNotFoundException',
    });
    expect(isParameterNotFoundError(err)).toBe(true);
  });

  it('isParameterNotFoundError returns false for unrelated SDK errors', () => {
    const err = Object.assign(new Error('Throttled'), {
      name: 'ThrottlingException',
    });
    expect(isParameterNotFoundError(err)).toBe(false);
  });

  it('isParameterNotFoundError returns false for non-Error inputs (string, undefined)', () => {
    expect(isParameterNotFoundError('boom')).toBe(false);
    expect(isParameterNotFoundError(undefined)).toBe(false);
    expect(isParameterNotFoundError(null)).toBe(false);
  });

  // ── propagation of arbitrary thrown errors (e.g. ThrottlingException). ─
  it('propagates Powertools errors verbatim (does not swallow ThrottlingException etc.)', async () => {
    const sdkErr = Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
    mockedGetParameter.mockRejectedValueOnce(sdkErr);

    await expect(getSecureString('/event-router/dev/auth/shared-secret')).rejects.toBe(sdkErr);
  });
});
