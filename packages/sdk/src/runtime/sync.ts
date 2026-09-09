/**
 * Connector sync (SPEC §13). Sync is a run: it executes as `system:sync`,
 * appears in the run list, and its event log says exactly what changed —
 * one `sync.applied` event per (source, target).
 *
 * Per target: fetch with the etags persisted by the previous sync, apply
 * the declaration's include/exclude substring filters, validate every entry
 * (relative path, no `..` segment, ≤512 chars; UTF-8 text ≤1 MiB via the
 * same content rules the settle lint uses — sync bypasses lint, so it
 * enforces them itself), then write survivors under
 * `<repo>/.generated/<ws>/extracted/<source>/<path>`. Byte-identical content
 * is skipped; entries the connector no longer returns for the target are
 * deleted — the fetch result is the whole truth for its target. A rejected
 * or newly-filtered entry is not part of that truth, so its stale copy goes
 * too. A connector throwing fails that target's step
 * (`connector_fetch_failed`) and the run continues with the next target.
 *
 * Etag state lives under `<repo>/.state/sync/<ws>/<source>/<target>.json`,
 * whose keys double as the record of which paths this (source, target) owns
 * — that record is what makes orphan deletion possible across restarts.
 */

import { randomUUID } from 'node:crypto';
import { Buffer } from 'node:buffer';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Boundary } from '../content/boundaries.js';
import { checkContent } from '../content/content-rules.js';
import type { ContentRepo } from '../content/git.js';
import { generatedRoot, stateRoot } from '../content/paths.js';
import { SYSTEM_SYNC } from '../principal.js';
import type { Connector, ConnectorEntry, RunEventType, RunStore } from '../hosts.js';

/** No registered kind claims this label: sync runs are engine-born. */
const SYNC_KIND = 'sync';
const MAX_ENTRY_PATH_CHARS = 512;

export interface SyncResult {
  runId: string;
  changed: number;
  deleted: number;
  rejected: number;
}

interface TargetState {
  /** Every path this (source, target) currently owns in the generated root. */
  paths: string[];
  /** path → etag, for connectors that use them. */
  etags: Record<string, string>;
}

function entryPathIsValid(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= MAX_ENTRY_PATH_CHARS &&
    !path.startsWith('/') &&
    !path.includes('\\') &&
    path.split('/').every((segment) => segment !== '' && segment !== '..' && segment !== '.')
  );
}

function passesFilters(path: string, include: string[] | undefined, exclude: string[] | undefined): boolean {
  if (include !== undefined && include.length > 0 && !include.some((s) => path.includes(s))) {
    return false;
  }
  return !(exclude ?? []).some((s) => path.includes(s));
}

async function readState(file: string): Promise<TargetState> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<TargetState>;
    return { paths: parsed.paths ?? [], etags: parsed.etags ?? {} };
  } catch {
    return { paths: [], etags: {} };
  }
}

async function writeState(file: string, state: TargetState): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(state, null, 2), 'utf8');
}

export async function runSync(opts: {
  repo: ContentRepo;
  boundaries: Boundary[];
  connectors: Connector[];
  runs: RunStore;
  repoPath: string;
  workspace?: string;
}): Promise<SyncResult> {
  const { boundaries, connectors, runs, repoPath, workspace } = opts;
  const bySource = new Map(connectors.map((c) => [c.source, c]));

  const runId = randomUUID();
  const startedAt = new Date().toISOString();
  const append = (type: RunEventType, data: Record<string, unknown>): Promise<void> =>
    runs.append(runId, { ts: new Date().toISOString(), type, data });

  await runs.put({ runId, kind: SYNC_KIND, status: 'running', principal: SYSTEM_SYNC, startedAt });
  await append('run.started', {
    kind: SYNC_KIND,
    principal: SYSTEM_SYNC,
    workspace: workspace ?? 'all',
  });

  let changed = 0;
  let deleted = 0;
  let rejected = 0;

  for (const boundary of boundaries) {
    const ws = boundary.contract.name;
    if (workspace !== undefined && ws !== workspace) continue;

    for (const decl of boundary.contract.extractions ?? []) {
      for (const target of decl.targets) {
        const step = `${decl.source}:${target}`;
        await append('step.started', { step, workspace: ws, source: decl.source, target });

        const connector = bySource.get(decl.source);
        if (connector === undefined) {
          await append('step.failed', {
            step,
            error: {
              code: 'connector_fetch_failed',
              message: `no connector is registered for source ${JSON.stringify(decl.source)}`,
              hint: 'Register the connector in the app, or remove the extractions entry.',
            },
          });
          continue;
        }

        const stateFile = join(
          stateRoot(repoPath),
          'sync',
          ws,
          encodeURIComponent(decl.source),
          `${encodeURIComponent(target)}.json`,
        );
        const prev = await readState(stateFile);

        let entries: ConnectorEntry[];
        try {
          ({ entries } = await connector.fetch({ target, etags: prev.etags }));
        } catch (e) {
          await append('step.failed', {
            step,
            error: {
              code: 'connector_fetch_failed',
              message: `connector ${JSON.stringify(decl.source)} failed fetching ${JSON.stringify(target)}: ${e instanceof Error ? e.message : String(e)}`,
              hint: 'Fix the connector; the other targets synced independently.',
            },
          });
          continue;
        }

        const total = entries.length;
        const survivors: ConnectorEntry[] = [];
        let stepRejected = 0;
        for (const entry of entries) {
          if (!passesFilters(entry.path, decl.include, decl.exclude)) continue;
          if (
            !entryPathIsValid(entry.path) ||
            checkContent(entry.path, Buffer.from(entry.content, 'utf8')).length > 0
          ) {
            stepRejected += 1;
            continue;
          }
          survivors.push(entry);
        }

        const targetRoot = join(generatedRoot(repoPath), boundary.dir, 'extracted', decl.source);
        const owned = new Set<string>();
        const nextEtags: Record<string, string> = {};
        let stepChanged = 0;
        for (const entry of survivors) {
          owned.add(entry.path);
          if (entry.etag !== undefined) nextEtags[entry.path] = entry.etag;
          const abs = join(targetRoot, entry.path);
          let existing: string | null = null;
          try {
            existing = await readFile(abs, 'utf8');
          } catch {
            existing = null;
          }
          if (existing === entry.content) continue; // byte-identical — skip
          await mkdir(dirname(abs), { recursive: true });
          await writeFile(abs, entry.content, 'utf8');
          stepChanged += 1;
        }

        let stepDeleted = 0;
        for (const path of prev.paths) {
          if (owned.has(path)) continue;
          await rm(join(targetRoot, path), { force: true });
          stepDeleted += 1;
        }

        await writeState(stateFile, { paths: [...owned].sort(), etags: nextEtags });

        changed += stepChanged;
        deleted += stepDeleted;
        rejected += stepRejected;
        await append('sync.applied', {
          workspace: ws,
          source: decl.source,
          target,
          changed: stepChanged,
          deleted: stepDeleted,
          rejected: stepRejected,
          total,
        });
      }
    }
  }

  const finishedAt = new Date().toISOString();
  await append('run.finished', { status: 'done', changed, deleted, rejected });
  await runs.put({
    runId,
    kind: SYNC_KIND,
    status: 'done',
    principal: SYSTEM_SYNC,
    startedAt,
    finishedAt,
  });

  return { runId, changed, deleted, rejected };
}
