// Type-level tests for `AzureEventType` union and `isAzureEventType` guard
// (Requirement 2.1, 11.1).
//
// File extension `.types-test.ts` — picked up by tsc but NOT by vitest.

import type { AzureEventType } from './azure-event-types.js';
import { isAzureEventType } from './azure-event-types.js';

// --- Positive control: every supported eventType is assignable. -------------
const _pr1: AzureEventType = 'git.pullrequest.created';
const _pr2: AzureEventType = 'git.pullrequest.updated';
const _wi1: AzureEventType = 'workitem.created';
const _wi2: AzureEventType = 'workitem.updated';
const _build: AzureEventType = 'build.complete';

// --- Negative gate: arbitrary strings are rejected by the union. ------------
// @ts-expect-error — only the AzureEventType members are accepted.
const _unsupported: AzureEventType = 'release.deployment.completed';

// @ts-expect-error — empty string is not a member.
const _empty: AzureEventType = '';

// --- Type guard narrows to AzureEventType. ----------------------------------
const candidate: string = 'git.pullrequest.created';
if (isAzureEventType(candidate)) {
  // Inside this branch, candidate must be assignable to AzureEventType.
  const narrowed: AzureEventType = candidate;
  void narrowed;
}

export type _AzureEventTypeTestExports = [
  typeof _pr1,
  typeof _pr2,
  typeof _wi1,
  typeof _wi2,
  typeof _build,
  typeof _unsupported,
  typeof _empty,
];
