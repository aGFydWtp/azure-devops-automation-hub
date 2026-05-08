// Unit tests for `result-log.ts` — structured result classification log
// + EMF `RouterResult` metric emission with redaction.
//
// Requirements: 1.6, 8.1, 8.3, 8.4, 10.6
// Boundary: lambda/router/result-log (task 2.5)
//
// Behavioral seam (per task 2.5 "Observable"):
//  - exactly ONE log line per `emitResult()` call, tagged with the
//    matching `result_kind` (5 enumerated kinds);
//  - exactly ONE `RouterResult` EMF metric (Count=1) with Dimensions
//    `result_kind` + `event_type` per call;
//  - secret-bearing field names are redacted before they leave Logger or
//    Metrics, so a known plaintext secret never appears in either output
//    (Req 1.6 / 8.4).

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __resetForTest,
  emitResult,
  getMetricsForTest,
  REDACTED,
  REDACTION_KEY_PATTERNS,
} from './result-log.js';
import type { RouterResult } from './types.js';

// Capture stdout writes (Powertools Logger writes JSON lines to stdout via
// `process.stdout.write` / `console.log`). Tests intercept both surfaces
// to avoid binding to one specific transport implementation.
let stdoutWrites: string[] = [];
let consoleLogSpy: ReturnType<typeof vi.spyOn>;
let consoleInfoSpy: ReturnType<typeof vi.spyOn>;
let stdoutSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  stdoutWrites = [];
  __resetForTest();
  consoleLogSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    stdoutWrites.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  });
  consoleInfoSpy = vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => {
    stdoutWrites.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  });
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown): boolean => {
    stdoutWrites.push(typeof chunk === 'string' ? chunk : String(chunk));
    return true;
  }) as never);
});

afterEach(() => {
  consoleLogSpy.mockRestore();
  consoleInfoSpy.mockRestore();
  stdoutSpy.mockRestore();
});

// A "result log line" is the Powertools Logger output (which carries a
// top-level `level` field) tagged with `result_kind`. The Powertools
// Metrics EMF output also contains `result_kind` (as a Dimension), so the
// `level` discriminator is what separates the structured log we own from
// the EMF metric blob.
function isResultLogLine(parsed: Record<string, unknown>): boolean {
  return 'result_kind' in parsed && 'level' in parsed;
}

function findResultLogLine(): Record<string, unknown> {
  for (const raw of stdoutWrites) {
    for (const line of raw.split(/\n/)) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (isResultLogLine(parsed)) {
          return parsed;
        }
      } catch {
        // ignore non-JSON lines
      }
    }
  }
  throw new Error(
    `no Powertools Logger line containing 'result_kind' was emitted. captured: ${JSON.stringify(
      stdoutWrites,
    )}`,
  );
}

function countResultLogLines(): number {
  let count = 0;
  for (const raw of stdoutWrites) {
    for (const line of raw.split(/\n/)) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (isResultLogLine(parsed)) count += 1;
      } catch {
        // ignore non-JSON lines
      }
    }
  }
  return count;
}

function findEmfMetricLine(): Record<string, unknown> {
  // EMF blob carries `_aws.CloudWatchMetrics` as a top-level field.
  for (const raw of stdoutWrites) {
    for (const line of raw.split(/\n/)) {
      const trimmed = line.trim();
      if (trimmed === '') continue;
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if ('_aws' in parsed) return parsed;
      } catch {
        // ignore non-JSON lines
      }
    }
  }
  throw new Error(`no EMF metric line emitted. captured: ${JSON.stringify(stdoutWrites)}`);
}

