// Model choice is text plus catalog, nothing else: these pin the resolver's
// order of operations, the catalog's refresh and merge, and the change report.

import { describe, expect, it } from 'vitest';
import { EngineError } from '../src/errors.js';
import {
  fetchAnthropicModels,
  fetchOpenRouterModels,
  mergeCatalog,
  openRouterTwin,
  seedCatalog,
  type Catalog,
  type CatalogEntry,
} from '../src/models/catalog.js';
import {
  clampEffort,
  diffResolutions,
  parseContextFloor,
  parseModelSelector,
  resolveClass,
  resolveSelector,
  type ModelsBlock,
} from '../src/models/classes.js';

const entry = (over: Partial<CatalogEntry> & { id: string }): CatalogEntry => ({
  provider: over.id.startsWith('openrouter:') ? 'openrouter' : 'anthropic',
  line: null,
  released: '2026-01-01',
  lifecycle: 'active',
  context: 200_000,
  tools: true,
  effort: ['low', 'medium', 'high'],
  cost: 10,
  ...over,
});

// A small world: two sonnets, an opus, a haiku, a grok, and a retired sonnet.
const CATALOG: Catalog = {
  at: '2026-10-13',
  origin: 'seed',
  entries: [
    entry({ id: 'anthropic:claude-opus-5-5', line: 'opus', released: '2026-09-22', cost: 25, effort: ['low', 'medium', 'high', 'xhigh', 'max'] }),
    entry({ id: 'anthropic:claude-sonnet-5-5', line: 'sonnet', released: '2026-09-28', cost: 10 }),
    entry({ id: 'anthropic:claude-sonnet-5', line: 'sonnet', released: '2026-06-30', cost: 10 }),
    entry({ id: 'anthropic:claude-sonnet-4', line: 'sonnet', released: '2025-05-22', cost: 15, lifecycle: 'retired' }),
    entry({ id: 'anthropic:claude-haiku-5-5', line: 'haiku', released: '2026-10-07', cost: 0.5, context: 1_000_000 }),
    entry({ id: 'openrouter:x-ai/grok-4.7', released: '2026-09-21', cost: 6, context: 500_000 }),
    entry({ id: 'openrouter:openai/gpt-oss-20b', released: '2025-08-05', cost: 0.09, tools: false }),
  ],
};

const BLOCK: ModelsBlock = {
  approved: ['anthropic:claude-sonnet-5', 'anthropic:claude-opus-5-5', 'openrouter:x-ai/grok-4.7', 'anthropic:claude-haiku-5-5'],
  classes: {
    reasoning: { require: {}, prefer: ['capability'], binding: 'approved' },
    execution: { require: { tools: true }, prefer: ['capability'], binding: 'follow-line' },
    utility: { require: { tools: true }, prefer: ['cost'], binding: 'follow-line' },
    roomy: { require: { context: 400_000 }, prefer: ['context', 'cost'], binding: 'approved' },
    deep: { require: { effort: 'max' }, prefer: ['capability'], binding: 'approved' },
    nothing: { require: { line: 'fable' }, prefer: ['capability'], binding: 'approved' },
  },
};

