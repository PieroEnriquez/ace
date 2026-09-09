// `ace resume <askId> [-i '{json}']`: answer a waiting ask.

import { invalidInput, printDispatchResult, renderAiProgress, takeJson, withContext, type Io } from './index.js';

export async function cmdResume(args: string[], as: string | undefined, io: Io): Promise<number> {
  const { rest, input } = takeJson(args);
  const askId = rest[0];
  if (askId === undefined) {
    throw invalidInput('resume needs an askId', `Run ace resume <askId> [-i '{json}'].`);
  }
  return withContext(as, async (ctx) => {
    const result = await ctx.engine.resume(askId, input, ctx.principal);
    for (const line of renderAiProgress(await ctx.engine.runEvents(result.runId), true)) io.out(line);
    return printDispatchResult(result, io);
  });
}
