/**
 * Dispatch, runs, asks. The runner walks kinds to completion
 * or to a parked ask, appending typed events as it goes; EVERY event append
 * also refreshes the run's summary row.
 *
 * DURABILITY LAW: run continuation state lives in RunStore events ONLY.
 * Resuming a parked run — on this Runner or a fresh one after a restart —
 * reconstructs the template bag by replaying the run's `run.started`,
 * `step.output` and `ask.answered` events; nothing is held in RAM between
 * dispatch and resume.
 *
 * Documented choices:
 *   - Failures BEFORE a run exists (bad principal, unknown kind, scope
 *     denied, invalid route input, workflow input missing a declared
 *     input) return status 'failed' with a synthetic runId and append NO
 *     events. Resume-side refusals (run_not_found, ask_expired,
 *     already_answered, human_resume_only, scope_denied, invalid_input,
 *     unknown_kind for a workflow un-settled since the park) THROW before
 *     the answer is consumed — the run is untouched and the ask stays
 *     pending (except expiry, which transitions the run).
 *   - Idempotency: the summary's `idempotencyKey` field stores
 *     `<key>:<sha256(canonical(input)).slice(0,16)>`, so "same kind + same
 *     key + same input" is one equality check over `list({ kind })`.
 *   - `ctx.log` appends `tool.log` events; client calls append `client.call`.
 *   - A tool throwing something that is not `{ code, message, hint }` is
 *     reported as code 'tool_shape' — the tool is broken, not the input.
 *   - A cancelled run's terminal error uses the synthetic result code
 *     'run_cancelled' (results carry plain-string codes; no engine error code fits).
 *   - A workflow's `done` output is the output/answer of the LAST step in
 *     topological order.
 */

import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AGENT_TURN_CAP } from '../config.js';
import { EngineError } from '../errors.js';
import { parsePrincipal } from '../principal.js';
import { EMPTY_SCOPES, meets, type ScopeSet } from '../scopes.js';
import type {
  Hosts,
  ModelMsg,
  ModelToolDef,
  ParkedAsk,
  RunEventType,
  RunSummary,
} from '../hosts.js';
import type { Catalog } from '../models/catalog.js';
import { clampEffort, resolveSelector, type ModelsBlock } from '../models/classes.js';
import type { Delegation } from './delegation-file.js';
import type { Kind, KindRegistry } from './registry.js';
import { substitute, type TemplateBag } from './template.js';
import type { ToolCtx } from './tool-runtime.js';
import type { WorkflowStep } from './workflow-file.js';

export interface RunnerDeps {
  registry: KindRegistry;
  hosts: Hosts;
  resolveScopes: (principal: string) => Promise<ScopeSet>;
  /** Scope-gated file read for the built-in agent tool (wired by the engine). */
  readFile: (scopes: ScopeSet, rel: string) => Promise<string | null>;
  /** The model catalog as it is on disk right now — read at every agent
   *  step start, so a refresh takes effect without a restart. */
  loadCatalog: () => Promise<Catalog>;
  askDefaultExpiryMs: number;
  now?: () => number; // injectable clock for expiry tests
}

/** `via: 'machine'` is how a surface says what it is, not who is calling. */
export interface ResumeOptions {
  via?: 'machine';
}

/** An inbox entry: the parked ask, plus whether a machine wearing the
 *  caller may answer it under a delegation the caller settled. */
export type InboxAsk = ParkedAsk & { delegated: boolean };

export type DispatchResult =
  | { runId: string; status: 'done'; output: unknown }
  | { runId: string; status: 'waiting'; ask: ParkedAsk }
  | {
      runId: string;
      status: 'failed' | 'expired' | 'cancelled';
      error: { code: string; message: string; hint: string };
    };

type RouteKind = Extract<Kind, { type: 'route' }>;
type WorkflowKind = Extract<Kind, { type: 'workflow' }>;
type ErrorShape = { code: string; message: string; hint: string };

const READ_TOOL_URI = 'engine://read';
function errorShape(e: unknown): ErrorShape {
  if (e instanceof EngineError) return e.toJSON();
  const duck = e as { code?: unknown; message?: unknown; hint?: unknown } | null;
  if (duck !== null && typeof duck.code === 'string' && typeof duck.message === 'string') {
    return {
      code: duck.code,
      message: duck.message,
      hint: typeof duck.hint === 'string' ? duck.hint : '',
    };
  }
  return {
    code: 'tool_shape',
    message: e instanceof Error ? e.message : String(e),
    hint: 'The implementation threw an uncoded error; fix the tool, not the caller.',
  };
}

