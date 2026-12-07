import { describe, expect, it } from 'vitest';
import { EngineError, seedCatalog, type LintError, type ModelsBlock } from '../src/index.js';
import {
  parseWorkflowFile,
  lintWorkflowFile,
  type WorkflowFile,
  type WorkflowLintCtx,
} from '../src/runtime/workflow-file.js';
import { findRefs, refIsValid, substitute, type TemplateBag } from '../src/runtime/template.js';

const codes = (errors: LintError[]): string[] => errors.map((e) => e.code);

function parse(name: string, yaml: string) {
  return parseWorkflowFile(`qa/workflows/${name}.yaml`, yaml);
}

const EXAMPLE_WORKFLOW = `
name: release-approval
description: Recommend, get a human yes, then release.
scope: [qa]
trigger:
  cron: "0 9 * * 1"
inputs:
  orderId: { type: string }
steps:
  recommend:
    agent:
      model: { class: execution }
      effort: high
      prompt: >
        Read qa/release-policy.md and recommend a release amount
        for order \${{ inputs.orderId }}.
      tools: [qa://order-lookup]
      output:
        type: json_schema
        schema:
          type: object
          properties:
            amount: { type: number }
            reason: { type: string }
          required: [amount, reason]
  approve:
    ask:
      humanOnly: true
      answerScope: [qa]
      expiresAfter: 24h
      schema:
        type: object
        properties:
          decision: { enum: [approve, reject] }
        required: [decision]
    depends: [recommend]
  execute:
    route: qa://release
    with:
      orderId: \${{ inputs.orderId }}
      amount: \${{ steps.recommend.output.amount }}
      decision: \${{ steps.approve.answer.decision }}
    depends: [approve]
`;

