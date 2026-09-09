/**
 * The demo, end to end (SPEC §18): the ENTIRE
 * storyboard against a real Engine wired with the SDK adapters — no CLI process,
 * no network, ScriptedModel only. One describe, one shared engine, twelve
 * beats in dispatch order; state flows from beat to beat on purpose, because
 * the storyboard IS the state (a seed becomes kinds, a draft becomes a
 * commit, a parked ask survives a restart and is answered).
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
import { ALICE, BOB, lastCommitMessage, makeDemo, seedDir, sleep, type Demo } from './helpers.js';

const VERSION = '1.4.0';
const REPORT_PATH = 'qa/extracted/test-reports/runs/2117.md';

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

describe('the release-signoff demo storyboard (SPEC §18)', () => {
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

  it('② list: alice sees exactly the two qa kinds; bob sees neither', async () => {
    const alice = (await engine.list(ALICE)).map((k) => k.uri).sort();
    expect(alice).toEqual(['qa://approve-release', 'qa://release-signoff']);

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
    // changes nothing is not an edit, SPEC §4) — and now he sees the clause.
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
    expect(signoffAsk.answerScope).toEqual(['qa']); // defaulted from the workflow's scope (D28-②)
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
      'agent.model_call', // engine://read of the policy
      'agent.model_call', // the recommendation output
      'step.output',
      'step.started', // approve
      'ask.parked',
      'ask.answered', // alice, after the restart
      'step.started', // execute
      'tool.log', // ctx.log
      'client.call', // ci.tag_release
      'step.output',
      'run.finished',
    ]);
    const finished = events[events.length - 1]!;
    expect(finished.data['status']).toBe('done');
  });

  it('⑩ expiry: a 1s ask expires on touch — the run ends expired and no answer is invented', async () => {
    // The Engine exposes no clock and no sweep, so the park is made short at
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

    // SPEC §11: an expired ask resolves expired on touch — even a perfect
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
});
