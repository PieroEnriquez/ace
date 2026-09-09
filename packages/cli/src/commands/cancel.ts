// `ace cancel <runId>`: cancel a run.

import { invalidInput, withContext, type Io } from './index.js';

export async function cmdCancel(args: string[], as: string | undefined, io: Io): Promise<number> {
  const runId = args[0];
  if (runId === undefined) throw invalidInput('cancel needs a runId', 'Run ace cancel <runId>.');
  return withContext(as, async (ctx) => {
    await ctx.engine.cancel(runId, ctx.principal);
    io.out(`cancelled ${runId}`);
    return 0;
  });
}
