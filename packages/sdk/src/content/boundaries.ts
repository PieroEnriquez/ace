/**
 * Workspace boundaries (SPEC §2, §3). A workspace is a directory with a
 * WORKSPACE.md at its root; a file belongs to the NEAREST boundary above it,
 * and workspace names (directory leaf names) are unique across the whole
 * repo — they are the addressing scheme for kinds (`<workspace>://<name>`).
 */

import type { LintError } from '../errors.js';
import { parseWorkspaceMd, type WorkspaceContract } from './frontmatter.js';

/** `dir` is repo-relative, no trailing slash, never '' — a root-level
 *  WORKSPACE.md can never validate (its name has no directory to equal). */
export interface Boundary {
  dir: string;
  contract: WorkspaceContract;
}

/**
 * Parses every WORKSPACE.md (rel path → content) into boundaries, collecting
 * all frontmatter errors and enforcing global leaf-name uniqueness. Paths
 * are visited in sorted order so the earlier path keeps a contested name and
 * the later one gets the error.
 */
export function findBoundaries(
  workspaceFiles: Map<string, string>,
): { boundaries: Boundary[]; errors: LintError[] } {
  const boundaries: Boundary[] = [];
  const errors: LintError[] = [];
  const seen = new Map<string, string>(); // name -> dir that claimed it

  for (const rel of [...workspaceFiles.keys()].sort()) {
    const { contract, errors: fileErrors } = parseWorkspaceMd(rel, workspaceFiles.get(rel) ?? '');
    errors.push(...fileErrors);
    if (contract === null) continue;

    const dir = rel.slice(0, rel.lastIndexOf('/'));
    const holder = seen.get(contract.name);
    if (holder !== undefined) {
      errors.push({
        code: 'invalid_frontmatter',
        path: rel,
        message: `workspace name ${JSON.stringify(contract.name)} is already used by ${holder}/WORKSPACE.md`,
        hint: 'Workspace names are global across the repo; rename one of the directories.',
      });
      continue;
    }
    seen.set(contract.name, dir);
    boundaries.push({ dir, contract });
  }

  return { boundaries, errors };
}

/**
 * The nearest enclosing boundary for a file: the deepest boundary whose dir
 * is an ancestor of `rel`. A WORKSPACE.md belongs to its OWN directory.
 */
export function boundaryFor(rel: string, boundaries: Boundary[]): Boundary | null {
  let best: Boundary | null = null;
  for (const b of boundaries) {
    if (!rel.startsWith(b.dir + '/')) continue;
    if (best === null || b.dir.length > best.dir.length) best = b;
  }
  return best;
}

export function boundaryByName(name: string, boundaries: Boundary[]): Boundary | null {
  return boundaries.find((b) => b.contract.name === name) ?? null;
}
