/**
 * Route Registry — `logicalRouteId → 実 CodeBuild Project 名` の
 * single source of truth(env 別配列)。
 *
 * ## SoT
 * - design.md L37: `logicalRouteId → 実 CodeBuild Project 名` の SoT は
 *   CDK Route Registry。SSM `/event-router/{env}/routing/{logicalRouteId}/project-name`
 *   は deploy 派生キャッシュ。
 * - design.md L219(File Structure: `route-registry.ts` の責務 = SSM Parameter /
 *   Dispatcher IAM / deploy-time validator の 3 派生をドリフト構造排除)
 * - design.md L647(コンポーネント表: `infra/cdk/route-registry.ts`)
 * - design.md L1126-1130(Source-of-truth 同期保証 / `cdk synth` は AWS API
 *   非依存 pure)
 * - requirements.md Req 2.1(routing config SoT)
 * - requirements.md Req 2.4(routing config 不変)
 * - requirements.md Req 10.1(IaC 単一経路)
 * - requirements.md Req 11.1(新規 worker 追加で既存ルートに影響なし)
 *
 * ## 派生先(本配列を読む 3 箇所、Phase 5.3 / 5.6 で wire)
 * 1. `AWS::SSM::Parameter` リソース定義
 *    `/event-router/{env}/routing/{logicalRouteId}/project-name`
 *    (storage-stack / 5.3 で書き出し、Dispatcher が `Powertools/parameters`
 *    cache=300s で runtime 解決)
 * 2. Dispatcher IAM Policy `codebuild:StartBuild` Resource ARN リスト
 *    (queue-stack / 5.6、`buildProjectArnsForEnv()` から派生)
 * 3. Deploy-time validator(本ファイルの sibling
 *    `route-validator.ts` + `route-validator-handler.ts`)
 *
 * ## 不変条件
 * - 本ファイル外で `ROUTE_REGISTRY` を mutate しない(`Object.freeze` で深層
 *   凍結し runtime も保護)
 * - 新 logicalRouteId 追加時は本配列(env 別 3 箇所)に 1 行追記し、
 *   `cdk deploy` で SSM / IAM / validator が同時に派生する
 *   (タスク 5.2 完了後の運用フローは tasks.md 5.6, 5.7 で配線)
 *
 * ## Phase 1 entries
 * Phase 1 worker は `pr-review` のみ(steering product.md / brief.md)。
 * 将来の worker は本ファイル末尾に追記する。
 */

/**
 * 環境スラグ。`dev` / `staging` / `prod` の 3 つを SoT として固定する。
 * 任意 env を許容しないため、TypeScript 型レベルで誤りを排除する。
 *
 * 関連: requirements.md Req 10.5 / 10.9(env 分離 SoT)。
 */
export type EnvironmentSlug = 'dev' | 'staging' | 'prod';

/**
 * Route Registry エントリ。
 * - `logicalRouteId`: `route-table.ts`(コード固定)が出力する論理ルート ID
 * - `projectName`: 対応する実 CodeBuild Project 名(env ごとに別)
 */
export interface RouteRegistryEntry {
  readonly logicalRouteId: string;
  readonly projectName: string;
}

/**
 * Route Registry SoT。env 別の不変配列。
 *
 * 深層凍結: `Object.freeze` を 3 階層(top / 各 env 配列 / 各 entry)に適用
 * することで、runtime mutation を確定的に拒否する(strict mode で例外、
 * sloppy mode で silent drop だが本リポジトリは ESM = strict)。
 */
export const ROUTE_REGISTRY: Readonly<Record<EnvironmentSlug, ReadonlyArray<RouteRegistryEntry>>> =
  Object.freeze({
    // [PHASE 7.7 TEMP] pr-review-worker spec が deploy 完了するまで dev は空運用。
    // 復帰条件: pr-review-runner-dev CodeBuild Project が CREATE_COMPLETE になったら
    // 下記コメント行を有効化し、route-registry.test.ts と route-registry-drift.test.ts
    // の dev assertion を pr-review 1 件に戻す + queue-stack.ts の codebuildProjectArns
    // ガードも revert する。関連: design.md L50 Adjacent expectations / Req 11.1 /
    // docs/e2e-dev-checklist.md シナリオ Z。
    dev: Object.freeze([
      // Object.freeze({ logicalRouteId: 'pr-review', projectName: 'pr-review-runner-dev' }),
    ]) as ReadonlyArray<RouteRegistryEntry>,
    staging: Object.freeze([
      Object.freeze({ logicalRouteId: 'pr-review', projectName: 'pr-review-runner-staging' }),
    ]) as ReadonlyArray<RouteRegistryEntry>,
    prod: Object.freeze([
      Object.freeze({ logicalRouteId: 'pr-review', projectName: 'pr-review-runner-prod' }),
    ]) as ReadonlyArray<RouteRegistryEntry>,
  });

/**
 * 指定 env の Route Registry エントリ配列を返す。
 *
 * @throws env が ROUTE_REGISTRY にないとき(防御的: 型レベルで既に拒否される
 *   想定だが、`as EnvironmentSlug` で迂回された場合の最終ガード)。
 */
export function getRouteRegistry(env: EnvironmentSlug): ReadonlyArray<RouteRegistryEntry> {
  const entries = ROUTE_REGISTRY[env];
  if (!entries) {
    throw new Error(
      `No route registry entries for environment: ${JSON.stringify(env)}. ` +
        'Expected one of "dev" | "staging" | "prod". ' +
        'See infra/cdk/src/lib/route-registry.ts (design.md L219).',
    );
  }
  return entries;
}

/**
 * 指定 env の projectName 配列を返す(SSM Parameter 書き出しキー集合と
 * IAM Resource ARN 派生の入力源)。
 *
 * 派生先:
 * - SSM Parameter: storage-stack(5.3)が
 *   `/event-router/{env}/routing/{logicalRouteId}/project-name` に値を書き込む
 * - Dispatcher IAM: queue-stack(5.6)が `buildProjectArnsForEnv` 経由で
 *   `codebuild:StartBuild` の Resource フィールドに束縛する
 */
export function getProjectNamesForEnv(env: EnvironmentSlug): ReadonlyArray<string> {
  return getRouteRegistry(env).map((e) => e.projectName);
}

/**
 * CodeBuild Project ARN を組み立てる pure 関数。
 *
 * Format: `arn:aws:codebuild:{region}:{account}:project/{projectName}`
 * (AWS リソース ARN 仕様)。
 */
export function buildProjectArn(region: string, account: string, projectName: string): string {
  return `arn:aws:codebuild:${region}:${account}:project/${projectName}`;
}

/**
 * 指定 env の全 CodeBuild Project ARN を返す(Dispatcher IAM の
 * `codebuild:StartBuild` Resource フィールド派生に直結する)。
 *
 * 派生先: queue-stack(5.6)が本配列を Dispatcher IAM Policy の
 * Resource フィールドにセットする。
 */
export function buildProjectArnsForEnv(
  env: EnvironmentSlug,
  region: string,
  account: string,
): ReadonlyArray<string> {
  return getProjectNamesForEnv(env).map((p) => buildProjectArn(region, account, p));
}
