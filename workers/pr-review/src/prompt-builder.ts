// PromptBuilder — Anthropic-compatible (system + user) message assembly for the
// PR review pipeline. Takes PR metadata, post-truncation per-file diffs, and a
// `TruncationReport`, and emits an `Anthropic.Messages.create` ready payload
// with prompt caching enabled on the system block.
//
// Requirements: 1.3, 4.1, 4.2, 9.4
//
// Why this is a pure function (no I/O, no SDK):
//
//   The Anthropic SDK call lives in `claude-reviewer.ts`. Keeping prompt
//   *construction* separate lets us snapshot-test the entire prompt body, swap
//   models or transports without changing the prompt, and reason about what
//   exactly gets sent to Claude (audit + Req 1.6 secret-redaction). The output
//   of this module is the literal value that becomes `system` and `messages`
//   on `Anthropic.messages.create`.
//
// Why `cache_control: { type: 'ephemeral' }` goes at the END of the system block:
//
//   Per Anthropic's prompt-caching docs, the marker must be on the final block
//   of the prefix we want to cache. We emit a *single* system block (role +
//   4-perspective instructions + format directive) and put `cache_control` on
//   that block, so the entire system prefix is cached for a 5-minute TTL.
//   Cost telemetry comes back as `usage.cache_read_input_tokens` in the
//   reviewer's response.
//
// Why the API-page-limit WARNING must lead the user message:
//
//   When `apiPageLimitReached === true`, Azure DevOps' PR-iteration-changes
//   pagination stopped before returning every entry — Claude is being asked to
//   review a subset of the PR's real changes. Putting the WARNING at the very
//   top of the user message ensures (a) Claude weighs reviewer confidence
//   accordingly and (b) the same text flows into the PR comment body verbatim
//   (Req 4.2 cross-surface fidelity).
//
// Purity contract:
//
//   - No I/O, no SDK calls, no time-of-day reads. Pure function over its input.
//   - Does NOT include any field that could ferry a secret (PAT / API key) into
//     the prompt construction path. The input type intentionally has no
//     `secrets` / `pat` / `apiKey` field — they cannot exist here by design.
//   - Deterministic: same input → same output.
//   - No external dependencies — uses string concatenation only.

// ---------------------------------------------------------------------------
// Local minimal interfaces — structurally compatible with their canonical
// counterparts in sibling tasks. We deliberately depend on a minimal subset so
// this module stays binary-compatible once the official types land.
// ---------------------------------------------------------------------------

/**
 * Minimal PR summary shape. Forward-compatible with `PullRequestSummary` from
 * task 2.7 (`azure-devops-client` PR fetch) — we only read what we actually
 * render into the prompt.
 */
export interface PullRequestSummaryLike {
  readonly title: string;
  readonly description?: string;
  readonly sourceBranch: string;
  readonly targetBranch: string;
}

/**
 * Per-file diff shape. Structurally compatible with `FileDiff` from task 2.9
 * `diff-builder` and `FileDiffLike` from `truncation.ts`. `unifiedDiff` is the
 * literal text we drop into a fenced code block.
 */
export interface FileDiffLike {
  readonly path: string;
  readonly originalPath?: string;
  readonly changeType: string;
  readonly unifiedDiff: string;
  readonly binary: boolean;
}

/**
 * The `TruncationReport` shape consumed here. Structurally compatible with
 * `TruncationReport` produced by `truncation.ts` (task 2.5). We only read the
 * fields needed to render the Truncation Summary section + API-page-limit
 * WARNING.
 */
export interface TruncationReportLike {
  readonly truncatedFiles: ReadonlyArray<{
    path: string;
    originalLines: number;
    keptLines: number;
  }>;
  readonly globallyDroppedFiles: ReadonlyArray<string>;
  readonly noiseFilteredPaths: ReadonlyArray<{ path: string; reason: string }>;
  readonly overFileCapPaths: ReadonlyArray<string>;
  readonly apiPageLimitReached: boolean;
  readonly pagesFetched: number;
  readonly totalEntriesFetched: number;
  readonly totalBytes: number;
}

// ---------------------------------------------------------------------------
// Output shape — matches Anthropic SDK `messages.create` arguments exactly.
// ---------------------------------------------------------------------------

/**
 * One ephemeral-cached system block. We always emit exactly one such block;
 * the array shape matches `Anthropic.Messages.MessageCreateParams['system']`.
 */
