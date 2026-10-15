import { describe, expect, it } from 'vitest';
import { EMPTY_SCOPES, intersect, intersectAll, meets } from '../src/index.js';

// Deterministic pseudo-random scope sets — property-style without a PRNG dep.
function* scopeSets(seed: number, count: number): Generator<Set<string>> {
  let x = seed;
  const next = () => (x = (x * 1103515245 + 12345) % 2147483648);
  const vocab = ['qa', 'admin', 'finance', 'hr', 'ops', 'dev'];
  for (let i = 0; i < count; i++) {
    const s = new Set<string>();
    for (const scope of vocab) if (next() % 2 === 0) s.add(scope);
    yield s;
  }
}

describe('the permission algebra (intersection only, empty on unknown)', () => {
  it('intersection never grows: |a ∩ b| ≤ min(|a|, |b|), and every member is in both', () => {
    const sets = [...scopeSets(42, 40)];
    for (let i = 0; i + 1 < sets.length; i += 2) {
      const a = sets[i]!;
      const b = sets[i + 1]!;
      const out = intersect(a, b);
      expect(out.size).toBeLessThanOrEqual(Math.min(a.size, b.size));
      for (const s of out) {
        expect(a.has(s)).toBe(true);
        expect(b.has(s)).toBe(true);
      }
    }
  });

  it('intersectAll of N parts is ≤ every part', () => {
    const parts = [...scopeSets(7, 5)];
    const out = intersectAll(parts);
    for (const part of parts) {
      expect(out.size).toBeLessThanOrEqual(part.size);
      for (const s of out) expect(part.has(s)).toBe(true);
    }
  });

  it('empty anywhere means empty everywhere — the unknown-caller rule', () => {
    const parts = [...scopeSets(9, 3), EMPTY_SCOPES];
    expect(intersectAll(parts).size).toBe(0);
    expect(intersectAll([]).size).toBe(0);
  });

  it('meets requires EVERY scope; an empty requirement is met by anyone', () => {
    const held = new Set(['qa', 'admin']);
    expect(meets(held, ['qa'])).toBe(true);
    expect(meets(held, ['qa', 'admin'])).toBe(true);
    expect(meets(held, ['qa', 'finance'])).toBe(false);
    expect(meets(EMPTY_SCOPES, ['qa'])).toBe(false);
    expect(meets(EMPTY_SCOPES, [])).toBe(true);
  });
});
