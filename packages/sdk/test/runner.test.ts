import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { seedCatalog, type ScopeSet } from '../src/index.js';
import type {
  ClientRow,
  ClientsHost,
  ConsumeResult,
  IdentityHost,
  ModelProvider,
  ModelRequest,
  ModelTurn,
  ParkedAsk,
  RunEvent,
  RunFilter,
  RunSummary,
} from '../src/hosts.js';
import type { Delegation } from '../src/runtime/delegation-file.js';
import { KindRegistry, type Kind } from '../src/runtime/registry.js';
import type { LoadedTool } from '../src/runtime/tool-process.js';
import { Runner, type RunnerDeps } from '../src/runtime/runner.js';
import { defineTool, type ToolDefinition } from '../src/runtime/tool-runtime.js';
import { parseWorkflowFile } from '../src/runtime/workflow-file.js';

// ---------- test-local stubs ----------

class MemoryRunStore {
  readonly events = new Map<string, RunEvent[]>();
  readonly summaries = new Map<string, RunSummary>();
  readonly parked = new Map<string, ParkedAsk>();
  readonly answered = new Map<string, unknown>();

  async append(runId: string, event: RunEvent): Promise<void> {
    const list = this.events.get(runId) ?? [];
    list.push(event);
    this.events.set(runId, list);
  }
  async read(runId: string): Promise<RunEvent[]> {
    return [...(this.events.get(runId) ?? [])];
  }
  async list(filter?: RunFilter): Promise<RunSummary[]> {
    let out = [...this.summaries.values()];
    if (filter?.kind !== undefined) out = out.filter((s) => s.kind === filter.kind);
    if (filter?.status !== undefined) out = out.filter((s) => s.status === filter.status);
    if (filter?.limit !== undefined) out = out.slice(0, filter.limit);
    return out;
  }
  async put(summary: RunSummary): Promise<void> {
    this.summaries.set(summary.runId, { ...summary });
  }
  async get(runId: string): Promise<RunSummary | null> {
    return this.summaries.get(runId) ?? null;
  }
  async park(ask: ParkedAsk): Promise<void> {
    this.parked.set(ask.askId, ask);
  }
  async ask(askId: string): Promise<ParkedAsk | null> {
    return this.parked.get(askId) ?? null;
  }
  async asks(filter?: { runId?: string; pending?: boolean }): Promise<ParkedAsk[]> {
    let out = [...this.parked.values()];
    if (filter?.runId !== undefined) out = out.filter((a) => a.runId === filter.runId);
    if (filter?.pending === true) out = out.filter((a) => !this.answered.has(a.askId));
    return out;
  }
  async consume(askId: string, answer: unknown): Promise<ConsumeResult> {
    if (this.answered.has(askId)) return 'already_answered';
    this.answered.set(askId, answer);
    return 'consumed';
  }
}

class StubClients implements ClientsHost {
  readonly calls: [string, string, unknown][] = [];
  constructor(private readonly rows: string[]) {}
  describe(): ClientRow[] {
    return this.rows.map((row) => ({ row, methods: [] }));
  }
  async call(row: string, method: string, args: unknown): Promise<unknown> {
    this.calls.push([row, method, args]);
    return { ok: true, row, method };
  }
}

class ScriptedModel implements ModelProvider {
  readonly requests: ModelRequest[] = [];
  constructor(private readonly turns: ModelTurn[]) {}
  async complete(req: ModelRequest): Promise<ModelTurn> {
    this.requests.push(req);
    const turn = this.turns.shift();
    if (turn === undefined) throw new Error('model script exhausted');
    return turn;
  }
}

interface HarnessOpts {
  registry: KindRegistry;
  users?: Record<string, string[]>;
  revoked?: string[];
  clientRows?: string[];
  model?: ModelProvider;
  store?: MemoryRunStore;
  now?: () => number;
  readFile?: RunnerDeps['readFile'];
  listFiles?: RunnerDeps['listFiles'];
}

function harness(opts: HarnessOpts) {
  const store = opts.store ?? new MemoryRunStore();
  const users = opts.users ?? { alice: ['qa'], bob: [] };
  const revoked = opts.revoked ?? [];
  const clients = new StubClients(opts.clientRows ?? ['ci']);
  const identity: IdentityHost = {
    async resolveScopes(id) {
      return new Set(users[id] ?? []);
    },
    async isRevoked(id) {
      return revoked.includes(id);
    },
  };
  const deps: RunnerDeps = {
    registry: opts.registry,
    hosts: {
      identity,
      clients,
      model:
        opts.model ??
        ({
          async complete() {
            throw new Error('no model scripted for this test');
          },
        } satisfies ModelProvider),
      runs: store,
    },
    resolveScopes: async (principal: string) => new Set(users[principal.split(':')[1]!] ?? []),
    readFile: opts.readFile ?? (async () => null),
    listFiles: opts.listFiles ?? (async () => []),
    loadCatalog: async () => seedCatalog(),
    askDefaultExpiryMs: 60_000,
  };
  if (opts.now !== undefined) deps.now = opts.now;
  return { runner: new Runner(deps), store, clients, deps };
}