describe('resolveClass', () => {
  it('approved is the universe: capability is the approved order, and binding approved returns the winner as is', () => {
    expect(resolveClass(BLOCK, 'reasoning', CATALOG).id).toBe('anthropic:claude-sonnet-5');
  });

  it('follow-line moves from the approved winner to the newest active model of its line, approved or not', () => {
    // sonnet-5 is approved and ranks first; sonnet-5-5 is newer on the same line and not approved.
    expect(resolveClass(BLOCK, 'execution', CATALOG).id).toBe('anthropic:claude-sonnet-5-5');
    // the retired sonnet-4 never counts, and a line-less OpenRouter winner stays itself
    const grokFirst = {
      ...BLOCK,
      approved: ['openrouter:x-ai/grok-4.7', ...BLOCK.approved.filter((id) => !id.startsWith('openrouter:'))],
    };
    expect(resolveClass(grokFirst, 'execution', CATALOG).id).toBe('openrouter:x-ai/grok-4.7');
  });

  it('prefer keys apply in order with the id as the last tiebreak', () => {
    expect(resolveClass(BLOCK, 'utility', CATALOG).id).toBe('anthropic:claude-haiku-5-5');
    expect(resolveClass(BLOCK, 'roomy', CATALOG).id).toBe('anthropic:claude-haiku-5-5');
  });

  it('require filters on tools, effort, context, line and provider; an unapproved match does not count', () => {
    expect(resolveClass(BLOCK, 'deep', CATALOG).id).toBe('anthropic:claude-opus-5-5');
    const unapprovedOnly = { ...BLOCK, approved: ['anthropic:claude-haiku-5-5'] };
    expect(() => resolveClass(unapprovedOnly, 'deep', CATALOG)).toThrow(EngineError);
    try {
      resolveClass(unapprovedOnly, 'deep', CATALOG);
    } catch (e) {
      expect((e as EngineError).code).toBe('model_unresolvable');
      expect((e as EngineError).hint).toContain('ace models refresh');
    }
  });

  it('an undeclared class is model_class_unknown, listing the declared ones', () => {
    try {
      resolveClass(BLOCK, 'oracle', CATALOG);
      throw new Error('unreachable');
    } catch (e) {
      expect((e as EngineError).code).toBe('model_class_unknown');
      expect((e as EngineError).hint).toContain('reasoning, execution');
    }
  });

  it('resolution is a function of text and catalog only — the same inputs, the same answer, in any entry order', () => {
    const shuffled: Catalog = { ...CATALOG, entries: [...CATALOG.entries].reverse() };
    for (const name of ['reasoning', 'execution', 'utility', 'roomy', 'deep']) {
      expect(resolveClass(BLOCK, name, shuffled).id).toBe(resolveClass(BLOCK, name, CATALOG).id);
    }
  });
});

describe('resolveSelector and effort', () => {
  it('a pin resolves to itself; a class carries its required effort along', () => {
    expect(resolveSelector({ pinned: 'anthropic:claude-opus-5-5', reason: 'r' }, BLOCK, CATALOG)).toEqual({
      model: 'anthropic:claude-opus-5-5',
      via: 'pinned',
    });
    expect(resolveSelector({ class: 'deep' }, BLOCK, CATALOG)).toEqual({
      model: 'anthropic:claude-opus-5-5',
      via: 'class',
      effort: 'max',
    });
    expect(() => resolveSelector({ class: 'deep' }, undefined, CATALOG)).toThrow(EngineError);
  });

  it('clampEffort takes the level, else the nearest accepted level below, else the lowest accepted, else nothing', () => {
    expect(clampEffort('high', ['low', 'medium', 'high'])).toBe('high');
    expect(clampEffort('max', ['low', 'medium', 'high'])).toBe('high');
    expect(clampEffort('low', ['medium', 'high'])).toBe('medium');
    expect(clampEffort('xhigh', [])).toBeUndefined();
  });

  it('parseModelSelector accepts exactly the two forms', () => {
    expect(parseModelSelector({ class: 'execution' }).selector).toEqual({ class: 'execution' });
    expect(parseModelSelector({ pinned: 'anthropic:x', reason: 'why' }).selector).toEqual({ pinned: 'anthropic:x', reason: 'why' });
    expect(parseModelSelector('claude-sonnet-5-5').problem).toContain('bare literal');
    expect(parseModelSelector({ pinned: 'anthropic:x', reason: '  ' }).problem).toContain('pinned,reason');
    expect(parseModelSelector({ class: '' }).selector).toBeNull();
  });

  it('parseContextFloor reads k and m suffixes', () => {
    expect(parseContextFloor('>=200k')).toBe(200_000);
    expect(parseContextFloor('>= 1m')).toBe(1_000_000);
    expect(parseContextFloor('>=128000')).toBe(128_000);
    expect(parseContextFloor('200k')).toBeNull();
  });
});