describe('parseWorkflowFile', () => {
  it('parses the reference release-approval example into the expected structure', () => {
    const { workflow, errors } = parse('release-approval', EXAMPLE_WORKFLOW);
    expect(errors).toEqual([]);
    expect(workflow).not.toBeNull();
    const wf = workflow!;
    expect(wf.name).toBe('release-approval');
    expect(wf.description).toBe('Recommend, get a human yes, then release.');
    expect(wf.scope).toEqual(['qa']);
    expect(wf.cron).toBe('0 9 * * 1');
    expect(wf.inputs).toEqual({ orderId: { type: 'string' } });

    expect(wf.steps.map((s) => s.name)).toEqual(['recommend', 'approve', 'execute']);
    const [recommend, approve, execute] = wf.steps;

    expect(recommend!.kind).toBe('agent');
    if (recommend!.kind !== 'agent') throw new Error('unreachable');
    expect(recommend!.model).toEqual({ class: 'execution' });
    expect(recommend!.effort).toBe('high');
    expect(recommend!.tools).toEqual(['qa://order-lookup']);
    expect(recommend!.prompt).toContain('${{ inputs.orderId }}');
    expect(recommend!.output.type).toBe('json_schema');
    expect((recommend!.output.schema as Record<string, unknown>)['required']).toEqual([
      'amount',
      'reason',
    ]);

    expect(approve!.kind).toBe('ask');
    if (approve!.kind !== 'ask') throw new Error('unreachable');
    expect(approve!.humanOnly).toBe(true);
    expect(approve!.answerScope).toEqual(['qa']);
    expect(approve!.expiresAfterMs).toBe(24 * 3_600_000);
    expect(approve!.depends).toEqual(['recommend']);

    expect(execute!.kind).toBe('route');
    if (execute!.kind !== 'route') throw new Error('unreachable');
    expect(execute!.route).toBe('qa://release');
    expect(execute!.with['amount']).toBe('${{ steps.recommend.output.amount }}');
    expect(execute!.depends).toEqual(['approve']);
  });

  it('rejects a shape problem with workflow_invalid (missing steps, wrong types)', () => {
    const { workflow, errors } = parse('wf', 'name: wf\ndescription: 3\nscope: []\n');
    expect(workflow).toBeNull();
    expect(codes(errors)).toContain('workflow_invalid');
  });

  it('rejects an unknown step kind', () => {
    const { workflow, errors } = parse(
      'wf',
      'name: wf\ndescription: d\nscope: []\nsteps:\n  a:\n    frobnicate: yes\n',
    );
    expect(workflow).toBeNull();
    expect(codes(errors)).toContain('workflow_invalid');
    expect(errors.some((e) => e.message.includes('exactly one'))).toBe(true);
  });

  it('rejects a step with BOTH route and agent', () => {
    const { errors } = parse(
      'wf',
      `name: wf
description: d
scope: []
steps:
  a:
    route: qa://x
    agent:
      prompt: p
      output: { type: json_schema, schema: {} }
`,
    );
    expect(codes(errors)).toContain('workflow_invalid');
    expect(errors.some((e) => e.message.includes('route + agent'))).toBe(true);
  });

  it('rejects an unknown depends target', () => {
    const { errors } = parse(
      'wf',
      'name: wf\ndescription: d\nscope: []\nsteps:\n  a:\n    route: qa://x\n    depends: [ghost]\n',
    );
    expect(codes(errors)).toContain('workflow_invalid');
    expect(errors.some((e) => e.message.includes('ghost'))).toBe(true);
  });

  it('rejects a dependency cycle', () => {
    const { errors } = parse(
      'wf',
      `name: wf
description: d
scope: []
steps:
  a:
    route: qa://x
    depends: [b]
  b:
    route: qa://y
    depends: [a]
`,
    );
    expect(codes(errors)).toContain('workflow_invalid');
    expect(errors.some((e) => e.message.includes('cycle'))).toBe(true);
  });

  it('rejects duplicate step names', () => {
    const { workflow, errors } = parse(
      'wf',
      `name: wf
description: d
scope: []
steps:
  a:
    route: qa://x
  a:
    route: qa://y
`,
    );
    expect(workflow).toBeNull();
    expect(codes(errors)).toContain('workflow_invalid');
  });

  it('rejects a malformed expiresAfter', () => {
    const { errors } = parse(
      'wf',
      `name: wf
description: d
scope: []
steps:
  a:
    ask:
      expiresAfter: 24x
      schema: {}
`,
    );
    expect(codes(errors)).toContain('workflow_invalid');
  });

  it('rejects an invalid cron pattern at parse time', () => {
    const { errors } = parse(
      'wf',
      `name: wf
description: d
scope: []
trigger:
  cron: "not a cron"
steps:
  a:
    route: qa://x
`,
    );
    expect(codes(errors)).toContain('workflow_invalid');
    expect(errors.some((e) => e.message.includes('cron'))).toBe(true);
  });

  it('flags name != filename stem as workflow_name_mismatch', () => {
    const { errors } = parse(
      'other',
      'name: wf\ndescription: d\nscope: []\nsteps:\n  a:\n    route: qa://x\n',
    );
    expect(codes(errors)).toContain('workflow_name_mismatch');
  });

  it('flags an absent scope as workflow_scope_missing; [] is present and valid', () => {
    const missing = parse('wf', 'name: wf\ndescription: d\nsteps:\n  a:\n    route: qa://x\n');
    expect(codes(missing.errors)).toContain('workflow_scope_missing');

    const empty = parse('wf', 'name: wf\ndescription: d\nscope: []\nsteps:\n  a:\n    route: qa://x\n');
    expect(empty.errors).toEqual([]);
    expect(empty.workflow!.scope).toEqual([]);
  });

  it('flags unresolved template refs in with and prompt', () => {
    const { errors } = parse(
      'wf',
      `name: wf
description: d
scope: []
steps:
  think:
    agent:
      model: { class: execution }
      prompt: use \${{ inputs.ghost }}
      output: { type: json_schema, schema: {} }
  confirm:
    ask:
      schema: {}
  act:
    route: qa://x
    with:
      a: \${{ steps.think.answer.x }}
      b: \${{ steps.confirm.output.y }}
    depends: [think, confirm]
`,
    );
    const unresolved = errors.filter((e) => e.code === 'workflow_template_unresolved');
    expect(unresolved).toHaveLength(3); // ghost input, answer-ref on agent, output-ref on ask
  });

  it('collects every error at once, never one at a time', () => {
    const { errors } = parse(
      'other',
      `name: wf
description: d
steps:
  a:
    route: qa://x
    with:
      v: \${{ inputs.nope }}
`,
    );
    expect(codes(errors)).toEqual(
      expect.arrayContaining([
        'workflow_name_mismatch',
        'workflow_scope_missing',
        'workflow_template_unresolved',
      ]),
    );
  });

  it('sorts a diamond dependency topologically, keeping file order among independents', () => {
    const { workflow, errors } = parse(
      'wf',
      `name: wf
description: d
scope: []
steps:
  join:
    route: qa://join
    depends: [left, right]
  left:
    route: qa://left
    depends: [root]
  right:
    route: qa://right
    depends: [root]
  root:
    route: qa://root
`,
    );
    expect(errors).toEqual([]);
    expect(workflow!.steps.map((s) => s.name)).toEqual(['root', 'left', 'right', 'join']);
  });
});

