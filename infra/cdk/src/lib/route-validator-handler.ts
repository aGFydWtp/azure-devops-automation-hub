/**
 * Route Validator Custom Resource Lambda 実装。
 *
 * deploy 時に CloudFormation Custom Resource Provider 経由で呼び出され、
 * Route Registry の各 entry の CodeBuild Project が target account に実在
 * するかを `BatchGetProjects` で検証する。
 *
 * ## SoT
 * - design.md L220(`route-validator.ts` = Custom Resource 定義のみ。実検証は
 *   Lambda-backed Custom Resource が `codebuild:DescribeProjects` を呼ぶ)
 * - design.md L297-340(Happy/Error Path: deploy-time 検証は CFN レベル)
 * - design.md L649(コンポーネント: `route-validator-handler.ts` の責務)
 * - design.md L1126-1130(Source-of-truth 同期保証 / `cdk synth` は AWS API
 *   非依存 pure)
 * - design.md L1280(deploy-time validator Custom Resource ハンドラ単体テスト
 *   ケース: 不存在 → reject、AccessDenied → reject、`onDelete` no-op resolve)
 * - requirements.md Req 2.4(routing config 不変)
 * - requirements.md Req 11.1(新規 worker 追加で既存ルートに影響なし)
 *
 * ## SDK note: `BatchGetProjects` vs spec text "DescribeProjects"
 *
 * design.md は "`codebuild:DescribeProjects`" と表記するが、AWS SDK v3
 * (`@aws-sdk/client-codebuild`)には `DescribeProjectsCommand` は存在しない。
 * AWS CodeBuild API の "describe many projects" 相当は `BatchGetProjects`
 * (https://docs.aws.amazon.com/codebuild/latest/APIReference/API_BatchGetProjects.html)
 * であり、本ハンドラはこちらを使用する。要求仕様(deploy 時に projectName 配列の
 * 実在を確認する)を満たす点で同等。IAM Action も `codebuild:BatchGetProjects`
 * 相当となる(`route-validator.ts` の Policy で付与)。
 *
 * ## 振る舞い契約
 *
 * - `Create` / `Update`: projectNames の全要素が存在しなければ throw
 *   (CFN は ResourceHandlerError として認識し、stack を rollback)
 *   - 不存在 Project があれば、メッセージに欠落名を全て列挙する
 *     (deploy operator が 1 サイクルで全件直せるようにするため)
 *   - メッセージは `route-registry.ts` を指す(運用導線を埋める)
 *   - `AccessDeniedException` は SDK 例外をそのまま伝播
 * - `Delete`: SDK を呼ばずに resolve(検証用 resource は副作用を持たないため)
 * - 空 `projectNames`: SDK を呼ばずに resolve(Phase 1 では起きない想定だが
 *   将来 worker 0 個運用の防御)
 *
 * ## 実装メモ
 *
 * - `BatchGetProjects` は 1 回 100 件まで accept(AWS API quota)。Phase 1 は
 *   1 件しかないが、将来 worker が 100 を超えた場合に備えて 100 件単位の
 *   chunking を入れている(YAGNI ではなく契約: AWS API 制約に従うため)。
 * - `client` は DI ポイント。テストでは `aws-sdk-client-mock` でラップ。
 *   本番では default の `new CodeBuildClient({})`(IAM role からの credential
 *   resolution で region は Lambda env から自動)。
 */

import { BatchGetProjectsCommand, CodeBuildClient } from '@aws-sdk/client-codebuild';

/**
 * CloudFormation が Custom Resource Provider に渡すイベント型(必要部分のみ)。
 *
 * 完全な型は `aws-cdk-lib/custom-resources` の `OnEventRequest` に近いが、
 * 本ハンドラは Provider framework Lambda の中継を経由した後の値しか扱わない
 * ため、利用するフィールドのみを最小型として定義する(本 Lambda の I/O 契約
 * を明示するため)。
 */
export interface CustomResourceEvent {
  readonly RequestType: 'Create' | 'Update' | 'Delete';
  readonly ResourceProperties: {
    readonly env: string;
    readonly projectNames: ReadonlyArray<string>;
    readonly registryHash: string;
  };
  readonly PhysicalResourceId?: string;
}

/**
 * Custom Resource Provider に返す結果(必要部分のみ)。
 */
export interface CustomResourceResult {
  readonly PhysicalResourceId: string;
  readonly Data?: Record<string, unknown>;
}

/**
 * 依存注入ポート(テスト用)。
 */
export interface HandlerDeps {
  readonly client?: CodeBuildClient;
}

/** `BatchGetProjects` の 1 リクエスト最大 names 数(AWS API quota)。 */
const BATCH_GET_PROJECTS_MAX_NAMES = 100;

/**
 * Custom Resource ハンドラ本体。
 *
 * @param event   CFN から渡された Custom Resource event
 * @param deps    DI ポート(テストで mocked client を注入する)
 * @returns       `PhysicalResourceId` を含む結果(再 Create 時にこの ID を
 *                既存 resource として再利用する)
 * @throws        Project 不存在 / AccessDenied / その他 SDK 例外
 */
export async function handler(
  event: CustomResourceEvent,
  deps: HandlerDeps = {},
): Promise<CustomResourceResult> {
  const physicalId = event.PhysicalResourceId ?? `route-validator-${event.ResourceProperties.env}`;

  // Delete: 検証用 resource は副作用を持たないため、no-op で resolve する
  // (design.md L1280 の振る舞い契約)。
  if (event.RequestType === 'Delete') {
    return { PhysicalResourceId: physicalId };
  }

  // Create / Update: Route Registry の全 projectName を検証。
  const projectNames = event.ResourceProperties.projectNames;
  if (projectNames.length === 0) {
    return { PhysicalResourceId: physicalId };
  }

  const client = deps.client ?? new CodeBuildClient({});

  // BatchGetProjects は 1 リクエスト 100 件まで(AWS API quota)。Phase 1 は
  // 1 件だが、将来の worker 数増加に対する構造的安全網として chunking する。
  for (let i = 0; i < projectNames.length; i += BATCH_GET_PROJECTS_MAX_NAMES) {
    const chunk = projectNames.slice(i, i + BATCH_GET_PROJECTS_MAX_NAMES);
    // AccessDeniedException など SDK 例外は throw で伝播し、CFN は
    // ResourceHandlerError として stack rollback を実行する。
    const response = await client.send(new BatchGetProjectsCommand({ names: [...chunk] }));
    const found = new Set<string>(
      (response.projects ?? [])
        .map((p) => p.name)
        .filter((n): n is string => typeof n === 'string'),
    );
    const missing = chunk.filter((n) => !found.has(n));
    if (missing.length > 0) {
      throw new Error(
        `Route Registry validation failed: CodeBuild project(s) not found in target account: ` +
          `${missing.join(', ')}. ` +
          'Either deploy the worker spec for the missing project(s) first, ' +
          'or remove them from infra/cdk/src/lib/route-registry.ts (the SoT). ' +
          '(design.md L1126-1130 / requirements.md Req 2.4, 11.1)',
      );
    }
  }

  return { PhysicalResourceId: physicalId };
}
