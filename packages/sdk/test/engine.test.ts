/**
 * The engine assembly, end to end: boot
 * contract, settle → reload → dispatch without a restart, the tool-scope
 * ceiling at both gates, read-gated visibility, connector sync as a run,
 * and seeds. Hosts are stubs: a Map-backed RunStore, a scripted model, a
 * plain user table.
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ContentRepo, EngineError, type SettleResult } from '../src/index.js';
import { Engine } from '../src/engine.js';
import type {
  Connector,
  ConsumeResult,
  Hosts,
  ParkedAsk,
  RunEvent,
  RunFilter,
  RunStore,
  RunSummary,
} from '../src/hosts.js';

const ALICE = 'user:alice';

class MemoryRunStore implements RunStore {
  private readonly events = new Map<string, RunEvent[]>();
  private readonly summaries = new Map<string, RunSummary>();
  private readonly parked = new Map<string, { ask: ParkedAsk; answered: boolean }>();

  async append(runId: string, event: RunEvent): Promise<void> {
    const log = this.events.get(runId) ?? [];
    log.push(event);
    this.events.set(runId, log);
  }
  async read(runId: string): Promise<RunEvent[]> {
    return [...(this.events.get(runId) ?? [])];
  }
  async list(filter?: RunFilter): Promise<RunSummary[]> {
    let rows = [...this.summaries.values()];
    if (filter?.status !== undefined) rows = rows.filter((r) => r.status === filter.status);
    if (filter?.kind !== undefined) rows = rows.filter((r) => r.kind === filter.kind);
    if (filter?.limit !== undefined) rows = rows.slice(0, filter.limit);
    return rows;
  }
  async put(summary: RunSummary): Promise<void> {
    this.summaries.set(summary.runId, { ...summary });
  }
  async get(runId: string): Promise<RunSummary | null> {
    return this.summaries.get(runId) ?? null;
  }
  async park(ask: ParkedAsk): Promise<void> {
    this.parked.set(ask.askId, { ask: { ...ask }, answered: false });
  }
  async ask(askId: string): Promise<ParkedAsk | null> {
    return this.parked.get(askId)?.ask ?? null;
  }
  async asks(filter?: { runId?: string; pending?: boolean }): Promise<ParkedAsk[]> {
    return [...this.parked.values()]
      .filter((p) => filter?.runId === undefined || p.ask.runId === filter.runId)
      .filter((p) => filter?.pending === undefined || filter.pending === !p.answered)
      .map((p) => p.ask);
  }
  async consume(askId: string, answer: unknown): Promise<ConsumeResult> {
    void answer;
    const p = this.parked.get(askId);
    if (p === undefined) return 'expired';
    if (p.answered) return 'already_answered';
    p.answered = true;
    return 'consumed';
  }
}

function makeHosts(users: Record<string, string[]>, runs: RunStore = new MemoryRunStore()): Hosts {
  return {
    identity: {
      resolveScopes: async (id) => new Set(users[id] ?? []),
      isRevoked: async () => false,
    },
    clients: { describe: () => [], call: async () => ({ ok: true }) },
    model: { complete: async () => ({ kind: 'output', output: {} }) },
    runs,
  };
}

function ws(name: string, extra = ''): string {
  return `---\nname: ${name}\ndescription: The ${name} workspace.\nadmin: ${name}-admin\nread: ${name}\nwrite: ${name}\n${extra}---\nProse for ${name}.\n`;
}

const TOOL_RELEASE = `import { z } from 'zod'
import { defineTool } from 'ace/tool'

export default defineTool({
  name: 'release',
  description: 'Release an order.',
  scope: 'qa',
  clients: [],
  input: z.object({ orderId: z.string() }),
  async run() {
    return { released: true }
  },
})
`;

const TOOL_OVERREACH = TOOL_RELEASE.replace("name: 'release'", "name: 'overreach'").replace(
  "scope: 'qa'",
  "scope: 'ci'",
);

const WF_APPROVAL = `name: release-approval
description: Release via the release tool.
scope: [qa]
inputs:
  orderId: { type: string }
steps:
  execute:
    route: qa://release
    with:
      orderId: \${{ inputs.orderId }}
`;

const WF_SIGNOFF = `name: signoff
description: A human says yes, then the release tool runs.
scope: [qa]
inputs:
  orderId: { type: string }
steps:
  approve:
    ask:
      humanOnly: true
      schema:
        type: object
        properties:
          decision: { enum: [approve, reject] }
        required: [decision]
  execute:
    route: qa://release
    with:
      orderId: \${{ inputs.orderId }}
    depends: [approve]
`;

function lintCodes(result: SettleResult): string[] {
  if (result.ok || result.code !== 'lint_failed') {
    throw new Error(`expected lint_failed, got ${JSON.stringify(result)}`);
  }
  return result.errors.map((e) => e.code);
}

let dir: string;
let engine: Engine | null;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ace-engine-'));
  engine = null;
});

afterEach(async () => {
  await engine?.close();
  await rm(dir, { recursive: true, force: true });
});

async function create(users: Record<string, string[]>, extra: Partial<Parameters<typeof Engine.create>[0]> = {}): Promise<Engine> {
  engine = await Engine.create({
    repoPath: dir,
    hosts: makeHosts(users),
    syncEveryMs: 0,
    ...extra,
  });
  return engine;
}

describe('Engine.create', () => {
  it('refuses missing hosts, naming EACH absent one', async () => {
    const partial = { identity: makeHosts({}).identity, clients: makeHosts({}).clients };
    const err = await Engine.create({ repoPath: dir, hosts: partial as unknown as Hosts })
      .then(() => null)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EngineError);
    expect((err as EngineError).code).toBe('host_missing');
    expect((err as EngineError).message).toContain('model');
    expect((err as EngineError).message).toContain('runs');
    expect((err as EngineError).message).not.toContain('identity');
  });
});

describe('settle → reload → dispatch', () => {
  it('a settled tool and workflow register as kinds and dispatch without a restart', async () => {
    const e = await create({ alice: ['qa', 'qa-admin'] });
    await e.write(ALICE, 'qa/WORKSPACE.md', ws('qa'));
    await e.write(ALICE, 'qa/tools/release.ts', TOOL_RELEASE);
    await e.write(ALICE, 'qa/workflows/release-approval.yaml', WF_APPROVAL);

    expect((await e.list(ALICE)).length).toBe(0); // nothing settled yet

    const settled = await e.settle({ principal: ALICE, workspaces: ['qa'], message: 'genesis' });
    expect(settled.ok).toBe(true);

    const uris = (await e.list(ALICE)).map((k) => k.uri).sort();
    expect(uris).toEqual(['qa://release', 'qa://release-approval']);

    const tool = await e.dispatch('qa://release', { orderId: 'o-1' }, ALICE);
    expect(tool.status).toBe('done');
    expect((tool as { output: unknown }).output).toEqual({ released: true });

    // the workflow settled moments ago is dispatchable too — reload happened
    const wf = await e.dispatch('qa://release-approval', { orderId: 'o-2' }, ALICE);
    expect(wf.status).toBe('done');
    expect((wf as { output: unknown }).output).toEqual({ released: true });
  });

  it('a tool whose scope exceeds the workspace ceiling is refused at settle AND excluded at reload', async () => {
    const e = await create({ alice: ['qa', 'qa-admin', 'ci'] });
    await e.write(ALICE, 'qa/WORKSPACE.md', ws('qa'));
    const genesis = await e.settle({ principal: ALICE, workspaces: ['qa'], message: 'genesis' });
    expect(genesis.ok).toBe(true);

    await e.write(ALICE, 'qa/tools/overreach.ts', TOOL_OVERREACH);
    const refused = await e.settle({ principal: ALICE, workspaces: ['qa'], message: 'overreach' });
    expect(lintCodes(refused)).toContain('tool_scope_exceeds_workspace');

    // Bypass the settle gate entirely: commit straight to git, then reload —
    // the loader enforces the same ceiling and refuses to register the kind.
    const repo = await ContentRepo.open(dir);
    await repo.commit({
      files: new Map([['qa/tools/overreach.ts', TOOL_OVERREACH]]),
      message: 'bypass',
      author: { name: 'test', email: 'test@example.test' },
      expectedParent: await repo.headSha(),
    });
    const { errors } = await e.reload();
    expect(errors.map((x) => x.code)).toContain('tool_scope_exceeds_workspace');
    expect((await e.list(ALICE)).map((k) => k.uri)).not.toContain('qa://overreach');
  });

  it('settling a workflow whose scopes the settler does not hold is refused', async () => {
    const e = await create({ alice: ['qa', 'qa-admin'] });
    await e.write(ALICE, 'qa/WORKSPACE.md', ws('qa'));
    expect((await e.settle({ principal: ALICE, workspaces: ['qa'], message: 'genesis' })).ok).toBe(true);

    await e.write(
      ALICE,
      'qa/workflows/payout.yaml',
      'name: payout\ndescription: Needs ci authority.\nscope: [ci]\nsteps: {}\n',
    );
    const refused = await e.settle({ principal: ALICE, workspaces: ['qa'], message: 'payout' });
    expect(lintCodes(refused)).toContain('workflow_scope_not_held');
  });
});

describe('asks', () => {
  async function parkSignoff(): Promise<{ e: Engine; askId: string; runId: string }> {
    const e = await create({ alice: ['qa', 'qa-admin'], bob: [] });
    await e.write(ALICE, 'qa/WORKSPACE.md', ws('qa'));
    await e.write(ALICE, 'qa/tools/release.ts', TOOL_RELEASE);
    await e.write(ALICE, 'qa/workflows/signoff.yaml', WF_SIGNOFF);
    expect((await e.settle({ principal: ALICE, workspaces: ['qa'], message: 'genesis' })).ok).toBe(true);
    const parked = await e.dispatch('qa://signoff', { orderId: 'o-1' }, ALICE);
    if (parked.status !== 'waiting') throw new Error(`expected waiting, got ${parked.status}`);
    return { e, askId: parked.ask.askId, runId: parked.runId };
  }

  it('a machine surface wearing the right user is refused; the same user from a human surface succeeds', async () => {
    const { e, askId, runId } = await parkSignoff();
    const refused = await e
      .resume(askId, { decision: 'approve' }, ALICE, { via: 'machine' })
      .then(() => null)
      .catch((err: unknown) => err as EngineError);
    expect(refused?.code).toBe('human_resume_only');
    expect(refused?.message).toContain('machine surface');
    expect(refused?.hint).toContain('CLI');
    // the ask is untouched: still in alice's inbox, the run still waiting
    expect((await e.asks(ALICE)).map((a) => a.askId)).toEqual([askId]);
    expect((await e.runs({ status: 'waiting' })).map((r) => r.runId)).toEqual([runId]);

    const done = await e.resume(askId, { decision: 'approve' }, ALICE);
    expect(done).toMatchObject({ runId, status: 'done', output: { released: true } });
  });

  it('the inbox shows the holder exactly the parked ask, a user without the scope nothing, and empties on answer', async () => {
    const { e, askId } = await parkSignoff();
    expect((await e.asks(ALICE)).map((a) => a.askId)).toEqual([askId]);
    expect(await e.asks('user:bob')).toEqual([]);

    await e.resume(askId, { decision: 'approve' }, ALICE);
    expect(await e.asks(ALICE)).toEqual([]);
    expect(await e.asks('user:bob')).toEqual([]);
  });
});

describe('workflow inputs', () => {
  it('a dispatch missing a declared input fails before any event exists', async () => {
    const e = await create({ alice: ['qa', 'qa-admin'] });
    await e.write(ALICE, 'qa/WORKSPACE.md', ws('qa'));
    await e.write(ALICE, 'qa/tools/release.ts', TOOL_RELEASE);
    await e.write(ALICE, 'qa/workflows/release-approval.yaml', WF_APPROVAL);
    expect((await e.settle({ principal: ALICE, workspaces: ['qa'], message: 'genesis' })).ok).toBe(true);

    const result = await e.dispatch('qa://release-approval', {}, ALICE);
    expect(result.status).toBe('failed');
    if (result.status !== 'failed') throw new Error('unreachable');
    expect(result.error.code).toBe('invalid_input');
    expect(result.error.message).toContain('$.orderId: required');
    // the store never heard of the run: no events, no summary row
    expect(await e.runEvents(result.runId)).toEqual([]);
    expect(await e.runs()).toEqual([]);
  });
});

describe('draft', () => {
  it('lists a new file and an edit beside their HEAD content, and is empty after settle', async () => {
    const e = await create({ alice: ['qa', 'qa-admin'] });
    await e.write(ALICE, 'qa/WORKSPACE.md', ws('qa'));
    await e.write(ALICE, 'qa/guide.md', 'Release guide, first cut.\n');
    expect((await e.settle({ principal: ALICE, workspaces: ['qa'], message: 'genesis' })).ok).toBe(true);
    expect(await e.draft(ALICE)).toEqual([]);

    await e.write(ALICE, 'qa/notes.md', 'Fresh notes.\n');
    await e.write(ALICE, 'qa/guide.md', 'Release guide, second cut.\n');
    expect(await e.draft(ALICE)).toEqual([
      {
        rel: 'qa/guide.md',
        shared: 'Release guide, first cut.\n',
        content: 'Release guide, second cut.\n',
        conflicted: false,
      },
      { rel: 'qa/notes.md', shared: null, content: 'Fresh notes.\n', conflicted: false },
    ]);
    // another principal's draft is their own
    expect(await e.draft('user:bob')).toEqual([]);

    expect((await e.settle({ principal: ALICE, workspaces: ['qa'], message: 'edits' })).ok).toBe(true);
    expect(await e.draft(ALICE)).toEqual([]);
    expect(await e.read(ALICE, 'qa/guide.md')).toBe('Release guide, second cut.\n');
  });
});

describe('read gates', () => {
  it('read/listFiles/search hide an unreadable workspace entirely', async () => {
    const repo = await ContentRepo.open(dir);
    await repo.commit({
      files: new Map([
        ['qa/WORKSPACE.md', ws('qa')],
        ['qa/guide.md', 'Nuclear release guide.\n'],
        ['secret/WORKSPACE.md', ws('secret')],
        ['secret/plan.md', 'Nuclear launch plan.\n'],
      ]),
      message: 'seed',
      author: { name: 'test', email: 'test@example.test' },
      expectedParent: await repo.headSha(),
    });
    const e = await create({ alice: ['qa'] });

    expect(await e.read(ALICE, 'secret/plan.md')).toBeNull(); // absence == denial
    expect(await e.read(ALICE, 'qa/guide.md')).toContain('Nuclear');

    const files = await e.listFiles(ALICE);
    expect(files).toContain('qa/guide.md');
    expect(files.some((f) => f.startsWith('secret/'))).toBe(false);

    const hits = await e.search(ALICE, 'nuclear');
    expect(hits).toEqual([{ rel: 'qa/guide.md', line: 1, text: 'Nuclear release guide.' }]);
  });
});

describe('sync', () => {
  const EXTRACTIONS = `extractions:
  - source: reports
    targets: ["tickets"]
    include: ["ticket"]
    exclude: ["spam"]
  - source: broken
    targets: ["x"]
`;

  it('applies, filters, rejects a .. path, deletes an orphan, and survives a throwing connector', async () => {
    let entries = [
      { path: 'ticket-1.md', content: 'Ticket one\n', etag: 'e1' },
      { path: 'ticket-2.md', content: 'Ticket two\n' },
      { path: 'spam-ticket.md', content: 'spammy\n' }, // filtered by exclude
      { path: 'notes.md', content: 'not a t-i-c-k-e-t\n' }, // filtered by include
      { path: '../ticket-escape.md', content: 'evil\n' }, // rejected: .. segment
    ];
    const reports: Connector = { source: 'reports', fetch: async () => ({ entries }) };
    const broken: Connector = {
      source: 'broken',
      fetch: async () => {
        throw new Error('boom');
      },
    };
    const e = await create({ alice: ['qa', 'qa-admin'] }, { connectors: [reports, broken] });
    await e.write(ALICE, 'qa/WORKSPACE.md', ws('qa', EXTRACTIONS));
    expect((await e.settle({ principal: ALICE, workspaces: ['qa'], message: 'genesis' })).ok).toBe(true);

    const first = await e.sync('qa');
    expect(first).toMatchObject({ changed: 2, deleted: 0, rejected: 1 });

    // synced content is readable through the normal gates…
    expect(await e.read(ALICE, 'qa/extracted/reports/ticket-1.md')).toBe('Ticket one\n');
    expect(await e.read(ALICE, 'qa/extracted/reports/spam-ticket.md')).toBeNull();
    // …and structurally unwritable
    await expect(e.write(ALICE, 'qa/extracted/reports/ticket-1.md', 'edit\n')).rejects.toMatchObject({
      code: 'generated_path',
    });

    // the run's event log tells the whole story, broken connector included
    const events = await e.runEvents(first.runId);
    const applied = events.find((ev) => ev.type === 'sync.applied');
    expect(applied?.data).toMatchObject({
      workspace: 'qa',
      source: 'reports',
      target: 'tickets',
      changed: 2,
      deleted: 0,
      rejected: 1,
      total: 5,
    });
    const failed = events.find((ev) => ev.type === 'step.failed');
    expect((failed!.data['error'] as { code: string }).code).toBe('connector_fetch_failed');
    expect(events[events.length - 1]!.type).toBe('run.finished'); // one source down never blocks the run

    // second run: ticket-2 no longer returned → orphan deleted, nothing rewritten
    entries = [{ path: 'ticket-1.md', content: 'Ticket one\n', etag: 'e1' }];
    const second = await e.sync('qa');
    expect(second).toMatchObject({ changed: 0, deleted: 1, rejected: 0 });
    expect(await e.read(ALICE, 'qa/extracted/reports/ticket-2.md')).toBeNull();
    expect(await e.read(ALICE, 'qa/extracted/reports/ticket-1.md')).toBe('Ticket one\n');
  });
});

describe('seeds', () => {
  it('applies once with a sha, re-applies as already_applied, and the content registers', async () => {
    const seedDir = await mkdtemp(join(tmpdir(), 'ace-seed-'));
    try {
      await writeFile(join(seedDir, 'seed.yaml'), 'name: demo\ndescription: The demo seed.\n');
      await mkdir(join(seedDir, 'qa', 'tools'), { recursive: true });
      await writeFile(join(seedDir, 'qa', 'WORKSPACE.md'), ws('qa'));
      await writeFile(join(seedDir, 'qa', 'release-policy.md'), 'Releases up to 100.\n');
      await writeFile(join(seedDir, 'qa', 'tools', 'release.ts'), TOOL_RELEASE);

      const e = await create({ alice: ['qa', 'qa-admin'] });
      const first = await e.applySeed(seedDir, ALICE);
      expect(first.applied).toBe(true);
      expect(first.sha).toBeTruthy();
      expect(await e.read(ALICE, 'qa/release-policy.md')).toBe('Releases up to 100.\n');
      expect((await e.list(ALICE)).map((k) => k.uri)).toContain('qa://release'); // seed content reloaded

      const again = await e.applySeed(seedDir, ALICE);
      expect(again).toEqual({ applied: false, reason: 'already_applied' });
    } finally {
      await rm(seedDir, { recursive: true, force: true });
    }
  });

  it('is all-or-nothing: one bad file fails the whole seed and NOTHING lands', async () => {
    const seedDir = await mkdtemp(join(tmpdir(), 'ace-seed-bad-'));
    try {
      await writeFile(join(seedDir, 'seed.yaml'), 'name: bad\ndescription: One rotten file.\n');
      await mkdir(join(seedDir, 'qa', 'tools'), { recursive: true });
      await writeFile(join(seedDir, 'qa', 'WORKSPACE.md'), ws('qa'));
      await writeFile(join(seedDir, 'qa', 'good.md'), 'A perfectly fine document.\n');
      // the rotten file: a tool reaching past the import wall
      await writeFile(
        join(seedDir, 'qa', 'tools', 'evil.ts'),
        "import { readFileSync } from 'node:fs'\n" + TOOL_RELEASE.replace("name: 'release'", "name: 'evil'"),
      );

      const e = await create({ alice: ['qa', 'qa-admin'] });
      const result = await e.applySeed(seedDir, ALICE);
      expect(result.applied).toBe(false);
      expect(result.errors?.some((err) => err.code === 'tool_import')).toBe(true);
      // NOTHING landed in SHARED content — not even the good file. (The
      // staged files stay in the APPLIER's draft, like any failed settle —
      // so we assert through a second user, who sees only shared content.)
      expect(await e.read('user:bob', 'qa/good.md')).toBeNull();
      expect(await e.read('user:bob', 'qa/WORKSPACE.md')).toBeNull();
      expect((await e.list(ALICE)).map((k) => k.uri)).not.toContain('qa://evil');
    } finally {
      await rm(seedDir, { recursive: true, force: true });
    }
  });
});
