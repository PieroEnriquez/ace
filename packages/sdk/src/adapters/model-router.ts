/**
 * One ModelProvider over several: the request's `<provider>:` prefix picks
 * the adapter. A provider nobody configured is `provider_not_configured`,
 * named in the error — the engine resolved the model from the org's text,
 * and the host's job is to serve it or say plainly that it cannot.
 */

import { EngineError } from '../errors.js';
import type { ModelProvider, ModelRequest, ModelTurn } from '../hosts.js';
import { splitModelId, type Provider } from '../providers.js';

export function routeModels(providers: Partial<Record<Provider, ModelProvider>>): ModelProvider {
  const configured = Object.keys(providers).filter((p) => providers[p as Provider] !== undefined);
  return {
    async complete(req: ModelRequest): Promise<ModelTurn> {
      const split = splitModelId(req.model);
      const target = split === null ? undefined : providers[split.provider];
      if (target === undefined) {
        throw new EngineError(
          'provider_not_configured',
          `${req.model} needs the ${split?.provider ?? 'unknown'} provider, which this host does not serve (configured: ${configured.join(', ') || 'none'})`,
          split === null
            ? 'Model ids are <provider>:<id> with provider anthropic or openrouter.'
            : `Export ${split.provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENROUTER_API_KEY'} on the engine host, or approve a model from a configured provider.`,
        );
      }
      return target.complete(req);
    },
  };
}
