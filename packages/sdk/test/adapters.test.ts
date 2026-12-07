import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { EngineError } from '../src/errors.js';
import type {
  CallCtx,
  ModelProvider,
  ModelRequest,
  ModelTurn,
  ParkedAsk,
  RunEvent,
  RunSummary,
} from '../src/hosts.js';
import { FileIdentityHost, writeUsersFile } from '../src/adapters/identity-file.js';
import { makeClientsHost, type ClientRows } from '../src/adapters/clients.js';
import { AnthropicModel } from '../src/adapters/model-anthropic.js';
import { OpenRouterModel } from '../src/adapters/model-openrouter.js';
import { routeModels } from '../src/adapters/model-router.js';
import { ScriptedModel } from '../src/adapters/model-scripted.js';
import { FileRunStore } from '../src/adapters/runstore-files.js';

const CTX: CallCtx = { runId: 'r-1', principal: 'user:alice', tool: 'qa://release' };

let tmp: string;
beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'adapters-'));
});
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

const event = (type: RunEvent['type'], ts: string): RunEvent => ({ type, ts, data: {} });
const summary = (runId: string, startedAt: string, over?: Partial<RunSummary>): RunSummary => ({
  runId,
  kind: 'qa://release-approval',
  status: 'running',
  principal: 'user:alice',
  startedAt,
  ...over,
});
const parked = (askId: string, over?: Partial<ParkedAsk>): ParkedAsk => ({
  askId,
  runId: 'run-a',
  step: 'approve',
  schema: { type: 'object' },
  answerScope: ['qa'],
  humanOnly: true,
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  ...over,
});

describe('FileIdentityHost', () => {
  it('resolves scopes from the users file; unknown and revoked deny', async () => {
    const path = await writeUsersFile(join(tmp, 'identity'), [
      { id: 'alice', scopes: ['qa', 'admin'] },
      { id: 'bob', scopes: [] },
      { id: 'eve', scopes: ['qa'], revoked: true },
    ]);
    const host = new FileIdentityHost(path);

    expect(await host.resolveScopes('alice')).toEqual(new Set(['qa', 'admin']));
    expect(await host.resolveScopes('bob')).toEqual(new Set());
    expect(await host.resolveScopes('nobody')).toEqual(new Set());
    expect(await host.resolveScopes('eve')).toEqual(new Set());
    expect(await host.isRevoked('eve')).toBe(true);
    expect(await host.isRevoked('alice')).toBe(false);
    expect(await host.isRevoked('nobody')).toBe(false);
  });

  it('an unreadable file denies instead of throwing', async () => {
    const host = new FileIdentityHost(join(tmp, 'identity', 'missing.json'));
    expect(await host.resolveScopes('alice')).toEqual(new Set());
    expect(await host.isRevoked('alice')).toBe(false);
  });
});

