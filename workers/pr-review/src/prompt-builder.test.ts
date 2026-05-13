// Unit tests for `prompt-builder.ts` — system + user message assembly with
// Anthropic-compatible `cache_control: ephemeral` and Azure API page-limit
// notice.
//
// Requirements covered: 1.3, 4.1, 4.2, 9.4
// Boundary: workers/pr-review/prompt-builder (task 2.6)
//
// Spec anchors:
// - requirements.md Req 1.3: レビューコメント本文に 4 観点 (変更概要要約 /
//   潜在問題 / テスト追加・変更評価 / 既存パターン整合性) を含める。
// - requirements.md Req 4.1: Claude API 呼出で 4 観点を含むレビューを生成する。
// - requirements.md Req 4.2: 縮約事実を PR コメントおよび構造化ログに明示する。
//   PromptBuilder はこの「縮約事実」を Claude プロンプト側にも届ける一次経路。
// - requirements.md Req 9.4: 縮約フラグ発火条件のケースと縮約事実明示が
//   単体テストで検証されること。
// - design.md PromptBuilder §"System message" / §"User message" / §"Service
//   Interface" — cache_control 末尾付与・apiPageLimitReached の WARNING 文・
//   PAT/API キーが入力経路に到達しない型構造、をテストで確認する。
//
// 注意: 本ファイルは task 2.7+ の `PullRequestSummary` / 完成版 `FileDiff` /
// 完全な `TruncationReport` 型が一部別タスクで確定途中の段階で書かれている。
// `prompt-builder.ts` 側で構造的に互換な LOCAL 最小 interface を定義する想定で、
// テストでは plain object literal を渡している。

import { describe, expect, it } from 'vitest';
import {
  buildPrompt,
  type ClaudeSystemBlock,
  type ClaudeUserMessage,
  type TruncationReportLike,
} from './prompt-builder.js';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

/** Build a baseline `TruncationReportLike` with empty / no-truncation defaults. */
function makeReport(overrides: Partial<TruncationReportLike> = {}): TruncationReportLike {
  return {
    truncatedFiles: [],
    globallyDroppedFiles: [],
    noiseFilteredPaths: [],
    overFileCapPaths: [],
    apiPageLimitReached: false,
    pagesFetched: 1,
    totalEntriesFetched: 0,
    totalBytes: 0,
    ...overrides,
  };
}

/** Narrowing helper — same pattern truncation.test.ts uses to avoid `!`. */
function firstSystem(blocks: readonly ClaudeSystemBlock[]): ClaudeSystemBlock {
  const block = blocks[0];
  expect(block).toBeDefined();
  if (!block) throw new Error('unreachable');
  return block;
}

function firstUser(messages: readonly ClaudeUserMessage[]): ClaudeUserMessage {
  const msg = messages[0];
  expect(msg).toBeDefined();
  if (!msg) throw new Error('unreachable');
  return msg;
}

/** Canonical PR summary used by most tests. */
const BASE_PR = {
  title: 'Add login button to header',
  description: 'Adds a primary CTA to /header for unauthenticated users.',
  sourceBranch: 'refs/heads/feature/login-cta',
  targetBranch: 'refs/heads/main',
};

/** Canonical one-file diff used by most tests. */
const BASE_DIFFS = [
  {
    path: 'src/components/Header.tsx',
    changeType: 'edit',
    unifiedDiff:
      '--- a/src/components/Header.tsx\n+++ b/src/components/Header.tsx\n@@ -1 +1,2 @@\n+import { LoginButton } from "./LoginButton";\n',
    binary: false,
  },
];

// ---------------------------------------------------------------------------
// (a) System block — 4 observation perspective keywords
// ---------------------------------------------------------------------------

