// JSON-line structured logger for the pr-review worker.
//
// Requirements covered: 1.6, 5.3, 8.1, 8.2, 8.3, 8.4, 8.5
// Boundary: workers/pr-review/logger (task 2.2)
//
// Spec anchors:
// - requirements.md Req 1.6 / Req 5.3: PAT / API key / authorization header
//   values MUST NOT appear in CloudWatch Logs or surface in error messages.
//   The redaction allowlist below intercepts the 5 well-known secret-bearing
//   field names before serialization. Callers SHOULD avoid placing secrets in
//   logs to begin with; the allowlist is a defense-in-depth backstop.
// - requirements.md Req 8.1: every worker log line is JSON, one record per
//   `process.stdout.write` call, with `correlationId` always present. We
//   deliberately bypass `console.*` because Node's console.log emits via
//   `process.stdout` but is not guaranteed to flush atomically when the
//   output is large; using `process.stdout.write` keeps each record an
//   indivisible single write.
// - requirements.md Req 8.2: callers bind eventType, organization, project,
//   repositoryId, pullRequestId, sourceCommit, mergeCommitId... via
//   `baseFields` once at startup; every subsequent record inherits them.
// - requirements.md Req 8.3: `stage(name, durationMs, extra?)` writes a single
//   info-level record carrying `stage` + `durationMs` so dashboards can
//   aggregate stage timing without parsing message strings.
// - requirements.md Req 8.4 / Req 8.5: HTTP status, retry count, response size,
//   token counts ride as plain `fields` on a per-call basis.
//
// Design notes:
// - Redaction is shallow / top-level only. The task spec says "該当する
//   フィールド値" (the value of the matching field), so we don't recursively
//   walk arbitrary nested objects. This keeps behavior predictable and avoids
//   surprising callers who legitimately log structured response bodies.
// - `traceId` is omitted from the record entirely when not provided (rather
//   than emitted as `undefined`) so CloudWatch Logs Insights queries don't
//   need to special-case missing-vs-null.

export type LogLevel = 'info' | 'warn' | 'error';

export type LoggerOptions = {
  correlationId: string;
  traceId?: string;
  baseFields?: Record<string, unknown>;
};

export type Logger = {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
  stage(name: string, durationMs: number, extra?: Record<string, unknown>): void;
};

// CASE-SENSITIVE allowlist. Callers MUST use these exact key names when
// passing secret-bearing values for the redaction to engage.
const REDACT_KEYS: ReadonlySet<string> = new Set([
  'azure_devops_pat',
  'anthropic_api_key',
  'authorization',
  'pat',
  'apiKey',
]);

const REDACTED = '***REDACTED***';

function redactShallow(fields: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    out[key] = REDACT_KEYS.has(key) ? REDACTED : value;
  }
  return out;
}

export function createLogger(opts: LoggerOptions): Logger {
  const { correlationId, traceId, baseFields } = opts;
  // Pre-redact baseFields once so we don't reprocess them on every call.
  const safeBase: Record<string, unknown> = baseFields ? redactShallow(baseFields) : {};

  function write(
    level: LogLevel,
    message: string,
    fields: Record<string, unknown> | undefined,
  ): void {
    const safeFields = fields ? redactShallow(fields) : {};
    const payload: Record<string, unknown> = {
      level,
      message,
      correlationId,
      timestamp: new Date().toISOString(),
      ...(traceId !== undefined ? { traceId } : {}),
      ...safeBase,
      ...safeFields,
    };
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  }

  return {
    info(message, fields) {
      write('info', message, fields);
    },
    warn(message, fields) {
      write('warn', message, fields);
    },
    error(message, fields) {
      write('error', message, fields);
    },
    stage(name, durationMs, extra) {
      // stage records are info-level by spec; the message echoes the stage
      // name so log scans without field-aware tooling are still readable.
      write('info', name, { stage: name, durationMs, ...(extra ?? {}) });
    },
  };
}
