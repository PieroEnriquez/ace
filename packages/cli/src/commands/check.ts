// `ace check`: lint HEAD. A broken tool or workflow that reached git around
// the settle gate yields no kind at reload — this explains the gap instead of
// leaving it silently missing from `ace list`.

import { withContext, type Io } from './index.js';

export async function cmdCheck(as: string | undefined, io: Io): Promise<number> {
  return withContext(as, async (ctx) => {
    const { kinds, errors } = await ctx.engine.reload();
    if (errors.length === 0) {
      io.out(`HEAD is clean: ${kinds} kinds`);
      return 0;
    }
    for (const e of errors) io.err(`${e.path}: ${e.code}: ${e.message} (${e.hint})`);
    return 1;
  });
}
