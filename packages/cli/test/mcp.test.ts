// The MCP surface over a real seeded engine: a linked in-memory client drives
// the same beats as the CLI storyboard, and the engine's refusals come back
// as tool results the agent can read — never protocol failures.

import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import {
  Engine,
  FileIdentityHost,
  FileRunStore,
  ScriptedModel,
  makeClientsHost,
  writeUsersFile,
} from '@ace-ai/sdk';
import { demoCiRows, releaseDemoScript, testReportsConnector } from '../src/demo.js';
import { createMcpServer } from '../src/mcp.js';

const SEED_DIR = fileURLToPath(new URL('../../../seeds/default', import.meta.url));

let tmp: string;
let repoDir: string;
let engine: Engine;

async function connect(principal: string): Promise<Client> {
  const client = new Client({ name: 'test-agent', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer(engine, principal).connect(a);
  await client.connect(b);
  return client;
}

function textOf(result: { content?: unknown }): unknown {
  const blocks = result.content as { type: string; text: string }[];
  return JSON.parse(blocks[0]!.text);
}

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim();
}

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

async function parkSignoff(alice: Client): Promise<{ runId: string; askId: string }> {
  const dispatched = textOf(
    await alice.callTool({
      name: 'dispatch',
      arguments: { uri: 'qa://release-signoff', input: { version: '1.4.0' } },
    }),
  ) as { status: string; runId: string; ask: { askId: string } };
  expect(dispatched.status).toBe('waiting');
  return { runId: dispatched.runId, askId: dispatched.ask.askId };
}

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'ace-mcp-'));
  repoDir = join(tmp, 'repo');
  await mkdir(repoDir, { recursive: true });
  const usersFile = await writeUsersFile(join(tmp, 'host'), [
    { id: 'alice', scopes: ['qa', 'admin'] },
    { id: 'bob', scopes: [] },
  ]);
  engine = await Engine.create({
    repoPath: repoDir,
    hosts: {
      identity: new FileIdentityHost(usersFile),
      clients: makeClientsHost(demoCiRows()),
      model: new ScriptedModel(releaseDemoScript()),
      runs: new FileRunStore(join(tmp, 'runstore')),
    },
    connectors: [testReportsConnector()],
    syncEveryMs: 0,
  });
  await engine.applySeed(SEED_DIR, 'user:alice');
});

afterEach(async () => {
  await engine.close();
  await rm(tmp, { recursive: true, force: true });
});

