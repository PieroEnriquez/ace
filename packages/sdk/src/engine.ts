/**
 * The engine facade: one object per content repo wiring the git
 * plane, drafts, overlay reads, the kind registry, the runner, schedules,
 * connector sync, and seeds behind the boot contract
 * `Engine.create({ repoPath, hosts, connectors? })`.
 *
 * Permission shape, stated once:
 *   - reads (read/listFiles/search) are gated by the workspace's `read`
 *     scope — absence == denial, a missing scope returns null / hides the
 *     file, never an error;
 *   - writes and deletes stage into the principal's PRIVATE draft with no
 *     scope gate at all — nothing drafted is shared, and settle is the one
 *     boundary where write/admin authority is enforced;
 *   - search is a plain case-insensitive substring scan in JS over the
 *     principal's readable overlay view — deliberately not ripgrep, so the
 *     draft-over-shared-over-generated layering and the read gates apply to
 *     search exactly as they do to read().
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_ASK_EXPIRY_MS,
  DEFAULT_ASK_SWEEP_MS,
  DEFAULT_SYNC_EVERY_MS,
} from './config.js';
import { boundaryFor, findBoundaries, type Boundary } from './content/boundaries.js';
import { DraftStore } from './content/draft.js';
import { ContentRepo } from './content/git.js';
import { isWorkspaceMd, type LintCtx, type StagedFile } from './content/lint.js';
import { Overlay } from './content/overlay.js';
import { stateRoot } from './content/paths.js';
import { settle, type SettleInput, type SettleResult } from './content/settle.js';
import { EngineError, type LintError } from './errors.js';
import {
  fetchAnthropicModels,
  fetchOpenRouterModels,
  loadCatalog,
  mergeCatalog,
  saveCatalog,
  type Catalog,
  type CatalogEntry,
  type FetchLike,
} from './models/catalog.js';
import { diffResolutions, resolveClass, type ResolutionChange } from './models/classes.js';
import type { Provider } from './providers.js';
import { parsePrincipal } from './principal.js';
import { EMPTY_SCOPES, type ScopeSet } from './scopes.js';
import type { EngineOptions, Hosts, RunEvent, RunFilter, RunSummary } from './hosts.js';
import { KindRegistry } from './runtime/registry.js';
import { Runner } from './runtime/runner.js';
import {
  DELEGATION_REL,
  TOOL_REL,
  WORKFLOW_REL,
  loadKinds,
  toolScopeExceedsError,
  workspaceGrantCeiling,
} from './runtime/reload.js';
import { lintDelegationFile, parseDelegationFile } from './runtime/delegation-file.js';
import { Scheduler } from './runtime/scheduler.js';
import { runSync, type SyncResult } from './runtime/sync.js';
import { applySeed, type ApplySeedResult } from './runtime/seeds.js';
import { extractToolManifest } from './runtime/static-extract.js';
import { lintWorkflowFile, parseWorkflowFile, type WorkflowFile } from './runtime/workflow-file.js';

/** Agent reads carry the run's SCOPES, not a person — they see shared and
 *  synced content through the read gates, never anyone's private draft. */
const AGENT_READ_PRINCIPAL = 'system:engine';


function summarize(catalog: Catalog): ModelsReport['catalog'] {
  return { at: catalog.at, origin: catalog.origin, entries: catalog.entries.length };
}

/** The built runtime sits at runtime/tool-runtime.js beside this module; tests
 *  running straight from src resolve the .ts sibling via the same URL trick
 *  (esbuild loads either), with existsSync deciding which one is real. */
function resolveToolModulePath(): string {
  const js = fileURLToPath(new URL('./runtime/tool-runtime.js', import.meta.url));
  return existsSync(js) ? js : fileURLToPath(new URL('./runtime/tool-runtime.ts', import.meta.url));
}

/** One drafted path beside what HEAD holds for it: `shared` is null for a
 *  file HEAD lacks, `content` is null for a pending deletion. */