describe('makeClientsHost', () => {
  const calls: unknown[] = [];
  const rows: ClientRows = {
    ci: {
      methods: {
        release: {
          description: 'Release an order.',
          async fn(args) {
            calls.push(args);
            return { released: true };
          },
        },
      },
    },
  };

  it('describes exactly the given shape', () => {
    const host = makeClientsHost(rows);
    expect(host.describe()).toEqual([
      { row: 'ci', methods: [{ name: 'release', description: expect.any(String) }] },
    ]);
  });

  it('refuses unknown rows and methods with client_not_allowlisted', () => {
    const host = makeClientsHost(rows);
    for (const [row, method] of [
      ['nope', 'release'],
      ['ci', 'charge'],
    ] as const) {
      let thrown: unknown;
      try {
        host.call(row, method, {}, CTX);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(EngineError);
      expect((thrown as EngineError).code).toBe('client_not_allowlisted');
    }
  });

  it('routes a listed method to its implementation', async () => {
    calls.length = 0;
    const host = makeClientsHost(rows);
    const args = { orderId: 'ord-1' };
    expect(await host.call('ci', 'release', args, CTX)).toEqual({ released: true });
    expect(calls).toEqual([args]);
  });
});

describe('FileRunStore', () => {
  it('events, summaries, and asks round-trip across instances (restart)', async () => {
    const dir = join(tmp, 'runs-restart');
    const a = new FileRunStore(dir);
    await a.append('run-a', event('run.started', '2026-08-30T10:00:00.000Z'));
    await a.append('run-a', event('step.output', '2026-08-30T10:00:01.000Z'));
    await a.put(summary('run-a', '2026-08-30T10:00:00.000Z'));
    await a.park(parked('ask-a'));

    const b = new FileRunStore(dir); // a fresh process over the same directory
    const events = await b.read('run-a');
    expect(events.map((e) => e.type)).toEqual(['run.started', 'step.output']);
    expect(await b.get('run-a')).toMatchObject({ runId: 'run-a', status: 'running' });
    expect(await b.ask('ask-a')).toMatchObject({ askId: 'ask-a', step: 'approve' });
    expect(await b.asks({ runId: 'run-a', pending: true })).toHaveLength(1);
    expect(await b.consume('ask-a', { decision: 'approve' })).toBe('consumed');

    const c = new FileRunStore(dir); // and the answer survives another restart
    expect(await c.consume('ask-a', { decision: 'reject' })).toBe('already_answered');
    expect(await c.asks({ runId: 'run-a', pending: true })).toHaveLength(0);
  });

  it('lists newest-first with filters', async () => {
    const store = new FileRunStore(join(tmp, 'runs-list'));
    await store.put(summary('run-1', '2026-08-30T09:00:00.000Z', { status: 'done' }));
    await store.put(summary('run-2', '2026-08-30T11:00:00.000Z'));
    await store.put(summary('run-3', '2026-08-30T10:00:00.000Z', { kind: 'qa://release' }));

    expect((await store.list()).map((r) => r.runId)).toEqual(['run-2', 'run-3', 'run-1']);
    expect((await store.list({ status: 'done' })).map((r) => r.runId)).toEqual(['run-1']);
    expect((await store.list({ kind: 'qa://release' })).map((r) => r.runId)).toEqual(['run-3']);
    expect(await store.list({ limit: 2 })).toHaveLength(2);
  });

  it('consume is exactly-once under 5 racers', async () => {
    const store = new FileRunStore(join(tmp, 'runs-race'));
    await store.park(parked('ask-race'));
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((i) => store.consume('ask-race', { decision: 'approve', racer: i })),
    );
    expect(results.filter((r) => r === 'consumed')).toHaveLength(1);
    expect(results.filter((r) => r === 'already_answered')).toHaveLength(4);
  });

  it('an ask past its expiry consumes as expired, never answered', async () => {
    const store = new FileRunStore(join(tmp, 'runs-expiry'));
    await store.park(parked('ask-old', { expiresAt: new Date(Date.now() - 1).toISOString() }));
    expect(await store.consume('ask-old', { decision: 'approve' })).toBe('expired');
    expect(await store.consume('ask-old', { decision: 'approve' })).toBe('expired');
  });

  it('reading an unknown run throws run_not_found', async () => {
    const store = new FileRunStore(join(tmp, 'runs-missing'));
    await expect(store.read('no-such-run')).rejects.toMatchObject({ code: 'run_not_found' });
  });
});

describe('ScriptedModel', () => {
  it('plays its turns in order and throws when exhausted', async () => {
    const turns: ModelTurn[] = [
      { kind: 'tool_call', uri: 'engine://read', input: { path: 'qa/release-policy.md' } },
      { kind: 'output', output: { amount: 100 } },
    ];
    const model = new ScriptedModel(turns);
    const req = { system: '', messages: [] };

    const first = await model.complete(req);
    expect(first).toMatchObject({ kind: 'tool_call', uri: 'engine://read' });
    const second = await model.complete(req);
    if (second.kind !== 'output') throw new Error('expected an output turn');
    expect((second.output as { amount: number }).amount).toBe(100);

    await expect(model.complete(req)).rejects.toMatchObject({ code: 'invalid_input' });
  });
});

