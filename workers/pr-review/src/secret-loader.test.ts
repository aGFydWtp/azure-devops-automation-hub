// Unit tests for `secret-loader.ts` — SSM SecureString load with KMS decrypt.
//
// Requirements covered: 4.6, 5.1, 5.2, 5.3, 5.6, 9.5
// Boundary: workers/pr-review/secret-loader (task 3.1)
//
// Spec anchors:
// - requirements.md Req 4.6: Claude API key MUST be loaded from SSM SecureString
//   at runtime (no buildspec plain value, no PLAINTEXT env, no PR-comment body).
// - requirements.md Req 5.1: Azure DevOps PAT MUST come from SSM SecureString
//   (KMS-encrypted) — not Secrets Manager, not plain `String`.
// - requirements.md Req 5.2: Same SecureString-only contract for Anthropic key.
// - requirements.md Req 5.3: PAT / API key MUST NOT appear in CloudWatch Logs,
//   PR comment body, CodeBuild output, or error messages. This test asserts
//   the loader never includes secret values in any logger call argument.
// - requirements.md Req 5.6: SSM value rotation must take effect on the next
//   worker start without code / CDK redeploy → loader reads fresh values on
//   every `load()` call (no module-level cache); we don't write back to
//   `process.env` so a stale env value cannot shadow the fresh SSM read.
// - requirements.md Req 9.5: Unit tests MUST NOT require real PAT / API key
//   values. Every test below uses obvious dummy strings; the test
//   `runs entirely with dummy values (Req 9.5)` makes that assertion explicit.
//
// Test strategy notes:
// - We mock `SSMClient` with `aws-sdk-client-mock`. This intercepts at the
//   `client.send()` boundary, so we can verify `WithDecryption: true` was set
//   on both `GetParameterCommand` inputs without any real AWS call.
// - The redaction test (e) does NOT rely on the `logger.ts` allowlist. It
//   stringifies every argument passed to every logger method and asserts the
//   dummy secret values do not appear, because the loader's contract is
//   "never pass secret values to the logger" — not "rely on logger redaction".

import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from './logger.js';
import { createSecretLoader, SecretNotConfiguredError } from './secret-loader.js';

// Dummy values used across every test. Chosen to be obviously fake so a
// grep over the test file makes Req 9.5 compliance trivially auditable.
const DUMMY_PAT = 'dummy-pat-value-xyz';
const DUMMY_ANTHROPIC_KEY = 'dummy-anthropic-key-abc';
const PAT_PARAM_NAME = '/test/event-router/pr-review/azure-devops-pat';
const ANTHROPIC_PARAM_NAME = '/test/event-router/pr-review/anthropic-api-key';

const ssmMock = mockClient(SSMClient);

/**
 * Build a `Logger`-shaped object backed by `vi.fn()` mocks so tests can
 * inspect every call (method, message, fields) without relying on stdout
 * capture. Returned object is structurally compatible with the production
 * `Logger` type — we cast to `Logger` for typing purposes only.
 */
function createTestLogger(): {
  logger: Logger;
  calls: {
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
    stage: ReturnType<typeof vi.fn>;
  };
} {
  const info = vi.fn();
  const warn = vi.fn();
  const error = vi.fn();
  const stage = vi.fn();
  const logger: Logger = { info, warn, error, stage };
  return { logger, calls: { info, warn, error, stage } };
}

/**
 * Flatten every argument across every logger call into a single string blob
 * so a single `expect(...).not.toContain(secret)` covers info / warn / error /
 * stage in one assertion.
 */
function joinAllLoggerArgs(calls: ReturnType<typeof createTestLogger>['calls']): string {
  const everyCall = [
    ...calls.info.mock.calls,
    ...calls.warn.mock.calls,
    ...calls.error.mock.calls,
    ...calls.stage.mock.calls,
  ];
  return everyCall
    .map((args) =>
      args
        .map((arg: unknown) => (typeof arg === 'string' ? arg : JSON.stringify(arg, null, 0)))
        .join('|'),
    )
    .join('||');
}

beforeEach(() => {
  ssmMock.reset();
});

afterEach(() => {
  ssmMock.reset();
});

