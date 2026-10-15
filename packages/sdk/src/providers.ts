/**
 * The two providers the reference host can serve, and the vocabulary a
 * model request shares with the catalog. Model ids are always
 * `<provider>:<id>`: routing is spelled out in the text, never sniffed
 * from the id's shape.
 */

export const PROVIDERS = ['anthropic', 'openrouter'] as const;
export type Provider = (typeof PROVIDERS)[number];

export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

/** `<provider>:<id>` split, or null when the prefix is not a known provider. */
export function splitModelId(id: string): { provider: Provider; model: string } | null {
  const colon = id.indexOf(':');
  if (colon === -1) return null;
  const provider = id.slice(0, colon);
  const model = id.slice(colon + 1);
  if (model === '' || !(PROVIDERS as readonly string[]).includes(provider)) return null;
  return { provider: provider as Provider, model };
}