// Live adapters over a stubbed fetch: the wire shape each one sends, and
// what each one makes of the reply.
const TOOL_URI = 'qa://approve-release';
const REQ: ModelRequest = {
  model: 'anthropic:claude-sonnet-5',
  system: 'You are the release desk.',
  messages: [
    { role: 'user', content: 'Decide.' },
    { role: 'assistant', turn: { kind: 'tool_call', uri: TOOL_URI, input: { version: '1.4.0' }, callId: 'call-1' } },
    { role: 'tool', callId: 'call-1', uri: TOOL_URI, content: '{"tagged":true}', isError: false },
  ],
  tools: [{ uri: TOOL_URI, description: 'Approve a release.', inputSchema: { type: 'object' } }],
  outputSchema: { type: 'object', properties: { recommendation: { type: 'string' } } },
};

const reply = (status: number, json: unknown): Response =>
  new Response(JSON.stringify(json), {
    status,
    headers: { 'content-type': 'application/json' },
  });

function stubFetch(...replies: Response[]): ReturnType<typeof vi.fn> {
  const fn = vi.fn();
  for (const r of replies) fn.mockResolvedValueOnce(r);
  vi.stubGlobal('fetch', fn);
  return fn;
}

function sentBody(fn: ReturnType<typeof vi.fn>, nth = 0): Record<string, unknown> {
  const init = fn.mock.calls[nth]![1] as RequestInit;
  return JSON.parse(init.body as string) as Record<string, unknown>;
}

function sentHeaders(fn: ReturnType<typeof vi.fn>, nth = 0): Record<string, string> {
  return (fn.mock.calls[nth]![1] as RequestInit).headers as Record<string, string>;
}

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(EngineError);
    return (e as EngineError).code;
  }
  throw new Error('expected a throw');
};

