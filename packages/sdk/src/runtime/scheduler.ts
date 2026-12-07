/**
 * Schedules. A schedule exists exactly while a settled workflow
 * carries `trigger.cron`: after every reload the engine calls `reconcile()`,
 * which diffs the registry's cron-carrying workflow kinds against the armed
 * croner timers — new → armed, gone → disarmed.
 *
 * Three consecutive failing runs disarm a schedule. A reload that re-supplies
 * the kind (reconcile finds the URI again while its entry sits disarmed)
 * re-arms it and resets the count — the re-settle IS the reload, so this
 * matches "re-settling the file re-arms it" without the scheduler having to
 * diff file bytes.
 *
 * Scheduled runs dispatch as `system:cron` with the workflow's declared
 * scope list as fixed scopes — authority the lint verified the settler
 * actually held when the schedule was created.
 */

import { Cron } from 'croner';
import { SYSTEM_CRON } from '../principal.js';
import type { ScopeSet } from '../scopes.js';
import type { KindRegistry } from './registry.js';
import type { Runner } from './runner.js';

const DISARM_AFTER = 3;

interface ArmedSchedule {
  timer: Cron;
  cron: string;
  /** Serialized scope list, so a scope-only change re-arms too. */
  scopeKey: string;
  failures: number;
  /** Set when DISARM_AFTER consecutive failures stopped the timer; only a
   *  reconcile that re-supplies the kind clears it. */
  disarmed: boolean;
}

export class Scheduler {
  private readonly runner: Runner;
  private readonly registry: KindRegistry;
  private readonly schedules = new Map<string, ArmedSchedule>();
  /** Fires in progress, so stop() can wait for the run store to go quiet. */
  private readonly inflight = new Set<Promise<void>>();

  constructor(runner: Runner, registry: KindRegistry) {
    this.runner = runner;
    this.registry = registry;
  }

  /** Diff the registry's cron-carrying workflow kinds against the armed
   *  timers. Called at boot and after every reload. */
  reconcile(): void {
    const wanted = new Map<string, { cron: string; scope: readonly string[] }>();
    for (const kind of this.registry.all()) {
      if (kind.type !== 'workflow' || kind.workflow.cron === undefined) continue;
      wanted.set(kind.uri, { cron: kind.workflow.cron, scope: kind.scope });
    }

    for (const [uri, entry] of this.schedules) {
      if (wanted.has(uri)) continue;
      entry.timer.stop();
      this.schedules.delete(uri);
    }

    for (const [uri, decl] of wanted) {
      const scopeKey = JSON.stringify([...decl.scope]);
      const existing = this.schedules.get(uri);
      if (
        existing !== undefined &&
        !existing.disarmed &&
        existing.cron === decl.cron &&
        existing.scopeKey === scopeKey
      ) {
        continue; // unchanged and healthy — keep the running timer
      }
      existing?.timer.stop();
      this.arm(uri, decl.cron, scopeKey, new Set(decl.scope));
    }
  }

  async stop(): Promise<void> {
    for (const entry of this.schedules.values()) entry.timer.stop();
    this.schedules.clear();
    await Promise.allSettled(this.inflight);
  }

  private arm(uri: string, cron: string, scopeKey: string, scopes: ScopeSet): void {
    const entry: ArmedSchedule = {
      cron,
      scopeKey,
      failures: 0,
      disarmed: false,
      // protect: a slow run never overlaps itself, which holds only while
      // the timer is handed the run to wait on; unref: an idle timer never
      // keeps the process alive.
      timer: new Cron(cron, { protect: true, unref: true }, () => {
        const run = this.fire(uri, scopes, entry).finally(() => this.inflight.delete(run));
        this.inflight.add(run);
        return run;
      }),
    };
    this.schedules.set(uri, entry);
  }

  private async fire(uri: string, scopes: ScopeSet, entry: ArmedSchedule): Promise<void> {
    let failed: boolean;
    try {
      const result = await this.runner.dispatch(uri, {}, SYSTEM_CRON, { fixedScopes: scopes });
      failed = result.status === 'failed';
    } catch {
      failed = true;
    }
    if (!failed) {
      entry.failures = 0;
      return;
    }
    entry.failures += 1;
    if (entry.failures >= DISARM_AFTER) {
      entry.timer.stop();
      entry.disarmed = true; // a reload that re-supplies the kind re-arms it
    }
  }
}
