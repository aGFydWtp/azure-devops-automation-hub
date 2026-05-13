// Tests for Azure DevOps REST API response zod schemas.
//
// Task 2.8 — azure-devops-types boundary.
// Requirements covered: 3.1, 3.2
//
// These tests pin the Azure REST 7.1 contract that the pr-review worker
// consumes downstream (tasks 3.x). They focus on the four high-risk
// invariants called out by the task spec:
//   (a) IterationChange with `changeType === 'rename'` MUST carry
//       `originalPath` (the Azure API guarantees this for renames; we
//       refuse to silently coerce missing originals into a non-rename
//       diff).
//   (b) Iteration.sourceRefCommit MUST be a `GitCommitRef` object, never
//       a bare commit SHA string. Earlier drafts of this worker treated
//       the field as `string` which broke against live Azure responses.
//   (c) `commitId` is the only mandatory field on `GitCommitRef`. A
//       commit ref without it is meaningless and must fail parse.
//   (d) `IterationChangeListResponse.nextSkip` / `nextTop` are paging
//       fields Azure only emits when more pages exist. They MUST be
//       optional so the first / final page parses cleanly.

import { describe, expect, it } from 'vitest';

import {
  CommentSchema,
  CreateThreadRequestSchema,
  GitCommitRefSchema,
  ItemContentSchema,
  IterationChangeListResponseSchema,
  IterationChangeSchema,
  IterationSchema,
  PullRequestSummarySchema,
  ThreadSchema,
} from './azure-devops-types.js';

describe('GitCommitRefSchema', () => {
  it('accepts a minimal ref with only commitId', () => {
    const result = GitCommitRefSchema.safeParse({
      commitId: 'abc123def456',
    });
    expect(result.success).toBe(true);
  });

  it('accepts commitId plus optional url', () => {
    const result = GitCommitRefSchema.safeParse({
      commitId: 'abc123def456',
      url: 'https://dev.azure.com/org/_apis/git/repositories/r/commits/abc123def456',
    });
    expect(result.success).toBe(true);
  });

  it('rejects when commitId is missing', () => {
    const result = GitCommitRefSchema.safeParse({ url: 'https://x' });
    expect(result.success).toBe(false);
  });

  it('rejects when commitId is empty string', () => {
    const result = GitCommitRefSchema.safeParse({ commitId: '' });
    expect(result.success).toBe(false);
  });
});

describe('PullRequestSummarySchema', () => {
  it('accepts a minimal PR summary', () => {
    const result = PullRequestSummarySchema.safeParse({
      pullRequestId: 42,
      title: 'feat: add deadline guard',
      sourceRefName: 'refs/heads/feature-branch',
      targetRefName: 'refs/heads/main',
    });
    expect(result.success).toBe(true);
  });

  it('accepts PR with description and lastMergeSourceCommit', () => {
    const result = PullRequestSummarySchema.safeParse({
      pullRequestId: 42,
      title: 'feat: add deadline guard',
      description: 'Adds 5min deadline guard per Req 1.5.',
      sourceRefName: 'refs/heads/feature-branch',
      targetRefName: 'refs/heads/main',
      lastMergeSourceCommit: { commitId: 'abc123' },
    });
    expect(result.success).toBe(true);
  });

  it('rejects when pullRequestId is missing', () => {
    const result = PullRequestSummarySchema.safeParse({
      title: 't',
      sourceRefName: 'refs/heads/f',
      targetRefName: 'refs/heads/main',
    });
    expect(result.success).toBe(false);
  });
});

describe('IterationSchema', () => {
  const validIteration = {
    id: 1,
    sourceRefCommit: { commitId: 'src123' },
    targetRefCommit: { commitId: 'tgt456' },
    createdDate: '2026-05-13T00:00:00Z',
  };

  it('accepts an iteration with both ref commits as objects', () => {
    const result = IterationSchema.safeParse(validIteration);
    expect(result.success).toBe(true);
  });

  it('accepts an iteration with commonRefCommit and hasMoreCommits', () => {
    const result = IterationSchema.safeParse({
      ...validIteration,
      commonRefCommit: { commitId: 'common789' },
      hasMoreCommits: false,
    });
    expect(result.success).toBe(true);
  });

  // (b) bare string for sourceRefCommit must fail — guards against
  // mis-typing Azure 7.1's GitCommitRef as `string`.
  it('rejects when sourceRefCommit is a bare string', () => {
    const result = IterationSchema.safeParse({
      ...validIteration,
      sourceRefCommit: 'bare-string-sha',
    });
    expect(result.success).toBe(false);
  });

  // (c) commitId is required inside the GitCommitRef object.
  it('rejects when sourceRefCommit.commitId is missing', () => {
    const result = IterationSchema.safeParse({
      ...validIteration,
      sourceRefCommit: { url: 'x' },
    });
    expect(result.success).toBe(false);
  });

  it('rejects when targetRefCommit is missing', () => {
    const { targetRefCommit: _drop, ...withoutTarget } = validIteration;
    const result = IterationSchema.safeParse(withoutTarget);
    expect(result.success).toBe(false);
  });
});

