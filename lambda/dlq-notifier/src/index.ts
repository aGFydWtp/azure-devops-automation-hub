// Production entry point for the @event-router/dlq-notifier Lambda.
//
// Re-exports the lazy-built `handler` (and the `createHandler` factory
// for completeness / tests). Lambda runtime invokes `handler`.
//
// Spec anchors:
// - design.md "Components and Interfaces" line 630: `dlq-notifier/handler.ts`
//   is the entry point exporting the EventBridge-Scheduler-driven DLQ
//   poller (4-step archive-first ordering inside Powertools wrapped fn).
// - design.md "DLQ Notifier Lambda" lines 869-925: invocation contract.

export type {
  CreateHandlerOptions,
  NotifierEvent,
  NotifierHandlerResult,
  NotifierLoggerLike,
} from './handler.js';
export { _resetHandlerForTesting, createHandler, handler } from './handler.js';
