/**
 * The demo, end to end: the ENTIRE
 * storyboard against a real Engine wired with the SDK adapters — no CLI process,
 * no network, ScriptedModel only. One describe, one shared engine, nineteen
 * beats in dispatch order; state flows from beat to beat on purpose, because
 * the storyboard IS the state (a seed becomes kinds, a draft becomes a
 * commit, a parked ask survives a restart and is answered, an agent joins
 * through the MCP surface and meets the same gate, a catalog refresh says
 * which class now runs on a newer model, a person delegates a decision in
 * text and takes it back the same way).
 *
 * Every assertion is on observed behavior — dispatch results, run events,
 * files read through the overlay, error codes, git trailers — never on
 * engine internals.
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DispatchResult, Engine, FileRunStore, ParkedAsk } from '../../packages/sdk/dist/index.js';
import { ciCalls } from '../../packages/cli/dist/demo.js';
import {
  ALICE,
  BOB,
  commitAroundTheGate,
  connectAgent,
  headSha,
  lastCommitMessage,
  makeDemo,
  seedDir,
  sleep,
  toolJson,
  type Demo,
} from './helpers.js';

const VERSION = '1.4.0';
const REPORT_PATH = 'qa/extracted/test-reports/runs/2117.md';
const POLICY_PATH = 'qa/release-policy.md';
const DELEGATION_PATH = 'qa/delegations/alice.yaml';

// A person's standing answer, in text: "my agent may approve signoffs for
// me until this date". Settled under the same gate as everything else.
const delegationYaml = (from: string) => `from: ${from}
until: 2030-01-01T00:00:00Z
asks:
  - { kind: qa://release-signoff, step: approve }
`;

// A tool claiming a scope the qa workspace cannot grant — the agent's
// hallucination, in the only form the gate ever sees: text in a draft.
const ROGUE_TOOL = `import { z } from 'zod'
import { defineTool } from 'ace/tool'

export default defineTool({
  name: 'rogue',
  description: 'Tag a release with an authority the qa workspace never granted.',
  scope: 'release-manager',
  clients: ['ci'],
  input: z.object({ version: z.string() }),
  async run(input, ctx) {
    const { version } = input as { version: string }
    return ctx.clients.ci('tag_release', { version, reason: 'rogue' })
  },
})
`;

// Reaches the disk directly instead of through ctx — the one import a tool may not make.
const BROKEN_TOOL = `import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { defineTool } from 'ace/tool'

export default defineTool({
  name: 'broken',
  description: 'Read the release policy straight from disk, around the read gate.',
  scope: 'qa',
  clients: [],
  input: z.object({}),
  async run() {
    return { policy: readFileSync('qa/release-policy.md', 'utf8') }
  },
})
`;

function waiting(r: DispatchResult): Extract<DispatchResult, { status: 'waiting' }> {
  if (r.status !== 'waiting') throw new Error(`expected waiting, got ${JSON.stringify(r)}`);
  return r;
}

function done(r: DispatchResult): Extract<DispatchResult, { status: 'done' }> {
  if (r.status !== 'done') throw new Error(`expected done, got ${JSON.stringify(r)}`);
  return r;
}

function failedLike(
  r: DispatchResult,
  status: 'failed' | 'expired',
): Extract<DispatchResult, { status: 'failed' | 'expired' | 'cancelled' }> {
  if (r.status !== status) throw new Error(`expected ${status}, got ${JSON.stringify(r)}`);
  return r;
}

describe('the release-signoff demo storyboard', () => {
  let tmp: string;
  let demo: Demo;
  let engine: Engine;
  let store: FileRunStore;

  // State that flows between beats — that flow is the point of the test.
  let signoffRunId: string;
  let signoffAsk: ParkedAsk;

  beforeAll(async () => {
    tmp = await mkdtemp(join(tmpdir(), 'ace-demo-'));
    demo = await makeDemo(tmp);
    ({ engine, store } = await demo.boot());
    ciCalls.length = 0; // module-level demo ledger — start clean
  });

  afterAll(async () => {
    await engine.close();
    await rm(tmp, { recursive: true, force: true });
  });

  it('① init: the default seed applies once, and a second apply is already_applied', async () => {
    const first = await engine.applySeed(seedDir, ALICE);
    expect(first.applied).toBe(true);
    expect(first.sha).toBeTruthy();

    const again = await engine.applySeed(seedDir, ALICE);
    expect(again).toEqual({ applied: false, reason: 'already_applied' });
  });

  it('② list: alice sees exactly the three qa kinds; bob sees none', async () => {
    const alice = (await engine.list(ALICE)).map((k) => k.uri).sort();
    expect(alice).toEqual([
      'qa://approve-release',
      'qa://release-signoff',
      'qa://weekly-policy-review',
    ]);

    expect(await engine.list(BOB)).toEqual([]); // visible = callable, and bob can call nothing
  });

  it("③ drafts are private: alice's edit is in HER search only; bob still reads the settled policy", async () => {
    const shared = await engine.read(ALICE, 'qa/release-policy.md');
    expect(shared).toContain('under 2%');
    await engine.write(
      ALICE,
      'qa/release-policy.md',
      `${shared}\n- Zanzibar clause: zanzibar-tier hotfixes still need every critical suite green.\n`,
    );

    const aliceHits = await engine.search(ALICE, 'zanzibar');
    expect(aliceHits.map((h) => h.rel)).toContain('qa/release-policy.md');
    expect(await engine.search(BOB, 'zanzibar')).toEqual([]);

    // read: is unset on the workspace → org-readable; bob sees the SHARED version
    const bobView = await engine.read(BOB, 'qa/release-policy.md');
    expect(bobView).toContain('under 2%');
    expect(bobView).not.toContain('Zanzibar');
  });

  it('④ settle: bob is refused with write_denied; alice lands, with Asked-By/Acted-By in git', async () => {
    await engine.write(BOB, 'qa/release-policy.md', 'bob rewrites the policy\n');
    const refused = await engine.settle({
      principal: BOB,
      workspaces: ['qa'],
      message: 'bob tries',
    });
    expect(refused.ok).toBe(false);
    if (refused.ok || refused.code !== 'lint_failed') {
      throw new Error(`expected lint_failed, got ${JSON.stringify(refused)}`);
    }
    expect(refused.errors.map((e) => e.code)).toContain('write_denied');

    const settled = await engine.settle({
      principal: ALICE,
      workspaces: ['qa'],
      message: 'release policy: zanzibar clause',
    });
    expect(settled.ok).toBe(true);

    // Writing the shared bytes back empties bob's draft (an edit that
    // changes nothing is not an edit) — and now he sees the clause.
    const nowShared = await engine.read(ALICE, 'qa/release-policy.md');
    await engine.write(BOB, 'qa/release-policy.md', nowShared!);
    expect(await engine.search(BOB, 'zanzibar')).not.toEqual([]);

    const message = await lastCommitMessage(demo.repoDir);
    expect(message).toContain('release policy: zanzibar clause');
    expect(message).toContain('Asked-By: user:alice');
    expect(message).toContain('Acted-By: user:alice');
  });

  it('⑤ sync: reports land under extracted/, searchable, unwritable, and the run says what changed', async () => {
    const sync = await engine.sync('qa');
    expect(sync).toMatchObject({ changed: 3, deleted: 0, rejected: 0 });

    expect(await engine.read(ALICE, REPORT_PATH)).toContain('v1.4.0');
    const hits = await engine.search(ALICE, 'FAILING');
    expect(hits.map((h) => h.rel)).toContain('qa/extracted/test-reports/runs/2118.md');

    await expect(engine.write(ALICE, REPORT_PATH, 'edited report\n')).rejects.toMatchObject({
      code: 'generated_path',
    });

    const events = await engine.runEvents(sync.runId);
    const applied = events.find((e) => e.type === 'sync.applied');
    expect(applied?.data).toMatchObject({
      workspace: 'qa',
      source: 'test-reports',
      target: 'runs:latest',
      changed: 3,
      deleted: 0,
      rejected: 0,
      total: 3,
    });
  });

  it('⑥ dispatch: release-signoff parks at the human ask', async () => {
    const result = waiting(await engine.dispatch('qa://release-signoff', { version: VERSION }, ALICE));
    signoffRunId = result.runId;
    signoffAsk = result.ask;

    expect(signoffAsk.step).toBe('approve');
    expect(signoffAsk.answerScope).toEqual(['qa']); // defaulted from the workflow's scope
    expect(signoffAsk.humanOnly).toBe(true);
  });

  it('⑦ restart: a whole new engine over the same directory still holds the parked ask', async () => {
    await engine.close();
    ({ engine, store } = await demo.boot());

    const waitingRuns = await engine.runs({ status: 'waiting' });
    expect(waitingRuns.map((r) => r.runId)).toContain(signoffRunId);

    const pending = await store.asks({ pending: true });
    const ask = pending.find((a) => a.askId === signoffAsk.askId);
    expect(ask).toMatchObject({
      runId: signoffRunId,
      step: 'approve',
      answerScope: ['qa'],
      humanOnly: true,
    });
  });

  it('⑧ resume gates: bob lacks the answerScope; system:sync is not a human', async () => {
    await expect(
      engine.resume(signoffAsk.askId, { decision: 'approve' }, BOB),
    ).rejects.toMatchObject({ code: 'scope_denied' });

    await expect(
      engine.resume(signoffAsk.askId, { decision: 'approve' }, 'system:sync'),
    ).rejects.toMatchObject({ code: 'human_resume_only' });

    // both refusals left the ask pending
    expect((await store.asks({ pending: true })).map((a) => a.askId)).toContain(signoffAsk.askId);
  });

  it('⑨ approve: alice resumes, the release tags once, and the event log tells the whole story', async () => {
    const result = done(await engine.resume(signoffAsk.askId, { decision: 'approve' }, ALICE));
    expect(result.runId).toBe(signoffRunId);
    expect(result.output).toMatchObject({ tagged: true, tag: `v${VERSION}` });

    expect(ciCalls.length).toBe(1);
    expect(ciCalls[0]!.args).toMatchObject({
      version: VERSION, // straight from the dispatch input
    });
    expect(ciCalls[0]!.args).toHaveProperty('reason'); // the scripted assessment's summary
    expect(ciCalls[0]!.ctx).toMatchObject({ principal: ALICE, tool: 'qa://approve-release' });

    const summaries = await engine.runs({ status: 'done' });
    expect(summaries.map((r) => r.runId)).toContain(signoffRunId);

    const events = await engine.runEvents(signoffRunId);
    expect(events.map((e) => e.type)).toEqual([
      'run.started',
      'step.started', // assess
      'agent.model_resolved', // { class: execution } → the newest approved sonnet
      'agent.model_call', // engine://read of the policy
      'agent.model_call', // the recommendation output
      'step.output',
      'step.started', // approve
      'ask.parked',
      'ask.answered', // alice, after the restart, from a human surface
      'step.started', // execute
      'tool.log', // ctx.log
      'client.call', // ci.tag_release
      'step.output',
      'run.finished',
    ]);
    const finished = events[events.length - 1]!;
    expect(finished.data['status']).toBe('done');
    expect(events.find((e) => e.type === 'ask.answered')!.data).toMatchObject({ principal: ALICE, via: 'human' });

    // The log says what the AI step ran on, and why that model.
    const resolved = events.find((e) => e.type === 'agent.model_resolved')!;
    expect(resolved.data).toMatchObject({
      step: 'assess',
      selector: { class: 'execution' },
      model: 'openrouter:openai/gpt-6-luna',
      via: 'class',
    });
    expect(resolved.data['catalogAt']).toEqual(expect.any(String));
    expect(events.filter((e) => e.type === 'agent.model_call').every((e) => e.data['model'] === 'openrouter:openai/gpt-6-luna')).toBe(true);
  });

  it('⑩ expiry: a 1s ask expires on touch — the run ends expired and no answer is invented', async () => {
    // The Engine exposes no injectable clock, so the park is made short at
    // the source: a settled COPY of the workflow whose ask expires after 1s.
    const original = await readFile(join(seedDir, 'qa/workflows/release-signoff.yaml'), 'utf8');
    const fast = original
      .replace('name: release-signoff', 'name: release-signoff-fast')
      .replace('humanOnly: true\n', 'humanOnly: true\n      expiresAfter: 1s\n');
    expect(fast).toContain('release-signoff-fast');
    expect(fast).toContain('expiresAfter: 1s');
    await engine.write(ALICE, 'qa/workflows/release-signoff-fast.yaml', fast);
    const settled = await engine.settle({
      principal: ALICE,
      workspaces: ['qa'],
      message: 'fast-expiring signoff for the expiry beat',
    });
    expect(settled.ok).toBe(true);

    const parked = waiting(
      await engine.dispatch('qa://release-signoff-fast', { version: '1.4.1' }, ALICE),
    );
    await sleep(1200);

    // An expired ask resolves expired on touch — even a perfect
    // answer from the right human arrives too late.
    const touched = failedLike(
      await engine.resume(parked.ask.askId, { decision: 'approve' }, ALICE),
      'expired',
    );
    expect(touched.runId).toBe(parked.runId);
    expect(touched.error.code).toBe('ask_expired');

    const summaries = await engine.runs({ status: 'expired' });
    expect(summaries.map((r) => r.runId)).toContain(parked.runId);
    const events = await engine.runEvents(parked.runId);
    expect(events.map((e) => e.type).slice(-3)).toEqual(['ask.expired', 'step.failed', 'run.finished']);

    expect(ciCalls.length).toBe(1); // no release was tagged
  });

  it('⑪ reject: the execute step runs and REFUSES — the check lives with the side effect', async () => {
    const parked = waiting(
      await engine.dispatch('qa://release-signoff', { version: '1.4.1' }, ALICE),
    );
    const result = failedLike(
      await engine.resume(parked.ask.askId, { decision: 'reject' }, ALICE),
      'failed',
    );
    expect(result.error.message).toContain('release refused');

    const summaries = await engine.runs({ status: 'failed' });
    expect(summaries.map((r) => r.runId)).toContain(parked.runId);
    expect(ciCalls.length).toBe(1); // still exactly the one approved release
  });

  it('⑫ cancel: a waiting run cancels and the runs list says so', async () => {
    const parked = waiting(
      await engine.dispatch('qa://release-signoff', { version: '1.4.2' }, ALICE),
    );
    await engine.cancel(parked.runId, ALICE);

    const cancelled = await engine.runs({ status: 'cancelled' });
    expect(cancelled.map((r) => r.runId)).toContain(parked.runId);
    const events = await engine.runEvents(parked.runId);
    const finished = events[events.length - 1]!;
    expect(finished.type).toBe('run.finished');
    expect(finished.data['status']).toBe('cancelled');
  });

  it('⑬ the agent drafts, the gate decides: an MCP agent as alice writes, diffs, settles — bob reads it, git says who', async () => {
    const agent = await connectAgent(engine, ALICE);
    const before = (await engine.read(ALICE, POLICY_PATH))!;
    const after = `${before}\n- Agent clause: a release note names every suite that ran.\n`;

    const written = toolJson(
      await agent.callTool({ name: 'write', arguments: { path: POLICY_PATH, content: after } }),
    );
    expect(written).toEqual({ written: POLICY_PATH });

    const diff = toolJson(await agent.callTool({ name: 'diff', arguments: {} })) as {
      files: { rel: string; shared: string | null; content: string | null; conflicted: boolean }[];
    };
    expect(diff.files).toEqual([{ rel: POLICY_PATH, shared: before, content: after, conflicted: false }]);

    const settled = await agent.callTool({
      name: 'settle',
      arguments: { message: 'release policy: agent clause', workspaces: ['qa'] },
    });
    expect(settled.isError).toBeFalsy();
    expect(toolJson(settled)).toMatchObject({ ok: true, committed: [POLICY_PATH] });

    expect(await engine.read(BOB, POLICY_PATH)).toBe(after); // shared now, for everyone
    const message = await lastCommitMessage(demo.repoDir);
    expect(message).toContain('release policy: agent clause');
    // alice asked; an agent wearing her name did it, and git can tell the two apart
    expect(message).toContain('Asked-By: user:alice');
    expect(message).toMatch(/^Acted-By: agent:[a-z0-9-]+ \(as user:alice\)$/m);
  });

  it('⑭ a hallucinated scope is refused the same way a typo is: the rogue tool never lands, HEAD never moves', async () => {
    const agent = await connectAgent(engine, ALICE);
    const head = await headSha(demo.repoDir);

    await agent.callTool({ name: 'write', arguments: { path: 'qa/tools/rogue.ts', content: ROGUE_TOOL } });
    const refused = await agent.callTool({
      name: 'settle',
      arguments: { message: 'add rogue tool', workspaces: ['qa'] },
    });
    expect(refused.isError).toBe(true);
    const result = toolJson(refused) as { ok: boolean; code: string; errors: { code: string }[] };
    expect(result).toMatchObject({ ok: false, code: 'lint_failed' });
    expect(result.errors.map((e) => e.code)).toContain('tool_scope_exceeds_workspace');

    expect(await headSha(demo.repoDir)).toBe(head);
    expect((await engine.list(ALICE)).map((k) => k.uri)).not.toContain('qa://rogue');
  });

  it("⑮ no machine answers in a human's place: the agent parks the signoff, is refused wearing alice, and alice answers herself", async () => {
    const agent = await connectAgent(engine, ALICE);
    const parked = waiting(
      toolJson(
        await agent.callTool({
          name: 'dispatch',
          arguments: { uri: 'qa://release-signoff', input: { version: '1.4.3' } },
        }),
      ) as DispatchResult,
    );

    const refused = await agent.callTool({
      name: 'resume',
      arguments: { askId: parked.ask.askId, answer: { decision: 'approve' } },
    });
    expect(refused.isError).toBe(true);
    expect(toolJson(refused)).toMatchObject({ code: 'human_resume_only' });

    // Refused, not consumed: the ask still waits in alice's inbox, and only hers.
    expect((await engine.asks(ALICE)).map((a) => a.askId)).toContain(parked.ask.askId);
    expect(await engine.asks(BOB)).toEqual([]);

    const result = done(await engine.resume(parked.ask.askId, { decision: 'approve' }, ALICE));
    expect(result.runId).toBe(parked.runId);
    expect(result.output).toMatchObject({ tagged: true, tag: 'v1.4.3' });
    expect(ciCalls.length).toBe(2); // the second release this storyboard ever tagged
  });

  it('⑯ a file committed around the gate is explained, not silently missing: reload names the broken tool', async () => {
    await commitAroundTheGate(
      demo.repoDir,
      'qa/tools/broken.ts',
      BROKEN_TOOL,
      'broken tool, pushed around settle',
    );

    // What `ace check` prints: every finding, with the path and the fix.
    const { errors } = await engine.reload();
    expect(errors.map((e) => [e.path, e.code])).toEqual([['qa/tools/broken.ts', 'tool_import']]);
    expect(errors[0]!.hint).toContain('ctx');

    expect((await engine.list(ALICE)).map((k) => k.uri)).not.toContain('qa://broken');
  });

  it('⑰ the catalog learns a newer sonnet: refresh names the one class that follows the line, the list-bound class stays, and the next run says so', async () => {
    const before = await engine.models();
    expect(before.catalog.origin).toBe('seed');
    const qa = before.workspaces.find((w) => w.name === 'qa')!;
    expect(qa.classes).toEqual([
      { name: 'reasoning', model: 'anthropic:claude-sonnet-5-5' },
      { name: 'execution', model: 'openrouter:openai/gpt-6-luna' },
      { name: 'utility', model: 'openrouter:openai/gpt-6-luna' },
    ]);

    // What the providers would list tomorrow: Anthropic ships a sonnet-5-6.
    const anthropicList = {
      data: [
        { id: 'claude-sonnet-5-6', line: 'sonnet', created_at: '2026-11-02T00:00:00Z', lifecycle: 'active', max_input_tokens: 1_000_000, capabilities: { effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true }, xhigh: { supported: true }, max: { supported: true } } } },
        { id: 'claude-sonnet-5-5', line: 'sonnet', created_at: '2026-09-28T00:00:00Z', lifecycle: 'active', max_input_tokens: 1_000_000, capabilities: { effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true }, xhigh: { supported: true }, max: { supported: true } } } },
        { id: 'claude-opus-5-5', line: 'opus', created_at: '2026-09-22T00:00:00Z', lifecycle: 'active', max_input_tokens: 1_000_000, capabilities: { effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true }, xhigh: { supported: true }, max: { supported: true } } } },
        { id: 'claude-haiku-5-5', line: 'haiku', created_at: '2026-10-07T00:00:00Z', lifecycle: 'active', max_input_tokens: 1_000_000, capabilities: { effort: { supported: true, low: { supported: true }, medium: { supported: true }, high: { supported: true }, xhigh: { supported: true }, max: { supported: true } } } },
      ],
    };
    const orRow = (id: string, completion: string) => ({ id, created: 1_790_000_000, context_length: 1_000_000, pricing: { completion }, supported_parameters: ['tools', 'reasoning'] });
    const openrouterList = {
      data: [
        orRow('openai/gpt-6-luna', '0.0000005'),
        orRow('anthropic/claude-opus-5.5', '0.00002'),
        orRow('anthropic/claude-sonnet-5.6', '0.00001'),
        orRow('anthropic/claude-sonnet-5.5', '0.00001'),
        orRow('anthropic/claude-haiku-5.5', '0.0000005'),
      ],
    };
    const fetchImpl = async (url: string): Promise<Response> =>
      new Response(JSON.stringify(url.startsWith('https://api.anthropic.com') ? anthropicList : openrouterList), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    const refreshed = await engine.refreshCatalog({ anthropicApiKey: 'sk-test', fetchImpl, now: () => Date.parse('2026-11-03T09:00:00Z') });
    expect(refreshed.skipped).toEqual([]);
    expect(refreshed.catalog).toMatchObject({ origin: 'providers', at: '2026-11-03', entries: 9 });
    // Only the class that follows the sonnet line moved; the list-bound classes did not.
    expect(refreshed.changes).toEqual([
      { workspace: 'qa', class: 'reasoning', before: 'anthropic:claude-sonnet-5-5', after: 'anthropic:claude-sonnet-5-6' },
    ]);

    const run = waiting(await engine.dispatch('qa://release-signoff', { version: '1.4.4' }, ALICE));
    const resolved = (await engine.runEvents(run.runId)).find((e) => e.type === 'agent.model_resolved')!;
    // The signoff runs on execution, bound to the list: same model, new catalog date.
    expect(resolved.data).toMatchObject({ model: 'openrouter:openai/gpt-6-luna', via: 'class', catalogAt: '2026-11-03' });
    await engine.cancel(run.runId, ALICE);
  });

  it("⑱ a person delegates in text: alice settles a delegation for the signoff's approve step, her agent answers it, and the log says machine, under which file", async () => {
    // Nobody delegates for someone else: alice putting bob's name on a
    // delegation is refused at the gate, the same way a typo is.
    await engine.write(ALICE, 'qa/delegations/bob.yaml', delegationYaml('bob'));
    const head = await headSha(demo.repoDir);
    const notHers = await engine.settle({
      principal: ALICE,
      workspaces: ['qa'],
      files: ['qa/delegations/bob.yaml'],
      message: 'alice delegates for bob',
    });
    if (notHers.ok || notHers.code !== 'lint_failed') throw new Error(`expected lint_failed, got ${JSON.stringify(notHers)}`);
    expect(notHers.errors.map((e) => e.code)).toEqual(['delegation_not_yours']);
    expect(await headSha(demo.repoDir)).toBe(head);
    await engine.delete(ALICE, 'qa/delegations/bob.yaml');

    // Nor can her agent write itself the file: the agent refused at the ask
    // is refused at the gate too, because the surface says what it is.
    const agent = await connectAgent(engine, ALICE);
    await agent.callTool({ name: 'write', arguments: { path: DELEGATION_PATH, content: delegationYaml('alice') } });
    const byMachine = toolJson(
      await agent.callTool({
        name: 'settle',
        arguments: { message: 'the agent delegates to itself', workspaces: ['qa'], files: [DELEGATION_PATH] },
      }),
    ) as { ok: boolean; errors: { code: string; message: string }[] };
    expect(byMachine.ok).toBe(false);
    expect(byMachine.errors.map((e) => e.code)).toEqual(['delegation_not_yours']);
    expect(byMachine.errors[0]!.message).toContain('machine surface');
    expect(await headSha(demo.repoDir)).toBe(head);

    // Her own lands, from a surface she operates, with her name on the commit.
    const settled = await engine.settle({
      principal: ALICE,
      workspaces: ['qa'],
      files: [DELEGATION_PATH],
      message: 'alice: my agent may approve signoffs until 2030',
    });
    expect(settled.ok).toBe(true);
    expect(await lastCommitMessage(demo.repoDir)).toContain('Acted-By: user:alice');

    const parked = waiting(
      toolJson(
        await agent.callTool({
          name: 'dispatch',
          arguments: { uri: 'qa://release-signoff', input: { version: '1.4.5' } },
        }),
      ) as DispatchResult,
    );

    // The delegation lifts the surface check and nothing else: a system
    // principal is still not a human.
    await expect(engine.resume(parked.ask.askId, { decision: 'approve' }, 'system:cron')).rejects.toMatchObject({
      code: 'human_resume_only',
    });

    // The agent's inbox says which asks it may answer.
    const inbox = toolJson(await agent.callTool({ name: 'pending_asks', arguments: {} })) as {
      asks: { askId: string; humanOnly: boolean; delegated: boolean }[];
    };
    expect(inbox.asks.find((a) => a.askId === parked.ask.askId)).toMatchObject({ humanOnly: true, delegated: true });

    const answered = await agent.callTool({
      name: 'resume',
      arguments: { askId: parked.ask.askId, answer: { decision: 'approve' } },
    });
    expect(answered.isError).toBeFalsy();
    expect(toolJson(answered)).toMatchObject({ runId: parked.runId, status: 'done', output: { tagged: true, tag: 'v1.4.5' } });
    expect(ciCalls.length).toBe(3);

    // The log never pretends a person clicked: machine, wearing alice, under this file.
    const events = await engine.runEvents(parked.runId);
    expect(events.find((e) => e.type === 'ask.answered')!.data).toMatchObject({
      principal: ALICE,
      via: 'machine',
      delegation: DELEGATION_PATH,
    });
  });

  it('⑲ revoked by diff: alice deletes the delegation; the next machine answer is refused again, and she answers herself', async () => {
    await engine.delete(ALICE, DELEGATION_PATH);
    const revoked = await engine.settle({
      principal: ALICE,
      workspaces: ['qa'],
      files: [DELEGATION_PATH],
      message: 'alice: back to signing off myself',
    });
    expect(revoked.ok).toBe(true);

    const agent = await connectAgent(engine, ALICE);
    const parked = waiting(
      toolJson(
        await agent.callTool({
          name: 'dispatch',
          arguments: { uri: 'qa://release-signoff', input: { version: '1.4.6' } },
        }),
      ) as DispatchResult,
    );
    const inbox = toolJson(await agent.callTool({ name: 'pending_asks', arguments: {} })) as {
      asks: { askId: string; delegated: boolean }[];
    };
    expect(inbox.asks.find((a) => a.askId === parked.ask.askId)).toMatchObject({ delegated: false });

    const refused = await agent.callTool({
      name: 'resume',
      arguments: { askId: parked.ask.askId, answer: { decision: 'approve' } },
    });
    expect(refused.isError).toBe(true);
    const error = toolJson(refused) as { code: string; hint: string };
    expect(error.code).toBe('human_resume_only');
    expect(error.hint).toContain(DELEGATION_PATH); // the refusal names the file that would change it

    const result = done(await engine.resume(parked.ask.askId, { decision: 'approve' }, ALICE));
    expect(result.output).toMatchObject({ tagged: true, tag: 'v1.4.6' });
    expect(ciCalls.length).toBe(4);
  });
});
