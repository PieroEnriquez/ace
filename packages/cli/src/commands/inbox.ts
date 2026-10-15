// `ace inbox`: the asks waiting on the current user, soonest-expiring first.

import { withContext, type Io } from './index.js';

export async function cmdInbox(as: string | undefined, io: Io): Promise<number> {
  return withContext(as, async (ctx) => {
    const asks = await ctx.engine.asks(ctx.principal);
    if (asks.length === 0) {
      io.out(`inbox is empty for ${ctx.principal}`);
      return 0;
    }
    for (const a of asks) {
      const tail = a.humanOnly ? (a.delegated ? '  human-only, delegated' : '  human-only') : '';
      io.out(
        `${a.askId}  ${a.step}  ${a.runId}  expires ${a.expiresAt}  [${a.answerScope.join(',')}]${tail}`,
      );
    }
    return 0;
  });
}
