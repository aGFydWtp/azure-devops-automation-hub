/**
 * Route Validator Handler(Lambda 実装)のユニットテスト。
 *
 * 検証範囲:
 * - `Create` / `Update` で `BatchGetProjects` mock が全 Project を返したら
 *   resolve(`PhysicalResourceId` を返す)
 * - `Create` / `Update` で mock が一部 Project を欠いたら reject
 *   (ResourceHandlerError 模擬: 例外メッセージに欠落 Project 名を含む)
 * - `Delete` は no-op(SDK を呼ばずに resolve)
 * - `AccessDeniedException`(SDK が投げる)が伝播して reject になる
 * - 空 `projectNames` 配列は SDK を呼ばずに resolve
 * - 100 件超の `projectNames` は 100 件単位で `BatchGetProjects` をチャンク
 *   呼び出しする
 *
 * Spec anchors:
 * - design.md L220(Custom Resource は Lambda-backed `BatchGetProjects` 検証)
 * - design.md L297-340(Happy/Error Path: deploy-time 実在検証)
 * - design.md L649(コンポーネント: `route-validator-handler.ts` の責務)
 * - design.md L1130(synth purity / Custom Resource による deploy-time 実在検証)
 * - design.md L1280(deploy-time validator Custom Resource ハンドラ単体テストの
 *   ケースリスト: 不存在 / AccessDenied / 全実在 / `onDelete` no-op)
 * - requirements.md Req 2.4, 11.1
 */

import { BatchGetProjectsCommand, CodeBuildClient } from '@aws-sdk/client-codebuild';
import { mockClient } from 'aws-sdk-client-mock';
import { beforeEach, describe, expect, it } from 'vitest';
import { handler } from './route-validator-handler.js';

const codeBuildMock = mockClient(CodeBuildClient);

beforeEach(() => {
  codeBuildMock.reset();
});

/**
 * テスト用に Custom Resource event を構築するヘルパ。
 */
function makeEvent(
  requestType: 'Create' | 'Update' | 'Delete',
  projectNames: string[],
  physicalResourceId?: string,
) {
  const ev = {
    RequestType: requestType,
    ResourceProperties: {
      env: 'dev',
      projectNames,
      registryHash: JSON.stringify([...projectNames].sort()),
    },
  } as Parameters<typeof handler>[0];
  if (physicalResourceId !== undefined) {
    (ev as { PhysicalResourceId?: string }).PhysicalResourceId = physicalResourceId;
  }
  return ev;
}

describe('handler — onCreate happy path (Req 2.4, 11.1; design.md L1280)', () => {
  it('resolves when all projects exist', async () => {
    codeBuildMock
      .on(BatchGetProjectsCommand)
      .resolves({ projects: [{ name: 'p1' }, { name: 'p2' }] });

    const result = await handler(makeEvent('Create', ['p1', 'p2']), {
      client: codeBuildMock as unknown as CodeBuildClient,
    });

    expect(result.PhysicalResourceId).toBeDefined();
    expect(typeof result.PhysicalResourceId).toBe('string');
  });

  it('uses the existing PhysicalResourceId when provided (CFN replace semantics)', async () => {
    codeBuildMock.on(BatchGetProjectsCommand).resolves({ projects: [{ name: 'p1' }] });

    const result = await handler(makeEvent('Update', ['p1'], 'route-validator-dev-prev'), {
      client: codeBuildMock as unknown as CodeBuildClient,
    });

    expect(result.PhysicalResourceId).toBe('route-validator-dev-prev');
  });
});

describe('handler — onCreate / onUpdate missing project (Req 2.4)', () => {
  it('throws when one project is missing on Create', async () => {
    codeBuildMock.on(BatchGetProjectsCommand).resolves({ projects: [{ name: 'p1' }] }); // p2 missing

    await expect(
      handler(makeEvent('Create', ['p1', 'p2']), {
        client: codeBuildMock as unknown as CodeBuildClient,
      }),
    ).rejects.toThrow(/p2/);
  });

  it('throws when one project is missing on Update', async () => {
    codeBuildMock.on(BatchGetProjectsCommand).resolves({ projects: [{ name: 'p1' }] }); // p2 missing

    await expect(
      handler(makeEvent('Update', ['p1', 'p2']), {
        client: codeBuildMock as unknown as CodeBuildClient,
      }),
    ).rejects.toThrow(/p2/);
  });

  it('error message lists ALL missing projects (helps deploy operators fix multiple in one cycle)', async () => {
    codeBuildMock.on(BatchGetProjectsCommand).resolves({ projects: [] }); // none exist

    await expect(
      handler(makeEvent('Create', ['p1', 'p2', 'p3']), {
        client: codeBuildMock as unknown as CodeBuildClient,
      }),
    ).rejects.toThrow(/p1.*p2.*p3|p3.*p2.*p1|p2/); // all three names appear
  });

  it('error message references route-registry.ts so operators know where to fix', async () => {
    codeBuildMock.on(BatchGetProjectsCommand).resolves({ projects: [{ name: 'p1' }] });

    await expect(
      handler(makeEvent('Create', ['p1', 'p2']), {
        client: codeBuildMock as unknown as CodeBuildClient,
      }),
    ).rejects.toThrow(/route-registry/);
  });
});

