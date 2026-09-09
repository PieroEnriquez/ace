/**
 * One registry of everything dispatchable (SPEC §10). A kind is a route
 * (a compiled tool) or a workflow, keyed by its `<workspace>://<name>` URI.
 * Reload swaps the whole table atomically — a dispatch never sees a
 * half-registered repo.
 */

import { EngineError } from '../errors.js';
import type { ToolDefinition } from './tool-runtime.js';
import type { WorkflowFile } from './workflow-file.js';

export type Kind =
  | { type: 'route'; uri: string; scope: string[]; description: string; tool: ToolDefinition }
  | { type: 'workflow'; uri: string; scope: string[]; description: string; workflow: WorkflowFile };

export class KindRegistry {
  private kinds = new Map<string, Kind>();

  register(kind: Kind): void {
    if (this.kinds.has(kind.uri)) {
      throw new EngineError(
        'tool_collision',
        `two kinds would get the URI ${kind.uri}`,
        'Rename one of them; URIs are unique across the whole repo (SPEC §6).',
      );
    }
    this.kinds.set(kind.uri, kind);
  }

  get(uri: string): Kind | null {
    return this.kinds.get(uri) ?? null;
  }

  all(): Kind[] {
    return [...this.kinds.values()];
  }

  /** Atomic swap used by reload: the new table is fully built (collisions
   *  and all) before it replaces the old one. */
  replaceAll(kinds: Kind[]): void {
    const next = new Map<string, Kind>();
    for (const kind of kinds) {
      if (next.has(kind.uri)) {
        throw new EngineError(
          'tool_collision',
          `two kinds would get the URI ${kind.uri}`,
          'Rename one of them; URIs are unique across the whole repo (SPEC §6).',
        );
      }
      next.set(kind.uri, kind);
    }
    this.kinds = next;
  }
}