// ---------- fixtures ----------

// The runner's own logic is what these tests weigh, so the tool is held
// in-process here; the process boundary has its own tests in tools.test.ts.
function routeKind(uri: string, def: ToolDefinition): Kind {
  const tool: LoadedTool = {
    name: def.name,
    description: def.description,
    scope: def.scope,
    clients: def.clients,
    inputSchema: z.toJSONSchema(def.input),
    parse: async (input) => {
      const parsed = def.input.safeParse(input);
      return parsed.success ? { success: true, data: parsed.data } : { success: false, message: parsed.error.message };
    },
    run: (input, ctx) => def.run(input, ctx),
  };
  return { type: 'route', uri, scope: [def.scope], description: def.description, tool };
}

function workflowKind(uri: string, name: string, yaml: string): Kind {
  const { workflow, errors } = parseWorkflowFile(`qa/workflows/${name}.yaml`, yaml);
  if (workflow === null) throw new Error(`bad workflow fixture: ${JSON.stringify(errors)}`);
  return { type: 'workflow', uri, scope: workflow.scope, description: workflow.description, workflow };
}

const releaseTool = defineTool({
  name: 'release',
  description: 'Release an order.',
  scope: 'qa',
  clients: ['ci'],
  input: z.object({
    orderId: z.string(),
    amount: z.number().optional(),
    decision: z.string().optional(),
  }),
  async run(input, ctx) {
    const res = await ctx.clients['ci']!('release.create', input);
    ctx.log('release issued');
    return { released: true, res };
  },
});

const lookupTool = defineTool({
  name: 'order-lookup',
  description: 'Look an order up.',
  scope: 'qa',
  clients: [],
  input: z.object({ orderId: z.string() }),
  async run(input) {
    return { orderId: (input as { orderId: string }).orderId, total: 42 };
  },
});

const APPROVAL_YAML = `
name: approval
description: Ask a human, then release.
scope: [qa]
inputs:
  orderId: { type: string }
steps:
  approve:
    ask:
      humanOnly: true
      answerScope: [qa]
      schema:
        type: object
        properties:
          decision: { enum: [approve, reject] }
        required: [decision]
  execute:
    route: qa://release
    with:
      orderId: \${{ inputs.orderId }}
      decision: \${{ steps.approve.answer.decision }}
    depends: [approve]
`;

const RECOMMEND_YAML = `
name: recommend
description: Recommend a release amount.
scope: [qa]
inputs:
  orderId: { type: string }
steps:
  recommend:
    agent:
      model: { pinned: 'anthropic:claude-sonnet-5-5', reason: fixture }
      prompt: Recommend a release amount for order \${{ inputs.orderId }}.
      tools: [qa://order-lookup]
      output:
        type: json_schema
        schema:
          type: object
          properties:
            amount: { type: number }
          required: [amount]
`;

function qaRegistry(): KindRegistry {
  const registry = new KindRegistry();
  registry.register(routeKind('qa://release', releaseTool));
  registry.register(routeKind('qa://order-lookup', lookupTool));
  registry.register(workflowKind('qa://approval', 'approval', APPROVAL_YAML));
  registry.register(workflowKind('qa://recommend', 'recommend', RECOMMEND_YAML));
  return registry;
}

const eventTypes = (store: MemoryRunStore, runId: string): string[] =>
  (store.events.get(runId) ?? []).map((e) => e.type);

function thrownCode(fn: () => unknown): string | undefined {
  try {
    fn();
    return undefined;
  } catch (e) {
    return (e as { code?: string }).code;
  }
}

// ---------- KindRegistry ----------

describe('KindRegistry', () => {
  it('registers, gets, and refuses a duplicate uri as tool_collision', () => {
    const registry = new KindRegistry();
    registry.register(routeKind('qa://release', releaseTool));
    expect(registry.get('qa://release')?.type).toBe('route');
    expect(registry.get('qa://nope')).toBeNull();
    expect(thrownCode(() => registry.register(routeKind('qa://release', releaseTool)))).toBe(
      'tool_collision',
    );
  });

  it('replaceAll swaps the whole table atomically', () => {
    const registry = new KindRegistry();
    registry.register(routeKind('qa://release', releaseTool));
    registry.replaceAll([routeKind('qa://order-lookup', lookupTool)]);
    expect(registry.get('qa://release')).toBeNull();
    expect(registry.all().map((k) => k.uri)).toEqual(['qa://order-lookup']);
    expect(
      thrownCode(() =>
        registry.replaceAll([
          routeKind('qa://release', releaseTool),
          routeKind('qa://release', releaseTool),
        ]),
      ),
    ).toBe('tool_collision');
    // the failed swap left the old table in place
    expect(registry.all().map((k) => k.uri)).toEqual(['qa://order-lookup']);
  });
});

// ---------- dispatch: pre-run failures ----------

