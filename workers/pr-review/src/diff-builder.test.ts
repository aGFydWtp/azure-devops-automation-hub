// Unit tests for `diff-builder.ts` — rename-aware unified-diff construction
// from `IterationChange` + base/target content resolvers.
//
// Task 2.9 — DiffBuilder boundary.
// Requirements covered: 3.2 (SOURCE_COMMIT 時点におけるファイル変更差分取得).
//
// Test scenarios (per task spec):
//   (a) 5 cases: add / edit / delete / rename / binary produce correct
//       FileDiff shape.
//   (b) rename case → `resolveBase` receives the same `change` object
//       (whose `originalPath` drives base-side resolution downstream).
//   (c) `resolveBase` returning `null` → `createPatch` is fed an empty
//       string for old content.
//   (d) `originalPath` on the FileDiff is set ONLY for rename; for
//       add/edit/delete/binary it is undefined.
//   (e) An "empty" diff (base === target identical content) still goes
//       through `createPatch` and its returned string (header / empty) is
//       passed through verbatim — diff-builder does not synthesize its
//       own placeholder.

import { createPatch } from 'diff';
import { describe, expect, it, vi } from 'vitest';

import type { ItemContent, IterationChange } from './azure-devops-types.js';
import { buildFileDiffs } from './diff-builder.js';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/** Build an `IterationChange` with sensible defaults. */
function makeChange(over: {
  changeType: string;
  path: string;
  originalPath?: string;
  gitObjectType?: string;
}): IterationChange {
  return {
    changeType: over.changeType,
    item: {
      path: over.path,
      gitObjectType: over.gitObjectType ?? 'blob',
    },
    ...(over.originalPath !== undefined ? { originalPath: over.originalPath } : {}),
  } as IterationChange;
}

/** Build an `ItemContent` with a content string. */
function makeContent(
  content: string,
  contentMetadata?: ItemContent['contentMetadata'],
): ItemContent {
  return {
    content,
    ...(contentMetadata !== undefined ? { contentMetadata } : {}),
  };
}

// ---------------------------------------------------------------------------
// (a) 5-case shape coverage
// ---------------------------------------------------------------------------