describe('parseWorkflowFile — the model selector', () => {
  const agentWith = (model: string) => `name: wf
description: d
scope: []
steps:
  think:
    agent:
${model}
      prompt: p
      output: { type: json_schema, schema: {} }
`;

  it('a bare model literal is model_literal, naming the two forms to write instead', () => {
    const { workflow, errors } = parse('wf', agentWith('      model: claude-sonnet-5-5'));
    expect(workflow).toBeNull();
    expect(codes(errors)).toEqual(['model_literal']);
    expect(errors[0]!.message).toContain('{ class: <name> }');
    expect(errors[0]!.message).toContain('pinned');
  });

  it('a missing model, a pin without a reason, and a stray key are workflow_invalid', () => {
    expect(codes(parse('wf', agentWith('')).errors)).toEqual(['workflow_invalid']);
    expect(codes(parse('wf', agentWith("      model: { pinned: 'anthropic:x' }")).errors)).toEqual(['workflow_invalid']);
    expect(codes(parse('wf', agentWith('      model: { class: a, pinned: b, reason: c }')).errors)).toEqual(['workflow_invalid']);
  });

  it('max is not an effort an author may ask for', () => {
    const { errors } = parse('wf', agentWith('      model: { class: a }\n      effort: max'));
    expect(codes(errors)).toEqual(['workflow_invalid']);
    expect(errors[0]!.message).toContain('effort');
  });

  it('a schema keyword the engine would not enforce is refused, on outputs and on asks, naming where', () => {
    const output = agentWith('      model: { class: a }').replace(
      'schema: {}',
      'schema: { type: object, properties: { score: { type: number, minimum: 0 }, tags: { type: array, items: { pattern: x } } } }',
    );
    const refused = parse('wf', output);
    expect(refused.workflow).toBeNull();
    expect(codes(refused.errors)).toEqual(['workflow_invalid']);
    expect(refused.errors[0]!.message).toContain('$.score: minimum');
    expect(refused.errors[0]!.message).toContain('$.tags[]: pattern');

    const ask = `name: wf
description: d
scope: []
steps:
  approve:
    ask:
      schema: { type: object, properties: { decision: { enum: [approve, reject] } }, oneOf: [] }
`;
    expect(parse('wf', ask).errors[0]!.message).toContain('$: oneOf');
  });

  it('a budget is whole positive numbers of turns and tokens', () => {
    const ok = parse('wf', agentWith('      model: { class: a }\n      budget: { turns: 12, tokens: 200000 }'));
    expect(ok.workflow!.steps[0]).toMatchObject({ budget: { turns: 12, tokens: 200000 } });
    expect(codes(parse('wf', agentWith('      model: { class: a }\n      budget: { turns: 0 }')).errors)).toEqual(['workflow_invalid']);
  });
});

describe('lintWorkflowFile', () => {
  const catalog = seedCatalog();
  const MODELS: ModelsBlock = {
    approved: ['anthropic:claude-sonnet-5-5', 'anthropic:claude-haiku-5-5'],
    classes: {
      execution: { require: { tools: true }, prefer: ['capability'], binding: 'follow-line' },
      opus: { require: { line: 'opus' }, prefer: ['capability'], binding: 'approved' },
    },
  };

  function workflowWith(agentTools: string[], model = '{ class: execution }'): WorkflowFile {
    const { workflow, errors } = parse(
      'wf',
      `name: wf
description: d
scope: [qa, admin]
steps:
  think:
    agent:
      model: ${model}
      prompt: p
      tools: [${agentTools.join(', ')}]
      output: { type: json_schema, schema: {} }
`,
    );
    expect(errors).toEqual([]);
    return workflow!;
  }

  const lint = (wf: WorkflowFile, over: Partial<WorkflowLintCtx> = {}) =>
    lintWorkflowFile('qa/workflows/wf.yaml', wf, {
      settlerScopes: new Set(['qa', 'admin']),
      workflowUris: new Set(['qa://big-flow']),
      models: MODELS,
      catalog,
      ...over,
    });

  it('flags declared scopes the settler does not hold (cron or not)', () => {
    const errors = lint(workflowWith(['qa://lookup']), { settlerScopes: new Set(['qa']) });
    expect(codes(errors)).toEqual(['workflow_scope_not_held']);
    expect(errors[0]!.message).toContain('admin');
  });

  it('flags an agent tools entry that names a workflow kind', () => {
    const errors = lint(workflowWith(['qa://lookup', 'qa://big-flow']));
    expect(codes(errors)).toEqual(['agent_tools_not_route']);
    expect(errors[0]!.message).toContain('qa://big-flow');
  });

  it('passes a clean workflow', () => {
    expect(lint(workflowWith(['qa://lookup']))).toEqual([]);
  });

  it('a class the workspace does not declare is model_class_unknown; no models block at all, too', () => {
    const wf = workflowWith([], '{ class: oracle }');
    expect(codes(lint(wf))).toEqual(['model_class_unknown']);
    expect(lint(wf)[0]!.message).toContain('execution, opus');
    expect(codes(lint(wf, { models: undefined }))).toEqual(['model_class_unknown']);
  });

  it('a declared class nothing approved can satisfy is model_unresolvable, at settle time', () => {
    const errors = lint(workflowWith([], '{ class: opus }'));
    expect(codes(errors)).toEqual(['model_unresolvable']);
    expect(errors[0]!.message).toContain('"opus"');
  });

  it('a pin outside the approved list is model_exceeds_workspace; an approved pin the catalog lacks is model_unknown', () => {
    const outside = lint(workflowWith([], "{ pinned: 'anthropic:claude-opus-5-5', reason: best }"));
    expect(codes(outside)).toEqual(['model_exceeds_workspace']);
    expect(outside[0]!.message).toContain('never approved');

    const unknown = lint(workflowWith([], "{ pinned: 'anthropic:claude-sonnet-9', reason: new }"), {
      models: { ...MODELS, approved: [...MODELS.approved, 'anthropic:claude-sonnet-9'] },
    });
    expect(codes(unknown)).toEqual(['model_unknown']);
    expect(unknown[0]!.hint).toContain('ace models refresh');
  });
});

