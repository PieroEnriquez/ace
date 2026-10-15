/**
 * Demo wiring for the end-to-end proof: makeDemo(tmp) builds
 * exactly what the reference CLI wires — FileIdentityHost over the seed's
 * users, the fake CI row, the offline ScriptedModel, FileRunStore,
 * the demo test-reports connector — around a real Engine on a real git repo.
 *
 * Everything durable (repo, drafts, run store, users file) lives under the
 * caller's tmp directory, so `boot()` can be called again over the same
 * state to prove the kill-and-restart beat: only the Engine and its hosts
 * are rebuilt; the disk is the memory.
 *
 * Imports are relative into the packages' built entrypoints (the same
 * `dist/index.js` files their exports maps publish): the repo root carries
 * no node_modules links for the workspace packages, so bare names do not
 * resolve from tests/. `pnpm ci` builds before it tests, so dist is fresh.
 * The MCP client is a root devDependency, so it resolves by name.
 */

import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  Engine,
  FileIdentityHost,
  FileRunStore,
  ScriptedModel,
  makeClientsHost,
  writeUsersFile,
  type ModelTurn,
  type SeedUser,
} from '../../packages/sdk/dist/index.js';
import {
  demoCiRows,
  releaseDemoScript,
  testReportsConnector,
} from '../../packages/cli/dist/demo.js';
import { createMcpServer } from '../../packages/cli/dist/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

const exec = promisify(execFile);

export const ALICE = 'user:alice';
export const BOB = 'user:bob';

/** The default seed (what `ace init` applies), resolved relative to the repo root. */
export const seedDir = fileURLToPath(new URL('../../seeds/default', import.meta.url));

/**
 * The seed's `users:` block, read the way `ace init` reads it. The repo
 * root deliberately has no yaml dependency, so this parses exactly the
 * shape seed.yaml uses — `- id: <name>` lines followed by a flow-list
 * `scopes: [a, b]` — and nothing more.
 */
export function parseSeedUsers(seedYaml: string): SeedUser[] {
  const users: SeedUser[] = [];
  let current: SeedUser | null = null;
  for (const line of seedYaml.split('\n')) {
    const id = /^\s*-\s*id:\s*([a-z0-9-]+)\s*$/.exec(line);
    if (id !== null) {
      current = { id: id[1]!, scopes: [] };
      users.push(current);
      continue;
    }
    const scopes = /^\s*scopes:\s*\[([^\]]*)\]\s*$/.exec(line);
    if (scopes !== null && current !== null) {
      current.scopes = scopes[1]!
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== '');
    }
  }
  return users;
}

export interface Booted {
  engine: Engine;
  store: FileRunStore;
}

export interface Demo {
  repoDir: string;
  runsDir: string;
  usersFile: string;
  users: SeedUser[];
  /** A fresh Engine + hosts over the SAME durable state. Close the previous
   *  engine first when simulating a restart. */
  boot(): Promise<Booted>;
}

/** How many agent-step executions one boot's scripted model can serve. Each
 *  release-signoff dispatch plays the same two releaseDemoScript() turns
 *  (read the policy, answer recommendation+summary); the demo storyboard
 *  dispatches the workflow several times, so the script is that beat repeated. */
const SCRIPTED_DISPATCHES = 10;

export async function makeDemo(tmp: string): Promise<Demo> {
  const repoDir = join(tmp, 'repo');
  const runsDir = join(tmp, 'runstore');
  await mkdir(repoDir, { recursive: true });
  await mkdir(runsDir, { recursive: true });

  // Users come from seed.yaml FIRST — identity exists before any content does.
  const users = parseSeedUsers(await readFile(join(seedDir, 'seed.yaml'), 'utf8'));
  const usersFile = await writeUsersFile(join(tmp, 'host'), users);

  async function boot(): Promise<Booted> {
    const store = new FileRunStore(runsDir);
    const turns: ModelTurn[] = [];
    for (let i = 0; i < SCRIPTED_DISPATCHES; i++) turns.push(...releaseDemoScript());
    const engine = await Engine.create({
      repoPath: repoDir,
      hosts: {
        identity: new FileIdentityHost(usersFile),
        clients: makeClientsHost(demoCiRows()),
        model: new ScriptedModel(turns),
        runs: store,
      },
      connectors: [testReportsConnector()],
      syncEveryMs: 0,
    });
    return { engine, store };
  }

  return { repoDir, runsDir, usersFile, users, boot };
}

/** The full message (subject + trailers) of the repo's HEAD commit. */
export async function lastCommitMessage(repoDir: string): Promise<string> {
  const { stdout } = await exec('git', ['-C', repoDir, 'log', '-1', '--format=%B']);
  return stdout;
}

export async function headSha(repoDir: string): Promise<string> {
  const { stdout } = await exec('git', ['-C', repoDir, 'rev-parse', 'HEAD']);
  return stdout.trim();
}

/**
 * One file committed straight into the repo with porcelain git, around
 * settle — what a teammate with push rights can do. The engine commits
 * through a throwaway index, so the checkout's own index is empty: it is
 * loaded from HEAD first, or the commit would drop every other file.
 */
export async function commitAroundTheGate(
  repoDir: string,
  rel: string,
  content: string,
  message: string,
): Promise<void> {
  const abs = join(repoDir, rel);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, content);
  await exec('git', ['-C', repoDir, 'read-tree', 'HEAD']);
  await exec('git', ['-C', repoDir, 'add', '--', rel]);
  await exec('git', [
    '-C',
    repoDir,
    '-c',
    'user.name=teammate',
    '-c',
    'user.email=teammate@localhost',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '-m',
    message,
  ]);
}

/**
 * An MCP agent connected to the engine as one principal over an in-memory
 * pair — `ace mcp` over stdio, minus the process. Every call it makes acts
 * as that principal, and the surface declares itself a machine.
 */
export async function connectAgent(engine: Engine, principal: string): Promise<Client> {
  const client = new Client({ name: 'demo-agent', version: '0.0.0' });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(engine, principal).connect(serverSide);
  await client.connect(clientSide);
  return client;
}

/** The JSON body of a tool result — the engine's answer or its refusal. */
export function toolJson(result: { content?: unknown }): unknown {
  const blocks = result.content as { type: string; text: string }[];
  return JSON.parse(blocks[0]!.text);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
