/**
 * The model catalog: facts about models, never policy. Which provider
 * serves an id, its line, when it appeared, whether it still runs, how much
 * context it takes, whether it calls tools, which effort levels it accepts,
 * and what a million output tokens cost. Policy — which of these an
 * organization may use and in what order — is text in WORKSPACE.md
 * (see classes.ts).
 *
 * The catalog is host state at `<repo>/.state/models/catalog.json`. It is
 * never fetched on its own: a missing file means the snapshot shipped with
 * the SDK (catalog-seed.ts), and only an explicit refresh (`ace models
 * refresh`, Engine.refreshCatalog) replaces it. Resolution is therefore a
 * pure function of the committed text and the catalog on disk, and a
 * refresh can say exactly which resolutions it changed.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { EngineError } from '../errors.js';
import { EFFORT_LEVELS, PROVIDERS, type EffortLevel, type Provider } from '../providers.js';
import { SEED_AT, SEED_ENTRIES } from './catalog-seed.js';

export interface CatalogEntry {
  /** `<provider>:<id>`; the id after the colon is what the provider's API takes. */
  id: string;
  provider: Provider;
  /** Anthropic declares lines (opus, sonnet, ...); OpenRouter vendors do not. */
  line: string | null;
  /** ISO date the provider lists for the model. */
  released: string;
  lifecycle: 'active' | 'deprecated' | 'retired';
  /** Input context window, tokens. */
  context: number;
  /** Whether the model accepts tool definitions. */
  tools: boolean;
  /** Whether the model enforces a JSON schema on its output natively.
   *  Absent in a catalog written before the field existed: treated as no. */
  structured?: boolean;
  /** Effort levels the model accepts; empty when it takes none. */
  effort: EffortLevel[];
  /** USD per million output tokens; null when no list carries a price. */
  cost: number | null;
}

export interface Catalog {
  /** ISO date of the snapshot (seed) or the refresh. */
  at: string;
  origin: 'seed' | 'providers';
  entries: CatalogEntry[];
}

export function seedCatalog(): Catalog {
  return { at: SEED_AT, origin: 'seed', entries: SEED_ENTRIES.map((e) => ({ ...e })) };
}

export async function loadCatalog(path: string): Promise<Catalog> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return seedCatalog();
  }
  try {
    return JSON.parse(raw) as Catalog;
  } catch {
    throw new EngineError(
      'invalid_input',
      `${path} is not a JSON catalog`,
      'Delete the file to fall back to the seed, or run `ace models refresh` to rewrite it.',
    );
  }
}

export async function saveCatalog(path: string, catalog: Catalog): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(catalog, null, 2) + '\n', 'utf8');
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const ANTHROPIC_MODELS_URL = 'https://api.anthropic.com/v1/models?limit=1000';
const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';

async function getJson(name: string, url: string, headers: Record<string, string>, fetchImpl: FetchLike): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchImpl(url, { headers });
  } catch (e) {
    throw new EngineError(
      'model_call_failed',
      `${name} model list fetch failed: ${e instanceof Error ? e.message : String(e)}`,
      'Transient transport failure — retry, or check connectivity and provider status.',
    );
  }
  if (!res.ok) {
    throw new EngineError(
      res.status >= 400 && res.status < 500 && res.status !== 429 ? 'invalid_input' : 'model_call_failed',
      `${name} model list returned ${res.status}: ${(await res.text()).slice(0, 300)}`,
      `Check the ${name} key, or retry if the provider is degraded.`,
    );
  }
  return res.json();
}

interface AnthropicModelRow {
  id: string;
  line?: string | null;
  created_at?: string;
  lifecycle?: 'active' | 'deprecated' | 'retired';
  max_input_tokens?: number | null;
  capabilities?: {
    effort?: { supported?: boolean } & Partial<Record<EffortLevel, { supported?: boolean } | null>>;
    structured_outputs?: { supported?: boolean } | null;
  } | null;
}

/** GET /v1/models. Every Claude model takes tools; effort levels come from
 *  `capabilities.effort`; the API lists no prices, so cost is null until
 *  mergeCatalog borrows the OpenRouter twin's. */
