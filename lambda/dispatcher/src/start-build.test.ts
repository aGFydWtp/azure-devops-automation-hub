// Unit tests for `start-build.ts` — CodeBuild StartBuild wrapper.
//
// Requirements covered: 3.1, 3.2, 3.3, 3.4, 4.2, 4.4, 6.1, 6.2, 9.4
// Boundary: lambda/dispatcher/start-build (task 3.4)
//
// Spec anchors:
// - design.md "start-build.ts" lines 788-826: Service Interface +
//   Implementation Notes. `StartBuildParams` は `projectName` /
//   `environmentVariablesOverride` / `idempotencyToken` の 3 フィールドのみ
//   を持つ独自最小型。`StartBuildCommandInput` には `buildspecOverride` /
//   `sourceVersion` / `artifactsOverride` 等を **絶対に** セットしない
//   (Invariants line 819)。`idempotencyToken` は必須プロパティ
//   (型レベル防止 / line 823)。
// - design.md "Async Compute — Dispatcher" lines 740-787: Dispatcher は
//   `idempotencyToken=correlationId` で StartBuild を発火し、Lambda crash
//   後の API レベル exactly-once を CodeBuild API 5 分窓で得る。
// - requirements.md 3.1 / 3.2 / 3.3 / 3.4: buildspec の IaC 固定化、
//   `buildspecOverride` 不使用、payload / SSM 任意 / 任意入力を buildspec
//   入力源に採用しない、上書きは `projectName` + `environmentVariablesOverride`
//   に限定。
// - requirements.md 4.2 / 4.4: dedup を後続のキュー投入およびジョブ起動の
//   前に行い、StartBuild の重複発火を抑止する(`idempotencyToken=correlationId`
//   は API 側 exactly-once 層)。
// - requirements.md 6.1 / 6.2: ルーティング解決結果が指すジョブランナーを
//   起動、規定の環境変数を渡す。
// - requirements.md 9.4: 同一 dedup キーへの大量重複到来を、後続のジョブ
//   起動を 1 回に抑えて吸収する。

import {
  CodeBuildClient,
  StartBuildCommand,
  type StartBuildCommandInput,
} from '@aws-sdk/client-codebuild';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';

import { createBuildStarter } from './start-build.js';

const codeBuildMock = mockClient(CodeBuildClient);

const PROJECT_NAME = 'pr-review-project-dev';
// `correlationId` の決定論的形(`subscriptionId:notificationId`)— Router で
// 算出され、Dispatcher は同値を `idempotencyToken` として CodeBuild に渡す。
const CORRELATION_ID = 'sub-abc:notif-123';
const BUILD_ID = 'pr-review-project-dev:build-uuid-1';

const ENV_VARS = [
  { name: 'EVENT_TYPE', value: 'git.pullrequest.updated', type: 'PLAINTEXT' as const },
  { name: 'CORRELATION_ID', value: CORRELATION_ID, type: 'PLAINTEXT' as const },
];

beforeEach(() => {
  codeBuildMock.reset();
});

// Helper: construct a BuildStarter wired to the mocked CodeBuildClient. Tests
// inject the mocked client via the DI port so we don't depend on the
// module-default lazy client construction order.
function makeStarter() {
  return createBuildStarter({
    client: codeBuildMock as unknown as CodeBuildClient,
  });
}

describe('createBuildStarter — happy path (Req 6.1, 6.2)', () => {
  it('resolves to { buildId } when CodeBuild returns build.id', async () => {
    codeBuildMock.on(StartBuildCommand).resolves({ build: { id: BUILD_ID } });

    const starter = makeStarter();
    const result = await starter.start({
      projectName: PROJECT_NAME,
      environmentVariablesOverride: ENV_VARS,
      idempotencyToken: CORRELATION_ID,
    });

    expect(result).toEqual({ buildId: BUILD_ID });
  });
});