describe('dispatch pre-run failures', () => {
  it('scope_denied before a run exists: synthetic runId, zero events', async () => {
    const { runner, store } = harness({ registry: qaRegistry() });
    const result = await runner.dispatch('qa://release', { orderId: 'o-1' }, 'user:bob');
    expect(result.status).toBe('failed');
    if (result.status !== 'failed') throw new Error('unreachable');
    expect(result.error.code).toBe('scope_denied');
    expect(result.error.hint).not.toBe('');
    expect(store.events.size).toBe(0);
    expect(store.summaries.size).toBe(0);
  });

  it('unknown kind and invalid principal fail the same way', async () => {
    const { runner, store } = harness({ registry: qaRegistry() });
    const unknown = await runner.dispatch('qa://nope', {}, 'user:alice');
    expect(unknown).toMatchObject({ status: 'failed', error: { code: 'unknown_kind' } });
    const bad = await runner.dispatch('qa://release', {}, 'wizard:merlin');
    expect(bad).toMatchObject({ status: 'failed', error: { code: 'invalid_principal' } });
    expect(store.events.size).toBe(0);
  });

  it('a revoked user is the empty scope set, not an error', async () => {
    const { runner } = harness({ registry: qaRegistry(), revoked: ['alice'] });
    const result = await runner.dispatch('qa://release', { orderId: 'o-1' }, 'user:alice');
    expect(result).toMatchObject({ status: 'failed', error: { code: 'scope_denied' } });
  });

  it('workflow input is checked against the declared inputs before any event is written', async () => {
    const { runner, store } = harness({ registry: qaRegistry() });
    const missing = await runner.dispatch('qa://approval', {}, 'user:alice');
    expect(missing).toMatchObject({ status: 'failed', error: { code: 'invalid_input' } });
    if (missing.status !== 'failed') throw new Error('unreachable');
    expect(missing.error.message).toContain('$.orderId: required');
    expect(missing.error.hint).toContain('inputs:');

    const mistyped = await runner.dispatch('qa://approval', { orderId: 7 }, 'user:alice');
    expect(mistyped).toMatchObject({ status: 'failed', error: { code: 'invalid_input' } });
    const scalar = await runner.dispatch('qa://approval', 'o-1', 'user:alice');
    expect(scalar).toMatchObject({ status: 'failed', error: { code: 'invalid_input' } });
    expect(store.events.size).toBe(0);
    expect(store.summaries.size).toBe(0);

    // undeclared keys pass through: the validator knows no additionalProperties
    const extra = await runner.dispatch('qa://approval', { orderId: 'o-1', note: 'x' }, 'user:alice');
    expect(extra.status).toBe('waiting');
  });
});

// ---------- routes ----------

describe('route dispatch', () => {
  it('golden path: events in order, client.call recorded, summary done', async () => {
    const { runner, store, clients } = harness({ registry: qaRegistry() });
    const result = await runner.dispatch('qa://release', { orderId: 'o-1' }, 'user:alice');
    expect(result.status).toBe('done');
    if (result.status !== 'done') throw new Error('unreachable');
    expect(result.output).toMatchObject({ released: true });

    const types = eventTypes(store, result.runId);
    expect(types.slice(0, 2)).toEqual(['run.started', 'step.started']);
    expect(types[types.length - 1]).toBe('run.finished');
    const events = store.events.get(result.runId)!;
    const clientCall = events.find((e) => e.type === 'client.call' && e.data['row'] === 'ci');
    expect(clientCall?.data).toMatchObject({ step: 'run', tool: 'qa://release', method: 'release.create' });
    expect(events.some((e) => e.type === 'tool.log' && e.data['log'] === 'release issued')).toBe(true);
    expect(clients.calls).toEqual([['ci', 'release.create', { orderId: 'o-1' }]]);
    expect(store.summaries.get(result.runId)).toMatchObject({ status: 'done', kind: 'qa://release' });
  });

  it('invalid input fails without starting a run', async () => {
    const { runner, store } = harness({ registry: qaRegistry() });
    const result = await runner.dispatch('qa://release', { orderId: 7 }, 'user:alice');
    expect(result).toMatchObject({ status: 'failed', error: { code: 'invalid_input' } });
    expect(store.events.size).toBe(0);
  });

  it('a declared client row the host does not describe fails at call time', async () => {
    const ghostTool = defineTool({
      name: 'ghost',
      description: 'Calls a door the host never opened.',
      scope: 'qa',
      clients: ['mail'],
      input: z.object({}),
      async run(_input, ctx) {
        return ctx.clients['mail']!('send', {});
      },
    });
    const registry = qaRegistry();
    registry.register(routeKind('qa://ghost', ghostTool));
    const { runner, store } = harness({ registry }); // host describes only 'ci'
    const result = await runner.dispatch('qa://ghost', {}, 'user:alice');
    expect(result).toMatchObject({ status: 'failed', error: { code: 'client_not_allowlisted' } });
    expect(eventTypes(store, result.runId)).toContain('step.failed');
    expect(store.summaries.get(result.runId)?.status).toBe('failed');
  });

  it('an undeclared row simply is not present in ctx.clients', async () => {
    const introspect = defineTool({
      name: 'introspect',
      description: 'Reports its own doors.',
      scope: 'qa',
      clients: ['ci'],
      input: z.object({}),
      async run(_input, ctx) {
        return { doors: Object.keys(ctx.clients) };
      },
    });
    const registry = qaRegistry();
    registry.register(routeKind('qa://introspect', introspect));
    const { runner } = harness({ registry, clientRows: ['ci', 'mail'] });
    const result = await runner.dispatch('qa://introspect', {}, 'user:alice');
    expect(result).toMatchObject({ status: 'done', output: { doors: ['ci'] } });
  });
});

