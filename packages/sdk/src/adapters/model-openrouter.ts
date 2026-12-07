/**
 * OpenRouter ModelProvider over plain global fetch — /api/v1/chat/completions
 * with OpenAI-style function calling. Maps the reply's tool calls or its
 * final content to the ModelTurn union, and speaks the transcript natively: tool_calls and
 * `tool` messages, each assistant message handed back as it arrived
 * (`replay`, reasoning_details included) so the vendor keeps its reasoning.
 *
 * When outputSchema is set, the JSON system suffix always asks for JSON, and
 * where the catalog says the model enforces a schema the closed form also
 * goes as response_format. Enforcement is the endpoint's, and OpenRouter
 * says it varies, so the suffix stays and the engine's validator has the
 * last word; a response that fails to parse comes back as the raw text in
 * an `output` turn and the validator drives the retry.
 *
 * Model ids are OpenRouter's vendor/model form. Not every OpenRouter model
 * supports tools; that is the model's problem to report, not ours.
 *
 * Error policy — the same as model-anthropic.ts: a bad request (4xx: key,
 * model, malformed body) throws EngineError('invalid_input'); everything
 * else (network, timeout, 429, 5xx) throws EngineError('model_call_failed').
 * OpenRouter also reports an upstream failure inside a 200 (an `error`
 * object, or finish_reason error/length/content_filter); each is
 * `model_call_failed` naming what happened, never an empty output.
 */

import { EngineError } from '../errors.js';
import type { ModelMsg, ModelProvider, ModelRequest, ModelTurn } from '../hosts.js';
import { closedSchema } from '../json-schema.js';
import {
  MODEL_TIMEOUT_MS,
  badRequestHint,
  jsonOnlySuffix,
  stripProvider,
  textToOutput,
  toolNameMap,
} from './model-anthropic.js';

export interface OpenRouterModelOptions {
  apiKey: string;
}

const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

interface OpenRouterChoiceMessage {
  content?: string | null;
  tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[];
}

/** OpenRouter's error body names the account that made the call; the run
 *  log is read by everyone who can see the run. */
function withoutAccount(body: string): string {
  try {
    const { user_id: _, ...rest } = JSON.parse(body) as Record<string, unknown>;
    return JSON.stringify(rest);
  } catch {
    return body;
  }
}

function toOpenRouterMessage(m: ModelMsg, nameByUri: ReadonlyMap<string, string>): object {
  if (m.role === 'user') return { role: 'user', content: m.content };
  if (m.role === 'tool') return { role: 'tool', tool_call_id: m.callId, content: m.content };
  // The message as this adapter received it; anything else is a turn another
  // provider wrote, said in the nearest native form.
  const replay = m.turn.replay;
  if (typeof replay === 'object' && replay !== null && !Array.isArray(replay)) {
    return { ...replay, role: 'assistant' };
  }
  if (m.turn.kind === 'output') return { role: 'assistant', content: JSON.stringify(m.turn.output) };
  return {
    role: 'assistant',
    content: null,
    tool_calls: [m.turn, ...(m.turn.more ?? [])].map((c) => ({
      id: c.callId,
      type: 'function',
      function: { name: nameByUri.get(c.uri) ?? c.uri, arguments: JSON.stringify(c.input ?? {}) },
    })),
  };
}

export class OpenRouterModel implements ModelProvider {
  constructor(private readonly opts: OpenRouterModelOptions) {
    if (opts.apiKey === '') {
      throw new EngineError(
        'invalid_input',
        'OpenRouterModel needs a non-empty apiKey',
        'Pass { apiKey } — e.g. from OPENROUTER_API_KEY.',
      );
    }
  }