describe('buildPrompt — system block', () => {
  it('system content includes all 4 perspective keywords (概要 / 潜在問題 / テスト / パターン)', () => {
    const out = buildPrompt({
      pr: BASE_PR,
      diffs: BASE_DIFFS,
      truncationReport: makeReport(),
    });

    expect(out.system).toHaveLength(1);
    const systemText = firstSystem(out.system).text;

    // Req 1.3 / 4.1 — 4 観点キーワードを system 指示に含める。
    expect(systemText).toContain('概要');
    expect(systemText).toContain('潜在問題');
    expect(systemText).toContain('テスト');
    expect(systemText).toContain('パターン');
  });

  it('system block declares Azure DevOps PR reviewer role and Markdown output', () => {
    const out = buildPrompt({
      pr: BASE_PR,
      diffs: BASE_DIFFS,
      truncationReport: makeReport(),
    });
    const systemText = firstSystem(out.system).text;

    // Role + output format (design.md PromptBuilder §System message).
    expect(systemText).toMatch(/Azure DevOps/i);
    expect(systemText).toMatch(/Markdown/i);
  });

  // -------------------------------------------------------------------------
  // (b) cache_control: ephemeral at the END of the system block
  // -------------------------------------------------------------------------

  it('system block has cache_control.type === "ephemeral" (Anthropic prompt caching)', () => {
    const out = buildPrompt({
      pr: BASE_PR,
      diffs: BASE_DIFFS,
      truncationReport: makeReport(),
    });

    const block = firstSystem(out.system);
    expect(block.type).toBe('text');
    expect(block.cache_control).toEqual({ type: 'ephemeral' });
  });
});

// ---------------------------------------------------------------------------
// (c) User content — PR title / branches / truncation summary
// ---------------------------------------------------------------------------

describe('buildPrompt — user content basics', () => {
  it('user content includes PR title, source/target branches, and a Truncation Summary section', () => {
    const out = buildPrompt({
      pr: BASE_PR,
      diffs: BASE_DIFFS,
      truncationReport: makeReport(),
    });

    expect(out.messages).toHaveLength(1);
    const msg = firstUser(out.messages);
    expect(msg.role).toBe('user');
    const userText = msg.content;

    expect(userText).toContain(BASE_PR.title);
    expect(userText).toContain(BASE_PR.sourceBranch);
    expect(userText).toContain(BASE_PR.targetBranch);
    expect(userText).toMatch(/Truncation Summary/i);
  });

  it('user content includes the file path and the unifiedDiff body for each diff', () => {
    const out = buildPrompt({
      pr: BASE_PR,
      diffs: BASE_DIFFS,
      truncationReport: makeReport(),
    });
    const userText = firstUser(out.messages).content;

    expect(userText).toContain('src/components/Header.tsx');
    expect(userText).toContain('import { LoginButton }');
  });

  it('user content includes optional PR description when provided', () => {
    const out = buildPrompt({
      pr: BASE_PR,
      diffs: BASE_DIFFS,
      truncationReport: makeReport(),
    });
    const userText = firstUser(out.messages).content;
    expect(userText).toContain('primary CTA');
  });

  it('user content omits description gracefully when PR description is missing', () => {
    const out = buildPrompt({
      pr: { ...BASE_PR, description: undefined },
      diffs: BASE_DIFFS,
      truncationReport: makeReport(),
    });
    const userText = firstUser(out.messages).content;
    // Should still render title + branches even with no description.
    expect(userText).toContain(BASE_PR.title);
    expect(userText).toContain(BASE_PR.sourceBranch);
    // No "undefined" leaked into the output as a literal.
    expect(userText).not.toMatch(/undefined/);
  });
});

// ---------------------------------------------------------------------------
// (d) Truncation explicit markers (Req 9.4)
// ---------------------------------------------------------------------------