export async function fetchAnthropicModels(
  apiKey: string,
  fetchImpl: FetchLike = fetch,
): Promise<CatalogEntry[]> {
  const json = (await getJson('anthropic', ANTHROPIC_MODELS_URL, {
    'x-api-key': apiKey,
    'anthropic-version': '2026-10-21',
  }, fetchImpl)) as { data?: AnthropicModelRow[] };
  return (json.data ?? []).map((row) => {
    const effortCaps = row.capabilities?.effort;
    const effort =
      effortCaps?.supported === true
        ? EFFORT_LEVELS.filter((level) => effortCaps[level]?.supported === true)
        : [];
    return {
      id: `anthropic:${row.id}`,
      provider: 'anthropic',
      line: row.line ?? null,
      released: (row.created_at ?? '1970-01-01').slice(0, 10),
      lifecycle: row.lifecycle ?? 'active',
      context: row.max_input_tokens ?? 0,
      tools: true,
      structured: row.capabilities?.structured_outputs?.supported === true,
      effort,
      cost: null,
    };
  });
}

interface OpenRouterModelRow {
  id: string;
  created?: number;
  context_length?: number;
  pricing?: { completion?: string };
  supported_parameters?: string[];
  expiration_date?: string | null;
  alias_target?: string | null;
  reasoning?: { supported_efforts?: string[] } | null;
}

/** GET /api/v1/models, public. Only rows that name one model are kept: a
 *  class should resolve to the model, not a billing lane (`:batch`,
 *  `:free`, ...), not a rolling alias (`~vendor/family-latest`), and not a
 *  router (`openrouter/auto`) that picks the model per request. Any of
 *  those in the catalog would let the run log name something other than
 *  the model that answered. */
export async function fetchOpenRouterModels(
  fetchImpl: FetchLike = fetch,
  now: () => number = Date.now,
): Promise<CatalogEntry[]> {
  const json = (await getJson('openrouter', OPENROUTER_MODELS_URL, {}, fetchImpl)) as {
    data?: OpenRouterModelRow[];
  };
  const out: CatalogEntry[] = [];
  for (const row of json.data ?? []) {
    if (row.id.includes(':') || row.id.startsWith('~') || row.id.startsWith('openrouter/')) continue;
    if (typeof row.alias_target === 'string') continue;
    const params = row.supported_parameters ?? [];
    const expired =
      typeof row.expiration_date === 'string' && new Date(row.expiration_date).getTime() < now();
    const price = Number(row.pricing?.completion);
    out.push({
      id: `openrouter:${row.id}`,
      provider: 'openrouter',
      line: null,
      released: new Date((row.created ?? 0) * 1000).toISOString().slice(0, 10),
      lifecycle: expired ? 'retired' : 'active',
      context: row.context_length ?? 0,
      tools: params.includes('tools'),
      structured: params.includes('structured_outputs'),
      effort: openRouterEffort(row, params),
      // A negative price is OpenRouter's marker for "varies", not a price.
      cost: Number.isFinite(price) && price >= 0 ? Math.round(price * 1e8) / 100 : null,
    });
  }
  return out;
}

/** The levels the row lists; a reasoning model that lists none is taken to
 *  accept all five, since OpenRouter maps a level to the nearest one the
 *  vendor has rather than refusing it. */
function openRouterEffort(row: OpenRouterModelRow, params: readonly string[]): EffortLevel[] {
  const listed = row.reasoning?.supported_efforts;
  if (Array.isArray(listed)) return EFFORT_LEVELS.filter((level) => listed.includes(level));
  return params.includes('reasoning') ? [...EFFORT_LEVELS] : [];
}

/** The OpenRouter id that serves the same Anthropic model: the trailing
 *  date is dropped and the last `-N-M` becomes `-N.M`
 *  (`claude-opus-4-5-20251101` → `anthropic/claude-opus-4.5`). */
export function openRouterTwin(anthropicModel: string): string {
  return 'anthropic/' + anthropicModel.replace(/-\d{8}$/, '').replace(/-(\d+)-(\d+)$/, '-$1.$2');
}

/** A refreshed provider replaces its whole slice; an unfetched provider
 *  keeps what the current catalog holds. Anthropic entries without a price
 *  borrow their OpenRouter twin's. Entries come back sorted by id. */
export function mergeCatalog(
  current: Catalog,
  fetched: Partial<Record<Provider, CatalogEntry[]>>,
  at: string,
): Catalog {
  const entries: CatalogEntry[] = [];
  for (const provider of PROVIDERS) {
    const slice = fetched[provider] ?? current.entries.filter((e) => e.provider === provider);
    entries.push(...slice.map((e) => ({ ...e, effort: [...e.effort] })));
  }
  const priceOf = new Map(
    entries.filter((e) => e.provider === 'openrouter').map((e) => [e.id.slice('openrouter:'.length), e.cost]),
  );
  for (const e of entries) {
    if (e.provider === 'anthropic' && e.cost === null) {
      e.cost = priceOf.get(openRouterTwin(e.id.slice('anthropic:'.length))) ?? null;
    }
  }
  entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { at, origin: 'providers', entries };
}
