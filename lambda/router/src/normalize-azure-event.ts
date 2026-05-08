// Service Hook payload → CanonicalEvent normalisation for the Router Lambda.
//
// Requirements covered: 2.2, 11.3
// Boundary: lambda/router/normalize-azure-event (task 2.3)
//
// Spec anchors:
// - requirements.md Requirement 2 / AC 2.2: 認証成功した Webhook の `eventType`
//   がルーティング設定に存在するとき、payload を共通正規化スキーマに変換する。
// - requirements.md Requirement 11 / AC 11.3: 共通正規化スキーマで扱えない
//   フィールドを含む新規 worker 種別が現れたとき、その種別の正規化処理を
//   ルーティング設定エントリと一緒に追加可能とする(eventType 別 discriminated
//   分岐で実現)。
// - design.md "File Structure Plan" line 231 / "Components and Interfaces"
//   line 617 / "Requirement Mapping" lines 561 + 607: zod による payload
//   検証 + eventType 別 discriminated union で `resource.kind` を切り、
//   必須リソースフィールド欠落時は zod エラーで 400 に倒す。
// - design.md "Data Models" lines 1054-1095: 出力 CanonicalEvent shape の
//   authoritative ソースは `shared/canonical-event.ts`。本モジュールは
//   その zod schema に通る形に raw payload を整形して返すのみ。
// - design.md "CorrelationId Derivation" lines 1100-1120 + line 1206 + line
//   1261: `correlationId` は `subscriptionId:notificationId` の `:` 結合のみ。
//   欠落時は `rejected:bad-request` で 400(handler 側で reason → HTTP code
//   変換)。**UUIDv4 フォールバック禁止**(Dispatcher 段冪等性の決定論的
//   根拠が崩れるため)。
// - tasks.md Implementation Notes line 324: "tasks.md 1.2 の
//   subscriptionId/notificationId 欠落 fixture parse 失敗 観点は ... 2.3 の
//   `normalize-azure-event.ts` の zod 失敗経路で観測する" — 本モジュールが
//   その redirected observable の所有点。
// - design.md error table line 1219-1220: bad-request payload は HTTP 400
//   (`rejected:bad-request`)、ルーティング外は HTTP 200
//   (`rejected:not-routed`)。本モジュールは reason 文字列で両者を区別し、
//   handler が status code に変換する。

import type { CanonicalEvent as CanonicalEventType } from '@event-router/shared';
import { CanonicalEvent, isAzureEventType } from '@event-router/shared';
import { z } from 'zod';
import { deriveCorrelationId } from './correlation.js';

// ─── Public Result type ─────────────────────────────────────────────────
//
// Why a Result type rather than throwing:
// - design.md error table classifies payload failures into multiple HTTP
//   responses (400 for bad-request, 200 for not-routed). The handler needs
//   to discriminate without catching different error subclasses, so a
//   structured `reason` is the most testable contract.
// - The `_log/_metric` separation in `result-log.ts` (task 2.5) consumes
//   `reason` directly to choose its dimension.
// - Throwing a `ZodError` would leak stack traces into structured logs;
//   we attach `zodError` only when relevant for log enrichment, never for
//   propagating up the call stack.

/**
 * Reason codes for normalisation failure. The Router handler (task 2.8) maps
 * each reason to its HTTP status:
 *   - `missing_or_invalid_payload`     → HTTP 400 (`rejected:bad-request`)
 *   - `missing_subscriptionId`         → HTTP 400 (`rejected:bad-request`)
 *   - `missing_notificationId`         → HTTP 400 (`rejected:bad-request`)
 *   - `missing_required_resource_field`→ HTTP 400 (`rejected:bad-request`)
 *   - `unsupported_eventType`          → HTTP 200 (`rejected:not-routed`)
 *
 * Mapping rationale: design.md line 1219-1220.
 */
export type NormalizationFailureReason =
  | 'missing_or_invalid_payload'
  | 'missing_subscriptionId'
  | 'missing_notificationId'
  | 'unsupported_eventType'
  | 'missing_required_resource_field';

