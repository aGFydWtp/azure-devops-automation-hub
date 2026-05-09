import { App, type AppProps } from 'aws-cdk-lib';
import { ArchiveStack } from '../lib/archive-stack.js';
import { QueueStack } from '../lib/queue-stack.js';
import type { EnvironmentSlug } from '../lib/route-registry.js';
import { StorageStack } from '../lib/storage-stack.js';
import { WebhookStack } from '../lib/webhook-stack.js';

/**
 * CDK app entrypoint。
 *
 * ## SoT
 * - design.md L213(`bin/app.ts` = env からリージョン / アカウント解決 + 全 Stack wire の責務)
 * - design.md L1130(`cdk synth` は AWS API を呼ばず pure に保つ)
 * - requirements 10.1 / 10.2 / 10.5 / 10.9
 *
 * ## Env / Region 解決ロジック
 *
 * 1. `--context env=<env>` 必須。`dev` / `staging` / `prod` のいずれか。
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
 * ## Stack 配線(Phase 5.1 → 5.6 で完結)
 *
 *   Storage ─┬─→ Queue ─┬─→ Webhook
 *   Archive ─┘          │
 *                       └ (Webhook depends on Queue.mainQueue)
 *
 *   - Storage: DynamoDB Idempotency / Attempt Log + SSM `String` シェル(task 5.3)
 *   - Archive: S3 DLQ Archive Bucket + KMS CMK(task 5.4)
 *   - Queue:   SQS Main/DLQ + Dispatcher + Notifier + Scheduler + SNS + Alarm + IAM
 *              + RouteValidator(task 5.6)
 *   - Webhook: API GW HTTP API + Router Lambda + KMS CMK + Router IAM(task 5.5)
 *
 *   Webhook は Storage の Idempotency Table と Queue の Main Queue を props で受け取り、
 *   IAM grant のために cross-stack reference する。Queue は Storage の両 Table と
 *   Archive の Bucket / KMS Key を props で受け取る。
 *
 *   `addDependency` で synth 時の deploy 順序を明示的に固定する(CDK は cross-stack
 *   reference から自動推論できるが、明示しておくと cdk diff / deploy の挙動が
 *   読み取りやすくなる)。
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
 * @returns 構築済みの `App`。Storage / Archive / Queue / Webhook の 4 Stack が wired 済み。
 * @throws context.env 未指定 / 空文字 / `dev|staging|prod` 以外のとき。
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

/**
 * `env` 文字列が `EnvironmentSlug`(`dev` / `staging` / `prod`)に等しいことを
 * 動的に検証する type guard。Route Registry / SSM パス命名 / 各 Stack の
 * `environmentSlug` props に渡す前に必ず通す。
 */
function isEnvironmentSlug(value: string): value is EnvironmentSlug {
  return value === 'dev' || value === 'staging' || value === 'prod';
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
  if (!isEnvironmentSlug(env)) {
    throw new Error(
      `CDK context "env" must be one of "dev" | "staging" | "prod". ` +
        `Received: ${JSON.stringify(env)}.`,
    );
  }

  const resolved = resolveEnv(app);

  // テスト用に解決結果を context として埋め込む(`bin/app.test.ts` が参照)。
  app.node.setContext(RESOLVED_ENV_CONTEXT_KEY, resolved);

  const stackEnv = { account: resolved.account, region: resolved.region };

  // ─────────────────────────────────────────────────────────────────────
  // Storage Stack — DynamoDB Idempotency / Attempt Log + SSM `String` シェル
  // (task 5.3、design.md L218、Req 10.3 / 10.5 / 10.8)
  // ─────────────────────────────────────────────────────────────────────
  const storage = new StorageStack(app, `event-router-${env}-storage`, {
    env: stackEnv,
    environmentSlug: env,
    description:
      'DynamoDB Idempotency Table + Dispatch Attempt Log Table + SSM String parameter shells.',
  });

  // ─────────────────────────────────────────────────────────────────────
  // Archive Stack — S3 DLQ Archive Bucket + KMS CMK
  // (task 5.4、design.md L184 / L217、Req 7.1 / 7.4 / 10.8)
  // ─────────────────────────────────────────────────────────────────────
  const archive = new ArchiveStack(app, `event-router-${env}-archive`, {
    env: stackEnv,
    environmentSlug: env,
    description:
      'S3 DLQ Archive Bucket (Object Lock COMPLIANCE 90d, Lifecycle 30/180/365d) + KMS CMK.',
  });

  // ─────────────────────────────────────────────────────────────────────
  // Queue Stack — SQS + Dispatcher + Notifier + Scheduler + SNS + Alarm + IAM
  // + RouteValidator(task 5.6、design.md L213-217 / L740-787 / L869-925 / L980-1000)
  //
  // Storage / Archive を上流依存として props で受け取る。
  // ─────────────────────────────────────────────────────────────────────
  const queue = new QueueStack(app, `event-router-${env}-queue`, {
    env: stackEnv,
    environmentSlug: env,
    idempotencyTable: storage.idempotencyTable,
    attemptLogTable: storage.attemptLogTable,
    archiveBucket: archive.archiveBucket,
    archiveKmsKey: archive.archiveKey,
    description:
      'SQS Main/DLQ + Dispatcher + DLQ Notifier + EventBridge Scheduler + SNS Failure Topic + DLQ Depth Alarm + IAM + RouteValidator.',
  });
  queue.addDependency(storage);
  queue.addDependency(archive);

  // ─────────────────────────────────────────────────────────────────────
  // Webhook Stack — API GW HTTP API + Router Lambda + KMS CMK + Router IAM
  // (task 5.5、design.md L213-217 / L657-712)
  //
  // Storage の Idempotency Table と Queue の Main Queue を props で受け取る。
  // ─────────────────────────────────────────────────────────────────────
  const webhook = new WebhookStack(app, `event-router-${env}-webhook`, {
    env: stackEnv,
    environmentSlug: env,
    idempotencyTable: storage.idempotencyTable,
    mainQueue: queue.mainQueue,
    description: 'API Gateway HTTP API + Router Lambda + KMS CMK + Router IAM Role.',
  });
  webhook.addDependency(storage);
  webhook.addDependency(queue);

  return app;
}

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
