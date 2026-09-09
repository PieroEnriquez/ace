// `ace search <query>`: grep over what the current user can read.

import { invalidInput, withContext, type Io } from './index.js';

export async function cmdSearch(args: string[], as: string | undefined, io: Io): Promise<number> {
  const query = args.join(' ');
  if (query === '') throw invalidInput('search needs a query', 'Run ace search <query>.');
  return withContext(as, async (ctx) => {
    const hits = await ctx.engine.search(ctx.principal, query);
    if (hits.length === 0) {
      io.out(`no matches for ${JSON.stringify(query)}`);
      return 0;
    }
    for (const hit of hits) io.out(`${hit.rel}:${hit.line}: ${hit.text}`);
    return 0;
  });
}