// ---------- workflows: ask, resume, restart survival ----------

describe('workflow asks', () => {
  it('parks at the ask, then a FRESH runner over the same store resumes to done', async () => {
    const store = new MemoryRunStore();
    const first = harness({ registry: qaRegistry(), store });
    const parked = await first.runner.dispatch('qa://approval', { orderId: 'o-1' }, 'user:alice');
    expect(parked.status).toBe('waiting');
    if (parked.status !== 'waiting') throw new Error('unreachable');
    expect(parked.ask).toMatchObject({ step: 'approve', answerScope: ['qa'], humanOnly: true });
    expect(store.summaries.get(parked.runId)?.status).toBe('waiting');
    expect(eventTypes(store, parked.runId)).toContain('ask.parked');

    // a user without the answerScope is refused; the ask stays pending
    await expect(first.runner.resume(parked.ask.askId, { decision: 'approve' }, 'user:bob'))
      .rejects.toMatchObject({ code: 'scope_denied' });
    // a system principal on a humanOnly ask is refused
    await expect(first.runner.resume(parked.ask.askId, { decision: 'approve' }, 'system:cron'))
      .rejects.toMatchObject({ code: 'human_resume_only' });
    // so is a machine surface wearing the right user's name
    await expect(
      first.runner.resume(parked.ask.askId, { decision: 'approve' }, 'user:alice', { via: 'machine' }),
    ).rejects.toMatchObject({ code: 'human_resume_only' });
    // an invalid answer is refused and does NOT consume
    await expect(first.runner.resume(parked.ask.askId, { decision: 'maybe' }, 'user:alice'))
      .rejects.toMatchObject({ code: 'invalid_input' });
    expect(store.answered.size).toBe(0);

    // restart-survival proof: a brand-new Runner, nothing but the store shared
    const second = harness({ registry: qaRegistry(), store });
    const done = await second.runner.resume(parked.ask.askId, { decision: 'approve' }, 'user:alice');
    expect(done.status).toBe('done');
    if (done.status !== 'done') throw new Error('unreachable');
    expect(done.runId).toBe(parked.runId);
    expect(done.output).toMatchObject({ released: true });
    // the route step received both the input and the answer, via replay
    expect(second.clients.calls).toEqual([
      ['ci', 'release.create', { orderId: 'o-1', decision: 'approve' }],
    ]);
    const types = eventTypes(store, parked.runId);
    expect(types).toContain('ask.answered');
    expect(types[types.length - 1]).toBe('run.finished');
    expect(store.summaries.get(parked.runId)?.status).toBe('done');

    // double resume: the first valid answer won
    await expect(second.runner.resume(parked.ask.askId, { decision: 'reject' }, 'user:alice'))
      .rejects.toMatchObject({ code: 'already_answered' });
  });

  it('a delegation lets a machine wearing the grantor answer: that step, until that date, never a system principal', async () => {
    const registry = qaRegistry();
    const delegation: Delegation = {
      path: 'qa/delegations/alice.yaml',
      from: 'alice',
      untilMs: 30_000,
      asks: [{ kind: 'qa://approval', step: 'approve' }],
    };
    registry.replaceAll(registry.all(), [delegation]);
    let t = 0;
    const { runner, store } = harness({ registry, now: () => t });

    const parked = await runner.dispatch('qa://approval', { orderId: 'o-1' }, 'user:alice');
    if (parked.status !== 'waiting') throw new Error('expected waiting');
    expect((await runner.asks('user:alice'))[0]).toMatchObject({ askId: parked.ask.askId, delegated: true });

    // The delegation lifts the SURFACE check only: a system principal is
    // still not a human, and a machine wearing a user without one is refused.
    await expect(runner.resume(parked.ask.askId, { decision: 'approve' }, 'system:cron'))
      .rejects.toMatchObject({ code: 'human_resume_only' });
    await expect(
      runner.resume(parked.ask.askId, { decision: 'approve' }, 'user:bob', { via: 'machine' }),
    ).rejects.toMatchObject({ code: 'human_resume_only' });

    const done = await runner.resume(parked.ask.askId, { decision: 'approve' }, 'user:alice', { via: 'machine' });
    expect(done.status).toBe('done');
    const answered = store.events.get(parked.runId)!.find((e) => e.type === 'ask.answered')!;
    expect(answered.data).toMatchObject({
      principal: 'user:alice',
      via: 'machine',
      delegation: 'qa/delegations/alice.yaml',
    });

    // Past `until`, the same file grants nothing; the inbox says so.
    t = 30_000;
    const later = await runner.dispatch('qa://approval', { orderId: 'o-2' }, 'user:alice');
    if (later.status !== 'waiting') throw new Error('expected waiting');
    expect((await runner.asks('user:alice'))[0]).toMatchObject({ askId: later.ask.askId, delegated: false });
    await expect(
      runner.resume(later.ask.askId, { decision: 'approve' }, 'user:alice', { via: 'machine' }),
    ).rejects.toMatchObject({ code: 'human_resume_only' });
    const human = await runner.resume(later.ask.askId, { decision: 'approve' }, 'user:alice');
    expect(human.status).toBe('done');
    expect(store.events.get(later.runId)!.find((e) => e.type === 'ask.answered')!.data).toMatchObject({
      via: 'human',
    });
  });

  it('an expired ask fails the run closed, via the injected clock', async () => {
    let t = 0;
    const { runner, store } = harness({ registry: qaRegistry(), now: () => t });
    const parked = await runner.dispatch('qa://approval', { orderId: 'o-1' }, 'user:alice');
    if (parked.status !== 'waiting') throw new Error('expected waiting');
    expect(parked.ask.expiresAt).toBe(new Date(60_000).toISOString());

    t = 60_001;
    const result = await runner.resume(parked.ask.askId, { decision: 'approve' }, 'user:alice');
    expect(result).toMatchObject({ status: 'expired', error: { code: 'ask_expired' } });
    expect(result.status === 'expired' && result.error.hint).not.toBe('');
    const types = eventTypes(store, parked.runId);
    expect(types).toContain('ask.expired');
    expect(types).toContain('step.failed');
    expect(store.summaries.get(parked.runId)?.status).toBe('expired');
  });

  it('the inbox: live asks the caller holds the answerScope for, soonest-expiring first', async () => {
    const registry = qaRegistry();
    registry.register(
      workflowKind(
        'qa://quick',
        'quick',
        APPROVAL_YAML.replace('name: approval', 'name: quick').replace(
          'humanOnly: true',
          'humanOnly: true\n      expiresAfter: 30s',
        ),
      ),
    );
    let t = 0;
    const { runner } = harness({ registry, now: () => t });
    const slow = await runner.dispatch('qa://approval', { orderId: 'o-1' }, 'user:alice');
    const quick = await runner.dispatch('qa://quick', { orderId: 'o-2' }, 'user:alice');
    if (slow.status !== 'waiting' || quick.status !== 'waiting') throw new Error('expected waiting');

    // parked second, listed first: it expires sooner
    expect((await runner.asks('user:alice')).map((a) => a.askId)).toEqual([
      quick.ask.askId,
      slow.ask.askId,
    ]);
    expect(await runner.asks('user:bob')).toEqual([]);
    expect(await runner.asks('system:cron')).toEqual([]); // scopes filter the inbox, not humanOnly

    t = 30_000; // quick is due; nothing has swept it yet, and the inbox still drops it
    expect((await runner.asks('user:alice')).map((a) => a.askId)).toEqual([slow.ask.askId]);
    await runner.resume(slow.ask.askId, { decision: 'approve' }, 'user:alice');
    expect(await runner.asks('user:alice')).toEqual([]);
  });

  it('expireSweep expires every due ask and counts them', async () => {
    let t = 0;
    const { runner, store } = harness({ registry: qaRegistry(), now: () => t });
    const a = await runner.dispatch('qa://approval', { orderId: 'o-1' }, 'user:alice');
    const b = await runner.dispatch('qa://approval', { orderId: 'o-2' }, 'user:alice');
    if (a.status !== 'waiting' || b.status !== 'waiting') throw new Error('expected waiting');

    expect(await runner.expireSweep()).toBe(0); // nothing due yet
    t = 120_000;
    expect(await runner.expireSweep()).toBe(2);
    expect(store.summaries.get(a.runId)?.status).toBe('expired');
    expect(store.summaries.get(b.runId)?.status).toBe('expired');
    expect(await runner.expireSweep()).toBe(0); // consumed — never expires twice
  });
});

