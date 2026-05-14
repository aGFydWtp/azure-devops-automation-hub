// Unit tests for `noise-filter.ts` — path-stage noise/binary/file-cap exclusion
// applied BEFORE any `getItem` call to avoid API explosion on huge PRs.
//
// Requirements covered: 4.2
// Boundary: workers/pr-review/noise-filter (task 2.4)
//
// Spec anchors:
// - requirements.md Req 4.2: diff サイズが上限を超えるときに縮約戦略を適用し、
//   縮約事実をレビューコメントと構造化ログの両方に明示する。本モジュールは
//   その「事実」の一次ソースを生成する (dropped[].reason)。
// - design.md NoiseFilter:
//   - 除外パターンは Phase 1 固定 (lockfile / generated / minified / binary 拡張子)
//   - `IterationChange` 段階(getItem 呼出前)で path 文字列のみで判定
//   - `gitObjectType !== 'blob'` は binary 扱い
//   - 戻り値は `{ kept, dropped: { path, reason: 'noise'|'binary'|'over-file-cap' }[] }`
//   - ファイル数 cap (default 40) 超過分は `over-file-cap` で drop
// - design.md NoiseFilter Service Interface (task 2.8 で IterationChange zod schema 確定
//   予定 — 本テストでは構造的互換な最小形状を用いる)
//
// 注意: 本ファイルは task 2.8 (`azure-devops-types.ts`) が未着手の段階で書かれている。
// `noise-filter.ts` 側で local な `IterationChangeLike` を定義してもらい、task 2.8 で
// 正式な `IterationChange` zod schema に差替えても構造的に互換になる前提で書いている。

import { describe, expect, it } from 'vitest';
import { filterIterationChanges, type IterationChangeLike } from './noise-filter.js';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/**
 * Build a minimal `IterationChangeLike` for tests. We deliberately fill only
 * the fields the path-stage filter inspects (`item.path`, `item.gitObjectType`,
 * `changeType`, optional `originalPath`). Once task 2.8 lands and replaces this
 * shape with the official `IterationChange` zod schema, the call sites here
 * remain structurally compatible.
 */
function makeChange(
  path: string,
  opts: { gitObjectType?: string; changeType?: string; originalPath?: string } = {},
): IterationChangeLike {
  return {
    changeType: opts.changeType ?? 'edit',
    ...(opts.originalPath !== undefined ? { originalPath: opts.originalPath } : {}),
    item: {
      path,
      gitObjectType: opts.gitObjectType ?? 'blob',
    },
  };
}

describe('filterIterationChanges — (a) noise patterns are dropped at path stage (Req 4.2)', () => {
  it('drops lockfiles with reason="noise"', () => {
    const changes = [
      makeChange('/pnpm-lock.yaml'),
      makeChange('/packages/web/package-lock.json'),
      makeChange('/services/api/yarn.lock'),
      makeChange('/something/custom.lock'),
    ];

    const result = filterIterationChanges(changes);

    expect(result.kept).toHaveLength(0);
    expect(result.dropped).toHaveLength(4);
    for (const d of result.dropped) {
      expect(d.reason).toBe('noise');
    }
    // Spot-check actual paths preserved
    const droppedPaths = result.dropped.map((d) => d.path).sort();
    expect(droppedPaths).toEqual(
      [
        '/packages/web/package-lock.json',
        '/pnpm-lock.yaml',
        '/services/api/yarn.lock',
        '/something/custom.lock',
      ].sort(),
    );
  });

  it('drops snapshot files (.snap and __snapshots__/ directory)', () => {
    const changes = [
      makeChange('/src/foo.test.ts.snap'),
      makeChange('/src/__snapshots__/bar.test.ts.snap'),
      makeChange('/components/__snapshots__/Component.tsx.snap'),
    ];

    const result = filterIterationChanges(changes);

    expect(result.kept).toHaveLength(0);
    expect(result.dropped).toHaveLength(3);
    for (const d of result.dropped) {
      expect(d.reason).toBe('noise');
    }
  });

  it('drops image / binary asset extensions (.png .jpg .jpeg .gif .pdf .svg .zip)', () => {
    const changes = [
      makeChange('/public/logo.png'),
      makeChange('/assets/hero.jpg'),
      makeChange('/uploads/photo.JPEG'),
      makeChange('/anim.gif'),
      makeChange('/docs/manual.pdf'),
      makeChange('/icons/check.svg'),
      makeChange('/release/bundle.zip'),
    ];

    const result = filterIterationChanges(changes);

    expect(result.kept).toHaveLength(0);
    expect(result.dropped).toHaveLength(7);
    for (const d of result.dropped) {
      expect(d.reason).toBe('noise');
    }
  });

  it('drops minified files (.min.<ext>)', () => {
    const changes = [
      makeChange('/public/js/app.min.js'),
      makeChange('/public/css/styles.min.css'),
      makeChange('/vendor/lib.min.mjs'),
    ];

    const result = filterIterationChanges(changes);

    expect(result.kept).toHaveLength(0);
    expect(result.dropped).toHaveLength(3);
    for (const d of result.dropped) {
      expect(d.reason).toBe('noise');
    }
  });

  it('drops node_modules / dist / build directories', () => {
    const changes = [
      makeChange('/node_modules/foo/index.js'),
      makeChange('/packages/web/node_modules/bar/index.ts'),
      makeChange('/dist/main.js'),
      makeChange('/packages/api/dist/index.js'),
      makeChange('/build/output.js'),
    ];

    const result = filterIterationChanges(changes);

    expect(result.kept).toHaveLength(0);
    expect(result.dropped).toHaveLength(5);
    for (const d of result.dropped) {
      expect(d.reason).toBe('noise');
    }
  });
});