describe('buildPrompt — truncation markers (Req 4.2 / 9.4)', () => {
  it('includes [truncated files: N] when truncatedFiles is non-empty', () => {
    const out = buildPrompt({
      pr: BASE_PR,
      diffs: BASE_DIFFS,
      truncationReport: makeReport({
        truncatedFiles: [
          { path: 'src/big.ts', originalLines: 1200, keptLines: 500 },
          { path: 'src/other.ts', originalLines: 900, keptLines: 500 },
        ],
      }),
    });
    const userText = firstUser(out.messages).content;

    // Explicit marker required by Req 9.4 + task (d).
    expect(userText).toContain('[truncated files: 2]');
    // Per-file accounting also makes it into the body.
    expect(userText).toContain('src/big.ts');
    expect(userText).toContain('src/other.ts');
  });

  it('includes [globally dropped: N files] when globallyDroppedFiles is non-empty', () => {
    const out = buildPrompt({
      pr: BASE_PR,
      diffs: BASE_DIFFS,
      truncationReport: makeReport({
        globallyDroppedFiles: ['src/huge1.ts', 'src/huge2.ts', 'src/huge3.ts'],
      }),
    });
    const userText = firstUser(out.messages).content;

    expect(userText).toContain('[globally dropped: 3 files]');
    expect(userText).toContain('src/huge1.ts');
  });

  it('renders BOTH truncated and globally-dropped markers when both populated', () => {
    const out = buildPrompt({
      pr: BASE_PR,
      diffs: BASE_DIFFS,
      truncationReport: makeReport({
        truncatedFiles: [{ path: 'src/big.ts', originalLines: 1200, keptLines: 500 }],
        globallyDroppedFiles: ['src/huge.ts'],
      }),
    });
    const userText = firstUser(out.messages).content;

    expect(userText).toContain('[truncated files: 1]');
    expect(userText).toContain('[globally dropped: 1 files]');
  });

  it('does NOT include the truncated/globally-dropped markers when both are empty', () => {
    const out = buildPrompt({
      pr: BASE_PR,
      diffs: BASE_DIFFS,
      truncationReport: makeReport(),
    });
    const userText = firstUser(out.messages).content;

    expect(userText).not.toContain('[truncated files:');
    expect(userText).not.toContain('[globally dropped:');
  });
});

// ---------------------------------------------------------------------------
// (e)(f) Azure DevOps API page limit WARNING
// ---------------------------------------------------------------------------

describe('buildPrompt — Azure API page limit notice', () => {
  it('(e) when apiPageLimitReached === true, user message STARTS with WARNING block containing the page+entry counts', () => {
    const out = buildPrompt({
      pr: BASE_PR,
      diffs: BASE_DIFFS,
      truncationReport: makeReport({
        apiPageLimitReached: true,
        pagesFetched: 3,
        totalEntriesFetched: 1500,
      }),
    });
    const userText = firstUser(out.messages).content;

    // The WARNING block must be at the very top of the user message.
    expect(userText.startsWith('> [WARNING] Azure DevOps API')).toBe(true);
    // Must surface the actual page count + entry count for the human comment
    // body too (design.md PromptBuilder §User message).
    expect(userText).toContain('3 pages');
    expect(userText).toContain('1500 entries');
  });

  it('(f) when apiPageLimitReached === false, WARNING block is NOT present', () => {
    const out = buildPrompt({
      pr: BASE_PR,
      diffs: BASE_DIFFS,
      truncationReport: makeReport({
        apiPageLimitReached: false,
        pagesFetched: 1,
        totalEntriesFetched: 5,
      }),
    });
    const userText = firstUser(out.messages).content;

    expect(userText).not.toContain('[WARNING] Azure DevOps API');
  });
});

// ---------------------------------------------------------------------------
// Secret-leak structural guard — PAT / API key MUST NOT be on the input shape.
// This is a runtime guard: if a future refactor adds a `pat` or `apiKey` field
// to the output, this trip-wire catches it.
// ---------------------------------------------------------------------------

describe('buildPrompt — secret leak structural guard', () => {
  it('output system / user blocks do not contain any field whose name looks like a credential', () => {
    const out = buildPrompt({
      pr: BASE_PR,
      diffs: BASE_DIFFS,
      truncationReport: makeReport(),
    });

    const allKeys = [
      ...Object.keys(firstSystem(out.system)),
      ...Object.keys(firstUser(out.messages)),
    ];
    for (const key of allKeys) {
      expect(key.toLowerCase()).not.toMatch(/pat|api[_-]?key|secret|token|password/);
    }

    // And of course the serialized text must not have well-known secret env
    // var names embedded — we never even accept one as input.
    const blob = JSON.stringify(out);
    expect(blob).not.toMatch(/AZURE_DEVOPS_PAT/);
    expect(blob).not.toMatch(/ANTHROPIC_API_KEY/);
  });
});