// ---------- agent steps ----------

describe('agent steps', () => {
  it('golden path: reads a file, calls a tool, outputs valid JSON', async () => {
    const reads: [string[], string][] = [];
    const model = new ScriptedModel([
      { kind: 'tool_call', uri: 'engine://read', input: { path: 'qa/release-policy.md' } },
      { kind: 'tool_call', uri: 'qa://order-lookup', input: { orderId: 'o-1' } },
      { kind: 'output', output: { amount: 21 } },
    ]);
    const { runner, store } = harness({
      registry: qaRegistry(),
      model,
      readFile: async (scopes: ScopeSet, rel: string) => {
        reads.push([[...scopes], rel]);
        return 'releases up to 100';
      },
    });
    const result = await runner.dispatch('qa://recommend', { orderId: 'o-1' }, 'user:alice');
    expect(result).toMatchObject({ status: 'done', output: { amount: 21 } });

    // the read ran at the run's scopes
    expect(reads).toEqual([[['qa'], 'qa/release-policy.md']]);
    // the model saw the fixed toolbox: the step's route plus the built-ins
    expect(model.requests[0]!.tools!.map((tool) => tool.uri)).toEqual([
      'qa://order-lookup',
      'engine://read',
      'engine://list',
      'engine://search',
    ]);
    expect(model.requests[0]!.messages[0]).toEqual({ role: 'user', content: expect.stringContaining('order o-1') });
    // each call came back as the model's own turn, then its result in the tool role
    expect(model.requests[2]!.messages.slice(1)).toEqual([
      { role: 'assistant', turn: { kind: 'tool_call', uri: 'engine://read', input: { path: 'qa/release-policy.md' }, callId: 'call-1' } },
      { role: 'tool', callId: 'call-1', uri: 'engine://read', content: '"releases up to 100"', isError: false },
      { role: 'assistant', turn: { kind: 'tool_call', uri: 'qa://order-lookup', input: { orderId: 'o-1' }, callId: 'call-2' } },
      { role: 'tool', callId: 'call-2', uri: 'qa://order-lookup', content: expect.stringContaining('"total":42'), isError: false },
    ]);

    const types = eventTypes(store, (result as { runId: string }).runId);
    expect(types.filter((tp) => tp === 'agent.model_call')).toHaveLength(3);
    // the log says what the model asked for, not only which tool it used
    const firstCall = store.events.get((result as { runId: string }).runId)!.find((e) => e.type === 'agent.model_call')!;
    expect(firstCall.data).toMatchObject({ uri: 'engine://read', input: { path: 'qa/release-policy.md' } });
    expect(types).toContain('step.output');
  });

  it('several calls in one turn run in order and spend one turn: each result goes back under its own call', async () => {
    const model = new ScriptedModel([
      {
        kind: 'tool_call',
        uri: 'engine://read',
        input: { path: 'qa/release-policy.md' },
        more: [{ uri: 'qa://order-lookup', input: { orderId: 'o-1' } }, { uri: 'engine://read', input: { path: 'qa/missing.md' } }],
      },
      { kind: 'output', output: { amount: 21 } },
    ]);
    const { runner, store } = harness({
      registry: qaRegistry(),
      model,
      readFile: async (_scopes: ScopeSet, rel: string) => (rel === 'qa/release-policy.md' ? 'releases up to 100' : null),
    });
    const result = await runner.dispatch('qa://recommend', { orderId: 'o-1' }, 'user:alice');
    expect(result).toMatchObject({ status: 'done', output: { amount: 21 } });

    expect(model.requests).toHaveLength(2);
    expect(model.requests[1]!.messages.slice(2)).toEqual([
      { role: 'tool', callId: 'call-1', uri: 'engine://read', content: '"releases up to 100"', isError: false },
      { role: 'tool', callId: 'call-1-2', uri: 'qa://order-lookup', content: expect.stringContaining('"total":42'), isError: false },
      { role: 'tool', callId: 'call-1-3', uri: 'engine://read', content: expect.stringContaining('invalid_input'), isError: true },
    ]);
    const logged = store.events.get((result as { runId: string }).runId)!.find((e) => e.type === 'agent.model_call')!;
    expect(logged.data).toMatchObject({
      uri: 'engine://read',
      more: [{ uri: 'qa://order-lookup', input: { orderId: 'o-1' } }, { uri: 'engine://read', input: { path: 'qa/missing.md' } }],
    });
  });

  it('invalid output retries ONCE with the validation error, then fails', async () => {
    const model = new ScriptedModel([
      { kind: 'output', output: { amount: 'a lot' } },
      { kind: 'output', output: { reason: 'still wrong' } },
    ]);
    const { runner, store } = harness({ registry: qaRegistry(), model });
    const result = await runner.dispatch('qa://recommend', { orderId: 'o-1' }, 'user:alice');
    expect(result).toMatchObject({ status: 'failed', error: { code: 'invalid_input' } });

    expect(model.requests).toHaveLength(2);
    const retryMsg = model.requests[1]!.messages[model.requests[1]!.messages.length - 1]!;
    if (retryMsg.role !== 'user') throw new Error('the retry is a user message');
    expect(retryMsg.content).toContain('did not match the required schema');
    expect(retryMsg.content).toContain('$.amount');
    expect(store.summaries.get((result as { runId: string }).runId)?.status).toBe('failed');
  });

  it('a tool call to a workflow uri fails the step: no agent reaches another agent', async () => {
    const model = new ScriptedModel([
      { kind: 'tool_call', uri: 'qa://approval', input: { orderId: 'o-1' } },
    ]);
    const { runner } = harness({ registry: qaRegistry(), model });
    const result = await runner.dispatch('qa://recommend', { orderId: 'o-1' }, 'user:alice');
    expect(result).toMatchObject({ status: 'failed', error: { code: 'agent_tools_not_route' } });
  });

  it('the 8-turn cap fails the step with a hint naming the cap', async () => {
    const model = new ScriptedModel(
      Array.from({ length: 8 }, (): ModelTurn => ({
        kind: 'tool_call',
        uri: 'qa://order-lookup',
        input: { orderId: 'o-1' },
      })),
    );
    const { runner } = harness({ registry: qaRegistry(), model });
    const result = await runner.dispatch('qa://recommend', { orderId: 'o-1' }, 'user:alice');
    expect(result.status).toBe('failed');
    if (result.status !== 'failed') throw new Error('unreachable');
    expect(result.error.code).toBe('invalid_input');
    expect(result.error.message).toContain('8-turn cap');
  });

  it('a step out of budget is told to answer, and its answer stands: the work is not thrown away', async () => {
    const budgeted = (budget: string): KindRegistry => {
      const registry = new KindRegistry();
      registry.register(routeKind('qa://order-lookup', lookupTool));
      registry.register(
        workflowKind('qa://recommend', 'recommend', RECOMMEND_YAML.replace('      tools:', `      budget: ${budget}\n      tools:`)),
      );
      return registry;
    };
    const lookup: ModelTurn = { kind: 'tool_call', uri: 'qa://order-lookup', input: { orderId: 'o-1' } };

    // turns: the second of two is the last
    const byTurns = new ScriptedModel([lookup, { kind: 'output', output: { amount: 7 } }]);
    const first = harness({ registry: budgeted('{ turns: 2 }'), model: byTurns });
    expect(await first.runner.dispatch('qa://recommend', { orderId: 'o-1' }, 'user:alice')).toMatchObject({
      status: 'done',
      output: { amount: 7 },
    });
    expect(byTurns.requests[0]!.toolChoice).toBeUndefined();
    expect(byTurns.requests[1]!.toolChoice).toBe('none');
    expect(byTurns.requests[1]!.messages.at(-1)).toEqual({
      role: 'user',
      content: expect.stringContaining('reached its budget'),
    });

    // tokens: what the provider reports is what is spent, and it is on the run
    const byTokens = new ScriptedModel([
      { ...lookup, usage: { inputTokens: 900, outputTokens: 200 } },
      { kind: 'output', output: { amount: 7 }, usage: { inputTokens: 1200, outputTokens: 40 } },
    ]);
    const second = harness({ registry: budgeted('{ tokens: 1000 }'), model: byTokens });
    const done = await second.runner.dispatch('qa://recommend', { orderId: 'o-1' }, 'user:alice');
    expect(done.status).toBe('done');
    expect(byTokens.requests[1]!.toolChoice).toBe('none');
    const calls = second.store.events.get(done.runId)!.filter((e) => e.type === 'agent.model_call');
    expect(calls.map((e) => e.data['usage'])).toEqual([
      { inputTokens: 900, outputTokens: 200 },
      { inputTokens: 1200, outputTokens: 40 },
    ]);

    // told to answer, it calls a tool anyway: that is the failure
    const stubborn = new ScriptedModel([{ ...lookup, usage: { inputTokens: 900, outputTokens: 200 } }, lookup]);
    const third = harness({ registry: budgeted('{ tokens: 1000 }'), model: stubborn });
    const failed = await third.runner.dispatch('qa://recommend', { orderId: 'o-1' }, 'user:alice');
    expect(failed).toMatchObject({ status: 'failed', error: { code: 'invalid_input' } });
    if (failed.status !== 'failed') throw new Error('unreachable');
    expect(failed.error.message).toContain('1000-token budget');
  });

  it('list and search see what the run may see; a read that misses is an error naming list, not a null', async () => {
    const files: Record<string, string> = {
      'qa/release-policy.md': 'Ship only when critical suites are green.',
      'qa/extracted/test-reports/runs/2118.md': 'suite checkout: FAILING\nsuite login: green',
      'qa/extracted/test-reports/runs/2119.md': 'suite checkout: green',
    };
    const model = new ScriptedModel([
      { kind: 'tool_call', uri: 'engine://read', input: { path: 'qa/extracted/test-reports/latest.md' } },
      { kind: 'tool_call', uri: 'engine://list', input: { prefix: 'qa/extracted/test-reports/' } },
      { kind: 'tool_call', uri: 'engine://search', input: { query: 'failing' } },
      { kind: 'output', output: { amount: 0 } },
    ]);
    const seenScopes: string[][] = [];
    const { runner } = harness({
      registry: qaRegistry(),
      model,
      readFile: async (_scopes, rel) => files[rel] ?? null,
      listFiles: async (scopes) => {
        seenScopes.push([...scopes]);
        return Object.keys(files);
      },
    });
    const result = await runner.dispatch('qa://recommend', { orderId: 'o-1' }, 'user:alice');
    expect(result.status).toBe('done');
    expect(seenScopes).toEqual([['qa'], ['qa']]);

    const results = model.requests[3]!.messages.filter((m) => m.role === 'tool');
    expect(results[0]).toMatchObject({ isError: true });
    expect(JSON.parse(results[0]!.content)).toMatchObject({ code: 'invalid_input', hint: expect.stringContaining('engine://list') });
    expect(JSON.parse(results[1]!.content)).toEqual({
      paths: ['qa/extracted/test-reports/runs/2118.md', 'qa/extracted/test-reports/runs/2119.md'],
    });
    expect(JSON.parse(results[2]!.content)).toEqual({
      hits: [{ path: 'qa/extracted/test-reports/runs/2118.md', line: 1, text: 'suite checkout: FAILING' }],
      truncated: false,
    });
  });
});

