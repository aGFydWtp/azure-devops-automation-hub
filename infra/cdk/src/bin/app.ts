import { App, type AppProps, Stack } from 'aws-cdk-lib';

/**
 * CDK app entrypoint。
 *
 * ## SoT
 * - design.md L213(`bin/app.ts` = env からリージョン / アカウント解決の責務)
 * - design.md L1130(`cdk synth` は AWS API を呼ばず pure に保つ)
 * - requirements 10.1 / 10.2 / 10.5 / 10.9
 *
 * ## Env / Region 解決ロジック
 *
 * 1. `--context env=<env>` 必須。`dev` / `staging` / `prod` を想定し、
 *    どこにも default を置かない(デフォルト env は requirements 10.5 / 10.9 の
 *    環境分離 SoT を侵食するため許容しない)。
 * 2. `account` は **synth 時は undefined を許容**(env-agnostic stacks)。
 *    deploy 時は `CDK_DEFAULT_ACCOUNT`(AWS CLI / `cdk deploy` が自動注入)に
 *    依存し、synth purity(AWS API 非依存)を維持する。
 * 3. `region` は次の優先順位で解決:
 *    1. `CDK_DEFAULT_REGION`(deploy 時に AWS CLI が注入)
 *    2. `--context region=<region>` 上書き
 *    3. デフォルト `us-east-1`(明示プロファイル不在時の保守的選択)
 *
 * ## Path remapping note
 *
 * design.md L211-223 の File Structure Plan は CDK 慣習に従い
 * `infra/cdk/bin/app.ts` および `infra/cdk/lib/...` を想定するが、本リポジトリは
 * workspace 共通の `tsconfig.base.json` で `rootDir: ./src` を用いているため、
 * `infra/cdk/src/bin/app.ts` および `infra/cdk/src/lib/...` に配置している。
 * `cdk.json` の `app` フィールドはビルド成果物 `dist/bin/app.js` を指す。
 */

/** `buildApp` が返す App の追加メタを公開するための context key。テスト用。 */
const RESOLVED_ENV_CONTEXT_KEY = '__resolved_env';

/**
 * CDK App を構築するファクトリ。
 *
 * - 副作用なし(`app.synth()` を内部で呼ばない)
 * - AWS API / 認証情報に非依存(synth purity)
 * - `--context env=<env>` 必須
 *
 * @param props 追加の AppProps(主にテストで `context` を直接注入するため)。
 * @returns 構築済みの `App`。スタックは Phase 5.2 - 5.6 で順次追加される。
 * @throws context.env 未指定 / 空文字のとき。
 */
export interface BuildAppOptions extends AppProps {}

interface ResolvedEnv {
  readonly account: string | undefined;
  readonly region: string;
}

/**
 * env / region / account を `process.env` と CDK context から解決する。
 * synth purity を保つため、AWS API は一切呼ばない。
 */
function resolveEnv(app: App): ResolvedEnv {
  const ctxRegion = app.node.tryGetContext('region');
  const region: string =
    process.env.CDK_DEFAULT_REGION ??
    (typeof ctxRegion === 'string' && ctxRegion.length > 0 ? ctxRegion : undefined) ??
    'us-east-1';

  // account は synth 時は undefined を許容(env-agnostic)。deploy 時のみ
  // CDK_DEFAULT_ACCOUNT が注入される前提。
  const account = process.env.CDK_DEFAULT_ACCOUNT;

  return { account, region };
}

export function buildApp(props: BuildAppOptions = {}): App {
  const app = new App(props);

  const env = app.node.tryGetContext('env');
  if (typeof env !== 'string' || env.length === 0) {
    throw new Error(
      'CDK context "env" is required. Use --context env=dev|staging|prod ' +
        '(see design.md L1130 / requirements.md 10.5 / 10.9). ' +
        `Received: ${JSON.stringify(env)}`,
    );
  }

  const resolved = resolveEnv(app);

  // テスト用に解決結果を context として埋め込む。
  // 本番 deploy では `Stack(this, id, { env: { account, region } })` の形で
  // Phase 5.2 以降の各スタック側で参照する想定。
  app.node.setContext(RESOLVED_ENV_CONTEXT_KEY, resolved);

  // 空の placeholder スタック。Phase 5.2 - 5.6 で webhook / queue / storage /
  // archive / route-registry が個別 Stack として追加されると、本 placeholder は
  // 削除される(本タスク 5.1 の Observable: "空 stack を返す状態で
  // `cdk synth --context env=dev` が CloudFormation テンプレートを出力" を満たす
  // ためのみに存在)。
  new EventRouterPlaceholderStack(app, `event-router-${env}-placeholder`, {
    env: { account: resolved.account, region: resolved.region },
    description:
      'Placeholder stack created by task 5.1. Replaced by webhook/queue/storage/archive stacks in tasks 5.2-5.6.',
  });

  return app;
}

/**
 * 本タスク(5.1)が成立するためだけの空 Stack。
 *
 * - Phase 5.2 - 5.6 で本格的な Stack が追加されると削除される
 * - リソースを 0 個で持つため `cdk synth` テンプレートは
 *   `Resources: {}` 同等になる
 */
class EventRouterPlaceholderStack extends Stack {}

// 直接 `node dist/bin/app.js` で起動された場合のみ synth を走らせる。
// `vitest` から `import { buildApp } from './app.js'` した場合は副作用ゼロ。
if (
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  typeof process.argv[1] === 'string' &&
  /[/\\]bin[/\\]app\.(?:js|ts)$/.test(process.argv[1])
) {
  buildApp().synth();
}
