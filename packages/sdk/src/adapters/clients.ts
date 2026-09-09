/**
 * Clients as plain functions (SPEC §15): the embedding app hands over a
 * table of rows and methods, and the host does nothing but route — unlisted
 * is nonexistent, never reflection. Credentials, HTTP, retries all live
 * inside the row functions the app wrote; the engine sees only names.
 */

import { EngineError } from '../errors.js';
import type { CallCtx, ClientRow, ClientsHost } from '../hosts.js';

export interface ClientMethodImpl {
  description: string;
  fn: (args: unknown, ctx: CallCtx) => Promise<unknown>;
}

export interface ClientRowImpl {
  description?: string;
  methods: Record<string, ClientMethodImpl>;
}

export type ClientRows = Record<string, ClientRowImpl>;

export function makeClientsHost(rows: ClientRows): ClientsHost {
  return {
    describe(): ClientRow[] {
      return Object.entries(rows).map(([row, impl]) => ({
        row,
        methods: Object.entries(impl.methods).map(([name, m]) => ({
          name,
          description: m.description,
        })),
      }));
    },
    call(row: string, method: string, args: unknown, ctx: CallCtx): Promise<unknown> {
      const impl = rows[row]?.methods[method];
      if (impl === undefined) {
        throw new EngineError(
          'client_not_allowlisted',
          `no client method ${row}.${method} exists`,
          'Call only rows and methods listed by describe(); unlisted is nonexistent.',
        );
      }
      return impl.fn(args, ctx);
    },
  };
}