describe('emitResult — exactly one log + one metric per call (Req 8.1, 8.3)', () => {
  // Drive every supported kind through the same gate: per design line 1247,
  // the `RouterResult` metric carries Dimensions `result_kind` and
  // `event_type`, and per design line 671 `result-log.ts` outputs exactly
  // one classification per Router invocation.
  const cases: Array<{
    name: string;
    result: RouterResult;
    expectedKind: string;
    expectedEventType: string;
  }> = [
    {
      name: 'accepted',
      result: {
        kind: 'accepted',
        eventType: 'git.pullrequest.created',
        correlationId: 'sub-1:notif-1',
        traceId: '11111111-2222-4333-8444-555555555555',
        receivedAt: '2026-05-08T12:00:00.000Z',
        resourceIds: {
          repositoryId: 'repo-1',
          pullRequestId: 10,
          sourceCommit: 'abc123',
        },
      },
      expectedKind: 'accepted',
      expectedEventType: 'git.pullrequest.created',
    },
    {
      name: 'deduped',
      result: {
        kind: 'deduped',
        eventType: 'git.pullrequest.updated',
        correlationId: 'sub-1:notif-2',
      },
      expectedKind: 'deduped',
      expectedEventType: 'git.pullrequest.updated',
    },
    {
      name: 'rejected:not-routed',
      result: {
        kind: 'rejected:not-routed',
        eventType: 'workitem.unsupported',
      },
      expectedKind: 'rejected:not-routed',
      expectedEventType: 'workitem.unsupported',
    },
    {
      name: 'rejected:auth',
      result: {
        kind: 'rejected:auth',
        failureReason: 'auth_failed',
      },
      expectedKind: 'rejected:auth',
      expectedEventType: 'unknown',
    },
    {
      name: 'rejected:bad-request',
      result: {
        kind: 'rejected:bad-request',
        failureReason: 'missing_subscriptionId',
      },
      expectedKind: 'rejected:bad-request',
      expectedEventType: 'unknown',
    },
  ];

  for (const tc of cases) {
    it(`${tc.name}: emits exactly one structured log line tagged result_kind=${tc.expectedKind}`, () => {
      emitResult(tc.result);

      expect(countResultLogLines()).toBe(1);
      const line = findResultLogLine();
      expect(line.result_kind).toBe(tc.expectedKind);
    });

    it(`${tc.name}: emits exactly one RouterResult metric (Count=1) with Dimensions result_kind + event_type`, () => {
      emitResult(tc.result);

      const captured = getMetricsForTest();
      expect(captured).toHaveLength(1);
      const [m] = captured;
      if (m === undefined) throw new Error('expected captured metric');
      expect(m.name).toBe('RouterResult');
      expect(m.value).toBe(1);
      expect(m.unit).toBe('Count');
      expect(m.dimensions).toMatchObject({
        result_kind: tc.expectedKind,
        event_type: tc.expectedEventType,
      });
    });

    it(`${tc.name}: actually emits an EMF blob (RouterResult metric) on stdout with the expected dimension values`, () => {
      // Strengthens the previous test: confirms the metric is not just
      // captured by the test side-channel but also reaches the real
      // Powertools EMF stdout transport (design line 1246).
      emitResult(tc.result);

      const emf = findEmfMetricLine();
      const aws = emf._aws as { CloudWatchMetrics: Array<{ Metrics: Array<{ Name: string }> }> };
      expect(aws).toBeDefined();
      const metricNames = aws.CloudWatchMetrics.flatMap((cw) => cw.Metrics.map((mm) => mm.Name));
      expect(metricNames).toContain('RouterResult');
      // Dimension values are surfaced as top-level fields on the EMF blob.
      expect(emf.result_kind).toBe(tc.expectedKind);
      expect(emf.event_type).toBe(tc.expectedEventType);
    });
  }

  it('preserves observability metadata on the structured log payload', () => {
    emitResult({
      kind: 'accepted',
      eventType: 'git.pullrequest.created',
      correlationId: 'sub-1:notif-1',
      traceId: '11111111-2222-4333-8444-555555555555',
      receivedAt: '2026-05-08T12:00:00.000Z',
      resourceIds: {
        repositoryId: 'repo-1',
        pullRequestId: 10,
        sourceCommit: 'abc123',
      },
    });

    const line = findResultLogLine();
    expect(line.traceId).toBe('11111111-2222-4333-8444-555555555555');
    expect(line.receivedAt).toBe('2026-05-08T12:00:00.000Z');
    expect(line.resourceIds).toMatchObject({
      repositoryId: 'repo-1',
      pullRequestId: 10,
      sourceCommit: 'abc123',
    });
  });
});

