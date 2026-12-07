/**
 * Workflow YAML files. `parseWorkflowFile` validates the whole
 * shape and returns steps in a valid topological order; `lintWorkflowFile`
 * adds the settle-time authority rules. Every problem is
 * collected — no rule short-circuits.
 */

import { Cron } from 'croner';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import type { LintError } from '../errors.js';
import type { ScopeSet } from '../scopes.js';
import { EFFORT_LEVELS, type EffortLevel } from '../providers.js';
import type { Catalog } from '../models/catalog.js';
import {
  parseModelSelector,
  resolveClass,
  type ModelSelector,
  type ModelsBlock,
} from '../models/classes.js';
import { unenforcedKeywords } from '../json-schema.js';
import { findRefs, refIsValid } from './template.js';

export type WorkflowStep =
  | { name: string; kind: 'route'; route: string; with: Record<string, unknown>; depends: string[] }
  | {
      name: string;
      kind: 'agent';
      model: ModelSelector;
      /** Authors may ask up to xhigh; `max` arrives only through a class's require. */
      effort?: Exclude<EffortLevel, 'max'>;
      prompt: string;
      tools: string[];
      /** What the step may spend before it must answer; unset means the
       *  engine's default turns and no token ceiling. */
      budget?: { turns?: number; tokens?: number };
      output: { type: 'json_schema'; schema: object };
      depends: string[];
    }
  | {
      name: string;
      kind: 'ask';
      humanOnly: boolean;
      answerScope?: string[];
      expiresAfterMs?: number;
      schema: object;
      depends: string[];
    };

export interface WorkflowFile {
  name: string;
  description: string;
  scope: string[];
  cron?: string;
  inputs: Record<string, { type: string }>;
  /** In a valid topological order (stable: file order among independents). */
  steps: WorkflowStep[];
}

export interface WorkflowLintCtx {
  settlerScopes: ScopeSet;
  /** URIs known to be WORKFLOW kinds (existing + staged) — for agent_tools_not_route. */
  workflowUris: ReadonlySet<string>;
  /** The owning workspace's post-state model policy, if it declares one. */
  models: ModelsBlock | undefined;
  /** The catalog on the host, for model_unknown and model_unresolvable. */
  catalog: Catalog;
}

const EXPIRES_AFTER = /^\d+(ms|s|m|h)$/;
const EXPIRES_UNIT_MS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };

const jsonObject = z.record(z.string(), z.unknown());

const topSchema = z.strictObject({
  name: z.string(),
  description: z.string(),
  scope: z.array(z.string()).optional(),
  trigger: z.strictObject({ cron: z.string() }).optional(),
  inputs: z.record(z.string(), z.strictObject({ type: z.string() })).optional(),
  steps: z.record(z.string(), z.unknown()),
});

const routeStepSchema = z.strictObject({
  route: z.string(),
  with: jsonObject.optional(),
  depends: z.array(z.string()).optional(),
});

const agentStepSchema = z.strictObject({
  agent: z.strictObject({
    model: z.unknown(),
    effort: z.enum(EFFORT_LEVELS.filter((l) => l !== 'max') as [string, ...string[]]).optional(),
    prompt: z.string(),
    tools: z.array(z.string()).optional(),
    budget: z
      .strictObject({ turns: z.int().min(1).optional(), tokens: z.int().min(1).optional() })
      .optional(),
    output: z.strictObject({ type: z.literal('json_schema'), schema: jsonObject }),
  }),
  depends: z.array(z.string()).optional(),
});

const askStepSchema = z.strictObject({
  ask: z.strictObject({
    humanOnly: z.boolean().optional(),
    answerScope: z.array(z.string()).optional(),
    expiresAfter: z.string().regex(EXPIRES_AFTER, 'expiresAfter must match <number>(ms|s|m|h)').optional(),
    schema: jsonObject,
  }),
  depends: z.array(z.string()).optional(),
});

function invalid(path: string, message: string, hint: string): LintError {
  return { code: 'workflow_invalid', path, message, hint };
}

function zodErrors(rel: string, at: string, error: z.ZodError): LintError[] {
  return error.issues.map((issue) => {
    const where = [at, ...issue.path.map(String)].filter((s) => s !== '').join('.');
    return invalid(rel, `${where !== '' ? `${where}: ` : ''}${issue.message}`,
      'Match the workflow file shape: name, description, scope, optional trigger/inputs, steps.');
  });
}

