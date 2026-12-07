/**
 * Settle — the one gate between drafts and shared history.
 *
 * The flow: reconcile the draft to HEAD → select the staged set (the draft
 * entries inside the DECLARED workspaces; the rest stay untouched) → compute
 * the post-state boundary set → run EVERY lint, collecting all findings →
 * one fast-forward commit recording who asked and who acted → drop exactly
 * the committed entries from the draft.
 *
 * A settle race is loud, never lossy: the repo's compare-and-swap maps to
 * `fast_forward_required` and the caller reconciles and retries — nothing
 * here auto-retries.
 */

import { EngineError, type LintError } from '../errors.js';
import { actedBy, parsePrincipal } from '../principal.js';
import type { ScopeSet } from '../scopes.js';
import { boundaryFor, findBoundaries } from './boundaries.js';
import type { ContentRepo } from './git.js';
import type { DraftEntry, DraftStore } from './draft.js';
import { isWorkspaceMd, lintSettle, type LintCtx, type StagedFile } from './lint.js';

export interface SettleInput {
  /** Formatted, e.g. 'user:alice'. */
  principal: string;
  /** Declared workspace leaf names; only drafted files inside them commit. */
  workspaces: string[];
  /** Optional rel-path allowlist; default all. */
  files?: string[];
  message: string;
  /** Attribution (who asked); default principal. */
  askedBy?: string;
  /** `'machine'` is how a surface says what it is, not who is calling —
   *  the same declaration resume takes. A delegation file is refused
   *  through a machine surface: an agent may not hand itself the ask. */
  via?: 'machine';
  /** The machine's name, for the Acted-By trailer; only read with `via`. */
  agent?: string;
}

export interface SettleDeps {
  repo: ContentRepo;
  drafts: DraftStore;
  resolveScopes: (principal: string) => Promise<ScopeSet>;
  connectors?: ReadonlySet<string>;
  /** Engine-supplied lints for tools/workflows, run over the staged set. */
  kindLints?: (staged: StagedFile[], ctx: LintCtx) => Promise<LintError[]>;
}

export type SettleResult =
  /** committed [] = nothing staged, no commit made, sha = head. */
  | { ok: true; sha: string; committed: string[] }
  | { ok: false; code: 'lint_failed'; errors: LintError[] }
  | { ok: false; code: 'fast_forward_required'; sha: string };

/** WORKSPACE.md contents visible at `head` (rel → content). */
async function headWorkspaceFiles(repo: ContentRepo, head: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const rel of await repo.listFiles(head)) {
    if (!isWorkspaceMd(rel)) continue;
    const content = await repo.readAt(head, rel);
    if (content !== null) out.set(rel, content);
  }
  return out;
}

function dirLeaf(dir: string): string {
  return dir.slice(dir.lastIndexOf('/') + 1);
}

export async function settle(input: SettleInput, deps: SettleDeps): Promise<SettleResult> {
  const { repo, drafts } = deps;
  const principal = parsePrincipal(input.principal);
  const leaf = principal.kind === 'user' ? principal.id : principal.name;

  await drafts.reconcile(input.principal, repo);
  const head = await repo.headSha();
  const draft = await drafts.load(input.principal);

  // Selection sees the draft's own boundary changes too — a genesis
  // workspace exists nowhere but the draft, yet must be selectable by name.
  const headWs = await headWorkspaceFiles(repo, head);
  const selectionWs = new Map(headWs);
  for (const [rel, entry] of draft) {
    if (!isWorkspaceMd(rel)) continue;
    if (entry.content === null) selectionWs.delete(rel);
    else selectionWs.set(rel, entry.content);
  }
  const { boundaries: selectionBoundaries } = findBoundaries(selectionWs);

  const declared = new Set(input.workspaces);
  const allowed = input.files === undefined ? null : new Set(input.files);
  const stagedRels: string[] = [];
  for (const rel of draft.keys()) {
    const boundary = boundaryFor(rel, selectionBoundaries);
    // No boundary (deleted or never valid): fall back to the top-level
    // directory name, so the entry can still be pulled in and linted.
    const name = boundary === null ? (rel.split('/')[0] ?? rel) : dirLeaf(boundary.dir);
    if (!declared.has(name)) continue;
    if (allowed !== null && !allowed.has(rel)) continue;
    stagedRels.push(rel);
  }
  stagedRels.sort();

  if (stagedRels.length === 0) return { ok: true, sha: head, committed: [] };

  const acted = actedBy(input.principal, input); // a bad agent name throws before anything is weighed
  const errors: LintError[] = [];

  // A conflicted file inside the staged scope blocks; one outside it is the
  // draft's business, not this settle's.
  for (const rel of stagedRels) {
    if (draft.get(rel)?.conflicted === true) {
      errors.push({
        code: 'invalid_input',
        path: rel,
        message: `${rel} carries unresolved conflict markers (<<<<<<< / ======= / >>>>>>>) from reconciling against the moved shared content`,
        hint: 'resolve the conflict in your draft, then settle again',
      });
    }
  }

  // Post-state boundaries: HEAD WORKSPACE.md files ⊕ staged changes only.
  const postWs = new Map(headWs);
  for (const rel of stagedRels) {
    if (!isWorkspaceMd(rel)) continue;
    const entry = draft.get(rel) as DraftEntry;
    if (entry.content === null) postWs.delete(rel);
    else postWs.set(rel, entry.content);
  }
  const { boundaries, errors: boundaryErrors } = findBoundaries(postWs);
  const stagedSet = new Set(stagedRels);
  // findBoundaries parses every boundary; only findings on files THIS settle
  // stages are this settle's to report.
  errors.push(...boundaryErrors.filter((e) => stagedSet.has(e.path)));

  const staged: StagedFile[] = stagedRels.map((rel) => ({
    rel,
    content: (draft.get(rel) as DraftEntry).content,
    boundary: boundaryFor(rel, boundaries),
  }));

  const ctx: LintCtx = {
    settler: input.principal,
    ...(input.via === undefined ? {} : { via: input.via }),
    settlerScopes: await deps.resolveScopes(input.principal),
    boundaries,
    headRead: (rel) => repo.readAt(head, rel),
    connectors: deps.connectors ?? new Set<string>(),
  };

  errors.push(...(await lintSettle(staged, ctx)));
  if (deps.kindLints !== undefined) errors.push(...(await deps.kindLints(staged, ctx)));

  if (errors.length > 0) return { ok: false, code: 'lint_failed', errors };

  const askedBy = input.askedBy ?? input.principal;
  const message = `${input.message.trimEnd()}\n\nAsked-By: ${askedBy}\nActed-By: ${acted}`;

  let sha: string;
  try {
    ({ sha } = await repo.commit({
      files: new Map(staged.map((f) => [f.rel, f.content])),
      message,
      author: { name: input.principal, email: `${leaf}@ace.local` },
      expectedParent: head,
    }));
  } catch (e) {
    if (e instanceof EngineError && e.code === 'fast_forward_required') {
      // The caller reconciles and retries; nothing is retried from here.
      return { ok: false, code: 'fast_forward_required', sha: await repo.headSha() };
    }
    throw e;
  }

  await drafts.discard(input.principal, stagedRels);
  return { ok: true, sha, committed: stagedRels };
}
