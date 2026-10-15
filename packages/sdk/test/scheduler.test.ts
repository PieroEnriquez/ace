/**
 * The scheduler's rule, proven over a real engine: a settled workflow
 * carrying trigger.cron fires as system:cron with the workflow's declared
 * scopes, and three consecutive failing runs disarm it.
 *
 * Real time, deliberately: the timer is armed inside settle, under git
 * child processes and the esbuild tool compile, so a faked clock would
 * have to sit under those too. A one-second cron keeps every real wait
 * short, and each wait is bounded.
 */

import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { FileRunStore } from '../src/adapters/runstore-files.js';
import { Engine } from '../src/engine.js';
import type { Hosts, RunSummary } from '../src/hosts.js';

const ALICE = 'user:alice';
const TICK = 'qa://tick';

const WORKSPACE = `---
name: qa
description: The qa workspace.
admin: qa-admin
read: qa
write: qa
---
Prose for qa.
`;

function tool(name: string, body: string): string {
  return `import { z } from 'zod'
import { defineTool } from 'ace/tool'

export default defineTool({
  name: '${name}',
  description: 'A ${name} tool.',
  scope: 'qa',
  clients: [],
  input: z.object({}),
  async run() {
    ${body}
  },
})
`;
}

const TOOL_PING = tool('ping', 'return { pong: true }');
const TOOL_BOOM = tool('boom', "throw new Error('boom')");

/** Every second, as a single route step to `route`. */
function tickWorkflow(route: string): string {
  return `name: tick
description: Ticks once a second.
scope: [qa]
trigger:
  cron: "* * * * * *"
steps:
  run:
    route: ${route}
`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Polls every 100ms until `done` or the deadline; returns the last probe. */
async function pollUntil<T>(
  probe: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs: number,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (done(value) || Date.now() >= deadline) return value;
    await sleep(100);
  }
}

let dir: string;
let store: FileRunStore;
let engine: Engine | null;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ace-scheduler-'));
  await mkdir(join(dir, 'runstore'));
  store = new FileRunStore(join(dir, 'runstore'));
  engine = null;
});

afterEach(async () => {
  await engine?.close();
  await rm(dir, { recursive: true, force: true });
});

async function settleTick(toolName: string, toolSource: string): Promise<Engine> {
  const hosts: Hosts = {
    identity: {
      resolveScopes: async () => new Set(['qa', 'qa-admin']),
      isRevoked: async () => false,
    },
    clients: { describe: () => [], call: async () => ({ ok: true }) },
    model: { complete: async () => ({ kind: 'output', output: {} }) },
    runs: store,
  };
  engine = await Engine.create({ repoPath: join(dir, 'repo'), hosts, syncEveryMs: 0 });
  await engine.write(ALICE, 'qa/WORKSPACE.md', WORKSPACE);
  await engine.write(ALICE, `qa/tools/${toolName}.ts`, toolSource);
  await engine.write(ALICE, 'qa/workflows/tick.yaml', tickWorkflow(`qa://${toolName}`));
  const settled = await engine.settle({ principal: ALICE, workspaces: ['qa'], message: 'tick' });
  expect(settled.ok).toBe(true);
  return engine;
}

function cronRuns(): Promise<RunSummary[]> {
  return store.list({ kind: TICK }).then((rows) => rows.filter((r) => r.principal === 'system:cron'));
}

it('a settled workflow with trigger.cron fires as system:cron, carrying the declared scopes', async () => {
  const e = await settleTick('ping', TOOL_PING);

  const runs = await pollUntil(cronRuns, (rows) => rows.length > 0, 5_000);
  expect(runs.length).toBeGreaterThan(0);

  // Nobody dispatched this: the run's own first event names the principal
  // and the fixed scopes the lint verified alice held at settle time.
  const events = await e.runEvents(runs[runs.length - 1]!.runId);
  expect(events[0]).toMatchObject({
    type: 'run.started',
    data: { kind: TICK, principal: 'system:cron', scopes: ['qa'] },
  });
});

it('three consecutive failing runs disarm the schedule', async () => {
  await settleTick('boom', TOOL_BOOM);

  const failed = await pollUntil(
    cronRuns,
    (rows) => rows.filter((r) => r.status === 'failed').length >= 3,
    8_000,
  );
  expect(failed.map((r) => r.status)).toEqual(['failed', 'failed', 'failed']);

  // Disarmed: the next ticks come and go and no fourth run appears.
  await sleep(2_500);
  expect(await cronRuns()).toHaveLength(3);
});