describe('createBuildStarter — StartBuildCommandInput shape (Req 3.1-3.4, design line 819)', () => {
  // The structural test that proves the IaC-fixated buildspec contract:
  // forbidden override fields MUST NOT appear in the SDK input. This is the
  // observable counterpart to the type-level guard in
  // `start-build.types-test.ts`.
  it('passes ONLY projectName + environmentVariablesOverride + idempotencyToken to StartBuildCommandInput', async () => {
    codeBuildMock.on(StartBuildCommand).resolves({ build: { id: BUILD_ID } });

    const starter = makeStarter();
    await starter.start({
      projectName: PROJECT_NAME,
      environmentVariablesOverride: ENV_VARS,
      idempotencyToken: CORRELATION_ID,
    });

    const calls = codeBuildMock.commandCalls(StartBuildCommand);
    expect(calls).toHaveLength(1);
    const input = calls[0]?.args[0]?.input as StartBuildCommandInput;

    // Snapshot the actual SDK input. The snapshot file becomes a checked-in
    // structural contract: any future drift that introduces a forbidden field
    // (e.g. `buildspecOverride`) shows up as a snapshot diff in code review.
    expect(input).toMatchInlineSnapshot(`
      {
        "environmentVariablesOverride": [
          {
            "name": "EVENT_TYPE",
            "type": "PLAINTEXT",
            "value": "git.pullrequest.updated",
          },
          {
            "name": "CORRELATION_ID",
            "type": "PLAINTEXT",
            "value": "sub-abc:notif-123",
          },
        ],
        "idempotencyToken": "sub-abc:notif-123",
        "projectName": "pr-review-project-dev",
      }
    `);

    // Belt-and-braces: explicit `not.toHaveProperty` checks for every
    // forbidden override field. The snapshot above pins the *positive* shape
    // (only 3 keys); these assertions pin the *negative* shape (the 7 most
    // dangerous override keys are absent), surfacing the contract loudly in
    // the test output even when the snapshot diff is harder to read.
    expect(input).not.toHaveProperty('buildspecOverride');
    expect(input).not.toHaveProperty('sourceVersion');
    expect(input).not.toHaveProperty('artifactsOverride');
    expect(input).not.toHaveProperty('secondarySourcesVersionOverride');
    expect(input).not.toHaveProperty('imageOverride');
    expect(input).not.toHaveProperty('computeTypeOverride');
    expect(input).not.toHaveProperty('environmentTypeOverride');
  });

  it('sets idempotencyToken === correlationId verbatim (Req 4.2/4.4/9.4 — three-layer suppression API layer)', async () => {
    codeBuildMock.on(StartBuildCommand).resolves({ build: { id: BUILD_ID } });

    const starter = makeStarter();
    await starter.start({
      projectName: PROJECT_NAME,
      environmentVariablesOverride: ENV_VARS,
      idempotencyToken: CORRELATION_ID,
    });

    const calls = codeBuildMock.commandCalls(StartBuildCommand);
    const input = calls[0]?.args[0]?.input as StartBuildCommandInput;
    expect(input.idempotencyToken).toBe(CORRELATION_ID);
  });

  it('passes environmentVariablesOverride elements verbatim (Req 6.2)', async () => {
    codeBuildMock.on(StartBuildCommand).resolves({ build: { id: BUILD_ID } });

    const starter = makeStarter();
    const single = [{ name: 'X', value: 'Y', type: 'PLAINTEXT' as const }];
    await starter.start({
      projectName: PROJECT_NAME,
      environmentVariablesOverride: single,
      idempotencyToken: CORRELATION_ID,
    });

    const calls = codeBuildMock.commandCalls(StartBuildCommand);
    const input = calls[0]?.args[0]?.input as StartBuildCommandInput;
    expect(input.environmentVariablesOverride).toEqual([
      { name: 'X', value: 'Y', type: 'PLAINTEXT' },
    ]);
  });

  it('defensively copies environmentVariablesOverride so caller-side mutation cannot reach the SDK input', async () => {
    codeBuildMock.on(StartBuildCommand).resolves({ build: { id: BUILD_ID } });

    const starter = makeStarter();
    const mutable = [{ name: 'X', value: 'Y', type: 'PLAINTEXT' as const }];
    await starter.start({
      projectName: PROJECT_NAME,
      environmentVariablesOverride: mutable,
      idempotencyToken: CORRELATION_ID,
    });

    // Mutate the original after the call — the SDK input must be unaffected.
    // This proves the wrapper takes a defensive copy (via `[...arr]`) per the
    // implementation guidance in the task brief.
    mutable.push({ name: 'INJECTED', value: 'EVIL', type: 'PLAINTEXT' as const });

    const calls = codeBuildMock.commandCalls(StartBuildCommand);
    const input = calls[0]?.args[0]?.input as StartBuildCommandInput;
    expect(input.environmentVariablesOverride).toEqual([
      { name: 'X', value: 'Y', type: 'PLAINTEXT' },
    ]);
  });
});

describe('createBuildStarter — error paths (design line 818, throttle path lives in task 3.5)', () => {
  it('throws when CodeBuild returns no build.id (malformed SDK response)', async () => {
    codeBuildMock.on(StartBuildCommand).resolves({});

    const starter = makeStarter();
    await expect(
      starter.start({
        projectName: PROJECT_NAME,
        environmentVariablesOverride: ENV_VARS,
        idempotencyToken: CORRELATION_ID,
      }),
    ).rejects.toThrow(/build\.id/i);
  });

  it('throws when CodeBuild returns build without an id field', async () => {
    codeBuildMock.on(StartBuildCommand).resolves({ build: {} });

    const starter = makeStarter();
    await expect(
      starter.start({
        projectName: PROJECT_NAME,
        environmentVariablesOverride: ENV_VARS,
        idempotencyToken: CORRELATION_ID,
      }),
    ).rejects.toThrow(/build\.id/i);
  });

  it('propagates SDK errors verbatim (the throttle allowlist path is task 3.5 territory)', async () => {
    // Simulate ThrottlingException — task 3.5 will catch this in the handler
    // and re-enqueue with DelaySeconds. This module's contract is to NOT
    // swallow it; it must bubble out so the upstream classifier sees the
    // original error.
    const throttle = Object.assign(new Error('Rate exceeded'), {
      name: 'ThrottlingException',
    });
    codeBuildMock.on(StartBuildCommand).rejects(throttle);

    const starter = makeStarter();
    await expect(
      starter.start({
        projectName: PROJECT_NAME,
        environmentVariablesOverride: ENV_VARS,
        idempotencyToken: CORRELATION_ID,
      }),
    ).rejects.toThrow('Rate exceeded');
  });

  it('propagates auth / parameter-mismatch errors verbatim (terminal classification, design line 1229)', async () => {
    const paramMismatch = Object.assign(
      new Error('A different parameter was used to start this build'),
      { name: 'InvalidInputException' },
    );
    codeBuildMock.on(StartBuildCommand).rejects(paramMismatch);

    const starter = makeStarter();
    await expect(
      starter.start({
        projectName: PROJECT_NAME,
        environmentVariablesOverride: ENV_VARS,
        idempotencyToken: CORRELATION_ID,
      }),
    ).rejects.toThrow('A different parameter was used to start this build');
  });
});
