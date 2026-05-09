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
 * 2. `cdk synth` を pure に保つため、handler 実装は `NodejsFunction` で
 *    `route-validator-handler.ts` を bundle するだけに留め、AWS API は呼ばない。
 *    deploy 時に CloudFormation Custom Resource Provider が bundle 済み Lambda
 *    を起動し、その Lambda が `BatchGetProjects` を呼んで実在検証する。
 *    これにより synth purity と deploy-time validation の両方を満たす。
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

import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CustomResource, Duration } from 'aws-cdk-lib';
import { Effect, PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { Architecture } from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction, OutputFormat } from 'aws-cdk-lib/aws-lambda-nodejs';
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
    // `route-validator-handler.ts` を deploy-time Custom Resource の実 Lambda
    // として bundle する。`cdk synth` は bundle だけを行い、AWS API は呼ばない。
    // 実在検証は CloudFormation deploy 時にこの Lambda が `BatchGetProjects`
    // を呼ぶことで実行される。
    // -----------------------------------------------------------------
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const sourceEntry = path.resolve(__dirname, './route-validator-handler.ts');
    const compiledEntry = path.resolve(__dirname, './route-validator-handler.js');
    const validatorEntry = existsSync(sourceEntry) ? sourceEntry : compiledEntry;

    const handler = new NodejsFunction(this, 'ValidatorFn', {
      runtime: NODE_RUNTIME,
      architecture: Architecture.ARM_64,
      entry: validatorEntry,
      handler: 'handler',
      timeout: Duration.minutes(2),
      bundling: {
        format: OutputFormat.ESM,
        target: 'node22',
        externalModules: ['@aws-sdk/*'],
        forceDockerBundling: false,
      },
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
