// Unit tests for `comment-marker.ts` — HTML-comment marker for correlation ID
// embedded in Azure DevOps PR review comments.
//
// Requirements covered: 1.4, 7.3
// Boundary: workers/pr-review/comment-marker (task 2.7)
//
// Spec anchors:
// - requirements.md Req 1.4: 1 起動につき 1 件の PR コメントスレッドのみ投稿し、
//   既存コメントの編集・削除・解決操作を行わない。コメント末尾にマーカーを付与する
//   ことで、後続実行が同じ CORRELATION_ID の既存コメントを検出して再投稿を抑止
//   できるようにする (本モジュールはマーカーの生成と抽出を提供する)。
// - requirements.md Req 7.3: 同一 CORRELATION_ID の再起動に対して、新規 PR コメント
//   追加投稿が発生しないように防御的に組む。`extractCorrelationIds` で既存スレッドを
//   走査し、当該 ID を持つコメントがあれば再投稿しない判定を上位レイヤで行う。
//
// Purity contract:
// - `wrapWithMarker` / `extractCorrelationIds` ともに純関数。I/O なし、
//   時刻参照なし、入力を破壊しない。

import { describe, expect, it } from 'vitest';
import { extractCorrelationIds, MARKER_PREFIX, wrapWithMarker } from './comment-marker.js';

describe('comment-marker — (a) wrapWithMarker appends marker at end of body', () => {
  it('appends a marker line terminating the body with the configured prefix + id + suffix', () => {
    const result = wrapWithMarker('body text', 'corr-123');

    // The marker is the last thing in the produced string (Req 1.4 — the
    // human-readable body comes first; the machine-readable marker last).
    expect(result.endsWith('<!-- pr-review-worker:correlation-id=corr-123 -->')).toBe(true);
    // And it must contain the original body verbatim.
    expect(result.startsWith('body text')).toBe(true);
  });

  it('uses the exported MARKER_PREFIX constant', () => {
    // The const is part of the public contract — sentinel used by other
    // modules / debugging tools to grep for our markers.
    expect(MARKER_PREFIX).toBe('<!-- pr-review-worker:correlation-id=');
    const result = wrapWithMarker('hello', 'abc');
    expect(result).toContain(MARKER_PREFIX);
  });

  it('preserves the original body content (no truncation, no escaping)', () => {
    const body = 'Multi-line\nreview body\nwith details.';
    const result = wrapWithMarker(body, 'test-001');

    expect(result).toContain(body);
    expect(result.endsWith('<!-- pr-review-worker:correlation-id=test-001 -->')).toBe(true);
  });

  it('places the marker on its own line (separated from body by a newline)', () => {
    const result = wrapWithMarker('body', 'id-x');
    // A newline between body and marker keeps the rendered PR comment tidy
    // (the marker is an HTML comment, so most renderers hide it anyway, but
    // raw-text consumers still see a clean break).
    expect(result).toBe('body\n<!-- pr-review-worker:correlation-id=id-x -->');
  });
});

describe('comment-marker — (b) extractCorrelationIds extracts multiple marker ids', () => {
  it('returns all correlation IDs in order of appearance', () => {
    const content =
      'first comment <!-- pr-review-worker:correlation-id=A --> and second <!-- pr-review-worker:correlation-id=B -->';

    const ids = extractCorrelationIds(content);

    expect(ids).toEqual(['A', 'B']);
  });

  it('handles markers split across newlines / arbitrary body text', () => {
    const content = [
      'review body 1',
      '<!-- pr-review-worker:correlation-id=run-2024-001 -->',
      '',
      '---',
      'review body 2',
      '<!-- pr-review-worker:correlation-id=run-2024-002 -->',
    ].join('\n');

    expect(extractCorrelationIds(content)).toEqual(['run-2024-001', 'run-2024-002']);
  });

  it('extracts a single id when only one marker is present', () => {
    const content = wrapWithMarker('hello', 'only-one');
    expect(extractCorrelationIds(content)).toEqual(['only-one']);
  });

  it('accepts typical correlation-id shapes (alphanumeric + dashes)', () => {
    const content = [
      '<!-- pr-review-worker:correlation-id=abc123 -->',
      '<!-- pr-review-worker:correlation-id=Run-2024-12-31T23-59-59Z -->',
      '<!-- pr-review-worker:correlation-id=uuid-7f3e9c1a-0000-4abc-b123-0123456789ab -->',
    ].join('\n');

    expect(extractCorrelationIds(content)).toEqual([
      'abc123',
      'Run-2024-12-31T23-59-59Z',
      'uuid-7f3e9c1a-0000-4abc-b123-0123456789ab',
    ]);
  });
});