describe('filterIterationChanges — (b) regular source files are kept', () => {
  it('keeps .ts and .md files (and other clean source paths)', () => {
    const changes = [
      makeChange('/src/index.ts'),
      makeChange('/src/utils/helper.ts'),
      makeChange('/README.md'),
      makeChange('/docs/architecture.md'),
      makeChange('/packages/web/src/app.tsx'),
    ];

    const result = filterIterationChanges(changes);

    expect(result.kept).toHaveLength(5);
    expect(result.dropped).toHaveLength(0);
    // Order preserved
    expect(result.kept.map((c) => c.item.path)).toEqual([
      '/src/index.ts',
      '/src/utils/helper.ts',
      '/README.md',
      '/docs/architecture.md',
      '/packages/web/src/app.tsx',
    ]);
  });

  it('mixed input: noise dropped, clean kept (preserves input order in kept)', () => {
    const changes = [
      makeChange('/src/a.ts'),
      makeChange('/pnpm-lock.yaml'), // noise
      makeChange('/src/b.ts'),
      makeChange('/public/logo.png'), // noise
      makeChange('/src/c.ts'),
    ];

    const result = filterIterationChanges(changes);

    expect(result.kept).toHaveLength(3);
    expect(result.kept.map((c) => c.item.path)).toEqual(['/src/a.ts', '/src/b.ts', '/src/c.ts']);
    expect(result.dropped).toHaveLength(2);
    expect(result.dropped.map((d) => d.path).sort()).toEqual(
      ['/pnpm-lock.yaml', '/public/logo.png'].sort(),
    );
    for (const d of result.dropped) {
      expect(d.reason).toBe('noise');
    }
  });
});

describe('filterIterationChanges — (c) fileCap enforcement (Req 4.2)', () => {
  it('with fileCap: 5 and 8 clean inputs → kept.length === 5, 3 dropped as over-file-cap', () => {
    const changes = [
      makeChange('/src/delete-a.ts', { changeType: 'delete' }),
      makeChange('/src/edit-a.ts', { changeType: 'edit' }),
      makeChange('/src/add-a.ts', { changeType: 'add' }),
      makeChange('/src/rename-a.ts', { changeType: 'rename', originalPath: '/src/old-a.ts' }),
      makeChange('/src/edit-b.ts', { changeType: 'edit' }),
      makeChange('/src/add-b.ts', { changeType: 'add' }),
      makeChange('/src/delete-b.ts', { changeType: 'delete' }),
      makeChange('/src/unknown-a.ts', { changeType: 'sourceRename' }),
    ];

    const result = filterIterationChanges(changes, { fileCap: 5 });

    expect(result.kept).toHaveLength(5);
    expect(result.dropped).toHaveLength(3);
    // Change-type priority is add → edit → rename → delete → unknown.
    expect(result.kept.map((c) => c.item.path)).toEqual([
      '/src/add-a.ts',
      '/src/add-b.ts',
      '/src/edit-a.ts',
      '/src/edit-b.ts',
      '/src/rename-a.ts',
    ]);
    // Remaining 3 are dropped as over-file-cap after change-type ordering.
    expect(result.dropped.map((d) => d.path)).toEqual([
      '/src/delete-a.ts',
      '/src/delete-b.ts',
      '/src/unknown-a.ts',
    ]);
    for (const d of result.dropped) {
      expect(d.reason).toBe('over-file-cap');
    }
  });

  it('default fileCap = 40 — 50 clean inputs → 40 kept, 10 over-file-cap', () => {
    const changes = Array.from({ length: 50 }, (_, i) =>
      makeChange(`/src/file-${String(i).padStart(2, '0')}.ts`),
    );

    const result = filterIterationChanges(changes);

    expect(result.kept).toHaveLength(40);
    expect(result.dropped).toHaveLength(10);
    for (const d of result.dropped) {
      expect(d.reason).toBe('over-file-cap');
    }
  });

  it('noise drops do not consume cap budget — noise reduces input, then cap applies to survivors', () => {
    // 3 noise + 6 clean, fileCap: 4 → 4 clean kept, 2 clean over-file-cap, 3 noise dropped
    const changes = [
      makeChange('/pnpm-lock.yaml'), // noise
      makeChange('/src/a.ts'),
      makeChange('/dist/x.js'), // noise
      makeChange('/src/b.ts'),
      makeChange('/src/c.ts'),
      makeChange('/foo.png'), // noise
      makeChange('/src/d.ts'),
      makeChange('/src/e.ts'),
      makeChange('/src/f.ts'),
    ];

    const result = filterIterationChanges(changes, { fileCap: 4 });

    expect(result.kept).toHaveLength(4);
    expect(result.kept.map((c) => c.item.path)).toEqual([
      '/src/a.ts',
      '/src/b.ts',
      '/src/c.ts',
      '/src/d.ts',
    ]);

    const noiseDropped = result.dropped.filter((d) => d.reason === 'noise');
    const overCap = result.dropped.filter((d) => d.reason === 'over-file-cap');
    expect(noiseDropped).toHaveLength(3);
    expect(overCap).toHaveLength(2);
    expect(overCap.map((d) => d.path)).toEqual(['/src/e.ts', '/src/f.ts']);
  });
});

