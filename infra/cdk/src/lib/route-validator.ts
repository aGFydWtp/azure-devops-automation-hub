/**
 * Route Validator — CloudFormation Custom Resource construct。
 *
 * Route Registry の各 entry の CodeBuild Project が target account に
 * **deploy 時** に実在することを Lambda-backed Custom Resource Provider
 * 経由で検証する。`cdk synth` は AWS API を呼ばず pure に保つ
 * (再現可能 IaC / オフライン CI を維持)。
 *
 * ## SoT
 * - design.md L37(`logicalRouteId → 実 CodeBuild Project 名` の SoT は CDK
 *   Route Registry。**SSM/IAM/validator の 3 派生を同一配列から導出**)
 * - design.md L220(`route-validator.ts` = Custom Resource 定義のみ。実検証は
 *   Lambda-backed Custom Resource。**`AwsCustomResource` ではなく `Provider`
 *   経由**。CDK Aspect / synth-time throw は使用しない)
 * - design.md L297-340(Happy/Error Path: deploy-time 検証は CFN レベル)
 * - design.md L648(コンポーネント: `route-validator.ts` の責務)
 * - design.md L1126-1130(Source-of-truth 同期保証)
 * - requirements.md Req 2.4, 11.1
 *
 * ## 設計選択の根拠
 *
 * 1. `Provider` 経由の Lambda-backed Custom Resource を採用
 *    (`AwsCustomResource` ではない理由: registry 配列に対して任意の検証
 *    ロジック=「全件 BatchGetProjects → 不存在を集計」=を書く必要があり、
 *    `AwsCustomResource` の単一 SDK 呼び出しでは表現できない)。
 *
 * 2. `cdk synth` を pure に保つため、handler コードは `Code.fromInline` で
 *    最小 stub をインラインし、本物の handler 実装(`route-validator-handler.ts`)
 *    は **deploy 時に Lambda が ZIP 上に bundle されたものを読む**(後続タスク
 *    5.6 で `NodejsFunction` への置換、または `Code.fromAsset` への切替を
 *    予定)。本タスク 5.2 では:
 *    - `Code.fromInline` の stub は synth 時の依存を 0 にし、`cdk synth` の
 *      AWS API 非依存性を確実にする
 *    - 真の検証ロジックは sibling `route-validator-handler.ts` に書かれており、
 *      その単体テスト(`route-validator-handler.test.ts`)で
 *      `BatchGetProjects` mock の不存在 reject を Observable レベルで保証する
 *    - **deploy 時の handler 配線は Phase 5.5 / 5.6**(NodejsFunction による
 *      bundling を伴う wiring)で、`route-validator-handler.ts` を本 Lambda の
 *      Code に差し替える(本コミットでは bundling 設定を持ち込まない:
 *      synth purity を守るための保守的選択)。
 *
 * 3. `registryHash` を Custom Resource Properties に含めることで、
 *    `projectNames` 配列の変更時に CFN が onUpdate を再実行する。
 *    timestamp ベースだと毎 deploy で必ず実行され synth purity も
 *    崩れるため、deterministic hash を使う(順序非依存にするため sort 後に
 *    JSON 化)。
 *
 * ## 4. CDK Aspect / synth-time throw を使用しない理由
 *
 * design.md L220 が明示する通り、AWS API は **deploy 時** に呼ぶことが要件。
 * Aspect の `visit` フックや stack 定義時に AWS SDK を呼ぶと synth purity
 * (オフライン CI / 認証情報非依存)が壊れる。Custom Resource はこの境界を
 * 自然に守る唯一の標準 CFN 機構。
 */