  async complete(req: ModelRequest): Promise<ModelTurn> {
    const tools = req.tools ?? [];
    const uriByName = toolNameMap(tools);
    const nameByUri = new Map([...uriByName].map(([name, uri]) => [uri, name]));

    const system =
      req.outputSchema !== undefined ? req.system + jsonOnlySuffix(req.outputSchema) : req.system;
    const body: Record<string, unknown> = {
      model: stripProvider(req.model, 'openrouter'),
      messages: [
        { role: 'system', content: system },
        ...req.messages.map((m) => toOpenRouterMessage(m, nameByUri)),
      ],
    };
    const format =
      req.structured === true && req.outputSchema !== undefined
        ? closedSchema(req.outputSchema, { optionalProperties: false })
        : null;
    if (format !== null) {
      body['response_format'] = {
        type: 'json_schema',
        json_schema: { name: 'step_output', strict: true, schema: format },
      };
    }
    // OpenRouter's unified reasoning knob; it maps effort to each vendor's own form.
    if (req.effort !== undefined) body['reasoning'] = { effort: req.effort };
    if (tools.length > 0) {
      body['tools'] = tools.map((t) => ({
        type: 'function',
        function: {
          name: nameByUri.get(t.uri)!,
          description: t.description,
          parameters: t.inputSchema,
        },
      }));
      if (req.toolChoice === 'none') body['tool_choice'] = 'none';
    }

    let res: Response;
    try {
      res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.opts.apiKey}`,
          'x-openrouter-title': 'ace',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(MODEL_TIMEOUT_MS),
      });
    } catch (e) {
      throw new EngineError(
        'model_call_failed',
        `openrouter chat/completions fetch failed: ${e instanceof Error ? e.message : String(e)}`,
        'Transient transport/provider failure — retry, or check connectivity and OpenRouter status.',
      );
    }
    if (!res.ok) {
      const detail = withoutAccount(await res.text()).slice(0, 500);
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        throw new EngineError(
          'invalid_input',
          `openrouter chat/completions returned ${res.status}: ${detail}`,
          badRequestHint(res.status, 'OPENROUTER_API_KEY'),
        );
      }
      throw new EngineError(
        'model_call_failed',
        `openrouter chat/completions returned ${res.status}: ${detail}`,
        'Transient transport/provider failure — retry, or check connectivity and OpenRouter status.',
      );
    }

    const json = (await res.json()) as {
      error?: { code?: number | string; message?: string };
      choices?: { finish_reason?: string | null; message?: OpenRouterChoiceMessage }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const choice = json.choices?.[0];
    if (json.error !== undefined || choice === undefined || choice.finish_reason === 'error') {
      throw new EngineError(
        'model_call_failed',
        `openrouter answered 200 without a completion for ${req.model}: ${json.error?.message ?? 'the upstream provider failed mid-generation'}`,
        'The upstream provider failed after OpenRouter accepted the request — retry, or check OpenRouter status.',
      );
    }
    if (choice.finish_reason === 'content_filter') {
      throw new EngineError(
        'model_call_failed',
        `${req.model} declined the request (finish_reason content_filter)`,
        'Rephrase the step, or pin a different approved model; a retry of the same request is declined the same way.',
      );
    }
    if (choice.finish_reason === 'length') {
      throw new EngineError(
        'model_call_failed',
        `${req.model} was cut off at its output limit before it finished`,
        'Lower the step effort or ask for a shorter output; the reply was truncated, not wrong.',
      );
    }
    const message = choice.message;
    const rest = {
      ...(message !== undefined ? { replay: message } : {}),
      ...(json.usage !== undefined
        ? {
            usage: {
              inputTokens: json.usage.prompt_tokens ?? 0,
              outputTokens: json.usage.completion_tokens ?? 0,
            },
          }
        : {}),
    };
    const [first, ...more] = (message?.tool_calls ?? []).map((c) => {
      let input: unknown = c.function?.arguments ?? '';
      try {
        input = JSON.parse(c.function?.arguments ?? '');
      } catch {
        // raw string stands; the tool's input validation names the problem
      }
      const name = c.function?.name ?? '';
      return { uri: uriByName.get(name) ?? name, input, ...(c.id !== undefined ? { callId: c.id } : {}) };
    });
    if (first !== undefined) {
      return { kind: 'tool_call', ...first, ...(more.length > 0 ? { more } : {}), ...rest };
    }
    return { ...textToOutput(message?.content ?? '', req.outputSchema), ...rest };
  }
}
