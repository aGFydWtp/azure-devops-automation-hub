// Unit tests for `scripts/check-idempotency-prefix.sh` — CI guard that
// prevents factory-external Powertools Idempotency `keyPrefix` literals.
//
// Requirements covered: 4.1, 4.2, 4.3, 4.4, 9.4
// Boundary: scripts (task 7.4)
//
// Spec anchors:
// - design.md line 952: factory 外で keyPrefix object-property 形式リテラルや
//   role|-suffixed quoted string literals が使われていないことを CI の
//   grep スクリプト (`scripts/check-idempotency-prefix.sh`、`rg` ベース)で
//   検出 (詳細パターンは guard script の頭部コメント参照)。
// - design.md line 954: 衝突なしテスト + CI gating の 2 状態確認
//
// Observable (task 7.4):
//   1. 何も violation file が無いとき exit 0 (clean-state baseline)。
//   2. factory 外に keyPrefix object-property 形式のリテラルを置いた瞬間
//      exit 非 0 で、output にその違反ファイルパスが含まれる。
//   3. factory 外に role|-suffixed quoted string literal を置いた瞬間
//      exit 非 0 で、output にその違反ファイルパスが含まれる。
//   4. violation file を削除すると、guard output からそのファイルパスが
//      消える(gating の可逆性 — 自分の違反のみを観測する race-robust assertion)。
//
// 並列実行レース安全策: 別テストファイル(idempotency-config.test.ts)も同じ
// ガードを叩くため、絶対 exit code ではなく **自分が作った fixture path が
// guard output に出現するか** を観測することで race-free にしている。
// Clean-state (exit 0) baseline は他テストの fixture 不在も要求するため
// retry でロバスト化する。
//
// 注意: 本テストファイル自体は CI guard の exclusion リストに含まれない。
// 禁止パターン(直書き prefix 文字列および object property 形式) を一切
// 書かないこと。fixture 内の禁止リテラルは実行時に文字列連結で組み立てる。

import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// scripts/src/ -> scripts/ -> repo root
const REPO_ROOT = resolve(__dirname, '..', '..');
const GUARD_SCRIPT = join(REPO_ROOT, 'scripts', 'check-idempotency-prefix.sh');

// Fixture lives INSIDE lambda/ tree so it falls within the guard's scan
// scope (lambda/ is not in EXCLUDE_DIRS) and is NOT in the per-file
// exclusion list. Using `dispatcher/` so we don't collide with the existing
// idempotency-config.test.ts fixture which writes under `lambda/router/src/`
// (vitest runs test files in parallel by default).
const VIOLATION_DIR = join(REPO_ROOT, 'lambda', 'dispatcher', 'src');
const VIOLATION_FILE_NAME = '__violation_script_test__.ts';
const VIOLATION_FILE = join(VIOLATION_DIR, VIOLATION_FILE_NAME);
// Path as the guard script reports it (relative to REPO_ROOT, with forward
// slashes since rg/grep both emit POSIX paths).
const VIOLATION_REL_PATH = relative(REPO_ROOT, VIOLATION_FILE).split('\\').join('/');

// Build the forbidden literal at runtime so this test file itself does not
// contain the role|-suffixed quoted strings as a literal in its bytes.
const PIPE = '|';
function makeQuotedPrefix(role: 'router' | 'dispatcher' | 'notifier'): string {
  return `'${role}${PIPE}'`;
}
function makeKeyPrefixObjectProperty(role: 'router' | 'dispatcher' | 'notifier'): string {
  // Compose `keyPrefix` + `:` + space + quoted-prefix at runtime so the
  // forbidden 11-char object-property token never exists in this file.
  const colonized = `keyPrefix${':'}`;
  return `${colonized} ${makeQuotedPrefix(role)}`;
}