import { CustomResource, Duration } from 'aws-cdk-lib';
import { Effect, PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { Architecture, Code, Function as LambdaFunction } from 'aws-cdk-lib/aws-lambda';
import { Provider } from 'aws-cdk-lib/custom-resources';
import { Construct } from 'constructs';
import { NODE_RUNTIME } from './shared/runtime.js';

/**
 * RouteValidator construct への入力。
 */
export interface RouteValidatorProps {
  /** 環境スラグ。Custom Resource Properties に渡され、handler のログに使われる。 */
  readonly env: string;
  /**
   * 検証対象の CodeBuild Project 名配列。
   * 通常は `route-registry.ts` の `getProjectNamesForEnv(env)` から派生する。
   */
  readonly projectNames: ReadonlyArray<string>;
}

/**
 * Lambda-backed Custom Resource を 1 セット組み立てる construct。
 *
 * 生成リソース:
 *   - Validator Lambda(検証ロジックを担う handler)
 *   - Provider framework Lambda(`aws-cdk-lib/custom-resources/Provider` が
 *     自動的に追加する relay Lambda)
 *   - Custom Resource(CFN リソース。projectNames / env / registryHash を
 *     Properties として持ち、deploy 時に Provider → Validator Lambda を起動する)
 *   - Validator Lambda role に `codebuild:BatchGetProjects` Allow ステートメント
 */
export class RouteValidator extends Construct {
  constructor(scope: Construct, id: string, props: RouteValidatorProps) {
    super(scope, id);

    // -----------------------------------------------------------------
    // 1. Validator Lambda
    //
    // 本タスク 5.2 では `Code.fromInline` の最小 stub を渡し、synth purity を
    // 完全に保つ(NodejsFunction による bundling は task 5.5/5.6 で wire)。
    // 真の検証ロジックは `route-validator-handler.ts` に書かれており、その
    // 単体テストで `BatchGetProjects` mock の不存在 reject を保証する。
    //
    // task 5.5/5.6 では `Code.fromAsset` か `NodejsFunction` で
    // `route-validator-handler.ts` を bundle する形に差し替える。
    // -----------------------------------------------------------------
    const handler = new LambdaFunction(this, 'ValidatorFn', {
      runtime: NODE_RUNTIME,
      architecture: Architecture.ARM_64,
      // synth purity 維持のため、本タスクでは inline の placeholder を使用。
      // task 5.5/5.6 で `route-validator-handler.ts` の bundled output に置換予定。
      code: Code.fromInline(
        // CFN は Custom Resource handler に対して最低限 Status と PhysicalResourceId
        // を含む応答を期待する。本 stub は deploy 時に呼ばれることを想定して
        // いない(task 5.2 完了時点では `bin/app.ts` から RouteValidator を
        // インスタンス化しないため; tasks.md 5.5/5.6 で配線)。
        "exports.handler = async (event) => ({ PhysicalResourceId: 'route-validator-' + (event.ResourceProperties && event.ResourceProperties.env) });",
      ),
      handler: 'index.handler',
      timeout: Duration.minutes(2),
      description:
        'Validates Route Registry entries against CodeBuild via BatchGetProjects ' +
        '(spec text "DescribeProjects"; SDK v3 equivalent). See route-validator-handler.ts.',
    });

    // -----------------------------------------------------------------
    // 2. IAM: codebuild:BatchGetProjects on Resource: '*'
    //
    // BatchGetProjects は SDK v3 における `DescribeProjects` 相当の API。
    // 検証対象が registry の全 Project であり、registry の差分を deploy 時に
    // 検出するためには broad な read-only 権限が妥当(変更権はゼロ)。
    // -----------------------------------------------------------------
    handler.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['codebuild:BatchGetProjects'],
        resources: ['*'],
      }),
    );

    // -----------------------------------------------------------------
    // 3. Provider — framework Lambda が CFN との中継を担う
    // -----------------------------------------------------------------
    const provider = new Provider(this, 'Provider', {
      onEventHandler: handler,
    });

    // -----------------------------------------------------------------
    // 4. Custom Resource — projectNames / env / registryHash を properties に
    //    含める。registryHash の差分が CFN の onUpdate 再実行契機になる
    //    (timestamp ベースは synth 毎に変わって purity を壊すため不採用)。
    // -----------------------------------------------------------------
    new CustomResource(this, 'Resource', {
      serviceToken: provider.serviceToken,
      properties: {
        env: props.env,
        projectNames: [...props.projectNames],
        registryHash: hashProjectNames(props.projectNames),
      },
    });
  }
}

/**
 * `projectNames` 配列の deterministic hash を返す。
 *
 * - 順序非依存: 入力が `[a, b, c]` でも `[c, b, a]` でも同じ hash
 *   (Route Registry の意味的等価を反映するため。配列順序は意味を持たない)
 * - JSON 文字列: SHA-256 までは持ち込まず、CFN diff が "Properties が変わった
 *   とき onUpdate を再実行する" という仕様を満たすだけで十分
 */
function hashProjectNames(names: ReadonlyArray<string>): string {
  return JSON.stringify([...names].sort());
}