describe('createSecretLoader', () => {
  it('(a) calls GetParameterCommand twice with WithDecryption: true', async () => {
    // The KMS-decrypt step is the whole point of using SecureString. If we
    // ever lose `WithDecryption: true`, SSM returns the ciphertext blob and
    // every downstream Azure / Anthropic call fails authentication. We
    // assert it on BOTH parameter reads independently.
    ssmMock.on(GetParameterCommand, { Name: PAT_PARAM_NAME }).resolves({
      Parameter: { Value: DUMMY_PAT },
    });
    ssmMock.on(GetParameterCommand, { Name: ANTHROPIC_PARAM_NAME }).resolves({
      Parameter: { Value: DUMMY_ANTHROPIC_KEY },
    });

    const { logger } = createTestLogger();
    const loader = createSecretLoader({
      ssmClient: ssmMock as unknown as SSMClient,
      patParameterName: PAT_PARAM_NAME,
      anthropicKeyParameterName: ANTHROPIC_PARAM_NAME,
      logger,
    });
    await loader.load();

    const calls = ssmMock.commandCalls(GetParameterCommand);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.args[0].input.WithDecryption).toBe(true);
    }

    // Each parameter must be requested exactly once. We don't enforce
    // ordering — load() runs the two reads in parallel — but we do enforce
    // "both names appeared".
    const names = calls.map((c) => c.args[0].input.Name).sort();
    expect(names).toEqual([PAT_PARAM_NAME, ANTHROPIC_PARAM_NAME].sort());
  });

  it('(b) propagates Parameter.Value into the returned Secrets', async () => {
    // The whole adapter exists to hand non-empty strings to the
    // orchestrator. If propagation breaks we silently authenticate with
    // empty PATs and start hitting 401s — exactly what env-validator and
    // SecretNotConfiguredError together prevent.
    ssmMock.on(GetParameterCommand, { Name: PAT_PARAM_NAME }).resolves({
      Parameter: { Value: DUMMY_PAT },
    });
    ssmMock.on(GetParameterCommand, { Name: ANTHROPIC_PARAM_NAME }).resolves({
      Parameter: { Value: DUMMY_ANTHROPIC_KEY },
    });

    const { logger } = createTestLogger();
    const loader = createSecretLoader({
      ssmClient: ssmMock as unknown as SSMClient,
      patParameterName: PAT_PARAM_NAME,
      anthropicKeyParameterName: ANTHROPIC_PARAM_NAME,
      logger,
    });
    const secrets = await loader.load();

    expect(secrets.azureDevOpsPat).toBe(DUMMY_PAT);
    expect(secrets.anthropicApiKey).toBe(DUMMY_ANTHROPIC_KEY);
  });

  it('(b.frozen) returns an Object.freeze-d Secrets', async () => {
    // Design.md SecretLoader Postcondition: "Secrets オブジェクトは frozen".
    // Freezing prevents downstream code from accidentally clobbering the
    // PAT mid-run (e.g., a test helper that mutates the object).
    ssmMock.on(GetParameterCommand, { Name: PAT_PARAM_NAME }).resolves({
      Parameter: { Value: DUMMY_PAT },
    });
    ssmMock.on(GetParameterCommand, { Name: ANTHROPIC_PARAM_NAME }).resolves({
      Parameter: { Value: DUMMY_ANTHROPIC_KEY },
    });

    const { logger } = createTestLogger();
    const loader = createSecretLoader({
      ssmClient: ssmMock as unknown as SSMClient,
      patParameterName: PAT_PARAM_NAME,
      anthropicKeyParameterName: ANTHROPIC_PARAM_NAME,
      logger,
    });
    const secrets = await loader.load();

    expect(Object.isFrozen(secrets)).toBe(true);
  });

  it('(c) re-throws AccessDeniedException unchanged', async () => {
    // Per Req 5.4, the worker's IAM role is intentionally narrow. An
    // AccessDenied here means the deployed CDK stack is misconfigured —
    // the operator needs the original SDK error (name + message) to
    // diagnose the missing `ssm:GetParameter` or `kms:Decrypt` grant. We
    // MUST NOT wrap or swallow it.
    const accessDenied = Object.assign(
      new Error('User: arn:aws:sts::... is not authorized to perform: ssm:GetParameter'),
      { name: 'AccessDeniedException' },
    );
    ssmMock.on(GetParameterCommand, { Name: PAT_PARAM_NAME }).rejects(accessDenied);
    // Anthropic call may or may not happen depending on Promise.all timing;
    // either way the load() rejection bubbles up.
    ssmMock.on(GetParameterCommand, { Name: ANTHROPIC_PARAM_NAME }).resolves({
      Parameter: { Value: DUMMY_ANTHROPIC_KEY },
    });

    const { logger } = createTestLogger();
    const loader = createSecretLoader({
      ssmClient: ssmMock as unknown as SSMClient,
      patParameterName: PAT_PARAM_NAME,
      anthropicKeyParameterName: ANTHROPIC_PARAM_NAME,
      logger,
    });

    // toThrow checks both prototype identity (same Error instance) and
    // name preservation. Using rejects.toThrow with the exact name lets
    // the orchestrator's stage=`input-validation` log path key off `.name`.
    await expect(loader.load()).rejects.toThrow(
      expect.objectContaining({ name: 'AccessDeniedException' }),
    );
  });

  it('(c.parameter-not-found) re-throws ParameterNotFound unchanged', async () => {
    // ParameterNotFound is the "operator forgot to `aws ssm put-parameter`"
    // signal. Same handling as AccessDenied: pass through so the input-
    // validation stage log records the exact AWS error name.
    const notFound = Object.assign(new Error('Parameter /test/... not found.'), {
      name: 'ParameterNotFound',
    });
    ssmMock.on(GetParameterCommand, { Name: PAT_PARAM_NAME }).resolves({
      Parameter: { Value: DUMMY_PAT },
    });
    ssmMock.on(GetParameterCommand, { Name: ANTHROPIC_PARAM_NAME }).rejects(notFound);

    const { logger } = createTestLogger();
    const loader = createSecretLoader({
      ssmClient: ssmMock as unknown as SSMClient,
      patParameterName: PAT_PARAM_NAME,
      anthropicKeyParameterName: ANTHROPIC_PARAM_NAME,
      logger,
    });

    await expect(loader.load()).rejects.toThrow(
      expect.objectContaining({ name: 'ParameterNotFound' }),
    );
  });

  it('(d.empty) throws SecretNotConfiguredError on empty Parameter.Value', async () => {
    // Operator created the SSM parameter but left the value empty (a
    // surprisingly common deploy mistake). We want to catch this with a
    // specific error type so the orchestrator can log a precise remediation
    // message instead of letting an empty PAT propagate to a 401 from
    // Azure DevOps.
    ssmMock.on(GetParameterCommand, { Name: PAT_PARAM_NAME }).resolves({
      Parameter: { Value: '' },
    });
    ssmMock.on(GetParameterCommand, { Name: ANTHROPIC_PARAM_NAME }).resolves({
      Parameter: { Value: DUMMY_ANTHROPIC_KEY },
    });

    const { logger } = createTestLogger();
    const loader = createSecretLoader({
      ssmClient: ssmMock as unknown as SSMClient,
      patParameterName: PAT_PARAM_NAME,
      anthropicKeyParameterName: ANTHROPIC_PARAM_NAME,
      logger,
    });

    await expect(loader.load()).rejects.toThrow(SecretNotConfiguredError);
    await expect(loader.load()).rejects.toMatchObject({ parameterName: PAT_PARAM_NAME });
  });

  it('(d.whitespace) throws SecretNotConfiguredError on whitespace-only value', async () => {
    // A `"   "` value is functionally identical to empty — Azure DevOps
    // strips header whitespace and rejects the basic-auth header. Catch it
    // at the loader boundary with the same SecretNotConfiguredError so the
    // operator sees the same remediation path.
    ssmMock.on(GetParameterCommand, { Name: PAT_PARAM_NAME }).resolves({
      Parameter: { Value: DUMMY_PAT },
    });
    ssmMock.on(GetParameterCommand, { Name: ANTHROPIC_PARAM_NAME }).resolves({
      Parameter: { Value: '   \t\n  ' },
    });

    const { logger } = createTestLogger();
    const loader = createSecretLoader({
      ssmClient: ssmMock as unknown as SSMClient,
      patParameterName: PAT_PARAM_NAME,
      anthropicKeyParameterName: ANTHROPIC_PARAM_NAME,
      logger,
    });

    await expect(loader.load()).rejects.toThrow(SecretNotConfiguredError);
    await expect(loader.load()).rejects.toMatchObject({
      parameterName: ANTHROPIC_PARAM_NAME,
    });
  });

  it('(d.undefined) throws SecretNotConfiguredError when Parameter is missing entirely', async () => {
    // SSM's `GetParameter` can return `{}` (no `Parameter` key) in some
    // edge cases — e.g., a future SDK version that surfaces a soft-empty
    // response. We coerce that to the same SecretNotConfiguredError rather
    // than letting an `undefined.Value` access throw a generic TypeError.
    ssmMock.on(GetParameterCommand, { Name: PAT_PARAM_NAME }).resolves({});
    ssmMock.on(GetParameterCommand, { Name: ANTHROPIC_PARAM_NAME }).resolves({
      Parameter: { Value: DUMMY_ANTHROPIC_KEY },
    });

    const { logger } = createTestLogger();
    const loader = createSecretLoader({
      ssmClient: ssmMock as unknown as SSMClient,
      patParameterName: PAT_PARAM_NAME,
      anthropicKeyParameterName: ANTHROPIC_PARAM_NAME,
      logger,
    });

    await expect(loader.load()).rejects.toThrow(SecretNotConfiguredError);
  });

  it('(e) never passes secret values to any logger method', async () => {
    // Req 5.3: PAT / API key MUST NOT appear in logs. We verify this
    // directly on the loader's contract — every string ever passed to
    // info / warn / error / stage is grep-ed for the dummy values. The
    // loader is the ONLY place that owns the raw plaintext, so its
    // discipline matters more than any downstream redaction.
    ssmMock.on(GetParameterCommand, { Name: PAT_PARAM_NAME }).resolves({
      Parameter: { Value: DUMMY_PAT },
    });
    ssmMock.on(GetParameterCommand, { Name: ANTHROPIC_PARAM_NAME }).resolves({
      Parameter: { Value: DUMMY_ANTHROPIC_KEY },
    });

    const { logger, calls } = createTestLogger();
    const loader = createSecretLoader({
      ssmClient: ssmMock as unknown as SSMClient,
      patParameterName: PAT_PARAM_NAME,
      anthropicKeyParameterName: ANTHROPIC_PARAM_NAME,
      logger,
    });
    await loader.load();

    const joined = joinAllLoggerArgs(calls);
    expect(joined).not.toContain(DUMMY_PAT);
    expect(joined).not.toContain(DUMMY_ANTHROPIC_KEY);

    // Positive control: parameter NAMES are fine to log (no secret content).
    // We assert at least one logger call mentions the parameter names so a
    // future refactor that accidentally drops logging entirely is also
    // flagged. (Operators rely on these names appearing in input-validation
    // stage logs.)
    expect(joined).toContain(PAT_PARAM_NAME);
    expect(joined).toContain(ANTHROPIC_PARAM_NAME);
  });

  it('(f) does not modify process.env', async () => {
    // Req 5.3 + design.md "blast radius 縮小": secrets live only on the
    // returned object. If we ever write back to `process.env`, a future
    // module spawning a child process would inherit the PAT — exactly the
    // wide-blast-radius failure mode this design avoids. Snapshot a
    // stringified `process.env` before/after; the entire object must be
    // bit-identical.
    ssmMock.on(GetParameterCommand, { Name: PAT_PARAM_NAME }).resolves({
      Parameter: { Value: DUMMY_PAT },
    });
    ssmMock.on(GetParameterCommand, { Name: ANTHROPIC_PARAM_NAME }).resolves({
      Parameter: { Value: DUMMY_ANTHROPIC_KEY },
    });

    const before = JSON.stringify(process.env);
    const { logger } = createTestLogger();
    const loader = createSecretLoader({
      ssmClient: ssmMock as unknown as SSMClient,
      patParameterName: PAT_PARAM_NAME,
      anthropicKeyParameterName: ANTHROPIC_PARAM_NAME,
      logger,
    });
    await loader.load();
    const after = JSON.stringify(process.env);

    expect(after).toEqual(before);
    // Defense-in-depth: explicit assertions on the two slots we're most
    // worried about being assigned (an operator running grep on a future
    // diff will land on these directly).
    expect(process.env.AZURE_DEVOPS_PAT).toBeUndefined();
    expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('(g) runs entirely with dummy values (Req 9.5)', async () => {
    // This is a meta-test that pins the Req 9.5 contract: the file must
    // never require a real PAT or API key. We assert the values used by
    // the suite are the obvious dummies and that no env-var lookup is
    // happening for real secrets.
    expect(DUMMY_PAT).toMatch(/^dummy-/);
    expect(DUMMY_ANTHROPIC_KEY).toMatch(/^dummy-/);
    // Sanity: the env doesn't supply real values to us either (paranoid
    // double-check in CI).
    expect(process.env.AZURE_DEVOPS_PAT).toBeUndefined();
    expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();

    ssmMock.on(GetParameterCommand, { Name: PAT_PARAM_NAME }).resolves({
      Parameter: { Value: DUMMY_PAT },
    });
    ssmMock.on(GetParameterCommand, { Name: ANTHROPIC_PARAM_NAME }).resolves({
      Parameter: { Value: DUMMY_ANTHROPIC_KEY },
    });

    const { logger } = createTestLogger();
    const loader = createSecretLoader({
      ssmClient: ssmMock as unknown as SSMClient,
      patParameterName: PAT_PARAM_NAME,
      anthropicKeyParameterName: ANTHROPIC_PARAM_NAME,
      logger,
    });
    const secrets = await loader.load();
    expect(secrets.azureDevOpsPat).toBe(DUMMY_PAT);
    expect(secrets.anthropicApiKey).toBe(DUMMY_ANTHROPIC_KEY);
  });

  it('runs both SSM reads in parallel (Promise.all, not sequential)', async () => {
    // We verify parallelism indirectly via call count: when both fetches
    // succeed, exactly 2 GetParameterCommand invocations land on the mock.
    // (A naive sequential `await … await` would also produce 2 calls; the
    // stronger check is the timing one, but timing tests are flaky in CI,
    // so we settle for "both initiated" via call count. The implementation
    // contract is enforced by code review of the Promise.all line.)
    ssmMock.on(GetParameterCommand, { Name: PAT_PARAM_NAME }).resolves({
      Parameter: { Value: DUMMY_PAT },
    });
    ssmMock.on(GetParameterCommand, { Name: ANTHROPIC_PARAM_NAME }).resolves({
      Parameter: { Value: DUMMY_ANTHROPIC_KEY },
    });

    const { logger } = createTestLogger();
    const loader = createSecretLoader({
      ssmClient: ssmMock as unknown as SSMClient,
      patParameterName: PAT_PARAM_NAME,
      anthropicKeyParameterName: ANTHROPIC_PARAM_NAME,
      logger,
    });
    await loader.load();

    expect(ssmMock.commandCalls(GetParameterCommand)).toHaveLength(2);
  });

  it('forwards AbortSignal to SSMClient.send when provided', async () => {
    // DeadlineGuard owns the AbortSignal; the loader's only job is to
    // forward it so an in-flight SSM call is cancelled when the 5-minute
    // budget is exhausted. We verify by checking the second arg of
    // `send()` for `abortSignal`.
    ssmMock.on(GetParameterCommand, { Name: PAT_PARAM_NAME }).resolves({
      Parameter: { Value: DUMMY_PAT },
    });
    ssmMock.on(GetParameterCommand, { Name: ANTHROPIC_PARAM_NAME }).resolves({
      Parameter: { Value: DUMMY_ANTHROPIC_KEY },
    });

    const controller = new AbortController();
    const { logger } = createTestLogger();
    const loader = createSecretLoader({
      ssmClient: ssmMock as unknown as SSMClient,
      patParameterName: PAT_PARAM_NAME,
      anthropicKeyParameterName: ANTHROPIC_PARAM_NAME,
      signal: controller.signal,
      logger,
    });
    await loader.load();

    const calls = ssmMock.commandCalls(GetParameterCommand);
    for (const call of calls) {
      // aws-sdk-client-mock records `send(command, options?)` — options is
      // the second positional arg, where `abortSignal` lives in the v3 SDK.
      const sendOptions = call.args[1] as { abortSignal?: AbortSignal } | undefined;
      expect(sendOptions?.abortSignal).toBe(controller.signal);
    }
  });
});
