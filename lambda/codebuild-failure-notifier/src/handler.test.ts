// Unit tests for the codebuild-failure-notifier Lambda handler.
//
// Covers requirements 7.2, 8.1, 8.2 — verifies the basaba hand-off Lambda
// translates a `CodeBuild Build State Change` EventBridge envelope into a
// well-formed SNS Failure Topic publish, with best-effort enrichment via
// `BatchGetBuilds` and lossy fallback when correlation context is unavailable.
//
// Scenarios:
//   (a) EventBridge event received → `BatchGetBuildsCommand` is called with
//       the build-id from the EventBridge envelope.
//   (b) Full env vars present → SNS Publish with `source: 'pr-review-worker'`
//       and `correlationId: 'test-001'`.
//   (c) `BatchGetBuilds` returns empty array (or no matching build) → SNS
//       Publish with `source: 'pr-review-worker (enrichment-fallback)'` and
//       `correlationId: 'unknown'`.
//   (d) SNS Publish failure → Lambda throws so EventBridge retries.
//
// Boundary: lambda/codebuild-failure-notifier/src/handler.test.ts (new).

import { BatchGetBuildsCommand, CodeBuildClient } from '@aws-sdk/client-codebuild';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type CodeBuildEventBridgeEvent, handle } from './handler.js';

const codebuildMock = mockClient(CodeBuildClient);
const snsMock = mockClient(SNSClient);

const FAILURE_TOPIC_ARN = 'arn:aws:sns:us-east-1:123456789012:event-router-failure-topic-dev';

const BUILD_ID = 'arn:aws:codebuild:us-east-1:123456789012:build/pr-review-runner-dev:abc';
const PROJECT_NAME = 'pr-review-runner-dev';

function buildEvent(
  overrides: Partial<{
    buildId: string;
    projectName: string;
    buildStatus: string;
  }> = {},
): CodeBuildEventBridgeEvent {
  return {
    version: '0',
    id: 'evt-test',
    'detail-type': 'CodeBuild Build State Change',
    source: 'aws.codebuild',
    account: '123456789012',
    time: '2026-05-13T00:00:00Z',
    region: 'us-east-1',
    resources: [],
    detail: {
      'build-id': overrides.buildId ?? BUILD_ID,
      'project-name': overrides.projectName ?? PROJECT_NAME,
      'build-status': overrides.buildStatus ?? 'FAILED',
    },
  };
}

function fullEnvVars() {
  return [
    { name: 'CORRELATION_ID', value: 'test-001', type: 'PLAINTEXT' },
    { name: 'EVENT_TYPE', value: 'git.pullrequest.created', type: 'PLAINTEXT' },
    { name: 'AZURE_ORG', value: 'testorg', type: 'PLAINTEXT' },
    { name: 'AZURE_PROJECT', value: 'testproj', type: 'PLAINTEXT' },
    { name: 'REPOSITORY_ID', value: 'repo-001', type: 'PLAINTEXT' },
    { name: 'PR_ID', value: '42', type: 'PLAINTEXT' },
    { name: 'SOURCE_COMMIT', value: 'abc123', type: 'PLAINTEXT' },
  ];
}

function buildResponse() {
  return {
    builds: [
      {
        id: BUILD_ID,
        arn: BUILD_ID,
        projectName: PROJECT_NAME,
        buildStatus: 'FAILED',
        currentPhase: 'BUILD',
        startTime: new Date('2026-05-13T00:00:00Z'),
        endTime: new Date('2026-05-13T00:05:00Z'),
        logs: {
          deepLink: 'https://console.aws.amazon.com/cloudwatch/home#example',
          groupName: '/aws/codebuild/pr-review-runner-dev',
          streamName: 'abc',
        },
        environment: {
          environmentVariables: fullEnvVars(),
        },
      },
    ],
  };
}

