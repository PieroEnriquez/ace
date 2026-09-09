// `ace mcp`: the engine's commands over MCP stdio — connect an agent, it acts as the current user.

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpServer } from '../mcp.js';
import { withContext, type Io } from './index.js';

export async function cmdMcp(as: string | undefined, io: Io): Promise<number> {
  return withContext(as, async (ctx) => {
    const server = createMcpServer(ctx.engine, ctx.principal);
    const transport = new StdioServerTransport();
    await server.connect(transport);
    // stdout belongs to the protocol; the banner goes to stderr.
    io.err(`ace mcp serving on stdio as ${ctx.principal}`);
    await new Promise<void>((res) => {
      transport.onclose = res;
    });
    return 0;
  });
}