interface GuardResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runGuard(): GuardResult {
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
 * Runs the guard repeatedly (short retry window) until the predicate holds.
 * Used for the clean-state baseline assertion which can be perturbed by
 * concurrent test files briefly creating their own fixtures.
 */
function runGuardUntil(predicate: (r: GuardResult) => boolean, maxAttempts = 25): GuardResult {
  let last: GuardResult = { code: -1, stdout: '', stderr: '' };
  for (let i = 0; i < maxAttempts; i++) {
    last = runGuard();
    if (predicate(last)) return last;
    // Tiny sleep without touching `setTimeout` so this stays sync inside
    // execSync-driven tests.
    const start = Date.now();
    while (Date.now() - start < 40) {
      // busy-wait 40ms
    }
  }
  return last;
}

describe('scripts/check-idempotency-prefix.sh — CI gating contract (Req 4.1, 4.2, 4.3, 4.4, 9.4)', () => {
  beforeEach(() => {
    rmSync(VIOLATION_FILE, { force: true });
  });
  afterEach(() => {
    rmSync(VIOLATION_FILE, { force: true });
  });

  it('the guard script exists at the expected path', () => {
    expect(existsSync(GUARD_SCRIPT)).toBe(true);
  });

  it('exits 0 when no factory-external prefix literal exists in the repo (clean-state baseline)', () => {
    // Race-robust: another test file may briefly create its own violation
    // fixture in parallel. Retry until either (a) we observe exit 0, or
    // (b) the only violation reported is somebody else's fixture (still
    // counts as "this test's responsibility is satisfied" since we removed
    // OURS). The strict assertion is exit 0 within the retry window — we
    // expect the parallel test's fixture to be transient (single test
    // duration ~ms).
    const result = runGuardUntil((r) => r.code === 0);
    expect(result.code).toBe(0);
  });

  it('exits non-zero when a factory-external file contains a keyPrefix object-property literal AND output mentions that file', () => {
    mkdirSync(VIOLATION_DIR, { recursive: true });
    const violation = [
      '// fixture only — created and deleted by check-idempotency-prefix.test.ts',
      `export const violator = { ${makeKeyPrefixObjectProperty('router')} };`,
      '',
    ].join('\n');
    writeFileSync(VIOLATION_FILE, violation);

    const result = runGuard();
    expect(result.code).not.toBe(0);
    expect(result.code).toBe(1);
    // Race-robust: assert OUR fixture is one of the violations the script
    // reports — independent of any other concurrent fixture.
    expect(result.stdout).toContain(VIOLATION_REL_PATH);
  });

  it('exits non-zero when a factory-external file contains a quoted role prefix string literal', () => {
    mkdirSync(VIOLATION_DIR, { recursive: true });
    const violation = [
      '// fixture only — created and deleted by check-idempotency-prefix.test.ts',
      `export const wrong = ${makeQuotedPrefix('dispatcher')} + 'whatever';`,
      '',
    ].join('\n');
    writeFileSync(VIOLATION_FILE, violation);

    const result = runGuard();
    expect(result.code).not.toBe(0);
    expect(result.stdout).toContain(VIOLATION_REL_PATH);
  });

  it('exits non-zero for the third role (notifier) prefix literal as well', () => {
    mkdirSync(VIOLATION_DIR, { recursive: true });
    const violation = [
      '// fixture only — created and deleted by check-idempotency-prefix.test.ts',
      `export const x = ${makeQuotedPrefix('notifier')};`,
      '',
    ].join('\n');
    writeFileSync(VIOLATION_FILE, violation);

    const result = runGuard();
    expect(result.code).not.toBe(0);
    expect(result.stdout).toContain(VIOLATION_REL_PATH);
  });

  it('after deletion, the guard output no longer mentions OUR violation file (gating reversibility, race-robust)', () => {
    mkdirSync(VIOLATION_DIR, { recursive: true });
    writeFileSync(
      VIOLATION_FILE,
      [
        '// fixture only — created and deleted by check-idempotency-prefix.test.ts',
        `export const x = { ${makeKeyPrefixObjectProperty('notifier')} };`,
        '',
      ].join('\n'),
    );
    const failing = runGuard();
    expect(failing.code).not.toBe(0);
    expect(failing.stdout).toContain(VIOLATION_REL_PATH);

    rmSync(VIOLATION_FILE, { force: true });
    // Race-robust reversibility: do NOT assert global exit 0; assert that
    // our specific fixture is no longer reported. Other tests' fixtures
    // (if any) are their own concern.
    const after = runGuard();
    expect(after.stdout).not.toContain(VIOLATION_REL_PATH);
  });
});