function scopeDenied(what: string, required: readonly string[]): EngineError {
  return new EngineError(
    'scope_denied',
    `${what} requires scopes [${required.join(', ')}] the caller does not hold`,
    'Get the scopes granted, or use a kind you can see in list().',
  );
}

/** Deterministic JSON text: object keys sorted, undefined → null. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function idempotencyComposite(key: string, input: unknown): string {
  const hash = createHash('sha256').update(canonicalJson(input), 'utf8').digest('hex');
  return `${key}:${hash.slice(0, 16)}`;
}

/**
 * A tiny structural JSON-schema check — enough for workflow inputs, ask
 * and agent output schemas: `type` (object/array/string/number/integer/boolean/null),
 * `properties` + `required`, `enum` (strict equality on scalars), `items`.
 * NOT supported: anyOf/oneOf/allOf, additionalProperties, $ref,
 * pattern/format, numeric/length ranges — those keywords are ignored, so a
 * schema leaning on them validates only the structural parts listed above.
 */
function validateAgainstSchema(schema: object, value: unknown, at = '$'): string[] {
  const s = schema as Record<string, unknown>;
  const errors: string[] = [];

  const type = s['type'];
  if (typeof type === 'string') {
    const ok =
      type === 'object'
        ? typeof value === 'object' && value !== null && !Array.isArray(value)
        : type === 'array'
          ? Array.isArray(value)
          : type === 'string'
            ? typeof value === 'string'
            : type === 'number'
              ? typeof value === 'number'
              : type === 'integer'
                ? typeof value === 'number' && Number.isInteger(value)
                : type === 'boolean'
                  ? typeof value === 'boolean'
                  : type === 'null'
                    ? value === null
                    : true; // unknown type keyword — ignored
    if (!ok) {
      errors.push(`${at}: expected ${type}`);
      return errors;
    }
  }

  const allowed = s['enum'];
  if (Array.isArray(allowed) && !allowed.includes(value)) {
    errors.push(`${at}: must be one of ${JSON.stringify(allowed)}`);
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const rec = value as Record<string, unknown>;
    const required = Array.isArray(s['required']) ? (s['required'] as unknown[]) : [];
    for (const key of required) {
      if (typeof key === 'string' && !(key in rec)) errors.push(`${at}.${key}: required`);
    }
    const props = s['properties'];
    if (typeof props === 'object' && props !== null) {
      for (const [key, sub] of Object.entries(props)) {
        if (key in rec && typeof sub === 'object' && sub !== null) {
          errors.push(...validateAgainstSchema(sub as object, rec[key], `${at}.${key}`));
        }
      }
    }
  }

  const items = s['items'];
  if (Array.isArray(value) && typeof items === 'object' && items !== null) {
    value.forEach((v, i) => errors.push(...validateAgainstSchema(items as object, v, `${at}[${i}]`)));
  }

  return errors;
}

function zodJsonSchema(input: RouteKind['tool']['input']): object {
  try {
    return z.toJSONSchema(input as z.ZodType) as object;
  } catch {
    return {}; // a schema zod cannot serialize still works; the model just gets no shape
  }
}

const AGENT_SYSTEM = [
  'You are one step inside a workflow, with a fixed toolbox.',
  'Call only the tools listed in this request — nothing else exists, and asking for more changes nothing.',
  'When the work is done, finish with an output turn that matches the required output schema exactly.',
].join(' ');

export class Runner {
  private readonly deps: RunnerDeps;

  constructor(deps: RunnerDeps) {
    this.deps = deps;
  }