export type NormalizationResult =
  | {
      ok: true;
      canonical: CanonicalEventType;
      /**
       * Raw `subscriptionId` extracted from the Service Hook payload. Returned
       * separately because CanonicalEvent intentionally does NOT retain the raw
       * pair — only the joined `correlationId` flows downstream
       * (design.md line 1206 / 1261).
       */
      subscriptionId: string;
      /**
       * Raw `notificationId` extracted from the Service Hook payload. Returned
       * separately for the same reason as `subscriptionId` (see above).
       */
      notificationId: string;
    }
  | {
      ok: false;
      reason: NormalizationFailureReason;
      /**
       * Optional zod error attached when the failure was a discriminated-union
       * resource-shape mismatch (`missing_required_resource_field`). Used by
       * `result-log.ts` (task 2.5) for log enrichment. Not present for the
       * top-level shape failures because those are detected by lightweight
       * runtime checks before zod is consulted.
       */
      zodError?: z.ZodError;
    };

// ─── Internal raw Service Hook schemas ──────────────────────────────────
//
// These schemas describe the **inbound** Azure DevOps Service Hook payload
// shape (per `deep-research-report.md` and Microsoft Learn samples), not the
// outbound CanonicalEvent. We project the relevant raw fields into
// CanonicalEvent's shape after parsing.
//
// We use `z.object({...})` per resource kind and a manual eventType-prefix
// dispatch to choose the schema (rather than `z.discriminatedUnion` on the
// outer object) because the discriminator field for resource-shape
// validation is the **eventType prefix** (`git.pullrequest.*`,
// `workitem.*`, `build.*`), not a single literal field.

/**
 * PR (`git.pullrequest.*`) Service Hook resource shape.
 *
 * Raw fields used (per Microsoft Learn pull-request payload samples):
 *   resource.repository.id            → CanonicalEvent.resource.repositoryId
 *   resource.repository.project.name  → CanonicalEvent.project (top level)
 *   resource.pullRequestId            → CanonicalEvent.resource.pullRequestId
 *   resource.lastMergeSourceCommit.commitId → CanonicalEvent.resource.sourceCommit
 *   resource.lastMergeCommit.commitId       → CanonicalEvent.resource.mergeCommitId (optional)
 */
const RawPullRequestResource = z.object({
  repository: z.object({
    id: z.string().min(1),
    project: z
      .object({
        name: z.string().min(1).optional(),
      })
      .optional(),
  }),
  pullRequestId: z.number().int(),
  lastMergeSourceCommit: z.object({
    commitId: z.string().min(1),
  }),
  lastMergeCommit: z
    .object({
      commitId: z.string().min(1),
    })
    .optional(),
});

/**
 * Work Item (`workitem.*`) Service Hook resource shape.
 *
 * Raw fields used (per Microsoft Learn work-item payload samples):
 *   resource.id                          → CanonicalEvent.resource.workItemId
 *   resource.rev                         → CanonicalEvent.resource.revision
 *   resource.fields["System.TeamProject"]→ CanonicalEvent.project
 */
const RawWorkItemResource = z.object({
  id: z.number().int(),
  rev: z.number().int(),
  fields: z
    .object({
      'System.TeamProject': z.string().min(1).optional(),
    })
    .optional(),
});

/**
 * Build (`build.*`) Service Hook resource shape.
 *
 * Raw fields used (per Microsoft Learn build-complete payload samples):
 *   resource.id              → CanonicalEvent.resource.buildId
 *   resource.definition.name → CanonicalEvent.resource.definitionName
 *   resource.project.name    → CanonicalEvent.project
 */
const RawBuildResource = z.object({
  id: z.number().int(),
  definition: z.object({
    name: z.string().min(1),
  }),
  project: z
    .object({
      name: z.string().min(1).optional(),
    })
    .optional(),
});

/**
 * Top-level `resourceContainers` projection used to recover `organization`
 * from `resourceContainers.account.baseUrl` when the resource itself does
 * not carry it. The Service Hook delivery format provides a stable URL like
 * `https://dev.azure.com/contoso/` from which we extract `contoso`.
 */
const RawResourceContainers = z
  .object({
    account: z
      .object({
        baseUrl: z.string().min(1).optional(),
      })
      .optional(),
  })
  .optional();

// ─── Helpers ────────────────────────────────────────────────────────────

