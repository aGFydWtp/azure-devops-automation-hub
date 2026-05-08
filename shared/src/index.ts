// Public surface of the @event-router/shared package.
// Real exports (routing, env-var-contract, idempotency-config, testing/fixtures)
// are added in tasks 1.3 - 1.5 per .kiro/specs/event-router-platform/tasks.md.

export { type AzureEventType, isAzureEventType } from './azure-event-types.js';
export { CanonicalEvent, type CanonicalEventResource } from './canonical-event.js';
export type {
  BaseEnvVars,
  BuildEnvVars,
  CodeBuildEnvVars,
  EnvVarContract,
  PullRequestEnvVars,
  WorkItemEnvVars,
} from './env-var-contract.js';
export {
  createIdempotencyConfig,
  type IdempotencyConfigBundle,
  type IdempotencyRole,
} from './idempotency-config.js';
export type { RoutingEntry } from './routing.js';
