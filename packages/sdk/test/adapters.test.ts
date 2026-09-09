import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EngineError } from '../src/errors.js';
import type { CallCtx, ModelTurn, ParkedAsk, RunEvent, RunSummary } from '../src/hosts.js';
import { FileIdentityHost, writeUsersFile } from '../src/adapters/identity-file.js';
import { makeClientsHost, type ClientRows } from '../src/adapters/clients.js';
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
