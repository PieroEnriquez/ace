// `ace mcp [--agent <name>]`: the engine's commands over MCP stdio — connect an agent, it acts
// as the current user and is recorded under its own name.

import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createMcpServer } from '../mcp.js';
import { takeValue, withContext, type Io } from './index.js';

export async function cmdMcp(args: string[], as: string | undefined, io: Io): Promise<number> {
  const agent = takeValue(args, '--agent').value;
  return withContext(as, async (ctx) => {
    // One server per connection, in whichever protocol era the client opens with.
    const handle = serveStdio(() => createMcpServer(ctx.engine, ctx.principal, agent));
    // stdout belongs to the protocol; the banner goes to stderr.
    io.err(`ace mcp serving on stdio as ${ctx.principal}`);
    await new Promise<void>((res) => {
      process.stdin.once('close', res);
    });
    await handle.close();
    return 0;
  });
}
