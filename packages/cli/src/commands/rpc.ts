// `ace rpc [--port <n>]`: the engine's commands over HTTP (bearer = demo user id).

import { DEFAULT_RPC_PORT } from '@ace-ai/sdk';
import { createCliServer } from '../rpc.js';
import { invalidInput, takeValue, withContext, type Io } from './index.js';

export async function cmdRpc(args: string[], as: string | undefined, io: Io): Promise<number> {
  const { value } = takeValue(args, '--port');
  const port = value === undefined ? DEFAULT_RPC_PORT : Number.parseInt(value, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw invalidInput(`--port ${value} is not a port`, 'Pass a number between 0 and 65535.');
  }
  return withContext(as, async (ctx) => {
    const server = createCliServer(ctx.engine);
    await new Promise<void>((res, rej) => {
      server.once('error', rej);
      server.listen(port, res);
    });
    const address = server.address();
    const bound = typeof address === 'object' && address !== null ? address.port : port;
    io.out(`ace rpc listening on http://localhost:${bound} (Authorization: Bearer <demo user id>)`);
    await new Promise<void>((res) => server.once('close', res));
    return 0;
  });
}
