/**
 * Callers are names. Two shapes exist in v1: `user:<id>` and
 * `system:<name>`. The `grant:` prefix is reserved for a future composite
 * (a person's authority narrowed to a subset) and rejected outright —
 * reserving it now means nothing can squat on the name in the meantime.
 * Answering a human-only ask for someone is NOT that: it is a delegation
 * file in the workspace (runtime/delegation-file.ts), and the answer still
 * wears the person's own name.
 *
 * The embedding app supplies the name (it did the login); this module only
 * guarantees the shape. What a name may DO is always a live lookup, never a
 * property of the string.
 */

import { EngineError } from './errors.js';

const LEAF = /^[a-z0-9-]{1,64}$/;

export type Principal =
  | { kind: 'user'; id: string }
  | { kind: 'system'; name: string };

/** The system principals the engine itself uses. */
export const SYSTEM_SYNC = 'system:sync';
export const SYSTEM_CRON = 'system:cron';

export function parsePrincipal(raw: string): Principal {
  const sep = raw.indexOf(':');
  const prefix = sep === -1 ? '' : raw.slice(0, sep);
  const leaf = sep === -1 ? '' : raw.slice(sep + 1);

  if (prefix === 'grant') {
    throw new EngineError(
      'invalid_principal',
      `'grant:' principals are reserved and not part of v1: ${raw}`,
      'Use a user: or system: principal; delegation composites are a future feature.',
    );
  }
  if ((prefix !== 'user' && prefix !== 'system') || !LEAF.test(leaf)) {
    throw new EngineError(
      'invalid_principal',
      `not a valid principal name: ${JSON.stringify(raw)}`,
      'Pass user:<id> or system:<name>, where the leaf matches [a-z0-9-]{1,64}.',
    );
  }
  return prefix === 'user' ? { kind: 'user', id: leaf } : { kind: 'system', name: leaf };
}

export function formatPrincipal(p: Principal): string {
  return p.kind === 'user' ? `user:${p.id}` : `system:${p.name}`;
}

/** What a surface says about itself, beside who is calling. `via:
 *  'machine'` means no person is at the controls; `agent` is the machine's
 *  own name for the record. Neither changes what the caller may do — a
 *  machine wearing alice has alice's scopes, less what only a person may. */
export interface Surface {
  via?: 'machine';
  agent?: string;
}

/** Who performed an act, for the record: the person, or the agent that
 *  acted wearing their name. */
export function actedBy(principal: string, surface: Surface | undefined): string {
  if (surface?.via !== 'machine') return principal;
  const agent = surface.agent ?? 'unnamed';
  if (!LEAF.test(agent)) {
    throw new EngineError(
      'invalid_input',
      `not a valid agent name: ${JSON.stringify(agent)}`,
      'Name the agent with [a-z0-9-]{1,64}, e.g. claude-code.',
    );
  }
  return `agent:${agent} (as ${principal})`;
}

export function isUser(p: Principal): p is { kind: 'user'; id: string } {
  return p.kind === 'user';
}