describe('AnthropicModel', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends /v1/messages with mapped tools, tool_choice, and the JSON suffix', async () => {
    const fn = stubFetch(
      reply(200, { content: [{ type: 'text', text: '{}' }] }),
      reply(200, { content: [{ type: 'text', text: 'plain' }] }),
    );
    const model = new AnthropicModel({ apiKey: 'sk-ant' });
    await model.complete({ ...REQ, effort: 'medium' });

    expect(fn.mock.calls[0]![0]).toBe('https://api.anthropic.com/v1/messages');
    expect(sentHeaders(fn)).toMatchObject({
      'x-api-key': 'sk-ant',
      'anthropic-version': expect.any(String),
    });
    const body = sentBody(fn);
    expect(body['model']).toBe('claude-sonnet-5'); // the provider prefix never reaches the wire
    expect(body['output_config']).toEqual({ effort: 'medium' });
    expect(body['max_tokens']).toEqual(expect.any(Number));
    expect(body['system']).toContain('You are the release desk.');
    expect(body['system']).toContain(JSON.stringify(REQ.outputSchema));
    // The transcript in the provider's own roles: a tool result is a
    // tool_result block, never a user sentence.
    expect(body['messages']).toEqual([
      { role: 'user', content: 'Decide.' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'call-1', name: 'qa___approve-release', input: { version: '1.4.0' } }],
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content: '{"tagged":true}' }] },
    ]);
    expect(body['tools']).toEqual([
      {
        name: 'qa___approve-release',
        description: 'Approve a release.',
        input_schema: { type: 'object' },
      },
    ]);
    expect(body['tool_choice']).toBeUndefined();

    await model.complete({ model: 'anthropic:claude-sonnet-5', system: 's', messages: [] });
    const bare = sentBody(fn, 1);
    expect(bare['tools']).toBeUndefined();
    expect(bare['tool_choice']).toBeUndefined();
    expect(bare['output_config']).toBeUndefined();
    expect(bare['system']).toBe('s');

    // An id from the other provider is a wiring bug, named before any fetch.
    await expect(model.complete({ ...REQ, model: 'openrouter:openai/gpt-5' })).rejects.toMatchObject({
      code: 'provider_not_configured',
    });
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it('maps tool_use and text replies to turns; 401 is invalid_input, 500 model_call_failed', async () => {
    stubFetch(
      reply(200, {
        content: [{ type: 'tool_use', name: 'qa___approve-release', input: { version: '1.4.0' } }],
      }),
      reply(200, { content: [{ type: 'text', text: '{"recommendation":"ship"}' }] }),
      reply(401, { error: { message: 'invalid x-api-key' } }),
      reply(500, { error: { message: 'overloaded' } }),
    );
    const model = new AnthropicModel({ apiKey: 'sk-ant' });

    expect(await model.complete(REQ)).toMatchObject({
      kind: 'tool_call',
      uri: TOOL_URI,
      input: { version: '1.4.0' },
    });
    expect(await model.complete(REQ)).toMatchObject({
      kind: 'output',
      output: { recommendation: 'ship' },
    });
    expect(await codeOf(model.complete(REQ))).toBe('invalid_input');
    expect(await codeOf(model.complete(REQ))).toBe('model_call_failed');
  });

  it('hands a reply back whole on the next turn, so reasoning survives the step; usage counts cached input', async () => {
    const thought = { type: 'thinking', thinking: '', signature: 'sig-1' };
    const toolUse = { type: 'tool_use', id: 'toolu_9', name: 'qa___approve-release', input: { version: '1.4.0' } };
    const fn = stubFetch(
      reply(200, {
        content: [thought, toolUse],
        stop_reason: 'tool_use',
        usage: { input_tokens: 10, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000, output_tokens: 45 },
      }),
      reply(200, { content: [{ type: 'text', text: '{}' }] }),
    );
    const model = new AnthropicModel({ apiKey: 'sk-ant' });
    const turn = await model.complete({ ...REQ, messages: [{ role: 'user', content: 'Decide.' }] });
    expect(turn).toMatchObject({
      kind: 'tool_call',
      callId: 'toolu_9',
      usage: { inputTokens: 3210, outputTokens: 45 },
    });

    await model.complete({
      ...REQ,
      toolChoice: 'none',
      messages: [
        { role: 'user', content: 'Decide.' },
        { role: 'assistant', turn },
        { role: 'tool', callId: 'toolu_9', uri: TOOL_URI, content: '{"code":"scope_denied"}', isError: true },
      ],
    });
    const body = sentBody(fn, 1);
    expect((body['messages'] as unknown[]).slice(1)).toEqual([
      { role: 'assistant', content: [thought, toolUse] },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_9', content: '{"code":"scope_denied"}', is_error: true }],
      },
    ]);
    expect(body['tool_choice']).toEqual({ type: 'none' });
  });

  it('a request with no tools gets the closed schema where the model enforces one; an open schema gets only the plea', async () => {
    const fn = stubFetch(
      reply(200, { content: [{ type: 'text', text: '{"recommendation":"ship"}' }] }),
      reply(200, { content: [{ type: 'text', text: '{}' }] }),
    );
    const model = new AnthropicModel({ apiKey: 'sk-ant' });
    const outputSchema = {
      type: 'object',
      properties: { recommendation: { enum: ['ship', 'hold'] }, note: { type: 'string' } },
      required: ['recommendation'],
    };
    await model.complete({ ...REQ, tools: [], structured: true, effort: 'high', outputSchema });
    const body = sentBody(fn);
    expect(body['output_config']).toEqual({
      effort: 'high',
      format: {
        type: 'json_schema',
        schema: {
          type: 'object',
          properties: { recommendation: { type: 'string', enum: ['ship', 'hold'] }, note: { type: 'string' } },
          required: ['recommendation'],
          additionalProperties: false,
        },
      },
    });
    // the suffix stays on every turn, so the cached prefix does not change under the step
    expect(body['system']).toContain('Respond only with a single JSON value');

    await model.complete({ ...REQ, tools: [], structured: true, outputSchema: { type: 'object' } });
    const open = sentBody(fn, 1);
    expect(open['output_config']).toBeUndefined();
    expect(open['system']).toContain('Respond only with a single JSON value');
  });

  it('a step with tools is never constrained, its last turn included: a placeholder would pass as an answer, and the switch would rebuild the cache', async () => {
    const fn = stubFetch(
      reply(200, { content: [{ type: 'text', text: '{}' }] }),
      reply(200, { content: [{ type: 'text', text: '{}' }] }),
    );
    const model = new AnthropicModel({ apiKey: 'sk-ant' });
    await model.complete({ ...REQ, structured: true });
    await model.complete({ ...REQ, structured: true, toolChoice: 'none' });
    const [turn, last] = [sentBody(fn), sentBody(fn, 1)];
    expect(turn['output_config']).toBeUndefined();
    expect(last['output_config']).toBeUndefined();
    expect(last['tool_choice']).toEqual({ type: 'none' });
    // nothing ahead of the transcript differs between the two
    expect(last['system']).toBe(turn['system']);
    expect(last['tools']).toEqual(turn['tools']);
  });

  it('a 200 the model did not finish is a named failure, never an empty output or a half-written tool call', async () => {
    stubFetch(
      reply(200, { content: [], stop_reason: 'refusal', stop_details: { type: 'refusal', category: 'cyber' } }),
      reply(200, {
        content: [{ type: 'tool_use', name: 'qa___approve-release', input: { version: '1.' } }],
        stop_reason: 'max_tokens',
      }),
    );
    const model = new AnthropicModel({ apiKey: 'sk-ant' });
    await expect(model.complete(REQ)).rejects.toMatchObject({
      code: 'model_call_failed',
      message: expect.stringContaining('category cyber'),
    });
    await expect(model.complete(REQ)).rejects.toMatchObject({
      code: 'model_call_failed',
      message: expect.stringContaining('max_tokens'),
    });
  });
});