describe('codebuild-failure-notifier handler', () => {
  beforeEach(() => {
    codebuildMock.reset();
    snsMock.reset();
    // Silence the structured JSON log lines so the test output stays readable.
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('(a) calls BatchGetBuildsCommand with the EventBridge build-id', async () => {
    codebuildMock.on(BatchGetBuildsCommand).resolves(buildResponse());
    snsMock.on(PublishCommand).resolves({ MessageId: 'm-1' });

    await handle(buildEvent(), {
      codebuildClient: codebuildMock as unknown as CodeBuildClient,
      snsClient: snsMock as unknown as SNSClient,
      failureTopicArn: FAILURE_TOPIC_ARN,
      env: 'dev',
    });

    const calls = codebuildMock.commandCalls(BatchGetBuildsCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args[0].input).toEqual({ ids: [BUILD_ID] });
  });

  it('(b) publishes SNS with source "pr-review-worker" + correlationId "test-001" when env vars are full', async () => {
    codebuildMock.on(BatchGetBuildsCommand).resolves(buildResponse());
    snsMock.on(PublishCommand).resolves({ MessageId: 'm-1' });

    await handle(buildEvent(), {
      codebuildClient: codebuildMock as unknown as CodeBuildClient,
      snsClient: snsMock as unknown as SNSClient,
      failureTopicArn: FAILURE_TOPIC_ARN,
      env: 'dev',
    });

    const publishCalls = snsMock.commandCalls(PublishCommand);
    expect(publishCalls).toHaveLength(1);
    const input = publishCalls[0]?.args[0].input;
    expect(input?.TopicArn).toBe(FAILURE_TOPIC_ARN);
    expect(input?.Subject).toBe('CodeBuild FAILED: pr-review-runner-dev');

    const payload = JSON.parse(input?.Message ?? '{}');
    expect(payload).toMatchObject({
      source: 'pr-review-worker',
      env: 'dev',
      correlationId: 'test-001',
      eventType: 'git.pullrequest.created',
      organization: 'testorg',
      project: 'testproj',
      repositoryId: 'repo-001',
      pullRequestId: '42',
      sourceCommit: 'abc123',
      projectName: 'pr-review-runner-dev',
      buildId: BUILD_ID,
      buildStatus: 'FAILED',
      buildArn: BUILD_ID,
      currentPhase: 'BUILD',
      startTime: '2026-05-13T00:00:00.000Z',
      endTime: '2026-05-13T00:05:00.000Z',
      cloudWatchLogsUrl: 'https://console.aws.amazon.com/cloudwatch/home#example',
    });
  });

  it('(b2) composes cloudWatchLogsUrl from group/stream when deepLink is absent', async () => {
    codebuildMock.on(BatchGetBuildsCommand).resolves({
      builds: [
        {
          id: BUILD_ID,
          arn: BUILD_ID,
          projectName: PROJECT_NAME,
          buildStatus: 'FAILED',
          currentPhase: 'BUILD',
          logs: {
            // no deepLink
            groupName: '/aws/codebuild/pr-review-runner-dev',
            streamName: 'stream/abc',
          },
          environment: { environmentVariables: fullEnvVars() },
        },
      ],
    });
    snsMock.on(PublishCommand).resolves({ MessageId: 'm-1' });

    await handle(buildEvent(), {
      codebuildClient: codebuildMock as unknown as CodeBuildClient,
      snsClient: snsMock as unknown as SNSClient,
      failureTopicArn: FAILURE_TOPIC_ARN,
      env: 'dev',
    });

    const publishCalls = snsMock.commandCalls(PublishCommand);
    const payload = JSON.parse(publishCalls[0]?.args[0].input.Message ?? '{}');
    expect(payload.cloudWatchLogsUrl).toContain(
      encodeURIComponent('/aws/codebuild/pr-review-runner-dev'),
    );
    expect(payload.cloudWatchLogsUrl).toContain(encodeURIComponent('stream/abc'));
  });

  it('(c) publishes with "(enrichment-fallback)" suffix + correlationId "unknown" when BatchGetBuilds returns empty array', async () => {
    codebuildMock.on(BatchGetBuildsCommand).resolves({ builds: [] });
    snsMock.on(PublishCommand).resolves({ MessageId: 'm-1' });

    await handle(buildEvent(), {
      codebuildClient: codebuildMock as unknown as CodeBuildClient,
      snsClient: snsMock as unknown as SNSClient,
      failureTopicArn: FAILURE_TOPIC_ARN,
      env: 'dev',
    });

    const publishCalls = snsMock.commandCalls(PublishCommand);
    expect(publishCalls).toHaveLength(1);
    const payload = JSON.parse(publishCalls[0]?.args[0].input.Message ?? '{}');
    expect(payload.source).toBe('pr-review-worker (enrichment-fallback)');
    expect(payload.correlationId).toBe('unknown');
    expect(payload.eventType).toBe('unknown');
    expect(payload.organization).toBe('unknown');
    expect(payload.project).toBe('unknown');
    expect(payload.repositoryId).toBe('unknown');
    expect(payload.pullRequestId).toBe('unknown');
    expect(payload.sourceCommit).toBe('unknown');
    expect(payload.buildId).toBe(BUILD_ID);
    expect(payload.projectName).toBe(PROJECT_NAME);
    expect(payload.buildStatus).toBe('FAILED');
  });

  it('(c2) treats BatchGetBuilds API failure as enrichment-fallback (best-effort, never fatal)', async () => {
    codebuildMock.on(BatchGetBuildsCommand).rejects(new Error('AccessDeniedException'));
    snsMock.on(PublishCommand).resolves({ MessageId: 'm-1' });

    await handle(buildEvent(), {
      codebuildClient: codebuildMock as unknown as CodeBuildClient,
      snsClient: snsMock as unknown as SNSClient,
      failureTopicArn: FAILURE_TOPIC_ARN,
      env: 'dev',
    });

    const publishCalls = snsMock.commandCalls(PublishCommand);
    expect(publishCalls).toHaveLength(1);
    const payload = JSON.parse(publishCalls[0]?.args[0].input.Message ?? '{}');
    expect(payload.source).toBe('pr-review-worker (enrichment-fallback)');
    expect(payload.correlationId).toBe('unknown');
  });

  it('(d) throws when SNS Publish fails so EventBridge retries', async () => {
    codebuildMock.on(BatchGetBuildsCommand).resolves(buildResponse());
    snsMock.on(PublishCommand).rejects(new Error('InternalServiceError'));

    await expect(
      handle(buildEvent(), {
        codebuildClient: codebuildMock as unknown as CodeBuildClient,
        snsClient: snsMock as unknown as SNSClient,
        failureTopicArn: FAILURE_TOPIC_ARN,
        env: 'dev',
      }),
    ).rejects.toThrow('InternalServiceError');
  });
});
