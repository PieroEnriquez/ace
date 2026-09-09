/**
 * The module tool authors import as 'ace/tool' (SPEC §7).
 *
 * Deliberately import-free: compileTool bundles this file INSIDE the import
 * wall, where nothing but 'zod' and this module resolves, so it may not drag
 * in a dependency of its own — not even the SDK package itself. The error thrown
 * on a garbage definition therefore duck-types EngineError
 * ({ name: 'EngineError', code, message, hint }) instead of extending core's
 * class; callers match on `code`, never on instanceof.
 */

export interface ToolCtx {
  /** The app doors this tool may call — checked against `clients` at call time. */
  clients: Record<string, (method: string, args: unknown) => Promise<unknown>>;
  /** Writes into the run's event log. */
  log: (msg: string) => void;
}

export interface ToolDefinition {
  name: string;
  description: string;
  scope: string;
  clients: string[];
  input: import('zod').ZodType;
  run(input: unknown, ctx: ToolCtx): Promise<unknown>;
}

class ToolShapeError extends Error {
  readonly code = 'tool_shape';
  readonly hint: string;

  constructor(message: string, hint: string) {
    super(message);
    this.name = 'EngineError';
    this.hint = hint;
  }
}

/** Shape-asserts and freezes a tool definition. Throws `tool_shape` on
 *  garbage — the same code the settle lint uses for a malformed tool file. */
export function defineTool(def: ToolDefinition): ToolDefinition {
  const bad = (why: string): ToolShapeError =>
    new ToolShapeError(
      `defineTool: ${why}`,
      'Match SPEC §7: name/description/scope strings, clients string[], a zod input schema, an async run.',
    );

  if (typeof def !== 'object' || def === null) throw bad('the argument must be an object');
  const d = def as unknown as Record<string, unknown>;

  for (const field of ['name', 'description', 'scope'] as const) {
    if (typeof d[field] !== 'string' || d[field] === '') {
      throw bad(`${field} must be a non-empty string`);
    }
  }
  const clients = d['clients'];
  if (!Array.isArray(clients) || !clients.every((c) => typeof c === 'string')) {
    throw bad('clients must be an array of strings');
  }
  const input = d['input'] as { safeParse?: unknown } | null | undefined;
  if (typeof input !== 'object' || input === null || typeof input.safeParse !== 'function') {
    throw bad('input must be a zod schema');
  }
  if (typeof d['run'] !== 'function') throw bad('run must be a function');

  Object.freeze(def.clients);
  return Object.freeze(def);
}