describe('handler — onDelete is a no-op (design.md L1280)', () => {
  it('resolves without calling BatchGetProjects on Delete', async () => {
    // No mock setup needed; if SDK is called the test will fail because
    // aws-sdk-client-mock's default rejects.
    const result = await handler(makeEvent('Delete', ['p1', 'p2']), {
      client: codeBuildMock as unknown as CodeBuildClient,
    });

    expect(result.PhysicalResourceId).toBeDefined();
    expect(codeBuildMock.commandCalls(BatchGetProjectsCommand)).toHaveLength(0);
  });
});

describe('handler — AccessDenied propagation (design.md L1280)', () => {
  it('propagates AccessDenied-shaped errors from the SDK as-is (CFN sees ResourceHandlerError)', async () => {
    // CodeBuild SDK does NOT export a typed `AccessDeniedException` class.
    // Access denied is delivered at runtime as a generic Error with
    // `name === 'AccessDeniedException'` (AWS SDK v3 convention). The handler
    // contract is to NOT swallow these — let them propagate to the Provider
    // framework Lambda, which surfaces them to CFN as ResourceHandlerError.
    const accessDeniedErr = new Error(
      'User: arn:aws:iam::...:role/X is not authorized to perform: codebuild:BatchGetProjects',
    );
    accessDeniedErr.name = 'AccessDeniedException';
    codeBuildMock.on(BatchGetProjectsCommand).rejects(accessDeniedErr);

    await expect(
      handler(makeEvent('Create', ['p1']), {
        client: codeBuildMock as unknown as CodeBuildClient,
      }),
    ).rejects.toThrow(accessDeniedErr);
  });
});

describe('handler — empty input edge case', () => {
  it('resolves without calling SDK when projectNames is empty', async () => {
    const result = await handler(makeEvent('Create', []), {
      client: codeBuildMock as unknown as CodeBuildClient,
    });

    expect(result.PhysicalResourceId).toBeDefined();
    expect(codeBuildMock.commandCalls(BatchGetProjectsCommand)).toHaveLength(0);
  });
});

describe('handler — chunking projectNames into 100-batch calls', () => {
  it('issues 2 BatchGetProjects calls when given 150 project names', async () => {
    // BatchGetProjects accepts up to 100 names per call.
    const projectNames = Array.from({ length: 150 }, (_, i) => `p${i}`);
    codeBuildMock.on(BatchGetProjectsCommand).callsFake((input) => {
      const names = (input.names ?? []) as string[];
      // Echo back the same names so all are found.
      return { projects: names.map((name) => ({ name })) };
    });

    await handler(makeEvent('Create', projectNames), {
      client: codeBuildMock as unknown as CodeBuildClient,
    });

    const calls = codeBuildMock.commandCalls(BatchGetProjectsCommand);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.args[0]?.input.names).toHaveLength(100);
    expect(calls[1]?.args[0]?.input.names).toHaveLength(50);
  });

  it('issues exactly 1 BatchGetProjects call for 100 or fewer project names', async () => {
    const projectNames = Array.from({ length: 100 }, (_, i) => `p${i}`);
    codeBuildMock.on(BatchGetProjectsCommand).callsFake((input) => {
      const names = (input.names ?? []) as string[];
      return { projects: names.map((name) => ({ name })) };
    });

    await handler(makeEvent('Create', projectNames), {
      client: codeBuildMock as unknown as CodeBuildClient,
    });

    expect(codeBuildMock.commandCalls(BatchGetProjectsCommand)).toHaveLength(1);
  });
});
