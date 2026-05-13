// Zod schemas for Azure DevOps REST 7.1 responses consumed by the
// pr-review worker.
//
// Task 2.8 — azure-devops-types boundary.
// Requirements covered:
//   - Req 3.1: Worker fetches PR title / description / branches /
//     sourceCommit from Azure DevOps. `PullRequestSummary` pins that
//     payload shape.
//   - Req 3.2: Worker reads the iteration diff at SOURCE_COMMIT.
//     `Iteration`, `IterationChange`, and `IterationChangeListResponse`
//     pin the iteration + change-list payloads.
//
// Design notes:
//
// 1. `Iteration.sourceRefCommit` / `targetRefCommit` / `commonRefCommit`
//    are `GitCommitRef` OBJECTS, not bare commit SHA strings. The Azure
//    REST 7.1 spec returns `{ commitId, url? }` here; modelling these as
//    `string` (as an earlier draft did) breaks against live responses.
//    The test suite has an explicit case for this (`sourceRefCommit:
//    'bare-string-sha'` must fail parse).
//
// 2. Rename changes carry an `originalPath`. The Azure API guarantees
//    this for `changeType === 'rename'`; we enforce it at the schema
//    level via `.refine` so downstream rename-diff logic (task 3.x)
//    never has to handle the "rename but no original" half-state.
//
// 3. `IterationChangeListResponse.nextSkip` / `nextTop` are optional —
//    Azure only emits them when a further page exists. Treating them as
//    required would break first-page-only / last-page reads.
//
// 4. Schemas are pure: no I/O, no network, no environment access. They
//    are imported by the Azure REST client wrapper (later tasks) which
//    is the only place fetch / json parsing happens.

import { z } from 'zod';

/** Azure REST 7.1 `GitCommitRef` — used wherever the API embeds a
 *  commit reference (PR head, iteration source/target/common, etc).
 *  `commitId` is the only field we rely on; `url` is preserved as
 *  optional metadata for logs. */
export const GitCommitRefSchema = z.object({
  commitId: z.string().min(1),
  url: z.string().optional(),
});
export type GitCommitRef = z.infer<typeof GitCommitRefSchema>;

/** Subset of Azure REST 7.1 `GitPullRequest` we need: identification,
 *  human-facing text, ref names, and the last merge source commit.
 *  All other fields the API returns are ignored. */
export const PullRequestSummarySchema = z.object({
  pullRequestId: z.number(),
  title: z.string(),
  description: z.string().optional(),
  sourceRefName: z.string(),
  targetRefName: z.string(),
  lastMergeSourceCommit: GitCommitRefSchema.optional(),
});
export type PullRequestSummary = z.infer<typeof PullRequestSummarySchema>;

/** Azure REST 7.1 `GitPullRequestIteration`. We pin the ref commits as
 *  `GitCommitRef` objects (Req 3.2). `createdDate` is left as an ISO
 *  string — the worker does not currently sort by it. */
export const IterationSchema = z.object({
  id: z.number(),
  sourceRefCommit: GitCommitRefSchema,
  targetRefCommit: GitCommitRefSchema,
  commonRefCommit: GitCommitRefSchema.optional(),
  createdDate: z.string(),
  hasMoreCommits: z.boolean().optional(),
});
export type Iteration = z.infer<typeof IterationSchema>;

/** Single entry in the iteration change list. `changeType` is a free
 *  string in the REST spec (`'add' | 'edit' | 'delete' | 'rename' |
 *  'sourceRename' | ...`). We do not enum-restrict it so future Azure
 *  additions parse cleanly; only the rename invariant is enforced. */
export const IterationChangeSchema = z
  .object({
    changeType: z.string(),
    item: z.object({
      path: z.string().min(1),
      gitObjectType: z.string().optional(),
    }),
    originalPath: z.string().optional(),
  })
  .refine(
    (change) =>
      change.changeType !== 'rename' ||
      (change.originalPath !== undefined && change.originalPath.length > 0),
    {
      message: 'originalPath is required when changeType is "rename"',
      path: ['originalPath'],
    },
  );
export type IterationChange = z.infer<typeof IterationChangeSchema>;

/** Paginated response from
 *  `GET .../pullRequests/{id}/iterations/{iterationId}/changes`.
 *  `nextSkip` / `nextTop` are only emitted when more pages exist; we
 *  keep them optional so the final page parses cleanly. */
export const IterationChangeListResponseSchema = z.object({
  changeEntries: z.array(IterationChangeSchema),
  nextSkip: z.number().optional(),
  nextTop: z.number().optional(),
});
export type IterationChangeListResponse = z.infer<typeof IterationChangeListResponseSchema>;

/** Azure REST 7.1 `GitItem` content payload returned by
 *  `?includeContent=true`. `contentMetadata` is loosely typed because
 *  we only inspect it for logging today. */
export const ItemContentSchema = z.object({
  content: z.string(),
  contentMetadata: z
    .object({
      encoding: z.number().optional(),
      contentType: z.string().optional(),
    })
    .optional(),
});
export type ItemContent = z.infer<typeof ItemContentSchema>;

/** A single comment inside a PR thread. `id` / `parentCommentId` /
 *  `commentType` are server-assigned and not required when we send
 *  comments outbound (see `CreateThreadRequestSchema`). */
export const CommentSchema = z.object({
  id: z.number().optional(),
  parentCommentId: z.number().optional(),
  content: z.string(),
  commentType: z.number().optional(),
});
export type Comment = z.infer<typeof CommentSchema>;

/** A PR review thread containing one or more comments. */
export const ThreadSchema = z.object({
  id: z.number(),
  comments: z.array(CommentSchema),
  status: z.number().optional(),
});
export type Thread = z.infer<typeof ThreadSchema>;

/** Outbound payload for `POST .../pullRequests/{id}/threads`. The
 *  Azure API requires `parentCommentId`, `content`, and `commentType`
 *  per comment, plus a thread `status`. */
export const CreateThreadRequestSchema = z.object({
  comments: z.array(
    z.object({
      parentCommentId: z.number(),
      content: z.string(),
      commentType: z.number(),
    }),
  ),
  status: z.number(),
});
export type CreateThreadRequest = z.infer<typeof CreateThreadRequestSchema>;