describe('template', () => {
  const bag: TemplateBag = {
    inputs: { orderId: 'o-1', amount: 42 },
    steps: {
      rec: { output: { amount: 7, nested: { deep: true } } },
      ok: { answer: { decision: 'approve' } },
    },
  };

  it('findRefs extracts every ref in order', () => {
    expect(findRefs('a ${{ inputs.orderId }} b ${{steps.rec.output.amount}}')).toEqual([
      'inputs.orderId',
      'steps.rec.output.amount',
    ]);
    expect(findRefs('no refs here')).toEqual([]);
  });

  it('a whole-ref string resolves to the raw value — a number stays a number', () => {
    expect(substitute('${{ inputs.amount }}', bag)).toBe(42);
    expect(substitute('${{ steps.rec.output.nested }}', bag)).toEqual({ deep: true });
  });

  it('embedded refs interpolate via String()', () => {
    expect(substitute('order ${{ inputs.orderId }}: ${{ steps.rec.output.amount }}', bag)).toBe(
      'order o-1: 7',
    );
  });

  it('objects and arrays recurse', () => {
    expect(
      substitute(
        { a: '${{ inputs.amount }}', b: ['${{ steps.ok.answer.decision }}', 1], c: true },
        bag,
      ),
    ).toEqual({ a: 42, b: ['approve', 1], c: true });
  });

  it('an unresolved ref throws workflow_template_unresolved', () => {
    let thrown: unknown;
    try {
      substitute('${{ inputs.ghost }}', bag);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(EngineError);
    expect((thrown as EngineError).code).toBe('workflow_template_unresolved');
    expect((thrown as EngineError).hint).not.toBe('');
  });

  it('refIsValid enforces the operator-free grammar', () => {
    const inputs = new Set(['x']);
    const steps = new Map<string, 'route' | 'agent' | 'ask'>([
      ['r', 'route'],
      ['g', 'agent'],
      ['q', 'ask'],
    ]);
    expect(refIsValid('inputs.x', inputs, steps)).toBe(true);
    expect(refIsValid('inputs.x.deep', inputs, steps)).toBe(true);
    expect(refIsValid('steps.r.output.v', inputs, steps)).toBe(true);
    expect(refIsValid('steps.g.output', inputs, steps)).toBe(true);
    expect(refIsValid('steps.q.answer.decision', inputs, steps)).toBe(true);

    expect(refIsValid('inputs.x + 1', inputs, steps)).toBe(false); // operators
    expect(refIsValid('inputs.ghost', inputs, steps)).toBe(false); // undeclared input
    expect(refIsValid('inputs', inputs, steps)).toBe(false); // bare root
    expect(refIsValid('steps.r.answer.v', inputs, steps)).toBe(false); // answer on route
    expect(refIsValid('steps.g.answer.v', inputs, steps)).toBe(false); // answer on agent
    expect(refIsValid('steps.q.output.v', inputs, steps)).toBe(false); // output on ask
    expect(refIsValid('steps.nope.output.v', inputs, steps)).toBe(false); // unknown step
    expect(refIsValid('steps.r', inputs, steps)).toBe(false); // missing output/answer
    expect(refIsValid('steps.r.result.v', inputs, steps)).toBe(false); // wrong facet
    expect(refIsValid('env.HOME', inputs, steps)).toBe(false); // unknown root
  });
});