export interface DraftFile {
  rel: string;
  shared: string | null;
  content: string | null;
  conflicted: boolean;
}

/** Every workspace's model policy resolved against the catalog on disk. */
export interface ModelsReport {
  catalog: { at: string; origin: Catalog['origin']; entries: number };
  workspaces: {
    name: string;
    approved: string[];
    classes: { name: string; model: string | null; error?: string }[];
  }[];
}

export interface RefreshCatalogResult {
  catalog: ModelsReport['catalog'];
  /** Providers not fetched this time (no key), whose slice was kept as it was. */
  skipped: Provider[];
  changes: ResolutionChange[];
}

export class Engine {
  readonly repoPath: string;
  readonly dispatch: Runner['dispatch'];
  readonly resume: Runner['resume'];
  readonly cancel: Runner['cancel'];
  readonly asks: Runner['asks'];

  private readonly hosts: Hosts;
  private readonly connectors: NonNullable<EngineOptions['connectors']>;
  private readonly connectorSources: ReadonlySet<string>;
  private readonly repo: ContentRepo;
  private readonly drafts: DraftStore;
  private readonly overlay: Overlay;
  private readonly registry = new KindRegistry();
  private readonly runner: Runner;
  private readonly scheduler: Scheduler;
  private readonly cacheDir: string;
  private readonly toolModulePath: string;
  /** Host state, never committed: the seed snapshot until a refresh writes it. */
  private readonly catalogPath: string;
  private boundaries: Boundary[] = [];
  private syncTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;

  private constructor(opts: EngineOptions, repo: ContentRepo) {
    this.hosts = opts.hosts;
    this.connectors = opts.connectors ?? [];
    this.connectorSources = new Set(this.connectors.map((c) => c.source));
    this.repo = repo;
    this.repoPath = repo.path;
    this.drafts = new DraftStore(repo.path);
    this.overlay = new Overlay(repo.path, repo, this.drafts);
    this.cacheDir = join(stateRoot(repo.path), 'tools-cache');
    this.toolModulePath = resolveToolModulePath();
    this.catalogPath = join(stateRoot(repo.path), 'models', 'catalog.json');
    this.runner = new Runner({
      registry: this.registry,
      hosts: this.hosts,
      resolveScopes: this.resolveScopes,
      readFile: (scopes, rel) => this.gatedRead(AGENT_READ_PRINCIPAL, rel, scopes),
      listFiles: (scopes) => this.gatedList(AGENT_READ_PRINCIPAL, scopes),
      loadCatalog: () => loadCatalog(this.catalogPath),
      askDefaultExpiryMs: opts.askDefaultExpiryMs ?? DEFAULT_ASK_EXPIRY_MS,
    });
    this.scheduler = new Scheduler(this.runner, this.registry);
    this.dispatch = this.runner.dispatch.bind(this.runner);
    this.resume = this.runner.resume.bind(this.runner);
    this.cancel = this.runner.cancel.bind(this.runner);
    this.asks = this.runner.asks.bind(this.runner);

    const every = opts.syncEveryMs ?? DEFAULT_SYNC_EVERY_MS;
    if (every > 0) {
      this.syncTimer = setInterval(() => {
        void this.sync().catch(() => undefined); // the run log carries the story
      }, every);
      this.syncTimer.unref();
    }

    // The expiry janitor: expiry also resolves on touch, but the
    // sweep is what keeps `runs list` free of zombies nobody ever touches.
    const sweepEvery = opts.askSweepMs ?? DEFAULT_ASK_SWEEP_MS;
    if (sweepEvery > 0) {
      this.sweepTimer = setInterval(() => {
        void this.runner.expireSweep().catch(() => undefined);
      }, sweepEvery);
      this.sweepTimer.unref();
    }
  }

  /** Expire every due parked ask now; returns how many. */
  expireSweep(): Promise<number> {
    return this.runner.expireSweep();
  }

