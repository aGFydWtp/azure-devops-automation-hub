// SSM SecureString loader for Azure DevOps PAT and Anthropic API key.
//
// Requirements covered: 4.6, 5.1, 5.2, 5.3, 5.6, 9.5
// Boundary: workers/pr-review/secret-loader (task 3.1)
//
// Spec anchors:
// - requirements.md Req 4.6: Claude API key MUST be read from SSM SecureString
//   at runtime — never from buildspec plain values, PLAINTEXT env vars, or
//   surfaced in PR comment bodies.
// - requirements.md Req 5.1 / 5.2: Both Azure DevOps PAT and Anthropic API
//   key MUST originate from SSM SecureString (KMS-encrypted). No Secrets
//   Manager fallback, no plain `String` SSM type fallback.
// - requirements.md Req 5.3: Plaintext secret values MUST NEVER appear in
//   CloudWatch Logs, PR comments, CodeBuild build output, or error messages.
//   This module logs only parameter NAMES and explicitly does not write
//   secrets back to `process.env` (blast-radius minimization).
// - requirements.md Req 5.6: SSM value rotation must take effect on next
//   worker start with no code or CDK redeploy. We re-read SSM on every
//   `load()` invocation (no module-level cache) so a freshly rotated value
//   is picked up by the next CodeBuild run.
// - requirements.md Req 9.5: Unit tests must use dummy strings; this module
//   takes its values from the injected `SSMClient` so tests using
//   `aws-sdk-client-mock` need no real PAT / API key.
//
// Design anchors:
// - design.md §SecretLoader: `WithDecryption: true` on both
//   `GetParameterCommand` calls; SSM parameters are assumed `SecureString`
//   (no `String`-type fallback). Errors `AccessDenied` and `ParameterNotFound`
//   propagate unchanged so the orchestrator's `input-validation` stage log
//   can record the original AWS error name. Empty / whitespace-only values
//   surface as `SecretNotConfiguredError` to detect the "operator created
//   parameter but left it blank" deploy mistake before it manifests as a
//   401 from Azure DevOps.
// - design.md §SecretLoader Postcondition: returned `Secrets` object is
//   `Object.freeze`-d.
//
// Implementation notes:
// - The two SSM reads run in parallel via `Promise.all`. The 5-minute
//   CodeBuild deadline means we don't want to pay for two serialized
//   network round-trips when the calls are independent.
// - We accept `signal?: AbortSignal` so DeadlineGuard (task 2.3) can cancel
//   an in-flight SSM `send()` when the budget runs out. The signal is
//   forwarded as `abortSignal` in `send()`'s second-arg options bag (v3
//   SDK convention).
// - We never call `process.env[...] = ...`. Production-side: keeps the
//   secret out of any child-process inheritance path. Test-side: lets the
//   `(f) does not modify process.env` assertion be a strict equality check
//   over the entire env object.
// - The `Logger` type imported here is the minimal subset we actually use
//   (`info` for start, `stage` for completion timing); the full `Logger`
//   shape is structurally compatible so callers can pass their bound
//   logger directly.

import { GetParameterCommand, type SSMClient } from '@aws-sdk/client-ssm';
import type { Logger } from './logger.js';

/**
 * Thrown when an SSM `GetParameter` succeeds but `Parameter.Value` is
 * absent, empty, or whitespace-only. The `parameterName` field carries the
 * exact SSM path so the orchestrator's structured log makes the
 * remediation step ("put a real value at that path") unambiguous.
 *
 * We deliberately don't subsume the AWS-side errors (`AccessDenied`,
 * `ParameterNotFound`) into this class — those have distinct remediation
 * paths (IAM grant vs. parameter creation vs. value population) and the
 * input-validation stage log keys off the original `error.name`.
 */
export class SecretNotConfiguredError extends Error {
  public readonly parameterName: string;

  constructor(parameterName: string) {
    super(`SSM SecureString parameter "${parameterName}" returned empty value`);
    this.name = 'SecretNotConfiguredError';
    this.parameterName = parameterName;
  }
}

/**
 * Fully-validated, immutable secrets bundle. Both fields are guaranteed
 * non-empty (whitespace-trimmed values are rejected by the loader before
 * this type is constructed) and the containing object is `Object.freeze`-d.
 */
export interface Secrets {
  readonly azureDevOpsPat: string;
  readonly anthropicApiKey: string;
}

