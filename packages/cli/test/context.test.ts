// Keys decide which providers the host serves; nothing in the environment
// decides which model a step runs on. This pins what each key set yields.

import { describe, expect, it } from 'vitest';
import { EngineError, ScriptedModel, type ModelRequest } from '@ace-ai/sdk';
import { modelsFromEnv } from '../src/context.js';

const REQ = (model: string): ModelRequest => ({ model, system: 's', messages: [] });

const refusal = async (p: Promise<unknown>): Promise<EngineError> => {
  try {
    await p;
  } catch (e) {
    return e as EngineError;
  }
  throw new Error('expected a refusal');
};

describe('modelsFromEnv', () => {
  it('no key at all is the offline scripted demo', () => {
    expect(modelsFromEnv({})).toBeInstanceOf(ScriptedModel);
    expect(modelsFromEnv({ ANTHROPIC_API_KEY: '', OPENROUTER_API_KEY: '' })).toBeInstanceOf(ScriptedModel);
  });

  it('one key serves that provider only; the other provider is refused by name, with the key to export', async () => {
    const host = modelsFromEnv({ ANTHROPIC_API_KEY: 'sk-ant' });
    expect(host).not.toBeInstanceOf(ScriptedModel);

    const e = await refusal(host.complete(REQ('openrouter:x-ai/grok-4.7')));
    expect(e).toBeInstanceOf(EngineError);
    expect(e.code).toBe('provider_not_configured');
    expect(e.message).toContain('configured: anthropic');
    expect(e.hint).toContain('OPENROUTER_API_KEY');

    const only = modelsFromEnv({ OPENROUTER_API_KEY: 'sk-or' });
    const e2 = await refusal(only.complete(REQ('anthropic:claude-sonnet-5-5')));
    expect(e2.code).toBe('provider_not_configured');
    expect(e2.hint).toContain('ANTHROPIC_API_KEY');
  });

  it('an id without a known provider prefix is refused the same way, whatever keys exist', async () => {
    const host = modelsFromEnv({ ANTHROPIC_API_KEY: 'sk-ant', OPENROUTER_API_KEY: 'sk-or' });
    const e = await refusal(host.complete(REQ('claude-sonnet-5-5')));
    expect(e.code).toBe('provider_not_configured');
    expect(e.hint).toContain('<provider>:<id>');
  });
});
