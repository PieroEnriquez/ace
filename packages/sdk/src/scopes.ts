/**
 * The permission algebra (SPEC §9). Scopes are flat strings the app defines;
 * this module owns the three rules the whole system leans on:
 *
 *   1. combining authority only ever intersects — there is no union operator
 *   2. an unknown/failed lookup is the empty set, never an error-shaped grant
 *   3. a requirement is met only when EVERY required scope is held
 */

export type ScopeSet = ReadonlySet<string>;

export const EMPTY_SCOPES: ScopeSet = new Set();

export function intersect(a: ScopeSet, b: ScopeSet): ScopeSet {
  const out = new Set<string>();
  for (const s of a) if (b.has(s)) out.add(s);
  return out;
}

export function intersectAll(parts: readonly ScopeSet[]): ScopeSet {
  if (parts.length === 0) return EMPTY_SCOPES;
  let acc: ScopeSet = parts[0]!;
  for (const part of parts.slice(1)) acc = intersect(acc, part);
  return acc;
}

/** True iff every required scope is held. An empty requirement is met by anyone. */
export function meets(held: ScopeSet, required: Iterable<string>): boolean {
  for (const scope of required) if (!held.has(scope)) return false;
  return true;
}
