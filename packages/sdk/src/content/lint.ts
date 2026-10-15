/**
 * The settle lints. Every rule inspects the STAGED set — the
 * draft entries this settle would commit — against the post-state boundary
 * set (HEAD ⊕ staged WORKSPACE.md changes) and the settler's scopes.
 *
 * Invariants:
 *   - every violation is collected; no rule short-circuits;
 *   - every finding names the file and carries a one-line fix;
 *   - frontmatter parse errors on staged WORKSPACE.md files are reported by
 *     findBoundaries (the caller merges them) — this module never
 *     double-reports them.
 */

import { Buffer } from 'node:buffer';
import type { LintError } from '../errors.js';
import type { ScopeSet } from '../scopes.js';
import type { Boundary } from './boundaries.js';
import { parseWorkspaceMd } from './frontmatter.js';
import { checkContent } from './content-rules.js';
import { isGeneratedPath } from './paths.js';

/** One draft entry as this settle would commit it. `content: null` is a
 *  deletion; `boundary` is the file's POST-STATE boundary (null = none). */
export interface StagedFile {
  rel: string;
  content: string | null;
  boundary: Boundary | null;
}

export interface LintCtx {
  /** Formatted, e.g. 'user:alice' — the name a delegation must carry. */
  settler: string;
  /** Set when the settling surface declared itself a machine. */
  via?: 'machine';
  settlerScopes: ScopeSet;
  /** Boundaries as they are AT HEAD ⊕ staged changes. */
  boundaries: Boundary[];
  headRead: (rel: string) => Promise<string | null>;
  /** Registered connector sources. */
  connectors: ReadonlySet<string>;
}

export function isWorkspaceMd(rel: string): boolean {
  return rel === 'WORKSPACE.md' || rel.endsWith('/WORKSPACE.md');
}

/** The leaf name of the directory a WORKSPACE.md sits in ('' at repo root,
 *  which can never be a valid workspace anyway). */
function wsLeaf(rel: string): string {
  if (!rel.includes('/')) return '';
  const dir = rel.slice(0, rel.lastIndexOf('/'));
  return dir.slice(dir.lastIndexOf('/') + 1);
}

/**
 * Runs every content/permission lint over the staged set, returning ALL
 * findings. Boundary-file frontmatter errors are the caller's to merge in
 * (findBoundaries surfaces them); every other lint code that doesn't
 * concern tools/workflows lives here.
 */
export async function lintSettle(staged: StagedFile[], ctx: LintCtx): Promise<LintError[]> {
  const errors: LintError[] = [];
  const held = ctx.settlerScopes;

  for (const f of staged) {
    // Defense in depth: the draft layer already refuses extracted/ paths.
    if (isGeneratedPath(f.rel)) {
      errors.push({
        code: 'generated_path',
        path: f.rel,
        message: `${f.rel} is under extracted/, which settles never touch`,
        hint: 'Sync owns those paths; edit the source system instead.',
      });
    }

    if (f.content !== null) {
      errors.push(...checkContent(f.rel, Buffer.from(f.content, 'utf8')));
    }

    const ws = isWorkspaceMd(f.rel);

    if (!ws && f.boundary === null) {
      errors.push({
        code: 'invalid_frontmatter',
        path: f.rel,
        message: `${f.rel} is not inside any workspace`,
        hint: 'every file lives inside a workspace; add a WORKSPACE.md',
      });
    }

    // Reading gates the settle too — the WORKSPACE.md included. A tombstoned
    // WORKSPACE.md has no post-state boundary of its own; admin governs it.
    if (f.boundary !== null && !(ws && f.content === null)) {
      const read = f.boundary.contract.read;
      if (read !== undefined && !held.has(read)) {
        errors.push({
          code: 'read_denied',
          path: f.rel,
          message: `${f.rel} is in workspace ${JSON.stringify(f.boundary.contract.name)}, which requires the ${JSON.stringify(read)} scope to read`,
          hint: `Drop the file from this settle or get the ${JSON.stringify(read)} scope.`,
        });
      }
    }

    if (!ws && f.boundary !== null) {
      const { name, write, admin } = f.boundary.contract;
      if (write !== undefined) {
        if (!held.has(write)) {
          errors.push({
            code: 'write_denied',
            path: f.rel,
            message: `${f.rel} is in workspace ${JSON.stringify(name)}, which requires the ${JSON.stringify(write)} scope to write`,
            hint: `Drop the file from this settle or get the ${JSON.stringify(write)} scope.`,
          });
        }
      } else if (!held.has(admin)) {
        errors.push({
          code: 'write_denied',
          path: f.rel,
          message: `${f.rel} is in workspace ${JSON.stringify(name)}, which declares no write scope — only holders of its admin scope ${JSON.stringify(admin)} may write`,
          hint: `Drop the file from this settle or get the ${JSON.stringify(admin)} scope.`,
        });
      }
    }

    if (ws) {
      const headContent = await ctx.headRead(f.rel);
      if (headContent !== null) {
        // Editing or deleting an existing boundary needs the admin scope
        // CURRENTLY in git — you can't take over a lock by rewriting it.
        const { contract } = parseWorkspaceMd(f.rel, headContent);
        if (contract !== null && !held.has(contract.admin)) {
          errors.push({
            code: 'admin_denied',
            path: f.rel,
            message: `${f.rel} requires its current admin scope ${JSON.stringify(contract.admin)} to be ${f.content === null ? 'deleted' : 'changed'}`,
            hint: `Drop the file from this settle or get the ${JSON.stringify(contract.admin)} scope.`,
          });
        }
      } else if (f.content !== null) {
        // Genesis: you can't mint a lock you couldn't open. Parse
        // failures here are already reported via findBoundaries.
        const { contract } = parseWorkspaceMd(f.rel, f.content);
        if (contract !== null && !held.has(contract.admin)) {
          errors.push({
            code: 'admin_not_held',
            path: f.rel,
            message: `${f.rel} declares admin scope ${JSON.stringify(contract.admin)}, which you don't hold`,
            hint: 'Declare an admin scope you hold.',
          });
        }
      }

      if (f.content === null) {
        const leaf = wsLeaf(f.rel);
        const recreated = staged.some(
          (o) =>
            o !== f && o.content !== null && isWorkspaceMd(o.rel) && wsLeaf(o.rel) === leaf,
        );
        if (!recreated) {
          errors.push({
            code: 'boundary_deleted',
            path: f.rel,
            message: `${f.rel} is deleted without recreating workspace ${JSON.stringify(leaf)} in the same settle`,
            hint: 'Restore the WORKSPACE.md, or move the workspace whole in one settle.',
          });
        }
      } else {
        const { contract } = parseWorkspaceMd(f.rel, f.content);
        for (const extraction of contract?.extractions ?? []) {
          if (!ctx.connectors.has(extraction.source)) {
            errors.push({
              code: 'unregistered_connector',
              path: f.rel,
              message: `${f.rel} declares extraction source ${JSON.stringify(extraction.source)}, which no registered connector implements`,
              hint: 'Register the connector in the app, or remove the extractions entry.',
            });
          }
        }
      }
    }
  }

  return errors;
}
