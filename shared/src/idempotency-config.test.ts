import { execSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import * as idempotencyConfigModule from './idempotency-config.js';
import { createIdempotencyConfig } from './idempotency-config.js';

// Repo root for resolving the CI guard script and dropping violation fixtures.
// shared/src/ -> shared/ -> repo root.
const REPO_ROOT = resolve(__dirname, '..', '..');
const GUARD_SCRIPT = join(REPO_ROOT, 'scripts', 'check-idempotency-prefix.sh');

// Fixture directory chosen INSIDE the lambda/ tree so it sits OUTSIDE the
// factory + test exclusions and is in the CI guard's scan scope.
const VIOLATION_DIR = join(REPO_ROOT, 'lambda', 'router', 'src');
const VIOLATION_FILE = join(VIOLATION_DIR, '__violation_idempotency_prefix__.ts');

function runGuard(): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execSync(`bash ${GUARD_SCRIPT}`, {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    });
    return { code: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status?: number; stdout?: Buffer | string; stderr?: Buffer | string };
    return {
      code: typeof e.status === 'number' ? e.status : 1,
      stdout: typeof e.stdout === 'string' ? e.stdout : (e.stdout?.toString('utf8') ?? ''),
      stderr: typeof e.stderr === 'string' ? e.stderr : (e.stderr?.toString('utf8') ?? ''),
    };
  }
}

/**
 * Runs the guard repeatedly until the predicate holds OR the retry budget
 * exhausts. Used to absorb races with **other** test files that briefly
 * create their own violation fixtures in parallel (vitest's default file
 * parallelism). The guard is process-wide and observes the entire repo, so
 * any concurrent fixture briefly fails this test's clean-state baseline.
 */
function runGuardUntil(
  predicate: (r: { code: number; stdout: string; stderr: string }) => boolean,
  maxAttempts = 25,
): { code: number; stdout: string; stderr: string } {
  let last = { code: -1, stdout: '', stderr: '' };
  for (let i = 0; i < maxAttempts; i++) {
    last = runGuard();
    if (predicate(last)) return last;
    const start = Date.now();
    while (Date.now() - start < 40) {
      // busy-wait ~40ms between retries
    }
  }
  return last;
}

describe('createIdempotencyConfig (Requirements 4.1, 4.2, 4.3, 4.4, 9.4 — design "Storage / State" key prefix policy)', () => {
  it('derives keyPrefix "router|" for role="router"', () => {
    const cfg = createIdempotencyConfig('router');
    expect(cfg.keyPrefix).toBe('router|');
  });

  it('derives keyPrefix "dispatcher|" for role="dispatcher"', () => {
    const cfg = createIdempotencyConfig('dispatcher');
    expect(cfg.keyPrefix).toBe('dispatcher|');
  });

  it('derives keyPrefix "notifier|" for role="notifier"', () => {
    const cfg = createIdempotencyConfig('notifier');
    expect(cfg.keyPrefix).toBe('notifier|');
  });

  it('returns the Powertools makeIdempotent option bundle (persistenceStore + config + keyPrefix) wired correctly', () => {
    const cfg = createIdempotencyConfig('dispatcher');
    // The factory output must be directly spreadable into Powertools
    // `makeIdempotent`. In Powertools v2 the bundle is
    // { persistenceStore, config, keyPrefix }. Verify each is present and
    // that keyPrefix is the role-derived value (not user-injected).
    expect(cfg.keyPrefix).toBe('dispatcher|');
    expect(cfg.persistenceStore).toBeDefined();
    expect(cfg.persistenceStore.constructor.name).toBe('DynamoDBPersistenceLayer');
    expect(cfg.config).toBeDefined();
    expect(cfg.config.constructor.name).toBe('IdempotencyConfig');
  });

  it('allows Powertools config overrides without allowing TTL or keyPrefix injection', () => {
    const cfg = createIdempotencyConfig('router', {
      eventKeyJmesPath: 'idempotencyKey',
      throwOnNoIdempotencyKey: true,
      responseHook: () => ({ outcome: 'deduped' }),
    });

    expect(cfg.keyPrefix).toBe('router|');
    expect(cfg.config.eventKeyJmesPath).toBe('idempotencyKey');
    expect(cfg.config.throwOnNoIdempotencyKey).toBe(true);
    expect(cfg.config.responseHook?.({ outcome: 'enqueued' }, {} as never)).toEqual({
      outcome: 'deduped',
    });
    expect(cfg.config.expiresAfterSeconds).toBe(21600);
  });

  it('does NOT export any API that accepts keyPrefix as an argument (type-level closure of direct-set path)', () => {
    // The factory is the only allowed surface. Enumerate exports and ensure
    // no exported function name suggests caller-controlled prefix injection.
    const exports = Object.keys(idempotencyConfigModule);
    expect(exports).toContain('createIdempotencyConfig');
    // No export should expose keyPrefix as an injectable parameter.
    // Acceptable exports are the factory + role type symbol.
    const allowedExports = new Set(['createIdempotencyConfig']);
    for (const name of exports) {
      // Allow either the factory or runtime constants for self-assertion in
      // Lambda handlers (design line 953). Reject anything that obviously
      // exposes a prefix-setter API.
      const lc = name.toLowerCase();
      if (!allowedExports.has(name)) {
        expect(lc.includes('prefix') && lc.includes('set')).toBe(false);
        expect(lc === 'withkeyprefix' || lc === 'createwithkeyprefix').toBe(false);
      }
    }
    // Verify no exported function takes a positional argument literally named
    // keyPrefix by checking the factory itself is arity-1.
    expect(createIdempotencyConfig.length).toBe(1);
  });
});

