// Public entry point for the @event-router/dispatcher Lambda package.
//
// The Lambda runtime targets `dist/handler.js` directly (see
// `lambda/dispatcher/package.json` `"main": "./dist/handler.js"`); this
// file re-exports the handler factory + production handler so other
// modules in the monorepo (and CDK bundling tooling that prefers a
// single index entry) have a stable import surface.
//
// Boundary: lambda/dispatcher/index (task 3.6 — replaces placeholder).

export type {
  CreateHandlerOptions,
  DispatcherLoggerLike,
  DispatcherMetricsLike,
} from './handler.js';
export { _resetForTesting, createHandler, handler } from './handler.js';
