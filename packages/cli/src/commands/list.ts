// `ace list`: kinds the current user can dispatch.

import { withContext, type Io } from './index.js';

export async function cmdList(as: string | undefined, io: Io): Promise<number> {
  return withContext(as, async (ctx) => {
    const kinds = await ctx.engine.list(ctx.principal);
    if (kinds.length === 0) {
      io.out(`no kinds visible to ${ctx.principal}`);
      return 0;
    }
    for (const k of kinds) {
      const scope = k.scope.length === 0 ? 'anyone' : k.scope.join(', ');
      io.out(`${k.uri} — ${k.description} [${scope}]`);
    }
    return 0;
  });
}