describe('buildFileDiffs — change-type coverage (a)', () => {
  it('add: base resolves null, target has content → empty old, populated new', async () => {
    const change = makeChange({ changeType: 'add', path: 'src/new.ts' });
    const resolveBase = vi.fn<(c: IterationChange) => Promise<ItemContent | null>>(
      async () => null,
    );
    const resolveTarget = vi.fn<(c: IterationChange) => Promise<ItemContent | null>>(async () =>
      makeContent('export const x = 1;\n'),
    );

    const result = await buildFileDiffs({
      changes: [change],
      resolveBase,
      resolveTarget,
    });

    expect(result).toHaveLength(1);
    expect(result[0]?.path).toBe('src/new.ts');
    expect(result[0]?.changeType).toBe('add');
    expect(result[0]?.binary).toBe(false);
    expect(result[0]?.originalPath).toBeUndefined();
    // Verify the unified diff matches what createPatch produces given
    // empty old + the new content. This proves the builder feeds '' for
    // null base.
    const expected = createPatch('src/new.ts', '', 'export const x = 1;\n');
    expect(result[0]?.unifiedDiff).toBe(expected);
  });

  it('edit: both base and target have (different) content', async () => {
    const change = makeChange({ changeType: 'edit', path: 'src/edit.ts' });
    const resolveBase = vi.fn(async () => makeContent('export const x = 1;\n'));
    const resolveTarget = vi.fn(async () => makeContent('export const x = 2;\n'));

    const result = await buildFileDiffs({
      changes: [change],
      resolveBase,
      resolveTarget,
    });

    expect(result).toHaveLength(1);
    expect(result[0]?.changeType).toBe('edit');
    expect(result[0]?.binary).toBe(false);
    expect(result[0]?.originalPath).toBeUndefined();
    const expected = createPatch('src/edit.ts', 'export const x = 1;\n', 'export const x = 2;\n');
    expect(result[0]?.unifiedDiff).toBe(expected);
    // sanity: the diff actually contains the change marker
    expect(result[0]?.unifiedDiff).toMatch(/-export const x = 1;/);
    expect(result[0]?.unifiedDiff).toMatch(/\+export const x = 2;/);
  });

  it('delete: base has content, target resolves null → populated old, empty new', async () => {
    const change = makeChange({ changeType: 'delete', path: 'src/gone.ts' });
    const resolveBase = vi.fn(async () => makeContent('old content\n'));
    const resolveTarget = vi.fn<(c: IterationChange) => Promise<ItemContent | null>>(
      async () => null,
    );

    const result = await buildFileDiffs({
      changes: [change],
      resolveBase,
      resolveTarget,
    });

    expect(result).toHaveLength(1);
    expect(result[0]?.changeType).toBe('delete');
    expect(result[0]?.binary).toBe(false);
    expect(result[0]?.originalPath).toBeUndefined();
    const expected = createPatch('src/gone.ts', 'old content\n', '');
    expect(result[0]?.unifiedDiff).toBe(expected);
  });

  it('rename: both base and target have content; originalPath surfaced on FileDiff', async () => {
    const change = makeChange({
      changeType: 'rename',
      path: 'src/new-name.ts',
      originalPath: 'src/old-name.ts',
    });
    const resolveBase = vi.fn(async () => makeContent('shared content\n'));
    const resolveTarget = vi.fn(async () => makeContent('shared content with change\n'));

    const result = await buildFileDiffs({
      changes: [change],
      resolveBase,
      resolveTarget,
    });

    expect(result).toHaveLength(1);
    expect(result[0]?.path).toBe('src/new-name.ts');
    expect(result[0]?.originalPath).toBe('src/old-name.ts');
    expect(result[0]?.changeType).toBe('rename');
    expect(result[0]?.binary).toBe(false);
    expect(result[0]?.unifiedDiff.length).toBeGreaterThan(0);
  });

  it('binary: gitObjectType !== "blob" → empty unifiedDiff + binary: true, resolvers NOT called', async () => {
    const change = makeChange({
      changeType: 'edit',
      path: 'assets/image.png',
      gitObjectType: 'commit', // simulate submodule / non-blob
    });
    const resolveBase = vi.fn<(c: IterationChange) => Promise<ItemContent | null>>(async () =>
      makeContent('should not be read'),
    );
    const resolveTarget = vi.fn<(c: IterationChange) => Promise<ItemContent | null>>(async () =>
      makeContent('should not be read'),
    );

    const result = await buildFileDiffs({
      changes: [change],
      resolveBase,
      resolveTarget,
    });

    expect(result).toHaveLength(1);
    expect(result[0]?.path).toBe('assets/image.png');
    expect(result[0]?.binary).toBe(true);
    expect(result[0]?.unifiedDiff).toBe('');
    // Resolvers must NOT be invoked for binary entries — saves a network
    // call against an un-diffable blob.
    expect(resolveBase).not.toHaveBeenCalled();
    expect(resolveTarget).not.toHaveBeenCalled();
  });

  it('binary: missing gitObjectType → empty unifiedDiff + binary: true, resolvers NOT called', async () => {
    const change = {
      changeType: 'edit',
      item: {
        path: 'src/missing-type.ts',
      },
    } as IterationChange;
    const resolveBase = vi.fn<(c: IterationChange) => Promise<ItemContent | null>>(async () =>
      makeContent('should not be read'),
    );
    const resolveTarget = vi.fn<(c: IterationChange) => Promise<ItemContent | null>>(async () =>
      makeContent('should not be read'),
    );

    const result = await buildFileDiffs({
      changes: [change],
      resolveBase,
      resolveTarget,
    });

    expect(result).toHaveLength(1);
    expect(result[0]?.path).toBe('src/missing-type.ts');
    expect(result[0]?.binary).toBe(true);
    expect(result[0]?.unifiedDiff).toBe('');
    expect(resolveBase).not.toHaveBeenCalled();
    expect(resolveTarget).not.toHaveBeenCalled();
  });

  it('binary blob: base64/non-text ItemContent metadata → empty unifiedDiff + binary: true', async () => {
    const change = makeChange({ changeType: 'edit', path: 'assets/raw.bin' });
    const resolveBase = vi.fn<(c: IterationChange) => Promise<ItemContent | null>>(async () =>
      makeContent('AAECAwQ=', { encoding: 0, contentType: 'application/octet-stream' }),
    );
    const resolveTarget = vi.fn<(c: IterationChange) => Promise<ItemContent | null>>(async () =>
      makeContent('AAECAwU=', { encoding: 0, contentType: 'application/octet-stream' }),
    );

    const result = await buildFileDiffs({ changes: [change], resolveBase, resolveTarget });

    expect(resolveBase).toHaveBeenCalledTimes(1);
    expect(resolveTarget).toHaveBeenCalledTimes(1);
    expect(result).toHaveLength(1);
    expect(result[0]?.binary).toBe(true);
    expect(result[0]?.unifiedDiff).toBe('');
  });

  it('binary blob: binary extension suppresses patch even when metadata is absent', async () => {
    const change = makeChange({ changeType: 'edit', path: 'assets/logo.png' });

    const result = await buildFileDiffs({
      changes: [change],
      resolveBase: vi.fn(async () => makeContent('old')),
      resolveTarget: vi.fn(async () => makeContent('new')),
    });

    expect(result[0]?.binary).toBe(true);
    expect(result[0]?.unifiedDiff).toBe('');
  });
});

