// Lambda handler for @event-router/codebuild-failure-notifier — the basaba
// hand-off Lambda that translates a CodeBuild `Build State Change` EventBridge
// event into a SNS Failure Topic publish.
//
// Flow:
//   1. EventBridge delivers the state-change envelope (build-id, project-name,
//      build-status).
//   2. We call `BatchGetBuildsCommand` to retrieve the build's
//      `environment.environmentVariables` (and supporting metadata: ARN,
//      currentPhase, start/end time, CloudWatch Logs deep link). On API error
//      or empty result we treat this as best-effort: we still publish, but
//      under the `(enrichment-fallback)` source label so operators can spot
//      builds without correlation context.
//   3. `enrichBuildEnvVars` extracts the 7 correlation fields; missing fields
//      become `'unknown'` and the enrichment mode flips to `'fallback'`.
//   4. `derivePublisherSource(projectName)` returns the logical worker label;
//      we suffix `' (enrichment-fallback)'` when correlation is incomplete.
//   5. We publish to `FAILURE_TOPIC_ARN`. **SNS Publish failure throws** so
//      EventBridge retries the rule target — this is the only error path we
//      surface to the platform.
//
// Spec refs:
//   - requirements.md Req 7.2 (CodeBuild FAILED/STOPPED/TIMED_OUT → basaba
//     codebuild-failure-notifier hand-off → SNS Failure Topic)
//   - requirements.md Req 8.1 (JSON-line structured logs, correlationId per
//     line)
//   - requirements.md Req 8.2 (eventType / organization / project / ... in
//     startup log)

import {
  BatchGetBuildsCommand,
  type CodeBuildClient,
  CodeBuildClient as CodeBuildClientCtor,
} from '@aws-sdk/client-codebuild';
import { PublishCommand, type SNSClient, SNSClient as SNSClientCtor } from '@aws-sdk/client-sns';
import type { EventBridgeEvent } from 'aws-lambda';
import { derivePublisherSource, enrichBuildEnvVars } from './enrich.js';

/** EventBridge `detail` shape for `CodeBuild Build State Change` events. */
interface CodeBuildStateChangeDetail {
  'build-id': string;
  'project-name': string;
  'build-status': string;
}

/** Convenience alias for the full EventBridge envelope this Lambda receives. */
export type CodeBuildEventBridgeEvent = EventBridgeEvent<
  'CodeBuild Build State Change',
  CodeBuildStateChangeDetail
>;

/** Dependencies injected into `handle()` to keep it deterministic under test. */
export interface HandlerDeps {
  readonly codebuildClient: CodeBuildClient;
  readonly snsClient: SNSClient;
  readonly failureTopicArn: string;
  /** Deployment environment label (`dev` / `staging` / `prod`). */
  readonly env?: string;
}

/** SNS Failure Topic payload contract (Phase 1). */
interface FailureTopicPayload {
  readonly source: string;
  readonly env: string;
  readonly correlationId: string;
  readonly eventType: string;
  readonly organization: string;
  readonly project: string;
  readonly repositoryId: string;
  readonly pullRequestId: string;
  readonly sourceCommit: string;
  readonly projectName: string;
  readonly buildId: string;
  readonly buildStatus: string;
  readonly buildArn: string;
  readonly currentPhase: string;
  readonly startTime: string | undefined;
  readonly endTime: string | undefined;
  readonly cloudWatchLogsUrl: string;
}

/**
 * Emit a single JSON line on stderr / stdout with a leading `correlationId`
 * field so CloudWatch Logs Insights queries can pivot per Req 8.1.
 */