  static async create(opts: EngineOptions): Promise<Engine> {
    const hosts = (opts.hosts ?? {}) as Partial<Hosts>;
    const missing = (['identity', 'clients', 'model', 'runs'] as const).filter(
      (name) => hosts[name] === undefined || hosts[name] === null,
    );
    if (missing.length > 0) {
      throw new EngineError(
        'host_missing',
        `missing host${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}`,
        'Engine.create needs all four hosts — identity, clients, model, runs.',
      );
    }
    const repo = await ContentRepo.open(opts.repoPath);
    const engine = new Engine(opts, repo);
    await engine.reload();
    return engine;
  }

  /** User scopes are a live lookup behind the revocation gate;
   *  system principals hold nothing of their own (their authority arrives as
   *  fixed scopes); every failure path is the empty set. */
  private readonly resolveScopes = async (principal: string): Promise<ScopeSet> => {
    const p = parsePrincipal(principal); // throws invalid_principal at the door
    if (p.kind !== 'user') return EMPTY_SCOPES;
    try {
      if (await this.hosts.identity.isRevoked(p.id)) return EMPTY_SCOPES;
      return await this.hosts.identity.resolveScopes(p.id);
    } catch {
      return EMPTY_SCOPES;
    }
  };

  /** The one read gate: a workspace with `read:` hides itself from anyone
   *  not holding that scope — null, indistinguishable from absence. */
  private async gatedRead(principal: string, rel: string, scopes: ScopeSet): Promise<string | null> {
    const read = boundaryFor(rel, this.boundaries)?.contract.read;
    if (read !== undefined && !scopes.has(read)) return null;
    return this.overlay.read(principal, rel);
  }

  async read(principal: string, rel: string): Promise<string | null> {
    return this.gatedRead(principal, rel, await this.resolveScopes(principal));
  }

  /** Draft write — no scope gate here: the draft is private, and settle is
   *  the boundary where write/admin authority is checked. */
  async write(principal: string, rel: string, content: string): Promise<void> {
    parsePrincipal(principal);
    await this.drafts.write(principal, rel, content, this.repo);
  }

  async delete(principal: string, rel: string): Promise<void> {
    parsePrincipal(principal);
    await this.drafts.delete(principal, rel, this.repo);
  }

  /** The principal's draft, each path beside its HEAD content, sorted by rel. */
  async draft(principal: string): Promise<DraftFile[]> {
    parsePrincipal(principal);
    const entries = await this.drafts.load(principal);
    const head = await this.repo.headSha();
    const out: DraftFile[] = [];
    for (const rel of [...entries.keys()].sort()) {
      const entry = entries.get(rel)!;
      out.push({
        rel,
        shared: await this.repo.readAt(head, rel),
        content: entry.content,
        conflicted: entry.conflicted === true,
      });
    }
    return out;
  }

  async listFiles(principal: string): Promise<string[]> {
    return this.gatedList(principal, await this.resolveScopes(principal));
  }

  private async gatedList(principal: string, scopes: ScopeSet): Promise<string[]> {
    const visible: string[] = [];
    for (const rel of await this.overlay.list(principal)) {
      const read = boundaryFor(rel, this.boundaries)?.contract.read;
      if (read !== undefined && !scopes.has(read)) continue;
      visible.push(rel);
    }
    return visible;
  }

