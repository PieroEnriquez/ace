/**
 * OpenAI-compatible ModelProvider (SPEC §15, D12) over plain global fetch —
 * /v1/chat/completions with function calling, so it also serves the many
 * OpenAI-compatible gateways via baseUrl. Maps ONE tool call or the final
 * content to the ModelTurn union. When outputSchema is set, the request asks
 * for response_format json_object (plus the JSON system suffix the API
 * requires); a response that fails to parse comes back as the raw text in an
 * `output` turn, and the engine's schema validator drives the retry.
 *
 * Error policy — and the same SPEC §16 gap noted in model-anthropic.ts: a
 * bad request (4xx: key, model, malformed body) throws
 * EngineError('invalid_input'); everything else (network, 429, 5xx) rethrows
 * as a plain Error until a 'model_call_failed' code exists.
 */

import { EngineError } from '../errors.js';
import type { ModelProvider, ModelRequest, ModelTurn } from '../hosts.js';
import { jsonOnlySuffix, textToOutput, toolNameMap } from './model-anthropic.js';

export interface OpenAIModelOptions {
  apiKey: string;
  model: string;
  baseUrl?: string;
}

interface OpenAIChoiceMessage {
  content?: string | null;
  tool_calls?: { function?: { name?: string; arguments?: string } }[];
}

export class OpenAIModel implements ModelProvider {
  constructor(private readonly opts: OpenAIModelOptions) {
    if (opts.apiKey === '' || opts.model === '') {
      throw new EngineError(
        'invalid_input',
        'OpenAIModel needs a non-empty apiKey and model',
        'Pass { apiKey, model } — e.g. from OPENAI_API_KEY.',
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
      model: this.opts.model,
      messages: [
        { role: 'system', content: system },
        ...req.messages.map((m) => ({ role: m.role, content: m.content })),
      ],
    };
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
    if (req.outputSchema !== undefined) {
      body['response_format'] = { type: 'json_object' };
    }

    const base = (this.opts.baseUrl ?? 'https://api.openai.com').replace(/\/$/, '');
    let res: Response;
    try {
      res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.opts.apiKey}`,
        },
        body: JSON.stringify(body),
      });
    } catch (e) {
      throw new EngineError(
        'model_call_failed',
        `openai /v1/chat/completions fetch failed: ${e instanceof Error ? e.message : String(e)}`,
        'Transient transport/provider failure — retry, or check connectivity and provider status.',
      );
    }
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 500);
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        throw new EngineError(
          'invalid_input',
          `openai /v1/chat/completions returned ${res.status}: ${detail}`,
          'Check the apiKey, model id, and baseUrl passed to OpenAIModel.',
        );
      }
      throw new EngineError(
        'model_call_failed',
        `openai /v1/chat/completions returned ${res.status}: ${detail}`,
        'Transient transport/provider failure — retry, or check connectivity and provider status.',
      );
    }

    const json = (await res.json()) as { choices?: { message?: OpenAIChoiceMessage }[] };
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
