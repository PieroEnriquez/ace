// `ace runs [show <id>]`: list runs, or print one run's event log.

import { invalidInput, withContext, type Io } from './index.js';

export async function cmdRuns(args: string[], as: string | undefined, io: Io): Promise<number> {
  if (args[0] === 'show') {
    const runId = args[1];
    if (runId === undefined) throw invalidInput('runs show needs an id', 'Run ace runs show <id>.');
    return withContext(as, async (ctx) => {
      for (const e of await ctx.engine.runEvents(runId)) {
        io.out(`${e.ts} ${e.type} ${JSON.stringify(e.data)}`);
      }
      return 0;
    });
  }
  return withContext(as, async (ctx) => {
    const rows = await ctx.engine.runs();
    if (rows.length === 0) {
      io.out('no runs yet');
      return 0;
    }
    for (const r of rows) {
      io.out(`${r.runId}  ${r.status}  ${r.kind}  ${r.principal}  ${r.startedAt}`);
    }
    return 0;
  });
}
