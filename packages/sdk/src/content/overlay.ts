/**
 * Draft-over-shared reads (SPEC §4). What a principal sees is three layers,
 * first hit wins:
 *
 *   1. their draft — an edit wins, a tombstone hides;
 *   2. the shared version at main's head;
 *   3. the generated mirror at `<repo>/.generated/<rel>` — synced
 *      `extracted/` bytes, readable but never draftable (SPEC §13).
 *
 * NO permission logic lives here. The engine gates every read by workspace
 * scope ABOVE this layer; the overlay only answers "what would this
 * principal's view of the bytes be", never "may they see it".
 */

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { generatedRoot, isGeneratedPath } from './paths.js';
import type { ContentRepo } from './git.js';
import type { DraftStore } from './draft.js';

export class Overlay {
  private readonly repoPath: string;
  private readonly repo: ContentRepo;
  private readonly drafts: DraftStore;

  constructor(repoPath: string, repo: ContentRepo, drafts: DraftStore) {
    this.repoPath = repoPath;
    this.repo = repo;
    this.drafts = drafts;
  }

  async read(principal: string, rel: string): Promise<string | null> {
    const entries = await this.drafts.load(principal);
    const entry = entries.get(rel);
    if (entry) return entry.content; // tombstone → null, exactly as it should
    const shared = await this.repo.readAt(await this.repo.headSha(), rel);
    if (shared !== null) return shared;
    if (isGeneratedPath(rel)) {
      try {
        return await readFile(join(generatedRoot(this.repoPath), rel), 'utf8');
      } catch {
        return null;
      }
    }
    return null;
  }

  /** Every rel the principal's view contains: HEAD files ∪ draft additions
   *  ∪ generated files, minus tombstoned rels, sorted. */
  async list(principal: string): Promise<string[]> {
    const names = new Set(await this.repo.listFiles(await this.repo.headSha()));
    for (const rel of await walkGenerated(generatedRoot(this.repoPath), '')) names.add(rel);
    for (const [rel, entry] of await this.drafts.load(principal)) {
      if (entry.content === null) names.delete(rel);
      else names.add(rel);
    }
    return [...names].sort();
  }
}

/** Recursive file listing under the generated root, prefix-stripped to repo
 *  rels; an absent root is simply an empty mirror. */
async function walkGenerated(root: string, rel: string): Promise<string[]> {
  let dirents;
  try {
    dirents = await readdir(join(root, rel), { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const d of dirents) {
    const child = rel === '' ? d.name : `${rel}/${d.name}`;
    if (d.isDirectory()) out.push(...(await walkGenerated(root, child)));
    else if (d.isFile()) out.push(child);
  }
  return out;
}