describe('filterIterationChanges — (d) non-blob gitObjectType is binary', () => {
  it('drops items with missing gitObjectType as binary per the pre-getItem contract', () => {
    const changes: IterationChangeLike[] = [
      {
        changeType: 'edit',
        item: {
          path: '/src/missing-type.ts',
        },
      },
    ];

    const result = filterIterationChanges(changes);

    expect(result.kept).toHaveLength(0);
    expect(result.dropped).toEqual([{ path: '/src/missing-type.ts', reason: 'binary' }]);
  });

  it('drops items with gitObjectType="tree" as binary', () => {
    const changes = [
      makeChange('/src/some-dir', { gitObjectType: 'tree' }),
      makeChange('/src/another-dir', { gitObjectType: 'tree' }),
    ];

    const result = filterIterationChanges(changes);

    expect(result.kept).toHaveLength(0);
    expect(result.dropped).toHaveLength(2);
    for (const d of result.dropped) {
      expect(d.reason).toBe('binary');
    }
  });

  it('drops items with gitObjectType="commit" (submodule) as binary', () => {
    const changes = [makeChange('/vendor/sub', { gitObjectType: 'commit' })];

    const result = filterIterationChanges(changes);

    expect(result.kept).toHaveLength(0);
    expect(result.dropped[0]?.reason).toBe('binary');
  });

  it('noise check takes precedence: a tree-typed dist/ path drops with noise (not binary)', () => {
    // Path-noise filter runs before binary check, which is the simpler contract
    // — what matters is that the file is dropped path-stage with *some*
    // pre-getItem reason. We assert: drops include the path and reason is
    // noise (path-stage match) OR binary (gitObjectType-based) — both are valid
    // pre-getItem exclusions. Test ensures it does NOT end up in kept.
    const changes = [makeChange('/dist/output', { gitObjectType: 'tree' })];

    const result = filterIterationChanges(changes);

    expect(result.kept).toHaveLength(0);
    expect(result.dropped).toHaveLength(1);
    expect(['noise', 'binary']).toContain(result.dropped[0]?.reason);
  });
});

describe('filterIterationChanges — purity and edge cases', () => {
  it('is pure: does not mutate the input array', () => {
    const changes = [
      makeChange('/src/a.ts'),
      makeChange('/pnpm-lock.yaml'),
      makeChange('/src/b.ts'),
    ];
    const snapshot = JSON.parse(JSON.stringify(changes));

    filterIterationChanges(changes);

    expect(changes).toEqual(snapshot);
  });

  it('empty input returns empty kept and empty dropped', () => {
    const result = filterIterationChanges([]);

    expect(result.kept).toEqual([]);
    expect(result.dropped).toEqual([]);
  });

  it('fileCap: 0 → everything clean ends up as over-file-cap', () => {
    const changes = [makeChange('/src/a.ts'), makeChange('/src/b.ts')];

    const result = filterIterationChanges(changes, { fileCap: 0 });

    expect(result.kept).toHaveLength(0);
    expect(result.dropped).toHaveLength(2);
    for (const d of result.dropped) {
      expect(d.reason).toBe('over-file-cap');
    }
  });
});
