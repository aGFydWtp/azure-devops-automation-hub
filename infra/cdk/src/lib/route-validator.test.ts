/**
 * RouteValidator(CloudFormation Custom Resource construct)のユニットテスト。
 *
 * 検証範囲:
 * - synth purity: AWS API / 認証情報非依存で `Template.fromStack` が成功する
 *   こと(design.md L1130: "`cdk synth` は AWS API を呼ばず pure に保つ")
 * - 生成 CFN テンプレートに validator Lambda、Provider framework Lambda、
 *   Custom::* リソース、`codebuild:BatchGetProjects` Allow ステートメントが
 *   含まれること(design.md L220, L648)
 * - Custom Resource Properties に env / projectNames / registryHash が
 *   渡ること(deploy 時 onUpdate 再実行のドリフト排除契機を持つ)
 * - 同一 projectNames を渡したスタックは決定論的に同じ registryHash を
 *   生成すること(synth purity の派生: Object 順序非依存)
 *
 * Spec anchors:
 * - design.md L220(`route-validator.ts` = Custom Resource 定義のみ、Lambda-backed)
 * - design.md L297-340(Happy Path / Error Path: deploy-time 検証は CFN レベル)
 * - design.md L648(コンポーネント: `route-validator.ts` の責務)
 * - design.md L1130(synth purity / Custom Resource による deploy-time 実在検証)
 * - requirements.md Req 2.4, 11.1
 */

import { App, Stack } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { RouteValidator } from './route-validator.js';

/**
 * テスト用に独立した Stack を作る。スタック名と env 注入を最小限に保ち、
 * RouteValidator の生成物だけをテンプレートにシリアライズする。
 */
function makeStack(): Stack {
  const app = new App({
    context: { 'aws:cdk:bundling-stacks': [] },
  });
  return new Stack(app, 'TestStack', { env: { account: '123456789012', region: 'us-east-1' } });
}

describe('RouteValidator — synth purity (design.md L1130)', () => {
  it('synthesizes without AWS API access (no credentials needed)', () => {
    // Defensive: clear any AWS env vars to confirm synth doesn't reach for them.
    const orig = {
      AWS_PROFILE: process.env.AWS_PROFILE,
      AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID,
    };
    delete process.env.AWS_PROFILE;
    delete process.env.AWS_ACCESS_KEY_ID;
    process.env.AWS_PROFILE = 'invalid-test-profile-does-not-exist';
    try {
      const stack = makeStack();
      expect(() => {
        new RouteValidator(stack, 'Validator', {
          env: 'dev',
          projectNames: ['pr-review-runner-dev'],
        });
      }).not.toThrow();

      // Template.fromStack triggers full synth — must not throw.
      expect(() => Template.fromStack(stack)).not.toThrow();
    } finally {
      if (orig.AWS_PROFILE === undefined) delete process.env.AWS_PROFILE;
      else process.env.AWS_PROFILE = orig.AWS_PROFILE;
      if (orig.AWS_ACCESS_KEY_ID === undefined) delete process.env.AWS_ACCESS_KEY_ID;
      else process.env.AWS_ACCESS_KEY_ID = orig.AWS_ACCESS_KEY_ID;
    }
  });
});

