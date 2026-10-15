// One engine per CLI invocation: repo from ACE_REPO or the cwd, hosts = SDK adapters + demo payload.

import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  AnthropicModel,
  Engine,
  EngineError,
  FileIdentityHost,
  FileRunStore,
  OpenRouterModel,
  ScriptedModel,
  USERS_FILE,
  makeClientsHost,
  routeModels,
  type ModelProvider,
  type SeedUser,
} from '@ace-ai/sdk';
import { demoCiRows, releaseDemoScript, testReportsConnector } from './demo.js';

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

// Keys decide which providers this host serves; WHICH model a step runs on
// is the workflow's and the workspace contract's business, never an env
// var's. No key at all is the offline scripted demo.
export function modelsFromEnv(env: Record<string, string | undefined>): ModelProvider {
  const anthropic = env['ANTHROPIC_API_KEY'];
  const openrouter = env['OPENROUTER_API_KEY'];
  const providers: Parameters<typeof routeModels>[0] = {};
  if (anthropic !== undefined && anthropic !== '') providers.anthropic = new AnthropicModel({ apiKey: anthropic });
  if (openrouter !== undefined && openrouter !== '') providers.openrouter = new OpenRouterModel({ apiKey: openrouter });
  if (Object.keys(providers).length === 0) return new ScriptedModel(releaseDemoScript());
  return routeModels(providers);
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
      model: modelsFromEnv(env),
      runs: new FileRunStore(join(repoPath, '.state', 'runs')),
    },
    connectors: [testReportsConnector()],
    // Never armed here: one-shot commands exit before it would fire, and the
    // long-lived `ace rpc` / `ace mcp` servers rely on `ace sync` run beside
    // them. The expiry sweep keeps its default so parked asks still expire.
    syncEveryMs: 0,
  });

  return { engine, repoPath, userId, principal: `user:${userId}` };
}
