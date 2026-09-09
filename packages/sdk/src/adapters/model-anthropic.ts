/**
 * Anthropic ModelProvider (SPEC §15, D12) over plain global fetch — no SDK.
 * Maps ONE tool call or the final content to the ModelTurn union. When
 * outputSchema is set, a 'respond only with JSON' system suffix asks for
 * JSON; a response that fails to parse comes back as the raw text in an
 * `output` turn, and the engine's schema validator drives the retry.
 *
 * SPEC NOTE (§16 gap): no error code exists for a model transport failure —
 * 'model_call_failed' is the missing name. Until the spec grows it, a bad
 * request (4xx: key, model, malformed body) throws
 * EngineError('invalid_input') and everything else (network, 429, 5xx)
 * rethrows as a plain Error.
 */

import { EngineError } from '../errors.js';
import type { ModelProvider, ModelRequest, ModelToolDef, ModelTurn } from '../hosts.js';

export interface AnthropicModelOptions {
  apiKey: string;
  model: string;
  baseUrl?: string;
}

const ANTHROPIC_VERSION = '2023-06-01';
const MAX_TOKENS = 4096;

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
  name?: string;
  input?: unknown;
}

export class AnthropicModel implements ModelProvider {
  constructor(private readonly opts: AnthropicModelOptions) {
    if (opts.apiKey === '' || opts.model === '') {
      throw new EngineError(
        'invalid_input',
        'AnthropicModel needs a non-empty apiKey and model',
        'Pass { apiKey, model } — e.g. from ANTHROPIC_API_KEY.',
      );
    }
  }

  async complete(req: ModelRequest): Promise<ModelTurn> {
    const tools = req.tools ?? [];
    const uriByName = toolNameMap(tools);
    const nameByUri = new Map([...uriByName].map(([name, uri]) => [uri, name]));

    const body: Record<string, unknown> = {
      model: this.opts.model,
      max_tokens: MAX_TOKENS,
      system:
        req.outputSchema !== undefined ? req.system + jsonOnlySuffix(req.outputSchema) : req.system,
      messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
    };
    if (tools.length > 0) {
      body['tools'] = tools.map((t) => ({
        name: nameByUri.get(t.uri)!,
        description: t.description,
        input_schema: t.inputSchema,
      }));
    }

    const base = (this.opts.baseUrl ?? 'https://api.anthropic.com').replace(/\/$/, '');
    let res: Response;
    try {
      res = await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.opts.apiKey,
          'anthropic-version': ANTHROPIC_VERSION,
        },
        body: JSON.stringify(body),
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
          'Check the apiKey, model id, and baseUrl passed to AnthropicModel.',
        );
      }
      throw new EngineError(
        'model_call_failed',
        `anthropic /v1/messages returned ${res.status}: ${detail}`,
        'Transient transport/provider failure — retry, or check connectivity and provider status.',
      );
    }

    const json = (await res.json()) as { content?: AnthropicContentBlock[] };
    const blocks = json.content ?? [];
    const toolUse = blocks.find((b) => b.type === 'tool_use');
    if (toolUse !== undefined) {
      return {
        kind: 'tool_call',
        uri: uriByName.get(toolUse.name ?? '') ?? (toolUse.name ?? ''),
        input: toolUse.input,
      };
    }
    const text = blocks
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join('');
    return textToOutput(text, req.outputSchema);
  }
}