/** A schema is a promise the engine keeps; a keyword it would not check is refused. */
function schemaErrors(rel: string, where: string, schema: object): LintError[] {
  const unenforced = unenforcedKeywords(schema);
  if (unenforced.length === 0) return [];
  return [invalid(rel, `${where} uses what the engine does not enforce: ${unenforced.join(', ')}`,
    'Keep to type, properties, required, additionalProperties (true/false), enum, const and items; say the rest in the prompt.')];
}

function expiresAfterToMs(text: string): number {
  const match = /^(\d+)(ms|s|m|h)$/.exec(text)!;
  return Number(match[1]) * EXPIRES_UNIT_MS[match[2]!]!;
}

/** Stable Kahn: repeatedly take the FIRST step (in file order) whose deps
 *  are all placed. Returns null on a cycle. */
function toposort(steps: WorkflowStep[]): WorkflowStep[] | null {
  const placed = new Set<string>();
  const out: WorkflowStep[] = [];
  const remaining = [...steps];
  while (remaining.length > 0) {
    const i = remaining.findIndex((s) => s.depends.every((d) => placed.has(d)));
    if (i === -1) return null;
    const step = remaining.splice(i, 1)[0]!;
    placed.add(step.name);
    out.push(step);
  }
  return out;
}

function parseStep(
  rel: string,
  name: string,
  raw: unknown,
  errors: LintError[],
): WorkflowStep | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    errors.push(invalid(rel, `step ${name} must be a mapping`,
      'Write the step as route:/agent:/ask: with its fields.'));
    return null;
  }
  const kinds = (['route', 'agent', 'ask'] as const).filter((k) => k in raw);
  if (kinds.length !== 1) {
    errors.push(invalid(
      rel,
      `step ${name} must have exactly one of route/agent/ask; found ${kinds.length === 0 ? 'none' : kinds.join(' + ')}`,
      'Give each step exactly one step type key: route, agent, or ask.',
    ));
    return null;
  }
  const kind = kinds[0]!;

  if (kind === 'route') {
    const parsed = routeStepSchema.safeParse(raw);
    if (!parsed.success) {
      errors.push(...zodErrors(rel, `steps.${name}`, parsed.error));
      return null;
    }
    return {
      name,
      kind: 'route',
      route: parsed.data.route,
      with: parsed.data.with ?? {},
      depends: parsed.data.depends ?? [],
    };
  }

  if (kind === 'agent') {
    const parsed = agentStepSchema.safeParse(raw);
    if (!parsed.success) {
      errors.push(...zodErrors(rel, `steps.${name}`, parsed.error));
      return null;
    }
    if (parsed.data.agent.model === undefined) {
      errors.push(invalid(rel, `step ${name}: agent.model is required`,
        'Name a class, model: { class: <name> }, or pin with a reason, model: { pinned: <provider:id>, reason: <why> }.'));
      return null;
    }
    const { selector, problem } = parseModelSelector(parsed.data.agent.model);
    if (selector === null) {
      errors.push({
        code: typeof parsed.data.agent.model === 'string' ? 'model_literal' : 'workflow_invalid',
        path: rel,
        message: `step ${name}: ${problem}`,
        hint: 'A class resolves against the workspace contract; a pin names an approved model and says why.',
      });
      return null;
    }
    const outputProblems = schemaErrors(rel, `step ${name}: agent.output.schema`, parsed.data.agent.output.schema);
    if (outputProblems.length > 0) {
      errors.push(...outputProblems);
      return null;
    }
    const step: WorkflowStep = {
      name,
      kind: 'agent',
      model: selector,
      prompt: parsed.data.agent.prompt,
      tools: parsed.data.agent.tools ?? [],
      output: { type: 'json_schema', schema: parsed.data.agent.output.schema },
      depends: parsed.data.depends ?? [],
    };
    if (parsed.data.agent.effort !== undefined) {
      step.effort = parsed.data.agent.effort as Exclude<EffortLevel, 'max'>;
    }
    const budget = parsed.data.agent.budget;
    if (budget !== undefined) {
      step.budget = {
        ...(budget.turns !== undefined ? { turns: budget.turns } : {}),
        ...(budget.tokens !== undefined ? { tokens: budget.tokens } : {}),
      };
    }
    return step;
  }

  const parsed = askStepSchema.safeParse(raw);
  if (!parsed.success) {
    errors.push(...zodErrors(rel, `steps.${name}`, parsed.error));
    return null;
  }
  const answerProblems = schemaErrors(rel, `step ${name}: ask.schema`, parsed.data.ask.schema);
  if (answerProblems.length > 0) {
    errors.push(...answerProblems);
    return null;
  }
  const step: WorkflowStep = {
    name,
    kind: 'ask',
    humanOnly: parsed.data.ask.humanOnly ?? false,
    schema: parsed.data.ask.schema,
    depends: parsed.data.depends ?? [],
  };
  if (parsed.data.ask.answerScope !== undefined) step.answerScope = parsed.data.ask.answerScope;
  if (parsed.data.ask.expiresAfter !== undefined) {
    step.expiresAfterMs = expiresAfterToMs(parsed.data.ask.expiresAfter);
  }
  return step;
}