describe('comment-marker — (c) no markers in body returns empty array', () => {
  it('returns [] when content has no marker', () => {
    expect(extractCorrelationIds('no marker here')).toEqual([]);
  });

  it('returns [] for empty string input', () => {
    expect(extractCorrelationIds('')).toEqual([]);
  });

  it('returns [] when content contains a similar but unrelated HTML comment', () => {
    // A generic HTML comment unrelated to our marker schema must not be picked
    // up by the extractor — false positives would break Req 7.3 detection.
    expect(extractCorrelationIds('<!-- unrelated comment -->')).toEqual([]);
  });

  it('returns [] when content mentions the prefix in plain prose (no closing -->)', () => {
    expect(
      extractCorrelationIds('Discussion about <!-- pr-review-worker:correlation-id= prefix usage'),
    ).toEqual([]);
  });
});

describe('comment-marker — (d) malformed markers are not extracted', () => {
  it('does NOT extract a marker with empty value', () => {
    // <!-- ...id= --> with no value between `=` and ` -->` is malformed.
    const content = '<!-- pr-review-worker:correlation-id= -->';
    expect(extractCorrelationIds(content)).toEqual([]);
  });

  it('does NOT extract a marker missing the closing `-->`', () => {
    const content = '<!-- pr-review-worker:correlation-id=value-without-closing';
    expect(extractCorrelationIds(content)).toEqual([]);
  });

  it('does NOT extract a marker whose value contains whitespace before -->', () => {
    // "val with space" would be ambiguous — correlation IDs are a single
    // non-whitespace token by contract.
    const content = '<!-- pr-review-worker:correlation-id=val with space -->';
    expect(extractCorrelationIds(content)).toEqual([]);
  });

  it('does NOT extract a marker missing the space before -->', () => {
    // The marker contract is `<!-- pr-review-worker:correlation-id=<id> -->`
    // with a single space separating <id> from `-->`. Without it the marker
    // is malformed.
    const content = '<!-- pr-review-worker:correlation-id=value-->';
    expect(extractCorrelationIds(content)).toEqual([]);
  });

  it('only extracts the well-formed markers from a mix of valid and malformed', () => {
    const content = [
      '<!-- pr-review-worker:correlation-id=good-1 -->', // valid
      '<!-- pr-review-worker:correlation-id= -->', // empty value
      '<!-- pr-review-worker:correlation-id=val with space -->', // whitespace value
      '<!-- pr-review-worker:correlation-id=good-2 -->', // valid
      '<!-- pr-review-worker:correlation-id=missing-close', // missing closing
    ].join('\n');

    expect(extractCorrelationIds(content)).toEqual(['good-1', 'good-2']);
  });
});

describe('comment-marker — round-trip and purity', () => {
  it('round-trip: extractCorrelationIds(wrapWithMarker(body, id)) === [id]', () => {
    const wrapped = wrapWithMarker('arbitrary body', 'roundtrip-id-1');
    expect(extractCorrelationIds(wrapped)).toEqual(['roundtrip-id-1']);
  });

  it('is pure: extractCorrelationIds does not mutate its input', () => {
    const content = '<!-- pr-review-worker:correlation-id=x --> and <!-- ...id=y -->';
    const before = content;
    extractCorrelationIds(content);
    expect(content).toBe(before);
  });
});