describe('emitResult — secret redaction (Req 1.6, 8.4)', () => {
  const KNOWN_SECRET = 'super-secret-rotation-1-shhh';

  // The redaction patterns enumerate which structured-log keys are
  // sensitive. The list is exposed for transparency / external review;
  // the tests below confirm each pattern reaches the JSON output stage
  // redacted, irrespective of which kind the result was tagged with.
  it('exposes a non-empty redaction key list covering common secret-bearing field names', () => {
    expect(REDACTION_KEY_PATTERNS.length).toBeGreaterThan(0);
    const joined = REDACTION_KEY_PATTERNS.map((p) => p.source).join('|');
    expect(joined.toLowerCase()).toMatch(/password/);
    expect(joined.toLowerCase()).toMatch(/secret/);
    expect(joined.toLowerCase()).toMatch(/token/);
    expect(joined.toLowerCase()).toMatch(/authorization/);
  });

  it('redacts a sensitive-looking field on the log payload — secret value never appears verbatim', () => {
    // Construct a result that *should not* carry a secret, but force-feed
    // one through a sensitive field name to confirm the redaction guard
    // is wired into the actual emission path. We use a known secret string
    // as the field value and assert it does not appear in any captured
    // stdout line.
    emitResult({
      kind: 'rejected:auth',
      failureReason: 'auth_failed',
      // Cast through `unknown` because RouterResult does not declare these
      // fields (deliberate). The redaction must defend against any extra
      // secret-bearing field that a future refactor accidentally adds.
      ...({ password: KNOWN_SECRET, Authorization: `Basic ${KNOWN_SECRET}` } as unknown as Record<
        string,
        string
      >),
    } as RouterResult);

    const all = stdoutWrites.join('\n');
    expect(all).not.toContain(KNOWN_SECRET);

    const line = findResultLogLine();
    if ('password' in line) {
      expect(line.password).toBe(REDACTED);
    }
    if ('Authorization' in line) {
      expect(line.Authorization).toBe(REDACTED);
    }
  });

  it('redacts sensitive-looking nested fields inside resourceIds metadata', () => {
    emitResult({
      kind: 'accepted',
      eventType: 'git.pullrequest.created',
      correlationId: 'sub-1:notif-1',
      resourceIds: {
        repositoryId: 'repo-1',
        token: KNOWN_SECRET,
      },
    });

    const all = stdoutWrites.join('\n');
    expect(all).not.toContain(KNOWN_SECRET);
    const line = findResultLogLine();
    expect(line.resourceIds).toMatchObject({
      repositoryId: 'repo-1',
      token: REDACTED,
    });
  });

  it('does not echo a known secret string across ANY of the five result kinds', () => {
    // Hostile-payload sweep: feed every kind with a sensitive field set
    // and assert the secret never reaches stdout regardless of which
    // classification is emitted.
    const sweep: RouterResult[] = [
      {
        kind: 'accepted',
        eventType: 'git.pullrequest.created',
        correlationId: 'sub-1:notif-1',
        ...({ token: KNOWN_SECRET } as unknown as Record<string, string>),
      } as RouterResult,
      {
        kind: 'deduped',
        eventType: 'git.pullrequest.created',
        correlationId: 'sub-1:notif-2',
        ...({ secret: KNOWN_SECRET } as unknown as Record<string, string>),
      } as RouterResult,
      {
        kind: 'rejected:not-routed',
        eventType: 'workitem.unsupported',
        ...({ password: KNOWN_SECRET } as unknown as Record<string, string>),
      } as RouterResult,
      {
        kind: 'rejected:auth',
        failureReason: 'auth_failed',
        ...({ Authorization: `Basic ${KNOWN_SECRET}` } as unknown as Record<string, string>),
      } as RouterResult,
      {
        kind: 'rejected:bad-request',
        failureReason: 'missing_subscriptionId',
        ...({ apiToken: KNOWN_SECRET } as unknown as Record<string, string>),
      } as RouterResult,
    ];

    for (const r of sweep) {
      emitResult(r);
    }

    const all = stdoutWrites.join('\n');
    expect(all).not.toContain(KNOWN_SECRET);

    // And the captured metric stream must never mention the secret either
    // (Req 8.4: no secrets in metrics).
    const metrics = getMetricsForTest();
    expect(metrics.length).toBe(sweep.length);
    for (const m of metrics) {
      const json = JSON.stringify(m);
      expect(json).not.toContain(KNOWN_SECRET);
    }
  });

  it('does not include the failureReason value as a secret carrier — secret-shaped failureReasons stay redacted in dimensions', () => {
    // Defensive check: even if `failureReason` ever carried a sensitive
    // string (it must not, per types.ts contract), the metric Dimension
    // is `event_type`, NOT `failureReason`. Verify failureReason is
    // surfaced on the LOG only and never as a metric dimension value.
    emitResult({
      kind: 'rejected:auth',
      failureReason: 'auth_failed',
    });

    const captured = getMetricsForTest();
    const m = captured[0];
    if (m === undefined) throw new Error('expected captured metric');
    expect(Object.keys(m.dimensions)).toEqual(
      expect.arrayContaining(['result_kind', 'event_type']),
    );
    expect(Object.keys(m.dimensions)).not.toContain('failureReason');
  });
});

describe('emitResult — every call publishes its metric immediately (single-metric semantics)', () => {
  // Each call is independent; calling emitResult twice must produce two
  // separate `RouterResult` data points (not one with multiple values),
  // because the dimension set changes per call (result_kind / event_type
  // differ). Confirms the implementation does not lazily aggregate.
  it('two consecutive calls produce two separate captured metrics', () => {
    emitResult({
      kind: 'accepted',
      eventType: 'git.pullrequest.created',
      correlationId: 'a',
    });
    emitResult({
      kind: 'deduped',
      eventType: 'git.pullrequest.updated',
      correlationId: 'b',
    });

    const captured = getMetricsForTest();
    expect(captured).toHaveLength(2);
    expect(captured[0]?.dimensions.result_kind).toBe('accepted');
    expect(captured[1]?.dimensions.result_kind).toBe('deduped');
  });
});
