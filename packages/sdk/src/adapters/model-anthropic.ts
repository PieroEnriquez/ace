/**
 * Anthropic ModelProvider over plain global fetch — no SDK.
 * Maps the reply's tool calls or its final content to the ModelTurn union, and
 * speaks the transcript natively: tool calls and results as tool_use /
 * tool_result blocks, and each reply handed back whole (`replay`), so the
 * model's reasoning survives from one turn of a step to the next.
 *
 * When outputSchema is set, a 'respond only with JSON' system suffix asks
 * for it on every turn. Where the catalog says the model enforces a schema
 * and the schema has a closed form, it also goes to the API
 * (output_config.format), but only for a request that declares no tools.
 * Two things measured against the live API decide that. A constrained
 * reply has nowhere to say "let me look that up" except the schema, and a
 * model that fills it in as a placeholder has, as far as anyone can tell,
 * answered. And the format is part of what the API caches: switching it
 * on for a step's last turn re-bills the whole transcript. Either way a
 * reply that fails to parse comes back as the raw text in an `output`
 * turn, and the engine's schema validator drives the retry.
 *
 * Error policy: a bad request (4xx: key, model, malformed body) throws
 * EngineError('invalid_input'); everything else (network, timeout, 429,
 * 5xx) throws EngineError('model_call_failed'). A 200 is not yet an answer:
 * a reply the model did not finish (a refusal, a cut at max_tokens, a full
 * context window) is `model_call_failed` naming the stop reason, never an
 * empty output for the schema check to misread.
 */

import { EngineError } from '../errors.js';
import type { ModelMsg, ModelProvider, ModelRequest, ModelToolDef, ModelTurn } from '../hosts.js';
import { closedSchema } from '../json-schema.js';

export interface AnthropicModelOptions {
  apiKey: string;
}

export const ANTHROPIC_VERSION = '2026-10-21';
// Thinking counts toward max_tokens and the current models always think, so
// the ceiling has to leave room for both the reasoning and the answer.
const MAX_TOKENS = 16_000;
export const MODEL_TIMEOUT_MS = 10 * 60 * 1000;

/** What to do about a refused request, by status: the generic "check the
 *  key" is wrong for a retired model or an oversized prompt. */
export function badRequestHint(status: number, keyName: string): string {
  if (status === 401 || status === 403) return `Check ${keyName} and what that key may use.`;
  if (status === 404) return 'The provider does not serve this model id (retired or mistyped); run `ace models refresh` and approve a current one.';
  if (status === 413) return 'The request is too large; shorten the step prompt or what its tools return.';
  return "Read the provider's message above; the request itself was refused, so a retry will not help.";
}

/** Tool URIs carry ':' and '/'; API tool names may not. The mapping is
 *  remembered so a returned tool_use routes back to the real URI. */
export function toolNameMap(tools: readonly ModelToolDef[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const tool of tools) {
    let name = tool.uri.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
    while (names.has(name)) name = `${name.slice(0, 62)}_x`;
    names.set(name, tool.uri);
  }
  return names;
}

export function jsonOnlySuffix(schema: object): string {
  return `\n\nRespond only with a single JSON value matching this JSON schema — no prose, no code fences: ${JSON.stringify(schema)}`;
}

/** The id the provider's API takes, from the catalog's `<provider>:<id>`.
 *  Routing happened upstream (routeModels); a mismatch here is a wiring bug. */
export function stripProvider(model: string, provider: string): string {
  const prefix = `${provider}:`;
  if (!model.startsWith(prefix) || model.length === prefix.length) {
    throw new EngineError(
      'provider_not_configured',
      `${model} is not a ${provider} model id`,
      `This adapter serves ${prefix}<id> only; route other providers to their adapter.`,
    );
  }
  return model.slice(prefix.length);
}

/** Parses model text as JSON when a schema was requested; on failure the raw
 *  text is the output and the engine's validator handles the retry. */
export function textToOutput(text: string, outputSchema: object | undefined): ModelTurn {
  if (outputSchema === undefined) return { kind: 'output', output: text };
  try {
    return { kind: 'output', output: JSON.parse(text) as unknown };
  } catch {
    return { kind: 'output', output: text };
  }
}

interface AnthropicContentBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
}

function toAnthropicMessage(m: ModelMsg, nameByUri: ReadonlyMap<string, string>): object {
  if (m.role === 'user') return { role: 'user', content: m.content };
  if (m.role === 'tool') {
    return {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: m.callId,
          content: m.content,
          ...(m.isError ? { is_error: true } : {}),
        },
      ],
    };
  }
  // The reply as this adapter received it; anything else is a turn another
  // provider wrote, said in the nearest native form.
  if (Array.isArray(m.turn.replay)) return { role: 'assistant', content: m.turn.replay };
  if (m.turn.kind === 'output') return { role: 'assistant', content: JSON.stringify(m.turn.output) };
  return {
    role: 'assistant',
    content: [m.turn, ...(m.turn.more ?? [])].map((c) => ({
      type: 'tool_use',
      id: c.callId,
      name: nameByUri.get(c.uri) ?? c.uri,
      input: c.input,
    })),
  };
}