/**
 * Adapter facade returned by `createSecretLoader`. Kept as a single-method
 * interface to ease mocking in higher-level orchestrator tests (task 4.1).
 */
export interface SecretLoader {
  load(): Promise<Secrets>;
}

/**
 * Dependencies for `createSecretLoader`. The `Logger` field is widened to
 * `Pick<Logger, 'info' | 'warn' | 'error' | 'stage'>` here to match the
 * design-doc signature, but in practice every concrete `Logger` from
 * `logger.ts` is structurally compatible.
 */
export interface SecretLoaderDeps {
  ssmClient: SSMClient;
  patParameterName: string;
  anthropicKeyParameterName: string;
  signal?: AbortSignal;
  logger: Pick<Logger, 'info' | 'warn' | 'error' | 'stage'>;
}

/**
 * Build a `SecretLoader` bound to the given SSM client and parameter names.
 *
 * The returned `load()` function performs both `GetParameterCommand` calls
 * with `WithDecryption: true` in parallel, validates that both returned
 * values are non-empty after trimming, and returns a `Object.freeze`-d
 * `Secrets` bundle. The plaintext values are never written to `process.env`
 * and never passed to the logger.
 *
 * Errors:
 * - AWS SDK errors (`AccessDeniedException`, `ParameterNotFound`, etc.)
 *   propagate unchanged — the caller logs `stage: 'input-validation'` and
 *   exits non-zero.
 * - Empty / whitespace-only values raise `SecretNotConfiguredError` with
 *   the offending parameter name.
 */
export function createSecretLoader(deps: SecretLoaderDeps): SecretLoader {
  const { ssmClient, patParameterName, anthropicKeyParameterName, signal, logger } = deps;

  return {
    async load(): Promise<Secrets> {
      // Mark the start of the input-validation phase. We log parameter
      // NAMES only — Req 5.3 forbids logging the values themselves.
      logger.info('secret-loader: loading SSM SecureString parameters', {
        patParameterName,
        anthropicKeyParameterName,
      });
      const startedAtMs = Date.now();

      // Run both reads in parallel. The two parameters are independent;
      // sequencing them would burn ~2x the SSM round-trip latency for no
      // structural benefit. `Promise.all` short-circuits on the first
      // rejection, which is exactly what we want when (e.g.) AccessDenied
      // hits one of the two paths — we surface the original error.
      const sendOptions = signal !== undefined ? { abortSignal: signal } : undefined;
      const [patResponse, anthropicResponse] = await Promise.all([
        ssmClient.send(
          new GetParameterCommand({
            Name: patParameterName,
            WithDecryption: true,
          }),
          sendOptions,
        ),
        ssmClient.send(
          new GetParameterCommand({
            Name: anthropicKeyParameterName,
            WithDecryption: true,
          }),
          sendOptions,
        ),
      ]);

      // Validate each value. We treat undefined, empty string, and
      // whitespace-only strings identically — all three are "operator
      // created the parameter but the value is unusable". The
      // SecretNotConfiguredError carries the parameter name (not the
      // value) so logs / error chains stay safe even if propagated.
      const azureDevOpsPat = extractValue(patResponse.Parameter?.Value, patParameterName);
      const anthropicApiKey = extractValue(
        anthropicResponse.Parameter?.Value,
        anthropicKeyParameterName,
      );

      // Object.freeze prevents downstream mutation of the secrets bundle.
      // Note: this is a shallow freeze, which is sufficient because both
      // fields are primitive strings (no nested objects to worry about).
      const secrets: Secrets = Object.freeze({
        azureDevOpsPat,
        anthropicApiKey,
      });

      // Stage completion log: parameter names only, plus duration so the
      // dashboards (Req 8.3) can track SSM read latency. The values are
      // NOT included.
      logger.stage('secret-loader.load', Date.now() - startedAtMs, {
        patParameterName,
        anthropicKeyParameterName,
      });

      return secrets;
    },
  };
}

/**
 * Validate that an SSM-returned `Parameter.Value` is a non-empty, non-
 * whitespace-only string. We DON'T return the trimmed value because PATs
 * and API keys are opaque tokens — trimming a legitimately-leading-space
 * key (extraordinarily rare, but possible for human-edited values) would
 * silently break authentication. The trim check is gate-only.
 */
function extractValue(raw: string | undefined, parameterName: string): string {
  if (raw === undefined || raw === '' || raw.trim() === '') {
    throw new SecretNotConfiguredError(parameterName);
  }
  return raw;
}