export interface ClaudeSystemBlock {
  readonly type: 'text';
  readonly text: string;
  readonly cache_control: { readonly type: 'ephemeral' };
}

/** One user message. `role: 'user'` with `content` as a plain string body. */
export interface ClaudeUserMessage {
  readonly role: 'user';
  readonly content: string;
}

/** Final assembled prompt — drop-in for `Anthropic.messages.create`. */
export interface PromptOutput {
  readonly system: ClaudeSystemBlock[];
  readonly messages: ClaudeUserMessage[];
}

// ---------------------------------------------------------------------------
// System-block content — design.md PromptBuilder §"System message"
// ---------------------------------------------------------------------------
//
// Four-perspective scaffold (Req 1.3 / 4.1):
//   1. 変更概要の要約       (change summary)
//   2. 潜在問題の指摘       (potential issues)
//   3. テスト追加/変更評価  (test evaluation)
//   4. 既存パターンとの整合性 (pattern consistency)
//
// Output format directive: Markdown, because the body lands directly in a PR
// comment thread that Azure DevOps renders as Markdown.

const SYSTEM_PROMPT = [
  'あなたは Azure DevOps の Pull Request レビューアシスタントです。',
  '提供される PR メタ情報・変更ファイル一覧・unified diff・縮約レポートを読み、',
  '以下の 4 観点を含む Markdown 形式のレビューコメント本文を生成してください。',
  '',
  '## レビュー観点 (必須 4 項目)',
  '',
  '1. **変更概要の要約**: この PR が何を変更しているかを 1〜3 文で要約する。',
  '2. **潜在問題の指摘**: 機能・パフォーマンス・セキュリティ・エラー処理など、',
  '   レビューで気付いた潜在問題があれば箇条書きで列挙する。なければ「特になし」と明記する。',
  '3. **テスト追加・変更の評価**: 新規/変更されたテストが変更内容を十分に保護しているか、',
  '   不足があるかを評価する。テスト変更が無い場合はその是非に触れる。',
  '4. **既存パターンとの整合性**: 同リポジトリの既存コードベース上のパターン・命名・',
  '   依存関係と整合しているか所見を述べる。',
  '',
  '## 出力フォーマット',
  '',
  '- 出力は Markdown のみ。PR コメント本文として直接掲載されます。',
  '- 上記 4 セクションをそれぞれ見出しで分けてください。',
  '- 機微情報 (PAT、API キー、内部 ID) を本文に含めないでください。',
  '- 縮約レポートが提示された場合、レビュー範囲が縮約後の subset であることを',
  '  本文中に明示してください (Req 4.2)。',
].join('\n');

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Build the (system, messages) pair to pass to `Anthropic.messages.create`.
 *
 * @param args.pr               — PR metadata (title / description / branches).
 * @param args.diffs            — post-truncation per-file diffs.
 * @param args.truncationReport — audit record of every reason the diff set is
 *                                partial (per-file truncation, global drops,
 *                                noise/over-cap filters, Azure API page limit).
 *
 * The return value is structured exactly as Anthropic's SDK expects:
 *   - `system`: array with one ephemeral-cached `text` block.
 *   - `messages`: array with one `user` message containing the rendered body.
 */