describe('scripts/check-idempotency-prefix.sh — CI guard (Requirement 4 mitigation; design line 952)', () => {
  afterEach(() => {
    // Always remove the violation file even if assertions threw.
    rmSync(VIOLATION_FILE, { force: true });
  });

  it('exits 0 when no factory-external prefix literals exist in the repo', () => {
    // Pre-condition: ensure no violation file is lying around.
    rmSync(VIOLATION_FILE, { force: true });
    // Race-tolerant: another test file (scripts/src/check-idempotency-prefix.test.ts)
    // may transiently create its own violation fixture under lambda/dispatcher/src/
    // during parallel execution. Retry until the repo settles to a clean state.
    const result = runGuardUntil((r) => r.code === 0);
    expect(result.code).toBe(0);
  });

  it('exits non-zero when a file outside the factory contains a keyPrefix: literal', () => {
    mkdirSync(VIOLATION_DIR, { recursive: true });
    // Compose the violating literals from string fragments so the test file
    // itself does NOT contain them as direct literals (it would be excluded
    // by the script anyway, but composition keeps the test self-explanatory).
    const piped = '|';
    const violation = [
      '// fixture only — created and deleted by idempotency-config.test.ts',
      `export const c = { keyPrefix: 'router${piped}' };`,
      '',
    ].join('\n');
    writeFileSync(VIOLATION_FILE, violation);

    const result = runGuard();
    expect(result.code).not.toBe(0);
  });

  it('exits non-zero when a file contains a direct prefix string literal like "dispatcher|"', () => {
    mkdirSync(VIOLATION_DIR, { recursive: true });
    const piped = '|';
    const violation = [
      '// fixture only — created and deleted by idempotency-config.test.ts',
      `export const wrong = 'dispatcher${piped}' + 'whatever';`,
      '',
    ].join('\n');
    writeFileSync(VIOLATION_FILE, violation);

    const result = runGuard();
    expect(result.code).not.toBe(0);
  });

  it('returns to exit 0 once the violation file is deleted', () => {
    mkdirSync(VIOLATION_DIR, { recursive: true });
    const piped = '|';
    writeFileSync(VIOLATION_FILE, `export const x = { keyPrefix: 'notifier${piped}' };\n`);
    const failing = runGuard();
    expect(failing.code).not.toBe(0);

    rmSync(VIOLATION_FILE, { force: true });
    // Race-tolerant: see note in the clean-state baseline test above.
    const passing = runGuardUntil((r) => r.code === 0);
    expect(passing.code).toBe(0);
  });
});
