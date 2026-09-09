// `ace sync [workspace]`: run connector sync now.

import { withContext, type Io } from './index.js';

export async function cmdSync(args: string[], as: string | undefined, io: Io): Promise<number> {
  return withContext(as, async (ctx) => {
    const result = await ctx.engine.sync(args[0]);
    io.out(
      `sync run ${result.runId}: ${result.changed} changed, ${result.deleted} deleted, ${result.rejected} rejected`,
    );
    io.out(`ace runs show ${result.runId} has the full story`);
    return 0;
  });
}