/**
 * Extract the organization slug from a Service Hook `resourceContainers`
 * envelope. Falls back to `'unknown'` only as a last resort because
 * CanonicalEvent.organization is `z.string()` (no `.min(1)`) but the Router
 * loses observability if this is empty.
 *
 * Examples:
 *   "https://dev.azure.com/contoso/"  → "contoso"
 *   "https://dev.azure.com/contoso"   → "contoso"
 *   "https://contoso.visualstudio.com/" → "contoso"
 *   undefined                         → "unknown"
 */
function extractOrganization(rawBaseUrl: string | undefined): string {
  if (rawBaseUrl === undefined || rawBaseUrl.length === 0) {
    return 'unknown';
  }
  // dev.azure.com path-style: https://dev.azure.com/{org}/...
  const devAzure = rawBaseUrl.match(/^https?:\/\/dev\.azure\.com\/([^/]+)/i);
  if (devAzure?.[1]) {
    return devAzure[1];
  }
  // Legacy host-style: https://{org}.visualstudio.com/...
  const visualStudio = rawBaseUrl.match(/^https?:\/\/([^.]+)\.visualstudio\.com/i);
  if (visualStudio?.[1]) {
    return visualStudio[1];
  }
  return 'unknown';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ─── Public API ─────────────────────────────────────────────────────────

/**
 * Normalise a raw Azure DevOps Service Hook JSON payload into a
 * `CanonicalEvent` ready for SQS enqueue.
 *
 * Pipeline:
 *   1. Reject non-object / null inputs → `missing_or_invalid_payload`.
 *   2. Read `subscriptionId` / `notificationId` and derive `correlationId`.
 *      Missing values produce specific reasons (`missing_subscriptionId` /
 *      `missing_notificationId`) so the handler logs precise failure modes
 *      (Implementation Notes line 324, redirected observable from task 1.2).
 *   3. Validate `eventType` against the `AzureEventType` allowlist
 *      (`isAzureEventType` from shared). Unknown eventType yields
 *      `unsupported_eventType`, which the handler maps to HTTP 200 +
 *      `rejected:not-routed` (Service Hook probation 防止、design.md 1220).
 *   4. Pick the resource schema by eventType prefix and run zod parse on
 *      `resource`. Failure yields `missing_required_resource_field` with the
 *      `zodError` attached for log enrichment.
 *   5. Project raw resource fields into the CanonicalEvent shape and
 *      assemble the canonical object. The result is parsed once more via
 *      `CanonicalEvent.parse` so any internal mismatch is caught here rather
 *      than downstream in the SQS enqueue path (defence in depth — the
 *      schema in shared owns the contract).
 *
 * @param rawPayload    Untrusted JSON value from the Service Hook delivery
 *                      (output of `JSON.parse` on the request body).
 * @param logicalRouteId The route ID resolved by `route-table.ts` (task 2.4)
 *                       BEFORE normalisation. Passing it as a parameter keeps
 *                       this module independent of route-resolution concerns.
 * @param traceId        Per-request UUID generated by the handler. The same
 *                       value is written to the CanonicalEvent and result log.
 */
export function normalizeAzureEvent(
  rawPayload: unknown,
  logicalRouteId: string,
  traceId: string,
): NormalizationResult {
  // Step 1 — coarse shape validation.
  if (!isPlainObject(rawPayload)) {
    return { ok: false, reason: 'missing_or_invalid_payload' };
  }

  // Step 2 — correlationId derivation (= subscriptionId + notificationId
  // determinism). We split the missing-cases into two distinct reasons so
  // log dimensions (task 2.5) can pin down which field was absent.
  const rawSubscriptionId = rawPayload.subscriptionId;
  const rawNotificationId = rawPayload.notificationId;

  const subscriptionId =
    typeof rawSubscriptionId === 'string' && rawSubscriptionId.length > 0
      ? rawSubscriptionId
      : undefined;
  if (subscriptionId === undefined) {
    return { ok: false, reason: 'missing_subscriptionId' };
  }

  const notificationId =
    typeof rawNotificationId === 'string' && rawNotificationId.length > 0
      ? rawNotificationId
      : typeof rawNotificationId === 'number' && Number.isFinite(rawNotificationId)
        ? String(rawNotificationId)
        : undefined;
  if (notificationId === undefined) {
    return { ok: false, reason: 'missing_notificationId' };
  }

  const correlationId = deriveCorrelationId({ subscriptionId, notificationId });
  if (correlationId === undefined) {
    // `deriveCorrelationId` is the single source of truth for the join
    // policy (correlation.ts). The two checks above are redundant guards
    // that produce more specific reasons; if `deriveCorrelationId` still
    // returns undefined here, the input slipped through and we treat it
    // as malformed.
    return { ok: false, reason: 'missing_or_invalid_payload' };
  }

  // Step 3 — eventType allowlist check.
  const rawEventType = rawPayload.eventType;
  if (typeof rawEventType !== 'string' || rawEventType.length === 0) {
    return { ok: false, reason: 'missing_or_invalid_payload' };
  }
  if (!isAzureEventType(rawEventType)) {
    return { ok: false, reason: 'unsupported_eventType' };
  }
  const eventType = rawEventType;

  // Step 4 — resource shape validation per eventType prefix + project to
  // CanonicalEvent shape.
  const rawResource = rawPayload.resource;
  const rawResourceContainers = RawResourceContainers.safeParse(rawPayload.resourceContainers);
  const organization = extractOrganization(
    rawResourceContainers.success ? rawResourceContainers.data?.account?.baseUrl : undefined,
  );

  let canonicalResource: CanonicalEventType['resource'];
  let projectName: string;

  if (eventType === 'git.pullrequest.created' || eventType === 'git.pullrequest.updated') {
    const parsed = RawPullRequestResource.safeParse(rawResource);
    if (!parsed.success) {
      return {
        ok: false,
        reason: 'missing_required_resource_field',
        zodError: parsed.error,
      };
    }
    canonicalResource = {
      kind: 'pull_request',
      repositoryId: parsed.data.repository.id,
      pullRequestId: parsed.data.pullRequestId,
      sourceCommit: parsed.data.lastMergeSourceCommit.commitId,
      ...(parsed.data.lastMergeCommit !== undefined
        ? { mergeCommitId: parsed.data.lastMergeCommit.commitId }
        : {}),
    };
    projectName = parsed.data.repository.project?.name ?? 'unknown';
  } else if (eventType === 'workitem.created' || eventType === 'workitem.updated') {
    const parsed = RawWorkItemResource.safeParse(rawResource);
    if (!parsed.success) {
      return {
        ok: false,
        reason: 'missing_required_resource_field',
        zodError: parsed.error,
      };
    }
    canonicalResource = {
      kind: 'work_item',
      workItemId: parsed.data.id,
      revision: parsed.data.rev,
    };
    projectName = parsed.data.fields?.['System.TeamProject'] ?? 'unknown';
  } else {
    // build.complete — exhaustiveness checked at the type level via the
    // `AzureEventType` union (no fallthrough possible because
    // `isAzureEventType` narrowed `eventType` above).
    const parsed = RawBuildResource.safeParse(rawResource);
    if (!parsed.success) {
      return {
        ok: false,
        reason: 'missing_required_resource_field',
        zodError: parsed.error,
      };
    }
    canonicalResource = {
      kind: 'build',
      buildId: parsed.data.id,
      definitionName: parsed.data.definition.name,
    };
    projectName = parsed.data.project?.name ?? 'unknown';
  }

  // Step 5 — assemble + final structural assertion via the shared schema.
  const candidate: CanonicalEventType = {
    schemaVersion: '1',
    correlationId,
    traceId,
    eventType,
    organization,
    project: projectName,
    receivedAt: new Date().toISOString(),
    routing: {
      logicalRouteId,
    },
    resource: canonicalResource,
  };

  // `CanonicalEvent.parse` is the single authority on the SQS message shape
  // (design.md line 1095). If the candidate ever drifts from the shared
  // schema (e.g., a new required field is added in shared) this throws here
  // rather than at SQS enqueue time, which would silently lose the event.
  const canonical = CanonicalEvent.parse(candidate);

  return {
    ok: true,
    canonical,
    subscriptionId,
    notificationId,
  };
}
