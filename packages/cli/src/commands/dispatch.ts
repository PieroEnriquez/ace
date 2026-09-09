// `ace dispatch <uri> [-i '{json}']`: run a kind.

import { invalidInput, printDispatchResult, renderAiProgress, takeJson, withContext, type Io } from './index.js';

export async function cmdDispatch(args: string[], as: string | undefined, io: Io): Promise<number> {
  const { rest, input } = takeJson(args);
  const uri = rest[0];
  if (uri === undefined) {
    throw invalidInput('dispatch needs a kind URI', `Run ace dispatch <uri> [-i '{json}'].`);
  }
  return withContext(as, async (ctx) => {
    const result = await ctx.engine.dispatch(uri, input, ctx.principal);
    for (const line of renderAiProgress(await ctx.engine.runEvents(result.runId), false)) io.out(line);
    return printDispatchResult(result, io);
  });
}