/**
 * Parses and validates one workflow file. `rel` is the repo-relative path;
 * the workflow name must equal the filename stem. Returns a workflow iff
 * no error was produced; steps come back topologically sorted.
 */
export function parseWorkflowFile(
  rel: string,
  content: string,
): { workflow: WorkflowFile | null; errors: LintError[] } {
  const errors: LintError[] = [];
  const stem = (rel.split('/').pop() ?? rel).replace(/\.ya?ml$/, '');

  let doc: unknown;
  try {
    // yaml rejects duplicate map keys by default — duplicate step names land here.
    doc = parseYaml(content);
  } catch (e) {
    errors.push(invalid(rel, `YAML parse failed: ${e instanceof Error ? e.message : String(e)}`,
      'Fix the YAML syntax; each step name must be unique.'));
    return { workflow: null, errors };
  }

  const top = topSchema.safeParse(doc);
  if (!top.success) {
    errors.push(...zodErrors(rel, '', top.error));
    return { workflow: null, errors };
  }

  if (top.data.name !== stem) {
    errors.push({
      code: 'workflow_name_mismatch',
      path: rel,
      message: `name ${JSON.stringify(top.data.name)} must equal the filename stem ${JSON.stringify(stem)}`,
      hint: 'Rename the file or change name: to match it.',
    });
  }

  if (top.data.scope === undefined) {
    errors.push({
      code: 'workflow_scope_missing',
      path: rel,
      message: `${rel} lacks the required scope: list`,
      hint: 'Declare who may run it — scope: [] means "anyone", said explicitly.',
    });
  }

  if (top.data.trigger !== undefined) {
    try {
      new Cron(top.data.trigger.cron);
    } catch {
      errors.push(invalid(rel, `trigger.cron ${JSON.stringify(top.data.trigger.cron)} is not a valid cron pattern`,
        'Use a standard cron expression, e.g. "0 9 * * 1".'));
    }
  }

  const inputs = top.data.inputs ?? {};
  const steps: WorkflowStep[] = [];
  for (const [name, raw] of Object.entries(top.data.steps)) {
    const step = parseStep(rel, name, raw, errors);
    if (step !== null) steps.push(step);
  }

  const names = new Set(steps.map((s) => s.name));
  for (const step of steps) {
    for (const dep of step.depends) {
      if (!names.has(dep)) {
        errors.push(invalid(rel, `step ${step.name} depends on unknown step ${JSON.stringify(dep)}`,
          'Point depends: at a step declared in this workflow.'));
      }
    }
  }
  const dependsResolvable = steps.every((s) => s.depends.every((d) => names.has(d)));

  let sorted = steps;
  if (dependsResolvable) {
    const order = toposort(steps);
    if (order === null) {
      errors.push(invalid(rel, 'the depends: graph has a cycle',
        'Break the cycle; steps must form a DAG.'));
    } else {
      sorted = order;
    }
  }

  // Template refs in route `with` and agent `prompt` must resolve against
  // the declared inputs and steps.
  const inputNames = new Set(Object.keys(inputs));
  const stepKinds = new Map(steps.map((s) => [s.name, s.kind]));
  const checkRefs = (stepName: string, text: string): void => {
    for (const ref of findRefs(text)) {
      if (!refIsValid(ref, inputNames, stepKinds)) {
        errors.push({
          code: 'workflow_template_unresolved',
          path: rel,
          message: `step ${stepName} references \${{ ${ref} }}, which points at nothing`,
          hint: 'Reference inputs.<name>, steps.<step>.output.* (route/agent), or steps.<step>.answer.* (ask).',
        });
      }
    }
  };
  const walkStrings = (stepName: string, value: unknown): void => {
    if (typeof value === 'string') checkRefs(stepName, value);
    else if (Array.isArray(value)) for (const item of value) walkStrings(stepName, item);
    else if (typeof value === 'object' && value !== null) {
      for (const item of Object.values(value)) walkStrings(stepName, item);
    }
  };
  for (const step of steps) {
    if (step.kind === 'route') walkStrings(step.name, step.with);
    else if (step.kind === 'agent') checkRefs(step.name, step.prompt);
  }

  if (errors.length > 0) return { workflow: null, errors };

  const workflow: WorkflowFile = {
    name: top.data.name,
    description: top.data.description,
    scope: top.data.scope!,
    inputs,
    steps: sorted,
  };
  if (top.data.trigger !== undefined) workflow.cron = top.data.trigger.cron;
  return { workflow, errors };
}

