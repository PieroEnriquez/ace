// `ace seed <dir>`: apply a seed to the existing repo.

import { invalidInput, withContext, type Io } from './index.js';
import { printSeedOutcome, resolveSeedDir, walk } from './init.js';

export async function cmdSeed(args: string[], as: string | undefined, io: Io): Promise<number> {
  const arg = args[0];
  if (arg === undefined) throw invalidInput('seed needs a directory', 'Run ace seed <dir>.');
  const seedDir = resolveSeedDir(arg);
  return withContext(as, async (ctx) => {
    const result = await ctx.engine.applySeed(seedDir, ctx.principal);
    const rels = (await walk(seedDir)).filter((rel) => rel !== 'seed.yaml');
    return printSeedOutcome(result, seedDir, rels, io);
  });
}