// ---------- idempotency ----------

describe('idempotency', () => {
  it('same kind + key + input returns the prior run without re-executing', async () => {
    const { runner, clients } = harness({ registry: qaRegistry() });
    const first = await runner.dispatch('qa://release', { orderId: 'o-1' }, 'user:alice', {
      idempotencyKey: 'k1',
    });
    expect(first.status).toBe('done');
    expect(clients.calls).toHaveLength(1);

    const again = await runner.dispatch('qa://release', { orderId: 'o-1' }, 'user:alice', {
      idempotencyKey: 'k1',
    });
    expect(again.runId).toBe(first.runId);
    expect(again).toMatchObject({ status: 'done', output: { released: true } });
    expect(clients.calls).toHaveLength(1); // not re-executed

    // same key, different input → a fresh run (same kind + input + key or nothing)
    const different = await runner.dispatch('qa://release', { orderId: 'o-2' }, 'user:alice', {
      idempotencyKey: 'k1',
    });
    expect(different.runId).not.toBe(first.runId);
    expect(clients.calls).toHaveLength(2);
  });

  it('a waiting prior run comes back as the same parked ask', async () => {
    const { runner } = harness({ registry: qaRegistry() });
    const first = await runner.dispatch('qa://approval', { orderId: 'o-1' }, 'user:alice', {
      idempotencyKey: 'k2',
    });
    if (first.status !== 'waiting') throw new Error('expected waiting');
    const again = await runner.dispatch('qa://approval', { orderId: 'o-1' }, 'user:alice', {
      idempotencyKey: 'k2',
    });
    expect(again.status).toBe('waiting');
    if (again.status !== 'waiting') throw new Error('unreachable');
    expect(again.runId).toBe(first.runId);
    expect(again.ask.askId).toBe(first.ask.askId);
  });
});

