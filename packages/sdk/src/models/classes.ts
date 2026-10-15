/**
 * Model classes: the policy half of model choice, written in the
 * workspace contract and resolved against the catalog.
 *
 *   models:
 *     approved:                      # the org's capability order, best first
 *       - anthropic:claude-opus-5-5
 *       - anthropic:claude-sonnet-5-5
 *     classes:
 *       reasoning: { prefer: [capability], binding: approved }
 *       execution: { require: { tools: true }, prefer: [capability], binding: follow-line }
 *       utility:   { prefer: [cost], binding: follow-line }
 *
 * A class resolves to ONE catalog entry, deterministically, from the text
 * and the catalog alone — never from which keys the host happens to hold:
 *   1. candidates are the APPROVED entries that are active and satisfy
 *      `require` — approval is the universe, whatever the binding;
 *   2. candidates sort by the `prefer` keys in order — capability is the
 *      position in `approved:`, cost ascending, newest by release date,
 *      context descending — then by id; the first is the winner;
 *   3. binding `approved` returns the winner as is; binding `follow-line`
 *      returns the newest active entry of the winner's line that still
 *      satisfies `require`, approved or not — you approve a model, and
 *      its line follows (an entry without a line stays itself).
 * No candidate is `model_unresolvable`; nothing is ever invented.
 *
 * A step pins past the classes only with a reason, and only to an approved
 * id: a workflow cannot name a model its workspace never granted, the same
 * way a tool cannot claim a scope its workspace never declared.
 */

import { EngineError } from '../errors.js';
import { EFFORT_LEVELS, PROVIDERS, type EffortLevel, type Provider } from '../providers.js';
import type { Catalog, CatalogEntry } from './catalog.js';

export interface ModelRequire {
  tools?: boolean;
  effort?: EffortLevel;
  /** Context floor, tokens. */
  context?: number;
  line?: string;
  provider?: Provider;
}
export const PREFER_KEYS = ['capability', 'cost', 'newest', 'context'] as const;
export type PreferKey = (typeof PREFER_KEYS)[number];
export interface ModelClass {
  require: ModelRequire;
  prefer: PreferKey[];
  binding: 'approved' | 'follow-line';
}
export interface ModelsBlock {
  approved: string[];
  classes: Record<string, ModelClass>;
}

export type ModelSelector = { class: string } | { pinned: string; reason: string };

export interface ResolvedModel {
  model: string;
  via: 'class' | 'pinned';
  /** The class's required effort, when it names one. */
  effort?: EffortLevel;
}

const CONTEXT_FLOOR = /^>=\s*(\d+(?:\.\d+)?)\s*([km]?)$/i;

/** `>=200k`, `>=1m`, `>=128000` → tokens; null when the text is not a floor. */
export function parseContextFloor(text: string): number | null {
  const m = CONTEXT_FLOOR.exec(text);
  if (m === null) return null;
  const unit = (m[2] ?? '').toLowerCase();
  return Math.round(Number(m[1]) * (unit === 'm' ? 1_000_000 : unit === 'k' ? 1_000 : 1));
}

/** Validates a `models:` frontmatter value. Returns the block iff no
 *  problem was found; every problem is a one-line message. */
export function parseModelsBlock(raw: unknown): { block: ModelsBlock | null; problems: string[] } {
  const problems: string[] = [];
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { block: null, problems: ['models must be a mapping with approved: and classes:'] };
  }
  const top = raw as Record<string, unknown>;

  const approvedRaw = top['approved'];
  const approved: string[] = [];
  if (!Array.isArray(approvedRaw) || !approvedRaw.every((x) => typeof x === 'string')) {
    problems.push('models.approved must be a list of <provider>:<model id> strings, best first');
  } else {
    for (const id of approvedRaw) {
      if (!PROVIDERS.some((p) => id.startsWith(`${p}:`) && id.length > p.length + 1)) {
        problems.push(`models.approved entry ${JSON.stringify(id)} is not <provider>:<model id> with provider anthropic or openrouter`);
      }
      // The list is an order; a repeat would make a model's rank ambiguous.
      if (approved.includes(id)) problems.push(`models.approved lists ${id} twice`);
      approved.push(id);
    }
  }

  const classesRaw = top['classes'];
  const classes: Record<string, ModelClass> = {};
  if (typeof classesRaw !== 'object' || classesRaw === null || Array.isArray(classesRaw)) {
    problems.push('models.classes must be a mapping of class name to { require?, prefer, binding }');
  } else {
    for (const [name, value] of Object.entries(classesRaw)) {
      const cls = parseClass(name, value, problems);
      if (cls !== null) classes[name] = cls;
    }
  }

  return problems.length > 0 ? { block: null, problems } : { block: { approved, classes }, problems };
}