describe('the catalog', () => {
  const json = (body: unknown): Response =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

  it('maps the Anthropic list: line, lifecycle, effort levels and structured output from capabilities, no price', async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const entries = await fetchAnthropicModels('sk-ant', async (url, init) => {
      calls.push({ url, headers: init?.headers as Record<string, string> });
      return json({
        data: [
          { id: 'claude-sonnet-5-5', line: 'sonnet', created_at: '2026-09-28T00:00:00Z', lifecycle: 'active', max_input_tokens: 1_000_000, capabilities: { effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true }, xhigh: { supported: false }, max: null } } },
          { id: 'claude-haiku-4-5', line: 'haiku', created_at: '2025-10-15T00:00:00Z', lifecycle: 'deprecated', max_input_tokens: 200_000, capabilities: { effort: { supported: false }, structured_outputs: { supported: true } } },
        ],
      });
    });
    expect(calls[0]!.url).toContain('https://api.anthropic.com/v1/models');
    expect(calls[0]!.headers['x-api-key']).toBe('sk-ant');
    expect(entries).toEqual([
      { id: 'anthropic:claude-sonnet-5-5', provider: 'anthropic', line: 'sonnet', released: '2026-09-28', lifecycle: 'active', context: 1_000_000, tools: true, structured: false, effort: ['low', 'medium', 'high'], cost: null },
      { id: 'anthropic:claude-haiku-4-5', provider: 'anthropic', line: 'haiku', released: '2025-10-15', lifecycle: 'deprecated', context: 200_000, tools: true, structured: true, effort: [], cost: null },
    ]);
  });

  it('maps the OpenRouter list: variants skipped, tools and reasoning from supported_parameters, price per million, expiry as retired', async () => {
    const now = () => Date.parse('2026-10-13T00:00:00Z');
    const entries = await fetchOpenRouterModels(
      async () =>
        json({
          data: [
            { id: 'x-ai/grok-4.7', created: 1_790_000_000, context_length: 500_000, pricing: { completion: '0.000006' }, supported_parameters: ['tools', 'reasoning'] },
            { id: 'x-ai/grok-4.7:batch', created: 1_790_000_000, context_length: 500_000, pricing: { completion: '0.000003' }, supported_parameters: ['tools'] },
            { id: 'google/gemini-2.5-pro', created: 1_750_000_000, context_length: 1_048_576, pricing: { completion: '0.00001' }, supported_parameters: ['tools'], expiration_date: '2026-10-01' },
          ],
        }),
      now,
    );
    expect(entries.map((e) => e.id)).toEqual(['openrouter:x-ai/grok-4.7', 'openrouter:google/gemini-2.5-pro']);
    expect(entries[0]).toMatchObject({ provider: 'openrouter', line: null, tools: true, effort: ['low', 'medium', 'high', 'xhigh', 'max'], cost: 6, lifecycle: 'active' });
    expect(entries[1]).toMatchObject({ effort: [], lifecycle: 'retired', cost: 10 });
  });

  it('keeps only rows that name one model: rolling aliases and routers are skipped, a "varies" price is no price, listed efforts win', async () => {
    const row = (id: string, extra: object = {}) => ({ id, created: 1_790_000_000, context_length: 500_000, pricing: { completion: '0.000006' }, supported_parameters: ['tools', 'reasoning'], ...extra });
    const entries = await fetchOpenRouterModels(async () =>
      json({
        data: [
          row('x-ai/grok-4.7', { reasoning: { mandatory: true, supported_efforts: ['xhigh', 'high', 'medium', 'low'] } }),
          row('~x-ai/grok-latest', { alias_target: 'x-ai/grok-4.7' }),
          row('openrouter/auto', { pricing: { completion: '-1' } }),
          row('acme/varies', { pricing: { completion: '-1' } }),
        ],
      }),
    );
    expect(entries.map((e) => [e.id, e.cost])).toEqual([
      ['openrouter:x-ai/grok-4.7', 6],
      ['openrouter:acme/varies', null],
    ]);
    expect(entries[0]!.effort).toEqual(['low', 'medium', 'high', 'xhigh']);
  });

  it('a non-2xx list is a named refusal: 401 invalid_input, 503 model_call_failed', async () => {
    const status = (code: number) => async () => new Response('nope', { status: code });
    await expect(fetchAnthropicModels('bad', status(401))).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(fetchOpenRouterModels(status(503))).rejects.toMatchObject({ code: 'model_call_failed' });
  });

  it('merge replaces a fetched provider whole, keeps an unfetched one, and lends Anthropic the OpenRouter twin price', () => {
    const current: Catalog = {
      at: '2026-10-13',
      origin: 'seed',
      entries: [
        entry({ id: 'anthropic:claude-opus-4-5-20251101', line: 'opus', cost: null }),
        entry({ id: 'anthropic:claude-sonnet-5-5', line: 'sonnet', cost: 99 }),
        entry({ id: 'openrouter:anthropic/claude-sonnet-5.5', cost: 10 }),
      ],
    };
    const merged = mergeCatalog(
      current,
      { openrouter: [entry({ id: 'openrouter:anthropic/claude-opus-4.5', cost: 25 }), entry({ id: 'openrouter:x-ai/grok-4.7', cost: 6 })] },
      '2026-11-01',
    );
    expect(merged.at).toBe('2026-11-01');
    expect(merged.origin).toBe('providers');
    expect(merged.entries.map((e) => [e.id, e.cost])).toEqual([
      ['anthropic:claude-opus-4-5-20251101', 25], // borrowed from the new twin
      ['anthropic:claude-sonnet-5-5', 99], // kept: anthropic was not fetched, and it had a price
      ['openrouter:anthropic/claude-opus-4.5', 25],
      ['openrouter:x-ai/grok-4.7', 6],
    ]);
    expect(openRouterTwin('claude-opus-4-5-20251101')).toBe('anthropic/claude-opus-4.5');
    expect(openRouterTwin('claude-sonnet-5')).toBe('anthropic/claude-sonnet-5');
  });

  it('the shipped seed resolves the default workspace policy', () => {
    const seed = seedCatalog();
    expect(seed.origin).toBe('seed');
    expect(seed.entries.length).toBeGreaterThan(20);
    expect(resolveClass(BLOCK, 'execution', seed).id).toBe('anthropic:claude-sonnet-5-5');
  });
});

describe('diffResolutions', () => {
  it('reports exactly the classes whose resolution moved, unresolvable as null', () => {
    const after: Catalog = {
      ...CATALOG,
      entries: [...CATALOG.entries, entry({ id: 'anthropic:claude-sonnet-5-6', line: 'sonnet', released: '2026-11-02', cost: 10 })],
    };
    const workspaces = [{ name: 'qa', models: BLOCK }, { name: 'ops', models: undefined }];
    expect(diffResolutions(workspaces, CATALOG, after)).toEqual([
      { workspace: 'qa', class: 'execution', before: 'anthropic:claude-sonnet-5-5', after: 'anthropic:claude-sonnet-5-6' },
    ]);

    const gone: Catalog = { ...CATALOG, entries: CATALOG.entries.filter((e) => e.id !== 'anthropic:claude-opus-5-5') };
    expect(diffResolutions(workspaces, CATALOG, gone)).toEqual([
      { workspace: 'qa', class: 'deep', before: 'anthropic:claude-opus-5-5', after: null },
    ]);
    expect(diffResolutions(workspaces, CATALOG, CATALOG)).toEqual([]);
  });
});
