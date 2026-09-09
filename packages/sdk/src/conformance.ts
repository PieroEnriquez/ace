/**
 * A runnable conformance check for RunStore implementations (SPEC §15).
 * Host authors point this at their store instead of reverse-engineering the
 * contract from the reference implementation:
 *
 *   await assertRunStoreConformance(() => new MyStore(dir), {
 *     reopen: () => new MyStore(dir),   // optional: proves persistence
 *   });
 *
 * Throws on the first violated rule with a message naming the rule; returns
 * quietly when every rule holds. Deliberately sequential and side-effectful —
 * run it against a THROWAWAY store, not production data.
 */

import type { ParkedAsk, RunEvent, RunStore, RunSummary } from './hosts.js';

const HOUR_MS = 3_600_000;

function fail(rule: string, detail: string): never {
  throw new Error(`RunStore conformance: ${rule} — ${detail}`);
}

function summary(runId: string, over: Partial<RunSummary> = {}): RunSummary {
  return {
    runId,
    kind: 'conformance://probe',
    status: 'running',
    principal: 'user:conformance',
    startedAt: new Date().toISOString(),
    ...over,
  };
}

function event(type: RunEvent['type'], data: Record<string, unknown> = {}): RunEvent {
  return { ts: new Date().toISOString(), type, data };
}

export interface ConformanceOptions {
  /** Re-instantiate the store over the same backing storage; when given,
   *  persistence across instances is asserted too. */
  reopen?: () => Promise<RunStore> | RunStore;
}

export async function assertRunStoreConformance(
  make: () => Promise<RunStore> | RunStore,
  opts: ConformanceOptions = {},
): Promise<void> {
  const store = await make();

  // events: append preserves order, read returns exactly what was appended
  await store.append('run-a', event('run.started', { n: 1 }));
  await store.append('run-a', event('step.output', { n: 2 }));
  await store.append('run-a', event('run.finished', { n: 3 }));
  const events = await store.read('run-a');
  if (events.length !== 3) fail('append/read', `expected 3 events, got ${events.length}`);
  if (events.map((e) => e.data['n']).join(',') !== '1,2,3') {
    fail('append order', 'events must come back in append order');
  }

  // summaries: put/get round-trip, list filters by status and kind
  await store.put(summary('run-a', { status: 'done' }));
  await store.put(summary('run-b', { kind: 'conformance://other', status: 'waiting' }));
  const got = await store.get('run-a');
  if (got === null || got.status !== 'done') fail('put/get', 'summary must round-trip');
  if ((await store.get('run-missing')) !== null) fail('get unknown', 'must be null, never a throw');
  const waiting = await store.list({ status: 'waiting' });
  if (waiting.length !== 1 || waiting[0]?.runId !== 'run-b') {
    fail('list filter', 'status filter must return exactly the matching runs');
  }

  // asks: park/ask/asks(pending), consume exactly-once under a race
  const parked: ParkedAsk = {
    askId: 'ask-1',
    runId: 'run-b',
    step: 'approve',
    schema: { type: 'object' },
    answerScope: ['qa'],
    humanOnly: true,
    expiresAt: new Date(Date.now() + HOUR_MS).toISOString(),
  };
  await store.park(parked);
  const back = await store.ask('ask-1');
  if (back === null || back.runId !== 'run-b') fail('park/ask', 'a parked ask must be readable');
  if ((await store.ask('ask-missing')) !== null) fail('ask unknown', 'must be null, never a throw');
  const pending = await store.asks({ pending: true });
  if (!pending.some((a) => a.askId === 'ask-1')) {
    fail('asks pending', 'an unconsumed, unexpired ask is pending');
  }

  const racers = await Promise.all(
    Array.from({ length: 5 }, () => store.consume('ask-1', { decision: 'approve' })),
  );
  if (racers.filter((r) => r === 'consumed').length !== 1) {
    fail('consume exactly-once', `5 racers must yield exactly 1 'consumed', got [${racers.join(', ')}]`);
  }
  if (racers.filter((r) => r === 'already_answered').length !== 4) {
    fail('consume losers', "the 4 losing racers must each get 'already_answered'");
  }
  if ((await store.asks({ pending: true })).some((a) => a.askId === 'ask-1')) {
    fail('asks pending after consume', 'a consumed ask is no longer pending');
  }

  // expiry: consume() itself detects a past expiresAt
  await store.park({ ...parked, askId: 'ask-2', expiresAt: new Date(Date.now() - 1000).toISOString() });
  if ((await store.consume('ask-2', {})) !== 'expired') {
    fail('consume expired', "consuming a past-expiry ask must return 'expired', never 'consumed'");
  }

  if (opts.reopen !== undefined) {
    const again = await opts.reopen();
    if ((await again.read('run-a')).length !== 3) fail('persistence', 'events must survive reopen');
    if ((await again.get('run-b'))?.status !== 'waiting') fail('persistence', 'summaries must survive reopen');
    if ((await again.ask('ask-1')) === null) fail('persistence', 'asks must survive reopen');
    if ((await again.consume('ask-1', {})) !== 'already_answered') {
      fail('persistence', 'consumed state must survive reopen (exactly-once across restarts)');
    }
  }
}
