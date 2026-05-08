// SSM Parameter Store paths used by the Router Lambda.
//
// Requirements covered: 10.3, 10.4, 10.5
// Boundary: lambda/router/ssm-paths (task 2.8)
//
// Spec anchors:
// - design.md "File Structure Plan" line 223: Router has a dedicated
//   `ssm-paths.ts` that builds `/event-router/{env}/...` paths from the
//   environment slug, keeping the env -> path mapping in one place.
// - design.md line 284 / 1006: the SecureString shared-secret lives at
//   `/event-router/{env}/auth/shared-secret` (bootstrap-managed via AWS CLI;
//   not provisioned by CDK).
// - design.md line 1011: the Main Queue URL is published to
//   `/event-router/{env}/sqs/main-queue-url` (CDK-managed String shell with
//   self-reference at deploy time).
// - requirements.md 10.5: parameter paths are partitioned per environment
//   (`/event-router/{env}/...`) so dev/staging/prod share the same IaC.
//
// We deliberately keep this module pure — only string construction, no SSM
// I/O — so the handler can resolve paths at request time without a startup
// I/O dependency. The `env` slug is read from `process.env.ENVIRONMENT`
// (CDK injects it). A missing/empty `ENVIRONMENT` is fatal: the Router
// cannot pick a parameter without it, so we throw a clear error rather than
// silently fall back to a default that would cross environments
// (Req 10.5: dev/staging/prod must not share a parameter path). The handler
// catches this throw on the first SSM-bound code path and maps it to the
// `error:unhandled` 500 terminal classification (design.md line 1225).

/** Read the environment slug used to build SSM parameter paths. */
function readEnv(): string {
  const raw = process.env.ENVIRONMENT;
  if (raw === undefined || raw === '') {
    throw new Error(
      'ENVIRONMENT is not set: Router Lambda requires CDK-injected ENVIRONMENT to build /event-router/{env}/... SSM paths (Req 10.5).',
    );
  }
  return raw;
}

/**
 * SSM SecureString path that holds the Service Hook Basic-auth shared secret.
 *
 * design.md line 284 fixes the path shape `/event-router/{env}/auth/shared-secret`.
 */
export function getAuthSharedSecretPath(): string {
  return `/event-router/${readEnv()}/auth/shared-secret`;
}

/**
 * SSM String path that publishes the Main Queue URL (CDK-managed, deploy-time
 * self-reference).
 *
 * design.md line 1011 fixes the path shape `/event-router/{env}/sqs/main-queue-url`.
 */
export function getMainQueueUrlPath(): string {
  return `/event-router/${readEnv()}/sqs/main-queue-url`;
}