// ---------- cancel ----------

describe('cancel', () => {
  it('the run principal cancels a waiting run; a stranger without scopes cannot', async () => {
    const { runner, store } = harness({ registry: qaRegistry() });
    const parked = await runner.dispatch('qa://approval', { orderId: 'o-1' }, 'user:alice');
    if (parked.status !== 'waiting') throw new Error('expected waiting');

    await expect(runner.cancel(parked.runId, 'user:bob')).rejects.toMatchObject({
      code: 'scope_denied',
    });
    await runner.cancel(parked.runId, 'user:alice');
    expect(store.summaries.get(parked.runId)?.status).toBe('cancelled');
    expect(eventTypes(store, parked.runId)[eventTypes(store, parked.runId).length - 1]).toBe(
      'run.finished',
    );
    await expect(runner.cancel('nope', 'user:alice')).rejects.toMatchObject({
      code: 'run_not_found',
    });
  });

  it('a user holding the kind scopes may cancel someone else run', async () => {
    const { runner, store } = harness({
      registry: qaRegistry(),
      users: { alice: ['qa'], boss: ['qa'] },
    });
    const parked = await runner.dispatch('qa://approval', { orderId: 'o-1' }, 'user:alice');
    if (parked.status !== 'waiting') throw new Error('expected waiting');
    await runner.cancel(parked.runId, 'user:boss');
    expect(store.summaries.get(parked.runId)?.status).toBe('cancelled');
  });
});

// ---------- list ----------

describe('list', () => {
  it('shrinks with scopes: visible = callable, always', async () => {
    const publicTool = defineTool({
      name: 'ping',
      description: 'Anyone may ping.',
      scope: 'public',
      clients: [],
      input: z.object({}),
      async run() {
        return 'pong';
      },
    });
    const registry = qaRegistry();
    // a kind whose requirement is empty — anyone can dispatch it
    registry.register({
      type: 'route',
      uri: 'qa://ping',
      scope: [],
      description: publicTool.description,
      tool: publicTool,
    });
    const { runner } = harness({ registry });

    const alice = await runner.list('user:alice');
    expect(alice.map((k) => k.uri).sort()).toEqual([
      'qa://approval',
      'qa://order-lookup',
      'qa://ping',
      'qa://recommend',
      'qa://release',
    ]);

    const bob = await runner.list('user:bob');
    expect(bob.map((k) => k.uri)).toEqual(['qa://ping']);

    const system = await runner.list('system:cron');
    expect(system.map((k) => k.uri)).toEqual(['qa://ping']);
  });
});