describe('RouteValidator — CloudFormation template shape (design.md L220, L648)', () => {
  it('emits at least the validator Lambda + Provider framework Lambda', () => {
    const stack = makeStack();
    new RouteValidator(stack, 'Validator', {
      env: 'dev',
      projectNames: ['p1', 'p2'],
    });
    const tpl = Template.fromStack(stack);

    // Provider construct adds its own framework Lambda; validator handler
    // is one more. There MUST be at least 2 Lambda functions in the stack.
    const fns = tpl.findResources('AWS::Lambda::Function');
    expect(Object.keys(fns).length).toBeGreaterThanOrEqual(2);
  });

  it('bundles route-validator-handler instead of emitting the old inline placeholder stub', () => {
    const stack = makeStack();
    new RouteValidator(stack, 'Validator', {
      env: 'dev',
      projectNames: ['p1', 'p2'],
    });
    const tpl = Template.fromStack(stack);

    const fns = tpl.findResources('AWS::Lambda::Function');
    const zipFiles = Object.values(fns)
      .map((fn) => (fn as { Properties?: { Code?: { ZipFile?: unknown } } }).Properties?.Code)
      .map((code) => code?.ZipFile)
      .filter((zip): zip is string => typeof zip === 'string');

    expect(zipFiles.join('\n')).not.toContain('route-validator-');
  });

  it('emits a CloudFormation Custom Resource backed by the Provider', () => {
    const stack = makeStack();
    new RouteValidator(stack, 'Validator', {
      env: 'dev',
      projectNames: ['p1', 'p2'],
    });
    const tpl = Template.fromStack(stack);

    // CDK `CustomResource` (without explicit resourceType) emits as
    // `AWS::CloudFormation::CustomResource`. (`Custom::<id>` is only when
    // `resourceType` is explicitly set; we use the default for simplicity.)
    const customResources = Object.entries(
      tpl.toJSON().Resources as Record<string, { Type: string }>,
    ).filter(
      ([_, r]) => r.Type === 'AWS::CloudFormation::CustomResource' || r.Type.startsWith('Custom::'),
    );
    expect(customResources.length).toBeGreaterThanOrEqual(1);
  });

  it('passes env, projectNames, and registryHash as Custom Resource Properties', () => {
    const stack = makeStack();
    new RouteValidator(stack, 'Validator', {
      env: 'dev',
      projectNames: ['p1', 'p2'],
    });
    const tpl = Template.fromStack(stack);

    // Find the Custom Resource and assert its Properties shape.
    const customResources = Object.entries(
      tpl.toJSON().Resources as Record<
        string,
        { Type: string; Properties: Record<string, unknown> }
      >,
    ).filter(
      ([_, r]) => r.Type === 'AWS::CloudFormation::CustomResource' || r.Type.startsWith('Custom::'),
    );
    expect(customResources.length).toBeGreaterThanOrEqual(1);
    const [, customResource] = customResources[0] ?? [];
    expect(customResource).toBeDefined();
    expect(customResource?.Properties.env).toBe('dev');
    expect(customResource?.Properties.projectNames).toEqual(['p1', 'p2']);
    expect(typeof customResource?.Properties.registryHash).toBe('string');
  });

  it('grants the validator Lambda codebuild:BatchGetProjects on Resource *', () => {
    // BatchGetProjects is the SDK v3 equivalent of the spec-text "DescribeProjects".
    // The Custom Resource validates ALL projects in the registry; broad read-only
    // permission is appropriate here.
    const stack = makeStack();
    new RouteValidator(stack, 'Validator', {
      env: 'dev',
      projectNames: ['p1'],
    });
    const tpl = Template.fromStack(stack);

    tpl.hasResourceProperties(
      'AWS::IAM::Policy',
      Match.objectLike({
        PolicyDocument: Match.objectLike({
          Statement: Match.arrayWith([
            Match.objectLike({
              Effect: 'Allow',
              Action: 'codebuild:BatchGetProjects',
              Resource: '*',
            }),
          ]),
        }),
      }),
    );
  });
});

describe('RouteValidator — registryHash determinism (drift-free contract)', () => {
  function findHash(tpl: Template): string | undefined {
    const customResources = Object.entries(
      tpl.toJSON().Resources as Record<
        string,
        { Type: string; Properties: Record<string, unknown> }
      >,
    ).filter(
      ([_, r]) => r.Type === 'AWS::CloudFormation::CustomResource' || r.Type.startsWith('Custom::'),
    );
    const [, customResource] = customResources[0] ?? [];
    return customResource?.Properties.registryHash as string | undefined;
  }

  it('yields the same registryHash for the same projectNames regardless of input ordering', () => {
    const stack1 = makeStack();
    new RouteValidator(stack1, 'V1', { env: 'dev', projectNames: ['a', 'b', 'c'] });
    const stack2 = makeStack();
    new RouteValidator(stack2, 'V1', { env: 'dev', projectNames: ['c', 'b', 'a'] });

    const h1 = findHash(Template.fromStack(stack1));
    const h2 = findHash(Template.fromStack(stack2));
    expect(h1).toBeDefined();
    expect(h1).toBe(h2);
  });

  it('yields a different registryHash when projectNames changes', () => {
    const stack1 = makeStack();
    new RouteValidator(stack1, 'V1', { env: 'dev', projectNames: ['a'] });
    const stack2 = makeStack();
    new RouteValidator(stack2, 'V1', { env: 'dev', projectNames: ['b'] });

    const h1 = findHash(Template.fromStack(stack1));
    const h2 = findHash(Template.fromStack(stack2));
    expect(h1).toBeDefined();
    expect(h2).toBeDefined();
    expect(h1).not.toBe(h2);
  });
});