/** Settle-time authority rules: the settler must HOLD every declared
 *  scope, cron or not; agent tools are routes/tools, never workflows; and
 *  an agent step's model is a class its workspace declares and can resolve
 *  today, or a pin to a model the workspace approved and the catalog knows. */
export function lintWorkflowFile(rel: string, wf: WorkflowFile, ctx: WorkflowLintCtx): LintError[] {
  const errors: LintError[] = [];

  for (const step of wf.steps) {
    if (step.kind !== 'agent') continue;
    const selector = step.model;
    if ('pinned' in selector) {
      if (!(ctx.models?.approved ?? []).includes(selector.pinned)) {
        errors.push({
          code: 'model_exceeds_workspace',
          path: rel,
          message: `agent step ${step.name} pins ${selector.pinned}, which the workspace never approved (approved: ${(ctx.models?.approved ?? []).join(', ') || 'none'})`,
          hint: 'Pin an id from models.approved in WORKSPACE.md, or have an admin approve this one.',
        });
      } else if (!ctx.catalog.entries.some((e) => e.id === selector.pinned)) {
        errors.push({
          code: 'model_unknown',
          path: rel,
          message: `agent step ${step.name} pins ${selector.pinned}, which the catalog (${ctx.catalog.at}) does not list`,
          hint: 'Run `ace models refresh` so the catalog learns it, or pin a listed model.',
        });
      }
      continue;
    }
    const cls = ctx.models?.classes[selector.class];
    if (cls === undefined) {
      errors.push({
        code: 'model_class_unknown',
        path: rel,
        message: `agent step ${step.name} names model class ${JSON.stringify(selector.class)}, which the workspace does not declare (declared: ${Object.keys(ctx.models?.classes ?? {}).join(', ') || 'none'})`,
        hint: 'Declare the class under models.classes in WORKSPACE.md, or name a declared one.',
      });
      continue;
    }
    try {
      resolveClass(ctx.models!, selector.class, ctx.catalog);
    } catch (e) {
      errors.push({
        code: 'model_unresolvable',
        path: rel,
        message: `agent step ${step.name}: ${e instanceof Error ? e.message : String(e)}`,
        hint: 'Approve a model the class accepts, loosen its require, or refresh the catalog.',
      });
    }
  }

  const missing = wf.scope.filter((s) => !ctx.settlerScopes.has(s));
  if (missing.length > 0) {
    errors.push({
      code: 'workflow_scope_not_held',
      path: rel,
      message: `${rel} declares scopes the settler does not hold: ${missing.join(', ')}`,
      hint: 'Narrow the scope: list or get those scopes granted.',
    });
  }

  for (const step of wf.steps) {
    if (step.kind !== 'agent') continue;
    for (const uri of step.tools) {
      if (ctx.workflowUris.has(uri)) {
        errors.push({
          code: 'agent_tools_not_route',
          path: rel,
          message: `agent step ${step.name} lists workflow ${uri} in tools:`,
          hint: 'List routes/tools only — an agent may never dispatch a workflow.',
        });
      }
    }
  }

  return errors;
}
