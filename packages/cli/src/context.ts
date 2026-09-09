// One engine per CLI invocation (SPEC §17): repo from ACE_REPO or the cwd, hosts = SDK adapters + demo payload.

import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  AnthropicModel,
  Engine,
  EngineError,
  FileIdentityHost,
  FileRunStore,
  ScriptedModel,
  USERS_FILE,
  makeClientsHost,
  type ModelProvider,
  type SeedUser,
} from '@ace-ai/sdk';
import { demoCiRows, releaseDemoScript, testReportsConnector } from './demo.js';

export const ANTHROPIC_DEMO_MODEL = 'claude-sonnet-5';

export interface CliContext {
  engine: Engine;
  repoPath: string;
  userId: string;
  // `user:<id>` — every engine call the CLI makes acts as this.
  principal: string;
}

// The working repo: ACE_REPO when set and non-empty, else the cwd.
export function resolveRepoPath(
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): string {
  const fromEnv = env['ACE_REPO'];
  return resolve(fromEnv !== undefined && fromEnv !== '' ? fromEnv : cwd);
}

export function usersFilePath(repoPath: string): string {
  return join(repoPath, '.state', USERS_FILE);
}

// The demo user list; unreadable or malformed is the empty list, never a throw.
export async function readUsers(repoPath: string): Promise<SeedUser[]> {
  let raw: string;
  try {
    raw = await readFile(usersFilePath(repoPath), 'utf8');
  } catch {
    return [];
  }
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(doc)) return [];
  return doc.filter(
    (u): u is SeedUser =>
      typeof u === 'object' &&
      u !== null &&
      typeof (u as { id?: unknown }).id === 'string' &&
      Array.isArray((u as { scopes?: unknown }).scopes),
  );
}

// Offline scripted signoff demo unless ANTHROPIC_API_KEY is set.
function pickModel(env: Record<string, string | undefined>): ModelProvider {
  const key = env['ANTHROPIC_API_KEY'];
  if (key !== undefined && key !== '') {
    return new AnthropicModel({ apiKey: key, model: ANTHROPIC_DEMO_MODEL });
  }
  return new ScriptedModel(releaseDemoScript());
}

// Builds the engine ONCE for this invocation; callers must ctx.engine.close().
export async function buildContext(
  repoPath: string,
  asUser?: string,
  env: Record<string, string | undefined> = process.env,
): Promise<CliContext> {
  let userId = asUser;
  if (userId === undefined) {
    const first = (await readUsers(repoPath))[0];
    if (first === undefined) {
      throw new EngineError(
        'invalid_principal',
        `no users in ${usersFilePath(repoPath)}`,
        'Run `ace init` to stand up the demo repo, or pass --as <id>.',
      );
    }
    userId = first.id;
  }

  const engine = await Engine.create({
    repoPath,
    hosts: {
      identity: new FileIdentityHost(usersFilePath(repoPath)),
      clients: makeClientsHost(demoCiRows()),
      model: pickModel(env),
      runs: new FileRunStore(join(repoPath, '.state', 'runs')),
    },
    connectors: [testReportsConnector()],
    // A CLI process is one-shot: sync timer off, `ace sync` is the only trigger.
    syncEveryMs: 0,
  });

  return { engine, repoPath, userId, principal: `user:${userId}` };
}
