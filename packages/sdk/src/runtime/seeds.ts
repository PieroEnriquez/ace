/**
 * Seeds (SPEC §14). A seed is a directory of ready-made content plus a
 * `seed.yaml` manifest; applying one stages every file into the caller's
 * draft and settles them in ONE commit (`seed: <name>`) — the same gate as
 * any human edit, so a seed cannot smuggle in anything its applier couldn't
 * have written by hand.
 *
 * Idempotence comes free from the draft layer: bytes identical to the shared
 * version drop out of the draft, so re-applying a fully-applied seed stages
 * nothing and reports `already_applied`. `extracted/` paths are refused by
 * DraftStore.write itself (`generated_path`); those rejections come back as
 * the lint error list — and the files that did stage are discarded, so a
 * refused seed leaves no half-staged residue in the draft.
 *
 * The manifest's `users:` block is deliberately ignored here — only the
 * reference host's demo identity consumes it (SPEC §14).
 */

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import type { DraftStore } from '../content/draft.js';
import type { ContentRepo } from '../content/git.js';
import { settle, type SettleDeps } from '../content/settle.js';
import { EngineError, type LintError } from '../errors.js';

export interface ApplySeedResult {
  applied: boolean;
  sha?: string;
  reason?: 'already_applied';
  errors?: LintError[];
}

function seedInvalid(message: string): EngineError {
  return new EngineError(
    'seed_invalid',
    message,
    'A seed directory carries a seed.yaml whose YAML declares name and description (SPEC §14).',
  );
}

/** Reads and validates `<dir>/seed.yaml`, returning the seed's name. */
async function readManifest(dir: string): Promise<string> {
  let raw: string;
  try {
    raw = await readFile(join(dir, 'seed.yaml'), 'utf8');
  } catch {
    throw seedInvalid(`${dir} has no readable seed.yaml`);
  }
  let doc: unknown;
  try {
    doc = parseYaml(raw);
  } catch (e) {
    throw seedInvalid(`seed.yaml is not valid YAML: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    throw seedInvalid('seed.yaml must be a YAML mapping');
  }
  const manifest = doc as Record<string, unknown>;
  for (const field of ['name', 'description'] as const) {
    if (typeof manifest[field] !== 'string' || manifest[field] === '') {
      throw seedInvalid(`seed.yaml lacks a ${field}: string`);
    }
  }
  return manifest['name'] as string;
}

/** Every file under `root`, as sorted seed-relative paths. */
async function walk(root: string, rel = ''): Promise<string[]> {
  const out: string[] = [];
  for (const d of await readdir(join(root, rel), { withFileTypes: true })) {
    const child = rel === '' ? d.name : `${rel}/${d.name}`;
    if (d.isDirectory()) out.push(...(await walk(root, child)));
    else if (d.isFile()) out.push(child);
  }
  return out.sort();
}

export async function applySeed(
  dir: string,
  principal: string,
  deps: {
    repo: ContentRepo;
    drafts: DraftStore;
    resolveScopes: SettleDeps['resolveScopes'];
    connectors: ReadonlySet<string>;
    kindLints: NonNullable<SettleDeps['kindLints']>;
  },
): Promise<ApplySeedResult> {
  const name = await readManifest(dir);
  const rels = (await walk(dir)).filter((rel) => rel !== 'seed.yaml');

  const errors: LintError[] = [];
  const stagedRels: string[] = [];
  for (const rel of rels) {
    const content = await readFile(join(dir, rel), 'utf8');
    try {
      await deps.drafts.write(principal, rel, content, deps.repo);
      stagedRels.push(rel);
    } catch (e) {
      if (e instanceof EngineError && e.code === 'generated_path') {
        errors.push({ code: 'generated_path', path: rel, message: e.message, hint: e.hint });
        continue;
      }
      throw e;
    }
  }
  if (errors.length > 0) {
    // All-or-nothing: a refused seed leaves nothing of itself in the draft.
    await deps.drafts.discard(principal, stagedRels);
    return { applied: false, errors };
  }

  // The settle is scoped to exactly the seed's files, declared by every
  // top-level leaf the seed contains — unrelated draft entries stay put.
  const workspaces = [...new Set(rels.map((rel) => rel.split('/')[0]!))];
  const result = await settle(
    { principal, workspaces, files: rels, message: `seed: ${name}` },
    {
      repo: deps.repo,
      drafts: deps.drafts,
      resolveScopes: deps.resolveScopes,
      connectors: deps.connectors,
      kindLints: deps.kindLints,
    },
  );

  if (result.ok) {
    if (result.committed.length === 0) return { applied: false, reason: 'already_applied' };
    return { applied: true, sha: result.sha };
  }
  if (result.code === 'lint_failed') return { applied: false, errors: result.errors };
  throw new EngineError(
    'fast_forward_required',
    `the shared content moved while applying seed ${JSON.stringify(name)}`,
    'Retry the seed application; the draft has been reconciled against the new head.',
  );
}
