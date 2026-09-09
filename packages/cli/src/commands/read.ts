// `ace read <path>`: print a file as the current user sees it.

import { invalidInput, withContext, type Io } from './index.js';

export async function cmdRead(args: string[], as: string | undefined, io: Io): Promise<number> {
  const path = args[0];
  if (path === undefined) throw invalidInput('read needs a path', 'Run ace read <path>.');
  return withContext(as, async (ctx) => {
    const content = await ctx.engine.read(ctx.principal, path);
    if (content === null) {
      throw invalidInput(
        `no readable file at ${path}`,
        'Unreadable and absent look the same; check the path and your scopes.',
      );
    }
    io.out(content.endsWith('\n') ? content.slice(0, -1) : content);
    return 0;
  });
}