  async search(
    principal: string,
    query: string,
  ): Promise<{ rel: string; line: number; text: string }[]> {
    const needle = query.toLowerCase();
    const hits: { rel: string; line: number; text: string }[] = [];
    for (const rel of await this.listFiles(principal)) {
      const content = await this.overlay.read(principal, rel);
      if (content === null) continue;
      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]!.toLowerCase().includes(needle)) {
          hits.push({ rel, line: i + 1, text: lines[i]! });
        }
      }
    }
    return hits;
  }

  async settle(input: SettleInput): Promise<SettleResult> {
    const result = await settle(input, {
      repo: this.repo,
      drafts: this.drafts,
      resolveScopes: this.resolveScopes,
      connectors: this.connectorSources,
      kindLints: this.kindLints,
    });
    // Content reload after every successful settle — a new
    // workflow is dispatchable, and its schedule armed, without a restart.
    if (result.ok && result.committed.length > 0) await this.reload();
    return result;
  }

  /** The engine-supplied half of the settle lint: tool extract findings +
   *  the workspace grant ceiling, workflow findings — including
   *  workflow_scope_not_held and agent_tools_not_route — against the union
   *  of registered and staged workflow URIs, and delegation findings
   *  against those same workflows. */
  private readonly kindLints = async (
    staged: StagedFile[],
    ctx: LintCtx,
  ): Promise<LintError[]> => {
    const errors: LintError[] = [];

    const workflowUris = new Set<string>();
    const workflowsByUri = new Map<string, WorkflowFile>();
    for (const kind of this.registry.all()) {
      if (kind.type !== 'workflow') continue;
      workflowUris.add(kind.uri);
      workflowsByUri.set(kind.uri, kind.workflow);
    }

    const tools: { file: StagedFile; content: string }[] = [];
    const workflows: { file: StagedFile; content: string }[] = [];
    const delegations: { file: StagedFile; content: string }[] = [];
    for (const f of staged) {
      if (f.content === null || f.boundary === null) continue;
      if (!f.rel.startsWith(f.boundary.dir + '/')) continue;
      const inWs = f.rel.slice(f.boundary.dir.length + 1);
      if (TOOL_REL.test(inWs)) {
        tools.push({ file: f, content: f.content });
      } else if (WORKFLOW_REL.test(inWs)) {
        workflows.push({ file: f, content: f.content });
        const stem = (f.rel.split('/').pop() ?? f.rel).replace(/\.ya?ml$/, '');
        workflowUris.add(`${f.boundary.contract.name}://${stem}`);
      } else if (DELEGATION_REL.test(inWs)) {
        delegations.push({ file: f, content: f.content });
      }
    }

    for (const { file, content } of tools) {
      const { manifest, errors: toolErrors } = extractToolManifest(file.rel, content);
      errors.push(...toolErrors);
      if (manifest !== null && !workspaceGrantCeiling(file.boundary!.contract).has(manifest.scope)) {
        errors.push(toolScopeExceedsError(file.rel, manifest.scope, file.boundary!.contract));
      }
    }

    const catalog = workflows.length > 0 ? await loadCatalog(this.catalogPath) : null;
    for (const { file, content } of workflows) {
      const { workflow, errors: wfErrors } = parseWorkflowFile(file.rel, content);
      errors.push(...wfErrors);
      if (workflow !== null) {
        workflowsByUri.set(`${file.boundary!.contract.name}://${workflow.name}`, workflow);
        errors.push(
          ...lintWorkflowFile(file.rel, workflow, {
            settlerScopes: ctx.settlerScopes,
            workflowUris,
            models: file.boundary!.contract.models,
            catalog: catalog!,
          }),
        );
      }
    }

    for (const { file, content } of delegations) {
      const { delegation, errors: dErrors } = parseDelegationFile(file.rel, content);
      errors.push(...dErrors);
      if (delegation !== null) {
        errors.push(
          ...lintDelegationFile(delegation, {
            settler: ctx.settler,
            ...(ctx.via === undefined ? {} : { via: ctx.via }),
            workflows: workflowsByUri,
            nowMs: Date.now(),
          }),
        );
      }
    }

    return errors;
  };

  /** What every class resolves to right now — the catalog on disk against
   *  the contracts at HEAD. A class that cannot resolve says why. */
  async models(): Promise<ModelsReport> {
    const catalog = await loadCatalog(this.catalogPath);
    const workspaces: ModelsReport['workspaces'] = [];
    for (const b of this.boundaries) {
      const block = b.contract.models;
      if (block === undefined) continue;
      const classes: ModelsReport['workspaces'][number]['classes'] = [];
      for (const name of Object.keys(block.classes)) {
        try {
          classes.push({ name, model: resolveClass(block, name, catalog).id });
        } catch (e) {
          classes.push({ name, model: null, error: e instanceof Error ? e.message : String(e) });
        }
      }
      workspaces.push({ name: b.contract.name, approved: [...block.approved], classes });
    }
    return { catalog: summarize(catalog), workspaces };
  }

  /** The one way the catalog changes: fetch what each provider lists today
   *  (OpenRouter needs no key; Anthropic is skipped without one), write it,
   *  and report every class whose resolution moved — a catalog update is
   *  never allowed to change what runs silently. */
  async refreshCatalog(opts: {
    anthropicApiKey?: string;
    fetchImpl?: FetchLike;
    now?: () => number;
  } = {}): Promise<RefreshCatalogResult> {
    const fetchImpl = opts.fetchImpl ?? fetch;
    const now = opts.now ?? Date.now;
    const before = await loadCatalog(this.catalogPath);
    const fetched: Partial<Record<Provider, CatalogEntry[]>> = {
      openrouter: await fetchOpenRouterModels(fetchImpl, now),
    };
    const skipped: Provider[] = [];
    if (opts.anthropicApiKey !== undefined && opts.anthropicApiKey !== '') {
      fetched.anthropic = await fetchAnthropicModels(opts.anthropicApiKey, fetchImpl);
    } else {
      skipped.push('anthropic');
    }
    const after = mergeCatalog(before, fetched, new Date(now()).toISOString().slice(0, 10));
    await saveCatalog(this.catalogPath, after);
    const changes = diffResolutions(
      this.boundaries.map((b) => ({ name: b.contract.name, models: b.contract.models })),
      before,
      after,
    );
    return { catalog: summarize(after), skipped, changes };
  }

  /** Full recompile + atomic registry swap + schedule reconcile. Runs at
   *  boot and after every successful settle. */
  async reload(): Promise<{ kinds: number; errors: LintError[] }> {
    const head = await this.repo.headSha();
    const wsFiles = new Map<string, string>();
    for (const rel of await this.repo.listFiles(head)) {
      if (!isWorkspaceMd(rel)) continue;
      const content = await this.repo.readAt(head, rel);
      if (content !== null) wsFiles.set(rel, content);
    }
    this.boundaries = findBoundaries(wsFiles).boundaries;

    const { kinds, delegations, errors } = await loadKinds(this.repo, {
      cacheDir: this.cacheDir,
      toolModulePath: this.toolModulePath,
    });
    this.registry.replaceAll(kinds, delegations);
    this.scheduler.reconcile();
    return { kinds: kinds.length, errors };
  }

  list(principal: string): ReturnType<Runner['list']> {
    return this.runner.list(principal);
  }

  runs(filter?: RunFilter): Promise<RunSummary[]> {
    return filter === undefined ? this.hosts.runs.list() : this.hosts.runs.list(filter);
  }

  runEvents(runId: string): Promise<RunEvent[]> {
    return this.hosts.runs.read(runId);
  }

  sync(workspace?: string): Promise<SyncResult> {
    return runSync({
      repo: this.repo,
      boundaries: this.boundaries,
      connectors: this.connectors,
      runs: this.hosts.runs,
      repoPath: this.repoPath,
      ...(workspace !== undefined ? { workspace } : {}),
    });
  }

  async applySeed(dir: string, principal: string): Promise<ApplySeedResult> {
    const result = await applySeed(dir, principal, {
      repo: this.repo,
      drafts: this.drafts,
      resolveScopes: this.resolveScopes,
      connectors: this.connectorSources,
      kindLints: this.kindLints,
    });
    if (result.applied) await this.reload();
    return result;
  }

  async close(): Promise<void> {
    await this.scheduler.stop();
    if (this.syncTimer !== null) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }
}