describe('ace mcp', () => {
  it('exposes the thirteen engine verbs as tools', async () => {
    const client = await connect('user:alice');
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'delete',
      'diff',
      'dispatch',
      'list_files',
      'list_kinds',
      'pending_asks',
      'read',
      'resume',
      'run_events',
      'runs',
      'search',
      'settle',
      'write',
    ]);
    // A client may run a read-only tool without asking; nothing that drafts,
    // settles, dispatches or answers may ever claim to be one.
    expect(tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name).sort()).toEqual([
      'diff',
      'list_files',
      'list_kinds',
      'pending_asks',
      'read',
      'run_events',
      'runs',
      'search',
    ]);
  });

  it('reads and lists as the connected principal — bob sees nothing alice-only', async () => {
    const alice = await connect('user:alice');
    const read = textOf(await alice.callTool({ name: 'read', arguments: { path: 'qa/release-policy.md' } }));
    expect(read).toMatchObject({ path: 'qa/release-policy.md' });

    const aliceKinds = textOf(await alice.callTool({ name: 'list_kinds', arguments: {} })) as {
      kinds: unknown[];
    };
    expect(aliceKinds.kinds.length).toBeGreaterThan(0);

    const bob = await connect('user:bob');
    const bobKinds = textOf(await bob.callTool({ name: 'list_kinds', arguments: {} })) as {
      kinds: unknown[];
    };
    expect(bobKinds.kinds).toEqual([]);
  });

  it('dispatch parks on the human ask; the machine-side story is in run_events', async () => {
    const alice = await connect('user:alice');
    const dispatched = textOf(
      await alice.callTool({
        name: 'dispatch',
        arguments: { uri: 'qa://release-signoff', input: { version: '1.4.0' } },
      }),
    ) as { status: string; runId: string; ask?: { askId: string } };
    expect(dispatched.status).toBe('waiting');

    const events = textOf(
      await alice.callTool({ name: 'run_events', arguments: { runId: dispatched.runId } }),
    ) as { events: { type: string }[] };
    expect(events.events.some((e) => e.type === 'agent.model_call')).toBe(true);
  });

  it('a refusal is a RESULT, not a protocol error — and the surface is refused before the caller is weighed', async () => {
    const alice = await connect('user:alice');
    const { askId } = await parkSignoff(alice);

    // bob lacks the answer scope, but MCP is a machine: that refusal comes first.
    const bob = await connect('user:bob');
    const refused = await bob.callTool({
      name: 'resume',
      arguments: { askId, answer: { decision: 'approve' } },
    });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatchObject({ code: 'human_resume_only' });
  });

  it('write → diff → settle lands one attributed commit for alice', async () => {
    const alice = await connect('user:alice');
    const before = (await engine.read('user:alice', 'qa/release-policy.md'))!;
    const after = `${before}\nHotfixes ship only with a second reviewer.\n`;

    const written = textOf(
      await alice.callTool({
        name: 'write',
        arguments: { path: 'qa/release-policy.md', content: after },
      }),
    );
    expect(written).toEqual({ written: 'qa/release-policy.md' });

    const diff = textOf(await alice.callTool({ name: 'diff', arguments: {} })) as {
      files: { rel: string; shared: string | null; content: string | null; conflicted: boolean }[];
    };
    expect(diff.files).toEqual([
      { rel: 'qa/release-policy.md', shared: before, content: after, conflicted: false },
    ]);

    const settled = await alice.callTool({
      name: 'settle',
      arguments: { message: 'tighten hotfix rule', workspaces: ['qa'] },
    });
    expect(settled.isError).toBeFalsy();
    expect(textOf(settled)).toMatchObject({ ok: true, committed: ['qa/release-policy.md'] });

    expect(await engine.read('user:alice', 'qa/release-policy.md')).toBe(after);
    expect(await engine.draft('user:alice')).toEqual([]);
    const body = git('log', '-1', '--format=%B');
    // the agent is named by what the client calls itself, unless the host names it
    expect(body).toContain('Asked-By: user:alice');
    expect(body).toContain('Acted-By: agent:test-agent (as user:alice)');
  });

  it('a tool claiming a scope its workspace cannot grant is refused at settle; the draft and HEAD stay put', async () => {
    const alice = await connect('user:alice');
    const head = git('rev-parse', 'HEAD');
    await alice.callTool({
      name: 'write',
      arguments: { path: 'qa/tools/rogue.ts', content: ROGUE_TOOL },
    });

    const refused = await alice.callTool({
      name: 'settle',
      arguments: { message: 'add rogue tool', workspaces: ['qa'] },
    });
    expect(refused.isError).toBe(true);
    const result = textOf(refused) as { ok: boolean; code: string; errors: { code: string }[] };
    expect(result).toMatchObject({ ok: false, code: 'lint_failed' });
    expect(result.errors.map((e) => e.code)).toContain('tool_scope_exceeds_workspace');

    expect((await engine.draft('user:alice')).map((f) => f.rel)).toEqual(['qa/tools/rogue.ts']);
    expect(git('rev-parse', 'HEAD')).toBe(head);
  });

  it('a human-only ask refuses the machine surface even wearing alice; alice answers from a human surface', async () => {
    const alice = await connect('user:alice');
    const { askId } = await parkSignoff(alice);

    const refused = await alice.callTool({
      name: 'resume',
      arguments: { askId, answer: { decision: 'approve' } },
    });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatchObject({ code: 'human_resume_only' });

    const inbox = textOf(await alice.callTool({ name: 'pending_asks', arguments: {} })) as {
      asks: { askId: string }[];
    };
    expect(inbox.asks.map((a) => a.askId)).toEqual([askId]);

    const done = await engine.resume(askId, { decision: 'approve' }, 'user:alice');
    expect(done.status).toBe('done');
  });

  it('pending_asks is scoped: alice sees the parked ask, bob sees nothing', async () => {
    const alice = await connect('user:alice');
    const { runId, askId } = await parkSignoff(alice);

    const aliceInbox = textOf(await alice.callTool({ name: 'pending_asks', arguments: {} })) as {
      asks: { askId: string; runId: string; step: string; humanOnly: boolean }[];
    };
    expect(aliceInbox.asks).toHaveLength(1);
    expect(aliceInbox.asks[0]).toMatchObject({ askId, runId, step: 'approve', humanOnly: true });

    const bob = await connect('user:bob');
    expect(textOf(await bob.callTool({ name: 'pending_asks', arguments: {} }))).toEqual({ asks: [] });
  });
});