function parseClass(name: string, raw: unknown, problems: string[]): ModelClass | null {
  const at = `models.classes.${name}`;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    problems.push(`${at} must be a mapping with prefer: and binding:`);
    return null;
  }
  const c = raw as Record<string, unknown>;
  let ok = true;

  const require: ModelRequire = {};
  if (c['require'] !== undefined) {
    if (typeof c['require'] !== 'object' || c['require'] === null || Array.isArray(c['require'])) {
      problems.push(`${at}.require must be a mapping`);
      ok = false;
    } else {
      const r = c['require'] as Record<string, unknown>;
      for (const key of Object.keys(r)) {
        if (!['tools', 'effort', 'context', 'line', 'provider'].includes(key)) {
          problems.push(`${at}.require.${key} is not a requirement (tools, effort, context, line, provider)`);
          ok = false;
        }
      }
      if (r['tools'] !== undefined) {
        if (typeof r['tools'] !== 'boolean') {
          problems.push(`${at}.require.tools must be true or false`);
          ok = false;
        } else require.tools = r['tools'];
      }
      if (r['effort'] !== undefined) {
        if (!(EFFORT_LEVELS as readonly unknown[]).includes(r['effort'])) {
          problems.push(`${at}.require.effort must be one of ${EFFORT_LEVELS.join(', ')}`);
          ok = false;
        } else require.effort = r['effort'] as EffortLevel;
      }
      if (r['context'] !== undefined) {
        const floor = typeof r['context'] === 'string' ? parseContextFloor(r['context']) : null;
        if (floor === null) {
          problems.push(`${at}.require.context must be a floor like ">=200k" or ">=1m"`);
          ok = false;
        } else require.context = floor;
      }
      if (r['line'] !== undefined) {
        if (typeof r['line'] !== 'string') {
          problems.push(`${at}.require.line must be a string`);
          ok = false;
        } else require.line = r['line'];
      }
      if (r['provider'] !== undefined) {
        if (!(PROVIDERS as readonly unknown[]).includes(r['provider'])) {
          problems.push(`${at}.require.provider must be anthropic or openrouter`);
          ok = false;
        } else require.provider = r['provider'] as Provider;
      }
    }
  }

  const prefer = c['prefer'];
  if (
    !Array.isArray(prefer) ||
    prefer.length === 0 ||
    !prefer.every((k) => (PREFER_KEYS as readonly unknown[]).includes(k))
  ) {
    problems.push(`${at}.prefer must be a non-empty list drawn from ${PREFER_KEYS.join(', ')}`);
    ok = false;
  }

  const binding = c['binding'];
  if (binding !== 'approved' && binding !== 'follow-line') {
    problems.push(`${at}.binding must be approved or follow-line`);
    ok = false;
  }

  for (const key of Object.keys(c)) {
    if (!['require', 'prefer', 'binding'].includes(key)) {
      problems.push(`${at}.${key} is not a class field (require, prefer, binding)`);
      ok = false;
    }
  }

  if (!ok) return null;
  return { require, prefer: prefer as PreferKey[], binding: binding as ModelClass['binding'] };
}

/** `{ class }` or `{ pinned, reason }`; a bare string or anything else is a
 *  problem naming what to write instead. */
export function parseModelSelector(raw: unknown): { selector: ModelSelector | null; problem: string | null } {
  const hint = 'write model: { class: <name> } or model: { pinned: <provider:id>, reason: <why this exact model> }';
  if (typeof raw === 'string') {
    return { selector: null, problem: `model: ${JSON.stringify(raw)} is a bare literal; ${hint}` };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { selector: null, problem: `model: must be a mapping; ${hint}` };
  }
  const o = raw as Record<string, unknown>;
  const keys = Object.keys(o).sort().join(',');
  if (keys === 'class' && typeof o['class'] === 'string' && o['class'] !== '') {
    return { selector: { class: o['class'] }, problem: null };
  }
  if (
    keys === 'pinned,reason' &&
    typeof o['pinned'] === 'string' &&
    typeof o['reason'] === 'string' &&
    o['reason'].trim() !== ''
  ) {
    return { selector: { pinned: o['pinned'], reason: o['reason'] }, problem: null };
  }
  return { selector: null, problem: `model: has keys {${keys}}; ${hint}` };
}

function satisfies(entry: CatalogEntry, req: ModelRequire): boolean {
  if (entry.lifecycle !== 'active') return false;
  if (req.tools !== undefined && entry.tools !== req.tools) return false;
  if (req.effort !== undefined && !entry.effort.includes(req.effort)) return false;
  if (req.context !== undefined && entry.context < req.context) return false;
  if (req.line !== undefined && entry.line !== req.line) return false;
  if (req.provider !== undefined && entry.provider !== req.provider) return false;
  return true;
}

