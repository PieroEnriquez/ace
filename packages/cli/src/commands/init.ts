// `ace init`: scaffold a repo by applying a seed (SPEC §14, §17).

import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EngineError, writeUsersFile, type LintError, type SeedUser } from '@ace-ai/sdk';
import { buildContext, resolveRepoPath, usersFilePath } from '../context.js';
import { printLintErrors, takeValue, type Io } from './index.js';

// A seed.yaml directory is used as-is; a bare name resolves under the shipped seeds/, else <cwd>/seeds.
export function resolveSeedDir(arg: string, cwd: string = process.cwd()): string {
  if (existsSync(join(arg, 'seed.yaml'))) return resolve(arg);
  const shipped = fileURLToPath(new URL('../../../../seeds/', import.meta.url));
  const root = existsSync(shipped) ? shipped : join(cwd, 'seeds');
  const dir = join(root, arg);
  if (existsSync(join(dir, 'seed.yaml'))) return dir;
  throw new EngineError(
    'seed_invalid',
    `no seed at ${JSON.stringify(arg)} (looked for a seed.yaml in the path itself and in ${root})`,
    'Pass a seed directory, or the name of a directory under the shipped seeds/.',
  );
}

// The manifest's `users:` block, parsed without a YAML dependency (SPEC §14's shape only).
export function parseSeedUsers(manifest: string): SeedUser[] {
  const users: SeedUser[] = [];
  let inUsers = false;
  let current: SeedUser | null = null;
  const unquote = (s: string): string => s.replace(/^['"]|['"]$/g, '');
  for (const line of manifest.split('\n')) {
    if (/^users:\s*(#.*)?$/.test(line)) {
      inUsers = true;
      continue;
    }
    if (!inUsers) continue;
    if (/^\S/.test(line)) break; // next top-level key ends the block
    const item = /^\s*-\s+id:\s*(\S+)\s*$/.exec(line);
    if (item !== null) {
      current = { id: unquote(item[1]!), scopes: [] };
      users.push(current);
      continue;
    }
    const scopes = /^\s+scopes:\s*\[(.*)\]\s*$/.exec(line);
    if (scopes !== null && current !== null) {
      current.scopes = scopes[1]!
        .split(',')
        .map((s) => unquote(s.trim()))
        .filter((s) => s !== '');
      continue;
    }
    if (/^\s+revoked:\s*true\s*$/.test(line) && current !== null) current.revoked = true;
  }
  return users;
}

// Every file under `root`, as sorted seed-relative paths.
export async function walk(root: string, rel = ''): Promise<string[]> {
  const out: string[] = [];
  for (const d of await readdir(join(root, rel), { withFileTypes: true })) {
    const child = rel === '' ? d.name : `${rel}/${d.name}`;
    if (d.isDirectory()) out.push(...(await walk(root, child)));
    else if (d.isFile()) out.push(child);
  }
  return out.sort();
}

export function printSeedOutcome(
  result: { applied: boolean; sha?: string; reason?: string; errors?: LintError[] },
  seedDir: string,
  rels: string[],
  io: Io,
): number {
  if (result.applied) {
    io.out(`applied seed ${seedDir} → ${result.sha ?? ''}`);
    for (const rel of rels) io.out(`  ${rel}`);
    return 0;
  }
  if (result.reason === 'already_applied') {
    io.out('seed already applied — nothing new to settle');
    return 0;
  }
  printLintErrors(result.errors ?? [], io);
  return 1;
}

export async function cmdInit(args: string[], as: string | undefined, io: Io): Promise<number> {
  const { rest, value: seedArg } = takeValue(args, '--seed');
  const repoPath = resolve(rest[0] ?? resolveRepoPath());
  const seedDir = resolveSeedDir(seedArg ?? 'default');
  const manifest = await readFile(join(seedDir, 'seed.yaml'), 'utf8');
  const users = parseSeedUsers(manifest);

  // The users file must exist BEFORE the seed settles — the applier's scopes come from it.
  await mkdir(repoPath, { recursive: true });
  await writeUsersFile(join(repoPath, '.state'), users);
  io.out(`wrote ${users.length} user(s) to ${usersFilePath(repoPath)}`);

  // Applier: --as when given, else the first unrevoked user holding any scope (SPEC §14).
  const applier = as ?? users.find((u) => u.scopes.length > 0 && u.revoked !== true)?.id;
  if (applier === undefined) {
    throw new EngineError(
      'seed_invalid',
      `seed at ${seedDir} declares no user with scopes to apply it as`,
      'Add a users: entry holding the scopes the seed demands, or pass --as <id>.',
    );
  }

  const ctx = await buildContext(repoPath, applier);
  try {
    const result = await ctx.engine.applySeed(seedDir, ctx.principal);
    const rels = (await walk(seedDir)).filter((rel) => rel !== 'seed.yaml');
    io.out(`initialized ${repoPath} as ${ctx.principal}`);
    return printSeedOutcome(result, seedDir, rels, io);
  } finally {
    await ctx.engine.close();
  }
}