  private nowMs(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private iso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  /** Caller authority: fixedScopes verbatim when given; a user's
   *  live lookup behind the revocation gate; empty for everything else.
   *  Every failure path is the empty set — no error grants anything. */
  private async callerScopes(principal: string, fixedScopes?: ScopeSet): Promise<ScopeSet> {
    const p = parsePrincipal(principal); // throws invalid_principal
    if (fixedScopes !== undefined) return fixedScopes;
    if (p.kind !== 'user') return EMPTY_SCOPES;
    try {
      if (await this.deps.hosts.identity.isRevoked(p.id)) return EMPTY_SCOPES;
      return await this.deps.resolveScopes(principal);
    } catch {
      return EMPTY_SCOPES;
    }
  }

  /** Appends one event AND refreshes the summary row — the two never drift. */
  private async append(
    summary: RunSummary,
    type: RunEventType,
    data: Record<string, unknown>,
  ): Promise<void> {
    await this.deps.hosts.runs.append(summary.runId, { ts: this.iso(), type, data });
    await this.deps.hosts.runs.put({ ...summary });
  }

  private async finish(
    summary: RunSummary,
    status: 'done' | 'failed' | 'expired' | 'cancelled',
    data: Record<string, unknown>,
  ): Promise<void> {
    summary.status = status;
    summary.finishedAt = this.iso();
    await this.append(summary, 'run.finished', { status, ...data });
  }

  async dispatch(
    uri: string,
    input: unknown,
    principal: string,
    opts?: { idempotencyKey?: string; fixedScopes?: ScopeSet },
  ): Promise<DispatchResult> {
    const preRunFailure = (e: unknown): DispatchResult => ({
      runId: randomUUID(),
      status: 'failed',
      error: errorShape(e),
    });

    let scopes: ScopeSet;
    try {
      scopes = await this.callerScopes(principal, opts?.fixedScopes);
    } catch (e) {
      return preRunFailure(e);
    }

    const kind = this.deps.registry.get(uri);
    if (kind === null) {
      return preRunFailure(
        new EngineError(
          'unknown_kind',
          `no kind is registered at ${uri}`,
          'Check list() for the kinds you can dispatch; URIs are <workspace>://<name>.',
        ),
      );
    }
    if (!meets(scopes, kind.scope)) return preRunFailure(scopeDenied(uri, kind.scope));

    let composite: string | undefined;
    if (opts?.idempotencyKey !== undefined) {
      composite = idempotencyComposite(opts.idempotencyKey, input);
      const prior = (await this.deps.hosts.runs.list({ kind: uri })).find(
        (s) => s.idempotencyKey === composite,
      );
      if (prior !== undefined) return this.reconstruct(prior);
    }

    if (kind.type === 'route') {
      const parsed = kind.tool.input.safeParse(input);
      if (!parsed.success) {
        return preRunFailure(
          new EngineError(
            'invalid_input',
            `input for ${uri} does not match its schema: ${parsed.error.message}`,
            'Match the tool input schema; no run was started.',
          ),
        );
      }
      const summary = this.newSummary(uri, principal, composite);
      await this.append(summary, 'run.started', {
        kind: uri,
        input,
        principal,
        scopes: [...scopes],
      });
      await this.append(summary, 'step.started', { step: 'run' });
      try {
        const output = await this.runTool(kind, parsed.data, summary, 'run');
        await this.append(summary, 'step.output', { step: 'run', output });
        await this.finish(summary, 'done', { output });
        return { runId: summary.runId, status: 'done', output };
      } catch (e) {
        return this.failRun(summary, 'run', errorShape(e));
      }
    }

    // Every declared input is required; undeclared keys pass through (the
    // validator has no additionalProperties), so a template can only ever
    // read a value that was checked against its declared type.
    const problems = validateAgainstSchema(
      {
        type: 'object',
        properties: kind.workflow.inputs,
        required: Object.keys(kind.workflow.inputs),
      },
      input,
    );
    if (problems.length > 0) {
      return preRunFailure(
        new EngineError(
          'invalid_input',
          `input for ${uri} does not match its declared inputs: ${problems.join('; ')}`,
          "Match the workflow's inputs: block; no run was started.",
        ),
      );
    }
    const inputs = input as Record<string, unknown>; // `type: object` just held
    const summary = this.newSummary(uri, principal, composite);
    await this.append(summary, 'run.started', {
      kind: uri,
      input: inputs,
      principal,
      scopes: [...scopes],
    });
    return this.executeWorkflow(kind, summary, { inputs, steps: {} }, new Set(), scopes);
  }

  private newSummary(uri: string, principal: string, idempotencyKey?: string): RunSummary {
    const summary: RunSummary = {
      runId: randomUUID(),
      kind: uri,
      status: 'running',
      principal,
      startedAt: this.iso(),
    };
    if (idempotencyKey !== undefined) summary.idempotencyKey = idempotencyKey;
    return summary;
  }

  /** The prior run's result, rebuilt from its events — never re-executed. */
  private async reconstruct(prior: RunSummary): Promise<DispatchResult> {
    if (prior.status === 'waiting') {
      const pending = await this.deps.hosts.runs.asks({ runId: prior.runId, pending: true });
      const ask = pending[0];
      if (ask !== undefined) return { runId: prior.runId, status: 'waiting', ask };
    }
    const events = await this.deps.hosts.runs.read(prior.runId);
    const finished = [...events].reverse().find((e) => e.type === 'run.finished');
    if (prior.status === 'done') {
      return { runId: prior.runId, status: 'done', output: finished?.data['output'] };
    }
    const status =
      prior.status === 'expired' || prior.status === 'cancelled' ? prior.status : 'failed';
    const stored = finished?.data['error'];
    const error =
      typeof stored === 'object' && stored !== null
        ? (stored as ErrorShape)
        : {
            code: 'run_not_found',
            message: `run ${prior.runId} ended ${prior.status} without a recorded error`,
            hint: 'Read the run event log for the full story.',
          };
    return { runId: prior.runId, status, error };
  }

  private async failRun(
    summary: RunSummary,
    step: string,
    error: ErrorShape,
    status: 'failed' | 'expired' = 'failed',
  ): Promise<DispatchResult> {
    await this.append(summary, 'step.failed', { step, error });
    await this.finish(summary, status, { error });
    return { runId: summary.runId, status, error };
  }

  /** Runs a route's tool with a ctx whose clients record holds ONLY the
   *  tool's declared rows — an undeclared row simply isn't present; a
   *  declared row the host doesn't describe fails at call time. */
  private async runTool(
    kind: RouteKind,
    input: unknown,
    summary: RunSummary,
    step: string,
  ): Promise<unknown> {
    const pendingLogs: Promise<void>[] = [];
    const clients: ToolCtx['clients'] = {};
    for (const row of kind.tool.clients) {
      clients[row] = async (method, args) => {
        const described = this.deps.hosts.clients.describe();
        if (!described.some((r) => r.row === row)) {
          throw new EngineError(
            'client_not_allowlisted',
            `client row ${JSON.stringify(row)} is not provided by the host`,
            'Register the client row in the app, or drop it from the tool clients list.',
          );
        }
        await this.append(summary, 'client.call', { step, tool: kind.uri, row, method, args });
        return this.deps.hosts.clients.call(row, method, args, {
          runId: summary.runId,
          principal: summary.principal,
          tool: kind.uri,
        });
      };
    }
    const ctx: ToolCtx = {
      clients,
      log: (msg) => {
        pendingLogs.push(this.append(summary, 'tool.log', { step, tool: kind.uri, log: msg }));
      },
    };
    try {
      return await kind.tool.run(input, ctx);
    } finally {
      await Promise.all(pendingLogs);
    }
  }

  /** Walks the (pre-sorted) DAG from wherever `completed` says we are —
   *  identical for a fresh dispatch and a replayed continuation. */
  private async executeWorkflow(
    kind: WorkflowKind,
    summary: RunSummary,
    bag: TemplateBag,
    completed: ReadonlySet<string>,
    runScopes: ScopeSet,
  ): Promise<DispatchResult> {
    for (const step of kind.workflow.steps) {
      if (completed.has(step.name)) continue;

      if (step.kind === 'ask') {
        const ask: ParkedAsk = {
          askId: randomUUID(),
          runId: summary.runId,
          step: step.name,
          schema: step.schema,
          answerScope: step.answerScope ?? kind.workflow.scope,
          humanOnly: step.humanOnly,
          expiresAt: new Date(
            this.nowMs() + (step.expiresAfterMs ?? this.deps.askDefaultExpiryMs),
          ).toISOString(),
        };
        await this.append(summary, 'step.started', { step: step.name });
        await this.deps.hosts.runs.park(ask);
        summary.status = 'waiting';
        await this.append(summary, 'ask.parked', {
          askId: ask.askId,
          step: step.name,
          answerScope: ask.answerScope,
          humanOnly: ask.humanOnly,
          expiresAt: ask.expiresAt,
          schema: ask.schema,
        });
        return { runId: summary.runId, status: 'waiting', ask };
      }

      await this.append(summary, 'step.started', { step: step.name });
      try {
        const output =
          step.kind === 'route'
            ? await this.runRouteStep(step, summary, bag, runScopes)
            : await this.runAgentStep(step, summary, bag, runScopes, kind.models);
        await this.append(summary, 'step.output', { step: step.name, output });
        bag.steps[step.name] = { output };
      } catch (e) {
        return this.failRun(summary, step.name, errorShape(e));
      }
    }

    const last = kind.workflow.steps[kind.workflow.steps.length - 1];
    const lastEntry = last !== undefined ? bag.steps[last.name] : undefined;
    const output = lastEntry?.output ?? lastEntry?.answer ?? null;
    await this.finish(summary, 'done', { output });
    return { runId: summary.runId, status: 'done', output };
  }

  /** A route step dispatches its inner route IN-PROCESS at the run's
   *  authority — the route's own scope requirement still applies. */
  private async runRouteStep(
    step: Extract<WorkflowStep, { kind: 'route' }>,
    summary: RunSummary,
    bag: TemplateBag,
    runScopes: ScopeSet,
  ): Promise<unknown> {
    const inner = this.deps.registry.get(step.route);
    if (inner === null || inner.type !== 'route') {
      throw new EngineError(
        'unknown_kind',
        `step ${step.name} routes to ${step.route}, which is not a registered route`,
        'Point route: at a settled tool; the settle lint should have named this.',
      );
    }
    if (!meets(runScopes, inner.scope)) throw scopeDenied(step.route, inner.scope);
    const withInput = substitute(step.with, bag); // may throw workflow_template_unresolved
    const parsed = inner.tool.input.safeParse(withInput);
    if (!parsed.success) {
      throw new EngineError(
        'invalid_input',
        `step ${step.name} built input that ${step.route} rejects: ${parsed.error.message}`,
        'Fix the with: mapping so it matches the tool input schema.',
      );
    }
    return this.runTool(inner, parsed.data, summary, step.name);
  }

  /** The model loop: the step's selector resolved ONCE against the
   *  workspace's classes and the catalog on disk (recorded, so the log
   *  says what the step ran on), then a fixed toolbox of route kinds plus
   *  the built-in engine://read, capped at 8 turns, output schema-checked
   *  with ONE retry. Every turn of the step runs on the same model. */
  private async runAgentStep(
    step: Extract<WorkflowStep, { kind: 'agent' }>,
    summary: RunSummary,
    bag: TemplateBag,
    runScopes: ScopeSet,
    models: ModelsBlock | undefined,
  ): Promise<unknown> {
    const catalog = await this.deps.loadCatalog();
    const resolved = resolveSelector(step.model, models, catalog);
    const entry = catalog.entries.find((e) => e.id === resolved.model);
    const asked = step.effort ?? resolved.effort;
    const effort =
      asked === undefined ? undefined : entry === undefined ? asked : clampEffort(asked, entry.effort);
    await this.append(summary, 'agent.model_resolved', {
      step: step.name,
      selector: step.model,
      model: resolved.model,
      via: resolved.via,
      ...(effort !== undefined ? { effort } : {}),
      catalogAt: catalog.at,
    });

    const toolbox = new Map<string, RouteKind>();
    for (const uri of step.tools) {
      const k = this.deps.registry.get(uri);
      if (k === null) {
        throw new EngineError(
          'unknown_kind',
          `agent step ${step.name} lists ${uri}, which is not registered`,
          'List settled routes/tools in tools:; the settle lint should have named this.',
        );
      }
      if (k.type !== 'route') {
        throw new EngineError(
          'agent_tools_not_route',
          `agent step ${step.name} lists workflow ${uri} in tools:`,
          'List routes/tools only — an agent may never dispatch a workflow.',
        );
      }
      toolbox.set(uri, k);
    }

    const tools: ModelToolDef[] = [
      ...[...toolbox.values()].map((k) => ({
        uri: k.uri,
        description: k.description,
        inputSchema: zodJsonSchema(k.tool.input),
      })),
      {
        uri: READ_TOOL_URI,
        description: 'read a repo file you may see',
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      },
    ];

    const messages: ModelMsg[] = [{ role: 'user', content: String(substitute(step.prompt, bag)) }];
    let retriedInvalidOutput = false;

    for (let turn = 1; turn <= AGENT_TURN_CAP; turn++) {
      const modelTurn = await this.deps.hosts.model.complete({
        model: resolved.model,
        ...(effort !== undefined ? { effort } : {}),
        system: AGENT_SYSTEM,
        messages,
        tools,
        outputSchema: step.output.schema,
      });
      await this.append(summary, 'agent.model_call', {
        step: step.name,
        turn,
        model: resolved.model,
        kind: modelTurn.kind,
        ...(modelTurn.kind === 'tool_call' ? { uri: modelTurn.uri } : {}),
      });

      if (modelTurn.kind === 'tool_call') {
        const result = await this.runAgentToolCall(modelTurn.uri, modelTurn.input, {
          step,
          summary,
          toolbox,
          runScopes,
        });
        messages.push({
          role: 'assistant',
          content: JSON.stringify({ tool_call: { uri: modelTurn.uri, input: modelTurn.input } }),
        });
        messages.push({ role: 'user', content: result });
        continue;
      }

      const problems = validateAgainstSchema(step.output.schema, modelTurn.output);
      if (problems.length === 0) return modelTurn.output;
      if (retriedInvalidOutput) {
        throw new EngineError(
          'invalid_input',
          `agent step ${step.name} produced output not matching its schema twice: ${problems.join('; ')}`,
          'Tighten the prompt or loosen the output schema so the model can comply.',
        );
      }
      retriedInvalidOutput = true;
      messages.push({ role: 'assistant', content: JSON.stringify(modelTurn.output) });
      messages.push({
        role: 'user',
        content: `Your output did not match the required schema: ${problems.join('; ')}. Reply again with a valid output turn.`,
      });
    }

    throw new EngineError(
      'invalid_input',
      `agent step ${step.name} hit the ${AGENT_TURN_CAP}-turn cap without a valid output`,
      `The agent loop is capped at ${AGENT_TURN_CAP} model turns; simplify the step or its tools.`,
    );
  }

  /** One model tool call. A recoverable tool error is fed back to the model
   *  as the call result; calling a WORKFLOW kind fails the whole step —
   *  no agent reaches another agent, even by guessing URIs. */
  private async runAgentToolCall(
    uri: string,
    input: unknown,
    env: {
      step: Extract<WorkflowStep, { kind: 'agent' }>;
      summary: RunSummary;
      toolbox: ReadonlyMap<string, RouteKind>;
      runScopes: ScopeSet;
    },
  ): Promise<string> {
    if (uri === READ_TOOL_URI) {
      const path = (input as { path?: unknown } | null)?.path;
      const content =
        typeof path === 'string' ? await this.deps.readFile(env.runScopes, path) : null;
      return JSON.stringify({ uri, result: content });
    }
    const k = env.toolbox.get(uri);
    if (k === undefined) {
      const stray = this.deps.registry.get(uri);
      if (stray !== null && stray.type === 'workflow') {
        throw new EngineError(
          'agent_tools_not_route',
          `agent step ${env.step.name} called workflow ${uri}`,
          'Agents may call routes/tools only — never a workflow.',
        );
      }
      return JSON.stringify({
        uri,
        error: {
          code: 'unknown_kind',
          message: `${uri} is not in this step's toolbox`,
          hint: 'Call only the tools listed in this request.',
        },
      });
    }
    try {
      if (!meets(env.runScopes, k.scope)) throw scopeDenied(uri, k.scope);
      const parsed = k.tool.input.safeParse(input);
      if (!parsed.success) {
        throw new EngineError(
          'invalid_input',
          `input for ${uri} does not match its schema: ${parsed.error.message}`,
          'Match the tool input schema and call again.',
        );
      }
      const output = await this.runTool(k, parsed.data, env.summary, env.step.name);
      return JSON.stringify({ uri, result: output });
    } catch (e) {
      return JSON.stringify({ uri, error: errorShape(e) });
    }
  }

  async resume(
    askId: string,
    answer: unknown,
    principal: string,
    opts?: ResumeOptions,
  ): Promise<DispatchResult> {
    const store = this.deps.hosts.runs;
    const ask = await store.ask(askId);
    if (ask === null) {
      throw new EngineError(
        'run_not_found',
        `no parked ask ${askId}`,
        'Use the askId from the waiting dispatch result or the runs list.',
      );
    }
    const summary = await store.get(ask.runId);
    if (summary === null) {
      throw new EngineError(
        'run_not_found',
        `ask ${askId} belongs to run ${ask.runId}, which the store does not know`,
        'The run store lost the run; nothing can be resumed.',
      );
    }
    if (summary.status !== 'waiting') {
      // The first valid answer wins and a SECOND one reports
      // already_answered — even after the run finished. Only then do other
      // non-waiting states fall through to the generic refusal.
      if (summary.status === 'expired') {
        throw new EngineError(
          'ask_expired',
          `ask ${askId} expired before an answer arrived`,
          'The run failed closed; dispatch the kind again if the work is still wanted.',
        );
      }
      const pending = await store.asks({ runId: ask.runId, pending: true });
      if (!pending.some((a) => a.askId === askId)) {
        throw new EngineError(
          'already_answered',
          `ask ${askId} was already answered`,
          'The first valid answer wins; this one changes nothing.',
        );
      }
      throw new EngineError(
        'run_not_found',
        `run ${ask.runId} is ${summary.status}, not waiting — its ask cannot be answered`,
        'Only a waiting run can be resumed; dispatch the kind again if the work is still wanted.',
      );
    }

    // Expiry wins over everything — even a perfect answer arrives too late.
    if (this.nowMs() >= Date.parse(ask.expiresAt)) return this.expireAsk(ask, summary);

    // Being human is necessary, never sufficient. A surface declares what
    // it is the same way it declares who you are — an agent calling through
    // MCP wears a user's name and is refused, unless that user settled a
    // delegation naming this very step. A delegation never reaches a
    // system principal: that check runs first and knows nothing of them.
    const p = parsePrincipal(principal);
    if (ask.humanOnly && p.kind !== 'user') {
      throw new EngineError(
        'human_resume_only',
        `ask ${askId} accepts answers from humans only; ${principal} is not a user`,
        'Have a user: principal holding the answerScope answer it.',
      );
    }
    let delegation: Delegation | null = null;
    if (ask.humanOnly && opts?.via === 'machine' && p.kind === 'user') {
      delegation = this.deps.registry.delegationFor(p.id, summary.kind, ask.step, this.nowMs());
      if (delegation === null) {
        const workspace = summary.kind.slice(0, summary.kind.indexOf('://'));
        throw new EngineError(
          'human_resume_only',
          `ask ${askId} accepts answers from humans only; this call came through a machine surface wearing ${principal}, who has not delegated step ${ask.step} of ${summary.kind}`,
          `Have the user answer from a surface a person operates (CLI, chat), or settle ${workspace}/delegations/${p.id}.yaml naming this kind and step.`,
        );
      }
    }
    const scopes = await this.callerScopes(principal);
    if (!meets(scopes, ask.answerScope)) throw scopeDenied(`ask ${askId}`, ask.answerScope);

    const problems = validateAgainstSchema(ask.schema, answer);
    if (problems.length > 0) {
      throw new EngineError(
        'invalid_input',
        `the answer does not match the ask's schema: ${problems.join('; ')}`,
        'Match the schema captured at park time; the ask is still waiting.',
      );
    }

    // Checked before consume so a refusal never strands a consumed answer.
    if (this.deps.registry.get(summary.kind) === null) {
      throw new EngineError(
        'unknown_kind',
        `run ${ask.runId} belongs to ${summary.kind}, which is no longer settled`,
        'Re-settle the workflow, then answer; the ask is still waiting.',
      );
    }

    const consumed = await store.consume(askId, answer);
    if (consumed === 'already_answered') {
      throw new EngineError(
        'already_answered',
        `ask ${askId} was already answered`,
        'The first valid answer wins; this one changes nothing.',
      );
    }
    if (consumed === 'expired') return this.expireAsk(ask, summary);

    summary.status = 'running';
    await this.append(summary, 'ask.answered', {
      askId,
      step: ask.step,
      answer,
      principal,
      via: opts?.via ?? 'human',
      ...(delegation === null ? {} : { delegation: delegation.path }),
    });
    return this.continueRun(ask.runId);
  }

  private async expireAsk(ask: ParkedAsk, summary: RunSummary): Promise<DispatchResult> {
    await this.deps.hosts.runs.consume(ask.askId, { expired: true });
    await this.append(summary, 'ask.expired', { askId: ask.askId, step: ask.step });
    const error: ErrorShape = {
      code: 'ask_expired',
      message: `ask ${ask.askId} expired at ${ask.expiresAt}`,
      hint: 'No answer is ever invented; dispatch the workflow again if the work is still wanted.',
    };
    return this.failRun(summary, ask.step, error, 'expired');
  }

  /** THE durability law in code: the continuation is rebuilt from the run's
   *  events alone — inputs from run.started, outputs from step.output,
   *  answers from ask.answered — then the same DAG walk takes over. */
  private async continueRun(runId: string): Promise<DispatchResult> {
    const store = this.deps.hosts.runs;
    const summary = await store.get(runId);
    const events = await store.read(runId);
    const started = events.find((e) => e.type === 'run.started');
    if (summary === null || started === undefined) {
      throw new EngineError(
        'run_not_found',
        `run ${runId} has no run.started event to continue from`,
        'The run store lost the run; nothing can be resumed.',
      );
    }
    const kindUri = String(started.data['kind']);
    const kind = this.deps.registry.get(kindUri);
    if (kind === null || kind.type !== 'workflow') {
      throw new EngineError(
        'unknown_kind',
        `run ${runId} belongs to ${kindUri}, which is no longer a registered workflow`,
        'Re-settle the workflow, or start a fresh run.',
      );
    }

    const inputs =
      typeof started.data['input'] === 'object' && started.data['input'] !== null
        ? (started.data['input'] as Record<string, unknown>)
        : {};
    const bag: TemplateBag = { inputs, steps: {} };
    const completed = new Set<string>();
    for (const e of events) {
      const stepName = e.data['step'];
      if (typeof stepName !== 'string') continue;
      if (e.type === 'step.output') {
        bag.steps[stepName] = { output: e.data['output'] };
        completed.add(stepName);
      } else if (e.type === 'ask.answered') {
        bag.steps[stepName] = { answer: e.data['answer'] };
        completed.add(stepName);
      }
    }
    const runScopes: ScopeSet = new Set(
      Array.isArray(started.data['scopes']) ? (started.data['scopes'] as string[]) : [],
    );

    summary.status = 'running';
    return this.executeWorkflow(kind, summary, bag, completed, runScopes);
  }

  async cancel(runId: string, principal: string): Promise<void> {
    const summary = await this.deps.hosts.runs.get(runId);
    if (summary === null) {
      throw new EngineError(
        'run_not_found',
        `no run ${runId}`,
        'Check the run id against the runs list.',
      );
    }
    if (summary.status !== 'running' && summary.status !== 'waiting') return; // terminal — cancel is idempotent

    if (summary.principal !== principal) {
      const p = parsePrincipal(principal);
      const kind = this.deps.registry.get(summary.kind);
      const scopes = await this.callerScopes(principal);
      // An un-settled kind has no scopes to hold, so only the run's own
      // principal is left.
      if (p.kind !== 'user' || kind === null || !meets(scopes, kind.scope)) {
        throw new EngineError(
          'scope_denied',
          `${principal} may not cancel run ${runId}`,
          "Only the run's own principal, or a user holding the kind's scopes, may cancel it.",
        );
      }
    }

    summary.status = 'cancelled';
    summary.finishedAt = this.iso();
    await this.append(summary, 'run.finished', {
      status: 'cancelled',
      by: principal,
      error: {
        code: 'run_cancelled',
        message: `run ${runId} was cancelled by ${principal}`,
        hint: 'Dispatch the kind again if the work is still wanted.',
      },
    });
  }

  /** Expires every due parked ask; each expired run fails closed. */
  async expireSweep(): Promise<number> {
    const store = this.deps.hosts.runs;
    const pending = await store.asks({ pending: true });
    let count = 0;
    for (const ask of pending) {
      if (this.nowMs() < Date.parse(ask.expiresAt)) continue;
      const summary = await store.get(ask.runId);
      if (summary === null || summary.status !== 'waiting') continue;
      await this.expireAsk(ask, summary);
      count++;
    }
    return count;
  }

  /** The inbox: every live ask the caller holds the answerScope for,
   *  soonest-expiring first. Not filtered on humanOnly — the inbox is for
   *  humans; resume is where a machine surface gets refused — but each
   *  entry says whether the caller has delegated it, so an agent reading
   *  the inbox knows which ones it may answer. Cancel leaves the store's
   *  ask row pending (RunStore has no withdraw), so the run's status is
   *  what says whether an ask can still be answered. */
  async asks(principal: string): Promise<InboxAsk[]> {
    const p = parsePrincipal(principal);
    const scopes = await this.callerScopes(principal);
    const pending = await this.deps.hosts.runs.asks({ pending: true });
    const live: InboxAsk[] = [];
    for (const ask of pending) {
      if (!meets(scopes, ask.answerScope) || this.nowMs() >= Date.parse(ask.expiresAt)) continue;
      const run = await this.deps.hosts.runs.get(ask.runId);
      if (run?.status !== 'waiting') continue;
      const delegated =
        ask.humanOnly &&
        p.kind === 'user' &&
        this.deps.registry.delegationFor(p.id, run.kind, ask.step, this.nowMs()) !== null;
      live.push({ ...ask, delegated });
    }
    return live.sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt));
  }

  /** Visible = callable, always: the same meets() check as dispatch. */
  async list(principal: string): Promise<{ uri: string; description: string; scope: string[] }[]> {
    const scopes = await this.callerScopes(principal);
    return this.deps.registry
      .all()
      .filter((k) => meets(scopes, k.scope))
      .map((k) => ({ uri: k.uri, description: k.description, scope: [...k.scope] }));
  }
}