function compareBy(key: PreferKey, rank: ReadonlyMap<string, number>) {
  return (a: CatalogEntry, b: CatalogEntry): number => {
    switch (key) {
      case 'capability': {
        const ra = rank.get(a.id) ?? Number.POSITIVE_INFINITY;
        const rb = rank.get(b.id) ?? Number.POSITIVE_INFINITY;
        return ra === rb ? 0 : ra < rb ? -1 : 1;
      }
      case 'cost': {
        const ca = a.cost ?? Number.POSITIVE_INFINITY;
        const cb = b.cost ?? Number.POSITIVE_INFINITY;
        return ca === cb ? 0 : ca < cb ? -1 : 1;
      }
      case 'newest':
        return a.released === b.released ? 0 : a.released > b.released ? -1 : 1;
      case 'context':
        return b.context - a.context;
    }
  };
}

/** Resolves one class name against the block and the catalog. */
export function resolveClass(
  block: ModelsBlock,
  className: string,
  catalog: Catalog,
): CatalogEntry {
  const cls = block.classes[className];
  if (cls === undefined) {
    throw new EngineError(
      'model_class_unknown',
      `model class ${JSON.stringify(className)} is not declared in this workspace`,
      `Declare it under models.classes in WORKSPACE.md, or use one of: ${Object.keys(block.classes).join(', ') || '(none)'}.`,
    );
  }
  const approvedSet = new Set(block.approved);
  const eligible = catalog.entries.filter((e) => satisfies(e, cls.require));
  const candidates = eligible.filter((e) => approvedSet.has(e.id));
  if (candidates.length === 0) {
    throw new EngineError(
      'model_unresolvable',
      `model class ${JSON.stringify(className)} matches no approved, active catalog entry (require ${JSON.stringify(cls.require)})`,
      'Loosen the class, approve a matching model, or run `ace models refresh` if the catalog is stale.',
    );
  }
  const rank = new Map(block.approved.map((id, i) => [id, i]));
  const comparators = cls.prefer.map((k) => compareBy(k, rank));
  const ranked = [...candidates].sort((a, b) => {
    for (const cmp of comparators) {
      const c = cmp(a, b);
      if (c !== 0) return c;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  let winner = ranked[0]!;
  if (cls.binding === 'follow-line' && winner.line !== null) {
    for (const e of eligible) {
      if (e.line !== winner.line || e.provider !== winner.provider) continue;
      if (e.released > winner.released || (e.released === winner.released && e.id > winner.id)) {
        winner = e;
      }
    }
  }
  return winner;
}

/** A step's selector to one model id. A pinned id resolves to itself;
 *  the settle lint has already held it to the workspace's approved list. */
export function resolveSelector(
  selector: ModelSelector,
  block: ModelsBlock | undefined,
  catalog: Catalog,
): ResolvedModel {
  if ('pinned' in selector) return { model: selector.pinned, via: 'pinned' };
  if (block === undefined) {
    throw new EngineError(
      'model_class_unknown',
      `model class ${JSON.stringify(selector.class)} named, but the workspace declares no models: block`,
      'Add models: { approved: [...], classes: { ... } } to the workspace contract.',
    );
  }
  const entry = resolveClass(block, selector.class, catalog);
  const required = block.classes[selector.class]!.require.effort;
  return required === undefined
    ? { model: entry.id, via: 'class' }
    : { model: entry.id, via: 'class', effort: required };
}

/** The level the model accepts closest to the one asked for: the level
 *  itself, else the highest accepted level below it, else the lowest
 *  accepted, else none (the request carries no effort). */
export function clampEffort(level: EffortLevel, accepted: readonly EffortLevel[]): EffortLevel | undefined {
  if (accepted.includes(level)) return level;
  const order = EFFORT_LEVELS.indexOf(level);
  for (let i = order - 1; i >= 0; i--) {
    if (accepted.includes(EFFORT_LEVELS[i]!)) return EFFORT_LEVELS[i];
  }
  return EFFORT_LEVELS.find((l) => accepted.includes(l));
}

export interface ResolutionChange {
  workspace: string;
  class: string;
  /** null = unresolvable against that catalog. */
  before: string | null;
  after: string | null;
}

function resolveOrNull(block: ModelsBlock, name: string, catalog: Catalog): string | null {
  try {
    return resolveClass(block, name, catalog).id;
  } catch {
    return null;
  }
}

/** Every class whose resolution differs between two catalogs — what a
 *  refresh reports, so a catalog update never silently changes what runs. */
export function diffResolutions(
  workspaces: readonly { name: string; models: ModelsBlock | undefined }[],
  before: Catalog,
  after: Catalog,
): ResolutionChange[] {
  const changes: ResolutionChange[] = [];
  for (const ws of workspaces) {
    if (ws.models === undefined) continue;
    for (const name of Object.keys(ws.models.classes)) {
      const was = resolveOrNull(ws.models, name, before);
      const now = resolveOrNull(ws.models, name, after);
      if (was !== now) changes.push({ workspace: ws.name, class: name, before: was, after: now });
    }
  }
  return changes;
}
