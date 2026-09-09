// The MCP surface over a real seeded engine: a linked in-memory client drives
// the same beats as the CLI storyboard, and the engine's refusals come back
// as tool results the agent can read — never protocol failures.

import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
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

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'ace-mcp-'));
  const repoDir = join(tmp, 'repo');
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
  it('exposes the eight engine verbs as tools', async () => {
    const client = await connect('user:alice');
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'dispatch',
      'list_files',
      'list_kinds',
      'read',
      'resume',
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

  it('bob answering alice-scoped approval is a refusal RESULT, not a protocol error', async () => {
    const alice = await connect('user:alice');
    const dispatched = textOf(
      await alice.callTool({
        name: 'dispatch',
        arguments: { uri: 'qa://release-signoff', input: { version: '1.4.0' } },
      }),
    ) as { ask: { askId: string } };

    const bob = await connect('user:bob');
    const refused = await bob.callTool({
      name: 'resume',
      arguments: { askId: dispatched.ask.askId, answer: { decision: 'approve' } },
    });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatchObject({ code: 'scope_denied' });

    const done = textOf(
      await alice.callTool({
        name: 'resume',
        arguments: { askId: dispatched.ask.askId, answer: { decision: 'approve' } },
      }),
    ) as { status: string };
    expect(done.status).toBe('done');
  });
});
