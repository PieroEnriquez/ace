/**
 * Runs as JSON files (SPEC §15): events as JSONL per run
 * (`<dir>/runs/<runId>.jsonl`), summaries in `<dir>/summaries.json`, asks —
 * with their answered/expired state — in `<dir>/asks.json`. Everything is on
 * disk, so a restarted process (or a second FileRunStore over the same dir)
 * sees every event, summary, and parked ask: the DURABILITY LAW's storage
 * half lives here.
 *
 * Concurrency contract (D20): ONE process per store directory. Exactly-once
 * consume is an in-process mutex (a promise chain serializing every
 * read-modify-write) plus atomic tmp+rename persists — safe against
 * concurrent callers in this process and against torn files on crash, NOT
 * against a second process on the same directory.
 */

import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { EngineError } from '../errors.js';
import type { ConsumeResult, ParkedAsk, RunEvent, RunFilter, RunStore, RunSummary } from '../hosts.js';

/** Ids become filenames; anything a filesystem could misread is refused. */
const SAFE_ID = /^[A-Za-z0-9._-]{1,128}$/;

interface StoredAsk {
  ask: ParkedAsk;
  state: 'pending' | 'answered' | 'expired';
  answer?: unknown;
  answeredAt?: string;
}

function assertSafeId(what: string, id: string): void {
  if (!SAFE_ID.test(id) || id.includes('..')) {
    throw new EngineError(
      'invalid_input',
      `${what} ${JSON.stringify(id)} is not a safe file id`,
      'Ids must match [A-Za-z0-9._-]{1,128}; the engine generates UUIDs, which do.',
    );
  }
}

export class FileRunStore implements RunStore {
  private readonly runsDir: string;
  private readonly summariesFile: string;
  private readonly asksFile: string;
  /** The mutex: every read-modify-write joins this chain (see header). */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly dir: string) {
    this.runsDir = join(dir, 'runs');
    this.summariesFile = join(dir, 'summaries.json');
    this.asksFile = join(dir, 'asks.json');
  }

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Torn-write-proof persist: write a sibling tmp file, then rename. */
  private async persist(file: string, value: unknown): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await rename(tmp, file);
  }

  private async loadJson<T>(file: string, empty: T): Promise<T> {
    try {
      return JSON.parse(await readFile(file, 'utf8')) as T;
    } catch {
      return empty;
    }
  }

  private loadSummaries(): Promise<Record<string, RunSummary>> {
    return this.loadJson<Record<string, RunSummary>>(this.summariesFile, {});
  }

  private loadAsks(): Promise<Record<string, StoredAsk>> {
    return this.loadJson<Record<string, StoredAsk>>(this.asksFile, {});
  }

  // --- events ---

  append(runId: string, event: RunEvent): Promise<void> {
    assertSafeId('runId', runId);
    return this.locked(async () => {
      await mkdir(this.runsDir, { recursive: true });
      await appendFile(join(this.runsDir, `${runId}.jsonl`), `${JSON.stringify(event)}\n`, 'utf8');
    });
  }

  async read(runId: string): Promise<RunEvent[]> {
    assertSafeId('runId', runId);
    let raw: string;
    try {
      raw = await readFile(join(this.runsDir, `${runId}.jsonl`), 'utf8');
    } catch {
      throw new EngineError(
        'run_not_found',
        `no events recorded for run ${runId}`,
        'Use list() to see the run ids this store holds.',
      );
    }
    return raw
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as RunEvent);
  }

  // --- summaries ---

  put(summary: RunSummary): Promise<void> {
    assertSafeId('runId', summary.runId);
    return this.locked(async () => {
      const summaries = await this.loadSummaries();
      summaries[summary.runId] = summary;
      await this.persist(this.summariesFile, summaries);
    });
  }

  async get(runId: string): Promise<RunSummary | null> {
    return (await this.loadSummaries())[runId] ?? null;
  }

  /** Newest-first by startedAt (runId breaks ties, for a stable order). */
  async list(filter?: RunFilter): Promise<RunSummary[]> {
    let rows = Object.values(await this.loadSummaries());
    if (filter?.status !== undefined) rows = rows.filter((r) => r.status === filter.status);
    if (filter?.kind !== undefined) rows = rows.filter((r) => r.kind === filter.kind);
    rows.sort((a, b) =>
      a.startedAt !== b.startedAt
        ? b.startedAt.localeCompare(a.startedAt)
        : b.runId.localeCompare(a.runId),
    );
    if (filter?.limit !== undefined) rows = rows.slice(0, filter.limit);
    return rows;
  }

  // --- asks ---

  park(ask: ParkedAsk): Promise<void> {
    assertSafeId('askId', ask.askId);
    return this.locked(async () => {
      const asks = await this.loadAsks();
      asks[ask.askId] = { ask, state: 'pending' };
      await this.persist(this.asksFile, asks);
    });
  }

  async ask(askId: string): Promise<ParkedAsk | null> {
    return (await this.loadAsks())[askId]?.ask ?? null;
  }

  async asks(filter?: { runId?: string; pending?: boolean }): Promise<ParkedAsk[]> {
    let rows = Object.values(await this.loadAsks());
    if (filter?.runId !== undefined) rows = rows.filter((r) => r.ask.runId === filter.runId);
    if (filter?.pending === true) rows = rows.filter((r) => r.state === 'pending');
    if (filter?.pending === false) rows = rows.filter((r) => r.state !== 'pending');
    return rows.map((r) => r.ask);
  }

  /** Exactly-once: the first consume wins; later calls report why they lost.
   *  An ask past its expiresAt is marked expired here — no answer is ever
   *  recorded for it. */
  consume(askId: string, answer: unknown): Promise<ConsumeResult> {
    return this.locked(async (): Promise<ConsumeResult> => {
      const asks = await this.loadAsks();
      const stored = asks[askId];
      if (stored === undefined) {
        throw new EngineError(
          'run_not_found',
          `no parked ask ${askId}`,
          'Use asks() to see what is parked; the ask may never have existed here.',
        );
      }
      if (stored.state === 'answered') return 'already_answered';
      if (stored.state === 'expired') return 'expired';
      if (Date.parse(stored.ask.expiresAt) <= Date.now()) {
        stored.state = 'expired';
        await this.persist(this.asksFile, asks);
        return 'expired';
      }
      stored.state = 'answered';
      stored.answer = answer;
      stored.answeredAt = new Date().toISOString();
      await this.persist(this.asksFile, asks);
      return 'consumed';
    });
  }
}
