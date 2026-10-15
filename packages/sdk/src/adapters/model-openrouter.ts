/**
 * OpenRouter ModelProvider over plain global fetch — /api/v1/chat/completions
 * with OpenAI-style function calling. Maps ONE tool call or the final content
 * to the ModelTurn union. When outputSchema is set, the JSON system suffix
 * asks for JSON (never response_format: OpenRouter honours it only on select
 * endpoints and errors elsewhere; the suffix works on every model); a
 * response that fails to parse comes back as the raw text in an `output`
 * turn, and the engine's schema validator drives the retry.
 *
 * The loop protocol (see hosts.ts) echoes tool calls and results as plain
 * text, so this adapter never sends tool_calls history. Model ids are
 * OpenRouter's vendor/model form. Not every OpenRouter model supports tools;
 * that is the model's problem to report, not ours.
 *
 * Error policy — the same as model-anthropic.ts: a bad request (4xx: key,
 * model, malformed body) throws EngineError('invalid_input'); everything
 * else (network, 429, 5xx) throws EngineError('model_call_failed').
 */

import { EngineError } from '../errors.js';
import type { ModelProvider, ModelRequest, ModelTurn } from '../hosts.js';
import { jsonOnlySuffix, stripProvider, textToOutput, toolNameMap } from './model-anthropic.js';

export interface OpenRouterModelOptions {
  apiKey: string;
}

const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';

interface OpenRouterChoiceMessage {
  content?: string | null;
  tool_calls?: { function?: { name?: string; arguments?: string } }[];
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
        ...req.messages.map((m) => ({ role: m.role, content: m.content })),
      ],
    };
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
    }

    let res: Response;
    try {
      res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.opts.apiKey}`,
          'x-title': 'ace',
        },
        body: JSON.stringify(body),
      });
    } catch (e) {
      throw new EngineError(
        'model_call_failed',
        `openrouter chat/completions fetch failed: ${e instanceof Error ? e.message : String(e)}`,
        'Transient transport/provider failure — retry, or check connectivity and OpenRouter status.',
      );
    }
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 500);
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        throw new EngineError(
          'invalid_input',
          `openrouter chat/completions returned ${res.status}: ${detail}`,
          'Check the apiKey (OPENROUTER_API_KEY) and the vendor/model id passed to OpenRouterModel.',
        );
      }
      throw new EngineError(
        'model_call_failed',
        `openrouter chat/completions returned ${res.status}: ${detail}`,
        'Transient transport/provider failure — retry, or check connectivity and OpenRouter status.',
      );
    }

    const json = (await res.json()) as { choices?: { message?: OpenRouterChoiceMessage }[] };
    const message = json.choices?.[0]?.message;
    const call = message?.tool_calls?.[0]?.function;
    if (call !== undefined) {
      let input: unknown = call.arguments ?? '';
      try {
        input = JSON.parse(call.arguments ?? '');
      } catch {
        // raw string stands; the tool's input validation names the problem
      }
      return {
        kind: 'tool_call',
        uri: uriByName.get(call.name ?? '') ?? (call.name ?? ''),
        input,
      };
    }
    return textToOutput(message?.content ?? '', req.outputSchema);
  }
}
