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
// Worker-side defense-in-depth test fixtures (Requirement 11.4 / design.md
// lines 47, 267, 652). The platform's dedup contract is fully owned by
// Router 6h + Dispatcher 14d + StartBuild idempotencyToken 5min; these
// fixtures are a handoff aid for worker-side CORRELATION_ID-based tests, not
// a precondition of platform correctness.
export {
  BUILD_FIXTURE,
  fixedCorrelationId,
  fixedTraceId,
  PR_FIXTURE,
  WORK_ITEM_FIXTURE,
} from './testing/fixtures.js';
