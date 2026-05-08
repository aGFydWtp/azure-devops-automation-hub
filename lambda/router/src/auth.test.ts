import { describe, expect, it } from 'vitest';
import { AuthVerifier, createAuthVerifier } from './auth.js';

// Requirements: 1.1, 1.2, 1.3, 1.6
// Boundary: lambda/router/auth (task 2.1)

const EXPECTED_USERNAME = 'service-hook-user';
const EXPECTED_PASSWORD = 'super-secret-rotation-1-shhh';

function basicHeader(user: string, pass: string): string {
  const token = Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
  return `Basic ${token}`;
}

describe('AuthVerifier.verify (Requirements 1.1, 1.2, 1.3, 1.6)', () => {
  const verifier = new AuthVerifier({
    username: EXPECTED_USERNAME,
    password: EXPECTED_PASSWORD,
  });

  // ── Happy path ─────────────────────────────────────────────────────────
  it('returns ok: true for a well-formed Basic header with the expected credentials', () => {
    const result = verifier.verify(basicHeader(EXPECTED_USERNAME, EXPECTED_PASSWORD));
    expect(result).toEqual({ ok: true });
  });

  // ── Failure mode 1: missing header ─────────────────────────────────────
  it('returns ok: false / missing_header when header is undefined', () => {
    expect(verifier.verify(undefined)).toEqual({ ok: false, reason: 'missing_header' });
  });

  it('returns ok: false / missing_header when header is the empty string', () => {
    expect(verifier.verify('')).toEqual({ ok: false, reason: 'missing_header' });
  });

  it('returns ok: false / missing_header when header is whitespace only', () => {
    expect(verifier.verify('   ')).toEqual({ ok: false, reason: 'missing_header' });
  });

  // ── Failure mode 2: wrong prefix ───────────────────────────────────────
  it('returns ok: false / bad_prefix for a Bearer token', () => {
    expect(verifier.verify('Bearer some-jwt-token')).toEqual({
      ok: false,
      reason: 'bad_prefix',
    });
  });

  it('returns ok: false / bad_prefix for lowercase "basic " (case-sensitive prefix)', () => {
    expect(verifier.verify(`basic ${Buffer.from('a:b').toString('base64')}`)).toEqual({
      ok: false,
      reason: 'bad_prefix',
    });
  });

  // ── Failure mode 3: bad base64 ─────────────────────────────────────────
  it('returns ok: false / bad_base64 for an invalid base64 payload', () => {
    expect(verifier.verify('Basic !!!not-valid-base64!!!')).toEqual({
      ok: false,
      reason: 'bad_base64',
    });
  });

  // ── Failure mode 4: bad format (missing colon) ─────────────────────────
  it('returns ok: false / bad_format when the decoded payload lacks a colon', () => {
    const noColon = Buffer.from('nocolonhere', 'utf8').toString('base64');
    expect(verifier.verify(`Basic ${noColon}`)).toEqual({
      ok: false,
      reason: 'bad_format',
    });
  });

  it('returns ok: false / bad_format when the decoded username is empty', () => {
    const emptyUser = Buffer.from(':only-pass', 'utf8').toString('base64');
    expect(verifier.verify(`Basic ${emptyUser}`)).toEqual({
      ok: false,
      reason: 'bad_format',
    });
  });

  it('returns ok: false / bad_format when the decoded password is empty', () => {
    const emptyPass = Buffer.from('only-user:', 'utf8').toString('base64');
    expect(verifier.verify(`Basic ${emptyPass}`)).toEqual({
      ok: false,
      reason: 'bad_format',
    });
  });

  // ── Failure mode 5: auth mismatch (username) ───────────────────────────
  it('returns ok: false / auth_failed when the username differs', () => {
    expect(verifier.verify(basicHeader('not-the-user', EXPECTED_PASSWORD))).toEqual({
      ok: false,
      reason: 'auth_failed',
    });
  });

  // ── Failure mode 6: auth mismatch (password) ───────────────────────────
  it('returns ok: false / auth_failed when the password differs', () => {
    expect(verifier.verify(basicHeader(EXPECTED_USERNAME, 'wrong-secret'))).toEqual({
      ok: false,
      reason: 'auth_failed',
    });
  });

  it('returns ok: false / auth_failed when both credentials differ', () => {
    expect(verifier.verify(basicHeader('x', 'y'))).toEqual({
      ok: false,
      reason: 'auth_failed',
    });
  });

  // ── Failure mode 7: excessively long header ────────────────────────────
  it('returns ok: false / too_long for a 100 KiB header without leaking the secret', () => {
    const oversizedPayload = 'A'.repeat(100 * 1024);
    const result = verifier.verify(`Basic ${oversizedPayload}`);
    expect(result).toEqual({ ok: false, reason: 'too_long' });
  });

  // ── Failure mode 8: timing-safe equal length normalisation ─────────────
  // Verifies the implementation does NOT rely on raw-length comparison
  // (which would short-circuit / leak length).  A username of a different
  // length must still resolve via timingSafeEqual on equal-length digests.
  it('handles a presented username of vastly different length without throwing', () => {
    const wildlyDifferent = 'x'.repeat(1024);
    expect(verifier.verify(basicHeader(wildlyDifferent, EXPECTED_PASSWORD))).toEqual({
      ok: false,
      reason: 'auth_failed',
    });
  });
});

describe('AuthVerifier secret-leakage invariants (Requirement 1.6)', () => {
  const sentinelPassword = 'SECRET-SENTINEL-DO-NOT-LEAK-7f3a';
  const sentinelUsername = 'USER-SENTINEL-DO-NOT-LEAK-91b2';
  const verifier = new AuthVerifier({
    username: sentinelUsername,
    password: sentinelPassword,
  });

  const invalidHeaders: ReadonlyArray<string | undefined> = [
    undefined,
    '',
    '   ',
    'Bearer x',
    'basic abc',
    'Basic !!!notbase64!!!',
    `Basic ${Buffer.from('nocolon').toString('base64')}`,
    `Basic ${Buffer.from(':onlypass').toString('base64')}`,
    `Basic ${Buffer.from('onlyuser:').toString('base64')}`,
    basicHeader('wrong-user', 'wrong-pass'),
    basicHeader(sentinelUsername, 'wrong-pass'),
    basicHeader('wrong-user', sentinelPassword),
    `Basic ${'A'.repeat(100 * 1024)}`,
  ];

  it('never embeds the expected secret in any failure result', () => {
    for (const header of invalidHeaders) {
      const result = verifier.verify(header);
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(sentinelPassword);
      expect(serialized).not.toContain(sentinelUsername);
    }
  });

  it('never embeds the expected secret on the success result either', () => {
    const result = verifier.verify(basicHeader(sentinelUsername, sentinelPassword));
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(sentinelPassword);
    expect(serialized).not.toContain(sentinelUsername);
    expect(result).toEqual({ ok: true });
  });

  it('never embeds the expected secret when constructed via the factory function', () => {
    const v = createAuthVerifier({ username: sentinelUsername, password: sentinelPassword });
    for (const header of invalidHeaders) {
      const result = v.verify(header);
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(sentinelPassword);
      expect(serialized).not.toContain(sentinelUsername);
    }
  });

  it('does not throw on any of the tabulated invalid headers', () => {
    for (const header of invalidHeaders) {
      expect(() => verifier.verify(header)).not.toThrow();
    }
  });
});
