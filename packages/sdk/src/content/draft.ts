/**
 * Drafts. Each principal has ONE draft spanning all workspaces,
 * persisted as a single JSON file under `<repo>/.state/drafts/` so it
 * survives restarts. Nothing in a draft is shared: reads layer it over the
 * repo (overlay.ts), and only settle turns entries into commits.
 *
 * Invariants this module owns:
 *   - an edit whose bytes equal the shared version is not an edit — the
 *     entry is dropped (phantom drop), which is also what makes seeds
 *     idempotent (re-applying a fully-applied seed settles nothing);
 *   - every entry remembers the head it was edited against (`baseSha`), so
 *     a moved main is reconciled file-by-file with `git merge-file`;
 *   - `extracted/` paths are refused here first — sync owns them.
 *
 * All draft-file writes are atomic (tmp + rename): a crash mid-write leaves
 * the previous draft intact, never a truncated one.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { EngineError } from '../errors.js';
import { draftsDir, isGeneratedPath } from './paths.js';
import type { ContentRepo } from './git.js';

/** One drafted file. `content: null` is a tombstone (a pending deletion);
 *  `conflicted` is present only after a reconcile that hit a real conflict —
 *  the content then carries standard 7-char merge markers. */
export interface DraftEntry {
  content: string | null;
  baseSha: string;
  conflicted?: boolean;
}

interface DraftFile {
  files: Record<string, DraftEntry>;
}

export class DraftStore {
  private readonly dir: string;

  constructor(repoPath: string) {
    this.dir = draftsDir(repoPath);
  }

  /** The principal's draft as a map, empty when none exists yet. */
  async load(principal: string): Promise<Map<string, DraftEntry>> {
    let raw: string;
    try {
      raw = await readFile(this.fileFor(principal), 'utf8');
    } catch {
      return new Map();
    }
    const parsed = JSON.parse(raw) as DraftFile;
    return new Map(Object.entries(parsed.files));
  }

  /** Stage `content` for `rel`. Bytes equal to HEAD's drop the entry instead
   *  (an edit that changes nothing is not an edit); anything else records the
   *  head it was edited against for later reconcile. */
  async write(principal: string, rel: string, content: string, repo: ContentRepo): Promise<void> {
    if (isGeneratedPath(rel)) {
      throw new EngineError(
        'generated_path',
        `cannot draft ${rel}: extracted/ content is synced, not edited`,
        'Sync owns those paths; edit the source system instead.',
      );
    }
    const entries = await this.load(principal);
    const head = await repo.headSha();
    const shared = await repo.readAt(head, rel);
    if (shared === content) {
      entries.delete(rel);
    } else {
      entries.set(rel, { content, baseSha: head });
    }
    await this.save(principal, entries);
  }

  /** Stage a deletion. A file absent at HEAD leaves nothing to delete, so
   *  any pending entry is simply dropped; otherwise a tombstone is stored. */
  async delete(principal: string, rel: string, repo: ContentRepo): Promise<void> {
    const entries = await this.load(principal);
    const head = await repo.headSha();
    const shared = await repo.readAt(head, rel);
    if (shared === null) {
      entries.delete(rel);
    } else {
      entries.set(rel, { content: null, baseSha: head });
    }
    await this.save(principal, entries);
  }

  /** Drop the listed rels from the draft, whatever their state. */
  async discard(principal: string, rels: string[]): Promise<void> {
    const entries = await this.load(principal);
    for (const rel of rels) entries.delete(rel);
    await this.save(principal, entries);
  }

  /** Re-base every entry whose baseSha is no longer main's head:
   *  tombstones stay tombstones; edits 3-way merge against what HEAD has
   *  now. A conflict keeps the merged text WITH markers and flags the entry
   *  `conflicted` — shared content is never touched from here. After a
   *  merge (clean or not) the entry's baseSha is the current head, so a
   *  second reconcile against the same head is a no-op, never a re-merge. */
  async reconcile(principal: string, repo: ContentRepo): Promise<void> {
    const entries = await this.load(principal);
    const head = await repo.headSha();
    let changed = false;
    for (const [rel, entry] of entries) {
      if (entry.baseSha === head) continue;
      changed = true;
      if (entry.content === null) {
        entries.set(rel, { content: null, baseSha: head });
        continue;
      }
      const theirs = (await repo.readAt(head, rel)) ?? '';
      if (theirs === entry.content) {
        // The shared side caught up to the draft: nothing left to say.
        entries.delete(rel);
        continue;
      }
      const base = (await repo.readAt(entry.baseSha, rel)) ?? '';
      const { merged, conflict } = await repo.mergeFile(base, entry.content, theirs);
      entries.set(
        rel,
        conflict
          ? { content: merged, baseSha: head, conflicted: true }
          : { content: merged, baseSha: head },
      );
    }
    if (changed) await this.save(principal, entries);
  }

  private fileFor(principal: string): string {
    // encodeURIComponent keeps ':' (and anything else exotic) filesystem-safe.
    return join(this.dir, `${encodeURIComponent(principal)}.json`);
  }

  private async save(principal: string, entries: Map<string, DraftEntry>): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const body: DraftFile = { files: Object.fromEntries(entries) };
    const target = this.fileFor(principal);
    const tmp = `${target}.${randomBytes(8).toString('hex')}.tmp`;
    await writeFile(tmp, JSON.stringify(body, null, 2), 'utf8');
    await rename(tmp, target);
  }
}
