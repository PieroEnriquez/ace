# Embedding the engine

The library runs inside your app. You implement four small interfaces, point
`Engine.create` at a content repo, and everything else — the write gate, the
permission algebra, workflows, waits, sync, seeds — comes with it. This page
is the whole integration story; it was written from a real first-integrator's
friction log, so the traps below are the ones that actually bite.

## The minimal working embedding

```ts
import { Engine } from '@ace-ai/sdk';
import type {
  IdentityHost, ClientsHost, ModelProvider, RunStore, Connector,
} from '@ace-ai/sdk';

const identity: IdentityHost = {
  // your login system answers these two questions; the engine asks LIVE,
  // on every action — never cache on your side either
  async resolveScopes(userId) {
    return new Set(userId === 'alice' ? ['qa', 'admin'] : []);
  },
  async isRevoked() { return false; },
};

const clients: ClientsHost = {
  describe: () => [{ row: 'ci', methods: [{ name: 'tag_release', description: 'tag a release' }] }],
  async call(row, method, args) {
    // the only door tools have into your app — put YOUR side effects here
    return { tagged: true };
  },
};

const model: ModelProvider = /* see "The model loop" below */;
const runs: RunStore = /* your storage; see "Run storage" below */;

const engine = await Engine.create({
  repoPath: './content',            // a directory; git repo created if absent
  hosts: { identity, clients, model, runs },
  connectors: [myTestReports],      // REQUIRED for the default seed — see trap #1
  syncEveryMs: 0,                   // timers off for scripts; defaults: 6h
  askSweepMs: 0,                    //   and 60s — leave defaults ON in servers
});

// seeds/ ships in the repo, not the npm packages — copy seeds/default
// next to your app (or write your own seed directory) and point at it:
await engine.applySeed('./seeds/default', 'user:alice');
const r = await engine.dispatch('qa://release-signoff', { version: '1.4.0' }, 'user:alice');
// r.status === 'waiting' → r.ask.askId is what a human answers, later:
await engine.resume(r.ask.askId, { decision: 'approve' }, 'user:alice');
await engine.close();
```

## The traps, in the order you'll hit them

1. **The default seed needs a connector named `test-reports`.** Its
   workspace declares an `extractions:` block, and the lint refuses a settle
   naming a connector nobody registered (`unregistered_connector`). Either
   register your own `{ source: 'test-reports', fetch: ... }` (two fake
   reports is enough) or use a seed without extractions. Connectors are
   otherwise genuinely optional.
2. **The seed's applier must hold every scope the seed demands.** The
   default seed creates a workspace with `admin: admin` and `write: qa`
   — so the applying principal needs `admin` AND `qa`. An
   `admin_not_held` refusal here is the gate working.
3. **Refusals have two shapes, on purpose.** A refused `dispatch` RETURNS
   `{ status: 'failed', error }` (nothing ran; the result carries the story).
   A refused `resume` THROWS and leaves the ask pending (the run must not be
   disturbed by a bad answer). Catch around `resume`, check the result of
   `dispatch`.
4. **Timers.** `Engine.create` starts two unref'd intervals (connector sync,
   expired-ask sweep). In a long-lived server keep them; in a one-shot
   script pass `0` for both, or your process lingers on pending work.

## The model loop

`ModelProvider.complete()` is called once per model turn; the full protocol
(message echo format, the 8-turn cap, the single schema retry) is documented
on the interface itself in `packages/sdk/src/hosts.ts` — read that
comment before writing an adapter. Two ready-made adapters ship in
`@ace-ai/sdk` (`AnthropicModel`, `OpenAIModel`), plus
`ScriptedModel` for deterministic offline runs. Every agent step also gets
the built-in `engine://read` tool — your model can read repo files the run's
principal may see, which is how a scripted model can still genuinely consult
the policy it reasons about.

## Run storage

Implement `RunStore` however you like (SQL, files, KV) — then prove it:

```ts
import { assertRunStoreConformance } from '@ace-ai/sdk';
await assertRunStoreConformance(() => new MyStore(tmp), { reopen: () => new MyStore(tmp) });
```

The check encodes the parts the types can't say: append order, exactly-once
`consume()` under a race, `consume()` detecting expiry itself,
`asks({ pending: true })` meaning "not yet consumed", unknown ids returning
null (never throwing), and — with `reopen` — persistence across restarts.
Persistence is what makes a parked human question survive a deploy; an
in-memory store demos fine and loses exactly that.

## The rest of the Engine surface

| call | what it does |
|---|---|
| `read / write / delete / listFiles / search (principal, …)` | overlay access; reads are scope-gated, writes land in the caller's private draft |
| `settle(input)` | the one write path — see SPEC §5 |
| `list(principal)` | the kinds that principal could dispatch (objects with `.uri`, `.description`, `.scope`) |
| `runs(filter?) / runEvents(runId)` | summaries and the full event log |
| `sync(workspace?)` | run connectors now |
| `expireSweep()` | expire due asks now (the timer does this for you) |
| `reload()` | recompile content; done automatically at boot and after every settle |

The contracts behind all of it live in `docs/SPEC.md`. When code and spec
disagree, one of them is wrong — tell us.