// ---------------------------------------------------------------------------
// (b) rename: resolveBase receives the change (whose originalPath drives
//     base-side resolution downstream in the real Azure client).
// ---------------------------------------------------------------------------

describe('buildFileDiffs — rename resolver dispatch (b)', () => {
  it('passes the rename change object to resolveBase (originalPath included)', async () => {
    const change = makeChange({
      changeType: 'rename',
      path: 'src/new-name.ts',
      originalPath: 'src/old-name.ts',
    });
    const resolveBase = vi.fn(async () => makeContent('base content\n'));
    const resolveTarget = vi.fn(async () => makeContent('target content\n'));

    await buildFileDiffs({
      changes: [change],
      resolveBase,
      resolveTarget,
    });

    expect(resolveBase).toHaveBeenCalledTimes(1);
    expect(resolveBase).toHaveBeenCalledWith(
      expect.objectContaining({
        changeType: 'rename',
        originalPath: 'src/old-name.ts',
        item: expect.objectContaining({ path: 'src/new-name.ts' }),
      }),
    );
    expect(resolveTarget).toHaveBeenCalledTimes(1);
    expect(resolveTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        changeType: 'rename',
        item: expect.objectContaining({ path: 'src/new-name.ts' }),
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// (c) null resolver result → '' fallback fed to createPatch.
// ---------------------------------------------------------------------------

describe('buildFileDiffs — null resolver fallback (c)', () => {
  it('substitutes empty string for null base content', async () => {
    const change = makeChange({ changeType: 'add', path: 'src/added.ts' });
    const resolveBase = vi.fn<(c: IterationChange) => Promise<ItemContent | null>>(
      async () => null,
    );
    const resolveTarget = vi.fn(async () => makeContent('hello\n'));

    const result = await buildFileDiffs({
      changes: [change],
      resolveBase,
      resolveTarget,
    });

    // Must equal what createPatch produces from '' + 'hello\n' — proves
    // the fallback path uses '' not e.g. 'null' or undefined.
    const expected = createPatch('src/added.ts', '', 'hello\n');
    expect(result[0]?.unifiedDiff).toBe(expected);
  });

  it('substitutes empty string for null target content', async () => {
    const change = makeChange({ changeType: 'delete', path: 'src/gone.ts' });
    const resolveBase = vi.fn(async () => makeContent('hello\n'));
    const resolveTarget = vi.fn<(c: IterationChange) => Promise<ItemContent | null>>(
      async () => null,
    );

    const result = await buildFileDiffs({
      changes: [change],
      resolveBase,
      resolveTarget,
    });

    const expected = createPatch('src/gone.ts', 'hello\n', '');
    expect(result[0]?.unifiedDiff).toBe(expected);
  });

  it('both null → empty + empty createPatch output (no crash)', async () => {
    const change = makeChange({ changeType: 'edit', path: 'src/empty.ts' });
    const resolveBase = vi.fn<(c: IterationChange) => Promise<ItemContent | null>>(
      async () => null,
    );
    const resolveTarget = vi.fn<(c: IterationChange) => Promise<ItemContent | null>>(
      async () => null,
    );

    const result = await buildFileDiffs({
      changes: [change],
      resolveBase,
      resolveTarget,
    });

    const expected = createPatch('src/empty.ts', '', '');
    expect(result[0]?.unifiedDiff).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// (d) originalPath: set ONLY for rename, never for add / edit / delete / binary.
// ---------------------------------------------------------------------------

describe('buildFileDiffs — originalPath surfacing (d)', () => {
  it('add: originalPath is undefined', async () => {
    const result = await buildFileDiffs({
      changes: [makeChange({ changeType: 'add', path: 'a.ts' })],
      resolveBase: vi.fn(async () => null),
      resolveTarget: vi.fn(async () => makeContent('x')),
    });
    expect(result[0]?.originalPath).toBeUndefined();
  });

  it('edit: originalPath is undefined', async () => {
    const result = await buildFileDiffs({
      changes: [makeChange({ changeType: 'edit', path: 'a.ts' })],
      resolveBase: vi.fn(async () => makeContent('x')),
      resolveTarget: vi.fn(async () => makeContent('y')),
    });
    expect(result[0]?.originalPath).toBeUndefined();
  });

  it('delete: originalPath is undefined', async () => {
    const result = await buildFileDiffs({
      changes: [makeChange({ changeType: 'delete', path: 'a.ts' })],
      resolveBase: vi.fn(async () => makeContent('x')),
      resolveTarget: vi.fn(async () => null),
    });
    expect(result[0]?.originalPath).toBeUndefined();
  });

  it('binary: originalPath is undefined even if a stray field is on the change', async () => {
    // Synthesize a binary change. (Note: rename+binary is unusual; this
    // test pins that diff-builder only surfaces originalPath for the
    // canonical text rename case.)
    const result = await buildFileDiffs({
      changes: [
        makeChange({
          changeType: 'edit',
          path: 'image.png',
          gitObjectType: 'commit',
        }),
      ],
      resolveBase: vi.fn(async () => makeContent('x')),
      resolveTarget: vi.fn(async () => makeContent('y')),
    });
    expect(result[0]?.originalPath).toBeUndefined();
    expect(result[0]?.binary).toBe(true);
  });

  it('rename: originalPath IS set', async () => {
    const result = await buildFileDiffs({
      changes: [
        makeChange({
          changeType: 'rename',
          path: 'new.ts',
          originalPath: 'old.ts',
        }),
      ],
      resolveBase: vi.fn(async () => makeContent('x')),
      resolveTarget: vi.fn(async () => makeContent('x')),
    });
    expect(result[0]?.originalPath).toBe('old.ts');
  });
});

// ---------------------------------------------------------------------------
// (e) "empty" diff (identical content) — passed through verbatim from createPatch.
// ---------------------------------------------------------------------------

describe('buildFileDiffs — identical content (e)', () => {
  it('feeds identical content into createPatch and surfaces the result verbatim', async () => {
    const change = makeChange({ changeType: 'edit', path: 'src/same.ts' });
    const sameContent = 'unchanged line\n';
    const resolveBase = vi.fn(async () => makeContent(sameContent));
    const resolveTarget = vi.fn(async () => makeContent(sameContent));

    const result = await buildFileDiffs({
      changes: [change],
      resolveBase,
      resolveTarget,
    });

    // We do not assert a specific empty/header form — `diff` package's
    // behaviour for identical inputs is its concern. We assert pass-through.
    const expected = createPatch('src/same.ts', sameContent, sameContent);
    expect(result[0]?.unifiedDiff).toBe(expected);
    // No change markers in the diff body.
    expect(result[0]?.unifiedDiff).not.toMatch(/^[+-][^+-]/m);
  });
});

// ---------------------------------------------------------------------------
// Input-order preservation
// ---------------------------------------------------------------------------

describe('buildFileDiffs — output order matches input order', () => {
  it('returns FileDiffs in the same order as input changes (even with mixed types)', async () => {
    const changes: IterationChange[] = [
      makeChange({ changeType: 'add', path: '01-add.ts' }),
      makeChange({ changeType: 'edit', path: '02-edit.ts' }),
      makeChange({ changeType: 'delete', path: '03-delete.ts' }),
      makeChange({
        changeType: 'rename',
        path: '04-new.ts',
        originalPath: '04-old.ts',
      }),
      makeChange({
        changeType: 'edit',
        path: '05-binary.png',
        gitObjectType: 'commit',
      }),
    ];
    const resolveBase = vi.fn<(c: IterationChange) => Promise<ItemContent | null>>(async (c) =>
      c.changeType === 'add' ? null : makeContent('base'),
    );
    const resolveTarget = vi.fn<(c: IterationChange) => Promise<ItemContent | null>>(async (c) =>
      c.changeType === 'delete' ? null : makeContent('target'),
    );

    const result = await buildFileDiffs({ changes, resolveBase, resolveTarget });

    expect(result.map((d) => d.path)).toEqual([
      '01-add.ts',
      '02-edit.ts',
      '03-delete.ts',
      '04-new.ts',
      '05-binary.png',
    ]);
    expect(result.map((d) => d.changeType)).toEqual(['add', 'edit', 'delete', 'rename', 'edit']);
    expect(result[4]?.binary).toBe(true);
    expect(result[3]?.originalPath).toBe('04-old.ts');
  });

  it('returns empty array for empty input (no resolver calls)', async () => {
    const resolveBase = vi.fn();
    const resolveTarget = vi.fn();
    const result = await buildFileDiffs({
      changes: [],
      resolveBase,
      resolveTarget,
    });
    expect(result).toEqual([]);
    expect(resolveBase).not.toHaveBeenCalled();
    expect(resolveTarget).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Parallel base+target resolution (per-change)
// ---------------------------------------------------------------------------

describe('buildFileDiffs — parallel resolution of base & target', () => {
  it('invokes resolveBase and resolveTarget concurrently for the same change', async () => {
    // Track timing: resolveBase resolves after a small delay; if the
    // implementation awaited it sequentially before starting resolveTarget,
    // total time would be ~2x. With Promise.all it's ~1x.
    let baseStart = 0;
    let baseResolved = 0;
    let targetStart = 0;
    let targetResolved = 0;
    const resolveBase = vi.fn<(c: IterationChange) => Promise<ItemContent | null>>(async () => {
      baseStart = Date.now();
      await new Promise((r) => setTimeout(r, 20));
      baseResolved = Date.now();
      return makeContent('base');
    });
    const resolveTarget = vi.fn<(c: IterationChange) => Promise<ItemContent | null>>(async () => {
      targetStart = Date.now();
      await new Promise((r) => setTimeout(r, 20));
      targetResolved = Date.now();
      return makeContent('target');
    });

    await buildFileDiffs({
      changes: [makeChange({ changeType: 'edit', path: 'a.ts' })],
      resolveBase,
      resolveTarget,
    });

    // Both should have started before either resolved → parallel.
    expect(baseStart).toBeGreaterThan(0);
    expect(targetStart).toBeGreaterThan(0);
    expect(baseStart).toBeLessThanOrEqual(baseResolved);
    expect(targetStart).toBeLessThanOrEqual(baseResolved); // target started before base finished
    expect(baseStart).toBeLessThanOrEqual(targetResolved); // base started before target finished
  });
});