describe('IterationChangeSchema', () => {
  it('accepts an add change with no originalPath', () => {
    const result = IterationChangeSchema.safeParse({
      changeType: 'add',
      item: { path: 'src/new-file.ts', gitObjectType: 'blob' },
    });
    expect(result.success).toBe(true);
  });

  it('accepts an edit change with no originalPath', () => {
    const result = IterationChangeSchema.safeParse({
      changeType: 'edit',
      item: { path: 'src/existing.ts' },
    });
    expect(result.success).toBe(true);
  });

  it('accepts a rename change with originalPath', () => {
    const result = IterationChangeSchema.safeParse({
      changeType: 'rename',
      item: { path: 'src/new-name.ts' },
      originalPath: 'src/old-name.ts',
    });
    expect(result.success).toBe(true);
  });

  // (a) rename without originalPath must fail.
  it('rejects rename when originalPath is missing', () => {
    const result = IterationChangeSchema.safeParse({
      changeType: 'rename',
      item: { path: 'src/new.ts' },
    });
    expect(result.success).toBe(false);
  });

  it('rejects rename when originalPath is empty string', () => {
    const result = IterationChangeSchema.safeParse({
      changeType: 'rename',
      item: { path: 'src/new.ts' },
      originalPath: '',
    });
    expect(result.success).toBe(false);
  });

  it('rejects when item.path is missing', () => {
    const result = IterationChangeSchema.safeParse({
      changeType: 'add',
      item: {},
    });
    expect(result.success).toBe(false);
  });
});

describe('IterationChangeListResponseSchema', () => {
  // (d) Azure omits nextSkip / nextTop on the last page; they must be optional.
  it('accepts an empty change list without paging fields', () => {
    const result = IterationChangeListResponseSchema.safeParse({
      changeEntries: [],
    });
    expect(result.success).toBe(true);
  });

  it('accepts a populated change list without paging fields', () => {
    const result = IterationChangeListResponseSchema.safeParse({
      changeEntries: [
        { changeType: 'add', item: { path: 'a.ts' } },
        { changeType: 'edit', item: { path: 'b.ts' } },
      ],
    });
    expect(result.success).toBe(true);
  });

  it('accepts a change list with paging fields populated', () => {
    const result = IterationChangeListResponseSchema.safeParse({
      changeEntries: [{ changeType: 'add', item: { path: 'a.ts' } }],
      nextSkip: 100,
      nextTop: 100,
    });
    expect(result.success).toBe(true);
  });

  it('rejects when changeEntries is missing', () => {
    const result = IterationChangeListResponseSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  it('rejects when a nested change is invalid (rename without originalPath)', () => {
    const result = IterationChangeListResponseSchema.safeParse({
      changeEntries: [{ changeType: 'rename', item: { path: 'new.ts' } }],
    });
    expect(result.success).toBe(false);
  });
});

describe('ItemContentSchema', () => {
  it('accepts a minimal item with only content', () => {
    const result = ItemContentSchema.safeParse({
      content: 'export const a = 1;\n',
    });
    expect(result.success).toBe(true);
  });

  it('accepts item with contentMetadata', () => {
    const result = ItemContentSchema.safeParse({
      content: 'x',
      contentMetadata: { encoding: 65001, contentType: 'text/plain' },
    });
    expect(result.success).toBe(true);
  });

  it('rejects when content is missing', () => {
    const result = ItemContentSchema.safeParse({});
    expect(result.success).toBe(false);
  });
});

describe('CommentSchema', () => {
  it('accepts a comment with only content', () => {
    const result = CommentSchema.safeParse({ content: 'LGTM' });
    expect(result.success).toBe(true);
  });

  it('accepts a comment with id, parentCommentId, commentType', () => {
    const result = CommentSchema.safeParse({
      id: 1,
      parentCommentId: 0,
      content: 'Looks good',
      commentType: 1,
    });
    expect(result.success).toBe(true);
  });

  it('rejects when content is missing', () => {
    const result = CommentSchema.safeParse({ id: 1 });
    expect(result.success).toBe(false);
  });
});

describe('ThreadSchema', () => {
  it('accepts a thread with id and comments', () => {
    const result = ThreadSchema.safeParse({
      id: 10,
      comments: [{ content: 'first' }],
    });
    expect(result.success).toBe(true);
  });

  it('accepts a thread with optional status', () => {
    const result = ThreadSchema.safeParse({
      id: 10,
      comments: [],
      status: 1,
    });
    expect(result.success).toBe(true);
  });

  it('rejects when id is missing', () => {
    const result = ThreadSchema.safeParse({ comments: [] });
    expect(result.success).toBe(false);
  });
});

describe('CreateThreadRequestSchema', () => {
  it('accepts a valid create-thread request', () => {
    const result = CreateThreadRequestSchema.safeParse({
      comments: [
        {
          parentCommentId: 0,
          content: 'review comment',
          commentType: 1,
        },
      ],
      status: 1,
    });
    expect(result.success).toBe(true);
  });

  it('rejects when comments array is missing', () => {
    const result = CreateThreadRequestSchema.safeParse({ status: 1 });
    expect(result.success).toBe(false);
  });

  it('rejects when status is missing', () => {
    const result = CreateThreadRequestSchema.safeParse({
      comments: [{ parentCommentId: 0, content: 'x', commentType: 1 }],
    });
    expect(result.success).toBe(false);
  });

  it('rejects when comment is missing required fields', () => {
    const result = CreateThreadRequestSchema.safeParse({
      comments: [{ content: 'missing parent and type' }],
      status: 1,
    });
    expect(result.success).toBe(false);
  });
});
