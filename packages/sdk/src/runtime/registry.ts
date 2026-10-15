/**
 * One registry of everything dispatchable. A kind is a route
 * (a compiled tool) or a workflow, keyed by its `<workspace>://<name>` URI.
 * Reload swaps the whole table atomically — a dispatch never sees a
 * half-registered repo.
 */

import { EngineError } from '../errors.js';
import type { ModelsBlock } from '../models/classes.js';
import type { Delegation } from './delegation-file.js';
import type { ToolDefinition } from './tool-runtime.js';
import type { WorkflowFile } from './workflow-file.js';

export type Kind =
  | { type: 'route'; uri: string; scope: string[]; description: string; tool: ToolDefinition }
  | {
      type: 'workflow';
      uri: string;
      scope: string[];
      description: string;
      workflow: WorkflowFile;
      /** The owning workspace's model classes at load time; agent steps
       *  resolve against these when they start. */
      models?: ModelsBlock;
    };

export class KindRegistry {
  private kinds = new Map<string, Kind>();
  private delegations: Delegation[] = [];

  register(kind: Kind): void {
    if (this.kinds.has(kind.uri)) {
      throw new EngineError(
        'tool_collision',
        `two kinds would get the URI ${kind.uri}`,
        'Rename one of them; URIs are unique across the whole repo.',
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

  /** The live delegation under which a machine wearing `userId` may answer
   *  step `step` of kind `kind` right now, or null. Delegations are not
   *  dispatchable, but they are settled text the resume gate reads, so
   *  they swap atomically with the kinds. */
  delegationFor(userId: string, kind: string, step: string, nowMs: number): Delegation | null {
    for (const d of this.delegations) {
      if (d.from !== userId || d.untilMs <= nowMs) continue;
      if (d.asks.some((a) => a.kind === kind && a.step === step)) return d;
    }
    return null;
  }

  /** Atomic swap used by reload: the new table is fully built (collisions
   *  and all) before it replaces the old one. */
  replaceAll(kinds: Kind[], delegations: Delegation[] = []): void {
    const next = new Map<string, Kind>();
    for (const kind of kinds) {
      if (next.has(kind.uri)) {
        throw new EngineError(
          'tool_collision',
          `two kinds would get the URI ${kind.uri}`,
          'Rename one of them; URIs are unique across the whole repo.',
        );
      }
      next.set(kind.uri, kind);
    }
    this.kinds = next;
    this.delegations = delegations;
  }
}
