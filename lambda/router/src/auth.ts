// Basic auth verification for the Router Lambda.
//
// Requirements covered: 1.1, 1.2, 1.3, 1.6
// Boundary: lambda/router/auth (task 2.1)
//
// Design constraints:
// - Constructor injection of expected `username` / `password` (task brief
//   option 1) so the verifier is decoupled from SSM. The Router handler
//   (task 2.8) supplies values resolved by `ssm.ts` (task 2.5).
// - Constant-time comparison via `crypto.timingSafeEqual` against fixed-size
//   SHA-256 digests so we never branch on secret length and never use `===`
//   on the secret itself (design.md auth.ts "Risks" line 738).
// - The expected secret value is NEVER exposed via the return value or any
//   thrown error / log message (Requirement 1.6, design.md invariant
//   "期待値文字列を関数の戻り値・例外メッセージ・ログに出さない").
// - Failure modes return a structured reason for handler-side logging only.
//   Username/password mismatches collapse into the single reason
//   `auth_failed` to avoid credential-enumeration via reason inspection.

import { createHash, timingSafeEqual } from 'node:crypto';

/** Reason codes for `verify()` failures. Used for log enrichment only. */
export type AuthFailureReason =
  | 'missing_header'
  | 'bad_prefix'
  | 'bad_base64'
  | 'bad_format'
  | 'auth_failed'
  | 'too_long';

export type AuthResult = { ok: true } | { ok: false; reason: AuthFailureReason };

export interface AuthVerifierConfig {
  /** Expected Basic-auth username (Service Hook subscription identity). */
  username: string;
  /** Expected Basic-auth password (the shared secret). */
  password: string;
}

/**
 * Hard cap on the inbound `Authorization` header length. Keeps base64 decode
 * and SHA-256 hashing bounded regardless of attacker-controlled input.
 *
 * Rationale: a well-formed `Basic <base64(user:pass)>` header for a 64-byte
 * username + 64-byte password is well under 256 bytes. 8 KiB is comfortably
 * above any legitimate Service Hook header (Azure DevOps Service Hooks do
 * not exceed this) while bounding worst-case CPU before we even try to
 * decode.
 */
const MAX_HEADER_BYTES = 8 * 1024;

const BASIC_PREFIX = 'Basic ';

/**
 * SHA-256 reduction of a UTF-8 string -> 32-byte fixed-length Buffer.
 *
 * `crypto.timingSafeEqual` requires equal-length inputs; reducing both sides
 * to 32-byte digests avoids leaking length information AND removes the need
 * for an explicit length-check that would itself short-circuit. Using a
 * cryptographic hash here is for length-normalisation only — the security
 * property we rely on is `timingSafeEqual`'s constant-time comparison.
 */
function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export class AuthVerifier {
  // Pre-computed digests of the expected username/password so per-request
  // work is just one hash + one constant-time compare per side. The raw
  // secret is held only as long as needed to compute the digest and is not
  // exposed via any public surface.
  readonly #expectedUsernameDigest: Buffer;
  readonly #expectedPasswordDigest: Buffer;

  constructor(config: AuthVerifierConfig) {
    this.#expectedUsernameDigest = digest(config.username);
    this.#expectedPasswordDigest = digest(config.password);
  }

  /**
   * Verify a raw `Authorization` header value.
   *
   * Returns a structured Result; never throws on malformed input and never
   * embeds the expected secret in the result or in any log line.
   */
  verify(authorizationHeader: string | undefined): AuthResult {
    if (authorizationHeader === undefined) {
      return { ok: false, reason: 'missing_header' };
    }
    if (authorizationHeader.trim().length === 0) {
      return { ok: false, reason: 'missing_header' };
    }
    if (Buffer.byteLength(authorizationHeader, 'utf8') > MAX_HEADER_BYTES) {
      return { ok: false, reason: 'too_long' };
    }
    if (!authorizationHeader.startsWith(BASIC_PREFIX)) {
      return { ok: false, reason: 'bad_prefix' };
    }

    const encoded = authorizationHeader.slice(BASIC_PREFIX.length);
    if (encoded.length === 0) {
      return { ok: false, reason: 'bad_format' };
    }

    let decoded: string;
    try {
      const buf = Buffer.from(encoded, 'base64');
      // Buffer.from(..., 'base64') silently drops invalid characters; round-
      // tripping the result lets us detect malformed input deterministically.
      if (buf.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '')) {
        return { ok: false, reason: 'bad_base64' };
      }
      decoded = buf.toString('utf8');
    } catch {
      return { ok: false, reason: 'bad_base64' };
    }

    const colonIdx = decoded.indexOf(':');
    if (colonIdx < 0) {
      return { ok: false, reason: 'bad_format' };
    }

    const presentedUsername = decoded.slice(0, colonIdx);
    const presentedPassword = decoded.slice(colonIdx + 1);
    if (presentedUsername.length === 0 || presentedPassword.length === 0) {
      return { ok: false, reason: 'bad_format' };
    }

    const usernameOk = timingSafeEqual(digest(presentedUsername), this.#expectedUsernameDigest);
    const passwordOk = timingSafeEqual(digest(presentedPassword), this.#expectedPasswordDigest);
    if (!(usernameOk && passwordOk)) {
      return { ok: false, reason: 'auth_failed' };
    }

    return { ok: true };
  }
}

/** Convenience factory mirroring the constructor for functional callers. */
export function createAuthVerifier(config: AuthVerifierConfig): AuthVerifier {
  return new AuthVerifier(config);
}
