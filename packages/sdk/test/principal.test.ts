import { describe, expect, it } from 'vitest';
import { EngineError, actedBy, formatPrincipal, parsePrincipal } from '../src/index.js';

describe('principal names', () => {
  it('parses the two v1 shapes', () => {
    expect(parsePrincipal('user:alice')).toEqual({ kind: 'user', id: 'alice' });
    expect(parsePrincipal('system:cron')).toEqual({ kind: 'system', name: 'cron' });
  });

  it('round-trips through format', () => {
    for (const raw of ['user:alice', 'system:sync', 'user:a-1']) {
      expect(formatPrincipal(parsePrincipal(raw))).toBe(raw);
    }
  });

  it('rejects the reserved grant: prefix with its own hint', () => {
    let err: unknown;
    try {
      parsePrincipal('grant:' + 'a'.repeat(64));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EngineError);
    expect((err as EngineError).code).toBe('invalid_principal');
    expect((err as EngineError).hint).toMatch(/delegation/);
  });

  it('rejects everything else', () => {
    const bad = [
      '',
      'alice',
      'user:',
      'user:ALICE',
      'user:an a',
      'user:an/a',
      'admin:alice',
      'user:' + 'a'.repeat(65),
      'system:',
      ':alice',
      'user:alice:extra', // ':' is not in the leaf alphabet
    ];
    for (const raw of bad) {
      expect(() => parsePrincipal(raw), raw).toThrowError(EngineError);
    }
  });

  it('every rejection carries code + message + hint, never a bare string', () => {
    try {
      parsePrincipal('nope');
    } catch (e) {
      const err = e as EngineError;
      expect(err.code).toBe('invalid_principal');
      expect(err.message.length).toBeGreaterThan(0);
      expect(err.hint.length).toBeGreaterThan(0);
      expect(err.toJSON()).toEqual({ code: err.code, message: err.message, hint: err.hint });
    }
  });

  it('actedBy names the machine beside the person it wears; a name that could forge a trailer is refused', () => {
    expect(actedBy('user:alice', undefined)).toBe('user:alice');
    expect(actedBy('user:alice', { agent: 'ignored-without-via' })).toBe('user:alice');
    expect(actedBy('user:alice', { via: 'machine', agent: 'claude-code' })).toBe('agent:claude-code (as user:alice)');
    expect(actedBy('user:alice', { via: 'machine' })).toBe('agent:unnamed (as user:alice)');
    expect(() => actedBy('user:alice', { via: 'machine', agent: 'x\nActed-By: user:bob' })).toThrow(
      expect.objectContaining({ code: 'invalid_input' }),
    );
  });
});