/** The results of one turn's calls go back together, in one user message. */
function toAnthropicMessages(messages: readonly ModelMsg[], nameByUri: ReadonlyMap<string, string>): object[] {
  const out: { role?: string; content?: unknown }[] = [];
  for (const m of messages) {
    const next = toAnthropicMessage(m, nameByUri) as { role: string; content: unknown };
    const prev = out[out.length - 1];
    if (m.role === 'tool' && prev?.role === 'user' && Array.isArray(prev.content)) {
      prev.content.push(...(next.content as unknown[]));
    } else {
      out.push(next);
    }
  }
  return out;
}

export class AnthropicModel implements ModelProvider {
  constructor(private readonly opts: AnthropicModelOptions) {
    if (opts.apiKey === '') {
      throw new EngineError(
        'invalid_input',
        'AnthropicModel needs a non-empty apiKey',
        'Pass { apiKey } — e.g. from ANTHROPIC_API_KEY.',
      );
    }
  }

  async complete(req: ModelRequest): Promise<ModelTurn> {
    const tools = req.tools ?? [];
    const uriByName = toolNameMap(tools);
    const nameByUri = new Map([...uriByName].map(([name, uri]) => [uri, name]));

    const format =
      req.structured === true && req.outputSchema !== undefined && tools.length === 0
        ? closedSchema(req.outputSchema, { optionalProperties: true })
        : null;
    const body: Record<string, unknown> = {
      model: stripProvider(req.model, 'anthropic'),
      max_tokens: MAX_TOKENS,
      system: req.outputSchema !== undefined ? req.system + jsonOnlySuffix(req.outputSchema) : req.system,
      messages: toAnthropicMessages(req.messages, nameByUri),
      // A step resends its growing transcript every turn; the unchanged
      // prefix is read from cache instead of billed again.
      cache_control: { type: 'ephemeral' },
    };
    if (req.effort !== undefined || format !== null) {
      body['output_config'] = {
        ...(req.effort !== undefined ? { effort: req.effort } : {}),
        ...(format !== null ? { format: { type: 'json_schema', schema: format } } : {}),
      };
    }
    if (tools.length > 0) {
      body['tools'] = tools.map((t) => ({
        name: nameByUri.get(t.uri)!,
        description: t.description,
        input_schema: t.inputSchema,
      }));
      if (req.toolChoice === 'none') body['tool_choice'] = { type: 'none' };
    }

    let res: Response;
    try {
      res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.opts.apiKey,
          'anthropic-version': ANTHROPIC_VERSION,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
      });
    } catch (e) {
      throw new EngineError(
        'model_call_failed',
        `anthropic /v1/messages fetch failed: ${e instanceof Error ? e.message : String(e)}`,
        'Transient transport/provider failure — retry, or check connectivity and provider status.',
      );
    }
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 500);
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        throw new EngineError(
          'invalid_input',
          `anthropic /v1/messages returned ${res.status}: ${detail}`,
          badRequestHint(res.status, 'ANTHROPIC_API_KEY'),
        );
      }
      throw new EngineError(
        'model_call_failed',
        `anthropic /v1/messages returned ${res.status}: ${detail}`,
        'Transient transport/provider failure — retry, or check connectivity and provider status.',
      );
    }

    const json = (await res.json()) as {
      content?: AnthropicContentBlock[];
      stop_reason?: string | null;
      stop_details?: { category?: string | null } | null;
      usage?: {
        input_tokens?: number;
        cache_creation_input_tokens?: number | null;
        cache_read_input_tokens?: number | null;
        output_tokens?: number;
      };
    };
    // Checked before any block is read: a tool_use cut short carries partial input.
    if (json.stop_reason === 'refusal') {
      const category = json.stop_details?.category;
      throw new EngineError(
        'model_call_failed',
        `${req.model} declined the request (stop_reason refusal${typeof category === 'string' ? `, category ${category}` : ''})`,
        'Rephrase the step, or pin a different approved model; a retry of the same request is declined the same way.',
      );
    }
    if (json.stop_reason === 'max_tokens') {
      throw new EngineError(
        'model_call_failed',
        `${req.model} was cut off at max_tokens (${MAX_TOKENS}) before it finished`,
        'Lower the step effort or ask for a shorter output; the reply was truncated, not wrong.',
      );
    }
    if (json.stop_reason === 'model_context_window_exceeded') {
      throw new EngineError(
        'model_call_failed',
        `${req.model} ran out of context window before it finished`,
        "Shorten the step prompt or what its tools return, or approve a model with a larger window.",
      );
    }
    const blocks = json.content ?? [];
    const u = json.usage;
    const rest = {
      replay: blocks,
      ...(u !== undefined
        ? {
            usage: {
              inputTokens:
                (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
              outputTokens: u.output_tokens ?? 0,
            },
          }
        : {}),
    };
    const [first, ...more] = blocks
      .filter((b) => b.type === 'tool_use')
      .map((b) => ({
        uri: uriByName.get(b.name ?? '') ?? (b.name ?? ''),
        input: b.input,
        ...(b.id !== undefined ? { callId: b.id } : {}),
      }));
    if (first !== undefined) {
      return { kind: 'tool_call', ...first, ...(more.length > 0 ? { more } : {}), ...rest };
    }
    const text = blocks
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join('');
    return { ...textToOutput(text, req.outputSchema), ...rest };
  }
}