function logJson(
  level: 'info' | 'warn' | 'error',
  msg: string,
  fields: Record<string, unknown>,
): void {
  const line = JSON.stringify({ level, msg, ...fields });
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

/**
 * Pure handler entry point used by the Lambda runtime wrapper below and by
 * unit tests via dependency injection.
 *
 * Contract:
 *   - Always calls `BatchGetBuildsCommand` with the EventBridge `build-id`.
 *   - On success with a non-empty `builds` array → enrich + publish (`source`
 *     unmodified from `derivePublisherSource`).
 *   - On success with an empty/missing build, OR on a `BatchGetBuilds` error
 *     → enrich-with-empty + publish under `source: '<derived> (enrichment-fallback)'`
 *     and `correlationId: 'unknown'` (best-effort, never fatal).
 *   - On `SNS Publish` error → re-throws so EventBridge retries.
 */
export async function handle(event: CodeBuildEventBridgeEvent, deps: HandlerDeps): Promise<void> {
  const buildId = event.detail['build-id'];
  const projectName = event.detail['project-name'];
  const buildStatus = event.detail['build-status'];

  // Req 8.2: startup log with the EventBridge envelope fields (correlationId
  // is `'unknown'` here because we have not yet read build env vars).
  logJson('info', 'codebuild-failure-notifier:start', {
    correlationId: 'unknown',
    buildId,
    projectName,
    buildStatus,
  });

  // 1. Best-effort BatchGetBuilds. We initialise to "fallback" shape and
  //    overwrite only when the SDK call succeeds with a build present.
  let envVars: ReadonlyArray<{ name: string; value: string; type?: string }> = [];
  let buildArn = '';
  let currentPhase = '';
  let startTime: string | undefined;
  let endTime: string | undefined;
  let cloudWatchLogsUrl = '';
  let batchGetSucceeded = false;

  try {
    const batchResp = await deps.codebuildClient.send(
      new BatchGetBuildsCommand({ ids: [buildId] }),
    );
    const build = batchResp.builds?.[0];
    if (build) {
      batchGetSucceeded = true;
      envVars = (build.environment?.environmentVariables ?? []).map((ev) => ({
        name: ev.name ?? '',
        value: ev.value ?? '',
        ...(ev.type === undefined ? {} : { type: String(ev.type) }),
      }));
      buildArn = build.arn ?? '';
      currentPhase = build.currentPhase ?? '';
      startTime = build.startTime?.toISOString();
      endTime = build.endTime?.toISOString();

      const deepLink = build.logs?.deepLink;
      const logGroupName = build.logs?.groupName;
      const logStreamName = build.logs?.streamName;
      if (deepLink && deepLink.length > 0) {
        cloudWatchLogsUrl = deepLink;
      } else if (logGroupName && logStreamName) {
        cloudWatchLogsUrl = `https://console.aws.amazon.com/cloudwatch/home#logEventViewer:group=${encodeURIComponent(
          logGroupName,
        )};stream=${encodeURIComponent(logStreamName)}`;
      }
    } else {
      logJson('warn', 'codebuild-failure-notifier:build-not-found', {
        correlationId: 'unknown',
        buildId,
        projectName,
      });
    }
  } catch (err) {
    logJson('error', 'codebuild-failure-notifier:batch-get-builds-failed', {
      correlationId: 'unknown',
      buildId,
      projectName,
      error: err instanceof Error ? err.message : String(err),
    });
    // best-effort: fall through to fallback publish.
  }

  // 2. Enrich. Works on empty env vars too (returns all-`'unknown'` +
  //    `enrichmentMode: 'fallback'`).
  const enriched = enrichBuildEnvVars(envVars, projectName);

  // 3. Derive logical publisher source.
  const baseSource = derivePublisherSource(projectName);
  const useFallbackLabel = !batchGetSucceeded || enriched.enrichmentMode === 'fallback';
  const source = useFallbackLabel ? `${baseSource} (enrichment-fallback)` : baseSource;

  // 4. Build SNS payload (Phase 1 contract).
  const payload: FailureTopicPayload = {
    source,
    env: deps.env ?? process.env.ENVIRONMENT ?? 'unknown',
    correlationId: enriched.correlationId,
    eventType: enriched.eventType,
    organization: enriched.organization,
    project: enriched.project,
    repositoryId: enriched.repositoryId,
    pullRequestId: enriched.pullRequestId,
    sourceCommit: enriched.sourceCommit,
    projectName,
    buildId,
    buildStatus,
    buildArn,
    currentPhase,
    startTime,
    endTime,
    cloudWatchLogsUrl,
  };

  // 5. SNS Publish — failure throws so EventBridge retries the rule target.
  await deps.snsClient.send(
    new PublishCommand({
      TopicArn: deps.failureTopicArn,
      Message: JSON.stringify(payload),
      Subject: `CodeBuild ${buildStatus}: ${projectName}`,
    }),
  );

  logJson('info', 'codebuild-failure-notifier:published', {
    correlationId: enriched.correlationId,
    buildId,
    projectName,
    buildStatus,
    source,
    enrichmentMode: enriched.enrichmentMode,
  });
}

/**
 * Top-level Lambda entry point. Constructs the default SDK clients, reads
 * `FAILURE_TOPIC_ARN` from the environment, and delegates to `handle()`.
 */
export const handler = async (event: CodeBuildEventBridgeEvent): Promise<void> => {
  const failureTopicArn = process.env.FAILURE_TOPIC_ARN;
  if (!failureTopicArn) {
    throw new Error('FAILURE_TOPIC_ARN env var is required');
  }

  const codebuildClient = new CodeBuildClientCtor({});
  const snsClient = new SNSClientCtor({});

  await handle(event, {
    codebuildClient,
    snsClient,
    failureTopicArn,
    ...(process.env.ENVIRONMENT === undefined ? {} : { env: process.env.ENVIRONMENT }),
  });
};
