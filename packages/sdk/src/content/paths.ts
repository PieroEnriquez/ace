/**
 * Where engine-managed state lives relative to a content repo (SPEC §2):
 * `.state/` (drafts, temp indexes) and `.generated/` (synced `extracted/`
 * bytes) sit beside the content, survive restarts, and are never committed.
 */

import { join } from 'node:path';

export function stateRoot(repoPath: string): string {
  return join(repoPath, '.state');
}

export function generatedRoot(repoPath: string): string {
  return join(repoPath, '.generated');
}

export function draftsDir(repoPath: string): string {
  return join(stateRoot(repoPath), 'drafts');
}

/** True iff any path segment is `extracted` — those paths belong to sync
 *  (SPEC §2, §13) and are refused by drafts and settles alike. */
export function isGeneratedPath(rel: string): boolean {
  return rel.split('/').some((segment) => segment === 'extracted');
}