export function buildPrompt(args: {
  pr: PullRequestSummaryLike;
  diffs: ReadonlyArray<FileDiffLike>;
  truncationReport: TruncationReportLike;
}): PromptOutput {
  const { pr, diffs, truncationReport } = args;

  // -------------------------------------------------------------------------
  // System block: single text block with cache_control: ephemeral at the end.
  // -------------------------------------------------------------------------
  const system: ClaudeSystemBlock[] = [
    {
      type: 'text',
      text: SYSTEM_PROMPT,
      cache_control: { type: 'ephemeral' },
    },
  ];

  // -------------------------------------------------------------------------
  // User message body — assembled section-by-section so each spec anchor is
  // visibly mapped to a chunk of output.
  // -------------------------------------------------------------------------
  const sections: string[] = [];

  // (1) Azure API page-limit WARNING — MUST be at the top of the user message
  //     when `apiPageLimitReached === true`. Mirrors the wording surfaced in
  //     the PR comment body (Req 4.2 cross-surface fidelity).
  if (truncationReport.apiPageLimitReached) {
    sections.push(
      `> [WARNING] Azure DevOps API の changes pagination 上限` +
        `(${truncationReport.pagesFetched} pages、約 ${truncationReport.totalEntriesFetched} entries)` +
        `に到達したため、PR の実 changes 件数より少ない可能性があります。` +
        `本レビューはこの subset に対する一次レビューです。`,
    );
  }

  // (2) Pull Request metadata.
  const prLines: string[] = ['## Pull Request', '', `- **Title**: ${pr.title}`];
  if (pr.description !== undefined && pr.description.length > 0) {
    prLines.push(`- **Description**:`, '', pr.description);
  }
  prLines.push('', `- **Source branch**: \`${pr.sourceBranch}\``);
  prLines.push(`- **Target branch**: \`${pr.targetBranch}\``);
  sections.push(prLines.join('\n'));

  // (3) Changed files index — gives Claude a quick at-a-glance map before it
  //     dives into per-file diffs.
  const changedLines: string[] = ['## Changed Files', '', `Total: ${diffs.length} file(s)`, ''];
  for (const d of diffs) {
    const renameNote = d.originalPath !== undefined ? ` (renamed from \`${d.originalPath}\`)` : '';
    const binaryNote = d.binary ? ' [binary]' : '';
    changedLines.push(`- \`${d.path}\` (${d.changeType})${renameNote}${binaryNote}`);
  }
  sections.push(changedLines.join('\n'));

  // (4) Per-file unified diffs, each fenced as ```diff for syntax-aware rendering.
  if (diffs.length > 0) {
    const diffLines: string[] = ['## Diffs', ''];
    for (const d of diffs) {
      diffLines.push(`### \`${d.path}\``, '', '```diff', d.unifiedDiff, '```', '');
    }
    sections.push(diffLines.join('\n').trimEnd());
  }

  // (5) Truncation summary — always present (even when "no truncation"), so
  //     Claude knows the reviewer pipeline ran the truncation step and the
  //     prompt isn't accidentally a stale state.
  const summaryLines: string[] = ['## Truncation Summary', ''];
  summaryLines.push(`- truncated files: ${truncationReport.truncatedFiles.length}`);
  summaryLines.push(`- globally dropped files: ${truncationReport.globallyDroppedFiles.length}`);
  summaryLines.push(`- noise-filtered paths: ${truncationReport.noiseFilteredPaths.length}`);
  summaryLines.push(`- over-file-cap paths: ${truncationReport.overFileCapPaths.length}`);
  summaryLines.push(`- pages fetched: ${truncationReport.pagesFetched}`);
  summaryLines.push(`- total entries fetched: ${truncationReport.totalEntriesFetched}`);
  summaryLines.push(`- total bytes (post-truncation): ${truncationReport.totalBytes}`);

  // (6) Explicit markers required by Req 9.4 — anything reviewer-visible must
  //     be greppable as a literal substring in the prompt. PromptBuilder and
  //     the PR-comment writer both surface these so reviewer + Claude see the
  //     same facts.
  if (truncationReport.truncatedFiles.length > 0) {
    summaryLines.push('', `[truncated files: ${truncationReport.truncatedFiles.length}]`);
    for (const t of truncationReport.truncatedFiles) {
      summaryLines.push(`- \`${t.path}\` (${t.originalLines} → ${t.keptLines} lines)`);
    }
  }
  if (truncationReport.globallyDroppedFiles.length > 0) {
    summaryLines.push(
      '',
      `[globally dropped: ${truncationReport.globallyDroppedFiles.length} files]`,
    );
    for (const p of truncationReport.globallyDroppedFiles) {
      summaryLines.push(`- \`${p}\``);
    }
  }
  if (truncationReport.noiseFilteredPaths.length > 0) {
    summaryLines.push('', `[noise filtered: ${truncationReport.noiseFilteredPaths.length} paths]`);
    for (const n of truncationReport.noiseFilteredPaths) {
      summaryLines.push(`- \`${n.path}\` (${n.reason})`);
    }
  }
  if (truncationReport.overFileCapPaths.length > 0) {
    summaryLines.push('', `[over file cap: ${truncationReport.overFileCapPaths.length} paths]`);
    for (const p of truncationReport.overFileCapPaths) {
      summaryLines.push(`- \`${p}\``);
    }
  }

  sections.push(summaryLines.join('\n'));

  const userContent = sections.join('\n\n');

  const messages: ClaudeUserMessage[] = [
    {
      role: 'user',
      content: userContent,
    },
  ];

  return { system, messages };
}