describe('OpenRouterModel', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends chat/completions with function tools, a system message, and no response_format unless the model enforces one', async () => {
    const fn = stubFetch(reply(200, { choices: [{ message: { content: '{}' } }] }));
    const model = new OpenRouterModel({ apiKey: 'sk-or' });
    await model.complete({ ...REQ, model: 'openrouter:anthropic/claude-sonnet-5', effort: 'low' });

    expect(fn.mock.calls[0]![0]).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(sentHeaders(fn)).toMatchObject({ authorization: 'Bearer sk-or', 'x-openrouter-title': 'ace' });
    const body = sentBody(fn);
    expect(body['model']).toBe('anthropic/claude-sonnet-5');
    expect(body['reasoning']).toEqual({ effort: 'low' });
    expect(body['response_format']).toBeUndefined();
    expect(body['tools']).toEqual([
      {
        type: 'function',
        function: {
          name: 'qa___approve-release',
          description: 'Approve a release.',
          parameters: { type: 'object' },
        },
      },
    ]);
    const messages = body['messages'] as { role: string; content: string }[];
    expect(messages[0]!.role).toBe('system');
    expect(messages[0]!.content).toContain('You are the release desk.');
    expect(messages[0]!.content).toContain(JSON.stringify(REQ.outputSchema));
    expect(messages.slice(1)).toEqual([
      { role: 'user', content: 'Decide.' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call-1', type: 'function', function: { name: 'qa___approve-release', arguments: '{"version":"1.4.0"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call-1', content: '{"tagged":true}' },
    ]);
  });

  it('a model that enforces schemas also gets response_format, but only for a schema with no optional property', async () => {
    const fn = stubFetch(
      reply(200, { choices: [{ message: { content: '{}' } }] }),
      reply(200, { choices: [{ message: { content: '{}' } }] }),
    );
    const model = new OpenRouterModel({ apiKey: 'sk-or' });
    const req: ModelRequest = { ...REQ, model: 'openrouter:openai/gpt-6-luna', structured: true };
    const strict = { type: 'object', properties: { recommendation: { enum: ['ship', 'hold'] } }, required: ['recommendation'] };
    await model.complete({ ...req, outputSchema: strict, toolChoice: 'none' });
    const body = sentBody(fn);
    expect(body['response_format']).toEqual({
      type: 'json_schema',
      json_schema: {
        name: 'step_output',
        strict: true,
        schema: {
          type: 'object',
          properties: { recommendation: { type: 'string', enum: ['ship', 'hold'] } },
          required: ['recommendation'],
          additionalProperties: false,
        },
      },
    });
    expect(body['tool_choice']).toBe('none');

    await model.complete(req); // REQ's schema leaves `recommendation` optional
    expect(sentBody(fn, 1)['response_format']).toBeUndefined();
  });

  it('hands the assistant message back as it arrived, reasoning details included', async () => {
    const message = {
      role: 'assistant',
      content: null,
      reasoning_details: [{ type: 'reasoning.encrypted', data: 'opaque' }],
      tool_calls: [{ id: 'c9', type: 'function', function: { name: 'qa___approve-release', arguments: '{"version":"1.4.0"}' } }],
    };
    const fn = stubFetch(
      reply(200, { choices: [{ finish_reason: 'tool_calls', message }], usage: { prompt_tokens: 120, completion_tokens: 30 } }),
      reply(200, { choices: [{ message: { content: '{}' } }] }),
    );
    const model = new OpenRouterModel({ apiKey: 'sk-or' });
    const req: ModelRequest = { ...REQ, model: 'openrouter:x-ai/grok-4.7', messages: [{ role: 'user', content: 'Decide.' }] };
    const turn = await model.complete(req);
    expect(turn).toMatchObject({ kind: 'tool_call', callId: 'c9', usage: { inputTokens: 120, outputTokens: 30 } });

    await model.complete({
      ...req,
      messages: [...req.messages, { role: 'assistant', turn }, { role: 'tool', callId: 'c9', uri: TOOL_URI, content: '{"tagged":true}', isError: false }],
    });
    const sent = sentBody(fn, 1)['messages'] as unknown[];
    expect(sent.slice(2)).toEqual([message, { role: 'tool', tool_call_id: 'c9', content: '{"tagged":true}' }]);
  });

  it('maps tool_calls and content to turns; 400 is invalid_input, 503 model_call_failed', async () => {
    stubFetch(
      reply(200, {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  type: 'function',
                  function: { name: 'qa___approve-release', arguments: '{"version":"1.4.0"}' },
                },
              ],
            },
          },
        ],
      }),
      reply(200, { choices: [{ message: { content: '{"recommendation":"ship"}' } }] }),
      reply(400, { error: { message: 'no such model' } }),
      reply(503, { error: { message: 'upstream unavailable' } }),
    );
    const model = new OpenRouterModel({ apiKey: 'sk-or' });
    const req: ModelRequest = { ...REQ, model: 'openrouter:anthropic/claude-sonnet-5' };

    expect(await model.complete(req)).toMatchObject({
      kind: 'tool_call',
      uri: TOOL_URI,
      input: { version: '1.4.0' },
    });
    expect(await model.complete(req)).toMatchObject({
      kind: 'output',
      output: { recommendation: 'ship' },
    });
    expect(await codeOf(model.complete(req))).toBe('invalid_input');
    expect(await codeOf(model.complete(req))).toBe('model_call_failed');
  });

  it('several calls in one reply are one turn, and go back with a result beside each', async () => {
    const call = (id: string, version: string) => ({
      id,
      type: 'function',
      function: { name: 'qa___approve-release', arguments: JSON.stringify({ version }) },
    });
    const fn = stubFetch(
      reply(200, { choices: [{ message: { role: 'assistant', content: null, tool_calls: [call('a', '1.4.0'), call('b', '1.5.0')] } }] }),
      reply(200, { choices: [{ message: { content: '{}' } }] }),
    );
    const model = new OpenRouterModel({ apiKey: 'sk-or' });
    const req: ModelRequest = { ...REQ, model: 'openrouter:google/gemini-3.5-flash-lite', messages: [{ role: 'user', content: 'Decide.' }] };
    const turn = await model.complete(req);
    expect(turn).toMatchObject({
      kind: 'tool_call',
      callId: 'a',
      input: { version: '1.4.0' },
      more: [{ uri: TOOL_URI, callId: 'b', input: { version: '1.5.0' } }],
    });

    const result = (callId: string) => ({ role: 'tool' as const, callId, uri: TOOL_URI, content: '{}', isError: false });
    await model.complete({ ...req, messages: [...req.messages, { role: 'assistant', turn }, result('a'), result('b')] });
    const sent = sentBody(fn, 1)['messages'] as { role: string; tool_calls?: unknown[]; tool_call_id?: string }[];
    expect(sent[2]!.tool_calls).toEqual([call('a', '1.4.0'), call('b', '1.5.0')]);
    expect(sent.slice(3).map((m) => m.tool_call_id)).toEqual(['a', 'b']);
  });

  it('a refused request is logged without the account that made it', async () => {
    stubFetch(reply(400, { error: { message: 'Provider returned error', code: 400 }, user_id: 'org_secret' }));
    const err = await new OpenRouterModel({ apiKey: 'sk-or' })
      .complete({ ...REQ, model: 'openrouter:google/gemini-3.5-flash-lite' })
      .catch((e: unknown) => e as { code: string; message: string });
    expect(err).toMatchObject({ code: 'invalid_input', message: expect.stringContaining('Provider returned error') });
    expect((err as { message: string }).message).not.toContain('org_secret');
  });

  it('anthropic: several tool_use blocks are one turn, and their results go back in one user message', async () => {
    const use = (id: string, version: string) => ({ type: 'tool_use', id, name: 'qa___approve-release', input: { version } });
    const fn = stubFetch(
      reply(200, { stop_reason: 'tool_use', content: [use('a', '1.4.0'), use('b', '1.5.0')] }),
      reply(200, { stop_reason: 'end_turn', content: [{ type: 'text', text: '{}' }] }),
    );
    const model = new AnthropicModel({ apiKey: 'sk-ant' });
    const req: ModelRequest = { ...REQ, messages: [{ role: 'user', content: 'Decide.' }] };
    const turn = await model.complete(req);
    expect(turn).toMatchObject({ kind: 'tool_call', callId: 'a', more: [{ uri: TOOL_URI, callId: 'b' }] });

    const result = (callId: string) => ({ role: 'tool' as const, callId, uri: TOOL_URI, content: '{}', isError: false });
    await model.complete({ ...req, messages: [...req.messages, { role: 'assistant', turn }, result('a'), result('b')] });
    const sent = sentBody(fn, 1)['messages'] as { role: string; content: { tool_use_id?: string }[] }[];
    expect(sent).toHaveLength(3);
    expect(sent[2]!.content.map((b) => b.tool_use_id)).toEqual(['a', 'b']);
  });

  it('an upstream failure reported inside a 200 is a named failure, never an empty output', async () => {
    stubFetch(
      reply(200, { error: { code: 502, message: 'provider returned error' } }),
      reply(200, { choices: [{ finish_reason: 'error', message: { content: 'partial' } }] }),
      reply(200, { choices: [{ finish_reason: 'length', message: { content: '{"recommendation":' } }] }),
      reply(200, { choices: [{ finish_reason: 'content_filter', message: { content: '' } }] }),
    );
    const model = new OpenRouterModel({ apiKey: 'sk-or' });
    const req: ModelRequest = { ...REQ, model: 'openrouter:x-ai/grok-4.7' };
    await expect(model.complete(req)).rejects.toMatchObject({
      code: 'model_call_failed',
      message: expect.stringContaining('provider returned error'),
    });
    await expect(model.complete(req)).rejects.toMatchObject({ code: 'model_call_failed' });
    await expect(model.complete(req)).rejects.toMatchObject({ message: expect.stringContaining('cut off') });
    await expect(model.complete(req)).rejects.toMatchObject({ message: expect.stringContaining('content_filter') });
  });
});

describe('routeModels', () => {
  const echo = (name: string): ModelProvider => ({
    async complete(req) {
      return { kind: 'output', output: `${name} served ${req.model}` };
    },
  });

  it('the provider prefix picks the adapter; a missing one is provider_not_configured naming the key to export', async () => {
    const router = routeModels({ anthropic: echo('anthropic') });
    expect(await router.complete({ ...REQ, model: 'anthropic:claude-sonnet-5' })).toEqual({
      kind: 'output',
      output: 'anthropic served anthropic:claude-sonnet-5',
    });

    let err: EngineError | undefined;
    try {
      await router.complete({ ...REQ, model: 'openrouter:x-ai/grok-4.7' });
    } catch (e) {
      err = e as EngineError;
    }
    expect(err).toBeInstanceOf(EngineError);
    expect(err!.code).toBe('provider_not_configured');
    expect(err!.message).toContain('configured: anthropic');
    expect(err!.hint).toContain('OPENROUTER_API_KEY');

    expect(await codeOf(router.complete({ ...REQ, model: 'claude-sonnet-5' }))).toBe('provider_not_configured');
  });
});
